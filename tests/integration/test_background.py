"""Background agents through the real app: modes, merges, undo, and voice."""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import UUID

import pytest

from slate.clock import FixedClock
from slate.services import background
from slate.services.background import Suggestion, next_run, similar
from tests.integration.test_api import _client, _container, _sign_in
from tests.integration.test_model_keys import SECRET, provider, save_key
from tests.integration.test_reminders import RecordingSender, _subscribe


def _app(**kw):
    return _app_from(_container(model_key_secret=SECRET, **kw))


def _app_from(container):
    c = _client(container)
    c.__enter__()
    c.app.state.model_key_transport = provider()  # ty: ignore[missing-attribute]
    _sign_in(c)
    # Agents start off; these tests are about what they do once the owner turns them on.
    # The morning plan is on a daily schedule of its own; its tests turn it on.
    for key, info in background.AGENTS.items():
        if not info.schedule_only:
            assert c.patch(f"/api/agents/{key}", json={"enabled": True}).status_code == 200
    return c


def test_a_new_workspaces_agents_start_off_and_none_runs_until_turned_on():
    c = _client(_container(model_key_secret=SECRET))
    c.__enter__()
    _sign_in(c)
    assert {a["key"]: a["enabled"] for a in c.get("/api/agents").json()} == dict.fromkeys(
        background.AGENTS, False
    )
    _add(c, "Return library books")
    _add(c, "return the library books")
    assert c.post("/api/agents/duplicates/run").json()["skipped"] == "off"
    assert _changes(c) == []

    assert c.patch("/api/agents/duplicates", json={"enabled": True}).json()["enabled"] is True
    assert c.post("/api/agents/duplicates/run").json() == {"proposed": 1, "applied": 0}
    assert [a["key"] for a in c.get("/api/agents").json() if a["enabled"]] == ["duplicates"]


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
    assert (
        c.patch("/api/agents/duplicates", json={"mode": "apply_small"}).json()["mode"]
        == "apply_small"
    )
    assert c.post("/api/agents/duplicates/run").json() == {"proposed": 1, "applied": 0}
    assert c.get(f"/api/tasks/{dup['id']}").json()["status"] == "todo"


def test_autonomous_merge_applies_and_undo_restores_both_items():
    c = _app()
    label = c.post("/api/labels", json={"name": "errand"}).json()
    keep = _add(c, "Return library books")
    dup = _add(c, "return the library books", label_ids=[label["id"]])
    c.patch("/api/agents/duplicates", json={"mode": "apply_everything"})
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


def test_triage_suggests_shapes_for_triage_items_that_wait_and_mark_them_triaged(fake_model):
    c = _app()
    assert save_key(c).status_code == 200
    c.patch("/api/agent/settings", json={"instructions": "Kitchen ideas are low priority."})
    home = c.post("/api/areas", json={"name": "Home", "description": "House and yard"}).json()
    project = c.post(
        "/api/projects", json={"name": "Kitchen", "area_id": home["id"], "description": "Remodel"}
    ).json()
    filed = _add(c, "Grout the backsplash", project_id=project["id"])
    idea = _add(c, "kitchen open shelves??")
    chore = _add(c, "tiles", priority=4)
    yard = _add(c, "hose leaks")
    assert not filed["needs_triage"] and idea["needs_triage"] and chore["needs_triage"]
    calls = fake_model(
        lambda: [
            Suggestion(ref=idea["key"], area_id=home["id"], reason="A house idea."),
            Suggestion(
                ref=chore["key"],
                title="Order the backsplash tiles",
                project_id=project["id"],
                priority=2,
                reason="Kitchen work.",
            ),
            # A project the model made up is dropped, and then nothing is left to suggest.
            Suggestion(ref=yard["key"], project_id=filed["id"], reason="Made up."),
            Suggestion(ref=filed["key"], priority=1, reason="Not in Triage."),
        ]
    )
    # Auto mode applies easy changes at once, but a suggestion marks the item triaged,
    # so it waits for the owner.
    c.patch("/api/agents/triage", json={"mode": "apply_small"})
    assert c.post("/api/agents/triage/run").json() == {"proposed": 2, "applied": 0}
    sent = calls[0]
    assert "Kitchen ideas are low priority." in sent
    assert f"- {home['id']} — Home: House and yard" in sent
    assert f"- {project['id']} — Kitchen (area Home): Remodel" in sent
    assert idea["key"] in sent and yard["key"] in sent and filed["key"] not in sent
    shape = next(p for p in _changes(c, "pending") if p["task_id"] == chore["id"])
    assert shape["changes"] == [
        {"field": "title", "from": "tiles", "to": "Order the backsplash tiles"},
        {"field": "project_id", "from": None, "to": "Kitchen"},
        {"field": "priority", "from": "4", "to": "2"},
        {"field": "triage", "from": "Needs triage", "to": "Triaged"},
    ]
    assert c.post(f"/api/pending-changes/{shape['id']}/apply", json={}).status_code == 200
    done = c.get(f"/api/tasks/{chore['id']}").json()
    assert (done["title"], done["project_id"], done["needs_triage"]) == (
        "Order the backsplash tiles",
        project["id"],
        False,
    )
    area = next(p for p in _changes(c, "pending") if p["task_id"] == idea["id"])
    c.post(f"/api/pending-changes/{area['id']}/apply", json={})
    placed = c.get(f"/api/tasks/{idea['id']}").json()
    assert (placed["area_id"], placed["needs_triage"]) == (home["id"], False)

    c.post(f"/api/pending-changes/{shape['id']}/undo")
    back = c.get(f"/api/tasks/{chore['id']}").json()
    assert (back["title"], back["project_id"], back["priority"], back["needs_triage"]) == (
        "tiles",
        None,
        4,
        True,
    )
    # Nothing new in Triage: no model call.
    assert c.post("/api/agents/triage/run").json() == {"proposed": 0, "applied": 0}
    assert len(calls) == 1


def test_triage_waits_without_the_owners_key(fake_model):
    c = _app()
    _add(c, "Something new")
    calls = fake_model(list)
    ran = c.post("/api/agents/triage/run").json()
    assert ran == {"proposed": 0, "applied": 0, "skipped": "no_key"}
    assert calls == []


def test_undoing_a_proposal_returns_the_item_to_how_it_was_when_you_applied_it(fake_model):
    c = _app()
    assert save_key(c).status_code == 200
    chore = _add(c, "Order tiles")
    fake_model(lambda: [Suggestion(ref=chore["key"], priority=2, reason="Kitchen work.")])
    assert c.post("/api/agents/triage/run").json() == {"proposed": 1, "applied": 0}
    [proposal] = _changes(c, "pending")
    # The owner changes the item, then applies the proposal anyway.
    c.patch(f"/api/tasks/{chore['id']}", json={"priority": 4})
    assert c.post(f"/api/pending-changes/{proposal['id']}/apply", json={}).status_code == 200
    assert c.get(f"/api/tasks/{chore['id']}").json()["priority"] == 2
    c.post(f"/api/pending-changes/{proposal['id']}/undo")
    assert c.get(f"/api/tasks/{chore['id']}").json()["priority"] == 4


def _app_with_clock():
    container = _container(model_key_secret=SECRET)
    assert isinstance(container.clock, FixedClock)
    c = _app_from(container)
    assert save_key(c).status_code == 200
    return c, container.clock


def test_voice_memos_turn_into_text_and_empty_ones_are_refused():
    c = _app(agent_model="stub")
    files = {"audio": ("memo.webm", b"\x1a\x45\xdf\xa3", "audio/webm")}
    assert c.post("/api/agent/transcribe", files=files).json() == {"text": "Buy oat milk tomorrow"}
    empty = {"audio": ("memo.webm", b"", "audio/webm")}
    assert c.post("/api/agent/transcribe", files=empty).status_code == 422
    assert _app().post("/api/agent/transcribe", files=files).status_code == 409


BRAIN_DUMP = (
    "thinking we should redo the garden this spring maybe raised beds near the fence "
    "ask Sam about cedar vs pine also drip irrigation?? and move the compost"
)
NOTE = (
    "Redo the garden this spring.\n\n## Ideas\n- Raised beds near the fence\n"
    "- Drip irrigation\n- Move the compost\n\n## Open questions\n- Cedar or pine? Ask Sam."
)


def test_triage_restructures_a_brain_dump_capture_when_it_shapes_it(fake_model):
    c, _ = _app_with_clock()
    dump = _add(c, "garden", description=BRAIN_DUMP)
    short = _add(c, "oat milk", description="the oat one")
    calls = fake_model(
        lambda: [
            Suggestion(ref=dump["key"], title="Garden redo", body=NOTE, reason="A brain dump."),
            # A body for text too short to restructure is ignored; the title still counts.
            Suggestion(ref=short["key"], title="Buy oat milk", body="## Milk", reason="R."),
        ]
    )
    # Auto-apply still asks before rewriting someone's words.
    c.patch("/api/agents/triage", json={"mode": "apply_small"})
    assert c.post("/api/agents/triage/run").json() == {"proposed": 2, "applied": 0}
    assert f"<full_text>{BRAIN_DUMP}</full_text>" in calls[0]
    assert "<full_text>the oat one" not in calls[0]
    shape = next(p for p in _changes(c, "pending") if p["task_id"] == dump["id"])
    assert {ch["field"]: (ch["from"], ch["to"]) for ch in shape["changes"]} == {
        "title": ("garden", "Garden redo"),
        "description": (BRAIN_DUMP, NOTE),
        "triage": ("Needs triage", "Triaged"),
    }
    milk = next(p for p in _changes(c, "pending") if p["task_id"] == short["id"])
    assert "description" not in {ch["field"] for ch in milk["changes"]}
    c.post(f"/api/pending-changes/{shape['id']}/apply", json={})
    item = c.get(f"/api/tasks/{dump['id']}").json()
    assert (item["title"], item["description"], item["needs_triage"]) == (
        "Garden redo",
        NOTE,
        False,
    )


def test_autonomous_triage_rewrites_and_undo_restores_the_words(fake_model):
    c, _ = _app_with_clock()
    dump = _add(c, "garden", description=BRAIN_DUMP)
    fake_model(lambda: [Suggestion(ref=dump["key"], body=NOTE, reason="R.")])
    c.patch("/api/agents/triage", json={"mode": "apply_everything"})
    assert c.post("/api/agents/triage/run").json() == {"proposed": 0, "applied": 1}
    assert c.get(f"/api/tasks/{dump['id']}").json()["description"] == NOTE
    [p] = _changes(c, "applied")
    c.post(f"/api/pending-changes/{p['id']}/undo")
    back = c.get(f"/api/tasks/{dump['id']}").json()
    assert (back["title"], back["description"], back["needs_triage"]) == (
        "garden",
        BRAIN_DUMP,
        True,
    )


def test_next_run_counts_local_hours_across_a_clock_change():
    ny = "America/New_York"
    sat_9am_edt = datetime(2026, 10, 31, 13, 0, tzinfo=UTC)  # New York falls back Nov 1
    assert next_run(sat_9am_edt, 10, ny) == datetime(2026, 10, 31, 14, 0, tzinfo=UTC)
    assert next_run(sat_9am_edt, 8, ny) == datetime(2026, 11, 1, 13, 0, tzinfo=UTC)
    # At the hour itself, the next run is a day later: 9 AM EST, 25 hours on.
    assert next_run(sat_9am_edt, 9, ny) == datetime(2026, 11, 1, 14, 0, tzinfo=UTC)


def test_a_scheduled_agent_runs_at_its_hour_and_not_after_saves():
    c = _app()
    clock = c.app.state.container.clock
    runner = c.app.state.background
    _add(c, "Renew passport")
    _add(c, "renew the passport")
    a = c.patch("/api/agents/duplicates", json={"trigger": "schedule", "hour": 13}).json()
    assert (a["trigger"], a["hour"], a["runs"]) == ("schedule", 13, "Daily at 1 PM")
    [(due, _, _)] = runner.due.values()
    assert due == datetime(2026, 11, 21, 18, 0, tzinfo=UTC)  # 1 PM today in New York

    c.portal.call(runner.run_changed)
    c.portal.call(runner.run_due)
    assert _changes(c) == []
    clock.advance(hours=4)
    c.portal.call(runner.run_due)
    assert [p["origin"] for p in _changes(c, "pending")] == ["duplicates"]
    [(due, _, _)] = runner.due.values()
    assert due == datetime(2026, 11, 22, 18, 0, tzinfo=UTC)

    # Back on save: off the schedule, and the next save runs it.
    c.patch("/api/agents/duplicates", json={"trigger": "save"})
    assert runner.due == {}
    assert c.patch("/api/agents/duplicates", json={"hour": 24}).status_code == 422


def test_a_bulk_add_is_left_alone_and_later_items_are_still_triaged(fake_model, monkeypatch):
    c, clock = _app_with_clock()
    monkeypatch.setattr(background, "BULK_ITEMS", 3)
    c.post("/api/projects", json={"name": "Kitchen"})
    clock.advance(seconds=1)
    for title in ("Order tiles", "Grout the backsplash", "Pick handles", "Paint the hallway"):
        _add(c, title)
    calls = fake_model(list)
    clock.advance(seconds=1)
    for key in ("triage", "duplicates"):
        ran = c.post(f"/api/agents/{key}/run").json()
        assert ran == {"proposed": 0, "applied": 0, "skipped": "bulk"}
    assert calls == [] and _changes(c) == []

    clock.advance(seconds=1)
    new = _add(c, "Call the plumber")
    clock.advance(seconds=1)
    c.post("/api/agents/triage/run")
    assert len(calls) == 1 and new["key"] in calls[0] and "Order tiles" not in calls[0]


def test_triage_reads_every_new_triage_item_in_one_run(fake_model):
    c, clock = _app_with_clock()
    clock.advance(seconds=1)
    added = [_add(c, f"Errand number {n}") for n in range(17)]
    calls = fake_model(list)
    clock.advance(seconds=1)
    c.post("/api/agents/triage/run")
    # More than fit the old batch of 15: none may be left behind and then skipped.
    assert len(calls) == 1 and all(f"{x['key']} " in calls[0] for x in added)


def test_a_failed_triage_call_leaves_the_items_for_the_next_run(monkeypatch):
    c, clock = _app_with_clock()
    clock.advance(seconds=1)
    item = _add(c, "Order tiles")
    calls: list[str] = []

    async def suggest(config, context):
        calls.append(context)
        if len(calls) == 1:
            raise RuntimeError("provider down")
        return [Suggestion(ref=item["key"], priority=2, reason="Kitchen work.")]

    monkeypatch.setattr(background, "suggest", suggest)
    clock.advance(seconds=1)
    failed = c.post("/api/agents/triage/run").json()
    assert failed == {"proposed": 0, "applied": 0, "skipped": "failed"}
    clock.advance(seconds=1)
    assert c.post("/api/agents/triage/run").json() == {"proposed": 1, "applied": 0}
    assert item["key"] in calls[1]


def test_a_run_keeps_a_mode_the_owner_changed_while_the_model_was_thinking(monkeypatch):
    c, clock = _app_with_clock()
    clock.advance(seconds=1)
    item = _add(c, "Order tiles")
    container = c.app.state.container
    ws = UUID(c.get("/api/me").json()["workspace_id"])

    async def suggest(config, context):
        # The owner flips two agents in Settings during the model call.
        await background.configure(container, ws, "triage", mode="ask_first")
        await background.configure(
            container, ws, "gardener", mode="apply_everything", trigger="schedule"
        )
        return [Suggestion(ref=item["key"], priority=2, reason="Kitchen work.")]

    monkeypatch.setattr(background, "suggest", suggest)
    c.patch("/api/agents/triage", json={"mode": "apply_everything"})
    clock.advance(seconds=1)
    # It acts on the mode as it is now, and writes neither agent's settings back.
    assert c.post("/api/agents/triage/run").json() == {"proposed": 1, "applied": 0}
    agents = {a["key"]: a for a in c.get("/api/agents").json()}
    assert agents["triage"]["mode"] == "ask_first"
    # Settings tells the owner which agents send what they read to the AI provider.
    assert {k for k, a in agents.items() if a["uses_model"]} == {
        "triage",
        "gardener",
        "plan",
    }
    assert (agents["gardener"]["mode"], agents["gardener"]["trigger"]) == (
        "apply_everything",
        "schedule",
    )


def test_triage_never_rewrites_text_it_could_not_read_in_full(fake_model):
    c, _ = _app_with_clock()
    long = _add(c, "garden", description=BRAIN_DUMP + " more thoughts" * 400)
    assert len(long["description"]) > background.REWRITE_MAX_CHARS
    calls = fake_model(lambda: [Suggestion(ref=long["key"], body=NOTE, reason="R.")])
    assert c.post("/api/agents/triage/run").json() == {"proposed": 0, "applied": 0}
    assert "<full_text>" not in calls[0]


def test_a_rewrite_is_refused_once_the_owner_has_edited_the_item_and_an_applied_one_undoes(
    fake_model,
):
    c, clock = _app_with_clock()
    dump = _add(c, "garden", description=BRAIN_DUMP)
    other = _add(c, "patio", description=BRAIN_DUMP)
    fake_model(
        lambda: [
            Suggestion(ref=x["key"], title="Redo", body=NOTE, reason="A brain dump.")
            for x in (dump, other)
        ]
    )
    assert c.post("/api/agents/triage/run").json() == {"proposed": 2, "applied": 0}
    stale, fresh = sorted(_changes(c, "pending"), key=lambda p: p["task_id"] != dump["id"])
    clock.advance(minutes=5)
    mine = BRAIN_DUMP + " and a pond"
    c.patch(f"/api/tasks/{dump['id']}", json={"description": mine})
    r = c.post(f"/api/pending-changes/{stale['id']}/apply", json={})
    assert r.status_code == 409 and "edited" in r.json()["detail"]
    assert c.get(f"/api/tasks/{dump['id']}").json()["description"] == mine

    applied = c.post(f"/api/pending-changes/{fresh['id']}/apply", json={}).json()
    assert applied["undoable"] is True and applied["auto_applied"] is False
    c.post(f"/api/pending-changes/{fresh['id']}/undo")
    back = c.get(f"/api/tasks/{other['id']}").json()
    assert (back["title"], back["description"]) == ("patio", BRAIN_DUMP)


def test_changing_the_time_zone_moves_a_daily_agents_hour():
    c, _ = _app_with_clock()
    c.patch("/api/agents/triage", json={"trigger": "schedule", "hour": 8})
    runner = c.app.state.background
    [(_, _, zone)] = runner.due.values()
    assert zone == "America/New_York"
    c.patch("/api/settings", json={"timezone": "Europe/Berlin"})
    [(_, _, zone)] = runner.due.values()
    assert zone == "Europe/Berlin"


def test_an_agent_that_is_off_never_runs_and_keeps_its_mode_for_when_it_is_back_on(fake_model):
    c, clock = _app_with_clock()
    runner = c.app.state.background
    assert save_key(c).status_code == 200
    clock.advance(seconds=1)
    item = _add(c, "Order tiles")
    calls = fake_model(lambda: [Suggestion(ref=item["key"], priority=2, reason="Kitchen work.")])
    c.patch("/api/agents/triage", json={"mode": "apply_everything"})
    off = c.patch("/api/agents/triage", json={"enabled": False}).json()
    assert (off["enabled"], off["mode"]) == (False, "apply_everything")

    # Not after a save, and not on Run now: nothing is sent to the model.
    for key in ("duplicates", "gardener"):
        c.patch(f"/api/agents/{key}", json={"enabled": False})
    c.portal.call(runner.run_changed)
    ran = c.post("/api/agents/triage/run").json()
    assert ran == {"proposed": 0, "applied": 0, "skipped": "off"}
    assert calls == [] and _changes(c) == []

    # Nor at its hour, on a schedule set while it is off.
    c.patch("/api/agents/triage", json={"trigger": "schedule", "hour": 13})
    assert runner.due == {}
    clock.advance(days=2)
    c.portal.call(runner.run_due)
    assert calls == []

    # Back on: the mode it had, and the next due hour from now, not the two days missed.
    on = c.patch("/api/agents/triage", json={"enabled": True}).json()
    assert (on["enabled"], on["mode"]) == (True, "apply_everything")
    [(due, _, _)] = runner.due.values()
    assert due > clock.now()
    c.portal.call(runner.run_due)
    assert calls == []
    assert c.post("/api/agents/triage/run").json() == {"proposed": 0, "applied": 1}
    assert len(calls) == 1


def test_turning_an_agent_off_during_a_model_call_drops_what_the_model_answered(monkeypatch):
    c, clock = _app_with_clock()
    clock.advance(seconds=1)
    item = _add(c, "Order tiles")
    container = c.app.state.container
    ws = UUID(c.get("/api/me").json()["workspace_id"])

    async def suggest(config, context):
        await background.configure(container, ws, "triage", enabled=False)
        return [Suggestion(ref=item["key"], priority=2, reason="Kitchen work.")]

    monkeypatch.setattr(background, "suggest", suggest)
    c.patch("/api/agents/triage", json={"mode": "apply_everything"})
    clock.advance(seconds=1)
    assert c.post("/api/agents/triage/run").json() == {"proposed": 0, "applied": 0}
    assert _changes(c) == [] and c.get(f"/api/tasks/{item['id']}").json()["priority"] != 2
    triage = next(a for a in c.get("/api/agents").json() if a["key"] == "triage")
    assert triage["enabled"] is False


@pytest.fixture
def fake_schedule(monkeypatch):
    calls: list[str] = []

    def install(make):
        async def schedule(config, context):
            calls.append(context)
            return make()

        monkeypatch.setattr(background, "schedule", schedule)
        return calls

    return install


def _plan(c) -> dict:
    return next(a for a in c.get("/api/agents").json() if a["key"] == "plan")


def test_the_morning_plan_runs_once_a_day_and_takes_the_owners_instructions(fake_schedule):
    c, _ = _app_with_clock()
    runner = c.app.state.background
    assert {k: _plan(c)[k] for k in ("enabled", "mode", "trigger", "hour", "runs")} == {
        "enabled": False,
        "mode": "ask_first",
        "trigger": "schedule",
        "hour": 7,
        "runs": "Daily at 7 AM",
    }
    assert (_plan(c)["schedule_only"], _plan(c)["instructions"]) == (True, "")
    assert runner.due == {}
    on = c.patch("/api/agents/plan", json={"enabled": True, "instructions": " Errands first. "})
    assert on.json()["instructions"] == "Errands first."
    [(due, _, _)] = runner.due.values()
    assert due == datetime(2026, 11, 22, 12, 0, tzinfo=UTC)  # 7 AM tomorrow in New York
    # It never runs after a save; every agent that asks the model takes instructions,
    # the duplicate check (no model) does not.
    assert c.patch("/api/agents/plan", json={"trigger": "save"}).status_code == 404
    assert c.patch("/api/agents/duplicates", json={"instructions": "x"}).status_code == 404
    assert c.patch("/api/agents/plan", json={"hour": 6}).json()["instructions"] == "Errands first."

    # Nothing due: the model is not asked.
    calls = fake_schedule(list)
    _add(c, "Next week", due_date="2026-11-28")
    assert c.post("/api/agents/plan/run").json() == {"proposed": 0, "applied": 0}
    assert calls == []


def test_the_morning_plan_puts_what_is_due_into_free_time_or_moves_it_and_undo_reverts(
    fake_schedule,
):
    sender = RecordingSender()
    c = _app_from(_container(model_key_secret=SECRET, push_sender=sender))
    assert save_key(c).status_code == 200 and _subscribe(c).status_code < 300
    # Saturday 9:00 in New York. The day runs 8 to 6, chores take 10 to 12, lunch is a block.
    chores = {"label": "Chores", "days": [5], "start": "10:00", "end": "12:00"}
    hours = {"day_start": "08:00", "day_end": "18:00", "unavailable": [chores]}
    assert c.patch("/api/settings", json=hours).status_code == 200
    c.patch("/api/agent/settings", json={"instructions": "Money things come first."})
    c.patch("/api/agents/plan", json={"enabled": True, "instructions": "Errands before noon."})
    today = "2026-11-21"
    _add(c, "Lunch", due_date=today, due_time="12:30", duration_minutes=60)
    rent = _add(c, "Pay rent", due_date="2026-11-19", priority=1, duration_minutes=45)
    plumber = _add(c, "Call the plumber", due_date=today)
    passport = _add(c, "Renew passport", due_date=today)
    photos = _add(c, "Sort photos", due_date=today, priority=4)
    desk = _add(c, "Tidy desk", due_date=today)
    # Not the plan's: it repeats, it has a time today, or it is not due yet.
    plants = c.post("/api/tasks/quick-add", json={"text": "Water plants every day"}).json()
    assert plants["due_date"] == today and plants["recurrence"]
    stretch = _add(c, "Stretch", due_date=today, due_time="07:00")
    later = _add(c, "Book flights", due_date="2026-11-22")
    # An appointment's time is fixed, even when it is overdue or has no time yet.
    haircut = _add(c, "Haircut", due_date="2026-11-20", due_time="15:00", appointment=True)
    dentist = _add(c, "Dentist", due_date=today, appointment=True)
    # A deadline does not move: these two can be planned today but not moved past it.
    taxes = _add(c, "File taxes", due_date=today, deadline="2026-11-24", priority=4)
    visa = _add(c, "Send visa form", due_date="2026-11-20", deadline="2026-11-20", priority=4)

    slot = background.Slot
    calls = fake_schedule(
        lambda: [
            slot(ref=rent["key"], start="09:00", reason="Overdue and urgent."),
            # 15 minutes are left before chores, so this goes to the next free time.
            slot(ref=plumber["key"], start="09:45", minutes=20, reason="Short call."),
            # Inside chores: moved to the first free time after it that is long enough.
            slot(ref=passport["key"], start="10:30", reason="Errand."),
            slot(ref=photos["key"], move_to="2026-11-23", reason="Can wait."),
            # Dropped: a move to today, an item it was not given, and one it made up.
            slot(ref=desk["key"], move_to=today, reason="No."),
            slot(ref=later["key"], start="14:00", reason="No."),
            slot(ref="SLT-999", start="15:00", reason="No."),
            slot(ref=haircut["key"], start="16:00", reason="No."),
            # Dropped: past the deadline. Kept: a move up to and including it.
            slot(ref=visa["key"], move_to="2026-11-22", reason="No."),
            slot(ref=taxes["key"], move_to="2026-11-24", reason="Due Tuesday."),
        ]
    )
    assert c.post("/api/agents/plan/run").json() == {"proposed": 5, "applied": 0}
    [sent] = calls
    assert "<how_i_work>\nMoney things come first." in sent
    assert "<plan_instructions>\nErrands before noon." in sent
    assert "<today>Saturday 2026-11-21, now 09:00</today>" in sent
    assert "<free_times>\n- 09:00 to 10:00\n- 12:00 to 12:30\n- 13:30 to 18:00\n" in sent
    assert "- 10:00 to 12:00 Chores" in sent
    assert f"- {rent['key']} priority 1, 2 days overdue, 45 minutes, project none: Pay rent" in sent
    assert f"- {plumber['key']} priority 0, due today, no duration, project none" in sent
    assert (
        f"- {taxes['key']} priority 4, due today, no duration, "
        "deadline 2026-11-24 (in 3 days), project none: File taxes"
    ) in sent
    assert "1 day overdue, no duration, deadline 2026-11-20 (passed 1 day ago), " in sent
    for other in (plants, stretch, later, haircut, dentist):
        assert other["key"] not in sent

    pending = [p for p in _changes(c, "pending") if p["origin"] == "plan"]
    assert [(p["task_id"], p["plan"]) for p in pending] == [
        (rent["id"], {"date": today, "start": "09:00", "minutes": 45}),
        (plumber["id"], {"date": today, "start": "12:00", "minutes": 20}),
        (passport["id"], {"date": today, "start": "13:30", "minutes": 30}),
        (photos["id"], {"date": today, "move_to": "2026-11-23"}),
        (taxes["id"], {"date": today, "move_to": "2026-11-24"}),
    ]
    assert pending[0]["summary"] == f"9am {rent['key']}: Pay rent"
    assert pending[0]["changes"] == [{"field": "due", "from": "Nov 19", "to": "today 9am"}]
    assert pending[3]["summary"] == f"Move {photos['key']} to Mon Nov 23: Sort photos"
    [(_, push)] = sender.sent
    assert (push.title, push.target) == ("Today's plan", "/")
    assert push.body == (
        "Your plan for today is ready to look over: 3 with a time and 2 moved to a later day."
    )

    # Accepting gives the item its time; Undo puts it back as it was.
    def item(x) -> tuple:
        got = c.get(f"/api/tasks/{x['id']}").json()
        return got["due_date"], got["due_time"], got["duration_minutes"]

    for p in pending[:2]:
        assert c.post(f"/api/pending-changes/{p['id']}/apply", json={}).json()["undoable"]
    assert item(rent) == (today, "09:00:00", 45)
    assert item(plumber) == (today, "12:00:00", 20)
    for p in pending[:2]:
        assert c.post(f"/api/pending-changes/{p['id']}/undo").json()["status"] == "undone"
    assert item(rent) == ("2026-11-19", None, 45)
    assert item(plumber) == (today, None, None)

    # A new plan replaces what was not answered. Set to apply, it changes the items itself.
    c.patch("/api/agents/plan", json={"mode": "apply_everything"})
    fake_schedule(lambda: [slot(ref=passport["key"], start="14:00", reason="After lunch.")])
    assert c.post("/api/agents/plan/run").json() == {"proposed": 0, "applied": 1}
    assert [p for p in _changes(c, "pending") if p["origin"] == "plan"] == []
    assert item(passport) == (today, "14:00:00", 30) and item(photos) == (today, None, None)
    [applied] = [p for p in _changes(c, "applied") if p["origin"] == "plan"]
    assert applied["undoable"] and applied["plan"]["start"] == "14:00"
    assert sender.sent[-1][1].body == "Your plan for today is on your calendar: 1 with a time."


def test_the_morning_plan_uses_an_unavailable_time_on_a_day_it_is_skipped(fake_schedule):
    c = _app_from(_container(model_key_secret=SECRET))
    assert save_key(c).status_code == 200
    # Saturday 9:00 in New York, and chores from 10 to 12 are skipped today.
    today = "2026-11-21"
    chores = {"label": "Chores", "days": [5], "start": "10:00", "end": "12:00"}
    chores["skip"] = [{"start": today, "end": today}]
    c.patch("/api/settings", json={"day_start": "08:00", "unavailable": [chores]})
    c.patch("/api/agents/plan", json={"enabled": True})
    passport = _add(c, "Renew passport", due_date=today)
    calls = fake_schedule(
        lambda: [background.Slot(ref=passport["key"], start="10:30", reason="Errand.")]
    )
    assert c.post("/api/agents/plan/run").json() == {"proposed": 1, "applied": 0}
    assert (
        "<free_times>\n- 09:00 to 18:00\n</free_times>\n<unavailable>\n</unavailable>" in calls[0]
    )
    [p] = [p for p in _changes(c, "pending") if p["origin"] == "plan"]
    assert p["plan"] == {"date": today, "start": "10:30", "minutes": 30}


@pytest.fixture
def fake_gardener(monkeypatch):
    calls: list[str] = []

    def install(make):
        async def tend(config, context):
            calls.append(context)
            return make(context)

        monkeypatch.setattr(background, "tend", tend)
        return calls

    return install


def _keys_sent(context: str) -> set[str]:
    return {line.split()[1] for line in context.splitlines() if line.startswith("- SLT-")}


def test_the_gardener_checks_what_changed_by_the_rules_and_leaves_triage_to_triage(
    fake_model, fake_gardener
):
    c, clock = _app_with_clock()
    c.patch("/api/agent/settings", json={"instructions": "Kitchen tasks start with Kitchen:."})
    c.patch("/api/agents/gardener", json={"instructions": "Never touch errands."})
    kitchen = c.post("/api/projects", json={"name": "Kitchen", "description": "The remodel"}).json()
    errand = c.post("/api/labels", json={"name": "errand"}).json()
    clock.advance(seconds=1)
    c.post("/api/agents/gardener/run")  # the first pass over what exists: nothing yet
    clock.advance(seconds=1)
    handles = _add(c, "cabinet handles", project_id=kitchen["id"])
    faucet = _add(c, "Kitchen: swap the faucet", project_id=kitchen["id"])
    booking = _add(
        c,
        "book the hotel for our anniversary",
        description="Confirm the budget first.",
        project_id=kitchen["id"],
    )
    capture = _add(c, "tiles??")  # in Triage: Triage's, not the gardener's
    shaped = _add(c, "grout")
    # Triage shapes one item on its own; the gardener must not second-guess it.
    fake_model(
        lambda: [
            Suggestion(ref=shaped["key"], title="grout it", project_id=kitchen["id"], reason="r")
        ]
    )
    c.patch("/api/agents/triage", json={"mode": "apply_everything"})
    clock.advance(seconds=1)
    assert c.post("/api/agents/triage/run").json()["applied"] == 1

    calls = fake_gardener(
        lambda _: [
            background.Fix(
                ref=handles["key"], title="Kitchen: cabinet handles", reason="Kitchen: rule."
            ),
            background.Fix(ref=faucet["key"], label_ids=[errand["id"]], reason="An errand."),
            # A rewrite to match the description: the title wins, so nothing is proposed.
            background.Fix(
                ref=booking["key"], title="confirm the budget before booking", reason="Desc."
            ),
            background.Fix(ref=capture["key"], title="Not sent", reason="Not sent."),
        ]
    )
    c.patch("/api/agents/gardener", json={"mode": "apply_small"})
    clock.advance(seconds=1)
    # In auto, a label applies at once; a rename waits in Review.
    assert c.post("/api/agents/gardener/run").json() == {"proposed": 1, "applied": 1}
    [sent] = calls
    assert "Kitchen tasks start with Kitchen:." in sent and "Never touch errands." in sent
    assert f"- {kitchen['id']} — Kitchen: The remodel" in sent
    assert _keys_sent(sent) == {handles["key"], faucet["key"], booking["key"]}
    [rename] = _changes(c, "pending")
    assert (rename["origin"], rename["task_id"]) == ("gardener", handles["id"])
    assert rename["changes"] == [
        {"field": "title", "from": "cabinet handles", "to": "Kitchen: cabinet handles"}
    ]
    assert c.get(f"/api/tasks/{faucet['id']}").json()["label_ids"] == [errand["id"]]

    # Nothing changed since: no model call.
    clock.advance(seconds=1)
    assert c.post("/api/agents/gardener/run").json() == {"proposed": 0, "applied": 0}
    assert len(calls) == 1
    # The owner edits the item it changed: that one is checked again.
    clock.advance(seconds=1)
    c.patch(f"/api/tasks/{faucet['id']}", json={"title": "swap faucet"})
    clock.advance(seconds=1)
    c.post("/api/agents/gardener/run")
    assert _keys_sent(calls[1]) == {faucet["key"]}


def test_every_title_the_gardener_proposes_has_the_prefix_the_naming_rules_give(fake_gardener):
    c, clock = _app_with_clock()
    rules = "Use lowercase names with these prefixes:\n- task: compare cleaner options\n"
    c.patch("/api/agent/settings", json={"instructions": rules + "- task(recurring): x"})
    home = c.post("/api/areas", json={"name": "Home"}).json()["id"]
    clock.advance(seconds=1)
    c.post("/api/agents/gardener/run")
    clock.advance(seconds=1)
    event = _add(c, "task(event): participate in family book challenge", area_id=home)
    hamilton = _add(c, "task(from-hamilton): check the volvo expiry dates", area_id=home)
    bare = _add(c, "Draft a monthly plan", area_id=home)
    stale = _add(c, "task(recurring): renew the library card", area_id=home)
    gutters = c.post("/api/tasks/quick-add", json={"text": "clean gutters every day"}).json()
    c.patch(f"/api/tasks/{gutters['id']}", json={"area_id": home, "needs_triage": False})
    proposed = {
        event["key"]: "participate in the family book challenge",  # strips task(event):
        hamilton["key"]: "task: check the volvo expiry dates",  # swaps task(from-hamilton):
        bare["key"]: "draft a monthly plan",  # adds none
        stale["key"]: "task(recurring): renew the library card soon",  # it does not repeat
        gutters["key"]: "task: clean the gutters",  # it repeats
    }
    fake_gardener(
        lambda _: [background.Fix(ref=k, title=v, reason="r") for k, v in proposed.items()]
    )
    clock.advance(seconds=1)
    c.post("/api/agents/gardener/run")
    renamed = {p["task_id"]: p["changes"][0]["to"] for p in _changes(c, "pending")}
    assert renamed == {
        event["id"]: "task(event): participate in the family book challenge",
        bare["id"]: "task: draft a monthly plan",
        stale["id"]: "task: renew the library card soon",
        gutters["id"]: "task(recurring): clean the gutters",
    }  # the task(from-hamilton): item keeps its title, so nothing is proposed for it


def test_the_gardener_waits_while_its_proposals_fill_review_and_forgets_nothing(
    fake_gardener, monkeypatch
):
    monkeypatch.setattr(background, "GARDEN_OPEN", 1)
    c, clock = _app_with_clock()
    clock.advance(seconds=1)
    c.post("/api/agents/gardener/run")
    clock.advance(seconds=1)
    first = _add(c, "first thing", area_id=c.post("/api/areas", json={"name": "Home"}).json()["id"])
    calls = fake_gardener(
        lambda ctx: [
            background.Fix(ref=line.split()[1], title=f"Home: {line.split(': ')[-1]}", reason="r")
            for line in ctx.splitlines()
            if line.startswith("- SLT-")
        ]
    )
    clock.advance(seconds=1)
    assert c.post("/api/agents/gardener/run").json() == {"proposed": 1, "applied": 0}
    home = c.get(f"/api/tasks/{first['id']}").json()["area_id"]
    clock.advance(seconds=1)
    second = _add(c, "second thing", area_id=home)
    clock.advance(seconds=1)
    full = c.post("/api/agents/gardener/run").json()
    assert full == {"proposed": 0, "applied": 0, "skipped": "review_full"}
    assert len(calls) == 1
    [waiting] = _changes(c, "pending")
    c.post(f"/api/pending-changes/{waiting['id']}/dismiss")
    clock.advance(seconds=1)
    assert c.post("/api/agents/gardener/run").json() == {"proposed": 1, "applied": 0}
    assert _keys_sent(calls[1]) == {second["key"]}


def test_a_rule_change_checks_every_item_once_a_batch_per_run(fake_gardener, monkeypatch):
    monkeypatch.setattr(background, "GARDEN_BATCH", 2)
    c, clock = _app_with_clock()
    home = c.post("/api/areas", json={"name": "Home"}).json()
    items = [_add(c, f"chore {n}", area_id=home["id"]) for n in range(3)]
    keys = [x["key"] for x in items]
    calls = fake_gardener(lambda _: [])
    clock.advance(seconds=1)
    for _ in range(3):
        c.post("/api/agents/gardener/run")
        clock.advance(seconds=1)
    # Oldest first, two a run, then nothing left to ask about.
    assert [_keys_sent(x) for x in calls] == [set(keys[:2]), {keys[2]}]

    c.patch("/api/agent/settings", json={"instructions": "Chores get a verb."})
    clock.advance(seconds=1)
    c.post("/api/agents/gardener/run")
    assert _keys_sent(calls[2]) == set(keys[:2])


def test_the_gardener_runs_minutes_after_writes_settle_not_with_the_other_agents(
    fake_gardener,
):
    c, clock = _app_with_clock()
    runner = c.app.state.background
    calls = fake_gardener(lambda _: [])
    home = c.post("/api/areas", json={"name": "Home"}).json()
    clock.advance(seconds=1)
    _add(c, "chore", area_id=home["id"])
    c.portal.call(runner.run_changed)
    assert calls == []
    c.portal.call(lambda: runner.run_changed(settles=True))
    assert len(calls) == 1
    # It decides itself whether to look, so an edit to How I work alone starts a pass.
    c.patch("/api/agent/settings", json={"instructions": "Chores get a verb."})
    clock.advance(seconds=1)
    c.portal.call(lambda: runner.run_changed(settles=True))
    assert len(calls) == 2
    assert c.app.state.container.settle_debounce < 5 * 60  # inside Neon's idle window
