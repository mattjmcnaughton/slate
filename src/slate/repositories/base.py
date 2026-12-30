"""Repository and unit-of-work interfaces.

Two implementations exist: ``memory`` (an in-process fake for tests and local
development) and ``sql`` (SQLAlchemy on SQLite or Postgres). The contract tests
in ``tests/integration/test_repository_contract.py`` run against both.

A unit of work is opened for one workspace (``uow_factory(workspace_id)``).
Every owned repository (areas, projects, labels, tasks, comments, activity,
settings, agents) reads and writes only that workspace: an id from another workspace
behaves exactly like an id that does not exist. ``users``, ``workspaces``,
``api_keys``, ``oauth_codes``, ``push_devices``, and ``reminder_sends`` are not
workspace-scoped; sign-in and key checks use them from a unit of work opened
without a workspace.
"""

from __future__ import annotations

import builtins
from typing import TYPE_CHECKING, Protocol, Self

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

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
        AuditFilter,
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
        TaskFilter,
        Workspace,
    )
    from slate.repositories.audited import Trail


class NotFoundError(LookupError):
    """Raised by ``update``/``delete`` when the id does not exist in this workspace."""


class EntityRepository[T](Protocol):
    async def get(self, id: UUID) -> T | None: ...
    async def add(self, entity: T) -> T:
        """Insert into this workspace and return the entity with timestamps set.

        ``created_at``/``updated_at`` already set on the entity are kept, so
        imports can preserve original timestamps.
        """
        ...

    async def update(self, entity: T) -> T:
        """Persist every field and bump ``updated_at``."""
        ...

    async def delete(self, id: UUID) -> None: ...


class AreaRepository(EntityRepository["Area"], Protocol):
    async def list(self) -> builtins.list[Area]:
        """All areas ordered by position, then id."""
        ...


class ProjectRepository(EntityRepository["Project"], Protocol):
    async def list(self, area_id: UUID | None = None) -> builtins.list[Project]:
        """Projects ordered by rank, then id."""
        ...

    async def add(self, entity: Project) -> Project:
        """Insert; a project without a rank goes to the end of the order."""
        ...

    async def adjacent_rank(
        self, rank: str | None, *, after: bool, exclude: UUID | None = None
    ) -> str | None:
        """The nearest project rank after (or before) ``rank``, skipping ``exclude``.
        With no ``rank``, the first (or last) one. None when there is none."""
        ...


class LabelRepository(EntityRepository["Label"], Protocol):
    async def list(self) -> builtins.list[Label]:
        """All labels ordered by name."""
        ...


class AgentRepository(Protocol):
    """The workspace's named agents (MCP identities). Agents are never deleted."""

    async def get(self, id: UUID) -> Agent | None: ...
    async def get_by_client_id(self, client_id: str) -> Agent | None: ...
    async def list(self) -> builtins.list[Agent]:
        """Oldest first."""
        ...

    async def add(self, agent: Agent, /) -> Agent:
        """Refused when another agent of the workspace has its client_id (ValueError
        in memory, IntegrityError in SQL): check ``get_by_client_id`` first."""
        ...

    async def update(self, agent: Agent, /) -> Agent:
        """Saves name and client_id."""
        ...


class TaskRepository(EntityRepository["Task"], Protocol):
    """``get``, ``get_by_number``, and ``update`` see only tasks outside the Trash;
    ``list`` reaches the Trash with ``TaskFilter(trashed=True)``."""

    async def list(self, f: TaskFilter) -> builtins.list[Task]: ...

    async def get_by_number(self, number: int) -> Task | None:
        """The task whose key is SLT-<number> in this workspace."""
        ...

    async def add(self, entity: Task) -> Task:
        """Insert, assigning the workspace's next task number. A task without a rank,
        or in a project without a project rank, goes to the end of that order;
        ``update`` fills a missing project rank the same way. Raises ``ValueError`` if
        the id is taken, in the Trash or in any workspace."""
        ...

    async def adjacent_rank(
        self,
        rank: str | None,
        *,
        after: bool,
        project_id: UUID | None = None,
        exclude: UUID | None = None,
    ) -> str | None:
        """The nearest ``rank`` after (or before) ``rank``, skipping ``exclude``; with
        ``project_id``, the nearest ``project_rank`` in that project. With no ``rank``,
        the first (or last) one. None when there is none."""
        ...

    async def trash(self, id: UUID) -> None:
        """Move the task and its subtasks to the Trash, stamped with the same instant."""
        ...

    async def restore(self, id: UUID) -> Task:
        """Take a task out of the Trash, with the subtasks that went in with it."""
        ...

    async def delete(self, id: UUID) -> None:
        """Delete the task for good, in the Trash or not, with its subtasks, comments,
        and activity."""
        ...


class CommentRepository(EntityRepository["Comment"], Protocol):
    async def list_for_task(self, task_id: UUID) -> list[Comment]:
        """Oldest first."""
        ...

    async def count_by_task(self, task_ids: list[UUID]) -> dict[UUID, int]: ...

    async def list_all(self) -> list[Comment]:
        """Every comment in the workspace, oldest first."""
        ...


class CalendarAccountRepository(Protocol):
    """The workspace's other calendars (``services/calendars.py``)."""

    async def get(self, id: UUID) -> CalendarAccount | None: ...
    async def list(self) -> builtins.list[CalendarAccount]:
        """Oldest first."""
        ...

    async def add(self, account: CalendarAccount, /) -> CalendarAccount: ...
    async def update(self, account: CalendarAccount, /) -> CalendarAccount: ...
    async def delete(self, id: UUID) -> None: ...


class ActivityRepository(Protocol):
    async def add(self, entity: Activity, /) -> Activity: ...
    async def list_for_task(self, task_id: UUID) -> list[Activity]:
        """Oldest first."""
        ...

    async def list_between(
        self, kinds: tuple[str, ...], start: datetime, end: datetime
    ) -> list[Activity]:
        """Entries of these kinds made in [start, end), across the workspace, oldest first."""
        ...

    async def list_all(self) -> list[Activity]:
        """Every entry in the workspace, oldest first."""
        ...


class SettingsRepository(Protocol):
    """The current workspace's settings."""

    async def get(self) -> Settings: ...
    async def save(self, settings: Settings) -> Settings: ...


class PendingChangeRepository(Protocol):
    async def add(self, change: PendingChange) -> PendingChange: ...
    async def get(self, id: UUID) -> PendingChange | None: ...
    async def list(self, status: PendingStatus | None = None) -> builtins.list[PendingChange]:
        """Oldest first."""
        ...

    async def forget(self, before: datetime) -> None:
        """Delete what the assistant and MCP clients did (applied or undone) and was
        resolved before ``before``, and the morning plan's from before then whatever
        became of them. Other background agents' changes stay: they remember what was
        already proposed."""
        ...

    async def resolve(self, change: PendingChange, expect: PendingStatus | None = None) -> bool:
        """Set status, error, result, input, and detail if its status is still
        ``expect`` (default pending); False otherwise."""
        ...


class AgentConversationRepository(Protocol):
    async def add(self, conversation: AgentConversation, /) -> AgentConversation:
        """Raises ``ValueError`` if the id is taken, in any workspace."""
        ...

    async def get(self, id: UUID) -> AgentConversation | None:
        """With ``message_count``."""
        ...

    async def list_for_user(self, user_id: UUID) -> list[AgentConversation]:
        """Unarchived only, newest ``last_message_at`` first, with ``message_count``."""
        ...

    async def update(self, conversation: AgentConversation, /) -> None:
        """Save ``title``, ``last_message_at``, and ``archived_at``."""
        ...


class AgentMessageRepository(Protocol):
    async def add(self, message: AgentMessage, /) -> AgentMessage: ...
    async def list_for_conversation(self, conversation_id: UUID) -> list[AgentMessage]:
        """Oldest first."""
        ...


class AuditRepository(Protocol):
    """The audit log's storage (``slate/audit.py``). Reads see this unit of work's
    workspace; ``lock``, ``tail``, and ``add`` name the workspace, since a sign-in is
    logged from a unit of work opened without one. Nothing updates or deletes."""

    async def lock(self, workspace_id: UUID) -> None:
        """Hold the workspace's chain until commit (Postgres: an advisory lock; SQLite
        already lets one writer at a time; memory has nothing to race)."""
        ...

    async def tail(self, workspace_id: UUID) -> tuple[int, str] | None:
        """(seq, hash) of the workspace's newest entry; None when it has none."""
        ...

    async def add(self, event: AuditEvent, /) -> None: ...
    async def get(self, id: UUID) -> AuditEvent | None: ...
    async def list(self, f: AuditFilter) -> builtins.list[AuditEvent]:
        """Newest first."""
        ...

    async def chain(self, after_seq: int, limit: int) -> builtins.list[AuditEvent]:
        """Entries with seq > ``after_seq``, oldest first: the chain, page by page."""
        ...

    async def reversals(self, ids: builtins.list[UUID]) -> builtins.list[AuditEvent]:
        """Entries written by undoing any of ``ids``, oldest first."""
        ...


class UserRepository(Protocol):
    async def get(self, id: UUID) -> Account | None: ...
    async def record_sign_in(self, account: Account) -> Account:
        """Upsert by (issuer, subject): refresh name and email, stamp ``last_login_at``."""
        ...

    async def first(self) -> Account | None:
        """The deployment's first account: its owner, who set it up."""
        ...


class WorkspaceRepository(Protocol):
    async def get(self, id: UUID) -> Workspace | None: ...
    async def for_owner(self, user_id: UUID) -> Workspace | None: ...
    async def list(self) -> builtins.list[Workspace]: ...
    async def add(self, workspace: Workspace) -> Workspace: ...


class ApiKeyRepository(Protocol):
    async def add(self, key: ApiKey) -> ApiKey: ...
    async def get_by_digest(self, digest: str) -> ApiKey | None: ...
    async def list_for_user(self, user_id: UUID) -> list[ApiKey]:
        """Newest first, revoked keys included."""
        ...

    async def update(self, key: ApiKey) -> ApiKey:
        """Saves name, last_used_at, revoked_at, and agent_id."""
        ...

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
        """Swap a live connection's tokens in one conditional write, so a refresh
        token works once. None when no unrevoked, unexpired connection of
        ``client_id`` has that refresh token."""
        ...

    async def revoke_by_previous_refresh(self, refresh_digest: str, now: datetime) -> None:
        """Revoke the connection whose replaced refresh token this is."""
        ...


class OAuthCodeRepository(Protocol):
    """One-time OAuth authorization codes; not workspace-scoped."""

    async def add(self, code: OAuthCode) -> OAuthCode: ...
    async def redeem(self, code_digest: str, now: datetime) -> OAuthCode | None:
        """Mark an unused, unexpired code used in one conditional write; None otherwise."""
        ...

    async def get_by_digest(self, code_digest: str) -> OAuthCode | None: ...
    async def count_since(self, user_id: UUID, since: datetime) -> int: ...
    async def link(self, code_id: UUID, api_key_id: UUID) -> None:
        """Record the connection a redeemed code created."""
        ...


class ModelKeyRepository(Protocol):
    """Users' own AI keys; not workspace-scoped (a key belongs to a person)."""

    async def get_for_user(self, user_id: UUID) -> ModelKey | None: ...
    async def save(self, key: ModelKey) -> ModelKey:
        """Insert, or replace the user's existing key."""
        ...

    async def delete_for_user(self, user_id: UUID) -> None: ...


class PushDeviceRepository(Protocol):
    """People's Web Push subscriptions; not workspace-scoped (a device belongs to a person)."""

    async def list_for_user(self, user_id: UUID) -> builtins.list[PushDevice]: ...
    async def save(self, device: PushDevice) -> PushDevice:
        """Insert, or update the device with the same endpoint (moving it to this user)."""
        ...

    async def delete(self, id: UUID) -> None: ...
    async def delete_endpoint(self, user_id: UUID, endpoint: str) -> None: ...


class AccessRequestRepository(Protocol):
    """Requests to use Slate; not workspace-scoped, and written by signed-out visitors."""

    async def add(self, request: AccessRequest) -> bool:
        """Store it unless that email already asked (dismissed or not); True when stored."""
        ...

    async def count(self) -> int:
        """Every request stored, dismissed ones included."""
        ...

    async def list_open(self) -> builtins.list[AccessRequest]:
        """Requests not dismissed, newest first."""
        ...

    async def dismiss(self, id: UUID) -> bool:
        """Mark it dismissed; False when there is no such open request."""
        ...


class ReminderSendRepository(Protocol):
    async def claim(self, task_id: UUID, remind_at: datetime) -> bool:
        """Record that this reminder is being sent; False if it already was."""
        ...


class UnitOfWork(Protocol):
    """Repositories are read-only members so implementations may narrow their types."""

    @property
    def workspace_id(self) -> UUID | None:
        """The workspace this unit of work was opened for, if any."""
        ...

    @property
    def users(self) -> UserRepository: ...
    @property
    def workspaces(self) -> WorkspaceRepository: ...
    @property
    def api_keys(self) -> ApiKeyRepository: ...
    @property
    def model_keys(self) -> ModelKeyRepository: ...
    @property
    def push_devices(self) -> PushDeviceRepository: ...
    @property
    def reminder_sends(self) -> ReminderSendRepository: ...
    @property
    def access_requests(self) -> AccessRequestRepository: ...
    @property
    def oauth_codes(self) -> OAuthCodeRepository: ...
    @property
    def areas(self) -> AreaRepository: ...
    @property
    def projects(self) -> ProjectRepository: ...
    @property
    def labels(self) -> LabelRepository: ...
    @property
    def agents(self) -> AgentRepository: ...
    @property
    def calendar_accounts(self) -> CalendarAccountRepository: ...
    @property
    def tasks(self) -> TaskRepository: ...
    @property
    def comments(self) -> CommentRepository: ...
    @property
    def activity(self) -> ActivityRepository: ...
    @property
    def settings(self) -> SettingsRepository: ...
    @property
    def pending_changes(self) -> PendingChangeRepository: ...
    @property
    def agent_conversations(self) -> AgentConversationRepository: ...
    @property
    def agent_messages(self) -> AgentMessageRepository: ...
    @property
    def audit(self) -> AuditRepository: ...
    @property
    def trail(self) -> Trail:
        """What this unit of work will append to the audit log when it commits."""
        ...

    async def __aenter__(self) -> Self: ...
    async def __aexit__(self, *exc: object) -> None:
        """Roll back anything not committed."""
        ...

    async def commit(self) -> None: ...


class UnitOfWorkFactory(Protocol):
    def __call__(self, workspace_id: UUID | None = None) -> UnitOfWork:
        """Open a unit of work. Owned repositories need ``workspace_id``."""
        ...
