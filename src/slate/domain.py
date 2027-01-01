"""Domain entities, independent of storage.

Repositories return and accept these dataclasses; SQLAlchemy models never leave
``repositories/sql.py``.
"""

from __future__ import annotations

import os
import threading
import time as _time
from dataclasses import dataclass, field
from datetime import date, datetime, time
from enum import StrEnum
from typing import Any
from uuid import UUID

from slate.scheduling import Recurrence


class TaskStatus(StrEnum):
    BACKLOG = "backlog"
    TODO = "todo"
    IN_PROGRESS = "in_progress"
    DONE = "done"
    CANCELED = "canceled"


CLOSED_STATUSES = frozenset({TaskStatus.DONE, TaskStatus.CANCELED})


class ProjectStatus(StrEnum):
    PLANNED = "planned"
    ACTIVE = "active"
    PAUSED = "paused"
    DONE = "done"
    CANCELED = "canceled"


# 0 none, 1 urgent, 2 high, 3 medium, 4 low (Linear's order).
PRIORITIES = (0, 1, 2, 3, 4)

TASK_PREFIX = "SLT"

_id_lock = threading.Lock()
_last_ms = 0
_last_tail = 0


def new_id() -> UUID:
    """A UUIDv7: time-ordered and increasing within this process.

    Every id is a UUID. Sorting by id is creation order, which breaks ties
    between rows created in the same instant (or under a fixed test clock).
    """
    global _last_ms, _last_tail
    with _id_lock:
        ms = _time.time_ns() // 1_000_000
        if ms <= _last_ms:
            ms, tail = _last_ms, _last_tail + 1
        else:
            tail = int.from_bytes(os.urandom(10), "big") >> 7  # 73 bits: room to count up
        _last_ms, _last_tail = ms, tail
    value = (ms << 80) | (7 << 76) | ((tail >> 62) << 64) | (2 << 62) | (tail & ((1 << 62) - 1))
    return UUID(int=value)


def task_key(number: int) -> str:
    """The human key for a task's per-workspace number, such as SLT-12."""
    return f"{TASK_PREFIX}-{number}"


@dataclass
class Area:
    name: str
    description: str = ""
    color: str = "#6b7280"
    position: int = 0
    # Archived since then: hidden with its projects and items until unarchived.
    archived_at: datetime | None = None
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    updated_at: datetime | None = None


@dataclass
class Project:
    name: str
    area_id: UUID | None = None
    status: ProjectStatus = ProjectStatus.ACTIVE
    description: str = ""
    target_date: date | None = None
    color: str | None = None
    # The owner's order of projects (``slate.rank`` key); set by the repository on add.
    rank: str = ""
    # Archived since then: hidden with its items until unarchived. A project in an
    # archived area is hidden too, without being archived itself.
    archived_at: datetime | None = None
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    updated_at: datetime | None = None


def archived_homes(areas: list[Area], projects: list[Project]) -> tuple[set[UUID], set[UUID]]:
    """The ids of archived areas, and of projects hidden by archiving: archived
    themselves or in an archived area."""
    area_ids = {a.id for a in areas if a.archived_at is not None}
    project_ids = {p.id for p in projects if p.archived_at is not None or p.area_id in area_ids}
    return area_ids, project_ids


@dataclass
class Label:
    name: str
    color: str = "#6b7280"
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    updated_at: datetime | None = None


@dataclass
class Task:
    title: str
    description: str = ""
    # A raw capture waiting to be turned into a real task (the Triage queue).
    needs_triage: bool = False
    # Repeats to build a routine: missed runs lapse instead of staying overdue,
    # and done runs build a streak.
    habit: bool = False
    # Happens at a fixed time, somewhere, often with other people, such as a haircut:
    # a block on the calendar that planning never moves. ``location`` and ``people``
    # (plain names, never invited) describe it; it is checked off afterward like any task.
    appointment: bool = False
    location: str = ""
    people: list[str] = field(default_factory=list)
    status: TaskStatus = TaskStatus.TODO
    priority: int = 0
    project_id: UUID | None = None
    area_id: UUID | None = None
    parent_id: UUID | None = None
    due_date: date | None = None
    due_time: time | None = None
    # The last day it can be done. The due date is the day planned to work on it;
    # views and the calendar follow the due date, never this.
    deadline: date | None = None
    # How long it takes. With a due time it is a block on the calendar from that time.
    duration_minutes: int | None = None
    recurrence: Recurrence | None = None
    completed_runs: int = 0
    completed_at: datetime | None = None
    label_ids: list[UUID] = field(default_factory=list)
    # Who works on it: the workspace's person or a named agent, never both.
    assignee_user_id: UUID | None = None
    assignee_agent_id: UUID | None = None
    # The owner's order (``slate.rank`` keys): ``rank`` across every item, and
    # ``project_rank`` within its project (None outside a project). The repository
    # appends new items to the end of both.
    rank: str = ""
    project_rank: str | None = None
    # In the Trash since then. Only the repositories' trash and restore set it.
    deleted_at: datetime | None = None
    number: int | None = None  # per workspace; the key is SLT-<number>
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    updated_at: datetime | None = None

    @property
    def is_closed(self) -> bool:
        return self.status in CLOSED_STATUSES

    @property
    def is_inbox(self) -> bool:
        return self.project_id is None and self.area_id is None


@dataclass
class Comment:
    """A note on a task. ``via`` and ``agent_id`` name the agent that wrote it, if
    one did (see ``Activity``); a comment written in the browser has neither."""

    task_id: UUID
    body: str
    via: str | None = None
    agent_id: UUID | None = None
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    updated_at: datetime | None = None


@dataclass
class Activity:
    """One entry in a task's history.

    ``kind`` is one of: created, updated, status, completed_run, missed_run,
    completed, reopened, commented, assigned, unassigned. ``data`` holds
    kind-specific details, such as
    ``{"field": "due_date", "from": "2026-11-20", "to": "2026-11-21"}``.
    When an agent made the change, ``data["via"]`` says which kind (``agent`` for
    the sidebar, ``mcp``, or a background agent's key) and ``data["agent_id"]``
    names the MCP client's ``Agent``.
    """

    task_id: UUID
    kind: str
    data: dict[str, Any] = field(default_factory=dict)
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None


@dataclass
class AuditEvent:
    """One entry in the workspace's audit log (``slate/audit.py``): who changed what.

    Append-only: never updated or deleted. ``changes`` holds only the fields that
    changed, as ``{field: {"before": x, "after": y}}`` in JSON form; a secret field is
    ``{field: {"changed": true}}``. ``item_id`` is the record whose history the entry
    belongs to (a comment's task, otherwise the target). ``reverses_id`` marks an
    entry written by undoing that one. ``seq``, ``prev_hash``, and ``hash`` form the
    workspace's hash chain and are set when the entry is stored.
    """

    action: str  # verb style: task.updated, task.deleted, auth.signed_in
    target_type: str
    target_id: str | None
    actor_type: str  # owner | assistant | background | mcp | system
    actor_name: str
    source: str  # ui | rest | mcp | agent | system
    group_id: UUID
    changes: dict[str, Any] = field(default_factory=dict)
    actor_id: str | None = None
    target_label: str = ""
    item_id: str | None = None
    meta: dict[str, Any] = field(default_factory=dict)
    reverses_id: UUID | None = None
    workspace_id: UUID | None = None
    seq: int = 0
    prev_hash: str = ""
    hash: str = ""
    id: UUID = field(default_factory=new_id)
    occurred_at: datetime | None = None


@dataclass(frozen=True)
class AuditFilter:
    actor_type: str | None = None
    actor_id: str | None = None
    action: str | None = None  # exact, or a prefix ending in "." such as "task."
    target_type: str | None = None
    item_id: str | None = None
    group_id: UUID | None = None
    since: datetime | None = None
    until: datetime | None = None  # exclusive
    before_seq: int | None = None  # newer pages first: entries below this seq
    limit: int = 50


class AgentMode(StrEnum):
    """How much an agent may change without asking: one set of modes for Slate's own
    agent, each MCP client, and each background agent.

    Settings changes and deletes that cannot be undone wait for the owner in every
    mode; everything an agent applies on its own is kept in Review with an Undo.
    """

    ASK_FIRST = "ask_first"  # every change waits in Review
    APPLY_SMALL = "apply_small"  # easy-to-undo changes apply; rewrites and merges wait
    APPLY_EVERYTHING = "apply_everything"  # everything applies, each with an Undo


# What the modes were called before they were one set: Agent mode's suggest/apply and
# the background agents' propose/auto/autonomous. Still accepted as input.
LEGACY_MODES = {
    "suggest": AgentMode.ASK_FIRST,
    "propose": AgentMode.ASK_FIRST,
    "auto": AgentMode.APPLY_SMALL,
    "apply": AgentMode.APPLY_EVERYTHING,
    "autonomous": AgentMode.APPLY_EVERYTHING,
}


def agent_mode(value: object) -> AgentMode:
    """A mode from its name or a legacy name; raises ValueError for anything else."""
    if isinstance(value, str) and value in LEGACY_MODES:
        return LEGACY_MODES[value]
    return AgentMode(value)


@dataclass
class Settings:
    timezone: str = "America/New_York"
    # Slate's own agent (the sidebar). Each MCP client has its own (``Agent.mode``).
    agent_enabled: bool = False
    agent_mode: AgentMode = AgentMode.ASK_FIRST
    agent_instructions: str = ""  # How I work
    # Background agents by key: {"mode": ..., "last_run_at": iso, "day": iso, "calls": n}.
    background_agents: dict[str, dict[str, Any]] = field(default_factory=dict)
    # Planning hours and unavailable times, as stored (``services/planning.py``).
    planning: dict[str, Any] = field(default_factory=dict)
    # The sidebar lists projects under their areas; False lists them as one list.
    projects_by_area: bool = True


class PendingStatus(StrEnum):
    PENDING = "pending"
    APPLIED = "applied"
    DISMISSED = "dismissed"
    FAILED = "failed"
    UNDONE = "undone"  # applied, then reverted with its undo


@dataclass
class PendingChange:
    """A validated write drafted by an agent, waiting for the owner to apply it.

    ``tool`` and ``input`` are a catalog write tool and its arguments; applying
    re-validates and runs them. ``origin`` is ``agent`` (the sidebar), ``mcp``, or a
    background agent's key; ``agent_id`` names the MCP client's ``Agent``.

    A write an agent applied without asking is kept here too, already ``applied``.
    ``detail`` says what Review shows and how to take the change back: ``reason``,
    ``task_id``, ``duplicate_id``, ``changes`` ([{field, from, to}]), ``undo`` (the
    steps [{tool, input}] that revert a change applied without asking; empty when
    nothing can), and ``revert`` (the same for a proposal, once the owner applies it).
    """

    tool: str
    input: dict[str, Any]
    summary: str
    origin: str
    created_by: UUID
    status: PendingStatus = PendingStatus.PENDING
    error: str | None = None
    result: dict[str, Any] | None = None
    detail: dict[str, Any] | None = None
    agent_id: UUID | None = None
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    resolved_at: datetime | None = None


@dataclass
class AgentConversation:
    """One of a user's conversations with the sidebar assistant (``conversations.py``).

    Created by its first message and kept until archived. ``message_count`` is
    filled in by the repository on reads; it is not stored.
    """

    user_id: UUID
    title: str
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    last_message_at: datetime | None = None
    archived_at: datetime | None = None
    message_count: int = 0


@dataclass
class AgentMessage:
    """One message of a sidebar conversation. Images are never stored."""

    user_id: UUID
    conversation_id: UUID
    role: str  # owner | agent
    content: str
    image_count: int = 0
    pending_change_ids: list[str] = field(default_factory=list)
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None


@dataclass
class Account:
    """A person who has signed in, keyed by their identity provider's (issuer, subject)."""

    issuer: str
    subject: str
    name: str
    email: str | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    last_login_at: datetime | None = None


@dataclass
class CalendarAccount:
    """Another calendar the workspace reads and writes over CalDAV.

    ``provider`` picks the implementation (``services/calendars.py``, ``open_provider``);
    ``caldav`` (Fastmail or any CalDAV server, with a username and an app password) is
    the only one. ``ciphertext`` is the app password under Fernet; ``hint``
    is its last four characters. ``calendars`` holds what discovery found, as
    ``{"url", "name", "color", "show"}``. ``write_calendar_url`` is the account's
    "Slate" calendar, synced both ways with Slate's timed items, or None to keep them
    in Slate. ``synced_uids`` are Slate's events found there after the last sync, at
    ``synced_at``.
    """

    provider: str
    name: str
    base_url: str
    username: str
    ciphertext: str = field(default="", repr=False)
    hint: str = ""
    calendars: list[dict[str, Any]] = field(default_factory=list)
    write_calendar_url: str | None = None
    synced_uids: list[str] = field(default_factory=list)
    synced_at: datetime | None = None
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    updated_at: datetime | None = None


@dataclass
class ModelKey:
    """A user's own AI key (BYOK): every model call made for them runs on it.

    ``provider`` is ``openrouter`` or ``openai_compatible`` (any ``base_url`` that
    speaks the OpenAI API). ``ciphertext`` is the key under Fernet; ``hint`` is its
    last four characters. The key itself is never returned or logged.
    """

    user_id: UUID
    provider: str
    model: str
    ciphertext: str
    hint: str
    base_url: str | None = None
    transcribe_model: str = ""
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    updated_at: datetime | None = None


@dataclass
class Workspace:
    """The boundary that owns areas, projects, labels, and tasks. One per user for now."""

    owner_id: UUID
    name: str = "Personal"
    timezone: str = "America/New_York"
    next_task_number: int = 1
    agent_enabled: bool = False
    agent_mode: str = AgentMode.ASK_FIRST.value
    agent_instructions: str = ""
    background_agents: dict[str, dict[str, Any]] = field(default_factory=dict)
    planning: dict[str, Any] = field(default_factory=dict)
    projects_by_area: bool = True
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None


@dataclass
class Agent:
    """A named identity MCP connections act as, such as "Claude Code".

    Every change an MCP client makes is attributed to its agent, and items can be
    assigned to it. Connections join an agent: reconnecting the same client
    (``client_id``, its metadata URL) joins the same agent, so its queue and
    history survive a new sign-in. An agent made for a manual MCP key has no
    ``client_id``.

    ``mode`` is how much the agent's clients may change without asking, set by the
    owner per agent; a new agent starts at Ask first.
    """

    name: str
    client_id: str | None = None
    mode: AgentMode = AgentMode.ASK_FIRST
    workspace_id: UUID | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    updated_at: datetime | None = None


@dataclass
class AccessRequest:
    """Someone asking to use this Slate, sent from the signed-out landing page.

    Not workspace-scoped: the person has no account yet. ``email`` is stored lowercase,
    and one address asks once. Dismissing keeps the row, so a dismissed address that
    asks again does not come back.
    """

    name: str
    email: str
    note: str = ""
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    dismissed_at: datetime | None = None


@dataclass
class PushDevice:
    """One browser's Web Push subscription, where a person's reminders go.

    ``endpoint`` is a capability URL on a browser vendor's push service, and
    ``p256dh`` and ``auth`` are the browser's keys that each payload is encrypted
    to. None of the three is ever logged.
    """

    user_id: UUID
    endpoint: str
    p256dh: str
    auth: str
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    last_seen_at: datetime | None = None


class ApiKeyKind(StrEnum):
    REST = "rest"  # the /api routes
    MCP = "mcp"  # only the /mcp endpoint; refused by /api


@dataclass
class ApiKey:
    """A user's bearer credential. Only the SHA-256 digest of the secret is stored."""

    user_id: UUID
    workspace_id: UUID
    name: str
    digest: str
    kind: ApiKeyKind = ApiKeyKind.REST
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None
    last_used_at: datetime | None = None
    revoked_at: datetime | None = None
    # Set only on an OAuth connection (services/oauth.py): an mcp key an MCP client
    # got by signing in. ``digest`` is its access token's; the refresh token rotates.
    client_id: str | None = None  # the client's metadata document URL
    expires_at: datetime | None = None  # the access token's
    refresh_digest: str | None = None
    previous_refresh_digest: str | None = None
    refresh_expires_at: datetime | None = None
    agent_id: UUID | None = None  # mcp keys: the Agent this connection acts as


@dataclass
class OAuthCode:
    """An approved OAuth authorization request: a one-time code, stored as its digest."""

    code_digest: str
    user_id: UUID
    workspace_id: UUID
    client_id: str
    client_name: str
    redirect_uri: str
    code_challenge: str
    expires_at: datetime
    used_at: datetime | None = None
    api_key_id: UUID | None = None  # the connection it created
    # The consent screen's "Act as": an existing agent, or a new agent's name.
    agent_id: UUID | None = None
    agent_name: str | None = None
    id: UUID = field(default_factory=new_id)
    created_at: datetime | None = None


@dataclass(frozen=True)
class TaskFilter:
    """Criteria for listing tasks. Unset fields do not filter.

    ``inbox`` selects tasks with no project and no area. ``area_id`` matches
    tasks filed to the area directly or through one of its projects.
    ``top_level`` selects tasks without a parent. Closed tasks (done,
    canceled) are excluded unless ``include_closed`` or ``statuses`` names them.
    ``assignee_user_id``/``assignee_agent_id`` select one assignee's tasks;
    ``unassigned`` selects tasks with neither. Tasks in the Trash are left out
    unless ``trashed``, which selects only those, whatever their status.

    Tasks in an archived project or area (directly or through an archived area's
    project) are left out unless ``include_archived``, or the filter names one
    record or home: ``project_id``, ``area_id``, ``parent_id``, ``ids``, or ``trashed``.
    """

    project_id: UUID | None = None
    area_id: UUID | None = None
    inbox: bool = False
    top_level: bool = False
    parent_id: UUID | None = None
    statuses: tuple[TaskStatus, ...] = ()
    priorities: tuple[int, ...] = ()
    label_id: UUID | None = None
    needs_triage: bool | None = None
    habit: bool | None = None
    appointment: bool | None = None
    due_before: date | None = None  # inclusive
    due_after: date | None = None  # inclusive
    deadline_before: date | None = None  # inclusive; only items with a deadline
    ids: tuple[UUID, ...] | None = None  # only these tasks
    has_due: bool | None = None
    recurring: bool | None = None
    assignee_user_id: UUID | None = None
    assignee_agent_id: UUID | None = None
    unassigned: bool = False
    q: str | None = None
    include_closed: bool = False
    trashed: bool = False
    include_archived: bool = False
    # Also closed tasks completed at or after this time (Done in the last week).
    closed_after: datetime | None = None
    # Only tasks last changed before this time (stale work).
    updated_before: datetime | None = None
    sort: str = "due"  # due | priority | created | updated | rank | project_rank
    order: str = "asc"
    limit: int | None = None
