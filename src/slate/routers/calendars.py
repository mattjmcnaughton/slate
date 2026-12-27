"""Other calendars: connect Fastmail (or another CalDAV server), and read and change their events.

Browser sessions only. Sign-ins are stored encrypted and never returned; event
references (hrefs) travel in bodies, so they stay out of access logs.
"""

from __future__ import annotations

from datetime import date
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request, Response

from slate.deps import BrowserUserDep, ContainerDep, UowDep
from slate.domain import CalendarAccount
from slate.dtos import (
    CalendarAccountIn,
    CalendarAccountOut,
    CalendarAccountPatch,
    CalendarAccountsOut,
    CalendarEventsOut,
    CalendarOut,
    CalendarSyncOut,
    ExternalEventIn,
    ExternalEventOut,
    ExternalEventRef,
)
from slate.services import calendars
from slate.services.calendar_provider import CalendarError

router = APIRouter(prefix="/api/calendar", tags=["calendar"])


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
    account_id: UUID,
    body: CalendarAccountPatch,
    _: BrowserUserDep,
    container: ContainerDep,
    uow: UowDep,
) -> CalendarAccountOut:
    account = await _call(
        calendars.update_account,
        container,
        uow,
        account_id,
        name=body.name,
        shown=body.shown,
        sync=body.sync,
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


def _sync_out(request: Request, user: BrowserUserDep, changed: bool) -> CalendarSyncOut:
    sync = request.app.state.calendar_pusher
    return CalendarSyncOut(
        syncing=sync.syncing(user.workspace_id),
        changed=changed,
        last_synced=sync.last_synced.get(user.workspace_id),
    )


@router.post(
    "/check",
    response_model=CalendarSyncOut,
    summary="Sync the Slate calendar if it changed",
    description="Asks the calendar server for the Slate calendar's change tag and syncs "
    "only when it moved, so a quiet calendar reads no database. The calendar view calls "
    "this every minute while it is open and visible.",
)
async def check_sync(request: Request, user: BrowserUserDep) -> CalendarSyncOut:
    try:
        changed = await request.app.state.calendar_pusher.check_workspace(user.workspace_id)
    except CalendarError as e:
        raise HTTPException(e.status if e.status != 401 else 422, e.message) from e
    return _sync_out(request, user, changed)


@router.post("/sync", response_model=CalendarSyncOut, summary="Sync the Slate calendar now")
async def sync_now(request: Request, user: BrowserUserDep) -> CalendarSyncOut:
    sync = request.app.state.calendar_pusher
    try:
        result = await sync.sync_workspace(user.workspace_id)
    except CalendarError as e:
        raise HTTPException(e.status if e.status != 401 else 422, e.message) from e
    return _sync_out(request, user, bool(result.changed or result.items_changed))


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
