"""SQLAlchemy models. Portable column types only, so SQLite and Postgres both work.

Every id is a UUID. Everything a person owns belongs to one workspace, and every
reference between owned rows carries ``workspace_id`` in a composite foreign key,
so the database itself refuses a link across workspaces. Deletes that should
clear a reference (an area's projects, a project's tasks) are done by the
repositories, since a composite SET NULL would also clear ``workspace_id``.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, time
from typing import Any
from uuid import UUID

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    Text,
    Time,
    UniqueConstraint,
    Uuid,
    false,
    text,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.types import TypeDecorator


class Base(DeclarativeBase):
    pass


class UTCDateTime(TypeDecorator):
    """Aware UTC datetimes on every backend (SQLite drops the zone otherwise)."""

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_bind_param(self, value: datetime | None, dialect: Any) -> datetime | None:
        if value is None:
            return None
        if value.tzinfo is None:
            raise ValueError("naive datetime")
        return value.astimezone(UTC)

    def process_result_value(self, value: datetime | None, dialect: Any) -> datetime | None:
        if value is None:
            return None
        return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


TS = UTCDateTime()
# Order keys (``slate.rank``) compare byte by byte; Postgres needs the C collation for that.
RANK = String(64).with_variant(String(64, collation="C"), "postgresql")


def _owned(table: str, *extra: Any) -> tuple:
    """Constraints every workspace-owned table shares."""
    return (
        UniqueConstraint("id", "workspace_id", name=f"uq_{table}_id_workspace"),
        *extra,
    )


def _ref(cols: str, target: str, name: str, ondelete: str | None = None) -> ForeignKeyConstraint:
    """Composite foreign key ``(<cols>, workspace_id)`` -> ``<target>(id, workspace_id)``."""
    return ForeignKeyConstraint(
        [cols, "workspace_id"],
        [f"{target}.id", f"{target}.workspace_id"],
        name=name,
        ondelete=ondelete,
    )


class UserRow(Base):
    __tablename__ = "users"
    __table_args__ = (UniqueConstraint("issuer", "subject"),)
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    issuer: Mapped[str] = mapped_column(String(255))
    subject: Mapped[str] = mapped_column(String(255))
    name: Mapped[str] = mapped_column(String(200))
    email: Mapped[str | None] = mapped_column(String(320))
    created_at: Mapped[datetime] = mapped_column(TS)
    last_login_at: Mapped[datetime] = mapped_column(TS)


class ModelKeyRow(Base):
    __tablename__ = "user_model_keys"
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), unique=True)
    provider: Mapped[str] = mapped_column(String(32))
    base_url: Mapped[str | None] = mapped_column(String(500))
    model: Mapped[str] = mapped_column(String(200))
    transcribe_model: Mapped[str] = mapped_column(String(200))
    ciphertext: Mapped[str] = mapped_column(Text)
    hint: Mapped[str] = mapped_column(String(8))
    created_at: Mapped[datetime] = mapped_column(TS)
    updated_at: Mapped[datetime] = mapped_column(TS)


class PushDeviceRow(Base):
    """A browser's Web Push subscription; a person's, not a workspace's."""

    __tablename__ = "push_devices"
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    endpoint: Mapped[str] = mapped_column(String(2048), unique=True)
    p256dh: Mapped[str] = mapped_column(String(200))
    auth: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(TS)
    last_seen_at: Mapped[datetime] = mapped_column(TS)


class ReminderSendRow(Base):
    """One reminder claimed for sending: a task at one instant, at most once."""

    __tablename__ = "reminder_sends"
    __table_args__ = (UniqueConstraint("task_id", "remind_at", name="uq_reminder_sends"),)
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    task_id: Mapped[UUID] = mapped_column(ForeignKey("tasks.id", ondelete="CASCADE"))
    remind_at: Mapped[datetime] = mapped_column(TS)
    sent_at: Mapped[datetime] = mapped_column(TS)


class WorkspaceRow(Base):
    __tablename__ = "workspaces"
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    # Unique: one workspace per user for now. Sharing would add a members table.
    owner_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), unique=True)
    name: Mapped[str] = mapped_column(String(200))
    timezone: Mapped[str] = mapped_column(String(64))
    next_task_number: Mapped[int] = mapped_column(Integer, default=1)
    agent_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    agent_mode: Mapped[str] = mapped_column(String(16), default="suggest")
    agent_instructions: Mapped[str] = mapped_column(Text, default="")
    background_agents: Mapped[dict[str, Any] | None] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(TS)


class ApiKeyRow(Base):
    __tablename__ = "api_keys"
    __table_args__ = (
        Index("ix_api_keys_user", "user_id"),
        _ref("agent_id", "agents", "fk_api_keys_agent"),
    )
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    workspace_id: Mapped[UUID] = mapped_column(ForeignKey("workspaces.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(120))
    digest: Mapped[str] = mapped_column(String(64), unique=True)
    kind: Mapped[str] = mapped_column(String(16))
    created_at: Mapped[datetime] = mapped_column(TS)
    last_used_at: Mapped[datetime | None] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)
    # OAuth connections only (null on keys made in Settings).
    client_id: Mapped[str | None] = mapped_column(Text)
    expires_at: Mapped[datetime | None] = mapped_column(TS)
    refresh_digest: Mapped[str | None] = mapped_column(String(64), unique=True)
    previous_refresh_digest: Mapped[str | None] = mapped_column(String(64), unique=True)
    refresh_expires_at: Mapped[datetime | None] = mapped_column(TS)
    # mcp keys: the agent this connection acts as.
    agent_id: Mapped[UUID | None] = mapped_column(Uuid)


class OAuthCodeRow(Base):
    __tablename__ = "oauth_codes"
    __table_args__ = (Index("ix_oauth_codes_user_created", "user_id", "created_at"),)
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    code_digest: Mapped[str] = mapped_column(String(64), unique=True)
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    workspace_id: Mapped[UUID] = mapped_column(ForeignKey("workspaces.id", ondelete="CASCADE"))
    client_id: Mapped[str] = mapped_column(Text)
    client_name: Mapped[str] = mapped_column(String(120))
    redirect_uri: Mapped[str] = mapped_column(Text)
    code_challenge: Mapped[str] = mapped_column(String(128))
    expires_at: Mapped[datetime] = mapped_column(TS)
    used_at: Mapped[datetime | None] = mapped_column(TS)
    api_key_id: Mapped[UUID | None] = mapped_column(ForeignKey("api_keys.id", ondelete="SET NULL"))
    # The consent screen's "Act as": an existing agent (checked again on redeem) or a new name.
    agent_id: Mapped[UUID | None] = mapped_column(Uuid)
    agent_name: Mapped[str | None] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(TS)


class OwnedMixin:
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    workspace_id: Mapped[UUID] = mapped_column(
        ForeignKey("workspaces.id", ondelete="CASCADE"), index=True
    )


class CalendarAccountRow(OwnedMixin, Base):
    """Another calendar read and written over CalDAV (``domain.CalendarAccount``)."""

    __tablename__ = "calendar_accounts"
    __table_args__ = _owned("calendar_accounts")
    provider: Mapped[str] = mapped_column(String(16))
    name: Mapped[str] = mapped_column(String(200))
    base_url: Mapped[str] = mapped_column(String(2048))
    username: Mapped[str] = mapped_column(String(320))
    ciphertext: Mapped[str] = mapped_column(Text)
    hint: Mapped[str] = mapped_column(String(8))
    calendars: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    write_calendar_url: Mapped[str | None] = mapped_column(String(2048))
    synced_uids: Mapped[list[str]] = mapped_column(JSON, default=list)
    synced_at: Mapped[datetime | None] = mapped_column(TS)
    created_at: Mapped[datetime] = mapped_column(TS)
    updated_at: Mapped[datetime] = mapped_column(TS)


class AgentRow(OwnedMixin, Base):
    """A named identity MCP connections act as (``domain.Agent``)."""

    __tablename__ = "agents"
    __table_args__ = _owned(
        "agents",
        Index(
            "uq_agents_client",
            "workspace_id",
            "client_id",
            unique=True,
            sqlite_where=text("client_id IS NOT NULL"),
            postgresql_where=text("client_id IS NOT NULL"),
        ),
    )
    name: Mapped[str] = mapped_column(String(120))
    client_id: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(TS)
    updated_at: Mapped[datetime] = mapped_column(TS)


class AreaRow(OwnedMixin, Base):
    __tablename__ = "areas"
    __table_args__ = _owned("areas")
    name: Mapped[str] = mapped_column(String(200))
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    color: Mapped[str] = mapped_column(String(16))
    position: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(TS)
    updated_at: Mapped[datetime] = mapped_column(TS)


class ProjectRow(OwnedMixin, Base):
    __tablename__ = "projects"
    __table_args__ = _owned("projects", _ref("area_id", "areas", "fk_projects_area"))
    name: Mapped[str] = mapped_column(String(200))
    area_id: Mapped[UUID | None] = mapped_column(Uuid)
    status: Mapped[str] = mapped_column(String(16))
    description: Mapped[str] = mapped_column(Text, default="")
    target_date: Mapped[date | None] = mapped_column(Date)
    color: Mapped[str | None] = mapped_column(String(16))
    rank: Mapped[str] = mapped_column(RANK)
    created_at: Mapped[datetime] = mapped_column(TS)
    updated_at: Mapped[datetime] = mapped_column(TS)


class LabelRow(OwnedMixin, Base):
    __tablename__ = "labels"
    __table_args__ = _owned("labels")
    name: Mapped[str] = mapped_column(String(100))
    color: Mapped[str] = mapped_column(String(16))
    created_at: Mapped[datetime] = mapped_column(TS)
    updated_at: Mapped[datetime] = mapped_column(TS)


class ItemTypeRow(OwnedMixin, Base):
    __tablename__ = "item_types"
    __table_args__ = _owned(
        "item_types", UniqueConstraint("workspace_id", "key", name="uq_item_types_key")
    )
    key: Mapped[str] = mapped_column(String(40))
    name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str] = mapped_column(Text, default="")
    color: Mapped[str] = mapped_column(String(16))
    actionable: Mapped[bool] = mapped_column(Boolean, default=True)
    lapse_missed: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    position: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(TS)
    updated_at: Mapped[datetime] = mapped_column(TS)


class TaskRow(OwnedMixin, Base):
    __tablename__ = "tasks"
    __table_args__ = _owned(
        "tasks",
        UniqueConstraint("workspace_id", "number", name="uq_tasks_number"),
        _ref("project_id", "projects", "fk_tasks_project"),
        _ref("area_id", "areas", "fk_tasks_area"),
        _ref("parent_id", "tasks", "fk_tasks_parent", "CASCADE"),
        # Cleared by the repositories when the note is deleted (see the module docstring).
        _ref("source_note_id", "tasks", "fk_tasks_source_note"),
        ForeignKeyConstraint(
            ["kind", "workspace_id"],
            ["item_types.key", "item_types.workspace_id"],
            name="fk_tasks_kind",
        ),
        _ref("assignee_agent_id", "agents", "fk_tasks_assignee_agent"),
        CheckConstraint(
            "assignee_user_id IS NULL OR assignee_agent_id IS NULL",
            name="ck_tasks_one_assignee",
        ),
        Index("ix_tasks_due_date", "workspace_id", "due_date"),
        Index("ix_tasks_assignee_agent", "workspace_id", "assignee_agent_id"),
        Index("ix_tasks_project_id", "project_id"),
        Index("ix_tasks_parent_id", "parent_id"),
        Index("ix_tasks_rank", "workspace_id", "rank"),
        Index("ix_tasks_project_rank", "project_id", "project_rank"),
    )
    number: Mapped[int] = mapped_column(Integer)
    title: Mapped[str] = mapped_column(String(500))
    description: Mapped[str] = mapped_column(Text, default="")
    kind: Mapped[str] = mapped_column(String(40), server_default="task")
    status: Mapped[str] = mapped_column(String(16))
    priority: Mapped[int] = mapped_column(Integer, default=0)
    project_id: Mapped[UUID | None] = mapped_column(Uuid)
    area_id: Mapped[UUID | None] = mapped_column(Uuid)
    parent_id: Mapped[UUID | None] = mapped_column(Uuid)
    due_date: Mapped[date | None] = mapped_column(Date)
    due_time: Mapped[time | None] = mapped_column(Time)
    duration_minutes: Mapped[int | None] = mapped_column(Integer)
    recurrence_rrule: Mapped[str | None] = mapped_column(String(500))
    recurrence_mode: Mapped[str | None] = mapped_column(String(32))
    recurrence_dtstart: Mapped[date | None] = mapped_column(Date)
    recurrence_time: Mapped[time | None] = mapped_column(Time)
    recurrence_text: Mapped[str | None] = mapped_column(String(200))
    completed_runs: Mapped[int] = mapped_column(Integer, default=0)
    completed_at: Mapped[datetime | None] = mapped_column(TS)
    # At most one (ck_tasks_one_assignee): the workspace's person or a named agent.
    assignee_user_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL", name="fk_tasks_assignee_user")
    )
    assignee_agent_id: Mapped[UUID | None] = mapped_column(Uuid)
    rank: Mapped[str] = mapped_column(RANK)
    project_rank: Mapped[str | None] = mapped_column(RANK)
    source_note_id: Mapped[UUID | None] = mapped_column(Uuid)
    # In the Trash since then; every read leaves these rows out unless it asks for them.
    deleted_at: Mapped[datetime | None] = mapped_column(TS)
    created_at: Mapped[datetime] = mapped_column(TS)
    updated_at: Mapped[datetime] = mapped_column(TS)


class TaskLabelRow(Base):
    __tablename__ = "task_labels"
    __table_args__ = (
        _ref("task_id", "tasks", "fk_task_labels_task", "CASCADE"),
        _ref("label_id", "labels", "fk_task_labels_label", "CASCADE"),
    )
    task_id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    label_id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    workspace_id: Mapped[UUID] = mapped_column(Uuid)


class CommentRow(OwnedMixin, Base):
    __tablename__ = "comments"
    __table_args__ = _owned(
        "comments",
        _ref("task_id", "tasks", "fk_comments_task", "CASCADE"),
        _ref("agent_id", "agents", "fk_comments_agent"),
        Index("ix_comments_task", "task_id"),
    )
    task_id: Mapped[UUID] = mapped_column(Uuid)
    body: Mapped[str] = mapped_column(Text)
    # Written by an agent: its kind (agent | mcp | a background agent's key) and MCP agent.
    via: Mapped[str | None] = mapped_column(String(32))
    agent_id: Mapped[UUID | None] = mapped_column(Uuid)
    created_at: Mapped[datetime] = mapped_column(TS)
    updated_at: Mapped[datetime] = mapped_column(TS)


class ActivityRow(Base):
    __tablename__ = "activity"
    __table_args__ = (
        _ref("task_id", "tasks", "fk_activity_task", "CASCADE"),
        Index("ix_activity_task", "task_id"),
        Index("ix_activity_workspace_created", "workspace_id", "created_at"),
    )
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    workspace_id: Mapped[UUID] = mapped_column(Uuid)
    task_id: Mapped[UUID] = mapped_column(Uuid)
    kind: Mapped[str] = mapped_column(String(32))
    data: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(TS)


class PendingChangeRow(Base):
    __tablename__ = "pending_changes"
    __table_args__ = (
        UniqueConstraint("id", "workspace_id", name="uq_pending_changes_id_workspace"),
        Index("ix_pending_changes_status", "workspace_id", "status"),
        _ref("agent_id", "agents", "fk_pending_changes_agent"),
    )
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    workspace_id: Mapped[UUID] = mapped_column(ForeignKey("workspaces.id", ondelete="CASCADE"))
    tool: Mapped[str] = mapped_column(String(64))
    input: Mapped[dict[str, Any]] = mapped_column(JSON)
    summary: Mapped[str] = mapped_column(Text)
    origin: Mapped[str] = mapped_column(String(16))
    created_by: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    status: Mapped[str] = mapped_column(String(16))
    error: Mapped[str | None] = mapped_column(Text)
    result: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    detail: Mapped[dict[str, Any] | None] = mapped_column(JSON)
    agent_id: Mapped[UUID | None] = mapped_column(Uuid)  # the MCP client's agent
    created_at: Mapped[datetime] = mapped_column(TS)
    resolved_at: Mapped[datetime | None] = mapped_column(TS)


class AgentConversationRow(Base):
    __tablename__ = "agent_conversations"
    __table_args__ = (
        # A user's unarchived conversations, newest first.
        Index(
            "ix_agent_conversations_user",
            "workspace_id",
            "user_id",
            "archived_at",
            "last_message_at",
        ),
    )
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    workspace_id: Mapped[UUID] = mapped_column(ForeignKey("workspaces.id", ondelete="CASCADE"))
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    title: Mapped[str] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(TS)
    last_message_at: Mapped[datetime] = mapped_column(TS)
    archived_at: Mapped[datetime | None] = mapped_column(TS)


class AgentMessageRow(Base):
    __tablename__ = "agent_messages"
    __table_args__ = (Index("ix_agent_messages_conversation", "conversation_id", "created_at"),)
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    workspace_id: Mapped[UUID] = mapped_column(ForeignKey("workspaces.id", ondelete="CASCADE"))
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    conversation_id: Mapped[UUID] = mapped_column(
        ForeignKey(
            "agent_conversations.id",
            ondelete="CASCADE",
            name="fk_agent_messages_conversation",
        )
    )
    role: Mapped[str] = mapped_column(String(16))
    content: Mapped[str] = mapped_column(Text)
    image_count: Mapped[int] = mapped_column(Integer, default=0)
    pending_change_ids: Mapped[list[str]] = mapped_column(JSON, default=list)
    created_at: Mapped[datetime] = mapped_column(TS)
