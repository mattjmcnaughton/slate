// An in-memory stand-in for the Slate HTTP API, so stories render the real
// components and screens without a backend. Data mirrors src/slate/seed.py,
// dated relative to today. Writes (complete, edit, quick add) change the
// in-memory data, so stories stay interactive until the story reloads.

import type {
  AccessRequest,
  Activity,
  Agenda,
  AgentMessage,
  AgentSettings,
  ApiKey,
  Area,
  BackgroundAgent,
  CalendarAccount,
  Comment,
  ConversationSummary,
  ExternalEvent,
  FieldChange,
  Label,
  McpAgent,
  ModelKeyView,
  ParseResult,
  PendingChange,
  Project,
  Recurrence,
  Settings,
  Task,
  TaskStatus,
  Token,
} from "../lib/api";
import { addDays, diffDays, weekday } from "../lib/dates";

/** demo: seeded data; empty: a new account; loading: reads never answer; error: the server is down. */
export type Scenario = "demo" | "empty" | "loading" | "error";

interface Db {
  areas: Area[];
  projects: Project[];
  labels: Label[];
  tasks: Task[];
  /** Deleted items, newest first, each with deleted_at. */
  trash: Task[];
  comments: Comment[];
  activity: Activity[];
  pending: PendingChange[];
  /** The open conversation's messages: cid(1), an hour old, so it resumes. */
  conversation: AgentMessage[];
  /** Conversations in the list, the open one included once it has messages. */
  chats: (ConversationSummary & { messages: AgentMessage[] })[];
  agents: BackgroundAgent[];
  mcpAgents: McpAgent[];
  apiKeys: ApiKey[];
  seq: number;
}

/** UUID-shaped ids that keep the seed's short numbers readable: tid(10) is task SLT-10. */
const uuid = (kind: number, n: number) =>
  `00000000-0000-4000-800${kind}-${String(n).padStart(12, "0")}`;
export const tid = (n: number) => uuid(1, n);
export const pid = (n: number) => uuid(2, n);
export const aid = (n: number) => uuid(3, n);
export const lid = (n: number) => uuid(4, n);
const oid = (n: number) => uuid(5, n);
/** Conversations with the assistant: cid(1) is the one that resumes. */
export const cid = (n: number) => uuid(11, n);
/** Named MCP agents: mid(1) is Claude Code. */
export const mid = (n: number) => uuid(10, n);
/** The signed-in person's id (GET /api/me). */
export const ME = "matt";
const claude = { kind: "agent" as const, id: mid(1), name: "Claude Code" };
const amp = { kind: "agent" as const, id: mid(3), name: "Amp" };
const matt = { kind: "user" as const, id: ME, name: "Matt" };

function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const today = localToday();
const d = (n: number) => addDays(today, n);
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const nextWeekday = (dow: number) => d((dow - weekday(today) + 7) % 7);

function rec(rrule: string, text: string, time: string | null = null): Recurrence {
  const mode = text.startsWith("every!") ? "after_completion" : "fixed";
  return { rrule, mode, dtstart: today, time, text };
}

function task(id: number, title: string, extra: Partial<Task> = {}): Task {
  return {
    id: tid(id),
    number: id,
    key: `SLT-${id}`,
    title,
    description: "",
    needs_triage: false,
    habit: false,
    appointment: false,
    location: "",
    people: [],
    status: "todo",
    priority: 0,
    project_id: null,
    area_id: null,
    parent_id: null,
    parent_key: null,
    label_ids: [],
    due_date: null,
    due_time: null,
    recurrence: null,
    rank: "",
    project_rank: null,
    completed_runs: 0,
    completed_at: null,
    comment_count: 0,
    subtask_count: 0,
    open_subtask_count: 0,
    created_at: ago(24 * 5 + id),
    updated_at: ago(id),
    ...extra,
  };
}

const PODCAST_DUMP =
  "what if we did a podcast about small renovations like the kitchen one, each episode one room and what it cost, could interview the tile guy?? also maybe a newsletter instead, less work. need a name. Priya said she'd listen";
const PODCAST_NOTE = `A podcast about small renovations, one room per episode.

## Ideas
- Each episode covers one room and what it cost, starting with the kitchen
- Interview the tile guy
- A newsletter instead: less work

## Open questions
- What to call it
- Podcast or newsletter? Priya said she'd listen.`;

const NOTES = [
  "Whichever tile wins, the grout is a **warm gray**. The sample chip is taped inside the cabinet door.",
  "Things people asked for in the retro:\n\n- One full day with no slides\n- Pair people across teams for the afternoon\n- End by 4 so nobody misses pickup\n\nPriya has the venue shortlist.",
  "The shutoff valve under the sink is seized. He would replace it with the faucet, about an hour more. Quote is good until January.",
  "Week 3: 9 miles, easy until mile 7. Fuel earlier next time.",
  "- The Power Broker (Sam)\n- A Pattern Language (Priya, twice)\n- Piranesi",
];

/** A raw capture waiting in Triage to become a task. */
function capture(id: number, title: string, description: string, extra: Partial<Task> = {}): Task {
  return task(id, title, { needs_triage: true, description, ...extra });
}

function project(id: number, name: string, area: number, extra: Partial<Project>): Project {
  return {
    id: pid(id),
    name,
    area_id: aid(area),
    status: "active",
    description: "",
    target_date: null,
    color: null,
    rank: "",
    progress_done: 0,
    progress_total: 0,
    open_count: 0,
    archived_at: null,
    created_at: ago(24 * 30),
    updated_at: ago(24),
    ...extra,
  };
}

function demo(): Db {
  const firstOfMonth = (() => {
    const [y, m] = today.split("-").map(Number);
    const next = new Date(Date.UTC(y, m, 1));
    return next.toISOString().slice(0, 10);
  })();
  const tasks: Task[] = [
    task(1, "Call the dentist to reschedule", {
      due_date: d(0),
      priority: 2,
      label_ids: [lid(2)],
      duration_minutes: 15,
    }),
    task(2, "Return library books", { due_date: d(-2), deadline: d(-1), label_ids: [lid(1)] }),
    task(3, "Look into a standing desk", { description: "Budget around $500." }),
    task(4, "Buy birthday card for Sam", {
      due_date: d(3),
      deadline: d(5),
      label_ids: [lid(1), lid(4)],
    }),
    task(5, "Pay rent", {
      area_id: aid(1),
      priority: 1,
      due_date: firstOfMonth,
      recurrence: rec("FREQ=MONTHLY;BYMONTHDAY=1", "every 1st"),
    }),
    task(6, "Take out recycling", {
      area_id: aid(1),
      label_ids: [lid(4)],
      due_date: nextWeekday(2),
      recurrence: rec("FREQ=WEEKLY;BYDAY=TU", "every tue"),
    }),
    task(7, "Water the ferns", {
      habit: true,
      area_id: aid(1),
      due_date: d(1),
      duration_minutes: 10,
      recurrence: rec("FREQ=DAILY;INTERVAL=3", "every! 3 days"),
    }),
    task(8, "Stretch", {
      habit: true,
      area_id: aid(2),
      due_date: d(0),
      due_time: "07:00:00",
      duration_minutes: 15,
      recurrence: rec("FREQ=DAILY", "every day", "07:00:00"),
      completed_runs: 40,
      streak: { current: 12, best: 21 },
      created_at: ago(24 * 60),
    }),
    task(9, "Weekly review", {
      priority: 3,
      due_date: d(4),
      comment_count: 1,
      recurrence: rec("FREQ=WEEKLY", "every week"),
    }),
    task(10, "Pick backsplash tile", {
      project_id: pid(1),
      status: "in_progress",
      priority: 2,
      due_date: d(2),
      comment_count: 2,
      subtask_count: 2,
      open_subtask_count: 1,
      description:
        "Two finalists:\n\n- **White zellige**: warmer, ships Monday\n- **Green subway**: 3 weeks out\n\nGrout in a warm gray either way.",
    }),
    task(11, "Order tile samples", {
      project_id: pid(1),
      parent_id: tid(10),
      parent_key: "SLT-10",
      status: "done",
      completed_at: ago(30),
    }),
    task(12, "Measure the backsplash area", {
      project_id: pid(1),
      parent_id: tid(10),
      parent_key: "SLT-10",
      due_date: d(1),
      label_ids: [lid(4)],
      assignee: matt,
    }),
    task(13, "Buy paint and rollers", {
      project_id: pid(1),
      due_date: d(-1),
      label_ids: [lid(1)],
      duration_minutes: 45,
    }),
    task(14, "Paint the walls", { project_id: pid(1), due_date: d(6) }),
    task(15, "Swap the faucet", { project_id: pid(1), status: "backlog" }),
    task(16, "Get a plumber quote", {
      project_id: pid(1),
      status: "done",
      label_ids: [lid(2)],
      completed_at: ago(50),
    }),
    task(17, "Replace cabinet handles", { project_id: pid(1), status: "canceled" }),
    task(18, "Buy new running shoes", {
      project_id: pid(2),
      status: "done",
      completed_at: ago(80),
    }),
    task(19, "Register for the race", { project_id: pid(2), priority: 1, due_date: d(5) }),
    task(20, "Find a training plan", { project_id: pid(2), status: "in_progress" }),
    task(21, "Long run", {
      project_id: pid(2),
      due_date: nextWeekday(0),
      recurrence: rec("FREQ=WEEKLY;BYDAY=SU", "every sun"),
    }),
    task(22, "Easy run", {
      project_id: pid(2),
      due_date: nextWeekday(2),
      recurrence: rec("FREQ=WEEKLY;BYDAY=TU", "every tue"),
    }),
    task(23, "Book a sports massage", { project_id: pid(2), status: "backlog" }),
    task(24, "Draft the Q1 roadmap", {
      project_id: pid(3),
      status: "in_progress",
      priority: 1,
      due_date: d(1),
      due_time: "09:30:00",
      duration_minutes: 120,
      label_ids: [lid(3)],
      comment_count: 1,
      assignee: matt,
    }),
    task(25, "Headcount request", { project_id: pid(3), priority: 2, due_date: d(4) }),
    task(26, "Offsite agenda", { project_id: pid(3), due_date: d(8) }),
    task(27, "Collect team input", {
      project_id: pid(3),
      status: "done",
      completed_at: ago(26),
    }),
    task(28, "1:1 with Priya", {
      project_id: pid(3),
      due_date: d(0),
      due_time: "14:30:00",
      duration_minutes: 30,
      label_ids: [lid(2)],
    }),
    // Spike: a time block and a deadline with a time but no length.
    task(52, "Outline the offsite sessions", {
      project_id: pid(3),
      due_date: d(0),
      due_time: "10:00:00",
      duration_minutes: 90,
    }),
    task(53, "Submit the expense report", {
      area_id: aid(3),
      due_date: d(0),
      due_time: "17:00:00",
    }),
    // Agents work their own queue over MCP (see Settings → Agents).
    task(29, "Natural-language parser", {
      project_id: pid(4),
      status: "in_progress",
      priority: 1,
      label_ids: [lid(3)],
      assignee: claude,
      description: "Dates and repeats in words: “next fri 5pm”, “every! 3 days”.",
      created_at: ago(30),
    }),
    task(30, "Import from Todoist", {
      project_id: pid(4),
      due_date: d(7),
      priority: 2,
      assignee: claude,
    }),
    task(31, "Import from Linear", { project_id: pid(4), due_date: d(9), assignee: amp }),
    task(32, "MCP server", { project_id: pid(4), status: "backlog" }),
    task(33, "Deploy to an Amp Box", { project_id: pid(4), status: "done", completed_at: ago(40) }),
    task(34, "Clean out the garage", {
      area_id: aid(1),
      status: "backlog",
      created_at: "2025-11-01T12:00:00Z",
    }),
    task(35, "Send the November invoice", {
      area_id: aid(3),
      due_date: d(0),
      status: "done",
      completed_at: ago(2),
    }),
    // Captured loose, for the background agents to find: two duplicates and three to triage.
    task(36, "Buy paint", { created_at: ago(0.4) }),
    task(37, "Dentist: move the appointment", { created_at: ago(3) }),
    task(38, "Renew passport", { created_at: ago(5) }),
    task(39, "priya offsite budget?", { created_at: ago(6), needs_triage: true }),
    task(50, "Order compost for the raised beds", { created_at: ago(30 * 24) }),
    task(51, "podcast idea", { created_at: ago(2.5), description: PODCAST_DUMP }),
    task(70, "Haircut", {
      appointment: true,
      area_id: aid(1),
      due_date: d(0),
      due_time: "16:00:00",
      duration_minutes: 45,
      location: "Supercuts, 210 Main St",
      people: ["Sam"],
      description: "About $40, cash tip.",
    }),
    task(40, "Piano: scales, then Clair de lune", {
      habit: true,
      area_id: aid(2),
      due_date: d(0),
      due_time: "20:00:00",
      duration_minutes: 45,
      recurrence: rec("FREQ=DAILY", "every day", "20:00:00"),
      completed_runs: 31,
    }),
    // Made by the agent from a voice memo (see the home conversation).
    task(43, "Pick up tile samples", {
      project_id: pid(1),
      due_date: nextWeekday(6),
      label_ids: [lid(1)],
      created_at: ago(1.2),
    }),
    task(44, "Call the plumber about the faucet", {
      project_id: pid(1),
      label_ids: [lid(2)],
      created_at: ago(1.2),
    }),
    // Filed by Triage on its own (see the review queue's activity).
    task(41, "Pick up dry cleaning", { area_id: aid(1), label_ids: [lid(1)], created_at: ago(1) }),
    // Raw captures waiting in Triage. Their body is the description.
    capture(45, "Grout: warm gray", NOTES[0], { project_id: pid(1), updated_at: ago(1.2) }),
    capture(46, "Offsite ideas", NOTES[1], { project_id: pid(3), updated_at: ago(20) }),
    capture(47, "What the plumber said", NOTES[2], { project_id: pid(1), updated_at: ago(50) }),
    capture(48, "Half marathon: how the long runs felt", NOTES[3], {
      project_id: pid(2),
      updated_at: ago(70),
    }),
    capture(49, "Books people keep recommending", NOTES[4], { updated_at: ago(140) }),
  ];
  const comments: Comment[] = [
    [9, "Check Upcoming, then each active project's board.", 30],
    [10, "Narrowed to the white zellige or the green subway.", 48],
    [10, "Green subway is 3 weeks out; zellige ships Monday.", 20],
    [24, "Start from last quarter's retro notes.", 6],
    [29, "Start with dates; repeats can wait.", 26],
    [
      29,
      "Pushed `parser/dates` with weekdays, month names, and times. 214 tests pass. Next: `every!` repeats, which count from completion.",
      1.5,
      mid(1),
    ],
  ].map(([task_id, body, h, agent], i) => ({
    id: oid(i + 1),
    task_id: tid(task_id as number),
    body: body as string,
    created_at: ago(h as number),
    updated_at: ago(h as number),
    ...(agent ? { via: "mcp", agent_id: agent as string } : {}),
  }));
  const activity: Activity[] = tasks.map((t) => ({
    id: t.id,
    task_id: t.id,
    kind: "created",
    data: {},
    created_at: t.created_at,
  }));
  activity.push(
    {
      id: oid(100),
      task_id: tid(10),
      kind: "status",
      data: { field: "status", from: "todo", to: "in_progress" },
      created_at: ago(40),
    },
    {
      id: oid(101),
      task_id: tid(10),
      kind: "updated",
      data: { field: "priority", from: 3, to: 2 },
      created_at: ago(36),
    },
    // SLT-29: you hand it to Claude Code, which takes it from there over MCP.
    {
      id: oid(102),
      task_id: tid(29),
      kind: "assigned",
      data: { to: `agent:${mid(1)}` },
      created_at: ago(27),
    },
    ...(
      [
        [103, "status", { field: "status", from: "todo", to: "in_progress" }, 3],
        [104, "updated", { field: "label_ids", from: [], to: [lid(3)] }, 2.9],
        [105, "updated", { field: "description" }, 2],
      ] as const
    ).map(([n, kind, data, h]) => ({
      id: oid(n),
      task_id: tid(29),
      kind,
      data: { ...data, via: "mcp", agent_id: mid(1) },
      via: "mcp",
      agent_id: mid(1),
      created_at: ago(h),
    })),
    {
      id: oid(106),
      task_id: tid(29),
      kind: "updated",
      data: { field: "priority", from: 2, to: 1, via: "triage" },
      via: "triage",
      created_at: ago(1),
    },
    // Stretch: a missed day 13 days ago broke the streak; 12 done since.
    {
      id: oid(102),
      task_id: tid(8),
      kind: "missed_run",
      data: { due: d(-13), next: d(-12) },
      created_at: ago(24 * 12 + 1),
    },
    ...[2, 1].map((n) => ({
      id: oid(102 + n),
      task_id: tid(8),
      kind: "completed_run",
      data: { due: d(-n), next: d(-n + 1) },
      created_at: ago(24 * n - 1),
    })),
  );
  return {
    areas: [
      {
        id: aid(1),
        name: "Home",
        description: "The apartment, repairs, bills, and errands around the neighborhood.",
        color: "#d97706",
        position: 0,
        archived_at: null,
      },
      {
        id: aid(2),
        name: "Health",
        description: "",
        color: "#16a34a",
        position: 1,
        archived_at: null,
      },
      {
        id: aid(3),
        name: "Work",
        description: "",
        color: "#2563eb",
        position: 2,
        archived_at: null,
      },
      {
        id: aid(4),
        name: "Side projects",
        description: "",
        color: "#9333ea",
        position: 3,
        archived_at: null,
      },
    ],
    labels: [
      { id: lid(1), name: "errand", color: "#f59e0b" },
      { id: lid(2), name: "calls", color: "#06b6d4" },
      { id: lid(3), name: "deep-work", color: "#6366f1" },
      { id: lid(4), name: "quick", color: "#84cc16" },
    ],
    projects: [
      project(1, "Kitchen refresh", 1, {
        description: "Paint, new backsplash, and swap the faucet before the holidays.",
        target_date: d(24),
      }),
      project(2, "Half marathon", 2, {
        description: "Spring half. Build to 20 miles a week by February.",
        target_date: d(120),
      }),
      project(3, "Q1 planning", 3, {
        description: "Roadmap, headcount ask, and the offsite agenda.",
        target_date: d(10),
      }),
      project(4, "Slate", 4, {
        description: "This app. Replace Linear and Todoist.",
        target_date: d(40),
      }),
      project(5, "Garden beds", 1, {
        status: "planned",
        description: "Raised beds along the fence, next spring.",
        target_date: d(150),
      }),
    ],
    tasks,
    trash: [
      task(61, "Replace cabinet handles", { project_id: pid(1), deleted_at: ago(2) }),
      task(62, "Ideas for the garden path", { needs_triage: true, deleted_at: ago(24 * 6) }),
      task(63, "Renew the parking permit", { deleted_at: ago(24 * 29 + 3) }),
    ],
    comments,
    activity,
    ...assistantData(),
    agents: AGENTS.map((a) => ({ ...a })),
    mcpAgents: MCP_AGENTS(),
    seq: 1000,
  };
}

/** Named MCP agents and their connections (an OAuth sign-in or an MCP key). */
const MCP_AGENTS = (): McpAgent[] => [
  {
    id: mid(1),
    name: "Claude Code",
    client_id: "https://claude.ai/oauth/claude-code-client-metadata",
    client_host: "claude.ai",
    created_at: ago(24 * 9),
    open_assigned_count: 0,
    mode: "ask_first",
    connections: [
      {
        id: uuid(6, 3),
        name: "Claude Code",
        kind: "oauth",
        created_at: ago(24 * 2),
        last_used_at: ago(0.3),
        revoked_at: null,
      },
      {
        id: uuid(6, 4),
        name: "Claude Code (old laptop)",
        kind: "oauth",
        created_at: ago(24 * 9),
        last_used_at: ago(24 * 3),
        revoked_at: ago(24 * 2),
      },
    ],
  },
  {
    id: mid(2),
    name: "Claude Desktop",
    client_id: null,
    client_host: null,
    created_at: ago(24 * 6),
    open_assigned_count: 0,
    mode: "ask_first",
    connections: [
      {
        id: uuid(6, 1),
        name: "Claude Desktop",
        kind: "manual",
        created_at: ago(24 * 6),
        last_used_at: ago(3),
        revoked_at: null,
      },
    ],
  },
  {
    id: mid(3),
    name: "Amp",
    client_id: "https://ampcode.com/.well-known/oauth-client",
    client_host: "ampcode.com",
    created_at: ago(24),
    open_assigned_count: 0,
    mode: "ask_first",
    connections: [
      {
        id: uuid(6, 5),
        name: "Amp",
        kind: "oauth",
        created_at: ago(24),
        last_used_at: ago(5),
        revoked_at: null,
      },
    ],
  },
];

/** A short assistant exchange that drafted changes, plus keys, for the assistant and Settings. */
function assistantData() {
  const change = (
    n: number,
    tool: string,
    summary: string,
    input: Record<string, unknown>,
    status: PendingChange["status"] = "pending",
    origin: PendingChange["origin"] = "agent",
  ): PendingChange => ({
    reason: null,
    task_id: null,
    duplicate_id: null,
    changes: [],
    undoable: status === "applied",
    auto_applied: false,
    id: uuid(7, n),
    tool,
    origin,
    status,
    summary,
    input,
    result: null,
    error: null,
    created_at: ago(1),
    resolved_at: status === "pending" ? null : ago(0.5),
  });
  const pending = [
    change(1, "save_tasks", "Move “Return library books” to Saturday", {
      tasks: [{ ref: "SLT-2", due_date: nextWeekday(6) }],
    }),
    change(2, "save_tasks", "New task: Pick up tile at the hardware store", {
      tasks: [{ title: "Pick up tile at the hardware store", project_id: pid(1), priority: 2 }],
    }),
    change(3, "delete_task", "Delete SLT-17 “Replace cabinet handles”", { ref: "SLT-17" }),
    {
      ...change(
        4,
        "save_tasks",
        "Add 3 tasks to Q1 planning",
        { tasks: [{}, {}, {}] },
        "applied",
        "mcp",
      ),
      agent_id: mid(2),
    },
    {
      ...change(
        5,
        "save_tasks",
        "New task: Parse “every!” repeats that count from completion",
        {
          tasks: [
            {
              title: "Parse “every!” repeats that count from completion",
              parent: "SLT-29",
              assignee: `agent:${mid(1)}`,
            },
          ],
        },
        "pending",
        "mcp",
      ),
      agent_id: mid(1),
      created_at: ago(1.4),
    },
  ];
  // What Slate did on its own in the conversation (Agent mode apply), kept with an undo.
  const ran: PendingChange[] = [
    {
      ...change(
        20,
        "save_tasks",
        "Update SLT-4: Buy birthday card for Sam",
        { tasks: [{ ref: "SLT-4", priority: 2, due_date: nextWeekday(6) }] },
        "applied",
      ),
      auto_applied: true,
      task_id: tid(4),
      changes: [
        { field: "priority", from: null, to: "2" },
        { field: "due", from: d(3), to: nextWeekday(6) },
      ],
    },
    {
      ...change(
        21,
        "complete_task",
        "Complete SLT-20: Find a training plan",
        { ref: "SLT-20" },
        "applied",
      ),
      auto_applied: true,
      task_id: tid(20),
    },
  ];
  const msg = (n: number, role: AgentMessage["role"], content: string, ids: string[] = []) => ({
    id: uuid(8, n),
    role,
    content,
    image_count: 0,
    pending_change_ids: ids,
    created_at: ago(1),
  });
  const conversation: AgentMessage[] = [
    msg(1, "owner", "What's overdue, and what should I push to the weekend?"),
    msg(
      2,
      "agent",
      "Two things are overdue: **Return library books** and **Buy paint and rollers**. The library run fits Saturday, so I drafted that move, plus a task to pick up the tile while you're out. I also drafted deleting the canceled cabinet-handles task.",
      pending.slice(0, 3).map((p) => p.id),
    ),
    msg(3, "owner", "Also move Sam's card to Saturday as High, and the training plan is found."),
    msg(
      4,
      "agent",
      "Done. The card is on Saturday at High, and **Find a training plan** is complete.",
      ran.map((p) => p.id),
    ),
  ];
  const apiKeys: ApiKey[] = [
    {
      id: uuid(6, 1),
      name: "Claude Desktop",
      kind: "mcp",
      created_at: ago(24 * 6),
      last_used_at: ago(3),
      revoked_at: null,
      agent_id: mid(2),
    },
    {
      id: uuid(6, 3),
      name: "Claude Code",
      kind: "mcp",
      created_at: ago(24 * 2),
      last_used_at: ago(0.3),
      revoked_at: null,
      client_id: "https://claude.ai/oauth/claude-code-client-metadata",
      agent_id: mid(1),
    },
    {
      id: uuid(6, 2),
      name: "Shortcuts on iPhone",
      kind: "rest",
      created_at: ago(24 * 20),
      last_used_at: ago(30),
      revoked_at: null,
    },
  ];
  const bg = (
    n: number,
    origin: string,
    fields: Partial<PendingChange> & { summary: string; reason: string },
  ): PendingChange => ({
    ...change(n, "update_task", fields.summary, {}, "pending", origin),
    ...fields,
  });
  const fc = (field: string, from: string | null, to: string | null): FieldChange => ({
    field,
    from,
    to,
  });
  const planned = (
    n: number,
    task: number,
    title: string,
    start: string,
    minutes: number,
    fields: { reason: string },
  ): PendingChange =>
    bg(n, "plan", {
      tool: "save_tasks",
      summary: `${start} SLT-${task}: ${title}`,
      task_id: tid(task),
      input: {
        tasks: [
          {
            ref: `SLT-${task}`,
            due_date: today,
            due_time: `${start}:00`,
            duration_minutes: minutes,
          },
        ],
      },
      changes: [fc("due", "today", `today ${start}`)],
      undoable: false,
      plan: { date: today, start, minutes },
      created_at: ago(0.5),
      ...fields,
    });
  const background: PendingChange[] = [
    bg(10, "duplicates", {
      tool: "merge_tasks",
      summary: "Merge “Buy paint” into “Buy paint and rollers”",
      task_id: tid(13),
      duplicate_id: tid(36),
      changes: [],
      undoable: false,
      reason:
        "Both are about paint for the kitchen. “Buy paint” came from a voice memo twenty minutes ago, and the older task already has the errand label and a date.",
      created_at: ago(0.4),
    }),
    bg(11, "duplicates", {
      tool: "merge_tasks",
      summary: "Merge “Dentist: move the appointment” into “Call the dentist to reschedule”",
      task_id: tid(1),
      duplicate_id: tid(37),
      changes: [],
      undoable: false,
      reason: "Same call, worded differently. The older one is due today and marked High.",
      created_at: ago(3),
    }),
    bg(12, "triage", {
      summary: "Shape SLT-39: priya offsite budget?",
      task_id: tid(39),
      input: {
        tasks: [
          {
            ref: "SLT-39",
            title: "Ask Priya about the offsite budget",
            project_id: pid(3),
            label_ids: [lid(2)],
            priority: 2,
            needs_triage: false,
          },
        ],
      },
      changes: [
        fc("Title", "priya offsite budget?", "Ask Priya about the offsite budget"),
        fc("Project", null, "Q1 planning"),
        fc("Label", null, "calls"),
        fc("Priority", null, "High"),
        fc("Triage", "Needs triage", "Triaged"),
      ],
      undoable: false,
      reason:
        "The offsite agenda lives in Q1 planning and is due next week, so this needs an answer this week. Your rules batch calls on weekday afternoons.",
    }),
    bg(14, "triage", {
      status: "applied",
      auto_applied: true,
      summary: "Shaped “Pick up dry cleaning”: Home, errand, triaged",
      task_id: tid(41),
      changes: [
        fc("Area", null, "Home"),
        fc("Label", null, "errand"),
        fc("Triage", "Needs triage", "Triaged"),
      ],
      undoable: true,
      reason: "Your rules send anything about the house to Home, and errands get the errand label.",
      resolved_at: ago(1),
    }),
    bg(15, "triage", {
      status: "applied",
      auto_applied: true,
      summary: "Labeled “Renew passport” errand",
      task_id: tid(38),
      changes: [fc("Label", null, "errand")],
      undoable: true,
      reason: "It needs a trip to the post office. I left the date alone: no deadline was given.",
      resolved_at: ago(5),
    }),
    bg(16, "triage", {
      status: "undone",
      auto_applied: true,
      summary: "Set “Headcount request” to High",
      task_id: tid(25),
      changes: [fc("Priority", "Medium", "High")],
      undoable: false,
      reason: "It is due this week, and your rules say High means this week.",
      resolved_at: ago(26),
    }),
    bg(17, "gardener", {
      summary: "Tidy SLT-16: Kitchen: get a plumber quote",
      task_id: tid(16),
      input: { tasks: [{ ref: "SLT-16", title: "Kitchen: get a plumber quote" }] },
      changes: [fc("Title", "Get a plumber quote", "Kitchen: get a plumber quote")],
      undoable: false,
      reason: "Your rules say renovation tasks start with the room and a verb.",
      created_at: ago(0.2),
    }),
    bg(18, "triage", {
      summary: "Shape SLT-51: podcast idea",
      task_id: tid(51),
      input: {
        tasks: [
          {
            ref: "SLT-51",
            title: "Podcast about small renovations",
            description: PODCAST_NOTE,
            needs_triage: false,
          },
        ],
      },
      changes: [
        fc("title", "podcast idea", "Podcast about small renovations"),
        fc("description", PODCAST_DUMP, PODCAST_NOTE),
        fc("Triage", "Needs triage", "Triaged"),
      ],
      undoable: false,
      reason: "A run-on brain dump with three separate ideas and an open question.",
      created_at: ago(2),
    }),
    // This morning's plan: times outside Work, and one errand moved to the weekend.
    planned(30, 1, "Call the dentist to reschedule", "08:00", 15, {
      reason: "Their line opens at 8, and it is marked High.",
    }),
    planned(31, 2, "Return library books", "17:15", 30, {
      reason: "Two days overdue, and the library is on the way home.",
    }),
    bg(32, "plan", {
      tool: "save_tasks",
      summary: "Move SLT-13 to Saturday: Buy paint and rollers",
      task_id: tid(13),
      input: { tasks: [{ ref: "SLT-13", due_date: nextWeekday(6) }] },
      changes: [fc("due", "yesterday", "Saturday")],
      undoable: false,
      plan: { date: today, move_to: nextWeekday(6) },
      reason: "Tonight has no room for a 45 minute trip, and the painting is on Saturday.",
      created_at: ago(0.5),
    }),
  ];
  const earlier = (n: number, hours: number, title: string, reply: string) => ({
    id: cid(n),
    title,
    created_at: ago(hours + 0.2),
    last_message_at: ago(hours),
    message_count: 2,
    archived: false,
    messages: [msg(n * 10, "owner", title), msg(n * 10 + 1, "agent", reply)],
  });
  const chats = [
    earlier(
      2,
      5,
      "Turn this screenshot into tasks",
      "I read four action items in the screenshot and drafted a task for each in **Q1 planning**.",
    ),
    earlier(
      3,
      26,
      "Suggest how to shape each item in my Triage",
      "I suggested a shape for 6 items by your rules. They wait in Review; two had no clear home, so I suggested a title only.",
    ),
    earlier(
      4,
      24 * 4,
      "Plan the half marathon training block around the offsite week",
      "The offsite week has three free mornings. I moved the long run to Sunday and kept the two short runs.",
    ),
  ];
  return { pending: [...pending, ...ran, ...background], conversation, chats, apiKeys };
}

const emptyDb = (): Db => ({
  areas: [],
  projects: [],
  labels: [],
  tasks: [],
  trash: [],
  comments: [],
  activity: [],
  pending: [],
  conversation: [],
  chats: [],
  apiKeys: [],
  mcpAgents: [],
  // A new workspace: every background agent starts off.
  agents: AGENTS.map((a) => ({ ...a, enabled: false, last_run_at: null })),
  seq: 1,
});

// The time zone and planning hours. Work is unavailable on weekdays, as an owner might set.
const workspaceSettings: Settings = {
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  projects_by_area: true,
  day_start: "08:00:00",
  day_end: "21:00:00",
  unavailable: [{ label: "Work", days: [0, 1, 2, 3, 4], start: "09:00:00", end: "17:00:00" }],
};

let scenario: Scenario = "demo";
// Filled at the end of the module, once the seed constants below exist.
let db: Db;
let agentSettings: AgentSettings;
/** People who asked to use Slate from the landing page (Settings → Access, owner only). */
let accessRequests: AccessRequest[] = [];
let modelKey: ModelKeyView;

const NO_KEY: ModelKeyView = {
  available: true,
  provider: null,
  base_url: null,
  model: null,
  transcribe_model: null,
  hint: null,
};
const SAVED_KEY: ModelKeyView = {
  available: true,
  provider: "openrouter",
  base_url: null,
  model: "openai/gpt-6-luna",
  transcribe_model: "openai/gpt-4o-mini-transcribe",
  hint: "8f2c",
};

function keyLabel(k: ModelKeyView): string {
  if (!k.provider) return "No key";
  return `${k.provider === "openrouter" ? "OpenRouter" : "OpenAI-compatible"} key …${k.hint}`;
}

function setModelKey(k: ModelKeyView) {
  modelKey = k;
  agentSettings.has_model_key = k.provider !== null;
  agentSettings.provider = keyLabel(k);
}

const keyRequired = () =>
  new Reply(409, {
    detail: { code: "model_key_required", message: "Add your AI key in Settings → Agents." },
  });

/** Reset the data for a story. */
export function resetMockApi(s: Scenario) {
  scenario = s;
  db = s === "empty" ? emptyDb() : demo();
  seedRanks();
  agentSettings = {
    enabled: true,
    mode: "ask_first",
    instructions: s === "empty" ? "" : howIWork,
    provider: "OpenRouter (zero data retention)",
  };
  setModelKey(SAVED_KEY);
  accessRequests =
    s === "empty"
      ? []
      : [
          {
            id: uuid(12, 1),
            name: "Priya Raman",
            email: "priya@example.com",
            note: "A paper planner and Fastmail. I lose track of anything that isn't on the calendar.",
            created_at: `${today}T08:12:00Z`,
          },
          {
            id: uuid(12, 2),
            name: "Sam Ortiz",
            email: "sam@example.com",
            note: "",
            created_at: `${addDays(today, -2)}T19:40:00Z`,
          },
        ];
  if (s === "empty") {
    calendarAccounts = [];
    externalEvents = [];
  } else demoCalendars();
}

const closed = (s: TaskStatus) => s === "done" || s === "canceled";
const clone = <T>(v: T): T => structuredClone(v);

// Order keys. The server uses fractional keys; the mock renumbers a whole order on
// each move, which sorts the same way.
const key = (n: number) => String(n).padStart(6, "0");
const rankedIn = new Map<string, string | null>(); // task id -> project its project_rank is for

function renumber<T>(list: T[], set: (x: T, k: string) => void) {
  list.forEach((x, i) => set(x, key((i + 1) * 10)));
}

/** Like the migration: start items in the order priority gave them. */
function seedRanks() {
  rankedIn.clear();
  const byPriority = [...db.tasks].sort(
    (a, b) =>
      (a.priority || 9) - (b.priority || 9) ||
      (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999") ||
      a.number - b.number,
  );
  renumber(byPriority, (t, k) => {
    t.rank = k;
  });
  for (const p of db.projects) {
    renumber(
      byPriority.filter((t) => t.project_id === p.id),
      (t, k) => {
        t.project_rank = k;
        rankedIn.set(t.id, p.id);
      },
    );
  }
  renumber(db.projects, (p, k) => {
    p.rank = k;
  });
}

/** New items, new projects, and items that changed project go last in their orders. */
function fillRanks() {
  const last = (keys: (string | null)[]) => keys.filter(Boolean).sort().pop() ?? key(0);
  const next = (k: string) => key(Number(k) + 10);
  for (const t of db.tasks) {
    if (!t.rank) t.rank = next(last(db.tasks.map((x) => x.rank)));
    if (rankedIn.get(t.id) !== t.project_id || (t.project_id && !t.project_rank)) {
      const mates = db.tasks.filter((x) => x.project_id === t.project_id && x.id !== t.id);
      t.project_rank = t.project_id ? next(last(mates.map((x) => x.project_rank))) : null;
      rankedIn.set(t.id, t.project_id);
    }
  }
  for (const p of db.projects) if (!p.rank) p.rank = next(last(db.projects.map((x) => x.rank)));
}

/** Move `item` within `scope` (sorted by `get`) as `to` says, then renumber the scope. */
function move<T extends { id: string }>(
  scope: T[],
  item: T,
  to: Record<string, unknown>,
  get: (x: T) => string,
  set: (x: T, k: string) => void,
) {
  const sorted = [...scope].sort((a, b) => get(a).localeCompare(get(b)));
  const rest = sorted.filter((x) => x.id !== item.id);
  const anchor = rest.findIndex((x) => x.id === (to.before ?? to.after));
  const at = to.place === "top" ? 0 : anchor < 0 ? rest.length : to.after ? anchor + 1 : anchor;
  if (to.before || to.after || to.place) rest.splice(at, 0, item);
  else return;
  renumber(rest, set);
}

function projectsWithProgress(): Project[] {
  return db.projects.map((p) => {
    const own = db.tasks.filter((t) => t.project_id === p.id && !t.recurrence && !t.parent_id);
    const counted = own.filter((t) => t.status !== "canceled");
    return {
      ...p,
      progress_total: counted.length,
      progress_done: counted.filter((t) => t.status === "done").length,
      open_count: own.filter((t) => !closed(t.status)).length,
    };
  });
}

function withCounts(t: Task): Task {
  const subs = db.tasks.filter((s) => s.parent_id === t.id);
  const lapses = t.habit && t.recurrence;
  return {
    ...t,
    subtask_count: subs.length,
    open_subtask_count: subs.filter((s) => !closed(s.status)).length,
    comment_count: db.comments.filter((c) => c.task_id === t.id).length,
    streak: lapses ? (t.streak ?? { current: 0, best: 0 }) : null,
  };
}

const ORDER: Record<string, (t: Task) => string | number> = {
  due: (t) => `${t.due_date ?? "9999"}${t.due_time ?? ""}`,
  priority: (t) => (t.priority === 0 ? 9 : t.priority),
  created: (t) => t.created_at,
  updated: (t) => t.updated_at,
  rank: (t) => t.rank,
  project_rank: (t) => t.project_rank ?? "~",
};

function listTasks(q: URLSearchParams): Task[] {
  const str = (k: string) => q.get(k) ?? undefined;
  const statuses = q.getAll("status");
  const priorities = q.getAll("priority").map(Number);
  const parent = str("parent_id");
  const flag = (k: string) => (q.has(k) ? q.get(k) === "true" : undefined);
  let list = db.tasks.filter((t) => {
    const triage = flag("needs_triage");
    if (triage !== undefined && t.needs_triage !== triage) return false;
    const habit = flag("habit");
    if (habit !== undefined && t.habit !== habit) return false;
    const appointment = flag("appointment");
    if (appointment !== undefined && t.appointment !== appointment) return false;
    if (str("project_id") !== undefined && t.project_id !== str("project_id")) return false;
    if (str("area_id") !== undefined) {
      const area = t.project_id
        ? db.projects.find((p) => p.id === t.project_id)?.area_id
        : t.area_id;
      if (area !== str("area_id")) return false;
    }
    if (q.get("inbox") === "true" && (t.project_id || t.area_id || t.parent_id)) return false;
    if (q.get("top_level") === "true" && t.parent_id) return false;
    if (parent && t.parent_id !== parent) return false;
    const since = q.get("closed_after");
    if (statuses.length) {
      if (!statuses.includes(t.status)) return false;
    } else if (q.get("include_closed") !== "true" && closed(t.status)) {
      if (!since || !t.completed_at || t.completed_at < since) return false;
    }
    if (priorities.length && !priorities.includes(t.priority)) return false;
    if (str("label_id") !== undefined && !t.label_ids.includes(str("label_id") as string))
      return false;
    const before = q.get("due_before");
    const after = q.get("due_after");
    if (before && (!t.due_date || t.due_date > before)) return false;
    if (after && (!t.due_date || t.due_date < after)) return false;
    if (q.get("has_due") === "true" && !t.due_date) return false;
    if (q.get("has_due") === "false" && t.due_date) return false;
    if (q.get("recurring") === "true" && !t.recurrence) return false;
    const who = q.get("assignee");
    if (who === "unassigned" && t.assignee) return false;
    if (who && who !== "unassigned" && `${t.assignee?.kind}:${t.assignee?.id}` !== who) {
      return false;
    }
    const text = q.get("q")?.toLowerCase();
    if (text && !t.title.toLowerCase().includes(text)) return false;
    return true;
  });
  const key = ORDER[q.get("sort") ?? "due"] ?? ORDER.due;
  list = [...list].sort((a, b) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a.number - b.number,
  );
  if (q.get("order") === "desc") list.reverse();
  const limit = Number(q.get("limit") ?? 0);
  return (limit ? list.slice(0, limit) : list).map(withCounts);
}

/** Days between runs, for ghost rows on Upcoming; null when there are none to draw. */
function step(r: Recurrence): number | null {
  if (r.mode === "after_completion") return null;
  if (r.rrule.startsWith("FREQ=DAILY")) return Number(/INTERVAL=(\d+)/.exec(r.rrule)?.[1] ?? 1);
  if (r.rrule.startsWith("FREQ=WEEKLY")) return 7;
  return null;
}

function agenda(start = today, end = addDays(start, 13)): Agenda {
  const top = db.tasks.filter((t) => !t.parent_id).map(withCounts);
  const days = [];
  for (let date = start; date <= end; date = addDays(date, 1)) {
    const ghosts = top
      .filter((t) => t.recurrence && t.due_date && date > t.due_date && !closed(t.status))
      .filter((t) => {
        const s = step(t.recurrence as Recurrence);
        return s !== null && diffDays(date, t.due_date as string) % s === 0;
      })
      .map((t) => ({ task_id: t.id, date }));
    const finishedOn = (t: Task) => {
      if (!t.completed_at || t.status !== "done") return null;
      const at = new Date(t.completed_at);
      const local = new Date(at.getTime() - at.getTimezoneOffset() * 60_000);
      return local.toISOString().slice(0, 10);
    };
    days.push({
      date,
      // As on the server: open items only; finished ones are under done.
      tasks: top.filter((t) => t.due_date === date && !closed(t.status)),
      ghosts,
      done: top
        .filter((t) => finishedOn(t) === date)
        .map((t) => ({ task: t, completed_at: t.completed_at as string, due: t.due_date })),
    });
  }
  const overdue =
    start === today ? top.filter((t) => t.due_date && t.due_date < today && !closed(t.status)) : [];
  return { today, overdue, days };
}

// --- quick-add parsing (a small subset of the server's grammar) ---------------------

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const SIGIL = /(?<!\S)(?:#([\w-]+)|@([\w-]+)|\/([\w-]+)|(p[1-4]))(?=[.,;:!?)]*(?:\s|$))/gi;
const WORD =
  /(?<!\S)(every (?:day|week|mon|tue|wed|thu|fri|sat|sun)|today|tomorrow|tmr|mon|tue|wed|thu|fri|sat|sun|\d{1,2}(?::\d{2})?(?:am|pm))(?!\S)/gi;
// "by fri": a deadline, read before the dates so "fri" is not also the due date.
const BY = /(?<!\S)by (today|tomorrow|mon|tue|wed|thu|fri|sat|sun)(?!\S)/gi;
const STATUS: Record<string, TaskStatus> = {
  backlog: "backlog",
  todo: "todo",
  doing: "in_progress",
  done: "done",
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function parse(text: string): ParseResult {
  const out: ParseResult = {
    title: "",
    due_date: null,
    due_time: null,
    recurrence: null,
    area_id: null,
    project_id: null,
    unknown_project: null,
    label_ids: [],
    unknown_labels: [],
    priority: null,
    status: null,
    appointment: false,
    deadline: null,
    tokens: [],
  };
  const token = (m: RegExpExecArray, kind: string, unresolved = false): Token => ({
    kind,
    start: m.index,
    end: m.index + m[0].length,
    text: m[0],
    unresolved,
  });
  for (const m of text.matchAll(SIGIL)) {
    const [, proj, label, status, pri] = m;
    if (proj) {
      const p = db.projects.find((x) => slug(x.name).startsWith(slug(proj)));
      const a = p ? undefined : db.areas.find((x) => slug(x.name).startsWith(slug(proj)));
      if (p) out.project_id = p.id;
      else if (a) out.area_id = a.id;
      else out.unknown_project = proj;
      out.tokens.push(token(m, "project"));
    } else if (label) {
      const l = db.labels.find((x) => slug(x.name) === slug(label));
      if (l) out.label_ids.push(l.id);
      else out.unknown_labels.push(label);
      out.tokens.push(token(m, "label"));
    } else if (status && /^appt$|^appointment$/i.test(status)) {
      out.appointment = true;
      out.tokens.push(token(m, "appointment"));
    } else if (status) {
      const s = STATUS[status.toLowerCase()];
      if (s) out.status = s;
      out.tokens.push(token(m, "status", !s));
    } else if (pri) {
      out.priority = Number(pri[1]) === 4 ? 0 : Number(pri[1]);
      out.tokens.push(token(m, "priority"));
    }
  }
  const day = (w: string) => {
    const dow = WEEKDAYS.indexOf(w);
    const date = w === "today" ? today : dow >= 0 ? nextWeekday(dow) : d(1);
    return dow >= 0 && date === today ? d(7) : date;
  };
  for (const m of text.matchAll(BY)) {
    out.deadline = day(m[1].toLowerCase());
    out.tokens.push(token(m, "deadline"));
  }
  const taken = out.tokens.filter((t) => t.kind === "deadline");
  for (const m of text.matchAll(WORD)) {
    if (taken.some((t) => m.index >= t.start && m.index < t.end)) continue;
    const w = m[0].toLowerCase();
    if (w.startsWith("every")) {
      const unit = w.slice(6);
      const dow = WEEKDAYS.indexOf(unit);
      out.recurrence = rec(
        dow >= 0
          ? `FREQ=WEEKLY;BYDAY=${unit.slice(0, 2).toUpperCase()}`
          : `FREQ=${unit === "day" ? "DAILY" : "WEEKLY"}`,
        w,
      );
      out.due_date = dow >= 0 ? nextWeekday(dow) : today;
      out.tokens.push(token(m, "recurrence"));
    } else if (/\d/.test(w)) {
      const [, h, min = "00", ampm] = /(\d{1,2})(?::(\d{2}))?(am|pm)/.exec(w) ?? [];
      const hour = (Number(h) % 12) + (ampm === "pm" ? 12 : 0);
      out.due_time = `${String(hour).padStart(2, "0")}:${min}:00`;
      out.due_date ??= today;
      out.tokens.push(token(m, "date"));
    } else {
      out.due_date = day(w);
      out.tokens.push(token(m, "date"));
    }
  }
  let title = text;
  for (const t of [...out.tokens].sort((a, b) => b.start - a.start)) {
    title = title.slice(0, t.start) + title.slice(t.end);
  }
  out.title = title.replace(/\s+/g, " ").trim();
  return out;
}

// --- request routing ------------------------------------------------------------------

class Reply {
  constructor(
    readonly status: number,
    readonly body?: unknown,
  ) {}
}

function findTask(ref: string): Task {
  const t = db.tasks.find((x) => x.id === ref || x.key === ref);
  if (!t) throw new Reply(404, { detail: "Task not found" });
  return t;
}

/** An assignee as the server returns it, with its current name. */
function assigneeOut(ref: unknown): Task["assignee"] {
  if (!ref || typeof ref !== "object") return null;
  const { kind, id } = ref as { kind: "user" | "agent"; id: string };
  if (kind === "user") return { kind, id, name: "Matt" };
  const agent = db.mcpAgents.find((a) => a.id === id);
  if (!agent) throw new Reply(422, { detail: `Unknown agent ${id}` });
  return { kind, id, name: agent.name };
}

function save(t: Task, patch: Partial<Task>): Task {
  Object.assign(t, patch, { updated_at: new Date().toISOString() });
  return withCounts(t);
}

function create(fields: Partial<Task> & { title: string }): Task {
  const t = task(++db.seq, fields.title, { created_at: new Date().toISOString(), ...fields });
  if (t.project_id) t.area_id = null;
  if (t.appointment && t.due_time && !t.duration_minutes) t.duration_minutes = 60;
  // As on the server: Triage is the one intake for anything new without a home.
  t.needs_triage = !t.project_id && !t.area_id && !t.parent_id;
  if (t.parent_id) t.parent_key = db.tasks.find((x) => x.id === t.parent_id)?.key ?? null;
  db.tasks.push(t);
  const now = new Date().toISOString();
  const log = (task_id: string, kind: string, data: Record<string, unknown> = {}) =>
    db.activity.push({ id: oid(++db.seq), task_id, kind, data, created_at: now });
  log(t.id, "created");
  return withCounts(t);
}

// --- other calendars: a Fastmail account with events near today ----------------------------

const FM = uuid(12, 1);
const FM_PERSONAL = "https://caldav.fastmail.com/dav/calendars/user/matt@fastmail.com/personal/";
const FM_WORK = "https://caldav.fastmail.com/dav/calendars/user/matt@fastmail.com/work/";
const FM_SLATE = "https://caldav.fastmail.com/dav/calendars/user/matt@fastmail.com/slate/";
let calendarAccounts: CalendarAccount[] = [];
let externalEvents: ExternalEvent[] = [];

function demoCalendars() {
  calendarAccounts = [
    {
      id: FM,
      provider: "caldav",
      name: "Fastmail",
      base_url: "https://caldav.fastmail.com/dav/",
      username: "matt@fastmail.com",
      hint: "x7Qe",
      calendars: [
        { url: FM_PERSONAL, name: "Personal", color: "#3a7bd5", show: true },
        { url: FM_WORK, name: "Work", color: "#8e44ad", show: true },
        { url: FM_SLATE, name: "Slate", color: "#c0392b", show: true },
      ],
      write_calendar_url: FM_SLATE,
    },
  ];
  const ev = (
    account: string,
    cal: string,
    name: string,
    uid: string,
    title: string,
    date: string,
    start: string | null,
    minutes: number,
    repeating = false,
  ): ExternalEvent => ({
    account_id: account,
    calendar_url: cal,
    calendar_name: name,
    color: calendarAccounts.flatMap((a) => a.calendars).find((c) => c.url === cal)?.color as string,
    href: `${cal}${uid}.ics`,
    etag: `"${uid}"`,
    uid,
    title,
    date,
    start,
    minutes,
    all_day: start === null,
    repeating,
  });
  externalEvents = [
    ev(FM, FM_PERSONAL, "Personal", "dentist", "Dentist", d(0), "08:30:00", 45),
    ev(FM, FM_WORK, "Work", "review", "Design review", d(0), "13:00:00", 60),
    ev(FM, FM_PERSONAL, "Personal", "dinner", "Dinner with Sam", d(1), "19:00:00", 120),
    ev(FM, FM_PERSONAL, "Personal", "trip", "Trip to Boston", d(3), null, 1440),
    ev(FM, FM_PERSONAL, "Personal", "trip", "Trip to Boston", d(4), null, 1440),
    ev(FM, FM_PERSONAL, "Personal", "gym", "Climbing gym", d(2), "18:00:00", 90),
    ...[1, 2, 3, 4, 5, 6]
      .map((n) => d(n))
      .filter((date) => weekday(date) >= 1 && weekday(date) <= 5)
      .map((date) =>
        ev(FM, FM_WORK, "Work", "standup", "Team standup", date, "09:00:00", 15, true),
      ),
  ];
}

function calendarRoute(
  method: string,
  parts: string[],
  q: URLSearchParams,
  body: Record<string, unknown>,
) {
  const [, what, id, action] = parts;
  const shown = (e: ExternalEvent) =>
    calendarAccounts
      .find((a) => a.id === e.account_id)
      ?.calendars.find((c) => c.url === e.calendar_url)?.show !== false;
  if (what === "accounts" && method === "GET") {
    return {
      available: true,
      fastmail_url: "https://caldav.fastmail.com/dav/",
      accounts: calendarAccounts,
    };
  }
  if (what === "accounts" && method === "PATCH" && id) {
    const a = calendarAccounts.find((x) => x.id === id) as CalendarAccount;
    const shownBody = body.shown as Record<string, boolean> | undefined;
    if (shownBody)
      a.calendars = a.calendars.map((c) => ({ ...c, show: shownBody[c.url] ?? c.show }));
    if (body.sync === false) a.write_calendar_url = null;
    if (body.sync === true) {
      for (const other of calendarAccounts) other.write_calendar_url = null;
      if (!a.calendars.some((c) => c.name === "Slate"))
        a.calendars.push({ url: `${a.base_url}slate/`, name: "Slate", color: null, show: true });
      a.write_calendar_url = a.calendars.find((c) => c.name === "Slate")?.url ?? null;
    }
    return a;
  }
  if (what === "accounts" && method === "DELETE" && id) {
    calendarAccounts = calendarAccounts.filter((a) => a.id !== id);
    externalEvents = externalEvents.filter((e) => e.account_id !== id);
    return undefined;
  }
  if (what === "accounts" && action === "refresh") return calendarAccounts.find((a) => a.id === id);
  if ((what === "check" || what === "sync") && method === "POST") {
    const synced = calendarAccounts.find((a) => a.write_calendar_url);
    return {
      syncing: Boolean(synced),
      changed: what === "sync",
      last_synced: synced ? new Date(Date.now() - 2 * 60_000).toISOString() : null,
    };
  }
  if (what === "events" && method === "GET") {
    const start = q.get("start") ?? today;
    const end = q.get("end") ?? today;
    return {
      events: externalEvents.filter((e) => e.date >= start && e.date <= end && shown(e)),
      errors: [],
    };
  }
  if (what === "events" && method === "POST" && id === "delete") {
    externalEvents = externalEvents.filter((e) => e.href !== body.href);
    return undefined;
  }
  if (what === "events" && method === "POST") {
    const cal = calendarAccounts
      .flatMap((a) => a.calendars.map((c) => ({ a, c })))
      .find((x) => x.c.url === body.calendar_url);
    const minutes = Number(body.minutes);
    const fields = {
      title: String(body.title),
      date: String(body.date),
      start: body.start ? `${String(body.start).slice(0, 5)}:00` : null,
      minutes,
      all_day: !body.start,
    };
    if (body.href) {
      externalEvents = externalEvents.map((e) => (e.href === body.href ? { ...e, ...fields } : e));
    } else if (cal) {
      const uid = `new-${externalEvents.length}`;
      externalEvents.push({
        account_id: cal.a.id,
        calendar_url: cal.c.url,
        calendar_name: cal.c.name,
        color: cal.c.color,
        href: `${cal.c.url}${uid}.ics`,
        etag: `"${uid}"`,
        uid,
        repeating: false,
        ...fields,
      });
    }
    return undefined;
  }
  return undefined;
}

const titleOf = (text: string) => {
  const words = text.split(/\s+/).filter(Boolean).join(" ");
  return words.length <= 60 ? words || "New conversation" : `${words.slice(0, 59).trimEnd()}…`;
};

/** Every conversation, the open one first when it has messages, newest first. */
function allChats(): Db["chats"] {
  const open = db.conversation.length
    ? [
        {
          id: cid(1),
          title: titleOf(db.conversation[0].content),
          created_at: ago(1.1),
          last_message_at: ago(1),
          message_count: db.conversation.length,
          archived: false,
          messages: db.conversation,
        },
      ]
    : [];
  return [...open, ...db.chats].sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));
}

function conversationsRoute(method: string, id: string | undefined, body: Record<string, unknown>) {
  const summary = ({ messages: _, ...c }: Db["chats"][number]) => c;
  if (!id) {
    const shown = allChats().filter((c) => !c.archived);
    const newest = shown[0];
    const fresh = newest && Date.now() - new Date(newest.last_message_at).getTime() < 2 * 3_600_000;
    return { conversations: shown.map(summary), resume: fresh ? newest.id : null };
  }
  const chat = allChats().find((c) => c.id === id);
  if (!chat) throw new Reply(404, { detail: "Conversation not found" });
  if (method === "PATCH") {
    if (id === cid(1) && body.archived) db.conversation = [];
    const stored = db.chats.find((c) => c.id === id);
    if (stored) Object.assign(stored, body);
    return { ...summary(chat), ...body };
  }
  return { id: chat.id, title: chat.title, archived: chat.archived, messages: chat.messages };
}

function route(method: string, path: string, q: URLSearchParams, body: Record<string, unknown>) {
  const parts = path.split("/").filter(Boolean).slice(1); // drop "api"
  if (parts[0] === "calendar") return calendarRoute(method, parts, q, body);
  const [head, ref, sub] = parts;
  fillRanks();
  if (head === "agent" && ref === "conversations") return conversationsRoute(method, sub, body);
  // /api/agent/* paths are fixed names, not ids.
  const id = head === "agent" ? `/${ref}` : ref ? "/:ref" : "";
  const at = `${method} ${head}${id}${sub ? `/${sub}` : ""}`;
  switch (at) {
    case "GET me":
      return {
        id: ME,
        workspace_id: "ws",
        name: "Matt",
        email: "matt@example.com",
        via: "dev",
        owner: true,
      };
    case "GET access-requests":
      return accessRequests;
    case "POST access-requests":
      return null;
    case "POST access-requests/:ref/dismiss":
      accessRequests = accessRequests.filter((r) => r.id !== ref);
      return null;
    case "GET settings":
      return workspaceSettings;
    case "PATCH settings":
      Object.assign(workspaceSettings, body);
      return workspaceSettings;
    case "GET areas":
      return db.areas;
    case "GET labels":
      return db.labels;
    case "POST labels": {
      const label = { id: lid(++db.seq), name: String(body.name), color: "#64748b" };
      db.labels.push(label);
      return label;
    }
    case "POST areas": {
      const area = {
        id: aid(++db.seq + 100),
        name: String(body.name),
        description: String(body.description ?? ""),
        color: String(body.color ?? "#6b7280"),
        position: db.areas.length,
        archived_at: null,
      };
      db.areas.push(area);
      return area;
    }
    case "PATCH areas/:ref": {
      const area = db.areas.find((a) => a.id === ref);
      if (area) Object.assign(area, body);
      return area;
    }
    case "PATCH projects/:ref": {
      const p = db.projects.find((x) => x.id === ref);
      if (p) Object.assign(p, body);
      return projectsWithProgress().find((x) => x.id === ref);
    }
    case "POST projects": {
      const made: Project = {
        ...project(++db.seq + 100, String(body.name), 0, {
          target_date: (body.target_date as string | null) ?? null,
        }),
        area_id: (body.area_id as string | null) ?? null,
      };
      db.projects.push(made);
      return made;
    }
    case "GET projects":
      return projectsWithProgress().sort((a, b) => a.rank.localeCompare(b.rank));
    case "POST projects/:ref/rank": {
      const p = db.projects.find((x) => x.id === ref);
      if (!p) return new Reply(404, { detail: "project not found" });
      if (body.status) p.status = body.status as Project["status"];
      move(
        db.projects,
        p,
        body,
        (x) => x.rank,
        (x, k) => {
          x.rank = k;
        },
      );
      return projectsWithProgress().find((x) => x.id === ref);
    }
    case "GET projects/:ref":
      return projectsWithProgress().find((p) => p.id === ref);
    case "POST projects/:ref/archive":
    case "POST projects/:ref/unarchive":
    case "POST areas/:ref/archive":
    case "POST areas/:ref/unarchive": {
      // The server also hides their items from lists; the mock only marks the record.
      const rows: { id: string; archived_at: string | null }[] =
        head === "areas" ? db.areas : db.projects;
      const found = rows.find((x) => x.id === ref);
      if (!found) return new Reply(404, { detail: `${head} not found` });
      found.archived_at =
        sub === "archive" ? (found.archived_at ?? new Date().toISOString()) : null;
      return head === "areas" ? found : projectsWithProgress().find((x) => x.id === ref);
    }
    case "GET agenda":
      return agenda(q.get("start") ?? undefined, q.get("end") ?? undefined);
    case "POST parse":
      return parse(String(body.text ?? ""));
    case "GET tasks":
      return listTasks(q);
    case "POST tasks":
      return create({ ...(body as unknown as Task), assignee: assigneeOut(body.assignee) });
    case "POST tasks/:ref": {
      // POST /api/tasks/quick-add
      const again = db.tasks.find((t) => t.id === body.id);
      if (again) return withCounts(again); // sent twice, saved once
      const p = parse(String(body.text ?? ""));
      if (body.create_missing && p.unknown_project) {
        const proj = project(++db.seq, p.unknown_project, 0, { area_id: null });
        db.projects.push(proj);
        p.project_id = proj.id;
      }
      for (const name of body.create_missing ? p.unknown_labels : []) {
        const label = { id: lid(++db.seq), name, color: "#64748b" };
        db.labels.push(label);
        p.label_ids.push(label.id);
      }
      return create({
        ...(body.id ? { id: String(body.id) } : {}),
        title: p.title,
        due_date: p.due_date ?? (body.due_today && !p.recurrence ? today : null),
        due_time: p.due_time,
        deadline: p.deadline ?? null,
        recurrence: p.recurrence,
        priority: (p.priority ?? 0) as Task["priority"],
        status: p.status ?? "todo",
        appointment: Boolean(p.appointment),
        label_ids: p.label_ids,
        project_id: p.project_id ?? (body.project_id as string | null),
        area_id: p.area_id ?? (body.area_id as string | null),
        parent_id: body.parent_id as string | null,
      });
    }
    case "GET tasks/:ref":
      return withCounts(findTask(ref));
    case "PATCH tasks/:ref": {
      const t = findTask(ref);
      const { clear_recurrence, due_string: _, ...rest } = body;
      const patch: Partial<Task> = {
        ...(rest as Partial<Task>),
        ...(clear_recurrence ? { recurrence: null } : {}),
        ...("assignee" in body ? { assignee: assigneeOut(body.assignee) } : {}),
      };
      // As on the server: an appointment at a time is always a block.
      const next = { ...t, ...patch };
      if (next.appointment && next.due_time && !next.duration_minutes) patch.duration_minutes = 60;
      return save(t, patch);
    }
    case "POST tasks/:ref/rank": {
      const t = findTask(ref);
      const project = body.order === "project";
      if (project && !t.project_id) return new Reply(422, { detail: "This item is in no project" });
      if (body.status && body.status !== t.status) {
        if (body.status === "done" && t.recurrence) {
          return new Reply(422, { detail: "Use complete to finish a run of a repeating task" });
        }
        const done = closed(body.status as TaskStatus);
        save(t, {
          status: body.status as TaskStatus,
          completed_at: done ? new Date().toISOString() : null,
        });
      }
      const scope = project ? db.tasks.filter((x) => x.project_id === t.project_id) : db.tasks;
      const anchor = (body.before ?? body.after) as string | undefined;
      const to: Record<string, unknown> = { ...body, before: undefined, after: undefined };
      if (anchor) to[body.before ? "before" : "after"] = findTask(anchor).id;
      move(
        scope,
        t,
        to,
        (x) => (project ? (x.project_rank ?? "~") : x.rank),
        (x, k) => {
          if (project) x.project_rank = k;
          else x.rank = k;
        },
      );
      return withCounts(t);
    }
    case "DELETE tasks/:ref": {
      const gone = findTask(ref);
      db.tasks = db.tasks.filter((t) => t !== gone);
      db.trash.unshift({ ...gone, deleted_at: new Date().toISOString() });
      return undefined;
    }
    case "GET trash":
      return db.trash;
    case "POST trash/:ref/restore": {
      const back = db.trash.find((t) => t.id === ref || t.key === ref);
      if (!back) throw new Reply(404, { detail: "Task not found" });
      db.trash = db.trash.filter((t) => t !== back);
      back.deleted_at = null;
      db.tasks.push(back);
      return back;
    }
    case "DELETE trash/:ref":
      db.trash = db.trash.filter((t) => t.id !== ref);
      return undefined;
    case "POST tasks/:ref/complete": {
      const t = findTask(ref);
      const s = t.recurrence ? (step(t.recurrence) ?? 30) : null;
      const current = (t.streak?.current ?? 0) + 1;
      const streak = { current, best: Math.max(current, t.streak?.best ?? 0) };
      const done =
        s !== null && t.due_date
          ? save(t, {
              due_date: addDays(t.due_date, s),
              completed_runs: t.completed_runs + 1,
              streak,
            })
          : save(t, { status: "done", completed_at: new Date().toISOString() });
      const open = db.tasks.filter((x) => x.parent_id === t.id && !closed(x.status)).length;
      return { task: done, open_subtasks: open };
    }
    case "POST tasks/:ref/reopen":
      return save(findTask(ref), { status: "todo", completed_at: null });
    case "GET tasks/:ref/comments":
      return db.comments.filter((c) => c.task_id === findTask(ref).id);
    case "POST tasks/:ref/comments": {
      const now = new Date().toISOString();
      const c = {
        id: oid(++db.seq),
        task_id: findTask(ref).id,
        body: String(body.body),
        created_at: now,
        updated_at: now,
      };
      db.comments.push(c);
      return c;
    }
    case "GET tasks/:ref/activity":
      return db.activity.filter((a) => a.task_id === findTask(ref).id);
    case "GET agent/settings":
      return agentSettings;
    case "PATCH agent/settings":
      return Object.assign(agentSettings, body);
    case "GET pending-changes": {
      const status = q.get("status") ?? "pending";
      return db.pending.filter((p) => status === "all" || p.status === status);
    }
    case "POST pending-changes/:ref/apply":
    case "POST pending-changes/:ref/undo":
    case "POST pending-changes/:ref/dismiss": {
      const change = db.pending.find((p) => p.id === ref);
      if (!change) throw new Reply(404, { detail: "Pending change not found" });
      if (sub === "apply" && change.tool === "merge_tasks" && change.duplicate_id) {
        db.tasks = db.tasks.filter((t) => t.id !== change.duplicate_id);
      } else if (sub === "apply" && change.task_id && change.input.ref) {
        const { ref: _r, ...fields } = change.input;
        save(findTask(change.task_id), fields as Partial<Task>);
      } else if (sub === "apply" && change.tool === "save_tasks") {
        // As the server does: save each drafted task and report which items changed.
        const drafts = (change.input.tasks ?? []) as (Partial<Task> & { ref?: string })[];
        const saved = drafts.map(({ ref: r, ...fields }) =>
          r ? save(findTask(r), fields) : create(fields as Partial<Task> & { title: string }),
        );
        change.result = { tasks: saved.map((t) => ({ id: t.id, key: t.key })) };
      }
      Object.assign(change, {
        status: sub === "apply" ? "applied" : sub === "undo" ? "undone" : "dismissed",
        undoable: false,
        resolved_at: new Date().toISOString(),
      });
      return change;
    }
    case "GET agents":
      return db.agents;
    case "PATCH agents/:ref": {
      const a = db.agents.find((x) => x.key === ref);
      if (!a) throw new Reply(404, { detail: "agent not found" });
      return Object.assign(a, body);
    }
    case "POST agents/:ref/run":
      return { proposed: 0, applied: 0 };
    case "GET model-key":
      return modelKey;
    case "PUT model-key": {
      if (!modelKey.available) {
        throw new Reply(503, {
          detail: { code: "model_keys_unconfigured", message: "AI keys aren't available here." },
        });
      }
      const key = String(body.key ?? "");
      if (key.length < 8 || key.includes("bad")) {
        throw new Reply(422, {
          detail: { code: "model_key_rejected", message: "The provider rejected this key." },
        });
      }
      const compatible = body.provider === "openai_compatible";
      setModelKey({
        available: true,
        provider: compatible ? "openai_compatible" : "openrouter",
        base_url: compatible ? String(body.base_url) : null,
        model: (body.model as string) || (compatible ? null : SAVED_KEY.model),
        transcribe_model:
          (body.transcribe_model as string) || (compatible ? null : SAVED_KEY.transcribe_model),
        hint: key.slice(-4),
      });
      return modelKey;
    }
    case "DELETE model-key":
      setModelKey({ ...NO_KEY, available: modelKey.available });
      return modelKey;
    case "POST agent/transcribe":
      if (!modelKey.provider) throw keyRequired();
      return { text: "Pick up the tile samples Saturday and call the plumber about the faucet" };
    case "GET mcp-agents":
      return db.mcpAgents.map((a) => ({
        ...a,
        open_assigned_count: db.tasks.filter(
          (t) => t.assignee?.kind === "agent" && t.assignee.id === a.id && !closed(t.status),
        ).length,
      }));
    case "PATCH mcp-agents/:ref": {
      const a = db.mcpAgents.find((x) => x.id === ref);
      if (!a) throw new Reply(404, { detail: "agent not found" });
      if (body.name !== undefined) a.name = String(body.name);
      if (body.mode !== undefined) a.mode = body.mode as McpAgent["mode"];
      for (const t of db.tasks) if (t.assignee?.id === a.id) t.assignee.name = a.name;
      return a;
    }
    case "PATCH api-keys/:ref": {
      const k = db.apiKeys.find((x) => x.id === ref);
      for (const c of db.mcpAgents.flatMap((a) => a.connections)) {
        if (c.id === ref) c.name = String(body.name);
      }
      if (k) k.name = String(body.name);
      return k ?? { id: ref, name: body.name };
    }
    case "GET oauth/:ref":
      return {
        id: "req-1",
        client_name: "Claude Code",
        client_id: "https://claude.ai/oauth/claude-code-client-metadata",
        client_host: "claude.ai",
        redirect_host: "localhost:53682",
        loopback_only: true,
        account_name: "Matt",
        account_email: "matt@example.com",
        expires_at: new Date(Date.now() + 9 * 60_000).toISOString(),
        agents: db.mcpAgents.map((a) => ({ id: a.id, name: a.name })),
        suggested_agent_id: db.mcpAgents.some((a) => a.id === mid(1)) ? mid(1) : null,
      };
    case "POST oauth/:ref":
      return { redirect_to: "#connected" };
    case "GET api-keys":
      return db.apiKeys;
    case "POST api-keys": {
      const key = {
        id: uuid(6, ++db.seq),
        name: String(body.name),
        kind: (body.kind as ApiKey["kind"]) ?? "rest",
        created_at: new Date().toISOString(),
        last_used_at: null,
        revoked_at: null,
      };
      db.apiKeys.push(key);
      return { ...key, secret: "slate_demo_0123456789abcdef" };
    }
    case "DELETE api-keys/:ref":
      db.apiKeys = db.apiKeys.filter((k) => k.id !== ref);
      return undefined;
    default:
      throw new Reply(404, { detail: `No mock for ${method} ${path}` });
  }
}

function json(status: number, body?: unknown): Response {
  if (body === undefined) return new Response(null, { status: status === 200 ? 204 : status });
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Answer /api requests from the in-memory data and pass everything else through. */
export function installMockApi() {
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (!url.pathname.startsWith("/api/")) return real(input, init);
    const method = (init?.method ?? "GET").toUpperCase();
    if (scenario === "error") return json(503, { detail: "Service unavailable" });
    if (scenario === "loading" && url.pathname !== "/api/me") return new Promise(() => {});
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (method === "POST" && url.pathname === "/api/agent/messages") {
      if (!modelKey.provider) return json(409, keyRequired().body);
      const form = init?.body instanceof FormData ? init.body : null;
      return agentStream(
        String(form?.get("content") ?? ""),
        String(form?.get("conversation_id") ?? cid(1)),
      );
    }
    // A short delay, like a fast network, so loading states flash as they do in the app.
    await new Promise((r) => setTimeout(r, 60));
    try {
      return json(200, clone(route(method, url.pathname, url.searchParams, body)));
    } catch (err) {
      if (err instanceof Reply) return json(err.status, err.body);
      throw err;
    }
  };
}

// --- background agents -------------------------------------------------------------

export const AGENTS: BackgroundAgent[] = [
  {
    key: "duplicates",
    name: "Duplicate detection",
    does: "Checks each new item against the ones you already have.",
    runs: "When an item is added",
    enabled: true,
    mode: "ask_first",
    trigger: "save",
    hour: 8,
    uses_model: false,
    last_run_at: ago(0.4),
  },
  {
    key: "triage",
    name: "Triage",
    does: "Suggests how to shape each new item in Triage: a clearer title, a project or area, labels, and a date, and turns a brain dump into a summary with its points grouped, by your How I work and your area and project descriptions. Accepting a suggestion marks the item triaged.",
    runs: "After you add items to Triage",
    enabled: true,
    mode: "apply_small",
    trigger: "save",
    hour: 8,
    uses_model: true,
    instructions: "",
    last_run_at: ago(1),
  },
  {
    key: "gardener",
    name: "Gardener",
    does: "Checks items you add or change against your How I work and your area and project descriptions, and fixes titles, homes, and labels that break them. After you change How I work or a description, it checks every item, a few at a time.",
    runs: "A couple of minutes after you add or change items",
    enabled: true,
    mode: "apply_small",
    trigger: "save",
    hour: 8,
    uses_model: true,
    instructions: "Renovation tasks start with the room, then a verb.",
    last_run_at: ago(0.2),
  },
  {
    key: "plan",
    name: "Morning plan",
    does: "Each morning, gives what is due today and overdue a time in your free time, and moves what does not fit to a later day.",
    runs: "Daily at 7 AM",
    enabled: true,
    mode: "ask_first",
    trigger: "schedule",
    hour: 7,
    uses_model: true,
    schedule_only: true,
    instructions:
      "Errands on the way home from work. Nothing after 9pm. Low priority can move to Saturday.",
    last_run_at: ago(0.5),
  },
];

export const howIWork = `## Where things go

- Anything about the house goes to **Home**. Errands get the \`errand\` label.
- Work items go to the active Work project when one fits, otherwise the Work area.
- Half-formed ideas wait in **Triage** until they are a clear task.

## Labels

- \`calls\`: needs a phone call. I batch these on weekday afternoons.
- \`quick\`: under ten minutes.
- \`deep-work\`: needs an hour of quiet. Never on a Monday.

## Dates and priority

- Only give something a due date when there is a real deadline.
- Urgent means today. High means this week. Leave the rest alone.

## Titles

- Start with a verb: "Call the dentist", not "Dentist".`;

/** Story setup for the parts of the workspace that live in the mock data. */
export function tuneMockApi(opts: {
  conversation?: boolean;
  quiet?: boolean;
  /** saved (default): an OpenRouter key. none: no key yet. unavailable: the server cannot store keys. */
  modelKey?: "saved" | "none" | "unavailable";
  /** Other calendars connected (default) or none. */
  calendars?: boolean;
  /** Items finished today and the past few days (default), or none. */
  done?: boolean;
}) {
  if (opts.done !== false) {
    const at = (days: number, hour: number) => {
      const t = new Date(`${d(days)}T00:00:00`);
      t.setHours(hour);
      return t.toISOString();
    };
    const fin = (id: number, title: string, day: number, extra: Partial<Task>, hour: number) =>
      task(id, title, { due_date: d(day), status: "done", completed_at: at(day, hour), ...extra });
    db.tasks.push(
      fin(
        91,
        "Morning pages",
        0,
        { due_time: "07:30:00", duration_minutes: 30, project_id: pid(2) },
        8,
      ),
      fin(92, "Email the landlord about the lease", 0, { duration_minutes: 10 }, 9),
      fin(93, "Pick up the dry cleaning", 0, {}, 10),
      fin(94, "Run 5k", -1, { due_time: "07:00:00", duration_minutes: 45, project_id: pid(2) }, 8),
      fin(
        95,
        "Draft the Q1 goals",
        -1,
        { due_time: "14:00:00", duration_minutes: 90, project_id: pid(3) },
        16,
      ),
      fin(96, "Pay rent", -1, { duration_minutes: 5 }, 12),
      fin(97, "Order tile grout", -2, { project_id: pid(1) }, 11),
      fin(
        98,
        "Prep the offsite deck",
        -2,
        { due_time: "10:00:00", duration_minutes: 120, project_id: pid(3) },
        12,
      ),
    );
  }
  if (opts.calendars === false) {
    calendarAccounts = [];
    externalEvents = [];
  }
  if (opts.modelKey === "none") setModelKey(NO_KEY);
  if (opts.modelKey === "unavailable") setModelKey({ ...NO_KEY, available: false });
  if (opts.conversation === false) db.conversation = [];
  if (opts.quiet) db.pending = db.pending.filter((p) => p.origin === "agent" || p.origin === "mcp");
}

/** A canned agent reply as server-sent events, so the home screen streams in stories. */
function agentStream(content: string, conversationId: string): Response {
  // A conversation exists once its first message is sent, titled from its words.
  if (!allChats().some((c) => c.id === conversationId)) {
    const now = new Date().toISOString();
    db.chats.push({
      id: conversationId,
      title: titleOf(content),
      created_at: now,
      last_message_at: now,
      message_count: 2,
      archived: false,
      messages: [],
    });
  }
  const words =
    `This is Storybook, so no model read “${content.slice(0, 40)}”. In the app the reply streams here, and you can keep editing by hand while it does.`.split(
      " ",
    );
  const enc = new TextEncoder();
  const frame = (event: string, data: unknown) =>
    enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const body = new ReadableStream({
    async start(c) {
      c.enqueue(frame("tool", { name: "get_overview", status: "started" }));
      await new Promise((r) => setTimeout(r, 200));
      c.enqueue(frame("tool", { name: "get_overview", status: "done" }));
      for (let i = 0; i < words.length; i += 2) {
        await new Promise((r) => setTimeout(r, 60));
        c.enqueue(frame("delta", { text: `${words.slice(i, i + 2).join(" ")} ` }));
      }
      c.enqueue(
        frame("done", {
          message_id: "m",
          pending_change_ids: [],
          conversation_id: conversationId,
        }),
      );
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

resetMockApi("demo");
