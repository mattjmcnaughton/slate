"""A fake CalDAV server, like Fastmail, for development and tests.

Not a mock: a small working server that keeps calendars in memory and speaks the
same subset of CalDAV that Slate uses, so the sync code runs against it
unchanged and can be pointed at the real services later.

It signs in with HTTP Basic (a username and app password), and discovery starts at
``/dav/`` (current-user-principal -> calendar-home-set -> calendars).

Calendars hold whole iCalendar objects with ETags. PUT honors If-Match and
If-None-Match (412 on a mismatch), DELETE honors If-Match, and REPORT
calendar-query returns objects that overlap the time range (repeating ones always).

Run it on its own with ``uv run python -m slate.fakes.calendar`` (port 5232), then
add a calendar in Slate with server ``http://localhost:5232/dav/``, username
``matt@fastmail.test``, and app password ``fake-app-password``.
"""

from __future__ import annotations

import base64
import hashlib
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from xml.etree import ElementTree as ET
from zoneinfo import ZoneInfo

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import RedirectResponse, Response
from starlette.routing import Route

from slate.services import ics
from slate.services.caldav import NS

FASTMAIL_USER = "matt@fastmail.test"
FASTMAIL_PASSWORD = "fake-app-password"


@dataclass
class FakeCalendar:
    name: str
    color: str
    objects: dict[str, tuple[str, str]] = field(default_factory=dict)  # name -> (etag, ics)
    version: int = 0  # the getctag: goes up with every change made through put or remove

    def put(self, name: str, text: str) -> str:
        etag = '"' + hashlib.sha1(text.encode()).hexdigest()[:16] + '"'
        self.objects[name] = (etag, text)
        self.version += 1
        return etag

    def remove(self, name: str) -> None:
        del self.objects[name]
        self.version += 1


@dataclass
class FakeCalendarServer:
    """State of the fake: users and their calendars."""

    passwords: dict[str, str] = field(default_factory=dict)
    calendars: dict[str, dict[str, FakeCalendar]] = field(default_factory=dict)  # user -> id
    requests: int = 0  # every request served, for tests that count calls

    def user(self, email: str, password: str | None = None) -> dict[str, FakeCalendar]:
        if password is not None:
            self.passwords[email] = password
        return self.calendars.setdefault(email, {})

    def app(self) -> Starlette:
        methods = ["GET", "PUT", "DELETE", "PROPFIND", "REPORT", "MKCALENDAR", "OPTIONS"]
        return Starlette(
            routes=[
                Route("/.well-known/caldav", lambda r: RedirectResponse("/dav/", 301)),
                Route("/{path:path}", self.dav, methods=methods),
            ]
        )

    # --- CalDAV -----------------------------------------------------------------------

    def _who(self, request: Request) -> str | None:
        header = request.headers.get("authorization", "")
        if header.startswith("Basic "):
            user, _, password = base64.b64decode(header[6:]).decode().partition(":")
            return user if self.passwords.get(user) == password else None
        return None

    async def dav(self, request: Request) -> Response:
        self.requests += 1
        who = self._who(request)
        if who is None:
            return Response(status_code=401, headers={"WWW-Authenticate": 'Basic realm="fake"'})
        parts = [p for p in request.url.path.split("/") if p]
        method = request.method
        if parts in (["dav"], []) and method == "PROPFIND":
            return _multistatus(
                [
                    (
                        "/dav/",
                        f"<d:current-user-principal><d:href>/dav/principals/{who}/</d:href>"
                        "</d:current-user-principal>",
                    )
                ]
            )
        principal = parts[:2] == ["dav", "principals"] and len(parts) == 3
        if principal and method == "PROPFIND":
            user = parts[2]
            if user != who:
                return Response(status_code=403)
            return _multistatus(
                [
                    (
                        request.url.path,
                        f"<c:calendar-home-set><d:href>/dav/calendars/{user}/</d:href>"
                        "</c:calendar-home-set>",
                    )
                ]
            )
        if parts[:2] != ["dav", "calendars"] or len(parts) < 3:
            return Response(status_code=404)
        user = parts[2]
        if user != who:
            return Response(status_code=403)
        cals = self.user(user)
        if len(parts) == 3 and method == "PROPFIND":
            rows = [(f"/dav/calendars/{user}/", "<d:resourcetype><d:collection/></d:resourcetype>")]
            for cid, cal in cals.items():
                rows.append(
                    (
                        f"/dav/calendars/{user}/{cid}/",
                        "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>"
                        f"<d:displayname>{cal.name}</d:displayname>"
                        f"<a:calendar-color>{cal.color}FF</a:calendar-color>"
                        '<c:supported-calendar-component-set><c:comp name="VEVENT"/>'
                        "</c:supported-calendar-component-set>",
                    )
                )
            return _multistatus(rows)
        if len(parts) == 4 and method == "MKCALENDAR":
            if parts[3] in cals:
                return Response(status_code=405)
            body = ET.fromstring(await request.body())
            name = body.findtext(".//d:displayname", parts[3], NS)
            cals[parts[3]] = FakeCalendar(name, "#c0392b")
            return Response(status_code=201)
        cal = cals.get(parts[3]) if len(parts) > 3 else None
        if cal is None:
            return Response(status_code=404)
        base = f"/dav/calendars/{user}/{parts[3]}/"
        if len(parts) == 4 and method == "PROPFIND":
            return _multistatus([(base, f'<cs:getctag>"{cal.version}"</cs:getctag>')])
        if len(parts) == 4 and method == "REPORT":
            return self._report(base, cal, await request.body())
        if len(parts) != 5:
            return Response(status_code=405)
        name = parts[4]
        current = cal.objects.get(name)
        if method == "GET":
            if current is None:
                return Response(status_code=404)
            return Response(current[1], media_type="text/calendar", headers={"ETag": current[0]})
        if_match = request.headers.get("if-match")
        if method == "PUT":
            if request.headers.get("if-none-match") == "*" and current is not None:
                return Response(status_code=412)
            if if_match and (current is None or current[0] != if_match):
                return Response(status_code=412)
            etag = cal.put(name, (await request.body()).decode())
            return Response(status_code=204 if current else 201, headers={"ETag": etag})
        if method == "DELETE":
            if current is None:
                return Response(status_code=404)
            if if_match and current[0] != if_match:
                return Response(status_code=412)
            cal.remove(name)
            return Response(status_code=204)
        return Response(status_code=405)

    def _report(self, base: str, cal: FakeCalendar, body: bytes) -> Response:
        rng = ET.fromstring(body).find(".//c:time-range", NS)
        start = _parse_utc(rng.get("start")) if rng is not None else None
        end = _parse_utc(rng.get("end")) if rng is not None else None
        rows = []
        for name, (etag, text) in cal.objects.items():
            try:
                outside = start and end and not ics.occurrences(text, start, end, ZoneInfo("UTC"))
            except ValueError:
                outside = False  # a real server returns events Slate's parser cannot read
            if outside and not ics.is_repeating(text):
                continue
            data = text.replace("&", "&amp;").replace("<", "&lt;")
            rows.append(
                (
                    base + name,
                    f"<d:getetag>{etag}</d:getetag><c:calendar-data>{data}</c:calendar-data>",
                )
            )
        return _multistatus(rows)


def _parse_utc(v: str | None) -> datetime | None:
    return datetime.strptime(v, "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC) if v else None


def _multistatus(rows: list[tuple[str, str]]) -> Response:
    body = "".join(
        f"<d:response><d:href>{href}</d:href><d:propstat><d:prop>{props}</d:prop>"
        "<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
        for href, props in rows
    )
    xml = (
        '<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" '
        'xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/" '
        'xmlns:cs="http://calendarserver.org/ns/">'
        f"{body}</d:multistatus>"
    )
    return Response(xml, status_code=207, media_type="application/xml")


def demo_server(today: date | None = None, tz: str = "America/New_York") -> FakeCalendarServer:
    """A Fastmail user with Personal and Work calendars, with events around
    ``today``: meetings, an all-day trip, and a weekly repeat."""
    zone = ZoneInfo(tz)
    today = today or datetime.now(zone).date()
    server = FakeCalendarServer()
    now = datetime.now(UTC)

    def at(days: int, hour: int, minute: int = 0) -> datetime:
        return datetime.combine(today + timedelta(days=days), datetime.min.time(), zone).replace(
            hour=hour, minute=minute
        )

    def event(cal: FakeCalendar, uid: str, title: str, start, end, rrule: str = "") -> None:
        text = ics.new_event(uid, title, start, end, now)
        if rrule:
            text = text.replace("END:VEVENT", f"RRULE:{rrule}\r\nEND:VEVENT")
        cal.put(f"{uid}.ics", text)

    fm = server.user(FASTMAIL_USER, FASTMAIL_PASSWORD)
    personal = fm.setdefault("personal", FakeCalendar("Personal", "#3a7bd5"))
    work = fm.setdefault("work", FakeCalendar("Work", "#8e44ad"))
    event(personal, "dentist", "Dentist", at(0, 8, 30), at(0, 9, 15))
    event(personal, "dinner", "Dinner with Sam", at(1, 19), at(1, 21))
    event(
        personal,
        "trip",
        "Trip to Boston",
        today + timedelta(days=3),
        today + timedelta(days=5),
    )
    event(
        work,
        "standup",
        "Team standup",
        at(-7, 9),
        at(-7, 9, 15),
        "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
    )
    event(work, "review", "Design review", at(0, 13), at(0, 14))
    return server


def main() -> None:
    import argparse

    import uvicorn

    parser = argparse.ArgumentParser(description="Fake CalDAV calendar server")
    parser.add_argument("--port", type=int, default=5232)
    args = parser.parse_args()
    uvicorn.run(demo_server().app(), host="127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
