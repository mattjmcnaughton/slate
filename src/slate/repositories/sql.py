"""SQLAlchemy repositories for SQLite and Postgres.

Filter and sort semantics mirror ``repositories/filtering.py``; the contract
tests check that this module and the memory fake agree. Every owned query
filters on the unit of work's ``workspace_id``.
"""

from __future__ import annotations

import builtins
import hashlib
from dataclasses import fields as dataclass_fields
from typing import TYPE_CHECKING, Any, Self

from sqlalchemy import and_, case, delete, func, or_, select, text, update
from sqlalchemy.exc import IntegrityError

from slate.domain import (
    CLOSED_STATUSES,
    AccessRequest,
    Account,
    Activity,
    Agent,
    AgentConversation,
    AgentMessage,
    AgentMode,
    ApiKey,
    ApiKeyKind,
    Area,
    AuditEvent,
    CalendarAccount,
    Comment,
    Label,
    ModelKey,
    OAuthCode,
    PendingChange,
    PendingStatus,
    Project,
    ProjectStatus,
    PushDevice,
    Settings,
    Task,
    TaskStatus,
    Workspace,
    agent_mode,
    new_id,
)
from slate.models import (
    AccessRequestRow,
    ActivityRow,
    AgentConversationRow,
    AgentMessageRow,
    AgentRow,
    ApiKeyRow,
    AreaRow,
    AuditEventRow,
    CalendarAccountRow,
    CommentRow,
    LabelRow,
    ModelKeyRow,
    OAuthCodeRow,
    PendingChangeRow,
    ProjectRow,
    PushDeviceRow,
    ReminderSendRow,
    TaskLabelRow,
    TaskRow,
    UserRow,
    WorkspaceRow,
)
from slate.rank import key_between
from slate.repositories.audited import AuditedUnitOfWork
from slate.repositories.base import NotFoundError
from slate.repositories.filtering import shows_archived
from slate.scheduling import Recurrence, RecurrenceMode

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

    from slate.clock import Clock
    from slate.domain import AuditFilter, TaskFilter


# --- row <-> entity mapping -------------------------------------------------

_SIMPLE = {
    "areas": (AreaRow, Area, ("name", "description", "color", "position", "archived_at")),
    "projects": (
        ProjectRow,
        Project,
        ("name", "area_id", "description", "target_date", "color", "rank", "archived_at"),
    ),
    "labels": (LabelRow, Label, ("name", "color")),
    "comments": (CommentRow, Comment, ("task_id", "body", "via", "agent_id")),
    "agents": (AgentRow, Agent, ("name", "client_id", "mode")),
    "calendar_accounts": (
        CalendarAccountRow,
        CalendarAccount,
        (
            "provider",
            "name",
            "base_url",
            "username",
            "ciphertext",
            "hint",
            "calendars",
            "write_calendar_url",
            "synced_uids",
            "synced_at",
        ),
    ),
}

_COMMON = ("id", "workspace_id", "created_at", "updated_at")


def _to_entity(name: str, row: Any) -> Any:
    _, cls, fields = _SIMPLE[name]
    kwargs = {f: getattr(row, f) for f in (*fields, *_COMMON)}
    if name == "projects":
        kwargs["status"] = ProjectStatus(row.status)
    if name == "agents":
        kwargs["mode"] = agent_mode(row.mode or AgentMode.ASK_FIRST)
    return cls(**kwargs)


def _fill_row(name: str, row: Any, e: Any) -> None:
    _, _, fields = _SIMPLE[name]
    for f in fields:
        setattr(row, f, getattr(e, f))
    if name == "projects":
        row.status = str(e.status)


def _task_to_entity(row: TaskRow, label_ids: list[UUID]) -> Task:
    rec = None
    # _fill_task_row always stores dtstart with an rrule; due_date covers older rows.
    dtstart = row.recurrence_dtstart or row.due_date
    if row.recurrence_rrule and dtstart:
        rec = Recurrence(
            rrule=row.recurrence_rrule,
            mode=RecurrenceMode(row.recurrence_mode or "fixed"),
            dtstart=dtstart,
            time=row.recurrence_time,
            text=row.recurrence_text or "",
        )
    return Task(
        id=row.id,
        workspace_id=row.workspace_id,
        number=row.number,
        title=row.title,
        description=row.description or "",
        needs_triage=row.needs_triage,
        habit=row.habit,
        appointment=row.appointment,
        location=row.location or "",
        people=list(row.people or []),
        status=TaskStatus(row.status),
        priority=row.priority,
        project_id=row.project_id,
        area_id=row.area_id,
        parent_id=row.parent_id,
        due_date=row.due_date,
        due_time=row.due_time,
        deadline=row.deadline,
        duration_minutes=row.duration_minutes,
        recurrence=rec,
        completed_runs=row.completed_runs,
        completed_at=row.completed_at,
        label_ids=sorted(label_ids),
        assignee_user_id=row.assignee_user_id,
        assignee_agent_id=row.assignee_agent_id,
        rank=row.rank,
        project_rank=row.project_rank,
        deleted_at=row.deleted_at,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _fill_task_row(row: TaskRow, t: Task) -> None:
    for f in (
        "title",
        "description",
        "needs_triage",
        "habit",
        "appointment",
        "location",
        "priority",
        "project_id",
        "area_id",
        "parent_id",
        "due_date",
        "due_time",
        "deadline",
        "duration_minutes",
        "completed_runs",
        "completed_at",
        "assignee_user_id",
        "assignee_agent_id",
        "rank",
        "project_rank",
    ):
        setattr(row, f, getattr(t, f))
    row.people = list(t.people)
    row.status = str(t.status)
    rec = t.recurrence
    row.recurrence_rrule = rec.rrule if rec else None
    row.recurrence_mode = str(rec.mode) if rec else None
    row.recurrence_dtstart = rec.dtstart if rec else None
    row.recurrence_time = rec.time if rec else None
    row.recurrence_text = rec.text if rec else None


async def _adjacent(
    session: AsyncSession, column: Any, rank: str | None, after: bool, *where: Any
) -> str | None:
    """The nearest key after (or before) ``rank``; with no ``rank``, the first (last) key."""
    q = select(column).where(column.is_not(None), *where)
    if rank is not None:
        q = q.where(column > rank if after else column < rank)
    q = q.order_by(column.asc() if after else column.desc()).limit(1)
    return (await session.execute(q)).scalar_one_or_none()


# --- workspace-owned repositories ---------------------------------------------


class _Owned:
    def __init__(self, session: AsyncSession, clock: Clock, workspace_id: UUID | None) -> None:
        self.s = session
        self.clock = clock
        self._ws = workspace_id

    @property
    def ws(self) -> UUID:
        if self._ws is None:
            raise RuntimeError("this unit of work was opened without a workspace")
        return self._ws


class _SqlRepo(_Owned):
    name: str

    @property
    def row_cls(self) -> Any:
        return _SIMPLE[self.name][0]

    async def _row(self, id: UUID) -> Any:
        q = select(self.row_cls).where(self.row_cls.id == id, self.row_cls.workspace_id == self.ws)
        return (await self.s.execute(q)).scalar_one_or_none()

    async def get(self, id: UUID) -> Any:
        row = await self._row(id)
        return _to_entity(self.name, row) if row else None

    async def add(self, entity: Any) -> Any:
        now = self.clock.now()
        row = self.row_cls(id=entity.id, workspace_id=self.ws)
        _fill_row(self.name, row, entity)
        row.created_at = entity.created_at or now
        row.updated_at = entity.updated_at or row.created_at
        self.s.add(row)
        await self.s.flush()
        return _to_entity(self.name, row)

    async def update(self, entity: Any) -> Any:
        row = await self._row(entity.id)
        if row is None:
            raise NotFoundError(f"{self.name} {entity.id}")
        _fill_row(self.name, row, entity)
        row.updated_at = self.clock.now()
        await self.s.flush()
        return _to_entity(self.name, row)

    async def delete(self, id: UUID) -> None:
        row = await self._row(id)
        if row is None:
            raise NotFoundError(f"{self.name} {id}")
        await self.s.delete(row)
        await self.s.flush()


class SqlAreaRepository(_SqlRepo):
    name = "areas"

    async def list(self) -> builtins.list[Area]:
        q = select(AreaRow).where(AreaRow.workspace_id == self.ws)
        rows = (await self.s.execute(q.order_by(AreaRow.position, AreaRow.id))).scalars()
        return [_to_entity(self.name, r) for r in rows]

    async def delete(self, id: UUID) -> None:
        # Cleared here rather than by the foreign key: a composite SET NULL
        # would also null workspace_id.
        if await self._row(id) is None:
            raise NotFoundError(f"areas {id}")
        for model in (ProjectRow, TaskRow):
            await self.s.execute(
                update(model)
                .where(model.workspace_id == self.ws, model.area_id == id)
                .values(area_id=None)
            )
        await super().delete(id)


class SqlProjectRepository(_SqlRepo):
    name = "projects"

    async def list(self, area_id: UUID | None = None) -> builtins.list[Project]:
        q = select(ProjectRow).where(ProjectRow.workspace_id == self.ws)
        if area_id is not None:
            q = q.where(ProjectRow.area_id == area_id)
        q = q.order_by(ProjectRow.rank, ProjectRow.id)
        return [_to_entity(self.name, r) for r in (await self.s.execute(q)).scalars()]

    async def add(self, entity: Project) -> Project:
        if not entity.rank:
            entity.rank = key_between(await self.adjacent_rank(None, after=False), None)
        return await super().add(entity)

    async def adjacent_rank(
        self, rank: str | None, *, after: bool, exclude: UUID | None = None
    ) -> str | None:
        return await _adjacent(
            self.s,
            ProjectRow.rank,
            rank,
            after,
            ProjectRow.workspace_id == self.ws,
            *([ProjectRow.id != exclude] if exclude else []),
        )

    async def delete(self, id: UUID) -> None:
        if await self._row(id) is None:
            raise NotFoundError(f"projects {id}")
        await self.s.execute(
            update(TaskRow)
            .where(TaskRow.workspace_id == self.ws, TaskRow.project_id == id)
            .values(project_id=None)
        )
        await super().delete(id)


class SqlLabelRepository(_SqlRepo):
    name = "labels"

    async def list(self) -> builtins.list[Label]:
        q = select(LabelRow).where(LabelRow.workspace_id == self.ws)
        rows = (await self.s.execute(q.order_by(func.lower(LabelRow.name), LabelRow.id))).scalars()
        return [_to_entity(self.name, r) for r in rows]

    async def delete(self, id: UUID) -> None:
        if await self._row(id) is None:
            raise NotFoundError(f"labels {id}")
        await self.s.execute(
            delete(TaskLabelRow).where(
                TaskLabelRow.workspace_id == self.ws, TaskLabelRow.label_id == id
            )
        )
        await super().delete(id)


class SqlCommentRepository(_SqlRepo):
    name = "comments"

    async def list_for_task(self, task_id: UUID) -> list[Comment]:
        q = (
            select(CommentRow)
            .where(CommentRow.workspace_id == self.ws, CommentRow.task_id == task_id)
            .order_by(CommentRow.created_at, CommentRow.id)
        )
        return [_to_entity(self.name, r) for r in (await self.s.execute(q)).scalars()]

    async def count_by_task(self, task_ids: list[UUID]) -> dict[UUID, int]:
        if not task_ids:
            return {}
        q = (
            select(CommentRow.task_id, func.count())
            .where(CommentRow.workspace_id == self.ws, CommentRow.task_id.in_(task_ids))
            .group_by(CommentRow.task_id)
        )
        return {tid: n for tid, n in (await self.s.execute(q)).all()}

    async def list_all(self) -> list[Comment]:
        q = select(CommentRow).where(CommentRow.workspace_id == self.ws)
        rows = (await self.s.execute(q.order_by(CommentRow.created_at, CommentRow.id))).scalars()
        return [_to_entity(self.name, r) for r in rows]


class SqlAgentRepository(_SqlRepo):
    name = "agents"

    async def get_by_client_id(self, client_id: str) -> Agent | None:
        q = select(AgentRow).where(
            AgentRow.workspace_id == self.ws, AgentRow.client_id == client_id
        )
        row = (await self.s.execute(q)).scalar_one_or_none()
        return _to_entity(self.name, row) if row else None

    async def list(self) -> builtins.list[Agent]:
        q = select(AgentRow).where(AgentRow.workspace_id == self.ws)
        rows = (await self.s.execute(q.order_by(AgentRow.created_at, AgentRow.id))).scalars()
        return [_to_entity(self.name, r) for r in rows]


class SqlCalendarAccountRepository(_SqlRepo):
    name = "calendar_accounts"

    async def list(self) -> builtins.list[CalendarAccount]:
        row = CalendarAccountRow
        q = select(row).where(row.workspace_id == self.ws).order_by(row.created_at, row.id)
        return [_to_entity(self.name, r) for r in (await self.s.execute(q)).scalars()]


class SqlTaskRepository(_Owned):
    async def _labels(self, task_ids: builtins.list[UUID]) -> dict[UUID, builtins.list[UUID]]:
        out: dict[UUID, list[UUID]] = {i: [] for i in task_ids}
        if task_ids:
            q = select(TaskLabelRow.task_id, TaskLabelRow.label_id).where(
                TaskLabelRow.workspace_id == self.ws, TaskLabelRow.task_id.in_(task_ids)
            )
            for tid, lid in (await self.s.execute(q)).all():
                out[tid].append(lid)
        return out

    async def _set_labels(self, task_id: UUID, label_ids: builtins.list[UUID]) -> None:
        await self.s.execute(
            delete(TaskLabelRow).where(
                TaskLabelRow.workspace_id == self.ws, TaskLabelRow.task_id == task_id
            )
        )
        for lid in dict.fromkeys(label_ids):
            self.s.add(TaskLabelRow(task_id=task_id, label_id=lid, workspace_id=self.ws))

    async def _entity(self, row: TaskRow) -> Task:
        return _task_to_entity(row, (await self._labels([row.id]))[row.id])

    async def _one(self, *where: Any, trashed: bool | None = False) -> TaskRow | None:
        """One task outside the Trash, in it (``trashed``), or either (None)."""
        q = select(TaskRow).where(TaskRow.workspace_id == self.ws, *where)
        if trashed is not None:
            q = q.where(
                TaskRow.deleted_at.is_not(None) if trashed else TaskRow.deleted_at.is_(None)
            )
        return (await self.s.execute(q)).scalar_one_or_none()

    async def get(self, id: UUID) -> Task | None:
        row = await self._one(TaskRow.id == id)
        return await self._entity(row) if row else None

    async def get_by_number(self, number: int) -> Task | None:
        row = await self._one(TaskRow.number == number)
        return await self._entity(row) if row else None

    async def _next_number(self) -> int:
        # One UPDATE ... RETURNING: concurrent creates in a workspace serialize on
        # the workspace row, so numbers are never handed out twice.
        q = (
            update(WorkspaceRow)
            .where(WorkspaceRow.id == self.ws)
            .values(next_task_number=WorkspaceRow.next_task_number + 1)
            .returning(WorkspaceRow.next_task_number)
        )
        return (await self.s.execute(q)).scalar_one() - 1

    async def adjacent_rank(
        self,
        rank: str | None,
        *,
        after: bool,
        project_id: UUID | None = None,
        exclude: UUID | None = None,
    ) -> str | None:
        where = [TaskRow.workspace_id == self.ws, *([TaskRow.id != exclude] if exclude else [])]
        if project_id is None:
            return await _adjacent(self.s, TaskRow.rank, rank, after, *where)
        where.append(TaskRow.project_id == project_id)
        return await _adjacent(self.s, TaskRow.project_rank, rank, after, *where)

    async def _fill_ranks(self, entity: Task) -> None:
        if not entity.rank:
            entity.rank = key_between(await self.adjacent_rank(None, after=False), None)
        if entity.project_id is None:
            entity.project_rank = None
        elif entity.project_rank is None:
            last = await self.adjacent_rank(
                None, after=False, project_id=entity.project_id, exclude=entity.id
            )
            entity.project_rank = key_between(last, None)

    async def add(self, entity: Task) -> Task:
        now = self.clock.now()
        await self._fill_ranks(entity)
        row = TaskRow(id=entity.id, workspace_id=self.ws, number=await self._next_number())
        _fill_task_row(row, entity)
        row.created_at = entity.created_at or now
        row.updated_at = entity.updated_at or row.created_at
        self.s.add(row)
        try:
            await self.s.flush()
        except IntegrityError as e:  # the id is taken: in the Trash, or another workspace
            raise ValueError(f"duplicate tasks id {entity.id}") from e
        await self._set_labels(row.id, entity.label_ids)
        await self.s.flush()
        return await self._entity(row)

    async def update(self, entity: Task) -> Task:
        row = await self._one(TaskRow.id == entity.id)
        if row is None:
            raise NotFoundError(f"tasks {entity.id}")
        await self._fill_ranks(entity)
        _fill_task_row(row, entity)
        row.updated_at = self.clock.now()
        await self._set_labels(row.id, entity.label_ids)
        await self.s.flush()
        return await self._entity(row)

    async def trash(self, id: UUID) -> None:
        if await self._one(TaskRow.id == id) is None:
            raise NotFoundError(f"tasks {id}")
        await self.s.execute(
            update(TaskRow)
            .where(
                TaskRow.workspace_id == self.ws,
                or_(TaskRow.id == id, TaskRow.parent_id == id),
                TaskRow.deleted_at.is_(None),
            )
            .values(deleted_at=self.clock.now())
        )
        await self.s.flush()
        self.s.expunge_all()

    async def restore(self, id: UUID) -> Task:
        row = await self._one(TaskRow.id == id, trashed=True)
        if row is None:
            raise NotFoundError(f"tasks {id}")
        await self.s.execute(
            update(TaskRow)
            .where(
                TaskRow.workspace_id == self.ws,
                or_(TaskRow.id == id, TaskRow.parent_id == id),
                TaskRow.deleted_at == row.deleted_at,
            )
            .values(deleted_at=None)
        )
        await self.s.flush()
        self.s.expunge_all()
        restored = await self.get(id)
        assert restored is not None
        return restored

    async def delete(self, id: UUID) -> None:
        if await self._one(TaskRow.id == id, trashed=None) is None:
            raise NotFoundError(f"tasks {id}")
        child_ids = (
            await self.s.execute(
                select(TaskRow.id).where(TaskRow.workspace_id == self.ws, TaskRow.parent_id == id)
            )
        ).scalars()
        ids = [id, *child_ids]
        for model in (TaskLabelRow, CommentRow, ActivityRow):
            await self.s.execute(
                delete(model).where(model.workspace_id == self.ws, model.task_id.in_(ids))
            )
        await self.s.execute(
            delete(TaskRow).where(TaskRow.workspace_id == self.ws, TaskRow.parent_id == id)
        )
        await self.s.execute(
            delete(TaskRow).where(TaskRow.workspace_id == self.ws, TaskRow.id == id)
        )
        await self.s.flush()
        self.s.expunge_all()

    async def list(self, f: TaskFilter) -> builtins.list[Task]:
        q = select(TaskRow).where(TaskRow.workspace_id == self.ws)
        q = q.where(TaskRow.deleted_at.is_not(None) if f.trashed else TaskRow.deleted_at.is_(None))
        if f.statuses:
            q = q.where(TaskRow.status.in_([str(s) for s in f.statuses]))
        elif not f.include_closed and not f.trashed:
            is_open = TaskRow.status.not_in([str(s) for s in CLOSED_STATUSES])
            if f.closed_after is not None:
                is_open = or_(is_open, TaskRow.completed_at >= f.closed_after)
            q = q.where(is_open)
        if not shows_archived(f):
            archived_areas = select(AreaRow.id).where(
                AreaRow.workspace_id == self.ws, AreaRow.archived_at.is_not(None)
            )
            hidden_projects = select(ProjectRow.id).where(
                ProjectRow.workspace_id == self.ws,
                or_(ProjectRow.archived_at.is_not(None), ProjectRow.area_id.in_(archived_areas)),
            )
            q = q.where(
                or_(
                    TaskRow.project_id.not_in(hidden_projects),
                    TaskRow.project_id.is_(None)
                    & or_(TaskRow.area_id.is_(None), TaskRow.area_id.not_in(archived_areas)),
                )
            )
        if f.project_id is not None:
            q = q.where(TaskRow.project_id == f.project_id)
        if f.area_id is not None:
            in_area_projects = select(ProjectRow.id).where(
                ProjectRow.workspace_id == self.ws, ProjectRow.area_id == f.area_id
            )
            q = q.where(
                or_(
                    TaskRow.project_id.in_(in_area_projects),
                    (TaskRow.project_id.is_(None)) & (TaskRow.area_id == f.area_id),
                )
            )
        if f.inbox:
            q = q.where(TaskRow.project_id.is_(None), TaskRow.area_id.is_(None))
        if f.top_level:
            q = q.where(TaskRow.parent_id.is_(None))
        if f.parent_id is not None:
            q = q.where(TaskRow.parent_id == f.parent_id)
        if f.priorities:
            q = q.where(TaskRow.priority.in_(f.priorities))
        if f.needs_triage is not None:
            q = q.where(TaskRow.needs_triage.is_(f.needs_triage))
        if f.habit is not None:
            q = q.where(TaskRow.habit.is_(f.habit))
        if f.appointment is not None:
            q = q.where(TaskRow.appointment.is_(f.appointment))
        if f.assignee_user_id is not None:
            q = q.where(TaskRow.assignee_user_id == f.assignee_user_id)
        if f.assignee_agent_id is not None:
            q = q.where(TaskRow.assignee_agent_id == f.assignee_agent_id)
        if f.unassigned:
            q = q.where(TaskRow.assignee_user_id.is_(None), TaskRow.assignee_agent_id.is_(None))
        if f.label_id is not None:
            q = q.where(
                TaskRow.id.in_(
                    select(TaskLabelRow.task_id).where(
                        TaskLabelRow.workspace_id == self.ws, TaskLabelRow.label_id == f.label_id
                    )
                )
            )
        if f.has_due is not None:
            q = q.where(TaskRow.due_date.is_not(None) if f.has_due else TaskRow.due_date.is_(None))
        if f.recurring is not None:
            col = TaskRow.recurrence_rrule
            q = q.where(col.is_not(None) if f.recurring else col.is_(None))
        if f.updated_before is not None:
            q = q.where(TaskRow.updated_at < f.updated_before)
        if f.due_before is not None:
            q = q.where(TaskRow.due_date <= f.due_before)
        if f.due_after is not None:
            q = q.where(TaskRow.due_date >= f.due_after)
        if f.deadline_before is not None:
            q = q.where(TaskRow.deadline <= f.deadline_before)
        if f.ids is not None:
            q = q.where(TaskRow.id.in_(f.ids))
        if f.q:
            pat = f"%{f.q.lower()}%"
            q = q.where(
                or_(func.lower(TaskRow.title).like(pat), func.lower(TaskRow.description).like(pat))
            )

        primary = {
            "priority": case((TaskRow.priority == 0, None), else_=TaskRow.priority),
            "created": TaskRow.created_at,
            "updated": TaskRow.updated_at,
            "rank": TaskRow.rank,
            "project_rank": TaskRow.project_rank,
        }.get(f.sort, TaskRow.due_date)
        direction = primary.desc() if f.order == "desc" else primary.asc()
        q = q.order_by(
            case((primary.is_(None), 1), else_=0),
            direction,
            case((TaskRow.due_date.is_(None), 1), else_=0),
            TaskRow.due_date,
            TaskRow.rank,
            TaskRow.id,
        )
        if f.limit:
            q = q.limit(f.limit)
        rows = list((await self.s.execute(q)).scalars())
        labels = await self._labels([r.id for r in rows])
        return [_task_to_entity(r, labels[r.id]) for r in rows]


class SqlActivityRepository(_Owned):
    @staticmethod
    def _entity(r: ActivityRow) -> Activity:
        return Activity(
            id=r.id,
            workspace_id=r.workspace_id,
            task_id=r.task_id,
            kind=r.kind,
            data=r.data or {},
            created_at=r.created_at,
        )

    async def add(self, activity: Activity) -> Activity:
        row = ActivityRow(
            id=activity.id,
            workspace_id=self.ws,
            task_id=activity.task_id,
            kind=activity.kind,
            data=activity.data,
            created_at=activity.created_at or self.clock.now(),
        )
        self.s.add(row)
        await self.s.flush()
        return self._entity(row)

    async def list_for_task(self, task_id: UUID) -> list[Activity]:
        q = (
            select(ActivityRow)
            .where(ActivityRow.workspace_id == self.ws, ActivityRow.task_id == task_id)
            .order_by(ActivityRow.created_at, ActivityRow.id)
        )
        return [self._entity(r) for r in (await self.s.execute(q)).scalars()]

    async def list_between(
        self, kinds: tuple[str, ...], start: datetime, end: datetime
    ) -> list[Activity]:
        q = (
            select(ActivityRow)
            .where(
                ActivityRow.workspace_id == self.ws,
                ActivityRow.kind.in_(kinds),
                ActivityRow.created_at >= start,
                ActivityRow.created_at < end,
            )
            .order_by(ActivityRow.created_at, ActivityRow.id)
        )
        return [self._entity(r) for r in (await self.s.execute(q)).scalars()]

    async def list_all(self) -> list[Activity]:
        q = select(ActivityRow).where(ActivityRow.workspace_id == self.ws)
        rows = (await self.s.execute(q.order_by(ActivityRow.created_at, ActivityRow.id))).scalars()
        return [self._entity(r) for r in rows]


class SqlSettingsRepository(_Owned):
    async def get(self) -> Settings:
        row = await self.s.get(WorkspaceRow, self.ws)
        if row is None:
            return Settings()
        return Settings(
            timezone=row.timezone,
            agent_enabled=bool(row.agent_enabled),
            agent_mode=agent_mode(row.agent_mode or AgentMode.ASK_FIRST),
            agent_instructions=row.agent_instructions or "",
            background_agents=dict(row.background_agents or {}),
            planning=dict(row.planning or {}),
            projects_by_area=bool(row.projects_by_area),
        )

    async def save(self, settings: Settings) -> Settings:
        row = await self.s.get(WorkspaceRow, self.ws)
        if row is None:
            raise NotFoundError(f"workspace {self.ws}")
        row.timezone = settings.timezone
        row.agent_enabled = settings.agent_enabled
        row.agent_mode = str(settings.agent_mode)
        row.agent_instructions = settings.agent_instructions
        row.background_agents = dict(settings.background_agents)
        row.planning = dict(settings.planning)
        row.projects_by_area = settings.projects_by_area
        await self.s.flush()
        return settings


class SqlPendingChangeRepository(_Owned):
    @staticmethod
    def _entity(r: PendingChangeRow) -> PendingChange:
        return PendingChange(
            id=r.id,
            workspace_id=r.workspace_id,
            tool=r.tool,
            input=r.input,
            summary=r.summary,
            origin=r.origin,
            created_by=r.created_by,
            status=PendingStatus(r.status),
            error=r.error,
            result=r.result,
            detail=r.detail,
            agent_id=r.agent_id,
            created_at=r.created_at,
            resolved_at=r.resolved_at,
        )

    async def add(self, change: PendingChange) -> PendingChange:
        row = PendingChangeRow(
            id=change.id,
            workspace_id=self.ws,
            tool=change.tool,
            input=change.input,
            summary=change.summary,
            origin=change.origin,
            created_by=change.created_by,
            status=str(change.status),
            error=change.error,
            result=change.result,
            detail=change.detail,
            agent_id=change.agent_id,
            created_at=change.created_at or self.clock.now(),
            resolved_at=change.resolved_at,
        )
        self.s.add(row)
        await self.s.flush()
        return self._entity(row)

    async def get(self, id: UUID) -> PendingChange | None:
        q = select(PendingChangeRow).where(
            PendingChangeRow.id == id, PendingChangeRow.workspace_id == self.ws
        )
        row = (await self.s.execute(q)).scalar_one_or_none()
        return self._entity(row) if row else None

    async def list(self, status: PendingStatus | None = None) -> builtins.list[PendingChange]:
        q = select(PendingChangeRow).where(PendingChangeRow.workspace_id == self.ws)
        if status is not None:
            q = q.where(PendingChangeRow.status == str(status))
        q = q.order_by(PendingChangeRow.created_at, PendingChangeRow.id)
        return [self._entity(r) for r in (await self.s.execute(q)).scalars()]

    async def forget(self, before: datetime) -> None:
        await self.s.execute(
            delete(PendingChangeRow).where(
                PendingChangeRow.workspace_id == self.ws,
                or_(
                    and_(
                        PendingChangeRow.origin.in_(("agent", "mcp")),
                        PendingChangeRow.status.in_(("applied", "undone")),
                    ),
                    PendingChangeRow.origin == "plan",
                ),
                PendingChangeRow.resolved_at < before,
            )
        )

    async def resolve(self, change: PendingChange, expect: PendingStatus | None = None) -> bool:
        """Move a change on from ``expect`` (default pending); False if it was not there."""
        q = (
            update(PendingChangeRow)
            .where(
                PendingChangeRow.id == change.id,
                PendingChangeRow.workspace_id == self.ws,
                PendingChangeRow.status == str(expect or PendingStatus.PENDING),
            )
            .values(
                status=str(change.status),
                error=change.error,
                result=change.result,
                input=change.input,
                detail=change.detail,
                resolved_at=self.clock.now(),
            )
        )
        res = await self.s.execute(q)
        return bool(getattr(res, "rowcount", 0))


class SqlAgentConversationRepository(_Owned):
    @staticmethod
    def _entity(r: AgentConversationRow, message_count: int = 0) -> AgentConversation:
        return AgentConversation(
            id=r.id,
            workspace_id=r.workspace_id,
            user_id=r.user_id,
            title=r.title,
            created_at=r.created_at,
            last_message_at=r.last_message_at,
            archived_at=r.archived_at,
            message_count=message_count,
        )

    def _with_count(self) -> Any:
        count = (
            select(func.count(AgentMessageRow.id))
            .where(AgentMessageRow.conversation_id == AgentConversationRow.id)
            .correlate(AgentConversationRow)
            .scalar_subquery()
        )
        return select(AgentConversationRow, count).where(
            AgentConversationRow.workspace_id == self.ws
        )

    async def add(self, c: AgentConversation) -> AgentConversation:
        created = c.created_at or self.clock.now()
        row = AgentConversationRow(
            id=c.id,
            workspace_id=self.ws,
            user_id=c.user_id,
            title=c.title,
            created_at=created,
            last_message_at=c.last_message_at or created,
            archived_at=c.archived_at,
        )
        self.s.add(row)
        try:
            await self.s.flush()
        except IntegrityError as e:  # the id is taken, perhaps in another workspace
            raise ValueError(f"duplicate agent_conversations id {c.id}") from e
        return self._entity(row)

    async def get(self, id: UUID) -> AgentConversation | None:
        q = self._with_count().where(AgentConversationRow.id == id)
        found = (await self.s.execute(q)).one_or_none()
        return self._entity(found[0], int(found[1] or 0)) if found else None

    async def list_for_user(self, user_id: UUID) -> list[AgentConversation]:
        q = (
            self._with_count()
            .where(
                AgentConversationRow.user_id == user_id,
                AgentConversationRow.archived_at.is_(None),
            )
            .order_by(AgentConversationRow.last_message_at.desc(), AgentConversationRow.id.desc())
        )
        return [self._entity(r, int(n or 0)) for r, n in (await self.s.execute(q)).all()]

    async def update(self, c: AgentConversation) -> None:
        row = await self.s.get(AgentConversationRow, c.id)
        if row is None or row.workspace_id != self.ws:
            raise NotFoundError(f"agent_conversations {c.id}")
        row.title, row.archived_at = c.title, c.archived_at
        row.last_message_at = c.last_message_at or row.last_message_at
        await self.s.flush()


class SqlAgentMessageRepository(_Owned):
    @staticmethod
    def _entity(r: AgentMessageRow) -> AgentMessage:
        return AgentMessage(
            id=r.id,
            workspace_id=r.workspace_id,
            user_id=r.user_id,
            conversation_id=r.conversation_id,
            role=r.role,
            content=r.content,
            image_count=r.image_count,
            pending_change_ids=list(r.pending_change_ids or []),
            created_at=r.created_at,
        )

    async def add(self, m: AgentMessage) -> AgentMessage:
        row = AgentMessageRow(
            id=m.id,
            workspace_id=self.ws,
            user_id=m.user_id,
            conversation_id=m.conversation_id,
            role=m.role,
            content=m.content,
            image_count=m.image_count,
            pending_change_ids=list(m.pending_change_ids),
            created_at=m.created_at or self.clock.now(),
        )
        self.s.add(row)
        await self.s.flush()
        return self._entity(row)

    async def list_for_conversation(self, conversation_id: UUID) -> list[AgentMessage]:
        q = (
            select(AgentMessageRow)
            .where(
                AgentMessageRow.workspace_id == self.ws,
                AgentMessageRow.conversation_id == conversation_id,
            )
            .order_by(AgentMessageRow.created_at, AgentMessageRow.id)
        )
        return [self._entity(r) for r in (await self.s.execute(q)).scalars()]


# --- accounts -----------------------------------------------------------------


class SqlUserRepository:
    def __init__(self, session: AsyncSession, clock: Clock) -> None:
        self.s = session
        self.clock = clock

    @staticmethod
    def _entity(row: UserRow) -> Account:
        return Account(
            issuer=row.issuer,
            subject=row.subject,
            name=row.name,
            email=row.email,
            id=row.id,
            created_at=row.created_at,
            last_login_at=row.last_login_at,
        )

    async def get(self, id: UUID) -> Account | None:
        row = await self.s.get(UserRow, id)
        return self._entity(row) if row else None

    async def record_sign_in(self, account: Account) -> Account:
        now = self.clock.now()
        q = select(UserRow).where(
            UserRow.issuer == account.issuer, UserRow.subject == account.subject
        )
        row = (await self.s.execute(q)).scalar_one_or_none()
        if row is None:
            row = UserRow(
                id=account.id, issuer=account.issuer, subject=account.subject, created_at=now
            )
            self.s.add(row)
        row.name, row.email, row.last_login_at = account.name, account.email, now
        await self.s.flush()
        return self._entity(row)

    async def first(self) -> Account | None:
        q = select(UserRow).order_by(UserRow.created_at, UserRow.id).limit(1)
        row = (await self.s.execute(q)).scalar_one_or_none()
        return self._entity(row) if row else None


class SqlWorkspaceRepository:
    def __init__(self, session: AsyncSession, clock: Clock) -> None:
        self.s = session
        self.clock = clock

    @staticmethod
    def _entity(row: WorkspaceRow) -> Workspace:
        return Workspace(
            owner_id=row.owner_id,
            name=row.name,
            timezone=row.timezone,
            next_task_number=row.next_task_number,
            id=row.id,
            created_at=row.created_at,
        )

    async def get(self, id: UUID) -> Workspace | None:
        row = await self.s.get(WorkspaceRow, id)
        return self._entity(row) if row else None

    async def for_owner(self, user_id: UUID) -> Workspace | None:
        q = select(WorkspaceRow).where(WorkspaceRow.owner_id == user_id)
        row = (await self.s.execute(q)).scalar_one_or_none()
        return self._entity(row) if row else None

    async def list(self) -> builtins.list[Workspace]:
        rows = (await self.s.execute(select(WorkspaceRow).order_by(WorkspaceRow.id))).scalars()
        return [self._entity(r) for r in rows]

    async def add(self, workspace: Workspace) -> Workspace:
        row = WorkspaceRow(
            id=workspace.id,
            owner_id=workspace.owner_id,
            name=workspace.name,
            timezone=workspace.timezone,
            next_task_number=workspace.next_task_number,
            created_at=workspace.created_at or self.clock.now(),
        )
        self.s.add(row)
        await self.s.flush()
        return self._entity(row)


_MODEL_KEY_FIELDS = (
    "id",
    "user_id",
    "provider",
    "base_url",
    "model",
    "transcribe_model",
    "ciphertext",
    "hint",
    "created_at",
    "updated_at",
)


class SqlModelKeyRepository:
    def __init__(self, session: AsyncSession, clock: Clock) -> None:
        self.s = session
        self.clock = clock

    async def _row(self, user_id: UUID) -> ModelKeyRow | None:
        q = select(ModelKeyRow).where(ModelKeyRow.user_id == user_id)
        return (await self.s.execute(q)).scalar_one_or_none()

    async def get_for_user(self, user_id: UUID) -> ModelKey | None:
        row = await self._row(user_id)
        return ModelKey(**{f: getattr(row, f) for f in _MODEL_KEY_FIELDS}) if row else None

    async def save(self, key: ModelKey) -> ModelKey:
        now = self.clock.now()
        row = await self._row(key.user_id)
        if row is None:
            row = ModelKeyRow(id=key.id, user_id=key.user_id, created_at=now)
            self.s.add(row)
        for f in ("provider", "base_url", "model", "transcribe_model", "ciphertext", "hint"):
            setattr(row, f, getattr(key, f))
        row.updated_at = now
        await self.s.flush()
        return ModelKey(**{f: getattr(row, f) for f in _MODEL_KEY_FIELDS})

    async def delete_for_user(self, user_id: UUID) -> None:
        await self.s.execute(delete(ModelKeyRow).where(ModelKeyRow.user_id == user_id))
        await self.s.flush()


_PUSH_DEVICE_FIELDS = tuple(f.name for f in dataclass_fields(PushDevice))


class SqlPushDeviceRepository:
    def __init__(self, session: AsyncSession, clock: Clock) -> None:
        self.s = session
        self.clock = clock

    @staticmethod
    def _entity(row: PushDeviceRow) -> PushDevice:
        return PushDevice(**{f: getattr(row, f) for f in _PUSH_DEVICE_FIELDS})

    async def list_for_user(self, user_id: UUID) -> builtins.list[PushDevice]:
        q = select(PushDeviceRow).where(PushDeviceRow.user_id == user_id).order_by(PushDeviceRow.id)
        return [self._entity(r) for r in (await self.s.execute(q)).scalars()]

    async def save(self, device: PushDevice) -> PushDevice:
        now = self.clock.now()
        q = select(PushDeviceRow).where(PushDeviceRow.endpoint == device.endpoint)
        row = (await self.s.execute(q)).scalar_one_or_none()
        if row is None:
            row = PushDeviceRow(id=device.id, endpoint=device.endpoint, created_at=now)
            self.s.add(row)
        row.user_id, row.p256dh, row.auth = device.user_id, device.p256dh, device.auth
        row.last_seen_at = now
        await self.s.flush()
        return self._entity(row)

    async def delete(self, id: UUID) -> None:
        await self.s.execute(delete(PushDeviceRow).where(PushDeviceRow.id == id))
        await self.s.flush()

    async def delete_endpoint(self, user_id: UUID, endpoint: str) -> None:
        await self.s.execute(
            delete(PushDeviceRow).where(
                PushDeviceRow.user_id == user_id, PushDeviceRow.endpoint == endpoint
            )
        )
        await self.s.flush()


_ACCESS_REQUEST_FIELDS = tuple(f.name for f in dataclass_fields(AccessRequest))


class SqlAccessRequestRepository:
    def __init__(self, session: AsyncSession, clock: Clock) -> None:
        self.s = session
        self.clock = clock

    @staticmethod
    def _entity(row: AccessRequestRow) -> AccessRequest:
        return AccessRequest(**{f: getattr(row, f) for f in _ACCESS_REQUEST_FIELDS})

    async def add(self, request: AccessRequest) -> bool:
        row = AccessRequestRow(
            id=request.id,
            name=request.name,
            email=request.email,
            note=request.note,
            created_at=self.clock.now(),
        )
        try:
            async with self.s.begin_nested():  # the email is unique: one address asks once
                self.s.add(row)
        except IntegrityError:
            return False
        return True

    async def count(self) -> int:
        q = select(func.count()).select_from(AccessRequestRow)
        return (await self.s.execute(q)).scalar_one()

    async def list_open(self) -> builtins.list[AccessRequest]:
        q = (
            select(AccessRequestRow)
            .where(AccessRequestRow.dismissed_at.is_(None))
            .order_by(AccessRequestRow.created_at.desc(), AccessRequestRow.id.desc())
        )
        return [self._entity(r) for r in (await self.s.execute(q)).scalars()]

    async def dismiss(self, id: UUID) -> bool:
        result = await self.s.execute(
            update(AccessRequestRow)
            .where(AccessRequestRow.id == id, AccessRequestRow.dismissed_at.is_(None))
            .values(dismissed_at=self.clock.now())
        )
        return bool(getattr(result, "rowcount", 0))


class SqlReminderSendRepository:
    def __init__(self, session: AsyncSession, clock: Clock) -> None:
        self.s = session
        self.clock = clock

    async def claim(self, task_id: UUID, remind_at: datetime) -> bool:
        row = ReminderSendRow(
            id=new_id(), task_id=task_id, remind_at=remind_at, sent_at=self.clock.now()
        )
        try:
            async with self.s.begin_nested():
                self.s.add(row)
        except IntegrityError:
            return False
        return True


_API_KEY_FIELDS = (
    "id",
    "user_id",
    "workspace_id",
    "name",
    "digest",
    "created_at",
    "last_used_at",
    "revoked_at",
    "client_id",
    "expires_at",
    "refresh_digest",
    "previous_refresh_digest",
    "refresh_expires_at",
    "agent_id",
)


class SqlApiKeyRepository:
    def __init__(self, session: AsyncSession, clock: Clock) -> None:
        self.s = session
        self.clock = clock

    @staticmethod
    def _entity(r: ApiKeyRow) -> ApiKey:
        return ApiKey(kind=ApiKeyKind(r.kind), **{f: getattr(r, f) for f in _API_KEY_FIELDS})

    async def add(self, key: ApiKey) -> ApiKey:
        row = ApiKeyRow(kind=str(key.kind), **{f: getattr(key, f) for f in _API_KEY_FIELDS})
        row.created_at = key.created_at or self.clock.now()
        self.s.add(row)
        await self.s.flush()
        return self._entity(row)

    async def get_by_digest(self, digest: str) -> ApiKey | None:
        q = select(ApiKeyRow).where(ApiKeyRow.digest == digest)
        row = (await self.s.execute(q)).scalar_one_or_none()
        return self._entity(row) if row else None

    async def list_for_user(self, user_id: UUID) -> list[ApiKey]:
        q = select(ApiKeyRow).where(ApiKeyRow.user_id == user_id).order_by(ApiKeyRow.id.desc())
        return [self._entity(r) for r in (await self.s.execute(q)).scalars()]

    async def update(self, key: ApiKey) -> ApiKey:
        row = await self.s.get(ApiKeyRow, key.id)
        if row is None:
            raise NotFoundError(f"api key {key.id}")
        row.name, row.last_used_at, row.revoked_at = key.name, key.last_used_at, key.revoked_at
        row.agent_id = key.agent_id
        await self.s.flush()
        return self._entity(row)

    async def rotate(
        self,
        refresh_digest: str,
        client_id: str,
        now: datetime,
        *,
        digest: str,
        new_refresh_digest: str,
        expires_at: datetime,
        refresh_expires_at: datetime,
    ) -> ApiKey | None:
        key_id = await self.s.scalar(
            update(ApiKeyRow)
            .where(
                ApiKeyRow.refresh_digest == refresh_digest,
                ApiKeyRow.client_id == client_id,
                ApiKeyRow.revoked_at.is_(None),
                ApiKeyRow.refresh_expires_at > now,
            )
            .values(
                digest=digest,
                expires_at=expires_at,
                previous_refresh_digest=refresh_digest,
                refresh_digest=new_refresh_digest,
                refresh_expires_at=refresh_expires_at,
            )
            .returning(ApiKeyRow.id)
            .execution_options(synchronize_session=False)
        )
        if key_id is None:
            return None
        row = await self.s.get(ApiKeyRow, key_id, populate_existing=True)
        return self._entity(row) if row else None

    async def revoke_by_previous_refresh(self, refresh_digest: str, now: datetime) -> None:
        await self.s.execute(
            update(ApiKeyRow)
            .where(
                ApiKeyRow.previous_refresh_digest == refresh_digest,
                ApiKeyRow.revoked_at.is_(None),
            )
            .values(revoked_at=now)
            .execution_options(synchronize_session=False)
        )


_OAUTH_CODE_FIELDS = tuple(f.name for f in dataclass_fields(OAuthCode))


class SqlOAuthCodeRepository:
    def __init__(self, session: AsyncSession, clock: Clock) -> None:
        self.s = session
        self.clock = clock

    @staticmethod
    def _entity(r: OAuthCodeRow) -> OAuthCode:
        return OAuthCode(**{f: getattr(r, f) for f in _OAUTH_CODE_FIELDS})

    async def add(self, code: OAuthCode) -> OAuthCode:
        row = OAuthCodeRow(**{f: getattr(code, f) for f in _OAUTH_CODE_FIELDS})
        row.created_at = code.created_at or self.clock.now()
        self.s.add(row)
        await self.s.flush()
        return self._entity(row)

    async def redeem(self, code_digest: str, now: datetime) -> OAuthCode | None:
        code_id = await self.s.scalar(
            update(OAuthCodeRow)
            .where(
                OAuthCodeRow.code_digest == code_digest,
                OAuthCodeRow.used_at.is_(None),
                OAuthCodeRow.expires_at > now,
            )
            .values(used_at=now)
            .returning(OAuthCodeRow.id)
            .execution_options(synchronize_session=False)
        )
        if code_id is None:
            return None
        row = await self.s.get(OAuthCodeRow, code_id, populate_existing=True)
        return self._entity(row) if row else None

    async def get_by_digest(self, code_digest: str) -> OAuthCode | None:
        q = select(OAuthCodeRow).where(OAuthCodeRow.code_digest == code_digest)
        row = (await self.s.execute(q)).scalar_one_or_none()
        return self._entity(row) if row else None

    async def count_since(self, user_id: UUID, since: datetime) -> int:
        q = (
            select(func.count())
            .select_from(OAuthCodeRow)
            .where(OAuthCodeRow.user_id == user_id, OAuthCodeRow.created_at > since)
        )
        return int(await self.s.scalar(q) or 0)

    async def link(self, code_id: UUID, api_key_id: UUID) -> None:
        await self.s.execute(
            update(OAuthCodeRow)
            .where(OAuthCodeRow.id == code_id)
            .values(api_key_id=api_key_id)
            .execution_options(synchronize_session=False)
        )


_AUDIT_FIELDS = tuple(
    f.name for f in dataclass_fields(AuditEvent) if f.name not in ("workspace_id",)
)


def _audit_lock_key(workspace_id: UUID) -> int:
    """A signed 64-bit advisory-lock key for one workspace's chain."""
    digest = hashlib.sha256(b"slate-audit:" + workspace_id.bytes).digest()
    return int.from_bytes(digest[:8], "big", signed=True)


class SqlAuditRepository(_Owned):
    @staticmethod
    def _entity(r: AuditEventRow) -> AuditEvent:
        return AuditEvent(workspace_id=r.workspace_id, **{f: getattr(r, f) for f in _AUDIT_FIELDS})

    async def lock(self, workspace_id: UUID) -> None:
        # Held until this transaction ends: appends to one workspace's chain take turns,
        # so each reads the tail the one before it wrote. SQLite needs nothing: a
        # transaction that has written holds the only write lock, and its reads see
        # the newest commit (WAL refuses a write from an older snapshot).
        if self.s.get_bind().dialect.name == "postgresql":
            await self.s.execute(
                text("SELECT pg_advisory_xact_lock(:k)"), {"k": _audit_lock_key(workspace_id)}
            )

    async def tail(self, workspace_id: UUID) -> tuple[int, str] | None:
        q = (
            select(AuditEventRow.seq, AuditEventRow.hash)
            .where(AuditEventRow.workspace_id == workspace_id)
            .order_by(AuditEventRow.seq.desc())
            .limit(1)
        )
        row = (await self.s.execute(q)).first()
        return (row[0], row[1]) if row else None

    async def add(self, event: AuditEvent) -> None:
        self.s.add(
            AuditEventRow(
                workspace_id=event.workspace_id, **{f: getattr(event, f) for f in _AUDIT_FIELDS}
            )
        )
        await self.s.flush()

    async def get(self, id: UUID) -> AuditEvent | None:
        q = select(AuditEventRow).where(
            AuditEventRow.id == id, AuditEventRow.workspace_id == self.ws
        )
        row = (await self.s.execute(q)).scalar_one_or_none()
        return self._entity(row) if row is not None else None

    async def list(self, f: AuditFilter) -> builtins.list[AuditEvent]:
        r = AuditEventRow
        q = select(r).where(r.workspace_id == self.ws)
        if f.action:
            q = q.where(
                r.action.startswith(f.action, autoescape=True)
                if f.action.endswith(".")
                else r.action == f.action
            )
        for col, value in (
            (r.actor_type, f.actor_type),
            (r.actor_id, f.actor_id),
            (r.target_type, f.target_type),
            (r.item_id, f.item_id),
            (r.group_id, f.group_id),
        ):
            if value is not None:
                q = q.where(col == value)
        if f.since is not None:
            q = q.where(r.occurred_at >= f.since)
        if f.until is not None:
            q = q.where(r.occurred_at < f.until)
        if f.before_seq is not None:
            q = q.where(r.seq < f.before_seq)
        q = q.order_by(r.seq.desc()).limit(f.limit)
        return [self._entity(x) for x in (await self.s.execute(q)).scalars()]

    async def chain(self, after_seq: int, limit: int) -> builtins.list[AuditEvent]:
        q = (
            select(AuditEventRow)
            .where(AuditEventRow.workspace_id == self.ws, AuditEventRow.seq > after_seq)
            .order_by(AuditEventRow.seq)
            .limit(limit)
        )
        return [self._entity(x) for x in (await self.s.execute(q)).scalars()]

    async def reversals(self, ids: builtins.list[UUID]) -> builtins.list[AuditEvent]:
        if not ids:
            return []
        q = (
            select(AuditEventRow)
            .where(AuditEventRow.workspace_id == self.ws, AuditEventRow.reverses_id.in_(ids))
            .order_by(AuditEventRow.seq)
        )
        return [self._entity(x) for x in (await self.s.execute(q)).scalars()]


class SqlUnitOfWork:
    def __init__(
        self,
        sessionmaker: async_sessionmaker[AsyncSession],
        clock: Clock,
        workspace_id: UUID | None,
    ) -> None:
        self._sessionmaker = sessionmaker
        self._clock = clock
        self.workspace_id = workspace_id

    async def __aenter__(self) -> Self:
        s, c, ws = self._sessionmaker(), self._clock, self.workspace_id
        self.session = s
        self.users = SqlUserRepository(s, c)
        self.workspaces = SqlWorkspaceRepository(s, c)
        self.api_keys = SqlApiKeyRepository(s, c)
        self.model_keys = SqlModelKeyRepository(s, c)
        self.push_devices = SqlPushDeviceRepository(s, c)
        self.reminder_sends = SqlReminderSendRepository(s, c)
        self.access_requests = SqlAccessRequestRepository(s, c)
        self.oauth_codes = SqlOAuthCodeRepository(s, c)
        self.areas = SqlAreaRepository(s, c, ws)
        self.projects = SqlProjectRepository(s, c, ws)
        self.labels = SqlLabelRepository(s, c, ws)
        self.agents = SqlAgentRepository(s, c, ws)
        self.calendar_accounts = SqlCalendarAccountRepository(s, c, ws)
        self.tasks = SqlTaskRepository(s, c, ws)
        self.comments = SqlCommentRepository(s, c, ws)
        self.activity = SqlActivityRepository(s, c, ws)
        self.settings = SqlSettingsRepository(s, c, ws)
        self.pending_changes = SqlPendingChangeRepository(s, c, ws)
        self.agent_conversations = SqlAgentConversationRepository(s, c, ws)
        self.agent_messages = SqlAgentMessageRepository(s, c, ws)
        self.audit = SqlAuditRepository(s, c, ws)
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.session.rollback()
        await self.session.close()

    async def commit(self) -> None:
        try:
            await self.session.commit()
        except IntegrityError as e:  # surface as a domain error
            await self.session.rollback()
            raise ValueError(str(e.orig)) from e


class SqlUnitOfWorkFactory:
    def __init__(self, sessionmaker: async_sessionmaker[AsyncSession], clock: Clock) -> None:
        self.sessionmaker = sessionmaker
        self.clock = clock

    def __call__(self, workspace_id: UUID | None = None) -> AuditedUnitOfWork:
        return AuditedUnitOfWork(
            SqlUnitOfWork(self.sessionmaker, self.clock, workspace_id), self.clock
        )
