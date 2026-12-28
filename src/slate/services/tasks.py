"""Task business rules: creation, edits, completion, recurrence roll-forward."""

from __future__ import annotations

import builtins
from dataclasses import replace
from datetime import date, datetime, time, timedelta
from typing import TYPE_CHECKING, Any, Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from slate.domain import (
    CLOSED_STATUSES,
    Activity,
    Comment,
    Project,
    ProjectStatus,
    Task,
    TaskFilter,
    TaskStatus,
    task_key,
)
from slate.rank import key_between
from slate.repositories.base import NotFoundError
from slate.scheduling import (
    MAX_DURATION,
    EntityRef,
    ParseContext,
    QuickAddResult,
    Recurrence,
    ScheduleResult,
    first_on_or_after,
    lapse,
    next_due,
    parse_quick_add,
    parse_schedule,
)

if TYPE_CHECKING:
    from slate.clock import Clock
    from slate.repositories.base import UnitOfWork


class ValidationError(ValueError):
    """A request that breaks a domain rule; routers turn it into HTTP 422."""


TaskRef = UUID | str
# Which order a move changes: across every item, or within the item's project.
RankOrder = Literal["overall", "project"]
Place = Literal["top", "bottom"]

# How long a deleted item stays in the Trash before it is deleted for good.
TRASH_DAYS = 30


def parse_task_ref(ref: TaskRef) -> UUID | int:
    """A task's id (UUID) or its per-workspace number from a key such as "SLT-12"."""
    if isinstance(ref, UUID):
        return ref
    s = ref.strip()
    if s.upper().startswith("SLT-") and s[4:].isdigit():
        return int(s[4:])
    try:
        return UUID(s)
    except ValueError:
        raise NotFoundError(f"task {ref}") from None


def _jsonable(v: Any) -> Any:
    if isinstance(v, UUID):
        return str(v)
    if isinstance(v, date | time | datetime):
        return v.isoformat()
    if isinstance(v, Recurrence):
        return v.text or v.rrule
    if isinstance(v, list):
        return [_jsonable(x) for x in v]
    return str(v) if hasattr(v, "value") else v


# More missed runs than this in one lapse are logged as one entry with a count.
MISSED_LOG_LIMIT = 7


async def lapse_missed(uow: UnitOfWork, today: date) -> None:
    """Roll open repeating items of lapse types (habits) that are past due to today.

    Each run missed before today is logged as ``missed_run`` and the item moves to
    its first run on or after today, so habits are never overdue. Runs lazily
    before the reads that show due work (task reads, the agenda, the agent's
    overview), in the caller's unit of work. Idempotent: afterwards no such item
    is due before today, so the next call finds nothing and does one cheap query.
    """
    kinds = tuple(t.key for t in await uow.item_types.list() if t.lapse_missed)
    if not kinds:
        return
    stale = await uow.tasks.list(
        TaskFilter(kinds=kinds, recurring=True, due_before=today - timedelta(days=1))
    )
    for task in stale:
        await _lapse(uow, task, today)


async def _lapse(uow: UnitOfWork, task: Task, today: date) -> Task:
    assert task.recurrence is not None and task.due_date is not None
    missed, nxt = lapse(
        task.recurrence,
        current_due=task.due_date,
        today=today,
        completed_runs=task.completed_runs,
    )
    entries: list[dict[str, Any]] = [{"due": d.isoformat()} for d in missed]
    if len(missed) > MISSED_LOG_LIMIT:
        entries = [
            {"due": missed[0].isoformat(), "through": missed[-1].isoformat(), "count": len(missed)}
        ]
    if entries:
        entries[-1]["next"] = _jsonable(nxt)
    for data in entries:
        await uow.activity.add(Activity(task_id=task.id, kind="missed_run", data=data))
    if nxt is None:
        # The series ended without its last runs being done.
        prev = task.status
        task.status = TaskStatus.CANCELED
        task.completed_at = None
        saved = await uow.tasks.update(task)
        await uow.activity.add(
            Activity(
                task_id=task.id,
                kind="status",
                data={"field": "status", "from": str(prev), "to": str(task.status)},
            )
        )
        return saved
    task.due_date = nxt
    task.due_time = task.recurrence.time or task.due_time
    return await uow.tasks.update(task)


def streak_of(activity: list[Activity]) -> tuple[int, int]:
    """(current, best) runs done in a row, from ``completed_run`` and ``missed_run``.

    ``activity`` is oldest first. A missed run breaks the streak; a run that is
    due today and not done yet has not been missed, so it does not.
    """
    current = best = 0
    for a in activity:
        if a.kind == "completed_run":
            current += 1
            best = max(best, current)
        elif a.kind == "missed_run":
            current = 0
    return current, best


TRACKED = (
    "title",
    "description",
    "kind",
    "status",
    "priority",
    "project_id",
    "area_id",
    "parent_id",
    "due_date",
    "due_time",
    "duration_minutes",
    "recurrence",
    "label_ids",
    "assignee_user_id",
    "assignee_agent_id",
)
ASSIGNEE = ("assignee_user_id", "assignee_agent_id")


def assignee_ref(task: Task) -> str | None:
    """``user:<id>`` or ``agent:<id>``: who a task is assigned to, as one value."""
    if task.assignee_agent_id is not None:
        return f"agent:{task.assignee_agent_id}"
    if task.assignee_user_id is not None:
        return f"user:{task.assignee_user_id}"
    return None


class TaskService:
    def __init__(self, uow: UnitOfWork, clock: Clock) -> None:
        self.uow = uow
        self.clock = clock
        # Who made the change when an agent did (agent | mcp | a background agent's
        # key) and, for an MCP client, its Agent; logged on activity and comments.
        self.via: str | None = None
        self.agent_id: UUID | None = None

    # --- time ---------------------------------------------------------------

    async def tz(self) -> ZoneInfo:
        return ZoneInfo((await self.uow.settings.get()).timezone)

    async def local_now(self) -> datetime:
        return self.clock.now().astimezone(await self.tz())

    async def today(self) -> date:
        return (await self.local_now()).date()

    async def parse_context(self) -> ParseContext:
        def ref(e: Any) -> EntityRef:
            slug = e.name.lower().replace(" ", "-")
            return EntityRef(e.id, e.name, (slug,))

        return ParseContext(
            now=await self.local_now(),
            areas=tuple(ref(a) for a in await self.uow.areas.list()),
            projects=tuple(ref(p) for p in await self.uow.projects.list()),
            labels=tuple(ref(lb) for lb in await self.uow.labels.list()),
        )

    async def parse(self, text: str) -> QuickAddResult:
        return parse_quick_add(text, await self.parse_context())

    async def parse_schedule(self, text: str) -> ScheduleResult:
        return parse_schedule(text, await self.parse_context())

    # --- reads --------------------------------------------------------------

    async def get(self, ref: TaskRef) -> Task:
        key = parse_task_ref(ref)
        tasks = self.uow.tasks
        task = await (tasks.get(key) if isinstance(key, UUID) else tasks.get_by_number(key))
        if task is None:
            raise NotFoundError(f"task {ref}")
        if task.recurrence is not None and task.due_date is not None and not task.is_closed:
            today = await self.today()
            if task.due_date < today:
                item_type = await self.uow.item_types.get_by_key(task.kind)
                if item_type is not None and item_type.lapse_missed:
                    task = await _lapse(self.uow, task, today)
        return task

    async def list(self, f: TaskFilter) -> builtins.list[Task]:
        await self.lapse_missed()
        return await self.uow.tasks.list(f)

    async def lapse_missed(self) -> None:
        await lapse_missed(self.uow, await self.today())

    async def streak(self, task: Task) -> tuple[int, int] | None:
        """(current, best) for a repeating item of a lapse type; None for others."""
        if task.recurrence is None:
            return None
        item_type = await self.uow.item_types.get_by_key(task.kind)
        if item_type is None or not item_type.lapse_missed:
            return None
        return streak_of(await self.uow.activity.list_for_task(task.id))

    # --- writes -------------------------------------------------------------

    async def _validate(self, t: Task) -> None:
        if not t.title.strip():
            raise ValidationError("Title is required")
        if t.priority not in (0, 1, 2, 3, 4):
            raise ValidationError("Priority must be 0-4")
        await self._validate_assignee(t)
        item_type = await self.uow.item_types.get_by_key(t.kind)
        if item_type is None:
            raise ValidationError(f"Unknown type {t.kind}")
        if not item_type.actionable and (
            t.due_date or t.due_time or t.duration_minutes or t.recurrence or t.priority
        ):
            raise ValidationError(
                f"A {item_type.name.lower()} has no due date, duration, repeat, or priority"
            )
        if t.duration_minutes is not None and not 1 <= t.duration_minutes <= MAX_DURATION:
            raise ValidationError("Duration must be 1 to 1440 minutes")
        if t.project_id is not None:
            project = await self.uow.projects.get(t.project_id)
            if project is None:
                raise ValidationError(f"Unknown project {t.project_id}")
            # A task in a project takes its area from the project.
            t.area_id = None
        if t.area_id is not None and await self.uow.areas.get(t.area_id) is None:
            raise ValidationError(f"Unknown area {t.area_id}")
        for lid in t.label_ids:
            if await self.uow.labels.get(lid) is None:
                raise ValidationError(f"Unknown label {lid}")
        if t.parent_id is not None:
            parent = await self.uow.tasks.get(t.parent_id)
            if parent is None:
                raise ValidationError(f"Unknown parent {t.parent_id}")
            if parent.parent_id is not None:
                raise ValidationError("Subtasks can only be one level deep")
            if t.id is not None and parent.id == t.id:
                raise ValidationError("A task cannot be its own parent")
            if t.recurrence is not None:
                raise ValidationError("Subtasks cannot repeat")

    async def _validate_assignee(self, t: Task) -> None:
        if t.assignee_user_id is not None and t.assignee_agent_id is not None:
            raise ValidationError("An item has one assignee: a person or an agent")
        agent_id = t.assignee_agent_id
        if agent_id is not None and await self.uow.agents.get(agent_id) is None:
            raise ValidationError(f"Unknown agent {agent_id}")
        if t.assignee_user_id is not None:
            ws_id = self.uow.workspace_id
            ws = await self.uow.workspaces.get(ws_id) if ws_id else None
            if ws is None or ws.owner_id != t.assignee_user_id:
                raise ValidationError("Only people in this workspace can be assigned")

    async def _log(self, task_id: UUID, kind: str, data: dict | None = None, at=None) -> None:
        data = dict(data or {})
        if self.via:
            data["via"] = self.via
        if self.agent_id:
            data["agent_id"] = str(self.agent_id)
        await self.uow.activity.add(Activity(task_id=task_id, kind=kind, data=data, created_at=at))

    async def create(self, task: Task) -> Task:
        if task.recurrence is not None and task.due_date is None:
            task.due_date = first_on_or_after(task.recurrence, await self.today())
            if task.due_time is None:
                task.due_time = task.recurrence.time
        await self._validate(task)
        note = await self.source_note(task.source_note_id)
        if task.status in CLOSED_STATUSES and task.completed_at is None:
            task.completed_at = self.clock.now()
        created = await self.uow.tasks.add(task)
        await self._log(created.id, "created", at=created.created_at)
        if assignee_ref(created):
            await self._log(created.id, "assigned", {"to": assignee_ref(created)})
        if note is not None:
            key, note_key = task_key(created.number or 0), task_key(note.number or 0)
            await self._log(
                created.id, "made_from_note", {"note_id": str(note.id), "key": note_key}
            )
            await self._log(note.id, "made_task", {"task_id": str(created.id), "key": key})
        return created

    async def source_note(self, note_id: UUID | None) -> Task | None:
        """The note a new task is made from; only a non-actionable item can be one."""
        if note_id is None:
            return None
        note = await self.uow.tasks.get(note_id)
        if note is None:
            raise ValidationError(f"Unknown note {note_id}")
        item_type = await self.uow.item_types.get_by_key(note.kind)
        if item_type is None or item_type.actionable:
            raise ValidationError("A task can only be made from a note")
        return note

    async def update(self, ref: TaskRef, changes: dict[str, Any]) -> Task:
        """Apply ``changes`` (field name -> new value) and log what changed.

        A new ``due_date`` on a repeating task moves only this run: the rule is
        kept. Only a new ``recurrence`` replaces the schedule.
        """
        before = await self.get(ref)
        unknown = set(changes) - set(TRACKED)
        if unknown:
            raise ValidationError(f"Unknown fields: {', '.join(sorted(unknown))}")
        after = replace(before, **{"label_ids": list(before.label_ids), **changes})
        if after.project_id != before.project_id:
            after.project_rank = None  # the repository puts it last in the new project
        if "kind" in changes and after.kind != before.kind:
            new_type = await self.uow.item_types.get_by_key(after.kind)
            if new_type is not None and not new_type.actionable:
                # Becoming a note drops what notes don't have, unless set in this change.
                for field, empty in (
                    ("due_date", None),
                    ("due_time", None),
                    ("duration_minutes", None),
                    ("recurrence", None),
                    ("priority", 0),
                ):
                    if field not in changes:
                        setattr(after, field, empty)
        if "recurrence" in changes and after.recurrence is not None and "due_date" not in changes:
            after.due_date = first_on_or_after(after.recurrence, await self.today())
            after.due_time = after.recurrence.time
            after.completed_runs = 0
        if "status" in changes and after.status != before.status:
            if after.status == TaskStatus.DONE and before.recurrence is not None:
                raise ValidationError("Use complete to finish a run of a repeating task")
            after.completed_at = self.clock.now() if after.status in CLOSED_STATUSES else None
        await self._validate(after)
        saved = await self.uow.tasks.update(after)
        if assignee_ref(before) != assignee_ref(saved):
            if assignee_ref(saved):
                data = {"to": assignee_ref(saved), "from": assignee_ref(before)}
                await self._log(saved.id, "assigned", data)
            else:
                await self._log(saved.id, "unassigned", {"from": assignee_ref(before)})
        for field in TRACKED:
            if field in ASSIGNEE:
                continue
            old, new = getattr(before, field), getattr(saved, field)
            if old != new:
                kind = "status" if field == "status" else "updated"
                await self._log(
                    saved.id,
                    kind,
                    {"field": field, "from": _jsonable(old), "to": _jsonable(new)},
                )
        return saved

    async def rank(
        self,
        ref: TaskRef,
        *,
        order: RankOrder = "overall",
        before: TaskRef | None = None,
        after: TaskRef | None = None,
        place: Place | None = None,
        status: TaskStatus | None = None,
    ) -> Task:
        """Move an item in the owner's order: just before or after another item, or to
        the top or bottom. ``order`` picks the order across every item or the one within
        the item's project. ``status`` also changes its status (a drop on a board column).
        Only the moved item is written: its key goes between its new neighbours.
        """
        if sum(x is not None for x in (before, after, place)) > 1:
            raise ValidationError("Give one of before, after, or place")
        task = await self.get(ref)
        anchor_ref = before or after
        anchor = await self.get(anchor_ref) if anchor_ref else None
        project_id = None
        if order == "project":
            if task.project_id is None:
                raise ValidationError("This item is in no project; use the overall order")
            project_id = task.project_id
            if anchor is not None and anchor.project_id != project_id:
                raise ValidationError("before and after name an item in the same project")
        if anchor is not None and anchor.id == task.id:
            raise ValidationError("An item cannot move next to itself")
        if status is not None and status != task.status:
            task = await self.update(task.id, {"status": status})
        if anchor is None and place is None:
            if status is None:
                raise ValidationError("Give before, after, place, or status")
            return task
        field = "project_rank" if project_id else "rank"

        async def near(key: str | None, up: bool) -> str | None:
            return await self.uow.tasks.adjacent_rank(
                key, after=up, project_id=project_id, exclude=task.id
            )

        if anchor is not None:
            key = getattr(anchor, field)
            lo, hi = (key, await near(key, True)) if after else (await near(key, False), key)
        elif place == "top":
            lo, hi = None, await near(None, True)
        else:
            lo, hi = await near(None, False), None
        setattr(task, field, key_between(lo, hi))
        return await self.uow.tasks.update(task)

    async def rank_project(
        self,
        project_id: UUID,
        *,
        before: UUID | None = None,
        after: UUID | None = None,
        place: Place | None = None,
        status: ProjectStatus | None = None,
    ) -> Project:
        """Move a project in the owner's order of projects, like ``rank`` for items."""
        if sum(x is not None for x in (before, after, place)) > 1:
            raise ValidationError("Give one of before, after, or place")
        repo = self.uow.projects
        project = await repo.get(project_id)
        if project is None:
            raise NotFoundError(f"project {project_id}")
        anchor_id = before or after
        anchor = await repo.get(anchor_id) if anchor_id else None
        if anchor_id and anchor is None:
            raise NotFoundError(f"project {anchor_id}")
        if anchor is not None and anchor.id == project.id:
            raise ValidationError("A project cannot move next to itself")
        if status is not None:
            project.status = status
        if anchor is None and place is None and status is None:
            raise ValidationError("Give before, after, place, or status")

        async def near(key: str | None, up: bool) -> str | None:
            return await repo.adjacent_rank(key, after=up, exclude=project.id)

        if anchor is not None:
            key = anchor.rank
            lo, hi = (key, await near(key, True)) if after else (await near(key, False), key)
            project.rank = key_between(lo, hi)
        elif place == "top":
            project.rank = key_between(None, await near(None, True))
        elif place == "bottom":
            project.rank = key_between(await near(None, False), None)
        return await repo.update(project)

    async def complete(self, ref: TaskRef) -> Task:
        """Complete a task, or one run of a repeating task.

        A repeating task rolls forward to its next date and stays open. When
        its series has ended it becomes done for good.
        """
        task = await self.get(ref)
        if task.is_closed:
            return task
        today = await self.today()
        if task.recurrence is None:
            return await self._close(task, TaskStatus.DONE, "completed")
        runs = task.completed_runs + 1
        nxt = next_due(
            task.recurrence,
            current_due=task.due_date or today,
            completed_on=today,
            today=today,
            completed_runs=runs,
        )
        await self._log(
            task.id,
            "completed_run",
            {"due": _jsonable(task.due_date), "next": _jsonable(nxt)},
        )
        task.completed_runs = runs
        if nxt is None:
            return await self._close(task, TaskStatus.DONE, "completed")
        task.due_date = nxt
        task.due_time = task.recurrence.time or task.due_time
        if task.status == TaskStatus.BACKLOG:
            task.status = TaskStatus.TODO
        return await self.uow.tasks.update(task)

    async def _close(self, task: Task, status: TaskStatus, kind: str) -> Task:
        prev = task.status
        task.status = status
        task.completed_at = self.clock.now()
        saved = await self.uow.tasks.update(task)
        await self._log(saved.id, kind, {"from": str(prev)})
        return saved

    async def reopen(self, ref: TaskRef) -> Task:
        task = await self.get(ref)
        if not task.is_closed:
            return task
        task.status = TaskStatus.TODO
        task.completed_at = None
        saved = await self.uow.tasks.update(task)
        await self._log(saved.id, "reopened")
        return saved

    async def open_subtasks(self, task_id: UUID) -> int:
        return len(await self.uow.tasks.list(TaskFilter(parent_id=task_id)))

    async def delete(self, ref: TaskRef) -> None:
        """Move the item and its subtasks to the Trash, where they wait ``TRASH_DAYS``."""
        await self.uow.tasks.trash((await self.get(ref)).id)
        await self.purge_trash()

    # --- trash --------------------------------------------------------------

    async def purge_trash(self) -> None:
        """Delete for good what has been in the Trash for ``TRASH_DAYS``.

        Runs when something is deleted or the Trash is read, so the database is never
        woken for it.
        """
        cutoff = self.clock.now() - timedelta(days=TRASH_DAYS)
        old = [
            t
            for t in await self.uow.tasks.list(TaskFilter(trashed=True))
            if t.deleted_at is not None and t.deleted_at <= cutoff
        ]
        gone = {t.id for t in old}
        for t in old:
            if t.parent_id not in gone:  # a subtask goes with its parent
                await self.uow.tasks.delete(t.id)

    async def trash(self) -> builtins.list[Task]:
        """What is in the Trash, newest first. Subtasks that went in with their
        parent come back with it, so they are not listed on their own."""
        await self.purge_trash()
        rows = await self.uow.tasks.list(TaskFilter(trashed=True))
        at = {t.id: t.deleted_at for t in rows}
        tops = [t for t in rows if t.parent_id is None or at.get(t.parent_id) != t.deleted_at]
        return sorted(tops, key=lambda t: (t.deleted_at, t.id), reverse=True)

    async def _trashed(self, ref: TaskRef) -> Task:
        key = parse_task_ref(ref)
        for t in await self.uow.tasks.list(TaskFilter(trashed=True)):
            if key in (t.id, t.number):
                return t
        raise NotFoundError(f"task {ref}")

    async def restore(self, ref: TaskRef) -> Task:
        task = await self._trashed(ref)
        if task.parent_id is not None and await self.uow.tasks.get(task.parent_id) is None:
            raise ValidationError("Restore the item this is a subtask of first")
        return await self.uow.tasks.restore(task.id)

    async def delete_forever(self, ref: TaskRef) -> None:
        await self.uow.tasks.delete((await self._trashed(ref)).id)

    # --- comments -----------------------------------------------------------

    async def add_comment(self, ref: TaskRef, body: str, created_at=None) -> Comment:
        task = await self.get(ref)
        if not body.strip():
            raise ValidationError("Comment is empty")
        c = await self.uow.comments.add(
            Comment(
                task_id=task.id,
                body=body,
                via=self.via,
                agent_id=self.agent_id,
                created_at=created_at,
            )
        )
        await self._log(task.id, "commented", {"comment_id": str(c.id)}, at=c.created_at)
        return c
