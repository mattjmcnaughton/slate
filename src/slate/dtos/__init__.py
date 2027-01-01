"""Pydantic request and response models for the HTTP API.

Patch models distinguish "not sent" from "sent as null" via ``model_fields_set``:
sending ``"due_date": null`` clears the date, leaving it out keeps it.
"""

from __future__ import annotations

from datetime import date, datetime, time
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, BeforeValidator, Field

from slate.domain import AgentMode, ApiKeyKind, ProjectStatus, TaskStatus, agent_mode
from slate.services.planning import Planning, Unavailable


class Model(BaseModel):
    model_config = {"from_attributes": True}


# --- shared --------------------------------------------------------------------


class UserOut(Model):
    id: UUID
    workspace_id: UUID
    name: str
    email: str | None
    via: str
    owner: bool = Field(
        default=False, description="Set up this deployment, so reviews access requests."
    )


class AccessRequestIn(Model):
    name: str = Field(min_length=1, max_length=120)
    email: str = Field(
        min_length=3, max_length=254, pattern=r"^[^@\s<>\"]+@[^@\s<>\"]+\.[^@\s<>\"]+$"
    )
    note: str = Field(default="", max_length=1000)
    website: str = Field(
        default="", max_length=200, description="Leave empty. A form that fills it is a bot."
    )


class AccessRequestOut(Model):
    id: UUID
    name: str
    email: str
    note: str
    created_at: datetime


class ApiKeyIn(Model):
    name: str = Field(min_length=1, max_length=120)
    kind: ApiKeyKind = Field(
        default=ApiKeyKind.REST,
        description="rest works on /api; mcp works only at /mcp.",
    )
    agent_id: UUID | None = Field(
        default=None, description="mcp keys: an existing agent this key acts as."
    )
    agent_name: str | None = Field(
        default=None,
        min_length=1,
        max_length=120,
        description="mcp keys: a new agent's name. With neither, a new agent named after the key.",
    )


class ApiKeyPatch(Model):
    name: str = Field(min_length=1, max_length=120)


class ApiKeyOut(Model):
    id: UUID
    name: str
    kind: ApiKeyKind
    created_at: datetime
    last_used_at: datetime | None
    revoked_at: datetime | None
    client_id: str | None = Field(
        default=None,
        description="Set on an OAuth connection: the MCP client's metadata URL.",
    )
    agent_id: UUID | None = Field(default=None, description="mcp keys: the agent it acts as.")


class ApiKeyCreated(ApiKeyOut):
    secret: str = Field(description="Shown once. Send as Authorization: Bearer <secret>.")


class ConsentAgentOut(Model):
    id: UUID
    name: str


class ConsentOut(Model):
    """A pending OAuth request from an MCP client, for the /connect page."""

    id: str
    client_name: str
    client_id: str
    client_host: str
    redirect_host: str
    loopback_only: bool
    account_name: str
    account_email: str | None
    expires_at: datetime
    agents: list[ConsentAgentOut] = Field(
        default=[], description="The workspace's agents, for the Act as choice."
    )
    suggested_agent_id: UUID | None = Field(
        default=None,
        description="The agent this client joins by default; none means a new agent "
        "named after the client.",
    )


class ConsentIn(Model):
    id: str
    approve: bool
    agent_id: UUID | None = Field(default=None, description="Act as this existing agent.")
    agent_name: str | None = Field(
        default=None, min_length=1, max_length=120, description="Act as a new agent named this."
    )


class AgentConnectionOut(Model):
    id: UUID
    name: str
    kind: Literal["oauth", "manual"] = Field(
        description="oauth: an MCP client that signed in; manual: an MCP key from Settings."
    )
    created_at: datetime
    last_used_at: datetime | None
    revoked_at: datetime | None


MODE_HELP = (
    "ask_first: every change waits in Review. apply_small: easy-to-undo changes (dates, "
    "projects, labels, priority, status, new items, moving to the Trash) apply at once; "
    "rewrites and merges wait. apply_everything: everything applies at once. In every "
    "mode, settings changes and deletes that cannot be undone wait for the owner, and "
    "what applies is kept in Review with an Undo."
)

# A mode as input: the old names (suggest, apply, propose, auto, autonomous) still work.
ModeIn = Annotated[AgentMode, BeforeValidator(agent_mode)]


class AgentOut(Model):
    """A named identity MCP connections act as."""

    id: UUID
    name: str
    client_id: str | None = Field(description="The MCP client's metadata URL, if it signed in.")
    client_host: str | None
    created_at: datetime
    connections: list[AgentConnectionOut] = Field(description="Newest first, revoked included.")
    open_assigned_count: int
    mode: AgentMode = Field(description="What this agent's MCP clients may change. " + MODE_HELP)


class AgentPatch(Model):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    mode: ModeIn | None = Field(default=None, description=MODE_HELP)


class ConsentResult(Model):
    redirect_to: str = Field(description="Where the browser goes next: back to the client.")


class SettingsOut(Planning):
    """The time zone, the planning hours Plan and the agents look for free time in, and how
    the sidebar lists projects."""

    timezone: str
    projects_by_area: bool = Field(
        description="The sidebar lists projects under their areas; false lists them as one list."
    )


class SettingsPatch(Model):
    """Unsent fields stay as they are. ``unavailable`` replaces the whole list."""

    timezone: str | None = None
    projects_by_area: bool | None = None
    day_start: time | None = None
    day_end: time | None = None
    unavailable: list[Unavailable] | None = Field(default=None, max_length=20)


class RecurrenceOut(Model):
    rrule: str
    mode: str
    dtstart: date
    time: time | None
    text: str


# --- areas, projects, labels -----------------------------------------------------

RANK_HELP = (
    "The owner's order: sort ascending as plain strings (byte order) to get it. "
    "Move with the rank endpoint, not by writing keys."
)


class AreaIn(Model):
    name: str = Field(min_length=1, max_length=200)
    description: str = ""
    color: str = "#6b7280"
    position: int = 0


class AreaPatch(Model):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = None
    color: str | None = None
    position: int | None = None


class AreaOut(Model):
    id: UUID
    name: str
    description: str
    color: str
    position: int
    archived_at: datetime | None = Field(
        default=None, description="When it was archived; null while active."
    )


class ProjectIn(Model):
    name: str = Field(min_length=1, max_length=200)
    area_id: UUID | None = None
    status: ProjectStatus = ProjectStatus.ACTIVE
    description: str = ""
    target_date: date | None = None
    color: str | None = None


class ProjectPatch(Model):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    area_id: UUID | None = None
    status: ProjectStatus | None = None
    description: str | None = None
    target_date: date | None = None
    color: str | None = None


class ProjectRankIn(Model):
    """Where to move a project in the owner's order: one of ``before``, ``after``, or
    ``place``. A drop on a board column also sends the column's ``status``."""

    before: UUID | None = Field(default=None, description="Put it just before this project.")
    after: UUID | None = Field(default=None, description="Put it just after this project.")
    place: Literal["top", "bottom"] | None = None
    status: ProjectStatus | None = Field(default=None, description="Also change the status.")


class ProjectOut(Model):
    id: UUID
    name: str
    area_id: UUID | None
    status: ProjectStatus
    description: str
    target_date: date | None
    color: str | None
    rank: str = Field(description=RANK_HELP)
    progress_done: int = 0
    progress_total: int = 0
    open_count: int = 0
    archived_at: datetime | None = Field(
        default=None,
        description="When it was archived; null while active. A project in an archived "
        "area is hidden too, with its own archived_at still null.",
    )
    created_at: datetime
    updated_at: datetime


class LabelIn(Model):
    name: str = Field(min_length=1, max_length=100)
    color: str = "#6b7280"


class LabelPatch(Model):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    color: str | None = None


class LabelOut(Model):
    id: UUID
    name: str
    color: str


# --- tasks -----------------------------------------------------------------------


class AssigneeIn(Model):
    """Who works on an item: the workspace's person or a named agent."""

    kind: Literal["user", "agent"]
    id: UUID


class AssigneeOut(AssigneeIn):
    name: str


class TaskIn(Model):
    title: str = Field(min_length=1, max_length=500)
    description: str = ""
    habit: bool = Field(
        default=False,
        description="A routine: a repeating habit's missed runs lapse instead of staying "
        "overdue, and done runs build a streak.",
    )
    appointment: bool = Field(
        default=False,
        description="Happens at a fixed time, somewhere, often with other people, such as "
        "a haircut. Planning never moves it. A due time with no duration gets 60 minutes.",
    )
    location: str = Field(default="", max_length=300, description="Where it happens.")
    people: list[str] = Field(
        default=[], max_length=20, description="Who is involved, as plain names."
    )
    status: TaskStatus = TaskStatus.TODO
    priority: int = Field(default=0, ge=0, le=4)
    project_id: UUID | None = None
    area_id: UUID | None = None
    parent_id: UUID | None = None
    label_ids: list[UUID] = []
    due_date: date | None = None
    due_time: time | None = None
    deadline: date | None = Field(
        default=None,
        description="The last day it can be done. Separate from due_date, the day planned to "
        "work on it; Today, Upcoming, and the calendar follow due_date.",
    )
    duration_minutes: int | None = Field(
        default=None, ge=1, le=1440, description="How long it takes, in minutes."
    )
    due_string: str | None = Field(
        default=None,
        description="Natural-language date or repeat, such as 'next fri 5pm' or 'every weekday'. "
        "Overrides due_date and due_time.",
    )
    assignee: AssigneeIn | None = None


class TaskPatch(Model):
    title: str | None = Field(default=None, min_length=1, max_length=500)
    description: str | None = None
    needs_triage: bool | None = Field(
        default=None, description="false once triaged: it leaves the Triage queue."
    )
    habit: bool | None = None
    appointment: bool | None = None
    location: str | None = Field(default=None, max_length=300, description='"" clears it.')
    people: list[str] | None = Field(default=None, max_length=20, description="[] clears it.")
    status: TaskStatus | None = None
    priority: int | None = Field(default=None, ge=0, le=4)
    project_id: UUID | None = None
    area_id: UUID | None = None
    parent_id: UUID | None = None
    label_ids: list[UUID] | None = None
    due_date: date | None = None
    due_time: time | None = None
    deadline: date | None = Field(
        default=None, description="The last day it can be done; null clears it."
    )
    duration_minutes: int | None = Field(
        default=None, ge=1, le=1440, description="How long it takes, in minutes; null clears it."
    )
    due_string: str | None = Field(
        default=None,
        description="Natural-language date or repeat. A date moves only this run of a "
        "repeating task; a repeat ('every mon') replaces the schedule.",
    )
    clear_recurrence: bool = False
    assignee: AssigneeIn | None = Field(default=None, description="Send null to unassign.")


class TaskRankIn(Model):
    """Where to move an item in the owner's order: give one of ``before``, ``after``,
    or ``place``. A drop on a board column also sends the column's ``status``."""

    order: Literal["overall", "project"] = Field(
        default="overall",
        description="The order across every item, or the one within the item's project.",
    )
    before: str | None = Field(default=None, description="Put it just before this id or key.")
    after: str | None = Field(default=None, description="Put it just after this id or key.")
    place: Literal["top", "bottom"] | None = None
    status: TaskStatus | None = Field(default=None, description="Also change the status.")


class StreakOut(Model):
    current: int = Field(description="Runs done in a row, back from the latest; a miss resets it.")
    best: int


class TaskOut(Model):
    id: UUID
    number: int
    key: str = Field(description="SLT-<number>; task routes accept it as well as the id.")
    parent_key: str | None = None
    title: str
    description: str
    needs_triage: bool
    habit: bool
    appointment: bool = False
    location: str = ""
    people: list[str] = []
    status: TaskStatus
    priority: int
    project_id: UUID | None
    area_id: UUID | None
    parent_id: UUID | None
    label_ids: list[UUID]
    due_date: date | None
    due_time: time | None
    deadline: date | None = None
    duration_minutes: int | None = None
    recurrence: RecurrenceOut | None
    rank: str = Field(description=RANK_HELP + " Across every item.")
    project_rank: str | None = Field(
        default=None, description=RANK_HELP + " Within its project; null outside one."
    )
    completed_runs: int
    completed_at: datetime | None
    assignee: AssigneeOut | None = None
    comment_count: int = 0
    subtask_count: int = 0
    open_subtask_count: int = 0
    streak: StreakOut | None = Field(
        default=None,
        description="For a repeating habit. Single-task responses only.",
    )
    deleted_at: datetime | None = Field(
        default=None, description="When it went to the Trash. Set only in Trash responses."
    )
    created_at: datetime
    updated_at: datetime


class CompleteOut(Model):
    task: TaskOut
    open_subtasks: int = Field(
        description="Open subtasks left behind; the UI warns when this is nonzero."
    )


class CommentIn(Model):
    body: str = Field(min_length=1)


class CommentOut(Model):
    id: UUID
    task_id: UUID
    body: str
    via: str | None = Field(
        default=None,
        description="Written by an agent: agent (the sidebar), mcp, or a background agent's key.",
    )
    agent_id: UUID | None = Field(default=None, description="The MCP client's agent.")
    created_at: datetime
    updated_at: datetime


class ActivityOut(Model):
    id: UUID
    task_id: UUID
    kind: str
    data: dict
    via: str | None = Field(
        default=None,
        description="Made by an agent: agent (the sidebar), mcp, or a background agent's key.",
    )
    agent_id: UUID | None = Field(default=None, description="The MCP client's agent.")
    created_at: datetime


# --- parsing ---------------------------------------------------------------------


class ParseIn(Model):
    text: str


class TokenOut(Model):
    kind: str
    start: int
    end: int
    text: str
    unresolved: bool


class ParseOut(Model):
    title: str
    due_date: date | None
    due_time: time | None
    deadline: date | None = Field(
        default=None,
        description='"by fri": the last day it can be done. "due fri" and a date '
        'with a time ("by fri 5pm") set the due date instead.',
    )
    duration_minutes: int | None = None
    recurrence: RecurrenceOut | None
    area_id: UUID | None
    project_id: UUID | None
    unknown_project: str | None
    label_ids: list[UUID]
    unknown_labels: list[str]
    priority: int | None
    status: str | None
    appointment: bool = Field(default=False, description='"/appt" marks it an appointment.')
    tokens: list[TokenOut]


class QuickAddIn(Model):
    text: str = Field(min_length=1)
    create_missing: bool = Field(
        default=False,
        description="Create an unknown #project or @label instead of dropping it.",
    )
    # Defaults applied when the text does not say otherwise, e.g. from the current view.
    project_id: UUID | None = None
    area_id: UUID | None = None
    parent_id: UUID | None = None
    due_today: bool = Field(
        default=False, description="Text with no date or repeat is due today (the Today list)."
    )
    id: UUID | None = Field(
        default=None,
        description=(
            "Chosen by the sender, so a line sent twice is saved once: a second request "
            "with the same id answers with the item the first one made."
        ),
    )


# --- agenda ----------------------------------------------------------------------


class GhostOut(Model):
    task_id: UUID
    date: date


class FinishedOut(Model):
    task: TaskOut
    completed_at: datetime = Field(description="When it was finished.")
    due: date | None = Field(
        description="The date this run was due; a repeating item has moved on since."
    )


class AgendaDayOut(Model):
    date: date
    tasks: list[TaskOut]
    ghosts: list[GhostOut]
    done: list[FinishedOut] = Field(
        default=[],
        description="Finished this day, by the day it was finished, including runs of "
        "repeating items and habits.",
    )


class AgendaOut(Model):
    today: date
    overdue: list[TaskOut]
    days: list[AgendaDayOut]


# --- notifications ---------------------------------------------------------------


class PushConfigOut(Model):
    public_key: str = Field(description="The VAPID key browsers subscribe with.")


class PushKeysIn(Model):
    p256dh: str = Field(min_length=1, max_length=200)
    auth: str = Field(min_length=1, max_length=64)


class PushSubscriptionIn(Model):
    """The browser's ``PushSubscription.toJSON()``; extra fields are ignored."""

    endpoint: str = Field(min_length=1, max_length=2048)
    keys: PushKeysIn


class PushEndpointIn(Model):
    endpoint: str = Field(min_length=1, max_length=2048)


class PushTestOut(Model):
    devices: int = Field(description="Devices the push services accepted the test for.")


# --- other calendars --------------------------------------------------------------


class CalendarOut(Model):
    url: str
    name: str
    color: str | None = None
    show: bool = True


class CalendarAccountOut(Model):
    id: UUID
    provider: str = Field(description="caldav: Fastmail or another CalDAV server.")
    name: str
    base_url: str
    username: str
    hint: str = Field(description="Last four characters of the app password.")
    calendars: list[CalendarOut]
    write_calendar_url: str | None = Field(
        default=None, description="The Slate calendar synced with Slate's timed items."
    )


class CalendarAccountsOut(Model):
    available: bool = Field(description="False when this server can't store sign-ins.")
    fastmail_url: str
    accounts: list[CalendarAccountOut]


class CalendarAccountIn(Model):
    name: str = Field(default="", max_length=200)
    base_url: str = Field(min_length=1, max_length=2048)
    username: str = Field(min_length=1, max_length=320)
    password: str = Field(min_length=1, max_length=500, description="An app password.")


class CalendarAccountPatch(Model):
    name: str | None = Field(default=None, max_length=200)
    shown: dict[str, bool] | None = Field(
        default=None, description="Calendar URL -> whether Slate shows its events."
    )
    sync: bool | None = Field(
        default=None,
        description="true: sync Slate's timed items with this account's Slate calendar, "
        "made if missing (and stop syncing any other account); false: stop.",
    )


class CalendarSyncOut(Model):
    syncing: bool = Field(description="True when an account syncs Slate's items.")
    changed: bool = Field(description="True when this call synced changes.")
    last_synced: datetime | None = Field(
        default=None, description="When the last sync finished, since the server started."
    )


class ExternalEventOut(Model):
    account_id: UUID
    calendar_url: str
    calendar_name: str
    color: str | None
    href: str
    etag: str | None
    uid: str
    title: str
    date: date
    start: time | None = Field(description="Local start on this day; null when all day.")
    minutes: int = Field(description="Minutes on this day.")
    all_day: bool
    repeating: bool = Field(description="Repeating events are changed in their own app.")


class CalendarEventsOut(Model):
    events: list[ExternalEventOut]
    errors: list[dict[str, str]] = Field(
        default=[], description="Accounts that could not be read: account_id and message."
    )


class ExternalEventIn(Model):
    account_id: UUID
    calendar_url: str
    href: str | None = Field(default=None, description="Omit to create an event.")
    etag: str | None = None
    title: str = Field(min_length=1, max_length=500)
    date: date
    start: time | None = Field(default=None, description="Null for an all-day event.")
    minutes: int = Field(default=60, ge=1, le=14 * 24 * 60)


class ExternalEventRef(Model):
    account_id: UUID
    href: str
    etag: str | None = None
