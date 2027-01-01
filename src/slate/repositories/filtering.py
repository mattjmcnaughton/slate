"""Task filter and sort semantics, as plain Python.

The memory repository uses these directly; the SQL repository implements the
same semantics in SQL, and the contract tests check that both agree.

Sorting: the chosen key ascends (or descends with ``order="desc"``); tasks
without a value for it (no due date, priority 0) always come last. Ties break
by due date, then rank (the owner's order), then id (creation order), all ascending.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import TYPE_CHECKING

from slate.domain import CLOSED_STATUSES

if TYPE_CHECKING:
    from uuid import UUID

    from slate.domain import Project, Task, TaskFilter


def matches(
    task: Task,
    f: TaskFilter,
    projects: dict[UUID, Project],
    archived: tuple[set[UUID], set[UUID]] = (set(), set()),
) -> bool:
    """``archived`` is ``archived_homes``: archived area ids and hidden project ids."""
    if (task.deleted_at is not None) != f.trashed:
        return False
    if not shows_archived(f):
        areas, hidden = archived
        if (task.project_id in hidden) if task.project_id else (task.area_id in areas):
            return False
    if f.statuses:
        if task.status not in f.statuses:
            return False
    elif not f.include_closed and not f.trashed and task.status in CLOSED_STATUSES:
        recent = f.closed_after is not None and task.completed_at is not None
        if not (recent and task.completed_at >= f.closed_after):
            return False
    if f.ids is not None and task.id not in f.ids:
        return False
    if f.project_id is not None and task.project_id != f.project_id:
        return False
    if f.area_id is not None:
        project = projects.get(task.project_id) if task.project_id else None
        task_area = project.area_id if project else task.area_id
        if task_area != f.area_id:
            return False
    if f.inbox and not task.is_inbox:
        return False
    if f.top_level and task.parent_id is not None:
        return False
    if f.parent_id is not None and task.parent_id != f.parent_id:
        return False
    if f.priorities and task.priority not in f.priorities:
        return False
    if f.label_id is not None and f.label_id not in task.label_ids:
        return False
    if f.needs_triage is not None and task.needs_triage != f.needs_triage:
        return False
    if f.habit is not None and task.habit != f.habit:
        return False
    if f.appointment is not None and task.appointment != f.appointment:
        return False
    if f.assignee_user_id is not None and task.assignee_user_id != f.assignee_user_id:
        return False
    if f.assignee_agent_id is not None and task.assignee_agent_id != f.assignee_agent_id:
        return False
    if f.unassigned and (task.assignee_user_id or task.assignee_agent_id):
        return False
    if f.has_due is not None and (task.due_date is not None) != f.has_due:
        return False
    if f.recurring is not None and (task.recurrence is not None) != f.recurring:
        return False
    if f.due_before is not None and (task.due_date is None or task.due_date > f.due_before):
        return False
    if f.due_after is not None and (task.due_date is None or task.due_date < f.due_after):
        return False
    if f.deadline_before is not None and (
        task.deadline is None or task.deadline > f.deadline_before
    ):
        return False
    if f.updated_before is not None and not (
        task.updated_at and task.updated_at < f.updated_before
    ):
        return False
    if f.q:
        needle = f.q.lower()
        if needle not in task.title.lower() and needle not in task.description.lower():
            return False
    return True


def shows_archived(f: TaskFilter) -> bool:
    """Whether ``f`` keeps tasks in archived projects and areas."""
    return bool(
        f.include_archived
        or f.trashed
        or f.project_id
        or f.area_id
        or f.parent_id
        or f.ids is not None
    )


_FAR = date.max
_EPOCH = datetime.min


def _tiebreak(t: Task) -> tuple:
    return (t.due_date or _FAR, t.rank, t.id)


def sort_tasks(tasks: list[Task], f: TaskFilter) -> list[Task]:
    def primary(t: Task):
        match f.sort:
            case "priority":
                return t.priority if t.priority else None
            case "created":
                return t.created_at
            case "updated":
                return t.updated_at
            case "rank":
                return t.rank
            case "project_rank":
                return t.project_rank
            case _:
                return t.due_date

    present = [t for t in tasks if primary(t) is not None]
    missing = [t for t in tasks if primary(t) is None]
    present.sort(key=_tiebreak)
    present.sort(key=primary, reverse=f.order == "desc")  # stable sort keeps ties
    missing.sort(key=_tiebreak)
    result = present + missing
    return result[: f.limit] if f.limit else result
