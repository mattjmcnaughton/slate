import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  type ApiKeyCreated,
  type ApiKeyKind,
  type BackgroundAgent,
  type BackgroundAgentPatch,
  type CalendarAccountPatch,
  type ItemTypeOut,
  type McpAgent,
  api,
} from "../lib/api";
import { formatRelative, formatShort } from "../lib/dates";
import { later } from "../lib/later";
import { useGo } from "../lib/nav";
import {
  qk,
  useAgentSettings,
  useAgents,
  useApiKeyMutations,
  useApiKeys,
  useCalendarAccounts,
  useItemTypeMutations,
  useItemTypes,
  useMcpAgents,
  useMe,
  usePatchAgent,
  usePatchAgentSettings,
  usePatchSettings,
  useRenameMcpAgent,
  useRunAgent,
  useSettings,
  useTrash,
  useTrashMutations,
} from "../lib/queries";
import { useDesk } from "../stores/desk";
import { useTheme } from "../stores/theme";
import { useUI } from "../stores/ui";
import { useAskAgent } from "./Composer";
import {
  TYPE_COLORS,
  TypeGlyph,
  TypeMark,
  TypeTile,
  isBuiltin,
  plural,
  typeIcon,
} from "./ItemType";
import { Markdown } from "./Markdown";
import { ModelKeySection } from "./ModelKey";
import { Notifications } from "./Notifications";
import { signOut } from "./Palette";
import { Avatar } from "./People";
import { ModeSeg, modeDoes } from "./Review";
import { IconBack, IconPlus, StatusIcon } from "./icons";

const TABS = [
  { to: "/settings/types", label: "Types" },
  { to: "/settings/rules", label: "How I work" },
  { to: "/settings/agents", label: "Agents" },
  { to: "/settings/calendars", label: "Calendars" },
  { to: "/settings/general", label: "General" },
  { to: "/settings/data", label: "Data" },
];

function Switch({
  on,
  onChange,
  label,
  disabled,
}: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className="flex h-11 w-11 shrink-0 items-center justify-center disabled:opacity-50 desk:h-6"
    >
      <span
        className={`relative h-5 w-9 rounded-full transition-colors duration-quick ease-snap ${
          on ? "bg-ink" : "bg-line2"
        }`}
      >
        <span
          className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-raise shadow-sm transition-transform duration-quick ease-snap ${
            on ? "translate-x-4" : ""
          }`}
        />
      </span>
    </button>
  );
}

function Label({ children, hint }: { children: React.ReactNode; hint?: string }) {
  return (
    <div className="mb-2">
      <div className="text-ui font-semibold text-ink">{children}</div>
      {hint && <div className="mt-0.5 text-meta text-ink3">{hint}</div>}
    </div>
  );
}

const slug = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

const BLANK: ItemTypeOut = {
  id: "new",
  key: "",
  name: "",
  description: "",
  color: TYPE_COLORS[2],
  actionable: true,
  lapse_missed: false,
  position: 0,
};

/** Delete a type at once on screen; the request waits out the Undo toast. */
function useDeleteType() {
  const qc = useQueryClient();
  return (type: ItemTypeOut) => {
    const prev = qc.getQueryData<ItemTypeOut[]>(qk.itemTypes);
    const put = () => qc.setQueryData(qk.itemTypes, prev);
    qc.setQueryData<ItemTypeOut[]>(qk.itemTypes, (old) => old?.filter((t) => t.key !== type.key));
    const job = later(() =>
      api.deleteItemType(type.key).catch((err) => {
        put();
        useUI.getState().toast({
          tone: "error",
          message: err instanceof Error ? err.message : "Could not delete the type",
        });
      }),
    );
    useUI.getState().toast({
      message: `Deleted the ${type.name} type`,
      action: {
        label: "Undo",
        run: () => {
          if (job.cancel()) put();
        },
      },
    });
  };
}

function TypeEditor({ type, isNew }: { type: ItemTypeOut; isNew: boolean }) {
  const { create, patch } = useItemTypeMutations();
  const remove = useDeleteType();
  const go = useGo();
  const types = useItemTypes().data ?? [];
  const [draft, setDraft] = useState(type);
  const value = draft;
  const set = (p: Partial<ItemTypeOut>) => setDraft({ ...draft, ...p });
  /** Existing types save each field as you leave it; a new one waits for Create. */
  const commit = (p: Partial<Pick<ItemTypeOut, "name" | "description" | "color">>) => {
    if (isNew) return;
    const changed = Object.entries(p).some(([k, v]) => type[k as keyof ItemTypeOut] !== v);
    if (changed) patch.mutate({ key: type.key, body: p });
  };
  const key = slug(draft.name);
  const taken = isNew && types.some((t) => t.key === key);

  return (
    <div className="max-w-[560px] px-5 pb-12 pt-6 desk:px-8 desk:pt-7">
      <div className="flex items-center gap-3">
        <TypeTile type={{ key: isNew ? key || "star" : value.key, color: value.color }} size={40} />
        <div className="min-w-0 flex-1">
          <input
            value={value.name}
            aria-label="Type name"
            placeholder="Name, such as Habit"
            // biome-ignore lint/a11y/noAutofocus: a new type opens ready to name
            autoFocus={isNew}
            onChange={(e) => set({ name: e.target.value })}
            onBlur={() => value.name.trim() && commit({ name: value.name.trim() })}
            className="-mx-1 block w-full rounded px-1 text-heading font-semibold text-ink outline-none focus:bg-hover"
          />
          <p className="px-0 text-meta text-ink3">
            {isNew
              ? key
                ? `Lists are titled ${plural(value)}. Key: ${key}`
                : "Lists are titled by the plural of the name."
              : `Lists are titled ${plural(value)}. Key: ${value.key}`}
          </p>
        </div>
      </div>

      <div className="mt-7">
        <Label hint="Slate reads this to decide what belongs in this type. Write it the way you would explain it to a person.">
          What belongs here
        </Label>
        <textarea
          value={value.description}
          rows={3}
          aria-label="Description for the agent"
          placeholder="Small things I want to do most days."
          onChange={(e) => set({ description: e.target.value })}
          onBlur={() => commit({ description: value.description })}
          className="block w-full resize-none rounded-md border border-line2 bg-panel px-3 py-2 font-serif text-prose text-ink outline-none focus:border-ink/50"
        />
      </div>

      <div className="mt-7">
        <Label>Color</Label>
        <div className="flex flex-wrap items-center gap-1">
          {TYPE_COLORS.map((color) => (
            <button
              key={color}
              type="button"
              aria-label={color}
              aria-pressed={value.color.toLowerCase() === color}
              onClick={() => {
                set({ color });
                commit({ color });
              }}
              className="flex h-10 w-10 items-center justify-center desk:h-8 desk:w-8"
            >
              <span
                className="h-5 w-5 rounded-full"
                style={{
                  background: color,
                  boxShadow:
                    value.color.toLowerCase() === color
                      ? "0 0 0 2px rgb(var(--panel)), 0 0 0 3.5px rgb(var(--ink))"
                      : undefined,
                }}
              />
            </button>
          ))}
        </div>
      </div>

      <div className="mt-7">
        <Label hint="Actionable items have a status, due date, priority, and repeat. Others, like notes, have none of them and stay out of Today and Upcoming.">
          Actionable
        </Label>
        <div className="flex min-h-[48px] items-center gap-3 rounded-lg border border-line px-3.5">
          <div className="min-w-0 flex-1 text-ui text-ink">
            {value.actionable ? "Has a status and dates" : "No status or due date"}
            {!isNew && (
              <span className="ml-2 text-meta text-ink3">Set when the type is created.</span>
            )}
          </div>
          <Switch
            label="Actionable"
            on={value.actionable}
            disabled={!isNew}
            onChange={(on) => set({ actionable: on, lapse_missed: on && value.lapse_missed })}
          />
        </div>
      </div>

      {value.actionable && (
        <div className="mt-5">
          <Label hint="For habits. A repeating item that is not done by its day counts as missed and moves on to today, so it never piles up as overdue. Done days in a row show as a streak.">
            Missed days lapse
          </Label>
          <div className="flex min-h-[48px] items-center gap-3 rounded-lg border border-line px-3.5">
            <div className="min-w-0 flex-1 text-ui text-ink">
              {value.lapse_missed ? "Missed days lapse" : "Missed days stay overdue"}
            </div>
            <Switch
              label="Missed days lapse"
              on={value.lapse_missed}
              onChange={(on) => {
                set({ lapse_missed: on });
                if (!isNew) patch.mutate({ key: type.key, body: { lapse_missed: on } });
              }}
            />
          </div>
        </div>
      )}

      <div className="mt-5">
        <Label>In a list</Label>
        <div className="flex h-row items-center gap-2 rounded-lg border border-line bg-panel px-4 text-ui">
          {value.actionable ? (
            <StatusIcon status="todo" />
          ) : (
            <span style={{ color: value.color }}>
              <TypeGlyph icon={typeIcon({ key: key || value.key })} />
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-ink">
            An example {value.name.toLowerCase() || "item"}
          </span>
          {!isBuiltin(value) && value.name && <TypeMark type={value} />}
          {value.actionable && <span className="text-meta text-ink3">Tomorrow</span>}
        </div>
      </div>

      <div className="mt-8 flex min-h-[32px] flex-wrap items-center gap-3">
        {isNew ? (
          <>
            <button
              type="button"
              className="btn-primary"
              disabled={!key || taken || create.isPending}
              onClick={() =>
                create.mutate(
                  {
                    key,
                    name: draft.name.trim(),
                    description: draft.description,
                    color: draft.color,
                    actionable: draft.actionable,
                    lapse_missed: draft.actionable && draft.lapse_missed,
                    position: types.length,
                  },
                  { onSuccess: (t) => go(`/settings/types/${t.key}`) },
                )
              }
            >
              Create type
            </button>
            <button type="button" className="btn-ghost" onClick={() => go("/settings/types")}>
              Cancel
            </button>
            {taken && <span className="text-meta text-red">A type with this key exists.</span>}
          </>
        ) : value.key === "task" ? (
          <p className="text-meta text-ink3">
            Every workspace has tasks. You can change them, but not delete them.
          </p>
        ) : (
          <button
            type="button"
            className="btn hover:!text-red"
            onClick={() => {
              remove(value);
              go("/settings/types");
            }}
          >
            Delete type
          </button>
        )}
      </div>
    </div>
  );
}

function TypesTab({ id }: { id?: string }) {
  const types = useItemTypes().data;
  const go = useGo();
  const isNew = id === "new";
  const open = isNew ? BLANK : types?.find((t) => t.key === id);
  return (
    <div className="flex min-h-0 flex-1">
      <div
        className={`scroll-thin w-full shrink-0 overflow-y-auto border-r border-line py-3 desk:w-[300px] ${
          id ? "hidden desk:block" : ""
        }`}
      >
        {!types &&
          [1, 2, 3].map((n) => (
            <div key={n} className="mx-2 flex h-[52px] items-center gap-3 px-2.5">
              <span className="skel h-7 w-7" />
              <span className="skel h-3 w-32" />
            </div>
          ))}
        {types?.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => go(`/settings/types/${t.key}`)}
            className={`mx-2 flex h-[56px] w-[calc(100%-16px)] items-center gap-3 rounded-md px-2.5 text-left ${
              open?.key === t.key ? "bg-select" : "hover:bg-hover"
            }`}
          >
            <TypeTile type={t} size={28} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-ui font-medium text-ink">{t.name}</span>
              <span className="block truncate text-meta text-ink3">{t.description}</span>
            </span>
          </button>
        ))}
        <button
          type="button"
          onClick={() => go("/settings/types/new")}
          className={`mx-2 mt-1 flex h-11 w-[calc(100%-16px)] items-center gap-3 rounded-md px-2.5 text-ui text-ink2 hover:bg-hover hover:text-ink ${
            isNew ? "bg-select text-ink" : ""
          }`}
        >
          <span className="flex w-7 justify-center">
            <IconPlus size={15} />
          </span>
          New type
        </button>
      </div>
      <div
        className={`scroll-thin min-w-0 flex-1 overflow-y-auto bg-panel ${id ? "" : "hidden desk:block"}`}
      >
        {id && (
          <button
            type="button"
            onClick={() => go("/settings/types")}
            className="ml-2 mt-2 flex h-11 items-center gap-1 rounded-md px-2 text-ui text-ink2 desk:hidden"
          >
            <IconBack size={15} />
            Types
          </button>
        )}
        {open ? (
          <TypeEditor key={isNew ? "new" : open.key} type={open} isNew={isNew} />
        ) : types && id ? (
          <p className="px-8 py-10 text-ui text-ink3">This type does not exist.</p>
        ) : (
          <p className="hidden px-8 py-10 text-ui text-ink3 desk:block">
            Choose a type to edit, or make a new one.
          </p>
        )}
      </div>
    </div>
  );
}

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
    { key: "chat", name: "Slate", mode: s?.mode === "apply" ? "Apply" : "Propose" },
    ...agents.map((a) => ({
      key: a.key,
      name: a.name,
      mode: !a.enabled
        ? "Off"
        : a.mode === "propose"
          ? "Propose"
          : a.mode === "auto"
            ? "Auto-apply"
            : "Autonomous",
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
            Your triage rules, in your own words. Slate and every background agent read this before
            they change anything.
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
              Write where things go, what your labels mean, and what counts as urgent.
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
              go("/inbox");
              window.setTimeout(() => ask("Triage my Inbox by my rules"), 50);
            }}
          >
            Triage my Inbox
          </button>
          <p className="mt-2 text-meta text-ink3">
            Slate proposes where each Inbox item goes, with the rule it used.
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
              <div className="seg" role="group" aria-label="Slate mode">
                <button
                  type="button"
                  aria-pressed={s.mode === "suggest"}
                  onClick={() => patchChat.mutate({ mode: "suggest" })}
                >
                  Propose
                </button>
                <button
                  type="button"
                  aria-pressed={s.mode === "apply"}
                  onClick={() => patchChat.mutate({ mode: "apply" })}
                >
                  Apply
                </button>
              </div>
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
                  : s.mode === "suggest"
                    ? "Suggests changes in the conversation and waits. Nothing changes until you apply it."
                    : "Applies changes at once. Deletes still wait for you."}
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
            Background agents (duplicate detection, triage, categorize, clean up) are not available
            on this server yet.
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
  const rename = useRenameMcpAgent();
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
              onSave={(name) => rename.mutate({ id: agent.id, name })}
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
            hint="Everything you wrote, as one JSON file: items, notes, projects, comments, history, and How I work. Keys and passwords are left out."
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

/** Settings takes the whole workspace: Types, How I work, Agents, Calendars, General, and Data. */
export default function SettingsScreen({ path }: { path: string }) {
  const go = useGo();
  const [, , tab = "types", id] = path.split("/");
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
          {TABS.map((t) => (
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
      {tab === "types" ? (
        <TypesTab id={id} />
      ) : tab === "rules" ? (
        <RulesTab />
      ) : tab === "agents" ? (
        <AgentsTab />
      ) : tab === "calendars" ? (
        <CalendarsTab />
      ) : tab === "data" ? (
        <DataTab />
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
