// Typed client for the Slate HTTP API. Types mirror src/slate/dtos/__init__.py.
// Dates are local ISO dates ("2026-11-21"), times are "HH:MM:SS", timestamps are UTC ISO.

import { forgetLists } from "./persist";

const API_BASE = import.meta.env.VITE_API_URL ?? "";

export type TaskStatus = "backlog" | "todo" | "in_progress" | "done" | "canceled";
export type ProjectStatus = "planned" | "active" | "paused" | "done" | "canceled";
export type Priority = 0 | 1 | 2 | 3 | 4;

export interface User {
  id: string;
  workspace_id: string;
  name: string;
  email: string | null;
  via: string;
  /** Set up this deployment, so reviews access requests. */
  owner: boolean;
}

export interface AccessRequestIn {
  name: string;
  email: string;
  note: string;
  /** The hidden field people never see; a form that fills it is a bot. */
  website: string;
}

export interface AccessRequest {
  id: string;
  name: string;
  email: string;
  note: string;
  created_at: string;
}

/** Dates an unavailable time is skipped on, first and last day included. */
export interface Skip {
  start: string;
  end: string;
}

/** A time of the week when nothing should be planned. Days: 0 is Monday, 6 is Sunday. */
export interface Unavailable {
  label: string;
  days: number[];
  start: string;
  end: string;
  /** Dates it does not apply on: free then, and back afterwards. */
  skip?: Skip[];
}

export interface Settings {
  timezone: string;
  /** The sidebar lists projects under their areas; false lists them as one list. */
  projects_by_area: boolean;
  /** Plan and the agents look for free time between these, as "09:00:00". */
  day_start: string;
  day_end: string;
  unavailable: Unavailable[];
}

export interface Recurrence {
  rrule: string;
  mode: "fixed" | "after_completion";
  dtstart: string;
  time: string | null;
  text: string;
}

export interface Area {
  id: string;
  name: string;
  /** What belongs in this area, in Markdown; the agents read it. */
  description: string;
  color: string;
  position: number;
  /** When it was archived; null while active. */
  archived_at: string | null;
}

export interface AreaIn {
  name: string;
  description?: string;
  color?: string;
  position?: number;
}

export interface Project {
  id: string;
  name: string;
  area_id: string | null;
  status: ProjectStatus;
  description: string;
  target_date: string | null;
  color: string | null;
  /** The owner's order of projects: sort ascending as plain strings. */
  rank: string;
  progress_done: number;
  progress_total: number;
  open_count: number;
  /** When it was archived; null while active. In an archived area it is hidden anyway. */
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectIn {
  name: string;
  area_id?: string | null;
  status?: ProjectStatus;
  description?: string;
  target_date?: string | null;
  color?: string | null;
}

export type ProjectPatch = Partial<ProjectIn>;

export interface Label {
  id: string;
  name: string;
  color: string;
}

/** Who works on an item: the workspace's person or a named agent (an MCP identity). */
export interface AssigneeRef {
  kind: "user" | "agent";
  id: string;
}

export interface Assignee extends AssigneeRef {
  name: string;
}

export interface Task {
  id: string;
  number: number;
  key: string;
  title: string;
  description: string;
  /** A raw capture waiting in the Triage queue to become a real task. */
  needs_triage: boolean;
  /** A routine: missed runs of a repeating habit lapse, and done runs build a streak. */
  habit: boolean;
  /** At a fixed time, somewhere, often with others (a haircut): planning never moves it. */
  appointment: boolean;
  /** Where an appointment is; "" for none. */
  location: string;
  /** Who an appointment is with, as plain names. */
  people: string[];
  status: TaskStatus;
  priority: Priority;
  project_id: string | null;
  area_id: string | null;
  parent_id: string | null;
  /** SLT-<number> of the parent, for display. */
  parent_key: string | null;
  label_ids: string[];
  due_date: string | null;
  due_time: string | null;
  /** The last day it can be done. Lists and the calendar follow due_date, not this. */
  deadline?: string | null;
  /** Spike: how long it takes, in minutes. With a due time it is a block on the calendar. */
  duration_minutes?: number | null;
  recurrence: Recurrence | null;
  /** The owner's order across every item: sort ascending as plain strings. */
  rank: string;
  /** The owner's order within its project; null outside one. */
  project_rank: string | null;
  completed_runs: number;
  completed_at: string | null;
  assignee?: Assignee | null;
  comment_count: number;
  subtask_count: number;
  open_subtask_count: number;
  /** Runs done in a row, for a repeating habit. Single-task responses only. */
  streak?: { current: number; best: number } | null;
  /** When it went to the Trash. Set only on items read from the Trash. */
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskIn {
  title: string;
  description?: string;
  habit?: boolean;
  appointment?: boolean;
  location?: string;
  people?: string[];
  status?: TaskStatus;
  priority?: Priority;
  project_id?: string | null;
  area_id?: string | null;
  parent_id?: string | null;
  label_ids?: string[];
  due_date?: string | null;
  due_time?: string | null;
  deadline?: string | null;
  due_string?: string | null;
  assignee?: AssigneeRef | null;
}

/** Leave a field out to keep it; send null to clear it. */
export interface TaskPatch {
  title?: string;
  description?: string;
  /** false once triaged: it leaves the Triage queue. */
  needs_triage?: boolean;
  habit?: boolean;
  appointment?: boolean;
  location?: string;
  people?: string[];
  status?: TaskStatus;
  priority?: Priority;
  project_id?: string | null;
  area_id?: string | null;
  parent_id?: string | null;
  label_ids?: string[];
  due_date?: string | null;
  due_time?: string | null;
  due_string?: string;
  /** null removes it. */
  deadline?: string | null;
  duration_minutes?: number | null;
  clear_recurrence?: boolean;
  /** null unassigns. */
  assignee?: AssigneeRef | null;
}

export interface CompleteResult {
  task: Task;
  open_subtasks: number;
}

/**
 * Who made a change, when an agent did: `via` is "agent" (Slate, the sidebar), "mcp",
 * or a background agent's key; `agent_id` names the MCP client's agent. Neither: you.
 */
export interface Actor {
  via?: string | null;
  agent_id?: string | null;
}

export interface Comment extends Actor {
  id: string;
  task_id: string;
  body: string;
  created_at: string;
  updated_at: string;
}

export type ActivityKind =
  | "created"
  | "updated"
  | "status"
  | "completed_run"
  | "completed"
  | "reopened"
  | "commented"
  | "assigned"
  | "unassigned"
  | "imported";

export interface Activity extends Actor {
  id: string;
  task_id: string;
  kind: ActivityKind | string;
  data: Record<string, unknown>;
  created_at: string;
}

export type TokenKind = "date" | "recurrence" | "project" | "label" | "priority" | "status";

export interface Token {
  kind: TokenKind | string;
  start: number;
  end: number;
  text: string;
  unresolved: boolean;
}

export interface ParseResult {
  title: string;
  due_date: string | null;
  due_time: string | null;
  recurrence: Recurrence | null;
  area_id: string | null;
  project_id: string | null;
  unknown_project: string | null;
  label_ids: string[];
  unknown_labels: string[];
  priority: number | null;
  status: TaskStatus | null;
  /** "/appt" marks it an appointment. */
  appointment?: boolean;
  /** "by fri": the last day it can be done. */
  deadline?: string | null;
  tokens: Token[];
}

export interface QuickAddIn {
  text: string;
  create_missing?: boolean;
  project_id?: string | null;
  area_id?: string | null;
  parent_id?: string | null;
  /** Text with no date or repeat is due today. */
  due_today?: boolean;
  /** The item's id, chosen here so a line sent twice is saved once. */
  id?: string;
}

export interface CalendarInfo {
  url: string;
  name: string;
  color: string | null;
  show: boolean;
}

/** Another calendar: Fastmail or another CalDAV server. */
export interface CalendarAccount {
  id: string;
  provider: "caldav";
  name: string;
  base_url: string;
  username: string;
  /** Last four characters of the app password. */
  hint: string;
  calendars: CalendarInfo[];
  /** The "Slate" calendar synced with Slate's timed items; null keeps them in Slate. */
  write_calendar_url: string | null;
}

export interface CalendarAccounts {
  /** False when this server can't store sign-ins. */
  available: boolean;
  fastmail_url: string;
  accounts: CalendarAccount[];
}

export interface CalendarAccountIn {
  name?: string;
  base_url: string;
  username: string;
  password: string;
}

export interface CalendarAccountPatch {
  name?: string;
  shown?: Record<string, boolean>;
  /** true: sync Slate's items with this account's "Slate" calendar, made if missing. */
  sync?: boolean;
}

/** Where the Slate calendar's sync stands. */
export interface CalendarSync {
  /** True when an account syncs Slate's items. */
  syncing: boolean;
  /** True when this call synced changes. */
  changed: boolean;
  /** When the last sync finished. */
  last_synced: string | null;
}

/** One day's part of an event on another calendar, in the workspace's zone. */
export interface ExternalEvent {
  account_id: string;
  calendar_url: string;
  calendar_name: string;
  color: string | null;
  href: string;
  etag: string | null;
  uid: string;
  title: string;
  date: string;
  /** "HH:MM:SS" local start on this day; null when all day. */
  start: string | null;
  /** Minutes on this day. */
  minutes: number;
  all_day: boolean;
  /** Repeating events are changed in their own app. */
  repeating: boolean;
}

export interface CalendarEvents {
  events: ExternalEvent[];
  errors: { account_id: string; message: string }[];
}

export interface ExternalEventIn {
  account_id: string;
  calendar_url: string;
  /** Omit to create an event. */
  href?: string | null;
  etag?: string | null;
  title: string;
  date: string;
  /** "HH:MM"; null for all day. */
  start: string | null;
  minutes: number;
}

export interface Ghost {
  task_id: string;
  date: string;
}

/** Something finished on a day: an item done for good, or one run of a repeating one. */
export interface Finished {
  task: Task;
  completed_at: string;
  /** The date that run was due; a repeating item has moved on since. */
  due: string | null;
}

export interface AgendaDay {
  date: string;
  tasks: Task[];
  ghosts: Ghost[];
  /** Finished this day, by the day it was finished. */
  done: Finished[];
}

export interface Agenda {
  today: string;
  overdue: Task[];
  days: AgendaDay[];
}

export type TaskSort = "due" | "priority" | "created" | "updated" | "rank" | "project_rank";

/** Which order a move changes: across every item, or within the item's project. */
export type RankOrder = "overall" | "project";

/** Where an item or project moves: just before or after another, or to the top or bottom. */
export interface Placement {
  before?: string;
  after?: string;
  place?: "top" | "bottom";
}

export interface TaskRankIn extends Placement {
  order?: RankOrder;
  /** Also change the status (a drop on a board column). */
  status?: TaskStatus;
}

export interface ProjectRankIn extends Placement {
  status?: ProjectStatus;
}

export interface TaskQuery {
  /** true for only the Triage queue, false to leave it out. */
  needs_triage?: boolean;
  habit?: boolean;
  project_id?: string;
  area_id?: string;
  inbox?: boolean;
  /** Only tasks without a parent. */
  top_level?: boolean;
  parent_id?: string;
  status?: TaskStatus[];
  priority?: number[];
  label_id?: string;
  due_before?: string;
  due_after?: string;
  has_due?: boolean;
  recurring?: boolean;
  /** "unassigned", "user:<id>", or "agent:<id>". */
  assignee?: string;
  q?: string;
  include_closed?: boolean;
  /** Also items in archived projects and areas (a project_id or area_id includes them). */
  include_archived?: boolean;
  /** Also closed tasks completed at or after this ISO time. */
  closed_after?: string;
  sort?: TaskSort;
  order?: "asc" | "desc";
  limit?: number;
}

export type ApiKeyKind = "rest" | "mcp";

export interface ApiKey {
  id: string;
  name: string;
  kind: ApiKeyKind;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  /** Set on an OAuth connection: the MCP client's metadata URL. */
  client_id?: string | null;
  /** MCP keys: the named agent it acts as. */
  agent_id?: string | null;
}

/** One way an agent connects: an OAuth sign-in or an MCP key from Settings. */
export interface McpConnection {
  id: string;
  name: string;
  kind: "oauth" | "manual";
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** A named identity MCP clients act as. Changes are attributed to it; items can be assigned to it. */
export interface McpAgent {
  id: string;
  name: string;
  /** The MCP client's metadata URL, when it signed in. */
  client_id: string | null;
  client_host: string | null;
  created_at: string;
  /** Newest first, revoked included. */
  connections: McpConnection[];
  open_assigned_count: number;
  /** What this client may change without asking; set only here, by the owner. */
  mode: AgentMode;
}

/** Who a new connection or MCP key acts as: an existing agent, or a new one by name. Neither: the default. */
export interface ActAs {
  agent_id?: string;
  agent_name?: string;
}

/** A pending OAuth request from an MCP client, answered on /connect. */
export interface ConsentRequest {
  id: string;
  client_name: string;
  client_id: string;
  client_host: string;
  redirect_host: string;
  /** Every redirect goes to this device, so any local program could use this name. */
  loopback_only: boolean;
  account_name: string;
  account_email: string | null;
  expires_at: string;
  /** The workspace's agents, for Act as. */
  agents?: { id: string; name: string }[];
  /** The agent this client joins by default; null: a new agent named after the client. */
  suggested_agent_id?: string | null;
}

/** Returned once, at creation: `secret` is never shown again. */
export interface ApiKeyCreated extends ApiKey {
  secret: string;
}

/**
 * How much an agent may change without asking; the same three modes for Slate's own agent,
 * each MCP client, and each background agent.
 */
export type AgentMode = "ask_first" | "apply_small" | "apply_everything";

export interface AgentSettings {
  enabled: boolean;
  mode: AgentMode;
  instructions: string;
  /** Describes the owner's own AI key, or "No key". */
  provider: string;
  /** The owner has saved an AI key (BYOK). Without one the agent cannot answer. */
  has_model_key?: boolean;
}

export type ModelKeyProvider = "openrouter" | "openai_compatible";

/** The owner's AI key, without the key: `hint` is its last four characters. */
export interface ModelKeyView {
  /** False when the server cannot store keys (no encryption key configured). */
  available: boolean;
  /** null: no key saved. */
  provider: ModelKeyProvider | null;
  base_url: string | null;
  model: string | null;
  transcribe_model: string | null;
  hint: string | null;
}

export interface ModelKeyIn {
  provider: ModelKeyProvider;
  /** Required on every save; the server never returns it. */
  key: string;
  base_url?: string;
  model?: string;
  transcribe_model?: string;
}

export type PendingStatus = "pending" | "applied" | "dismissed" | "failed" | "undone";

/** Background agents; "agent" is the chat agent and "mcp" an MCP client. */
export type BackgroundAgentKey = "duplicates" | "triage" | "gardener" | "plan";
export type PendingOrigin = "agent" | "mcp" | BackgroundAgentKey;

/** One field a change sets, as before and after. */
export interface FieldChange {
  field: string;
  from: string | null;
  to: string | null;
}

/**
 * A write by the chat agent, a background agent, or an MCP client. Pending ones wait for
 * you; `auto_applied` ones ran without asking and are kept so you can undo them.
 */
export interface PendingChange {
  id: string;
  /** mcp: the client's named agent. */
  agent_id?: string | null;
  /** merge_tasks for duplicates: task_id is kept, duplicate_id folds into it. */
  tool: string;
  origin: PendingOrigin | string;
  status: PendingStatus;
  summary: string;
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: string | null;
  resolved_at: string | null;
  /** Why, in the agent's words. */
  reason?: string | null;
  task_id?: string | null;
  duplicate_id?: string | null;
  changes?: FieldChange[];
  undoable?: boolean;
  /** An agent applied it without asking. */
  auto_applied?: boolean;
  /**
   * The morning plan's: the day it planned, and either the time it gives the item
   * (`start` as HH:MM, and `minutes`) or the day it moves it to.
   */
  plan?: { date: string; start?: string; minutes?: number; move_to?: string } | null;
}

export type BackgroundTrigger = "save" | "schedule";

/** What can change about a background agent: whether it is on, its mode, and when it runs. */
export type BackgroundAgentPatch = Partial<
  Pick<BackgroundAgent, "enabled" | "mode" | "trigger" | "hour"> & { instructions: string }
>;

export interface BackgroundAgent {
  key: BackgroundAgentKey | string;
  name: string;
  /** One sentence: what it does. */
  does: string;
  /** When it runs, in words. */
  runs: string;
  /** Off: it never runs, so nothing it would read is sent. Its mode and schedule are kept. */
  enabled: boolean;
  mode: AgentMode;
  /** save: shortly after you change items. schedule: once a day at `hour`. */
  trigger: BackgroundTrigger;
  /** Hour of the day (0-23) in your time zone, for the schedule. */
  hour: number;
  /** It sends what it reads to your AI provider. */
  uses_model: boolean;
  /** It runs once a day only, never after a save. */
  schedule_only?: boolean;
  /** What you told this agent, on top of How I work. null: it takes none. */
  instructions?: string | null;
  last_run_at: string | null;
}

/** What one run of a background agent did, or why it did not look at all. */
export interface AgentRun {
  proposed: number;
  applied: number;
  skipped?: "off" | "no_key" | "failed" | "bulk" | "review_full";
}

export interface AgentMessage {
  id: string;
  role: "owner" | "agent";
  content: string;
  image_count: number;
  pending_change_ids: string[];
  created_at: string | null;
}

/** One conversation with the assistant in the list: titled from its first words. */
export interface ConversationSummary {
  id: string;
  title: string;
  created_at: string;
  last_message_at: string;
  message_count: number;
  archived: boolean;
}

export interface ConversationList {
  conversations: ConversationSummary[];
  /** The conversation a new message continues: the newest, if under two hours old. */
  resume: string | null;
}

export interface Conversation {
  id: string;
  title: string;
  archived: boolean;
  messages: AgentMessage[];
}

/** One audit log entry (`/api/audit`): who changed what, with each field's before and after. */
export type AuditEntry = {
  id: string;
  seq: number;
  occurred_at: string;
  action: string;
  actor: {
    type: "owner" | "assistant" | "background" | "mcp" | "system";
    id: string | null;
    name: string;
  };
  source: "ui" | "rest" | "mcp" | "agent" | "system";
  group_id: string;
  target: { type: string; id: string | null; label: string };
  item_id: string | null;
  /** `{before, after}`, or `{changed: true}` for a secret. */
  changes: Record<string, { before?: unknown; after?: unknown; changed?: boolean }>;
  meta: Record<string, unknown>;
  reverses_id: string | null;
  reversed_by: string | null;
  undoable: boolean;
  why_not: string | null;
  hash: string;
  prev_hash: string;
};
export type AuditQuery = {
  actor_type?: string;
  actor_id?: string;
  action?: string;
  item_id?: string;
  since?: string;
  until?: string;
  before_seq?: number;
  limit?: number;
};
export type AuditPage = { entries: AuditEntry[]; next_before_seq: number | null };
export type AuditVerification = {
  ok: boolean;
  entries: number;
  head_seq: number;
  head_hash: string;
  broken_at: number | null;
  problem: string | null;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The server's error code, when it sends `detail: {code, message}`. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type QueryValue = string | number | boolean | undefined | null | (string | number)[];

export function queryString(params: Record<string, QueryValue>): string {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const v of value) q.append(key, String(v));
    } else {
      q.append(key, String(value));
    }
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** The ApiError for a failed response: the server's message and code when it sent them. */
export async function errorFrom(res: Response): Promise<ApiError> {
  let message = `${res.status} ${res.statusText}`;
  let code: string | undefined;
  try {
    const detail = (await res.json()).detail;
    message = detailMessage(detail, message);
    if (detail && typeof detail === "object" && "code" in detail) code = String(detail.code);
  } catch {
    // Not JSON; keep the status line.
  }
  return new ApiError(res.status, message, code);
}

function detailMessage(detail: unknown, fallback: string): string {
  if (typeof detail === "string") return detail;
  if (detail && typeof detail === "object" && "message" in detail) {
    return String((detail as { message: unknown }).message);
  }
  if (Array.isArray(detail)) {
    return detail
      .map((d) => (d && typeof d === "object" && "msg" in d ? String(d.msg) : String(d)))
      .join("; ");
  }
  return fallback;
}

/** Who is signed in, or null when nobody is. Unlike `api.me`, a 401 does not send the
 * page to sign in: a visitor who is not signed in sees the landing page instead. */
export async function currentUser(): Promise<User | null> {
  const res = await fetch(`${API_BASE}/api/me`, { credentials: "same-origin" });
  if (res.status === 401) return null;
  if (!res.ok) throw await errorFrom(res);
  return res.json() as Promise<User>;
}

export function signInUrl(): string {
  const here = `${window.location.pathname}${window.location.search}`;
  return `/auth/signin?return_to=${encodeURIComponent(here)}`;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    forgetLists(); // whoever signs in next must not open on these
    window.location.assign(signInUrl());
    throw new ApiError(401, "Signed out");
  }
  if (!res.ok) {
    throw await errorFrom(res);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

const get = <T>(path: string) => request<T>("GET", path);
const post = <T>(path: string, body?: unknown) => request<T>("POST", path, body ?? {});
const patch = <T>(path: string, body: unknown) => request<T>("PATCH", path, body);
const del = (path: string) => request<void>("DELETE", path);
const put = <T>(path: string, body: unknown) => request<T>("PUT", path, body);

const ref = (r: string) => encodeURIComponent(String(r));

export const api = {
  /** From the signed-out landing page: needs no session. */
  requestAccess: (body: AccessRequestIn) => post<void>("/api/access-requests", body),
  accessRequests: () => get<AccessRequest[]>("/api/access-requests"),
  dismissAccessRequest: (id: string) => post<void>(`/api/access-requests/${ref(id)}/dismiss`),
  calendarAccounts: () => get<CalendarAccounts>("/api/calendar/accounts"),
  addCalendarAccount: (body: CalendarAccountIn) =>
    post<CalendarAccount>("/api/calendar/accounts", body),
  patchCalendarAccount: (id: string, body: CalendarAccountPatch) =>
    patch<CalendarAccount>(`/api/calendar/accounts/${id}`, body),
  refreshCalendarAccount: (id: string) =>
    post<CalendarAccount>(`/api/calendar/accounts/${id}/refresh`),
  deleteCalendarAccount: (id: string) => del(`/api/calendar/accounts/${id}`),
  /** Syncs only when the Slate calendar changed; a quiet check reads no database. */
  checkCalendar: () => post<CalendarSync>("/api/calendar/check", {}),
  syncCalendar: () => post<CalendarSync>("/api/calendar/sync", {}),
  calendarEvents: (start: string, end: string) =>
    get<CalendarEvents>(`/api/calendar/events${queryString({ start, end })}`),
  saveCalendarEvent: (body: ExternalEventIn) => post<void>("/api/calendar/events", body),
  deleteCalendarEvent: (body: { account_id: string; href: string; etag: string | null }) =>
    post<void>("/api/calendar/events/delete", body),

  me: () => get<User>("/api/me"),
  settings: () => get<Settings>("/api/settings"),
  patchSettings: (body: Partial<Settings>) => patch<Settings>("/api/settings", body),

  areas: () => get<Area[]>("/api/areas"),
  createArea: (body: AreaIn) => post<Area>("/api/areas", body),
  patchArea: (id: string, body: Partial<AreaIn>) => patch<Area>(`/api/areas/${id}`, body),
  deleteArea: (id: string) => del(`/api/areas/${id}`),
  archiveArea: (id: string, archived: boolean) =>
    post<Area>(`/api/areas/${id}/${archived ? "archive" : "unarchive"}`, {}),

  projects: (areaId?: string) => get<Project[]>(`/api/projects${queryString({ area_id: areaId })}`),
  project: (id: string) => get<Project>(`/api/projects/${id}`),
  createProject: (body: ProjectIn) => post<Project>("/api/projects", body),
  patchProject: (id: string, body: ProjectPatch) => patch<Project>(`/api/projects/${id}`, body),
  rankProject: (id: string, body: ProjectRankIn) => post<Project>(`/api/projects/${id}/rank`, body),
  deleteProject: (id: string) => del(`/api/projects/${id}`),
  archiveProject: (id: string, archived: boolean) =>
    post<Project>(`/api/projects/${id}/${archived ? "archive" : "unarchive"}`, {}),

  labels: () => get<Label[]>("/api/labels"),
  createLabel: (body: { name: string; color?: string }) => post<Label>("/api/labels", body),
  deleteLabel: (id: string) => del(`/api/labels/${id}`),

  tasks: (query: TaskQuery = {}) =>
    get<Task[]>(`/api/tasks${queryString(query as Record<string, QueryValue>)}`),
  task: (r: string) => get<Task>(`/api/tasks/${ref(r)}`),
  createTask: (body: TaskIn) => post<Task>("/api/tasks", body),
  quickAdd: (body: QuickAddIn) => post<Task>("/api/tasks/quick-add", body),
  patchTask: (r: string, body: TaskPatch) => patch<Task>(`/api/tasks/${ref(r)}`, body),
  rankTask: (r: string, body: TaskRankIn) => post<Task>(`/api/tasks/${ref(r)}/rank`, body),
  deleteTask: (r: string) => del(`/api/tasks/${ref(r)}`),
  audit: (query: AuditQuery) =>
    get<AuditPage>(`/api/audit${queryString(query as Record<string, QueryValue>)}`),
  verifyAudit: () => get<AuditVerification>("/api/audit/verify"),
  undoAudit: (ids: string[]) => post<{ entries: AuditEntry[] }>("/api/audit/undo", { ids }),
  trash: () => get<Task[]>("/api/trash"),
  restoreTask: (r: string) => post<Task>(`/api/trash/${ref(r)}/restore`),
  deleteForever: (r: string) => del(`/api/trash/${ref(r)}`),
  complete: (r: string) => post<CompleteResult>(`/api/tasks/${ref(r)}/complete`),
  reopen: (r: string) => post<Task>(`/api/tasks/${ref(r)}/reopen`),

  comments: (r: string) => get<Comment[]>(`/api/tasks/${ref(r)}/comments`),
  addComment: (r: string, body: string) => post<Comment>(`/api/tasks/${ref(r)}/comments`, { body }),
  patchComment: (id: string, body: string) => patch<Comment>(`/api/comments/${id}`, { body }),
  deleteComment: (id: string) => del(`/api/comments/${id}`),
  activity: (r: string) => get<Activity[]>(`/api/tasks/${ref(r)}/activity`),

  apiKeys: () => get<ApiKey[]>("/api/api-keys"),
  createApiKey: (body: { name: string; kind?: ApiKeyKind } & ActAs) =>
    post<ApiKeyCreated>("/api/api-keys", body),
  renameApiKey: (id: string, name: string) => patch<ApiKey>(`/api/api-keys/${id}`, { name }),
  revokeApiKey: (id: string) => del(`/api/api-keys/${id}`),
  consent: () => get<ConsentRequest>("/api/oauth/consent"),
  answerConsent: (id: string, approve: boolean, actAs: ActAs = {}) =>
    post<{ redirect_to: string }>("/api/oauth/consent", { id, approve, ...actAs }),
  mcpAgents: () => get<McpAgent[]>("/api/mcp-agents"),
  patchMcpAgent: (id: string, body: { name?: string; mode?: AgentMode }) =>
    patch<McpAgent>(`/api/mcp-agents/${id}`, body),

  agentSettings: () => get<AgentSettings>("/api/agent/settings"),
  patchAgentSettings: (body: Partial<Pick<AgentSettings, "enabled" | "mode" | "instructions">>) =>
    patch<AgentSettings>("/api/agent/settings", body),
  conversations: () => get<ConversationList>("/api/agent/conversations"),
  conversation: (id: string) => get<Conversation>(`/api/agent/conversations/${id}`),
  patchConversation: (id: string, body: { title?: string; archived?: boolean }) =>
    patch<ConversationSummary>(`/api/agent/conversations/${id}`, body),
  pendingChanges: (status: PendingStatus | "all" = "pending") =>
    get<PendingChange[]>(`/api/pending-changes${queryString({ status })}`),
  applyPending: (id: string, input?: Record<string, unknown>) =>
    post<PendingChange>(`/api/pending-changes/${id}/apply`, input ? { input } : {}),
  dismissPending: (id: string) => post<PendingChange>(`/api/pending-changes/${id}/dismiss`),
  undoPending: (id: string) => post<PendingChange>(`/api/pending-changes/${id}/undo`),

  modelKey: () => get<ModelKeyView>("/api/model-key"),
  /** The server checks the key with the provider before storing it: allow a second or two. */
  saveModelKey: (body: ModelKeyIn) => put<ModelKeyView>("/api/model-key", body),
  removeModelKey: () => request<ModelKeyView>("DELETE", "/api/model-key"),

  agents: () => get<BackgroundAgent[]>("/api/agents"),
  patchAgent: (key: string, body: BackgroundAgentPatch) =>
    patch<BackgroundAgent>(`/api/agents/${ref(key)}`, body),
  runAgent: (key: string) => post<AgentRun>(`/api/agents/${ref(key)}/run`),
  /** A voice memo to text. The audio is not stored. */
  transcribe: async (audio: Blob): Promise<{ text: string }> => {
    const form = new FormData();
    const ext = audio.type.includes("ogg")
      ? "ogg"
      : audio.type.includes("mp4")
        ? "mp4"
        : audio.type.includes("wav")
          ? "wav"
          : "webm";
    form.append("audio", audio, `memo.${ext}`);
    const res = await fetch(`${API_BASE}/api/agent/transcribe`, {
      method: "POST",
      body: form,
      credentials: "same-origin",
    });
    if (!res.ok) {
      throw await errorFrom(res);
    }
    return res.json();
  },

  /** The VAPID key browsers subscribe with; 404 when the server has no key. */
  pushConfig: () => get<{ public_key: string }>("/api/push/config"),
  savePushDevice: (subscription: PushSubscriptionJSON) =>
    put<void>("/api/push/devices", subscription),
  removePushDevice: (endpoint: string) => post<void>("/api/push/devices/remove", { endpoint }),
  testPush: () => post<{ devices: number }>("/api/push/test"),

  agenda: (start?: string, end?: string) =>
    get<Agenda>(`/api/agenda${queryString({ start, end })}`),
  parse: (text: string) => post<ParseResult>("/api/parse", { text }),
};
