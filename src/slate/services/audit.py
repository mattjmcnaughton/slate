"""Reading, verifying, and undoing the audit log (``slate/audit.py``).

Undo works from an entry's own before and after, never from a separate recipe:

- an update puts each changed field back to its ``before``, but only when every
  one still holds the entry's ``after``. When something changed it since, the undo
  is refused and the conflict names each field with what it holds now: Slate
  never overwrites a later edit;
- a created record is deleted (an item goes to the Trash, so that is undoable
  too); one that was edited since is refused, as above;
- a deleted record comes back with the same id and fields, and what the delete
  cleared elsewhere (an area's projects and items, a label on items) is put back
  where it is still empty; an item comes back out of the Trash.

An undo writes new entries that point at the one they reverse (``reverses_id``);
nothing is edited. An entry is reversed once; undoing the undo is a redo.
``irreversible`` says which entries cannot be undone and why.
"""

from __future__ import annotations

import builtins
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any
from uuid import UUID

from slate import audit
from slate.domain import Agent, Area, Comment, Label, Project, Settings, Task
from slate.repositories.audited import ENTITIES, RUN_MARKS, AuditedSettings
from slate.repositories.base import NotFoundError

if TYPE_CHECKING:
    from slate.domain import AuditEvent
    from slate.repositories.base import UnitOfWork

PAGE = 500

_REPOS: dict[str, tuple[str, type]] = {
    "task": ("tasks", Task),
    "comment": ("comments", Comment),
    "area": ("areas", Area),
    "project": ("projects", Project),
    "label": ("labels", Label),
    "agent": ("agents", Agent),
}

_WHY = {
    "task.purged": "It was deleted for good, with its comments and history.",
    "auth.signed_in": "A sign-in is a record of something that happened, not a change.",
    "workspace.created": "The workspace itself cannot be taken back.",
    "agent.created": "Named agents are never deleted; rename it in Settings → Agents.",
    "conversation": "Conversations are kept in the assistant; rename or archive them there.",
    "review": "This is a Review decision. Undo the change it applied instead.",
    "api_key": "Keys are security settings: create or revoke them in Settings → API keys.",
    "ai_key": "The AI key is never written to the log, so it cannot be put back.",
    "calendar_account": "Calendar connections reach your calendar server: change them in "
    "Settings → Calendars.",
    "secret": "It changed a secret, which the log never holds.",
    "streak": "Finishing a run of a repeating item counts toward its streak; it cannot be "
    "taken back.",
}


class UndoError(Exception):
    def __init__(self, code: str, message: str, conflicts: list[dict[str, Any]] | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.conflicts = conflicts or []

    def full(self) -> str:
        """The message with what each conflicting field holds now."""
        if not self.conflicts:
            return self.message
        now = "; ".join(f"{c['field']} is now {_shown(c['now'])}" for c in self.conflicts)
        return f"{self.message.rstrip('.')}: {now}. Nothing was changed."


def _shown(v: Any) -> str:
    if v is None or v == "" or v == []:
        return "empty"
    s = v if isinstance(v, str) else str(v)
    return f'"{s[:60]}"'


@dataclass(frozen=True)
class Verification:
    ok: bool
    entries: int
    head_seq: int
    head_hash: str
    broken_at: int | None = None
    problem: str | None = None


def irreversible(e: AuditEvent) -> str | None:
    """Why ``e`` cannot be undone, or None when it can."""
    family = e.action.split(".", 1)[0]
    if e.action in _WHY:
        return _WHY[e.action]
    if family in _WHY:
        return _WHY[family]
    if any(c.get("changed") for c in e.changes.values() if isinstance(c, dict)):
        return _WHY["secret"]
    if e.target_type == "task" and "completed_runs" in e.changes:
        return _WHY["streak"]
    if family not in (*_REPOS, "settings"):
        return "This kind of change cannot be undone."
    if family == "agent" and not e.action.endswith(".renamed"):
        return "Only renaming an agent can be undone."
    return None


# --- reading ----------------------------------------------------------------------


async def verify(uow: UnitOfWork) -> Verification:
    """Walk the workspace's chain from the first entry and recompute every hash.

    Catches an edited entry (its hash no longer matches), a deleted or inserted one (a
    gap in ``seq`` or a broken link), and reordering. It cannot see entries cut off
    the end, since nothing follows them: compare ``head_hash`` with one noted earlier.
    """
    seq, prev, count = 0, audit.GENESIS, 0
    while True:
        batch = await uow.audit.chain(seq, PAGE)
        for e in batch:
            problem = None
            if e.seq != seq + 1:
                problem = f"entry {seq + 1} is missing"
            elif e.prev_hash != prev:
                problem = f"entry {e.seq} does not follow entry {seq}"
            elif audit.entry_hash(e) != e.hash:
                problem = f"entry {e.seq} was changed after it was written"
            if problem:
                return Verification(False, count, seq, prev, broken_at=seq + 1, problem=problem)
            seq, prev, count = e.seq, e.hash, count + 1
        if len(batch) < PAGE:
            return Verification(True, count, seq, prev)


# --- undo -------------------------------------------------------------------------


def _conflict(field: str, expected: Any, now: Any) -> dict[str, Any]:
    return {"field": field, "expected": expected, "now": now}


def _snap(kind: str, entity: Any) -> dict[str, Any]:
    return ENTITIES[kind].snap(entity)


async def _undo_update(uow: UnitOfWork, e: AuditEvent) -> None:
    kind = e.target_type
    if kind == "settings":
        return await _undo_settings(uow, e)
    repo_name, cls = _REPOS[kind]
    repo = getattr(uow, repo_name)
    current = await repo.get(UUID(e.target_id))
    if current is None:
        raise UndoError("gone", "It no longer exists, or it is in the Trash.")
    now = _snap(kind, current)
    conflicts = [
        _conflict(f, c.get("after"), now.get(f))
        for f, c in e.changes.items()
        if now.get(f) != c.get("after")
    ]
    if conflicts:
        raise UndoError("conflict", "It was changed again since.", conflicts)
    for f, c in e.changes.items():
        setattr(current, f, audit.decode(cls, f, c.get("before")))
    await repo.update(current)


async def _undo_settings(uow: UnitOfWork, e: AuditEvent) -> None:
    current = await uow.settings.get()
    now = AuditedSettings.flat(current)
    conflicts = [
        _conflict(f, c.get("after"), now.get(f))
        for f, c in e.changes.items()
        if now.get(f) != c.get("after")
    ]
    if conflicts:
        raise UndoError("conflict", "These settings were changed again since.", conflicts)
    for path, c in e.changes.items():
        before = c.get("before")
        top, _, rest = path.partition(".")
        if not rest:
            setattr(current, top, audit.decode(Settings, top, before))
            continue
        node: dict[str, Any] = getattr(current, top)
        *parents, leaf = rest.split(".")
        for p in parents:
            node = node.setdefault(p, {})
        if before is None and leaf not in RUN_MARKS:
            node.pop(leaf, None)
        else:
            node[leaf] = before
    await uow.settings.save(current)


async def _undo_create(uow: UnitOfWork, e: AuditEvent) -> None:
    kind = e.target_type
    repo_name, _cls = _REPOS[kind]
    repo = getattr(uow, repo_name)
    target = UUID(e.target_id)
    current = await repo.get(target)
    if current is None:
        raise UndoError("gone", "It is already gone.")
    if kind == "task":
        await uow.tasks.trash(target)  # the Trash keeps it, so this is undoable too
        return
    now = _snap(kind, current)
    conflicts = [
        _conflict(f, c.get("after"), now.get(f))
        for f, c in e.changes.items()
        if now.get(f) != c.get("after")
    ]
    if conflicts:
        raise UndoError("conflict", "It was changed since it was made.", conflicts)
    await repo.delete(target)


async def _undo_delete(uow: UnitOfWork, e: AuditEvent) -> None:
    kind = e.target_type
    target = UUID(e.target_id)
    if kind == "task":
        try:
            await uow.tasks.restore(target)
        except NotFoundError:
            raise UndoError(
                "gone", "It is no longer in the Trash: restored already, or deleted for good."
            ) from None
        return
    repo_name, cls = _REPOS[kind]
    repo = getattr(uow, repo_name)
    if await repo.get(target) is not None:
        raise UndoError("conflict", "It is already back.")
    values = {f: audit.decode(cls, f, c.get("before")) for f, c in e.changes.items()}
    try:
        await repo.add(cls(id=target, **values))
    except (ValueError, NotFoundError) as err:
        raise UndoError("conflict", "It cannot be put back as it was.") from err
    await _put_back_links(uow, kind, target, e.meta)


async def _put_back_links(uow: UnitOfWork, kind: str, target: UUID, meta: dict) -> None:
    """Undo what deleting ``target`` cleared elsewhere, where it is still empty."""
    field = {"area": "area_id", "project": "project_id"}.get(kind)
    for tid in meta.get("tasks", []):
        task = await uow.tasks.get(UUID(tid))
        if task is None:
            continue
        if kind == "label":
            if target not in task.label_ids:
                task.label_ids = [*task.label_ids, target]
                await uow.tasks.update(task)
        elif field and getattr(task, field) is None:
            setattr(task, field, target)
            await uow.tasks.update(task)
    for pid in meta.get("projects", []):
        project = await uow.projects.get(UUID(pid))
        if project is not None and project.area_id is None:
            project.area_id = target
            await uow.projects.update(project)


async def _reverse(uow: UnitOfWork, e: AuditEvent) -> None:
    verb = e.action.split(".", 1)[1]
    with uow.trail.reverse(e.id):
        if verb == "created":
            await _undo_create(uow, e)
        elif verb == "deleted":
            await _undo_delete(uow, e)
        elif verb == "restored":
            try:
                await uow.tasks.trash(UUID(e.target_id or ""))
            except NotFoundError:
                raise UndoError("gone", "It is not out of the Trash anymore.") from None
        else:
            await _undo_update(uow, e)


async def undo(uow: UnitOfWork, ids: builtins.list[UUID]) -> builtins.list[AuditEvent]:
    """Reverse entries, newest first, all or nothing, in the caller's unit of work (the
    caller commits). Raises ``UndoError`` when one cannot be undone or has a conflict;
    the commit raises ``AlreadyReversedError`` if another undo of one won the race."""
    entries: builtins.list[AuditEvent] = []
    for i in dict.fromkeys(ids):
        e = await uow.audit.get(i)
        if e is None:
            raise UndoError("not_found", "No such entry in this workspace.")
        if why := irreversible(e):
            raise UndoError("irreversible", why)
        if await uow.audit.reversals([e.id]):
            raise UndoError("undone", "This was already undone.")
        entries.append(e)
    entries.sort(key=lambda e: e.seq, reverse=True)
    for e in entries:
        await _reverse(uow, e)
    return entries


def needs_owner(entries: builtins.list[AuditEvent]) -> bool:
    """Whether undoing these changes settings or deletes a project, area, or label for
    good, which only the owner may do: items may have been filed under it since. An
    item goes to the Trash, and a comment has nothing filed under it (one edited since
    is refused as a conflict), so taking either back is any undoer's call."""
    return any(
        e.target_type == "settings"
        or (e.action.endswith(".created") and e.target_type not in ("task", "comment"))
        for e in entries
    )


# --- presenting -------------------------------------------------------------------

# Over MCP an agent reads what happened to the work, not to Slate's security: keys,
# sign-ins, the AI key, and calendar connections stay out (``services/tools.py`` keeps
# agents away from secrets the same way). The log holds no secret values anywhere.
PRIVATE_FAMILIES = frozenset({"api_key", "ai_key", "auth", "calendar_account"})


def entry_json(e: AuditEvent, reversed_by: str | None = None) -> dict[str, Any]:
    why = irreversible(e)
    return {
        "id": str(e.id),
        "seq": e.seq,
        "occurred_at": e.occurred_at.isoformat() if e.occurred_at else None,
        "action": e.action,
        "actor": {"type": e.actor_type, "id": e.actor_id, "name": e.actor_name},
        "source": e.source,
        "group_id": str(e.group_id),
        "target": {"type": e.target_type, "id": e.target_id, "label": e.target_label},
        "item_id": e.item_id,
        "changes": e.changes,
        "meta": e.meta,
        "reverses_id": str(e.reverses_id) if e.reverses_id else None,
        "reversed_by": reversed_by,
        "undoable": why is None and reversed_by is None,
        "why_not": why,
        "hash": e.hash,
        "prev_hash": e.prev_hash,
    }


async def present(uow: UnitOfWork, entries: builtins.list[AuditEvent]) -> builtins.list[dict]:
    """Entries as JSON, each with the entry that undid it, if one did."""
    by = {}
    for r in await uow.audit.reversals([e.id for e in entries]):
        by.setdefault(r.reverses_id, str(r.id))
    return [entry_json(e, by.get(e.id)) for e in entries]
