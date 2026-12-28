import type { Activity, TaskStatus } from "./api";
import { formatDuration, formatShort, formatTime } from "./dates";
import type { Lookups } from "./queries";

const STATUS: Record<string, string> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In progress",
  done: "Done",
  canceled: "Canceled",
};
const PRIORITY = ["no priority", "Urgent", "High", "Medium", "Low"];

const str = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));

export function describeValue(field: string, v: unknown, lookups: Lookups): string | null {
  if (field === "recurrence" && v && typeof v === "object" && "text" in v) {
    return str((v as { text: unknown }).text) ?? "repeats";
  }
  const s = str(v);
  if (s === null) return null;
  switch (field) {
    case "status":
      return STATUS[s] ?? s;
    case "priority":
      return PRIORITY[Number(s)] ?? s;
    case "project_id":
      return lookups.projects.get(s)?.name ?? `project ${s}`;
    case "area_id":
      return lookups.areas.get(s)?.name ?? `area ${s}`;
    case "parent_id":
      return "another task";
    case "due_date":
    case "deadline":
      return formatShort(s);
    case "due_time":
      return formatTime(s);
    case "duration_minutes":
      return formatDuration(Number(s));
    case "people":
      return Array.isArray(v) ? v.join(", ") || null : s;
    case "label_ids":
      return Array.isArray(v)
        ? v.map((id) => lookups.labels.get(String(id))?.name ?? `#${id}`).join(", ") || null
        : s;
    default:
      return s;
  }
}

export const FIELD: Record<string, string> = {
  title: "the title",
  description: "the description",
  status: "status",
  priority: "priority",
  project_id: "project",
  area_id: "area",
  parent_id: "parent",
  due_date: "due date",
  due_time: "due time",
  deadline: "deadline",
  duration_minutes: "duration",
  recurrence: "repeat",
  label_ids: "labels",
  location: "the place",
  people: "who it is with",
  kind: "type", // item types, before they became attributes
};

/**
 * One line describing an activity entry, such as "Moved from Todo to In progress".
 * `assignee` names an assignee ref ("agent:<id>" or "user:<id>").
 */
export function describeActivity(
  a: Activity,
  lookups: Lookups,
  assignee: (ref: string) => string = () => "someone",
): string {
  const d = a.data;
  switch (a.kind) {
    case "assigned": {
      const to = String(d.to ?? "");
      if (a.agent_id && to === `agent:${a.agent_id}`) return "Took this on";
      return `Assigned this to ${assignee(to)}`;
    }
    case "unassigned":
      return d.from ? `Unassigned ${assignee(String(d.from))}` : "Removed the assignee";
    case "created":
      return "Created the task";
    case "completed":
      return "Completed";
    case "reopened":
      return "Reopened";
    case "completed_run": {
      const next = str(d.next);
      return next ? `Completed a run; next is ${formatShort(next)}` : "Completed the last run";
    }
    case "missed_run": {
      const due = str(d.due);
      const count = Number(d.count ?? 1);
      if (count > 1 && due && str(d.through)) {
        return `Missed ${count} runs, ${formatShort(due)} to ${formatShort(String(d.through))}`;
      }
      return due ? `Missed the run due ${formatShort(due)}` : "Missed a run";
    }
    // Notes are gone; their links live on in the history.
    case "made_task":
      return `Made a task from this when it was a note: ${str(d.key) ?? "a task"}`;
    case "made_from_note":
      return `Made from the note ${str(d.key) ?? ""}`.trim();
    case "commented":
      return "Commented";
    case "status":
    case "updated": {
      const field = String(d.field ?? "");
      if (field === "title") return `Renamed to “${str(d.to) ?? ""}”`;
      if (field === "description") return "Edited the description";
      if (field === "needs_triage") return d.to ? "Sent to Triage" : "Triaged";
      if (field === "habit") return d.to ? "Made this a habit" : "Stopped tracking as a habit";
      if (field === "appointment")
        return d.to ? "Made this an appointment" : "No longer an appointment";
      const from = describeValue(field, d.from, lookups);
      const to = describeValue(field, d.to, lookups);
      const name = FIELD[field] ?? field;
      if (field === "status" && from && to) return `Moved from ${from} to ${to}`;
      if (to === null) return `Cleared ${name}${from ? ` (was ${from})` : ""}`;
      if (from === null) return `Set ${name} to ${to}`;
      return `Changed ${name} from ${from} to ${to}`;
    }
    default:
      return a.kind;
  }
}

export function isClosed(s: TaskStatus) {
  return s === "done" || s === "canceled";
}
