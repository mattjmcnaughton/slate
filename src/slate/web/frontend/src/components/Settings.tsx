import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  type ApiKeyCreated,
  type ApiKeyKind,
  type BackgroundAgent,
  type BackgroundAgentPatch,
  type CalendarAccountPatch,
  type McpAgent,
  type Skip,
  type Unavailable,
  api,
} from "../lib/api";
import { addDays, formatRelative, formatShort, formatTime, weekday } from "../lib/dates";
import { useGo } from "../lib/nav";
import {
  qk,
  useAgenda,
  useAgentSettings,
  useAccessRequests,
  useAgents,
  useApiKeyMutations,
  useApiKeys,
  useCalendarAccounts,
  useDismissAccessRequest,
  useMcpAgents,
  useMe,
  usePatchAgent,
  usePatchAgentSettings,
  usePatchSettings,
  usePatchMcpAgent,
  useRunAgent,
  useSettings,
  useTrash,
  useTrashMutations,
} from "../lib/queries";
import { useDesk } from "../stores/desk";
import { useTheme } from "../stores/theme";
import { useUI } from "../stores/ui";
import { ActivityTab } from "./Activity";
import { useAskAgent } from "./Composer";
import { Markdown } from "./Markdown";
import { ModelKeySection } from "./ModelKey";
import { Notifications } from "./Notifications";
import { signOut } from "./Palette";
import { SUGGEST } from "./Panels";
import { Avatar } from "./People";
import { ModeSeg, modeDoes, modeLabel } from "./Review";
import { Switch } from "./Switch";
import { IconClose } from "./icons";

const TABS = [
  { to: "/settings/rules", label: "How I work" },
  { to: "/settings/agents", label: "Agents" },
  { to: "/settings/calendars", label: "Calendars" },
  { to: "/settings/general", label: "General" },
  { to: "/settings/activity", label: "Activity" },
  { to: "/settings/data", label: "Data" },
];

function RulesTab() {
  const s = useAgentSettings().data;
  const patch = usePatchAgentSettings();
  const agents = useAgents().data ?? [];
  const [editing, setEditing] = useState(() => useDesk.getState().editingRules);
  const [draft, setDraft] = useState<string | null>(null);
  const go = useGo();
  const ask = useAskAgent();
  const text = draft ?? s?.instructions ?? "";
  const save = () => {
    if (draft !== null && draft !== s?.instructions) patch.mutate({ instructions: draft });
    setDraft(null);
  };
  const readers = [
    { key: "chat", name: "Slate", mode: s ? modeLabel(s.mode) : "" },
    ...agents.map((a) => ({
      key: a.key,
      name: a.name,
      mode: a.enabled ? modeLabel(a.mode) : "Off",
    })),
  ];
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto flex max-w-[920px] gap-12 px-5 pb-16 pt-7 desk:px-8 desk:pt-9">
        <article className="min-w-0 flex-1">
          <div className="flex items-start gap-4">
            <h2 className="headline flex-1">How I work</h2>
            <button
              type="button"
              className={editing ? "btn-primary mt-1.5" : "btn mt-1.5"}
              onClick={() => {
                if (editing) save();
                setEditing(!editing);
              }}
            >
              {editing ? "Done" : "Edit"}
            </button>
          </div>
          <p className="mt-2 max-w-[58ch] text-ui text-ink3">
            Your rules for naming, filing, and labeling, in your own words. Slate, every background
            agent, and connected AI clients read this before they change anything. Keep rules here;
            area and project descriptions say what belongs in each.
          </p>
          {!s ? (
            <div className="mt-6 space-y-3">
              <span className="skel block h-4 w-3/5" />
              <span className="skel block h-4 w-4/5" />
              <span className="skel block h-4 w-2/5" />
            </div>
          ) : editing ? (
            <>
              <textarea
                value={text}
                aria-label="How I work"
                // biome-ignore lint/a11y/noAutofocus: opened by Edit to write
                autoFocus
                spellCheck={false}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={save}
                className="mt-6 block h-[60vh] w-full max-w-[62ch] resize-none rounded-md border border-line2 bg-bg/60 px-4 py-3 font-serif text-prose text-ink outline-none focus:border-ink/50"
              />
              <p className="mt-2 text-meta text-ink3">Markdown. Saved when you leave the box.</p>
            </>
          ) : text.trim() ? (
            <div className="md mt-6 max-w-[62ch]">
              <Markdown>{text}</Markdown>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="mt-6 block w-full rounded-lg border border-dashed border-line px-4 py-6 text-left font-serif text-prose text-ink3"
            >
              Write how you name things, where they go, what your labels mean, and what counts as
              urgent.
            </button>
          )}
        </article>
        <aside className="hidden w-[220px] shrink-0 pt-[72px] wide:block">
          <h3 className="text-meta font-medium text-ink3">Read by</h3>
          <ul className="mt-2">
            {readers.map((r) => (
              <li key={r.key} className="flex h-8 items-center gap-2 text-ui text-ink">
                <span className="caret" />
                <span className="flex-1 truncate">{r.name}</span>
                <span className="text-meta text-ink3">{r.mode}</span>
              </li>
            ))}
          </ul>
          <h3 className="mt-7 text-meta font-medium text-ink3">Try the rules</h3>
          <button
            type="button"
            className="btn mt-2 w-full"
            onClick={() => {
              go("/triage");
              window.setTimeout(() => ask(SUGGEST), 50);
            }}
          >
            Suggest for my Triage
          </button>
          <p className="mt-2 text-meta text-ink3">
            Slate suggests how to shape each Triage item, with the rule it used.
          </p>
        </aside>
      </div>
    </div>
  );
}

const HOURS = [...Array(24).keys()];
const hourLabel = (h: number) => (h === 12 ? "noon" : `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`);

/** When a background agent runs: shortly after you save, or once a day at an hour. */
function RunsWhen({
  agent: a,
  onChange,
}: {
  agent: BackgroundAgent;
  onChange: (body: BackgroundAgentPatch) => void;
}) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-ui text-ink2">
      {a.schedule_only ? (
        <span>Every day</span>
      ) : (
        <div className="seg" role="group" aria-label={`When ${a.name} runs`}>
          <button
            type="button"
            aria-pressed={a.trigger === "save"}
            onClick={() => onChange({ trigger: "save" })}
          >
            On save
          </button>
          <button
            type="button"
            aria-pressed={a.trigger === "schedule"}
            onClick={() => onChange({ trigger: "schedule" })}
          >
            Daily
          </button>
        </div>
      )}
      {a.trigger === "schedule" ? (
        <select
          aria-label={`${a.name} runs daily at`}
          value={a.hour}
          onChange={(e) => onChange({ hour: Number(e.target.value) })}
          className="field h-10 w-auto desk:h-8"
        >
          {HOURS.map((h) => (
            <option key={h} value={h}>
              at {hourLabel(h)}
            </option>
          ))}
        </select>
      ) : null}
      <span className="text-meta text-ink3">
        {a.trigger === "schedule" ? "Your time zone, set in General." : a.runs}
      </span>
    </div>
  );
}

/** An example of instructions for each agent that takes them. */
const EXAMPLES: Record<string, string> = {
  triage:
    "For example: anything from email is low priority, leave dates off ideas, and keep links on their own line when you restructure a brain dump.",
  gardener: "For example: renovation tasks start with the room, and never rename work items.",
  plan: "For example: deep work before lunch, errands after 5, never more than four hours planned, and anything low priority can move to Saturday.",
};

/** What you tell one agent on top of How I work. Saved when you leave the box. */
function OwnInstructions({
  agent: a,
  onSave,
}: {
  agent: BackgroundAgent;
  onSave: (instructions: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? a.instructions ?? "";
  return (
    <label className="mt-3 block max-w-[62ch]">
      <span className="text-ui font-medium text-ink">Instructions for {a.name}</span>
      <textarea
        value={text}
        maxLength={4000}
        rows={4}
        spellCheck={false}
        placeholder={EXAMPLES[a.key] ?? "For example: what to leave alone, or what matters most."}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== null && draft.trim() !== (a.instructions ?? "")) onSave(draft);
          setDraft(null);
        }}
        className="mt-1.5 block w-full resize-y rounded-md border border-line2 bg-bg/60 px-3 py-2 font-serif text-body leading-[22px] text-ink outline-none placeholder:text-ink3 focus:border-ink/50"
      />
      <span className="mt-1 block text-meta text-ink3">
        It reads these with How I work each time it runs. Saved when you leave the box.
      </span>
    </label>
  );
}

function AgentsTab() {
  const s = useAgentSettings().data;
  const patchChat = usePatchAgentSettings();
  const agents = useAgents();
  const patchAgent = usePatchAgent();
  const run = useRunAgent();
  const go = useGo();
  // A background agent that is on and uses the model reads what is saved, chat or no chat.
  const reading = agents.data?.some((a) => a.enabled && a.uses_model) ?? true;
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto max-w-[760px] px-5 pb-16 pt-6 desk:px-8 desk:pt-7">
        <h2 className="text-heading font-semibold tracking-[-0.01em]">Agents</h2>
        <p className="mt-1 max-w-[62ch] text-ui text-ink3">
          Each agent has its own switch and mode. Every change an agent makes is logged with its
          reason and can be undone from the{" "}
          <button
            type="button"
            className="text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink"
            onClick={() => go("/review")}
          >
            review queue
          </button>
          .
        </p>

        <div className="mt-5">
          <ModelKeySection />
        </div>

        <section className="border-b border-line py-5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <div className="min-w-[200px] flex-1">
              <h3 className="flex items-center gap-2 text-body font-semibold text-ink">
                <span className="caret" />
                Slate
              </h3>
              <p className="mt-0.5 text-ui text-ink2">The agent you talk to on the home screen.</p>
            </div>
            {s && (
              <Switch
                label="Turn on Slate"
                on={s.enabled}
                onChange={(enabled) => patchChat.mutate({ enabled })}
              />
            )}
            {s?.enabled && (
              <ModeSeg
                label="Slate mode"
                value={s.mode}
                onChange={(mode) => patchChat.mutate({ mode })}
              />
            )}
          </div>
          <p className="mt-2.5 max-w-[62ch] font-serif text-body leading-[22px] text-ink2">
            {!s
              ? ""
              : !s.enabled
                ? s.has_model_key
                  ? reading
                    ? "Off. The capture box files what you type as written. The background agents that are on below still read what you save."
                    : "Off. The capture box files what you type as written. The background agents below are off too."
                  : "Off. The capture box files what you type as written; nothing goes to a model."
                : s.has_model_key === false
                  ? "On, but there is no AI key yet. Add one above; until then the capture box files what you type."
                  : `${modeDoes(s.mode)} MCP clients each have their own mode, under Connected agents.`}
          </p>
          {s && <p className="mt-2 text-meta text-ink3">When you send a message.</p>}
        </section>

        {agents.data?.map((a) => (
          <section key={a.key} className="border-b border-line py-5 last:border-b-0">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="min-w-[200px] flex-1">
                <h3 className="flex items-center gap-2 text-body font-semibold text-ink">
                  <span className="caret" />
                  {a.name}
                </h3>
                <p className="mt-0.5 text-ui text-ink2">{a.does}</p>
              </div>
              <Switch
                label={`Turn on ${a.name}`}
                on={a.enabled}
                onChange={(enabled) => patchAgent.mutate({ key: a.key, enabled })}
              />
              {a.enabled && (
                <ModeSeg
                  label={`${a.name} mode`}
                  value={a.mode}
                  onChange={(mode) => patchAgent.mutate({ key: a.key, mode })}
                />
              )}
            </div>
            <p
              className={`mt-2.5 max-w-[62ch] font-serif text-body leading-[22px] text-ink2 ${a.enabled ? "min-h-[40px]" : ""}`}
            >
              {!a.enabled
                ? a.uses_model
                  ? "Off. It does not run, and sends nothing you save to your AI provider."
                  : "Off. It does not run."
                : modeDoes(a.mode)}
            </p>
            {a.enabled && (
              <RunsWhen agent={a} onChange={(body) => patchAgent.mutate({ key: a.key, ...body })} />
            )}
            {a.enabled && a.instructions != null && (
              <OwnInstructions
                agent={a}
                onSave={(instructions) => patchAgent.mutate({ key: a.key, instructions })}
              />
            )}
            <div
              className={`mt-2 flex-wrap items-center gap-x-5 gap-y-1 text-meta text-ink3 ${a.enabled ? "flex" : "hidden"}`}
            >
              {!a.uses_model && <span>No model calls</span>}
              {a.last_run_at && <span>Last ran {formatRelative(a.last_run_at)}</span>}
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={run.isPending}
                onClick={() => run.mutate(a.key)}
              >
                Run now
              </button>
            </div>
          </section>
        ))}
        {s?.has_model_key === false && agents.data && agents.data.length > 0 && (
          <p className="pt-4 text-meta text-ink3">
            Background agents use your AI key. Only duplicate detection runs until you add one.
          </p>
        )}
        {agents.data && agents.data.length === 0 && (
          <p className="py-5 text-ui text-ink3">
            Background agents (duplicate detection, triage, clean up) are not available on this
            server yet.
          </p>
        )}
        <McpAgents />
      </div>
    </div>
  );
}

/** A name that turns into a field on click: Enter saves, Esc puts it back. */
function RenameInline({
  value,
  label,
  onSave,
  className = "",
}: {
  value: string;
  label: string;
  onSave: (name: string) => void;
  className?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) {
    return (
      <button
        type="button"
        title={`Rename ${value}`}
        aria-label={`Rename ${label} ${value}`}
        onClick={() => setDraft(value)}
        className={`-mx-1 min-w-0 truncate rounded px-1 text-left hover:bg-hover ${className}`}
      >
        {value}
      </button>
    );
  }
  const save = () => {
    const name = draft.trim();
    if (name && name !== value) onSave(name);
    setDraft(null);
  };
  return (
    <input
      // biome-ignore lint/a11y/noAutofocus: opened by a click to rename
      autoFocus
      aria-label={`${label} name`}
      value={draft}
      maxLength={120}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") save();
        else if (e.key === "Escape") {
          e.stopPropagation();
          setDraft(null);
        }
      }}
      className={`${inputCls} min-w-0 flex-1`}
    />
  );
}

/**
 * Named agents MCP clients act as. Every change one makes carries its name, and items
 * assigned to it are its queue. Reconnecting the same client joins the same agent.
 */
function McpAgents() {
  const agents = useMcpAgents().data;
  return (
    <section className="pt-8">
      <h3 className="text-body font-semibold text-ink">Connected agents</h3>
      <p className="mt-1 max-w-[62ch] text-ui text-ink3">
        Each MCP client acts as a named agent. What it changes is marked with its name, and items
        assigned to it are its queue. Reconnecting joins the same agent. Click a name to rename it.
        Each has its own mode, apart from Slate's; a new one asks first.
      </p>
      {agents && agents.length === 0 && <ConnectHelp />}
      <ul className="mt-3 space-y-3">
        {agents?.map((a) => (
          <McpAgentCard key={a.id} agent={a} />
        ))}
      </ul>
    </section>
  );
}

/** A line to copy: the text, and a button that says when it has been copied. */
function CopyLine({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-1.5 flex items-start gap-2 rounded-md bg-hover px-2.5 py-2">
      <code className="min-w-0 flex-1 break-all font-mono text-meta text-ink">{text}</code>
      <button
        type="button"
        aria-label={`Copy ${label}`}
        className="btn btn-sm shrink-0"
        onClick={() =>
          navigator.clipboard?.writeText(text).then(
            () => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            },
            () => useUI.getState().toast({ tone: "error", message: "Could not copy" }),
          )
        }
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/** No MCP client yet: the two ways to connect one, with what to paste. */
function ConnectHelp() {
  const go = useGo();
  const url = `${window.location.origin}/mcp`;
  return (
    <div className="mt-4 rounded-lg border border-dashed border-line2 px-3.5 py-3.5 text-ui text-ink2">
      <p className="font-medium text-ink">Connect your first client</p>
      <p className="mt-2.5">
        Claude Code: run this, then /mcp inside Claude Code to sign in. Slate asks you to approve
        it.
      </p>
      <CopyLine text={`claude mcp add --transport http slate ${url}`} label="command" />
      <p className="mt-3.5">
        claude.ai and the Claude apps: add a custom connector with this address, and sign in when
        asked.
      </p>
      <CopyLine text={url} label="address" />
      <p className="mt-3.5 text-meta text-ink3">
        A client that cannot sign in this way can use an MCP key instead.{" "}
        <button
          type="button"
          className="text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink"
          onClick={() => go("/settings/general")}
        >
          Create one in General
        </button>
      </p>
    </div>
  );
}

function McpAgentCard({ agent }: { agent: McpAgent }) {
  const patchAgent = usePatchMcpAgent();
  const { rename: renameKey } = useApiKeyMutations();
  const go = useGo();
  const live = agent.connections.filter((c) => !c.revoked_at).length;
  return (
    <li className="rounded-lg border border-line">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5">
        <Avatar name={agent.name} agent size={28} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center text-body font-semibold text-accent-ink">
            <RenameInline
              value={agent.name}
              label="agent"
              onSave={(name) => patchAgent.mutate({ id: agent.id, name })}
            />
          </div>
          <div className="text-meta text-ink3">
            {agent.client_host ?? "MCP key"} · {live} live connection{live === 1 ? "" : "s"}
          </div>
        </div>
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => {
            useUI.getState().setAssigneeFilter(`agent:${agent.id}`);
            go("/all");
          }}
        >
          {agent.open_assigned_count} open assigned
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 pb-2.5 pl-[52px]">
        <ModeSeg
          label={`${agent.name} mode`}
          value={agent.mode}
          onChange={(mode) => patchAgent.mutate({ id: agent.id, mode })}
        />
        <p className="min-w-[200px] flex-1 text-meta text-ink3">{modeDoes(agent.mode)}</p>
      </div>
      {agent.connections.length > 0 && (
        <ul className="divide-y divide-line border-t border-line">
          {agent.connections.map((c) => (
            <li
              key={c.id}
              className={`flex items-center gap-3 px-3 py-1.5 pl-[52px] text-ui ${
                c.revoked_at ? "text-ink3" : "text-ink2"
              }`}
            >
              <span className="flex min-w-0 flex-1">
                {c.revoked_at ? (
                  <span className="truncate line-through decoration-ink3/50">{c.name}</span>
                ) : (
                  <RenameInline
                    value={c.name}
                    label="connection"
                    onSave={(name) => renameKey.mutate({ id: c.id, name })}
                  />
                )}
              </span>
              <span className="chip">{c.kind === "oauth" ? "OAuth" : "MCP key"}</span>
              <span className="w-32 text-right text-meta text-ink3">
                {c.revoked_at
                  ? `disconnected ${formatRelative(c.revoked_at)}`
                  : c.last_used_at
                    ? `used ${formatRelative(c.last_used_at)}`
                    : "never used"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function zones(current: string | undefined): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
  const list = intl.supportedValuesOf?.("timeZone") ?? ["UTC", "America/New_York", "Europe/London"];
  return current && !list.includes(current) ? [current, ...list] : list;
}

function Row({
  label,
  hint,
  top,
  children,
}: {
  label: string;
  hint?: string;
  /** Keep the label at the top: the content is a list that can grow long. */
  top?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={`flex flex-col gap-2 border-b border-line py-4 desk:flex-row desk:gap-6 ${
        top ? "desk:items-start" : "desk:items-center"
      }`}
    >
      <div className="desk:w-60">
        <div className="text-ui font-semibold">{label}</div>
        {hint && <div className="mt-0.5 text-meta text-ink3">{hint}</div>}
      </div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

function GeneralTab() {
  const theme = useTheme();
  const settings = useSettings().data;
  const me = useMe().data;
  const patch = usePatchSettings();
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto max-w-[760px] px-5 pb-16 pt-6 desk:px-8 desk:pt-7">
        <h2 className="text-heading font-semibold tracking-[-0.01em]">General</h2>
        <div className="mt-3">
          <Row label="Theme" hint="Saved on this device.">
            <div className="seg" role="group" aria-label="Theme">
              <button
                type="button"
                aria-pressed={theme.theme === "light"}
                onClick={() => theme.setTheme("light")}
              >
                Stone
              </button>
              <button
                type="button"
                aria-pressed={theme.theme === "dark"}
                onClick={() => theme.setTheme("dark")}
              >
                Slate
              </button>
            </div>
          </Row>
          <Row label="Sidebar projects" hint="Your order is kept either way.">
            <div className="seg" role="group" aria-label="Sidebar projects">
              <button
                type="button"
                aria-pressed={settings?.projects_by_area !== false}
                onClick={() => patch.mutate({ projects_by_area: true })}
              >
                By area
              </button>
              <button
                type="button"
                aria-pressed={settings?.projects_by_area === false}
                onClick={() => patch.mutate({ projects_by_area: false })}
              >
                One list
              </button>
            </div>
          </Row>
          <Row label="Time zone" hint="Due dates and Today follow this zone.">
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Time zone"
                value={settings?.timezone ?? ""}
                onChange={(e) => patch.mutate({ timezone: e.target.value })}
                className="field h-10 max-w-[280px] desk:h-8"
              >
                {zones(settings?.timezone).map((z) => (
                  <option key={z} value={z}>
                    {z.replace(/_/g, " ")}
                  </option>
                ))}
              </select>
              {settings && browserZone && browserZone !== settings.timezone && (
                <button
                  type="button"
                  onClick={() => patch.mutate({ timezone: browserZone })}
                  className="text-meta text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink"
                >
                  Use this device’s zone ({browserZone.replace(/_/g, " ")})
                </button>
              )}
            </div>
          </Row>
          <Row
            label="Reminders"
            hint="A task with a due time notifies you at that time, on each device you turn this on for."
          >
            <Notifications />
          </Row>
          <Row
            label="API keys"
            hint="For agents and scripts: send Authorization: Bearer <key>. Keys act as you, in your workspace. Apps such as claude.ai can instead sign in at /mcp; they appear here as OAuth."
          >
            <ApiKeys />
          </Row>
          <Row
            label="Account"
            hint={me ? `Signed in as ${me.name}${me.email ? ` (${me.email})` : ""}` : undefined}
          >
            <button type="button" onClick={signOut} className="btn">
              Sign out
            </button>
          </Row>
        </div>
      </div>
    </div>
  );
}

const HALF_HOURS = Array.from(
  { length: 48 },
  (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`,
);
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** A time of day, on the half hour. A time set another way keeps its own option. */
function TimeSelect({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const at = value.slice(0, 5);
  const options = HALF_HOURS.includes(at) ? HALF_HOURS : [...HALF_HOURS, at].sort();
  return (
    <select
      aria-label={label}
      value={at}
      onChange={(e) => onChange(e.target.value)}
      className="field h-10 w-auto desk:h-8"
    >
      {options.map((t) => (
        <option key={t} value={t}>
          {formatTime(t)}
        </option>
      ))}
    </select>
  );
}

/**
 * The dates one unavailable time is skipped on, such as Work in a week off: the time is
 * free on those dates and back afterwards, and its weekly rule is untouched.
 */
function Skips({
  name,
  skip,
  today,
  onChange,
}: {
  name: string;
  skip: Skip[];
  today: string;
  onChange: (skip: Skip[]) => void;
}) {
  const [picking, setPicking] = useState<Skip | null>(null);
  const monday = addDays(today, -((weekday(today) + 6) % 7));
  const week = { start: monday, end: addDays(monday, 6) };
  const same = (a: Skip, b: Skip) => a.start === b.start && a.end === b.end;
  const add = (s: Skip) => {
    if (!skip.some((x) => same(x, s))) onChange([...skip, s]);
  };
  const dates = (s: Skip) =>
    s.start === s.end
      ? formatShort(s.start, today)
      : `${formatShort(s.start, today)} to ${formatShort(s.end, today)}`;
  // Skips that are over stay stored for a while, for the calendar's past days; hide them.
  const shown = skip.filter((s) => s.end >= today);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-ui text-ink2">
      {shown.map((s) => (
        <span
          key={`${s.start}-${s.end}`}
          className="inline-flex h-8 items-center gap-1 rounded-md bg-accent/20 pl-2.5 pr-1 text-ink"
        >
          {same(s, week) ? "Skipped this week" : `Skipped ${dates(s)}`}
          <button
            type="button"
            aria-label={`Stop skipping ${name} ${dates(s)}`}
            title="Stop skipping"
            className="icon-btn h-6 w-6"
            onClick={() => onChange(skip.filter((x) => !same(x, s)))}
          >
            <IconClose size={11} />
          </button>
        </span>
      ))}
      {picking ? (
        // On a line of its own, so the two dates and their buttons stay together.
        <div className="flex basis-full flex-wrap items-center gap-2">
          <input
            type="date"
            aria-label={`Skip ${name} from`}
            value={picking.start}
            min={today}
            onChange={(e) => {
              const start = e.target.value;
              if (start) setPicking({ start, end: picking.end < start ? start : picking.end });
            }}
            className="field h-10 w-auto desk:h-8"
          />
          <span>to</span>
          <input
            type="date"
            aria-label={`Skip ${name} to`}
            value={picking.end}
            min={picking.start}
            onChange={(e) => e.target.value && setPicking({ ...picking, end: e.target.value })}
            className="field h-10 w-auto desk:h-8"
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={picking.end < picking.start}
            onClick={() => {
              add(picking);
              setPicking(null);
            }}
          >
            Skip
          </button>
          <button type="button" className="btn-ghost btn-sm" onClick={() => setPicking(null)}>
            Cancel
          </button>
        </div>
      ) : (
        <>
          {!shown.some((s) => same(s, week)) && (
            <button
              type="button"
              className="btn-ghost btn-sm"
              aria-label={`Skip ${name} this week`}
              onClick={() => add(week)}
            >
              Skip this week
            </button>
          )}
          <button
            type="button"
            className="btn-ghost btn-sm"
            aria-label={`Skip ${name} on dates`}
            onClick={() => setPicking({ start: today, end: today })}
          >
            Skip dates
          </button>
        </>
      )}
    </div>
  );
}

/**
 * When the day runs, and the times of the week nothing should be planned in. Plan, the
 * agents' free time, and the calendar's shading all read these. Each change saves at once.
 */
function PlanningHours() {
  const settings = useSettings().data;
  const today = useAgenda().data?.today;
  const patch = usePatchSettings();
  if (!settings) return null;
  const blocks = settings.unavailable;
  const save = (unavailable: Unavailable[]) => patch.mutate({ unavailable });
  const change = (at: number, fields: Partial<Unavailable>) =>
    save(blocks.map((u, i) => (i === at ? { ...u, ...fields } : u)));
  return (
    <>
      <Row
        label="Planning hours"
        hint="Plan and your agents look for free time between these hours."
      >
        <div className="flex flex-wrap items-center gap-2 text-ui text-ink2">
          <TimeSelect
            label="Day starts"
            value={settings.day_start}
            onChange={(day_start) => patch.mutate({ day_start })}
          />
          <span>to</span>
          <TimeSelect
            label="Day ends"
            value={settings.day_end}
            onChange={(day_end) => patch.mutate({ day_end })}
          />
        </div>
      </Row>
      <Row
        label="Unavailable times"
        hint="Nothing is planned in these, by Plan or by an agent. For example Work, Monday to Friday, 9 to 6. Skip one for a day off or a week away: it is free on those dates and back afterwards."
      >
        <div className="flex flex-col gap-4">
          {blocks.map((u, i) => {
            const name = u.label || "Unavailable time";
            return (
              <div
                // Rows have no id; a saved label remounts its input with the new text.
                key={`${i}-${u.label}`}
                className="flex flex-col gap-1.5"
              >
                <div className="flex flex-wrap items-center gap-2 text-ui text-ink2">
                  <input
                    aria-label="What it is"
                    placeholder="Work"
                    defaultValue={u.label}
                    maxLength={60}
                    onBlur={(e) => {
                      if (e.target.value.trim() !== u.label)
                        change(i, { label: e.target.value.trim() });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                    }}
                    className="field h-10 w-full max-w-[160px] desk:h-8"
                  />
                  <div className="seg" role="group" aria-label={`Days of ${name}`}>
                    {DAYS.map((day, d) => (
                      <button
                        key={day}
                        type="button"
                        aria-label={day}
                        aria-pressed={u.days.includes(d)}
                        onClick={() => {
                          const days = u.days.includes(d)
                            ? u.days.filter((x) => x !== d)
                            : [...u.days, d];
                          // A time on no day is removed with Remove, not by its last day.
                          if (days.length) change(i, { days });
                        }}
                      >
                        {day.slice(0, 2)}
                      </button>
                    ))}
                  </div>
                  <TimeSelect
                    label={`${name} starts`}
                    value={u.start}
                    onChange={(start) => change(i, { start })}
                  />
                  <span>to</span>
                  <TimeSelect
                    label={`${name} ends`}
                    value={u.end}
                    onChange={(end) => change(i, { end })}
                  />
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    aria-label={`Remove ${name}`}
                    onClick={() => save(blocks.filter((_, j) => j !== i))}
                  >
                    Remove
                  </button>
                </div>
                {today && (
                  <Skips
                    name={name}
                    skip={u.skip ?? []}
                    today={today}
                    onChange={(skip) => change(i, { skip })}
                  />
                )}
              </div>
            );
          })}
          <button
            type="button"
            className="btn btn-sm self-start"
            onClick={() =>
              save([...blocks, { label: "", days: [0, 1, 2, 3, 4], start: "09:00", end: "17:00" }])
            }
          >
            Add a time
          </button>
        </div>
      </Row>
    </>
  );
}

function CalendarsTab() {
  const qc = useQueryClient();
  const data = useCalendarAccounts().data;
  const refresh = () => {
    qc.invalidateQueries({ queryKey: qk.calendarAccounts });
    qc.invalidateQueries({ queryKey: ["calendar-events"] });
  };
  const fail = (e: unknown) =>
    useUI.getState().toast({
      tone: "error",
      message: e instanceof Error ? e.message : "The calendar did not answer",
    });
  const patchAccount = (id: string, body: CalendarAccountPatch) =>
    api.patchCalendarAccount(id, body).then(refresh, fail);
  const accounts = data?.accounts ?? [];
  const synced = accounts.find((a) => a.write_calendar_url);
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto max-w-[760px] px-5 pb-16 pt-6 desk:px-8 desk:pt-7">
        <h2 className="text-heading font-semibold tracking-[-0.01em]">Calendars</h2>
        <p className="mt-1 text-ui text-ink2">
          Events from these calendars show on Slate's calendar, where you can change them, and Plan
          works around them. Slate reads them only while the calendar is open.
        </p>
        {data && !data.available && (
          <p className="mt-3 rounded-md bg-hover px-3 py-2 text-ui text-ink2">
            This server can't store calendar sign-ins yet: it needs MODEL_KEY_ENCRYPTION_KEY.
          </p>
        )}
        <div className="mt-3">
          <PlanningHours />
          {accounts.length > 0 && (
            <Row
              label="Sync Slate's items"
              hint={`Items with a day, a time, and a duration are kept as events in a calendar named "Slate", so your phone shows them. Moving, renaming, or deleting one there changes the item, and an event you add there becomes an item. Slate checks for changes every 10 minutes.`}
            >
              <select
                aria-label="Sync Slate's items"
                value={synced?.id ?? ""}
                onChange={(e) => {
                  if (e.target.value) patchAccount(e.target.value, { sync: true });
                  else if (synced) patchAccount(synced.id, { sync: false });
                }}
                className="field h-10 w-full max-w-[360px] desk:h-8"
              >
                <option value="">Keep them in Slate only</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    Slate calendar in {a.name}
                  </option>
                ))}
              </select>
            </Row>
          )}
          {accounts.map((a) => (
            <div key={a.id} className="border-b border-line py-4">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-ui font-semibold">{a.name}</div>
                  <div className="mt-0.5 truncate text-meta text-ink3">
                    CalDAV · {a.username} · app password ending {a.hint}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => api.refreshCalendarAccount(a.id).then(refresh, fail)}
                >
                  Find calendars
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm text-red"
                  onClick={() =>
                    useUI.getState().setConfirm({
                      title: `Remove ${a.name}?`,
                      body: "Its events leave Slate's calendar. Nothing changes on the calendar itself.",
                      confirmLabel: "Remove",
                      onConfirm: () => api.deleteCalendarAccount(a.id).then(refresh, fail),
                    })
                  }
                >
                  Remove
                </button>
              </div>
              <div className="mt-2">
                {a.calendars.map((c) => (
                  <div key={c.url} className="flex min-h-[40px] items-center gap-2.5">
                    <span
                      className="h-3 w-3 shrink-0 rounded-sm"
                      style={{ background: c.color ?? "rgb(var(--ink3))" }}
                    />
                    <span className="min-w-0 flex-1 truncate text-ui">{c.name}</span>
                    <Switch
                      on={c.show}
                      label={`Show ${c.name}`}
                      onChange={(show) => patchAccount(a.id, { shown: { [c.url]: show } })}
                    />
                  </div>
                ))}
              </div>
            </div>
          ))}
          <Row
            label="Add Fastmail"
            hint="Or any CalDAV calendar. In Fastmail, make an app password under Settings → Privacy & Security → Integrations, with access to calendars (CalDAV)."
          >
            <AddCalDav
              defaultUrl={data?.fastmail_url ?? ""}
              disabled={!data?.available}
              onAdded={refresh}
            />
          </Row>
        </div>
      </div>
    </div>
  );
}

function AddCalDav({
  defaultUrl,
  disabled,
  onAdded,
}: { defaultUrl: string; disabled: boolean; onAdded: () => void }) {
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const server = url || defaultUrl;
  return (
    <form
      className="flex max-w-[360px] flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        api
          .addCalendarAccount({ base_url: server, username, password })
          .then(
            () => {
              setUsername("");
              setPassword("");
              onAdded();
            },
            (err) => setError(err instanceof Error ? err.message : "Could not connect"),
          )
          .finally(() => setBusy(false));
      }}
    >
      <input
        aria-label="Server"
        value={server}
        onChange={(e) => setUrl(e.target.value)}
        className="field h-10 desk:h-8"
      />
      <input
        aria-label="Username"
        placeholder="you@fastmail.com"
        autoComplete="username"
        value={username}
        onChange={(e) => setUsername(e.target.value)}
        className="field h-10 desk:h-8"
      />
      <input
        aria-label="App password"
        placeholder="App password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        className="field h-10 desk:h-8"
      />
      {error && <p className="text-meta text-red">{error}</p>}
      <button
        type="submit"
        className="btn self-start"
        disabled={disabled || busy || !server || !username || !password}
      >
        {busy ? "Connecting…" : "Connect"}
      </button>
    </form>
  );
}

/** How long the server keeps a deleted item. */
const TRASH_DAYS = 30;

function daysLeft(deletedAt: string): string {
  const gone = new Date(deletedAt).getTime() + TRASH_DAYS * 86_400_000;
  const days = Math.ceil((gone - Date.now()) / 86_400_000);
  return days <= 1 ? "last day" : `${days} days left`;
}

/** Deleted items: put one back where it was, or delete it for good now. */
function Trash() {
  const { data } = useTrash();
  const { restore, deleteForever } = useTrashMutations();
  if (!data) return <div className="skel h-10 w-full" />;
  if (data.length === 0) return <p className="text-ui text-ink3">Nothing in the Trash.</p>;
  return (
    <ul className="divide-y divide-line rounded-md border border-line">
      {data.map((t) => (
        <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-ui">
          <span className="min-w-0 flex-1 basis-48">
            <span className="block truncate">{t.title}</span>
            <span className="block text-meta text-ink3">
              {t.key}
              {t.deleted_at &&
                ` · deleted ${formatRelative(t.deleted_at)} · ${daysLeft(t.deleted_at)}`}
            </span>
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={restore.isPending}
            onClick={() => restore.mutate(t.id)}
          >
            Restore
          </button>
          <button
            type="button"
            className="text-meta text-ink3 hover:text-red"
            onClick={() =>
              useUI.getState().setConfirm({
                title: `Delete ${t.key} for good?`,
                body: "It cannot be restored after this, and its subtasks, comments, and history go with it.",
                confirmLabel: "Delete forever",
                onConfirm: () => deleteForever.mutate(t.id),
              })
            }
          >
            Delete forever
          </button>
        </li>
      ))}
    </ul>
  );
}

function DataTab() {
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto max-w-[760px] px-5 pb-16 pt-6 desk:px-8 desk:pt-7">
        <h2 className="text-heading font-semibold tracking-[-0.01em]">Data</h2>
        <div className="mt-3">
          <Row
            label="Export"
            hint="Everything you wrote, as one JSON file: items, projects, comments, history, and How I work. Keys and passwords are left out."
          >
            <a href="/api/export" download className="btn inline-flex items-center">
              Download export
            </a>
          </Row>
          <Row
            top
            label="Trash"
            hint={`Deleted items wait here for ${TRASH_DAYS} days, then they are gone for good.`}
          >
            <Trash />
          </Row>
        </div>
      </div>
    </div>
  );
}

/** People who asked to use Slate from the landing page. The owner lets someone in on the
 * server's allowlist, then dismisses the request here. */
function AccessTab() {
  const { data } = useAccessRequests();
  const dismiss = useDismissAccessRequest();
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto max-w-[760px] px-5 pb-16 pt-6 desk:px-8 desk:pt-7">
        <h2 className="text-heading font-semibold tracking-[-0.01em]">Access requests</h2>
        <p className="mt-2 max-w-[62ch] text-ui text-ink3">
          People who asked to use Slate from the page visitors see before they sign in. A request
          lets nobody in: to invite someone, add their email to{" "}
          <code className="font-mono text-meta text-ink2">SLATE_ALLOWED_EMAILS</code> on the server,
          write to them, then dismiss the request. Only you see this tab.
        </p>
        <div className="mt-5">
          {!data ? (
            <div className="skel h-16 w-full" />
          ) : data.length === 0 ? (
            <p className="text-ui text-ink3">No requests waiting.</p>
          ) : (
            <ul className="divide-y divide-line rounded-md border border-line">
              {data.map((r) => (
                <li key={r.id} className="px-3 py-3">
                  <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
                    <div className="min-w-0 flex-1 basis-56">
                      <p className="text-ui font-medium text-ink">{r.name}</p>
                      <p className="text-meta text-ink3">
                        {r.email}, asked {formatRelative(r.created_at)}
                      </p>
                    </div>
                    <a href={`mailto:${r.email}`} className="btn btn-sm">
                      Email
                    </a>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={dismiss.isPending}
                      onClick={() => dismiss.mutate(r.id)}
                    >
                      Dismiss
                    </button>
                  </div>
                  {r.note && (
                    <p className="mt-2 max-w-[62ch] whitespace-pre-wrap font-serif text-body text-ink2">
                      {r.note}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

/** Settings takes the whole workspace: How I work, Agents, Calendars, General, Activity,
 * and Data, and for the owner, Access requests. */
export default function SettingsScreen({ path }: { path: string }) {
  const go = useGo();
  const owner = useMe().data?.owner ?? false;
  const waiting = useAccessRequests(owner).data?.length ?? 0;
  const tabs = owner
    ? [...TABS, { to: "/settings/access", label: waiting ? `Access ${waiting}` : "Access" }]
    : TABS;
  const [, , tab = "rules", itemId] = path.split("/");
  const current = `/settings/${tab}`;
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-bar shrink-0 items-center gap-3 border-b border-line bg-panel pl-4 pr-2 desk:gap-5 desk:pl-8 desk:pr-4">
        <h1 className="hidden text-title font-semibold tracking-[-0.01em] min-[480px]:block">
          Settings
        </h1>
        <nav
          aria-label="Settings"
          className="scroll-thin -mx-1 flex min-w-0 items-center gap-0.5 overflow-x-auto px-1"
        >
          {tabs.map((t) => (
            <button
              key={t.to}
              type="button"
              // On a phone the tabs scroll sideways: keep the open one in view.
              ref={current === t.to ? (el) => el?.scrollIntoView({ inline: "nearest" }) : undefined}
              aria-current={current === t.to ? "page" : undefined}
              onClick={() => go(t.to)}
              className={`h-10 shrink-0 whitespace-nowrap rounded-md px-2.5 text-ui desk:h-8 ${
                current === t.to
                  ? "bg-select font-medium text-ink"
                  : "text-ink2 hover:bg-hover hover:text-ink"
              }`}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </header>
      {tab === "rules" ? (
        <RulesTab />
      ) : tab === "agents" ? (
        <AgentsTab />
      ) : tab === "calendars" ? (
        <CalendarsTab />
      ) : tab === "data" ? (
        <DataTab />
      ) : tab === "activity" ? (
        <ActivityTab itemId={itemId} />
      ) : tab === "access" && owner ? (
        <AccessTab />
      ) : (
        <GeneralTab />
      )}
    </div>
  );
}

const inputCls =
  "h-8 rounded-md border border-line2 bg-panel px-2 text-ui outline-none focus:border-ink/50";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function ApiKeys() {
  const keys = useApiKeys().data ?? [];
  const { create, revoke } = useApiKeyMutations();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<ApiKeyKind>("rest");
  const [actAs, setActAs] = useState("");
  const agents = useMcpAgents().data ?? [];
  const [fresh, setFresh] = useState<ApiKeyCreated | null>(null);
  const live = keys.filter((k) => !k.revoked_at);

  return (
    <div className="flex flex-col gap-3">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          create.mutate(
            { name: name.trim(), kind, ...(kind === "mcp" && actAs ? { agent_id: actAs } : {}) },
            {
              onSuccess: (k) => {
                setFresh(k);
                setName("");
              },
            },
          );
        }}
      >
        <input
          aria-label="Key name"
          placeholder="Key name, such as laptop agent"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className={`${inputCls} w-full max-w-[14rem]`}
        />
        <select
          aria-label="Key kind"
          value={kind}
          onChange={(e) => setKind(e.target.value as ApiKeyKind)}
          className={inputCls}
        >
          <option value="rest">REST API</option>
          <option value="mcp">MCP (AI clients at /mcp)</option>
        </select>
        {kind === "mcp" && (
          <select
            aria-label="Acts as"
            value={actAs}
            onChange={(e) => setActAs(e.target.value)}
            className={inputCls}
          >
            <option value="">Acts as a new agent</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                Acts as {a.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="submit"
          disabled={!name.trim() || create.isPending}
          className="h-8 rounded-md bg-ink px-3 text-ui text-panel disabled:opacity-50"
        >
          Create key
        </button>
      </form>
      {fresh && (
        <div className="rounded-md border border-line2 bg-hover p-3 text-meta">
          <div className="mb-1 font-medium">
            Copy “{fresh.name}” now. It will not be shown again.
          </div>
          <CopyLine text={fresh.secret} label="key" />
          {fresh.kind === "mcp" && (
            <div className="mt-2 text-ink2">
              <div className="mb-1">Add it to an MCP client, for example Claude Code:</div>
              <CopyLine
                text={`claude mcp add --transport http slate ${window.location.origin}/mcp --header "Authorization: Bearer ${fresh.secret}"`}
                label="command"
              />
              <div className="mt-1 text-ink3">
                MCP keys work only at /mcp. Your Agent mode decides whether their writes apply.
              </div>
            </div>
          )}
          <button
            type="button"
            onClick={() => setFresh(null)}
            className="mt-2 text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink"
          >
            Done
          </button>
        </div>
      )}
      {live.length > 0 && (
        <ul className="divide-y divide-line rounded-md border border-line">
          {live.map((k) => (
            <li key={k.id} className="flex items-center gap-3 px-3 py-2 text-ui">
              <span className="min-w-0 flex-1 truncate">
                {k.name}
                {k.client_id && <span className="text-ink3"> · {hostOf(k.client_id)}</span>}
              </span>
              <span className="chip" title={k.client_id ? "Connected by signing in" : undefined}>
                {k.client_id ? "OAuth" : k.kind === "rest" ? "REST" : "MCP"}
              </span>
              <span className="w-28 text-meta text-ink3">
                {k.last_used_at ? `used ${formatShort(k.last_used_at.slice(0, 10))}` : "never used"}
              </span>
              <button
                type="button"
                onClick={() => revoke.mutate(k.id)}
                className="text-meta text-ink3 hover:text-red-500"
              >
                {k.client_id ? "Disconnect" : "Revoke"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
