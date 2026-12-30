import {
  type Announcements,
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type Modifier,
  MeasuringStrategy,
  type UniqueIdentifier,
  closestCorners,
  pointerWithin,
  useDndContext,
  useDraggable,
  useDroppable,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS, getEventCoordinates } from "@dnd-kit/utilities";
import { useEffect, useRef, useState } from "react";
import { useTaskActions } from "../lib/actions";
import type { Placement, RankOrder, Task, TaskPatch, TaskStatus } from "../lib/api";
import { formatDue } from "../lib/dates";
import { useLookups, usePendingChanges, useRankTask, useToday } from "../lib/queries";
import { useDesk } from "../stores/desk";
import { type PageContext, useUI } from "../stores/ui";
import { Grip, dropWithin, markDropped, swallowDropClick, useRankSensors } from "./Sortable";
import { TaskRow, useVisibleIds } from "./TaskRow";
import { STATUSES, StatusIcon, statusLabel } from "./icons";

/** What a row dropped into a group takes on: the group's day, its status, or both. */
export interface Drop {
  due_date?: string;
  status?: TaskStatus;
}

export interface Group {
  key: string;
  title?: React.ReactNode;
  aside?: React.ReactNode;
  tasks: Task[];
  /** Extra rows after the tasks (ghost runs on Upcoming). */
  extra?: React.ReactNode;
  hideDue?: boolean;
  tone?: "red";
  /** No count beside the title. */
  hideCount?: boolean;
  /** Rows in this group cannot be reordered or dragged out (closed items). */
  fixed?: boolean;
  /** Rows dragged here from another group take this. */
  drop?: Drop;
  /** While a row is dragged, show this group even when empty, as a place to drop it. */
  dropWhenEmpty?: boolean;
  /** An action at the end of each row. */
  trailing?: (task: Task) => React.ReactNode;
  /** Rows that are a run of a repeating item finished today (see TaskRow's `ran`). */
  ran?: (task: Task) => boolean;
}

type RowProps = React.ComponentProps<typeof TaskRow>;

const GROUP = "group:";
const STATUS = "status:";
/** What the status strip offers while dragging; canceling stays a deliberate menu choice. */
const STRIP = STATUSES.filter((s) => s.value !== "canceled");

/** The pointer's target when there is a pointer; the nearest target for the keyboard. */
const collide: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length ? hits : closestCorners(args);
};

/**
 * The dragged copy (at most 300px wide) rides beside the pointer, so the place under it
 * stays visible: below and right of a mouse, kept on screen, and above a finger. Picked
 * up with keys, it stays over the row.
 */
const besidePointer: Modifier = ({ transform, activatorEvent, draggingNodeRect, windowRect }) => {
  const at = activatorEvent && getEventCoordinates(activatorEvent);
  if (!at || !draggingNodeRect) return transform;
  const x = at.x + transform.x;
  const y = at.y + transform.y - draggingNodeRect.top;
  const touch = "touches" in activatorEvent;
  const right = windowRect ? windowRect.width - 308 : Number.POSITIVE_INFINITY;
  const left = Math.max(8, Math.min(touch ? x - 100 : x + 14, right));
  return { ...transform, x: left - draggingNodeRect.left, y: touch ? y - 64 : y + 14 };
};

/** A row picked up: the original fades while a copy follows the pointer. */
function RowShell({
  props,
  label,
  drag,
}: {
  props: RowProps;
  label: string;
  drag: Pick<
    ReturnType<typeof useDraggable>,
    "attributes" | "listeners" | "setNodeRef" | "setActivatorNodeRef"
  > & { style?: React.CSSProperties };
}) {
  const { active } = useDndContext();
  const { onKeyDown, ...pointer } = drag.listeners ?? {};
  return (
    <div
      ref={drag.setNodeRef}
      {...pointer}
      onClickCapture={swallowDropClick}
      style={drag.style}
      className={active?.id === props.task.id ? "opacity-40" : undefined}
    >
      <TaskRow
        {...props}
        noSwipe={active !== null}
        grip={
          <Grip
            ref={drag.setActivatorNodeRef}
            {...drag.attributes}
            onKeyDown={onKeyDown as React.KeyboardEventHandler<HTMLSpanElement>}
            label={`${label} ${props.task.title}`}
            hint={label === "Move" ? "Drag to another group" : undefined}
            className="h-6 w-[15px]"
          />
        }
      />
    </div>
  );
}

/** A row of a ranked list: drag it within its group or to another (long press on a phone). */
function SortableRow(props: RowProps) {
  const { transform, transition, ...drag } = useSortable({ id: props.task.id });
  return (
    <RowShell
      props={props}
      label="Reorder"
      drag={{ ...drag, style: { transform: CSS.Translate.toString(transform), transition } }}
    />
  );
}

/** A row of a list in its own order (by date): it can only be dragged to another group. */
function DraggableRow(props: RowProps) {
  return <RowShell props={props} label="Move" drag={useDraggable({ id: props.task.id })} />;
}

/** A group as a place to drop: tinted while a row from elsewhere is over it. */
function DropSection({
  id,
  lit,
  className,
  children,
}: { id: string; lit: boolean; className: string; children: React.ReactNode }) {
  const { setNodeRef } = useDroppable({ id: GROUP + id });
  return (
    <section
      ref={setNodeRef}
      className={`${className} transition-colors ${
        lit
          ? "relative bg-accent-soft after:pointer-events-none after:absolute after:inset-0 after:z-10 after:ring-2 after:ring-inset after:ring-accent after:content-['']"
          : ""
      }`}
    >
      {children}
    </section>
  );
}

function StatusTarget({
  status,
  lit,
  current,
}: { status: TaskStatus; lit: boolean; current: boolean }) {
  const { setNodeRef } = useDroppable({ id: STATUS + status, disabled: current });
  return (
    <div
      ref={setNodeRef}
      className={`flex h-10 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md border px-2 text-ui transition-colors ${
        lit
          ? "border-accent bg-accent-soft text-ink"
          : current
            ? "border-line text-ink3 opacity-50"
            : "border-line2 bg-panel text-ink2"
      }`}
    >
      <StatusIcon status={status} />
      <span className="truncate">{statusLabel(status)}</span>
    </div>
  );
}

/**
 * Publish the ranked groups on screen for Alt+arrows; cleared on unmount. Keyed by the
 * ids, so a reorder re-registers.
 */
export function useRankGroups(order: RankOrder | undefined, groups: Group[]) {
  const key = groups.map((g) => `${g.key}:${g.fixed ? "" : g.tasks.map((t) => t.id)}`).join("|");
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the joined ids
  useEffect(() => {
    if (!order) return;
    useUI.getState().setRankGroups({
      order,
      groups: groups.filter((g) => !g.fixed).map((g) => ({ ids: g.tasks.map((t) => t.id) })),
    });
  }, [order, key]);
  useEffect(() => () => useUI.getState().setRankGroups(null), []);
}

const DAY_MS = 86_400_000;

/**
 * Items an agent changed that you have not opened since: what the chat agent changed in
 * the open conversation, and what a background agent applied on its own in the last day.
 */
function useAgentMarks(): Set<string> {
  const touched = useDesk((s) => s.touched);
  const seen = useDesk((s) => s.seen);
  const pending = usePendingChanges().data;
  const recent = (pending ?? [])
    .filter(
      (p) =>
        p.auto_applied &&
        p.status === "applied" &&
        p.task_id &&
        p.resolved_at &&
        Date.now() - new Date(p.resolved_at).getTime() < DAY_MS,
    )
    .map((p) => p.task_id as string);
  return new Set([...touched, ...recent].filter((id) => !seen.includes(id)));
}

/** The nearest ancestor that scrolls vertically. */
function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let n = el?.parentElement; n; n = n.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(n).overflowY)) return n;
  }
  return null;
}

/**
 * Grouped one-line task rows; registers the rows for j/k in display order. Rows drag
 * within a ranked group to reorder, and to a group with `drop` to take its day or status.
 */
export function TaskGroups({
  groups,
  hideWhere,
  empty,
  compact,
  rank,
  statusTargets,
}: {
  groups: Group[];
  hideWhere?: boolean;
  empty?: React.ReactNode;
  compact?: boolean;
  /** The owner's order these groups show: rows can be dragged within their group. */
  rank?: RankOrder;
  /** While a row is dragged, offer a strip of statuses to drop it on (lists by date). */
  statusTargets?: boolean;
}) {
  const lookups = useLookups();
  const today = useToday();
  const marks = useAgentMarks();
  const sensors = useRankSensors();
  const rankTask = useRankTask();
  const actions = useTaskActions();
  const [dragged, setDragged] = useState<{ task: Task; from: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  // The status strip covers the top of the scrolling list. It is fixed to the screen, not
  // sticky in the list, so dnd-kit measures it where it is drawn while the list scrolls.
  const listRef = useRef<HTMLDivElement>(null);
  const [strip, setStrip] = useState<React.CSSProperties | null>(null);
  // A finished run is left off the cursor: E on it would finish the item's next run.
  useVisibleIds(groups.flatMap((g) => g.tasks.filter((t) => !g.ran?.(t)).map((t) => t.id)));
  useRankGroups(rank, groups);
  const movable = statusTargets || groups.some((g) => g.drop);
  const nonEmpty = groups.filter(
    (g) => g.tasks.length || g.extra || (dragged && g.drop && g.dropWhenEmpty),
  );
  if (!nonEmpty.length && empty) return <>{empty}</>;

  const groupOf = (id: UniqueIdentifier) => groups.find((g) => g.tasks.some((t) => t.id === id));
  /** The group key or `status:x` a drag is over. */
  const targetOf = (id: UniqueIdentifier | undefined): string | null => {
    if (id === undefined) return null;
    const s = String(id);
    if (s.startsWith(STATUS)) return s;
    if (s.startsWith(GROUP)) return s.slice(GROUP.length);
    return groupOf(id)?.key ?? null;
  };
  const describe = (drop: Drop) =>
    [
      drop.due_date && today ? formatDue(drop.due_date, today) : "",
      drop.status && statusLabel(drop.status),
    ]
      .filter(Boolean)
      .join(", ");
  /** A drop target in words: a status, or what its group's drop sets. */
  const nameOf = (target: string) => {
    if (target.startsWith(STATUS)) return statusLabel(target.slice(STATUS.length) as TaskStatus);
    const drop = groups.find((g) => g.key === target)?.drop;
    return (drop && describe(drop)) || target;
  };
  /** Whether the dragged row would change by dropping on `target`. */
  const takes = (target: string | null) => {
    if (!dragged || !target || target === dragged.from) return false;
    if (target.startsWith(STATUS)) return target !== STATUS + dragged.task.status;
    return Boolean(groups.find((g) => g.key === target)?.drop);
  };
  /** Give `task` what `drop` says, with Undo; closed items dropped among open ones reopen. */
  const moveTo = (task: Task, drop: Drop, place: Placement) => {
    const patch: TaskPatch = {};
    if (drop.due_date && drop.due_date !== task.due_date) patch.due_date = drop.due_date;
    const closed = task.status === "done" || task.status === "canceled";
    const status = drop.status ?? (closed ? "todo" : undefined);
    if (status && status !== task.status) patch.status = status;
    if (!patch.due_date && !patch.status) return;
    const toast = useUI.getState().toast;
    if (patch.status === "done") {
      if (task.recurrence) {
        toast({
          tone: "warn",
          message: "Repeating items finish a run with E and move to their next date.",
        });
        return;
      }
      if (patch.due_date) actions.patch([task.id], { due_date: patch.due_date });
      // Completing has its own toast with Undo.
      actions.setStatus([task.id], "done");
      return;
    }
    if (rank && patch.status && !patch.due_date) {
      rankTask.mutate({ id: task.id, to: { ...place, order: rank, status: patch.status } });
    } else {
      actions.patch([task.id], patch);
    }
    toast({
      message: `Moved ${task.key} to ${describe({ due_date: patch.due_date ?? undefined, status: patch.status })}`,
      action: {
        label: "Undo",
        run: () => {
          const back: TaskPatch = {};
          if (patch.due_date) back.due_date = task.due_date;
          if (patch.status && task.status !== "done") back.status = task.status;
          if (back.due_date !== undefined || back.status) actions.patch([task.id], back);
          if (patch.status && task.status === "done") actions.setStatus([task.id], "done");
        },
      },
    });
  };

  const onDragEnd = (e: DragEndEvent) => {
    markDropped();
    const from = dragged;
    setDragged(null);
    setOver(null);
    const target = targetOf(e.over?.id);
    if (!from || !target || !e.over) return;
    if (target.startsWith(STATUS)) {
      moveTo(from.task, { status: target.slice(STATUS.length) as TaskStatus }, {});
      return;
    }
    const group = groups.find((g) => g.key === target);
    if (!group) return;
    if (group.key === from.from) {
      const to =
        rank && !group.fixed
          ? dropWithin(
              group.tasks.map((t) => t.id),
              e,
            )
          : null;
      if (to && rank) rankTask.mutate({ id: from.task.id, to: { ...to, order: rank } });
      return;
    }
    if (!group.drop) return;
    const onRow = !String(e.over.id).startsWith(GROUP);
    moveTo(from.task, group.drop, onRow ? { before: String(e.over.id) } : {});
  };
  const announcements: Announcements = {
    onDragStart: ({ active }) =>
      `Picked up ${groupOf(active.id)?.tasks.find((t) => t.id === active.id)?.title ?? "item"}.`,
    onDragOver: ({ over: o }) => {
      const t = targetOf(o?.id);
      if (t && takes(t)) return `Over ${nameOf(t)}.`;
      return t && t === dragged?.from ? "In its own group." : "Not over a place to drop.";
    },
    onDragEnd: ({ over: o }) => {
      const t = targetOf(o?.id);
      return t && takes(t) ? `Moved to ${nameOf(t)}.` : "Dropped.";
    },
    onDragCancel: () => "Put back where it was.",
  };

  const list = (
    <div ref={listRef} className="pb-10">
      {strip && dragged && (
        <div style={strip} className="fixed z-20">
          <div className="flex gap-1.5 border-b border-line bg-panel/95 px-3 py-2 backdrop-blur desk:px-4">
            {STRIP.map((s) => (
              <StatusTarget
                key={s.value}
                status={s.value}
                lit={over === STATUS + s.value}
                current={dragged.task.status === s.value}
              />
            ))}
          </div>
        </div>
      )}
      {nonEmpty.map((g) => {
        const rows = (
          <>
            {rank && !g.fixed ? (
              <SortableContext
                key={g.key}
                id={g.key}
                items={g.tasks.map((t) => t.id)}
                strategy={verticalListSortingStrategy}
              >
                {g.tasks.map((t) => (
                  <SortableRow key={t.id} {...rowProps(t, g)} />
                ))}
              </SortableContext>
            ) : (
              g.tasks.map((t) =>
                movable && !g.fixed && !g.ran?.(t) ? (
                  <DraggableRow key={t.id} {...rowProps(t, g)} />
                ) : (
                  <TaskRow key={t.id} {...rowProps(t, g)} />
                ),
              )
            )}
            {g.extra}
          </>
        );
        const head = g.title && (
          <h2
            className={`flex items-baseline gap-2 border-b border-line px-4 pb-1.5 text-ui font-semibold desk:px-5 ${
              g.tone === "red" ? "text-red" : "text-ink"
            }`}
          >
            {g.title}
            <span className="text-meta font-normal tabular-nums text-ink3">
              {g.hideCount ? "" : g.tasks.length || ""}
            </span>
            <span className="flex-1" />
            {g.aside}
          </h2>
        );
        // Empty groups shown only as drop targets sit close together.
        const spacing = g.tasks.length || g.extra ? "mt-5 first:mt-2" : "mt-2 pt-1.5";
        return g.drop && (rank || movable) ? (
          <DropSection
            key={g.key}
            id={g.key}
            lit={over === g.key && takes(g.key)}
            className={spacing}
          >
            {head}
            {rows}
          </DropSection>
        ) : (
          <section key={g.key} className={spacing}>
            {head}
            {rows}
          </section>
        );
      })}
    </div>
  );
  function rowProps(t: Task, g: Group): RowProps {
    return {
      task: t,
      today,
      lookups,
      hideWhere,
      hideDue: g.hideDue && !t.due_time,
      trailing: g.trailing?.(t),
      compact,
      agentMark: marks.has(t.id),
      ran: g.ran?.(t),
    };
  }
  if (!rank && !movable) return list;
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collide}
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      accessibility={{ announcements }}
      onDragStart={(e) => {
        const g = groupOf(e.active.id);
        const task = g?.tasks.find((t) => t.id === e.active.id);
        if (g && task) setDragged({ task, from: g.key });
        const box = statusTargets && scrollParent(listRef.current)?.getBoundingClientRect();
        setStrip(box ? { top: box.top, left: box.left, width: box.width } : null);
      }}
      onDragOver={(e) => setOver(targetOf(e.over?.id))}
      onDragEnd={onDragEnd}
      onDragCancel={() => {
        markDropped();
        setDragged(null);
        setOver(null);
      }}
    >
      {list}
      <DragOverlay dropAnimation={null} modifiers={[besidePointer]}>
        {dragged ? (
          <div className="flex h-10 w-fit max-w-[300px] items-center gap-2 rounded-md border border-line2 bg-panel px-3 text-ui text-ink shadow-[var(--shadow)]">
            <StatusIcon status={dragged.task.status} />
            <span className="min-w-0 flex-1 truncate">{dragged.task.title}</span>
            {takes(over) && over && (
              <span className="shrink-0 text-meta text-ink3">to {nameOf(over)}</span>
            )}
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

/** Publish what this page means for quick add and page keys; cleared on unmount. */
export function usePageContext(ctx: PageContext, deps: unknown[]) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: callers pass their own deps
  useEffect(() => {
    useUI.getState().setPage(ctx);
    return () => useUI.getState().setPage({});
  }, deps);
}

export function PageHeader({
  title,
  sub,
  serif,
  actions,
  children,
}: {
  title: React.ReactNode;
  sub?: React.ReactNode;
  /** Daybook headline: the serif date (light theme). */
  serif?: boolean;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <header className={`px-4 desk:px-5 ${serif ? "pt-8 desk:pt-10" : "pt-5 desk:pt-6"}`}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1
            className={
              serif
                ? "headline"
                : "text-heading font-semibold tracking-[-0.015em] text-ink desk:text-heading"
            }
          >
            {title}
          </h1>
          {sub && (
            <p className={`text-ink2 ${serif ? "mt-1.5 text-body" : "mt-1 text-ui"}`}>{sub}</p>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1.5 pt-1">{actions}</div>}
      </div>
      {children}
    </header>
  );
}

const SKELETON = [168, 232, 124, 204, 148, 188, 220];

/** Rows the size of real rows, so the list does not move when the data lands. */
export function RowsSkeleton({ rows = 7 }: { rows?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading" className="mt-2">
      <div className="flex h-[30px] items-center border-b border-line px-4 desk:px-5">
        <span className="skel h-3 w-16" />
      </div>
      {SKELETON.slice(0, rows).map((w) => (
        <div
          key={w}
          className="flex min-h-[44px] items-center gap-2.5 border-b border-line/70 px-4 desk:min-h-[36px] desk:px-5"
        >
          <span className="skel h-3.5 w-3.5 rounded-full" />
          <span className="skel h-3" style={{ width: w }} />
          <span className="flex-1" />
          <span className="skel h-3 w-12" />
        </div>
      ))}
    </div>
  );
}

export function Empty({ title, body }: { title: string; body?: React.ReactNode }) {
  return (
    <div className="px-5 py-16 text-center">
      <p className="text-body font-medium text-ink2">{title}</p>
      {body && <p className="mx-auto mt-1 max-w-[34ch] text-ui text-ink3">{body}</p>}
    </div>
  );
}
