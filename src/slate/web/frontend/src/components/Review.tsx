import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { AgentMode, BackgroundAgent, PendingChange } from "../lib/api";
import { formatRelative } from "../lib/dates";
import { useGo } from "../lib/nav";
import {
  isBackground,
  qk,
  useAgents,
  usePatchAgent,
  usePendingActions,
  usePendingChanges,
  useRunAgent,
} from "../lib/queries";
import { useDesk } from "../stores/desk";
import { useUI } from "../stores/ui";
import { PanelFrame } from "./Panels";
import { ProposalCard, useAgentName } from "./Proposals";
import { Empty, RowsSkeleton } from "./TaskList";
import { IconCheck, IconUndo } from "./icons";

/** One set of modes for Slate's own agent, each MCP client, and each background agent. */
export const AGENT_MODES: { value: AgentMode; label: string; does: string }[] = [
  {
    value: "ask_first",
    label: "Ask first",
    does: "Suggests changes and waits. Nothing changes until you apply it.",
  },
  {
    value: "apply_small",
    label: "Apply small changes",
    does: "Applies changes that are easy to undo, such as dates, projects, labels, and new items, each with an Undo. Rewrites and merges wait for you.",
  },
  {
    value: "apply_everything",
    label: "Apply everything",
    does: "Applies every change at once, each with an Undo. Settings and deletes that can't be undone still wait for you.",
  },
];

export const modeDoes = (mode: AgentMode) => AGENT_MODES.find((m) => m.value === mode)?.does ?? "";

export const modeLabel = (mode: AgentMode) =>
  AGENT_MODES.find((m) => m.value === mode)?.label ?? "";

/** Ask first, Apply small changes, or Apply everything: the same control for every agent. */
export function ModeSeg({
  value,
  onChange,
  label,
}: {
  value: AgentMode;
  onChange: (mode: AgentMode) => void;
  label: string;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {AGENT_MODES.map((m) => (
        <button
          key={m.value}
          type="button"
          aria-pressed={value === m.value}
          title={m.does}
          onClick={() => onChange(m.value)}
        >
          {m.label}
        </button>
      ))}
    </div>
  );
}

/** Proposals still waiting, in the order the queue draws them: by agent, then the rest. */
export function queueOrder(all: PendingChange[], agents: BackgroundAgent[]): PendingChange[] {
  const open = all.filter((p) => p.status === "pending");
  const keys = [
    ...agents.map((a) => a.key),
    ...new Set(open.filter(isBackground).map((p) => p.origin)),
  ];
  const seen = new Set<string>();
  const out: PendingChange[] = [];
  for (const k of keys) {
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(...open.filter((p) => p.origin === k));
  }
  out.push(...open.filter((p) => !isBackground(p)).reverse());
  return out;
}

/** The queue's cards in cursor order, read from the cache, for the shell's J, K, A, and X. */
export function reviewOrder(qc: QueryClient): PendingChange[] {
  return queueOrder(
    qc.getQueryData<PendingChange[]>(qk.pending) ?? [],
    qc.getQueryData<BackgroundAgent[]>(qk.agents) ?? [],
  );
}

function AgentSection({
  title,
  agent,
  cards,
  cursorId,
}: {
  title: string;
  agent?: BackgroundAgent;
  cards: PendingChange[];
  cursorId?: string;
}) {
  const patch = usePatchAgent();
  const run = useRunAgent();
  return (
    <section className="mt-6 first:mt-4">
      <header className="flex min-h-[32px] flex-wrap items-center gap-x-2 gap-y-1 px-4 desk:px-5">
        <h2 className="text-ui font-semibold text-ink">{title}</h2>
        <span className="text-meta tabular-nums text-ink3">{cards.length || ""}</span>
        <span className="flex-1" />
        {agent?.enabled && (
          <ModeSeg
            label={`${agent.name} mode`}
            value={agent.mode}
            onChange={(mode) => patch.mutate({ key: agent.key, mode })}
          />
        )}
      </header>
      {agent && (
        <p className="min-h-[32px] px-4 pt-1 text-meta text-ink3 desk:px-5">
          {agent.enabled ? modeDoes(agent.mode) : "Off. It does not run."}
        </p>
      )}
      <div className="mt-2 flex flex-col gap-2 px-4 desk:px-5">
        {cards.map((p) => (
          <ProposalCard key={p.id} change={p} focused={p.id === cursorId} />
        ))}
        {cards.length === 0 && agent?.enabled && (
          <div className="flex min-h-[44px] items-center gap-2 rounded-lg border border-dashed border-line px-3.5 text-ui text-ink3">
            <span className="flex-1">
              Nothing waiting.
              {agent.last_run_at ? ` Last ran ${formatRelative(agent.last_run_at)}.` : ""}
            </span>
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={run.isPending}
              onClick={() => run.mutate(agent.key)}
            >
              Run now
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

/** What a change did to an item's fields, in a line: "priority: 3 → 1, due: none → Dec 31". */
function changeLine(change: PendingChange): string {
  return (change.changes ?? [])
    .map((c) =>
      c.field === "description"
        ? "description"
        : `${c.field.toLowerCase()}: ${c.from ?? "none"} → ${c.to ?? "none"}`,
    )
    .join(", ");
}

/**
 * A change an agent made on its own: what, why, and one tap to take it back. `compact`
 * is the row under a reply in the conversation, which already says who and when.
 */
export function ActionRow({ change, compact }: { change: PendingChange; compact?: boolean }) {
  const { undo } = usePendingActions();
  const name = useAgentName();
  const undone = change.status === "undone";
  const line = changeLine(change);
  return (
    <li className="flex gap-3 border-b border-line/70 px-4 py-3 last:border-b-0 desk:px-5">
      <span className={`mt-[3px] ${undone ? "text-ink3" : "text-done"}`}>
        {undone ? <IconUndo size={14} /> : <IconCheck size={14} />}
      </span>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => change.task_id && useUI.getState().openDetail(change.task_id)}
          className={`block text-left text-ui font-medium ${
            undone ? "text-ink3 line-through decoration-ink3/50" : "text-ink"
          }`}
        >
          {change.summary}
        </button>
        {line && <p className="mt-0.5 line-clamp-2 break-words text-ui text-ink2">{line}</p>}
        {change.reason && (
          <p className="mt-0.5 font-serif text-body leading-[22px] text-ink2">{change.reason}</p>
        )}
        {compact ? (
          undone && <p className="mt-1 text-meta text-ink3">Undone.</p>
        ) : (
          <p className="mt-1 text-meta text-ink3">
            {name(change.origin, change.agent_id)}
            {change.resolved_at ? `, ${formatRelative(change.resolved_at)}` : ""}
            {undone && ". Undone."}
          </p>
        )}
      </div>
      {!undone &&
        (change.undoable !== false ? (
          <button
            type="button"
            className="btn btn-sm w-[58px] shrink-0"
            onClick={() => undo.mutate(change.id)}
          >
            Undo
          </button>
        ) : (
          <span className="w-[58px] shrink-0 pt-1.5 text-center text-meta text-ink3">No undo</span>
        ))}
    </li>
  );
}

/**
 * The review queue: what background agents want to change, grouped by agent with its
 * mode right there, then what they already changed on their own.
 * J and K move between proposals, A applies, X dismisses.
 */
export function ReviewPanel() {
  const all = usePendingChanges().data;
  const agents = useAgents().data ?? [];
  const cursor = useDesk((s) => s.reviewCursor);
  const name = useAgentName();
  const go = useGo();
  const ordered = queueOrder(all ?? [], agents);
  const cursorId = ordered[Math.min(cursor, ordered.length - 1)]?.id;

  useEffect(() => {
    if (!cursorId) return;
    document.querySelector(`[data-proposal="${cursorId}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursorId]);

  const groups = [
    ...agents.map((a) => ({ key: a.key, title: a.name, agent: a as BackgroundAgent | undefined })),
    ...[...new Set(ordered.filter(isBackground).map((p) => p.origin))]
      .filter((o) => !agents.some((a) => a.key === o))
      .map((o) => ({ key: o, title: name(o), agent: undefined })),
  ];
  const others = ordered.filter((p) => !isBackground(p));
  const actions = (all ?? [])
    .filter((p) => p.auto_applied)
    .sort((a, b) => (b.resolved_at ?? "").localeCompare(a.resolved_at ?? ""))
    .slice(0, 30);
  const waiting = ordered.length;

  return (
    <PanelFrame
      title="Review"
      sub={all ? (waiting ? `${waiting} waiting for you` : "Nothing waiting") : undefined}
      actions={
        <button type="button" className="btn-ghost btn-sm" onClick={() => go("/settings/agents")}>
          Agents
        </button>
      }
    >
      {!all ? (
        <RowsSkeleton rows={4} />
      ) : waiting === 0 && actions.length === 0 && agents.length === 0 ? (
        <Empty
          title="Nothing to review"
          body="Agents put changes here when they want your say. Changes they make on their own show up here too, each with an undo, for 30 days."
        />
      ) : (
        <div className="pb-10">
          {groups.map((g) => (
            <AgentSection
              key={g.key}
              title={g.title}
              agent={g.agent}
              cards={ordered.filter((p) => p.origin === g.key)}
              cursorId={cursorId}
            />
          ))}
          {others.length > 0 && (
            <AgentSection title="From Slate and MCP clients" cards={others} cursorId={cursorId} />
          )}
          {actions.length > 0 && (
            <section className="mt-8">
              <h2 className="flex flex-wrap items-baseline gap-x-2 border-b border-line px-4 pb-1.5 text-ui font-semibold desk:px-5">
                Applied without asking
                <span className="text-meta font-normal text-ink3">
                  by Slate, MCP clients, and background agents
                </span>
              </h2>
              <ol>
                {actions.map((a) => (
                  <ActionRow key={a.id} change={a} />
                ))}
              </ol>
            </section>
          )}
        </div>
      )}
    </PanelFrame>
  );
}
