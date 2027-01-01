import {
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  DragOverlay,
  type DragStartEvent,
  type UniqueIdentifier,
  useDroppable,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useEffect, useState } from "react";
import { useIsPhone } from "../hooks/useMedia";
import { useTaskActions } from "../lib/actions";
import type { Placement, Project, ProjectStatus, RankOrder, Task, TaskStatus } from "../lib/api";
import { DONE_DAYS, doneSince, formatShort } from "../lib/dates";
import { useGo } from "../lib/nav";
import { type Lookups, useLookups, useRankProject, useRankTask, useToday } from "../lib/queries";
import { useUI } from "../stores/ui";
import { InlineTitle, openOrEdit } from "./InlineEdit";
import { Grip, markDropped, placementAt, swallowDropClick, useRankSensors } from "./Sortable";
import { Counts, DeadlineChip, DueChip, LabelChips, ProgressBar } from "./TaskMeta";
import { useVisibleIds } from "./TaskRow";
import { Dot, IconRepeat, PriorityIcon, StatusIcon } from "./icons";

// --- a sortable board, for items and for projects -----------------------------------

interface Column<S extends string, T> {
  status: S;
  label: string;
  icon?: React.ReactNode;
  items: T[];
  /** A line under the cards, such as what the column holds. */
  note?: string;
}

interface BoardProps<S extends string, T extends { id: string }> {
  columns: Column<S, T>[];
  card: (item: T, overlay?: boolean) => React.ReactNode;
  open: (item: T) => void;
  /** Drop `id` in column `status`, placed among its cards (empty: keep its place). */
  move: (id: string, status: S, to: Placement) => void;
  /** Why `item` cannot go to `status`, or null when it can. */
  refuse?: (item: T, status: S) => string | null;
  name: (item: T) => string;
}

type Cols = Record<string, UniqueIdentifier[]>;
const TAB = "tab:";

const idsOf = <S extends string, T extends { id: string }>(columns: Column<S, T>[]): Cols =>
  Object.fromEntries(columns.map((c) => [c.status, c.items.map((i) => i.id)]));

/**
 * Columns by status, ranked inside each. Drag a card within a column to reorder it, or to
 * another column to change its status there. On a phone one column shows at a time:
 * long-press a card and drop it on another column's tab.
 */
function SortableBoard<S extends string, T extends { id: string }>({
  columns,
  card,
  open,
  move,
  refuse,
  name,
}: BoardProps<S, T>) {
  const phone = useIsPhone();
  const sensors = useRankSensors();
  const [tab, setTab] = useState<S>(columns[1]?.status ?? columns[0].status);
  const byId = new Map(columns.flatMap((c) => c.items.map((i) => [i.id, i] as const)));
  const fromProps = idsOf(columns);
  const sig = JSON.stringify(fromProps);
  // While dragging (and until the lists catch up), the board shows its own arrangement.
  const [local, setLocal] = useState<{ cols: Cols; sig: string } | null>(null);
  const [active, setActive] = useState<T | null>(null);
  const cols = local && local.sig === sig ? local.cols : fromProps;
  useEffect(() => {
    if (!local || active) return;
    const t = window.setTimeout(() => setLocal(null), 1500);
    return () => window.clearTimeout(t);
  }, [local, active]);

  const columnOf = (id: UniqueIdentifier): S | undefined => {
    const s = String(id);
    if (s.startsWith(TAB)) return s.slice(TAB.length) as S;
    if (s in cols) return s as S;
    return Object.keys(cols).find((k) => cols[k].includes(id)) as S | undefined;
  };
  const why = (status: S | undefined) =>
    active && status ? (refuse?.(active, status) ?? null) : null;

  const onStart = (e: DragStartEvent) => {
    setActive(byId.get(String(e.active.id)) ?? null);
    setLocal({ cols, sig });
  };
  const onOver = ({ active: a, over }: DragOverEvent) => {
    if (!over || String(over.id).startsWith(TAB)) return;
    const from = columnOf(a.id);
    const to = columnOf(over.id);
    if (!from || !to || from === to || why(to)) return;
    setLocal((prev) => {
      const c = prev?.cols ?? cols;
      const target = c[to].filter((x) => x !== a.id);
      const at = target.indexOf(over.id);
      target.splice(at < 0 ? target.length : at, 0, a.id);
      return { sig, cols: { ...c, [from]: c[from].filter((x) => x !== a.id), [to]: target } };
    });
  };
  const onEnd = ({ active: a, over }: DragEndEvent) => {
    markDropped();
    const item = active;
    setActive(null);
    if (!item || !over) return setLocal(null);
    const id = String(a.id);
    const original = Object.keys(fromProps).find((k) => fromProps[k].includes(id));
    const target = columnOf(over.id);
    if (!target) return setLocal(null);
    const reason = why(target);
    if (reason) {
      useUI.getState().toast({ tone: "warn", message: reason });
      return setLocal(null);
    }
    if (String(over.id).startsWith(TAB)) {
      // A drop on a phone tab: the new status, keeping its place in the order.
      if (target !== original) move(id, target, {});
      return setLocal(null);
    }
    const ids = [...cols[target]];
    const from = ids.indexOf(id);
    const to = ids.indexOf(over.id);
    if (from >= 0 && to >= 0 && from !== to) ids.splice(to, 0, ...ids.splice(from, 1));
    setLocal({ sig, cols: { ...cols, [target]: ids } });
    const same = target === original;
    const before = fromProps[target].filter((x) => x !== id);
    if (same && JSON.stringify(ids) === JSON.stringify(fromProps[target])) return;
    const place = placementAt(ids, ids.indexOf(id));
    move(id, target, before.length === 0 ? {} : place);
  };

  const shown = phone ? columns.filter((c) => c.status === tab) : columns;
  return (
    <DndContext
      sensors={sensors}
      onDragStart={onStart}
      onDragOver={onOver}
      onDragEnd={onEnd}
      onDragCancel={() => {
        markDropped();
        setActive(null);
        setLocal(null);
      }}
    >
      {phone && (
        <div
          role="tablist"
          aria-label="Columns"
          className="scroll-thin sticky top-0 z-10 flex gap-1 overflow-x-auto border-b border-line bg-panel px-3 py-2"
        >
          {columns.map((c) => (
            <ColumnTab
              key={c.status}
              id={`${TAB}${c.status}`}
              selected={tab === c.status}
              blocked={Boolean(why(c.status))}
              dragging={active !== null}
              onSelect={() => setTab(c.status)}
            >
              {c.icon}
              {c.label}
              <span className="tabular-nums text-ink3">{cols[c.status]?.length ?? 0}</span>
            </ColumnTab>
          ))}
        </div>
      )}
      <div className={phone ? "px-3 pb-10 pt-3" : "scroll-thin overflow-x-auto px-4 pb-8 pt-3"}>
        <div className={phone ? "" : "flex min-w-max gap-2.5 desk:min-w-0"}>
          {shown.map((c) => (
            <div
              key={c.status}
              className={
                phone
                  ? ""
                  : "flex w-[248px] shrink-0 flex-col desk:min-w-[172px] desk:flex-1 desk:basis-0"
              }
            >
              {!phone && (
                <h2 className="flex h-8 items-center gap-2 px-2 text-meta font-medium text-ink2">
                  {c.icon}
                  {c.label}
                  <span className="font-normal tabular-nums text-ink3">
                    {cols[c.status]?.length ?? 0}
                  </span>
                </h2>
              )}
              <BoardColumn
                status={c.status}
                ids={cols[c.status] ?? []}
                blocked={Boolean(why(c.status))}
                dragging={active !== null}
              >
                {(cols[c.status] ?? []).map((id) => {
                  const item = byId.get(String(id));
                  return item ? (
                    <SortableCard
                      key={id}
                      id={String(id)}
                      label={name(item)}
                      onOpen={() => open(item)}
                    >
                      {card(item)}
                    </SortableCard>
                  ) : null;
                })}
                {c.note && <p className="px-1.5 py-1 text-meta leading-snug text-ink3">{c.note}</p>}
                {(cols[c.status]?.length ?? 0) === 0 && !c.note && (
                  <p className="px-1.5 py-3 text-center text-meta text-ink3">Nothing here</p>
                )}
              </BoardColumn>
            </div>
          ))}
        </div>
      </div>
      <DragOverlay dropAnimation={null}>{active ? card(active, true) : null}</DragOverlay>
    </DndContext>
  );
}

function ColumnTab({
  id,
  selected,
  blocked,
  dragging,
  onSelect,
  children,
}: {
  id: string;
  selected: boolean;
  blocked: boolean;
  dragging: boolean;
  onSelect: () => void;
  children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id, disabled: blocked || selected });
  return (
    <button
      ref={setNodeRef}
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onSelect}
      className={`flex h-9 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-ui transition-colors ${
        isOver
          ? "bg-select text-ink ring-1 ring-ink/30"
          : selected
            ? "bg-hover font-medium text-ink"
            : dragging && !blocked
              ? "bg-line/40 text-ink2"
              : "text-ink2"
      } ${dragging && blocked ? "opacity-40" : ""}`}
    >
      {children}
    </button>
  );
}

function BoardColumn({
  status,
  ids,
  blocked,
  dragging,
  children,
}: {
  status: string;
  ids: UniqueIdentifier[];
  blocked: boolean;
  dragging: boolean;
  children: React.ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: status, disabled: blocked });
  return (
    <SortableContext id={status} items={ids} strategy={verticalListSortingStrategy}>
      <div
        ref={setNodeRef}
        className={`flex min-h-[72px] flex-1 flex-col gap-1.5 rounded-lg p-1.5 transition-colors ${
          dragging && blocked ? "bg-line/20 opacity-40" : "bg-line/30"
        }`}
      >
        {children}
      </div>
    </SortableContext>
  );
}

function SortableCard({
  id,
  label,
  onOpen,
  children,
}: {
  id: string;
  label: string;
  onOpen: () => void;
  children: React.ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  const { onKeyDown, ...pointer } = listeners ?? {};
  return (
    <div
      ref={setNodeRef}
      data-task-id={id}
      {...pointer}
      onClickCapture={swallowDropClick}
      onClick={(e) => openOrEdit(e, id, onOpen)}
      onMouseMove={() => useUI.getState().selectedId !== id && useUI.getState().select(id)}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`group relative cursor-grab touch-manipulation outline-none ${isDragging ? "opacity-30" : ""}`}
    >
      {children}
      <span className="absolute right-1 top-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
        <Grip
          ref={setActivatorNodeRef}
          {...attributes}
          onKeyDown={onKeyDown as React.KeyboardEventHandler<HTMLSpanElement>}
          onClick={(e) => e.stopPropagation()}
          label={`Reorder ${label}`}
          className="hidden h-6 w-5 bg-panel desk:flex"
        />
      </span>
    </div>
  );
}

// --- items --------------------------------------------------------------------------

/** The statuses that are columns; canceled items stay off the board. */
const TASK_COLUMNS: { status: TaskStatus; label: string }[] = [
  { status: "backlog", label: "Backlog" },
  { status: "todo", label: "Todo" },
  { status: "in_progress", label: "In progress" },
  { status: "done", label: "Done" },
];

function TaskCard({
  task,
  lookups,
  today,
  overlay,
}: { task: Task; lookups: Lookups; today?: string; overlay?: boolean }) {
  const selected = useUI((s) => s.selectedId === task.id);
  const open = useUI((s) => s.detailId === task.id);
  const closed = task.status === "done" || task.status === "canceled";
  return (
    <div
      className={`rounded-md border bg-panel px-2.5 py-2 text-ui ${
        overlay
          ? "rotate-[1.5deg] border-line2 shadow-[var(--shadow)]"
          : open
            ? "border-ink/50"
            : selected
              ? "border-line2"
              : "border-line"
      }`}
    >
      <div className="flex items-center gap-1.5 text-meta tabular-nums text-ink3">
        <span>{task.key}</span>
        {task.recurrence && <IconRepeat size={12} className="text-teal" />}
        <span className="flex-1" />
        <span data-edit="priority" className="flex">
          <PriorityIcon priority={task.priority} size={12} />
        </span>
      </div>
      <div className="mt-1 flex gap-1.5">
        <span className="mt-[2px]">
          <StatusIcon status={task.status} size={13} />
        </span>
        <span className={`flex min-w-0 flex-1 leading-snug ${closed ? "text-ink3" : "text-ink"}`}>
          <InlineTitle task={task} className="line-clamp-2" wrap />
        </span>
      </div>
      {Boolean(
        task.due_date ||
          task.deadline ||
          task.label_ids.length ||
          task.subtask_count ||
          task.comment_count,
      ) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          {task.due_date && (
            <span data-edit="due" className="flex">
              <DueChip task={task} today={today} />
            </span>
          )}
          <DeadlineChip task={task} today={today} />
          <Counts task={task} />
          <LabelChips ids={task.label_ids} lookups={lookups} max={2} />
        </div>
      )}
    </div>
  );
}

/**
 * Items by status, in the owner's `order` within each column. `tasks` may include closed
 * items: Done shows those finished in the last week, and canceled ones are left out.
 */
export function Board({ tasks, order }: { tasks: Task[]; order: RankOrder }) {
  const lookups = useLookups();
  const today = useToday();
  const rankTask = useRankTask();
  const actions = useTaskActions();
  const since = today ? doneSince(today) : "";
  const shown = tasks.filter(
    (t) => t.status !== "canceled" && (t.status !== "done" || (t.completed_at ?? "") >= since),
  );
  const columns = TASK_COLUMNS.map((c) => ({
    ...c,
    icon: <StatusIcon status={c.status} />,
    items: shown.filter((t) => t.status === c.status),
    note: c.status === "done" ? `Finished in the last ${DONE_DAYS} days` : undefined,
  }));
  useVisibleIds(columns.flatMap((c) => c.items.map((t) => t.id)));
  useEffect(() => {
    useUI.getState().setRankGroups({
      order,
      groups: columns.map((c) => ({ ids: c.items.map((t) => t.id), status: c.status })),
    });
  });
  useEffect(() => () => useUI.getState().setRankGroups(null), []);
  return (
    <SortableBoard
      columns={columns}
      name={(t) => t.title}
      open={(t) => useUI.getState().openDetail(t.id)}
      card={(t, overlay) => <TaskCard task={t} lookups={lookups} today={today} overlay={overlay} />}
      refuse={(t, status) =>
        t.recurrence && status === "done" && t.status !== "done"
          ? "Repeating items finish a run with E and move to their next date."
          : null
      }
      move={(id, status, to) => {
        const task = shown.find((t) => t.id === id);
        if (status === "done" && task?.status !== "done" && !to.before && !to.after) {
          // Completing goes through the run logic and its Undo toast.
          actions.setStatus([id], status);
          return;
        }
        rankTask.mutate({
          id,
          to: { ...to, order, status: status === task?.status ? undefined : status },
        });
      }}
    />
  );
}

// --- projects -----------------------------------------------------------------------

const PROJECT_COLUMNS: { status: ProjectStatus; label: string }[] = [
  { status: "planned", label: "Planned" },
  { status: "active", label: "Active" },
  { status: "paused", label: "Paused" },
  { status: "done", label: "Done" },
];

function ProjectCard({
  project,
  lookups,
  today,
  overlay,
}: { project: Project; lookups: Lookups; today?: string; overlay?: boolean }) {
  const area = project.area_id ? lookups.areas.get(project.area_id) : undefined;
  const late = project.target_date && today && project.target_date < today;
  return (
    <div
      className={`rounded-md border bg-panel px-2.5 py-2 text-ui ${
        overlay ? "rotate-[1.5deg] border-line2 shadow-[var(--shadow)]" : "border-line"
      }`}
    >
      <div className="line-clamp-2 font-medium leading-snug text-ink">{project.name}</div>
      {area && (
        <div className="mt-1 flex items-center gap-1.5 text-meta text-ink3">
          <Dot color={area.color} />
          {area.name}
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-ink3">
        <ProgressBar done={project.progress_done} total={project.progress_total} />
        {project.target_date && (
          <span className={late && project.status !== "done" ? "text-red" : ""}>
            {formatShort(project.target_date, today)}
          </span>
        )}
      </div>
    </div>
  );
}

/** Projects by status, in the owner's order of projects; canceled ones are left out. */
export function ProjectBoard({ projects }: { projects: Project[] }) {
  const lookups = useLookups();
  const today = useToday();
  const go = useGo();
  const rankProject = useRankProject();
  const columns = PROJECT_COLUMNS.map((c) => ({
    ...c,
    items: projects.filter((p) => p.status === c.status),
  }));
  return (
    <SortableBoard
      columns={columns}
      name={(p) => p.name}
      open={(p) => go(`/projects/${p.id}`)}
      card={(p, overlay) => (
        <ProjectCard project={p} lookups={lookups} today={today} overlay={overlay} />
      )}
      move={(id, status, to) => {
        const p = projects.find((x) => x.id === id);
        rankProject.mutate({
          id,
          to: { ...to, status: status === p?.status ? undefined : status },
        });
      }}
    />
  );
}
