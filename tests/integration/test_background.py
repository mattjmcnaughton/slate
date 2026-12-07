"""Background agents through the real app: modes, merges, undo, and voice."""

from __future__ import annotations

import pytest

from slate.services import background
from slate.services.background import Suggestion, similar
from tests.integration.test_api import _client, _container, _sign_in
from tests.integration.test_model_keys import SECRET, provider, save_key


def _app(**kw):
    c = _client(_container(model_key_secret=SECRET, **kw))
    c.__enter__()
    c.app.state.model_key_transport = provider()  # ty: ignore[missing-attribute]
    _sign_in(c)
    return c


def _add(c, title: str, **fields) -> dict:
    r = c.post("/api/tasks", json={"title": title, **fields})
    assert r.status_code == 201, r.text
    return r.json()


def _changes(c, status: str = "all") -> list[dict]:
    return c.get("/api/pending-changes", params={"status": status}).json()


def test_titles_that_say_the_same_thing_match_and_others_do_not():
    assert similar("Buy paint and rollers", "buy the paint & rollers")
    assert similar("Call the dentist to reschedule", "Reschedule: call dentist")
    assert not similar("Call the dentist", "Call the plumber")
    assert not similar("Pay rent", "Pay taxes")


def test_duplicates_propose_a_merge_that_applies_once_and_is_not_proposed_again():
    c = _app()
    old = _add(c, "Buy paint and rollers")
    new = _add(c, "buy the paint & rollers")
    _add(c, "Call the plumber")
    assert c.post("/api/agents/duplicates/run").json() == {"proposed": 1, "applied": 0}
    [p] = _changes(c, "pending")
    assert (p["origin"], p["tool"], p["task_id"], p["duplicate_id"]) == (
        "duplicates",
        "merge_tasks",
        old["id"],
        new["id"],
    )
    assert "added first" in p["reason"]
    assert c.post(f"/api/pending-changes/{p['id']}/apply", json={}).json()["status"] == "applied"
    assert c.get(f"/api/tasks/{new['id']}").json()["status"] == "canceled"
    assert c.get(f"/api/tasks/{old['id']}").json()["status"] == "todo"
    assert c.post("/api/agents/duplicates/run").json() == {"proposed": 0, "applied": 0}


def test_auto_mode_still_asks_before_merging():
    c = _app()
    _add(c, "Renew passport")
    dup = _add(c, "renew the passport")
    assert c.patch("/api/agents/duplicates", json={"mode": "auto"}).json()["mode"] == "auto"
    assert c.post("/api/agents/duplicates/run").json() == {"proposed": 1, "applied": 0}
    assert c.get(f"/api/tasks/{dup['id']}").json()["status"] == "todo"


def test_autonomous_merge_applies_and_undo_restores_both_items():
    c = _app()
    label = c.post("/api/labels", json={"name": "errand"}).json()
    keep = _add(c, "Return library books")
    dup = _add(c, "return the library books", label_ids=[label["id"]])
    c.patch("/api/agents/duplicates", json={"mode": "autonomous"})
    assert c.post("/api/agents/duplicates/run").json() == {"proposed": 0, "applied": 1}
    assert c.get(f"/api/tasks/{keep['id']}").json()["label_ids"] == [label["id"]]
    [p] = _changes(c, "applied")
    assert p["undoable"] is True
    undone = c.post(f"/api/pending-changes/{p['id']}/undo").json()
    assert (undone["status"], undone["undoable"]) == ("undone", False)
    assert c.get(f"/api/tasks/{dup['id']}").json()["status"] == "todo"
    assert c.get(f"/api/tasks/{keep['id']}").json()["label_ids"] == []
    # A second undo changes nothing.
    assert c.post(f"/api/pending-changes/{p['id']}/undo").json()["status"] == "undone"


@pytest.fixture
def fake_model(monkeypatch):
    calls: list[str] = []

    def install(make):
        async def suggest(config, context):
            calls.append(context)
            return make()

        monkeypatch.setattr(background, "suggest", suggest)
        return calls

    return install


def test_triage_files_inbox_items_by_how_i_work_and_undo_reverts(fake_model):
    c = _app()
    assert save_key(c).status_code == 200
    c.patch("/api/agent/settings", json={"instructions": "Ideas are notes."})
    project = c.post("/api/projects", json={"name": "Kitchen"}).json()
    idea = _add(c, "What if the kitchen had open shelves")
    chore = _add(c, "Order tiles", priority=4)
    calls = fake_model(
        lambda: [
            Suggestion(ref=idea["key"], kind="note", reason="Your rules say ideas are notes."),
            Suggestion(
                ref=chore["key"], project_id=project["id"], priority=2, reason="Kitchen work."
            ),
        ]
    )
    c.patch("/api/agents/triage", json={"mode": "autonomous"})
    assert c.post("/api/agents/triage/run").json() == {"proposed": 0, "applied": 2}
    assert "Ideas are notes." in calls[0] and "note (not actionable)" in calls[0]
    assert c.get(f"/api/tasks/{idea['id']}").json()["kind"] == "note"
    moved = c.get(f"/api/tasks/{chore['id']}").json()
    assert (moved["project_id"], moved["priority"]) == (project["id"], 2)
    filed = next(p for p in _changes(c, "applied") if p["task_id"] == chore["id"])
    assert {ch["field"] for ch in filed["changes"]} == {"project_id", "priority"}
    c.post(f"/api/pending-changes/{filed['id']}/undo")
    back = c.get(f"/api/tasks/{chore['id']}").json()
    assert (back["project_id"], back["priority"]) == (None, 4)

    # Nothing new in the Inbox: no model call, and the day's budget is untouched.
    assert c.post("/api/agents/triage/run").json() == {"proposed": 0, "applied": 0}
    assert len(calls) == 1
    triage = next(a for a in c.get("/api/agents").json() if a["key"] == "triage")
    assert triage["budget"]["used"] == 1


def test_triage_waits_without_the_owners_key(fake_model):
    c = _app()
    _add(c, "Something new")
    calls = fake_model(list)
    assert c.post("/api/agents/triage/run").json() == {"proposed": 0, "applied": 0}
    assert calls == []


def test_voice_memos_turn_into_text_and_empty_ones_are_refused():
    c = _app(agent_model="stub")
    files = {"audio": ("memo.webm", b"\x1a\x45\xdf\xa3", "audio/webm")}
    assert c.post("/api/agent/transcribe", files=files).json() == {"text": "Buy oat milk tomorrow"}
    empty = {"audio": ("memo.webm", b"", "audio/webm")}
    assert c.post("/api/agent/transcribe", files=empty).status_code == 422
    assert _app().post("/api/agent/transcribe", files=files).status_code == 409
