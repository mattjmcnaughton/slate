import { useQueryClient } from "@tanstack/react-query";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { useIsPhone } from "../hooks/useMedia";
import { api } from "../lib/api";
import { formatLong } from "../lib/dates";
import type { Binding } from "../lib/keys";
import { useGo, usePath, usePrefetch } from "../lib/nav";
import { usePushResync } from "../lib/push";
import {
  useAgenda,
  useAgentSettings,
  useAreas,
  useItemTypes,
  useMe,
  useNeedsKey,
  usePendingChanges,
  useProjects,
} from "../lib/queries";
import { useDesk } from "../stores/desk";
import { useTheme } from "../stores/theme";
import { anyLayerOpen, useUI } from "../stores/ui";
import { CalendarPanel } from "./Calendar";
import { Composer, composer } from "./Composer";
import { Conversation, useConversation } from "./Conversation";
import { TypeGlyph, isBuiltin, plural, typeIcon } from "./ItemType";
import { MenuHost } from "./Menus";
import { ConfirmDialog, Keys, ShortcutSheet, Toasts } from "./Overlays";
import { Palette } from "./Palette";
import {
  AllPanel,
  InboxPanel,
  NotePanel,
  NotesPanel,
  ProjectPanel,
  ProjectsPanel,
  TodayPanel,
  TypePanel,
  UpcomingPanel,
  useInbox,
} from "./Panels";
import { useProposalActions } from "./Proposals";
import { QuickAddModal } from "./QuickAdd";
import { ReviewPanel, queueOrder, reviewOrder } from "./Review";
import { SetupSteps } from "./Setup";
import { ModeLine, useGlobalKeys } from "./Shell";
import { TaskDetail } from "./TaskDetail";
import {
  Dot,
  IconAll,
  IconCalendar,
  IconColumns,
  IconInbox,
  IconMoon,
  IconNote,
  IconProjects,
  IconReview,
  IconSearch,
  IconSettings,
  IconSun,
  IconToday,
  IconUpcoming,
  Mark,
} from "./icons";

// Settings is full screen and rarely open: its own chunk.
const SettingsScreen = lazy(() => import("./Settings"));

/** The side panel a path opens, and what an item's detail calls it on the way back. */
export function panelOf(path: string): { title: string; node: React.ReactNode } | null {
  const [, head, id] = path.split("/");
  switch (head) {
    case "today":
      return { title: "Today", node: <TodayPanel /> };
    case "upcoming":
      return { title: "Upcoming", node: <UpcomingPanel /> };
    case "calendar":
      return { title: "Calendar", node: <CalendarPanel /> };
    case "inbox":
      return { title: "Inbox", node: <InboxPanel /> };
    case "all":
      return { title: "All items", node: <AllPanel /> };
    case "projects":
      return id
        ? { title: "Project", node: <ProjectPanel id={id} /> }
        : { title: "Projects", node: <ProjectsPanel /> };
    case "areas":
      return { title: "Projects", node: <ProjectsPanel /> };
    case "types":
      return id
        ? { title: "List", node: <TypePanel key={id} typeKey={decodeURIComponent(id)} /> }
        : null;
    case "notes":
      return id
        ? { title: "Note", node: <NotePanel key={id} id={id} /> }
        : { title: "Notes", node: <NotesPanel /> };
    case "review":
    case "pending":
      return { title: "Review", node: <ReviewPanel /> };
    default:
      return null;
  }
}

/** Everything waiting for an answer: background proposals and drafts from Slate or MCP. */
function useWaiting(): number {
  const all = usePendingChanges().data;
  return (all ?? []).filter((p) => p.status === "pending").length;
}

function RailItem({
  to,
  icon,
  label,
  count,
  badge,
  keys,
  indent,
}: {
  to: string;
  icon?: React.ReactNode;
  label: string;
  count?: number;
  /** Draw the count as the agent's marigold badge: something is waiting for you. */
  badge?: boolean;
  keys?: string;
  indent?: boolean;
}) {
  const path = usePath();
  const go = useGo();
  const prefetch = usePrefetch(to);
  const active = to === "/" ? path === "/" : path === to || path.startsWith(`${to}/`);
  return (
    <button
      type="button"
      {...prefetch}
      onClick={() => {
        if (to === "/") useDesk.getState().setByHand(false);
        go(to);
      }}
      aria-current={active ? "page" : undefined}
      title={keys ? `${label} (${keys.toUpperCase()})` : label}
      className={`flex h-8 w-full items-center gap-2.5 rounded-md text-left text-ui ${
        indent ? "pl-[30px] pr-2.5" : "px-2.5"
      } ${active ? "bg-select font-medium text-ink" : "text-ink2 hover:bg-hover hover:text-ink"}`}
    >
      {icon && (
        <span className={`flex w-4 justify-center ${active ? "text-ink" : "text-ink3"}`}>
          {icon}
        </span>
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

function useTodayCount(): number | undefined {
  const agenda = useAgenda().data;
  return agenda
    ? agenda.overdue.length +
        (agenda.days
          .find((d) => d.date === agenda.today)
          ?.tasks.filter((t) => t.status !== "done" && t.status !== "canceled").length ?? 0)
    : undefined;
}

function Rail() {
  const areas = useAreas().data ?? [];
  const projects = useProjects().data ?? [];
  const inbox = useInbox();
  const types = useItemTypes().data ?? [];
  const waiting = useWaiting();
  const todayCount = useTodayCount();
  const theme = useTheme();
  const go = useGo();
  const live = projects.filter((p) => p.status !== "done" && p.status !== "canceled");
  const custom = types.filter((t) => !isBuiltin(t));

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
          title="Command palette"
        >
          <IconSearch size={14} />
          <Keys keys="mod+k" />
        </button>
      </div>
      <div className="scroll-thin flex-1 overflow-y-auto px-2 pb-3">
        <RailItem
          to="/"
          icon={<span className="caret text-[13px]" />}
          label="Capture and ask"
          keys="g h"
        />
        <div className="mt-3">
          <RailItem to="/today" icon={<IconToday />} label="Today" count={todayCount} keys="g t" />
          <RailItem to="/upcoming" icon={<IconUpcoming />} label="Upcoming" keys="g u" />
          <RailItem to="/calendar" icon={<IconCalendar />} label="Calendar" keys="g c" />
          <RailItem
            to="/inbox"
            icon={<IconInbox />}
            label="Inbox"
            count={inbox?.length}
            keys="g i"
          />
          <RailItem to="/all" icon={<IconAll />} label="All items" keys="g a" />
          <RailItem to="/notes" icon={<IconNote />} label="Notes" keys="g n" />
          <RailItem
            to="/review"
            icon={<IconReview />}
            label="Review"
            count={waiting}
            badge
            keys="g r"
          />
        </div>

        {custom.length > 0 && (
          <div className="mt-5">
            <div className="mb-1 px-2.5 text-meta font-medium text-ink3">Types</div>
            {custom.map((t) => (
              <RailItem
                key={t.key}
                to={`/types/${t.key}`}
                icon={
                  <span style={{ color: t.color }}>
                    <TypeGlyph icon={typeIcon(t)} size={16} />
                  </span>
                }
                label={plural(t)}
              />
            ))}
          </div>
        )}

        <div className="mt-5">
          <button
            type="button"
            onClick={() => go("/projects")}
            className="mb-1 flex w-full items-center gap-1.5 px-2.5 text-meta font-medium text-ink3 hover:text-ink"
            title="Projects (G P)"
          >
            Projects
          </button>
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
                  <RailItem
                    key={p.id}
                    to={`/projects/${p.id}`}
                    label={p.name}
                    count={p.open_count}
                    indent
                  />
                ))}
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex items-center gap-1 border-t border-line px-2 py-2">
        <div className="flex-1">
          <RailItem to="/settings" icon={<IconSettings size={15} />} label="Settings" />
        </div>
        <button
          type="button"
          onClick={theme.toggle}
          aria-label={theme.theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          className="icon-btn h-8 w-8"
        >
          {theme.theme === "dark" ? <IconSun size={15} /> : <IconMoon size={15} />}
        </button>
      </div>
    </nav>
  );
}

const SUGGESTIONS = [
  "What should I push to the weekend?",
  "Triage my Inbox by my rules",
  "Turn this screenshot into tasks",
];

/** A fresh day: the date, where things stand in one sentence, and a few ways to start. */
function Welcome({ agentOn, needsKey }: { agentOn: boolean; needsKey: boolean }) {
  const agenda = useAgenda().data;
  const waiting = useWaiting();
  const go = useGo();
  const settingUp = !useDesk((s) => s.setupHidden);
  const todo =
    agenda?.days
      .find((d) => d.date === agenda.today)
      ?.tasks.filter((t) => t.status !== "done" && t.status !== "canceled").length ?? 0;
  const link = (to: string, text: string) => (
    <button
      type="button"
      onClick={() => go(to)}
      className="underline decoration-ink/25 underline-offset-[3px] hover:decoration-ink"
    >
      {text}
    </button>
  );
  return (
    <div className="scroll-thin flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto mt-auto w-full max-w-[680px] px-5 pb-6 pt-4 desk:px-6 desk:pb-9">
        <h1 className="headline min-h-[40px]">{agenda ? formatLong(agenda.today) : ""}</h1>
        <p className="mt-3 min-h-[52px] max-w-[54ch] font-serif text-prose text-ink2">
          {agenda ? (
            <>
              {link("/today", `${todo} to do today`)}
              {agenda.overdue.length > 0 && <>, and {agenda.overdue.length} overdue</>}.{" "}
              {waiting > 0 ? (
                <>Your agents have {link("/review", `${waiting} changes`)} waiting for you.</>
              ) : (
                "Nothing is waiting for your review."
              )}
            </>
          ) : (
            <span className="skel block h-4 w-full max-w-80" />
          )}
        </p>
        {settingUp ? (
          <SetupSteps />
        ) : needsKey ? (
          <KeyPrompt />
        ) : agentOn ? (
          <ul className="mt-4">
            {SUGGESTIONS.map((s) => (
              <li key={s}>
                <button
                  type="button"
                  onClick={() => composer.fill(s)}
                  className="-mx-2 flex min-h-[44px] items-center rounded-md px-2 text-left text-ui text-ink2 hover:bg-hover hover:text-ink desk:min-h-[32px]"
                >
                  {s}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-4 text-ui text-ink3">
            The agent is off, so what you type is filed as written.{" "}
            {link("/settings/agents", "Turn it on")}
          </p>
        )}
      </div>
    </div>
  );
}

/** The agent is on but has no key: say so once, and where to add it. Typing still files items. */
export function KeyPrompt({ docked }: { docked?: boolean }) {
  const go = useGo();
  return (
    <p
      className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-ui text-ink2 ${
        docked ? "mb-2 px-1" : "mt-4"
      }`}
    >
      <span>
        <span className="caret mr-2" aria-hidden />
        Add your AI key to talk to the agent. Until then, what you type is filed as written.
      </span>
      <button
        type="button"
        onClick={() => go("/settings/agents")}
        className="-my-2 inline-flex min-h-[44px] items-center font-medium text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink desk:min-h-0"
      >
        Add a key in Settings
      </button>
    </p>
  );
}

/** The agent: the conversation above, the slate docked below. The slate never moves. */
function AgentColumn({ beside, phone }: { beside: boolean; phone: boolean }) {
  const { exchanges, loading } = useConversation();
  const settings = useAgentSettings().data;
  const needsKey = useNeedsKey();
  const qc = useQueryClient();
  const setByHand = useDesk((s) => s.setByHand);
  const busy = exchanges.some((x) => x.streaming);
  const clear = async () => {
    useDesk.getState().setLive(() => []);
    qc.setQueryData(["conversation"], []);
    try {
      await api.clearConversation();
    } catch {
      useUI.getState().toast({ tone: "error", message: "Could not clear the conversation" });
    }
  };
  return (
    <section aria-label="Slate" className="flex min-h-0 min-w-0 flex-1 flex-col desk:min-w-[380px]">
      <header
        className={`flex h-bar shrink-0 items-center justify-end gap-1 px-2.5 ${
          exchanges.length ? "border-b border-line" : ""
        }`}
      >
        {phone && (
          <span className="mr-auto flex items-center gap-2 pl-1.5">
            <Mark size={20} />
            <span className="text-body font-semibold">Slate</span>
          </span>
        )}
        {exchanges.length > 0 && (
          <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={clear}>
            New conversation
          </button>
        )}
        {beside && (
          <button
            type="button"
            className="icon-btn"
            aria-label="Hide the agent"
            title="Hide the agent and work by hand (Ctrl J)"
            onClick={() => setByHand(true)}
          >
            <IconColumns size={15} />
          </button>
        )}
      </header>
      {exchanges.length ? (
        <Conversation exchanges={exchanges} />
      ) : loading ? (
        <div className="flex-1" />
      ) : (
        <Welcome agentOn={settings?.enabled !== false} needsKey={needsKey} />
      )}
      <div className="mx-auto w-full max-w-[680px] shrink-0 px-3 pb-3 desk:px-6 desk:pb-5">
        {needsKey && exchanges.length > 0 && <KeyPrompt docked />}
        <Composer autoFocus={!beside && !phone} />
      </div>
    </section>
  );
}

/** The key hints along the bottom follow where you are; lists keep the app's own mode line. */
function Hints({ path }: { path: string }) {
  const selected = useUI((s) => s.selectedId !== null || s.checkedIds.length > 0);
  const byHand = useDesk((s) => s.byHand);
  const hints: [string, string][] | null =
    path === "/review" && !selected
      ? [
          ["j", "next"],
          ["k", "previous"],
          ["a", "apply"],
          ["x", "dismiss"],
        ]
      : path === "/" && !selected && !byHand
        ? [
            ["c", "write"],
            ["r", "record"],
            ["g t", "today"],
            ["g i", "inbox"],
            ["g r", "review"],
          ]
        : null;
  if (!hints) return <ModeLine />;
  return (
    <footer className="flex h-8 shrink-0 items-center gap-4 overflow-hidden border-t border-line bg-bg px-4 text-meta text-ink3">
      <span className="min-w-[88px] font-medium text-ink2">
        {path === "/review" ? "Review" : "Slate"}
      </span>
      {hints.map(([keys, label]) => (
        <span key={keys} className="flex items-center gap-1.5 whitespace-nowrap">
          <Keys keys={keys} />
          {label}
        </span>
      ))}
      <span className="flex-1" />
      <span className="flex items-center gap-1.5 whitespace-nowrap">
        <Keys keys="mod+j" />
        {byHand ? "show agent" : "by hand"}
      </span>
      <span className="flex items-center gap-1.5 whitespace-nowrap">
        <Keys keys="mod+k" />
        commands
      </span>
    </footer>
  );
}

/** Phone: every view the rail offers, as a sheet above the tab bar. */
function MoreSheet({ onClose }: { onClose: () => void }) {
  const go = useGo();
  const types = useItemTypes().data ?? [];
  const projects = useProjects().data ?? [];
  const theme = useTheme();
  const open = (to: string) => {
    onClose();
    go(to);
  };
  const item = (to: string, icon: React.ReactNode, label: string) => (
    <button
      key={to}
      type="button"
      onClick={() => open(to)}
      className="flex h-12 w-full items-center gap-3 px-5 text-left text-body text-ink active:bg-hover"
    >
      <span className="flex w-5 justify-center text-ink3">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
  return (
    <div className="fixed inset-0 z-40 flex flex-col justify-end bg-scrim">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 cursor-default"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-label="More"
        className="anim-sheet scroll-thin relative max-h-[80dvh] overflow-y-auto rounded-t-2xl bg-panel pb-[calc(64px+env(safe-area-inset-bottom))] pt-2"
      >
        <div className="mx-auto mb-1 h-1 w-9 rounded-full bg-line2" />
        {item("/upcoming", <IconUpcoming size={18} />, "Upcoming")}
        {item("/calendar", <IconCalendar size={18} />, "Calendar")}
        {item("/all", <IconAll size={18} />, "All items")}
        {item("/notes", <IconNote size={18} />, "Notes")}
        {item("/projects", <IconProjects size={18} />, "Projects")}
        {types
          .filter((t) => !isBuiltin(t))
          .map((t) =>
            item(
              `/types/${t.key}`,
              <span style={{ color: t.color }}>
                <TypeGlyph icon={typeIcon(t)} size={18} />
              </span>,
              plural(t),
            ),
          )}
        {projects
          .filter((p) => p.status === "active")
          .slice(0, 6)
          .map((p) =>
            item(`/projects/${p.id}`, <Dot color={p.color ?? "rgb(var(--ink3))"} />, p.name),
          )}
        <div className="my-1 border-t border-line" />
        {item("/settings", <IconSettings size={18} />, "Settings")}
        <button
          type="button"
          onClick={() => useUI.getState().setPalette("search")}
          className="flex h-12 w-full items-center gap-3 px-5 text-left text-body text-ink active:bg-hover"
        >
          <span className="flex w-5 justify-center text-ink3">
            <IconSearch size={18} />
          </span>
          Search
        </button>
        <button
          type="button"
          onClick={theme.toggle}
          className="flex h-12 w-full items-center gap-3 px-5 text-left text-body text-ink active:bg-hover"
        >
          <span className="flex w-5 justify-center text-ink3">
            {theme.theme === "dark" ? <IconSun size={18} /> : <IconMoon size={18} />}
          </span>
          {theme.theme === "dark" ? "Stone theme" : "Slate theme"}
        </button>
      </div>
    </div>
  );
}

function TabBar() {
  const path = usePath();
  const go = useGo();
  const waiting = useWaiting();
  const [more, setMore] = useState(false);
  const tabs = [
    { to: "/", label: "Ask", icon: <span className="caret text-[18px]" /> },
    { to: "/today", label: "Today", icon: <IconToday size={20} /> },
    { to: "/inbox", label: "Inbox", icon: <IconInbox size={20} /> },
    { to: "/review", label: "Review", icon: <IconReview size={20} />, count: waiting },
  ];
  const onTab = tabs.some((t) => (t.to === "/" ? path === "/" : path.startsWith(t.to)));
  return (
    <>
      {more && <MoreSheet onClose={() => setMore(false)} />}
      <nav
        aria-label="Main"
        className="relative z-50 flex shrink-0 border-t border-line bg-panel pb-[env(safe-area-inset-bottom)]"
      >
        {tabs.map((t) => (
          <TabButton
            key={t.to}
            to={t.to}
            label={t.label}
            icon={t.icon}
            count={t.count}
            active={!more && (t.to === "/" ? path === "/" : path.startsWith(t.to))}
            onClick={() => {
              setMore(false);
              if (t.to === "/") useDesk.getState().setByHand(false);
              go(t.to);
            }}
          />
        ))}
        <TabButton
          to=""
          label="More"
          icon={
            <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
              <circle cx="4.5" cy="10" r="1.6" />
              <circle cx="10" cy="10" r="1.6" />
              <circle cx="15.5" cy="10" r="1.6" />
            </svg>
          }
          active={more || (!onTab && path !== "/")}
          onClick={() => setMore(!more)}
        />
      </nav>
    </>
  );
}

function TabButton({
  to,
  label,
  icon,
  count,
  active,
  onClick,
}: {
  to: string;
  label: string;
  icon: React.ReactNode;
  count?: number;
  active: boolean;
  onClick: () => void;
}) {
  const prefetch = usePrefetch(to);
  return (
    <button
      type="button"
      {...(to ? prefetch : {})}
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
}

/**
 * The app: the agent is home, and every list opens beside it as a side panel.
 * Ctrl J hides the agent, and the same panels become the whole app, worked by hand.
 * On a phone each view is the whole screen, with a tab bar along the bottom.
 */
export function Workspace() {
  const phone = useIsPhone();
  const path = usePath();
  const go = useGo();
  const me = useMe();
  usePushResync(me.data?.id);
  const qc = useQueryClient();
  const byHand = useDesk((s) => s.byHand);
  const detailId = useUI((s) => s.detailId);
  const { apply, dismiss } = useProposalActions();

  const state = useRef({ path, go, apply, dismiss });
  state.current = { path, go, apply, dismiss };
  useGlobalKeys(() => {
    const ui = useUI.getState();
    const desk = useDesk.getState();
    const { path, go, apply, dismiss } = state.current;
    const free = () => !anyLayerOpen();
    const reviewing = () =>
      free() && (path === "/review" || path === "/pending") && ui.detailId === null;
    const step = (delta: number) => () => {
      const n = reviewOrder(qc).length;
      desk.setReviewCursor(Math.max(0, Math.min(n - 1, desk.reviewCursor + delta)));
    };
    const focused = () => {
      const order = reviewOrder(qc);
      return order[Math.min(desk.reviewCursor, order.length - 1)];
    };
    const bindings: Binding[] = [
      {
        keys: "c",
        when: () => free() && path === "/" && !desk.byHand,
        run: () => composer.focus(),
      },
      {
        keys: "r",
        when: () => free() && path === "/" && !desk.byHand,
        run: () => composer.record(),
      },
      { keys: "j", when: reviewing, run: step(1) },
      { keys: "k", when: reviewing, run: step(-1) },
      { keys: "arrowdown", when: reviewing, run: step(1) },
      { keys: "arrowup", when: reviewing, run: step(-1) },
      {
        keys: "a",
        when: () => reviewing() && Boolean(focused()),
        run: () => apply(focused()),
      },
      {
        keys: "x",
        when: () => reviewing() && Boolean(focused()),
        run: () => dismiss(focused()),
      },
      {
        keys: "escape",
        when: () =>
          free() && ui.detailId === null && !ui.checkedIds.length && path !== "/" && !desk.byHand,
        run: () => go("/"),
      },
    ];
    return bindings;
  });

  // An item's detail belongs to the view it was opened from.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on each view change
  useEffect(() => {
    useUI.getState().closeDetail();
    useUI.getState().clearChecked();
    useUI.getState().select(null);
  }, [path]);

  // Keep the review cursor on a card that exists as cards are answered.
  const pending = usePendingChanges().data;
  useEffect(() => {
    const n = queueOrder(pending ?? [], []).length;
    const desk = useDesk.getState();
    if (desk.reviewCursor > Math.max(0, n - 1)) desk.setReviewCursor(Math.max(0, n - 1));
  }, [pending]);

  if (me.isLoading) return <div className="h-full bg-bg" />;
  if (me.isError) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-center text-body text-ink2">
        <div>
          <p>Slate could not reach the server.</p>
          <button type="button" className="btn mt-3" onClick={() => me.refetch()}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  const settings = path.startsWith("/settings");
  // By hand there is always a list open; Today stands in for home.
  const panel = panelOf(path) ?? (byHand && !settings ? panelOf("/today") : null);
  const showAgent = !settings && !(byHand && !phone) && !(phone && panel);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg pt-[env(safe-area-inset-top)] desk:flex-row">
      {!phone && <Rail />}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1">
          {settings ? (
            <Suspense fallback={<div className="flex-1 bg-panel" />}>
              <SettingsScreen path={path} />
            </Suspense>
          ) : (
            <>
              {showAgent && <AgentColumn beside={Boolean(panel)} phone={phone} />}
              {panel && (
                <section
                  key="panel"
                  aria-label={panel.title}
                  className={`relative flex min-w-0 flex-col bg-panel ${
                    showAgent
                      ? "anim-pane w-[min(560px,48%)] shrink-0 border-l border-line"
                      : "flex-1"
                  }`}
                >
                  {panel.node}
                  {detailId !== null && !phone && (
                    <TaskDetail id={detailId} phone={false} backTo={panel.title} />
                  )}
                </section>
              )}
              {!panel && detailId !== null && !phone && <TaskDetail id={detailId} phone={false} />}
            </>
          )}
        </div>
        {!phone && <Hints path={path} />}
      </div>
      {phone && detailId !== null && <TaskDetail id={detailId} phone />}
      {phone && <TabBar />}
      <QuickAddModal />
      <Palette />
      <MenuHost />
      <ShortcutSheet />
      <ConfirmDialog />
      <Toasts />
    </div>
  );
}
