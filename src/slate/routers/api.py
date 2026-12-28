"""JSON API under /api. Routers stay thin: parse input, call services, present output."""

from __future__ import annotations

import json
from dataclasses import asdict
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Any
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, HTTPException, Query, Request, Response

from slate.deps import BrowserUserDep, ContainerDep, ServiceDep, UserDep
from slate.domain import (
    DEFAULT_KIND,
    ApiKeyKind,
    Area,
    ItemType,
    Label,
    Project,
    Task,
    TaskFilter,
    TaskStatus,
    task_key,
)
from slate.dtos import (
    ActivityOut,
    AgendaDayOut,
    AgendaOut,
    AgentConnectionOut,
    AgentOut,
    AgentPatch,
    ApiKeyCreated,
    ApiKeyIn,
    ApiKeyOut,
    ApiKeyPatch,
    AreaIn,
    AreaOut,
    AreaPatch,
    AssigneeIn,
    AssigneeOut,
    CommentIn,
    CommentOut,
    CompleteOut,
    FinishedOut,
    GhostOut,
    ItemTypeIn,
    ItemTypeOut,
    ItemTypePatch,
    LabelIn,
    LabelOut,
    LabelPatch,
    ParseIn,
    ParseOut,
    ProjectIn,
    ProjectOut,
    ProjectPatch,
    ProjectRankIn,
    QuickAddIn,
    RecurrenceOut,
    SettingsOut,
    SettingsPatch,
    StreakOut,
    TaskIn,
    TaskLinkOut,
    TaskOut,
    TaskPatch,
    TaskRankIn,
    TokenOut,
    UserOut,
)
from slate.repositories.base import NotFoundError
from slate.services import agents as agent_service
from slate.services.accounts import issue_key, rename_key, revoke_key
from slate.services.agenda import build_agenda, finished_by_day, project_progress
from slate.services.export import export_workspace
from slate.services.tasks import TaskService, ValidationError

ERRORS: dict[int | str, dict] = {
    401: {"description": "Not signed in, or the API key is invalid or revoked"},
    403: {"description": "An MCP key, or an API key on a browser-session-only route"},
}

router = APIRouter(prefix="/api", responses=ERRORS)


# --- presenters ------------------------------------------------------------------


def _rec(rec) -> RecurrenceOut | None:  # noqa: ANN001
    if rec is None:
        return None
    return RecurrenceOut(
        rrule=rec.rrule, mode=str(rec.mode), dtstart=rec.dtstart, time=rec.time, text=rec.text
    )


async def _assignees(svc: TaskService, tasks: list[Task]) -> dict[UUID, AssigneeOut]:
    """Each assigned task's assignee with its current name."""
    uow, out = svc.uow, {}
    agents = {a.id: a for a in await uow.agents.list()} if tasks else {}
    people: dict[UUID, str] = {}
    for t in tasks:
        if t.assignee_agent_id is not None and t.assignee_agent_id in agents:
            agent = agents[t.assignee_agent_id]
            out[t.id] = AssigneeOut(kind="agent", id=agent.id, name=agent.name)
        elif (uid := t.assignee_user_id) is not None:
            if uid not in people:
                account = await uow.users.get(uid)
                people[uid] = account.name if account else "Someone"
            out[t.id] = AssigneeOut(kind="user", id=uid, name=people[uid])
    return out


def _assignee_changes(a: AssigneeIn | None) -> dict[str, Any]:
    return {
        "assignee_user_id": a.id if a and a.kind == "user" else None,
        "assignee_agent_id": a.id if a and a.kind == "agent" else None,
    }


def _link(t: Task) -> TaskLinkOut:
    return TaskLinkOut(id=t.id, key=task_key(t.number or 0), title=t.title, status=t.status)


async def present_tasks(
    svc: TaskService, tasks: list[Task], *, detail: bool = False
) -> list[TaskOut]:
    """Tasks as the API shows them; ``detail`` adds note links and the streak."""
    ids = [t.id for t in tasks]
    assignees = await _assignees(svc, tasks)
    comments = await svc.uow.comments.count_by_task(ids)
    children = await svc.uow.tasks.list(TaskFilter(include_closed=True, has_due=None))
    subs: dict[UUID, list[Task]] = {}
    numbers = {c.id: c.number or 0 for c in children}
    by_id = {c.id: c for c in children}
    for c in children:
        if c.parent_id is not None:
            subs.setdefault(c.parent_id, []).append(c)
    out = []
    for t in tasks:
        kids = subs.get(t.id, [])
        extra: dict[str, Any] = {}
        if detail:
            note = by_id.get(t.source_note_id) if t.source_note_id else None
            streak = await svc.streak(t)
            extra = {
                "source_note": _link(note) if note else None,
                "tasks_from_note": [_link(c) for c in children if c.source_note_id == t.id],
                "streak": StreakOut(current=streak[0], best=streak[1]) if streak else None,
            }
        fields = {k: v for k, v in asdict(t).items() if k != "recurrence"}
        if t.source_note_id not in by_id:
            fields["source_note_id"] = None  # the note is in the Trash; restoring it relinks
        out.append(
            TaskOut(
                **fields,
                **extra,
                key=task_key(t.number or 0),
                parent_key=task_key(numbers[t.parent_id])
                if t.parent_id is not None and t.parent_id in numbers
                else None,
                recurrence=_rec(t.recurrence),
                assignee=assignees.get(t.id),
                comment_count=comments.get(t.id, 0),
                subtask_count=len(kids),
                open_subtask_count=sum(1 for k in kids if not k.is_closed),
            )
        )
    return out


async def present_task(svc: TaskService, t: Task) -> TaskOut:
    return (await present_tasks(svc, [t], detail=True))[0]


async def _not_found(fn, *a, **kw) -> Any:  # noqa: ANN001
    try:
        return await fn(*a, **kw)
    except NotFoundError as e:
        raise HTTPException(404, str(e)) from e
    except ValidationError as e:
        raise HTTPException(422, str(e)) from e


# --- me and settings ---------------------------------------------------------------


@router.get("/me", response_model=UserOut, tags=["account"])
async def me(user: UserDep) -> UserOut:
    return UserOut(
        id=user.id,
        workspace_id=user.workspace_id,
        name=user.name,
        email=user.email,
        via=user.via,
    )


@router.get("/settings", response_model=SettingsOut, tags=["account"])
async def get_settings(svc: ServiceDep) -> SettingsOut:
    return SettingsOut(timezone=(await svc.uow.settings.get()).timezone)


@router.patch("/settings", response_model=SettingsOut, tags=["account"])
async def patch_settings(
    body: SettingsPatch, svc: ServiceDep, user: BrowserUserDep, request: Request
) -> SettingsOut:
    try:
        ZoneInfo(body.timezone)
    except (ZoneInfoNotFoundError, ValueError) as e:
        raise HTTPException(422, f"Unknown time zone {body.timezone}") from e
    s = await svc.uow.settings.get()
    s.timezone = body.timezone
    await svc.uow.settings.save(s)
    await svc.uow.commit()
    # Daily agents run at an hour in this zone; their schedule is held in memory.
    await request.app.state.background.refresh(user.workspace_id)
    return SettingsOut(timezone=s.timezone)


# --- API keys (browser session only) ---------------------------------------------------


@router.get("/api-keys", response_model=list[ApiKeyOut], tags=["api keys"])
async def list_api_keys(svc: ServiceDep, user: BrowserUserDep) -> list:
    return await svc.uow.api_keys.list_for_user(user.id)


@router.post(
    "/api-keys",
    response_model=ApiKeyCreated,
    status_code=201,
    tags=["api keys"],
    responses={422: {"description": "An unknown agent, or an agent for a REST key"}},
)
async def create_api_key(body: ApiKeyIn, svc: ServiceDep, user: BrowserUserDep) -> ApiKeyCreated:
    """An mcp key acts as a named agent: ``agent_id``, a new ``agent_name``, or by
    default a new agent named after the key."""
    agent_id = None
    if body.kind == ApiKeyKind.MCP:
        if body.agent_id is not None and await svc.uow.agents.get(body.agent_id) is None:
            raise HTTPException(422, "Unknown agent")
        agent = await agent_service.join(
            svc.uow,
            client_id=None,
            default_name=body.name,
            agent_id=body.agent_id,
            agent_name=body.agent_name,
        )
        agent_id = agent.id
    elif body.agent_id is not None or body.agent_name is not None:
        raise HTTPException(422, "Only MCP keys act as an agent")
    issued = await issue_key(svc.uow, user.id, user.workspace_id, body.name, body.kind, agent_id)
    return ApiKeyCreated(**asdict(issued.key), secret=issued.secret)


@router.patch(
    "/api-keys/{key_id}",
    response_model=ApiKeyOut,
    tags=["api keys"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def rename_api_key(
    key_id: UUID, body: ApiKeyPatch, svc: ServiceDep, user: BrowserUserDep
) -> Any:
    """Rename a key or an MCP connection."""
    key = await rename_key(svc.uow, user.id, key_id, agent_service.clean_name(body.name))
    if key is None:
        raise HTTPException(404, "API key not found")
    return key


@router.delete(
    "/api-keys/{key_id}",
    status_code=204,
    tags=["api keys"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def revoke_api_key(
    key_id: UUID, svc: ServiceDep, user: BrowserUserDep, container: ContainerDep
) -> Response:
    if not await revoke_key(svc.uow, user.id, key_id, container.clock):
        raise HTTPException(404, "API key not found")
    return Response(status_code=204)


# --- MCP agents (browser session only; /api/agents is the background agents) ---


def _present_agent(summary: agent_service.AgentSummary) -> AgentOut:
    a = summary.agent
    return AgentOut(
        id=a.id,
        name=a.name,
        client_id=a.client_id,
        client_host=agent_service.client_host(a.client_id),
        created_at=a.created_at or datetime.now(UTC),
        connections=[
            AgentConnectionOut(
                id=k.id,
                name=k.name,
                kind="oauth" if k.client_id else "manual",
                created_at=k.created_at or datetime.now(UTC),
                last_used_at=k.last_used_at,
                revoked_at=k.revoked_at,
            )
            for k in summary.connections
        ],
        open_assigned_count=summary.open_assigned,
    )


@router.get("/mcp-agents", response_model=list[AgentOut], tags=["mcp agents"])
async def list_mcp_agents(svc: ServiceDep, user: BrowserUserDep) -> list[AgentOut]:
    """Named agents MCP connections act as, with their connections and open assigned items."""
    return [_present_agent(s) for s in await agent_service.list_agents(svc.uow, user.id)]


@router.patch(
    "/mcp-agents/{agent_id}",
    response_model=AgentOut,
    tags=["mcp agents"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def rename_mcp_agent(
    agent_id: UUID, body: AgentPatch, svc: ServiceDep, user: BrowserUserDep
) -> AgentOut:
    if await agent_service.rename(svc.uow, agent_id, body.name) is None:
        raise HTTPException(404, "agent not found")
    summaries = await agent_service.list_agents(svc.uow, user.id)
    return _present_agent(next(s for s in summaries if s.agent.id == agent_id))


# --- areas ---------------------------------------------------------------------------


@router.get("/areas", response_model=list[AreaOut], tags=["areas"])
async def list_areas(svc: ServiceDep) -> list[Area]:
    return await svc.uow.areas.list()


@router.post("/areas", response_model=AreaOut, status_code=201, tags=["areas"])
async def create_area(body: AreaIn, svc: ServiceDep) -> Area:
    return await svc.uow.areas.add(Area(**body.model_dump()))


@router.patch(
    "/areas/{area_id}",
    response_model=AreaOut,
    tags=["areas"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def patch_area(area_id: UUID, body: AreaPatch, svc: ServiceDep) -> Area:
    area = await svc.uow.areas.get(area_id)
    if area is None:
        raise HTTPException(404, "area not found")
    for k in body.model_fields_set:
        if getattr(body, k) is not None:
            setattr(area, k, getattr(body, k))
    return await svc.uow.areas.update(area)


@router.delete(
    "/areas/{area_id}",
    status_code=204,
    tags=["areas"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def delete_area(area_id: UUID, svc: ServiceDep) -> Response:
    await _not_found(svc.uow.areas.delete, area_id)
    return Response(status_code=204)


# --- projects -------------------------------------------------------------------------


async def _present_projects(svc: TaskService, projects: list[Project]) -> list[ProjectOut]:
    progress = await project_progress(svc.uow, projects)
    open_tasks = await svc.uow.tasks.list(TaskFilter())
    counts: dict[UUID, int] = {}
    for t in open_tasks:
        if t.project_id is not None:
            counts[t.project_id] = counts.get(t.project_id, 0) + 1
    return [
        ProjectOut(
            **asdict(p),
            progress_done=progress[p.id].done,
            progress_total=progress[p.id].total,
            open_count=counts.get(p.id, 0),
        )
        for p in projects
    ]


@router.get("/projects", response_model=list[ProjectOut], tags=["projects"])
async def list_projects(svc: ServiceDep, area_id: UUID | None = None) -> list[ProjectOut]:
    return await _present_projects(svc, await svc.uow.projects.list(area_id))


@router.post("/projects", response_model=ProjectOut, status_code=201, tags=["projects"])
async def create_project(body: ProjectIn, svc: ServiceDep) -> ProjectOut:
    if body.area_id is not None and await svc.uow.areas.get(body.area_id) is None:
        raise HTTPException(422, "Unknown area")
    p = await svc.uow.projects.add(Project(**body.model_dump()))
    return (await _present_projects(svc, [p]))[0]


@router.get(
    "/projects/{project_id}",
    response_model=ProjectOut,
    tags=["projects"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def get_project(project_id: UUID, svc: ServiceDep) -> ProjectOut:
    p = await svc.uow.projects.get(project_id)
    if p is None:
        raise HTTPException(404, "project not found")
    return (await _present_projects(svc, [p]))[0]


@router.patch(
    "/projects/{project_id}",
    response_model=ProjectOut,
    tags=["projects"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def patch_project(project_id: UUID, body: ProjectPatch, svc: ServiceDep) -> ProjectOut:
    p = await svc.uow.projects.get(project_id)
    if p is None:
        raise HTTPException(404, "project not found")
    if body.area_id is not None and await svc.uow.areas.get(body.area_id) is None:
        raise HTTPException(422, "Unknown area")
    nullable = {"area_id", "target_date", "color"}
    for k in body.model_fields_set:
        v = getattr(body, k)
        if v is not None or k in nullable:
            setattr(p, k, v)
    p = await svc.uow.projects.update(p)
    return (await _present_projects(svc, [p]))[0]


@router.post(
    "/projects/{project_id}/rank",
    response_model=ProjectOut,
    tags=["projects"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def rank_project(project_id: UUID, body: ProjectRankIn, svc: ServiceDep) -> ProjectOut:
    """Move a project in the owner's order, and optionally change its status."""
    p = await _not_found(svc.rank_project, project_id, **body.model_dump())
    return (await _present_projects(svc, [p]))[0]


@router.delete(
    "/projects/{project_id}",
    status_code=204,
    tags=["projects"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def delete_project(project_id: UUID, svc: ServiceDep) -> Response:
    await _not_found(svc.uow.projects.delete, project_id)
    return Response(status_code=204)


# --- labels -----------------------------------------------------------------------------


@router.get("/labels", response_model=list[LabelOut], tags=["labels"])
async def list_labels(svc: ServiceDep) -> list[Label]:
    return await svc.uow.labels.list()


@router.post("/labels", response_model=LabelOut, status_code=201, tags=["labels"])
async def create_label(body: LabelIn, svc: ServiceDep) -> Label:
    return await svc.uow.labels.add(Label(**body.model_dump()))


@router.patch(
    "/labels/{label_id}",
    response_model=LabelOut,
    tags=["labels"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def patch_label(label_id: UUID, body: LabelPatch, svc: ServiceDep) -> Label:
    lb = await svc.uow.labels.get(label_id)
    if lb is None:
        raise HTTPException(404, "label not found")
    for k in body.model_fields_set:
        if getattr(body, k) is not None:
            setattr(lb, k, getattr(body, k))
    return await svc.uow.labels.update(lb)


@router.delete(
    "/labels/{label_id}",
    status_code=204,
    tags=["labels"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def delete_label(label_id: UUID, svc: ServiceDep) -> Response:
    await _not_found(svc.uow.labels.delete, label_id)
    return Response(status_code=204)


# --- item types ---------------------------------------------------------------------------


@router.get("/item-types", response_model=list[ItemTypeOut], tags=["item types"])
async def list_item_types(svc: ServiceDep) -> list[ItemType]:
    return await svc.uow.item_types.list()


@router.post(
    "/item-types",
    response_model=ItemTypeOut,
    tags=["item types"],
    responses={409: {"description": "A type with this key exists"}},
)
async def create_item_type(body: ItemTypeIn, svc: ServiceDep) -> ItemType:
    if await svc.uow.item_types.get_by_key(body.key) is not None:
        raise HTTPException(409, f"type {body.key} already exists")
    return await svc.uow.item_types.add(ItemType(**body.model_dump()))


async def _item_type(svc: TaskService, key: str) -> ItemType:
    item_type = await svc.uow.item_types.get_by_key(key)
    if item_type is None:
        raise HTTPException(404, "item type not found")
    return item_type


@router.patch(
    "/item-types/{key}",
    response_model=ItemTypeOut,
    tags=["item types"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def patch_item_type(key: str, body: ItemTypePatch, svc: ServiceDep) -> ItemType:
    item_type = await _item_type(svc, key)
    for k in body.model_fields_set:
        if getattr(body, k) is not None:
            setattr(item_type, k, getattr(body, k))
    return await svc.uow.item_types.update(item_type)


@router.delete(
    "/item-types/{key}",
    status_code=204,
    tags=["item types"],
    responses={
        404: {"description": "Not found in your workspace"},
        409: {"description": "The default type, or a type items still use"},
    },
)
async def delete_item_type(key: str, svc: ServiceDep) -> Response:
    item_type = await _item_type(svc, key)
    if key == DEFAULT_KIND:
        raise HTTPException(409, "the task type cannot be deleted")
    try:
        await svc.uow.item_types.delete(item_type.id)
    except ValueError as e:
        raise HTTPException(409, f"{item_type.name} is still used; move those items first") from e
    return Response(status_code=204)


# --- tasks --------------------------------------------------------------------------------


@router.get("/tasks", response_model=list[TaskOut], tags=["tasks"])
async def list_tasks(
    svc: ServiceDep,
    project_id: UUID | None = None,
    area_id: UUID | None = None,
    inbox: bool = False,
    parent_id: UUID | None = None,
    top_level: Annotated[bool, Query(description="Only tasks without a parent")] = False,
    status: Annotated[list[TaskStatus] | None, Query()] = None,
    priority: Annotated[list[int] | None, Query()] = None,
    label_id: UUID | None = None,
    kind: Annotated[list[str] | None, Query(description="Item type keys")] = None,
    due_before: date | None = None,
    due_after: date | None = None,
    has_due: bool | None = None,
    recurring: bool | None = None,
    assignee: Annotated[
        str | None,
        Query(
            pattern=r"^(unassigned|(user|agent):[0-9a-fA-F-]{36})$",
            description="unassigned, user:<id>, or agent:<id>",
        ),
    ] = None,
    q: str | None = None,
    include_closed: bool = False,
    closed_after: Annotated[
        datetime | None,
        Query(description="Also closed tasks completed at or after this time"),
    ] = None,
    sort: Annotated[
        str, Query(pattern="^(due|priority|created|updated|rank|project_rank)$")
    ] = "due",
    order: Annotated[str, Query(pattern="^(asc|desc)$")] = "asc",
    limit: Annotated[int | None, Query(ge=1, le=1000)] = None,
) -> list[TaskOut]:
    f = TaskFilter(
        project_id=project_id,
        area_id=area_id,
        inbox=inbox,
        top_level=top_level,
        parent_id=parent_id,
        statuses=tuple(status or ()),
        priorities=tuple(priority or ()),
        label_id=label_id,
        kinds=tuple(kind or ()),
        due_before=due_before,
        due_after=due_after,
        has_due=has_due,
        recurring=recurring,
        unassigned=assignee == "unassigned",
        assignee_user_id=UUID(assignee[5:]) if assignee and assignee.startswith("user:") else None,
        assignee_agent_id=UUID(assignee[6:])
        if assignee and assignee.startswith("agent:")
        else None,
        q=q,
        include_closed=include_closed,
        closed_after=closed_after,
        sort=sort,
        order=order,
        limit=limit,
    )
    return await present_tasks(svc, await svc.list(f))


async def _apply_due_string(svc: TaskService, text: str) -> dict[str, Any]:
    parsed = await svc.parse_schedule(text)
    if parsed.error:
        raise HTTPException(422, parsed.error)
    if parsed.recurrence is not None:
        return {
            "recurrence": parsed.recurrence,
            "due_date": parsed.due.date if parsed.due else None,
            "due_time": parsed.recurrence.time,
        }
    assert parsed.due is not None
    return {"due_date": parsed.due.date, "due_time": parsed.due.time}


@router.post("/tasks", response_model=TaskOut, status_code=201, tags=["tasks"])
async def create_task(body: TaskIn, svc: ServiceDep) -> TaskOut:
    data = body.model_dump(exclude={"due_string", "assignee"})
    data.update(_assignee_changes(body.assignee))
    if body.due_string:
        data.update(await _apply_due_string(svc, body.due_string))
    task = await _not_found(svc.create, Task(**data))
    return await present_task(svc, task)


TITLE_MAX = 500


def _long_capture(text: str) -> tuple[str, str]:
    """A title and description for captured text. A paragraph longer than a title can
    hold keeps every word as the description, under a title cut from its opening."""
    if len(text) <= TITLE_MAX:
        return text, ""
    opening = text.splitlines()[0][:120]
    if len(opening) == 120 and " " in opening:
        opening = opening.rsplit(" ", 1)[0]
    return opening.rstrip(" ,;:.") + "…", text


@router.post("/tasks/quick-add", response_model=TaskOut, status_code=201, tags=["tasks"])
async def quick_add(body: QuickAddIn, svc: ServiceDep) -> TaskOut:
    r = await svc.parse(body.text)
    if not r.title:
        raise HTTPException(422, "The task needs a title besides its tokens")
    project_id = r.project_id if r.project_id or r.area_id else body.project_id
    area_id = r.area_id if r.project_id or r.area_id else body.area_id
    label_ids = list(r.label_ids)
    if body.create_missing:
        if r.unknown_project:
            p = await svc.uow.projects.add(Project(name=r.unknown_project))
            project_id, area_id = p.id, None
        for name in r.unknown_labels:
            label_ids.append((await svc.uow.labels.add(Label(name=name))).id)
    title, description = _long_capture(r.title)
    task = Task(
        title=title,
        description=description,
        status=TaskStatus(r.status) if r.status else TaskStatus.TODO,
        priority=r.priority or 0,
        project_id=project_id,
        area_id=area_id,
        parent_id=body.parent_id,
        label_ids=label_ids,
        due_date=r.due.date if r.due else None,
        due_time=r.due.time if r.due else None,
        duration_minutes=r.duration_minutes,
        recurrence=r.recurrence,
    )
    return await present_task(svc, await _not_found(svc.create, task))


@router.get(
    "/tasks/{ref}",
    response_model=TaskOut,
    tags=["tasks"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def get_task(ref: str, svc: ServiceDep) -> TaskOut:
    return await present_task(svc, await _not_found(svc.get, ref))


@router.patch(
    "/tasks/{ref}",
    response_model=TaskOut,
    tags=["tasks"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def patch_task(ref: str, body: TaskPatch, svc: ServiceDep) -> TaskOut:
    sent = body.model_fields_set - {"due_string", "clear_recurrence", "assignee"}
    nullable = {"project_id", "area_id", "parent_id", "due_date", "due_time", "duration_minutes"}
    changes: dict[str, Any] = {}
    for k in sent:
        v = getattr(body, k)
        if v is None and k not in nullable:
            continue
        changes[k] = v
    if body.due_string:
        # A plain date moves only this run of a repeating task (the rule is kept);
        # a repeat phrase replaces the schedule.
        changes.update(await _apply_due_string(svc, body.due_string))
    if body.clear_recurrence:
        changes["recurrence"] = None
    if "assignee" in body.model_fields_set:
        changes.update(_assignee_changes(body.assignee))
    if "label_ids" in changes and changes["label_ids"] is None:
        changes["label_ids"] = []
    if "project_id" in changes and changes["project_id"] is not None:
        changes.setdefault("area_id", None)
    return await present_task(svc, await _not_found(svc.update, ref, changes))


@router.delete(
    "/tasks/{ref}",
    status_code=204,
    tags=["tasks"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def delete_task(ref: str, svc: ServiceDep) -> Response:
    """Moves the task and its subtasks to the Trash, where they stay for 30 days."""
    await _not_found(svc.delete, ref)
    return Response(status_code=204)


@router.get("/trash", response_model=list[TaskOut], tags=["trash"])
async def list_trash(svc: ServiceDep) -> list[TaskOut]:
    """Deleted tasks, newest first. Each is deleted for good 30 days after ``deleted_at``.
    Subtasks deleted with their parent are restored with it and not listed."""
    return await present_tasks(svc, await svc.trash())


@router.post(
    "/trash/{ref}/restore",
    response_model=TaskOut,
    tags=["trash"],
    responses={
        404: {"description": "Not in your Trash"},
        422: {"description": "A subtask whose parent is still in the Trash"},
    },
)
async def restore_task(ref: str, svc: ServiceDep) -> TaskOut:
    """Puts a task back where it was, with the subtasks deleted along with it."""
    return await present_task(svc, await _not_found(svc.restore, ref))


@router.delete(
    "/trash/{ref}",
    status_code=204,
    tags=["trash"],
    responses={404: {"description": "Not in your Trash"}},
)
async def delete_forever(ref: str, svc: ServiceDep) -> Response:
    """Deletes a task in the Trash for good, with its subtasks, comments, and history."""
    await _not_found(svc.delete_forever, ref)
    return Response(status_code=204)


@router.get("/export", tags=["account"])
async def export(svc: ServiceDep) -> Response:
    """Everything you wrote, as one JSON file: areas, projects, labels, item types, tasks
    (open, closed, and in the Trash), comments, history, named agents, and settings with
    How I work. Keys, calendar passwords, and the assistant conversation are left out."""
    data = await export_workspace(svc.uow, svc.clock)
    day = (await svc.today()).isoformat()
    return Response(
        json.dumps(data, indent=1, ensure_ascii=False),
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="slate-export-{day}.json"',
            "Cache-Control": "no-store",
        },
    )


@router.post(
    "/tasks/{ref}/complete",
    response_model=CompleteOut,
    tags=["tasks"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def complete_task(ref: str, svc: ServiceDep) -> CompleteOut:
    task = await _not_found(svc.complete, ref)
    open_subs = await svc.open_subtasks(task.id)
    return CompleteOut(task=await present_task(svc, task), open_subtasks=open_subs)


@router.post(
    "/tasks/{ref}/rank",
    response_model=TaskOut,
    tags=["tasks"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def rank_task(ref: str, body: TaskRankIn, svc: ServiceDep) -> TaskOut:
    """Move an item in the owner's order (across every item, or within its project),
    and optionally change its status: one call for a drop on a board column."""
    return await present_task(svc, await _not_found(svc.rank, ref, **body.model_dump()))


@router.post(
    "/tasks/{ref}/reopen",
    response_model=TaskOut,
    tags=["tasks"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def reopen_task(ref: str, svc: ServiceDep) -> TaskOut:
    return await present_task(svc, await _not_found(svc.reopen, ref))


@router.get(
    "/tasks/{ref}/comments",
    response_model=list[CommentOut],
    tags=["tasks"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def list_comments(ref: str, svc: ServiceDep) -> list:
    task = await _not_found(svc.get, ref)
    return await svc.uow.comments.list_for_task(task.id)


@router.post(
    "/tasks/{ref}/comments",
    response_model=CommentOut,
    status_code=201,
    tags=["tasks"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def add_comment(ref: str, body: CommentIn, svc: ServiceDep):  # noqa: ANN201
    return await _not_found(svc.add_comment, ref, body.body)


@router.patch(
    "/comments/{comment_id}",
    response_model=CommentOut,
    tags=["comments"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def patch_comment(comment_id: UUID, body: CommentIn, svc: ServiceDep):  # noqa: ANN201
    c = await svc.uow.comments.get(comment_id)
    if c is None:
        raise HTTPException(404, "comment not found")
    c.body = body.body
    return await svc.uow.comments.update(c)


@router.delete(
    "/comments/{comment_id}",
    status_code=204,
    tags=["comments"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def delete_comment(comment_id: UUID, svc: ServiceDep) -> Response:
    await _not_found(svc.uow.comments.delete, comment_id)
    return Response(status_code=204)


@router.get(
    "/tasks/{ref}/activity",
    response_model=list[ActivityOut],
    tags=["tasks"],
    responses={404: {"description": "Not found in your workspace"}},
)
async def list_activity(ref: str, svc: ServiceDep) -> list[ActivityOut]:
    task = await _not_found(svc.get, ref)
    return [
        ActivityOut(
            id=a.id,
            task_id=a.task_id,
            kind=a.kind,
            data=a.data,
            via=a.data.get("via"),
            agent_id=a.data.get("agent_id"),
            created_at=a.created_at or task.created_at,
        )
        for a in await svc.uow.activity.list_for_task(task.id)
    ]


# --- agenda and parsing ----------------------------------------------------------------


@router.get("/agenda", response_model=AgendaOut, tags=["agenda"])
async def agenda(
    svc: ServiceDep,
    start: date | None = None,
    end: date | None = None,
) -> AgendaOut:
    today = await svc.today()
    start = start or today
    end = end or start + timedelta(days=13)
    if end < start or (end - start).days > 92:
        raise HTTPException(422, "Range must be 0 to 92 days")
    ag = await build_agenda(svc.uow, today, start, end)
    done = await finished_by_day(svc.uow, start, end, await svc.tz())
    # Present every task in one pass: presenting reads the whole workspace, so doing
    # it per day cost dozens of queries on the first screen the app loads.
    unique = {t.id: t for t in ag.overdue}
    for d in ag.days:
        unique.update((t.id, t) for t in d.tasks)
    for items in done.values():
        unique.update((f.task.id, f.task) for f in items)
    listed = list(unique.values())
    shown = {t.id: out for t, out in zip(listed, await present_tasks(svc, listed), strict=True)}
    return AgendaOut(
        today=ag.today,
        overdue=[shown[t.id] for t in ag.overdue],
        days=[
            AgendaDayOut(
                date=d.date,
                tasks=[shown[t.id] for t in d.tasks],
                ghosts=[GhostOut(task_id=g.task.id, date=g.date) for g in d.ghosts],
                done=[
                    FinishedOut(task=shown[f.task.id], completed_at=f.at, due=f.due)
                    for f in done.get(d.date, [])
                ],
            )
            for d in ag.days
        ],
    )


@router.post("/parse", response_model=ParseOut, tags=["tasks"])
async def parse(body: ParseIn, svc: ServiceDep) -> ParseOut:
    r = await svc.parse(body.text)
    return ParseOut(
        title=r.title,
        due_date=r.due.date if r.due else None,
        due_time=r.due.time if r.due else None,
        duration_minutes=r.duration_minutes,
        recurrence=_rec(r.recurrence),
        area_id=r.area_id,
        project_id=r.project_id,
        unknown_project=r.unknown_project,
        label_ids=list(r.label_ids),
        unknown_labels=list(r.unknown_labels),
        priority=r.priority,
        status=r.status,
        tokens=[
            TokenOut(
                kind=str(t.kind), start=t.start, end=t.end, text=t.text, unresolved=t.unresolved
            )
            for t in r.tokens
        ],
    )
