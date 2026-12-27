"""Reminders: a push notification at an open item's due time.

An open item with a due date and a due time reminds the workspace owner at that
time, on every device they turned notifications on for. A repeating item reminds
at each run, because completing a run moves its due date. A habit whose runs
lapse reminds every day even when nobody opens Slate, since its next run is
worked out here rather than waiting for a read to roll it forward.

**The database sleeps between reminders.** ``ReminderRunner`` keeps each
workspace's next reminder time in memory and sleeps until it, the same way the
scheduled background agents and koach's reminders do (koach ADR 0018). It reads
the database only:

- when a reminder is due (then it sends it and works out the next one), and
- a few seconds after a write, while Neon is still awake from that write, since
  the write may have added, moved, or finished a timed item.

Polling instead would keep Neon's compute awake: every 5 minutes is never asleep,
about $19 a month at 0.25 CU on the Launch plan, and still up to 5 minutes late.

Each send is claimed first (``reminder_sends``: one row per item and instant), so
a restart or a second process during a deploy never sends one twice. A reminder
more than ``LATE`` overdue, after downtime, is dropped rather than sent late.
"""

from __future__ import annotations

import asyncio
import contextlib
from datetime import UTC, date, datetime, timedelta
from typing import TYPE_CHECKING
from uuid import UUID
from zoneinfo import ZoneInfo

import structlog

from slate.domain import Task, TaskFilter, task_key
from slate.scheduling import first_on_or_after
from slate.services.push import PushMessage, PushResult
from slate.services.tasks import lapse_missed

if TYPE_CHECKING:
    from slate.container import Container
    from slate.repositories.base import UnitOfWork

log = structlog.get_logger(__name__)

LATE = timedelta(hours=2)
# Seconds after a write before the schedule is read again, so a burst of writes
# (a bulk copy) reads it once.
REFRESH_DELAY = 5.0
# After a failed read or send, wait this long before trying again, doubling each
# time, and give up after RETRIES until the next write. Retrying at once would spin,
# and retrying for ever would wake the database all day over one broken item.
RETRY_FIRST = 30.0
RETRIES = 6
# A person's devices beyond this many, least recently seen first, are forgotten.
MAX_DEVICES = 10


def reminder_at(task: Task, tz: ZoneInfo, *, lapses: bool, not_before: datetime) -> datetime | None:
    """The first time at or after ``not_before`` (UTC) that ``task`` reminds, if any."""
    due_time = task.due_time
    if task.is_closed or task.due_date is None or due_time is None:
        return None

    def at(day: date) -> datetime:
        return datetime.combine(day, due_time, tzinfo=tz).astimezone(UTC)

    day = task.due_date
    rolls = lapses and task.recurrence is not None
    if rolls:
        # A habit not read since a missed day still sits on that day; its next run
        # is today's (or later), as the next read would roll it.
        today = not_before.astimezone(tz).date()
        if day < today:
            day = first_on_or_after(task.recurrence, today)  # type: ignore[arg-type]
            if day is None:
                return None
    if at(day) >= not_before:
        return at(day)
    if rolls:
        nxt = first_on_or_after(task.recurrence, day + timedelta(days=1))  # type: ignore[arg-type]
        return at(nxt) if nxt is not None else None
    return None


async def _timed(uow: UnitOfWork) -> tuple[list[Task], ZoneInfo, set[str]]:
    """Open items with a due date (filtered to those with a time), the zone, lapse kinds."""
    settings = await uow.settings.get()
    lapses = {t.key for t in await uow.item_types.list() if t.lapse_missed}
    tasks = [t for t in await uow.tasks.list(TaskFilter(has_due=True)) if t.due_time is not None]
    return tasks, ZoneInfo(settings.timezone), lapses


async def send_to_owner(container: Container, uow: UnitOfWork, message: PushMessage) -> int:
    """Send ``message`` to every device of the workspace's owner; returns how many accepted."""
    ws = uow.workspace_id
    workspace = await uow.workspaces.get(ws) if ws is not None else None
    if workspace is None:
        return 0
    return await send_to_user(container, uow, workspace.owner_id, message)


async def send_to_user(
    container: Container, uow: UnitOfWork, user_id: UUID, message: PushMessage
) -> int:
    delivered = 0
    for device in await uow.push_devices.list_for_user(user_id):
        result = await container.push_sender.send(device, message)
        if result == PushResult.GONE:
            await uow.push_devices.delete(device.id)
        delivered += result == PushResult.DELIVERED
        if result not in (PushResult.DELIVERED, PushResult.DISABLED):
            log.info("push_not_delivered", outcome=str(result))
    return delivered


class ReminderRunner:
    """Sleeps until the next reminder of any workspace, sends what is due, repeats."""

    def __init__(self, container: Container) -> None:
        self.c = container
        # Per workspace: reminders before ``cursor`` are handled; ``next`` is the
        # first one at or after it.
        self.cursor: dict[UUID, datetime] = {}
        self.next: dict[UUID, datetime] = {}
        self._changed = asyncio.Event()
        self._rescheduled = asyncio.Event()
        self._tasks: list[asyncio.Task] = []
        # Per workspace after a failed send: how many in a row, and when to try again.
        self._fails: dict[UUID, int] = {}
        self._retry_at: dict[UUID, datetime] = {}

    def wake(self) -> None:
        """Items may have changed: read the schedule again shortly."""
        self._changed.set()

    def _failed(self, workspace_id: UUID) -> None:
        n = self._fails.get(workspace_id, 0) + 1
        if n > RETRIES:
            # Leave it until the next write reads the schedule again.
            self._worked(workspace_id)
            self.next.pop(workspace_id, None)
            log.error("reminders_gave_up")
            return
        self._fails[workspace_id] = n
        wait = RETRY_FIRST * 2 ** (n - 1)
        self._retry_at[workspace_id] = self.c.clock.now() + timedelta(seconds=wait)

    def _worked(self, workspace_id: UUID) -> None:
        self._fails.pop(workspace_id, None)
        self._retry_at.pop(workspace_id, None)

    def _due_at(self, workspace_id: UUID) -> datetime:
        """When to look at the workspace next: its reminder, or its retry if later."""
        at = self.next[workspace_id]
        return max(at, self._retry_at.get(workspace_id, at))

    def start(self) -> None:
        self._tasks = [asyncio.create_task(self._watch()), asyncio.create_task(self._loop())]

    async def stop(self) -> None:
        for task in self._tasks:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    async def _watch(self) -> None:
        # The first read sets every schedule, so a failed read is tried again: a
        # database that is slow to wake at startup must not leave reminders off.
        fails, read_now = 0, True
        while True:
            if not read_now:
                await self._changed.wait()
                await asyncio.sleep(REFRESH_DELAY)
            self._changed.clear()
            try:
                await self.refresh_all()
                fails, read_now = 0, False
            except Exception as e:
                log.warning("reminder_refresh_failed", error=type(e).__name__)
                fails += 1
                read_now = fails <= RETRIES
                if read_now:  # sooner if items change meanwhile
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(self._changed.wait(), RETRY_FIRST * 2 ** (fails - 1))

    async def _loop(self) -> None:
        while True:
            self._rescheduled.clear()
            soonest = min((self._due_at(ws) for ws in self.next), default=None)
            wait = None if soonest is None else (soonest - self.c.clock.now()).total_seconds()
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(
                    self._rescheduled.wait(), None if wait is None else max(0.0, wait)
                )
            await self.run_due()

    async def refresh_all(self) -> None:
        async with self.c.uow_factory() as uow:
            workspaces = await uow.workspaces.list()
        failed: Exception | None = None
        for ws in workspaces:
            try:
                await self.refresh(ws.id)
            except Exception as e:  # one workspace's trouble must not hide the others
                failed = e
        if failed is not None:
            raise failed

    async def refresh(self, workspace_id: UUID) -> None:
        """Work out one workspace's next reminder from its items."""
        now = self.c.clock.now()
        cursor = self.cursor.setdefault(workspace_id, now - LATE)
        async with self.c.uow_factory(workspace_id) as uow:
            tasks, tz, lapses = await _timed(uow)
        times = [
            at
            for t in tasks
            if (at := reminder_at(t, tz, lapses=t.kind in lapses, not_before=cursor)) is not None
        ]
        if times:
            self.next[workspace_id] = min(times)
        else:
            self.next.pop(workspace_id, None)
        self._rescheduled.set()

    async def run_due(self) -> None:
        now = self.c.clock.now()
        for ws in list(self.next):
            if self._due_at(ws) > now:
                continue
            try:
                await self.send_due(ws, now)
                self._worked(ws)
            except Exception as e:
                # Try this workspace again later, and go on to the others now.
                self._failed(ws)
                log.warning("reminder_run_failed", error=type(e).__name__)

    async def send_due(self, workspace_id: UUID, now: datetime) -> int:
        """Send every reminder of the workspace that fell due by ``now``; returns how many."""
        start = max(self.cursor.get(workspace_id, now - LATE), now - LATE)
        sent = 0
        async with self.c.uow_factory(workspace_id) as uow:
            tasks, tz, lapses = await _timed(uow)
            due = [
                (t, at)
                for t in tasks
                if (at := reminder_at(t, tz, lapses=t.kind in lapses, not_before=start))
                and at <= now
            ]
            claimed = [(t, at) for t, at in due if await uow.reminder_sends.claim(t.id, at)]
            await uow.commit()
            for t, at in claimed:
                message = PushMessage(body=t.title, tag=f"task-{t.id}-{at:%Y%m%d%H%M}")
                await send_to_owner(self.c, uow, message)
                sent += 1
                log.info("reminder_sent", task=task_key(t.number or 0))
            if claimed:
                # Keep habits rolled forward as a read would, so Today agrees with the push.
                await lapse_missed(uow, now.astimezone(tz).date())
            await uow.commit()
        self.cursor[workspace_id] = now + timedelta(microseconds=1)
        await self.refresh(workspace_id)
        return sent


async def register_device(container: Container, user_id: UUID, device_fields: dict) -> None:
    """Save a browser's subscription for ``user_id``, keeping their newest ``MAX_DEVICES``."""
    from slate.domain import PushDevice

    async with container.uow_factory() as uow:
        await uow.push_devices.save(PushDevice(user_id=user_id, **device_fields))
        devices = await uow.push_devices.list_for_user(user_id)
        stale = sorted(devices, key=lambda d: d.last_seen_at or datetime.min.replace(tzinfo=UTC))
        for d in stale[: max(0, len(devices) - MAX_DEVICES)]:
            await uow.push_devices.delete(d.id)
        await uow.commit()
