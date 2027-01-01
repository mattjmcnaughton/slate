"""Agent access through the real app: MCP, the sidebar (stub model), Pending changes."""

from __future__ import annotations

import io
import json
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from slate.app import create_app
from slate.auth import FakeOAuthProvider, Identity
from tests.integration.test_api import ISSUER, _container, _key, _sign_in

CATALOG = {
    "get_overview",
    "rank_task",
    "rank_project",
    "find_tasks",
    "get_task",
    "list_pending_changes",
    "list_activity",
    "save_tasks",
    "complete_task",
    "reopen_task",
    "delete_task",
    "merge_tasks",
    "add_comment",
    "save_project",
    "save_area",
    "save_label",
    "my_queue",
    "claim",
    "edit_comment",
    "delete_record",
    "archive_record",
    "save_settings",
    "save_background_agent",
    "run_background_agent",
    "review_pending_change",
    "restore_task",
    "find_events",
    "get_free_busy",
    "find_finished",
    "save_event",
    "delete_event",
}


def _client(**kw) -> TestClient:
    container = _container(agent_model="stub", **kw)
    return TestClient(create_app(container, serve_frontend=False))


@pytest.fixture
def client():
    with _client() as c:
        _sign_in(c)
        yield c


def mcp(c: TestClient, key: dict, method: str, params: dict | None = None):
    r = c.post(
        "/mcp",
        headers={**key, "Accept": "application/json, text/event-stream"},
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
    )
    return r


def call(c: TestClient, key: dict, name: str, args: dict) -> dict:
    r = mcp(c, key, "tools/call", {"name": name, "arguments": args})
    assert r.status_code == 200, r.text
    body = r.json()["result"]
    assert not body.get("isError"), body
    return body["structuredContent"]


def _set(c: TestClient, **settings) -> None:
    assert c.patch("/api/agent/settings", json=settings).status_code == 200


def _clients(c: TestClient, mode: str) -> None:
    """Set every MCP client's own mode, as the owner does in Settings."""
    for agent in c.get("/api/mcp-agents").json():
        r = c.patch(f"/api/mcp-agents/{agent['id']}", json={"mode": mode})
        assert r.status_code == 200, r.text


def _tasks(c: TestClient) -> list[str]:
    return [t["title"] for t in c.get("/api/tasks", params={"include_closed": True}).json()]


def test_mcp_needs_an_mcp_key_and_mcp_keys_stay_off_rest(client):
    rest, key = _key(client), _key(client, "mcp")
    assert mcp(client, rest, "tools/list").status_code == 401
    assert mcp(client, {}, "tools/list").status_code == 401
    assert client.get("/api/tasks", headers=key).status_code == 403
    r = mcp(client, key, "tools/list")
    assert r.status_code == 200
    tools = {t["name"]: t for t in r.json()["result"]["tools"]}
    assert set(tools) == CATALOG
    assert tools["delete_task"]["annotations"]["destructiveHint"] is True
    assert tools["get_overview"]["annotations"]["readOnlyHint"] is True
    # Revoking takes effect on the next call.
    key_id = next(k["id"] for k in client.get("/api/api-keys").json() if k["kind"] == "mcp")
    client.delete(f"/api/api-keys/{key_id}")
    assert mcp(client, key, "tools/list").status_code == 401


def test_suggest_mode_pends_and_only_a_browser_applies_once(client):
    key, rest = _key(client, "mcp"), _key(client)
    before = _tasks(client)
    out = call(client, key, "save_tasks", {"tasks": [{"title": "Buy milk", "due_string": "fri"}]})
    assert out["outcome"] == "pending" and len(out["pending_change_ids"]) == 1
    assert _tasks(client) == before
    [pending] = client.get("/api/pending-changes").json()
    assert pending["origin"] == "mcp" and pending["summary"] == "New task: Buy milk"
    # The due date was resolved when drafted (Sat Nov 21 -> Fri Nov 27).
    assert pending["input"]["tasks"][0]["due_date"] == "2026-11-27"
    pid = pending["id"]
    assert (
        client.post(f"/api/pending-changes/{pid}/apply", json={}, headers=rest).status_code == 403
    )
    edited = {"tasks": [{**pending["input"]["tasks"][0], "title": "Buy oat milk"}]}
    r = client.post(f"/api/pending-changes/{pid}/apply", json={"input": edited})
    assert r.status_code == 200 and r.json()["status"] == "applied"
    assert client.post(f"/api/pending-changes/{pid}/apply", json={}).json()["status"] == "applied"
    assert _tasks(client).count("Buy oat milk") == 1 and "Buy milk" not in _tasks(client)
    assert client.get("/api/pending-changes").json() == []


def test_apply_mode_runs_writes_and_trashes_items_with_an_undo(client):
    key = _key(client, "mcp")
    _clients(client, "apply_everything")
    made = call(
        client, key, "save_tasks", {"tasks": [{"title": "Call Sam", "duration_minutes": 20}]}
    )
    assert made["outcome"] == "applied" and made["tasks"][0]["duration_minutes"] == 20
    ref = made["tasks"][0]["key"]
    # 0 removes a duration; leaving it out keeps it.
    kept = call(client, key, "save_tasks", {"tasks": [{"ref": ref, "priority": 2}]})
    assert kept["tasks"][0]["duration_minutes"] == 20
    gone = call(client, key, "save_tasks", {"tasks": [{"ref": ref, "duration_minutes": 0}]})
    assert gone["tasks"][0]["duration_minutes"] is None
    assert call(client, key, "complete_task", {"ref": ref})["tasks"][0]["status"] == "done"
    # A delete goes straight to the Trash, kept in Review with an Undo that restores it.
    trashed = call(client, key, "delete_task", {"ref": ref})
    assert trashed["outcome"] == "applied"
    assert "Call Sam" not in _tasks(client)
    assert [x["title"] for x in client.get("/api/trash").json()] == ["Call Sam"]
    kept = _review(client, trashed["pending_change_ids"][0])
    assert (kept["status"], kept["auto_applied"], kept["undoable"]) == ("applied", True, True)
    _undo(client, kept["id"])
    assert "Call Sam" in _tasks(client) and client.get("/api/trash").json() == []
    # An agent cannot change the mode: there is no tool, and keys get 403.
    assert (
        client.patch(
            "/api/agent/settings", json={"mode": "ask_first"}, headers=_key(client)
        ).status_code
        == 403
    )


def test_tool_rejections_do_not_store_anything(client):
    key = _key(client, "mcp")
    r = mcp(client, key, "tools/call", {"name": "complete_task", "arguments": {"ref": "SLT-999"}})
    assert r.json()["result"]["isError"] is True
    assert client.get("/api/pending-changes").json() == []


def test_save_tasks_saves_the_good_items_and_lists_the_bad_ones(client):
    key = _key(client, "mcp")
    ghost = "00000000-0000-0000-0000-000000000001"
    batch = [
        {"title": "Copy A"},
        {"title": "Copy B", "repeat_string": "every blorp"},
        {"title": "Copy C"},
        {"title": "Copy D", "project_id": ghost},
    ]
    # Suggest mode drafts the good items and reports the bad ones.
    out = call(client, key, "save_tasks", {"tasks": batch})
    assert out["outcome"] == "pending" and len(out["pending_change_ids"]) == 2
    assert [f["index"] for f in out["failed"]] == [1, 3]
    _clients(client, "apply_everything")
    out = call(client, key, "save_tasks", {"tasks": batch})
    assert out["outcome"] == "applied"
    assert [t["title"]["untrusted"] for t in out["tasks"]] == ["Copy A", "Copy C"]
    [blorp, unknown] = out["failed"]
    assert blorp["index"] == 1 and blorp["title"] == {"untrusted": "Copy B"}
    assert "repeat rule" in blorp["error"]["untrusted"]
    assert unknown["index"] == 3 and "project" in unknown["error"]["untrusted"].lower()
    titles = _tasks(client)
    assert "Copy B" not in titles and "Copy D" not in titles
    # When nothing can be saved the call fails with every reason.
    r = mcp(
        client,
        key,
        "tools/call",
        {"name": "save_tasks", "arguments": {"tasks": [batch[1], batch[3]]}},
    )
    body = r.json()["result"]
    assert body["isError"] is True
    assert "Item 0" in json.dumps(body) and "Item 1" in json.dumps(body)


def test_pending_changes_are_per_workspace():
    other = Identity(issuer=ISSUER, subject="google-oauth2|you", name="You")
    container = _container(agent_model="stub")
    oauth = container.oauth
    assert isinstance(oauth, FakeOAuthProvider)
    with TestClient(create_app(container, serve_frontend=False)) as c:
        _sign_in(c)
        out = call(c, _key(c, "mcp"), "save_tasks", {"tasks": [{"title": "Mine"}]})
        pid = out["pending_change_ids"][0]
        out = c.post("/auth/signout", follow_redirects=False)
        oauth.end_session(out.headers["location"])
        oauth.identity = other
        _sign_in(c)
        assert c.get("/api/pending-changes").json() == []
        assert c.post(f"/api/pending-changes/{pid}/apply", json={}).status_code == 404
        assert c.post(f"/api/pending-changes/{pid}/dismiss").status_code == 404


def _events(text: str) -> list[tuple[str, dict]]:
    out = []
    for frame in text.split("\n\n"):
        lines = dict(line.split(": ", 1) for line in frame.splitlines() if ": " in line)
        if "event" in lines:
            out.append((lines["event"], json.loads(lines["data"])))
    return out


def _send(
    c: TestClient, content: str, files: list | None = None, conversation_id: str | None = None
):
    data = {"content": content}
    if conversation_id is not None:
        data["conversation_id"] = conversation_id
    return c.post("/api/agent/messages", data=data, files=files or [])


def _done(r) -> dict:
    assert r.status_code == 200, r.text
    name, data = _events(r.text)[-1]
    assert name == "done", data
    return data


def _messages(c: TestClient, conversation_id: str) -> list[dict]:
    return c.get(f"/api/agent/conversations/{conversation_id}").json()["messages"]


def test_sidebar_is_off_until_enabled_and_drafts_cards(client):
    assert _send(client, "hi").status_code == 409
    _set(client, enabled=True)
    r = _send(client, "Add these:\n- Pick the tile\n- Send the deposit")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    # A reply is never compressed: it must arrive as it is written, not when a buffer fills.
    assert "content-encoding" not in r.headers
    events = _events(r.text)
    names = [e for e, _ in events]
    assert names[-1] == "done" and names.count("pending_change") == 2
    cards = [d for e, d in events if e == "pending_change"]
    assert [c["summary"] for c in cards] == [
        "New task: Pick the tile",
        "New task: Send the deposit",
    ]
    assert "Pick the tile" not in _tasks(client)
    convo = _messages(client, events[-1][1]["conversation_id"])
    assert [m["role"] for m in convo] == ["owner", "agent"]
    assert sorted(convo[1]["pending_change_ids"]) == sorted(c["id"] for c in cards)
    # API keys cannot use the sidebar.
    assert client.get("/api/agent/conversations", headers=_key(client)).status_code == 403


def test_sidebar_apply_mode_applies_and_reports(client):
    _set(client, enabled=True, mode="apply_everything")
    ref = client.post("/api/tasks", json={"title": "Stretch"}).json()["key"]
    events = _events(_send(client, f"please complete {ref}").text)
    applied = [d for e, d in events if e == "applied"]
    assert applied and applied[0]["tool"] == "complete_task"
    assert client.get(f"/api/tasks/{ref}").json()["status"] == "done"


def test_sidebar_images_are_validated_and_reach_the_model(client):
    _set(client, enabled=True)
    buf = io.BytesIO()
    Image.new("RGB", (40, 30), "white").save(buf, format="PNG")
    r = _send(client, "", files=[("images", ("note.png", buf.getvalue(), "image/png"))])
    events = _events(r.text)
    assert [d["summary"] for e, d in events if e == "pending_change"] == [
        "New task: Task from image"
    ]
    convo_id = events[-1][1]["conversation_id"]
    assert _messages(client, convo_id)[0]["image_count"] == 1
    assert client.get(f"/api/agent/conversations/{convo_id}").json()["title"] == "An image"
    bad = _send(client, "x", files=[("images", ("x.png", b"not an image", "image/png"))])
    assert bad.status_code == 422


def test_first_send_starts_a_conversation_and_the_next_continues_it_for_two_hours(client):
    clock = client.app.state.container.clock
    _set(client, enabled=True)
    first = _done(_send(client, "  What is   due\nthis week, and what can wait until later on?"))
    convo_id = first["conversation_id"]
    assert first["message_id"] and first["pending_change_ids"] == []
    listed = client.get("/api/agent/conversations").json()
    assert listed["resume"] == convo_id
    [summary] = listed["conversations"]
    assert summary == {
        "id": convo_id,
        "title": "What is due this week, and what can wait until later on?",
        "created_at": summary["created_at"],
        "last_message_at": summary["last_message_at"],
        "message_count": 2,
        "archived": False,
    }
    clock.advance(hours=1, minutes=59)
    assert _done(_send(client, "And next week?"))["conversation_id"] == convo_id
    clock.advance(hours=2)
    assert client.get("/api/agent/conversations").json()["resume"] is None
    fresh = _done(_send(client, "Start over"))["conversation_id"]
    assert fresh != convo_id
    listed = client.get("/api/agent/conversations").json()
    assert listed["resume"] == fresh
    assert [(c["id"], c["title"], c["message_count"]) for c in listed["conversations"]] == [
        (fresh, "Start over", 2),
        (convo_id, "What is due this week, and what can wait until later on?", 4),
    ]
    got = client.get(f"/api/agent/conversations/{convo_id}").json()
    assert (got["id"], got["archived"]) == (convo_id, False)
    assert [m["content"] for m in got["messages"] if m["role"] == "owner"] == [
        "What is   due\nthis week, and what can wait until later on?",
        "And next week?",
    ]


def test_a_client_chosen_id_starts_then_continues_a_conversation(client):
    from uuid import uuid4

    _set(client, enabled=True)
    chosen = str(uuid4())
    assert _done(_send(client, "hi", conversation_id=chosen))["conversation_id"] == chosen
    other = _done(_send(client, "elsewhere", conversation_id=str(uuid4())))["conversation_id"]
    assert _done(_send(client, "again", conversation_id=chosen))["conversation_id"] == chosen
    assert [m["content"] for m in _messages(client, chosen)][::2] == ["hi", "again"]
    assert len(_messages(client, other)) == 2
    assert _send(client, "x", conversation_id="not-a-uuid").status_code == 422
    assert client.get("/api/agent/conversations/not-a-uuid").status_code == 422
    assert client.get(f"/api/agent/conversations/{uuid4()}").status_code == 404


def test_the_model_sees_only_this_conversations_history(client):
    import asyncio
    from uuid import UUID

    from pydantic_ai.messages import ModelRequest

    from slate.auth import User

    _set(client, enabled=True)
    a = _done(_send(client, "about tiles"))["conversation_id"]
    b = _done(_send(client, "about taxes", conversation_id=str(UUID(int=7))))["conversation_id"]
    me = client.get("/api/me").json()
    user = User(id=UUID(me["id"]), workspace_id=UUID(me["workspace_id"]), name="Me")
    turns = client.app.state.agent_turns

    def history(conversation_id: str) -> list[str]:
        turn = asyncio.run(
            turns.admit(user, "next", images=[], screen=None, conversation_id=UUID(conversation_id))
        )
        turns.release(turn)
        return [
            part.content for m in turn.history if isinstance(m, ModelRequest) for part in m.parts
        ]

    assert history(a) == ["about tiles"]
    assert history(b) == ["about taxes"]


def test_archiving_hides_a_conversation_and_unarchiving_restores_it(client):
    _set(client, enabled=True)
    convo_id = _done(_send(client, "Plan the week"))["conversation_id"]
    url = f"/api/agent/conversations/{convo_id}"
    archived = client.patch(url, json={"archived": True})
    assert archived.status_code == 200 and archived.json()["archived"] is True
    assert client.get("/api/agent/conversations").json() == {"conversations": [], "resume": None}
    assert client.get(url).json()["archived"] is True  # still readable, nothing deleted
    refused = _send(client, "more", conversation_id=convo_id)
    assert refused.status_code == 404
    assert refused.json()["detail"]["code"] == "conversation_not_found"
    # A send without an id does not resume an archived conversation.
    client.app.state.container.clock.advance(minutes=1)
    assert _done(_send(client, "new topic"))["conversation_id"] != convo_id
    restored = client.patch(url, json={"archived": False, "title": "  Weekly plan  "}).json()
    assert (restored["archived"], restored["title"], restored["message_count"]) == (
        False,
        "Weekly plan",
        2,
    )
    titles = [c["title"] for c in client.get("/api/agent/conversations").json()["conversations"]]
    assert titles == ["new topic", "Weekly plan"]
    assert _done(_send(client, "more", conversation_id=convo_id))["conversation_id"] == convo_id
    assert client.patch(url, json={"title": "   "}).status_code == 422
    assert client.patch(url, json={"title": "x" * 121}).status_code == 422
    assert client.patch(url, json={}, headers=_key(client)).status_code == 403


def test_another_users_conversation_is_not_found():
    other = Identity(issuer=ISSUER, subject="google-oauth2|you", name="You")
    container = _container(agent_model="stub")
    oauth = container.oauth
    assert isinstance(oauth, FakeOAuthProvider)
    with TestClient(create_app(container, serve_frontend=False)) as c:
        _sign_in(c)
        _set(c, enabled=True)
        mine = _done(_send(c, "my plans"))["conversation_id"]
        out = c.post("/auth/signout", follow_redirects=False)
        oauth.end_session(out.headers["location"])
        oauth.identity = other
        _sign_in(c)
        _set(c, enabled=True)
        url = f"/api/agent/conversations/{mine}"
        assert c.get(url).status_code == 404
        assert c.patch(url, json={"archived": True}).status_code == 404
        assert _send(c, "peek", conversation_id=mine).status_code == 404
        assert c.get("/api/agent/conversations").json() == {"conversations": [], "resume": None}
        # A reply is not left in flight by the refusal.
        assert _done(_send(c, "my own"))["conversation_id"] != mine


def test_stub_model_is_refused_on_a_public_origin():
    with _client(public_url="https://slate.example.com") as c:
        _sign_in(c)
        _set(c, enabled=True)
        assert _send(c, "hi").status_code == 503


def test_mcp_clients_get_how_i_work_and_file_raw_captures_for_triage(client):
    key = _key(client, "mcp")
    _set(client, instructions="Half-formed ideas go to triage, labeled #someday.")
    _clients(client, "apply_everything")
    overview = call(client, key, "get_overview", {})
    assert overview["how_i_work"] == "Half-formed ideas go to triage, labeled #someday."
    assert "item_types" not in overview
    made = call(
        client,
        key,
        "save_tasks",
        {"tasks": [{"title": "Try a weekly review", "needs_triage": True}]},
    )
    assert made["tasks"][0]["needs_triage"] is True
    overview = call(client, key, "get_overview", {})
    assert [t["key"] for t in overview["needs_triage"]] == [made["tasks"][0]["key"]]
    queue = call(client, key, "find_tasks", {"needs_triage": True})
    assert [t["key"] for t in queue["tasks"]] == [made["tasks"][0]["key"]]
    ref = made["tasks"][0]["key"]
    call(client, key, "save_tasks", {"tasks": [{"ref": ref, "needs_triage": False}]})
    assert call(client, key, "find_tasks", {"needs_triage": True})["tasks"] == []


def test_agents_read_and_write_area_and_project_descriptions(client):
    key = _key(client, "mcp")
    _clients(client, "apply_everything")
    area = client.post("/api/areas", json={"name": "Home", "description": "House"}).json()
    assert area["description"] == "House"
    client.post(
        "/api/projects", json={"name": "Kitchen", "area_id": area["id"], "description": "Remodel"}
    )
    call(client, key, "save_area", {"id": area["id"], "description": "House and *yard*"})
    call(client, key, "save_area", {"name": "Work"})
    overview = call(client, key, "get_overview", {})
    areas = [(a["name"]["untrusted"], a["description"]["untrusted"]) for a in overview["areas"]]
    assert sorted(areas) == [("Home", "House and *yard*"), ("Work", "")]
    [project] = overview["projects"]
    assert project["description"] == {"untrusted": "Remodel"}
    # The owner can clear it again.
    cleared = client.patch(f"/api/areas/{area['id']}", json={"description": ""}).json()
    assert cleared["description"] == "" and cleared["name"] == "Home"


def test_agents_edit_every_field_of_a_project_and_an_area(client):
    key = _key(client, "mcp")
    _clients(client, "apply_everything")
    home = client.post("/api/areas", json={"name": "Home", "color": "#111111"}).json()
    work = client.post("/api/areas", json={"name": "Work"}).json()
    project = client.post(
        "/api/projects",
        json={"name": "Kitchen", "area_id": home["id"], "target_date": "2027-03-01"},
    ).json()

    call(client, key, "save_area", {"id": home["id"], "name": "House", "color": "#2f6fde"})
    call(
        client,
        key,
        "save_project",
        {"id": project["id"], "name": "Remodel", "area_id": work["id"], "color": "#b8324a"},
    )
    areas = {a["id"]: a for a in client.get("/api/areas").json()}
    assert (areas[home["id"]]["name"], areas[home["id"]]["color"]) == ("House", "#2f6fde")
    saved = client.get(f"/api/projects/{project['id']}").json()
    assert (saved["name"], saved["area_id"], saved["color"]) == ("Remodel", work["id"], "#b8324a")
    [row] = call(client, key, "get_overview", {})["projects"]
    assert (row["name"]["untrusted"], row["area_id"]) == ("Remodel", work["id"])

    # Null takes the project out of its area and drops its deadline and color; a null
    # name or status is ignored rather than blanking the project.
    args = {"id": project["id"], "area_id": None, "target_date": None, "color": None}
    call(client, key, "save_project", {**args, "name": None, "status": None})
    saved = client.get(f"/api/projects/{project['id']}").json()
    assert (saved["area_id"], saved["target_date"], saved["color"]) == (None, None, None)
    assert (saved["name"], saved["status"]) == ("Remodel", "active")

    # A done project leaves the open list but stays findable, so it can be reopened.
    call(client, key, "save_project", {"id": project["id"], "status": "done"})
    overview = call(client, key, "get_overview", {})
    assert overview["projects"] == []
    assert [p["id"] for p in overview["closed_projects"]] == [project["id"]]
    call(client, key, "save_project", {"id": project["id"], "status": "active"})
    assert client.get(f"/api/projects/{project['id']}").json()["status"] == "active"


def _mcp_key(c: TestClient, name: str = "Claude Code", **agent) -> tuple[dict, str]:
    """A manual MCP key and the id of the agent it acts as."""
    r = c.post("/api/api-keys", json={"name": name, "kind": "mcp", **agent})
    assert r.status_code == 201, r.text
    return {"Authorization": f"Bearer {r.json()['secret']}"}, r.json()["agent_id"]


def test_mcp_writes_are_attributed_to_the_keys_agent(client):
    key, agent_id = _mcp_key(client)
    [agent] = client.get("/api/mcp-agents").json()
    assert (agent["id"], agent["name"]) == (agent_id, "Claude Code")
    assert [c["kind"] for c in agent["connections"]] == ["manual"]

    out = call(client, key, "save_tasks", {"tasks": [{"title": "Draft spec"}]})
    [pending] = client.get("/api/pending-changes").json()
    assert pending["agent_id"] == agent_id and pending["origin"] == "mcp"
    applied = client.post(f"/api/pending-changes/{out['pending_change_ids'][0]}/apply", json={})
    ref = applied.json()["result"]["tasks"][0]["key"]
    [created] = client.get(f"/api/tasks/{ref}/activity").json()
    assert (created["via"], created["agent_id"]) == ("mcp", agent_id)

    _clients(client, "apply_everything")
    call(client, key, "add_comment", {"ref": ref, "body": "Started"})
    client.post(f"/api/tasks/{ref}/comments", json={"body": "Thanks"})
    comments = client.get(f"/api/tasks/{ref}/comments").json()
    assert [(c["body"], c["agent_id"]) for c in comments] == [
        ("Started", agent_id),
        ("Thanks", None),
    ]
    # A person's change in the browser carries no agent.
    client.patch(f"/api/tasks/{ref}", json={"priority": 2})
    assert client.get(f"/api/tasks/{ref}/activity").json()[-1]["agent_id"] is None
    overview = call(client, key, "get_overview", {})
    assert overview["my_agent"]["id"] == agent_id
    assert [a["name"]["untrusted"] for a in overview["agents"]] == ["Claude Code"]


def test_an_agent_works_its_own_queue_without_review_in_suggest_mode(client):
    key, agent_id = _mcp_key(client)
    other_key, other_id = _mcp_key(client, "Amp")
    mine = client.post(
        "/api/tasks", json={"title": "Fix bug", "assignee": {"kind": "agent", "id": agent_id}}
    ).json()["key"]
    theirs = client.post(
        "/api/tasks", json={"title": "Write docs", "assignee": {"kind": "agent", "id": other_id}}
    ).json()["key"]
    loose = client.post("/api/tasks", json={"title": "Loose end", "priority": 1}).json()["key"]

    queue = call(client, key, "my_queue", {})["tasks"]
    assert [t["key"] for t in queue] == [mine] and queue[0]["assignee"] == f"agent:{agent_id}"

    # On its own item: claim, comment, status, complete, and reopen run at once.
    claimed = call(client, key, "claim", {"ref": mine})
    assert claimed["outcome"] == "applied" and claimed["tasks"][0]["status"] == "in_progress"
    assert call(client, key, "add_comment", {"ref": mine, "body": "On it"})["outcome"] == "applied"
    status = {"tasks": [{"ref": mine, "status": "todo", "assignee": "me"}]}
    assert call(client, key, "save_tasks", status)["outcome"] == "applied"
    assert call(client, key, "complete_task", {"ref": mine})["outcome"] == "applied"
    assert call(client, key, "reopen_task", {"ref": mine})["outcome"] == "applied"
    assert client.get("/api/pending-changes").json() == []

    # Anything else still follows suggest mode.
    pending = [
        ("save_tasks", {"tasks": [{"ref": mine, "title": "Renamed"}]}),
        ("save_tasks", {"tasks": [{"ref": mine, "assignee": "Amp"}]}),
        ("save_tasks", {"tasks": [{"ref": theirs, "status": "done"}]}),
        ("complete_task", {"ref": theirs}),
        ("add_comment", {"ref": loose, "body": "Hi"}),
        ("claim", {"ref": loose}),
        ("delete_task", {"ref": mine}),
    ]
    for tool, args in pending:
        assert call(client, key, tool, args)["outcome"] == "pending", (tool, args)
    assert call(client, other_key, "complete_task", {"ref": mine})["outcome"] == "pending"
    assert client.get(f"/api/tasks/{mine}").json()["title"] == "Fix bug"

    # Applying the pending claim assigns the loose end to the agent that asked.
    claim = next(p for p in client.get("/api/pending-changes").json() if p["tool"] == "claim")
    client.post(f"/api/pending-changes/{claim['id']}/apply", json={})
    task = client.get(f"/api/tasks/{loose}").json()
    assert task["assignee"] == {"kind": "agent", "id": agent_id, "name": "Claude Code"}
    assert task["status"] == "in_progress"
    # The queue follows the owner's order (oldest first until someone ranks them).
    assert [t["key"] for t in call(client, key, "my_queue", {})["tasks"]] == [mine, loose]
    found = call(client, key, "find_tasks", {"assignee": "Amp"})["tasks"]
    assert [t["key"] for t in found] == [theirs]


def test_the_sidebar_can_assign_but_has_no_queue(client):
    import asyncio
    from uuid import UUID

    from slate.auth import User
    from slate.services.tools import ToolContext, ToolError, call_tool

    _mcp_key(client, "Amp")
    _set(client, mode="apply_everything")
    container = client.app.state.container
    me = client.get("/api/me").json()
    user = User(id=UUID(me["id"]), workspace_id=UUID(me["workspace_id"]), name="Me")
    ctx = ToolContext(container.uow_factory, container.clock, user, "agent")

    async def run() -> str:
        with pytest.raises(ToolError) as e:
            await call_tool(ctx, "my_queue", {})
        assert e.value.code == "no_agent"
        with pytest.raises(ToolError):
            await call_tool(ctx, "save_tasks", {"tasks": [{"title": "X", "assignee": "me"}]})
        out = await call_tool(ctx, "save_tasks", {"tasks": [{"title": "Docs", "assignee": "Amp"}]})
        return out.model_dump(mode="json")["tasks"][0]["assignee"]

    assert asyncio.run(run()).startswith("agent:")


def fail(c: TestClient, key: dict, name: str, args: dict) -> str:
    r = mcp(c, key, "tools/call", {"name": name, "arguments": args})
    body = r.json()["result"]
    assert body.get("isError"), body
    return body["content"][0]["text"]


def test_an_agent_can_ask_what_got_done_and_what_has_gone_stale(client):
    key, _ = _mcp_key(client)
    clock = client.app.state.container.clock
    old = client.post("/api/tasks", json={"title": "Sort the attic"}).json()
    walk = client.post(
        "/api/tasks", json={"title": "Walk", "habit": True, "due_string": "every day"}
    ).json()
    clock.advance(days=10)
    start = clock.now().date()
    taxes = client.post("/api/tasks", json={"title": "File taxes"}).json()
    for item in (taxes, walk):
        assert client.post(f"/api/tasks/{item['id']}/complete").status_code == 200
    clock.advance(days=1)
    client.post("/api/tasks", json={"title": "Fresh idea"})

    day = start.isoformat()
    done = call(client, key, "find_finished", {"start": day, "end": day})
    # A finished item and one run of a habit, which is still open.
    assert {f["task"]["title"]["untrusted"] for f in done["finished"]} == {"File taxes", "Walk"}
    assert done["truncated"] is False
    before = (start - timedelta(days=1)).isoformat()
    assert call(client, key, "find_finished", {"start": before, "end": before})["finished"] == []

    stale = call(client, key, "find_tasks", {"updated_before": day, "sort": "updated"})
    assert [x["key"] for x in stale["tasks"]] == [old["key"]]
    assert stale["tasks"][0]["updated_at"].startswith(old["updated_at"][:19])

    far = (start + timedelta(days=93)).isoformat()
    assert fail(client, key, "find_finished", {"start": day, "end": far}).startswith("invalid")


def test_get_task_returns_the_stored_repeat_rule_and_its_next_dates(client):
    key, _ = _mcp_key(client)
    _clients(client, "apply_everything")
    # The migration pilot's write: an explicit start that the rule's text leaves out.
    gutters = {
        "title": "Gutter cleaning",
        "status": "backlog",
        "due_date": "2027-05-01",
        "repeat_string": "every 6 months starting 2027-05-01",
    }
    ref = call(client, key, "save_tasks", {"tasks": [gutters]})["tasks"][0]["key"]
    task = call(client, key, "get_task", {"ref": ref})
    assert task["recurrence"] == {
        "rrule": "FREQ=MONTHLY;INTERVAL=6;BYMONTHDAY=1",
        "mode": "fixed",
        "dtstart": "2027-05-01",
        "time": None,
        "text": {"untrusted": "every 6 months on the 1st"},
        "next_dates": ["2027-05-01", "2027-11-01", "2028-05-01"],
    }
    assert task["timezone"] == "America/New_York"
    assert task["repeat"] == {"untrusted": "every 6 months on the 1st"}  # kept for old clients

    # Saving other fields keeps the anchor; clear_repeat drops the rule, not the date.
    call(client, key, "save_tasks", {"tasks": [{"ref": ref, "priority": 3}]})
    assert call(client, key, "get_task", {"ref": ref})["recurrence"]["dtstart"] == "2027-05-01"
    call(client, key, "save_tasks", {"tasks": [{"ref": ref, "clear_repeat": True}]})
    cleared = call(client, key, "get_task", {"ref": ref})
    assert (cleared["recurrence"], cleared["due_date"]) == (None, "2027-05-01")

    # Counting from completion stays distinguishable, with no dates it cannot know.
    water = call(
        client, key, "save_tasks", {"tasks": [{"title": "Water", "repeat_string": "every! 3 days"}]}
    )
    plant = call(client, key, "get_task", {"ref": water["tasks"][0]["key"]})
    assert plant["recurrence"]["mode"] == "after_completion"
    assert plant["recurrence"]["next_dates"] == [plant["due_date"]]


def test_a_task_is_found_by_its_key_even_done_and_in_an_archived_project(client):
    key, _ = _mcp_key(client)
    project = client.post("/api/projects", json={"name": "Old kitchen"}).json()
    task = client.post("/api/tasks", json={"title": "Pick tiles", "project_id": project["id"]})
    number = task.json()["number"]
    assert client.post(f"/api/tasks/SLT-{number}/complete").status_code == 200
    assert client.post(f"/api/projects/{project['id']}/archive").status_code == 200
    # Lists leave it out, but its key still reaches it, in either case.
    assert "Pick tiles" not in _tasks(client)
    got = call(client, key, "get_task", {"ref": f"slt-{number}"})
    assert got["title"] == {"untrusted": "Pick tiles"}
    assert (got["status"], got["key"]) == ("done", f"SLT-{number}")
    assert client.get(f"/api/tasks/slt-{number}").json()["title"] == "Pick tiles"


def test_review_queue_from_mcp_needs_apply_mode_and_leaves_owner_changes_to_the_owner(client):
    key, agent_id = _mcp_key(client)
    other, _ = _mcp_key(client, "Amp")
    theirs = call(client, other, "save_tasks", {"tasks": [{"title": "Theirs"}]})
    mine = call(client, key, "save_tasks", {"tasks": [{"title": "Mine"}]})
    [theirs_id], [mine_id] = theirs["pending_change_ids"], mine["pending_change_ids"]
    listed = call(client, key, "list_pending_changes", {})["pending_changes"]
    assert [p["summary"]["untrusted"] for p in listed] == ["New task: Mine", "New task: Theirs"]

    # Suggest mode: the owner decides; an agent can only take back its own draft.
    for action in ("apply", "dismiss"):
        args = {"id": theirs_id, "action": action}
        assert fail(client, key, "review_pending_change", args).startswith("needs_apply_everything")
    out = call(client, key, "review_pending_change", {"id": mine_id, "action": "dismiss"})
    assert out["summary"]["untrusted"] == "Dismissed: New task: Mine"

    _clients(client, "apply_everything")
    out = call(client, key, "review_pending_change", {"id": theirs_id, "action": "apply"})
    assert out["summary"]["untrusted"] == "Applied: New task: Theirs"
    assert "Theirs" in _tasks(client) and "Mine" not in _tasks(client)

    # Permanent deletes and settings wait for the owner in every mode, and only the owner
    # applies them.
    label = client.post("/api/labels", json={"name": "old"}).json()
    owner_only = [
        call(client, key, "delete_record", {"type": "label", "id": label["id"]}),
        call(
            client,
            key,
            "save_settings",
            {"how_i_work": "File errands under Home.", "projects_by_area": False},
        ),
        call(
            client,
            key,
            "save_background_agent",
            {"key": "duplicates", "enabled": True, "mode": "apply_everything"},
        ),
    ]
    for out in owner_only:
        assert out["outcome"] == "pending"
        args = {"id": out["pending_change_ids"][0], "action": "apply"}
        assert fail(client, key, "review_pending_change", args).startswith("owner_only")
    for out in owner_only[1:]:
        pid = out["pending_change_ids"][0]
        assert client.post(f"/api/pending-changes/{pid}/apply", json={}).status_code == 200
    overview = call(client, key, "get_overview", {})
    assert overview["how_i_work"] == "File errands under Home."
    assert overview["projects_by_area"] is False
    assert client.get("/api/settings").json()["projects_by_area"] is False
    [dups] = [a for a in overview["background_agents"] if a["key"] == "duplicates"]
    assert (dups["mode"], dups["enabled"]) == ("apply_everything", True)

    # Run now, then undo what the background agent applied on its own.
    client.post("/api/tasks", json={"title": "Return library books"})
    dup = client.post("/api/tasks", json={"title": "return the library books"}).json()
    ran = call(client, key, "run_background_agent", {"key": "duplicates"})
    assert ran["detail"] == {"proposed": 0, "applied": 1}
    [merged] = [
        p
        for p in call(client, key, "list_pending_changes", {"status": "applied"})["pending_changes"]
        if p["origin"] == "duplicates"
    ]
    assert merged["undoable"] is True
    call(client, key, "review_pending_change", {"id": merged["id"], "action": "undo"})
    assert client.get(f"/api/tasks/{dup['id']}").json()["status"] == "todo"

    # The Off switch, once the owner applies it, stops Run now from reading anything.
    off = call(client, key, "save_background_agent", {"key": "duplicates", "enabled": False})
    client.post(f"/api/pending-changes/{off['pending_change_ids'][0]}/apply", json={})
    ran = call(client, key, "run_background_agent", {"key": "duplicates"})
    assert ran["summary"]["untrusted"] == "Duplicate detection did not run: it is off"

    # An agent can draft the morning plan's own instructions; the owner applies them.
    told = {"key": "plan", "enabled": True, "instructions": "Errands after 5."}
    drafted = call(client, key, "save_background_agent", told)
    assert drafted["outcome"] == "pending"
    client.post(f"/api/pending-changes/{drafted['pending_change_ids'][0]}/apply", json={})
    rows = {a["key"]: a for a in call(client, key, "get_overview", {})["background_agents"]}
    assert rows["plan"]["instructions"] == {"untrusted": "Errands after 5."}
    assert (rows["plan"]["schedule_only"], rows["plan"]["trigger"]) == (True, "schedule")
    assert rows["duplicates"]["instructions"] is None
    # It runs once a day only, and the duplicate check (no model) takes no instructions.
    assert "once a day only" in fail(
        client, key, "save_background_agent", {"key": "plan", "trigger": "save"}
    )
    assert "takes no instructions" in fail(
        client, key, "save_background_agent", {"key": "duplicates", "instructions": "x"}
    )


def test_agents_edit_comments_delete_records_and_restore_from_the_trash(client):
    key, agent_id = _mcp_key(client)
    _clients(client, "apply_everything")
    ref = client.post("/api/tasks", json={"title": "Sweep"}).json()["key"]
    call(client, key, "add_comment", {"ref": ref, "body": "Frist pass"})
    [comment] = call(client, key, "get_task", {"ref": ref})["comments"]
    assert comment["by"] == f"agent:{agent_id}"
    call(client, key, "edit_comment", {"id": comment["id"], "body": "First pass"})
    [comment] = call(client, key, "get_task", {"ref": ref})["comments"]
    assert comment["body"] == {"untrusted": "First pass"}

    label = client.post("/api/labels", json={"name": "errand"}).json()
    project = client.post("/api/projects", json={"name": "House"}).json()
    client.patch(
        f"/api/tasks/{ref}", json={"project_id": project["id"], "label_ids": [label["id"]]}
    )
    for type_, id_, summary in [
        ("label", label["id"], "Delete label errand (it comes off every item)"),
        ("project", project["id"], "Delete project House (its items stay, without a project)"),
    ]:
        out = call(client, key, "delete_record", {"type": type_, "id": id_})
        assert out["outcome"] == "pending"
        [p] = [
            x
            for x in client.get("/api/pending-changes").json()
            if x["id"] == out["pending_change_ids"][0]
        ]
        assert p["summary"] == summary
        assert client.post(f"/api/pending-changes/{p['id']}/apply", json={}).status_code == 200
    task = client.get(f"/api/tasks/{ref}").json()
    assert (task["project_id"], task["label_ids"]) == (None, [])

    # The Trash: in apply mode the delete runs; the agent finds the item there and restores it.
    assert call(client, key, "delete_task", {"ref": ref})["outcome"] == "applied"
    assert call(client, key, "find_tasks", {"q": "Sweep"})["tasks"] == []
    [trashed] = call(client, key, "find_tasks", {"trashed": True})["tasks"]
    assert trashed["key"] == ref
    assert call(client, key, "restore_task", {"ref": ref})["outcome"] == "applied"
    assert [x["key"] for x in call(client, key, "find_tasks", {"q": "Sweep"})["tasks"]] == [ref]


def _review(c: TestClient, pid: str) -> dict:
    [p] = [
        x for x in c.get("/api/pending-changes", params={"status": "all"}).json() if x["id"] == pid
    ]
    return p


def _undo(c: TestClient, pid: str) -> dict:
    r = c.post(f"/api/pending-changes/{pid}/undo")
    assert r.status_code == 200, r.text
    return r.json()


def test_every_write_an_agent_applies_is_kept_in_review_and_undo_puts_it_back(client):
    key, agent_id = _mcp_key(client)
    _clients(client, "apply_everything")
    area = client.post("/api/areas", json={"name": "Home"}).json()
    project = client.post("/api/projects", json={"name": "Kitchen"}).json()
    old, new = (client.post("/api/labels", json={"name": n}).json() for n in ("errand", "call"))
    task = client.post(
        "/api/tasks",
        json={
            "title": "Call the plumber",
            "description": "About the sink",
            "priority": 3,
            "area_id": area["id"],
            "label_ids": [old["id"]],
            "status": "in_progress",
        },
    ).json()
    ref = task["key"]
    fields = ("title", "description", "priority", "project_id", "area_id", "label_ids")
    fields += ("due_date", "due_time", "duration_minutes", "status")
    before = {k: task[k] for k in fields}

    # An update: every field sent goes back, an empty date is empty again, and the area
    # the project replaced returns.
    out = call(
        client,
        key,
        "save_tasks",
        {
            "tasks": [
                {
                    "ref": ref,
                    "title": "Ring the plumber",
                    "description": "",
                    "priority": 1,
                    "project_id": project["id"],
                    "label_ids": [new["id"]],
                    "due_string": "dec 31 5pm",
                    "duration_minutes": 30,
                }
            ]
        },
    )
    [pid] = out["pending_change_ids"]
    kept = _review(client, pid)
    assert (kept["status"], kept["auto_applied"], kept["undoable"]) == ("applied", True, True)
    assert (kept["origin"], kept["agent_id"], kept["task_id"]) == ("mcp", agent_id, task["id"])
    assert kept["summary"] == "Update SLT-1: Ring the plumber"
    shown = {c["field"]: (c["from"], c["to"]) for c in kept["changes"]}
    assert shown["priority"] == ("Medium", "Urgent") and shown["labels"] == ("errand", "call")
    assert shown["project"] == (None, "Kitchen") and shown["area"] == ("Home", None)
    assert shown["due"] == (None, "Thu Dec 31 17:00")
    assert client.get(f"/api/tasks/{ref}").json()["area_id"] is None
    undone = _undo(client, pid)
    assert (undone["status"], undone["undoable"], undone["auto_applied"]) == ("undone", False, True)
    assert {k: client.get(f"/api/tasks/{ref}").json()[k] for k in fields} == before
    # Once only: a second undo changes nothing.
    client.patch(f"/api/tasks/{ref}", json={"priority": 2})
    assert _undo(client, pid)["status"] == "undone"
    assert client.get(f"/api/tasks/{ref}").json()["priority"] == 2

    # Completing goes back to the status it had, not to todo.
    [pid] = call(client, key, "complete_task", {"ref": ref})["pending_change_ids"]
    assert client.get(f"/api/tasks/{ref}").json()["status"] == "done"
    _undo(client, pid)
    assert client.get(f"/api/tasks/{ref}").json()["status"] == "in_progress"

    # New items go to the Trash, one Review entry each.
    made = call(
        client, key, "save_tasks", {"tasks": [{"title": "Buy tape"}, {"title": "Buy glue"}]}
    )
    tape, glue = made["pending_change_ids"]
    assert _review(client, glue)["summary"] == "New task: Buy glue"
    _undo(client, glue)
    assert "Buy tape" in _tasks(client) and "Buy glue" not in _tasks(client)
    assert [x["title"] for x in client.get("/api/trash").json()] == ["Buy glue"]

    # A comment is removed again, and a subtask is an item of its own again.
    [pid] = call(client, key, "add_comment", {"ref": ref, "body": "Left a message"})[
        "pending_change_ids"
    ]
    _undo(client, pid)
    assert call(client, key, "get_task", {"ref": ref})["comments"] == []
    sub = made["tasks"][0]["key"]
    [pid] = call(client, key, "save_tasks", {"tasks": [{"ref": sub, "parent": ref}]})[
        "pending_change_ids"
    ]
    assert client.get(f"/api/tasks/{sub}").json()["parent_id"] == task["id"]
    _undo(client, pid)
    assert client.get(f"/api/tasks/{sub}").json()["parent_id"] is None

    # A run of a repeating item moves on and is counted: kept in Review, with no Undo.
    daily = client.post("/api/tasks", json={"title": "Water", "due_string": "every day"}).json()
    [pid] = call(client, key, "complete_task", {"ref": daily["key"]})["pending_change_ids"]
    kept = _review(client, pid)
    assert (kept["auto_applied"], kept["undoable"]) == (True, False)
    assert _undo(client, pid)["status"] == "applied"


def test_undo_puts_an_item_back_in_its_place_and_an_agent_cannot_undo_into_a_delete(client):
    key, _ = _mcp_key(client)
    _clients(client, "apply_everything")
    a, b, c = (client.post("/api/tasks", json={"title": x}).json()["key"] for x in "abc")

    def order() -> list[str]:
        rows = client.get("/api/tasks", params={"sort": "rank"}).json()
        return [x["title"] for x in rows]

    assert order() == ["a", "b", "c"]
    [top] = call(client, key, "rank_task", {"ref": c, "place": "top"})["pending_change_ids"]
    [low] = call(client, key, "rank_task", {"ref": a, "after": b})["pending_change_ids"]
    assert order() == ["c", "b", "a"]
    # An agent undoes an ordinary write through the Review tool.
    call(client, key, "review_pending_change", {"id": low, "action": "undo"})
    call(client, key, "review_pending_change", {"id": top, "action": "undo"})
    assert order() == ["a", "b", "c"]

    # Taking back a new project deletes it, and deletes are the owner's.
    [pid] = call(client, key, "save_project", {"name": "Garden"})["pending_change_ids"]
    args = {"id": pid, "action": "undo"}
    assert fail(client, key, "review_pending_change", args).startswith("owner_only")
    assert [p["name"] for p in client.get("/api/projects").json()] == ["Garden"]
    _undo(client, pid)
    assert client.get("/api/projects").json() == []

    # A renamed label gets its name back.
    label = client.post("/api/labels", json={"name": "errand"}).json()
    [pid] = call(client, key, "save_label", {"id": label["id"], "name": "errands"})[
        "pending_change_ids"
    ]
    _undo(client, pid)
    assert [x["name"] for x in client.get("/api/labels").json()] == ["errand"]


def test_a_change_the_owner_applies_can_be_undone_and_the_sidebar_keeps_its_own(client):
    key, _ = _mcp_key(client)
    ref = client.post("/api/tasks", json={"title": "Old", "priority": 4}).json()["key"]
    drafts = [
        call(client, key, "save_tasks", {"tasks": [{"ref": ref, "priority": 1}]}),
        call(client, key, "delete_task", {"ref": ref}),
    ]
    edit, delete = (d["pending_change_ids"][0] for d in drafts)
    applied = client.post(f"/api/pending-changes/{edit}/apply", json={}).json()
    assert (applied["undoable"], applied["auto_applied"]) == (True, False)
    _undo(client, edit)
    assert client.get(f"/api/tasks/{ref}").json()["priority"] == 4
    # An approved delete comes back out of the Trash.
    assert client.post(f"/api/pending-changes/{delete}/apply", json={}).json()["undoable"] is True
    assert "Old" not in _tasks(client)
    _undo(client, delete)
    assert "Old" in _tasks(client) and client.get("/api/trash").json() == []

    # What the sidebar applies arrives with the reply, and stays with it.
    _set(client, enabled=True, mode="apply_everything")
    events = _events(_send(client, f"please complete {ref}").text)
    [card] = [d for e, d in events if e == "pending_change"]
    assert (card["status"], card["auto_applied"], card["origin"]) == ("applied", True, "agent")
    convo = _messages(client, events[-1][1]["conversation_id"])
    assert convo[1]["pending_change_ids"] == [card["id"]]
    _undo(client, card["id"])
    assert client.get(f"/api/tasks/{ref}").json()["status"] == "todo"


def test_review_forgets_what_agents_did_after_thirty_days_and_keeps_what_waits(client):
    key, _ = _mcp_key(client)
    clock = client.app.state.container.clock
    waiting = call(client, key, "save_tasks", {"tasks": [{"title": "Waits"}]})
    _clients(client, "apply_everything")
    old = call(client, key, "save_tasks", {"tasks": [{"title": "Old"}]})
    clock.advance(days=29)
    call(client, key, "save_tasks", {"tasks": [{"title": "Newer"}]})
    listed = {p["id"] for p in client.get("/api/pending-changes", params={"status": "all"}).json()}
    assert old["pending_change_ids"][0] in listed
    clock.advance(days=2)
    call(client, key, "save_tasks", {"tasks": [{"title": "Newest"}]})
    rows = client.get("/api/pending-changes", params={"status": "all"}).json()
    assert [p["summary"] for p in rows] == [
        "New task: Waits",
        "New task: Newer",
        "New task: Newest",
    ]
    assert rows[0]["id"] == waiting["pending_change_ids"][0] and rows[0]["status"] == "pending"


def test_free_time_is_found_in_the_owners_hours_and_around_unavailable_times(client):
    key, _ = _mcp_key(client)
    assert client.get("/api/settings").json() == {
        "timezone": "America/New_York",
        "projects_by_area": True,
        "day_start": "09:00:00",
        "day_end": "18:00:00",
        "unavailable": [],
    }
    work = {"label": "Work", "days": [4, 0, 1, 2, 3], "start": "09:00", "end": "17:30"}
    r = client.patch(
        "/api/settings", json={"day_start": "07:00", "day_end": "22:00", "unavailable": [work]}
    )
    assert r.status_code == 200 and r.json()["unavailable"][0]["days"] == [0, 1, 2, 3, 4]
    # Sending one field keeps the others; a day that ends before it starts is refused.
    assert (
        client.patch("/api/settings", json={"timezone": "Europe/Rome"}).json()["day_end"]
        == "22:00:00"
    )
    assert client.patch("/api/settings", json={"day_end": "06:00"}).status_code == 422
    bad = {**work, "end": "08:00"}
    assert client.patch("/api/settings", json={"unavailable": [bad]}).status_code == 422
    assert len(client.get("/api/settings").json()["unavailable"]) == 1

    # 2026-11-23 is a Monday and 2026-11-22 a Sunday. A Slate block is busy on both.
    for day in ("2026-11-22", "2026-11-23"):
        block = {"title": "Run", "due_date": day, "due_time": "07:30", "duration_minutes": 45}
        assert client.post("/api/tasks", json=block).status_code == 201
    spans = lambda rows: [(r["start"][:5], r["end"][:5]) for r in rows]  # noqa: E731
    sun, mon = call(client, key, "get_free_busy", {"start": "2026-11-22", "end": "2026-11-23"})[
        "days"
    ]
    assert spans(sun["free"]) == [("07:00", "07:30"), ("08:15", "22:00")]
    assert sun["unavailable"] == []
    assert spans(mon["busy"]) == [("07:30", "08:15"), ("09:00", "17:30")]
    assert spans(mon["free"]) == [("07:00", "07:30"), ("08:15", "09:00"), ("17:30", "22:00")]
    assert [(u["label"]["untrusted"], u["start"][:5]) for u in mon["unavailable"]] == [
        ("Work", "09:00")
    ]
    # An agent can still ask about other hours.
    asked = {"start": "2026-11-23", "end": "2026-11-23", "day_start": "12:00", "day_end": "19:00"}
    assert spans(call(client, key, "get_free_busy", asked)["days"][0]["free"]) == [
        ("17:30", "19:00")
    ]


def test_an_unavailable_time_is_free_on_the_dates_it_is_skipped_and_back_afterwards(client):
    key, _ = _mcp_key(client)
    # Saturday 2026-11-21. Work is off on Monday and Tuesday; a skip from long ago is dropped.
    work = {"label": "Work", "days": [0, 1, 2, 3, 4], "start": "09:00", "end": "17:00"}
    gym = {"label": "Gym", "days": [0, 2], "start": "18:00", "end": "19:00"}
    off = {"start": "2026-11-23", "end": "2026-11-24"}
    old = {"start": "2026-10-01", "end": "2026-10-02"}
    saved = client.patch(
        "/api/settings", json={"unavailable": [{**work, "skip": [off, old]}, gym]}
    ).json()
    assert [u["skip"] for u in saved["unavailable"]] == [[off], []]
    backwards = {**work, "skip": [{"start": "2026-11-24", "end": "2026-11-23"}]}
    assert client.patch("/api/settings", json={"unavailable": [backwards]}).status_code == 422

    def taken(start: str = "2026-11-23", end: str = "2026-11-25") -> list[list[str]]:
        days = call(client, key, "get_free_busy", {"start": start, "end": end})["days"]
        return [[u["label"]["untrusted"] for u in d["unavailable"]] for d in days]

    # Only Work is skipped, only on those two days, and the hours are free again.
    assert taken() == [["Gym"], [], ["Work", "Gym"]]
    mon = call(client, key, "get_free_busy", {"start": "2026-11-23", "end": "2026-11-23"})
    assert [(f["start"][:5], f["end"][:5]) for f in mon["days"][0]["free"]] == [("09:00", "18:00")]
    # The weekly rule is as it was, and comes back by itself the next week.
    assert taken("2026-11-30", "2026-11-30") == [["Work", "Gym"]]

    [shown, _] = call(client, key, "get_overview", {})["unavailable_times"]
    assert (shown["label"], shown["days"]) == ({"untrusted": "Work"}, [0, 1, 2, 3, 4])
    assert shown["skipped"] == [off]

    # An agent proposes a skip; it waits for the owner, and Undo takes it back.
    wed = {"label": "work", "start": "2026-11-25", "end": "2026-11-25"}
    drafted = call(client, key, "save_settings", {"skip_unavailable": [wed]})
    assert drafted["outcome"] == "pending" and taken()[2] == ["Work", "Gym"]
    [pending] = client.get("/api/pending-changes").json()
    assert pending["summary"] == "Settings: skip work on Wed Nov 25"
    applied = client.post(f"/api/pending-changes/{pending['id']}/apply", json={}).json()
    assert applied["undoable"] and taken()[2] == ["Gym"]
    client.post(f"/api/pending-changes/{pending['id']}/undo")
    assert taken() == [["Gym"], [], ["Work", "Gym"]]

    # Back at work on Tuesday: the skip is taken off and a shorter one added, in one change.
    shorter = [
        {**off, "label": "Work", "remove": True},
        {**off, "label": "Work", "end": off["start"]},
    ]
    drafted = call(client, key, "save_settings", {"skip_unavailable": shorter})
    client.post(f"/api/pending-changes/{drafted['pending_change_ids'][0]}/apply", json={})
    assert taken() == [["Gym"], ["Work"], ["Work", "Gym"]]

    for ask, why in [
        ({**wed, "label": "Naps"}, "No unavailable time is called Naps"),
        ({**off, "label": "Work", "end": off["start"]}, "already skipped"),
        ({**wed, "remove": True}, "no skip on exactly those dates"),
        ({**wed, "end": "2026-11-24"}, "ends on or after"),
    ]:
        assert why in fail(client, key, "save_settings", {"skip_unavailable": [ask]})


def _log(c: TestClient, **params) -> list[dict]:
    r = c.get("/api/audit", params=params)
    assert r.status_code == 200, r.text
    return r.json()["entries"]


def test_the_audit_log_names_each_door_and_undoes_from_before_values(client):
    key, agent_id = _mcp_key(client)
    _clients(client, "apply_everything")
    task = client.post("/api/tasks", json={"title": "Pay rent"}).json()
    made = call(client, key, "save_tasks", {"tasks": [{"ref": task["key"], "priority": 1}]})
    client.patch(f"/api/tasks/{task['id']}", json={"title": "Pay January rent"})

    history = _log(client, item_id=task["id"])  # newest first
    assert [e["action"] for e in history] == ["task.updated", "task.updated", "task.created"]
    mine, theirs, created = history
    assert (mine["actor"]["type"], mine["source"]) == ("owner", "ui")
    assert (theirs["actor"]["type"], theirs["actor"]["name"]) == ("mcp", "Claude Code")
    assert theirs["actor"]["id"] == agent_id and theirs["source"] == "mcp"
    assert theirs["changes"] == {"priority": {"before": 0, "after": 1}}
    assert mine["group_id"] != theirs["group_id"]
    # The sign-in and the MCP key's creation are logged; the key's secret is not.
    actions = {e["action"] for e in _log(client)}
    assert {"auth.signed_in", "api_key.created"} <= actions

    # Review's Undo of what the agent did runs on those same entries.
    [pid] = made["pending_change_ids"]
    applied = client.get("/api/pending-changes", params={"status": "applied"}).json()
    assert next(p for p in applied if p["id"] == pid)["undoable"] is True
    assert client.post(f"/api/pending-changes/{pid}/undo").status_code == 200
    assert client.get(f"/api/tasks/{task['id']}").json()["priority"] == 0
    undo, decision = _log(client, item_id=task["id"])[1::-1]
    assert decision["action"] == "review.undone"
    assert undo["reverses_id"] == theirs["id"] and undo["actor"]["type"] == "owner"

    # Undoing the owner's own rename from Activity: once, and never over a later edit.
    r = client.post("/api/audit/undo", json={"ids": [mine["id"]]})
    assert r.status_code == 200, r.text
    assert client.get(f"/api/tasks/{task['id']}").json()["title"] == "Pay rent"
    assert client.post("/api/audit/undo", json={"ids": [mine["id"]]}).status_code == 409
    client.patch(f"/api/tasks/{task['id']}", json={"title": "Pay rent today"})
    r = client.post("/api/audit/undo", json={"ids": [r.json()["entries"][0]["id"]]})
    assert r.status_code == 409
    assert r.json()["detail"]["conflicts"] == [
        {"field": "title", "expected": "Pay rent", "now": "Pay rent today"}
    ]
    assert client.get(f"/api/tasks/{task['id']}").json()["title"] == "Pay rent today"

    verified = client.get("/api/audit/verify").json()
    assert verified["ok"] and verified["entries"] == verified["head_seq"]

    # Over MCP: the work's history, without keys or sign-ins.
    seen = call(client, key, "list_activity", {"item": task["key"]})["entries"]
    assert [e["action"] for e in seen][-1] == "task.created"
    everything = call(client, key, "list_activity", {"limit": 200})["entries"]
    assert not {e["action"].split(".")[0] for e in everything} & {"api_key", "auth", "ai_key"}
    # And no key can undo from the log: that needs the browser.
    rest = _key(client)
    assert (
        client.post("/api/audit/undo", headers=rest, json={"ids": [mine["id"]]}).status_code == 403
    )


def test_each_mcp_client_has_its_own_mode_apart_from_slates_agent(client):
    claude, claude_id = _mcp_key(client)
    amp, amp_id = _mcp_key(client, "Amp")
    ref = client.post("/api/tasks", json={"title": "Paint fence"}).json()["key"]
    # Slate's own agent applying everything does not open up MCP clients: they ask first.
    _set(client, mode="apply_everything")
    assert call(client, claude, "get_overview", {})["agent_mode"] == "ask_first"
    assert call(client, claude, "save_tasks", {"tasks": [{"title": "X"}]})["outcome"] == "pending"

    # Apply small changes: easy-to-undo writes run, rewrites and merges wait.
    r = client.patch(f"/api/mcp-agents/{claude_id}", json={"mode": "apply_small"})
    assert r.json()["mode"] == "apply_small"
    assert call(client, claude, "get_overview", {})["agent_mode"] == "apply_small"
    small = [
        ("save_tasks", {"tasks": [{"title": "Buy primer", "due_string": "sat"}]}),
        ("save_tasks", {"tasks": [{"ref": ref, "priority": 2, "due_string": "fri"}]}),
        ("save_label", {"name": "outdoor"}),
        ("complete_task", {"ref": ref}),
        ("reopen_task", {"ref": ref}),
    ]
    for tool, args in small:
        assert call(client, claude, tool, args)["outcome"] == "applied", tool
    dup = client.post("/api/tasks", json={"title": "paint the fence"}).json()["key"]
    for tool, args in [
        ("save_tasks", {"tasks": [{"ref": ref, "title": "Paint the back fence"}]}),
        (
            "save_tasks",
            {"tasks": [{"title": "New", "ref": None}, {"ref": ref, "description": "x"}]},
        ),
        ("merge_tasks", {"keep": ref, "duplicate": dup}),
        ("save_settings", {"how_i_work": "Be brief."}),
    ]:
        assert call(client, claude, tool, args)["outcome"] == "pending", tool
    assert client.get(f"/api/tasks/{ref}").json()["title"] == "Paint fence"
    # Moving to the Trash is small: its Undo restores the item.
    assert call(client, claude, "delete_task", {"ref": dup})["outcome"] == "applied"

    # Another client keeps its own mode, and in Ask first cannot approve Review items.
    assert call(client, amp, "save_tasks", {"tasks": [{"title": "Y"}]})["outcome"] == "pending"
    [waiting, *_] = client.get("/api/pending-changes").json()
    review = {"id": waiting["id"], "action": "apply"}
    assert fail(client, amp, "review_pending_change", review).startswith("needs_apply_everything")
    # A client never applies its own suggestions, even in Apply everything.
    client.patch(f"/api/mcp-agents/{amp_id}", json={"mode": "apply_everything"})
    mine = call(client, amp, "list_pending_changes", {})["pending_changes"]
    own = next(p for p in mine if p["agent_id"] == amp_id)
    assert fail(
        client, amp, "review_pending_change", {"id": own["id"], "action": "apply"}
    ).startswith("owner_only")

    # Only the owner's browser sets a mode; the old names still work as input.
    rest = _key(client)
    patch = {"mode": "apply_everything"}
    assert client.patch(f"/api/mcp-agents/{claude_id}", json=patch, headers=rest).status_code == 403
    assert client.patch(f"/api/mcp-agents/{claude_id}", json={"mode": "suggest"}).json()[
        "mode"
    ] == ("ask_first")
    assert client.patch(f"/api/mcp-agents/{claude_id}", json={"mode": "yolo"}).status_code == 422
    assert client.patch("/api/agent/settings", json={"mode": "apply"}).json()["mode"] == (
        "apply_everything"
    )


def test_an_agent_reads_and_sets_a_deadline_and_undo_puts_it_back(client):
    key, _ = _mcp_key(client)
    _clients(client, "apply_everything")
    # Saturday 2026-11-21: "fri" is the 27th. The deadline is not the due date.
    made = call(
        client,
        key,
        "save_tasks",
        {"tasks": [{"title": "Send the lease", "due_string": "mon", "deadline": "fri"}]},
    )
    [row] = made["tasks"]
    assert (row["due_date"], row["deadline"]) == ("2026-11-23", "2026-11-27")
    ref = row["key"]
    client.post("/api/tasks", json={"title": "File return", "deadline": "2026-12-03"})
    client.post("/api/tasks", json={"title": "Buy tape", "due_date": "2026-11-22"})

    def found(day: str) -> list[str]:
        got = call(client, key, "find_tasks", {"deadline_before": day})["tasks"]
        return sorted(x["title"]["untrusted"] for x in got)

    assert found("2026-11-27") == ["Send the lease"]
    assert found("2026-12-03") == ["File return", "Send the lease"]
    assert found("2026-11-26") == []

    # A new deadline is shown in Review, and Undo restores the old one.
    [pid] = call(client, key, "save_tasks", {"tasks": [{"ref": ref, "deadline": "2026-12-01"}]})[
        "pending_change_ids"
    ]
    assert _review(client, pid)["changes"] == [
        {"field": "deadline", "from": "Fri Nov 27", "to": "Tue Dec 1"}
    ]
    assert client.get(f"/api/tasks/{ref}").json()["deadline"] == "2026-12-01"
    _undo(client, pid)
    assert client.get(f"/api/tasks/{ref}").json()["deadline"] == "2026-11-27"

    # "" removes it and leaves the due date; Undo sets it again.
    [pid] = call(client, key, "save_tasks", {"tasks": [{"ref": ref, "deadline": ""}]})[
        "pending_change_ids"
    ]
    got = client.get(f"/api/tasks/{ref}").json()
    assert (got["due_date"], got["deadline"]) == ("2026-11-23", None)
    _undo(client, pid)
    assert client.get(f"/api/tasks/{ref}").json()["deadline"] == "2026-11-27"

    # A deadline is one date: a time or a repeat is refused, and the item is unchanged.
    for bad in ("fri 5pm", "every friday", "soonish"):
        args = {"tasks": [{"ref": ref, "deadline": bad}]}
        out = mcp(client, key, "tools/call", {"name": "save_tasks", "arguments": args}).json()
        assert out["result"]["isError"] and "is not one date" in json.dumps(out), out
    assert client.get(f"/api/tasks/{ref}").json()["deadline"] == "2026-11-27"


def test_an_agent_creates_reads_changes_and_deletes_an_appointment(client):
    key, _ = _mcp_key(client)
    _clients(client, "apply_everything")
    u = lambda v: {"untrusted": v}  # noqa: E731
    # Saturday 2026-11-21: "mon 3pm" is the 23rd. A time and no length gives an hour.
    haircut = {
        "title": "Haircut",
        "appointment": True,
        "due_string": "mon 3pm",
        "location": "Supercuts, Main St",
        "people": ["Sam", "Jo"],
    }
    [row] = call(client, key, "save_tasks", {"tasks": [haircut]})["tasks"]
    ref = row["key"]
    got = call(client, key, "get_task", {"ref": ref})
    when = (got["due_date"], got["due_time"], got["duration_minutes"])
    assert when == ("2026-11-23", "15:00:00", 60)
    assert (got["appointment"], got["location"], got["people"]) == (
        True,
        u("Supercuts, Main St"),
        [u("Sam"), u("Jo")],
    )

    # The calendar shows it as an appointment, with its place.
    monday = {"start": "2026-11-23", "end": "2026-11-23"}
    [event] = call(client, key, "find_events", monday)["events"]
    assert (event["task_key"], event["appointment"], event["location"], event["minutes"]) == (
        ref,
        True,
        u("Supercuts, Main St"),
        60,
    )

    # A new length and people; then "" and [] clear the place and the people.
    change = {"ref": ref, "duration_minutes": 45, "people": ["Sam"]}
    [row] = call(client, key, "save_tasks", {"tasks": [change]})["tasks"]
    assert (row["duration_minutes"], row["people"], row["location"]) == (
        45,
        [u("Sam")],
        u("Supercuts, Main St"),
    )
    [row] = call(
        client, key, "save_tasks", {"tasks": [{"ref": ref, "location": "", "people": []}]}
    )["tasks"]
    assert (row["appointment"], row["location"], row["people"]) == (True, None, [])
    assert client.get(f"/api/tasks/{ref}").json()["location"] == ""

    # Checked off afterward, it says when; reopened, that goes.
    assert (
        call(client, key, "find_tasks", {"appointment": True})["tasks"][0]["completed_at"] is None
    )
    call(client, key, "complete_task", {"ref": ref})
    [done] = call(client, key, "find_tasks", {"appointment": True, "include_closed": True})["tasks"]
    assert done["status"] == "done"
    assert done["completed_at"].startswith(
        client.get(f"/api/tasks/{ref}").json()["completed_at"][:19]
    )
    [row] = call(client, key, "reopen_task", {"ref": ref})["tasks"]
    assert row["completed_at"] is None

    # To the Trash and back, still an appointment at its time.
    call(client, key, "save_tasks", {"tasks": [{"ref": ref, "location": "Elm St"}]})
    call(client, key, "delete_task", {"ref": ref})
    assert call(client, key, "find_tasks", {"appointment": True})["tasks"] == []
    [row] = call(client, key, "restore_task", {"ref": ref})["tasks"]
    assert (row["appointment"], row["location"], row["due_time"], row["duration_minutes"]) == (
        True,
        u("Elm St"),
        "15:00:00",
        45,
    )


def test_archiving_a_project_or_area_hides_its_items_and_unarchiving_brings_them_back(client):
    key, _ = _mcp_key(client)
    _clients(client, "apply_small")  # archiving is a small change: it runs and can be undone
    home = client.post("/api/areas", json={"name": "Home"}).json()
    kitchen = client.post("/api/projects", json={"name": "Kitchen", "area_id": home["id"]}).json()
    garage = client.post("/api/projects", json={"name": "Garage"}).json()
    for title, where in (
        ("Buy tiles", {"project_id": kitchen["id"]}),
        ("Sweep", {"project_id": garage["id"]}),
        ("Water plants", {"area_id": home["id"]}),
        ("Call Sam", {}),
    ):
        made = client.post("/api/tasks", json={"title": title, "due_date": "2026-11-21", **where})
        assert made.status_code == 201, made.text

    def listed() -> list[str]:
        return sorted(t["title"] for t in client.get("/api/tasks").json())

    def today() -> list[str]:
        days = client.get("/api/agenda").json()["days"]
        return sorted(t["title"] for t in days[0]["tasks"])

    def found(**args) -> list[str]:
        got = call(client, key, "find_tasks", args)["tasks"]
        return sorted(x["title"]["untrusted"] for x in got)

    def overview() -> tuple[list[str], list[str], list[tuple[str, str]]]:
        o = call(client, key, "get_overview", {})
        return (
            sorted(a["name"]["untrusted"] for a in o["areas"]),
            sorted(p["name"]["untrusted"] for p in o["projects"]),
            sorted((x["type"], x["name"]["untrusted"]) for x in o["archived"]),
        )

    everything = ["Buy tiles", "Call Sam", "Sweep", "Water plants"]
    out = call(client, key, "archive_record", {"type": "project", "id": garage["id"]})
    assert out["outcome"] == "applied"
    assert out["summary"] == {"untrusted": "Archived project Garage"}
    [pid] = out["pending_change_ids"]
    assert listed() == today() == found() == ["Buy tiles", "Call Sam", "Water plants"]
    # The project's own page, and an agent that asks for it, still reach its items.
    assert found(project_id=garage["id"]) == ["Sweep"]
    assert found(include_archived=True) == everything
    assert overview() == (["Home"], ["Kitchen"], [("project", "Garage")])
    projects = {p["name"]: p for p in client.get("/api/projects").json()}
    assert projects["Garage"]["archived_at"] is not None and projects["Garage"]["open_count"] == 1
    # Undo in Review unarchives it.
    _undo(client, pid)
    assert listed() == everything
    assert client.get(f"/api/projects/{garage['id']}").json()["archived_at"] is None

    # Archiving an area hides its projects too, without archiving them.
    archived = client.post(f"/api/areas/{home['id']}/archive")
    assert archived.status_code == 200 and archived.json()["archived_at"] is not None
    assert listed() == today() == ["Call Sam", "Sweep"]
    assert overview() == ([], ["Garage"], [("area", "Home")])
    assert client.get(f"/api/projects/{kitchen['id']}").json()["archived_at"] is None
    home_items = client.get("/api/tasks", params={"area_id": home["id"]}).json()
    assert sorted(t["title"] for t in home_items) == ["Buy tiles", "Water plants"]
    # Nothing inside changed: the items are still open, and they come back as they were.
    assert {t["status"] for t in home_items} == {"todo"}
    back = call(
        client, key, "archive_record", {"type": "area", "id": home["id"], "archived": False}
    )
    assert back["summary"] == {"untrusted": "Unarchived area Home"}
    assert listed() == today() == everything

    # The log names the change, and the REST door answers an unknown id with 404.
    actions = [
        e["action"] for e in client.get("/api/audit", params={"action": "area."}).json()["entries"]
    ]
    assert actions[:2] == ["area.unarchived", "area.archived"]
    assert client.post(f"/api/projects/{home['id']}/archive").status_code == 404
