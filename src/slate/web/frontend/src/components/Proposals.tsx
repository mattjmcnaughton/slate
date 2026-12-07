import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PendingChange, Task } from "../lib/api";
import { api } from "../lib/api";
import { formatRelative } from "../lib/dates";
import { later } from "../lib/later";
import { findTask, qk, useAgents, usePendingActions } from "../lib/queries";
import { useUI } from "../stores/ui";
import { Markdown } from "./Markdown";
import { StatusIcon } from "./icons";

const NAMES: Record<string, string> = {
  agent: "Slate",
  mcp: "An MCP client",
  duplicates: "Duplicate detection",
  triage: "Triage",
  categorize: "Categorize",
  cleanup: "Clean up",
};

/** Who made a change: the chat agent, an MCP client, or a background agent by name. */
export function useAgentName(): (origin: string) => string {
  const agents = useAgents().data;
  return (origin) => agents?.find((a) => a.key === origin)?.name ?? NAMES[origin] ?? origin;
}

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
const isDelete = (p: PendingChange) => p.tool === "delete_task";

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
        <span className="min-w-[11rem] flex-1 truncate text-meta text-ink3">
          {name(p.origin)}
          {p.created_at ? `, ${formatRelative(p.created_at)}` : ""}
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
