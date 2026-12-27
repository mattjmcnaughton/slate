"""A fake calendar server for development and tests: CalDAV like Fastmail, and Google.

Not a mock: a small working server that keeps calendars in memory and speaks the
same subset of CalDAV and OAuth that Slate uses, so the sync code runs against it
unchanged and can be pointed at the real services later.

- **CalDAV (Fastmail)**: HTTP Basic with a username and app password. Discovery
  starts at ``/dav/`` (current-user-principal -> calendar-home-set -> calendars).
- **Google**: ``/o/oauth2/v2/auth`` approves at once and redirects back with a
  code; ``/token`` trades it, or a refresh token, for a Bearer access token. The
  CalDAV principal is ``/caldav/v2/<email>/user``, as on Google.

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
import json
import secrets
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any
from urllib.parse import urlencode
from xml.etree import ElementTree as ET
from zoneinfo import ZoneInfo

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, RedirectResponse, Response
from starlette.routing import Route

from slate.services import ics
from slate.services.caldav import NS

FASTMAIL_USER = "matt@fastmail.test"
FASTMAIL_PASSWORD = "fake-app-password"
GOOGLE_USER = "matt@gmail.test"
GOOGLE_CLIENT_ID = "fake-google-client"
GOOGLE_CLIENT_SECRET = "fake-google-secret"


@dataclass
class FakeCalendar:
    name: str
    color: str
    objects: dict[str, tuple[str, str]] = field(default_factory=dict)  # name -> (etag, ics)

    def put(self, name: str, text: str) -> str:
        etag = '"' + hashlib.sha1(text.encode()).hexdigest()[:16] + '"'
        self.objects[name] = (etag, text)
        return etag


@dataclass
class FakeCalendarServer:
    """State of the fake: users, calendars, and OAuth grants."""

    passwords: dict[str, str] = field(default_factory=dict)
    calendars: dict[str, dict[str, FakeCalendar]] = field(default_factory=dict)  # user -> id
    codes: dict[str, str] = field(default_factory=dict)  # auth code -> email
    refresh_tokens: dict[str, str] = field(default_factory=dict)
    access_tokens: dict[str, str] = field(default_factory=dict)
    requests: int = 0  # every request served, for tests that count calls

    def user(self, email: str, password: str | None = None) -> dict[str, FakeCalendar]:
        if password is not None:
            self.passwords[email] = password
        return self.calendars.setdefault(email, {})

    def app(self) -> Starlette:
        methods = ["GET", "PUT", "DELETE", "PROPFIND", "REPORT", "OPTIONS"]
        return Starlette(
            routes=[
                Route("/o/oauth2/v2/auth", self.authorize),
                Route("/token", self.token, methods=["POST"]),
                Route("/.well-known/caldav", lambda r: RedirectResponse("/dav/", 301)),
                Route("/{path:path}", self.dav, methods=methods),
            ]
        )

    # --- Google OAuth ---------------------------------------------------------------

    async def authorize(self, request: Request) -> Response:
        q = request.query_params
        if q.get("client_id") != GOOGLE_CLIENT_ID:
            return Response("unknown client", 400)
        email = q.get("login_hint") or GOOGLE_USER
        self.user(email)
        code = secrets.token_urlsafe(12)
        self.codes[code] = email
        sep = "&" if "?" in q["redirect_uri"] else "?"
        query = urlencode({"code": code, "state": q.get("state", "")})
        return RedirectResponse(f"{q['redirect_uri']}{sep}{query}", 302)

    def _grant(self, email: str, refresh: str | None = None) -> dict[str, Any]:
        access = "ya29.fake-" + secrets.token_urlsafe(12)
        self.access_tokens[access] = email
        out: dict[str, Any] = {"access_token": access, "expires_in": 3600, "token_type": "Bearer"}
        if refresh is None:
            refresh = "1//fake-" + secrets.token_urlsafe(12)
            self.refresh_tokens[refresh] = email
            out["refresh_token"] = refresh
            claims = json.dumps({"email": email, "email_verified": True}).encode()
            body = base64.urlsafe_b64encode(claims).decode().rstrip("=")
            out["id_token"] = f"e30.{body}.fake"
        return out

    async def token(self, request: Request) -> Response:
        form = await request.form()
        if (form.get("client_id"), form.get("client_secret")) != (
            GOOGLE_CLIENT_ID,
            GOOGLE_CLIENT_SECRET,
        ):
            return JSONResponse({"error": "invalid_client"}, 401)
        if form.get("grant_type") == "authorization_code":
            email = self.codes.pop(str(form.get("code")), None)
            return JSONResponse(self._grant(email)) if email else _bad_grant()
        if form.get("grant_type") == "refresh_token":
            refresh = str(form.get("refresh_token"))
            email = self.refresh_tokens.get(refresh)
            return JSONResponse(self._grant(email, refresh)) if email else _bad_grant()
        return _bad_grant()

    # --- CalDAV -----------------------------------------------------------------------

    def _who(self, request: Request) -> str | None:
        header = request.headers.get("authorization", "")
        if header.startswith("Bearer "):
            return self.access_tokens.get(header[7:])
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
        principal = (parts[:2] == ["dav", "principals"] and len(parts) == 3) or (
            parts[:2] == ["caldav", "v2"] and parts[3:] == ["user"]
        )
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
        cal = cals.get(parts[3]) if len(parts) > 3 else None
        if cal is None:
            return Response(status_code=404)
        base = f"/dav/calendars/{user}/{parts[3]}/"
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
            del cal.objects[name]
            return Response(status_code=204)
        return Response(status_code=405)

    def _report(self, base: str, cal: FakeCalendar, body: bytes) -> Response:
        rng = ET.fromstring(body).find(".//c:time-range", NS)
        start = _parse_utc(rng.get("start")) if rng is not None else None
        end = _parse_utc(rng.get("end")) if rng is not None else None
        rows = []
        for name, (etag, text) in cal.objects.items():
            outside = start and end and not ics.occurrences(text, start, end, ZoneInfo("UTC"))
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


def _bad_grant() -> Response:
    return JSONResponse({"error": "invalid_grant"}, 400)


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
        'xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/">'
        f"{body}</d:multistatus>"
    )
    return Response(xml, status_code=207, media_type="application/xml")


def demo_server(today: date | None = None, tz: str = "America/New_York") -> FakeCalendarServer:
    """A Fastmail user with Personal and Work calendars and a Google user, with
    events around ``today``: meetings, an all-day trip, and a weekly repeat."""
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
    g = server.user(GOOGLE_USER)
    primary = g.setdefault(GOOGLE_USER, FakeCalendar(GOOGLE_USER, "#0b8043"))
    event(primary, "gym", "Climbing gym", at(2, 18), at(2, 19, 30))
    return server


def main() -> None:
    import argparse

    import uvicorn

    parser = argparse.ArgumentParser(description="Fake CalDAV and Google calendar server")
    parser.add_argument("--port", type=int, default=5232)
    args = parser.parse_args()
    uvicorn.run(demo_server().app(), host="127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
