"""OIDC sign-in (Auth0): /auth/signin, /auth/callback, /auth/signout."""

from __future__ import annotations

from html import escape

import structlog
from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from itsdangerous import BadSignature

from slate import audit
from slate.auth import (
    OAUTH_COOKIE,
    OAUTH_MAX_AGE,
    SESSION_COOKIE,
    SESSION_MAX_AGE,
    Identity,
    OAuthError,
    OAuthTransaction,
    SessionAuthenticator,
    User,
    new_transaction,
)
from slate.container import Container
from slate.deps import ContainerDep
from slate.services.accounts import is_admitted, sign_in

log = structlog.get_logger(__name__)

router = APIRouter(prefix="/auth", tags=["auth"])

PAGE = """<!doctype html><meta charset="utf-8"><title>Slate: {title}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<body style="font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1rem">
<h1 style="font-size:20px">{title}</h1>
{body}
</body>"""


def _page(title: str, body: str, status: int) -> HTMLResponse:
    """A page for a person. These routes are reached by a browser's own navigation,
    where a JSON error body would be all there is on the screen."""
    return HTMLResponse(PAGE.format(title=escape(title), body=body), status_code=status)


def _try_again(title: str, why: str, status: int = 400) -> HTMLResponse:
    body = f'<p>{escape(why)}</p><p><a href="/auth/signin">Sign in again</a></p>'
    resp = _page(title, body, status)
    resp.delete_cookie(OAUTH_COOKIE, path="/auth")
    return resp


def _unavailable(why: str, *, retry: bool = False) -> HTMLResponse:
    again = '<p><a href="/auth/signin">Try again</a></p>' if retry else ""
    return _page("Sign-in isn't available", f"<p>{escape(why)}</p>{again}", 503)


@router.get("/signin", response_model=None)
async def signin(container: ContainerDep, return_to: str = "/") -> RedirectResponse | HTMLResponse:
    if container.oauth is None or container.signer is None:
        return _unavailable("Sign-in is not configured on this deployment.")
    tx = new_transaction(return_to)
    try:
        url = await container.oauth.authorization_url(tx)
    except OAuthError:
        return _unavailable("The sign-in provider did not answer.", retry=True)
    resp = RedirectResponse(url, status_code=303)
    resp.set_cookie(
        OAUTH_COOKIE,
        container.signer.dumps(tx.__dict__, salt="oauth"),
        max_age=OAUTH_MAX_AGE,
        httponly=True,
        secure=container.secure_cookies,
        samesite="lax",
        path="/auth",
    )
    return resp


@router.get("/callback", response_model=None)
async def callback(
    request: Request,
    container: ContainerDep,
    code: str | None = None,
    state: str | None = None,
    error: str | None = None,
) -> RedirectResponse | HTMLResponse:
    if container.oauth is None or container.signer is None:
        return _unavailable("Sign-in is not configured on this deployment.")
    if error:
        return _try_again("Sign-in wasn't finished", "The sign-in page was closed or declined.")
    raw = request.cookies.get(OAUTH_COOKIE)
    try:
        data = container.signer.loads(raw or "", max_age=OAUTH_MAX_AGE, salt="oauth")
        tx = OAuthTransaction(**data)
    except (BadSignature, TypeError):
        return _try_again(
            "That sign-in timed out", "Sign-in has to finish within ten minutes of starting."
        )
    if not code or state != tx.state:
        return _try_again(
            "That sign-in didn't match",
            "This can happen when sign-in is open in two tabs at once.",
        )
    try:
        identity = await container.oauth.exchange(code, tx)
    except OAuthError as e:
        log.warning("signin_exchange_failed", error=str(e)[:200])
        return _try_again("Sign-in didn't go through", "The sign-in provider refused the request.")
    if not is_admitted(identity, container.allowed_user_ids, container.allowed_emails):
        return await _refused(request, container, identity)
    with audit.acting_as(audit.AuditContext(audit.OWNER, identity.name, "ui")):
        async with container.uow_factory() as uow:
            signed = await sign_in(uow, identity)
            await uow.commit()
    user = User(
        id=signed.account.id,
        workspace_id=signed.workspace.id,
        name=signed.account.name,
        email=signed.account.email,
        sid=identity.session_id,
    )
    auth = container.authenticator
    assert isinstance(auth, SessionAuthenticator)
    resp = RedirectResponse(tx.return_to, status_code=303)
    resp.delete_cookie(OAUTH_COOKIE, path="/auth")
    resp.set_cookie(
        SESSION_COOKIE,
        auth.session_cookie(user),
        max_age=SESSION_MAX_AGE,
        httponly=True,
        secure=container.secure_cookies,
        samesite="lax",
    )
    return resp


def _home(request: Request, container: Container) -> str:
    return container.public_url or str(request.base_url)


async def _provider_logout(request: Request, container: Container, sid: str | None) -> str:
    """URL that ends the provider's session and comes back home; home when there is none."""
    home = _home(request, container)
    if container.oauth is None:
        return home
    return await container.oauth.logout_url(sid, home) or home


async def _refused(request: Request, container: Container, identity: Identity) -> HTMLResponse:
    # The provider session is still live, so offer to end it: otherwise every
    # sign-in silently returns this same account and the person is stuck.
    switch = await _provider_logout(request, container, identity.session_id)
    who = escape(identity.email or identity.name)
    body = f"""<p>You signed in as <b>{who}</b>. Slate is invite-only, and this account isn't on
the list.</p>
<p>If you were invited by email, check that you verified the address. Otherwise send the
owner this account id: <code>{escape(identity.subject)}</code></p>
<p><a href="{escape(switch)}">Sign in with a different account</a></p>"""
    return _page("This account can't use Slate", body, 403)


@router.post("/signout")
async def signout(request: Request, container: ContainerDep) -> RedirectResponse:
    """End Slate's session and the provider's, so the next sign-in can pick an account."""
    user = await container.authenticator.authenticate(request)
    resp = RedirectResponse(
        await _provider_logout(request, container, user.sid if user else None), status_code=303
    )
    resp.delete_cookie(SESSION_COOKIE)
    return resp
