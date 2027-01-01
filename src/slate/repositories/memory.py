"""In-memory repositories: the fake used by tests and ``just dev``.

State lives in a ``MemoryDatabase`` shared by every unit of work created from
the same factory. Entities are copied on the way in and out, so callers cannot
mutate stored state by accident. Writes apply immediately; ``commit`` is a
no-op and nothing rolls back, which is the one deliberate difference from SQL.
Owned repositories see only rows of the unit of work's workspace.
"""

from __future__ import annotations

import builtins
import copy
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Self

from slate.domain import (
    AccessRequest,
    Account,
    Activity,
    Agent,
    AgentConversation,
    AgentMessage,
    ApiKey,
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
    PushDevice,
    Settings,
    Task,
    Workspace,
    agent_mode,
    archived_homes,
)
from slate.rank import key_between
from slate.repositories.audited import AuditedUnitOfWork
from slate.repositories.base import NotFoundError
from slate.repositories.filtering import matches, sort_tasks

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

    from slate.clock import Clock
    from slate.domain import AuditFilter, TaskFilter


@dataclass
class MemoryDatabase:
    tables: dict[str, dict[UUID, Any]] = field(default_factory=dict)

    def table(self, name: str) -> dict[UUID, Any]:
        return self.tables.setdefault(name, {})


class _Owned:
    def __init__(self, db: MemoryDatabase, clock: Clock, workspace_id: UUID | None) -> None:
        self.db = db
        self.clock = clock
        self._ws = workspace_id

    @property
    def ws(self) -> UUID:
        if self._ws is None:
            raise RuntimeError("this unit of work was opened without a workspace")
        return self._ws

    def mine(self, name: str) -> list[Any]:
        """This workspace's rows of ``name``, stored objects (not copies)."""
        return [r for r in self.db.table(name).values() if r.workspace_id == self.ws]


class _Repo[T](_Owned):
    name: str

    @property
    def rows(self) -> dict[UUID, T]:
        return self.db.table(self.name)

    def _row(self, id: UUID) -> Any:
        row: Any = self.rows.get(id)
        return row if row is not None and row.workspace_id == self.ws else None

    async def get(self, id: UUID) -> T | None:
        row = self._row(id)
        return copy.deepcopy(row) if row is not None else None

    async def add(self, entity: T) -> T:
        e: Any = copy.deepcopy(entity)
        if e.id in self.rows:
            raise ValueError(f"duplicate {self.name} id {e.id}")
        now = self.clock.now()
        e.workspace_id = self.ws
        e.created_at = e.created_at or now
        if hasattr(e, "updated_at"):
            e.updated_at = e.updated_at or e.created_at
        self._before_add(e)
        self.rows[e.id] = e
        return copy.deepcopy(e)

    def _before_add(self, e: Any) -> None:
        pass

    async def update(self, entity: T) -> T:
        e: Any = copy.deepcopy(entity)
        old = self._row(e.id)
        if old is None:
            raise NotFoundError(f"{self.name} {e.id}")
        e.workspace_id = self.ws
        e.updated_at = self.clock.now()
        self.rows[e.id] = e
        return copy.deepcopy(e)

    async def delete(self, id: UUID) -> None:
        if self._row(id) is None:
            raise NotFoundError(f"{self.name} {id}")
        del self.rows[id]

    def _all(self) -> list[T]:
        return [copy.deepcopy(r) for r in self.mine(self.name)]


def _adjacent(keys: builtins.list[str | None], rank: str | None, after: bool) -> str | None:
    """The nearest key after (or before) ``rank``; with no ``rank``, the first (last) key."""
    if after:
        found = [k for k in keys if k is not None and (rank is None or k > rank)]
        return min(found, default=None)
    found = [k for k in keys if k is not None and (rank is None or k < rank)]
    return max(found, default=None)


class MemoryAreaRepository(_Repo[Area]):
    name = "areas"

    async def list(self) -> builtins.list[Area]:
        return sorted(self._all(), key=lambda a: (a.position, a.id))

    async def delete(self, id: UUID) -> None:
        await super().delete(id)
        for row in (*self.mine("projects"), *self.mine("tasks")):
            if row.area_id == id:
                row.area_id = None


class MemoryProjectRepository(_Repo[Project]):
    name = "projects"

    async def list(self, area_id: UUID | None = None) -> builtins.list[Project]:
        rows = [p for p in self._all() if area_id is None or p.area_id == area_id]
        return sorted(rows, key=lambda p: (p.rank, p.id))

    def _before_add(self, e: Any) -> None:
        if not e.rank:
            e.rank = key_between(
                _adjacent([p.rank for p in self.mine(self.name)], None, False), None
            )

    async def adjacent_rank(
        self, rank: str | None, *, after: bool, exclude: UUID | None = None
    ) -> str | None:
        keys = [p.rank for p in self.mine(self.name) if p.id != exclude]
        return _adjacent(keys, rank, after)

    async def delete(self, id: UUID) -> None:
        await super().delete(id)
        for task in self.mine("tasks"):
            if task.project_id == id:
                task.project_id = None


class MemoryLabelRepository(_Repo[Label]):
    name = "labels"

    async def list(self) -> builtins.list[Label]:
        return sorted(self._all(), key=lambda label: (label.name.lower(), label.id))

    async def delete(self, id: UUID) -> None:
        await super().delete(id)
        for task in self.mine("tasks"):
            if id in task.label_ids:
                task.label_ids.remove(id)


class MemoryAgentRepository(_Repo[Agent]):
    name = "agents"

    def _client_taken(self, e: Agent) -> bool:
        return e.client_id is not None and any(
            a.client_id == e.client_id and a.id != e.id for a in self.mine(self.name)
        )

    def _before_add(self, e: Any) -> None:
        if self._client_taken(e):
            raise ValueError("an agent already has this client_id")

    async def update(self, entity: Agent) -> Agent:
        if self._client_taken(entity):
            raise ValueError("an agent already has this client_id")
        return await super().update(entity)

    async def get_by_client_id(self, client_id: str) -> Agent | None:
        return next((a for a in self._all() if a.client_id == client_id), None)

    async def list(self) -> builtins.list[Agent]:
        return sorted(self._all(), key=lambda a: (a.created_at, a.id))


class MemoryCalendarAccountRepository(_Repo[CalendarAccount]):
    name = "calendar_accounts"

    async def list(self) -> builtins.list[CalendarAccount]:
        return sorted(self._all(), key=lambda a: (a.created_at, a.id))


class MemoryTaskRepository(_Repo[Task]):
    name = "tasks"

    def _before_add(self, e: Any) -> None:
        ws = self.db.table("workspaces")[self.ws]
        e.number = ws.next_task_number
        ws.next_task_number += 1
        self._fill_ranks(e)

    def _fill_ranks(self, e: Task) -> None:
        others = [t for t in self.mine(self.name) if t.id != e.id]
        if not e.rank:
            e.rank = key_between(_adjacent([t.rank for t in others], None, False), None)
        if e.project_id is None:
            e.project_rank = None
        elif e.project_rank is None:
            keys = [t.project_rank for t in others if t.project_id == e.project_id]
            e.project_rank = key_between(_adjacent(keys, None, False), None)

    async def adjacent_rank(
        self,
        rank: str | None,
        *,
        after: bool,
        project_id: UUID | None = None,
        exclude: UUID | None = None,
    ) -> str | None:
        rows = [t for t in self.mine(self.name) if t.id != exclude]
        if project_id is None:
            return _adjacent([t.rank for t in rows], rank, after)
        keys = [t.project_rank for t in rows if t.project_id == project_id]
        return _adjacent(keys, rank, after)

    def _row(self, id: UUID) -> Any:
        row = super()._row(id)
        return row if row is not None and row.deleted_at is None else None

    async def get_by_number(self, number: int) -> Task | None:
        for row in self.mine(self.name):
            if row.number == number and row.deleted_at is None:
                return copy.deepcopy(row)
        return None

    async def update(self, entity: Task) -> Task:
        old = self._row(entity.id)
        if old is not None:
            entity = copy.deepcopy(entity)
            entity.number = old.number  # numbers never change
            self._fill_ranks(entity)
        return await super().update(entity)

    async def trash(self, id: UUID) -> None:
        if self._row(id) is None:
            raise NotFoundError(f"{self.name} {id}")
        now = self.clock.now()
        for row in self.mine(self.name):
            if (row.id == id or row.parent_id == id) and row.deleted_at is None:
                row.deleted_at = now

    async def restore(self, id: UUID) -> Task:
        row = self.rows.get(id)
        if row is None or row.workspace_id != self.ws or row.deleted_at is None:
            raise NotFoundError(f"{self.name} {id}")
        at = row.deleted_at
        for other in self.mine(self.name):
            if (other.id == id or other.parent_id == id) and other.deleted_at == at:
                other.deleted_at = None
        return copy.deepcopy(row)

    async def list(self, f: TaskFilter) -> builtins.list[Task]:
        projects = {p.id: p for p in self.mine("projects")}
        archived = archived_homes(list(self.mine("areas")), list(projects.values()))
        rows = [t for t in self._all() if matches(t, f, projects, archived)]
        return sort_tasks(rows, f)

    async def delete(self, id: UUID) -> None:
        row = self.rows.get(id)
        if row is None or row.workspace_id != self.ws:
            raise NotFoundError(f"{self.name} {id}")
        del self.rows[id]
        for child in [t.id for t in self.mine(self.name) if t.parent_id == id]:
            await self.delete(child)
        for name in ("comments", "activity"):
            table = self.db.table(name)
            for key in [k for k, v in table.items() if v.task_id == id]:
                del table[key]


class MemoryCommentRepository(_Repo[Comment]):
    name = "comments"

    async def list_for_task(self, task_id: UUID) -> list[Comment]:
        rows = [c for c in self._all() if c.task_id == task_id]
        return sorted(rows, key=lambda c: (c.created_at, c.id))

    async def list_all(self) -> list[Comment]:
        return sorted(self._all(), key=lambda c: (c.created_at, c.id))

    async def count_by_task(self, task_ids: list[UUID]) -> dict[UUID, int]:
        wanted = set(task_ids)
        counts: dict[UUID, int] = {}
        for c in self.mine(self.name):
            if c.task_id in wanted:
                counts[c.task_id] = counts.get(c.task_id, 0) + 1
        return counts


class MemoryActivityRepository(_Repo[Activity]):
    name = "activity"

    async def list_for_task(self, task_id: UUID) -> list[Activity]:
        rows = [a for a in self._all() if a.task_id == task_id]
        return sorted(rows, key=lambda a: (a.created_at, a.id))

    async def list_between(
        self, kinds: tuple[str, ...], start: datetime, end: datetime
    ) -> list[Activity]:
        rows = [
            a
            for a in self._all()
            if a.kind in kinds and a.created_at is not None and start <= a.created_at < end
        ]
        return sorted(rows, key=lambda a: (a.created_at, a.id))

    async def list_all(self) -> list[Activity]:
        return sorted(self._all(), key=lambda a: (a.created_at, a.id))


class MemorySettingsRepository(_Owned):
    def _workspace(self) -> Workspace:
        ws = self.db.table("workspaces").get(self.ws)
        if ws is None:
            raise NotFoundError(f"workspace {self.ws}")
        return ws

    async def get(self) -> Settings:
        w = self._workspace()
        return Settings(
            timezone=w.timezone,
            agent_enabled=w.agent_enabled,
            agent_mode=agent_mode(w.agent_mode),
            agent_instructions=w.agent_instructions,
            background_agents=copy.deepcopy(w.background_agents),
            planning=copy.deepcopy(w.planning),
            projects_by_area=w.projects_by_area,
        )

    async def save(self, settings: Settings) -> Settings:
        w = self._workspace()
        w.timezone = settings.timezone
        w.agent_enabled = settings.agent_enabled
        w.agent_mode = str(settings.agent_mode)
        w.agent_instructions = settings.agent_instructions
        w.background_agents = copy.deepcopy(settings.background_agents)
        w.planning = copy.deepcopy(settings.planning)
        w.projects_by_area = settings.projects_by_area
        return copy.deepcopy(settings)


class MemoryPendingChangeRepository(_Owned):
    name = "pending_changes"

    async def add(self, change: PendingChange) -> PendingChange:
        c = copy.deepcopy(change)
        c.workspace_id = self.ws
        c.created_at = c.created_at or self.clock.now()
        self.db.table(self.name)[c.id] = c
        return copy.deepcopy(c)

    async def get(self, id: UUID) -> PendingChange | None:
        row = self.db.table(self.name).get(id)
        return copy.deepcopy(row) if row is not None and row.workspace_id == self.ws else None

    async def list(self, status: PendingStatus | None = None) -> builtins.list[PendingChange]:
        rows = [r for r in self.mine(self.name) if status is None or r.status == status]
        return [copy.deepcopy(r) for r in sorted(rows, key=lambda r: (r.created_at, r.id))]

    async def forget(self, before: datetime) -> None:
        table = self.db.table(self.name)
        for r in self.mine(self.name):
            old = r.resolved_at is not None and r.resolved_at < before
            done = r.origin in ("agent", "mcp") and r.status in ("applied", "undone")
            if old and (done or r.origin == "plan"):
                del table[r.id]

    async def resolve(self, change: PendingChange, expect: PendingStatus | None = None) -> bool:
        row = self.db.table(self.name).get(change.id)
        if row is None or row.workspace_id != self.ws:
            return False
        if row.status != (expect or PendingStatus.PENDING):
            return False
        row.status, row.error, row.result = change.status, change.error, change.result
        row.input = copy.deepcopy(change.input)
        row.detail = copy.deepcopy(change.detail)
        row.resolved_at = self.clock.now()
        return True


class MemoryAgentConversationRepository(_Owned):
    name = "agent_conversations"

    def _out(self, row: AgentConversation) -> AgentConversation:
        c = copy.deepcopy(row)
        messages = self.db.table("agent_messages").values()
        c.message_count = sum(1 for m in messages if m.conversation_id == row.id)
        return c

    async def add(self, conversation: AgentConversation) -> AgentConversation:
        table = self.db.table(self.name)
        if conversation.id in table:
            raise ValueError(f"duplicate {self.name} id {conversation.id}")
        c = copy.deepcopy(conversation)
        c.workspace_id = self.ws
        c.created_at = c.created_at or self.clock.now()
        c.last_message_at = c.last_message_at or c.created_at
        c.message_count = 0
        table[c.id] = c
        return self._out(c)

    async def get(self, id: UUID) -> AgentConversation | None:
        row = self.db.table(self.name).get(id)
        return self._out(row) if row is not None and row.workspace_id == self.ws else None

    async def list_for_user(self, user_id: UUID) -> list[AgentConversation]:
        rows = [r for r in self.mine(self.name) if r.user_id == user_id and r.archived_at is None]
        rows.sort(key=lambda r: (r.last_message_at, r.id), reverse=True)
        return [self._out(r) for r in rows]

    async def update(self, conversation: AgentConversation) -> None:
        row = self.db.table(self.name).get(conversation.id)
        if row is None or row.workspace_id != self.ws:
            raise NotFoundError(f"{self.name} {conversation.id}")
        row.title = conversation.title
        row.last_message_at = conversation.last_message_at or row.last_message_at
        row.archived_at = conversation.archived_at


class MemoryAgentMessageRepository(_Owned):
    name = "agent_messages"

    async def add(self, m: AgentMessage) -> AgentMessage:
        if m.conversation_id not in self.db.table("agent_conversations"):
            raise ValueError(f"no conversation {m.conversation_id}")  # the foreign key
        c = copy.deepcopy(m)
        c.workspace_id = self.ws
        c.created_at = c.created_at or self.clock.now()
        self.db.table(self.name)[c.id] = c
        return copy.deepcopy(c)

    async def list_for_conversation(self, conversation_id: UUID) -> list[AgentMessage]:
        rows = [r for r in self.mine(self.name) if r.conversation_id == conversation_id]
        return [copy.deepcopy(r) for r in sorted(rows, key=lambda r: (r.created_at, r.id))]


class MemoryAuditRepository(_Owned):
    name = "audit_events"

    def _rows(self, workspace_id: UUID) -> builtins.list[AuditEvent]:
        rows = [e for e in self.db.table(self.name).values() if e.workspace_id == workspace_id]
        return sorted(rows, key=lambda e: e.seq)

    async def lock(self, workspace_id: UUID) -> None:
        return None

    async def tail(self, workspace_id: UUID) -> tuple[int, str] | None:
        rows = self._rows(workspace_id)
        return (rows[-1].seq, rows[-1].hash) if rows else None

    async def add(self, event: AuditEvent) -> None:
        table = self.db.table(self.name)
        if any(e.workspace_id == event.workspace_id and e.seq == event.seq for e in table.values()):
            raise ValueError("audit seq taken")
        table[event.id] = copy.deepcopy(event)

    async def get(self, id: UUID) -> AuditEvent | None:
        e = self.db.table(self.name).get(id)
        return copy.deepcopy(e) if e is not None and e.workspace_id == self.ws else None

    async def list(self, f: AuditFilter) -> builtins.list[AuditEvent]:
        def keep(e: AuditEvent) -> bool:
            if f.action and not (
                e.action.startswith(f.action) if f.action.endswith(".") else e.action == f.action
            ):
                return False
            return (
                (f.actor_type is None or e.actor_type == f.actor_type)
                and (f.actor_id is None or e.actor_id == f.actor_id)
                and (f.target_type is None or e.target_type == f.target_type)
                and (f.item_id is None or e.item_id == f.item_id)
                and (f.group_id is None or e.group_id == f.group_id)
                and (f.since is None or (e.occurred_at is not None and e.occurred_at >= f.since))
                and (f.until is None or (e.occurred_at is not None and e.occurred_at < f.until))
                and (f.before_seq is None or e.seq < f.before_seq)
            )

        found = [e for e in reversed(self._rows(self.ws)) if keep(e)]
        return [copy.deepcopy(e) for e in found[: f.limit]]

    async def chain(self, after_seq: int, limit: int) -> builtins.list[AuditEvent]:
        rows = [e for e in self._rows(self.ws) if e.seq > after_seq]
        return [copy.deepcopy(e) for e in rows[:limit]]

    async def reversals(self, ids: builtins.list[UUID]) -> builtins.list[AuditEvent]:
        wanted = set(ids)
        return [copy.deepcopy(e) for e in self._rows(self.ws) if e.reverses_id in wanted]


class MemoryUserRepository:
    def __init__(self, db: MemoryDatabase, clock: Clock) -> None:
        self.rows: dict[UUID, Account] = db.table("users")
        self.clock = clock

    async def get(self, id: UUID) -> Account | None:
        return copy.deepcopy(self.rows.get(id))

    async def record_sign_in(self, account: Account) -> Account:
        now = self.clock.now()
        row = next(
            (
                r
                for r in self.rows.values()
                if (r.issuer, r.subject) == (account.issuer, account.subject)
            ),
            None,
        )
        if row is None:
            row = Account(account.issuer, account.subject, account.name, id=account.id)
            row.created_at = now
            self.rows[row.id] = row
        row.name, row.email, row.last_login_at = account.name, account.email, now
        return copy.deepcopy(row)

    async def first(self) -> Account | None:
        rows = sorted(self.rows.values(), key=lambda r: (r.created_at or self.clock.now(), r.id))
        return copy.deepcopy(rows[0]) if rows else None


class MemoryWorkspaceRepository:
    def __init__(self, db: MemoryDatabase, clock: Clock) -> None:
        self.db = db
        self.rows: dict[UUID, Workspace] = db.table("workspaces")
        self.clock = clock

    async def get(self, id: UUID) -> Workspace | None:
        return copy.deepcopy(self.rows.get(id))

    async def for_owner(self, user_id: UUID) -> Workspace | None:
        return copy.deepcopy(next((w for w in self.rows.values() if w.owner_id == user_id), None))

    async def list(self) -> builtins.list[Workspace]:
        return [copy.deepcopy(w) for w in sorted(self.rows.values(), key=lambda w: w.id)]

    async def add(self, workspace: Workspace) -> Workspace:
        if any(w.owner_id == workspace.owner_id for w in self.rows.values()):
            raise ValueError(f"user {workspace.owner_id} already has a workspace")
        w = copy.deepcopy(workspace)
        w.created_at = w.created_at or self.clock.now()
        self.rows[w.id] = w
        return copy.deepcopy(w)


class MemoryApiKeyRepository:
    def __init__(self, db: MemoryDatabase, clock: Clock) -> None:
        self.rows: dict[UUID, ApiKey] = db.table("api_keys")
        self.clock = clock

    async def add(self, key: ApiKey) -> ApiKey:
        k = copy.deepcopy(key)
        k.created_at = k.created_at or self.clock.now()
        self.rows[k.id] = k
        return copy.deepcopy(k)

    async def get_by_digest(self, digest: str) -> ApiKey | None:
        return copy.deepcopy(next((k for k in self.rows.values() if k.digest == digest), None))

    async def list_for_user(self, user_id: UUID) -> list[ApiKey]:
        rows = [copy.deepcopy(k) for k in self.rows.values() if k.user_id == user_id]
        return sorted(rows, key=lambda k: k.id, reverse=True)

    async def update(self, key: ApiKey) -> ApiKey:
        if key.id not in self.rows:
            raise NotFoundError(f"api key {key.id}")
        stored = self.rows[key.id]
        stored.name, stored.last_used_at, stored.revoked_at = (
            key.name,
            key.last_used_at,
            key.revoked_at,
        )
        stored.agent_id = key.agent_id
        return copy.deepcopy(stored)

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
        for k in self.rows.values():
            if (
                k.refresh_digest == refresh_digest
                and k.client_id == client_id
                and k.revoked_at is None
                and k.refresh_expires_at is not None
                and k.refresh_expires_at > now
            ):
                k.digest, k.expires_at = digest, expires_at
                k.previous_refresh_digest = refresh_digest
                k.refresh_digest, k.refresh_expires_at = new_refresh_digest, refresh_expires_at
                return copy.deepcopy(k)
        return None

    async def revoke_by_previous_refresh(self, refresh_digest: str, now: datetime) -> None:
        for k in self.rows.values():
            if k.previous_refresh_digest == refresh_digest and k.revoked_at is None:
                k.revoked_at = now


class MemoryOAuthCodeRepository:
    def __init__(self, db: MemoryDatabase, clock: Clock) -> None:
        self.rows: dict[UUID, OAuthCode] = db.table("oauth_codes")
        self.clock = clock

    async def add(self, code: OAuthCode) -> OAuthCode:
        c = copy.deepcopy(code)
        c.created_at = c.created_at or self.clock.now()
        self.rows[c.id] = c
        return copy.deepcopy(c)

    async def redeem(self, code_digest: str, now: datetime) -> OAuthCode | None:
        for c in self.rows.values():
            if c.code_digest == code_digest and c.used_at is None and c.expires_at > now:
                c.used_at = now
                return copy.deepcopy(c)
        return None

    async def get_by_digest(self, code_digest: str) -> OAuthCode | None:
        found = next((c for c in self.rows.values() if c.code_digest == code_digest), None)
        return copy.deepcopy(found)

    async def count_since(self, user_id: UUID, since: datetime) -> int:
        return sum(
            1
            for c in self.rows.values()
            if c.user_id == user_id and c.created_at is not None and c.created_at > since
        )

    async def link(self, code_id: UUID, api_key_id: UUID) -> None:
        self.rows[code_id].api_key_id = api_key_id


class MemoryModelKeyRepository:
    def __init__(self, db: MemoryDatabase, clock: Clock) -> None:
        self.rows: dict[UUID, ModelKey] = db.table("model_keys")  # by user id
        self.clock = clock

    async def get_for_user(self, user_id: UUID) -> ModelKey | None:
        return copy.deepcopy(self.rows.get(user_id))

    async def save(self, key: ModelKey) -> ModelKey:
        k = copy.deepcopy(key)
        now = self.clock.now()
        old = self.rows.get(k.user_id)
        k.id, k.created_at = (old.id, old.created_at) if old else (k.id, now)
        k.updated_at = now
        self.rows[k.user_id] = k
        return copy.deepcopy(k)

    async def delete_for_user(self, user_id: UUID) -> None:
        self.rows.pop(user_id, None)


class MemoryPushDeviceRepository:
    def __init__(self, db: MemoryDatabase, clock: Clock) -> None:
        self.rows: dict[UUID, PushDevice] = db.table("push_devices")
        self.clock = clock

    async def list_for_user(self, user_id: UUID) -> builtins.list[PushDevice]:
        mine = [d for d in self.rows.values() if d.user_id == user_id]
        return [copy.deepcopy(d) for d in sorted(mine, key=lambda d: d.id)]

    async def save(self, device: PushDevice) -> PushDevice:
        d = copy.deepcopy(device)
        now = self.clock.now()
        old = next((x for x in self.rows.values() if x.endpoint == d.endpoint), None)
        if old is not None:
            del self.rows[old.id]
            d.id, d.created_at = old.id, old.created_at
        else:
            d.created_at = now
        d.last_seen_at = now
        self.rows[d.id] = d
        return copy.deepcopy(d)

    async def delete(self, id: UUID) -> None:
        self.rows.pop(id, None)

    async def delete_endpoint(self, user_id: UUID, endpoint: str) -> None:
        for d in list(self.rows.values()):
            if d.user_id == user_id and d.endpoint == endpoint:
                del self.rows[d.id]


class MemoryAccessRequestRepository:
    def __init__(self, db: MemoryDatabase, clock: Clock) -> None:
        self.rows: dict[UUID, AccessRequest] = db.table("access_requests")
        self.clock = clock

    async def add(self, request: AccessRequest) -> bool:
        if any(r.email == request.email for r in self.rows.values()):
            return False
        r = copy.deepcopy(request)
        r.created_at, r.dismissed_at = self.clock.now(), None
        self.rows[r.id] = r
        return True

    async def count(self) -> int:
        return len(self.rows)

    async def list_open(self) -> builtins.list[AccessRequest]:
        open_ = [r for r in self.rows.values() if r.dismissed_at is None]
        open_.sort(key=lambda r: (r.created_at, r.id), reverse=True)
        return [copy.deepcopy(r) for r in open_]

    async def dismiss(self, id: UUID) -> bool:
        r = self.rows.get(id)
        if r is None or r.dismissed_at is not None:
            return False
        r.dismissed_at = self.clock.now()
        return True


class MemoryReminderSendRepository:
    def __init__(self, db: MemoryDatabase) -> None:
        self.rows: dict[Any, bool] = db.table("reminder_sends")  # by (task id, instant)

    async def claim(self, task_id: UUID, remind_at: datetime) -> bool:
        if (task_id, remind_at) in self.rows:
            return False
        self.rows[(task_id, remind_at)] = True
        return True


class MemoryUnitOfWork:
    def __init__(self, db: MemoryDatabase, clock: Clock, workspace_id: UUID | None) -> None:
        self.workspace_id = workspace_id
        self.users = MemoryUserRepository(db, clock)
        self.workspaces = MemoryWorkspaceRepository(db, clock)
        self.api_keys = MemoryApiKeyRepository(db, clock)
        self.model_keys = MemoryModelKeyRepository(db, clock)
        self.push_devices = MemoryPushDeviceRepository(db, clock)
        self.reminder_sends = MemoryReminderSendRepository(db)
        self.access_requests = MemoryAccessRequestRepository(db, clock)
        self.oauth_codes = MemoryOAuthCodeRepository(db, clock)
        self.areas = MemoryAreaRepository(db, clock, workspace_id)
        self.projects = MemoryProjectRepository(db, clock, workspace_id)
        self.labels = MemoryLabelRepository(db, clock, workspace_id)
        self.agents = MemoryAgentRepository(db, clock, workspace_id)
        self.calendar_accounts = MemoryCalendarAccountRepository(db, clock, workspace_id)
        self.tasks = MemoryTaskRepository(db, clock, workspace_id)
        self.comments = MemoryCommentRepository(db, clock, workspace_id)
        self.activity = MemoryActivityRepository(db, clock, workspace_id)
        self.settings = MemorySettingsRepository(db, clock, workspace_id)
        self.pending_changes = MemoryPendingChangeRepository(db, clock, workspace_id)
        self.agent_conversations = MemoryAgentConversationRepository(db, clock, workspace_id)
        self.agent_messages = MemoryAgentMessageRepository(db, clock, workspace_id)
        self.audit = MemoryAuditRepository(db, clock, workspace_id)

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *exc: object) -> None:
        return None

    async def commit(self) -> None:
        return None


class MemoryUnitOfWorkFactory:
    def __init__(self, clock: Clock, db: MemoryDatabase | None = None) -> None:
        self.clock = clock
        self.db = db or MemoryDatabase()

    def __call__(self, workspace_id: UUID | None = None) -> AuditedUnitOfWork:
        return AuditedUnitOfWork(MemoryUnitOfWork(self.db, self.clock, workspace_id), self.clock)
