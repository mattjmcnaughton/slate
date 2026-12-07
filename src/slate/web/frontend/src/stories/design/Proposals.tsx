import { useQueryClient } from "@tanstack/react-query";
import { StatusIcon } from "../../components/icons";
import type { Task, TaskPatch } from "../../lib/api";
import { formatRelative } from "../../lib/dates";
import { findTask, usePatchTask, useTasks } from "../../lib/queries";
import { useUI } from "../../stores/ui";
import { agentName, useDesk } from "./desk";
import type { Proposal } from "./model";

/** Every task by id, from one cached list, for cards that show tasks out of any list. */
export function useTasksById(): Map<string, Task> {
  const { data } = useTasks({ include_closed: true, sort: "created" });
  return new Map((data ?? []).map((t) => [t.id, t]));
}

/**
 * Apply, dismiss, and undo. All three answer in the same frame: the card changes state,
 * the lists update optimistically, and the write follows in the background.
 */
export function useProposalActions() {
  const qc = useQueryClient();
  const patch = usePatchTask();
  const setProposal = useDesk((s) => s.setProposal);

  const undo = (p: Proposal) => {
    for (const u of useDesk.getState().proposalUndo[p.id] ?? []) patch.mutate(u);
    setProposal(p.id, "pending", []);
  };
  return {
    apply: (p: Proposal, announce = false) => {
      const back: { id: string; patch: TaskPatch }[] = [];
      if (p.kind === "merge" && p.duplicate_id) {
        // Stand-in for a real merge: the duplicate leaves every open list.
        const dup = findTask(qc, p.duplicate_id);
        back.push({ id: p.duplicate_id, patch: { status: dup?.status ?? "todo" } });
        patch.mutate({ id: p.duplicate_id, patch: { status: "canceled" } });
      } else if (p.patch) {
        const now = findTask(qc, p.task_id) as unknown as Record<string, unknown> | undefined;
        const before: Record<string, unknown> = {};
        for (const key of Object.keys(p.patch)) before[key] = now?.[key] ?? null;
        back.push({ id: p.task_id, patch: before as TaskPatch });
        patch.mutate({ id: p.task_id, patch: p.patch });
      }
      setProposal(p.id, "applied", back);
      if (announce) {
        useUI.getState().toast({
          message: p.kind === "merge" ? "Merged" : "Applied",
          action: { label: "Undo", run: () => undo(p) },
        });
      }
    },
    dismiss: (p: Proposal, announce = false) => {
      setProposal(p.id, "dismissed", []);
      if (announce) {
        useUI.getState().toast({
          message: p.kind === "merge" ? "Kept both" : "Dismissed",
          action: { label: "Undo", run: () => undo(p) },
        });
      }
    },
    undo,
  };
}

function TaskLine({ task, faded }: { task: Task | undefined; faded?: boolean }) {
  return (
    <button
      type="button"
      onClick={() => task && useUI.getState().openDetail(task.id)}
      className="flex h-7 w-full min-w-0 items-center gap-2 text-left"
    >
      {task ? (
        <StatusIcon status={task.status} />
      ) : (
        <span className="skel h-3.5 w-3.5 rounded-full" />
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

/**
 * One proposed change, from the chat agent or a background agent: what would change,
 * why, and the two answers. New values carry the agent's marigold until you accept them.
 */
export function ProposalCard({
  proposal: p,
  focused,
  inQueue,
}: {
  proposal: Proposal;
  /** The keyboard cursor is on this card (review queue). */
  focused?: boolean;
  /** In the review queue an answered card leaves the list, and a toast offers the undo. */
  inQueue?: boolean;
}) {
  const state = useDesk((s) => s.proposalState[p.id] ?? "pending");
  const tasks = useTasksById();
  const { apply, dismiss, undo } = useProposalActions();
  const merge = p.kind === "merge";
  const pending = state === "pending";

  return (
    <article
      data-proposal={p.id}
      className={`rounded-lg border bg-panel ${focused ? "border-ink/50 shadow-pop" : "border-line"}`}
    >
      <div className="px-3.5 pt-2.5">
        {merge ? (
          <>
            <TaskLine task={tasks.get(p.duplicate_id ?? "")} faded={state === "applied"} />
            <div className="flex h-5 items-center pl-[22px] text-meta text-ink3">
              {state === "applied" ? "merged into" : "is the same as"}
            </div>
            <TaskLine task={tasks.get(p.task_id)} />
          </>
        ) : (
          <>
            <TaskLine task={tasks.get(p.task_id)} />
            <dl className="mt-0.5 grid grid-cols-[64px_1fr] gap-y-0.5 pl-[22px] text-ui">
              {p.changes.map((c) => (
                <div key={c.field} className="contents">
                  <dt className="leading-6 text-ink3">{c.field}</dt>
                  <dd className="flex min-w-0 items-center gap-1.5 leading-6">
                    {c.from && <span className="text-ink3 line-through">{c.from}</span>}
                    <span
                      className={`rounded px-1 ${
                        pending
                          ? "bg-accent/30 text-ink"
                          : state === "applied"
                            ? "text-ink"
                            : "text-ink3"
                      }`}
                    >
                      {c.from ? "" : "+ "}
                      {c.to}
                    </span>
                  </dd>
                </div>
              ))}
            </dl>
          </>
        )}
        <p className="mt-2 font-serif text-body leading-[22px] text-ink2">{p.reason}</p>
      </div>
      <footer className="flex h-11 items-center gap-1.5 pl-3.5 pr-2.5">
        <span className="min-w-0 flex-1 truncate text-meta text-ink3">
          {agentName(p.agent_id)}, {formatRelative(p.created_at)}
        </span>
        {pending ? (
          <>
            <button type="button" className="btn btn-sm" onClick={() => dismiss(p, inQueue)}>
              {merge ? "Keep both" : "Dismiss"}
              {focused && <kbd className="kbd">X</kbd>}
            </button>
            <button type="button" className="btn-agent btn-sm" onClick={() => apply(p, inQueue)}>
              {merge ? "Merge" : "Apply"}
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
              className={`text-meta font-medium ${state === "applied" ? "text-done" : "text-ink3"}`}
            >
              {state === "applied"
                ? merge
                  ? "Merged"
                  : "Applied"
                : merge
                  ? "Kept both"
                  : "Dismissed"}
            </span>
            <button type="button" className="btn-ghost btn-sm" onClick={() => undo(p)}>
              Undo
            </button>
          </>
        )}
      </footer>
    </article>
  );
}
