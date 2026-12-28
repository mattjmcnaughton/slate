import { DndContext, type DragEndEvent, useDndContext } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useEffect } from "react";
import type { RankOrder, Task } from "../lib/api";
import { useLookups, usePendingChanges, useRankTask, useToday } from "../lib/queries";
import { useDesk } from "../stores/desk";
import { type PageContext, useUI } from "../stores/ui";
import { Grip, dropWithin, markDropped, swallowDropClick, useRankSensors } from "./Sortable";
import { TaskRow, useVisibleIds } from "./TaskRow";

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
  /** Rows in this group cannot be reordered (closed items, repeating ones). */
  fixed?: boolean;
  /** An action at the end of each row. */
  trailing?: (task: Task) => React.ReactNode;
  /** Rows that are a run of a repeating item finished today (see TaskRow's `ran`). */
  ran?: (task: Task) => boolean;
}

type RowProps = React.ComponentProps<typeof TaskRow>;

/** A row of a ranked list: drag it (long press on a phone), or focus its grip for keys. */
function SortableRow(props: RowProps) {
  const { active } = useDndContext();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } =
    useSortable({ id: props.task.id });
  const { onKeyDown, ...pointer } = listeners ?? {};
  const dragging = active?.id === props.task.id;
  return (
    <div
      ref={setNodeRef}
      {...pointer}
      onClickCapture={swallowDropClick}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={dragging ? "relative z-10 shadow-[var(--shadow)]" : undefined}
    >
      <TaskRow
        {...props}
        noSwipe={active !== null}
        grip={
          <Grip
            ref={setActivatorNodeRef}
            {...attributes}
            onKeyDown={onKeyDown as React.KeyboardEventHandler<HTMLSpanElement>}
            label={`Reorder ${props.task.title}`}
            className="h-6 w-[15px]"
          />
        }
      />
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

/** Grouped one-line task rows; registers the rows for j/k in display order. */
export function TaskGroups({
  groups,
  hideWhere,
  empty,
  compact,
  rank,
}: {
  groups: Group[];
  hideWhere?: boolean;
  empty?: React.ReactNode;
  compact?: boolean;
  /** The owner's order these groups show: rows can be dragged within their group. */
  rank?: RankOrder;
}) {
  const lookups = useLookups();
  const today = useToday();
  const marks = useAgentMarks();
  const sensors = useRankSensors();
  const rankTask = useRankTask();
  // A finished run is left off the cursor: E on it would finish the item's next run.
  useVisibleIds(groups.flatMap((g) => g.tasks.filter((t) => !g.ran?.(t)).map((t) => t.id)));
  useRankGroups(rank, groups);
  const nonEmpty = groups.filter((g) => g.tasks.length || g.extra);
  if (!nonEmpty.length && empty) return <>{empty}</>;
  const onDragEnd = (e: DragEndEvent) => {
    markDropped();
    const group = groups.find((g) => !g.fixed && g.tasks.some((t) => t.id === e.active.id));
    const to =
      group &&
      dropWithin(
        group.tasks.map((t) => t.id),
        e,
      );
    if (to && rank) rankTask.mutate({ id: String(e.active.id), to: { ...to, order: rank } });
  };
  const list = (
    <div className="pb-10">
      {nonEmpty.map((g) => (
        <section key={g.key} className="mt-5 first:mt-2">
          {g.title && (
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
          )}
          <div>
            {rank && !g.fixed ? (
              <SortableContext
                items={g.tasks.map((t) => t.id)}
                strategy={verticalListSortingStrategy}
              >
                {g.tasks.map((t) => (
                  <SortableRow key={t.id} {...rowProps(t, g)} />
                ))}
              </SortableContext>
            ) : (
              g.tasks.map((t) => <TaskRow key={t.id} {...rowProps(t, g)} />)
            )}
            {g.extra}
          </div>
        </section>
      ))}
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
  if (!rank) return list;
  return (
    <DndContext sensors={sensors} onDragEnd={onDragEnd} onDragCancel={markDropped}>
      {list}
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
