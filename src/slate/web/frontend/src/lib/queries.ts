import {
  type QueryClient,
  type QueryKey,
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useDesk } from "../stores/desk";
import { useUI } from "../stores/ui";
import {
  type AccessRequest,
  type Agenda,
  type AgentMode,
  type AgentRun,
  type AgentSettings,
  ApiError,
  type Area,
  type AreaIn,
  type AuditQuery,
  type BackgroundAgent,
  type BackgroundAgentPatch,
  type Label,
  type McpAgent,
  type ModelKeyIn,
  type ModelKeyView,
  type PendingChange,
  type Placement,
  type Project,
  type ProjectPatch,
  type ProjectRankIn,
  type Task,
  type TaskIn,
  type TaskPatch,
  type TaskQuery,
  type TaskRankIn,
  api,
} from "./api";
import { addDays, formatShort } from "./dates";
import { later } from "./later";

export const qk = {
  me: ["me"] as const,
  settings: ["settings"] as const,
  areas: ["areas"] as const,
  projects: ["projects"] as const,
  labels: ["labels"] as const,
  agents: ["agents"] as const,
  modelKey: ["model-key"] as const,
  tasks: (q: TaskQuery) => ["tasks", q] as const,
  task: (id: string) => ["task", id] as const,
  comments: (id: string) => ["comments", id] as const,
  activity: (id: string) => ["activity", id] as const,
  agenda: (days: number) => ["agenda", days] as const,
  parse: (text: string) => ["parse", text] as const,
  apiKeys: ["api-keys"] as const,
  mcpAgents: ["mcp-agents"] as const,
  agentSettings: ["agent-settings"] as const,
  pending: ["pending-changes"] as const,
  trash: ["trash"] as const,
  accessRequests: ["access-requests"] as const,
  audit: (q: AuditQuery) => ["audit", q] as const,
  conversations: ["conversations"] as const,
  conversation: (id: string) => ["conversation", id] as const,
  calendarAccounts: ["calendar-accounts"] as const,
  calendarSync: ["calendar-sync"] as const,
  agendaRange: (start: string, end: string) => ["agenda", "range", start, end] as const,
  calendarEvents: (start: string, end: string) => ["calendar-events", start, end] as const,
};

// --- reads ------------------------------------------------------------------------

export const useMe = () =>
  useQuery({ queryKey: qk.me, queryFn: api.me, staleTime: Number.POSITIVE_INFINITY });
export const useSettings = () => useQuery({ queryKey: qk.settings, queryFn: api.settings });
export const useAreas = () =>
  useQuery({
    queryKey: qk.areas,
    queryFn: api.areas,
    select: (areas: Area[]) => [...areas].sort((a, b) => a.position - b.position),
  });
/** Projects in the owner's order (the server sorts them by rank). */
export const useProjects = () => useQuery({ queryKey: qk.projects, queryFn: () => api.projects() });
export const useLabels = () => useQuery({ queryKey: qk.labels, queryFn: api.labels });

// Query definitions shared by the hooks and by prefetching on hover, so both hit one cache entry.
export const tasksQuery = (q: TaskQuery) => ({
  queryKey: qk.tasks(q),
  queryFn: () => api.tasks(q),
});

export function agendaQuery(qc: QueryClient, days = 14) {
  return {
    queryKey: qk.agenda(days),
    queryFn: async () => {
      if (days === 14) return api.agenda();
      // The server's default range starts today in the user's zone; reuse it for the start.
      const base = await qc.ensureQueryData({
        queryKey: qk.agenda(14),
        queryFn: () => api.agenda(),
      });
      return api.agenda(base.today, addDays(base.today, days - 1));
    },
  };
}

/** The lists the side panels show. One key per list, so the rail's counts share the fetch. */
export const LISTS = {
  all: { top_level: true, sort: "rank" } satisfies TaskQuery,
  /** All items as a board: open ones and what closed since `since` (the Done column). */
  allBoard: (since: string): TaskQuery => ({ top_level: true, sort: "rank", closed_after: since }),
  triage: { needs_triage: true, sort: "created" } satisfies TaskQuery,
  project: (id: string): TaskQuery => ({
    project_id: id,
    top_level: true,
    include_closed: true,
    sort: "project_rank",
  }),
  area: (id: string): TaskQuery => ({ area_id: id, top_level: true, sort: "rank" }),
  /** Every open item, archived ones included: the Archived view picks its own. */
  archived: { top_level: true, sort: "rank", include_archived: true } satisfies TaskQuery,
};

export const useTasks = (q: TaskQuery, enabled = true) =>
  useQuery({ ...tasksQuery(q), enabled, placeholderData: keepPreviousData });

/** Agenda from today for `days` days (today included). */
export function useAgenda(days = 14) {
  const qc = useQueryClient();
  return useQuery({ ...agendaQuery(qc, days), placeholderData: keepPreviousData });
}

/** Agenda for [start, end], for a calendar looking at another week. */
export const useAgendaRange = (start?: string, end?: string) =>
  useQuery({
    queryKey: qk.agendaRange(start ?? "", end ?? ""),
    queryFn: () => api.agenda(start, end),
    enabled: Boolean(start && end),
    placeholderData: keepPreviousData,
  });

/**
 * The Slate calendar's sync, checked every minute while a calendar view is mounted
 * and the tab is visible (React Query pauses the interval in a hidden tab), and
 * again when the tab comes back.
 */
export const useCalendarSync = () =>
  useQuery({
    queryKey: qk.calendarSync,
    queryFn: api.checkCalendar,
    refetchInterval: 60_000,
    refetchOnWindowFocus: "always",
    staleTime: 0,
    retry: false,
  });

/** Items and events after a sync changed them. */
export function refreshAfterSync(qc: QueryClient) {
  for (const key of ["agenda", "tasks", "calendar-events"])
    qc.invalidateQueries({ queryKey: [key] });
}

export async function syncCalendarNow(qc: QueryClient) {
  const s = await api.syncCalendar();
  qc.setQueryData(qk.calendarSync, s);
  refreshAfterSync(qc);
  return s;
}

export const useCalendarAccounts = () =>
  useQuery({ queryKey: qk.calendarAccounts, queryFn: api.calendarAccounts });

/** Events of the shown calendars in [start, end]; nothing is fetched without a range. */
export function useCalendarEvents(start?: string, end?: string) {
  const accounts = useCalendarAccounts().data?.accounts;
  return useQuery({
    queryKey: qk.calendarEvents(start ?? "", end ?? ""),
    queryFn: () => api.calendarEvents(start as string, end as string),
    enabled: Boolean(start && end && accounts?.length),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

/** Today's date in the user's time zone, from the server. */
export function useToday(): string | undefined {
  return useAgenda().data?.today;
}

export function useTask(id: string | null) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: qk.task(id ?? ""),
    queryFn: () => api.task(id as string),
    enabled: id !== null,
    initialData: () => (id === null ? undefined : findTask(qc, id)),
    initialDataUpdatedAt: 0,
  });
}

export const useComments = (id: string) =>
  useQuery({ queryKey: qk.comments(id), queryFn: () => api.comments(id) });
export const useActivity = (id: string) =>
  useQuery({ queryKey: qk.activity(id), queryFn: () => api.activity(id) });

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Live natural-language parse, debounced like typing should be (~120ms). */
export function useParse(text: string) {
  const debounced = useDebounced(text.trim() ? text : "", 120);
  return useQuery({
    queryKey: qk.parse(debounced),
    queryFn: () => api.parse(debounced),
    enabled: debounced.trim().length > 0,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

export interface Lookups {
  areas: Map<string, Area>;
  projects: Map<string, Project>;
  labels: Map<string, Label>;
}

export function useLookups(): Lookups {
  const areas = useAreas().data;
  const projects = useProjects().data;
  const labels = useLabels().data;
  return useMemo(
    () => ({
      areas: new Map((areas ?? []).map((a) => [a.id, a])),
      projects: new Map((projects ?? []).map((p) => [p.id, p])),
      labels: new Map((labels ?? []).map((l) => [l.id, l])),
    }),
    [areas, projects, labels],
  );
}

// --- cache helpers -------------------------------------------------------------------

const TASK_PREFIXES: QueryKey[] = [["tasks"], ["agenda"], ["task"]];

/** Find a task in any cached list, agenda, or detail query. */
export function findTask(qc: QueryClient, id: string): Task | undefined {
  const direct = qc.getQueryData<Task>(qk.task(id));
  if (direct) return direct;
  for (const [, data] of qc.getQueriesData<Task[]>({ queryKey: ["tasks"] })) {
    const t = data?.find((x) => x.id === id);
    if (t) return t;
  }
  for (const [, data] of qc.getQueriesData<Agenda>({ queryKey: ["agenda"] })) {
    const t =
      data?.overdue.find((x) => x.id === id) ??
      data?.days.flatMap((d) => d.tasks).find((x) => x.id === id) ??
      data?.days.flatMap((d) => d.done.map((f) => f.task)).find((x) => x.id === id);
    if (t) return t;
  }
  return undefined;
}

/** Rewrite (or remove, when `fn` returns null) a task everywhere it is cached. */
export function updateTaskInCache(qc: QueryClient, id: string, fn: (t: Task) => Task | null) {
  const map = (list: Task[]) =>
    list.flatMap((t) => {
      if (t.id !== id) return [t];
      const next = fn(t);
      return next ? [next] : [];
    });
  qc.setQueriesData<Task[]>({ queryKey: ["tasks"] }, (old) => (old ? map(old) : old));
  qc.setQueriesData<Agenda>({ queryKey: ["agenda"] }, (old) =>
    old
      ? {
          ...old,
          overdue: map(old.overdue),
          days: old.days.map((d) => ({
            ...d,
            tasks: map(d.tasks),
            done: d.done.flatMap((f) => {
              if (f.task.id !== id) return [f];
              const task = fn(f.task);
              return task ? [{ ...f, task }] : [];
            }),
          })),
        }
      : old,
  );
  const single = qc.getQueryData<Task>(qk.task(id));
  if (single) {
    const next = fn(single);
    if (next) qc.setQueryData(qk.task(id), next);
  }
}

/** Move a re-dated item to its new day in every agenda on hand (Overdue when it is past). */
function regroupAgenda(qc: QueryClient, id: string) {
  qc.setQueriesData<Agenda>({ queryKey: ["agenda"] }, (old) => {
    if (!old) return old;
    const task = [...old.overdue, ...old.days.flatMap((d) => d.tasks)].find((t) => t.id === id);
    if (!task) return old;
    const date = task.due_date;
    const without = (list: Task[]) => list.filter((t) => t.id !== id);
    const late = date !== null && date < old.today && (old.days[0]?.date ?? "") <= old.today;
    return {
      ...old,
      overdue: late ? [...without(old.overdue), task] : without(old.overdue),
      days: old.days.map((d) => ({
        ...d,
        tasks: d.date === date ? [...without(d.tasks), task] : without(d.tasks),
      })),
    };
  });
}

type Snapshot = [QueryKey, unknown][];

async function snapshot(qc: QueryClient): Promise<Snapshot> {
  await Promise.all(TASK_PREFIXES.map((queryKey) => qc.cancelQueries({ queryKey })));
  return TASK_PREFIXES.flatMap((queryKey) => qc.getQueriesData({ queryKey }));
}

function restore(qc: QueryClient, snap: Snapshot | undefined) {
  for (const [key, data] of snap ?? []) qc.setQueryData(key, data);
}

function invalidateTasks(qc: QueryClient, id?: string) {
  qc.invalidateQueries({ queryKey: ["tasks"] });
  qc.invalidateQueries({ queryKey: ["agenda"] });
  qc.invalidateQueries({ queryKey: qk.projects });
  if (id !== undefined) {
    qc.invalidateQueries({ queryKey: qk.task(id) });
    qc.invalidateQueries({ queryKey: qk.activity(id) });
  }
}

/** Fields that decide which lists an item is in, or the counts on projects. */
const MEMBERSHIP = [
  "status",
  "project_id",
  "area_id",
  "parent_id",
  "needs_triage",
  "assignee",
] as const;
/** Fields that decide where an item sits in the agenda or a list sorted by due date. */
const DATES = [
  "due_date",
  "due_time",
  "duration_minutes",
  "due_string",
  "clear_recurrence",
] as const;

/**
 * After an edit the server's record is already in every cache, so refetch only what the
 * edit can have moved: a title or label change refetches nothing but the item's history.
 */
export function invalidateAfterPatch(qc: QueryClient, id: string, patch: TaskPatch) {
  qc.invalidateQueries({ queryKey: qk.activity(id) });
  const moved = MEMBERSHIP.some((f) => f in patch);
  // A habit's missed runs lapse on the next read, which can move its date, and an
  // appointment at a time gets a length, which makes it a block on the calendar.
  const dated = DATES.some((f) => f in patch) || "habit" in patch || "appointment" in patch;
  if (moved || dated) {
    qc.invalidateQueries({ queryKey: ["tasks"] });
    qc.invalidateQueries({ queryKey: ["agenda"] });
  }
  if (moved) qc.invalidateQueries({ queryKey: qk.projects });
  if ("assignee" in patch) qc.invalidateQueries({ queryKey: qk.mcpAgents });
}

function errorToast(err: unknown) {
  useUI.getState().toast({
    tone: "error",
    message: err instanceof Error ? err.message : "Something went wrong",
  });
}

const OPTIMISTIC_FIELDS = [
  "title",
  "description",
  "status",
  "priority",
  "project_id",
  "area_id",
  "label_ids",
  "due_date",
  "due_time",
  "deadline",
  "duration_minutes",
  "needs_triage",
  "habit",
  "appointment",
  "location",
  "people",
] as const;

// --- writes -----------------------------------------------------------------------------

/**
 * Edits to an item still waiting for the server: the latest one's number and every
 * field they change. Only the latest edit's reply is written to the cache, since an
 * earlier reply can arrive after a later edit and lacks it.
 */
const editing = new Map<string, { seq: number; patch: TaskPatch }>();
let editSeq = 0;

export function usePatchTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: TaskPatch }) => api.patchTask(id, patch),
    onMutate: async ({ id, patch }) => {
      const seq = ++editSeq;
      editing.set(id, { seq, patch: { ...editing.get(id)?.patch, ...patch } });
      const snap = await snapshot(qc);
      updateTaskInCache(qc, id, (t) => {
        const next: Task = { ...t };
        for (const f of OPTIMISTIC_FIELDS) {
          if (f in patch) (next as unknown as Record<string, unknown>)[f] = patch[f];
        }
        if (patch.project_id) next.area_id = null;
        if (patch.clear_recurrence) next.recurrence = null;
        return next;
      });
      if ("due_date" in patch) regroupAgenda(qc, id);
      return { snap, seq };
    },
    onError: (err, { id }, ctx) => {
      restore(qc, ctx?.snap);
      errorToast(err);
      const pending = editing.get(id);
      if (pending && pending.seq === ctx?.seq) {
        editing.delete(id);
        invalidateAfterPatch(qc, id, pending.patch);
      }
    },
    onSuccess: (task, { id }, ctx) => {
      const pending = editing.get(id);
      // A later edit is on its way, and its reply wins.
      if (!pending || pending.seq !== ctx.seq) return;
      editing.delete(id);
      updateTaskInCache(qc, task.id, () => task);
      invalidateAfterPatch(qc, task.id, pending.patch);
    },
  });
}

/** Put `moved` where `to` says among `list`; at the end when its neighbour is not there. */
export function placed<T extends { id: string }>(list: T[], moved: T, to: Placement): T[] {
  const rest = list.filter((x) => x.id !== moved.id);
  if (to.place === "top") return [moved, ...rest];
  const anchor = rest.findIndex((x) => x.id === (to.before ?? to.after));
  if (anchor < 0)
    return to.place === "bottom"
      ? [...rest, moved]
      : list.map((x) => (x.id === moved.id ? moved : x));
  const at = to.after ? anchor + 1 : anchor;
  return [...rest.slice(0, at), moved, ...rest.slice(at)];
}

/**
 * Move an item in the owner's order, and change its status in the same call (a board
 * drop). Lists sorted by that order move the row at once; the server's key follows.
 */
export function useRankTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, to }: { id: string; to: TaskRankIn }) => api.rankTask(id, to),
    onMutate: async ({ id, to }) => {
      const snap = await snapshot(qc);
      const sort = to.order === "project" ? "project_rank" : "rank";
      const placing = Boolean(to.before || to.after || to.place);
      for (const [key, list] of qc.getQueriesData<Task[]>({ queryKey: ["tasks"] })) {
        const moved = list?.find((t) => t.id === id);
        if (!list || !moved) continue;
        const next = { ...moved, status: to.status ?? moved.status };
        const q = key[1] as TaskQuery | undefined;
        qc.setQueryData(
          key,
          placing && q?.sort === sort
            ? placed(list, next, to)
            : list.map((t) => (t.id === id ? next : t)),
        );
      }
      return { snap };
    },
    onError: (err, _v, ctx) => {
      restore(qc, ctx?.snap);
      errorToast(err);
    },
    onSuccess: (task) => updateTaskInCache(qc, task.id, () => task),
    onSettled: (_t, _e, { id, to }) => {
      qc.invalidateQueries({ queryKey: ["tasks"] });
      if (to.status) invalidateTasks(qc, id);
    },
  });
}

/** Move a project in the owner's order of projects, and optionally change its status. */
export function useRankProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, to }: { id: string; to: ProjectRankIn }) => api.rankProject(id, to),
    onMutate: async ({ id, to }) => {
      await qc.cancelQueries({ queryKey: qk.projects });
      const prev = qc.getQueryData<Project[]>(qk.projects);
      const moved = prev?.find((p) => p.id === id);
      if (prev && moved)
        qc.setQueryData(
          qk.projects,
          placed(prev, { ...moved, status: to.status ?? moved.status }, to),
        );
      return { prev };
    },
    onError: (err, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.projects, ctx.prev);
      errorToast(err);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.projects }),
  });
}

export function useCompleteTask() {
  const qc = useQueryClient();
  const toast = useUI((s) => s.toast);
  const reopen = useReopenTask();
  return useMutation({
    mutationFn: (id: string) => api.complete(id),
    onMutate: async (id) => {
      const snap = await snapshot(qc);
      updateTaskInCache(qc, id, (t) =>
        // A repeating task moves to its next date; only the server knows which.
        t.recurrence ? t : { ...t, status: "done", completed_at: new Date().toISOString() },
      );
      return { snap };
    },
    onError: (err, _id, ctx) => {
      restore(qc, ctx?.snap);
      errorToast(err);
    },
    onSuccess: ({ task, open_subtasks }) => {
      updateTaskInCache(qc, task.id, () => task);
      if (task.recurrence && task.status !== "done" && task.due_date) {
        toast({ message: `${task.title}. Next: ${formatShort(task.due_date)}` });
      } else {
        toast({
          message: `Completed ${task.key}`,
          action: { label: "Undo", run: () => reopen.mutate(task.id) },
        });
      }
      if (open_subtasks > 0) {
        toast({
          tone: "warn",
          message: `${open_subtasks} open subtask${open_subtasks === 1 ? "" : "s"} left on ${task.key}`,
        });
      }
    },
    onSettled: (_d, _e, id) => invalidateTasks(qc, id),
  });
}

export function useReopenTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.reopen(id),
    onMutate: async (id) => {
      const snap = await snapshot(qc);
      updateTaskInCache(qc, id, (t) => ({ ...t, status: "todo", completed_at: null }));
      return { snap };
    },
    onError: (err, _id, ctx) => {
      restore(qc, ctx?.snap);
      errorToast(err);
    },
    onSuccess: (task) => updateTaskInCache(qc, task.id, () => task),
    onSettled: (_d, _e, id) => invalidateTasks(qc, id),
  });
}

/** Complete open tasks and reopen closed ones, as the e key and the row circle do. */
export function useToggleComplete() {
  const qc = useQueryClient();
  const complete = useCompleteTask();
  const reopen = useReopenTask();
  return (id: string) => {
    const t = findTask(qc, id);
    if (t && (t.status === "done" || t.status === "canceled")) reopen.mutate(id);
    else complete.mutate(id);
  };
}

/**
 * Keep `fix` applied to every cache entry under `prefix` while a deferred write waits:
 * a refetch in the meantime would otherwise bring back what the screen already removed.
 */
function holdInCache<T>(qc: QueryClient, prefix: string, fix: (data: T) => T): () => void {
  return qc.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return;
    if (event.query.queryKey[0] !== prefix) return;
    const data = event.query.state.data as T | undefined;
    if (data === undefined) return;
    const next = fix(data);
    if (next !== data) qc.setQueryData(event.query.queryKey, next);
  });
}

/**
 * Delete at once on screen, with Undo in the toast. The request goes out when the toast
 * closes, so Undo is instant and never needs the server.
 */
export function useDeleteTasks() {
  const qc = useQueryClient();
  return (ids: string[]) => {
    if (!ids.length) return;
    const first = findTask(qc, ids[0]);
    for (const queryKey of TASK_PREFIXES) qc.cancelQueries({ queryKey });
    const snap: Snapshot = TASK_PREFIXES.flatMap((queryKey) => qc.getQueriesData({ queryKey }));
    const drop = () => {
      for (const id of ids) updateTaskInCache(qc, id, () => null);
    };
    drop();
    const strip = (list: Task[]) =>
      list.some((t) => ids.includes(t.id)) ? list.filter((t) => !ids.includes(t.id)) : list;
    const holds = [
      holdInCache<Task[]>(qc, "tasks", strip),
      holdInCache<Agenda>(qc, "agenda", (a) => ({
        ...a,
        overdue: strip(a.overdue),
        days: a.days.map((d) => ({ ...d, tasks: strip(d.tasks) })),
      })),
    ];
    const release = () => {
      for (const h of holds) h();
    };
    const ui = useUI.getState();
    if (ui.detailId !== null && ids.includes(ui.detailId)) ui.closeDetail();
    ui.clearChecked();
    const job = later(() => {
      Promise.all(ids.map((id) => api.deleteTask(id)))
        .catch((err) => {
          release();
          restore(qc, snap);
          errorToast(err);
        })
        .finally(() => {
          release();
          invalidateTasks(qc);
        });
    });
    ui.toast({
      message: ids.length === 1 ? `Deleted ${first?.key ?? "the item"}` : `Deleted ${ids.length}`,
      action: {
        label: "Undo",
        run: () => {
          if (!job.cancel()) return;
          release();
          restore(qc, snap);
        },
      },
    });
  };
}

export function useCreateTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: TaskIn) => api.createTask(body),
    onError: errorToast,
    onSettled: (_d, _e, body) => {
      invalidateTasks(qc, body.parent_id ?? undefined);
    },
  });
}

export function useCommentMutations(taskId: string) {
  const qc = useQueryClient();
  const settle = () => {
    qc.invalidateQueries({ queryKey: qk.comments(taskId) });
    qc.invalidateQueries({ queryKey: qk.activity(taskId) });
    qc.invalidateQueries({ queryKey: qk.task(taskId) });
  };
  return {
    add: useMutation({
      mutationFn: (body: string) => api.addComment(taskId, body),
      onError: errorToast,
      onSettled: settle,
    }),
    edit: useMutation({
      mutationFn: ({ id, body }: { id: string; body: string }) => api.patchComment(id, body),
      onError: errorToast,
      onSettled: settle,
    }),
    remove: useMutation({
      mutationFn: (id: string) => api.deleteComment(id),
      onError: errorToast,
      onSettled: settle,
    }),
  };
}

/** Tasks in a deleted project are kept; the server leaves them with no project. */
export function useDeleteProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteProject(id),
    onSuccess: (_, id) => {
      qc.setQueryData<Project[]>(qk.projects, (old) => old?.filter((p) => p.id !== id));
    },
    onError: errorToast,
    onSettled: () => invalidateTasks(qc),
  });
}

/** Saves project fields such as the description, shown at once and reverted on failure. */
export function usePatchProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: ProjectPatch }) => api.patchProject(id, patch),
    onMutate: async ({ id, patch }) => {
      await qc.cancelQueries({ queryKey: qk.projects });
      const before = qc.getQueryData<Project[]>(qk.projects);
      qc.setQueryData<Project[]>(qk.projects, (old) =>
        old?.map((p) => (p.id === id ? { ...p, ...patch } : p)),
      );
      return { before };
    },
    onError: (err, _v, ctx) => {
      qc.setQueryData(qk.projects, ctx?.before);
      errorToast(err);
    },
    onSuccess: (project) => {
      qc.setQueryData<Project[]>(qk.projects, (old) =>
        old?.map((p) => (p.id === project.id ? project : p)),
      );
    },
    // Lists by area and the agenda group items by their project's area and status.
    onSettled: (_p, _e, { patch }) => {
      if ("area_id" in patch || "status" in patch) invalidateTasks(qc);
    },
  });
}

/** Saves area fields such as the description, shown at once and reverted on failure. */
export function usePatchArea() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<AreaIn> }) => api.patchArea(id, patch),
    onMutate: async ({ id, patch }) => {
      await qc.cancelQueries({ queryKey: qk.areas });
      const before = qc.getQueryData<Area[]>(qk.areas);
      qc.setQueryData<Area[]>(qk.areas, (old) =>
        old?.map((a) => (a.id === id ? { ...a, ...patch } : a)),
      );
      return { before };
    },
    onError: (err, _v, ctx) => {
      qc.setQueryData(qk.areas, ctx?.before);
      errorToast(err);
    },
    onSuccess: (area) => {
      qc.setQueryData<Area[]>(qk.areas, (old) => old?.map((a) => (a.id === area.id ? area : a)));
    },
  });
}

/** Whether archiving hides a project: it is archived, or its area is. */
export function isArchived(p: Project, areas: Map<string, Area>): boolean {
  return Boolean(p.archived_at || (p.area_id && areas.get(p.area_id)?.archived_at));
}

/**
 * Archive or unarchive a project or an area, with Undo in the toast. Nothing inside
 * changes; the server hides its items from every list but its own page.
 */
export function useArchive() {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: ({
      kind,
      id,
      archived,
    }: { kind: "project" | "area"; id: string; archived: boolean }): Promise<unknown> =>
      kind === "project" ? api.archiveProject(id, archived) : api.archiveArea(id, archived),
    onError: errorToast,
    onSettled: () => {
      qc.invalidateQueries({ queryKey: qk.areas });
      invalidateTasks(qc);
    },
  });
  return (kind: "project" | "area", id: string, name: string, archived: boolean) =>
    mutation.mutate(
      { kind, id, archived },
      {
        onSuccess: () =>
          useUI.getState().toast({
            message: `${archived ? "Archived" : "Unarchived"} ${name}`,
            action: {
              label: "Undo",
              run: () => mutation.mutate({ kind, id, archived: !archived }),
            },
          }),
      },
    );
}

export function useCreateLabel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.createLabel({ name }),
    onError: errorToast,
    onSuccess: (label) => {
      qc.setQueryData<Label[]>(qk.labels, (old) => [...(old ?? []), label]);
    },
  });
}

export function usePatchSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.patchSettings,
    onError: errorToast,
    onSuccess: (s, sent) => {
      qc.setQueryData(qk.settings, s);
      if (sent.timezone === undefined) return;
      qc.invalidateQueries({ queryKey: ["agenda"] });
      useUI.getState().toast({ message: `Time zone set to ${s.timezone}` });
    },
  });
}

/** Deleted items, kept 30 days. Read fresh each time: deletes elsewhere do not refresh it. */
export const useTrash = () => useQuery({ queryKey: qk.trash, queryFn: api.trash, staleTime: 0 });

/** People asking to use Slate. Only the owner reads them; for anyone else this stays off. */
export const useAccessRequests = (enabled = true) =>
  useQuery({ queryKey: qk.accessRequests, queryFn: api.accessRequests, enabled });

export function useDismissAccessRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.dismissAccessRequest,
    onSuccess: (_, id) =>
      qc.setQueryData<AccessRequest[]>(qk.accessRequests, (old) => old?.filter((r) => r.id !== id)),
    onError: errorToast,
    onSettled: () => qc.invalidateQueries({ queryKey: qk.accessRequests }),
  });
}

export function useTrashMutations() {
  const qc = useQueryClient();
  const drop = (id: string) =>
    qc.setQueryData<Task[]>(qk.trash, (old) => old?.filter((t) => t.id !== id));
  return {
    restore: useMutation({
      mutationFn: api.restoreTask,
      onSuccess: (task) => {
        drop(task.id);
        invalidateTasks(qc, task.id);
        useUI.getState().toast({ message: `Restored ${task.key}` });
      },
      onError: errorToast,
    }),
    deleteForever: useMutation({
      mutationFn: api.deleteForever,
      onSuccess: (_, id) => drop(id),
      onError: errorToast,
      onSettled: () => qc.invalidateQueries({ queryKey: qk.trash }),
    }),
  };
}

/** The audit log, newest first, a page at a time; read fresh, since every write adds to it. */
export const useAudit = (q: AuditQuery) =>
  useInfiniteQuery({
    queryKey: qk.audit(q),
    queryFn: ({ pageParam }) => api.audit({ ...q, before_seq: pageParam ?? undefined }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.next_before_seq,
    staleTime: 0,
  });

/** Undo audit log entries. A refusal (changed since, already undone) comes back as a toast
 * with the server's reason; on success everything is read again, since anything can move. */
export function useUndoAudit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.undoAudit,
    onSuccess: () => {
      qc.invalidateQueries();
      useUI.getState().toast({ message: "Undone" });
    },
    onError: errorToast,
  });
}

export const useApiKeys = () => useQuery({ queryKey: qk.apiKeys, queryFn: api.apiKeys });

export function useApiKeyMutations() {
  const qc = useQueryClient();
  const refresh = () => {
    qc.invalidateQueries({ queryKey: qk.apiKeys });
    qc.invalidateQueries({ queryKey: qk.mcpAgents });
  };
  return {
    create: useMutation({
      mutationFn: api.createApiKey,
      onError: errorToast,
      onSettled: refresh,
    }),
    rename: useMutation({
      mutationFn: ({ id, name }: { id: string; name: string }) => api.renameApiKey(id, name),
      onError: errorToast,
      onSettled: refresh,
    }),
    revoke: useMutation({
      mutationFn: api.revokeApiKey,
      onError: errorToast,
      onSuccess: () => useUI.getState().toast({ message: "Key revoked" }),
      onSettled: refresh,
    }),
  };
}

/**
 * Named agents MCP clients act as (not the background agents in `useAgents`). Changes
 * they make, and items assigned to them, carry their id. None when the endpoint is missing.
 */
export const useMcpAgents = () =>
  useQuery({
    queryKey: qk.mcpAgents,
    queryFn: async () => {
      try {
        return await api.mcpAgents();
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return [] as McpAgent[];
        throw err;
      }
    },
    staleTime: 60_000,
  });

/** Rename an MCP client's agent or set its mode. */
export function usePatchMcpAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: { id: string; name?: string; mode?: AgentMode }) =>
      api.patchMcpAgent(id, body),
    onMutate: async ({ id, ...body }) => {
      await qc.cancelQueries({ queryKey: qk.mcpAgents });
      const prev = qc.getQueryData<McpAgent[]>(qk.mcpAgents);
      qc.setQueryData<McpAgent[]>(qk.mcpAgents, (old) =>
        old?.map((a) => (a.id === id ? { ...a, ...body } : a)),
      );
      return { prev };
    },
    onError: (err, _v, ctx) => {
      qc.setQueryData(qk.mcpAgents, ctx?.prev);
      errorToast(err);
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: qk.mcpAgents });
      // Assignee names on rows come with the tasks.
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["task"] });
    },
  });
}

// --- assistant ---------------------------------------------------------------------

export const useAgentSettings = () =>
  useQuery({ queryKey: qk.agentSettings, queryFn: api.agentSettings });

export function usePatchAgentSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.patchAgentSettings,
    onMutate: async (body) => {
      await qc.cancelQueries({ queryKey: qk.agentSettings });
      const prev = qc.getQueryData<AgentSettings>(qk.agentSettings);
      if (prev) qc.setQueryData(qk.agentSettings, { ...prev, ...body });
      return { prev };
    },
    onError: (err, _v, ctx) => {
      qc.setQueryData(qk.agentSettings, ctx?.prev);
      errorToast(err);
    },
    onSuccess: (s) => qc.setQueryData(qk.agentSettings, s),
  });
}

/** The owner's AI key (never the key itself). */
export const useModelKey = () =>
  useQuery({ queryKey: qk.modelKey, queryFn: api.modelKey, staleTime: 5 * 60_000 });

/**
 * Save or remove the owner's AI key. Saving waits for the server, which checks the key with
 * the provider; removing answers at once and rolls back on failure. Both refresh the agent
 * settings, whose provider label and has_model_key follow the key.
 */
export function useModelKeyMutations() {
  const qc = useQueryClient();
  const settle = (view: ModelKeyView) => {
    qc.setQueryData(qk.modelKey, view);
    qc.setQueryData<AgentSettings>(qk.agentSettings, (old) =>
      old ? { ...old, has_model_key: view.provider !== null } : old,
    );
    qc.invalidateQueries({ queryKey: qk.agentSettings });
  };
  return {
    save: useMutation({
      mutationFn: (body: ModelKeyIn) => api.saveModelKey(body),
      onSuccess: settle,
    }),
    remove: useMutation({
      mutationFn: api.removeModelKey,
      onMutate: async () => {
        await qc.cancelQueries({ queryKey: qk.modelKey });
        const prev = qc.getQueryData<ModelKeyView>(qk.modelKey);
        const prevSettings = qc.getQueryData<AgentSettings>(qk.agentSettings);
        if (prev) {
          settle({
            ...prev,
            provider: null,
            base_url: null,
            model: null,
            transcribe_model: null,
            hint: null,
          });
        }
        return { prev, prevSettings };
      },
      onError: (err, _v, ctx) => {
        qc.setQueryData(qk.modelKey, ctx?.prev);
        qc.setQueryData(qk.agentSettings, ctx?.prevSettings);
        errorToast(err);
      },
      onSuccess: settle,
    }),
  };
}

/** The agent is on but has no key to answer with: typing files items as written. */
export function useNeedsKey(): boolean {
  const s = useAgentSettings().data;
  return Boolean(s?.enabled && s.has_model_key === false);
}

/** Background agents. The endpoint may not exist yet; then there are none. */
export const useAgents = () =>
  useQuery({
    queryKey: qk.agents,
    queryFn: async () => {
      try {
        return await api.agents();
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return [] as BackgroundAgent[];
        throw err;
      }
    },
    staleTime: 60_000,
  });

export function usePatchAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ key, ...body }: { key: string } & BackgroundAgentPatch) =>
      api.patchAgent(key, body),
    onMutate: async ({ key, ...body }) => {
      await qc.cancelQueries({ queryKey: qk.agents });
      const prev = qc.getQueryData<BackgroundAgent[]>(qk.agents);
      qc.setQueryData<BackgroundAgent[]>(qk.agents, (old) =>
        old?.map((a) => (a.key === key ? { ...a, ...body } : a)),
      );
      return { prev };
    },
    onError: (err, _v, ctx) => {
      qc.setQueryData(qk.agents, ctx?.prev);
      errorToast(err);
    },
    onSuccess: (a) =>
      qc.setQueryData<BackgroundAgent[]>(qk.agents, (old) =>
        old?.map((x) => (x.key === a.key ? a : x)),
      ),
  });
}

/** What Run now did, or why it did not look. */
function ranMessage(r: AgentRun): string {
  switch (r.skipped) {
    case "off":
      return "This agent is off. Turn it on in Settings to run it.";
    case "no_key":
      return "This agent needs your AI key. Add it at the top of this page.";
    case "failed":
      return "Your AI provider did not answer. Check the key and the model name.";
    case "bulk":
      return "Left a large batch of new items alone, as it does after a bulk add.";
    case "review_full":
      return "Waiting until you answer what it already proposed in Review.";
  }
  if (r.proposed + r.applied === 0) return "Looked, and found nothing to change";
  return `${r.proposed} proposed, ${r.applied} applied`;
}

export function useRunAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (key: string) => api.runAgent(key),
    onError: errorToast,
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: qk.pending });
      qc.invalidateQueries({ queryKey: qk.agents });
      if (r.applied) refreshAfterAgent(qc);
      useUI.getState().toast({ message: ranMessage(r) });
    },
  });
}

/** Every Pending change, newest last; cards, the review queue, and the badges read from here. */
export const usePendingChanges = () =>
  useQuery({ queryKey: qk.pending, queryFn: () => api.pendingChanges("all") });

/** Every origin but the chat agent and MCP clients is a background agent's key. */
export const isBackground = (p: Pick<PendingChange, "origin">) =>
  p.origin !== "agent" && p.origin !== "mcp";

/** Background-agent proposals waiting for you. */
export function useQueue(): PendingChange[] {
  const all = usePendingChanges().data;
  return useMemo(() => (all ?? []).filter((p) => p.status === "pending" && isBackground(p)), [all]);
}

export function rememberPending(qc: QueryClient, change: PendingChange) {
  qc.setQueryData<PendingChange[]>(qk.pending, (old) => {
    if (!old) return [change];
    const at = old.findIndex((p) => p.id === change.id);
    if (at < 0) return [...old, change];
    const next = [...old];
    next[at] = change;
    return next;
  });
}

/** Lists, agenda, and projects may all have changed after an agent write. */
export function refreshAfterAgent(qc: QueryClient) {
  // The calendar too: an agent can add, move, and delete events. And settings: an agent
  // can skip an unavailable time, which changes what the calendar shades.
  for (const key of [
    ["tasks"],
    ["agenda"],
    ["task"],
    qk.projects,
    ["calendar-events"],
    qk.settings,
  ]) {
    qc.invalidateQueries({ queryKey: key });
  }
}

/** Mark a change in the cache at once; returns how to put it back. */
function markPending(qc: QueryClient, id: string, status: PendingChange["status"]) {
  const prev = qc.getQueryData<PendingChange[]>(qk.pending);
  qc.setQueryData<PendingChange[]>(qk.pending, (old) =>
    old?.map((p) => (p.id === id ? { ...p, status } : p)),
  );
  return () => qc.setQueryData(qk.pending, prev);
}

/**
 * Apply, dismiss, and undo answer in the same frame: the card changes state at once,
 * and a failure puts it back. Applying refetches the lists the change touched.
 */
export function usePendingActions() {
  const qc = useQueryClient();
  const settle = (p: PendingChange) => rememberPending(qc, p);
  return {
    apply: useMutation({
      mutationFn: ({ id, input }: { id: string; input?: Record<string, unknown> }) =>
        api.applyPending(id, input),
      onMutate: async ({ id }) => {
        await qc.cancelQueries({ queryKey: qk.pending });
        return { undo: markPending(qc, id, "applied") };
      },
      onError: (err, _v, ctx) => {
        ctx?.undo();
        errorToast(err);
      },
      onSuccess: (p) => {
        settle(p);
        refreshAfterAgent(qc);
        // What Slate drafted in the conversation is marked in the lists once you apply it,
        // the same as when it applies a change itself.
        if (p.origin === "agent") {
          const made = (p.result?.tasks as { id?: unknown }[] | undefined) ?? [];
          const ids = [p.task_id, ...made.map((t) => t.id)].filter(Boolean).map(String);
          useDesk.getState().touch(ids);
        }
      },
    }),
    dismiss: useMutation({
      mutationFn: (id: string) => api.dismissPending(id),
      onMutate: async (id) => {
        await qc.cancelQueries({ queryKey: qk.pending });
        return { undo: markPending(qc, id, "dismissed") };
      },
      onError: (err, _v, ctx) => {
        ctx?.undo();
        errorToast(err);
      },
      onSuccess: settle,
    }),
    undo: useMutation({
      mutationFn: (id: string) => api.undoPending(id),
      onMutate: async (id) => {
        await qc.cancelQueries({ queryKey: qk.pending });
        return { undo: markPending(qc, id, "undone") };
      },
      onError: (err, _v, ctx) => {
        ctx?.undo();
        errorToast(err);
      },
      onSuccess: (p) => {
        settle(p);
        refreshAfterAgent(qc);
      },
    }),
  };
}
