"""Other calendars in Slate: Fastmail (or any CalDAV server) and Google, read and written.

**One protocol for both.** Fastmail and Google both speak CalDAV, so one client
(``services/caldav.py``) covers them; only sign-in differs. Fastmail takes the
username and an app password (HTTP Basic). Google's CalDAV endpoint takes an OAuth
access token, refreshed here from the refresh token stored at sign-in. This avoids
Google's Calendar REST API, though Google still needs an OAuth client of its own.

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

Sign-ins are Fernet ciphertext under ``MODEL_KEY_ENCRYPTION_KEY`` (the key the AI
keys use), decrypted only to make a request, and never returned or logged.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import re
import secrets
from dataclasses import dataclass, replace
from datetime import date, datetime, time, timedelta
from typing import TYPE_CHECKING, Any
from urllib.parse import urlencode, urlsplit
from uuid import UUID
from zoneinfo import ZoneInfo

import httpx
import structlog

from slate.domain import CalendarAccount, TaskFilter
from slate.services import ics
from slate.services.caldav import (
    CalDAVClient,
    CalendarAuthError,
    CalendarConflictError,
    CalendarError,
    CalendarObject,
)

if TYPE_CHECKING:
    from slate.container import Container
    from slate.repositories.base import UnitOfWork

log = structlog.get_logger(__name__)

FASTMAIL_URL = "https://caldav.fastmail.com/dav/"
GOOGLE_SCOPE = "openid email https://www.googleapis.com/auth/calendar"
CACHE_SECONDS = 60
PUSH_DELAY = 5.0
# Slate's items are kept on the other calendar from yesterday to this many days out.
PUSH_DAYS = 60
SLATE_UID = re.compile(r"^UID:(slate-[0-9a-f-]{36})\s*$", re.MULTILINE)


@dataclass(frozen=True)
class GoogleConfig:
    """Google's OAuth client and endpoints. The URLs point at Google; tests and local
    development point them at ``slate.fakes.calendar``."""

    client_id: str = ""
    client_secret: str = ""
    authorize_url: str = "https://accounts.google.com/o/oauth2/v2/auth"
    token_url: str = "https://oauth2.googleapis.com/token"
    caldav_url: str = "https://apidata.googleusercontent.com/caldav/v2/"

    @property
    def configured(self) -> bool:
        return bool(self.client_id and self.client_secret)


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


# Google access tokens by account, until they expire. In memory only.
_tokens: dict[UUID, tuple[str, datetime]] = {}


async def _google_token(
    container: Container, http: httpx.AsyncClient, account: CalendarAccount
) -> str:
    cached = _tokens.get(account.id)
    now = container.clock.now()
    if cached and cached[1] > now:
        return cached[0]
    g = container.google
    try:
        r = await http.post(
            g.token_url,
            data={
                "grant_type": "refresh_token",
                "refresh_token": _open(container, account),
                "client_id": g.client_id,
                "client_secret": g.client_secret,
            },
        )
    except httpx.HTTPError as e:
        raise CalendarError(f"Could not reach Google ({type(e).__name__}).") from e
    if r.status_code in (400, 401):
        raise CalendarError("Google signed this calendar out. Connect it again.", 401)
    if r.status_code >= 400:
        raise CalendarError(f"Google answered {r.status_code}.")
    data = r.json()
    token = str(data["access_token"])
    _tokens[account.id] = (token, now + timedelta(seconds=int(data.get("expires_in", 3600)) - 60))
    return token


async def client_for(
    container: Container, http: httpx.AsyncClient, account: CalendarAccount
) -> CalDAVClient:
    if account.provider == "google":
        auth = f"Bearer {await _google_token(container, http, account)}"
    else:
        pair = f"{account.username}:{_open(container, account)}".encode()
        auth = "Basic " + base64.b64encode(pair).decode()
    return CalDAVClient(http, account.base_url, auth)


def _check_url(url: str) -> str:
    parts = urlsplit(url.strip())
    if parts.scheme not in ("https", "http") or not parts.netloc:
        raise CalendarError("The server address must be a web address.", 422)
    return url.strip() if url.strip().endswith("/") else url.strip() + "/"


async def _discover(
    container: Container, http: httpx.AsyncClient, account: CalendarAccount
) -> list[dict[str, Any]]:
    client = await client_for(container, http, account)
    found = await client.calendars()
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
        base_url=_check_url(base_url),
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


def google_start_url(container: Container, redirect_uri: str, state: str) -> str:
    g = container.google
    if not g.configured:
        raise CalendarError("Google isn't set up on this server (GOOGLE_CLIENT_ID).", 503)
    query = {
        "client_id": g.client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": GOOGLE_SCOPE,
        "access_type": "offline",
        "prompt": "consent",
        "state": state,
    }
    return f"{g.authorize_url}?{urlencode(query)}"


def _email_from_id_token(token: str) -> str:
    # Straight from Google's token endpoint over TLS, so the claims are read, not verified.
    payload = token.split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    return str(claims["email"])


async def google_finish(
    container: Container, uow: UnitOfWork, *, code: str, redirect_uri: str
) -> CalendarAccount:
    """Trade Google's code for a refresh token, find the calendars, save the account."""
    g = container.google
    async with _http(container) as http:
        try:
            r = await http.post(
                g.token_url,
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": redirect_uri,
                    "client_id": g.client_id,
                    "client_secret": g.client_secret,
                },
            )
        except httpx.HTTPError as e:
            raise CalendarError(f"Could not reach Google ({type(e).__name__}).") from e
        if r.status_code >= 400:
            raise CalendarError("Google did not accept the sign-in. Try again.", 422)
        data = r.json()
        if "refresh_token" not in data:
            raise CalendarError(
                "Google sent no refresh token. Remove Slate's access and retry.", 422
            )
        email = _email_from_id_token(str(data["id_token"]))
        ciphertext, hint = _seal(container, str(data["refresh_token"]))
        accounts = await uow.calendar_accounts.list()
        existing = next(
            (a for a in accounts if a.provider == "google" and a.username == email), None
        )
        account = existing or CalendarAccount(
            provider="google",
            name=f"Google ({email})",
            base_url=f"{g.caldav_url}{email}/user",
            username=email,
        )
        account = replace(account, ciphertext=ciphertext, hint=hint)
        _tokens[account.id] = (
            str(data["access_token"]),
            container.clock.now() + timedelta(seconds=int(data.get("expires_in", 3600)) - 60),
        )
        account.calendars = await _discover(container, http, account)
    _forget(account.id)
    if existing:
        return await uow.calendar_accounts.update(account)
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
    _tokens.pop(account_id, None)


async def _account(uow: UnitOfWork, account_id: UUID) -> CalendarAccount:
    account = await uow.calendar_accounts.get(account_id)
    if account is None:
        raise CalendarError("No such calendar account.", 404)
    return account


# --- reading ------------------------------------------------------------------------------

# (account, calendar url, start, end) -> (fetched at, objects). In memory only.
_cache: dict[tuple[UUID, str, date, date], tuple[datetime, list[CalendarObject]]] = {}


def _forget(account_id: UUID) -> None:
    for key in [k for k in _cache if k[0] == account_id]:
        del _cache[key]


def _bounds(start: date, end: date, tz: ZoneInfo) -> tuple[datetime, datetime]:
    lo = datetime.combine(start, time(), tz)
    return lo, datetime.combine(end + timedelta(days=1), time(), tz)


def _days(occ: ics.Occurrence, tz: ZoneInfo, start: date, end: date):  # noqa: ANN202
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
                client = None
                for cal in account.calendars:
                    if not cal.get("show", True):
                        continue
                    key = (account.id, cal["url"], start, end)
                    hit = _cache.get(key)
                    if hit and (now - hit[0]).total_seconds() < CACHE_SECONDS:
                        objects = hit[1]
                    else:
                        client = client or await client_for(container, http, account)
                        objects = await client.events(cal["url"], lo, hi)
                        _cache[key] = (now, objects)
                    for obj in objects:
                        if SLATE_UID.search(obj.ics):
                            continue  # Slate's own items, already on the calendar
                        for occ in ics.occurrences(obj.ics, lo, hi, tz):
                            for day, at, minutes in _days(occ, tz, start, end):
                                events.append(
                                    ExternalEvent(
                                        account_id=account.id,
                                        calendar_url=cal["url"],
                                        calendar_name=cal.get("name", ""),
                                        color=cal.get("color"),
                                        href=obj.href,
                                        etag=obj.etag,
                                        uid=occ.uid,
                                        title=occ.summary,
                                        date=day,
                                        start=at,
                                        minutes=minutes,
                                        all_day=occ.all_day,
                                        repeating=occ.repeating,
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
    now = container.clock.now()
    async with _http(container) as http:
        client = await client_for(container, http, account)
        if href is None:
            uid = f"{secrets.token_hex(16)}@slate"
            await client.put(
                f"{calendar_url}{uid}.ics", ics.new_event(uid, title, start, end, now), None
            )
        else:
            current = await client.get(href)
            if etag and current.etag and current.etag != etag:
                raise CalendarConflictError
            if ics.is_repeating(current.ics):
                raise CalendarError("Change repeating events in their own calendar app.", 422)
            text = ics.edit_event(current.ics, title, start, end, now)
            await client.put(href, text, current.etag or etag)
    _forget(account.id)


async def delete_event(
    container: Container, uow: UnitOfWork, *, account_id: UUID, href: str, etag: str | None
) -> None:
    account = await _account(uow, account_id)
    if not any(href.startswith(c["url"]) for c in account.calendars):
        raise CalendarError("That event isn't in this account.", 422)
    async with _http(container) as http:
        client = await client_for(container, http, account)
        await client.delete(href, etag)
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
    now = container.clock.now()
    changed = 0
    async with _http(container) as http:
        client = await client_for(container, http, account)
        have: dict[str, CalendarObject] = {}
        for obj in await client.events(url, lo, hi):
            m = SLATE_UID.search(obj.ics)
            if m:
                have[m.group(1)] = obj
        for uid, (title, start, end) in want.items():
            obj = have.get(uid)
            if obj is not None:
                occ = ics.occurrences(obj.ics, lo, hi, tz)
                if occ and (occ[0].summary, occ[0].start, occ[0].end) == (title, start, end):
                    continue
            text = ics.new_event(uid, title, start, end, now, description="From Slate")
            await client.put(
                obj.href if obj else f"{url}{uid}.ics", text, obj.etag if obj else None
            )
            changed += 1
        for uid, obj in have.items():
            if uid not in want:
                await client.delete(obj.href, obj.etag)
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
            await self.push_all()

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
