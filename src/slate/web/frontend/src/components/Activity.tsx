import { useState } from "react";
import { FIELD, describeValue } from "../lib/activity";
import { type AuditEntry, type AuditQuery, type AuditVerification, api } from "../lib/api";
import { formatRelative } from "../lib/dates";
import { useGo } from "../lib/nav";
import { type Lookups, useAudit, useLookups, useUndoAudit } from "../lib/queries";
import { Avatar } from "./People";
import { IconUndo } from "./icons";

const WHO: [string, string][] = [
  ["", "Everyone"],
  ["owner", "You"],
  ["assistant", "Slate agent"],
  ["background", "Background agents"],
  ["mcp", "MCP clients"],
  ["system", "Slate itself"],
];

const WHAT: [string, string][] = [
  ["", "Every change"],
  ["task.", "Items"],
  ["comment.", "Comments"],
  ["project.", "Projects"],
  ["area.", "Areas"],
  ["label.", "Labels"],
  ["settings.", "Settings"],
  ["review.", "Review"],
  ["agent.", "Named agents"],
  ["calendar_account.", "Calendars"],
  ["api_key.", "API keys"],
  ["ai_key.", "AI key"],
  ["auth.", "Sign-ins"],
];

const VERB: Record<string, string> = {
  "task.created": "added",
  "task.updated": "changed",
  "task.completed": "completed",
  "task.canceled": "canceled",
  "task.reopened": "reopened",
  "task.deleted": "moved to the Trash",
  "task.restored": "restored",
  "task.purged": "deleted for good",
  "comment.created": "commented on",
  "comment.updated": "edited a comment on",
  "comment.deleted": "deleted a comment on",
  "agent.renamed": "renamed the agent",
  "review.proposed": "proposed",
  "review.applied": "applied",
  "review.dismissed": "dismissed",
  "review.undone": "undid",
  "review.failed": "could not apply",
  "auth.signed_in": "signed in",
  "workspace.created": "created the workspace",
  "settings.updated": "changed settings",
  "api_key.created": "created the key",
  "api_key.renamed": "renamed the key",
  "api_key.revoked": "revoked the key",
  "api_key.updated": "changed the key",
  "ai_key.saved": "saved the AI key",
  "ai_key.deleted": "removed the AI key",
  "conversation.created": "started the conversation",
  "conversation.renamed": "renamed the conversation",
  "conversation.archived": "archived the conversation",
};

const NOUN: Record<string, string> = {
  project: "the project",
  area: "the area",
  label: "the label",
  calendar_account: "the calendar",
  agent: "the agent",
};

function sentence(e: AuditEntry): string {
  const [kind, verb] = e.action.split(".");
  const known = VERB[e.action];
  if (known) {
    if (/^(settings|auth|workspace|ai_key)\./.test(e.action)) return known;
    return `${known} ${e.target.label}`.trim();
  }
  const noun = NOUN[kind] ?? kind;
  const did = { created: "created", updated: "changed", deleted: "deleted" }[verb] ?? verb;
  return `${did} ${noun} ${e.target.label}`.trim();
}

function who(e: AuditEntry): string {
  return e.actor.type === "owner" ? "You" : e.actor.name || "Someone";
}

function fieldName(field: string): string {
  if (field.startsWith("background_agents.")) {
    const [, agent, key] = field.split(".");
    return `${agent} ${key ?? ""}`.trim();
  }
  if (field.startsWith("planning.")) return field.slice(9).replace(/\./g, " ");
  if (field === "in_trash") return "in the Trash";
  return FIELD[field]?.replace(/^the /, "") ?? field.replace(/_/g, " ");
}

function shown(field: string, v: unknown, lookups: Lookups): string {
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (v !== null && typeof v === "object" && !Array.isArray(v) && !("text" in v)) {
    return JSON.stringify(v);
  }
  const s = describeValue(field, v, lookups);
  if (s === null) return "empty";
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

/** What changed, field by field: "priority: none → Urgent". */
function Changes({ e, lookups }: { e: AuditEntry; lookups: Lookups }) {
  const rows = Object.entries(e.changes);
  if (rows.length === 0) return null;
  const made = e.action.endsWith(".created");
  const gone = e.action.endsWith(".deleted") && e.target.type !== "task";
  return (
    <ul className="mt-1 space-y-0.5 text-meta text-ink2">
      {rows.slice(0, 6).map(([field, c]) => (
        <li key={field} className="break-words">
          <span className="text-ink3">{fieldName(field)}: </span>
          {c.changed ? (
            <span className="italic text-ink3">changed (the value is never logged)</span>
          ) : made ? (
            shown(field, c.after, lookups)
          ) : gone ? (
            <span className="line-through decoration-ink3/60">
              {shown(field, c.before, lookups)}
            </span>
          ) : (
            <>
              <span className="line-through decoration-ink3/60">
                {shown(field, c.before, lookups)}
              </span>
              {" → "}
              {shown(field, c.after, lookups)}
            </>
          )}
        </li>
      ))}
      {rows.length > 6 && <li className="text-ink3">and {rows.length - 6} more</li>}
    </ul>
  );
}

const SOURCE: Record<string, string> = {
  ui: "in Slate",
  rest: "REST API",
  mcp: "MCP",
  agent: "agent",
  system: "Slate",
};

function Entry({ e, lookups }: { e: AuditEntry; lookups: Lookups }) {
  const undo = useUndoAudit();
  const go = useGo();
  const undone = e.reversed_by !== null;
  const isTask = e.item_id && (e.target.type === "task" || e.target.type === "comment");
  return (
    <li className="flex gap-3 py-3">
      <span className="mt-0.5">
        <Avatar name={e.actor.name || who(e)} agent={e.actor.type !== "owner"} size={20} />
      </span>
      <div className="min-w-0 flex-1">
        <p className={`text-ui ${undone ? "text-ink3" : "text-ink"}`}>
          {e.reverses_id && (
            <span className="mr-1 inline-flex items-center gap-1 text-ink3">
              <IconUndo size={12} />
              Undo:
            </span>
          )}
          <span className="font-medium">{who(e)}</span>{" "}
          <span className={undone ? "line-through decoration-ink3/50" : ""}>{sentence(e)}</span>
          {undone && <span className="ml-1 text-meta text-ink3">· undone</span>}
        </p>
        <Changes e={e} lookups={lookups} />
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-meta text-ink3">
          <time dateTime={e.occurred_at} title={new Date(e.occurred_at).toLocaleString()}>
            {formatRelative(e.occurred_at)}
          </time>
          <span>· {SOURCE[e.source] ?? e.source}</span>
          {typeof e.meta.via === "string" && <span>· {e.meta.via}</span>}
          <span title={`Entry ${e.seq}, hash ${e.hash}`}>· #{e.seq}</span>
          {isTask && (
            <button
              type="button"
              className="underline decoration-ink3/40 hover:text-ink"
              onClick={() => go(`/settings/activity/${e.item_id}`)}
            >
              history
            </button>
          )}
        </p>
      </div>
      {e.undoable ? (
        <button
          type="button"
          className="btn-ghost btn-sm h-8 shrink-0 self-start"
          disabled={undo.isPending}
          title={e.reverses_id ? "Undo the undo: put the change back" : undefined}
          onClick={() => undo.mutate([e.id])}
        >
          {e.reverses_id ? "Redo" : "Undo"}
        </button>
      ) : (
        !undone &&
        e.why_not &&
        !e.reverses_id && (
          <span
            className="w-[58px] shrink-0 cursor-help self-start pt-1.5 text-center text-meta text-ink3"
            title={e.why_not}
          >
            No undo
          </span>
        )
      )}
    </li>
  );
}

function dayOf(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
  });
}

function startOf(day: string, plus = 0): string | undefined {
  if (!day) return undefined;
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() + plus);
  return d.toISOString();
}

function Verify() {
  const [result, setResult] = useState<AuditVerification | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        className="btn btn-sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            setResult(await api.verifyAudit());
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Checking…" : "Verify the log"}
      </button>
      {result &&
        (result.ok ? (
          <span className="text-meta text-done" role="status">
            Intact: all {result.entries} entries chain from the first, ending at{" "}
            <code title={result.head_hash}>{result.head_hash.slice(0, 12)}</code>
          </span>
        ) : (
          <span className="text-meta text-red" role="alert">
            Broken at entry {result.broken_at}: {result.problem}
          </span>
        ))}
    </div>
  );
}

/** Settings → Activity: every change to the workspace, who made it, and an Undo where one
 * can be taken back. With an item id in the path, that item's whole history. */
export function ActivityTab({ itemId }: { itemId?: string }) {
  const go = useGo();
  const lookups = useLookups();
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const q: AuditQuery = {
    actor_type: actor || undefined,
    action: action || undefined,
    item_id: itemId,
    since: startOf(from),
    until: startOf(to, 1),
  };
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, isLoading } = useAudit(q);
  const entries = data?.pages.flatMap((p) => p.entries) ?? [];
  const days: [string, AuditEntry[]][] = [];
  for (const e of entries) {
    const d = dayOf(e.occurred_at);
    if (days[days.length - 1]?.[0] !== d) days.push([d, []]);
    days[days.length - 1][1].push(e);
  }
  const subject = itemId && entries.find((e) => e.item_id === itemId && e.target.type === "task");
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto max-w-[760px] px-5 pb-16 pt-6 desk:px-8 desk:pt-7">
        <h2 className="text-heading font-semibold tracking-[-0.01em]">Activity</h2>
        <p className="mt-1 text-meta text-ink3">
          Every change to Slate, by you, the assistant, background agents, and MCP clients, kept for
          good. Each entry is chained to the one before, so an edited or deleted entry shows up when
          you verify.
        </p>
        <div className="mt-4">
          <Verify />
        </div>
        {itemId ? (
          <div className="mt-4 flex items-center gap-2 rounded-md bg-hover px-3 py-2 text-ui">
            <span className="min-w-0 flex-1 truncate">
              History of {subject ? subject.target.label : "one item"}
            </span>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => go("/settings/activity")}
            >
              Show everything
            </button>
          </div>
        ) : (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <select
              aria-label="Who"
              className="field h-10 w-auto desk:h-8"
              value={actor}
              onChange={(e) => setActor(e.target.value)}
            >
              {WHO.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
            <select
              aria-label="What"
              className="field h-10 w-auto desk:h-8"
              value={action}
              onChange={(e) => setAction(e.target.value)}
            >
              {WHAT.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-1.5 text-meta text-ink3">
              From
              <input
                type="date"
                className="field h-10 w-auto desk:h-8"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
            </label>
            <label className="flex items-center gap-1.5 text-meta text-ink3">
              To
              <input
                type="date"
                className="field h-10 w-auto desk:h-8"
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </label>
          </div>
        )}
        {isLoading ? (
          <div className="skel mt-6 h-24 w-full" />
        ) : entries.length === 0 ? (
          <p className="mt-6 text-ui text-ink3">Nothing here yet.</p>
        ) : (
          days.map(([day, rows]) => (
            <section key={day} className="mt-6">
              <h3 className="border-b border-line pb-1 text-meta font-semibold text-ink3">{day}</h3>
              <ul className="divide-y divide-line">
                {rows.map((e) => (
                  <Entry key={e.id} e={e} lookups={lookups} />
                ))}
              </ul>
            </section>
          ))
        )}
        {hasNextPage && (
          <button
            type="button"
            className="btn btn-sm mt-4"
            disabled={isFetchingNextPage}
            onClick={() => fetchNextPage()}
          >
            {isFetchingNextPage ? "Loading…" : "Older"}
          </button>
        )}
      </div>
    </div>
  );
}
