import { DndContext } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useQueryClient } from "@tanstack/react-query";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { useIsPhone } from "../hooks/useMedia";
import { type Ghost, type Project, type Task, api } from "../lib/api";
import {
  diffDays,
  doneSince,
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
  qk,
  useAgenda,
  useAreas,
  useCreateTask,
  useItemTypes,
  useLookups,
  useMcpAgents,
  useMe,
  usePatchArea,
  usePatchProject,
  usePatchTask,
  useProjects,
  useRankProject,
  useTask,
  useTasks,
  useToday,
} from "../lib/queries";
import { useDesk } from "../stores/desk";
import { useUI } from "../stores/ui";
import { useAskAgent } from "./Composer";
import { TYPE_COLORS, TypeTile, plural } from "./ItemType";
import { Markdown } from "./Markdown";
import { QuickAdd } from "./QuickAdd";
import { Grip, dropWithin, markDropped, swallowDropClick, useRankSensors } from "./Sortable";
import { MakeTaskButton, TasksFromNote } from "./TaskDetail";
import { Empty, type Group, RowsSkeleton, TaskGroups, usePageContext } from "./TaskList";
import { ProgressBar } from "./TaskMeta";
import {
  Dot,
  IconAssign,
  IconBack,
  IconBoard,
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
        <div className={wide ? "" : "mx-auto max-w-[920px]"}>{children}</div>
      </div>
    </>
  );
}

/** The list's own add line. A phone has the slate docked on every list instead. */
function AddLine({ placeholder }: { placeholder?: string }) {
  if (useIsPhone()) return null;
  return (
    <div className="px-2 pt-2 desk:px-3">
      <QuickAdd variant="inline" placeholder={placeholder} />
    </div>
  );
}

/** A phone's rows drop their key, labels, and counts; everywhere else rows show everything. */
const useCompact = useIsPhone;

const isOpen = (t: Task) => t.status !== "done" && t.status !== "canceled";

export function TodayPanel() {
  const { data } = useAgenda();
  const compact = useCompact();
  const phone = useIsPhone();
  usePageContext({ dueToday: true }, []);
  const todayTasks = data?.days.find((d) => d.date === data.today)?.tasks ?? [];
  const open = todayTasks.filter(isOpen);
  const done = todayTasks.filter((t) => t.status === "done");
  return (
    <PanelFrame title="Today" sub={data ? formatLong(data.today) : undefined}>
      <AddLine />
      {data ? (
        <TaskGroups
          compact={compact}
          groups={[
            { key: "overdue", title: "Overdue", tasks: data.overdue, tone: "red" },
            { key: "today", title: "To do", tasks: open, hideDue: true },
            { key: "done", title: "Done today", tasks: done, hideDue: true },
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
  const groups: Group[] = data
    ? [
        { key: "overdue", title: "Overdue", tasks: data.overdue, tone: "red" },
        ...data.days.map((d) => ({
          key: d.date,
          title: dayTitle(d.date, data.today),
          tasks: d.tasks,
          hideDue: true,
          extra: d.ghosts.length ? (
            <>
              {d.ghosts.map((g) => (
                <GhostRow key={`${g.task_id}-${g.date}`} ghost={g} task={byId.get(g.task_id)} />
              ))}
            </>
          ) : undefined,
        })),
      ]
    : [];
  return (
    <PanelFrame
      title="Upcoming"
      sub={data && last ? `${formatShort(data.today)} to ${formatShort(last, data.today)}` : ""}
    >
      <AddLine placeholder="Add a task: Book flights fri #home" />
      {data ? <TaskGroups groups={groups} compact={compact} /> : <RowsSkeleton />}
    </PanelFrame>
  );
}

/** Inbox items are the actionable ones with no home yet; notes have their own list. */
export function useInbox() {
  const { data } = useTasks(LISTS.inbox);
  const types = useItemTypes().data;
  if (!data) return undefined;
  const passive = new Set((types ?? []).filter((t) => !t.actionable).map((t) => t.key));
  return data
    .filter((t) => !passive.has(t.kind))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function InboxPanel() {
  const data = useInbox();
  const compact = useCompact();
  const go = useGo();
  const ask = useAskAgent();
  const phone = useIsPhone();
  usePageContext({ projectId: null, areaId: null }, []);
  return (
    <PanelFrame
      title="Inbox"
      sub={data ? `${data.length} to file` : undefined}
      actions={
        data && data.length > 0 ? (
          <button
            type="button"
            className={phone ? "btn-ghost btn-sm mr-1.5 font-medium" : "btn btn-sm"}
            title="Slate files these by the rules in How I work"
            onClick={() => ask("Triage my Inbox by my rules")}
          >
            <span className="caret" />
            Triage
          </button>
        ) : (
          <button type="button" className="btn-ghost btn-sm" onClick={() => go("/review")}>
            Review queue
          </button>
        )
      }
    >
      <AddLine />
      {data ? (
        <TaskGroups
          compact={compact}
          groups={[{ key: "inbox", tasks: data }]}
          empty={<Empty title="Inbox zero" body="New items without a project land here." />}
        />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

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
  const types = useItemTypes().data ?? [];
  const passive = new Set(types.filter((t) => !t.actionable).map((t) => t.key));
  const actionable = (data ?? []).filter((t) => !passive.has(t.kind));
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
            <Board tasks={boardTasks.filter((t) => !passive.has(t.kind))} order="overall" />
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
              tasks: actionable.filter((t) => t.status === s.value),
            })),
            ...types
              .filter((t) => !t.actionable)
              .map((t) => ({
                key: `kind-${t.key}`,
                title: plural(t),
                tasks: (data ?? []).filter((x) => x.kind === t.key),
                fixed: true,
              })),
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
          color: TYPE_COLORS[areas.length % TYPE_COLORS.length],
          position: areas.length,
        });
        areaId = made.id;
      }
      const project = await api.createProject({ name: name.trim(), area_id: areaId });
      setName("");
      setAreaName("");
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
  const rankProject = useRankProject();
  const sensors = useRankSensors();
  const board = useDesk((s) => s.board);
  const setBoard = useDesk((s) => s.setBoard);
  usePageContext({ toggleView: () => setBoard(!board) }, [board]);
  const areas = [...lookups.areas.values()];
  const projects = [...lookups.projects.values()];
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
            if (!own.length) return null;
            return (
              <section key={area.key} className="mt-5 first:mt-2">
                <div className="flex flex-wrap items-center gap-x-2 border-b border-line px-4 pb-1.5 desk:px-5">
                  <h2 className="flex min-w-0 items-center gap-2 text-ui font-semibold">
                    <Dot color={area.color} />
                    {area.name}
                  </h2>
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
                </div>
                <SortableContext
                  items={own.map((p) => p.id)}
                  strategy={verticalListSortingStrategy}
                >
                  {own.map((p) => (
                    <ProjectRow key={p.id} project={p} />
                  ))}
                </SortableContext>
              </section>
            );
          })}
        </DndContext>
      )}
    </PanelFrame>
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
  const area = project?.area_id ? lookups.areas.get(project.area_id) : undefined;
  const { data: tasks } = useTasks(LISTS.project(id));
  usePageContext({ projectId: id, areaId: null, toggleView: () => setBoard(!board) }, [id, board]);

  const open = (tasks ?? []).filter(isOpen);
  const closed = (tasks ?? []).filter((t) => !isOpen(t));
  const groups: Group[] = [
    ...STATUSES.filter((s) => s.value !== "done" && s.value !== "canceled").map((s) => ({
      key: s.value,
      title: s.label,
      tasks: open.filter((t) => t.status === s.value && !t.recurrence),
    })),
    { key: "recurring", title: "Recurring", tasks: open.filter((t) => t.recurrence) },
    { key: "closed", title: "Done and canceled", tasks: closed, fixed: true },
  ];
  const days = project?.target_date && today ? diffDays(project.target_date, today) : null;

  return (
    <PanelFrame
      wide={board}
      title={project?.name ?? <span className="skel inline-block h-4 w-36 align-middle" />}
      sub={area?.name}
      actions={<ViewToggle />}
    >
      <div className="flex min-h-[52px] flex-wrap items-center gap-x-4 gap-y-1 px-4 pt-3 text-ui text-ink2 desk:px-5">
        {project && (
          <>
            <ProgressBar done={project.progress_done} total={project.progress_total} />
            {project.target_date && (
              <span className={days !== null && days < 0 ? "text-red" : ""}>
                Target {formatShort(project.target_date, today)}
                {days !== null && days >= 0 && `, in ${days}d`}
              </span>
            )}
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

/** Every item of one user-defined type, such as Habits. */
export function TypePanel({ typeKey }: { typeKey: string }) {
  const type = useItemTypes().data?.find((t) => t.key === typeKey);
  const { data } = useTasks(LISTS.type(typeKey));
  const compact = useCompact();
  const go = useGo();
  usePageContext({ kind: typeKey }, [typeKey]);
  return (
    <PanelFrame
      title={
        <span className="flex items-center gap-2">
          {type && <TypeTile type={type} />}
          {type ? plural(type) : "List"}
        </span>
      }
      sub={data ? `${data.length} open` : undefined}
      actions={
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => go(`/settings/types/${typeKey}`)}
        >
          Edit type
        </button>
      }
    >
      {type?.description && (
        <p className="max-w-[62ch] px-4 pt-3 font-serif text-body leading-[22px] text-ink2 desk:px-5">
          {type.description}
        </p>
      )}
      <AddLine placeholder={type ? `Add a ${type.name.toLowerCase()}` : undefined} />
      {data ? (
        <TaskGroups
          compact={compact}
          groups={[{ key: "type", tasks: data }]}
          empty={<Empty title={`No ${type ? plural(type).toLowerCase() : "items"} yet`} />}
        />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

/** A note in a list: no status circle and no date, just what it says. */
export function NoteRow({ note }: { note: Task }) {
  const go = useGo();
  return (
    <button
      type="button"
      onClick={() => go(`/notes/${note.id}`)}
      className="flex min-h-[44px] w-full items-center gap-2 border-b border-line/70 bg-panel px-4 text-left hover:bg-hover desk:min-h-[36px] desk:px-5"
    >
      <span className="hidden w-[52px] shrink-0 text-meta tabular-nums text-ink3 desk:block">
        {note.key}
      </span>
      <span className="max-w-[60%] shrink-0 truncate text-body text-ink desk:text-ui">
        {note.title}
      </span>
      <span className="min-w-0 flex-1 truncate text-ui text-ink3">
        {note.description
          .replace(/[*`#]/g, "")
          .replace(/\s*\n[-\s]*/g, " ")
          .trim()}
      </span>
    </button>
  );
}

export function NotesPanel() {
  const { data } = useTasks(LISTS.notes);
  const create = useCreateTask();
  const [draft, setDraft] = useState("");
  usePageContext({ kind: "note" }, []);
  return (
    <PanelFrame title="Notes" sub={data ? `${data.length} kept` : undefined}>
      <form
        className="px-2 pt-2 desk:px-3"
        onSubmit={(e) => {
          e.preventDefault();
          const title = draft.trim();
          if (!title) return;
          create.mutate(
            { title, kind: "note" },
            {
              onSuccess: (t) => useUI.getState().toast({ message: `Kept ${t.key}` }),
              onError: () => setDraft((now) => now || title),
            },
          );
          setDraft("");
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label="Write a note"
          placeholder="Write a note: something to remember, not to do"
          className="h-11 w-full rounded-md border border-transparent px-2.5 text-body outline-none hover:border-line focus:border-line2 focus:bg-panel desk:h-[42px] desk:text-ui"
        />
      </form>
      {data ? (
        <div className="mt-2 border-t border-line">
          {data.map((n) => (
            <NoteRow key={n.id} note={n} />
          ))}
          {data.length === 0 && <Empty title="No notes yet" />}
        </div>
      ) : (
        <RowsSkeleton />
      )}
      <p className="px-5 py-4 text-meta text-ink3">
        Notes have no status or due date, so they stay out of Today and Upcoming.
      </p>
    </PanelFrame>
  );
}

/** One note: its title and Markdown body, edited in place. The body is the item's description. */
export function NotePanel({ id }: { id: string }) {
  const { data: note, isError } = useTask(id);
  const lookups = useLookups();
  const patch = usePatchTask();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(note?.description ?? "");
  const [title, setTitle] = useState(note?.title ?? "");
  useEffect(() => {
    if (note && !editing) setTitle(note.title);
  }, [note, editing]);
  const back = { label: "Notes", to: "/notes" };
  if (!note) {
    return (
      <PanelFrame title="" back={back}>
        {isError ? <Empty title="This note does not exist" /> : <RowsSkeleton rows={3} />}
      </PanelFrame>
    );
  }
  const project = note.project_id ? lookups.projects.get(note.project_id) : undefined;
  const save = () => {
    setEditing(false);
    if (value !== note.description) patch.mutate({ id: note.id, patch: { description: value } });
  };
  return (
    <PanelFrame title="" sub={note.key} back={back}>
      <article className="px-5 pb-10 pt-5 desk:px-6 desk:pt-6">
        <input
          value={title}
          aria-label="Title"
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => {
            const t = title.trim();
            if (t && t !== note.title) patch.mutate({ id: note.id, patch: { title: t } });
            else setTitle(note.title);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          className="-mx-1 block w-full rounded px-1 font-serif text-heading text-ink outline-none focus:bg-hover/60"
        />
        <p className="mt-1 text-meta text-ink3">
          Updated {formatRelative(note.updated_at)}
          {project ? `, in ${project.name}` : ""}
        </p>
        {editing ? (
          <textarea
            // biome-ignore lint/a11y/noAutofocus: opened by a tap to write
            autoFocus
            value={value}
            aria-label="Note"
            onChange={(e) => setValue(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
                e.preventDefault();
                e.stopPropagation();
                e.currentTarget.blur();
              }
            }}
            className="mt-4 block min-h-[220px] w-full resize-y rounded-md bg-hover/60 p-3 font-serif text-prose outline-none"
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              setValue(note.description);
              setEditing(true);
            }}
            className="-mx-2 mt-3 block w-[calc(100%+16px)] rounded-md px-2 py-1 text-left hover:bg-hover/60"
          >
            {note.description.trim() ? (
              <div className="md max-w-[62ch]">
                <Markdown>{note.description}</Markdown>
              </div>
            ) : (
              <span className="font-serif text-prose text-ink3">Write the note</span>
            )}
          </button>
        )}
        <TasksFromNote links={note.tasks_from_note ?? []} />
        <div className="mt-6 flex gap-2">
          <MakeTaskButton note={note} />
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => useUI.getState().openDetail(note.id)}
          >
            Details
          </button>
        </div>
      </article>
    </PanelFrame>
  );
}
