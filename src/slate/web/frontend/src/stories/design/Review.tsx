import { useEffect } from "react";
import { Empty } from "../../components/TaskList";
import { IconCheck, IconUndo } from "../../components/icons";
import { formatRelative } from "../../lib/dates";
import { useUI } from "../../stores/ui";
import { PanelFrame } from "./Panels";
import { ProposalCard } from "./Proposals";
import { agentName, useDesk, useQueue } from "./desk";
import { AGENT_MODES, type AgentAction, type AgentMode, type BackgroundAgent } from "./model";
import { useGo } from "./nav";

/** Propose, Auto-apply, or Autonomous: the same control wherever an agent's mode is set. */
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

export const modeDoes = (mode: AgentMode) => AGENT_MODES.find((m) => m.value === mode)?.does ?? "";

function AgentSection({ agent, cursorId }: { agent: BackgroundAgent; cursorId?: string }) {
  const queue = useQueue().filter((p) => p.agent_id === agent.id);
  const setAgentMode = useDesk((s) => s.setAgentMode);
  return (
    <section className="mt-6 first:mt-4">
      <header className="flex min-h-[32px] flex-wrap items-center gap-x-2 gap-y-1 px-5">
        <h2 className="text-ui font-semibold text-ink">{agent.name}</h2>
        <span className="text-meta tabular-nums text-ink3">{queue.length || ""}</span>
        <span className="flex-1" />
        <ModeSeg
          label={`${agent.name} mode`}
          value={agent.mode}
          onChange={(mode) => setAgentMode(agent.id, mode)}
        />
      </header>
      <p className="min-h-[32px] px-5 pt-1 text-meta text-ink3">{modeDoes(agent.mode)}</p>
      <div className="mt-2 flex flex-col gap-2 px-5">
        {queue.map((p) => (
          <ProposalCard key={p.id} proposal={p} focused={p.id === cursorId} inQueue />
        ))}
        {queue.length === 0 && (
          <p className="flex h-11 items-center rounded-lg border border-dashed border-line px-3.5 text-ui text-ink3">
            Nothing waiting. Last ran {formatRelative(agent.last_run_at)}.
          </p>
        )}
      </div>
    </section>
  );
}

/** A change an agent made on its own: what, why, and one click to take it back. */
function ActionRow({ action }: { action: AgentAction }) {
  const setUndone = useDesk((s) => s.setUndone);
  return (
    <li className="flex gap-3 border-b border-line/70 px-5 py-3">
      <span className={`mt-[3px] ${action.undone ? "text-ink3" : "text-done"}`}>
        {action.undone ? <IconUndo size={14} /> : <IconCheck size={14} />}
      </span>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => useUI.getState().openDetail(action.task_id)}
          className={`block text-left text-ui font-medium ${
            action.undone ? "text-ink3 line-through decoration-ink3/50" : "text-ink"
          }`}
        >
          {action.summary}
        </button>
        <p className="mt-0.5 font-serif text-body leading-[22px] text-ink2">{action.reason}</p>
        <p className="mt-1 text-meta text-ink3">
          {agentName(action.agent_id)}, {formatRelative(action.applied_at)}
          {action.undone && ". Undone."}
        </p>
      </div>
      <button
        type="button"
        className="btn btn-sm w-[58px] shrink-0"
        onClick={() => setUndone(action.id, !action.undone)}
      >
        {action.undone ? "Redo" : "Undo"}
      </button>
    </li>
  );
}

/**
 * The review queue: what background agents want to change, grouped by agent with its
 * mode right there, then what they already changed on their own.
 * J and K move between proposals, A applies, X dismisses.
 */
export function ReviewPanel() {
  const queue = useQueue();
  const agents = useDesk((s) => s.agents);
  const actions = useDesk((s) => s.actions);
  const cursor = useDesk((s) => s.reviewCursor);
  const go = useGo();
  // The cursor walks the cards in the order they are drawn: by agent, then by time.
  const ordered = agents.flatMap((a) => queue.filter((p) => p.agent_id === a.id));
  const cursorId = ordered[Math.min(cursor, ordered.length - 1)]?.id;

  useEffect(() => {
    if (!cursorId) return;
    document.querySelector(`[data-proposal="${cursorId}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursorId]);

  const quiet = queue.length === 0 && actions.length === 0;
  return (
    <PanelFrame
      title="Review"
      sub={queue.length ? `${queue.length} waiting for you` : "Nothing waiting"}
      actions={
        <button type="button" className="btn-ghost btn-sm" onClick={() => go("/settings/agents")}>
          Agent settings
        </button>
      }
    >
      {quiet ? (
        <Empty
          title="Nothing to review"
          body="Agents put changes here when they want your say. Changes they make on their own show up here too, each with an undo."
        />
      ) : (
        <>
          {agents.map((a) => (
            <AgentSection key={a.id} agent={a} cursorId={cursorId} />
          ))}
          {actions.length > 0 && (
            <section className="mt-8 pb-10">
              <h2 className="flex items-baseline gap-2 border-b border-line px-5 pb-1.5 text-ui font-semibold">
                Applied without asking
                <span className="text-meta font-normal text-ink3">
                  by agents in Auto-apply or Autonomous mode
                </span>
              </h2>
              <ol>
                {actions.map((a) => (
                  <ActionRow key={a.id} action={a} />
                ))}
              </ol>
            </section>
          )}
        </>
      )}
    </PanelFrame>
  );
}

/** The proposals in cursor order, for the shell's J, K, A, and X keys. */
export function reviewOrder() {
  const s = useDesk.getState();
  const open = s.proposals.filter(
    (p) => p.agent_id !== "chat" && (s.proposalState[p.id] ?? "pending") === "pending",
  );
  return s.agents.flatMap((a) => open.filter((p) => p.agent_id === a.id));
}
