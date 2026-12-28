"""OAuth endpoints for MCP clients; the rules live in ``services/oauth.py``.

Discovery: ``/.well-known/oauth-protected-resource`` (RFC 9728, also under
``/mcp``) names Slate as the authorization server for ``/mcp``, and
``/.well-known/oauth-authorization-server`` (RFC 8414) lists the endpoints.

``GET /oauth/authorize`` sends a signed-out browser through sign-in and back,
checks the request, and parks it in a signed cookie bound to the signed-in
person for 10 minutes; then the browser goes to the web app's ``/connect`` page,
which reads and answers it through ``/api/oauth/consent`` (browser session only,
same origin). Nothing the browser sends can widen the parked request.
``POST /oauth/token`` exchanges a code or a refresh token. ``POST /oauth/register``
registers a client without a metadata document (RFC 7591); its owner lists and
removes it through ``/api/oauth/clients``.

Errors before the client and its redirect URI are trusted never redirect to the
client (OAuth 2.1 §4.1.2.1): the browser lands on ``/connect?error=…``. Later
errors go back to the client.
"""

from __future__ import annotations

import contextlib
import json
import secrets
from datetime import UTC, datetime
from typing import Any
from urllib.parse import parse_qsl, quote, urlsplit

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from itsdangerous import BadSignature

from slate.auth import User
from slate.container import Container
from slate.deps import BrowserUserDep, ContainerDep, public_base
from slate.dtos import (
    ConsentAgentOut,
    ConsentIn,
    ConsentOut,
    ConsentResult,
    RegisteredClientOut,
)
from slate.services import oauth as service

router = APIRouter(tags=["mcp oauth"])

CONSENT_PAGE = "/connect"
CONSENT_COOKIE = "slate_connect"
CONSENT_MAX_AGE = int(service.REQUEST_TTL.total_seconds())
_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}


def _json(body: dict[str, Any], status: int = 200) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers=_NO_STORE)


@router.get("/.well-known/oauth-protected-resource", include_in_schema=False)
@router.get("/.well-known/oauth-protected-resource/mcp", include_in_schema=False)
async def protected_resource(request: Request, container: ContainerDep) -> JSONResponse:
    return _json(service.protected_resource_metadata(public_base(request, container)))


@router.get("/.well-known/oauth-authorization-server", include_in_schema=False)
async def authorization_server(request: Request, container: ContainerDep) -> JSONResponse:
    return _json(service.authorization_server_metadata(public_base(request, container)))


def _error(e: service.OAuthError) -> JSONResponse:
    headers = {"Retry-After": "3600"} if e.status == 429 else {}
    body = {"error": e.error, "error_description": e.description}
    return JSONResponse(body, status_code=e.status, headers=_NO_STORE | headers)


@router.post("/oauth/register", include_in_schema=False)
async def register(request: Request, container: ContainerDep) -> JSONResponse:
    """RFC 7591 dynamic client registration, for public clients."""
    too_big = service.OAuthError("invalid_client_metadata", "The request is too large.")
    if int(request.headers.get("content-length") or 0) > service.MAX_REGISTRATION_BYTES:
        return _error(too_big)
    if not request.headers.get("content-type", "").startswith("application/json"):
        return _error(service.OAuthError("invalid_client_metadata", "Send JSON."))
    raw = b""
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > service.MAX_REGISTRATION_BYTES:
            return _error(too_big)
    try:
        body = json.loads(raw)
    except ValueError:
        body = None
    # The address as the server sees it. Behind Amp's edge every request comes from
    # 127.0.0.1, so there the limit is per site, not per person.
    address = request.client.host if request.client else ""
    try:
        async with container.uow_factory() as uow:
            registration = await service.register_client(
                uow, container.clock, body, address=address
            )
            await uow.commit()
    except service.OAuthError as e:
        return _error(e)
    return _json(registration, 201)


def _to_consent_page(error: str) -> RedirectResponse:
    return RedirectResponse(f"{CONSENT_PAGE}?error={error}", status_code=303, headers=_NO_STORE)


def _is_our_resource(resource: str | None, base: str) -> bool:
    return resource is None or resource.rstrip("/") == f"{base}/mcp"


@router.get("/oauth/authorize", include_in_schema=False)
async def authorize(request: Request, container: ContainerDep) -> RedirectResponse:
    query = request.query_params
    client_id, redirect_uri = query.get("client_id", ""), query.get("redirect_uri", "")
    if not service.is_client_id(client_id) or not redirect_uri:
        return _to_consent_page("invalid_client")
    if container.signer is None:
        return _to_consent_page("unavailable")
    user = await container.authenticator.authenticate(request)
    if user is None:
        # Sign in first, then come back here: the client's document is fetched
        # only for a signed-in person.
        here = quote(f"{request.url.path}?{request.url.query}", safe="")
        return RedirectResponse(f"/auth/signin?return_to={here}", status_code=303)
    try:
        client = await service.resolve_client(
            container.oauth_clients, container.uow_factory, client_id
        )
    except service.OAuthError:
        return _to_consent_page("invalid_client")
    if client.owner_user_id not in (None, user.id):  # another person's registered client
        return _to_consent_page("invalid_client")
    if not service.redirect_allowed(client, redirect_uri):
        return _to_consent_page("invalid_redirect")

    base = public_base(request, container)
    state = query.get("state")

    def fail(error: str, description: str) -> RedirectResponse:
        params = {"error": error, "error_description": description, "iss": base}
        url = service.client_redirect(redirect_uri, params | ({"state": state} if state else {}))
        return RedirectResponse(url, status_code=303, headers=_NO_STORE)

    if query.get("response_type") != "code":
        return fail("unsupported_response_type", "response_type must be code")
    challenge = query.get("code_challenge", "")
    if query.get("code_challenge_method") != "S256" or not 43 <= len(challenge) <= 128:
        return fail("invalid_request", "PKCE with S256 is required")
    if not _is_our_resource(query.get("resource"), base):
        return fail("invalid_target", "unknown resource")
    scope = query.get("scope")
    if scope is not None and set(scope.split()) - service.ACCEPTED_SCOPES:
        return fail("invalid_scope", f"only the {service.SCOPE} scope is supported")

    expires_at = container.clock.now() + service.REQUEST_TTL
    parked = {
        "id": secrets.token_urlsafe(16),
        "user_id": str(user.id),  # only this person may answer
        "expires_at": expires_at.timestamp(),
        "client_id": client.client_id,
        "client_name": client.client_name,
        "loopback_only": client.loopback_only,
        "registered": client.registered,
        "redirect_uri": redirect_uri,
        "code_challenge": challenge,
        "state": state or "",
    }
    response = RedirectResponse(CONSENT_PAGE, status_code=303, headers=_NO_STORE)
    response.set_cookie(
        CONSENT_COOKIE,
        container.signer.dumps(parked, salt="connect"),
        max_age=CONSENT_MAX_AGE,
        httponly=True,
        secure=container.secure_cookies,
        samesite="lax",
        path="/",
    )
    return response


# --- Consent API for the /connect page (browser session only) ------------------


def _parked(request: Request, container: Container, user: User) -> dict[str, Any]:
    """The parked request, if it is this person's and still fresh. Another account
    signed in on the same browser, or a tab left open, finds nothing."""
    raw, parked = request.cookies.get(CONSENT_COOKIE), None
    if raw and container.signer is not None:
        with contextlib.suppress(BadSignature):
            parked = container.signer.loads(raw, max_age=CONSENT_MAX_AGE, salt="connect")
    if not (
        isinstance(parked, dict)
        and parked.get("user_id") == str(user.id)
        and container.clock.now().timestamp() < parked.get("expires_at", 0)
    ):
        raise HTTPException(404, "no_request")
    return parked


@router.get("/api/oauth/consent", response_model=ConsentOut, tags=["mcp oauth"])
async def get_consent(
    request: Request, response: Response, container: ContainerDep, user: BrowserUserDep
) -> ConsentOut:
    """The pending connection request this browser started, for the /connect page,
    with the agents it could act as and the one it joins by default."""
    response.headers.update(_NO_STORE)
    p = _parked(request, container, user)
    async with container.uow_factory(user.workspace_id) as uow:
        agents = await uow.agents.list()
        matching = await uow.agents.get_by_client_id(p["client_id"])
    return ConsentOut(
        id=p["id"],
        client_name=p["client_name"],
        client_id=p["client_id"],
        client_host=urlsplit(p["client_id"]).netloc,
        registered=bool(p.get("registered")),
        redirect_host=urlsplit(p["redirect_uri"]).netloc,
        loopback_only=bool(p["loopback_only"]),
        account_name=user.name,
        account_email=user.email,
        expires_at=datetime.fromtimestamp(p["expires_at"], UTC),
        agents=[ConsentAgentOut(id=a.id, name=a.name) for a in agents],
        suggested_agent_id=matching.id if matching else None,
    )


@router.post("/api/oauth/consent", response_model=ConsentResult, tags=["mcp oauth"])
async def answer_consent(
    body: ConsentIn,
    request: Request,
    response: Response,
    container: ContainerDep,
    user: BrowserUserDep,
) -> ConsentResult:
    """Approve (a one-time code) or deny; the browser then goes back to the client."""
    p = _parked(request, container, user)
    if not secrets.compare_digest(p["id"], body.id):
        raise HTTPException(409, "stale")
    params = {"iss": public_base(request, container)}
    if body.approve:
        async with container.uow_factory(user.workspace_id) as uow:
            if body.agent_id is not None and await uow.agents.get(body.agent_id) is None:
                raise HTTPException(422, "unknown_agent")
            try:
                code = await service.approve(
                    uow,
                    container.clock,
                    user_id=user.id,
                    workspace_id=user.workspace_id,
                    client_id=p["client_id"],
                    client_name=p["client_name"],
                    redirect_uri=p["redirect_uri"],
                    code_challenge=p["code_challenge"],
                    agent_id=body.agent_id,
                    agent_name=None if body.agent_id else body.agent_name,
                )
            except service.OAuthError as e:
                raise HTTPException(e.status, e.error) from e
            await uow.commit()
        params = {"code": code} | params
    else:
        params = {"error": "access_denied"} | params
    if p["state"]:
        params["state"] = p["state"]
    response.delete_cookie(CONSENT_COOKIE, path="/")
    response.headers.update(_NO_STORE)
    return ConsentResult(redirect_to=service.client_redirect(p["redirect_uri"], params))


@router.get("/api/oauth/clients", response_model=list[RegisteredClientOut], tags=["mcp oauth"])
async def list_registered_clients(
    response: Response, container: ContainerDep, user: BrowserUserDep
) -> list[RegisteredClientOut]:
    """Apps that registered themselves and that you approved, newest first."""
    response.headers.update(_NO_STORE)
    async with container.uow_factory() as uow:
        clients = await uow.registered_clients.list_for_owner(user.id)
    return [
        RegisteredClientOut(
            client_id=c.client_id,
            client_name=c.client_name,
            redirect_hosts=list(dict.fromkeys(urlsplit(u).hostname or "" for u in c.redirect_uris)),
            created_at=c.created_at,
            claimed_at=c.claimed_at,
        )
        for c in clients
    ]


@router.delete(
    "/api/oauth/clients/{client_id}",
    status_code=204,
    tags=["mcp oauth"],
    responses={404: {"description": "Not one of your registered apps"}},
)
async def remove_registered_client(
    client_id: str, container: ContainerDep, user: BrowserUserDep
) -> Response:
    """Remove a registered app and disconnect it. To connect again it registers anew."""
    async with container.uow_factory() as uow:
        removed = await service.remove_registered_client(
            uow, container.clock, user_id=user.id, client_id=client_id
        )
        await uow.commit()
    if not removed:
        raise HTTPException(404, "Registered app not found")
    return Response(status_code=204)


# --- Token endpoint ------------------------------------------------------------


def _token_error(error: str, description: str, status: int = 400) -> JSONResponse:
    return _json({"error": error, "error_description": description}, status)


@router.post("/oauth/token", include_in_schema=False)
async def token(request: Request, container: ContainerDep) -> JSONResponse:
    if not request.headers.get("content-type", "").startswith("application/x-www-form-urlencoded"):
        return _token_error("invalid_request", "Send a form-encoded body.")
    form = dict(parse_qsl((await request.body()).decode("utf-8", "replace")))
    client_id = form.get("client_id", "")
    if not service.is_client_id(client_id):
        return _token_error("invalid_client", "Unknown client_id.", 401)
    if not _is_our_resource(form.get("resource"), public_base(request, container)):
        return _token_error("invalid_target", "Unknown resource.")
    grant_type = form.get("grant_type")
    try:
        if grant_type == "authorization_code":
            tokens = await service.exchange_code(
                container.uow_factory,
                container.clock,
                code=form.get("code", ""),
                client_id=client_id,
                redirect_uri=form.get("redirect_uri", ""),
                code_verifier=form.get("code_verifier", ""),
            )
        elif grant_type == "refresh_token":
            async with container.uow_factory() as uow:
                tokens = await service.refresh(
                    uow,
                    container.clock,
                    refresh_token=form.get("refresh_token", ""),
                    client_id=client_id,
                )
        else:
            return _token_error(
                "unsupported_grant_type", "Use authorization_code or refresh_token."
            )
    except service.OAuthError as e:
        return _token_error(e.error, e.description)
    return _json(tokens.response())
