"""OAuth for MCP clients through the real app: discovery, consent, tokens, /mcp."""

from __future__ import annotations

import base64
import hashlib
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient

from slate.app import create_app
from slate.auth import FakeOAuthProvider
from slate.clock import FixedClock
from slate.services.oauth import OAuthError
from tests.integration.test_agent import mcp
from tests.integration.test_api import YOU, _container, _key, _sign_in

BASE = "http://testserver"
CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata"
CALLBACK = "https://claude.ai/api/mcp/auth_callback"
CLI = "https://cli.example/client.json"
VERIFIER = "v" * 50
CHALLENGE = base64.urlsafe_b64encode(hashlib.sha256(VERIFIER.encode()).digest()).rstrip(b"=")


class FakeFetcher:
    DOCS = {
        CLIENT: {"client_id": CLIENT, "client_name": "Claude", "redirect_uris": [CALLBACK]},
        CLI: {"client_id": CLI, "client_name": "CLI", "redirect_uris": ["http://localhost/cb"]},
    }

    async def fetch(self, url: str) -> dict:
        if url not in self.DOCS:
            raise OAuthError("invalid_client", "metadata could not be fetched")
        return self.DOCS[url]


class Client(TestClient):
    clock: FixedClock
    provider: FakeOAuthProvider


@pytest.fixture
def app():
    container = _container(oauth_clients=FakeFetcher())
    with Client(create_app(container, serve_frontend=False)) as c:
        assert isinstance(container.clock, FixedClock)
        assert isinstance(container.oauth, FakeOAuthProvider)
        c.clock, c.provider = container.clock, container.oauth
        yield c


def _authorize(c: Client, client_id: str = CLIENT, redirect_uri: str = CALLBACK, **extra):
    params = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "code_challenge": CHALLENGE.decode(),
        "code_challenge_method": "S256",
        "state": "st8",
        "scope": "mcp",
        "resource": f"{BASE}/mcp",
        **extra,
    }
    return c.get("/oauth/authorize", params=params, follow_redirects=False)


def _approve(c: Client, approve: bool = True, **extra) -> dict[str, list[str]]:
    r = _authorize(c, **extra)
    assert r.status_code == 303 and r.headers["location"] == "/connect", r.headers
    consent = c.get("/api/oauth/consent").json()
    r = c.post("/api/oauth/consent", json={"id": consent["id"], "approve": approve})
    assert r.status_code == 200, r.text
    return parse_qs(urlsplit(r.json()["redirect_to"]).query)


def _token(c: Client, **form):
    return c.post("/oauth/token", data={"client_id": CLIENT, **form})


def _connect(c: Client) -> dict:
    code = _approve(c)["code"][0]
    r = _token(
        c,
        grant_type="authorization_code",
        code=code,
        redirect_uri=CALLBACK,
        code_verifier=VERIFIER,
    )
    assert r.status_code == 200, r.text
    return r.json() | {"code": code}


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def test_mcp_401_points_clients_at_slates_oauth_server(app):
    r = mcp(app, {}, "tools/list")
    assert r.status_code == 401
    challenge = r.headers["www-authenticate"]
    assert f'resource_metadata="{BASE}/.well-known/oauth-protected-resource/mcp"' in challenge
    assert 'error="invalid_token"' not in challenge
    assert (
        'error="invalid_token"'
        in mcp(app, _bearer("slate_nope"), "tools/list").headers["www-authenticate"]
    )

    resource = app.get("/.well-known/oauth-protected-resource/mcp").json()
    assert resource["resource"] == f"{BASE}/mcp" and resource["authorization_servers"] == [BASE]
    meta = app.get("/.well-known/oauth-authorization-server").json()
    assert meta["issuer"] == BASE
    assert meta["token_endpoint"] == f"{BASE}/oauth/token"
    assert meta["code_challenge_methods_supported"] == ["S256"]
    assert meta["client_id_metadata_document_supported"] is True
    assert "registration_endpoint" not in meta


def test_signing_in_connects_a_client_that_works_only_at_mcp(app):
    r = _authorize(app)
    assert r.status_code == 303 and r.headers["location"].startswith("/auth/signin?return_to=")
    # Sign-in returns to the same authorize request, which then parks it for consent.
    r = app.get(r.headers["location"], follow_redirects=False)
    state = r.headers["location"].split("state=")[1]
    r = app.get(f"/auth/callback?code=ok&state={state}", follow_redirects=False)
    assert r.headers["location"].startswith("/oauth/authorize?response_type=code&client_id=")
    assert app.get(r.headers["location"], follow_redirects=False).headers["location"] == "/connect"

    consent = app.get("/api/oauth/consent").json()
    assert consent["client_name"] == "Claude" and consent["redirect_host"] == "claude.ai"
    assert consent["account_email"] == "me@example.com" and not consent["loopback_only"]
    params = _approve(app)
    assert params["state"] == ["st8"] and params["iss"] == [BASE]
    assert app.get("/api/oauth/consent").status_code == 404  # answered once

    tokens = _token(
        app,
        grant_type="authorization_code",
        code=params["code"][0],
        redirect_uri=CALLBACK,
        code_verifier=VERIFIER,
    ).json()
    assert tokens["token_type"] == "Bearer" and tokens["expires_in"] == 3600
    access = _bearer(tokens["access_token"])
    assert mcp(app, access, "tools/list").status_code == 200
    assert app.get("/api/tasks", headers=access).status_code == 403

    listed = [k for k in app.get("/api/api-keys").json() if k["client_id"] == CLIENT]
    assert [(k["name"], k["kind"]) for k in listed] == [("Claude", "mcp")]
    assert app.delete(f"/api/api-keys/{listed[0]['id']}").status_code == 204
    assert mcp(app, access, "tools/list").status_code == 401


def test_refresh_rotates_and_a_replayed_refresh_token_disconnects(app):
    _sign_in(app)
    first = _connect(app)
    app.clock.advance(hours=1)
    assert mcp(app, _bearer(first["access_token"]), "tools/list").status_code == 401

    second = _token(app, grant_type="refresh_token", refresh_token=first["refresh_token"]).json()
    assert second["refresh_token"] != first["refresh_token"]
    assert mcp(app, _bearer(second["access_token"]), "tools/list").status_code == 200
    # Another client cannot use it.
    assert (
        _token(
            app, grant_type="refresh_token", refresh_token=second["refresh_token"], client_id=CLI
        ).status_code
        == 400
    )

    replay = _token(app, grant_type="refresh_token", refresh_token=first["refresh_token"])
    assert replay.status_code == 400 and replay.json()["error"] == "invalid_grant"
    assert mcp(app, _bearer(second["access_token"]), "tools/list").status_code == 401
    assert (
        _token(app, grant_type="refresh_token", refresh_token=second["refresh_token"]).status_code
        == 400
    )


def test_a_code_works_once_and_needs_its_verifier(app):
    _sign_in(app)
    code = _approve(app)["code"][0]
    wrong = _token(
        app,
        grant_type="authorization_code",
        code=code,
        redirect_uri=CALLBACK,
        code_verifier="w" * 50,
    )
    assert wrong.status_code == 400 and wrong.json()["error"] == "invalid_grant"

    tokens = _connect(app)
    replay = _token(
        app,
        grant_type="authorization_code",
        code=tokens["code"],
        redirect_uri=CALLBACK,
        code_verifier=VERIFIER,
    )
    assert replay.status_code == 400
    # A replayed code means it leaked: the connection it made is revoked.
    assert mcp(app, _bearer(tokens["access_token"]), "tools/list").status_code == 401

    stale = _approve(app)["code"][0]
    app.clock.advance(seconds=61)
    expired = _token(
        app,
        grant_type="authorization_code",
        code=stale,
        redirect_uri=CALLBACK,
        code_verifier=VERIFIER,
    )
    assert expired.status_code == 400


def test_untrusted_requests_never_redirect_to_the_client(app):
    _sign_in(app)
    for client_id, redirect_uri, error in [
        ("https://unknown.example/c.json", CALLBACK, "invalid_client"),
        ("http://claude.ai/not-https", CALLBACK, "invalid_client"),
        (CLIENT, "https://evil.example/cb", "invalid_redirect"),
    ]:
        r = _authorize(app, client_id, redirect_uri)
        assert r.headers["location"] == f"/connect?error={error}"

    # A loopback client may use any port, and the page warns about it.
    r = _authorize(app, CLI, "http://localhost:53682/cb")
    assert r.headers["location"] == "/connect"
    assert app.get("/api/oauth/consent").json()["loopback_only"] is True

    # Once the client is trusted, request errors go back to it.
    r = _authorize(app, code_challenge_method="plain")
    assert r.headers["location"].startswith(f"{CALLBACK}?error=invalid_request")
    r = _authorize(app, resource="https://other.example/mcp")
    assert "error=invalid_target" in r.headers["location"]


def test_deny_returns_access_denied_and_only_the_starter_can_answer(app):
    _sign_in(app)
    assert _approve(app, approve=False)["error"] == ["access_denied"]

    assert _authorize(app).headers["location"] == "/connect"
    consent = app.get("/api/oauth/consent").json()
    assert app.post("/api/oauth/consent", json={"id": "other", "approve": True}).status_code == 409
    app.clock.advance(minutes=11)
    assert app.get("/api/oauth/consent").status_code == 404
    app.clock.advance(minutes=-11)

    # Someone else signing in on this browser finds no request.
    app.provider.identity, app.provider.session = YOU, None
    _sign_in(app)
    assert app.get("/api/oauth/consent").status_code == 404
    r = app.post("/api/oauth/consent", json={"id": consent["id"], "approve": True})
    assert r.status_code == 404


def test_api_keys_keep_working_beside_oauth(app):
    _sign_in(app)
    _connect(app)
    assert mcp(app, _key(app, "mcp"), "tools/list").status_code == 200
    assert app.get("/api/tasks", headers=_key(app)).status_code == 200


def _agents(c: Client) -> list[dict]:
    return c.get("/api/mcp-agents").json()


def test_reconnecting_a_client_joins_the_same_agent(app):
    _sign_in(app)
    consent = (_authorize(app), app.get("/api/oauth/consent").json())[1]
    assert consent["suggested_agent_id"] is None and consent["agents"] == []
    app.post("/api/oauth/consent", json={"id": consent["id"], "approve": False})
    first = _connect(app)
    [agent] = _agents(app)
    assert (agent["name"], agent["client_host"]) == ("Claude", "claude.ai")

    # Renamed, then connected again: the new connection joins it.
    app.patch(f"/api/mcp-agents/{agent['id']}", json={"name": "Claude (laptop)"})
    _authorize(app)
    consent = app.get("/api/oauth/consent").json()
    assert consent["suggested_agent_id"] == agent["id"]
    assert consent["agents"] == [{"id": agent["id"], "name": "Claude (laptop)"}]
    app.post("/api/oauth/consent", json={"id": consent["id"], "approve": False})
    second = _connect(app)
    [agent] = _agents(app)
    assert agent["name"] == "Claude (laptop)"
    assert [c["kind"] for c in agent["connections"]] == ["oauth", "oauth"]

    # Revoked connections stay listed; a renamed connection keeps its agent.
    conn_id = agent["connections"][1]["id"]
    app.delete(f"/api/api-keys/{conn_id}")
    assert app.patch(f"/api/api-keys/{conn_id}", json={"name": "Old laptop"}).status_code == 200
    [agent] = _agents(app)
    assert [(c["name"], c["revoked_at"] is not None) for c in agent["connections"]] == [
        ("Claude", False),
        ("Old laptop", True),
    ]
    assert mcp(app, _bearer(first["access_token"]), "tools/list").status_code == 401
    overview = mcp(
        app,
        _bearer(second["access_token"]),
        "tools/call",
        {"name": "get_overview", "arguments": {}},
    ).json()["result"]["structuredContent"]
    assert overview["my_agent"]["id"] == agent["id"]


def test_act_as_picks_another_agent_or_names_a_new_one(app):
    _sign_in(app)
    _connect(app)
    [claude] = _agents(app)

    def connect_as(**choice) -> None:
        _authorize(app)
        consent = app.get("/api/oauth/consent").json()
        r = app.post("/api/oauth/consent", json={"id": consent["id"], "approve": True, **choice})
        assert r.status_code == 200, r.text
        code = parse_qs(urlsplit(r.json()["redirect_to"]).query)["code"][0]
        r = _token(
            app,
            grant_type="authorization_code",
            code=code,
            redirect_uri=CALLBACK,
            code_verifier=VERIFIER,
        )
        assert r.status_code == 200

    connect_as(agent_name="Research bot")
    agents = {a["name"]: a for a in _agents(app)}
    assert set(agents) == {"Claude", "Research bot"}
    # The client already has an agent, so the new one does not take over its client.
    assert agents["Research bot"]["client_id"] is None
    connect_as(agent_id=agents["Research bot"]["id"])
    assert len(_agents(app)) == 2
    assert len({a["name"]: a for a in _agents(app)}["Research bot"]["connections"]) == 2
    assert len(claude["connections"]) == 1

    _authorize(app)
    consent = app.get("/api/oauth/consent").json()
    unknown = "00000000-0000-7000-8000-000000000000"
    bogus = {"id": consent["id"], "approve": True, "agent_id": unknown}
    assert app.post("/api/oauth/consent", json=bogus).status_code == 422


def test_agent_management_needs_a_browser_session(app):
    _sign_in(app)
    rest, key = _key(app), _key(app, "mcp")
    [agent] = _agents(app)
    assert agent["name"] == "agent"  # a manual MCP key gets an agent named after it
    for headers in (rest, key):
        assert app.get("/api/mcp-agents", headers=headers).status_code == 403
        r = app.patch(f"/api/mcp-agents/{agent['id']}", json={"name": "x"}, headers=headers)
        assert r.status_code == 403
    assert (
        app.post("/api/api-keys", json={"name": "r", "kind": "rest", "agent_name": "x"}).status_code
        == 422
    )
