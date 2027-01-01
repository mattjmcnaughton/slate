"""Everything the owner wrote in a workspace, as one JSON document.

A backup the owner can keep outside Slate: areas, projects, labels,
items (open, closed, and in the Trash), comments, history, named agents, and
settings with How I work. Left out are secrets and things that only make sense
inside this server: API keys, the AI key, calendar passwords, push devices, the
conversation with the assistant, and Pending changes.
"""

from __future__ import annotations

from dataclasses import asdict
from typing import TYPE_CHECKING, Any

from fastapi.encoders import jsonable_encoder

from slate.domain import TaskFilter, task_key

if TYPE_CHECKING:
    from slate.clock import Clock
    from slate.repositories.base import UnitOfWork

FORMAT = "slate-export"
VERSION = 2


def _rows(entities: list[Any]) -> list[dict[str, Any]]:
    return [{k: v for k, v in asdict(e).items() if k != "workspace_id"} for e in entities]


async def export_workspace(uow: UnitOfWork, clock: Clock) -> dict[str, Any]:
    settings = await uow.settings.get()
    live = await uow.tasks.list(
        TaskFilter(include_closed=True, include_archived=True, sort="created")
    )
    trashed = await uow.tasks.list(TaskFilter(trashed=True, sort="created"))
    tasks = sorted(live + trashed, key=lambda t: t.id)
    return jsonable_encoder(
        {
            "format": FORMAT,
            "version": VERSION,
            "exported_at": clock.now(),
            "settings": {
                "timezone": settings.timezone,
                "agent_enabled": settings.agent_enabled,
                "agent_mode": settings.agent_mode,
                "how_i_work": settings.agent_instructions,
                "background_agents": settings.background_agents,
                "planning": settings.planning,
                "projects_by_area": settings.projects_by_area,
            },
            "areas": _rows(await uow.areas.list()),
            "projects": _rows(await uow.projects.list()),
            "labels": _rows(await uow.labels.list()),
            "agents": _rows(await uow.agents.list()),
            "tasks": [
                {"key": task_key(t.number or 0), **row}
                for t, row in zip(tasks, _rows(tasks), strict=True)
            ],
            "comments": _rows(await uow.comments.list_all()),
            "activity": _rows(await uow.activity.list_all()),
        }
    )
