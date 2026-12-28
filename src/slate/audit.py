"""The audit log's core: who is acting, how values are written down, and the hash chain.

Every write goes through ``repositories/audited.py``, which diffs it against what
was stored and buffers one ``AuditEvent`` per change. The unit of work appends the
buffer when it commits, in the same transaction as the change, so the log and the
data cannot disagree. This module holds what that needs and nothing that stores:

- ``AuditContext``: the actor, the source, and the group (one request, one tool
  call, one agent run). Entry points set it with ``acting_as``; a write outside any
  of them is the system's.
- ``encode``/``decode``: field values as JSON and back, so an entry's ``before`` is
  enough to put a field back (``services/audit.py`` undoes from it).
- ``entry_hash``: SHA-256 over an entry's canonical JSON and the previous entry's
  hash. Editing, deleting, or reordering a stored entry breaks every hash after it.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import types
import typing
from collections.abc import Generator
from contextvars import ContextVar
from dataclasses import dataclass, field, fields, is_dataclass, replace
from datetime import UTC, date, datetime, time
from enum import Enum
from typing import TYPE_CHECKING, Any
from uuid import UUID

from slate.domain import new_id
from slate.scheduling import Recurrence, RecurrenceMode

if TYPE_CHECKING:
    from slate.domain import AuditEvent

GENESIS = "0" * 64

# Actors. The owner is Matt in the browser or with a REST key; ``assistant`` is the
# sidebar agent; ``background`` is a named background agent; ``mcp`` is a named MCP
# client; ``system`` is Slate itself (calendar sync, rolling habits forward).
OWNER, ASSISTANT, BACKGROUND, MCP, SYSTEM = "owner", "assistant", "background", "mcp", "system"
ASSISTANT_NAME = "Slate agent"


@dataclass(frozen=True)
class AuditContext:
    actor_type: str
    actor_name: str
    source: str  # ui | rest | mcp | agent | system
    actor_id: str | None = None
    group_id: UUID = field(default_factory=new_id)
    # For a REST call, the key's name; shown with the entry, never a secret.
    via: str | None = None


_current: ContextVar[AuditContext | None] = ContextVar("audit_context", default=None)


def current() -> AuditContext:
    """Who is acting now: the innermost ``acting_as``, else the system."""
    ctx = _current.get()
    return ctx if ctx is not None else AuditContext(SYSTEM, "Slate", SYSTEM)


def set_context(ctx: AuditContext) -> None:
    """Set the actor for the rest of this task (a request's dependency uses it)."""
    _current.set(ctx)


@contextlib.contextmanager
def acting_as(ctx: AuditContext) -> Generator[AuditContext]:
    token = _current.set(ctx)
    try:
        yield ctx
    finally:
        _current.reset(token)


def regroup(ctx: AuditContext) -> AuditContext:
    """The same actor under a new group id (one tool call within a longer run)."""
    return replace(ctx, group_id=new_id())


# --- values ---------------------------------------------------------------------------


def encode(v: Any) -> Any:
    """A field value as plain JSON (str, int, bool, None, list, dict)."""
    if v is None or isinstance(v, bool | int | float | str) and not isinstance(v, Enum):
        return v
    if isinstance(v, Enum):
        return v.value
    if isinstance(v, UUID):
        return str(v)
    if isinstance(v, datetime):
        return v.astimezone(UTC).isoformat()
    if isinstance(v, date | time):
        return v.isoformat()
    if isinstance(v, Recurrence):
        return {
            "rrule": v.rrule,
            "mode": str(v.mode),
            "dtstart": v.dtstart.isoformat(),
            "time": v.time.isoformat() if v.time else None,
            "text": v.text,
        }
    if isinstance(v, list | tuple | set | frozenset):
        return [encode(x) for x in v]
    if isinstance(v, dict):
        return {str(k): encode(x) for k, x in v.items()}
    if is_dataclass(v) and not isinstance(v, type):
        return {f.name: encode(getattr(v, f.name)) for f in fields(v)}
    return str(v)


def _decode_as(tp: Any, v: Any) -> Any:
    if v is None:
        return None
    origin = typing.get_origin(tp)
    if origin in (typing.Union, types.UnionType):
        for arg in typing.get_args(tp):
            if arg is type(None):
                continue
            return _decode_as(arg, v)
    if origin is list:
        (inner,) = typing.get_args(tp) or (Any,)
        return [_decode_as(inner, x) for x in v]
    if tp is UUID:
        return UUID(v)
    if tp is datetime:
        return datetime.fromisoformat(v)
    if tp is date:
        return date.fromisoformat(v)
    if tp is time:
        return time.fromisoformat(v)
    if tp is Recurrence:
        return Recurrence(
            rrule=v["rrule"],
            mode=RecurrenceMode(v["mode"]),
            dtstart=date.fromisoformat(v["dtstart"]),
            time=time.fromisoformat(v["time"]) if v.get("time") else None,
            text=v.get("text", ""),
        )
    if isinstance(tp, type) and issubclass(tp, Enum):
        return tp(v)
    return v


def decode(cls: type, name: str, v: Any) -> Any:
    """The Python value of ``cls``'s field ``name`` from its ``encode``d form."""
    return _decode_as(typing.get_type_hints(cls)[name], v)


def snapshot(entity: Any, skip: frozenset[str] = frozenset()) -> dict[str, Any]:
    """An entity's fields as JSON, without ``skip``."""
    return {f.name: encode(getattr(entity, f.name)) for f in fields(entity) if f.name not in skip}


def diff(
    before: dict[str, Any], after: dict[str, Any], secret: frozenset[str] = frozenset()
) -> dict[str, Any]:
    """The fields that differ, as ``{field: {before, after}}``; a secret only says so."""
    out: dict[str, Any] = {}
    for k in sorted(before.keys() | after.keys()):
        a, b = before.get(k), after.get(k)
        if a == b:
            continue
        out[k] = {"changed": True} if k in secret else {"before": a, "after": b}
    return out


# --- the hash chain -------------------------------------------------------------------


def _ts(v: datetime | None) -> str | None:
    return v.astimezone(UTC).isoformat(timespec="microseconds") if v else None


def canonical(e: AuditEvent) -> str:
    """The entry's content as one canonical JSON string: what its hash covers."""
    body = {
        "id": str(e.id),
        "workspace_id": str(e.workspace_id) if e.workspace_id else None,
        "seq": e.seq,
        "occurred_at": _ts(e.occurred_at),
        "action": e.action,
        "actor_type": e.actor_type,
        "actor_id": e.actor_id,
        "actor_name": e.actor_name,
        "source": e.source,
        "group_id": str(e.group_id),
        "target_type": e.target_type,
        "target_id": e.target_id,
        "target_label": e.target_label,
        "item_id": e.item_id,
        "changes": e.changes,
        "meta": e.meta,
        "reverses_id": str(e.reverses_id) if e.reverses_id else None,
        "prev_hash": e.prev_hash,
    }
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def entry_hash(e: AuditEvent) -> str:
    return hashlib.sha256(canonical(e).encode()).hexdigest()


def seal(e: AuditEvent, seq: int, prev_hash: str) -> None:
    """Give a new entry its place in the chain."""
    e.seq, e.prev_hash = seq, prev_hash
    e.hash = entry_hash(e)
