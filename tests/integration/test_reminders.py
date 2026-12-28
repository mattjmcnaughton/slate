"""Reminders through the real app: devices, when a reminder fires, and when the database is read."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from slate.clock import FixedClock
from slate.domain import PushDevice
from slate.repositories.memory import MemoryUnitOfWorkFactory
from slate.services.push import PushMessage, PushResult
from slate.services.reminders import ReminderRunner
from tests.integration.test_api import NOW, _client, _container, _key, _sign_in

# From test_push.py: a valid P-256 subscription key and auth secret.
P256DH = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
AUTH = "BTBZMqHH6r4Tts7J_aSIgg"
ENDPOINT = "https://web.push.apple.com/device-1"


class RecordingSender:
    public_key: str | None = "test-public-key"

    def __init__(self, result: PushResult = PushResult.DELIVERED) -> None:
        self.sent: list[tuple[str, PushMessage]] = []
        self.result = result

    async def send(self, device: PushDevice, message: PushMessage) -> PushResult:
        self.sent.append((device.endpoint, message))
        return self.result


class CountingFactory(MemoryUnitOfWorkFactory):
    """Counts units of work opened: each one is a database round trip in production."""

    opened = 0

    def __call__(self, workspace_id=None):
        self.opened += 1
        return super().__call__(workspace_id)


def _app(sender: RecordingSender | None = None):
    clock = FixedClock(NOW)
    factory = CountingFactory(clock)
    container = _container(push_sender=sender or RecordingSender(), uow_factory=factory)
    container.clock = clock
    factory.clock = clock
    c = _client(container)
    c.__enter__()
    _sign_in(c)
    return c, container, clock, factory


def _subscribe(c, endpoint: str = ENDPOINT):
    return c.put(
        "/api/push/devices", json={"endpoint": endpoint, "keys": {"p256dh": P256DH, "auth": AUTH}}
    )


def _add(c, title: str, **fields) -> dict:
    r = c.post("/api/tasks", json={"title": title, **fields})
    assert r.status_code == 201, r.text
    return r.json()


# NOW is Sat 2026-11-21 09:00 in New York (14:00 UTC).
AT_3PM = datetime(2026, 11, 21, 20, 0, tzinfo=UTC)


def test_devices_register_only_on_a_push_service_and_only_from_a_browser():
    c, _, _, _ = _app()
    assert c.get("/api/push/config").json() == {"public_key": "test-public-key"}
    assert _subscribe(c).status_code == 204
    assert _subscribe(c, "https://evil.example/x").status_code == 422
    bad = {"endpoint": ENDPOINT, "keys": {"p256dh": "AAAA", "auth": AUTH}}
    assert c.put("/api/push/devices", json=bad).status_code == 422
    assert c.put("/api/push/devices", json=bad, headers=_key(c)).status_code == 403


def test_push_is_hidden_without_a_vapid_key():
    c = _client(_container())
    c.__enter__()
    _sign_in(c)
    assert c.get("/api/push/config").status_code == 404


def test_a_test_notification_reaches_each_device_until_it_is_removed():
    sender = RecordingSender()
    c, _, _, _ = _app(sender)
    _subscribe(c)
    _subscribe(c, "https://fcm.googleapis.com/fcm/send/device-2")
    assert c.post("/api/push/test").json() == {"devices": 2}
    assert c.post("/api/push/devices/remove", json={"endpoint": ENDPOINT}).status_code == 204
    assert c.post("/api/push/test").json() == {"devices": 1}


async def test_a_timed_task_reminds_once_at_its_time_and_the_database_sleeps_until_then():
    sender = RecordingSender()
    c, container, clock, factory = _app(sender)
    _subscribe(c)
    _add(c, "Call the plumber", due_date="2026-11-21", due_time="15:00")
    _add(c, "Untimed today", due_date="2026-11-21")
    runner = ReminderRunner(container)
    await runner.refresh_all()
    assert list(runner.next.values()) == [AT_3PM]

    # Before 3 PM: nothing is due and nothing is read.
    opened = factory.opened
    clock.set(AT_3PM - timedelta(minutes=1))
    await runner.run_due()
    assert factory.opened == opened and sender.sent == []

    clock.set(AT_3PM + timedelta(seconds=5))
    await runner.run_due()
    assert [m.body for _, m in sender.sent] == ["Call the plumber"]
    await runner.run_due()
    # A restarted process (fresh memory) does not send it again either.
    restarted = ReminderRunner(container)
    await restarted.refresh_all()
    await restarted.run_due()
    assert len(sender.sent) == 1


async def test_a_finished_or_long_missed_task_does_not_remind():
    sender = RecordingSender()
    c, container, clock, _ = _app(sender)
    _subscribe(c)
    done = _add(c, "Done already", due_date="2026-11-21", due_time="15:00")
    c.post(f"/api/tasks/{done['id']}/complete")
    _add(c, "Missed while down", due_date="2026-11-21", due_time="10:00")
    clock.set(datetime(2026, 11, 21, 18, 30, tzinfo=UTC))  # 1:30 PM: 3.5 hours late
    runner = ReminderRunner(container)
    await runner.refresh_all()
    await runner.run_due()
    assert sender.sent == []


async def test_a_repeating_task_reminds_at_its_next_run_after_completion():
    sender = RecordingSender()
    c, container, clock, _ = _app(sender)
    _subscribe(c)
    task = _add(c, "Water plants", due_string="every day at 3pm")
    runner = ReminderRunner(container)
    await runner.refresh_all()
    clock.set(AT_3PM)
    await runner.run_due()
    c.post(f"/api/tasks/{task['id']}/complete")
    await runner.refresh_all()
    assert min(runner.next.values()) == AT_3PM + timedelta(days=1)


async def test_a_habit_reminds_daily_even_when_nobody_opens_slate():
    sender = RecordingSender()
    c, container, clock, _ = _app(sender)
    _subscribe(c)
    _add(c, "Stretch", habit=True, due_string="every day at 3pm")
    runner = ReminderRunner(container)
    await runner.refresh_all()
    for day in range(3):  # three days with no reads at all
        clock.set(AT_3PM + timedelta(days=day))
        await runner.run_due()
    assert [m.body for _, m in sender.sent] == ["Stretch"] * 3


async def test_a_gone_device_is_forgotten():
    sender = RecordingSender(PushResult.GONE)
    c, container, clock, _ = _app(sender)
    _subscribe(c)
    assert c.post("/api/push/test").json() == {"devices": 0}
    assert c.post("/api/push/test").json() == {"devices": 0}
    assert len(sender.sent) == 1


async def test_a_reminder_that_cannot_be_sent_is_retried_later_not_at_once():
    c, container, clock, _ = _app()
    _subscribe(c)
    _add(c, "Call the plumber", due_date="2026-11-21", due_time="15:00")
    runner = ReminderRunner(container)
    await runner.refresh_all()
    tries = 0
    send_due = runner.send_due

    async def failing(workspace_id, now):
        nonlocal tries
        tries += 1
        raise ConnectionError("database asleep")

    runner.send_due = failing
    clock.set(AT_3PM + timedelta(seconds=1))
    await runner.run_due()
    await runner.run_due()
    await runner.run_due()
    # One try, and the loop's next look at this workspace is half a minute away.
    [ws] = runner.next
    assert tries == 1 and runner._due_at(ws) == clock.now() + timedelta(seconds=30)

    clock.set(clock.now() + timedelta(seconds=31))
    runner.send_due = send_due
    await runner.run_due()
    assert runner._retry_at == {} and runner.next == {}


def test_a_timed_item_added_over_mcp_wakes_reminders_and_the_calendar():
    from tests.integration.test_agent import call

    c, container, _, _ = _app()
    c.patch("/api/agent/settings", json={"mode": "apply_everything"})
    key = c.post("/api/api-keys", json={"name": "Claude", "kind": "mcp"}).json()["secret"]
    woken: list[bool] = []
    wake = container.on_write
    container.on_write = lambda: (woken.append(True), wake())[1]
    headers = {"Authorization": f"Bearer {key}"}
    call(c, headers, "get_overview", {})
    assert woken == []  # a read
    call(c, headers, "save_tasks", {"tasks": [{"title": "Call Bob", "due_string": "today 3pm"}]})
    assert woken == [True]
    assert c.app.state.reminders._changed.is_set()
