"""The audited unit of work: every write is logged in the transaction that makes it.

Both factories (``memory`` and ``sql``) hand out an ``AuditedUnitOfWork`` around
their own unit of work. Its repositories pass reads straight through. Each write
reads what was stored, makes the write, and records one ``AuditEvent`` with only
the fields that changed, in the ``Trail``. ``commit`` seals the trail into the
workspace's hash chain and appends it before the data commits, so an entry exists
exactly when its change does.

Logged: tasks, comments, areas, projects, labels, settings, Review decisions,
named agents, calendar accounts, conversations' titles and archiving, API keys
(created, renamed, revoked), the AI key, sign-ins, and new workspaces.

Not logged, on purpose: reads; bookkeeping no person decides (``last_used_at``,
token refreshes, OAuth codes, reminder sends, a calendar's sync cursor, background
agents' run marks, Review's 30-day cleanup); the per-item activity rows, which
restate a change already logged here; chat messages, which are their own record;
browser push subscriptions, which refresh on their own; and access requests from
signed-out visitors, which belong to no workspace.
"""

from __future__ import annotations

import contextlib
import dataclasses
from typing import TYPE_CHECKING, Any, Self

import structlog

from slate import audit
from slate.domain import (
    CLOSED_STATUSES,
    AuditEvent,
    PendingStatus,
    TaskFilter,
    task_key,
)

if TYPE_CHECKING:
    from collections.abc import Generator
    from uuid import UUID

    from slate.clock import Clock
    from slate.domain import (
        Account,
        Agent,
        AgentConversation,
        ApiKey,
        Comment,
        ModelKey,
        PendingChange,
        Settings,
        Task,
        Workspace,
    )

log = structlog.get_logger(__name__)

# Never part of an entry: identity, timestamps the database keeps, and storage detail.
_ALWAYS_SKIP = frozenset({"id", "workspace_id", "created_at", "updated_at"})
# The background agents' own run marks inside settings: written after every run.
RUN_MARKS = frozenset({"last_run_at", "cursor", "rules", "rules_at"})


class AlreadyReversedError(Exception):
    """Another undo of the same entry committed first."""


def _defaults(cls: Any) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for f in dataclasses.fields(cls):
        if f.default is not dataclasses.MISSING:
            out[f.name] = audit.encode(f.default)
        elif f.default_factory is not dataclasses.MISSING:
            out[f.name] = audit.encode(f.default_factory())
    return out


class Trail:
    """What a unit of work will append to the audit log when it commits."""

    def __init__(self, uow: AuditedUnitOfWork, clock: Clock) -> None:
        self._uow = uow
        self._clock = clock
        self.events: list[tuple[AuditEvent, UUID | None]] = []  # (event, owner to resolve)
        self.reversing: UUID | None = None

    def record(
        self,
        action: str,
        target_type: str,
        target_id: Any,
        *,
        changes: dict[str, Any] | None = None,
        label: str = "",
        item_id: Any = None,
        meta: dict[str, Any] | None = None,
        workspace_id: UUID | None = None,
        owner_id: UUID | None = None,
    ) -> AuditEvent:
        """Buffer one entry. Without ``workspace_id`` it goes to the unit of work's
        workspace, else to ``owner_id``'s workspace (found at commit)."""
        ctx = audit.current()
        meta = dict(meta or {})
        if ctx.via:
            meta.setdefault("via", ctx.via)
        tid = str(target_id) if target_id is not None else None
        event = AuditEvent(
            action=action,
            target_type=target_type,
            target_id=tid,
            actor_type=ctx.actor_type,
            actor_id=ctx.actor_id,
            actor_name=ctx.actor_name,
            source=ctx.source,
            group_id=ctx.group_id,
            changes=changes or {},
            target_label=label[:300],
            item_id=str(item_id) if item_id is not None else tid,
            meta=meta,
            reverses_id=self.reversing,
            workspace_id=workspace_id or self._uow.workspace_id,
            occurred_at=self._clock.now(),
        )
        self.events.append((event, owner_id))
        return event

    def mark(self) -> int:
        return len(self.events)

    def since(self, mark: int) -> list[AuditEvent]:
        """The entries recorded after ``mark``: what one tool call changed."""
        return [e for e, _ in self.events[mark:]]

    @contextlib.contextmanager
    def reverse(self, entry_id: UUID) -> Generator[None]:
        """Entries recorded inside are the undo of ``entry_id``."""
        before, self.reversing = self.reversing, entry_id
        try:
            yield
        finally:
            self.reversing = before

    async def flush(self) -> None:
        """Seal buffered entries into their workspaces' chains and store them."""
        pending, self.events = self.events, []
        if not pending:
            return
        inner = self._uow.inner
        ready: list[AuditEvent] = []
        for event, owner_id in pending:
            if event.workspace_id is None and owner_id is not None:
                ws = await inner.workspaces.for_owner(owner_id)
                event.workspace_id = ws.id if ws else None
            if event.workspace_id is None:
                log.warning("audit_event_without_workspace", action=event.action)
                continue
            if event.actor_type == audit.MCP and not event.actor_name and event.actor_id:
                event.actor_name = await self._agent_name(event.actor_id)
            ready.append(event)
        for ws in dict.fromkeys(e.workspace_id for e in ready):
            assert ws is not None
            await inner.audit.lock(ws)
            if inner.workspace_id == ws:
                # Checked under the chain's lock, so of two undos of one entry only the
                # first to commit gets through.
                undoing = [e.reverses_id for e in ready if e.reverses_id and e.workspace_id == ws]
                mine = {e.id for e in ready}
                if done := [r for r in await inner.audit.reversals(undoing) if r.id not in mine]:
                    raise AlreadyReversedError(str(done[0].reverses_id))
            seq, prev = await inner.audit.tail(ws) or (0, audit.GENESIS)
            for event in (e for e in ready if e.workspace_id == ws):
                seq += 1
                audit.seal(event, seq, prev)
                await inner.audit.add(event)
                prev = event.hash

    async def _agent_name(self, agent_id: str) -> str:
        from uuid import UUID

        try:
            agent = await self._uow.inner.agents.get(UUID(agent_id))
        except (RuntimeError, ValueError):
            agent = None
        return agent.name if agent else "MCP client"


# --- repositories -------------------------------------------------------------------


class _Passthrough:
    def __init__(self, inner: Any, uow: AuditedUnitOfWork) -> None:
        self._inner = inner
        self._uow = uow

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    @property
    def trail(self) -> Trail:
        return self._uow.trail


class _Entity(_Passthrough):
    """add/update/delete of a workspace-owned dataclass, diffed field by field."""

    kind = ""
    skip: frozenset[str] = frozenset()
    # Stored field -> name in the log, for secrets: only "changed" is ever written.
    secret: dict[str, str] = {}

    @classmethod
    def snap(cls, e: Any) -> dict[str, Any]:
        """The fields an entry compares and records, secrets under their shown name."""
        out = audit.snapshot(e, _ALWAYS_SKIP | cls.skip)
        for stored, shown in cls.secret.items():
            if stored in out:
                out[shown] = out.pop(stored)
        return out

    def _bare(self, snap: dict[str, Any], cls: type) -> dict[str, Any]:
        """A whole record without fields still at their defaults (created and deleted
        entries): the rest is what recreating it needs."""
        defaults = _defaults(cls)
        return {k: v for k, v in snap.items() if k not in defaults or defaults[k] != v}

    def label(self, e: Any) -> str:
        return getattr(e, "name", "") or ""

    def item(self, e: Any) -> Any:
        return e.id

    def _changes(self, before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
        return audit.diff(before, after, frozenset(self.secret.values()))

    async def add(self, entity: Any) -> Any:
        saved = await self._inner.add(entity)
        self.trail.record(
            f"{self.kind}.created",
            self.kind,
            saved.id,
            changes=self._changes({}, self._bare(self.snap(saved), type(saved))),
            label=self.label(saved),
            item_id=self.item(saved),
        )
        return saved

    def updated(self, old: Any, new: Any, changes: dict[str, Any]) -> str:
        return f"{self.kind}.updated"

    async def update(self, entity: Any) -> Any:
        old = await self._inner.get(entity.id)
        saved = await self._inner.update(entity)
        if old is not None:
            changes = self._changes(self.snap(old), self.snap(saved))
            if changes:
                self.trail.record(
                    self.updated(old, saved, changes),
                    self.kind,
                    saved.id,
                    changes=changes,
                    label=self.label(saved),
                    item_id=self.item(saved),
                )
        return saved

    async def cascade(self, id: UUID) -> dict[str, Any]:
        """What deleting ``id`` clears elsewhere, so undoing the delete can put it back."""
        return {}

    async def delete(self, id: UUID) -> None:
        old = await self._inner.get(id)
        meta = await self.cascade(id) if old is not None else {}
        await self._inner.delete(id)
        if old is not None:
            self.trail.record(
                f"{self.kind}.deleted",
                self.kind,
                id,
                changes=self._changes(self._bare(self.snap(old), type(old)), {}),
                label=self.label(old),
                item_id=self.item(old),
                meta=meta,
            )


async def _all_tasks(uow: AuditedUnitOfWork) -> list[Task]:
    tasks = uow.inner.tasks
    return [
        *await tasks.list(TaskFilter(include_closed=True, include_archived=True)),
        *await tasks.list(TaskFilter(include_closed=True, trashed=True)),
    ]


def _archiving(kind: str, changes: dict[str, Any]) -> str:
    """``area.archived`` or ``area.unarchived`` when only ``archived_at`` changed."""
    if set(changes) != {"archived_at"}:
        return f"{kind}.updated"
    return f"{kind}.archived" if changes["archived_at"]["after"] else f"{kind}.unarchived"


class AuditedAreas(_Entity):
    kind = "area"

    def updated(self, old: Any, new: Any, changes: dict[str, Any]) -> str:
        return _archiving(self.kind, changes)

    async def cascade(self, id: UUID) -> dict[str, Any]:
        projects = await self._uow.inner.projects.list()
        return {
            "tasks": [str(t.id) for t in await _all_tasks(self._uow) if t.area_id == id],
            "projects": [str(p.id) for p in projects if p.area_id == id],
        }


class AuditedProjects(_Entity):
    kind = "project"

    def updated(self, old: Any, new: Any, changes: dict[str, Any]) -> str:
        return _archiving(self.kind, changes)

    async def cascade(self, id: UUID) -> dict[str, Any]:
        return {"tasks": [str(t.id) for t in await _all_tasks(self._uow) if t.project_id == id]}


class AuditedLabels(_Entity):
    kind = "label"

    async def cascade(self, id: UUID) -> dict[str, Any]:
        return {"tasks": [str(t.id) for t in await _all_tasks(self._uow) if id in t.label_ids]}


class AuditedComments(_Entity):
    kind = "comment"

    def label(self, e: Comment) -> str:
        return e.body[:120]

    def item(self, e: Comment) -> Any:
        return e.task_id


class AuditedAgents(_Entity):
    kind = "agent"

    def updated(self, old: Agent, new: Agent, changes: dict[str, Any]) -> str:
        return "agent.renamed" if "name" in changes else "agent.updated"


class AuditedCalendarAccounts(_Entity):
    kind = "calendar_account"
    # The sync's own cursor, and the last characters of the password.
    skip = frozenset({"synced_uids", "synced_at", "hint"})
    secret = {"ciphertext": "password"}


def task_label(t: Task) -> str:
    return f"{task_key(t.number or 0)} {t.title}" if t.number else t.title


class AuditedTasks(_Entity):
    kind = "task"
    # The number never changes; the Trash is logged as task.deleted / task.restored.
    skip = frozenset({"number", "deleted_at"})

    @classmethod
    def snap(cls, e: Any) -> dict[str, Any]:
        out = super().snap(e)
        out["label_ids"] = sorted(out.get("label_ids") or [])  # a set: order is noise
        return out

    def label(self, e: Task) -> str:
        return task_label(e)

    def updated(self, old: Task, new: Task, changes: dict[str, Any]) -> str:
        if "status" in changes:
            if new.status in CLOSED_STATUSES and old.status not in CLOSED_STATUSES:
                return "task.completed" if str(new.status) == "done" else "task.canceled"
            if old.status in CLOSED_STATUSES and new.status not in CLOSED_STATUSES:
                return "task.reopened"
        if "completed_runs" in changes and changes["completed_runs"]["after"] > (
            changes["completed_runs"]["before"] or 0
        ):
            return "task.completed"
        return "task.updated"

    async def _trashed(self, id: UUID) -> Task | None:
        found = await self._inner.list(TaskFilter(trashed=True, include_closed=True, ids=(id,)))
        return found[0] if found else None

    async def trash(self, id: UUID) -> None:
        old = await self._inner.get(id)
        subtasks = await self._inner.list(TaskFilter(parent_id=id, include_closed=True))
        await self._inner.trash(id)
        if old is not None:
            self.trail.record(
                "task.deleted",
                "task",
                id,
                changes={"in_trash": {"before": False, "after": True}},
                label=task_label(old),
                meta={"subtasks": [str(t.id) for t in subtasks]} if subtasks else {},
            )

    async def restore(self, id: UUID) -> Task:
        task = await self._inner.restore(id)
        self.trail.record(
            "task.restored",
            "task",
            id,
            changes={"in_trash": {"before": True, "after": False}},
            label=task_label(task),
        )
        return task

    async def delete(self, id: UUID) -> None:
        old = await self._inner.get(id) or await self._trashed(id)
        await self._inner.delete(id)
        if old is not None:
            self.trail.record(
                "task.purged",
                "task",
                id,
                label=task_label(old),
                meta={"title": old.title},
            )


class AuditedSettings(_Passthrough):
    @staticmethod
    def flat(s: Settings) -> dict[str, Any]:
        out: dict[str, Any] = {}

        def walk(prefix: str, v: Any) -> None:
            if isinstance(v, dict):  # an empty one has no leaves
                for k, x in v.items():
                    walk(f"{prefix}.{k}", x)
            else:
                out[prefix] = v

        for k, v in audit.snapshot(s).items():
            if k in ("background_agents", "planning"):
                walk(k, v)
            else:
                out[k] = v
        return {
            k: v
            for k, v in out.items()
            if not (k.startswith("background_agents.") and k.rsplit(".", 1)[-1] in RUN_MARKS)
        }

    async def save(self, settings: Settings) -> Settings:
        old = await self._inner.get()
        saved = await self._inner.save(settings)
        changes = audit.diff(self.flat(old), self.flat(saved))
        if changes:
            self.trail.record(
                "settings.updated",
                "settings",
                self._uow.workspace_id,
                changes=changes,
                label="Settings",
            )
        return saved


class AuditedPendingChanges(_Passthrough):
    async def add(self, change: PendingChange) -> PendingChange:
        saved = await self._inner.add(change)
        if saved.status == PendingStatus.PENDING:
            self.trail.record(
                "review.proposed",
                "pending_change",
                saved.id,
                label=saved.summary,
                item_id=(saved.detail or {}).get("task_id") or saved.id,
                meta={"tool": saved.tool, "origin": saved.origin},
            )
        return saved

    async def resolve(self, change: PendingChange, expect: PendingStatus | None = None) -> bool:
        done = await self._inner.resolve(change, expect)
        if done and change.status != PendingStatus.PENDING:
            self.trail.record(
                f"review.{change.status}",
                "pending_change",
                change.id,
                changes={
                    "status": {"before": str(expect or "pending"), "after": str(change.status)}
                },
                label=change.summary,
                item_id=(change.detail or {}).get("task_id") or change.id,
                meta={"tool": change.tool, "origin": change.origin},
            )
        return done


class AuditedConversations(_Passthrough):
    async def add(self, c: AgentConversation) -> AgentConversation:
        saved = await self._inner.add(c)
        self.trail.record("conversation.created", "conversation", saved.id, label=saved.title)
        return saved

    async def update(self, c: AgentConversation) -> None:
        old = await self._inner.get(c.id)
        await self._inner.update(c)
        if old is None:
            return
        changes = audit.diff(
            {"title": old.title, "archived_at": audit.encode(old.archived_at)},
            {"title": c.title, "archived_at": audit.encode(c.archived_at)},
        )
        if changes:
            action = "conversation.archived" if "archived_at" in changes else "conversation.renamed"
            self.trail.record(action, "conversation", c.id, changes=changes, label=c.title)


class AuditedApiKeys(_Passthrough):
    async def add(self, key: ApiKey) -> ApiKey:
        saved = await self._inner.add(key)
        self.trail.record(
            "api_key.created",
            "api_key",
            saved.id,
            changes={
                k: {"before": None, "after": v}
                for k, v in (
                    ("name", saved.name),
                    ("kind", str(saved.kind)),
                    ("client_id", saved.client_id),
                    ("agent_id", audit.encode(saved.agent_id)),
                )
                if v is not None
            },
            label=saved.name,
            workspace_id=saved.workspace_id,
        )
        return saved

    async def update(self, key: ApiKey) -> ApiKey:
        old = next(
            (k for k in await self._inner.list_for_user(key.user_id) if k.id == key.id), None
        )
        saved = await self._inner.update(key)
        if old is None:
            return saved
        # last_used_at is a hint refreshed on use, not a change anyone makes.
        fields = ("name", "revoked_at", "agent_id")
        changes = audit.diff(
            {f: audit.encode(getattr(old, f)) for f in fields},
            {f: audit.encode(getattr(saved, f)) for f in fields},
        )
        if changes:
            action = "api_key.revoked" if "revoked_at" in changes else "api_key.updated"
            if set(changes) == {"name"}:
                action = "api_key.renamed"
            self.trail.record(
                action,
                "api_key",
                saved.id,
                changes=changes,
                label=saved.name,
                workspace_id=saved.workspace_id,
            )
        return saved


class AuditedModelKeys(_Passthrough):
    @staticmethod
    def snap(k: ModelKey | None) -> dict[str, Any]:
        if k is None:
            return {}
        return {
            "provider": k.provider,
            "model": k.model,
            "base_url": k.base_url,
            "transcribe_model": k.transcribe_model,
            "key": k.ciphertext,
        }

    async def save(self, key: ModelKey) -> ModelKey:
        old = await self._inner.get_for_user(key.user_id)
        saved = await self._inner.save(key)
        changes = audit.diff(self.snap(old), self.snap(saved), frozenset({"key"}))
        if changes:
            self.trail.record(
                "ai_key.saved",
                "ai_key",
                key.user_id,
                changes=changes,
                label="AI key",
                owner_id=key.user_id,
            )
        return saved

    async def delete_for_user(self, user_id: UUID) -> None:
        old = await self._inner.get_for_user(user_id)
        await self._inner.delete_for_user(user_id)
        if old is not None:
            self.trail.record(
                "ai_key.deleted",
                "ai_key",
                user_id,
                changes={"key": {"changed": True}},
                label="AI key",
                owner_id=user_id,
            )


class AuditedUsers(_Passthrough):
    async def record_sign_in(self, account: Account) -> Account:
        saved = await self._inner.record_sign_in(account)
        self.trail.record("auth.signed_in", "user", saved.id, label=saved.name, owner_id=saved.id)
        return saved


class AuditedWorkspaces(_Passthrough):
    async def add(self, workspace: Workspace) -> Workspace:
        saved = await self._inner.add(workspace)
        self.trail.record(
            "workspace.created", "workspace", saved.id, label=saved.name, workspace_id=saved.id
        )
        return saved


# The entity wrappers by the target type they log, for undo to compare against.
ENTITIES: dict[str, type[_Entity]] = {
    c.kind: c
    for c in (
        AuditedTasks,
        AuditedComments,
        AuditedAreas,
        AuditedProjects,
        AuditedLabels,
        AuditedAgents,
        AuditedCalendarAccounts,
    )
}


# --- the unit of work -----------------------------------------------------------------


class AuditedUnitOfWork:
    """A unit of work whose writes are logged; see the module docstring."""

    def __init__(self, inner: Any, clock: Clock) -> None:
        self.inner = inner
        self.trail = Trail(self, clock)
        self._cache: dict[str, Any] = {}

    def _wrap(self, name: str, cls: type) -> Any:
        repo = getattr(self.inner, name)
        cached = self._cache.get(name)
        if cached is None or cached._inner is not repo:
            cached = self._cache[name] = cls(repo, self)
        return cached

    @property
    def workspace_id(self) -> UUID | None:
        return self.inner.workspace_id

    # Logged.
    @property
    def users(self) -> Any:
        return self._wrap("users", AuditedUsers)

    @property
    def workspaces(self) -> Any:
        return self._wrap("workspaces", AuditedWorkspaces)

    @property
    def api_keys(self) -> Any:
        return self._wrap("api_keys", AuditedApiKeys)

    @property
    def model_keys(self) -> Any:
        return self._wrap("model_keys", AuditedModelKeys)

    @property
    def areas(self) -> Any:
        return self._wrap("areas", AuditedAreas)

    @property
    def projects(self) -> Any:
        return self._wrap("projects", AuditedProjects)

    @property
    def labels(self) -> Any:
        return self._wrap("labels", AuditedLabels)

    @property
    def agents(self) -> Any:
        return self._wrap("agents", AuditedAgents)

    @property
    def calendar_accounts(self) -> Any:
        return self._wrap("calendar_accounts", AuditedCalendarAccounts)

    @property
    def tasks(self) -> Any:
        return self._wrap("tasks", AuditedTasks)

    @property
    def comments(self) -> Any:
        return self._wrap("comments", AuditedComments)

    @property
    def settings(self) -> Any:
        return self._wrap("settings", AuditedSettings)

    @property
    def pending_changes(self) -> Any:
        return self._wrap("pending_changes", AuditedPendingChanges)

    @property
    def agent_conversations(self) -> Any:
        return self._wrap("agent_conversations", AuditedConversations)

    # Not logged (see the module docstring).
    @property
    def push_devices(self) -> Any:
        return self.inner.push_devices

    @property
    def reminder_sends(self) -> Any:
        return self.inner.reminder_sends

    @property
    def access_requests(self) -> Any:
        return self.inner.access_requests

    @property
    def oauth_codes(self) -> Any:
        return self.inner.oauth_codes

    @property
    def activity(self) -> Any:
        return self.inner.activity

    @property
    def agent_messages(self) -> Any:
        return self.inner.agent_messages

    @property
    def audit(self) -> Any:
        return self.inner.audit

    async def __aenter__(self) -> Self:
        await self.inner.__aenter__()
        self._cache.clear()
        return self

    async def __aexit__(self, *exc: object) -> None:
        self.trail.events.clear()
        await self.inner.__aexit__(*exc)

    async def commit(self) -> None:
        await self.trail.flush()
        await self.inner.commit()
