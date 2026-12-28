// Parts shared by the layout prototypes (see LayoutProto.tsx). Prototype code: the model
// Matt picks is built into the real workspace and this folder is deleted.

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Conversation, sendToAgent, useConversation } from "../../components/Conversation";
import { TypeGlyph, isBuiltin, plural, typeIcon } from "../../components/ItemType";
import { Keys } from "../../components/Overlays";
import { useInbox } from "../../components/Panels";
import { SetupSteps } from "../../components/Setup";
import {
  Dot,
  IconAll,
  IconCalendar,
  IconClose,
  IconColumns,
  IconImage,
  IconInbox,
  IconMic,
  IconMoon,
  IconNote,
  IconReview,
  IconSearch,
  IconSend,
  IconSettings,
  IconSun,
  IconToday,
  IconUpcoming,
  Mark,
} from "../../components/icons";
import { api } from "../../lib/api";
import { formatDue, formatLong, formatTime } from "../../lib/dates";
import { keyLabels } from "../../lib/keys";
import { usePath } from "../../lib/nav";
import {
  useAgenda,
  useAreas,
  useItemTypes,
  useLookups,
  useParse,
  usePatchTask,
  usePendingChanges,
  useProjects,
  useQuickAdd,
  useToday,
} from "../../lib/queries";
import { buildSpans } from "../../lib/tokens";
import { type Exchange, useDesk } from "../../stores/desk";
import { useTheme } from "../../stores/theme";
import { useUI } from "../../stores/ui";

/** What the shell's keys reach in the slate bar on screen. */
export const slate = {
  focus: () => {},
  fill: (_text: string) => {},
};

// --- Navigation -------------------------------------------------------------------------

function NavItem({
  to,
  icon,
  label,
  count,
  badge,
  indent,
  active,
  onGo,
}: {
  to: string;
  icon?: React.ReactNode;
  label: string;
  count?: number;
  badge?: boolean;
  indent?: boolean;
  active?: boolean;
  onGo: (to: string) => void;
}) {
  const path = usePath();
  const on = active ?? (path === to || path.startsWith(`${to}/`));
  return (
    <button
      type="button"
      onClick={() => onGo(to)}
      aria-current={on ? "page" : undefined}
      className={`flex h-8 w-full items-center gap-2.5 rounded-md text-left text-ui ${
        indent ? "pl-[30px] pr-2.5" : "px-2.5"
      } ${on ? "bg-select font-medium text-ink" : "text-ink2 hover:bg-hover hover:text-ink"}`}
    >
      {icon && (
        <span className={`flex w-4 justify-center ${on ? "text-ink" : "text-ink3"}`}>{icon}</span>
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count ? (
        badge ? (
          <span className="rounded-full bg-accent px-1.5 text-micro font-semibold leading-4 tabular-nums text-on-accent">
            {count}
          </span>
        ) : (
          <span className="text-meta font-normal tabular-nums text-ink3">{count}</span>
        )
      ) : null}
    </button>
  );
}

export function useWaiting(): number {
  return (usePendingChanges().data ?? []).filter((p) => p.status === "pending").length;
}

function useTodayCount(): number | undefined {
  const agenda = useAgenda().data;
  if (!agenda) return undefined;
  const open =
    agenda.days
      .find((d) => d.date === agenda.today)
      ?.tasks.filter((t) => t.status !== "done" && t.status !== "canceled").length ?? 0;
  return agenda.overdue.length + open;
}

/**
 * The rail. `ask` adds the agent as a place at the top (Two rooms); the other models
 * have no such place, so the rail is only lists.
 */
export function Rail({
  ask,
  asking,
  onGo,
  onAsk,
}: {
  ask?: boolean;
  /** Two rooms: the Ask room is showing, so no list is current. */
  asking?: boolean;
  onGo: (to: string) => void;
  onAsk?: () => void;
}) {
  const areas = useAreas().data ?? [];
  const projects = useProjects().data ?? [];
  const inbox = useInbox();
  const types = (useItemTypes().data ?? []).filter((t) => !isBuiltin(t));
  const waiting = useWaiting();
  const todayCount = useTodayCount();
  const theme = useTheme();
  const path = usePath();
  const live = projects.filter((p) => p.status !== "done" && p.status !== "canceled");
  const at = (to: string) => !asking && (path === to || path.startsWith(`${to}/`));
  const item = (
    to: string,
    icon: React.ReactNode,
    label: string,
    count?: number,
    badge = false,
  ) => (
    <NavItem
      to={to}
      icon={icon}
      label={label}
      count={count}
      badge={badge}
      active={at(to)}
      onGo={onGo}
    />
  );
  return (
    <nav aria-label="Main" className="flex w-nav shrink-0 flex-col border-r border-line bg-bg">
      <div className="flex h-bar items-center gap-2.5 pl-4 pr-2.5">
        <Mark />
        <span className="text-body font-semibold tracking-[-0.01em]">Slate</span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => useUI.getState().setPalette("commands")}
          className="flex h-7 items-center gap-1.5 rounded-md px-1.5 text-ink3 hover:bg-hover hover:text-ink"
          aria-label="Command palette"
        >
          <IconSearch size={14} />
          <Keys keys="mod+k" />
        </button>
      </div>
      <div className="scroll-thin flex-1 overflow-y-auto px-2 pb-3">
        {ask && (
          <div className="mb-3">
            <NavItem
              to="/"
              icon={<span className="caret text-[13px]" />}
              label="Ask Slate"
              active={Boolean(asking)}
              onGo={() => onAsk?.()}
            />
          </div>
        )}
        {item("/today", <IconToday />, "Today", todayCount)}
        {item("/upcoming", <IconUpcoming />, "Upcoming")}
        {item("/calendar", <IconCalendar />, "Calendar")}
        {item("/inbox", <IconInbox />, "Inbox", inbox?.length)}
        {item("/all", <IconAll />, "All items")}
        {item("/notes", <IconNote />, "Notes")}
        {item("/review", <IconReview />, "Review", waiting, true)}
        {types.length > 0 && (
          <div className="mt-5">
            <div className="mb-1 px-2.5 text-meta font-medium text-ink3">Types</div>
            {types.map((t) => (
              <NavItem
                key={t.key}
                to={`/types/${t.key}`}
                icon={
                  <span style={{ color: t.color }}>
                    <TypeGlyph icon={typeIcon(t)} size={16} />
                  </span>
                }
                label={plural(t)}
                active={at(`/types/${t.key}`)}
                onGo={onGo}
              />
            ))}
          </div>
        )}
        <div className="mt-5">
          <div className="mb-1 px-2.5 text-meta font-medium text-ink3">Projects</div>
          {[...areas, null].map((area) => {
            const own = live.filter((p) => p.area_id === (area?.id ?? null));
            if (!own.length) return null;
            return (
              <div key={area?.id ?? "none"} className="mb-1.5">
                <div className="flex h-7 items-center gap-2.5 px-2.5 text-ui text-ink">
                  <span className="flex w-4 justify-center">
                    <Dot color={area?.color ?? "rgb(var(--ink3))"} />
                  </span>
                  <span className="truncate">{area?.name ?? "No area"}</span>
                </div>
                {own.map((p) => (
                  <NavItem
                    key={p.id}
                    to={`/projects/${p.id}`}
                    label={p.name}
                    count={p.open_count}
                    indent
                    active={at(`/projects/${p.id}`)}
                    onGo={onGo}
                  />
                ))}
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex items-center gap-1 border-t border-line px-2 py-2">
        <div className="flex h-8 flex-1 items-center gap-2.5 px-2.5 text-ui text-ink2">
          <span className="flex w-4 justify-center text-ink3">
            <IconSettings size={15} />
          </span>
          Settings
        </div>
        <button
          type="button"
          onClick={theme.toggle}
          aria-label="Switch theme"
          className="icon-btn h-8 w-8"
        >
          {theme.theme === "dark" ? <IconSun size={15} /> : <IconMoon size={15} />}
        </button>
      </div>
    </nav>
  );
}

/** Phone tabs. With `ask`, the agent is the first tab (Two rooms, and the app today). */
export function Tabs({
  ask,
  asking,
  onGo,
  onAsk,
}: {
  ask?: boolean;
  asking?: boolean;
  onGo: (to: string) => void;
  onAsk?: () => void;
}) {
  const path = usePath();
  const waiting = useWaiting();
  const tabs = [
    { to: "/today", label: "Today", icon: <IconToday size={20} /> },
    ...(ask ? [] : [{ to: "/upcoming", label: "Upcoming", icon: <IconUpcoming size={20} /> }]),
    { to: "/inbox", label: "Inbox", icon: <IconInbox size={20} /> },
    { to: "/review", label: "Review", icon: <IconReview size={20} />, count: waiting },
  ];
  const tab = (
    key: string,
    label: string,
    icon: React.ReactNode,
    active: boolean,
    onClick: () => void,
    count?: number,
  ) => (
    <button
      key={key}
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={`relative flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-micro ${
        active ? "font-semibold text-ink" : "text-ink3"
      }`}
    >
      <span className="flex h-5 items-center">{icon}</span>
      {label}
      {count ? (
        <span className="absolute right-[calc(50%-22px)] top-1.5 rounded-full bg-accent px-1 text-[10px] font-semibold leading-[14px] text-on-accent">
          {count}
        </span>
      ) : null}
    </button>
  );
  return (
    <nav
      aria-label="Main"
      className="relative z-30 flex shrink-0 border-t border-line bg-panel pb-[env(safe-area-inset-bottom)]"
    >
      {ask &&
        tab("ask", "Ask", <span className="caret text-[18px]" />, Boolean(asking), () => onAsk?.())}
      {tabs.map((t) =>
        tab(t.to, t.label, t.icon, !asking && path.startsWith(t.to), () => onGo(t.to), t.count),
      )}
      {tab(
        "more",
        "More",
        <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
          <circle cx="4.5" cy="10" r="1.6" />
          <circle cx="10" cy="10" r="1.6" />
          <circle cx="15.5" cy="10" r="1.6" />
        </svg>,
        false,
        () => {},
      )}
    </nav>
  );
}

// --- The slate bar ------------------------------------------------------------------------

export function SlateKbd({ keys, onChalk }: { keys: string; onChalk?: boolean }) {
  return (
    <span className="hidden gap-0.5 desk:inline-flex">
      {keyLabels(keys).map((k) => (
        <kbd
          key={k}
          className={`inline-flex h-[18px] min-w-[18px] items-center justify-center rounded px-1 font-sans text-micro font-medium ${
            onChalk ? "bg-slate/15 text-slate" : "bg-chalk/10 text-chalk2"
          }`}
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}

/**
 * The slate, with its two actions always spelled out: Add saves the line at once, by
 * hand, and never waits for a reply; Ask sends it to the agent. `primary` is the one
 * Enter does. Add works while a reply is streaming.
 */
export function SlateBar({
  primary,
  where,
  seed,
  tall,
  slim,
  onAsked,
}: {
  primary: "add" | "ask";
  /** The list on screen, which Add files into: "Today", "Inbox", a project. */
  where: string;
  seed?: string;
  /** Two lines high at rest, as in the agent column. */
  tall?: boolean;
  /** One line until there is something to send, as docked above a phone's tabs. */
  slim?: boolean;
  onAsked?: () => void;
}) {
  const qc = useQueryClient();
  const [text, setText] = useState(seed ?? "");
  const input = useRef<HTMLTextAreaElement>(null);
  const parsed = useParse(text).data;
  const data = text.trim() ? parsed : undefined;
  const spans = buildSpans(text, data?.tokens ?? []);
  const lookups = useLookups();
  const today = useToday();
  const quickAdd = useQuickAdd();
  const patch = usePatchTask();
  const busy = useDesk((s) => (s.live ?? []).some((x) => x.streaming));
  const has = text.trim() !== "";

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(176, Math.max(tall ? 44 : 22, el.scrollHeight))}px`;
  });
  useEffect(() => {
    slate.focus = () => input.current?.focus();
    slate.fill = (value) => {
      setText(value);
      input.current?.focus();
    };
  });

  const add = () => {
    if (!has) return;
    const page = useUI.getState().page;
    quickAdd.mutate(
      {
        text,
        create_missing: Boolean(data?.unknown_project || data?.unknown_labels.length),
        project_id: page.projectId ?? null,
        area_id: page.projectId ? null : (page.areaId ?? null),
      },
      {
        onSuccess: (task) => {
          if (page.dueToday && !task.due_date && today) {
            patch.mutate({ id: task.id, patch: { due_date: today } });
          }
          useUI.getState().toast({ message: `Added ${task.key} to ${where}` });
        },
      },
    );
    setText("");
  };
  const ask = () => {
    if (!has || busy) return;
    void sendToAgent(qc, { content: text.trim(), images: [], screen: where });
    setText("");
    onAsked?.();
  };
  const [enter, modEnter] = primary === "add" ? [add, ask] : [ask, add];

  const project = data?.project_id ? lookups.projects.get(data.project_id) : undefined;
  const chips = data
    ? [
        data.due_date && today
          ? `${formatDue(data.due_date, today)}${data.due_time ? ` ${formatTime(data.due_time)}` : ""}`
          : null,
        data.recurrence?.text,
        project?.name,
        ...data.label_ids.map((id) => lookups.labels.get(id)?.name),
        data.priority ? `P${data.priority}` : null,
      ].filter((c): c is string => Boolean(c))
    : [];
  const type = "text-[16px] leading-[22px] whitespace-pre-wrap break-words";
  const tool =
    "flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-chalk2 hover:bg-chalk/10 hover:text-chalk";
  const quiet = "disabled:border-transparent disabled:bg-chalk/10 disabled:text-chalk2";
  const addBtn = (
    <button
      type="button"
      onClick={add}
      disabled={!has}
      className={`flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-ui font-medium ${quiet} ${
        primary === "add" ? "bg-chalk text-slate" : "border border-slate-line text-chalk"
      }`}
    >
      <span>
        Add<span className="hidden min-[480px]:inline"> to {where}</span>
      </span>
      {has && (
        <SlateKbd keys={primary === "add" ? "enter" : "mod+enter"} onChalk={primary === "add"} />
      )}
    </button>
  );
  const askBtn = (
    <button
      type="button"
      onClick={ask}
      disabled={!has || busy}
      className={`flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-accent px-2.5 text-ui font-semibold text-on-accent ${quiet}`}
    >
      <IconSend size={15} />
      Ask
      {has && <SlateKbd keys={primary === "ask" ? "enter" : "mod+enter"} onChalk />}
    </button>
  );

  return (
    <form
      aria-label="Add or ask"
      className="pointer-events-auto w-full rounded-2xl bg-slate shadow-float ring-1 ring-slate-line focus-within:ring-chalk2/60"
      onSubmit={(e) => {
        e.preventDefault();
        enter();
      }}
    >
      <div
        className={`relative flex items-center gap-1 ${
          tall ? "px-4 pb-1 pt-3.5" : slim && !has ? "py-1.5 pl-4 pr-1.5" : "px-4 pb-0.5 pt-3"
        }`}
      >
        <div className="relative min-w-0 flex-1">
          <div aria-hidden className={`pointer-events-none absolute inset-0 text-chalk ${type}`}>
            {spans.map((s) =>
              s.kind ? (
                <span
                  key={s.start}
                  className="text-accent"
                  style={{ boxShadow: "inset 0 -1.5px 0 rgb(var(--accent) / 0.6)" }}
                >
                  {s.text}
                </span>
              ) : (
                <span key={s.start}>{s.text}</span>
              ),
            )}
          </div>
          <textarea
            ref={input}
            value={text}
            rows={1}
            aria-label="Add an item or ask Slate"
            placeholder={
              primary === "add" ? `Add to ${where}, or ask Slate` : "Ask Slate, or add a thought"
            }
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") e.currentTarget.blur();
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              if (e.metaKey || e.ctrlKey) modEnter();
              else enter();
            }}
            className={`relative block w-full resize-none bg-transparent text-transparent caret-[rgb(var(--accent))] outline-none placeholder:text-chalk2 ${type}`}
          />
        </div>
        {slim && !has && (
          <span className={tool} title="Record a voice memo">
            <IconMic size={17} />
          </span>
        )}
      </div>
      <div
        className={`min-h-[48px] items-center gap-1 px-1.5 py-1.5 ${slim && !has ? "hidden" : "flex"}`}
      >
        <span className={tool} title="Attach an image">
          <IconImage size={17} />
        </span>
        <span className={tool} title="Record a voice memo">
          <IconMic size={17} />
        </span>
        <span className="ml-1 flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {chips.map((c) => (
            <span
              key={c}
              className="whitespace-nowrap rounded border border-slate-line px-1.5 text-meta leading-5 text-chalk"
            >
              {c}
            </span>
          ))}
        </span>
        {primary === "add" ? (
          <>
            {askBtn}
            {addBtn}
          </>
        ) : (
          <>
            {addBtn}
            {askBtn}
          </>
        )}
      </div>
    </form>
  );
}

// --- The agent ------------------------------------------------------------------------------

const SUGGESTIONS = [
  "What should I push to the weekend?",
  "Triage my Inbox by my rules",
  "Turn this screenshot into tasks",
];

/** The agent with nothing said yet: the day in a sentence, then setup or ways to start. */
export function Brief({ large }: { large?: boolean }) {
  const agenda = useAgenda().data;
  const waiting = useWaiting();
  const settingUp = !useDesk((s) => s.setupHidden);
  const todo =
    agenda?.days
      .find((d) => d.date === agenda.today)
      ?.tasks.filter((t) => t.status !== "done" && t.status !== "canceled").length ?? 0;
  return (
    <div className="scroll-thin flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className={`mx-auto mt-auto w-full max-w-[680px] pb-5 pt-4 ${large ? "px-6" : "px-5"}`}>
        <h2 className={large ? "headline" : "font-serif text-heading text-ink"}>
          {agenda ? formatLong(agenda.today) : ""}
        </h2>
        <p className="mt-2 font-serif text-prose text-ink2">
          {todo} to do today{agenda?.overdue.length ? `, and ${agenda.overdue.length} overdue` : ""}
          . {waiting > 0 ? `${waiting} changes are waiting in Review.` : "Nothing is waiting."}
        </p>
        {settingUp ? (
          <SetupSteps />
        ) : (
          <ul className="mt-3">
            {SUGGESTIONS.map((s) => (
              <li key={s}>
                <button
                  type="button"
                  onClick={() => slate.fill(s)}
                  className="-mx-2 flex min-h-[44px] items-center rounded-md px-2 text-left text-ui text-ink2 hover:bg-hover hover:text-ink desk:min-h-[32px]"
                >
                  {s}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

async function clearConversation() {
  useDesk.getState().setLive(() => []);
  try {
    await api.clearConversation();
  } catch {
    // Prototype: the mock always answers.
  }
}

/** The conversation, or the day's brief before anything is said. */
export function Talk({ large }: { large?: boolean }) {
  const { exchanges } = useConversation();
  return exchanges.length ? <Conversation exchanges={exchanges} /> : <Brief large={large} />;
}

/** The bar every form of the agent shares: its mark and name, then what you can do. */
export function AgentHeader({
  close,
  closeLabel,
  closeKeys,
  icon,
  border = true,
}: {
  close?: () => void;
  closeLabel?: string;
  closeKeys?: string;
  icon?: "columns" | "close";
  border?: boolean;
}) {
  const { exchanges } = useConversation();
  const busy = exchanges.some((x) => x.streaming);
  return (
    <header
      className={`flex h-bar shrink-0 items-center gap-2 pl-4 pr-2 ${
        border ? "border-b border-line" : ""
      }`}
    >
      <span className="caret text-[15px]" aria-hidden />
      <h2 className="text-title font-semibold tracking-[-0.01em] text-ink">Slate</h2>
      <span className="flex-1" />
      {exchanges.length > 0 && (
        <button
          type="button"
          className="btn-ghost btn-sm"
          disabled={busy}
          onClick={clearConversation}
        >
          New conversation
        </button>
      )}
      {close &&
        (icon ? (
          <button
            type="button"
            className="icon-btn"
            aria-label={closeLabel}
            title={closeLabel}
            onClick={close}
          >
            {icon === "columns" ? <IconColumns size={15} /> : <IconClose size={15} />}
          </button>
        ) : (
          <button type="button" className="btn btn-sm" onClick={close}>
            {closeLabel}
            {closeKeys && (
              <span className="hidden desk:inline-flex">
                <Keys keys={closeKeys} />
              </span>
            )}
          </button>
        ))}
    </header>
  );
}

/** What the agent did, in a line, for when the conversation is out of sight. */
export function useAgentSummary(): { line: string; changed: string[] } | null {
  const { exchanges } = useConversation();
  const pending = usePendingChanges().data ?? [];
  if (!exchanges.length) return null;
  const last = exchanges[exchanges.length - 1];
  const changed = exchanges.flatMap((x) =>
    x.applied.flatMap((a) => a.tasks.map((t) => String(t.id))),
  );
  const waiting = exchanges
    .flatMap((x) => x.pendingIds)
    .filter((id) => pending.find((p) => p.id === id)?.status === "pending").length;
  const parts = [
    last.streaming ? "Working…" : null,
    changed.length ? `Changed ${changed.length} item${changed.length > 1 ? "s" : ""}` : null,
    waiting ? `${waiting} waiting for you` : null,
  ].filter(Boolean);
  return { line: parts.join(" · ") || "Replied", changed };
}

/** Rows the agent changed in this conversation carry its mark at the end of the row. */
export function AgentMarks() {
  const summary = useAgentSummary();
  if (!summary?.changed.length) return null;
  const rows = summary.changed
    .map((id) => `[data-task-id="${id}"] > [role="button"]::after`)
    .join(",");
  return (
    <style>{`${rows}{content:"";flex:none;width:5px;height:14px;margin-left:2px;border-radius:1.5px;background:rgb(var(--accent))}`}</style>
  );
}

/** The conversation, closed: one line that says what happened and opens it. */
export function Stub({ onOpen }: { onOpen: () => void }) {
  const summary = useAgentSummary();
  if (!summary) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="pointer-events-auto flex h-9 max-w-full items-center gap-2 rounded-full bg-raise pl-3 pr-3.5 text-ui text-ink2 shadow-pop hover:text-ink"
    >
      <span className="caret text-[13px]" aria-hidden />
      <span className="truncate">{summary.line}</span>
      <span className="font-medium text-ink">Open</span>
    </button>
  );
}

/** Footer key hints, as the app's mode line draws them. */
export function Hints({ left, right }: { left: [string, string][]; right: [string, string][] }) {
  const hint = ([keys, label]: [string, string]) => (
    <span key={keys} className="flex items-center gap-1.5 whitespace-nowrap">
      <Keys keys={keys} />
      {label}
    </span>
  );
  return (
    <footer className="flex h-8 shrink-0 items-center gap-4 overflow-hidden border-t border-line bg-bg px-4 text-meta text-ink3">
      <span className="min-w-[56px] font-medium text-ink2">Slate</span>
      {left.map(hint)}
      <span className="flex-1" />
      {right.map(hint)}
    </footer>
  );
}

export const DEMO = (ids: { errand1: string; errand2: string; call: string }): Exchange => ({
  key: "demo",
  owner: {
    content: "Tidy up today: label the errands and flag what can't slip.",
    images: [],
    imageCount: 0,
  },
  tools: [
    { name: "get_overview", status: "done" },
    { name: "save_tasks", status: "done" },
  ],
  text: "Done. I labeled the two overdue errands and marked the dentist call High, since the office closes at noon. I also drafted deleting the canceled cabinet-handles task. That one waits for you.",
  pendingIds: ["00000000-0000-4000-8007-000000000003"],
  applied: [
    {
      tool: "save_tasks",
      summary: "Changed 3 items",
      tasks: [
        { id: ids.errand1, key: "SLT-2", title: "Return library books" },
        { id: ids.errand2, key: "SLT-13", title: "Buy paint and rollers" },
        { id: ids.call, key: "SLT-1", title: "Call the dentist to reschedule" },
      ],
    },
  ],
  streaming: false,
});
