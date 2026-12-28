"""HTTP contract and auth, through the real app with injected fakes (no mocks)."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from uuid import UUID

import pytest
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

from slate.app import create_app
from slate.auth import FakeOAuthProvider, Identity, SessionAuthenticator
from slate.clock import FixedClock
from slate.container import Container
from slate.repositories.memory import MemoryUnitOfWorkFactory
from slate.seed import seed_workspace

NOW = datetime(2026, 11, 21, 14, 0, tzinfo=UTC)  # Sat 09:00 in New York
ISSUER = "https://tenant.example.test/"
ME = Identity(issuer=ISSUER, subject="auth0|me", name="Me", email="me@example.com")
YOU = Identity(issuer=ISSUER, subject="google-oauth2|you", name="You", email=None)


def _container(**kw) -> Container:
    clock = FixedClock(NOW)
    signer = URLSafeTimedSerializer("x" * 40)
    return Container(
        clock=clock,
        uow_factory=kw.pop("uow_factory", None) or MemoryUnitOfWorkFactory(clock),
        authenticator=SessionAuthenticator(signer),
        oauth=FakeOAuthProvider(kw.pop("identity", ME)),
        signer=signer,
        allowed_user_ids=frozenset({YOU.subject}),
        allowed_emails=frozenset({"me@example.com"}),
        secure_cookies=False,
        **kw,
    )


def _client(container: Container) -> TestClient:
    return TestClient(create_app(container, serve_frontend=False))


@pytest.fixture
def client():
    with _client(_container()) as c:
        yield c


def _sign_in(c: TestClient, return_to: str = "/") -> None:
    r = c.get(f"/auth/signin?return_to={return_to}", follow_redirects=False)
    assert r.status_code == 303
    state = r.headers["location"].split("state=")[1]
    r = c.get(f"/auth/callback?code=ok&state={state}", follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"] == return_to


def _key(c: TestClient, kind: str = "rest") -> dict[str, str]:
    r = c.post("/api/api-keys", json={"name": "agent", "kind": kind})
    assert r.status_code == 201
    return {"Authorization": f"Bearer {r.json()['secret']}"}


def test_requires_auth_until_signed_in(client):
    assert client.get("/api/tasks").status_code == 401
    assert client.get("/healthz").status_code == 200
    assert client.get("/readyz").status_code == 200
    _sign_in(client, "/projects/x")
    me = client.get("/api/me").json()
    assert (me["name"], me["email"], me["via"]) == ("Me", "me@example.com", "session")


def test_sign_in_records_one_user_and_workspace_per_identity():
    container = _container()
    with _client(container) as c:
        _sign_in(c)
        first = c.get("/api/me").json()
        c.post("/auth/signout")
        _sign_in(c)
        assert c.get("/api/me").json() == first
    assert isinstance(container.uow_factory, MemoryUnitOfWorkFactory)
    [account] = container.uow_factory.db.table("users").values()
    [ws] = container.uow_factory.db.table("workspaces").values()
    assert (str(account.id), account.subject) == (first["id"], "auth0|me")
    assert (str(ws.id), ws.owner_id) == (first["workspace_id"], account.id)


def test_admission_by_subject_or_verified_email():
    # YOU has no verified email but its subject is allowlisted.
    with _client(_container(identity=YOU)) as c:
        _sign_in(c)
        assert c.get("/api/me").json()["name"] == "You"
    stranger = Identity(issuer=ISSUER, subject="auth0|x", name="X", email="x@example.com")
    # The provider leaves email unset when it is not verified, even for an allowed address.
    unverified = Identity(issuer=ISSUER, subject="auth0|me2", name="Me", email=None)
    for identity in (stranger, unverified):
        container = _container(identity=identity)
        with _client(container) as c:
            c.get("/auth/signin", follow_redirects=False)
            forged = c.get("/auth/callback?code=ok&state=forged")
            # A page with a way back in, not a JSON error: the browser came here itself.
            assert forged.status_code == 400 and 'href="/auth/signin"' in forged.text
            assert c.get("/auth/callback?error=access_denied").status_code == 400
            r = c.get("/auth/signin", follow_redirects=False)
            state = r.headers["location"].split("state=")[1]
            denied = c.get(f"/auth/callback?code=ok&state={state}")
            assert denied.status_code == 403 and identity.subject in denied.text
            assert c.get("/api/tasks").status_code == 401
        assert isinstance(container.uow_factory, MemoryUnitOfWorkFactory)
        assert container.uow_factory.db.table("users") == {}


def test_api_keys_are_per_user_revocable_and_kind_bound(client):
    _sign_in(client)
    agent = _key(client)
    me = client.get("/api/me", headers=agent).json()
    assert me["via"] == "key" and me["name"] == "Me"
    # Keys cannot manage keys or settings.
    assert client.get("/api/api-keys", headers=agent).status_code == 403
    assert client.post("/api/api-keys", json={"name": "x"}, headers=agent).status_code == 403
    assert client.patch("/api/settings", json={"timezone": "UTC"}, headers=agent).status_code == 403
    # An MCP key never works on REST.
    assert client.get("/api/tasks", headers=_key(client, "mcp")).status_code == 403
    [listed, _] = sorted(client.get("/api/api-keys").json(), key=lambda k: k["kind"] != "rest")
    assert "secret" not in listed and listed["last_used_at"] is not None
    assert client.delete(f"/api/api-keys/{listed['id']}").status_code == 204
    assert client.get("/api/me", headers=agent).status_code == 401
    assert client.get("/api/me", headers={"Authorization": "Bearer nope"}).status_code == 401


def test_two_people_never_see_each_other():
    container = _container()
    other = _container(identity=YOU, uow_factory=container.uow_factory)
    with _client(container) as a, _client(other) as b:
        _sign_in(a)
        _sign_in(b)
        assert a.get("/api/me").json()["workspace_id"] != b.get("/api/me").json()["workspace_id"]
        project = a.post("/api/projects", json={"name": "Secret"}).json()
        task = a.post("/api/tasks", json={"title": "Mine", "project_id": project["id"]}).json()
        a.post(f"/api/tasks/{task['id']}/comments", json={"body": "private"})
        comment = a.get(f"/api/tasks/{task['id']}/comments").json()[0]
        theirs = b.post("/api/tasks", json={"title": "Theirs"}).json()

        # Each workspace numbers from SLT-1.
        assert task["key"] == theirs["key"] == "SLT-1"
        assert b.get("/api/tasks/SLT-1").json()["title"] == "Theirs"
        assert [t["title"] for t in b.get("/api/tasks").json()] == ["Theirs"]
        assert b.get("/api/projects").json() == []
        for method, path in [
            ("get", f"/api/tasks/{task['id']}"),
            ("delete", f"/api/tasks/{task['id']}"),
            ("get", f"/api/projects/{project['id']}"),
            ("delete", f"/api/projects/{project['id']}"),
            ("delete", f"/api/comments/{comment['id']}"),
        ]:
            assert getattr(b, method)(path).status_code == 404, path
        # Linking to A's project is refused as unknown.
        r = b.patch(f"/api/tasks/{theirs['id']}", json={"project_id": project["id"]})
        assert r.status_code == 422
        assert a.get(f"/api/tasks/{task['id']}").json()["comment_count"] == 1


def test_cross_origin_cookie_write_is_refused(client):
    _sign_in(client)
    evil = {"Origin": "https://evil.example"}
    assert client.post("/api/tasks", json={"title": "x"}, headers=evil).status_code == 403
    assert client.post("/api/tasks", json={"title": "x"}).status_code == 201


def test_routes_take_uuids_not_integers(client):
    _sign_in(client)
    area = client.post("/api/areas", json={"name": "Home"}).json()
    assert len(area["id"]) == 36
    assert client.get("/api/projects/1").status_code == 422
    assert (
        client.patch(f"/api/areas/{area['id']}", json={"name": "House"}).json()["name"] == "House"
    )
    assert client.get("/api/tasks/123").status_code == 404


def test_task_lifecycle_by_key(client):
    _sign_in(client)
    agent = _key(client)
    t = client.post(
        "/api/tasks/quick-add", json={"text": "Water plants every day p4"}, headers=agent
    ).json()
    assert t["key"] == f"SLT-{t['number']}" and t["priority"] == 0
    assert t["due_date"] == "2026-11-21" and t["recurrence"]["mode"] == "fixed"

    done = client.post(f"/api/tasks/{t['key']}/complete", headers=agent).json()["task"]
    assert done["due_date"] == "2026-11-22" and done["status"] == "todo"

    # A typed date moves only this run; the rule stays.
    moved = client.patch(
        f"/api/tasks/{t['key']}", json={"due_string": "2026-11-30"}, headers=agent
    ).json()
    assert moved["due_date"] == "2026-11-30" and moved["recurrence"] is not None

    cleared = client.patch(
        f"/api/tasks/{t['key']}", json={"clear_recurrence": True, "due_date": None}, headers=agent
    ).json()
    assert cleared["recurrence"] is None and cleared["due_date"] is None

    # A duration comes from quick-add's "for 45m" and clears with null.
    block = client.post(
        "/api/tasks/quick-add", json={"text": "Deep work tomorrow 9am for 1h30m"}, headers=agent
    ).json()
    assert (block["title"], block["due_time"], block["duration_minutes"]) == (
        "Deep work",
        "09:00:00",
        90,
    )
    too_long = {"duration_minutes": 2000}
    assert (
        client.patch(f"/api/tasks/{block['key']}", json=too_long, headers=agent).status_code == 422
    )
    unset = client.patch(
        f"/api/tasks/{block['key']}", json={"duration_minutes": None}, headers=agent
    ).json()
    assert unset["duration_minutes"] is None and unset["due_time"] == "09:00:00"

    client.post(f"/api/tasks/{t['id']}/comments", json={"body": "hi"}, headers=agent)
    kinds = [a["kind"] for a in client.get(f"/api/tasks/{t['id']}/activity", headers=agent).json()]
    assert kinds[:2] == ["created", "completed_run"] and "commented" in kinds
    assert client.get("/api/tasks/SLT-999", headers=agent).status_code == 404


def test_a_deleted_task_waits_in_the_trash_and_can_be_restored(client):
    _sign_in(client)
    t = client.post("/api/tasks", json={"title": "Paint the hall", "due_string": "today"}).json()
    client.post("/api/tasks", json={"title": "Buy paint", "parent_id": t["id"]})
    client.post(f"/api/tasks/{t['id']}/comments", json={"body": "eggshell"})
    assert client.delete(f"/api/trash/{t['id']}").status_code == 404  # not in the Trash yet

    assert client.delete(f"/api/tasks/{t['key']}").status_code == 204
    assert client.get(f"/api/tasks/{t['id']}").status_code == 404
    assert client.patch(f"/api/tasks/{t['id']}", json={"title": "x"}).status_code == 404
    assert client.get("/api/tasks", params={"include_closed": True}).json() == []
    agenda = client.get("/api/agenda").json()
    assert [x for d in agenda["days"] for x in d["tasks"]] == []
    binned = client.get("/api/trash").json()
    assert [(x["title"], x["deleted_at"]) for x in binned] == [
        ("Paint the hall", "2026-11-21T14:00:00Z")
    ]

    back = client.post(f"/api/trash/{t['key']}/restore").json()
    assert (back["id"], back["deleted_at"], back["comment_count"], back["subtask_count"]) == (
        t["id"],
        None,
        1,
        1,
    )
    assert client.get("/api/trash").json() == []
    assert client.post(f"/api/trash/{t['id']}/restore").status_code == 404

    client.delete(f"/api/tasks/{t['id']}")
    assert client.delete(f"/api/trash/{t['id']}").status_code == 204
    assert client.post(f"/api/trash/{t['id']}/restore").status_code == 404
    assert client.get("/api/trash").json() == []


def test_export_holds_everything_you_wrote_and_no_one_elses():
    container = _container()
    with _client(container) as c:
        _sign_in(c)
        c.patch("/api/agent/settings", json={"instructions": "Batch calls on weekday afternoons."})
        area = c.post("/api/areas", json={"name": "Home"}).json()
        kept = c.post("/api/tasks", json={"title": "Call Sam", "area_id": area["id"]}).json()
        c.post(f"/api/tasks/{kept['id']}/comments", json={"body": "after 3pm"})
        c.post(f"/api/tasks/{kept['id']}/complete")
        binned = c.post("/api/tasks", json={"title": "Old idea", "kind": "note"}).json()
        c.delete(f"/api/tasks/{binned['id']}")
        c.post("/auth/signout")
        container.oauth = FakeOAuthProvider(YOU)
        _sign_in(c)
        c.post("/api/tasks", json={"title": "Someone else's"})
        c.post("/auth/signout")
        container.oauth = FakeOAuthProvider(ME)
        _sign_in(c)

        r = c.get("/api/export")
        assert r.status_code == 200
        assert r.headers["content-disposition"] == (
            'attachment; filename="slate-export-2026-11-21.json"'
        )
        data = r.json()
        assert (data["format"], data["version"]) == ("slate-export", 1)
        assert data["settings"]["how_i_work"] == "Batch calls on weekday afternoons."
        assert [a["name"] for a in data["areas"]] == ["Home"]
        assert [(t["key"], t["title"], t["status"], t["deleted_at"]) for t in data["tasks"]] == [
            (kept["key"], "Call Sam", "done", None),
            (binned["key"], "Old idea", "todo", "2026-11-21T14:00:00+00:00"),
        ]
        assert [x["body"] for x in data["comments"]] == ["after 3pm"]
        assert {a["kind"] for a in data["activity"]} >= {"created", "commented", "completed"}
        assert "workspace_id" not in data["tasks"][0]
        # A REST key can take the backup too, for a script.
        assert c.get("/api/export", headers=_key(c)).status_code == 200


def test_answers_go_out_compressed(client):
    _sign_in(client)
    for n in range(40):
        client.post("/api/tasks", json={"title": f"Task number {n} with a longer title"})
    r = client.get("/api/tasks", headers={"Accept-Encoding": "gzip"})
    assert r.headers["content-encoding"] == "gzip" and len(r.json()) == 40
    assert (
        "content-encoding" not in client.get("/api/tasks", headers={"Accept-Encoding": ""}).headers
    )


def test_demo_seed_gives_a_full_today():
    container = _container()
    with _client(container) as client:
        _sign_in(client)
        ws = client.get("/api/me").json()["workspace_id"]
        asyncio.run(seed_workspace(container, UUID(ws)))
        ag = client.get("/api/agenda").json()
        assert len(ag["overdue"]) >= 2 and len(ag["days"][0]["tasks"]) >= 3
        assert any(d["ghosts"] for d in ag["days"])


def test_two_people_share_one_browser_by_signing_out():
    """Sign in, work, sign out, sign in as someone else, in one browser.

    The provider fake keeps a single sign-on session like Auth0: unless sign-out
    ends it, the next sign-in silently returns the first person again.
    """
    container = _container()
    provider = container.oauth
    assert isinstance(provider, FakeOAuthProvider)
    with _client(container) as c:
        _sign_in(c)
        me = c.get("/api/me").json()
        mine = c.post("/api/tasks", json={"title": "Matt's"}).json()

        out = c.post("/auth/signout", follow_redirects=False)
        assert out.status_code == 303
        logout = out.headers["location"]
        assert logout.startswith(FakeOAuthProvider.LOGOUT)
        assert "post_logout_redirect_uri=http%3A%2F%2Ftestserver%2F" in logout
        assert c.get("/api/me").status_code == 401
        provider.end_session(logout)  # the browser follows the redirect
        assert provider.session is None

        provider.identity = YOU  # who types their credentials at the login prompt
        _sign_in(c)
        you = c.get("/api/me").json()
        assert (you["name"], you["via"]) == ("You", "session")
        assert you["workspace_id"] != me["workspace_id"]
        assert c.get("/api/tasks").json() == []
        assert c.get(f"/api/tasks/{mine['id']}").status_code == 404
        assert c.post("/api/tasks", json={"title": "Yours"}).json()["key"] == "SLT-1"

        c.post("/auth/signout", follow_redirects=False)
        provider.session = None
        provider.identity = ME
        _sign_in(c)
        assert c.get("/api/me").json()["workspace_id"] == me["workspace_id"]
        assert [t["title"] for t in c.get("/api/tasks").json()] == ["Matt's"]


def test_refused_account_can_switch_to_another():
    stranger = Identity(issuer=ISSUER, subject="auth0|x", name="X", email="x@example.com")
    container = _container(identity=stranger)
    provider = container.oauth
    assert isinstance(provider, FakeOAuthProvider)
    with _client(container) as c:
        r = c.get("/auth/signin", follow_redirects=False)
        state = r.headers["location"].split("state=")[1]
        refused = c.get(f"/auth/callback?code=ok&state={state}")
        assert refused.status_code == 403 and "text/html" in refused.headers["content-type"]
        assert "auth0|x" in refused.text and "Sign in with a different account" in refused.text
        switch = refused.text.split('<a href="')[1].split('"')[0].replace("&amp;", "&")
        provider.end_session(switch)
        provider.identity = ME
        _sign_in(c)
        assert c.get("/api/me").json()["name"] == "Me"


def test_item_types_shape_tasks_and_notes(client):
    _sign_in(client)
    assert [t["key"] for t in client.get("/api/item-types").json()] == ["task", "note", "habit"]
    habit = {"key": "practice", "name": "Practice", "description": "Something I practice daily."}
    assert client.post("/api/item-types", json=habit).status_code == 200
    assert client.post("/api/item-types", json=habit).status_code == 409

    stretch = client.post("/api/tasks", json={"title": "Stretch", "kind": "practice"}).json()
    note = client.post("/api/tasks", json={"title": "Stoic ideas", "kind": "note"}).json()
    client.post("/api/tasks", json={"title": "Pay rent", "due_string": "fri"})
    r = client.post("/api/tasks", json={"title": "x", "kind": "note", "due_string": "fri"})
    assert r.status_code == 422
    assert client.post("/api/tasks", json={"title": "x", "kind": "nope"}).status_code == 422

    listed = client.get("/api/tasks", params={"kind": ["note", "practice"]}).json()
    assert {t["id"] for t in listed} == {stretch["id"], note["id"]}

    renamed = client.patch("/api/item-types/practice", json={"name": "Routine"}).json()
    assert (renamed["key"], renamed["name"]) == ("practice", "Routine")
    assert client.delete("/api/item-types/practice").status_code == 409
    assert client.delete("/api/item-types/task").status_code == 409
    client.patch(f"/api/tasks/{stretch['id']}", json={"kind": "task"})
    assert client.delete("/api/item-types/practice").status_code == 204


def test_labels_can_be_changed_on_an_existing_task(client):
    _sign_in(client)
    errand = client.post("/api/labels", json={"name": "errand"}).json()
    task = client.post("/api/tasks", json={"title": "Buy tiles"}).json()
    r = client.patch(f"/api/tasks/{task['id']}", json={"label_ids": [errand["id"]]})
    assert r.status_code == 200 and r.json()["label_ids"] == [errand["id"]]


def test_items_are_assigned_to_a_person_or_an_agent_and_filter_by_it(client):
    _sign_in(client)
    me = client.get("/api/me").json()
    agent_id = client.post("/api/api-keys", json={"name": "Claude Code", "kind": "mcp"}).json()[
        "agent_id"
    ]
    bot = {"kind": "agent", "id": agent_id}
    parent = client.post("/api/tasks", json={"title": "Ship it", "assignee": bot}).json()
    assert parent["assignee"] == {**bot, "name": "Claude Code"}
    sub = client.post("/api/tasks", json={"title": "Test it", "parent_id": parent["id"]}).json()
    assert sub["assignee"] is None  # subtasks are assigned on their own
    sub = client.patch(
        f"/api/tasks/{sub['key']}", json={"assignee": {"kind": "user", "id": me["id"]}}
    ).json()
    assert sub["assignee"] == {"kind": "user", "id": me["id"], "name": "Me"}
    client.post("/api/tasks", json={"title": "Loose end"})

    def listed(assignee: str) -> list[str]:
        r = client.get("/api/tasks", params={"assignee": assignee, "sort": "created"})
        return [t["title"] for t in r.json()]

    assert listed(f"agent:{agent_id}") == ["Ship it"]
    assert listed(f"user:{me['id']}") == ["Test it"]
    assert "Loose end" in listed("unassigned") and "Ship it" not in listed("unassigned")
    assert client.get("/api/tasks", params={"assignee": "bob"}).status_code == 422

    # Someone outside the workspace, or an unknown agent, cannot be assigned.
    stranger = {"kind": "user", "id": "00000000-0000-7000-8000-000000000000"}
    assert client.patch(f"/api/tasks/{sub['key']}", json={"assignee": stranger}).status_code == 422
    ghost = {"kind": "agent", "id": stranger["id"]}
    assert client.patch(f"/api/tasks/{sub['key']}", json={"assignee": ghost}).status_code == 422
    assert (
        client.patch(f"/api/tasks/{parent['key']}", json={"assignee": None}).json()["assignee"]
        is None
    )
    kinds = [a["kind"] for a in client.get(f"/api/tasks/{parent['key']}/activity").json()]
    assert kinds == ["created", "assigned", "unassigned"]


def test_a_habit_lapses_instead_of_going_overdue_and_shows_its_streak():
    container = _container()
    clock = container.clock
    assert isinstance(clock, FixedClock)
    with _client(container) as client:
        _sign_in(client)
        _habit_lapses(client, clock)


def _habit_lapses(client: TestClient, clock: FixedClock) -> None:
    types = {t["key"]: t for t in client.get("/api/item-types").json()}
    assert (types["habit"]["lapse_missed"], types["task"]["lapse_missed"]) == (True, False)
    clock.set(datetime(2026, 11, 17, 14, 0, tzinfo=UTC))
    habit = client.post(
        "/api/tasks", json={"title": "Stretch", "kind": "habit", "due_string": "every day"}
    ).json()
    chore = client.post("/api/tasks", json={"title": "Water", "due_string": "every day"}).json()
    client.post(f"/api/tasks/{habit['id']}/complete")  # done Tue 17; then missed 18-20
    client.patch(f"/api/tasks/{chore['id']}", json={"due_date": "2026-11-18"})
    clock.set(NOW)

    agenda = client.get("/api/agenda", params={"end": "2026-11-21"}).json()
    assert [t["title"] for t in agenda["overdue"]] == ["Water"]
    assert [t["title"] for t in agenda["days"][0]["tasks"]] == ["Stretch"]
    got = client.get(f"/api/tasks/{habit['key']}").json()
    assert got["due_date"] == "2026-11-21"
    assert got["streak"] == {"current": 0, "best": 1}
    assert client.get(f"/api/tasks/{chore['id']}").json()["streak"] is None
    missed = [
        a["data"]["due"]
        for a in client.get(f"/api/tasks/{habit['id']}/activity").json()
        if a["kind"] == "missed_run"
    ]
    assert missed == ["2026-11-18", "2026-11-19", "2026-11-20"]

    done = client.post(f"/api/tasks/{habit['id']}/complete").json()["task"]
    assert (done["due_date"], done["streak"]) == ("2026-11-22", {"current": 1, "best": 1})
    clock.advance(days=1)
    done = client.post(f"/api/tasks/{habit['id']}/complete").json()["task"]
    assert done["streak"] == {"current": 2, "best": 2}

    off = client.patch("/api/item-types/habit", json={"lapse_missed": False}).json()
    assert off["lapse_missed"] is False
    assert client.get(f"/api/tasks/{habit['id']}").json()["streak"] is None


def test_make_a_task_from_a_note(client):
    _sign_in(client)
    note = client.post("/api/tasks", json={"title": "Stoic ideas", "kind": "note"}).json()
    task = client.post(
        "/api/tasks", json={"title": "Read Seneca", "source_note_id": note["id"]}
    ).json()
    assert task["source_note_id"] == note["id"]
    assert task["source_note"] == {
        "id": note["id"],
        "key": note["key"],
        "title": "Stoic ideas",
        "status": "todo",
    }
    got = client.get(f"/api/tasks/{note['key']}").json()
    assert got["tasks_from_note"] == [
        {"id": task["id"], "key": task["key"], "title": "Read Seneca", "status": "todo"}
    ]
    kinds = [a["kind"] for a in client.get(f"/api/tasks/{note['id']}/activity").json()]
    assert kinds == ["created", "made_task"]
    listed = client.get("/api/tasks").json()
    assert {t["id"]: t["source_note_id"] for t in listed}[task["id"]] == note["id"]

    r = client.post("/api/tasks", json={"title": "x", "source_note_id": task["id"]})
    assert r.status_code == 422
    r = client.post("/api/tasks", json={"title": "x", "source_note_id": str(UUID(int=1))})
    assert r.status_code == 422

    assert client.delete(f"/api/tasks/{note['id']}").status_code == 204
    kept = client.get(f"/api/tasks/{task['id']}").json()
    assert (kept["title"], kept["source_note_id"], kept["source_note"]) == (
        "Read Seneca",
        None,
        None,
    )


def test_a_capture_longer_than_a_title_keeps_every_word(client):
    _sign_in(client)
    dump = "Thinking about the garden and what to do with the back fence " * 12
    r = client.post("/api/tasks/quick-add", json={"text": dump})
    assert r.status_code == 201, r.text
    saved = r.json()
    # Postgres refuses a title over 500 characters, which used to lose the capture.
    assert len(saved["title"]) <= 125 and saved["title"].endswith("…")
    assert saved["description"] == dump.strip()
    assert dump.startswith(saved["title"].rstrip("…"))


def test_the_agenda_lists_what_got_done_on_the_day_it_was_finished():
    container = _container()
    clock = container.clock
    assert isinstance(clock, FixedClock)
    with _client(container) as client:
        _sign_in(client)
        client.patch("/api/settings", json={"timezone": "America/New_York"})
        late = client.post("/api/tasks", json={"title": "Taxes", "due_date": "2026-11-18"}).json()
        undated = client.post("/api/tasks", json={"title": "Call mom"}).json()
        undone = client.post("/api/tasks", json={"title": "Oops"}).json()
        habit = client.post(
            "/api/tasks", json={"title": "Stretch", "kind": "habit", "due_string": "every day"}
        ).json()
        # 23:30 Friday in New York is already Saturday in UTC: it counts on Friday.
        clock.set(datetime(2026, 11, 21, 4, 30, tzinfo=UTC))
        client.post(f"/api/tasks/{late['id']}/complete")
        clock.set(NOW)  # Saturday 09:00
        client.post(f"/api/tasks/{undated['id']}/complete")
        client.post(f"/api/tasks/{habit['id']}/complete")
        client.post(f"/api/tasks/{undone['id']}/complete")
        client.patch(f"/api/tasks/{undone['id']}", json={"status": "todo"})

        days = client.get(
            "/api/agenda", params={"start": "2026-11-20", "end": "2026-11-22"}
        ).json()["days"]
        done = {d["date"]: [(f["task"]["title"], f["due"]) for f in d["done"]] for d in days}
        assert done["2026-11-20"] == [("Taxes", "2026-11-18")]
        assert sorted(done["2026-11-21"]) == [("Call mom", None), ("Stretch", "2026-11-21")]
        assert done["2026-11-22"] == []
        stretch = next(d for d in days if d["date"] == "2026-11-22")["tasks"]
        assert [t["title"] for t in stretch] == ["Stretch"], "the habit's next run stays open"
