"""The audit log under /api/audit: read it, verify its hash chain, and undo from it."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from slate.deps import BrowserUserDep, ServiceDep
from slate.domain import AuditFilter
from slate.repositories.audited import AlreadyReversedError
from slate.services import audit as audit_log

router = APIRouter(prefix="/api/audit", tags=["audit log"])


class AuditActor(BaseModel):
    type: str = Field(description="owner, assistant, background, mcp, or system")
    id: str | None = Field(description="The user, background agent key, or MCP agent id")
    name: str


class AuditTarget(BaseModel):
    type: str
    id: str | None
    label: str = Field(description="What it was called when this happened")


class AuditEntryOut(BaseModel):
    id: UUID
    seq: int = Field(description="Position in the workspace's chain, from 1")
    occurred_at: datetime
    action: str = Field(description="Verb style, such as task.updated or task.deleted")
    actor: AuditActor
    source: str = Field(description="ui, rest, mcp, agent, or system")
    group_id: UUID = Field(description="Shared by everything one request or agent run did")
    target: AuditTarget
    item_id: str | None = Field(description="The record whose history this belongs to")
    changes: dict[str, Any] = Field(
        description='Only what changed: {field: {"before", "after"}}; a secret is '
        '{field: {"changed": true}}'
    )
    meta: dict[str, Any]
    reverses_id: UUID | None = Field(description="Set on an entry written by an undo")
    reversed_by: UUID | None = Field(description="The entry that undid this one")
    undoable: bool
    why_not: str | None = Field(description="Why this cannot be undone")
    hash: str
    prev_hash: str


class AuditPage(BaseModel):
    entries: list[AuditEntryOut]
    next_before_seq: int | None = Field(description="Pass as before_seq for older entries")


class VerifyOut(BaseModel):
    ok: bool
    entries: int
    head_seq: int
    head_hash: str = Field(description="Note it: an entry cut off the end shows as a new head")
    broken_at: int | None
    problem: str | None


class UndoIn(BaseModel):
    ids: list[UUID] = Field(min_length=1, max_length=50)


class UndoOut(BaseModel):
    entries: list[AuditEntryOut] = Field(description="The new entries the undo wrote")


@router.get("", response_model=AuditPage)
async def list_entries(
    svc: ServiceDep,
    actor_type: str | None = None,
    actor_id: str | None = None,
    action: Annotated[
        str | None, Query(description='Exact, or a family ending in ".", such as "task."')
    ] = None,
    target_type: str | None = None,
    item_id: str | None = None,
    group_id: UUID | None = None,
    since: datetime | None = None,
    until: datetime | None = None,
    before_seq: int | None = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict[str, Any]:
    """Who changed what, newest first. Every write is here, with sign-ins and key
    creation; reads are not. Nothing in it is ever edited or deleted."""
    f = AuditFilter(
        actor_type=actor_type,
        actor_id=actor_id,
        action=action,
        target_type=target_type,
        item_id=item_id,
        group_id=group_id,
        since=since,
        until=until,
        before_seq=before_seq,
        limit=limit,
    )
    found = await svc.uow.audit.list(f)
    more = len(found) == limit and found[-1].seq > 1
    return {
        "entries": await audit_log.present(svc.uow, found),
        "next_before_seq": found[-1].seq if more else None,
    }


@router.get("/verify", response_model=VerifyOut)
async def verify(svc: ServiceDep) -> dict[str, Any]:
    """Recompute every hash from the first entry. An edited, deleted, inserted, or
    reordered entry breaks the chain at that entry."""
    return vars(await audit_log.verify(svc.uow))


@router.post(
    "/undo",
    response_model=UndoOut,
    responses={
        409: {"description": "Changed again since, or already undone; nothing was changed"},
        422: {"description": "This kind of entry cannot be undone"},
    },
)
async def undo(body: UndoIn, svc: ServiceDep, _: BrowserUserDep) -> dict[str, Any]:
    """Undo entries from their before values, newest first, all or nothing. Each undo is
    a new entry pointing at the one it reverses. A field changed since is never
    overwritten: the undo is refused with what it holds now."""
    uow = svc.uow
    mark = uow.trail.mark()
    try:
        await audit_log.undo(uow, body.ids)
        made = uow.trail.since(mark)
        await uow.commit()
    except audit_log.UndoError as e:
        status = 422 if e.code == "irreversible" else 404 if e.code == "not_found" else 409
        raise HTTPException(
            status, {"code": e.code, "message": e.full(), "conflicts": e.conflicts}
        ) from None
    except AlreadyReversedError:
        raise HTTPException(
            409, {"code": "undone", "message": "This was already undone.", "conflicts": []}
        ) from None
    return {"entries": await audit_log.present(uow, made)}
