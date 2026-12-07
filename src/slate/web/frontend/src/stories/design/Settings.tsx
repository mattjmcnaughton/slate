import { useState } from "react";
import ReactMarkdown from "react-markdown";
import {
  ITEM_FIELDS,
  type ItemField,
  type ItemType,
  TYPE_COLORS,
  TYPE_ICONS,
  TypeGlyph,
  TypeMark,
  TypeTile,
} from "../../components/ItemType";
import { IconPlus, StatusIcon } from "../../components/icons";
import { formatRelative } from "../../lib/dates";
import { useSettings, useTasks } from "../../lib/queries";
import { useTheme } from "../../stores/theme";
import { useUI } from "../../stores/ui";
import { typeOfTask } from "../mockApi";
import { composer } from "./Composer";
import { ModeSeg, modeDoes } from "./Review";
import { useDesk } from "./desk";
import { useGo } from "./nav";

const TABS = [
  { to: "/settings/types", label: "Types" },
  { to: "/settings/rules", label: "How I work" },
  { to: "/settings/agents", label: "Agents" },
  { to: "/settings", label: "General" },
];

function Switch({
  on,
  onChange,
  label,
}: { on: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors duration-quick ease-snap ${
        on ? "bg-ink" : "bg-line2"
      }`}
    >
      <span
        className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-raise shadow-sm transition-transform duration-quick ease-snap ${
          on ? "translate-x-4" : ""
        }`}
      />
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

const BLANK: ItemType = {
  id: "new",
  name: "",
  plural: "",
  icon: "star",
  color: "amber",
  description: "",
  fields: ["status", "due"],
};

function TypeEditor({ type, isNew }: { type: ItemType; isNew: boolean }) {
  const saveType = useDesk((s) => s.saveType);
  const deleteType = useDesk((s) => s.deleteType);
  const go = useGo();
  const [draft, setDraft] = useState(type);
  // An existing type saves on every change; a new one waits for "Create type".
  const value = isNew ? draft : type;
  const set = (patch: Partial<ItemType>) => {
    if (isNew) setDraft({ ...draft, ...patch });
    else saveType({ ...type, ...patch });
  };
  const toggle = (f: ItemField, on: boolean) =>
    set({ fields: on ? [...value.fields, f] : value.fields.filter((x) => x !== f) });
  const has = (f: ItemField) => value.fields.includes(f);

  return (
    <div className="max-w-[560px] px-8 pb-12 pt-7">
      <div className="flex items-center gap-3">
        <TypeTile type={value} size={40} />
        <div className="min-w-0 flex-1">
          <input
            value={value.name}
            aria-label="Type name"
            placeholder="Name, such as habit"
            // biome-ignore lint/a11y/noAutofocus: a new type opens ready to name
            autoFocus={isNew}
            onChange={(e) => set({ name: e.target.value })}
            className="-mx-1 block w-full rounded px-1 text-heading font-semibold text-ink outline-none focus:bg-hover"
          />
          <label className="flex items-center gap-1.5 text-meta text-ink3">
            Lists are titled
            <input
              value={value.plural}
              aria-label="Plural name"
              placeholder="Habits"
              onChange={(e) => set({ plural: e.target.value })}
              className="w-40 rounded px-1 text-meta text-ink2 outline-none focus:bg-hover"
            />
          </label>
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
          className="block w-full resize-none rounded-md border border-line2 bg-panel px-3 py-2 font-serif text-prose text-ink outline-none focus:border-ink/50"
        />
      </div>

      <div className="mt-7 flex flex-wrap gap-x-10 gap-y-6">
        <div>
          <Label>Icon</Label>
          <div className="grid grid-cols-8 gap-1">
            {TYPE_ICONS.map((icon) => (
              <button
                key={icon}
                type="button"
                aria-label={icon}
                aria-pressed={value.icon === icon}
                onClick={() => set({ icon })}
                className={`flex h-8 w-8 items-center justify-center rounded-md ${
                  value.icon === icon
                    ? "bg-select text-ink"
                    : "text-ink3 hover:bg-hover hover:text-ink"
                }`}
              >
                <TypeGlyph icon={icon} size={16} />
              </button>
            ))}
          </div>
        </div>
        <div>
          <Label>Color</Label>
          <div className="flex h-8 items-center gap-2">
            {TYPE_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                aria-label={color}
                aria-pressed={value.color === color}
                onClick={() => set({ color })}
                className="h-5 w-5 rounded-full"
                style={{
                  background: `rgb(var(--${color}))`,
                  boxShadow:
                    value.color === color
                      ? "0 0 0 2px rgb(var(--panel)), 0 0 0 3.5px rgb(var(--ink))"
                      : undefined,
                }}
              />
            ))}
          </div>
        </div>
      </div>

      <div className="mt-7">
        <Label hint="Fields a type does not use are hidden everywhere, and the agent will not set them.">
          Fields
        </Label>
        <div className="rounded-lg border border-line">
          {ITEM_FIELDS.map((f) => (
            <div
              key={f.value}
              className="flex h-12 items-center gap-3 border-b border-line/70 px-3.5 last:border-b-0"
            >
              <div className="min-w-0 flex-1">
                <span className="text-ui font-medium text-ink">{f.label}</span>
                <span className="ml-2 text-meta text-ink3">{f.hint}</span>
              </div>
              <Switch label={f.label} on={has(f.value)} onChange={(on) => toggle(f.value, on)} />
            </div>
          ))}
        </div>
        <p className="mt-2 min-h-[16px] text-meta text-ink3">
          {!has("status") && !has("due")
            ? "With no status or due date, these stay out of Today and Upcoming. They still show in search, and Slate can read them."
            : ""}
        </p>
      </div>

      <div className="mt-5">
        <Label>In a list</Label>
        <div className="flex h-row items-center gap-2 rounded-lg border border-line bg-panel px-4 text-ui">
          {has("status") ? <StatusIcon status="todo" /> : <TypeGlyph icon={value.icon} />}
          <span className="min-w-0 flex-1 truncate text-ink">
            {value.id === "note" ? "Grout: warm gray" : `An example ${value.name || "item"}`}
          </span>
          {!value.builtin && <TypeMark type={value} />}
          {has("due") && <span className="text-meta text-ink3">Tomorrow</span>}
        </div>
      </div>

      <div className="mt-8 flex min-h-[32px] items-center gap-3">
        {isNew ? (
          <>
            <button
              type="button"
              className="btn-primary"
              disabled={!draft.name.trim()}
              onClick={() => {
                const id = draft.name.trim().toLowerCase().replace(/\s+/g, "-");
                const name = draft.name.trim();
                saveType({
                  ...draft,
                  id,
                  name,
                  plural: draft.plural.trim() || `${name[0].toUpperCase()}${name.slice(1)}s`,
                });
                go(`/settings/types/${id}`);
              }}
            >
              Create type
            </button>
            <button type="button" className="btn-ghost" onClick={() => go("/settings/types")}>
              Cancel
            </button>
          </>
        ) : value.builtin ? (
          <p className="text-meta text-ink3">
            Every workspace has task and note. You can change them, but not delete them.
          </p>
        ) : (
          <button
            type="button"
            className="btn hover:!text-red"
            onClick={() =>
              useUI.getState().setConfirm({
                title: `Delete the ${value.name} type?`,
                body: "Its items become tasks. They keep their title, notes, and dates.",
                confirmLabel: "Delete type",
                onConfirm: () => {
                  deleteType(value.id);
                  go("/settings/types");
                },
              })
            }
          >
            Delete type
          </button>
        )}
      </div>
    </div>
  );
}

function TypesTab({ id }: { id?: string }) {
  const types = useDesk((s) => s.types);
  const notes = useDesk((s) => s.notes);
  const { data: tasks } = useTasks({ top_level: true, sort: "due" });
  const go = useGo();
  const isNew = id === "new";
  const open = isNew ? BLANK : (types.find((t) => t.id === id) ?? types[0]);
  const count = (t: ItemType) =>
    t.id === "note" ? notes.length : tasks?.filter((x) => typeOfTask(x).id === t.id).length;

  return (
    <div className="flex min-h-0 flex-1">
      <div className="scroll-thin w-[300px] shrink-0 overflow-y-auto border-r border-line py-3">
        {types.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => go(`/settings/types/${t.id}`)}
            className={`mx-2 flex h-[52px] w-[calc(100%-16px)] items-center gap-3 rounded-md px-2.5 text-left ${
              !isNew && open.id === t.id ? "bg-select" : "hover:bg-hover"
            }`}
          >
            <TypeTile type={t} size={28} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-ui font-medium text-ink">{t.name}</span>
              <span className="block truncate text-meta text-ink3">{t.description}</span>
            </span>
            <span className="w-5 text-right text-meta tabular-nums text-ink3">{count(t)}</span>
          </button>
        ))}
        <button
          type="button"
          onClick={() => go("/settings/types/new")}
          className={`mx-2 mt-1 flex h-9 w-[calc(100%-16px)] items-center gap-3 rounded-md px-2.5 text-ui text-ink2 hover:bg-hover hover:text-ink ${
            isNew ? "bg-select text-ink" : ""
          }`}
        >
          <span className="flex w-7 justify-center">
            <IconPlus size={15} />
          </span>
          New type
        </button>
      </div>
      <div className="scroll-thin min-w-0 flex-1 overflow-y-auto bg-panel">
        <TypeEditor key={isNew ? "new" : open.id} type={open} isNew={isNew} />
      </div>
    </div>
  );
}

function RulesTab() {
  const rules = useDesk((s) => s.rules);
  const setRules = useDesk((s) => s.setRules);
  const agents = useDesk((s) => s.agents);
  const chatMode = useDesk((s) => s.chatMode);
  const [editing, setEditing] = useState(Boolean(useDesk.getState().params.editingRules));
  const go = useGo();
  const readers = [{ id: "chat", name: "Slate", mode: chatMode }, ...agents];
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto flex max-w-[920px] gap-12 px-8 pb-16 pt-9">
        <article className="min-w-0 flex-1">
          <div className="flex items-start gap-4">
            <h2 className="headline flex-1">How I work</h2>
            <button
              type="button"
              className={editing ? "btn-primary mt-1.5" : "btn mt-1.5"}
              onClick={() => setEditing(!editing)}
            >
              {editing ? "Done" : "Edit"}
            </button>
          </div>
          <p className="mt-2 max-w-[58ch] text-ui text-ink3">
            Your triage rules, in your own words. Slate and every background agent read this before
            they change anything.
          </p>
          {editing ? (
            <>
              <textarea
                value={rules}
                aria-label="How I work"
                // biome-ignore lint/a11y/noAutofocus: opened by Edit to write
                autoFocus
                spellCheck={false}
                onChange={(e) => setRules(e.target.value)}
                className="mt-6 block h-[640px] w-full max-w-[62ch] resize-none rounded-md border border-line2 bg-bg/60 px-4 py-3 font-serif text-prose text-ink outline-none focus:border-ink/50"
              />
              <p className="mt-2 text-meta text-ink3">Markdown. Saved as you type.</p>
            </>
          ) : (
            <div className="md mt-6 max-w-[62ch]">
              <ReactMarkdown skipHtml>{rules}</ReactMarkdown>
            </div>
          )}
        </article>
        <aside className="hidden w-[220px] shrink-0 pt-[72px] wide:block">
          <h3 className="text-meta font-medium text-ink3">Read by</h3>
          <ul className="mt-2">
            {readers.map((r) => (
              <li key={r.id} className="flex h-8 items-center gap-2 text-ui text-ink">
                <span className="caret" />
                <span className="flex-1 truncate">{r.name}</span>
                <span className="text-meta text-ink3">
                  {r.mode === "propose"
                    ? "Propose"
                    : r.mode === "auto"
                      ? "Auto-apply"
                      : "Autonomous"}
                </span>
              </li>
            ))}
          </ul>
          <h3 className="mt-7 text-meta font-medium text-ink3">Try the rules</h3>
          <button
            type="button"
            className="btn mt-2 w-full"
            onClick={() => {
              go("/inbox");
              window.setTimeout(() => composer.fill("Triage my Inbox by my rules"), 50);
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

function AgentRow({
  name,
  does,
  runs,
  mode,
  onMode,
  budget,
  last,
}: {
  name: string;
  does: string;
  runs: string;
  mode: Parameters<typeof ModeSeg>[0]["value"];
  onMode: Parameters<typeof ModeSeg>[0]["onChange"];
  budget: { used: number; cap: number };
  last?: string;
}) {
  return (
    <section className="border-b border-line py-5 last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-[220px] flex-1">
          <h3 className="flex items-center gap-2 text-body font-semibold text-ink">
            <span className="caret" />
            {name}
          </h3>
          <p className="mt-0.5 text-ui text-ink2">{does}</p>
        </div>
        <ModeSeg label={`${name} mode`} value={mode} onChange={onMode} />
      </div>
      <p className="mt-2.5 min-h-[40px] max-w-[62ch] font-serif text-body leading-[22px] text-ink2">
        {modeDoes(mode)}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-meta text-ink3">
        <span>{runs}</span>
        <span className="flex items-center gap-2">
          <span className="relative h-1 w-16 overflow-hidden rounded-full bg-line">
            <span
              className="absolute inset-y-0 left-0 rounded-full bg-ink2"
              style={{ width: `${(budget.used / budget.cap) * 100}%` }}
            />
          </span>
          {budget.used} of {budget.cap} model calls today
        </span>
        {last && <span>Last ran {formatRelative(last)}</span>}
      </div>
    </section>
  );
}

function AgentsTab() {
  const agents = useDesk((s) => s.agents);
  const chatMode = useDesk((s) => s.chatMode);
  const setChatMode = useDesk((s) => s.setChatMode);
  const setAgentMode = useDesk((s) => s.setAgentMode);
  const [provider, setProvider] = useState<"openrouter" | "openai">("openrouter");
  const go = useGo();
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto max-w-[760px] px-8 pb-16 pt-7">
        <h2 className="text-heading font-semibold tracking-[-0.01em]">Agents</h2>
        <p className="mt-1 max-w-[62ch] text-ui text-ink3">
          Each agent has its own mode. Whatever the mode, every change an agent makes is logged with
          its reason and can be undone from the{" "}
          <button
            type="button"
            className="text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink"
            onClick={() => go("/review")}
          >
            review queue
          </button>
          .
        </p>
        <div className="mt-3">
          <AgentRow
            name="Slate"
            does="The agent you talk to on the home screen."
            runs="When you send a message"
            mode={chatMode}
            onMode={setChatMode}
            budget={{ used: 23, cap: 120 }}
          />
          {agents.map((a) => (
            <AgentRow
              key={a.id}
              name={a.name}
              does={a.does}
              runs={a.runs}
              mode={a.mode}
              onMode={(mode) => setAgentMode(a.id, mode)}
              budget={a.budget}
              last={a.last_run_at}
            />
          ))}
        </div>
        <div className="mt-6 flex flex-wrap items-center gap-4 rounded-lg border border-line px-4 py-3">
          <div className="min-w-[200px] flex-1">
            <div className="text-ui font-semibold">Model provider</div>
            <div className="text-meta text-ink3">
              Messages, item text, images, and voice memos go to this provider. Audio is transcribed
              and not kept.
            </div>
          </div>
          <div className="seg" role="group" aria-label="Model provider">
            <button
              type="button"
              aria-pressed={provider === "openrouter"}
              onClick={() => setProvider("openrouter")}
            >
              OpenRouter
            </button>
            <button
              type="button"
              aria-pressed={provider === "openai"}
              onClick={() => setProvider("openai")}
            >
              OpenAI
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function GeneralTab() {
  const theme = useTheme();
  const settings = useSettings().data;
  const row = (label: string, hint: string, control: React.ReactNode) => (
    <div className="flex min-h-[64px] items-center gap-6 border-b border-line py-3">
      <div className="w-60">
        <div className="text-ui font-semibold">{label}</div>
        <div className="mt-0.5 text-meta text-ink3">{hint}</div>
      </div>
      <div className="flex-1">{control}</div>
    </div>
  );
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-panel">
      <div className="mx-auto max-w-[760px] px-8 pb-16 pt-7">
        <h2 className="text-heading font-semibold tracking-[-0.01em]">General</h2>
        <div className="mt-3">
          {row(
            "Theme",
            "Saved on this device.",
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
            </div>,
          )}
          {row(
            "Time zone",
            "Due dates and Today follow this zone.",
            <span className="field flex max-w-[280px] items-center">
              {settings ? settings.timezone.replace(/_/g, " ") : <span className="skel h-3 w-32" />}
            </span>,
          )}
        </div>
        <p className="mt-4 text-meta text-ink3">
          API keys and the account row keep their place here; they are restyled in the Screens
          stories.
        </p>
      </div>
    </div>
  );
}

/** Settings takes the whole workspace: Types, How I work, Agents, and General. */
export function SettingsScreen({ path }: { path: string }) {
  const go = useGo();
  const [, , tab, id] = path.split("/");
  const current = tab ? `/settings/${tab}` : "/settings";
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-bar shrink-0 items-center gap-5 border-b border-line bg-panel pl-8 pr-4">
        <h1 className="text-title font-semibold tracking-[-0.01em]">Settings</h1>
        <nav aria-label="Settings" className="flex items-center gap-0.5">
          {TABS.map((t) => (
            <button
              key={t.to}
              type="button"
              aria-current={current === t.to ? "page" : undefined}
              onClick={() => go(t.to)}
              className={`h-8 rounded-md px-2.5 text-ui ${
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
      ) : (
        <GeneralTab />
      )}
    </div>
  );
}
