"""Other calendars: connect Fastmail (CalDAV) or Google, and read and change their events.

Browser sessions only. Sign-ins are stored encrypted and never returned; event
references (hrefs) travel in bodies, so they stay out of access logs.
"""

from __future__ import annotations

from datetime import date
from typing import Annotated
from urllib.parse import quote
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import RedirectResponse
from itsdangerous import BadSignature

from slate.deps import BrowserUserDep, ContainerDep, UowDep
from slate.domain import CalendarAccount
from slate.dtos import (
    CalendarAccountIn,
    CalendarAccountOut,
    CalendarAccountPatch,
    CalendarAccountsOut,
    CalendarEventsOut,
    CalendarOut,
    ExternalEventIn,
    ExternalEventOut,
    ExternalEventRef,
)
from slate.services import calendars
from slate.services.caldav import CalendarError

router = APIRouter(prefix="/api/calendar", tags=["calendar"])
STATE_MAX_AGE = 600


def _out(a: CalendarAccount) -> CalendarAccountOut:
    return CalendarAccountOut(
        id=a.id,
        provider=a.provider,
        name=a.name,
        base_url=a.base_url,
        username=a.username,
        hint=a.hint,
        calendars=[CalendarOut(**c) for c in a.calendars],
        write_calendar_url=a.write_calendar_url,
    )


async def _call(fn, *a, **kw):  # noqa: ANN001, ANN202
    try:
        return await fn(*a, **kw)
    except CalendarError as e:
        raise HTTPException(e.status if e.status != 401 else 422, e.message) from e


@router.get("/accounts", response_model=CalendarAccountsOut, summary="Connected calendars")
async def list_accounts(
    _: BrowserUserDep, container: ContainerDep, uow: UowDep
) -> CalendarAccountsOut:
    return CalendarAccountsOut(
        available=bool(container.model_key_secret),
        google=container.google.configured,
        fastmail_url=calendars.FASTMAIL_URL,
        accounts=[_out(a) for a in await uow.calendar_accounts.list()],
    )


@router.post(
    "/accounts",
    response_model=CalendarAccountOut,
    status_code=201,
    summary="Connect a CalDAV calendar such as Fastmail, with an app password",
)
async def add_account(
    body: CalendarAccountIn, _: BrowserUserDep, container: ContainerDep, uow: UowDep
) -> CalendarAccountOut:
    account = await _call(
        calendars.connect_caldav,
        container,
        uow,
        name=body.name,
        base_url=body.base_url,
        username=body.username,
        password=body.password,
    )
    return _out(account)


@router.patch("/accounts/{account_id}", response_model=CalendarAccountOut)
async def patch_account(
    account_id: UUID, body: CalendarAccountPatch, _: BrowserUserDep, uow: UowDep
) -> CalendarAccountOut:
    sent = body.model_fields_set
    account = await _call(
        calendars.update_account,
        uow,
        account_id,
        name=body.name,
        shown=body.shown,
        write_calendar_url=body.write_calendar_url,
        clear_write="write_calendar_url" in sent and body.write_calendar_url is None,
    )
    return _out(account)


@router.post(
    "/accounts/{account_id}/refresh",
    response_model=CalendarAccountOut,
    summary="Find the account's calendars again",
)
async def refresh_account(
    account_id: UUID, _: BrowserUserDep, container: ContainerDep, uow: UowDep
) -> CalendarAccountOut:
    return _out(await _call(calendars.refresh_calendars, container, uow, account_id))


@router.delete("/accounts/{account_id}", status_code=204)
async def remove_account(account_id: UUID, _: BrowserUserDep, uow: UowDep) -> Response:
    await _call(calendars.delete_account, uow, account_id)
    return Response(status_code=204)


def _google_redirect(request: Request, container: ContainerDep) -> str:
    base = (container.public_url or str(request.base_url)).rstrip("/")
    return f"{base}/api/calendar/google/callback"


@router.get("/google/start", summary="Sign in to Google to connect its calendars")
async def google_start(
    request: Request, user: BrowserUserDep, container: ContainerDep
) -> RedirectResponse:
    assert container.signer is not None
    state = container.signer.dumps({"u": str(user.id), "w": str(user.workspace_id)}, salt="gcal")
    try:
        url = calendars.google_start_url(container, _google_redirect(request, container), state)
    except CalendarError as e:
        raise HTTPException(e.status, e.message) from e
    return RedirectResponse(url, 302)


@router.get("/google/callback", include_in_schema=False)
async def google_callback(
    request: Request,
    user: BrowserUserDep,
    container: ContainerDep,
    uow: UowDep,
    code: str = "",
    state: str = "",
    error: str = "",
) -> RedirectResponse:
    def back(message: str = "") -> RedirectResponse:
        query = f"?error={quote(message)}" if message else "?connected=google"
        return RedirectResponse(f"/settings/calendars{query}", 302)

    assert container.signer is not None
    try:
        claims = container.signer.loads(state, salt="gcal", max_age=STATE_MAX_AGE)
    except BadSignature:
        return back("The Google sign-in expired. Try again.")
    if claims != {"u": str(user.id), "w": str(user.workspace_id)}:
        return back("That Google sign-in was started by someone else.")
    if error or not code:
        return back("Google sign-in was canceled.")
    try:
        await calendars.google_finish(
            container, uow, code=code, redirect_uri=_google_redirect(request, container)
        )
    except CalendarError as e:
        return back(e.message)
    return back()


@router.get("/events", response_model=CalendarEventsOut, summary="Events of shown calendars")
async def list_events(
    _: BrowserUserDep,
    container: ContainerDep,
    uow: UowDep,
    start: Annotated[date, Query()],
    end: Annotated[date, Query()],
) -> CalendarEventsOut:
    if end < start or (end - start).days > 62:
        raise HTTPException(422, "Range must be 0 to 62 days")
    events, errors = await calendars.list_events(container, uow, start, end)
    return CalendarEventsOut(events=[ExternalEventOut(**e.__dict__) for e in events], errors=errors)


@router.post("/events", status_code=204, summary="Create an event, or change one (with href)")
async def save_event(
    body: ExternalEventIn, _: BrowserUserDep, container: ContainerDep, uow: UowDep
) -> Response:
    await _call(
        calendars.save_event,
        container,
        uow,
        account_id=body.account_id,
        calendar_url=body.calendar_url,
        href=body.href,
        etag=body.etag,
        title=body.title,
        day=body.date,
        at=body.start,
        minutes=body.minutes,
    )
    return Response(status_code=204)


@router.post("/events/delete", status_code=204, summary="Delete an event")
async def delete_event(
    body: ExternalEventRef, _: BrowserUserDep, container: ContainerDep, uow: UowDep
) -> Response:
    await _call(
        calendars.delete_event,
        container,
        uow,
        account_id=body.account_id,
        href=body.href,
        etag=body.etag,
    )
    return Response(status_code=204)
