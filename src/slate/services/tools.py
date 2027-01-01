"""The agent tool catalog, shared by the sidebar assistant and the MCP server.

Each tool is a plain async function over ``TaskService``. ``call_tool`` is the
single entry point for agents, and it is where the caller's mode is enforced (not
in any prompt). Slate's own agent follows the workspace's Agent mode; each MCP
client follows its own agent's mode (``mode_for``), which only the owner sets:

- reads run;
- writes run now in ``apply_everything``; in ``apply_small`` only small, easy-to-undo
  writes run now (``is_small``); everything else becomes a Pending change, except an
  MCP agent's work on its own queue (``runs_without_review``);
- moving a task to the Trash is a write like any other: its Undo restores it;
- deletes that cannot be undone (projects, areas, labels, comments, calendar
  events), and settings that change how every agent behaves (``always_review``:
  How I work, the time zone, the assistant switch, background agents), always
  become Pending changes;
- ``review_pending_change`` applies, dismisses, or undoes Review items, by the
  rules in its docstring.

MCP calls carry the connection's named agent (``ToolContext.agent_id``), which is
recorded on activity, comments, and Pending changes.

A write is checked (``prepare``) before it is stored as a Pending change, so the
caller hears about an unknown task or project at once. Applying re-validates,
because the owner may have edited the input.

Excluded on purpose, so no agent can reach them: secrets (API keys, the AI key, the
Fastmail app password), signing in and out, OAuth consent, naming MCP agents, and
any agent's mode: each would let an agent widen its own access.
"""

from __future__ import annotations

import base64
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import TYPE_CHECKING, Any, Literal
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import structlog
from pydantic import BaseModel
from pydantic import ValidationError as PydanticValidationError

from slate.domain import (
    AgentMode,
    Area,
    AuditFilter,
    Comment,
    Label,
    PendingChange,
    PendingStatus,
    Project,
    Task,
    TaskFilter,
    TaskStatus,
    archived_homes,
    task_key,
)
from slate.dtos import tools as t
from slate.repositories.audited import AlreadyReversedError
from slate.repositories.base import NotFoundError
from slate.scheduling import next_due, occurrences
from slate.scheduling.types import RecurrenceMode
from slate.services import audit as audit_log
from slate.services import planning
from slate.services.agenda import finished_by_day
from slate.services.calendar_provider import CalendarError
from slate.services.tasks import TaskService, ValidationError, assignee_ref, parse_task_ref

if TYPE_CHECKING:
    from slate.auth import User
    from slate.clock import Clock
    from slate.repositories.base import UnitOfWorkFactory

log = structlog.get_logger(__name__)

Kind = Literal["read", "write", "delete"]


class ToolError(Exception):
    """A rejection the caller can show or fix. The message never echoes input values."""

    def __init__(self, code: str, message: str) -> None:
        self.code, self.message = code, message
        super().__init__(f"{code}: {message}")


@dataclass(frozen=True)
class ToolContext:
    uow_factory: UnitOfWorkFactory
    clock: Clock
    user: User
    origin: str  # agent (the sidebar) | mcp
    agent_id: UUID | None = None  # the MCP connection's named agent
    # The app's Container, for tools that reach background agents. Optional so tests
    # and callers without one still run every other tool.
    container: Any = None


Draft = tuple[str, BaseModel]  # (summary, input for one Pending change)
# What a Review entry keeps about a write that ran: ``audit_ids``, the audit log entries
# it made, which its Undo reverses (``services/audit.py``), with ``no_undo`` when one of
# them cannot be; ``undo`` ([{tool, input}], run in order) for a calendar event, and on
# entries from before the log; and, for an item, ``task_id`` and ``changes``.
Detail = dict[str, Any]
# A write that makes something new answers with a function of the write's result.
Plan = Detail | Callable[[Any], Awaitable[Detail]]


@dataclass(frozen=True)
class CatalogTool:
    name: str
    kind: Kind
    description: str
    input: type[BaseModel]
    run: Callable[[TaskService, Any], Awaitable[BaseModel]]
    # Writes: check and normalize the input, then split it into Pending changes.
    prepare: Callable[[TaskService, Any], Awaitable[Any]] | None = None
    drafts: Callable[[TaskService, Any], Awaitable[list[Draft]]] | None = None
    # A list field whose items are checked and saved one by one: a bad item is
    # reported in ``WriteResult.failed`` and the others are saved.
    items: str | None = None
    # A write that waits for the owner in every mode: settings, and deletes that
    # cannot be undone.
    always_review: bool = False
    # Runs instead of the Agent-mode dispatch, with its own rules and transactions.
    direct: Callable[[ToolContext, Any], Awaitable[BaseModel]] | None = None
    # Writes: called before the write runs, says what Review shows about it (the item,
    # what changed in words). Undo comes from the audit log entries the write makes;
    # only calendar events, which live on the calendar server and not in the log, also
    # say here what takes them back (``undo`` steps, see below).
    detail: Callable[[TaskService, Any], Awaitable[Plan]] | None = None


class ToolService(TaskService):
    """The service tools run on: a TaskService that can also reach the Container."""

    container: Any = None


def _container(svc: TaskService) -> Any:
    container = getattr(svc, "container", None)
    if container is None:
        raise ToolError("unavailable", "Background agents and calendars cannot be reached here.")
    return container


# --- projections -------------------------------------------------------------------


def task_row(task: Task, numbers: dict[UUID, int] | None = None) -> t.TaskRow:
    parent = (numbers or {}).get(task.parent_id) if task.parent_id else None
    return t.TaskRow(
        id=task.id,
        key=task_key(task.number or 0),
        title=task.title,
        needs_triage=task.needs_triage,
        habit=task.habit,
        appointment=task.appointment,
        location=task.location or None,
        people=list(task.people),
        status=task.status,
        priority=task.priority,
        project_id=task.project_id,
        area_id=task.area_id,
        label_ids=list(task.label_ids),
        due_date=task.due_date,
        due_time=task.due_time,
        deadline=task.deadline,
        duration_minutes=task.duration_minutes,
        repeat=task.recurrence.text if task.recurrence else None,
        parent_key=task_key(parent) if parent else None,
        assignee=assignee_ref(task),
        rank=task.rank,
        project_rank=task.project_rank,
        updated_at=task.updated_at,
        completed_at=task.completed_at,
    )


def _pending_row(p: PendingChange) -> t.PendingRow:
    return t.PendingRow(
        id=p.id,
        tool=p.tool,
        origin=p.origin,
        status=str(p.status),
        summary=p.summary,
        agent_id=p.agent_id,
        reason=(p.detail or {}).get("reason"),
        input=json.dumps(p.input),
        undoable=undoable(p),
        created_at=p.created_at.isoformat() if p.created_at else None,
    )


# --- assignees -----------------------------------------------------------------------


async def _owner_id(svc: TaskService) -> UUID:
    ws_id = svc.uow.workspace_id
    ws = await svc.uow.workspaces.get(ws_id) if ws_id else None
    if ws is None:
        raise ValidationError("No workspace")
    return ws.owner_id


def _require_agent(svc: TaskService) -> UUID:
    if svc.agent_id is None:
        raise ToolError(
            "no_agent", "Only an MCP connection acts as an agent with a queue; you have none."
        )
    return svc.agent_id


async def _resolve_assignee(svc: TaskService, value: str) -> str:
    """An assignee in words as ``agent:<id>``, ``user:<id>``, or ``none``."""
    v = value.strip()
    low = v.lower()
    if low in ("none", "unassigned", ""):
        return "none"
    if low == "me":
        return f"agent:{_require_agent(svc)}"
    owner = await _owner_id(svc)
    if low == "owner" or low in (f"user:{owner}", str(owner)):
        return f"user:{owner}"
    agents = await svc.uow.agents.list()
    bare = low.removeprefix("agent:")
    for a in agents:
        if str(a.id) == bare:
            return f"agent:{a.id}"
    named = [a for a in agents if a.name.lower() == low]
    if len(named) == 1:
        return f"agent:{named[0].id}"
    raise ValidationError("Unknown assignee; use 'me', 'owner', or an agent from get_overview")


def _assignee_fields(ref: str) -> dict[str, Any]:
    kind, _, value = ref.partition(":")
    return {
        "assignee_user_id": UUID(value) if kind == "user" else None,
        "assignee_agent_id": UUID(value) if kind == "agent" else None,
    }


# --- reads ---------------------------------------------------------------------------


async def get_overview(svc: TaskService, _: t.Empty) -> t.Overview:
    uow = svc.uow
    today = await svc.today()
    await svc.lapse_missed()
    settings = await uow.settings.get()
    open_tasks = await uow.tasks.list(TaskFilter(sort="due"))
    agents = await uow.agents.list()
    areas, projects = await uow.areas.list(), await uow.projects.list()
    archived_areas, hidden_projects = archived_homes(areas, projects)

    def project_row(p: Project) -> t.ProjectRow:
        return t.ProjectRow(
            id=p.id,
            name=p.name,
            area_id=p.area_id,
            status=p.status,
            rank=p.rank,
            target_date=p.target_date,
            description=p.description,
        )

    return t.Overview(
        today=today,
        timezone=settings.timezone,
        agent_mode=await mode_for(uow, svc.via, svc.agent_id),
        how_i_work=settings.agent_instructions,
        areas=[
            t.AreaRow(id=a.id, name=a.name, description=a.description)
            for a in areas
            if a.id not in archived_areas
        ],
        projects=[
            project_row(p)
            for p in projects
            if p.status not in ("done", "canceled") and p.id not in hidden_projects
        ],
        closed_projects=[
            project_row(p)
            for p in sorted(
                (
                    p
                    for p in projects
                    if p.status in ("done", "canceled") and p.id not in hidden_projects
                ),
                key=lambda p: str(p.updated_at or ""),
                reverse=True,
            )[:50]
        ],
        archived=[
            t.ArchivedRow(type=kind, id=x.id, name=x.name, archived_at=x.archived_at)
            for kind, rows in (("area", areas), ("project", projects))
            for x in rows
            if x.archived_at is not None
        ],
        labels=[t.LabelRow(id=lb.id, name=lb.name) for lb in await uow.labels.list()],
        overdue=[task_row(x) for x in open_tasks if x.due_date and x.due_date < today][:50],
        due_today=[task_row(x) for x in open_tasks if x.due_date == today][:50],
        needs_triage=[task_row(x) for x in open_tasks if x.needs_triage][:50],
        open_task_count=len(open_tasks),
        pending_change_count=len(await uow.pending_changes.list(PendingStatus.PENDING)),
        agents=[t.AgentRow(id=a.id, name=a.name) for a in agents],
        my_agent=next(
            (t.AgentRow(id=a.id, name=a.name) for a in agents if a.id == svc.agent_id), None
        ),
        assistant_enabled=settings.agent_enabled,
        projects_by_area=settings.projects_by_area,
        unavailable_times=[
            t.UnavailableTimeRow(
                label=u.label,
                days=u.days,
                start=u.start,
                end=u.end,
                skipped=[
                    t.SkippedDates(start=s.start, end=s.end) for s in u.skip if s.end >= today
                ],
            )
            for u in planning.read(settings).unavailable
        ],
        background_agents=[t.BackgroundAgentRow(**row) for row in _background().rows(settings)],
    )


def _background() -> Any:
    # Imported late: services.background imports this catalog.
    from slate.services import background

    return background


async def find_tasks(svc: TaskService, a: t.FindTasks) -> t.TaskList:
    who = _assignee_fields(await _resolve_assignee(svc, a.assignee)) if a.assignee else {}
    found = await svc.list(
        TaskFilter(
            **who,
            unassigned=who.get("assignee_user_id") is None
            and who.get("assignee_agent_id") is None
            and bool(a.assignee),
            q=a.q,
            project_id=a.project_id,
            area_id=a.area_id,
            label_id=a.label_id,
            needs_triage=a.needs_triage,
            habit=a.habit,
            appointment=a.appointment,
            inbox=a.inbox,
            statuses=tuple(a.status),
            due_before=a.due_before,
            due_after=a.due_after,
            deadline_before=a.deadline_before,
            has_due=a.has_due,
            recurring=a.recurring,
            updated_before=datetime.combine(a.updated_before, time(), await svc.tz())
            if a.updated_before
            else None,
            parent_id=(await svc.get(a.parent)).id if a.parent else None,
            trashed=a.trashed,
            include_archived=a.include_archived,
            include_closed=a.include_closed,
            sort=a.sort,
            limit=a.limit + 1,
        )
    )
    return t.TaskList(tasks=[task_row(x) for x in found[: a.limit]], truncated=len(found) > a.limit)


def _iso(at: Any) -> str:
    return at.isoformat() if at else ""


def _recurrence_row(task: Task) -> t.RecurrenceRow | None:
    rec = task.recurrence
    if rec is None:
        return None
    dates = [task.due_date] if task.due_date else []
    if rec.mode == RecurrenceMode.FIXED and dates:
        # The dates completing each run on its day would move to, by the same rule
        # complete() uses, so COUNT and UNTIL end the list where the series ends.
        runs = task.completed_runs
        while len(dates) < NEXT_DATES:
            runs += 1
            nxt = next_due(
                rec,
                current_due=dates[-1],
                completed_on=dates[-1],
                today=dates[-1],
                completed_runs=runs,
            )
            if nxt is None:
                break
            dates.append(nxt)
    return t.RecurrenceRow(
        rrule=rec.rrule,
        mode=rec.mode.value,
        dtstart=rec.dtstart,
        time=rec.time,
        text=rec.text,
        next_dates=dates,
    )


NEXT_DATES = 3


async def get_task(svc: TaskService, a: t.TaskRef) -> t.TaskDetail:
    task = await svc.get(a.ref)
    subs = await svc.list(TaskFilter(parent_id=task.id, include_closed=True))
    comments = await svc.uow.comments.list_for_task(task.id)
    activity = await svc.uow.activity.list_for_task(task.id)
    streak = await svc.streak(task)
    return t.TaskDetail(
        **task_row(task).__dict__,
        description=task.description,
        subtasks=[task_row(s) for s in subs],
        comments=[
            t.CommentRow(
                id=c.id,
                body=c.body,
                created_at=_iso(c.created_at),
                by=f"agent:{c.agent_id}" if c.agent_id else c.via,
            )
            for c in comments[-20:]
        ],
        timezone=(await svc.uow.settings.get()).timezone,
        recurrence=_recurrence_row(task),
        streak=t.StreakRow(current=streak[0], best=streak[1]) if streak else None,
        activity=[
            t.ActivityRow(kind=x.kind, data=json.dumps(x.data), created_at=_iso(x.created_at))
            for x in activity[-20:]
        ],
    )


async def my_queue(svc: TaskService, _: t.Empty) -> t.TaskList:
    limit = 100
    found = await svc.list(
        TaskFilter(assignee_agent_id=_require_agent(svc), sort="rank", limit=limit + 1)
    )
    return t.TaskList(tasks=[task_row(x) for x in found[:limit]], truncated=len(found) > limit)


async def list_pending_changes(svc: TaskService, a: t.ListPendingChanges) -> t.PendingList:
    status = None if a.status == "all" else PendingStatus(a.status)
    rows = await svc.uow.pending_changes.list(status)
    # Newest first, so the limit keeps what is most likely still relevant.
    return t.PendingList(pending_changes=[_pending_row(p) for p in reversed(rows)][: a.limit])


async def list_activity(svc: TaskService, a: t.ListActivity) -> t.AuditList:
    item = a.item
    if item and item.upper().startswith("SLT-"):
        item = str((await svc.get(item)).id)
    found = await svc.uow.audit.list(
        AuditFilter(
            item_id=item, action=a.action, actor_type=a.actor_type, since=a.since, limit=a.limit
        )
    )
    found = [e for e in found if e.action.split(".", 1)[0] not in audit_log.PRIVATE_FAMILIES]
    undone = {r.reverses_id for r in await svc.uow.audit.reversals([e.id for e in found])}
    return t.AuditList(
        entries=[
            t.AuditRow(
                id=e.id,
                seq=e.seq,
                occurred_at=e.occurred_at.isoformat() if e.occurred_at else "",
                action=e.action,
                actor_type=e.actor_type,
                actor_name=e.actor_name,
                source=e.source,
                group_id=e.group_id,
                target_type=e.target_type,
                target_label=e.target_label,
                item_id=e.item_id,
                changes=json.dumps(e.changes, ensure_ascii=False),
                reverses_id=e.reverses_id,
                undone=e.id in undone,
            )
            for e in found
        ]
    )


# --- writes: tasks -------------------------------------------------------------------


async def _check_refs(svc: TaskService, f: t.TaskFields) -> None:
    uow = svc.uow
    if f.project_id and await uow.projects.get(f.project_id) is None:
        raise ValidationError("Unknown project_id; read get_overview for ids")
    if f.area_id and await uow.areas.get(f.area_id) is None:
        raise ValidationError("Unknown area_id; read get_overview for ids")
    for lid in f.label_ids or []:
        if await uow.labels.get(lid) is None:
            raise ValidationError("Unknown label id; read get_overview for ids")


async def _prepare_task(svc: TaskService, f: t.TaskFields) -> t.TaskFields:
    """Check one task and resolve its words to fields, so the stored draft is exact."""
    update: dict[str, Any] = {}
    if f.ref is not None:
        update["ref"] = task_key((await svc.get(f.ref)).number or 0)
    elif not (f.title or "").strip():
        raise ValidationError("A new task needs a title")
    if f.parent is not None:
        if f.clear_parent:
            raise ValidationError("Send parent or clear_parent, not both")
        parent = await svc.get(f.parent)
        if parent.parent_id is not None:
            raise ValidationError("Subtasks can only be one level deep")
        update["parent"] = task_key(parent.number or 0)
    await _check_refs(svc, f)
    if f.due_string:
        parsed = await svc.parse_schedule(f.due_string)
        if parsed.error:
            raise ValidationError(
                f"due_string {f.due_string!r} is not one date phrase; send one such as "
                "'fri', '12/4', or 'dec 4 5pm'"
            )
        if parsed.recurrence is not None:
            update["repeat_string"] = f.due_string
        elif parsed.due is not None:
            update["due_date"], update["due_time"] = parsed.due.date, parsed.due.time
        update["due_string"] = None
    if f.deadline:
        parsed = await svc.parse_schedule(f.deadline)
        day = parsed.due
        if day is None or day.time is not None or parsed.recurrence is not None:
            raise ValidationError(
                f"deadline {f.deadline!r} is not one date; send one such as 'fri', "
                "'12/4', or '2027-01-15', with no time"
            )
        update["deadline"] = day.date.isoformat()
    if f.assignee is not None:
        update["assignee"] = await _resolve_assignee(svc, f.assignee)
    repeat = update.get("repeat_string") or f.repeat_string
    if repeat and f.clear_repeat:
        raise ValidationError("Send repeat_string or clear_repeat, not both")
    if repeat:
        parsed = await svc.parse_schedule(repeat)
        if parsed.recurrence is None:
            raise ValidationError("Could not read the repeat rule")
    out = f.model_copy(update=update)
    if "due_string" in out.model_fields_set and out.due_string is None:
        out.model_fields_set.discard("due_string")
    return out


async def _save_one(svc: TaskService, f: t.TaskFields) -> Task:
    f = await _prepare_task(svc, f)
    recurrence = None
    if f.repeat_string:
        recurrence = (await svc.parse_schedule(f.repeat_string)).recurrence
    parent_id = (await svc.get(f.parent)).id if f.parent else None
    if f.ref is None:
        return await svc.create(
            Task(
                title=(f.title or "").strip(),
                description=f.description or "",
                habit=bool(f.habit),
                appointment=bool(f.appointment),
                location=f.location or "",
                people=list(f.people or []),
                status=f.status or TaskStatus.TODO,
                priority=f.priority or 0,
                project_id=f.project_id,
                area_id=f.area_id,
                label_ids=list(f.label_ids or []),
                parent_id=parent_id,
                due_date=None if f.clear_due else f.due_date,
                due_time=None if f.clear_due else f.due_time,
                deadline=date.fromisoformat(f.deadline) if f.deadline else None,
                duration_minutes=f.duration_minutes or None,
                recurrence=recurrence,
                **_assignee_fields(f.assignee or "none"),
            )
        )
    sent = f.model_fields_set
    simple = (
        "title",
        "description",
        "needs_triage",
        "habit",
        "appointment",
        "location",
        "people",
        "status",
        "priority",
        "project_id",
        "area_id",
        "label_ids",
    )
    changes: dict[str, Any] = {k: getattr(f, k) for k in simple if k in sent}
    for many in ("label_ids", "people"):
        if many in changes:
            changes[many] = list(changes[many] or [])
    if "location" in changes:
        changes["location"] = changes["location"] or ""
    for flag in ("needs_triage", "habit", "appointment"):
        if changes.get(flag, False) is None:
            del changes[flag]
    if f.parent or f.clear_parent:
        changes["parent_id"] = parent_id
    if "due_date" in sent:
        changes["due_date"] = f.due_date
        changes["due_time"] = f.due_time
    if f.clear_due:
        changes["due_date"] = changes["due_time"] = None
    if "deadline" in sent and f.deadline is not None:
        changes["deadline"] = date.fromisoformat(f.deadline) if f.deadline else None
    if "duration_minutes" in sent:
        changes["duration_minutes"] = f.duration_minutes or None
    if recurrence is not None:
        changes["recurrence"] = recurrence
    if f.clear_repeat:
        changes["recurrence"] = None
    if "assignee" in sent:
        changes.update(_assignee_fields(f.assignee or "none"))
    return await svc.update(f.ref, changes)


async def save_tasks(svc: TaskService, a: t.SaveTasks) -> t.WriteResult:
    saved = [await _save_one(svc, f) for f in a.tasks]
    made = sum(1 for f in a.tasks if f.ref is None)
    return t.WriteResult(
        outcome="applied",
        summary=f"Saved {len(saved)} task(s): {made} new, {len(saved) - made} updated",
        tasks=[task_row(x) for x in saved],
    )


async def _prepare_save_tasks(svc: TaskService, a: t.SaveTasks) -> t.SaveTasks:
    return t.SaveTasks(tasks=[await _prepare_task(svc, f) for f in a.tasks])


async def _drafts_save_tasks(svc: TaskService, a: t.SaveTasks) -> list[Draft]:
    out: list[Draft] = []
    for f in a.tasks:
        if f.ref is None:
            kind = "appointment" if f.appointment else "habit" if f.habit else "task"
            summary = f"New {kind}: {f.title}"
        else:
            summary = f"Update {f.ref}: {f.title or (await svc.get(f.ref)).title}"
        out.append((summary, t.SaveTasks(tasks=[f])))
    return out


def _one_task(verb: str) -> Callable[[TaskService, t.TaskRef], Awaitable[list[Draft]]]:
    async def drafts(svc: TaskService, a: t.TaskRef) -> list[Draft]:
        task = await svc.get(a.ref)
        return [(f"{verb} {task_key(task.number or 0)}: {task.title}", a)]

    return drafts


async def _prepare_ref(svc: TaskService, a: t.TaskRef) -> t.TaskRef:
    return t.TaskRef(ref=task_key((await svc.get(a.ref)).number or 0))


async def complete_task(svc: TaskService, a: t.TaskRef) -> t.WriteResult:
    task = await svc.complete(a.ref)
    note = f", next due {task.due_date}" if not task.is_closed and task.due_date else ""
    return t.WriteResult(
        outcome="applied",
        summary=f"Completed {task_key(task.number or 0)}{note}",
        tasks=[task_row(task)],
    )


async def claim(svc: TaskService, a: t.TaskRef) -> t.WriteResult:
    task = await svc.update(
        a.ref,
        {
            "assignee_agent_id": _require_agent(svc),
            "assignee_user_id": None,
            "status": TaskStatus.IN_PROGRESS,
        },
    )
    return t.WriteResult(
        outcome="applied", summary=f"Claimed {task_key(task.number or 0)}", tasks=[task_row(task)]
    )


async def _prepare_claim(svc: TaskService, a: t.TaskRef) -> t.TaskRef:
    _require_agent(svc)
    return await _prepare_ref(svc, a)


async def reopen_task(svc: TaskService, a: t.TaskRef) -> t.WriteResult:
    task = await svc.reopen(a.ref)
    return t.WriteResult(
        outcome="applied", summary=f"Reopened {task_key(task.number or 0)}", tasks=[task_row(task)]
    )


async def delete_task(svc: TaskService, a: t.TaskRef) -> t.WriteResult:
    task = await svc.get(a.ref)
    await svc.delete(task.id)
    return t.WriteResult(
        outcome="applied", summary=f"Moved {task_key(task.number or 0)} to the Trash"
    )


async def _in_trash(svc: TaskService, ref: str) -> Task:
    key = parse_task_ref(ref)
    for x in await svc.uow.tasks.list(TaskFilter(trashed=True)):
        if key in (x.id, x.number):
            return x
    raise NotFoundError("task in the Trash")


async def _prepare_restore(svc: TaskService, a: t.TaskRef) -> t.TaskRef:
    return t.TaskRef(ref=task_key((await _in_trash(svc, a.ref)).number or 0))


async def restore_task(svc: TaskService, a: t.TaskRef) -> t.WriteResult:
    task = await svc.restore(a.ref)
    return t.WriteResult(
        outcome="applied", summary=f"Restored {task_key(task.number or 0)}", tasks=[task_row(task)]
    )


async def _drafts_restore(svc: TaskService, a: t.TaskRef) -> list[Draft]:
    task = await _in_trash(svc, a.ref)
    return [(f"Restore {task_key(task.number or 0)} from the Trash: {task.title}", a)]


async def _drafts_delete(svc: TaskService, a: t.TaskRef) -> list[Draft]:
    task = await svc.get(a.ref)
    subs = await svc.list(TaskFilter(parent_id=task.id, include_closed=True))
    comments = (await svc.uow.comments.count_by_task([task.id])).get(task.id, 0)
    summary = f"Delete {task_key(task.number or 0)}: {task.title}"
    if subs or comments:
        summary += f" (with {len(subs)} subtask(s) and {comments} comment(s))"
    return [(summary, a)]


async def add_comment(svc: TaskService, a: t.AddComment) -> t.WriteResult:
    task = await svc.get(a.ref)
    await svc.add_comment(task.id, a.body)
    return t.WriteResult(outcome="applied", summary=f"Commented on {task_key(task.number or 0)}")


async def _prepare_comment(svc: TaskService, a: t.AddComment) -> t.AddComment:
    return a.model_copy(update={"ref": task_key((await svc.get(a.ref)).number or 0)})


async def _drafts_comment(svc: TaskService, a: t.AddComment) -> list[Draft]:
    return [(f"Comment on {a.ref}: {a.body[:200]}", a)]


async def merge_tasks(svc: TaskService, a: t.MergeTasks) -> t.WriteResult:
    keep, dup = await svc.get(a.keep), await svc.get(a.duplicate)
    if keep.id == dup.id:
        raise ValidationError("An item cannot be merged into itself")
    keep_key, dup_key = task_key(keep.number or 0), task_key(dup.number or 0)
    labels = list(dict.fromkeys([*keep.label_ids, *dup.label_ids]))
    if labels != keep.label_ids:
        keep = await svc.update(keep.id, {"label_ids": labels})
    note = f"Merged in {dup_key}: {dup.title}"
    if dup.description.strip():
        note += f"\n\n{dup.description.strip()}"
    await svc.add_comment(keep.id, note)
    await svc.add_comment(dup.id, f"Merged into {keep_key}")
    if not dup.is_closed:
        dup = await svc.update(dup.id, {"status": TaskStatus.CANCELED})
    return t.WriteResult(
        outcome="applied",
        summary=f"Merged {dup_key} into {keep_key}",
        tasks=[task_row(keep), task_row(dup)],
    )


async def _prepare_merge(svc: TaskService, a: t.MergeTasks) -> t.MergeTasks:
    keep, dup = await svc.get(a.keep), await svc.get(a.duplicate)
    return t.MergeTasks(keep=task_key(keep.number or 0), duplicate=task_key(dup.number or 0))


async def _drafts_merge(svc: TaskService, a: t.MergeTasks) -> list[Draft]:
    dup = await svc.get(a.duplicate)
    return [(f"Merge {a.duplicate} ({dup.title}) into {a.keep}", a)]


async def merge_undo(svc: TaskService, a: t.MergeTasks) -> dict[str, Any]:
    """What reverts ``merge_tasks(a)``, taken before it runs: a save_tasks input."""
    keep, dup = await svc.get(a.keep), await svc.get(a.duplicate)
    return {
        "tool": "save_tasks",
        "input": {
            "tasks": [
                {"ref": task_key(keep.number or 0), "label_ids": [str(x) for x in keep.label_ids]},
                {"ref": task_key(dup.number or 0), "status": str(dup.status)},
            ]
        },
    }


# --- writes: order ---------------------------------------------------------------------


async def _prepare_rank_task(svc: TaskService, a: t.RankTask) -> t.RankTask:
    if sum(x is not None for x in (a.before, a.after, a.place)) != 1:
        raise ValidationError("Give one of before, after, or place")
    task = await svc.get(a.ref)
    anchor_ref = a.before or a.after
    anchor = await svc.get(anchor_ref) if anchor_ref else None
    if a.order == "project" and task.project_id is None:
        raise ValidationError("This item is in no project; use order overall")
    if a.order == "project" and anchor is not None and anchor.project_id != task.project_id:
        raise ValidationError("before and after must name an item in the same project")
    key = lambda x: task_key(x.number or 0)  # noqa: E731
    return a.model_copy(
        update={
            "ref": key(task),
            "before": key(anchor) if anchor and a.before else None,
            "after": key(anchor) if anchor and a.after else None,
        }
    )


def _rank_words(a: t.RankTask | t.RankProject, name: str) -> str:
    where = a.place or (f"before {a.before}" if a.before else f"after {a.after}")
    return f"Move {name} to the {where}" if a.place else f"Move {name} {where}"


async def rank_task(svc: TaskService, a: t.RankTask) -> t.WriteResult:
    task = await svc.rank(a.ref, order=a.order, before=a.before, after=a.after, place=a.place)
    order = "in its project" if a.order == "project" else "overall"
    return t.WriteResult(
        outcome="applied",
        summary=f"{_rank_words(a, task_key(task.number or 0))} {order}",
        tasks=[task_row(task)],
    )


async def _drafts_rank_task(svc: TaskService, a: t.RankTask) -> list[Draft]:
    task = await svc.get(a.ref)
    order = "in its project" if a.order == "project" else "overall"
    return [(f"{_rank_words(a, a.ref)} {order}: {task.title}", a)]


async def _prepare_rank_project(svc: TaskService, a: t.RankProject) -> t.RankProject:
    if sum(x is not None for x in (a.before, a.after, a.place)) != 1:
        raise ValidationError("Give one of before, after, or place")
    for pid in (a.id, a.before, a.after):
        if pid is not None and await svc.uow.projects.get(pid) is None:
            raise NotFoundError("project")
    return a


async def rank_project(svc: TaskService, a: t.RankProject) -> t.WriteResult:
    p = await svc.rank_project(a.id, before=a.before, after=a.after, place=a.place)
    return t.WriteResult(outcome="applied", summary=f"Moved project {p.name}")


async def _drafts_rank_project(svc: TaskService, a: t.RankProject) -> list[Draft]:
    projects = {p.id: p.name for p in await svc.uow.projects.list()}
    where = a.place or (
        f"before {projects.get(a.before, '')}" if a.before else f"after {projects.get(a.after, '')}"
    )
    verb = "to the" if a.place else ""
    return [(" ".join(f"Move project {projects.get(a.id, '')} {verb} {where}".split()), a)]


# --- writes: projects, areas, labels -----------------------------------------------------


def _fields(a: BaseModel, *names: str) -> dict[str, Any]:
    return {n: getattr(a, n) for n in names if n in a.model_fields_set}


async def _prepare_project(svc: TaskService, a: t.SaveProject) -> t.SaveProject:
    if a.id is not None and await svc.uow.projects.get(a.id) is None:
        raise NotFoundError("project")
    if a.id is None and not a.name:
        raise ValidationError("A new project needs a name")
    if a.area_id and await svc.uow.areas.get(a.area_id) is None:
        raise ValidationError("Unknown area_id; read get_overview for ids")
    return a


async def save_project(svc: TaskService, a: t.SaveProject) -> t.WriteResult:
    await _prepare_project(svc, a)
    fields = _fields(a, "name", "area_id", "status", "description", "target_date", "color")
    if a.id is None:
        p = await svc.uow.projects.add(Project(**fields))
    else:
        p = await svc.uow.projects.get(a.id)
        assert p is not None
        for k, v in fields.items():
            # A null area, deadline, or color clears it; a null name or status changes nothing.
            if v is not None or k in ("area_id", "target_date", "color"):
                setattr(p, k, v if k != "description" else (v or ""))
        p = await svc.uow.projects.update(p)
    return t.WriteResult(outcome="applied", summary=f"Saved project {p.name}")


async def _prepare_named(repo_name: str, svc: TaskService, a: Any) -> Any:
    if a.id is not None and await getattr(svc.uow, repo_name).get(a.id) is None:
        raise NotFoundError(repo_name)
    if a.id is None and not a.name:
        raise ValidationError("A name is required")
    return a


def _save_named(repo_name: str, cls: type, label: str) -> Callable[..., Awaitable[t.WriteResult]]:
    async def run(svc: TaskService, a: Any) -> t.WriteResult:
        await _prepare_named(repo_name, svc, a)
        repo = getattr(svc.uow, repo_name)
        fields = _fields(a, "name", "color", "description")
        if a.id is None:
            e = await repo.add(cls(**{k: v for k, v in fields.items() if v is not None}))
        else:
            e = await repo.get(a.id)
            for k, v in fields.items():
                if v is not None:
                    setattr(e, k, v)
            e = await repo.update(e)
        return t.WriteResult(outcome="applied", summary=f"Saved {label} {e.name}")

    return run


def _drafts_named(label: str) -> Callable[..., Awaitable[list[Draft]]]:
    async def drafts(svc: TaskService, a: Any) -> list[Draft]:
        verb = "New" if a.id is None else "Update"
        return [(f"{verb} {label}: {a.name or ''}".strip(), a)]

    return drafts


async def _same(svc: TaskService, a: Any) -> Any:
    return a


async def _archivable(svc: TaskService, a: t.ArchiveRecord) -> Project | Area:
    repo = svc.uow.projects if a.type == "project" else svc.uow.areas
    found = await repo.get(a.id)
    if found is None:
        raise NotFoundError(a.type)
    return found


async def _prepare_archive(svc: TaskService, a: t.ArchiveRecord) -> t.ArchiveRecord:
    await _archivable(svc, a)
    return a


async def archive_record(svc: TaskService, a: t.ArchiveRecord) -> t.WriteResult:
    found = await svc.set_archived(a.type, a.id, a.archived)
    verb = "Archived" if a.archived else "Unarchived"
    return t.WriteResult(outcome="applied", summary=f"{verb} {a.type} {found.name}")


async def _drafts_archive(svc: TaskService, a: t.ArchiveRecord) -> list[Draft]:
    found = await _archivable(svc, a)
    return [(f"{'Archive' if a.archived else 'Unarchive'} {a.type}: {found.name}", a)]


# --- writes: comments and deletes -------------------------------------------------


async def _comment(svc: TaskService, comment_id: UUID) -> Any:
    c = await svc.uow.comments.get(comment_id)
    if c is None:
        raise NotFoundError("comment")
    return c


async def _prepare_edit_comment(svc: TaskService, a: t.EditComment) -> t.EditComment:
    await _comment(svc, a.id)
    return a


async def edit_comment(svc: TaskService, a: t.EditComment) -> t.WriteResult:
    c = await _comment(svc, a.id)
    c.body = a.body
    await svc.uow.comments.update(c)
    return t.WriteResult(outcome="applied", summary="Edited the comment")


async def _drafts_edit_comment(svc: TaskService, a: t.EditComment) -> list[Draft]:
    c = await _comment(svc, a.id)
    task = await svc.uow.tasks.get(c.task_id)
    key = task_key(task.number or 0) if task else "an item"
    return [(f"Edit comment on {key}: {a.body[:200]}", a)]


async def _record(svc: TaskService, a: t.DeleteRecord) -> tuple[str, Any]:
    """The record to delete and its name."""
    uow = svc.uow
    repo = {"project": uow.projects, "area": uow.areas, "label": uow.labels}.get(a.type)
    found = await (repo.get(a.id) if repo else uow.comments.get(a.id))
    if found is None:
        raise NotFoundError(a.type)
    return (found.body[:200] if isinstance(found, Comment) else found.name), found


async def _prepare_delete_record(svc: TaskService, a: t.DeleteRecord) -> t.DeleteRecord:
    await _record(svc, a)
    return a


async def delete_record(svc: TaskService, a: t.DeleteRecord) -> t.WriteResult:
    name, found = await _record(svc, a)
    uow = svc.uow
    repo = {
        "project": uow.projects,
        "area": uow.areas,
        "label": uow.labels,
        "comment": uow.comments,
    }[a.type]
    await repo.delete(found.id)
    return t.WriteResult(outcome="applied", summary=f"Deleted {a.type} {name}")


_DELETE_NOTES = {
    "project": " (its items stay, without a project)",
    "area": " (its projects and items stay, without an area)",
    "label": " (it comes off every item)",
    "comment": "",
}


async def _drafts_delete_record(svc: TaskService, a: t.DeleteRecord) -> list[Draft]:
    name, _ = await _record(svc, a)
    return [(f"Delete {a.type} {name}{_DELETE_NOTES[a.type]}", a)]


# --- writes: settings and background agents (always reviewed) ------------------------------


async def _prepare_settings(svc: TaskService, a: t.SaveSettings) -> t.SaveSettings:
    if all(v is None for v in a.model_dump().values()):
        raise ValidationError("Send at least one setting")
    if a.timezone is not None:
        try:
            ZoneInfo(a.timezone)
        except (ZoneInfoNotFoundError, ValueError):
            raise ValidationError("Unknown time zone; send an IANA name") from None
    if a.skip_unavailable:
        _skipped(planning.read(await svc.uow.settings.get()), a.skip_unavailable)
    return a


def _skipped(plan: planning.Planning, asks: list[t.SkipUnavailable]) -> planning.Planning:
    """``plan`` with each skip added to, or taken off, the unavailable times it names."""
    for ask in asks:
        named = [u for u in plan.unavailable if u.label.lower() == ask.label.strip().lower()]
        if not named:
            raise ValidationError(
                f"No unavailable time is called {ask.label}; read get_overview's unavailable_times"
            )
        if ask.end < ask.start:
            raise ValidationError("A skip ends on or after the day it starts")
        skip = planning.Skip(start=ask.start, end=ask.end)
        has = [u for u in named if skip in u.skip]
        if ask.remove:
            if not has:
                raise ValidationError(
                    f"{ask.label} has no skip on exactly those dates; read get_overview's skipped"
                )
            for u in has:
                u.skip.remove(skip)
            continue
        if len(has) == len(named):
            raise ValidationError(f"{ask.label} is already skipped on those dates")
        for u in named:
            if skip in u.skip:
                continue
            if len(u.skip) >= 20:
                raise ValidationError(f"{ask.label} has 20 skips already; remove one first")
            u.skip.append(skip)
    return plan


async def save_settings(svc: TaskService, a: t.SaveSettings) -> t.WriteResult:
    await _prepare_settings(svc, a)
    s = await svc.uow.settings.get()
    if a.how_i_work is not None:
        s.agent_instructions = a.how_i_work
    if a.timezone is not None:
        s.timezone = a.timezone
    if a.assistant_enabled is not None:
        s.agent_enabled = a.assistant_enabled
    if a.projects_by_area is not None:
        s.projects_by_area = a.projects_by_area
    if a.skip_unavailable:
        s.planning = planning.stored(
            _skipped(planning.read(s), a.skip_unavailable), await svc.today()
        )
    await svc.uow.settings.save(s)
    if a.timezone is not None:
        # Daily agents run at an hour in this zone; their schedule is held in memory.
        container = getattr(svc, "container", None)
        if container is not None:
            await container.refresh_background(svc.uow.workspace_id)
    return t.WriteResult(outcome="applied", summary="Saved settings")


async def _drafts_settings(svc: TaskService, a: t.SaveSettings) -> list[Draft]:
    parts = []
    if a.how_i_work is not None:
        parts.append("rewrite How I work")
    if a.timezone is not None:
        parts.append(f"set the time zone to {a.timezone}")
    if a.assistant_enabled is not None:
        parts.append(f"turn the assistant {'on' if a.assistant_enabled else 'off'}")
    if a.projects_by_area is not None:
        grouped = "under their areas" if a.projects_by_area else "as one list"
        parts.append(f"list sidebar projects {grouped}")
    for ask in a.skip_unavailable or []:
        dates = (
            f"on {_day(ask.start)}"
            if ask.start == ask.end
            else f"from {_day(ask.start)} to {_day(ask.end)}"
        )
        parts.append(
            f"stop skipping {ask.label} {dates}" if ask.remove else f"skip {ask.label} {dates}"
        )
    return [("Settings: " + ", ".join(parts), a)]


def _day(d: date) -> str:
    return f"{d:%a} {d:%b} {d.day}"


def _agent_info(key: str) -> Any:
    info = _background().AGENTS.get(key)
    if info is None:
        raise ValidationError("Unknown background agent; read get_overview's background_agents")
    return info


async def _prepare_background(svc: TaskService, a: t.SaveBackgroundAgent) -> t.SaveBackgroundAgent:
    info = _agent_info(a.key)
    if not a.model_fields_set - {"key"}:
        raise ValidationError("Send enabled, mode, trigger, hour, or instructions")
    if a.trigger == "save" and info.schedule_only:
        raise ValidationError(f"{info.name} runs once a day only; send hour to change when")
    if a.instructions is not None and not info.instructed:
        raise ValidationError(f"{info.name} takes no instructions of its own; it reads How I work")
    return a


async def save_background_agent(svc: TaskService, a: t.SaveBackgroundAgent) -> t.WriteResult:
    await _prepare_background(svc, a)
    container = _container(svc)
    ws = svc.uow.workspace_id
    # configure() saves in its own transaction, as the Settings page does.
    await _background().configure(
        container,
        ws,
        a.key,
        enabled=a.enabled,
        mode=a.mode,
        trigger=a.trigger,
        hour=a.hour,
        instructions=a.instructions,
    )
    await container.refresh_background(ws)
    return t.WriteResult(outcome="applied", summary=f"Saved {_agent_info(a.key).name}")


async def _drafts_background(svc: TaskService, a: t.SaveBackgroundAgent) -> list[Draft]:
    parts = []
    if a.enabled is not None:
        parts.append("on" if a.enabled else "off")
    if a.mode is not None:
        parts.append(f"mode {a.mode}")
    if a.trigger == "save":
        parts.append("runs after changes")
    elif a.trigger == "schedule" or a.hour is not None:
        parts.append("runs daily" + (f" at {a.hour}:00" if a.hour is not None else ""))
    if a.instructions is not None:
        parts.append("new instructions")
    return [(f"{_agent_info(a.key).name}: {', '.join(parts)}", a)]


async def _prepare_agent_ref(svc: TaskService, a: t.BackgroundAgentRef) -> t.BackgroundAgentRef:
    _agent_info(a.key)
    return a


async def run_background_agent(svc: TaskService, a: t.BackgroundAgentRef) -> t.WriteResult:
    name = _agent_info(a.key).name
    out = await _background().run_agent(_container(svc), svc.uow.workspace_id, a.key)
    skipped = out.get("skipped")
    why = {
        "off": "it is off",
        "no_key": "there is no AI key",
        "failed": "the AI provider did not answer",
        "bulk": "the new items were a bulk add",
    }
    summary = (
        f"{name} did not run: {why.get(skipped, skipped)}"
        if skipped
        else f"{name} proposed {out['proposed']} and applied {out['applied']} change(s)"
    )
    return t.WriteResult(
        outcome="applied",
        summary=summary,
        detail={"proposed": out["proposed"], "applied": out["applied"]},
    )


async def _drafts_run(svc: TaskService, a: t.BackgroundAgentRef) -> list[Draft]:
    return [(f"Run {_agent_info(a.key).name} now", a)]


# --- the calendar, and what got done -----------------------------------------------------


MAX_RANGE_DAYS = 92
MAX_ROWS = 300


def _calendars() -> Any:
    # Imported late: services.calendars reaches the Container, which imports this catalog.
    from slate.services import calendars

    return calendars


def _range(a: t.DateRange) -> None:
    if a.end < a.start:
        raise ValidationError("end is before start")
    if (a.end - a.start).days > MAX_RANGE_DAYS:
        raise ValidationError(f"Ask for at most {MAX_RANGE_DAYS} days at a time")


def _token(*parts: str | None) -> str:
    """An id for a calendar or an event. What the calendar server calls it is inside,
    encoded, so an agent hands it back without reading it."""
    return base64.urlsafe_b64encode(json.dumps(parts).encode()).decode().rstrip("=")


def _untoken(value: str, size: int, what: str) -> list[Any]:
    try:
        parts = json.loads(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)))
    except ValueError:
        parts = None
    if not isinstance(parts, list) or len(parts) != size:
        raise ValidationError(f"Unknown {what}")
    return parts


async def _slate_blocks(svc: TaskService, start: date, end: date) -> list[tuple[Task, date]]:
    """Open items that are blocks on the calendar in [start, end]: those with a due time
    and a duration, on their due date and on the later dates a fixed repeat falls on."""
    today = await svc.today()
    out: list[tuple[Task, date]] = []
    for task in await svc.list(TaskFilter(has_due=True, due_before=end)):
        if task.due_date is None or not (task.due_time and task.duration_minutes):
            continue
        if task.due_date >= start:
            out.append((task, task.due_date))
        if task.recurrence is not None:
            later = max(start, task.due_date + timedelta(days=1), today + timedelta(days=1))
            out += [(task, d) for d in occurrences(task.recurrence, start=later, end=end)]
    return out


async def find_events(svc: TaskService, a: t.DateRange) -> t.EventList:
    _range(a)
    found, errors = await _calendars().list_events(_container(svc), svc.uow, a.start, a.end)
    rows = [
        t.EventRow(
            source="calendar",
            title=e.title,
            date=e.date,
            start=e.start,
            minutes=e.minutes,
            all_day=e.all_day,
            repeating=e.repeating,
            calendar=e.calendar_name,
            # A repeating event is changed in its own calendar app, not from here.
            event_id=None
            if e.repeating
            else _token(str(e.account_id), e.href, e.etag, e.date.isoformat()),
        )
        for e in found
    ]
    rows += [
        t.EventRow(
            source="slate",
            title=task.title,
            date=day,
            start=task.due_time,
            minutes=task.duration_minutes or 0,
            repeating=task.recurrence is not None,
            task_key=task_key(task.number or 0),
            appointment=task.appointment,
            location=task.location or None,
        )
        for task, day in await _slate_blocks(svc, a.start, a.end)
    ]
    rows.sort(key=lambda r: (r.date, r.start or time.min))
    calendars = [
        t.CalendarRow(calendar_id=_token(str(account.id), cal["url"]), name=cal.get("name", ""))
        for account in await svc.uow.calendar_accounts.list()
        for cal in account.calendars
        if cal.get("show", True)
    ]
    return t.EventList(
        events=rows[:MAX_ROWS],
        truncated=len(rows) > MAX_ROWS,
        calendars=calendars,
        errors=[e["message"] for e in errors],
    )


def _clock(minute: int) -> time:
    minute = min(minute, 24 * 60 - 1)  # a time cannot say 24:00
    return time(minute // 60, minute % 60)


def _merged(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for lo, hi in sorted(s for s in spans if s[1] > s[0]):
        if out and lo <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], hi))
        else:
            out.append((lo, hi))
    return out


async def get_free_busy(svc: TaskService, a: t.FreeBusyIn) -> t.FreeBusy:
    _range(a)
    hours = planning.read(await svc.uow.settings.get())
    day_start, day_end = a.day_start or hours.day_start, a.day_end or hours.day_end
    if day_end <= day_start:
        raise ValidationError("day_end is not after day_start")
    found, errors = await _calendars().list_events(_container(svc), svc.uow, a.start, a.end)
    spans: dict[date, list[tuple[int, int]]] = {}
    all_day: dict[date, list[str]] = {}

    def block(day: date, at: time, minutes: int) -> None:
        lo = at.hour * 60 + at.minute
        spans.setdefault(day, []).append((lo, min(24 * 60, lo + minutes)))

    for e in found:
        if e.start is None:
            all_day.setdefault(e.date, []).append(e.title)
        else:
            block(e.date, e.start, e.minutes)
    for task, day in await _slate_blocks(svc, a.start, a.end):
        if task.due_time and task.duration_minutes:
            block(day, task.due_time, task.duration_minutes)
    first = day_start.hour * 60 + day_start.minute
    last = day_end.hour * 60 + day_end.minute
    days = []
    for i in range((a.end - a.start).days + 1):
        day = a.start + timedelta(days=i)
        taken = planning.unavailable_on(hours, day)
        for u in taken:
            spans.setdefault(day, []).append(
                (u.start.hour * 60 + u.start.minute, u.end.hour * 60 + u.end.minute)
            )
        busy = _merged(spans.get(day, []))
        free, at = [], first
        for lo, hi in busy:
            if lo > at and at < last:
                free.append((at, min(lo, last)))
            at = max(at, hi)
        if at < last:
            free.append((at, last))
        days.append(
            t.FreeBusyDay(
                date=day,
                busy=[t.Interval(start=_clock(lo), end=_clock(hi)) for lo, hi in busy],
                free=[t.Interval(start=_clock(lo), end=_clock(hi)) for lo, hi in free],
                all_day=all_day.get(day, []),
                unavailable=[
                    t.UnavailableRow(start=u.start, end=u.end, label=u.label) for u in taken
                ],
            )
        )
    return t.FreeBusy(days=days, errors=[e["message"] for e in errors])


async def find_finished(svc: TaskService, a: t.DateRange) -> t.FinishedList:
    _range(a)
    by_day = await finished_by_day(svc.uow, a.start, a.end, await svc.tz())
    rows = sorted((f for day in by_day.values() for f in day), key=lambda f: f.at)
    return t.FinishedList(
        finished=[
            t.FinishedRow(task=task_row(f.task), finished_at=f.at, due=f.due)
            for f in rows[:MAX_ROWS]
        ],
        truncated=len(rows) > MAX_ROWS,
    )


@dataclass(frozen=True)
class _Event:
    """Where a calendar write goes, and what is there now."""

    account_id: UUID
    calendar_url: str
    calendar_name: str
    href: str | None = None
    etag: str | None = None
    title: str | None = None  # the event's title on the calendar now
    when: str | None = None  # and when it is, in words
    day: date | None = None
    start: time | None = None
    minutes: int = 0


async def _calendar(svc: TaskService, account_id: Any, url: str | None, href: str | None) -> _Event:
    """The shown calendar ``url`` names, or the one ``href`` is in."""
    for account in await svc.uow.calendar_accounts.list():
        if str(account.id) != account_id:
            continue
        for cal in account.calendars:
            if cal["url"] == url or (isinstance(href, str) and href.startswith(cal["url"])):
                return _Event(account.id, cal["url"], cal.get("name", ""))
    raise ValidationError("Unknown calendar")


async def _event(svc: TaskService, event_id: str) -> _Event:
    """The event an ``event_id`` names, read again from the calendar. The title an owner
    is shown in Review is the one on the calendar, never one an agent supplied."""
    account_id, href, etag, day = _untoken(event_id, 4, "event")
    try:
        on = date.fromisoformat(day)
    except (TypeError, ValueError):
        raise ValidationError("Unknown event") from None
    at = await _calendar(svc, account_id, None, href)
    found, _ = await _calendars().list_events(_container(svc), svc.uow, on, on)
    now = next((e for e in found if e.href == href and e.account_id == at.account_id), None)
    if now is None:
        raise ValidationError("That event is no longer on the calendar")
    if now.repeating:
        raise ValidationError("Change repeating events in their own calendar app")
    when = _day(now.date) + (f" {now.start:%H:%M}" if now.start else ", all day")
    return _Event(
        at.account_id,
        at.calendar_url,
        at.calendar_name,
        href,
        etag,
        now.title,
        when,
        now.date,
        now.start,
        now.minutes,
    )


def _day(day: date) -> str:
    return f"{day:%a %b} {day.day}"


def _when(a: t.SaveEvent) -> str:
    day = _day(a.date)
    return f"{day}, all day" if a.start is None else f"{day} {a.start:%H:%M} for {a.minutes} min"


async def _event_target(svc: TaskService, a: t.SaveEvent) -> _Event:
    if (a.event_id is None) == (a.calendar_id is None):
        raise ValidationError("Send event_id to change an event, or calendar_id to add one")
    if a.event_id is not None:
        return await _event(svc, a.event_id)
    account_id, url = _untoken(a.calendar_id or "", 2, "calendar")
    return await _calendar(svc, account_id, url, None)


async def _prepare_event(svc: TaskService, a: t.SaveEvent) -> t.SaveEvent:
    await _event_target(svc, a)
    return a


async def save_event(svc: TaskService, a: t.SaveEvent) -> t.WriteResult:
    at = await _event_target(svc, a)
    await _calendars().save_event(
        _container(svc),
        svc.uow,
        account_id=at.account_id,
        calendar_url=at.calendar_url,
        href=at.href,
        etag=at.etag,
        title=a.title,
        day=a.date,
        at=a.start,
        minutes=a.minutes if a.start is not None else 24 * 60,
    )
    did = "Changed the event to" if at.href else f"Added to {at.calendar_name}:"
    return t.WriteResult(outcome="applied", summary=f"{did} {a.title}, {_when(a)}")


async def _drafts_event(svc: TaskService, a: t.SaveEvent) -> list[Draft]:
    at = await _event_target(svc, a)
    if at.href and at.title == a.title:
        return [(f"Move the event {at.title} from {at.when} to {_when(a)}", a)]
    if at.href:
        return [(f"Change the event {at.title} ({at.when}) to {a.title}, {_when(a)}", a)]
    return [(f"Add to {at.calendar_name}: {a.title}, {_when(a)}", a)]


async def _prepare_event_ref(svc: TaskService, a: t.EventRef) -> t.EventRef:
    await _event(svc, a.event_id)
    return a


async def delete_event(svc: TaskService, a: t.EventRef) -> t.WriteResult:
    at = await _event(svc, a.event_id)
    await _calendars().delete_event(
        _container(svc), svc.uow, account_id=at.account_id, href=at.href, etag=at.etag
    )
    return t.WriteResult(outcome="applied", summary=f"Deleted the event {at.title}")


async def _drafts_delete_event(svc: TaskService, a: t.EventRef) -> list[Draft]:
    at = await _event(svc, a.event_id)
    return [(f"Delete the event {at.title} ({at.when}) from {at.calendar_name}", a)]


# --- detail: what Review shows about a write ------------------------------------------
#
# Each function is a write's ``CatalogTool.detail``. It is called before the write runs,
# while what the write replaces can still be read, and answers with a ``Plan``. Undo is
# not here: it reverses the audit log entries the write made.


def _step(tool: str, input: BaseModel) -> dict[str, Any]:
    return {"tool": tool, "input": _input_json(input)}


async def _changes(svc: TaskService, old: Task, f: t.TaskFields, new: t.TaskRow) -> list[Detail]:
    """What an update changed on an item, as [{field, from, to}] in words for Review."""
    was = task_row(old)
    uow = svc.uow

    def due(r: t.TaskRow) -> str | None:
        if r.due_date is None:
            return None
        return _day(r.due_date) + (f" {r.due_time:%H:%M}" if r.due_time else "")

    async def names(repo: Any, ids: list[UUID]) -> str | None:
        found = [await repo.get(i) for i in ids]
        return ", ".join(x.name for x in found if x is not None) or None

    async def who(ref: str | None) -> str | None:
        kind, _, value = (ref or "").partition(":")
        if kind != "agent":
            return "you" if kind == "user" else None
        agent = await uow.agents.get(UUID(value))
        return agent.name if agent else "an agent"

    yes = {True: "yes", False: "no"}
    level = {0: None, 1: "Urgent", 2: "High", 3: "Medium", 4: "Low"}
    out: list[tuple[str, Any, Any]] = [
        ("title", was.title, new.title),
        ("status", str(was.status), str(new.status)),
        ("priority", level[was.priority], level[new.priority]),
        ("due", due(was), due(new)),
        ("deadline", was.deadline and _day(was.deadline), new.deadline and _day(new.deadline)),
        ("minutes", was.duration_minutes, new.duration_minutes),
        ("repeat", was.repeat, new.repeat),
        ("triage", yes[was.needs_triage], yes[new.needs_triage]),
        ("habit", yes[was.habit], yes[new.habit]),
        ("appointment", yes[was.appointment], yes[new.appointment]),
        ("place", was.location, new.location),
        ("people", ", ".join(was.people) or None, ", ".join(new.people) or None),
    ]
    if was.project_id != new.project_id:
        ids = [[x] if x else [] for x in (was.project_id, new.project_id)]
        out.append(
            ("project", await names(uow.projects, ids[0]), await names(uow.projects, ids[1]))
        )
    if was.area_id != new.area_id:
        ids = [[x] if x else [] for x in (was.area_id, new.area_id)]
        out.append(("area", await names(uow.areas, ids[0]), await names(uow.areas, ids[1])))
    if sorted(was.label_ids) != sorted(new.label_ids):
        out.append(
            (
                "labels",
                await names(uow.labels, was.label_ids),
                await names(uow.labels, new.label_ids),
            )
        )
    if was.assignee != new.assignee:
        out.append(("assignee", await who(was.assignee), await who(new.assignee)))
    if "description" in f.model_fields_set:
        out.append(("description", old.description or None, f.description or None))
    return [
        {"field": k, "from": None if a is None else str(a), "to": None if b is None else str(b)}
        for k, a, b in out
        if a != b
    ]


async def _detail_save_tasks(svc: TaskService, a: t.SaveTasks) -> Plan:
    before = await svc.get(a.tasks[0].ref) if len(a.tasks) == 1 and a.tasks[0].ref else None

    async def after(result: t.WriteResult) -> Detail:
        if before is None:
            return {}
        return {"changes": await _changes(svc, before, a.tasks[0], result.tasks[0])}

    return after


async def _detail_merge(svc: TaskService, a: t.MergeTasks) -> Plan:
    keep, dup = await svc.get(a.keep), await svc.get(a.duplicate)
    return {"task_id": str(keep.id), "duplicate_id": str(dup.id)}


async def _detail_item(svc: TaskService, a: t.TaskRef | t.AddComment) -> Plan:
    return {"task_id": str((await svc.get(a.ref)).id)}


async def _detail_edit_comment(svc: TaskService, a: t.EditComment) -> Plan:
    return {"task_id": str((await _comment(svc, a.id)).task_id)}


async def _undo_event(svc: TaskService, a: t.SaveEvent) -> Plan:
    """An event lives on the calendar server, outside the log: the steps that take it back."""
    at = await _event_target(svc, a)

    def here(href: str) -> str:
        # Where the event is once the write has run. No ETag: the write changes it, and
        # an undo reads the event again before it writes.
        return _token(str(at.account_id), href, None, a.date.isoformat())

    if at.href is not None:
        if at.day is None or at.title is None or (at.start is not None and at.minutes > 1440):
            return {"undo": []}
        was = t.SaveEvent(
            event_id=here(at.href),
            title=at.title,
            date=at.day,
            start=at.start,
            minutes=at.minutes if at.start is not None else 60,
        )
        return {"undo": [_step("save_event", was)]}
    calendars, container = _calendars(), _container(svc)
    had = {e.href for e in (await calendars.list_events(container, svc.uow, a.date, a.date))[0]}

    async def after(_: t.WriteResult) -> Detail:
        found, _errors = await calendars.list_events(container, svc.uow, a.date, a.date)
        made = [
            e
            for e in found
            if e.href not in had and e.calendar_url == at.calendar_url and e.title == a.title
        ]
        if len(made) != 1:
            return {"undo": []}
        return {"undo": [_step("delete_event", t.EventRef(event_id=here(made[0].href)))]}

    return after


# --- the Review queue ----------------------------------------------------------------------


async def review_pending_change(ctx: ToolContext, a: t.ReviewPendingChange) -> t.WriteResult:
    """Apply, dismiss, or undo a Review item for an agent.

    An agent can always dismiss its own drafts. Everything else needs the mode
    ``apply_everything``, and an agent never applies its own drafts: otherwise it
    would approve its own suggestions. ``always_review`` changes (settings and
    deletes that cannot be undone) are the owner's in every mode, and so is an undo
    that runs one: taking back a new project deletes it.
    """
    async with ctx.uow_factory(ctx.user.workspace_id) as uow:
        p = await uow.pending_changes.get(a.id)
        if p is None:
            raise NotFoundError("pending change")
        mode = await mode_for(uow, ctx.origin, ctx.agent_id)
    own = ctx.agent_id is not None and p.agent_id == ctx.agent_id
    if not (a.action == "dismiss" and own) and mode != AgentMode.APPLY_EVERYTHING:
        raise ToolError(
            "needs_apply_everything",
            "Unless your mode is Apply everything, the owner reviews changes in Slate; you "
            "can only dismiss your own.",
        )
    if a.action == "apply" and own:
        raise ToolError("owner_only", "Your own suggestions are the owner's to apply.")
    tool = TOOLS.get(p.tool)
    if a.action == "apply" and (tool is None or tool.always_review):
        raise ToolError(
            "owner_only", "Settings changes and permanent deletes are applied by the owner."
        )
    if a.action != "apply" and a.input is not None:
        raise ValidationError("input is only for apply")
    if a.action == "undo" and await _undo_needs_owner(ctx, p):
        raise ToolError(
            "owner_only", "Undoing this deletes or changes settings; the owner does that in Slate."
        )
    before = p.status
    if a.action == "apply":
        p = await apply_pending(ctx, a.id, dict(a.input) if a.input is not None else None)
    elif a.action == "dismiss":
        p = await dismiss_pending(ctx, a.id)
    else:
        p = await undo_applied(ctx, a.id)
    done = {"apply": "Applied", "dismiss": "Dismissed", "undo": "Undid"}[a.action]
    summary = f"{done}: {p.summary}" if p.status != before else f"Already {p.status}: {p.summary}"
    if a.action == "undo" and p.status == before:
        summary = f"Cannot undo ({p.status}): {p.summary}"
    return t.WriteResult(outcome="applied", summary=summary, pending_change_ids=[p.id])


async def _undo_needs_owner(ctx: ToolContext, p: PendingChange) -> bool:
    """Whether undoing ``p`` deletes for good or changes settings: the owner's call."""
    ids = (p.detail or {}).get("audit_ids")
    if not ids:
        return any(TOOLS[s["tool"]].always_review for s in _undo_recipe(p.detail))
    async with ctx.uow_factory(ctx.user.workspace_id) as uow:
        made = [e for i in ids if (e := await uow.audit.get(UUID(i))) is not None]
    return audit_log.needs_owner(made)


async def _not_queued(svc: TaskService, a: Any) -> t.WriteResult:
    raise ToolError("failed", "This tool runs directly.")


# --- the catalog ---------------------------------------------------------------------


def _all_one(summary: str) -> Callable[[TaskService, Any], Awaitable[list[Draft]]]:
    async def drafts(svc: TaskService, a: Any) -> list[Draft]:
        return [(summary, a)]

    return drafts


CATALOG: tuple[CatalogTool, ...] = (
    CatalogTool(
        "get_overview",
        "read",
        "Start here. Today's date and time zone, your mode (agent_mode), How I work (the "
        "owner's rules for naming, filing, and labeling: follow them in every write), every "
        "area and open project with ids and the owner's descriptions, every label, overdue "
        "tasks, tasks due today, the Triage queue, counts, named agents, and the background agents "
        "with their settings.",
        t.Empty,
        get_overview,
    ),
    CatalogTool(
        "find_tasks",
        "read",
        "Search and filter tasks. Open tasks only unless include_closed or status says otherwise. "
        "assignee filters by who works on it; needs_triage: true lists the Triage queue; "
        "parent lists one item's subtasks; updated_before finds stale work.",
        t.FindTasks,
        find_tasks,
    ),
    CatalogTool(
        "get_task",
        "read",
        "One task with its description, subtasks, latest comments and history, the stored repeat "
        "rule with its next dates (recurrence), and a habit's streak.",
        t.TaskRef,
        get_task,
    ),
    CatalogTool(
        "my_queue",
        "read",
        "Your queue: open items assigned to the agent you act as, in the owner's order (rank). "
        "Work these top down, claim to start one, and complete_task when done.",
        t.Empty,
        my_queue,
    ),
    CatalogTool(
        "find_events",
        "read",
        "What is on the calendar from start to end: events on the connected calendars, and "
        "open Slate items that have a time and a duration. Done items are in find_finished. "
        "Also lists the calendars save_event can add to.",
        t.DateRange,
        find_events,
    ),
    CatalogTool(
        "get_free_busy",
        "read",
        "When the owner is busy and free on each day from start to end, from the same events "
        "and Slate blocks as find_events, within the owner's planning hours and around the "
        "times they marked unavailable. Use it before giving an item a time.",
        t.FreeBusyIn,
        get_free_busy,
    ),
    CatalogTool(
        "find_finished",
        "read",
        "What got done from start to end, by when it was finished: items done for good, and "
        "each run of a repeating item or habit. For reviews of a day or a week.",
        t.DateRange,
        find_finished,
    ),
    CatalogTool(
        "list_pending_changes",
        "read",
        "The Review queue, newest first: changes agents drafted that wait for the owner "
        "(status pending), or past ones by status. applied includes every write an agent "
        "made without asking; undoable marks those review_pending_change can undo.",
        t.ListPendingChanges,
        list_pending_changes,
    ),
    CatalogTool(
        "list_activity",
        "read",
        "The audit log, newest first: who changed what (the owner, the assistant, a "
        "background agent, an MCP client, or Slate), when, and each changed field's before "
        "and after. Give item for one item's history. Keys, sign-ins, and calendar "
        "connections are left out.",
        t.ListActivity,
        list_activity,
    ),
    CatalogTool(
        "save_tasks",
        "write",
        "Create or update one or many tasks in one call (omit ref to create). Follow "
        "get_overview's how_i_work for titles, homes, and labels. Use due_string "
        "and repeat_string for dates in words; never compute dates yourself. A missing date "
        "stays empty: never default it to today. deadline is the last day it can be done, set "
        "only when the person names a hard date ('by Friday'); the due date is the day "
        "planned to work on it. duration_minutes is how long it takes; with "
        "a due time the item is a block on the calendar, and when the owner syncs a Slate "
        "calendar it goes there too, with an appointment's location and people (nobody is "
        "invited). assignee gives the item to 'me' (you), "
        "'owner' (the person), or an agent by id or name; 'none' unassigns. Each task is "
        "saved on its own: one that cannot be saved is listed in failed with its position "
        "and the reason, and the rest are saved. clear_repeat stops a repeat; leave "
        "repeat_string out to keep one.",
        t.SaveTasks,
        save_tasks,
        _prepare_save_tasks,
        _drafts_save_tasks,
        items="tasks",
        detail=_detail_save_tasks,
    ),
    CatalogTool(
        "complete_task",
        "write",
        "Complete a task. A repeating task rolls forward to its next date.",
        t.TaskRef,
        complete_task,
        _prepare_ref,
        _one_task("Complete"),
    ),
    CatalogTool(
        "claim",
        "write",
        "Start an item: assign it to you and move it to In progress. On your own items this "
        "runs at once in every mode.",
        t.TaskRef,
        claim,
        _prepare_claim,
        _one_task("Claim"),
    ),
    CatalogTool(
        "reopen_task",
        "write",
        "Reopen a done or canceled task.",
        t.TaskRef,
        reopen_task,
        _prepare_ref,
        _one_task("Reopen"),
    ),
    CatalogTool(
        "merge_tasks",
        "write",
        "Merge a duplicate into the item it repeats: the duplicate is canceled, its labels move "
        "to the kept item, and both get a comment linking them.",
        t.MergeTasks,
        merge_tasks,
        _prepare_merge,
        _drafts_merge,
        detail=_detail_merge,
    ),
    CatalogTool(
        "delete_task",
        "delete",
        "Move a task with its subtasks and comments to the Trash, where the owner can restore "
        "it for 30 days. A small change: it runs now in apply_small and apply_everything.",
        t.TaskRef,
        delete_task,
        _prepare_ref,
        _drafts_delete,
        detail=_detail_item,
    ),
    CatalogTool(
        "restore_task",
        "write",
        "Bring a task back from the Trash, with the subtasks that went with it. "
        "find_tasks with trashed lists the Trash.",
        t.TaskRef,
        restore_task,
        _prepare_restore,
        _drafts_restore,
    ),
    CatalogTool(
        "add_comment",
        "write",
        "Add a comment to a task.",
        t.AddComment,
        add_comment,
        _prepare_comment,
        _drafts_comment,
        detail=_detail_item,
    ),
    CatalogTool(
        "rank_task",
        "write",
        "Move an item in the owner's order: just before or after another item, or to the top "
        "or bottom. order overall is the ranking across every item; order project is the "
        "ranking within the item's project. Read the current order with find_tasks sort rank "
        "or project_rank. Rank replaces priority for ordering; do not set priority to reorder.",
        t.RankTask,
        rank_task,
        _prepare_rank_task,
        _drafts_rank_task,
    ),
    CatalogTool(
        "rank_project",
        "write",
        "Move a project in the owner's order of projects: just before or after another, or to "
        "the top or bottom. get_overview lists projects in this order.",
        t.RankProject,
        rank_project,
        _prepare_rank_project,
        _drafts_rank_project,
    ),
    CatalogTool(
        "save_project",
        "write",
        "Create a project (omit id) or update one. Follow get_overview's how_i_work for its "
        "name and area. The description is the owner's; change it only when asked.",
        t.SaveProject,
        save_project,
        _prepare_project,
        _drafts_named("project"),
    ),
    CatalogTool(
        "save_area",
        "write",
        "Create an area (omit id) or update one. Follow get_overview's how_i_work for its name. "
        "The description is the owner's; change it only when asked.",
        t.SaveArea,
        _save_named("areas", Area, "area"),
        lambda svc, a: _prepare_named("areas", svc, a),
        _drafts_named("area"),
    ),
    CatalogTool(
        "save_label",
        "write",
        "Create a label (omit id) or update one. Follow get_overview's how_i_work for its name.",
        t.SaveLabel,
        _save_named("labels", Label, "label"),
        lambda svc, a: _prepare_named("labels", svc, a),
        _drafts_named("label"),
    ),
    CatalogTool(
        "archive_record",
        "write",
        "Archive a project or an area, or unarchive one (archived false). Use it for "
        "finished or dormant work the owner wants out of sight but kept. Nothing inside "
        "changes: its items keep their status and history but leave Today, Upcoming, the "
        "sidebar, and other lists, and an archived area hides its projects too. "
        "Unarchiving brings everything back as it was.",
        t.ArchiveRecord,
        archive_record,
        _prepare_archive,
        _drafts_archive,
    ),
    CatalogTool(
        "edit_comment",
        "write",
        "Replace a comment's text.",
        t.EditComment,
        edit_comment,
        _prepare_edit_comment,
        _drafts_edit_comment,
        detail=_detail_edit_comment,
    ),
    CatalogTool(
        "delete_record",
        "delete",
        "Delete a project, area, label, or comment. A project's or area's items stay, "
        "without it. Always waits for the owner's approval.",
        t.DeleteRecord,
        delete_record,
        _prepare_delete_record,
        _drafts_delete_record,
        always_review=True,
    ),
    CatalogTool(
        "save_settings",
        "write",
        "Change How I work (the whole text), the time zone, the sidebar assistant's switch, "
        "or whether the sidebar lists projects under their areas, or skip an unavailable "
        "time on some dates (skip_unavailable) when the owner is free then. "
        "Always waits for the owner's approval, since it changes how every agent works.",
        t.SaveSettings,
        save_settings,
        _prepare_settings,
        _drafts_settings,
        always_review=True,
    ),
    CatalogTool(
        "save_background_agent",
        "write",
        "Turn a background agent on or off, or change its mode, when it runs, or its own "
        "instructions. Always waits for the owner's approval.",
        t.SaveBackgroundAgent,
        save_background_agent,
        _prepare_background,
        _drafts_background,
        always_review=True,
    ),
    CatalogTool(
        "run_background_agent",
        "write",
        "Run a background agent now, as Run now in Settings does. It uses the owner's AI key, "
        "and its changes land in Review by its mode. An agent that is off does not run.",
        t.BackgroundAgentRef,
        run_background_agent,
        _prepare_agent_ref,
        _drafts_run,
    ),
    CatalogTool(
        "save_event",
        "write",
        "Add an event to a connected calendar (calendar_id), or change one's title and time "
        "(event_id). Not for Slate items: give those a due time and duration with save_tasks, "
        "and Slate puts them on the calendar itself.",
        t.SaveEvent,
        save_event,
        _prepare_event,
        _drafts_event,
        detail=_undo_event,
    ),
    CatalogTool(
        "delete_event",
        "delete",
        "Delete an event from a connected calendar. Always waits for the owner.",
        t.EventRef,
        delete_event,
        _prepare_event_ref,
        _drafts_delete_event,
        always_review=True,
    ),
    CatalogTool(
        "review_pending_change",
        "write",
        "Act on a Review item from list_pending_changes: apply it (optionally with edited "
        "input), dismiss it, or undo an applied one. Needs mode apply_everything, except "
        "dismissing your own drafts, and never applies your own drafts. Settings changes "
        "and deletes that cannot be undone are the owner's to apply, and so is an undo that "
        "deletes what a write made.",
        t.ReviewPendingChange,
        _not_queued,
        direct=review_pending_change,
    ),
)

TOOLS = {tool.name: tool for tool in CATALOG}


# --- dispatch ------------------------------------------------------------------------


def _reject(e: Exception) -> ToolError:
    if isinstance(e, ToolError):
        return e
    if isinstance(e, NotFoundError):
        return ToolError("not_found", "No such record in this workspace.")
    if isinstance(e, ValidationError):
        return ToolError("invalid", str(e))
    if isinstance(e, CalendarError):
        return ToolError("calendar", e.message)
    if isinstance(e, PydanticValidationError):
        fields = sorted({".".join(map(str, x["loc"])) or "input" for x in e.errors()})
        return ToolError("invalid_arguments", f"Check {', '.join(fields)[:300]}.")
    return ToolError("failed", "The operation could not be completed.")


def _service(uow: Any, ctx: ToolContext, via: str, agent_id: UUID | None = None) -> TaskService:
    svc = ToolService(uow, ctx.clock)
    svc.via = via
    svc.agent_id = agent_id
    svc.container = ctx.container
    return svc


# Writes an agent may make on items assigned to it without review in every mode.
OWN_QUEUE_TOOLS = frozenset({"claim", "complete_task", "reopen_task", "add_comment"})
OWN_QUEUE_FIELDS = frozenset({"ref", "status", "assignee"})


async def runs_without_review(svc: TaskService, tool_name: str, args: BaseModel) -> bool:
    """Whether a prepared write from an MCP agent skips review in any mode.

    An agent works its own queue without asking: it may ``claim``,
    ``complete_task``, ``reopen_task``, ``add_comment`` on, or ``save_tasks``
    the status (and the assignee, to itself) of, items already assigned to it.
    Anything else, including any field besides status, a new item, an item
    assigned to someone else, or a mix, follows the caller's mode. Deletes never
    reach here: they always wait for approval.
    """
    agent_id = svc.agent_id
    if agent_id is None:
        return False

    async def mine(ref: str) -> bool:
        return (await svc.get(ref)).assignee_agent_id == agent_id

    if tool_name in OWN_QUEUE_TOOLS and isinstance(args, t.TaskRef | t.AddComment):
        return await mine(args.ref)
    if tool_name != "save_tasks" or not isinstance(args, t.SaveTasks):
        return False
    for f in args.tasks:
        sent = f.model_fields_set - {"source_text"}
        if f.ref is None or not sent <= OWN_QUEUE_FIELDS:
            return False
        if "assignee" in sent and f.assignee != f"agent:{agent_id}":
            return False
        if not await mine(f.ref):
            return False
    return True


async def mode_for(uow: Any, origin: str | None, agent_id: UUID | None) -> AgentMode:
    """The mode a caller's writes follow: an MCP client's own agent's, else the
    workspace's Agent mode, which is Slate's own agent's."""
    if agent_id is not None:
        agent = await uow.agents.get(agent_id)
        return agent.mode if agent is not None else AgentMode.ASK_FIRST
    if origin == "mcp":  # a connection with no agent: the safest mode
        return AgentMode.ASK_FIRST
    return (await uow.settings.get()).agent_mode


# Writes that are easy to undo, so Apply small changes runs them at once. Rewrites of
# someone's words, merges, calendar events, and Run now (which spends the owner's AI
# key) are not among them.
SMALL_TOOLS = frozenset(
    {
        "complete_task",
        "reopen_task",
        "claim",
        "restore_task",
        "delete_task",  # to the Trash, which its Undo restores
        "add_comment",
        "rank_task",
        "rank_project",
        "archive_record",  # hides, and unarchiving brings it all back
    }
)
WORDS = frozenset({"title", "description", "name"})


def is_small(tool_name: str, args: BaseModel) -> bool:
    """Whether a prepared write is a small change: one Apply small changes runs now."""
    if tool_name in SMALL_TOOLS:
        return True
    if tool_name == "save_tasks" and isinstance(args, t.SaveTasks):
        return all(f.ref is None or not f.model_fields_set & WORDS for f in args.tasks)
    if tool_name in ("save_project", "save_area", "save_label"):
        return getattr(args, "id", None) is None or not args.model_fields_set & WORDS
    return False


async def runs_now(svc: TaskService, mode: AgentMode, tool_name: str, args: BaseModel) -> bool:
    """Whether a prepared write runs now in ``mode`` rather than waiting in Review.
    ``always_review`` writes never reach here."""
    if mode == AgentMode.APPLY_EVERYTHING:
        return True
    if mode == AgentMode.APPLY_SMALL and is_small(tool_name, args):
        return True
    return await runs_without_review(svc, tool_name, args)


def _input_json(a: BaseModel) -> dict[str, Any]:
    return a.model_dump(mode="json", exclude_unset=True)


async def call_tool(ctx: ToolContext, name: str, arguments: dict[str, Any]) -> BaseModel:
    """Run one catalog tool for an agent, applying the caller's mode."""
    tool = TOOLS.get(name)
    if tool is None:
        raise ToolError("unknown_tool", "No such tool.")
    try:
        if tool.items and isinstance(arguments.get(tool.items), list):
            return await _call_each(ctx, tool, arguments[tool.items])
        args = tool.input.model_validate(arguments)
        if tool.direct is not None:
            return await tool.direct(ctx, args)
        async with ctx.uow_factory(ctx.user.workspace_id) as uow:
            svc = _service(uow, ctx, ctx.origin, ctx.agent_id)
            if tool.kind == "read":
                return await tool.run(svc, args)
            assert tool.prepare and tool.drafts
            mode = await mode_for(uow, ctx.origin, ctx.agent_id)
            args = await tool.prepare(svc, args)
            if tool.always_review or not await runs_now(svc, mode, name, args):
                ids = []
                drafts = await tool.drafts(svc, args)
                for summary, draft in drafts:
                    p = await uow.pending_changes.add(
                        PendingChange(
                            tool=name,
                            input=_input_json(draft),
                            summary=summary,
                            origin=ctx.origin,
                            created_by=ctx.user.id,
                            agent_id=ctx.agent_id,
                        )
                    )
                    ids.append(p.id)
                await uow.commit()
                return t.WriteResult(
                    outcome="pending",
                    summary=f"{len(ids)} change(s) wait for the owner to apply them in Slate",
                    pending_change_ids=ids,
                )
            summary = (await tool.drafts(svc, args))[0][0]
            result, detail = await _run(svc, tool, args)
            kept = await _keep(uow, ctx, tool, args, summary, result, detail)
            await uow.pending_changes.forget(ctx.clock.now() - timedelta(days=KEEP_DAYS))
            await uow.commit()
            return result.model_copy(update={"pending_change_ids": [kept.id]})
    except Exception as e:
        raise _reject(e) from None


# How long Review keeps what the assistant and MCP clients did, applied or undone.
KEEP_DAYS = 30


async def _run(
    svc: TaskService, tool: CatalogTool, args: BaseModel
) -> tuple[t.WriteResult, Detail]:
    """Run a write, and keep what Review shows about it and the log entries it made."""
    plan: Plan = {}
    try:
        if tool.detail is not None:
            plan = await tool.detail(svc, args)
    except Exception as e:  # the write matters more than its description
        log.warning("detail_failed", tool=tool.name, error=type(e).__name__)
    mark = svc.uow.trail.mark()
    result = await tool.run(svc, args)
    assert isinstance(result, t.WriteResult)
    if not isinstance(plan, dict):
        try:
            plan = await plan(result)
        except Exception as e:
            log.warning("detail_failed", tool=tool.name, error=type(e).__name__)
            plan = {}
    return result, {"undo": [], **plan, **logged(svc.uow, mark)}


def logged(uow: Any, mark: int) -> Detail:
    """The audit log entries a write made since ``mark``: what its Undo reverses, and
    why it cannot when one of them cannot be (``services/audit.py``)."""
    made = uow.trail.since(mark)
    if not made:
        return {}
    out: Detail = {"audit_ids": [str(e.id) for e in made]}
    if blocked := next((why for e in made if (why := audit_log.irreversible(e))), None):
        out["no_undo"] = blocked
    return out


def undoable(p: PendingChange) -> bool:
    d = p.detail or {}
    if p.status != PendingStatus.APPLIED:
        return False
    if d.get("audit_ids"):
        return not d.get("no_undo")
    return bool(_undo_recipe(d))


async def _keep(
    uow: Any,
    ctx: ToolContext,
    tool: CatalogTool,
    args: BaseModel,
    summary: str,
    result: t.WriteResult,
    detail: Detail,
) -> PendingChange:
    """Keep a write that ran without asking in Review, where the owner can undo it."""
    if result.tasks:
        detail.setdefault("task_id", str(result.tasks[0].id))
    return await uow.pending_changes.add(
        PendingChange(
            tool=tool.name,
            input=_input_json(args),
            summary=summary,
            origin=ctx.origin,
            created_by=ctx.user.id,
            agent_id=ctx.agent_id,
            status=PendingStatus.APPLIED,
            result=result.model_dump(mode="json"),
            detail=detail,
            resolved_at=ctx.clock.now(),
        )
    )


def _item_error(field: str, index: int, item: Any, e: Exception) -> t.ItemError:
    title = item.get("title") if isinstance(item, dict) else None
    message = _reject(e).message.replace(f"{field}.0.", "")
    return t.ItemError(index=index, title=title if isinstance(title, str) else None, error=message)


async def _call_each(ctx: ToolContext, tool: CatalogTool, raw: list[Any]) -> t.WriteResult:
    """A batch write whose items are checked, and when they run now saved, one by one.

    Items that pass go on as one Pending change each, as before, or are saved; the
    rest are listed in ``failed`` by their position in the request. When none pass,
    the call fails with every reason.
    """
    field = tool.items
    assert field and tool.prepare and tool.drafts
    if not raw or len(raw) > 50:  # the batch size is still checked as a whole
        tool.input.model_validate({field: raw})
    ready: list[tuple[int, BaseModel]] = []
    failed: list[t.ItemError] = []
    async with ctx.uow_factory(ctx.user.workspace_id) as uow:
        svc = _service(uow, ctx, ctx.origin, ctx.agent_id)
        for i, item in enumerate(raw):
            try:
                one = tool.input.model_validate({field: [item]})
                ready.append((i, await tool.prepare(svc, one)))
            except Exception as e:
                failed.append(_item_error(field, i, item, e))
        if not ready:
            raise ToolError(
                "invalid",
                "Nothing was saved. "
                + "; ".join(f"Item {f.index}: {f.error}" for f in failed)[:2000],
            )
        batch = tool.input.model_validate(
            {field: [x for _, one in ready for x in getattr(one, field)]}
        )
        mode = await mode_for(uow, ctx.origin, ctx.agent_id)
        if not await runs_now(svc, mode, tool.name, batch):
            ids = []
            for summary, draft in await tool.drafts(svc, batch):
                p = await uow.pending_changes.add(
                    PendingChange(
                        tool=tool.name,
                        input=_input_json(draft),
                        summary=summary,
                        origin=ctx.origin,
                        created_by=ctx.user.id,
                        agent_id=ctx.agent_id,
                    )
                )
                ids.append(p.id)
            await uow.commit()
            summary = f"{len(ids)} change(s) wait for the owner to apply them in Slate"
            return t.WriteResult(
                outcome="pending",
                summary=summary + (f"; {len(failed)} not saved" if failed else ""),
                pending_change_ids=ids,
                failed=failed,
            )
        tasks: list[t.TaskRow] = []
        kept: list[UUID] = []
        made = 0
        for i, one in ready:
            try:
                item_summary = (await tool.drafts(svc, one))[0][0]
                result, detail = await _run(svc, tool, one)
            except Exception as e:
                failed.append(_item_error(field, i, raw[i], e))
                continue
            kept.append((await _keep(uow, ctx, tool, one, item_summary, result, detail)).id)
            tasks += result.tasks
            made += sum(1 for f in getattr(one, field) if getattr(f, "ref", None) is None)
        await uow.pending_changes.forget(ctx.clock.now() - timedelta(days=KEEP_DAYS))
        await uow.commit()
    failed.sort(key=lambda f: f.index)
    if not tasks:
        raise ToolError(
            "invalid",
            "Nothing was saved. " + "; ".join(f"Item {f.index}: {f.error}" for f in failed)[:2000],
        )
    summary = f"Saved {len(tasks)} task(s): {made} new, {len(tasks) - made} updated"
    if failed:
        summary += f"; {len(failed)} not saved"
    return t.WriteResult(
        outcome="applied", summary=summary, tasks=tasks, failed=failed, pending_change_ids=kept
    )


async def apply_pending(
    ctx: ToolContext, pending_id: UUID, edited: dict[str, Any] | None = None
) -> PendingChange:
    """Apply a Pending change once, optionally with the owner's edits.

    A change that is no longer pending is returned as it is, so a second Apply
    does nothing. A rejected input leaves the change pending for another edit.
    """
    async with ctx.uow_factory(ctx.user.workspace_id) as uow:
        p = await uow.pending_changes.get(pending_id)
        if p is None:
            raise NotFoundError("pending change")
        if p.status != PendingStatus.PENDING:
            return p
        if edited is None and await _overtaken(uow, p):
            raise ToolError(
                "conflict",
                "This item was edited after the suggestion was made, and applying it would "
                "replace your edit. Dismiss it, and the agent reads the item again.",
            )
        tool = TOOLS[p.tool]
        try:
            args = tool.input.model_validate(edited if edited is not None else p.input)
            result, detail = await _run(_service(uow, ctx, p.origin, p.agent_id), tool, args)
        except Exception as e:
            raise _reject(e) from None
        p.status = PendingStatus.APPLIED
        p.input = _input_json(args)
        p.result = result.model_dump(mode="json")
        # What reverts it is worked out now, from the item as it was just before: the
        # owner may have edited the item or the input since a background agent proposed.
        if detail["undo"]:
            p.detail = (p.detail or {}) | {"revert": detail["undo"]}
        if detail.get("audit_ids"):
            p.detail = (p.detail or {}) | {
                k: detail[k] for k in ("audit_ids", "no_undo") if k in detail
            }
        if not await uow.pending_changes.resolve(p):
            raise ToolError("conflict", "This change was already resolved.")
        await uow.commit()
        return await uow.pending_changes.get(pending_id) or p


async def _overtaken(uow: Any, p: PendingChange) -> bool:
    """Whether a suggested rewrite of an item's words was made from words the owner
    has since changed. Applying it would silently replace the newer text."""
    detail = p.detail or {}
    rewrites = [c for c in detail.get("changes", []) if c.get("field") in ("title", "description")]
    if not rewrites or not detail.get("task_id"):
        return False
    task = await uow.tasks.get(UUID(detail["task_id"]))
    if task is None:
        return False  # applying reports the missing item
    return any((getattr(task, c["field"]) or None) != c.get("from") for c in rewrites)


async def dismiss_pending(ctx: ToolContext, pending_id: UUID) -> PendingChange:
    async with ctx.uow_factory(ctx.user.workspace_id) as uow:
        p = await uow.pending_changes.get(pending_id)
        if p is None:
            raise NotFoundError("pending change")
        if p.status == PendingStatus.PENDING:
            p.status = PendingStatus.DISMISSED
            await uow.pending_changes.resolve(p)
            await uow.commit()
        return await uow.pending_changes.get(pending_id) or p


async def undo_applied(ctx: ToolContext, pending_id: UUID) -> PendingChange:
    """Take an applied change back, once: reverse the audit log entries it made, or,
    for a calendar event or an entry from before the log, run its undo steps."""
    async with ctx.uow_factory(ctx.user.workspace_id) as uow:
        p = await uow.pending_changes.get(pending_id)
        if p is None:
            raise NotFoundError("pending change")
        if not undoable(p):
            return p
        ids = (p.detail or {}).get("audit_ids")
        try:
            if ids:
                await audit_log.undo(uow, [UUID(i) for i in ids])
            else:
                svc = _service(uow, ctx, p.origin)
                for step in _undo_recipe(p.detail):
                    tool = TOOLS[step["tool"]]
                    await tool.run(svc, tool.input.model_validate(step["input"]))
        except audit_log.UndoError as e:
            raise ToolError(
                "conflict" if e.code != "irreversible" else "invalid", e.full()
            ) from None
        except Exception as e:
            raise _reject(e) from None
        p.status = PendingStatus.UNDONE
        if not await uow.pending_changes.resolve(p, expect=PendingStatus.APPLIED):
            raise ToolError("conflict", "This change was already undone.")
        try:
            await uow.commit()
        except AlreadyReversedError:
            raise ToolError("conflict", "This change was already undone.") from None
        return await uow.pending_changes.get(pending_id) or p


def _undo_recipe(detail: dict[str, Any] | None) -> list[dict[str, Any]]:
    """The steps ([{tool, input}]) that revert an applied change: ``undo`` when an agent
    applied it without asking, ``revert`` when the owner applied a proposal. Empty when
    it cannot be taken back."""
    d = detail or {}
    steps = d.get("undo") or d.get("revert") or []
    return [steps] if isinstance(steps, dict) else steps  # background agents keep one step


def tool_schema(tool: CatalogTool) -> dict[str, Any]:
    """The input JSON schema an agent sees."""
    schema = tool.input.model_json_schema()
    schema.setdefault("properties", {})
    schema["type"] = "object"
    return schema


def pending_json(p: PendingChange) -> dict[str, Any]:
    d = p.detail or {}
    return {
        "id": str(p.id),
        "tool": p.tool,
        "origin": p.origin,
        "agent_id": str(p.agent_id) if p.agent_id else None,
        "status": str(p.status),
        "summary": p.summary,
        "reason": d.get("reason"),
        "task_id": d.get("task_id"),
        "duplicate_id": d.get("duplicate_id"),
        "changes": d.get("changes", []),
        "plan": d.get("plan"),
        "undoable": undoable(p),
        "no_undo": d.get("no_undo"),
        "auto_applied": "undo" in d,
        "input": p.input,
        "result": p.result,
        "error": p.error,
        "created_at": p.created_at.isoformat() if p.created_at else None,
        "resolved_at": p.resolved_at.isoformat() if p.resolved_at else None,
    }
