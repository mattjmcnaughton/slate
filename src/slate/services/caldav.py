"""Calendars over CalDAV (RFC 4791), for Fastmail and other CalDAV servers.

``CalDAVClient`` speaks the protocol: find calendars, read event resources in a
range, and write or delete one at a time. ``CalDAVProvider`` implements Slate's
``CalendarProvider`` on top of it, reading and writing iCalendar with
``services/ics.py``.

Servers sign in with HTTP Basic: the username and an app password. Every change
sends the event's ETag (If-Match), or If-None-Match for a new one, so an edit made
elsewhere in the meantime is refused (``CalendarConflictError``) instead of overwritten.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import TYPE_CHECKING
from urllib.parse import urljoin
from uuid import uuid4
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

import structlog

from slate.services import ics
from slate.services.calendar_provider import (
    CalendarAuthError,
    CalendarConflictError,
    CalendarError,
    RemoteCalendar,
    RemoteEvent,
)

if TYPE_CHECKING:
    from zoneinfo import ZoneInfo

    import httpx

log = structlog.get_logger(__name__)

NS = {
    "d": "DAV:",
    "c": "urn:ietf:params:xml:ns:caldav",
    "a": "http://apple.com/ns/ical/",
    "cs": "http://calendarserver.org/ns/",
}


@dataclass(frozen=True)
class CalendarObject:
    href: str  # absolute URL of the .ics resource
    etag: str | None
    ics: str


def _xml(body: str) -> bytes:
    return ('<?xml version="1.0" encoding="utf-8"?>' + body).encode()


def _parse(content: bytes) -> ET.Element:
    try:
        return ET.fromstring(content)
    except ET.ParseError as e:
        raise CalendarError("That address did not answer like a calendar server.", 422) from e


def _utc(at: datetime) -> str:
    return at.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


class CalDAVClient:
    def __init__(self, http: httpx.AsyncClient, base_url: str, auth_header: str) -> None:
        self.http = http
        self.base_url = base_url
        self.headers = {"Authorization": auth_header}

    async def _send(
        self,
        method: str,
        url: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ):  # noqa: ANN202
        import httpx

        try:
            r = await self.http.request(
                method,
                url,
                content=body,
                headers={**self.headers, **(headers or {})},
                follow_redirects=True,
            )
        except httpx.HTTPError as e:
            raise CalendarError(f"Could not reach the calendar server ({type(e).__name__}).") from e
        if r.status_code in (401, 403):
            raise CalendarAuthError
        if r.status_code == 412:
            raise CalendarConflictError
        if r.status_code >= 400:
            raise CalendarError(f"The calendar server answered {r.status_code}.")
        return r

    async def _propfind(self, url: str, props: str, depth: str) -> ET.Element:
        body = _xml(
            '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" '
            'xmlns:a="http://apple.com/ns/ical/" xmlns:cs="http://calendarserver.org/ns/">'
            f"<d:prop>{props}</d:prop></d:propfind>"
        )
        r = await self._send(
            "PROPFIND",
            url,
            body,
            {"Depth": depth, "Content-Type": "application/xml; charset=utf-8"},
        )
        return _parse(r.content)

    def _href(self, url: str, el: ET.Element | None) -> str | None:
        text = (el.text or "").strip() if el is not None else ""
        return urljoin(url, text) if text else None

    async def home(self) -> str:
        """The signed-in user's calendar home, found from ``base_url``."""
        root = await self._propfind(self.base_url, "<d:current-user-principal/>", "0")
        principal = (
            self._href(self.base_url, root.find(".//d:current-user-principal/d:href", NS))
            or self.base_url
        )
        root = await self._propfind(principal, "<c:calendar-home-set/>", "0")
        return self._href(principal, root.find(".//c:calendar-home-set/d:href", NS)) or principal

    async def mkcalendar(self, url: str, name: str) -> None:
        body = _xml(
            '<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set>'
            f"<d:prop><d:displayname>{escape(name)}</d:displayname>"
            '<c:supported-calendar-component-set><c:comp name="VEVENT"/>'
            "</c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>"
        )
        await self._send(
            "MKCALENDAR", url, body, {"Content-Type": "application/xml; charset=utf-8"}
        )

    async def ctag(self, calendar_url: str) -> str | None:
        """The calendar's getctag, else its sync-token: either changes with any edit."""
        root = await self._propfind(calendar_url, "<cs:getctag/><d:sync-token/>", "0")
        for path in (".//cs:getctag", ".//d:sync-token"):
            value = (root.findtext(path, "", NS) or "").strip()
            if value:
                return value
        return None

    async def calendars(self) -> list[RemoteCalendar]:
        """The event calendars of the signed-in user, found from ``base_url``."""
        home = await self.home()
        root = await self._propfind(
            home,
            "<d:resourcetype/><d:displayname/><a:calendar-color/>"
            "<c:supported-calendar-component-set/>",
            "1",
        )
        out: list[RemoteCalendar] = []
        for resp in root.findall("d:response", NS):
            href = self._href(home, resp.find("d:href", NS))
            if href is None or resp.find(".//d:resourcetype/c:calendar", NS) is None:
                continue
            comps = resp.findall(".//c:supported-calendar-component-set/c:comp", NS)
            if comps and not any(c.get("name") == "VEVENT" for c in comps):
                continue  # a task list, not a calendar
            name = (resp.findtext(".//d:displayname", "", NS) or "").strip()
            color = (resp.findtext(".//a:calendar-color", "", NS) or "").strip()[:7] or None
            out.append(
                RemoteCalendar(url=href, name=name or href.rstrip("/").split("/")[-1], color=color)
            )
        return out

    async def events(
        self, calendar_url: str, start: datetime, end: datetime
    ) -> list[CalendarObject]:
        """Event resources with a run in [start, end), repeats unexpanded."""
        body = _xml(
            '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
            "<d:prop><d:getetag/><c:calendar-data/></d:prop>"
            '<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">'
            f'<c:time-range start="{_utc(start)}" end="{_utc(end)}"/>'
            "</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>"
        )
        r = await self._send(
            "REPORT",
            calendar_url,
            body,
            {"Depth": "1", "Content-Type": "application/xml; charset=utf-8"},
        )
        out: list[CalendarObject] = []
        for resp in _parse(r.content).findall("d:response", NS):
            href = self._href(calendar_url, resp.find("d:href", NS))
            data = resp.findtext(".//c:calendar-data", None, NS)
            if href and data:
                out.append(CalendarObject(href, resp.findtext(".//d:getetag", None, NS), data))
        return out

    async def get(self, href: str) -> CalendarObject:
        r = await self._send("GET", href)
        return CalendarObject(href, r.headers.get("etag"), r.text)

    async def put(self, href: str, ics: str, etag: str | None) -> str | None:
        """Write ``ics`` at ``href``: replace the version ``etag`` names, or create it
        when ``etag`` is None. Returns the new ETag when the server says it."""
        cond = {"If-Match": etag} if etag else {"If-None-Match": "*"}
        r = await self._send(
            "PUT", href, ics.encode(), {"Content-Type": "text/calendar; charset=utf-8", **cond}
        )
        return r.headers.get("etag")

    async def delete(self, href: str, etag: str | None) -> None:
        await self._send("DELETE", href, None, {"If-Match": etag} if etag else {})


class CalDAVProvider:
    """``CalendarProvider`` for a CalDAV account signed in with an app password."""

    def __init__(
        self, http: httpx.AsyncClient, base_url: str, username: str, password: str, now: datetime
    ) -> None:
        basic = base64.b64encode(f"{username}:{password}".encode()).decode()
        self.client = CalDAVClient(http, base_url, f"Basic {basic}")
        self.now = now

    async def calendars(self) -> list[RemoteCalendar]:
        return await self.client.calendars()

    async def create_calendar(self, name: str) -> RemoteCalendar:
        url = f"{await self.client.home()}{uuid4()}/"
        await self.client.mkcalendar(url, name)
        return RemoteCalendar(url=url, name=name, color=None)

    async def change_tag(self, calendar_url: str) -> str | None:
        return await self.client.ctag(calendar_url)

    async def events(
        self, calendar_url: str, start: datetime, end: datetime, tz: ZoneInfo
    ) -> list[RemoteEvent]:
        out: list[RemoteEvent] = []
        for obj in await self.client.events(calendar_url, start, end):
            try:
                found = ics.occurrences(obj.ics, start, end, tz)
            except Exception as e:
                # Calendars hold events written by many apps, not all to the letter of
                # the standard. One this parser cannot read must not hide the others.
                log.warning("calendar_event_unreadable", error=type(e).__name__)
                continue
            out += [
                RemoteEvent(
                    href=obj.href,
                    etag=obj.etag,
                    uid=occ.uid,
                    title=occ.summary,
                    start=occ.start,
                    end=occ.end,
                    all_day=occ.all_day,
                    repeating=occ.repeating,
                    modified=occ.modified,
                    location=occ.location,
                    note=occ.description,
                )
                for occ in found
            ]
        return out

    async def create_event(
        self,
        calendar_url: str,
        uid: str,
        title: str,
        start: datetime | date,
        end: datetime | date,
        note: str = "",
        location: str = "",
    ) -> None:
        text = ics.new_event(uid, title, start, end, self.now, description=note, location=location)
        await self.client.put(f"{calendar_url}{uid}.ics", text, None)

    async def update_event(
        self,
        href: str,
        etag: str | None,
        title: str,
        start: datetime | date,
        end: datetime | date,
        location: str | None = None,
        note: str | None = None,
    ) -> None:
        current = await self.client.get(href)
        if etag and current.etag and current.etag != etag:
            raise CalendarConflictError
        if ics.is_repeating(current.ics):
            raise CalendarError("Change repeating events in their own calendar app.", 422)
        text = ics.edit_event(
            current.ics, title, start, end, self.now, location=location, description=note
        )
        await self.client.put(href, text, current.etag or etag)

    async def delete_event(self, href: str, etag: str | None) -> None:
        await self.client.delete(href, etag)
