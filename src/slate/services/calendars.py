"""Other calendars in Slate: Fastmail (or any CalDAV server), read and written.

**Providers.** Everything here goes through ``CalendarProvider``
(``services/calendar_provider.py``); ``open_provider`` picks the implementation for
an account. CalDAV (``services/caldav.py``) is the only one: Fastmail and other
servers, signed in with the username and an app password.

**What flows where.**

- *Reading*: the calendar asks for a range and Slate fetches it from each shown
  calendar, expands repeats, and returns one entry per day an event touches.
  Nothing is stored; a short cache in memory saves refetching while you click
  between days.
- *Writing other events*: changing or deleting an event edits it on its server
  with its ETag, so a change made elsewhere in the meantime is refused instead of
  lost. Repeating events are changed in their own app.
- *Writing Slate's items*: with a calendar chosen to write to, each open item
  with a date, a time, and a duration is kept there as an event (UID
  ``slate-<item id>``), and removed when it is done or loses its time.
  ``CalendarPusher`` does this a few seconds after a write.

**The database sleeps.** Events are read only while the calendar is open, and
pushing happens only after a write, while Neon is already awake from it. Nothing
polls the database or the calendar servers.

App passwords are Fernet ciphertext under ``MODEL_KEY_ENCRYPTION_KEY`` (the key the
AI keys use), decrypted only to make a request, and never returned or logged.
"""

from __future__ import annotations

import asyncio
import contextlib
import re
import secrets
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit
from uuid import UUID
from zoneinfo import ZoneInfo

import httpx
import structlog

from slate.domain import CalendarAccount, TaskFilter
from slate.services.caldav import CalDAVProvider
from slate.services.calendar_provider import (
    CalendarAuthError,
    CalendarError,
    CalendarProvider,
    RemoteEvent,
)

if TYPE_CHECKING:
    from slate.container import Container
    from slate.repositories.base import UnitOfWork

log = structlog.get_logger(__name__)

FASTMAIL_URL = "https://caldav.fastmail.com/dav/"
CACHE_SECONDS = 60
PUSH_DELAY = 5.0
# Slate's items are kept on the other calendar from yesterday to this many days out.
PUSH_DAYS = 60
SLATE_UID = re.compile(r"slate-[0-9a-f-]{36}")


@dataclass(frozen=True)
class ExternalEvent:
    """One day's part of an event on another calendar, in the workspace's zone."""

    account_id: UUID
    calendar_url: str
    calendar_name: str
    color: str | None
    href: str
    etag: str | None
    uid: str
    title: str
    date: date
    start: time | None  # None when all day
    minutes: int
    all_day: bool
    repeating: bool


# --- sign-ins ---------------------------------------------------------------------------


def _fernet(container: Container):  # noqa: ANN202
    from cryptography.fernet import Fernet

    if not container.model_key_secret:
        raise CalendarError(
            "This server can't store calendar sign-ins yet (MODEL_KEY_ENCRYPTION_KEY).", 503
        )
    return Fernet(container.model_key_secret.encode())


def _seal(container: Container, secret: str) -> tuple[str, str]:
    return _fernet(container).encrypt(secret.encode()).decode(), secret[-4:]


def _open(container: Container, account: CalendarAccount) -> str:
    return _fernet(container).decrypt(account.ciphertext.encode()).decode()


def _http(container: Container) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=container.calendar_transport, timeout=20)


def open_provider(
    container: Container, http: httpx.AsyncClient, account: CalendarAccount
) -> CalendarProvider:
    """The provider for ``account``, signed in. Add new providers here."""
    if account.provider == "caldav":
        return CalDAVProvider(
            http,
            account.base_url,
            account.username,
            _open(container, account),
            container.clock.now(),
        )
    raise CalendarError(f"Slate can't read {account.provider} calendars.", 422)


def _check_url(container: Container, url: str) -> str:
    parts = urlsplit(url.strip())
    if parts.scheme not in ("https", "http") or not parts.netloc:
        raise CalendarError("The server address must be a web address.", 422)
    # The app password travels with every request. Plain http is for local work only:
    # a dev server (insecure cookies) or a test's fake transport.
    local = not container.secure_cookies or container.calendar_transport is not None
    if parts.scheme != "https" and not local:
        raise CalendarError("The server address must start with https://.", 422)
    return url.strip() if url.strip().endswith("/") else url.strip() + "/"


async def _discover(
    container: Container, http: httpx.AsyncClient, account: CalendarAccount
) -> list[dict[str, Any]]:
    found = await open_provider(container, http, account).calendars()
    if not found:
        raise CalendarError("Signed in, but this account has no calendars.", 422)
    old = {c["url"]: c for c in account.calendars}
    return [
        {
            "url": c.url,
            "name": c.name,
            "color": c.color,
            "show": old.get(c.url, {}).get("show", True),
        }
        for c in found
    ]


async def connect_caldav(
    container: Container,
    uow: UnitOfWork,
    *,
    name: str,
    base_url: str,
    username: str,
    password: str,
) -> CalendarAccount:
    """Sign in to a CalDAV server, find its calendars, and save the account."""
    ciphertext, hint = _seal(container, password)
    account = CalendarAccount(
        provider="caldav",
        name=name.strip() or urlsplit(base_url).netloc,
        base_url=_check_url(container, base_url),
        username=username.strip(),
        ciphertext=ciphertext,
        hint=hint,
    )
    async with _http(container) as http:
        try:
            account.calendars = await _discover(container, http, account)
        except CalendarAuthError:
            raise CalendarError("The server refused that username and app password.", 422) from None
    return await uow.calendar_accounts.add(account)


async def refresh_calendars(
    container: Container, uow: UnitOfWork, account_id: UUID
) -> CalendarAccount:
    account = await _account(uow, account_id)
    async with _http(container) as http:
        account.calendars = await _discover(container, http, account)
    _forget(account.id)
    return await uow.calendar_accounts.update(account)


async def update_account(
    uow: UnitOfWork,
    account_id: UUID,
    *,
    name: str | None = None,
    shown: dict[str, bool] | None = None,
    write_calendar_url: str | None = None,
    clear_write: bool = False,
) -> CalendarAccount:
    account = await _account(uow, account_id)
    if name is not None and name.strip():
        account.name = name.strip()
    if shown:
        account.calendars = [
            {**c, "show": shown.get(c["url"], c.get("show", True))} for c in account.calendars
        ]
    if clear_write:
        account.write_calendar_url = None
    elif write_calendar_url is not None:
        if write_calendar_url not in {c["url"] for c in account.calendars}:
            raise CalendarError("That calendar isn't in this account.", 422)
        # One calendar receives Slate's items, across all accounts.
        for other in await uow.calendar_accounts.list():
            if other.id != account.id and other.write_calendar_url:
                other.write_calendar_url = None
                await uow.calendar_accounts.update(other)
        account.write_calendar_url = write_calendar_url
    _forget(account.id)
    return await uow.calendar_accounts.update(account)


async def delete_account(uow: UnitOfWork, account_id: UUID) -> None:
    await _account(uow, account_id)
    await uow.calendar_accounts.delete(account_id)
    _forget(account_id)


async def _account(uow: UnitOfWork, account_id: UUID) -> CalendarAccount:
    account = await uow.calendar_accounts.get(account_id)
    if account is None:
        raise CalendarError("No such calendar account.", 404)
    return account


# --- reading ------------------------------------------------------------------------------

# (account, calendar url, start, end) -> (fetched at, events). In memory only.
_cache: dict[tuple[UUID, str, datetime, datetime], tuple[datetime, list[RemoteEvent]]] = {}


def _forget(account_id: UUID) -> None:
    for key in [k for k in _cache if k[0] == account_id]:
        del _cache[key]


def _bounds(start: date, end: date, tz: ZoneInfo) -> tuple[datetime, datetime]:
    lo = datetime.combine(start, time(), tz)
    return lo, datetime.combine(end + timedelta(days=1), time(), tz)


def _days(occ: RemoteEvent, tz: ZoneInfo, start: date, end: date):  # noqa: ANN202
    """(day, start time or None, minutes) for each day of [start, end] the run touches."""
    if occ.all_day:
        assert isinstance(occ.start, date) and isinstance(occ.end, date)
        day = occ.start
        while day < occ.end:
            if start <= day <= end:
                yield day, None, 24 * 60
            day += timedelta(days=1)
        return
    assert isinstance(occ.start, datetime) and isinstance(occ.end, datetime)
    a, b = occ.start.astimezone(tz), occ.end.astimezone(tz)
    day = a.date()
    while True:
        lo = max(a, datetime.combine(day, time(), tz))
        hi = min(b, datetime.combine(day + timedelta(days=1), time(), tz))
        if start <= day <= end and (hi > lo or a == b):
            yield (
                day,
                lo.time().replace(second=0, microsecond=0),
                int((hi - lo).total_seconds() // 60),
            )
        day += timedelta(days=1)
        if datetime.combine(day, time(), tz) >= b:
            break


async def list_events(
    container: Container, uow: UnitOfWork, start: date, end: date
) -> tuple[list[ExternalEvent], list[dict[str, str]]]:
    """Events of every shown calendar in [start, end], and one error per account
    that could not be read (the rest still come back)."""
    tz = ZoneInfo((await uow.settings.get()).timezone)
    lo, hi = _bounds(start, end, tz)
    now = container.clock.now()
    events: list[ExternalEvent] = []
    errors: list[dict[str, str]] = []
    accounts = await uow.calendar_accounts.list()
    if not accounts:
        return events, errors
    async with _http(container) as http:
        for account in accounts:
            try:
                provider = None
                for cal in account.calendars:
                    if not cal.get("show", True):
                        continue
                    key = (account.id, cal["url"], lo, hi)
                    hit = _cache.get(key)
                    if hit and (now - hit[0]).total_seconds() < CACHE_SECONDS:
                        found = hit[1]
                    else:
                        provider = provider or open_provider(container, http, account)
                        found = await provider.events(cal["url"], lo, hi, tz)
                        _cache[key] = (now, found)
                    for ev in found:
                        if SLATE_UID.fullmatch(ev.uid):
                            continue  # Slate's own items, already on the calendar
                        for day, at, minutes in _days(ev, tz, start, end):
                            events.append(
                                ExternalEvent(
                                    account_id=account.id,
                                    calendar_url=cal["url"],
                                    calendar_name=cal.get("name", ""),
                                    color=cal.get("color"),
                                    href=ev.href,
                                    etag=ev.etag,
                                    uid=ev.uid,
                                    title=ev.title,
                                    date=day,
                                    start=at,
                                    minutes=minutes,
                                    all_day=ev.all_day,
                                    repeating=ev.repeating,
                                )
                            )
            except CalendarError as e:
                errors.append({"account_id": str(account.id), "message": e.message})
    events.sort(key=lambda e: (e.date, e.start or time.min, e.title))
    return events, errors


# --- writing other events ------------------------------------------------------------------


def _span(
    day: date, at: time | None, minutes: int, tz: ZoneInfo
) -> tuple[datetime | date, datetime | date]:
    if at is None:
        return day, day + timedelta(days=max(1, minutes // (24 * 60)))
    start = datetime.combine(day, at, tz)
    return start, start + timedelta(minutes=minutes)


async def save_event(
    container: Container,
    uow: UnitOfWork,
    *,
    account_id: UUID,
    calendar_url: str,
    href: str | None,
    etag: str | None,
    title: str,
    day: date,
    at: time | None,
    minutes: int,
) -> None:
    """Create an event (no ``href``) or change one's title and time (with its ETag)."""
    account = await _account(uow, account_id)
    if calendar_url not in {c["url"] for c in account.calendars}:
        raise CalendarError("That calendar isn't in this account.", 422)
    if href is not None and not href.startswith(calendar_url):
        raise CalendarError("That event isn't in this calendar.", 422)
    tz = ZoneInfo((await uow.settings.get()).timezone)
    start, end = _span(day, at, minutes, tz)
    async with _http(container) as http:
        provider = open_provider(container, http, account)
        if href is None:
            uid = f"{secrets.token_hex(16)}@slate"
            await provider.create_event(calendar_url, uid, title, start, end)
        else:
            await provider.update_event(href, etag, title, start, end)
    _forget(account.id)


async def delete_event(
    container: Container, uow: UnitOfWork, *, account_id: UUID, href: str, etag: str | None
) -> None:
    account = await _account(uow, account_id)
    if not any(href.startswith(c["url"]) for c in account.calendars):
        raise CalendarError("That event isn't in this account.", 422)
    async with _http(container) as http:
        await open_provider(container, http, account).delete_event(href, etag)
    _forget(account.id)


# --- writing Slate's items ----------------------------------------------------------------


async def push(container: Container, uow: UnitOfWork) -> int:
    """Make the chosen calendar hold exactly this workspace's timed blocks; returns how
    many events it created, changed, or removed."""
    account = next((a for a in await uow.calendar_accounts.list() if a.write_calendar_url), None)
    if account is None or account.write_calendar_url is None:
        return 0
    url = account.write_calendar_url
    tz = ZoneInfo((await uow.settings.get()).timezone)
    today = container.clock.now().astimezone(tz).date()
    first, last = today - timedelta(days=1), today + timedelta(days=PUSH_DAYS)
    lo, hi = _bounds(first, last, tz)
    want: dict[str, tuple[str, datetime, datetime]] = {}
    for t in await uow.tasks.list(TaskFilter(has_due=True, due_after=first, due_before=last)):
        if t.due_date and t.due_time and t.duration_minutes and not t.is_closed:
            start = datetime.combine(t.due_date, t.due_time, tz)
            want[f"slate-{t.id}"] = (t.title, start, start + timedelta(minutes=t.duration_minutes))
    changed = 0
    async with _http(container) as http:
        provider = open_provider(container, http, account)
        have = {
            ev.uid: ev
            for ev in await provider.events(url, lo, hi, tz)
            if SLATE_UID.fullmatch(ev.uid)
        }
        for uid, (title, start, end) in want.items():
            ev = have.get(uid)
            if ev is None:
                await provider.create_event(url, uid, title, start, end, note="From Slate")
            elif (ev.title, ev.start, ev.end) != (title, start, end):
                await provider.update_event(ev.href, ev.etag, title, start, end)
            else:
                continue
            changed += 1
        for uid, ev in have.items():
            if uid not in want:
                await provider.delete_event(ev.href, ev.etag)
                changed += 1
    if changed:
        _forget(account.id)
    return changed


class CalendarPusher:
    """Pushes each workspace's blocks a few seconds after a write, never on a timer."""

    def __init__(self, container: Container) -> None:
        self.c = container
        self._changed = asyncio.Event()
        self._task: asyncio.Task | None = None

    def wake(self) -> None:
        self._changed.set()

    def start(self) -> None:
        self._task = asyncio.create_task(self._watch())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task

    async def _watch(self) -> None:
        while True:
            await self._changed.wait()
            await asyncio.sleep(PUSH_DELAY)
            self._changed.clear()
            try:
                await self.push_all()
            except Exception as e:  # the database did not answer: wait for the next write
                log.warning("calendar_push_failed", error=type(e).__name__)

    async def push_all(self) -> None:
        async with self.c.uow_factory() as uow:
            workspaces = await uow.workspaces.list()
        for ws in workspaces:
            try:
                async with self.c.uow_factory(ws.id) as uow:
                    n = await push(self.c, uow)
                if n:
                    log.info("calendar_pushed", changed=n)
            except CalendarError as e:
                log.warning("calendar_push_failed", error=e.message)
            except Exception as e:
                log.warning("calendar_push_failed", error=type(e).__name__)
