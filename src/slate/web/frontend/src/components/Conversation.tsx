import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { type AppliedEvent, plain, sendMessage } from "../lib/agentStream";
import { type AgentMessage, ApiError, type PendingChange, api } from "../lib/api";
import { useGo } from "../lib/nav";
import {
  qk,
  refreshAfterAgent,
  rememberPending,
  useAgentSettings,
  usePendingChanges,
} from "../lib/queries";
import { type Exchange, useDesk } from "../stores/desk";
import { useUI } from "../stores/ui";
import { Markdown } from "./Markdown";
import { ProposalCard, useProposalActions } from "./Proposals";
import { IconCheck, IconMic } from "./icons";

const TOOL_LABELS: Record<string, string> = {
  get_overview: "Read your overview",
  find_tasks: "Searched items",
  get_task: "Read an item",
  list_pending_changes: "Read pending changes",
  save_tasks: "Saved items",
  complete_task: "Completed an item",
  reopen_task: "Reopened an item",
  delete_task: "Drafted a delete",
  add_comment: "Commented",
  save_project: "Saved a project",
  save_area: "Saved an area",
  save_label: "Saved a label",
};

export function fromHistory(messages: AgentMessage[]): Exchange[] {
  const out: Exchange[] = [];
  for (const m of messages) {
    if (m.role === "owner") {
      out.push({
        key: m.id,
        owner: { content: m.content, images: [], imageCount: m.image_count },
        tools: [],
        text: "",
        pendingIds: [],
        applied: [],
        streaming: false,
      });
    } else if (out.length) {
      const last = out[out.length - 1];
      last.text = m.content;
      last.pendingIds = m.pending_change_ids;
    }
  }
  return out;
}

/** The conversation: history from the server until this session sends, then the live copy. */
export function useConversation(): { exchanges: Exchange[]; loading: boolean } {
  const settings = useAgentSettings().data;
  const history = useQuery({
    queryKey: qk.conversation,
    queryFn: api.conversation,
    enabled: Boolean(settings?.enabled),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const live = useDesk((s) => s.live);
  const exchanges = useMemo(() => live ?? fromHistory(history.data ?? []), [live, history.data]);
  return { exchanges, loading: Boolean(settings?.enabled) && history.isLoading };
}

/**
 * Send one message and stream the reply into the conversation. Lists refetch only when the
 * agent applied something; drafted changes land in the pending cache as they arrive.
 */
export async function sendToAgent(
  qc: QueryClient,
  input: { content: string; images: File[]; voice?: boolean; screen?: string },
) {
  const desk = useDesk.getState();
  const key = `live-${Date.now()}`;
  const history = qc.getQueryData<AgentMessage[]>(qk.conversation) ?? [];
  desk.setLive((xs) => [
    ...(xs ?? fromHistory(history)),
    {
      key,
      owner: {
        content: input.content.trim(),
        images: input.images.map((f) => URL.createObjectURL(f)),
        imageCount: input.images.length,
        voice: input.voice,
      },
      tools: [],
      text: "",
      pendingIds: [],
      applied: [],
      streaming: true,
    },
  ]);
  const update = (fn: (x: Exchange) => Exchange) => useDesk.getState().patchExchange(key, fn);
  try {
    await sendMessage(input, (ev) => {
      if (ev.type === "delta") update((x) => ({ ...x, text: x.text + ev.text }));
      else if (ev.type === "tool")
        update((x) => {
          const tools = [...x.tools];
          let at = -1;
          tools.forEach((t, i) => {
            if (t.name === ev.name && t.status === "started") at = i;
          });
          if (ev.status === "started") tools.push({ name: ev.name, status: "started" });
          else if (at >= 0) tools[at] = { name: ev.name, status: ev.status };
          return { ...x, tools };
        });
      else if (ev.type === "pending_change") {
        rememberPending(qc, ev.change);
        update((x) => ({ ...x, pendingIds: [...x.pendingIds, ev.change.id] }));
      } else if (ev.type === "applied") {
        refreshAfterAgent(qc);
        update((x) => ({ ...x, applied: [...x.applied, ev.applied] }));
      } else if (ev.type === "error") update((x) => ({ ...x, error: ev.message }));
    });
  } catch (err) {
    update((x) => ({
      ...x,
      error: err instanceof Error ? err.message : String(err),
      errorCode: err instanceof ApiError ? err.code : undefined,
    }));
    // The key was removed or never added: refresh what the home screen knows.
    if (err instanceof ApiError && err.code === "model_key_required") {
      qc.invalidateQueries({ queryKey: qk.agentSettings });
    }
  } finally {
    update((x) => ({ ...x, streaming: false }));
  }
}

function KeyLink() {
  const go = useGo();
  return (
    <button
      type="button"
      onClick={() => go("/settings/agents")}
      className="ml-1 font-medium text-ink underline decoration-ink/30 underline-offset-2"
    >
      Add your AI key
    </button>
  );
}

/** What the agent changed on its own in a reply, as rows you can open. */
function AppliedCard({ a }: { a: AppliedEvent }) {
  return (
    <section className="overflow-hidden rounded-lg border border-line bg-panel">
      <h3 className="flex min-h-[32px] items-center gap-2 border-b border-line px-4 text-meta font-medium text-ink3">
        <span className="text-done">
          <IconCheck size={12} />
        </span>
        <span className="min-w-0 flex-1 truncate">{a.summary}</span>
      </h3>
      {a.tasks.slice(0, 6).map((t) => (
        <button
          type="button"
          key={String(t.id)}
          onClick={() => useUI.getState().openDetail(String(t.id))}
          className="flex min-h-[44px] w-full items-center gap-2 border-b border-line/70 px-4 text-left last:border-b-0 hover:bg-hover desk:min-h-[36px]"
        >
          <span className="min-w-0 flex-1 truncate text-ui text-ink">{plain(t.title)}</span>
          <span className="text-meta tabular-nums text-ink3">{String(t.key ?? "")}</span>
        </button>
      ))}
    </section>
  );
}

function ProposalsCard({ ids, byId }: { ids: string[]; byId: Map<string, PendingChange> }) {
  const { apply } = useProposalActions();
  const list = ids.map((id) => byId.get(id)).filter((p): p is PendingChange => Boolean(p));
  const open = list.filter((p) => p.status === "pending" && p.tool !== "delete_task");
  if (!list.length) return null;
  return (
    <div className="flex flex-col gap-2">
      {list.map((p) => (
        <ProposalCard key={p.id} change={p} />
      ))}
      {/* Always present, so answering the last card does not pull the page up. */}
      <div className="flex h-7 items-center justify-end">
        {open.length > 1 && (
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => {
              for (const p of open) apply(p);
            }}
          >
            Apply all {open.length}
          </button>
        )}
      </div>
    </div>
  );
}

function ExchangeView({ x, byId }: { x: Exchange; byId: Map<string, PendingChange> }) {
  const steps = x.tools.filter((t) => t.status !== "started" || x.streaming);
  return (
    <div className="flex flex-col gap-4">
      <div className="max-w-[86%] self-end rounded-xl rounded-br bg-hover px-3.5 py-2.5 text-body text-ink">
        {x.owner.voice && (
          <div className="mb-1 flex items-center gap-1.5 text-meta text-ink3">
            <IconMic size={12} />
            Voice memo. Audio not kept.
          </div>
        )}
        {x.owner.images.length > 0 && (
          <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
            {x.owner.images.map((src) => (
              <img
                key={src}
                src={src}
                alt="Attached"
                className="h-16 max-w-[120px] rounded-md border border-line2 object-cover"
              />
            ))}
          </div>
        )}
        {x.owner.images.length === 0 && x.owner.imageCount > 0 && (
          <div className="mb-1 text-meta text-ink3">
            {x.owner.imageCount} image{x.owner.imageCount > 1 ? "s" : ""}, read once and not kept
          </div>
        )}
        {x.owner.content && (
          <div className="whitespace-pre-wrap break-words">
            {x.owner.content.length > 600 ? `${x.owner.content.slice(0, 600)}…` : x.owner.content}
          </div>
        )}
      </div>

      <div className="flex gap-3">
        {/* The agent's mark. It blinks only while the agent is working. */}
        <span
          className={`caret mt-[5px] text-prose ${x.streaming ? "caret-live" : ""}`}
          aria-hidden
        />
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {steps.length > 0 && (
            <ul className="flex flex-wrap gap-x-4 gap-y-0.5 text-meta leading-[26px] text-ink3">
              {steps.map((s, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: steps only append
                <li key={i} className="flex items-center gap-1">
                  {s.status === "done" ? <IconCheck size={12} /> : <span>…</span>}
                  {TOOL_LABELS[s.name] ?? s.name.replace(/_/g, " ")}
                </li>
              ))}
            </ul>
          )}
          {x.text ? (
            <div className="md">
              <Markdown plain>{x.text}</Markdown>
            </div>
          ) : (
            x.streaming && steps.length === 0 && <div className="h-[26px]" />
          )}
          {x.error && (
            <div className="rounded-md border border-red/40 px-3 py-2 text-meta text-red">
              {x.error}
              {x.errorCode === "model_key_required" && <KeyLink />}
            </div>
          )}
          {x.applied.map((a, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: applied events only append
            <AppliedCard key={i} a={a} />
          ))}
          {x.pendingIds.length > 0 && <ProposalsCard ids={x.pendingIds} byId={byId} />}
        </div>
      </div>
    </div>
  );
}

export function Conversation({ exchanges }: { exchanges: Exchange[] }) {
  const pending = usePendingChanges().data;
  const byId = useMemo(() => new Map((pending ?? []).map((p) => [p.id, p])), [pending]);
  const ref = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the reply as it streams
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [exchanges]);
  return (
    <div ref={ref} className="scroll-thin min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto flex max-w-[680px] flex-col gap-9 px-4 pb-8 pt-6 desk:px-6 desk:pt-8">
        {exchanges.map((x) => (
          <ExchangeView key={x.key} x={x} byId={byId} />
        ))}
      </div>
    </div>
  );
}
