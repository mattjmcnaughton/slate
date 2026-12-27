"""A small CalDAV (RFC 4791) client: find calendars, read events in a range, and
create, change, or delete one event at a time.

Fastmail and other CalDAV servers sign in with HTTP Basic: the username and an app
password. Google's CalDAV endpoint takes an OAuth access token instead (Bearer);
``services/calendars.py`` gets one from the stored refresh token. Every change sends
the event's ETag (If-Match), or If-None-Match for a new one, so an edit made
elsewhere in the meantime is refused (``CalendarConflictError``) instead of overwritten.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from urllib.parse import urljoin
from xml.etree import ElementTree as ET

if TYPE_CHECKING:
    import httpx

NS = {"d": "DAV:", "c": "urn:ietf:params:xml:ns:caldav", "a": "http://apple.com/ns/ical/"}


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
class CalendarInfo:
    url: str
    name: str
    color: str | None


@dataclass(frozen=True)
class CalendarObject:
    href: str  # absolute URL of the .ics resource
    etag: str | None
    ics: str


def _xml(body: str) -> bytes:
    return ('<?xml version="1.0" encoding="utf-8"?>' + body).encode()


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
            f'xmlns:a="http://apple.com/ns/ical/"><d:prop>{props}</d:prop></d:propfind>'
        )
        r = await self._send(
            "PROPFIND",
            url,
            body,
            {"Depth": depth, "Content-Type": "application/xml; charset=utf-8"},
        )
        return ET.fromstring(r.content)

    def _href(self, url: str, el: ET.Element | None) -> str | None:
        text = (el.text or "").strip() if el is not None else ""
        return urljoin(url, text) if text else None

    async def calendars(self) -> list[CalendarInfo]:
        """The event calendars of the signed-in user, found from ``base_url``."""
        root = await self._propfind(self.base_url, "<d:current-user-principal/>", "0")
        principal = (
            self._href(self.base_url, root.find(".//d:current-user-principal/d:href", NS))
            or self.base_url
        )
        root = await self._propfind(principal, "<c:calendar-home-set/>", "0")
        home = self._href(principal, root.find(".//c:calendar-home-set/d:href", NS)) or principal
        root = await self._propfind(
            home,
            "<d:resourcetype/><d:displayname/><a:calendar-color/>"
            "<c:supported-calendar-component-set/>",
            "1",
        )
        out: list[CalendarInfo] = []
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
                CalendarInfo(url=href, name=name or href.rstrip("/").split("/")[-1], color=color)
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
        for resp in ET.fromstring(r.content).findall("d:response", NS):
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
