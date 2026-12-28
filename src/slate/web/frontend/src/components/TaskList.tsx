import { useEffect } from "react";
import type { Task } from "../lib/api";
import { useLookups, usePendingChanges, useToday, useTypeOf } from "../lib/queries";
import { useDesk } from "../stores/desk";
import { type PageContext, useUI } from "../stores/ui";
import type { ItemType } from "./ItemType";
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
  typeOf,
  compact,
}: {
  groups: Group[];
  hideWhere?: boolean;
  empty?: React.ReactNode;
  /** Look up an item's type; rows of user-defined types carry its mark. */
  typeOf?: (task: Task) => ItemType | undefined;
  compact?: boolean;
}) {
  const lookups = useLookups();
  const today = useToday();
  const typeOfTask = useTypeOf();
  const lookupType = typeOf ?? typeOfTask;
  const marks = useAgentMarks();
  useVisibleIds(groups.flatMap((g) => g.tasks.map((t) => t.id)));
  const nonEmpty = groups.filter((g) => g.tasks.length || g.extra);
  if (!nonEmpty.length && empty) return <>{empty}</>;
  return (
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
                {g.tasks.length || ""}
              </span>
              <span className="flex-1" />
              {g.aside}
            </h2>
          )}
          <div>
            {g.tasks.map((t) => (
              <TaskRow
                key={t.id}
                task={t}
                today={today}
                lookups={lookups}
                hideWhere={hideWhere}
                hideDue={g.hideDue && !t.due_time}
                type={lookupType(t)}
                compact={compact}
                agentMark={marks.has(t.id)}
              />
            ))}
            {g.extra}
          </div>
        </section>
      ))}
    </div>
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
