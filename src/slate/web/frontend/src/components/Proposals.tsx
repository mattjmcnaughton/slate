import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { PendingChange, Task } from "../lib/api";
import { api } from "../lib/api";
import { formatDue, formatDuration, formatRelative, formatTime } from "../lib/dates";
import { later } from "../lib/later";
import { findTask, qk, usePendingActions, usePendingChanges } from "../lib/queries";
import { useUI } from "../stores/ui";
import { Markdown } from "./Markdown";
import { Avatar, useAgentName } from "./People";
import { IconClose, StatusIcon } from "./icons";

export { useAgentName } from "./People";

/** An item a card is about: from any cached list first, else one GET for it. */
function useTaskLine(id: string | null | undefined): Task | undefined {
  const qc = useQueryClient();
  const cached = id ? findTask(qc, id) : undefined;
  const { data } = useQuery({
    queryKey: qk.task(id ?? ""),
    queryFn: () => api.task(id as string),
    enabled: Boolean(id) && !cached,
    staleTime: 60_000,
    retry: false,
  });
  return cached ?? data;
}

const isMerge = (p: PendingChange) => p.tool === "merge_tasks";
const isDelete = (p: PendingChange) =>
  p.tool === "delete_task" || p.tool === "delete_record" || p.tool === "delete_event";

/**
 * Apply, dismiss, and undo, each answered in the same frame with an Undo in the toast.
 * Changes the server can undo apply at once. Merges, deletes, and dismissals wait out
 * the toast instead, so Undo cancels them before anything is sent.
 */
export function useProposalActions() {
  const qc = useQueryClient();
  const { apply, dismiss, undo } = usePendingActions();

  const mark = (id: string, status: PendingChange["status"]) => {
    const prev = qc.getQueryData<PendingChange[]>(qk.pending);
    qc.setQueryData<PendingChange[]>(qk.pending, (old) =>
      old?.map((p) => (p.id === id ? { ...p, status } : p)),
    );
    return () => qc.setQueryData(qk.pending, prev);
  };

  const deferred = (p: PendingChange, status: "applied" | "dismissed", message: string) => {
    const put = mark(p.id, status);
    const job = later(() =>
      status === "applied" ? apply.mutate({ id: p.id }) : dismiss.mutate(p.id),
    );
    useUI.getState().toast({
      message,
      action: {
        label: "Undo",
        run: () => {
          if (job.cancel()) put();
        },
      },
    });
  };

  return {
    apply: (p: PendingChange) => {
      if (isMerge(p) || isDelete(p)) {
        deferred(p, "applied", isMerge(p) ? "Merged" : "Deleted");
        return;
      }
      // The card turns at once; Undo waits for the server's answer, which says if it can.
      const done = apply.mutateAsync({ id: p.id });
      useUI.getState().toast({
        message: "Applied",
        action: {
          label: "Undo",
          run: () =>
            void done.then(
              (r) =>
                r.undoable
                  ? undo.mutate(r.id)
                  : useUI.getState().toast({ message: "This change cannot be undone." }),
              () => {},
            ),
        },
      });
    },
    dismiss: (p: PendingChange) => deferred(p, "dismissed", isMerge(p) ? "Kept both" : "Dismissed"),
    undo: (p: PendingChange) => undo.mutate(p.id),
  };
}

function TaskLine({ id, faded }: { id: string | null | undefined; faded?: boolean }) {
  const task = useTaskLine(id);
  return (
    <button
      type="button"
      onClick={() => id && useUI.getState().openDetail(id)}
      className="flex min-h-[32px] w-full min-w-0 items-center gap-2 text-left"
    >
      {task ? (
        <StatusIcon status={task.status} />
      ) : (
        <span className="skel h-3.5 w-3.5 shrink-0 rounded-full" />
      )}
      <span
        className={`min-w-0 flex-1 truncate text-ui font-medium ${
          faded ? "text-ink3 line-through decoration-ink3/50" : "text-ink"
        }`}
      >
        {task?.title ?? <span className="skel inline-block h-3 w-40 align-middle" />}
      </span>
      <span className="shrink-0 text-meta tabular-nums text-ink3">{task?.key}</span>
    </button>
  );
}

const STATE_LABEL: Record<string, [string, string]> = {
  applied: ["Applied", "Merged"],
  dismissed: ["Dismissed", "Kept both"],
  undone: ["Undone", "Undone"],
  failed: ["Failed", "Failed"],
};

/**
 * One proposed change, from the chat agent or a background agent: what would change,
 * why, and the two answers. New values carry the agent's marigold until you accept them.
 */
export function ProposalCard({
  change: p,
  focused,
}: {
  change: PendingChange;
  /** The keyboard cursor is on this card (review queue). */
  focused?: boolean;
}) {
  const { apply, dismiss, undo } = useProposalActions();
  const name = useAgentName();
  const merge = isMerge(p);
  const pending = p.status === "pending";
  const body = p.changes?.find((c) => c.field === "description");
  const changes = (p.changes ?? []).filter((c) => c !== body);

  return (
    <article
      data-proposal={p.id}
      className={`rounded-lg border bg-panel ${focused ? "border-ink/50 shadow-pop" : "border-line"}`}
    >
      <div className="px-3.5 pt-2.5">
        {merge ? (
          <>
            <TaskLine id={p.duplicate_id} faded={p.status === "applied"} />
            <div className="flex h-5 items-center pl-[22px] text-meta text-ink3">
              {p.status === "applied" ? "merged into" : "is the same as"}
            </div>
            <TaskLine id={p.task_id} />
          </>
        ) : (
          <>
            {p.task_id ? (
              <TaskLine id={p.task_id} />
            ) : (
              <p className="py-1 text-ui font-medium text-ink">{p.summary}</p>
            )}
            {changes.length > 0 && (
              <dl className="mt-0.5 grid grid-cols-[72px_1fr] gap-y-0.5 pl-[22px] text-ui">
                {changes.map((c) => (
                  <div key={c.field} className="contents">
                    <dt className="leading-6 text-ink3">{c.field}</dt>
                    <dd className="flex min-w-0 flex-wrap items-center gap-x-1.5 leading-6">
                      {c.from && <span className="text-ink3 line-through">{c.from}</span>}
                      <span
                        className={`rounded px-1 ${
                          pending
                            ? "bg-accent/30 text-ink"
                            : p.status === "applied"
                              ? "text-ink"
                              : "text-ink3"
                        }`}
                      >
                        {c.from ? "" : "+ "}
                        {c.to ?? "none"}
                      </span>
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {body?.to && (
              <div className="md ml-[22px] mt-1.5 max-h-[240px] overflow-y-auto rounded-md border border-line bg-bg/60 px-3 py-2 text-ui">
                <Markdown plain>{body.to}</Markdown>
              </div>
            )}
            {p.task_id && changes.length === 0 && !body && (
              <p className="pl-[22px] text-ui text-ink2">{p.summary}</p>
            )}
          </>
        )}
        {p.reason && (
          <p className="mt-2 font-serif text-body leading-[22px] text-ink2">{p.reason}</p>
        )}
        {p.error && <p className="mt-1 text-meta text-red">{p.error}</p>}
      </div>
      <footer className="flex min-h-[44px] flex-wrap items-center gap-1.5 py-1.5 pl-3.5 pr-2.5">
        <span className="flex min-w-[11rem] flex-1 items-center gap-1.5 truncate text-meta text-ink3">
          {p.agent_id && <Avatar name={name(p.origin, p.agent_id)} agent size={16} />}
          <span className="truncate">
            <span className={p.agent_id ? "font-medium text-accent-ink" : undefined}>
              {name(p.origin, p.agent_id)}
            </span>
            {p.created_at ? `, ${formatRelative(p.created_at)}` : ""}
          </span>
        </span>
        {pending ? (
          <>
            <button type="button" className="btn btn-sm" onClick={() => dismiss(p)}>
              {merge ? "Keep both" : isDelete(p) ? "Keep" : "Dismiss"}
              {focused && <kbd className="kbd">X</kbd>}
            </button>
            <button
              type="button"
              className={isDelete(p) ? "btn-danger btn-sm" : "btn-agent btn-sm"}
              onClick={() => apply(p)}
            >
              {merge ? "Merge" : isDelete(p) ? "Delete" : "Apply"}
              {focused && (
                <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded bg-on-accent/15 px-1 text-micro">
                  A
                </kbd>
              )}
            </button>
          </>
        ) : (
          <>
            <span
              className={`text-meta font-medium ${p.status === "applied" ? "text-done" : "text-ink3"}`}
            >
              {(STATE_LABEL[p.status] ?? [p.status, p.status])[merge ? 1 : 0]}
            </span>
            {p.status === "applied" && p.undoable && (
              <button type="button" className="btn-ghost btn-sm" onClick={() => undo(p)}>
                Undo
              </button>
            )}
          </>
        )}
      </footer>
    </article>
  );
}

/** What the morning plan made for `today`, by time, then what it moves to a later day. */
function usePlan(today: string | undefined): PendingChange[] {
  const all = usePendingChanges().data;
  return useMemo(
    () =>
      (all ?? [])
        .filter(
          (p) =>
            p.origin === "plan" &&
            p.plan?.date === today &&
            (p.status === "pending" || p.status === "applied"),
        )
        .sort((a, b) => (a.plan?.start ?? "99").localeCompare(b.plan?.start ?? "99")),
    [all, today],
  );
}

function PlanRow({ change: p, today }: { change: PendingChange; today: string }) {
  const { dismiss, undo } = useProposalActions();
  const task = useTaskLine(p.task_id);
  const pending = p.status === "pending";
  const title = task?.title ?? p.summary;
  return (
    <li className="flex min-h-[44px] items-start gap-2 rounded-md py-1.5 pl-2 pr-1 hover:bg-hover">
      <span
        className={`w-[52px] shrink-0 text-ui tabular-nums leading-5 ${
          pending ? "font-medium text-accent-ink" : "text-ink2"
        }`}
      >
        {p.plan?.start ? formatTime(p.plan.start) : "Later"}
      </span>
      <button
        type="button"
        onClick={() => p.task_id && useUI.getState().openDetail(p.task_id)}
        className="min-w-0 flex-1 text-left"
      >
        <span className="block truncate text-ui leading-5 text-ink">
          {task?.title ?? <span className="skel inline-block h-3 w-40 align-middle" />}
        </span>
        <span
          className="block truncate text-meta leading-4 text-ink3"
          title={p.reason ?? undefined}
        >
          {p.plan?.start
            ? formatDuration(p.plan.minutes ?? 0)
            : `Moves to ${formatDue(p.plan?.move_to ?? today, today)}`}
          {p.reason ? ` · ${p.reason}` : ""}
        </span>
      </button>
      {pending ? (
        <button
          type="button"
          aria-label={`Leave ${title} out of the plan`}
          title="Leave it as it is"
          className="icon-btn h-8 w-8 shrink-0"
          onClick={() => dismiss(p)}
        >
          <IconClose size={13} />
        </button>
      ) : p.undoable ? (
        <button type="button" className="btn-ghost btn-sm shrink-0" onClick={() => undo(p)}>
          Undo
        </button>
      ) : null}
    </li>
  );
}

/**
 * Today's plan from the morning plan agent, first in Slate's column: each item with the
 * time it gets, then the ones it moves to a later day. One button accepts what waits.
 */
export function PlanCard({
  today,
  waitingOnly,
}: {
  today: string | undefined;
  /** Leave once every row is answered (a phone's Today, where the card heads the list). */
  waitingOnly?: boolean;
}) {
  const rows = usePlan(today);
  const qc = useQueryClient();
  const { apply, dismiss } = usePendingActions();
  if (!today || rows.length === 0) return null;
  const waiting = rows.filter((p) => p.status === "pending");
  if (waitingOnly && waiting.length === 0) return null;
  const answer = async (accept: boolean) => {
    const to = accept ? "applied" : "dismissed";
    let answered = 0;
    for (const p of waiting) {
      // One after another, so two changes never write the same day at once.
      const done = await (accept
        ? apply.mutateAsync({ id: p.id })
        : dismiss.mutateAsync(p.id)
      ).catch(() => null);
      if (done?.status === to) answered += 1;
    }
    if (answered < waiting.length) {
      // A newer plan replaced this one, or an item changed: show what waits now.
      qc.invalidateQueries({ queryKey: qk.pending });
    }
    useUI.getState().toast({
      message: !accept
        ? "Plan dismissed"
        : answered === waiting.length
          ? "Today is planned"
          : `${answered} of ${waiting.length} planned. The rest had changed, so the plan was read again.`,
    });
  };
  return (
    <section
      aria-label="Today's plan"
      className="mt-3 rounded-lg border border-line bg-panel px-1.5 pb-1.5 pt-2.5"
    >
      {/* The answers sit in the header, so a long plan never pushes them below the fold. */}
      <header className="flex min-h-[32px] flex-wrap items-center gap-1.5 pl-2 pr-1">
        <h3 className="flex-1 text-ui font-semibold text-ink">Today's plan</h3>
        {waiting.length > 0 ? (
          <>
            <button type="button" className="btn btn-sm" onClick={() => answer(false)}>
              Dismiss
            </button>
            <button type="button" className="btn-agent btn-sm" onClick={() => answer(true)}>
              Accept plan
            </button>
          </>
        ) : (
          <span className="pr-1 text-meta text-ink3">On your calendar</span>
        )}
      </header>
      <ul className="mt-1">
        {rows.map((p) => (
          <PlanRow key={p.id} change={p} today={today} />
        ))}
      </ul>
    </section>
  );
}
