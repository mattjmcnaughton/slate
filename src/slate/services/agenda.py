"""Today / Upcoming, and project progress."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from typing import TYPE_CHECKING
from uuid import UUID
from zoneinfo import ZoneInfo

from slate.domain import Project, Task, TaskFilter, TaskStatus
from slate.scheduling import occurrences
from slate.services.tasks import lapse_missed

if TYPE_CHECKING:
    from slate.repositories.base import UnitOfWork


@dataclass
class Ghost:
    """A projected future run of a fixed repeating task; not a stored row."""

    task: Task
    date: date


@dataclass
class AgendaDay:
    date: date
    tasks: list[Task] = field(default_factory=list)
    ghosts: list[Ghost] = field(default_factory=list)


@dataclass
class Finished:
    """An item finished on a day: done for good, or one run of a repeating item.
    ``due`` is the date that run was due, or None when it had none."""

    task: Task
    at: datetime
    due: date | None


async def finished_by_day(
    uow: UnitOfWork, start: date, end: date, tz: ZoneInfo
) -> dict[date, list[Finished]]:
    """What got done on each day of [start, end], by the day it was finished.

    Read from the activity log, so runs of repeating items and habits count too.
    An item done for good counts once, on the day it was last completed, and not at
    all once reopened.
    """
    lo = datetime.combine(start, time(), tz)
    hi = datetime.combine(end + timedelta(days=1), time(), tz)
    entries = await uow.activity.list_between(("completed", "completed_run"), lo, hi)
    if not entries:
        return {}
    ids = tuple({a.task_id for a in entries})
    tasks = {t.id: t for t in await uow.tasks.list(TaskFilter(ids=ids, include_closed=True))}
    last_closed: dict[UUID, datetime] = {}
    for a in entries:
        if a.kind == "completed" and a.created_at is not None:
            last_closed[a.task_id] = a.created_at
    out: dict[date, list[Finished]] = {}
    seen: set[tuple[UUID, date]] = set()
    for a in entries:
        task = tasks.get(a.task_id)
        if task is None or a.created_at is None:
            continue
        if a.kind == "completed":
            if task.status != TaskStatus.DONE or last_closed[a.task_id] != a.created_at:
                continue
            due = task.due_date
        else:
            raw = a.data.get("due")
            due = date.fromisoformat(raw) if isinstance(raw, str) else None
        day = a.created_at.astimezone(tz).date()
        if (task.id, day) in seen:  # a series' last run logs a run and a completion
            continue
        seen.add((task.id, day))
        out.setdefault(day, []).append(Finished(task, a.created_at, due))
    return out


@dataclass
class Agenda:
    today: date
    overdue: list[Task]
    days: list[AgendaDay]


async def build_agenda(uow: UnitOfWork, today: date, start: date, end: date) -> Agenda:
    """Open tasks due in [start, end] grouped by day, plus overdue when start <= today.

    Each fixed repeating task appears once, on its real due date; its later
    runs inside the window appear as ghosts. After-completion rules have no
    ghosts because their later dates depend on when you finish. Habits (lapse
    types) are rolled forward first, so they are never overdue.
    """
    await lapse_missed(uow, today)
    open_due = await uow.tasks.list(TaskFilter(has_due=True, due_before=end, sort="due"))
    days = {
        start + timedelta(days=i): AgendaDay(start + timedelta(days=i))
        for i in range((end - start).days + 1)
    }
    overdue: list[Task] = []
    for t in open_due:
        assert t.due_date is not None
        if t.due_date < today:
            if start <= today:
                overdue.append(t)
        elif t.due_date in days:
            days[t.due_date].tasks.append(t)
        if t.recurrence is not None:
            lo = max(start, t.due_date + timedelta(days=1), today + timedelta(days=1))
            for d in occurrences(t.recurrence, start=lo, end=end):
                days[d].ghosts.append(Ghost(t, d))
    return Agenda(today=today, overdue=overdue, days=list(days.values()))


@dataclass
class Progress:
    done: int
    total: int


async def project_progress(uow: UnitOfWork, projects: list[Project]) -> dict[UUID, Progress]:
    """done / total of non-repeating, non-canceled, top-level-or-sub tasks."""
    tasks = await uow.tasks.list(
        TaskFilter(include_closed=True, recurring=False, include_archived=True)
    )
    out = {p.id: Progress(0, 0) for p in projects}
    for t in tasks:
        p = out.get(t.project_id) if t.project_id is not None else None
        if p is not None and t.status != TaskStatus.CANCELED:
            p.total += 1
            if t.status == TaskStatus.DONE:
                p.done += 1
    return out
