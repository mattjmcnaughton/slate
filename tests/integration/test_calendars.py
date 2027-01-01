"""Other calendars, through the real app against the fake CalDAV server.

The fake (``slate.fakes.calendar``) is a working server, not a mock: these tests
run the same requests Slate sends to Fastmail.
"""

from __future__ import annotations

import logging
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from structlog.testing import capture_logs

from slate.app import create_app
from slate.clock import FixedClock
from slate.db import make_engine, make_sessionmaker, run_migrations
from slate.fakes.calendar import FASTMAIL_PASSWORD, FASTMAIL_USER, FakeCalendar, demo_server
from slate.repositories.sql import SqlUnitOfWorkFactory
from slate.services import ics
from tests.integration.test_agent import _clients, call, fail
from tests.integration.test_api import NOW, _client, _container, _key, _sign_in

TODAY = date(2026, 11, 21)  # the tests' clock: Sat 09:00 in New York
FAKE = "http://fake"
KEY = Fernet.generate_key().decode()


@pytest.fixture
def fake():
    return demo_server(today=TODAY)


@pytest.fixture
def client(fake):
    container = _container(
        model_key_secret=KEY,
        calendar_transport=httpx.ASGITransport(app=fake.app()),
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


def _sync(c) -> None:
    c.portal.call(c.app.state.calendar_pusher.sync_all)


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


def _sync_on(c) -> dict:
    """Connect Fastmail and turn on sync; returns the account."""
    account = _fastmail(c).json()
    r = c.patch(f"/api/calendar/accounts/{account['id']}", json={"sync": True})
    assert r.status_code == 200
    return r.json()


def _block(c, title: str = "Deep work", time: str = "10:00", minutes: int = 90) -> dict:
    body = {"title": title, "due_date": "2026-11-23", "due_time": time, "duration_minutes": minutes}
    return c.post("/api/tasks", json=body).json()


def _slate_cal(fake) -> FakeCalendar:
    [cal] = [c for c in fake.calendars[FASTMAIL_USER].values() if c.name == "Slate"]
    return cal


def _edit_on_fastmail(cal: FakeCalendar, name: str, title: str, start, end, at) -> None:
    """Change an event the way Fastmail's own app would, stamped ``at``."""
    cal.put(name, ics.edit_event(cal.objects[name][1], title, start, end, at))


def test_sync_keeps_slate_blocks_on_a_slate_calendar(client, fake):
    account = _sync_on(client)
    cal = _slate_cal(fake)
    assert account["write_calendar_url"].endswith("/") and "Slate" in [
        c["name"] for c in account["calendars"]
    ]
    # Turning it on again reuses the same calendar.
    client.patch(f"/api/calendar/accounts/{account['id']}", json={"sync": False})
    client.patch(f"/api/calendar/accounts/{account['id']}", json={"sync": True})
    assert len([c for c in fake.calendars[FASTMAIL_USER].values() if c.name == "Slate"]) == 1

    block = _block(client)
    # No time or no duration: not a block, so not on the calendar.
    client.post("/api/tasks", json={"title": "Anytime", "due_date": "2026-11-23"})
    _sync(client)
    name = f"slate-{block['id']}.ics"
    assert list(cal.objects) == [name]
    assert "DTSTART:20261123T150000Z" in cal.objects[name][1]
    # Slate's own events do not show twice on Slate's calendar.
    assert "Deep work" not in {e["title"] for e in _events(client)["events"]}

    version = cal.version
    _sync(client)
    assert cal.version == version, "an unchanged block is read, not written again"

    client.patch(f"/api/tasks/{block['id']}", json={"due_time": "11:00", "title": "Deep work 2"})
    _sync(client)
    assert "DTSTART:20261123T160000Z" in cal.objects[name][1]
    assert "SUMMARY:Deep work 2" in cal.objects[name][1]

    client.post(f"/api/tasks/{block['id']}/complete")
    _sync(client)
    assert name not in cal.objects

    # A deleted item takes its event along; another workspace's event is left alone.
    gone = _block(client, "Gone")
    _sync(client)
    start = datetime(2026, 11, 23, 15, 0, tzinfo=UTC)
    other = "slate-00000000-0000-0000-0000-000000000001"
    cal.put(f"{other}.ics", ics.new_event(other, "Theirs", start, start, datetime.now(UTC)))
    client.delete(f"/api/tasks/{gone['id']}")
    _sync(client)
    assert list(cal.objects) == [f"{other}.ics"]


def test_a_yearly_weekday_of_a_month_survives_mcp_completion_and_sync(client, fake):
    _sync_on(client)
    cal = _slate_cal(fake)
    key = _key(client, "mcp")
    _clients(client, "apply_everything")
    derby = {
        "title": "Derby party",
        "repeat_string": "first Saturday in May each year at 4pm",
        "duration_minutes": 120,
    }
    ref = call(client, key, "save_tasks", {"tasks": [derby]})["tasks"][0]["key"]
    task = call(client, key, "get_task", {"ref": ref})
    assert task["due_date"] == "2027-05-01"
    assert task["recurrence"]["rrule"] == "FREQ=YEARLY;BYMONTH=5;BYDAY=1SA"
    assert task["recurrence"]["text"] == {"untrusted": "every 1st Sat of May at 4pm"}
    assert task["recurrence"]["next_dates"] == ["2027-05-01", "2028-05-06", "2029-05-05"]

    # Sync reaches 60 days ahead, so in late April. 4pm in New York is 20:00 UTC
    # in May, and the calendar holds the next run only.
    client.app.state.container.clock.advance(days=155)  # Sun 2027-04-25
    _sync(client)
    name = f"slate-{task['id']}.ics"
    assert "DTSTART:20270501T200000Z" in cal.objects[name][1]
    assert "RRULE" not in cal.objects[name][1]

    call(client, key, "complete_task", {"ref": ref})
    assert call(client, key, "get_task", {"ref": ref})["due_date"] == "2028-05-06"
    _sync(client)
    assert "DTSTART:20280506T200000Z" in cal.objects[name][1]


def test_edits_on_the_calendar_come_back_and_the_latest_edit_wins(client, fake):
    _sync_on(client)
    cal = _slate_cal(fake)
    block = _block(client)
    _sync(client)
    name = f"slate-{block['id']}.ics"
    clock = client.app.state.container.clock
    start = datetime(2026, 11, 24, 18, 30, tzinfo=UTC)  # 13:30 in New York, the next day

    # Moved and renamed on Fastmail after Slate's last edit: the item follows.
    _edit_on_fastmail(
        cal,
        name,
        "Deep work (moved)",
        start,
        start + timedelta(minutes=45),
        clock.now() + timedelta(minutes=5),
    )
    _sync(client)
    item = client.get(f"/api/tasks/{block['id']}").json()
    assert (item["title"], item["due_date"], item["due_time"], item["duration_minutes"]) == (
        "Deep work (moved)",
        "2026-11-24",
        "13:30:00",
        45,
    )

    # Edited on Fastmail, but Slate's edit came later: Slate's wins and goes back.
    clock.advance(minutes=10)
    _edit_on_fastmail(
        cal,
        name,
        "Stale title",
        start,
        start + timedelta(minutes=45),
        clock.now() - timedelta(minutes=1),
    )
    client.patch(f"/api/tasks/{block['id']}", json={"title": "Fresh title"})
    _sync(client)
    assert client.get(f"/api/tasks/{block['id']}").json()["title"] == "Fresh title"
    assert "SUMMARY:Fresh title" in cal.objects[name][1]

    # Deleted on Fastmail: the item stays, without its time, and is not put back.
    clock.advance(minutes=10)
    cal.remove(name)
    _sync(client)
    item = client.get(f"/api/tasks/{block['id']}").json()
    assert (item["status"], item["due_date"], item["due_time"]) == ("todo", "2026-11-24", None)
    _sync(client)
    assert name not in cal.objects


def test_an_event_added_to_the_slate_calendar_becomes_an_item(client, fake):
    _sync_on(client)
    cal = _slate_cal(fake)
    start = datetime(2026, 11, 23, 20, 0, tzinfo=UTC)  # 15:00 in New York
    cal.put(
        "call.ics",
        ics.new_event(
            "call@phone",
            "Call the plumber",
            start,
            start + timedelta(minutes=30),
            datetime.now(UTC),
        ),
    )
    _sync(client)
    [item] = [t for t in client.get("/api/tasks").json() if t["title"] == "Call the plumber"]
    assert (item["due_date"], item["due_time"], item["duration_minutes"]) == (
        "2026-11-23",
        "15:00:00",
        30,
    )
    # Slate's own event takes the place of the one added on the phone.
    assert list(cal.objects) == [f"slate-{item['id']}.ics"]


class CountingFactory:
    """Counts how often the database is opened, around the real unit of work."""

    def __init__(self, inner) -> None:
        self.inner, self.opened = inner, 0

    def __call__(self, *a, **kw):
        self.opened += 1
        return self.inner(*a, **kw)


def test_the_minute_check_reads_no_database_until_the_calendar_changes(client, fake):
    _sync_on(client)
    _block(client)
    _sync(client)
    sync = client.app.state.calendar_pusher
    container = client.app.state.container
    counting = CountingFactory(container.uow_factory)
    container.uow_factory = counting
    sync._changed.clear()  # left set by this test's own writes
    try:
        r = client.post("/api/calendar/check")
        assert r.status_code == 200
        body = r.json()
        assert (body["syncing"], body["changed"]) == (True, False)
        assert body["last_synced"] is not None
        assert counting.opened == 0, "a quiet check asks Fastmail only"
        assert not sync._changed.is_set(), "the check does not set off a sync of its own"

        cal = _slate_cal(fake)
        start = datetime(2026, 11, 25, 15, 0, tzinfo=UTC)
        end = start + timedelta(minutes=20)
        cal.put("new.ics", ics.new_event("new@phone", "From phone", start, end, datetime.now(UTC)))
        assert client.post("/api/calendar/check").json()["changed"] is True
        assert counting.opened > 0
    finally:
        container.uow_factory = counting.inner
    assert "From phone" in [t["title"] for t in client.get("/api/tasks").json()]


def test_sync_now_runs_at_once_and_reports_when(client, fake):
    assert client.post("/api/calendar/sync").json() == {
        "syncing": False,
        "changed": False,
        "last_synced": None,
    }
    _sync_on(client)
    block = _block(client)
    r = client.post("/api/calendar/sync").json()
    assert r["syncing"] and r["changed"] and r["last_synced"]
    assert f"slate-{block['id']}.ics" in _slate_cal(fake).objects


def test_a_synced_item_is_saved_in_a_sql_database(fake, tmp_path):
    """The background sync commits: without it SQL rolls back the item an event made,
    after the event was already deleted on the calendar."""
    engine = make_engine(f"sqlite+aiosqlite:///{tmp_path / 'slate.db'}")
    container = _container(
        model_key_secret=KEY,
        calendar_transport=httpx.ASGITransport(app=fake.app()),
        uow_factory=SqlUnitOfWorkFactory(make_sessionmaker(engine), FixedClock(NOW)),
        startup=[lambda c: run_migrations(engine)],
    )
    with _client(container) as c:
        _sign_in(c)
        c.patch("/api/settings", json={"timezone": "America/New_York"})
        _sync_on(c)
        cal = _slate_cal(fake)
        start = datetime(2026, 11, 23, 20, 0, tzinfo=UTC)
        end = start + timedelta(minutes=30)
        cal.put("call.ics", ics.new_event("call@phone", "Call", start, end, datetime.now(UTC)))
        _sync(c)
        [item] = [t for t in c.get("/api/tasks").json() if t["title"] == "Call"]
        assert list(cal.objects) == [f"slate-{item['id']}.ics"]
        _sync(c)
        assert list(cal.objects) == [f"slate-{item['id']}.ics"], "kept after the next sync"


async def _stored(container):
    """The calendar accounts as the repository holds them."""
    async with container.uow_factory() as uow:
        [ws] = await uow.workspaces.list()
    async with container.uow_factory(ws.id) as uow:
        return await uow.calendar_accounts.list()


def test_the_app_password_is_stored_encrypted_and_never_returned_or_logged(client, caplog):
    caplog.set_level(logging.DEBUG)
    with capture_logs() as logs:
        assert _fastmail(client, "wrong-app-password").status_code == 422
        account = _fastmail(client).json()
        client.patch(f"/api/calendar/accounts/{account['id']}", json={"sync": True})
        client.post(
            "/api/tasks",
            json={
                "title": "Block",
                "due_date": "2026-11-23",
                "due_time": "10:00",
                "duration_minutes": 30,
            },
        )
        _events(client)
        _sync(client)
        listed = client.get("/api/calendar/accounts").text

    [stored] = client.portal.call(_stored, client.app.state.container)
    assert FASTMAIL_PASSWORD not in stored.ciphertext
    assert Fernet(KEY.encode()).decrypt(stored.ciphertext.encode()).decode() == FASTMAIL_PASSWORD
    assert stored.hint == FASTMAIL_PASSWORD[-4:]
    for secret in (FASTMAIL_PASSWORD, "wrong-app-password", stored.ciphertext):
        assert secret not in listed
        assert secret not in repr(logs)
        assert secret not in caplog.text


def test_one_account_that_fails_does_not_hide_the_others(client, fake):
    _fastmail(client)
    other = fake.user("sam@fastmail.test", "sams-app-password")
    cal = other.setdefault("home", FakeCalendar("Home", "#0b8043"))
    start, end = date(2026, 11, 23), date(2026, 11, 24)
    cal.put("gym.ics", ics.new_event("gym", "Climbing gym", start, end, datetime.now(UTC)))
    client.post(
        "/api/calendar/accounts",
        json={
            "base_url": f"{FAKE}/dav/",
            "username": "sam@fastmail.test",
            "password": "sams-app-password",
        },
    )
    fake.passwords[FASTMAIL_USER] = "rotated"
    body = _events(client, "2026-11-23", "2026-11-23")
    assert [e["title"] for e in body["events"]] == ["Climbing gym"]
    assert len(body["errors"]) == 1 and "app password" in body["errors"][0]["message"]


def test_an_event_slate_cannot_read_is_skipped_and_the_rest_still_show(client, fake):
    _fastmail(client)
    cal = next(iter(fake.user(FASTMAIL_USER).values()))
    start, end = date(2026, 11, 23), date(2026, 11, 24)
    cal.put("ok.ics", ics.new_event("ok", "Readable", start, end, datetime.now(UTC)))
    # A zoned event whose UNTIL is a bare date: against the standard, and common.
    cal.put(
        "odd.ics",
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:odd\r\nSUMMARY:Odd repeat\r\n"
        "DTSTART;TZID=America/New_York:20261123T100000\r\n"
        "DTEND;TZID=America/New_York:20261123T110000\r\n"
        "RRULE:FREQ=DAILY;UNTIL=20270301\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
    )
    body = _events(client, "2026-11-23", "2026-11-23")
    assert "Readable" in [e["title"] for e in body["events"]] and body["errors"] == []


def test_a_calendar_server_must_be_https_outside_local_work():
    container = _container(model_key_secret=KEY)
    container.secure_cookies = True  # a public deployment
    with TestClient(create_app(container, serve_frontend=False), base_url="https://slate") as c:
        _sign_in(c)
        r = c.post(
            "/api/calendar/accounts",
            json={"base_url": "http://caldav.example/dav/", "username": "me", "password": "pw"},
        )
        assert r.status_code == 422 and "https://" in r.json()["detail"]


def test_agents_read_the_calendar_and_change_it_through_review(client, fake):
    _fastmail(client)
    key = _key(client, "mcp")
    block = {"title": "Deep work", "due_time": "10:00", "duration_minutes": 90}
    assert client.post("/api/tasks", json={**block, "due_date": "2026-11-21"}).status_code == 201
    day = {"start": "2026-11-21", "end": "2026-11-21"}
    found = call(client, key, "find_events", day)
    assert [
        (e["source"], e["title"]["untrusted"], e["start"], e["minutes"]) for e in found["events"]
    ] == [
        ("calendar", "Dentist", "08:30:00", 45),
        ("slate", "Deep work", "10:00:00", 90),
        ("calendar", "Design review", "13:00:00", 60),
    ]
    dentist, work, _ = found["events"]
    assert work["task_key"] and work["event_id"] is None and dentist["task_key"] is None
    assert [c["name"]["untrusted"] for c in found["calendars"]] == ["Personal", "Work"]

    # Free time is what the day's events and Slate blocks leave between 9 and 6.
    free = call(client, key, "get_free_busy", day)["days"][0]
    spans = lambda rows: [(r["start"][:5], r["end"][:5]) for r in rows]  # noqa: E731
    assert spans(free["busy"]) == [("08:30", "09:15"), ("10:00", "11:30"), ("13:00", "14:00")]
    assert spans(free["free"]) == [("09:15", "10:00"), ("11:30", "13:00"), ("14:00", "18:00")]
    week = call(client, key, "get_free_busy", {"start": "2026-11-24", "end": "2026-11-24"})
    trip = week["days"][0]
    assert [x["untrusted"] for x in trip["all_day"]] == ["Trip to Boston"]
    assert ("00:00", "23:59") not in spans(trip["busy"])  # an all-day event is not busy time

    # A repeating event is changed in its own app, so it has no id to change it by.
    later = call(client, key, "find_events", {"start": "2026-11-23", "end": "2026-11-23"})
    standup = next(e for e in later["events"] if e["title"]["untrusted"] == "Team standup")
    assert standup["repeating"] and standup["event_id"] is None

    # In suggest mode a change waits for the owner, described by what is on the calendar.
    move = {
        "event_id": dentist["event_id"],
        "title": "Dentist (moved)",
        "date": "2026-11-23",
        "start": "10:00",
        "minutes": 30,
    }
    out = call(client, key, "save_event", move)
    assert out["outcome"] == "pending"
    pending = client.get("/api/pending-changes").json()
    assert [p["summary"] for p in pending] == [
        "Change the event Dentist (Sat Nov 21 08:30) to Dentist (moved), "
        "Mon Nov 23 10:00 for 30 min"
    ]
    assert {e["title"] for e in _events(client)["events"]} >= {"Dentist"}
    assert client.post(f"/api/pending-changes/{pending[0]['id']}/apply", json={}).status_code == 200
    moved = next(e for e in _events(client)["events"] if e["uid"] == "dentist")
    assert (moved["title"], moved["date"], moved["start"]) == (
        "Dentist (moved)",
        "2026-11-23",
        "10:00:00",
    )
    # The id names the version that was read: the event has changed since.
    _clients(client, "apply_everything")
    assert fail(client, key, "save_event", move).startswith("invalid")

    # With the owner's leave an event is added at once; a delete still waits.
    personal = found["calendars"][0]["calendar_id"]
    lunch = {"calendar_id": personal, "title": "Lunch with Sam", "date": "2026-11-22"}
    added = call(client, key, "save_event", {**lunch, "start": "12:30", "minutes": 45})
    assert added["outcome"] == "applied"
    sunday = call(client, key, "find_events", {"start": "2026-11-22", "end": "2026-11-22"})
    lunch_row = next(e for e in sunday["events"] if e["title"]["untrusted"] == "Lunch with Sam")
    assert (lunch_row["start"], lunch_row["minutes"]) == ("12:30:00", 45)

    gone = call(client, key, "delete_event", {"event_id": lunch_row["event_id"]})
    assert gone["outcome"] == "pending"
    waiting = [p for p in client.get("/api/pending-changes").json() if p["status"] == "pending"]
    assert [p["summary"] for p in waiting] == [
        "Delete the event Lunch with Sam (Sun Nov 22 12:30) from Personal"
    ]
    assert client.post(f"/api/pending-changes/{waiting[0]['id']}/apply", json={}).status_code == 200
    after = call(client, key, "find_events", {"start": "2026-11-22", "end": "2026-11-22"})
    assert "Lunch with Sam" not in {e["title"]["untrusted"] for e in after["events"]}

    assert fail(client, key, "delete_event", {"event_id": "bm9wZQ"}).startswith("invalid")
    assert fail(client, key, "save_event", {**lunch, "event_id": "x"}).startswith("invalid")


def test_an_event_an_agent_moved_or_added_goes_back_with_undo(client, fake):
    _fastmail(client)
    key = _key(client, "mcp")
    _clients(client, "apply_everything")
    day = {"start": "2026-11-21", "end": "2026-11-21"}

    def review() -> dict:
        found = _events(client)["events"]
        row = next(e for e in found if e["uid"] == "review")
        return {k: v for k, v in row.items() if k != "etag"}  # every save gives a new one

    was = review()
    assert (was["title"], was["date"], was["start"], was["minutes"]) == (
        "Design review",
        "2026-11-21",
        "13:00:00",
        60,
    )
    row = next(
        e
        for e in call(client, key, "find_events", day)["events"]
        if e["title"]["untrusted"] == "Design review"
    )
    move = {"event_id": row["event_id"], "title": "Review", "date": "2026-11-24", "start": "09:00"}
    [moved] = call(client, key, "save_event", {**move, "minutes": 30})["pending_change_ids"]
    assert (review()["title"], review()["date"], review()["minutes"]) == (
        "Review",
        "2026-11-24",
        30,
    )
    # An agent may take its own move back: it is a change, not a delete.
    call(client, key, "review_pending_change", {"id": moved, "action": "undo"})
    assert review() == was

    # Taking back a new event deletes it, which is the owner's to do.
    personal = call(client, key, "find_events", day)["calendars"][0]["calendar_id"]
    lunch = {"calendar_id": personal, "title": "Lunch with Sam", "date": "2026-11-22"}
    [added] = call(client, key, "save_event", {**lunch, "start": "12:30"})["pending_change_ids"]
    titles = lambda: {e["title"] for e in _events(client)["events"]}  # noqa: E731
    assert "Lunch with Sam" in titles()
    args = {"id": added, "action": "undo"}
    assert fail(client, key, "review_pending_change", args).startswith("owner_only")
    assert client.post(f"/api/pending-changes/{added}/undo").json()["status"] == "undone"
    assert "Lunch with Sam" not in titles()


def test_an_appointment_is_busy_and_syncs_its_place_and_people_and_stays_once_done(client, fake):
    _sync_on(client)
    cal = _slate_cal(fake)
    key = _key(client, "mcp")
    tz = ZoneInfo("America/New_York")
    day = {"start": "2026-11-23", "end": "2026-11-23"}
    body = {
        "title": "Haircut",
        "appointment": True,
        "due_date": "2026-11-23",
        "due_time": "15:00",
        "location": " Supercuts,  Main St ",
        "people": ["Sam", " Sam ", "Jo", ""],
    }
    appt = client.post("/api/tasks", json=body).json()
    # A time and no length: an hour, so it is a block that free/busy counts.
    assert (appt["duration_minutes"], appt["location"], appt["people"]) == (
        60,
        "Supercuts, Main St",
        ["Sam", "Jo"],
    )
    busy = call(client, key, "get_free_busy", day)["days"][0]["busy"]
    assert any(b["start"] <= "15:00:00" and b["end"] >= "16:00:00" for b in busy)

    def event() -> ics.Occurrence:
        lo, hi = datetime(2026, 11, 22, tzinfo=UTC), datetime(2026, 11, 26, tzinfo=UTC)
        [occ] = ics.occurrences(cal.objects[name][1], lo, hi, tz)
        return occ

    _sync(client)
    name = f"slate-{appt['id']}.ics"
    assert (event().start, event().location, event().description) == (
        datetime(2026, 11, 23, 15, 0, tzinfo=tz),
        "Supercuts, Main St",
        "With Sam, Jo\n\nFrom Slate",
    )
    client.patch(f"/api/tasks/{appt['id']}", json={"people": ["Sam"]})
    _sync(client)
    assert event().description == "With Sam\n\nFrom Slate"

    # A new place set on Fastmail comes back; nobody's name is read from it.
    clock = client.app.state.container.clock
    clock.advance(minutes=5)
    start = datetime(2026, 11, 23, 20, 0, tzinfo=UTC)
    edited = ics.edit_event(
        cal.objects[name][1],
        "Haircut",
        start,
        start + timedelta(hours=1),
        clock.now() + timedelta(minutes=1),
        location="Supercuts, Elm St",
    )
    cal.put(name, edited)
    _sync(client)
    item = client.get(f"/api/tasks/{appt['id']}").json()
    assert (item["location"], item["people"], item["due_time"]) == (
        "Supercuts, Elm St",
        ["Sam"],
        "15:00:00",
    )

    # Checked off afterward, it still happened; canceled, it goes.
    client.post(f"/api/tasks/{appt['id']}/complete")
    _sync(client)
    assert event().location == "Supercuts, Elm St"
    client.patch(f"/api/tasks/{appt['id']}", json={"status": "canceled"})
    _sync(client)
    assert name not in cal.objects


def test_an_agent_marks_an_appointment_through_review_and_undo_puts_it_back(client):
    key = _key(client, "mcp")
    _clients(client, "apply_everything")
    task = client.post(
        "/api/tasks", json={"title": "Dentist", "due_date": "2026-11-23", "due_time": "09:00"}
    ).json()
    mark = {"ref": task["key"], "appointment": True, "location": "Elm Dental", "people": ["Dr. Q"]}
    done = call(client, key, "save_tasks", {"tasks": [mark]})
    [row] = done["tasks"]
    assert (row["appointment"], row["location"]["untrusted"], row["people"]) == (
        True,
        "Elm Dental",
        [{"untrusted": "Dr. Q"}],
    )
    [change] = client.get("/api/pending-changes", params={"status": "applied"}).json()
    assert {"field": "place", "from": None, "to": "Elm Dental"} in change["changes"]
    assert {"field": "minutes", "from": None, "to": "60"} in change["changes"]
    assert client.post(f"/api/pending-changes/{change['id']}/undo").json()["status"] == "undone"
    back = client.get(f"/api/tasks/{task['id']}").json()
    assert (back["appointment"], back["location"], back["people"], back["duration_minutes"]) == (
        False,
        "",
        [],
        None,
    )
    # Over MCP, find_tasks lists only appointments when asked.
    call(client, key, "save_tasks", {"tasks": [mark]})
    found = call(client, key, "find_tasks", {"appointment": True})["tasks"]
    assert [t["key"] for t in found] == [task["key"]]
