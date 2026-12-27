"""Other calendars, through the real app against the fake CalDAV and Google server.

The fake (``slate.fakes.calendar``) is a working server, not a mock: these tests
run the same requests Slate sends to Fastmail and Google.
"""

from __future__ import annotations

from datetime import date

import httpx
import pytest
from cryptography.fernet import Fernet

from slate.fakes.calendar import (
    FASTMAIL_PASSWORD,
    FASTMAIL_USER,
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_USER,
    demo_server,
)
from slate.services.calendars import GoogleConfig
from tests.integration.test_api import _client, _container, _sign_in

TODAY = date(2026, 11, 21)  # the tests' clock: Sat 09:00 in New York
FAKE = "http://fake"


@pytest.fixture
def fake():
    return demo_server(today=TODAY)


@pytest.fixture
def client(fake):
    google = GoogleConfig(
        client_id=GOOGLE_CLIENT_ID,
        client_secret=GOOGLE_CLIENT_SECRET,
        authorize_url=f"{FAKE}/o/oauth2/v2/auth",
        token_url=f"{FAKE}/token",
        caldav_url=f"{FAKE}/caldav/v2/",
    )
    container = _container(
        model_key_secret=Fernet.generate_key().decode(),
        calendar_transport=httpx.ASGITransport(app=fake.app()),
        google=google,
    )
    with _client(container) as c:
        _sign_in(c)
        c.patch("/api/settings", json={"timezone": "America/New_York"})
        yield c


def _fastmail(c, password: str = FASTMAIL_PASSWORD):
    return c.post(
        "/api/calendar/accounts",
        json={"base_url": f"{FAKE}/dav/", "username": FASTMAIL_USER, "password": password},
    )


def _events(c, start: str = "2026-11-21", end: str = "2026-11-27") -> dict:
    r = c.get(f"/api/calendar/events?start={start}&end={end}")
    assert r.status_code == 200
    return r.json()


def _push(c) -> None:
    c.portal.call(c.app.state.calendar_pusher.push_all)


def test_fastmail_connects_with_an_app_password_and_shows_its_events(client):
    assert _fastmail(client, "wrong").status_code == 422
    r = _fastmail(client)
    assert r.status_code == 201
    account = r.json()
    assert [c["name"] for c in account["calendars"]] == ["Personal", "Work"]
    assert account["hint"] == FASTMAIL_PASSWORD[-4:] and "password" not in account

    events = _events(client)["events"]
    today = {(e["title"], e["start"], e["minutes"]) for e in events if e["date"] == "2026-11-21"}
    assert today == {("Dentist", "08:30:00", 45), ("Design review", "13:00:00", 60)}
    # The weekly standup repeats on weekdays: Mon Nov 23 through Fri Nov 27.
    standups = [e["date"] for e in events if e["title"] == "Team standup"]
    assert standups == ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"]
    assert all(e["repeating"] for e in events if e["title"] == "Team standup")
    # A two-day all-day trip shows on each of its days.
    trip = [(e["date"], e["all_day"]) for e in events if e["title"] == "Trip to Boston"]
    assert trip == [("2026-11-24", True), ("2026-11-25", True)]

    # Hiding a calendar drops its events.
    work = account["calendars"][1]["url"]
    client.patch(f"/api/calendar/accounts/{account['id']}", json={"shown": {work: False}})
    titles = {e["title"] for e in _events(client)["events"]}
    assert "Design review" not in titles and "Dentist" in titles


def test_editing_an_event_keeps_its_other_lines_and_refuses_a_stale_copy(client, fake):
    account = _fastmail(client).json()
    dentist = next(e for e in _events(client)["events"] if e["title"] == "Dentist")
    personal = fake.calendars[FASTMAIL_USER]["personal"]
    etag, text = personal.objects["dentist.ics"]
    personal.objects["dentist.ics"] = (
        etag,
        text.replace("END:VEVENT", "LOCATION:Main St\r\nEND:VEVENT"),
    )
    move = {
        "account_id": account["id"],
        "calendar_url": dentist["calendar_url"],
        "href": dentist["href"],
        "etag": etag,
        "title": "Dentist (moved)",
        "date": "2026-11-23",
        "start": "10:00",
        "minutes": 30,
    }
    assert client.post("/api/calendar/events", json=move).status_code == 204
    moved = next(e for e in _events(client)["events"] if e["uid"] == "dentist")
    assert (moved["title"], moved["date"], moved["start"], moved["minutes"]) == (
        "Dentist (moved)",
        "2026-11-23",
        "10:00:00",
        30,
    )
    assert "LOCATION:Main St" in personal.objects["dentist.ics"][1]
    # The same edit again carries the old ETag: someone changed it since.
    assert client.post("/api/calendar/events", json=move).status_code == 409

    standup = next(e for e in _events(client)["events"] if e["title"] == "Team standup")
    repeat = {**move, "calendar_url": standup["calendar_url"], "href": standup["href"]}
    assert client.post("/api/calendar/events", json={**repeat, "etag": None}).status_code == 422

    ref = {"account_id": account["id"], "href": moved["href"], "etag": moved["etag"]}
    assert client.post("/api/calendar/events/delete", json=ref).status_code == 204
    assert "dentist.ics" not in personal.objects


def test_slate_blocks_are_kept_in_the_chosen_calendar(client, fake):
    account = _fastmail(client).json()
    personal = account["calendars"][0]["url"]
    block = client.post(
        "/api/tasks",
        json={
            "title": "Deep work",
            "due_date": "2026-11-23",
            "due_time": "10:00",
            "duration_minutes": 90,
        },
    ).json()
    # No time or no duration: not a block, so not pushed.
    client.post("/api/tasks", json={"title": "Anytime", "due_date": "2026-11-23"})
    _push(client)
    cal = fake.calendars[FASTMAIL_USER]["personal"]
    assert not any(n.startswith("slate-") for n in cal.objects), (
        "nothing until a calendar is chosen"
    )

    r = client.patch(
        f"/api/calendar/accounts/{account['id']}", json={"write_calendar_url": personal}
    )
    assert r.json()["write_calendar_url"] == personal
    _push(client)
    name = f"slate-{block['id']}.ics"
    assert [n for n in cal.objects if n.startswith("slate-")] == [name]
    assert "DTSTART:20261123T150000Z" in cal.objects[name][1]
    # Slate's own events do not show twice on Slate's calendar.
    assert "Deep work" not in {e["title"] for e in _events(client)["events"]}

    requests = fake.requests
    _push(client)
    assert fake.requests == requests + 1, "an unchanged block is read, not written again"

    client.patch(f"/api/tasks/{block['id']}", json={"due_time": "11:00", "title": "Deep work 2"})
    _push(client)
    assert "DTSTART:20261123T160000Z" in cal.objects[name][1]
    assert "SUMMARY:Deep work 2" in cal.objects[name][1]

    client.post(f"/api/tasks/{block['id']}/complete")
    _push(client)
    assert name not in cal.objects


def _connect_google(c, fake) -> str:
    """Start Google sign-in, let the fake approve it, and finish; returns where it lands."""
    r = c.get("/api/calendar/google/start", follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"].startswith(f"{FAKE}/o/oauth2/v2/auth")
    back = c.portal.call(_follow, fake, r.headers["location"])
    done = c.get(back.removeprefix("http://testserver"), follow_redirects=False)
    return done.headers["location"]


async def _follow(fake, url: str) -> str:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=fake.app())) as http:
        return (await http.get(url)).headers["location"]


def test_google_connects_over_oauth_and_reads_its_calendar(client, fake):
    assert _connect_google(client, fake) == "/settings/calendars?connected=google"
    [account] = client.get("/api/calendar/accounts").json()["accounts"]
    assert (account["provider"], account["username"]) == ("google", GOOGLE_USER)
    assert [c["name"] for c in account["calendars"]] == [GOOGLE_USER]
    events = _events(client, "2026-11-21", "2026-11-24")["events"]
    assert [(e["title"], e["date"]) for e in events] == [("Climbing gym", "2026-11-23")]

    # Signing in again updates the same account instead of adding another.
    _connect_google(client, fake)
    assert len(client.get("/api/calendar/accounts").json()["accounts"]) == 1
    # A forged state is refused.
    bad = client.get("/api/calendar/google/callback?code=x&state=forged", follow_redirects=False)
    assert "error=" in bad.headers["location"]


def test_one_account_that_fails_does_not_hide_the_others(client, fake):
    _fastmail(client)
    _connect_google(client, fake)
    fake.passwords[FASTMAIL_USER] = "rotated"
    body = _events(client, "2026-11-23", "2026-11-23")
    assert [e["title"] for e in body["events"]] == ["Climbing gym"]
    assert len(body["errors"]) == 1 and "app password" in body["errors"][0]["message"]
