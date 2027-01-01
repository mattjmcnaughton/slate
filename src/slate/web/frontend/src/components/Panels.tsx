import { DndContext } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useQueryClient } from "@tanstack/react-query";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { useIsPhone } from "../hooks/useMedia";
import { type Area, type Ghost, type Project, type Task, api } from "../lib/api";
import {
  addDays,
  deadlineTone,
  diffDays,
  doneSince,
  formatDeadline,
  formatLong,
  formatRelative,
  formatShort,
  monthName,
  weekdayName,
} from "../lib/dates";
import { keyLabels } from "../lib/keys";
import { useGo } from "../lib/nav";
import {
  LISTS,
  isArchived,
  qk,
  useAgenda,
  useArchive,
  useAreas,
  useLookups,
  useMcpAgents,
  useMe,
  usePatchArea,
  usePatchProject,
  useProjects,
  useRankProject,
  useTasks,
  useToday,
} from "../lib/queries";
import { useDesk } from "../stores/desk";
import { useUI } from "../stores/ui";
import { useAskAgent } from "./Composer";
import { Markdown } from "./Markdown";
import { PlanCard } from "./Proposals";
import { QuickAdd } from "./QuickAdd";
import { AREA_COLORS, AreaEditor, ProjectEditor } from "./RecordEditor";
import { Grip, dropWithin, markDropped, swallowDropClick, useRankSensors } from "./Sortable";
import { DeadlineField, TriagedButton } from "./TaskDetail";
import { Empty, type Group, RowsSkeleton, TaskGroups, usePageContext } from "./TaskList";
import { ProgressBar } from "./TaskMeta";
import { Waiting } from "./Waiting";
import {
  Dot,
  IconArchive,
  IconAssign,
  IconBack,
  IconBoard,
  IconCheck,
  IconDeadline,
  IconList,
  IconPlus,
  IconRepeat,
  STATUSES,
} from "./icons";

// The boards pull in more of dnd-kit; most visits never open them.
const Board = lazy(() => import("./Board").then((m) => ({ default: m.Board })));
const ProjectBoard = lazy(() => import("./Board").then((m) => ({ default: m.ProjectBoard })));

/** List or board, for the lists that have both; V switches too. */
function ViewToggle() {
  const board = useDesk((s) => s.board);
  const setBoard = useDesk((s) => s.setBoard);
  return (
    <div className="seg" role="group" aria-label="View">
      <button type="button" aria-pressed={!board} onClick={() => setBoard(false)}>
        <IconList size={14} />
        <span className="hidden min-[420px]:inline">List</span>
      </button>
      <button type="button" aria-pressed={board} onClick={() => setBoard(true)}>
        <IconBoard size={14} />
        <span className="hidden min-[420px]:inline">Board</span>
      </button>
    </div>
  );
}

/**
 * A list's frame: a fixed bar, then a list that scrolls. It is the main area, with the
 * agent's column beside it when that is open; on a phone it is the whole screen.
 */
export function PanelFrame({
  title,
  sub,
  back,
  actions,
  wide,
  children,
}: {
  title: React.ReactNode;
  sub?: React.ReactNode;
  /** A panel opened from another panel: where the back button goes. */
  back?: { label: string; to: string };
  actions?: React.ReactNode;
  /** Use the full width (boards). */
  wide?: boolean;
  children: React.ReactNode;
}) {
  const go = useGo();
  const hasAddLine = useUI((s) => Boolean(s.inlineQuickAdd));
  return (
    <>
      <header className="flex h-bar shrink-0 items-center gap-2 border-b border-line pl-4 pr-1.5 desk:gap-2.5 desk:pl-5 desk:pr-2.5">
        {back && (
          <button
            type="button"
            onClick={() => go(back.to)}
            className="-ml-2 flex h-11 items-center gap-1 rounded-md pl-1 pr-2 text-ui text-ink2 hover:bg-hover hover:text-ink desk:h-7"
          >
            <IconBack size={15} />
            {back.label}
          </button>
        )}
        <h1 className="min-w-0 shrink truncate text-title font-semibold tracking-[-0.01em] text-ink">
          {title}
        </h1>
        {sub && (
          <span className="hidden min-w-0 shrink-[99] truncate text-ui text-ink3 min-[420px]:inline">
            {sub}
          </span>
        )}
        <span className="flex-1" />
        {actions}
      </header>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <div className={wide ? "" : "mx-auto max-w-[920px]"}>
          {/* Under the list's add line when it has one (AddLine), else here. */}
          {!hasAddLine && <Waiting />}
          {children}
        </div>
      </div>
    </>
  );
}

/** The list's own add line, and under it what was added but is not saved yet. A phone
 * has the slate docked on every list instead of the line. */
function AddLine({ placeholder }: { placeholder?: string }) {
  if (useIsPhone()) return null;
  return (
    <>
      <div className="px-2 pt-2 desk:px-3">
        <QuickAdd variant="inline" placeholder={placeholder} />
      </div>
      <Waiting />
    </>
  );
}

/** A phone's rows drop their key, labels, and counts; everywhere else rows show everything. */
const useCompact = useIsPhone;

const isOpen = (t: Task) => t.status !== "done" && t.status !== "canceled";

const projectOpen = (p: Project) => p.status !== "done" && p.status !== "canceled";

/** Open projects whose target date, their deadline, falls on or before `last`, soonest first. */
function useProjectDeadlines(last: string | undefined): Project[] {
  const { areas, projects } = useLookups();
  if (!last) return [];
  return [...projects.values()]
    .filter(
      (p) => p.target_date && p.target_date <= last && projectOpen(p) && !isArchived(p, areas),
    )
    .sort((a, b) => (a.target_date ?? "").localeCompare(b.target_date ?? ""));
}

/** A project's deadline among the day's tasks: red once passed, amber in its last days. */
function ProjectDeadlineRow({ project, today }: { project: Project; today: string }) {
  const go = useGo();
  const due = project.target_date ?? today;
  return (
    <button
      type="button"
      onClick={() => go(`/projects/${project.id}`)}
      title={`Project deadline ${formatShort(due, today)}. Opens the project.`}
      className="flex min-h-[44px] w-full items-center gap-2 border-b border-line px-4 text-left hover:bg-hover desk:min-h-[36px] desk:px-5"
    >
      <IconDeadline size={14} className={`shrink-0 ${deadlineTone(due, today)}`} />
      <span className="min-w-0 flex-1 truncate text-body text-ink desk:text-ui">
        {project.name}
      </span>
      <span className="text-meta text-ink3">Project</span>
      <span className={`whitespace-nowrap text-meta ${deadlineTone(due, today)}`}>
        {formatDeadline(due, today)}
      </span>
    </button>
  );
}

function projectRows(projects: Project[], today: string) {
  return projects.length ? (
    <>
      {projects.map((p) => (
        <ProjectDeadlineRow key={p.id} project={p} today={today} />
      ))}
    </>
  ) : undefined;
}

export function TodayPanel() {
  const { data } = useAgenda();
  const compact = useCompact();
  const phone = useIsPhone();
  const showDone = useDesk((s) => s.todayDone);
  usePageContext({ dueToday: true }, []);
  const day = data?.days.find((d) => d.date === data.today);
  const todayTasks = day?.tasks ?? [];
  const open = todayTasks.filter(isOpen);
  // Completed on screen and not read back yet: these show whether or not done is on.
  const justDone = todayTasks.filter((t) => t.status === "done");
  // Everything finished today, from the activity log, so runs of habits and repeating
  // items count. A run's item is open again at its next date; a reopened item drops out.
  const listed = new Set([...(data?.overdue ?? []), ...open].map((t) => t.id));
  const finished = (day?.done ?? [])
    .map((f) => f.task)
    .filter((t) => !listed.has(t.id) && (t.status === "done" || (isOpen(t) && t.recurrence)));
  const allDone = [...finished, ...justDone.filter((t) => !finished.some((f) => f.id === t.id))];
  const runs = new Set(finished.filter(isOpen).map((t) => t.id));
  // Project deadlines that have passed, fall today, or are close enough to warn about.
  const deadlines = useProjectDeadlines(data && addDays(data.today, 2));
  return (
    <PanelFrame
      title="Today"
      sub={data ? formatLong(data.today) : undefined}
      actions={<DoneToggle count={allDone.length} />}
    >
      <AddLine />
      {/* A phone has no column for Slate beside the list, so the morning's plan leads Today
          until it is answered. */}
      {phone && (
        <div className="px-3 pb-3 empty:hidden">
          <PlanCard today={data?.today} waitingOnly />
        </div>
      )}
      {data ? (
        <TaskGroups
          compact={compact}
          groups={[
            { key: "overdue", title: "Overdue", tasks: data.overdue, tone: "red" },
            {
              key: "projects",
              title: "Project deadlines",
              tasks: [],
              extra: projectRows(deadlines, data.today),
            },
            {
              key: "today",
              title: "To do",
              tasks: open,
              hideDue: true,
              drop: { due_date: data.today },
              dropWhenEmpty: true,
            },
            {
              key: "done",
              title: "Done today",
              tasks: showDone ? allDone : justDone,
              hideDue: true,
              drop: { status: "done" },
              dropWhenEmpty: true,
              ran: (t) => runs.has(t.id),
            },
          ]}
          empty={
            <Empty
              title="All clear for today"
              body={phone ? "Add something below." : "Press C to add something."}
            />
          }
        />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

/** Show or hide what got done today under Today's open items. */
function DoneToggle({ count }: { count: number }) {
  const on = useDesk((s) => s.todayDone);
  return (
    <div className="seg">
      <button
        type="button"
        aria-pressed={on}
        aria-label="Show done today"
        title={on ? "Hide what you finished today" : "Show what you finished today"}
        onClick={() => useDesk.getState().setTodayDone(!on)}
      >
        <IconCheck size={14} />
        <span className="hidden min-[420px]:inline">Done</span>
        {count > 0 && <span className="tabular-nums text-ink3">{count}</span>}
      </button>
    </div>
  );
}

function GhostRow({ ghost, task }: { ghost: Ghost; task: Task | undefined }) {
  return (
    <button
      type="button"
      onClick={() => useUI.getState().openDetail(ghost.task_id)}
      title="A later run of a repeating item. Opens the item."
      className="flex min-h-[44px] w-full items-center gap-2 border-b border-dashed border-line px-4 text-left opacity-60 hover:opacity-90 desk:min-h-[36px] desk:px-5"
    >
      <span className="h-[14px] w-[14px] shrink-0 rounded-full border border-dashed border-ink3" />
      <span className="min-w-0 flex-1 truncate text-body italic text-ink2 desk:text-ui">
        {task?.title ?? "Repeating item"}
      </span>
      <span className="inline-flex items-center gap-1 text-meta text-ink3">
        <IconRepeat size={12} />
        {task?.recurrence?.text ?? "repeats"}
      </span>
    </button>
  );
}

function dayTitle(date: string, today: string) {
  const delta = diffDays(date, today);
  return (
    <>
      {delta === 0 ? "Today" : delta === 1 ? "Tomorrow" : weekdayName(date)}
      <span className="font-normal text-ink3">
        {monthName(date, true)} {Number(date.slice(8))}
      </span>
    </>
  );
}

export function UpcomingPanel() {
  const { data } = useAgenda(21);
  const compact = useCompact();
  usePageContext({}, []);
  const byId = new Map<string, Task>();
  for (const t of data?.overdue ?? []) byId.set(t.id, t);
  for (const d of data?.days ?? []) for (const t of d.tasks) byId.set(t.id, t);
  const last = data?.days[data.days.length - 1]?.date;
  const deadlines = useProjectDeadlines(last);
  const groups: Group[] = data
    ? [
        {
          key: "overdue",
          title: "Overdue",
          tasks: data.overdue,
          tone: "red",
          extra: projectRows(
            deadlines.filter((p) => (p.target_date ?? "") < data.today),
            data.today,
          ),
        },
        ...data.days.map((d) => {
          const due = projectRows(
            deadlines.filter((p) => p.target_date === d.date),
            data.today,
          );
          return {
            key: d.date,
            title: dayTitle(d.date, data.today),
            tasks: d.tasks,
            hideDue: true,
            drop: { due_date: d.date },
            // An empty day this week is a place to drop; later ones would make the list jump.
            dropWhenEmpty: diffDays(d.date, data.today) < 7,
            extra:
              due || d.ghosts.length ? (
                <>
                  {due}
                  {d.ghosts.map((g) => (
                    <GhostRow key={`${g.task_id}-${g.date}`} ghost={g} task={byId.get(g.task_id)} />
                  ))}
                </>
              ) : undefined,
          };
        }),
      ]
    : [];
  return (
    <PanelFrame
      title="Upcoming"
      sub={data && last ? `${formatShort(data.today)} to ${formatShort(last, data.today)}` : ""}
    >
      <AddLine placeholder="Add a task: Book flights fri #home" />
      {data ? <TaskGroups groups={groups} compact={compact} statusTargets /> : <RowsSkeleton />}
    </PanelFrame>
  );
}

/** What Suggest asks the agent: shape each Triage item, by the owner's rules. */
export const SUGGEST = "Suggest how to shape each item in my Triage into a clear task, by my rules";

/** The Triage queue: raw captures meant to become tasks, oldest first. */
export function useTriage() {
  // Filtered here too, so a capture leaves at once when it is marked triaged.
  return useTasks(LISTS.triage).data?.filter((t) => t.needs_triage);
}

/** A subtask shows with its parent's group; anything else needs a project or area. */
const hasHome = (t: Task) => Boolean(t.project_id || t.area_id || t.parent_id);

/** Who to show in All items: anyone, nobody yet, you, or one agent. */
function AssigneeFilter() {
  const value = useUI((s) => s.assigneeFilter);
  const me = useMe().data;
  const agents = useMcpAgents().data ?? [];
  return (
    <label className="flex items-center gap-0.5 text-meta text-ink3">
      <IconAssign size={14} />
      <span className="sr-only">Assignee</span>
      <select
        value={value ?? ""}
        onChange={(e) => useUI.getState().setAssigneeFilter(e.target.value || null)}
        className={`h-11 max-w-[11rem] truncate rounded-md bg-transparent px-1 text-ui outline-none hover:bg-hover desk:h-7 ${
          value ? "font-medium text-ink" : "text-ink2"
        }`}
      >
        <option value="">Anyone</option>
        <option value="unassigned">Unassigned</option>
        {me && <option value={`user:${me.id}`}>{me.name} (you)</option>}
        {agents.length > 0 && (
          <optgroup label="Agents">
            {agents.map((a) => (
              <option key={a.id} value={`agent:${a.id}`}>
                {a.name}
              </option>
            ))}
          </optgroup>
        )}
      </select>
    </label>
  );
}

export function AllPanel() {
  const assignee = useUI((s) => s.assigneeFilter);
  const board = useDesk((s) => s.board);
  const setBoard = useDesk((s) => s.setBoard);
  const today = useToday();
  // An assignee's items include subtasks: they are assigned on their own.
  const listQuery = assignee ? { assignee, sort: "rank" as const } : LISTS.all;
  const { data } = useTasks(listQuery, !board);
  const since = today ? doneSince(today) : "";
  const boardQuery = {
    ...LISTS.allBoard(since),
    ...(assignee ? { assignee, top_level: false } : {}),
  };
  const boardTasks = useTasks(boardQuery, board && Boolean(today)).data;
  const compact = useCompact();
  usePageContext({ toggleView: () => setBoard(!board) }, [board]);
  return (
    <PanelFrame
      wide={board}
      title="All items"
      sub={data && !board ? `${data.length} open` : undefined}
      actions={
        <>
          <AssigneeFilter />
          <ViewToggle />
        </>
      }
    >
      <div className={board ? "max-w-[620px]" : ""}>
        <AddLine />
      </div>
      {board ? (
        boardTasks ? (
          <Suspense fallback={<RowsSkeleton />}>
            <Board tasks={boardTasks} order="overall" />
          </Suspense>
        ) : (
          <RowsSkeleton />
        )
      ) : data ? (
        <TaskGroups
          compact={compact}
          rank="overall"
          groups={[
            ...STATUSES.filter((s) => s.value !== "done" && s.value !== "canceled").map((s) => ({
              key: s.value,
              title: s.label,
              tasks: data.filter((t) => t.status === s.value && hasHome(t)),
              drop: { status: s.value },
              dropWhenEmpty: true,
            })),
            // Having no home is fine for a finished task: they gather here, uncounted.
            {
              key: "none",
              title: "No project",
              hideCount: true,
              tasks: data.filter((t) => !hasHome(t)),
            },
          ]}
          empty={
            assignee ? (
              <Empty title="Nothing assigned" body="No open items match this assignee." />
            ) : (
              <Empty title="Nothing open" body="Add the first item above." />
            )
          }
        />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

/**
 * Make a project by hand: a name, and the area it belongs to (an existing one, a new
 * one, or none). The agent and MCP clients make projects too; this is the way without them.
 */
function NewProject() {
  const qc = useQueryClient();
  const go = useGo();
  const areas = useAreas().data ?? [];
  const [name, setName] = useState("");
  const [area, setArea] = useState("");
  const [areaName, setAreaName] = useState("");
  const [deadline, setDeadline] = useState("");
  const [busy, setBusy] = useState(false);
  const ready = name.trim() !== "" && (area !== "new" || areaName.trim() !== "");
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      let areaId = area && area !== "new" ? area : null;
      if (area === "new") {
        const made = await api.createArea({
          name: areaName.trim(),
          color: AREA_COLORS[areas.length % AREA_COLORS.length],
          position: areas.length,
        });
        areaId = made.id;
      }
      const project = await api.createProject({
        name: name.trim(),
        area_id: areaId,
        target_date: deadline >= "2000-01-01" ? deadline : null,
      });
      setName("");
      setAreaName("");
      setDeadline("");
      setArea(areaId ?? "");
      useUI.getState().toast({
        message: `Created ${project.name}`,
        action: { label: "Open", run: () => go(`/projects/${project.id}`) },
      });
    } catch (err) {
      useUI.getState().toast({
        tone: "error",
        message: err instanceof Error ? err.message : "Could not create the project",
      });
    } finally {
      setBusy(false);
      qc.invalidateQueries({ queryKey: qk.areas });
      qc.invalidateQueries({ queryKey: qk.projects });
    }
  };
  return (
    <form
      className="px-2 pt-2 desk:px-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="group relative flex items-center">
        <span className="pointer-events-none absolute left-3 text-ink3 group-focus-within:text-ink">
          <IconPlus size={16} />
        </span>
        <input
          value={name}
          maxLength={200}
          onChange={(e) => setName(e.target.value)}
          aria-label="New project name"
          placeholder="New project: Kitchen remodel"
          className="h-11 w-full rounded-md border border-transparent pl-9 pr-3 text-body outline-none hover:border-line focus:border-line2 focus:bg-panel desk:h-[42px]"
        />
      </div>
      {name.trim() !== "" && (
        <div className="flex flex-wrap items-center gap-2 pb-1 pl-9 pr-1 pt-1.5">
          <select
            aria-label="Area"
            value={area}
            onChange={(e) => setArea(e.target.value)}
            className="field h-10 w-auto max-w-[11rem] desk:h-8"
          >
            <option value="">No area</option>
            {areas.map((a) => (
              <option key={a.id} value={a.id}>
                In {a.name}
              </option>
            ))}
            <option value="new">In a new area…</option>
          </select>
          {area === "new" && (
            <input
              value={areaName}
              maxLength={200}
              // biome-ignore lint/a11y/noAutofocus: opened by choosing a new area, to name it
              autoFocus
              onChange={(e) => setAreaName(e.target.value)}
              aria-label="New area name"
              placeholder="Area name, such as Home"
              className="field h-10 min-w-0 flex-1 basis-[140px] desk:h-8"
            />
          )}
          <label className="field inline-flex h-10 w-auto items-center gap-1.5 desk:h-8">
            <IconDeadline size={14} className="text-ink3" />
            <input
              type="date"
              aria-label="Deadline"
              title="The day this project should be done by. Optional."
              value={deadline}
              onChange={(e) => setDeadline(e.target.value)}
              className={`bg-transparent outline-none ${deadline ? "text-ink" : "text-ink3"}`}
            />
          </label>
          <span className="flex-1" />
          <button type="submit" className="btn-primary btn-sm" disabled={!ready || busy}>
            Create project
          </button>
        </div>
      )}
    </form>
  );
}

/** A project in the Projects list: drag it within its area (long press on a phone). */
function ProjectRow({ project: p }: { project: Project }) {
  const go = useGo();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: p.id });
  const { onKeyDown, ...pointer } = listeners ?? {};
  return (
    <div
      ref={setNodeRef}
      {...pointer}
      onClickCapture={swallowDropClick}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`group relative ${isDragging ? "z-10 shadow-[var(--shadow)]" : ""}`}
    >
      <span className="absolute inset-y-0 left-[3px] z-[1] hidden w-[15px] items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 desk:flex">
        <Grip
          ref={setActivatorNodeRef}
          {...attributes}
          onKeyDown={onKeyDown as React.KeyboardEventHandler<HTMLSpanElement>}
          label={`Reorder ${p.name}`}
          className="h-6 w-[15px]"
        />
      </span>
      <button
        type="button"
        onClick={() => go(`/projects/${p.id}`)}
        className="flex h-11 w-full select-none items-center gap-3 border-b border-line/70 bg-panel px-4 text-left hover:bg-hover desk:px-5"
      >
        <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{p.name}</span>
        <span className="text-meta text-ink3">
          {p.status === "active" ? `${p.open_count} open` : PROJECT_STATUS_LABEL[p.status]}
        </span>
        <span className="hidden text-meta text-ink3 min-[420px]:inline">
          <ProgressBar done={p.progress_done} total={p.progress_total} />
        </span>
      </button>
    </div>
  );
}

const PROJECT_STATUS_LABEL: Record<Project["status"], string> = {
  planned: "Planned",
  active: "Active",
  paused: "Paused",
  done: "Done",
  canceled: "Canceled",
};

export function ProjectsPanel() {
  const lookups = useLookups();
  const gotProjects = useProjects().isSuccess;
  const gotAreas = useAreas().isSuccess;
  const loaded = gotProjects && gotAreas;
  const patchArea = usePatchArea();
  const [editing, setEditing] = useState<string | null>(null);
  const editingArea = editing ? lookups.areas.get(editing) : undefined;
  const rankProject = useRankProject();
  const sensors = useRankSensors();
  const board = useDesk((s) => s.board);
  const setBoard = useDesk((s) => s.setBoard);
  usePageContext({ toggleView: () => setBoard(!board) }, [board]);
  const go = useGo();
  const areas = [...lookups.areas.values()].filter((a) => !a.archived_at);
  const projects = [...lookups.projects.values()].filter((p) => !isArchived(p, lookups.areas));
  const archivedCount = [...lookups.areas.values(), ...lookups.projects.values()].filter(
    (x) => x.archived_at,
  ).length;
  const loose = projects.filter((p) => !p.area_id);
  const sections = [
    ...areas.map((a) => ({ key: a.id, name: a.name, color: a.color, description: a.description })),
    ...(loose.length
      ? [{ key: "", name: "No area", color: "rgb(var(--ink3))", description: undefined }]
      : []),
  ];
  return (
    <PanelFrame
      wide={board}
      title="Projects"
      sub={projects.length ? `${projects.length} in all` : undefined}
      actions={<ViewToggle />}
    >
      <div className={board ? "max-w-[620px]" : ""}>
        <NewProject />
      </div>
      {board && loaded && projects.length > 0 && (
        <Suspense fallback={<RowsSkeleton rows={4} />}>
          <ProjectBoard projects={projects} />
        </Suspense>
      )}
      {!loaded ? (
        <RowsSkeleton rows={4} />
      ) : (
        projects.length === 0 && (
          <Empty
            title="No projects yet"
            body="A project gathers the items for one outcome. Name the first one above; areas such as Home or Work group them."
          />
        )
      )}
      {!board && (
        <DndContext
          sensors={sensors}
          onDragCancel={markDropped}
          onDragEnd={(e) => {
            markDropped();
            const moved = projects.find((p) => p.id === e.active.id);
            const mates = projects.filter((p) => p.area_id === moved?.area_id).map((p) => p.id);
            const to = dropWithin(mates, e);
            if (moved && to) rankProject.mutate({ id: moved.id, to });
          }}
        >
          {sections.map((area) => {
            const own = projects.filter((p) => (p.area_id ?? "") === area.key);
            return (
              <section key={area.key} className="mt-5 first:mt-2">
                <div className="flex flex-wrap items-center gap-x-2 border-b border-line px-4 pb-1.5 desk:px-5">
                  <h2 className="flex min-w-0 items-center gap-2 text-ui font-semibold">
                    <Dot color={area.color} />
                    {area.name}
                  </h2>
                  {area.key && (
                    <button
                      type="button"
                      aria-label={`Edit ${area.name}`}
                      title="Edit the area's name, color, and description"
                      onClick={() => setEditing(area.key)}
                      className="btn-ghost -my-1.5 h-10 px-2 text-meta text-ink3 desk:h-7"
                    >
                      Edit
                    </button>
                  )}
                  {area.description !== undefined && (
                    <DescriptionField
                      compact
                      value={area.description}
                      label={`${area.name} description`}
                      placeholder="What belongs in this area, such as the house, repairs, and bills"
                      onSave={(description) =>
                        patchArea.mutate({ id: area.key, patch: { description } })
                      }
                    />
                  )}
                  {area.key && (
                    <ArchiveButton kind="area" id={area.key} name={area.name} archived={false} />
                  )}
                </div>
                <SortableContext
                  items={own.map((p) => p.id)}
                  strategy={verticalListSortingStrategy}
                >
                  {own.map((p) => (
                    <ProjectRow key={p.id} project={p} />
                  ))}
                </SortableContext>
                {!own.length && (
                  <p className="px-4 py-2.5 text-meta text-ink3 desk:px-5">
                    No projects in this area yet.
                  </p>
                )}
              </section>
            );
          })}
        </DndContext>
      )}
      {loaded && archivedCount > 0 && (
        <div className="px-2 pb-6 pt-5 desk:px-3">
          <button type="button" className="btn-ghost btn-sm" onClick={() => go("/archived")}>
            <IconArchive size={14} />
            Archived
            <span className="tabular-nums text-ink3">{archivedCount}</span>
          </button>
        </div>
      )}
      {editingArea && <AreaEditor area={editingArea} onClose={() => setEditing(null)} />}
    </PanelFrame>
  );
}

/**
 * Archive or unarchive a project or an area. Nothing inside changes: its items keep their
 * status and history, and the toast has Undo. `labeled` shows the word beside the icon.
 */
function ArchiveButton({
  kind,
  id,
  name,
  archived,
  labeled,
}: {
  kind: "project" | "area";
  id: string;
  name: string;
  archived: boolean;
  labeled?: boolean;
}) {
  const archive = useArchive();
  const verb = archived ? "Unarchive" : "Archive";
  const what = kind === "area" ? "it, its projects, and their items" : "it and its items";
  return (
    <button
      type="button"
      onClick={() => archive(kind, id, name, !archived)}
      className={labeled ? "btn-ghost btn-sm" : "icon-btn"}
      aria-label={`${verb} ${name}`}
      title={
        archived
          ? `Unarchive: bring back ${what} as they were.`
          : `Archive: hide ${what} from your lists. Nothing is deleted.`
      }
    >
      <IconArchive size={14} />
      {labeled && <span className="hidden min-[420px]:inline">{verb}</span>}
    </button>
  );
}

/** Why an archived project, or a project in an archived area, is out of your lists. */
function ArchivedNote({ project, area }: { project: Project; area?: Area }) {
  const own = Boolean(project.archived_at);
  const hider = own ? project : area;
  if (!hider?.archived_at) return null;
  return (
    <div className="mx-4 mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-line bg-ink/[0.03] px-3 py-2 text-ui text-ink2 desk:mx-5">
      <IconArchive size={14} className="shrink-0 text-ink3" />
      <span className="min-w-0 flex-1">
        {own
          ? `Archived ${formatRelative(hider.archived_at)}. `
          : `In ${hider.name}, archived ${formatRelative(hider.archived_at)}. `}
        Its items stay here, out of Today, Upcoming, and your other lists.
      </span>
      <ArchiveButton
        kind={own ? "project" : "area"}
        id={hider.id}
        name={hider.name}
        archived
        labeled
      />
    </div>
  );
}

/** Archived areas and projects: out of the sidebar and every list, kept here with their items. */
export function ArchivedPanel() {
  const lookups = useLookups();
  const compact = useCompact();
  const loaded = useProjects().isSuccess && useAreas().isSuccess;
  const { data: tasks } = useTasks(LISTS.archived);
  const newest = (a: { archived_at: string | null }, b: { archived_at: string | null }) =>
    (b.archived_at ?? "").localeCompare(a.archived_at ?? "");
  const areas = [...lookups.areas.values()].filter((a) => a.archived_at).sort(newest);
  const projects = [...lookups.projects.values()];
  // Archived projects in an active area (or none); those in an archived area sit under it.
  const loose = projects
    .filter((p) => p.archived_at && !lookups.areas.get(p.area_id ?? "")?.archived_at)
    .sort(newest);
  // Items filed to an archived area itself; a project's items are on its page.
  const filed: Group[] = areas.map((area) => ({
    key: `area-${area.id}`,
    title: `Filed to ${area.name}`,
    tasks: (tasks ?? []).filter((t) => !t.project_id && t.area_id === area.id),
  }));
  return (
    <PanelFrame title="Archived" back={{ label: "Projects", to: "/projects" }}>
      {!loaded ? (
        <RowsSkeleton rows={3} />
      ) : areas.length + loose.length === 0 ? (
        <Empty
          title="Nothing archived"
          body="Archive a project or an area to hide it and its items from your lists. Nothing is deleted."
        />
      ) : (
        <>
          {areas.map((area) => (
            <section key={area.id} className="mt-5 first:mt-2">
              <div className="flex items-center gap-2 border-b border-line px-4 pb-1.5 desk:px-5">
                <h2 className="flex min-w-0 flex-1 items-center gap-2 text-ui font-semibold">
                  <Dot color={area.color} />
                  <span className="truncate">{area.name}</span>
                  <span className="shrink-0 font-normal text-ink3">
                    Area · archived {formatRelative(area.archived_at ?? "")}
                  </span>
                </h2>
                <ArchiveButton kind="area" id={area.id} name={area.name} archived labeled />
              </div>
              {projects
                .filter((p) => p.area_id === area.id)
                .map((p) => (
                  <ArchivedProjectRow key={p.id} project={p} />
                ))}
            </section>
          ))}
          {loose.length > 0 && (
            <section className="mt-5 first:mt-2">
              <h2 className="border-b border-line px-4 pb-1.5 text-ui font-semibold desk:px-5">
                Projects
              </h2>
              {loose.map((p) => (
                <ArchivedProjectRow key={p.id} project={p} unarchive />
              ))}
            </section>
          )}
          <div className="mt-3">
            <TaskGroups groups={filed} hideWhere compact={compact} />
          </div>
        </>
      )}
    </PanelFrame>
  );
}

function ArchivedProjectRow({ project: p, unarchive }: { project: Project; unarchive?: boolean }) {
  const go = useGo();
  const area = useLookups().areas.get(p.area_id ?? "");
  return (
    <div className="flex h-11 items-center gap-2 border-b border-line/70 bg-panel pr-2 desk:pr-3">
      <button
        type="button"
        onClick={() => go(`/projects/${p.id}`)}
        className="flex h-full min-w-0 flex-1 items-center gap-3 px-4 text-left hover:bg-hover desk:px-5"
      >
        <Dot color={p.color ?? area?.color ?? "rgb(var(--ink3))"} size={7} />
        <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{p.name}</span>
        <span className="text-meta text-ink3">
          {p.open_count} open
          {unarchive && area ? ` · ${area.name}` : ""}
          {p.archived_at ? ` · archived ${formatRelative(p.archived_at)}` : ""}
        </span>
      </button>
      {unarchive && <ArchiveButton kind="project" id={p.id} name={p.name} archived />}
    </div>
  );
}

export function ProjectPanel({ id }: { id: string }) {
  const lookups = useLookups();
  const today = useToday();
  const compact = useCompact();
  const board = useDesk((s) => s.board);
  const setBoard = useDesk((s) => s.setBoard);
  const project = lookups.projects.get(id);
  const patchProject = usePatchProject();
  const [editing, setEditing] = useState(false);
  const area = project?.area_id ? lookups.areas.get(project.area_id) : undefined;
  const { data: tasks } = useTasks(LISTS.project(id));
  usePageContext(
    {
      projectId: id,
      areaId: null,
      toggleView: () => setBoard(!board),
      editProject: () => setEditing(true),
    },
    [id, board],
  );

  const open = (tasks ?? []).filter(isOpen);
  const closed = (tasks ?? []).filter((t) => !isOpen(t));
  const groups: Group[] = [
    ...STATUSES.filter((s) => s.value !== "done" && s.value !== "canceled").map((s) => ({
      key: s.value,
      title: s.label,
      tasks: open.filter((t) => t.status === s.value && !t.recurrence),
      drop: { status: s.value },
      dropWhenEmpty: true,
    })),
    { key: "recurring", title: "Recurring", tasks: open.filter((t) => t.recurrence) },
    {
      key: "closed",
      title: "Done and canceled",
      tasks: closed,
      fixed: true,
      drop: { status: "done" },
    },
  ];

  return (
    <PanelFrame
      wide={board}
      title={project?.name ?? <span className="skel inline-block h-4 w-36 align-middle" />}
      sub={area?.name}
      actions={
        <>
          {project && (
            <button
              type="button"
              onClick={() => setEditing(true)}
              title={`Edit the project's name, area, status, and more (${keyLabels("shift+e").join(" ")})`}
              className="btn-ghost h-10 desk:h-7 desk:text-meta"
            >
              Edit
            </button>
          )}
          {/* Once archived, the note under the bar has Unarchive. */}
          {project && !isArchived(project, lookups.areas) && (
            <ArchiveButton
              kind="project"
              id={project.id}
              name={project.name}
              archived={false}
              labeled
            />
          )}
          <ViewToggle />
        </>
      }
    >
      {project && <ArchivedNote project={project} area={area} />}
      <div className="flex min-h-[52px] flex-wrap items-center gap-x-4 gap-y-1 px-4 pt-3 text-ui text-ink2 desk:px-5">
        {project && (
          <>
            <ProgressBar done={project.progress_done} total={project.progress_total} />
            <span className="-my-1 inline-flex items-center gap-1">
              <DeadlineField
                value={project.target_date}
                open={projectOpen(project)}
                today={today}
                title="The project's deadline: the day it should be done by. Shows on Today and Upcoming."
                onSave={(target_date) =>
                  patchProject.mutate({ id: project.id, patch: { target_date } })
                }
              />
            </span>
            <DescriptionField
              value={project.description}
              label="Project description"
              placeholder="Describe this project: what it is for and what belongs in it"
              onSave={(description) =>
                patchProject.mutate({ id: project.id, patch: { description } })
              }
              className="-mx-2 w-[calc(100%+16px)] pb-1"
            />
          </>
        )}
      </div>
      <div className={board ? "max-w-[620px]" : ""}>
        <AddLine placeholder={project ? `Add to ${project.name}: Call Sam fri p2` : undefined} />
      </div>
      {tasks ? (
        board ? (
          <Suspense fallback={<RowsSkeleton />}>
            <Board tasks={tasks} order="project" />
          </Suspense>
        ) : (
          <TaskGroups
            groups={groups}
            hideWhere
            rank="project"
            compact={compact}
            empty={<Empty title="Nothing here yet" body="Add the first item above." />}
          />
        )
      ) : (
        <RowsSkeleton />
      )}
      {editing && project && <ProjectEditor project={project} onClose={() => setEditing(false)} />}
    </PanelFrame>
  );
}

/**
 * The owner's free text about an area or project, in Markdown: tap to write, and it saves
 * when the box loses focus. The agents read it when they file items. `compact` sits in a
 * heading row: empty, it is a small "Add a description" link at the row's end.
 */
function DescriptionField({
  value,
  label,
  placeholder,
  onSave,
  compact,
  className = "",
}: {
  value: string;
  label: string;
  placeholder: string;
  onSave: (value: string) => void;
  compact?: boolean;
  className?: string;
}) {
  const phone = useIsPhone();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.max(88, el.scrollHeight)}px`;
    }
  });
  const save = () => {
    setEditing(false);
    const next = draft.trim();
    if (next !== value.trim()) onSave(next);
  };
  const edit = () => {
    setDraft(value);
    setEditing(true);
  };
  if (compact && !editing && !value.trim()) {
    return (
      <button
        type="button"
        aria-label={`Add ${label.toLowerCase()}`}
        onClick={edit}
        className="-mr-2 ml-auto h-8 rounded px-2 text-meta text-ink3 hover:bg-hover hover:text-ink2"
      >
        Add a description
      </button>
    );
  }
  return (
    <div className={compact ? "-mx-2 basis-full" : className}>
      {editing ? (
        <div className="px-2 py-1">
          <textarea
            ref={ref}
            // biome-ignore lint/a11y/noAutofocus: opened by a tap to write
            autoFocus
            value={draft}
            aria-label={label}
            placeholder={placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
                e.preventDefault();
                e.stopPropagation();
                e.currentTarget.blur();
              }
            }}
            className="block w-full max-w-[68ch] resize-none rounded-md bg-hover/60 p-2.5 font-serif text-body leading-[22px] text-ink outline-none"
          />
          <p className="mt-1 text-meta text-ink3">
            Markdown. The agents read it to file items.{" "}
            {phone
              ? "Saved when you leave the box."
              : `Esc or ${keyLabels("mod+enter").join(" ")} to save.`}
          </p>
        </div>
      ) : (
        <button
          type="button"
          aria-label={value.trim() ? `Edit ${label.toLowerCase()}` : undefined}
          onClick={edit}
          className="block w-full rounded-md px-2 py-1 text-left hover:bg-hover/60"
        >
          {value.trim() ? (
            <div className="md max-w-[68ch] !text-body !leading-[22px] !text-ink2">
              <Markdown>{value}</Markdown>
            </div>
          ) : (
            <span className="font-serif text-body text-ink3">{placeholder}</span>
          )}
        </button>
      )}
    </div>
  );
}

/**
 * Raw captures meant to become tasks. Each one waits here until it is shaped into a real
 * task (a clear title, a home, a date) and marked triaged, or deleted.
 */
export function TriagePanel() {
  const data = useTriage();
  const compact = useCompact();
  const phone = useIsPhone();
  const ask = useAskAgent();
  usePageContext({ needsTriage: true }, []);
  return (
    <PanelFrame
      title="Triage"
      sub={data ? `${data.length} to triage` : undefined}
      actions={
        data && data.length > 0 ? (
          <button
            type="button"
            className={phone ? "btn-ghost btn-sm mr-1.5 font-medium" : "btn btn-sm"}
            title="Slate suggests a clearer title, a project or area, labels, and a date for each, by the rules in How I work"
            onClick={() => ask(SUGGEST)}
          >
            <span className="caret" />
            Suggest
          </button>
        ) : undefined
      }
    >
      <AddLine placeholder="Capture anything: new items wait here until they are clear tasks" />
      {data ? (
        <TaskGroups
          compact={compact}
          groups={[{ key: "triage", tasks: data, trailing: (t) => <TriagedButton task={t} /> }]}
          empty={
            <Empty
              title="Nothing to triage"
              body="New items without a project or area land here until you shape them."
            />
          }
        />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}
