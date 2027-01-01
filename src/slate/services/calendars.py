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
- *Syncing Slate's items*: with sync on, an account gets a calendar named "Slate".
  Each open item with a date, a time, and a duration is an event there (UID
  ``slate-<item id>``), changes flow both ways with the latest edit winning, and
  an event added there becomes an item (``sync``). ``CalendarSync`` runs it.

**The database sleeps.** Events are read only while the calendar is open. A sync
runs a few seconds after a write, while Neon is already awake from it, or when the
10-minute check finds the Slate calendar changed. That check asks the calendar
server for a change tag using what the last sync left in memory, and reads no
database.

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

from slate.domain import CalendarAccount, Task, TaskFilter, TaskStatus
from slate.services.caldav import CalDAVProvider
from slate.services.calendar_provider import (
    CalendarAuthError,
    CalendarError,
    CalendarProvider,
    RemoteEvent,
)
from slate.services.tasks import TaskService

if TYPE_CHECKING:
    from slate.container import Container
    from slate.repositories.base import UnitOfWork

log = structlog.get_logger(__name__)

FASTMAIL_URL = "https://caldav.fastmail.com/dav/"
CACHE_SECONDS = 60
PUSH_DELAY = 5.0
# While nothing is written, how often Slate asks the calendar server for changes.
POLL_SECONDS = 600
SLATE_CALENDAR = "Slate"
FROM_SLATE = "From Slate"  # the description of Slate's events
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
    container: Container,
    uow: UnitOfWork,
    account_id: UUID,
    *,
    name: str | None = None,
    shown: dict[str, bool] | None = None,
    sync: bool | None = None,
) -> CalendarAccount:
    account = await _account(uow, account_id)
    if name is not None and name.strip():
        account.name = name.strip()
    if shown:
        account.calendars = [
            {**c, "show": shown.get(c["url"], c.get("show", True))} for c in account.calendars
        ]
    if sync is False:
        account.write_calendar_url = None
    elif sync and account.write_calendar_url is None:
        # One account syncs Slate's items.
        for other in await uow.calendar_accounts.list():
            if other.id != account.id and other.write_calendar_url:
                other.write_calendar_url = None
                await uow.calendar_accounts.update(other)
        account.write_calendar_url = await ensure_slate_calendar(container, uow, account)
    if sync is not None:
        account.synced_uids, account.synced_at = [], None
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


# --- syncing Slate's items ----------------------------------------------------------------


@dataclass
class SyncResult:
    changed: int = 0  # events created, changed, or removed on the calendar
    items_changed: bool = False  # items Slate changed or created from the calendar


def _newer(ev: RemoteEvent, task: Task) -> bool:
    """True when the event was edited after the item: the latest edit wins."""
    return bool(ev.modified and task.updated_at and ev.modified > task.updated_at)


def _times(ev: RemoteEvent, tz: ZoneInfo) -> dict[str, Any]:
    """An item's date, time, and duration from an event's start and end."""
    if ev.all_day or not isinstance(ev.start, datetime) or not isinstance(ev.end, datetime):
        start = ev.start.date() if isinstance(ev.start, datetime) else ev.start
        return {"due_date": start, "due_time": None}
    start = ev.start.astimezone(tz)
    minutes = int((ev.end - ev.start).total_seconds() // 60)
    return {
        "due_date": start.date(),
        "due_time": start.time().replace(second=0, microsecond=0),
        "duration_minutes": minutes or None,
    }


def _block(task: Task, tz: ZoneInfo) -> tuple[datetime, datetime] | None:
    # A done appointment still happened, so its event stays; a canceled one goes.
    gone = task.status == TaskStatus.CANCELED or (task.is_closed and not task.appointment)
    if gone or not (task.due_date and task.due_time and task.duration_minutes):
        return None
    start = datetime.combine(task.due_date, task.due_time, tz)
    return start, start + timedelta(minutes=task.duration_minutes)


def _note(task: Task) -> str | None:
    """An appointment's event description, naming who it is with; None for other items,
    whose description is left as the calendar has it."""
    if not task.appointment:
        return None
    return "\n\n".join([f"With {', '.join(task.people)}"] * bool(task.people) + [FROM_SLATE])


def _same(ev: RemoteEvent, task: Task, tz: ZoneInfo) -> bool:
    block = _block(task, tz)
    if block is None or (ev.title, ev.start, ev.end) != (task.title, *block):
        return False
    note = _note(task)
    return ev.location == task.location and (note is None or ev.note == note)


async def sync(container: Container, uow: UnitOfWork) -> SyncResult:
    """Sync the workspace's timed items with its Slate calendar, both ways.

    Each open item with a date, a time, and a duration is an event with UID
    ``slate-<item id>``. Where the two differ, the one edited last wins. An event
    deleted on the calendar clears its item's time and keeps the item. A new event
    someone adds there becomes an item, and Slate's own event replaces it. An item's
    place is the event's location, both ways; an appointment's people are written to
    the event's description, one way.
    """
    result = SyncResult()
    account = next((a for a in await uow.calendar_accounts.list() if a.write_calendar_url), None)
    if account is None or account.write_calendar_url is None:
        return result
    url = account.write_calendar_url
    tz = ZoneInfo((await uow.settings.get()).timezone)
    now = container.clock.now()
    today = now.astimezone(tz).date()
    first, last = today - timedelta(days=1), today + timedelta(days=PUSH_DAYS)
    lo, hi = _bounds(first, last, tz)
    tasks = TaskService(uow, container.clock)
    tasks.via = "calendar"
    want: dict[str, Task] = {}
    for t in await uow.tasks.list(
        TaskFilter(has_due=True, due_after=first, due_before=last, include_archived=True)
    ):
        if _block(t, tz):
            want[f"slate-{t.id}"] = t
    synced = set(account.synced_uids)

    async def pull(task: Task, ev: RemoteEvent | None) -> Task:
        changes = (
            {"title": ev.title or task.title, "location": ev.location[:300], **_times(ev, tz)}
            if ev
            else {"due_time": None}
        )
        result.items_changed = True
        return await tasks.update(task.id, changes)

    async with _http(container) as http:
        provider = open_provider(container, http, account)
        found = await provider.events(url, lo, hi, tz)
        mine = {ev.uid: ev for ev in found if SLATE_UID.fullmatch(ev.uid)}
        theirs = [ev for ev in found if not SLATE_UID.fullmatch(ev.uid) and not ev.repeating]

        async def put(task: Task, ev: RemoteEvent | None) -> None:
            block = _block(task, tz)
            uid = f"slate-{task.id}"
            if block is None:
                if ev is not None:
                    await provider.delete_event(ev.href, ev.etag)
                    mine.pop(uid, None)
                    result.changed += 1
                return
            note = _note(task)
            if ev is None:
                await provider.create_event(
                    url, uid, task.title, *block, note=note or FROM_SLATE, location=task.location
                )
            elif not _same(ev, task, tz):
                await provider.update_event(
                    ev.href, ev.etag, task.title, *block, location=task.location, note=note
                )
            else:
                return
            mine[uid] = ev or RemoteEvent(uid, None, uid, task.title, *block, False, False)
            result.changed += 1

        for uid, ev in list(mine.items()):
            task = want.get(uid) or await uow.tasks.get(UUID(uid.removeprefix("slate-")))
            if task is None:
                del mine[uid]
                # Deleted in Slate. An event this workspace never put there is another's.
                if uid in synced:
                    await provider.delete_event(ev.href, ev.etag)
                    result.changed += 1
            elif _same(ev, task, tz):
                continue
            elif not task.is_closed and _newer(ev, task):
                await put(await pull(task, ev), ev)
            else:
                await put(task, ev)

        for uid, task in want.items():
            if uid in mine:
                continue
            gone = uid in synced and account.synced_at and task.updated_at
            if gone and task.updated_at <= account.synced_at:
                await pull(task, None)  # deleted on the calendar: clear the time, keep the item
            else:
                await put(task, None)

        for ev in theirs:
            created = await tasks.create(
                Task(title=ev.title or "Untitled", location=ev.location[:300], **_times(ev, tz))
            )
            result.items_changed = True
            await uow.commit()  # the item is saved before its event goes
            await provider.delete_event(ev.href, ev.etag)
            result.changed += 1
            await put(created, None)

    account.synced_uids = sorted(mine)
    account.synced_at = container.clock.now()
    await uow.calendar_accounts.update(account)
    await uow.commit()
    if result.changed:
        _forget(account.id)
    return result


async def ensure_slate_calendar(
    container: Container, uow: UnitOfWork, account: CalendarAccount
) -> str:
    """The account's calendar named "Slate", made if it has none; returns its url."""
    async with _http(container) as http:
        provider = open_provider(container, http, account)
        found = next((c for c in await provider.calendars() if c.name == SLATE_CALENDAR), None)
        if found is None:
            found = await provider.create_calendar(SLATE_CALENDAR)
        account.calendars = await _discover(container, http, account)
    if found.url not in {c["url"] for c in account.calendars}:
        account.calendars.append(
            {"url": found.url, "name": found.name, "color": found.color, "show": True}
        )
    return found.url


@dataclass
class _Watched:
    account: CalendarAccount
    url: str
    tag: str | None


class CalendarSync:
    """Keeps each workspace's Slate calendar in sync with its items.

    A sync runs a few seconds after a write, while the database is awake from it,
    when a check finds the calendar changed, and on "Sync now". The check asks the
    calendar server for its change tag, using the account it keeps in memory from
    the last sync, so it reads no database: every 10 minutes here, and every minute
    from a visible calendar view (``check_workspace``). Only a changed tag opens the
    database, so a quiet calendar lets Neon sleep. Syncs take turns, so two never
    write the same calendar at once.
    """

    def __init__(self, container: Container) -> None:
        self.c = container
        self._changed = asyncio.Event()
        self._lock = asyncio.Lock()
        self._tasks: list[asyncio.Task] = []
        self._watched: dict[UUID, _Watched] = {}
        self.last_synced: dict[UUID, datetime] = {}  # by workspace, in memory

    def wake(self) -> None:
        """Sync soon: something was written."""
        self._changed.set()

    def start(self) -> None:
        self._tasks = [asyncio.create_task(self._watch()), asyncio.create_task(self._poll())]
        self.wake()  # learn the accounts and tags while startup has the database awake

    async def stop(self) -> None:
        for task in self._tasks:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    async def _watch(self) -> None:
        while True:
            await self._changed.wait()
            await asyncio.sleep(PUSH_DELAY)
            self._changed.clear()
            try:
                await self.sync_all()
            except Exception as e:  # the database did not answer: wait for the next write
                log.warning("calendar_sync_failed", error=type(e).__name__)

    async def _poll(self) -> None:
        while True:
            await asyncio.sleep(POLL_SECONDS)
            if await self.changed_remotely():
                self.wake()

    async def _tag(self, http: httpx.AsyncClient, w: _Watched) -> str | None:
        provider = open_provider(self.c, http, w.account)
        tag = await provider.change_tag(w.url)
        if tag is None:  # no tag on this server: the events' own versions stand in
            tz = ZoneInfo("UTC")
            start = self.c.clock.now() - timedelta(days=2)
            found = await provider.events(w.url, start, start + timedelta(days=PUSH_DAYS + 2), tz)
            tag = str(hash(tuple(sorted((e.href, e.etag or "") for e in found))))
        return tag

    async def changed_remotely(self) -> bool:
        """True when a watched calendar changed since the last sync. Reads no database."""
        changed = False
        async with _http(self.c) as http:
            for w in list(self._watched.values()):
                try:
                    changed |= await self._tag(http, w) != w.tag
                except CalendarError as e:
                    log.warning("calendar_check_failed", error=e.message)
        return changed

    def syncing(self, workspace_id: UUID) -> bool:
        return workspace_id in self._watched

    async def check_workspace(self, workspace_id: UUID) -> bool:
        """Sync the workspace if its Slate calendar changed; True when it did. Reads
        no database unless the calendar changed."""
        w = self._watched.get(workspace_id)
        if w is None:
            return False
        async with _http(self.c) as http:
            if await self._tag(http, w) == w.tag:
                return False
        await self.sync_workspace(workspace_id)
        return True

    async def sync_all(self) -> None:
        async with self.c.uow_factory() as uow:
            workspaces = await uow.workspaces.list()
        for ws in workspaces:
            try:
                await self.sync_workspace(ws.id)
            except CalendarError as e:
                log.warning("calendar_sync_failed", error=e.message)
            except Exception as e:
                log.warning("calendar_sync_failed", error=type(e).__name__)

    async def sync_workspace(self, workspace_id: UUID) -> SyncResult:
        async with self._lock:
            async with self.c.uow_factory(workspace_id) as uow:
                result = await sync(self.c, uow)
                account = next(
                    (a for a in await uow.calendar_accounts.list() if a.write_calendar_url),
                    None,
                )
            if result.changed or result.items_changed:
                log.info("calendar_synced", changed=result.changed)
            if result.items_changed:
                self.c.on_write()  # reminders and agents see the items the calendar changed
            await self._remember(workspace_id, account)
            return result

    async def _remember(self, workspace_id: UUID, account: CalendarAccount | None) -> None:
        if account is None or account.write_calendar_url is None:
            self._watched.pop(workspace_id, None)
            self.last_synced.pop(workspace_id, None)
            return
        w = _Watched(account, account.write_calendar_url, None)
        async with _http(self.c) as http:
            w.tag = await self._tag(http, w)
        self._watched[workspace_id] = w
        self.last_synced[workspace_id] = self.c.clock.now()
