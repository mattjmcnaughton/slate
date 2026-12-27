"""The interface every calendar provider implements, so Slate's calendar views and
push code never see a protocol.

A provider is opened for one signed-in account (``open_provider`` in
``services/calendars.py`` picks the implementation by ``CalendarAccount.provider``)
and lists its calendars, reads events in a range with repeats already expanded,
and creates, changes, or deletes one event at a time. Slate's own blocks go
through the same calls with a ``slate-<item id>`` UID.

Contract:

- A calendar is named by its ``url``, and each event's ``href`` starts with the
  url of the calendar it is in. Slate checks that to keep a request inside one
  account.
- ``update_event`` and ``delete_event`` take the event's ``etag`` and raise
  ``CalendarConflictError`` when it changed elsewhere in the meantime.
  ``update_event`` refuses repeating events.
- A refused sign-in raises ``CalendarAuthError``; any other failure raises
  ``CalendarError`` with a message that is safe to show.

``services/caldav.py`` has the one implementation, for Fastmail and other CalDAV
servers. Adding a provider means adding its implementation, listing it in
``services/calendars.py``, and giving it a sign-in form in Settings.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime
from typing import Protocol
from zoneinfo import ZoneInfo


class CalendarError(Exception):
    """The calendar server refused or failed; ``message`` is safe to show."""

    def __init__(self, message: str, status: int = 502) -> None:
        self.message, self.status = message, status
        super().__init__(message)


class CalendarAuthError(CalendarError):
    def __init__(self) -> None:
        super().__init__("The calendar server refused the sign-in. Check the app password.", 401)


class CalendarConflictError(CalendarError):
    def __init__(self) -> None:
        super().__init__("The event changed somewhere else. Reload and try again.", 409)


@dataclass(frozen=True)
class RemoteCalendar:
    url: str
    name: str
    color: str | None


@dataclass(frozen=True)
class RemoteEvent:
    """One run of an event: dates for all-day runs (end exclusive), else times."""

    href: str
    etag: str | None
    uid: str
    title: str
    start: datetime | date
    end: datetime | date
    all_day: bool
    repeating: bool


class CalendarProvider(Protocol):
    async def calendars(self) -> list[RemoteCalendar]:
        """The account's event calendars."""
        ...

    async def events(
        self, calendar_url: str, start: datetime, end: datetime, tz: ZoneInfo
    ) -> list[RemoteEvent]:
        """Every run that overlaps [start, end); floating times are read in ``tz``."""
        ...

    async def create_event(
        self,
        calendar_url: str,
        uid: str,
        title: str,
        start: datetime | date,
        end: datetime | date,
        note: str = "",
    ) -> None: ...

    async def update_event(
        self,
        href: str,
        etag: str | None,
        title: str,
        start: datetime | date,
        end: datetime | date,
    ) -> None:
        """Change the title and times, keeping everything else on the event."""
        ...

    async def delete_event(self, href: str, etag: str | None) -> None: ...
