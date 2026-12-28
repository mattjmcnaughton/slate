import { useQueryClient } from "@tanstack/react-query";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { useIsPhone, useMedia } from "../hooks/useMedia";
import { formatLong } from "../lib/dates";
import type { Binding } from "../lib/keys";
import { useGo, usePath, usePrefetch } from "../lib/nav";
import { watchOutbox } from "../lib/outbox";
import { usePushResync } from "../lib/push";
import {
  useAgenda,
  useAgentSettings,
  useAreas,
  useMe,
  useNeedsKey,
  usePendingChanges,
  useProjects,
  useSettings,
} from "../lib/queries";
import {
  AGENT_WIDTH_DEFAULT,
  AGENT_WIDTH_MIN,
  clampAgentWidth,
  showAgent,
  useDesk,
} from "../stores/desk";
import { useTheme } from "../stores/theme";
import { anyLayerOpen, useUI } from "../stores/ui";
import { CalendarPanel } from "./Calendar";
import { Composer, composer } from "./Composer";
import { Conversation, ConversationList, useConversation } from "./Conversation";
import { MenuHost } from "./Menus";
import { ConfirmDialog, Keys, ShortcutSheet, Toasts } from "./Overlays";
import { Palette } from "./Palette";
import {
  AllPanel,
  InboxPanel,
  ProjectPanel,
  ProjectsPanel,
  TodayPanel,
  TriagePanel,
  UpcomingPanel,
  useInbox,
  useTriage,
} from "./Panels";
import { PlanCard, useProposalActions } from "./Proposals";
import { QuickAddModal } from "./QuickAdd";
import { ReviewPanel, queueOrder, reviewOrder } from "./Review";
import { SetupSteps, useFirstRun } from "./Setup";
import { ModeLine, useGlobalKeys } from "./Shell";
import { TaskDetail } from "./TaskDetail";
import {
  Dot,
  IconAll,
  IconBack,
  IconCalendar,
  IconClose,
  IconColumns,
  IconExpand,
  IconHistory,
  IconInbox,
  IconMoon,
  IconPlus,
  IconProjects,
  IconReview,
  IconSearch,
  IconSettings,
  IconShrink,
  IconSun,
  IconToday,
  IconTriage,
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
    case "triage":
    case "notes": // Notes became captures in Triage; old links land there.
      return { title: "Triage", node: <TriagePanel /> };
    case "review":
    case "pending":
      return { title: "Review", node: <ReviewPanel /> };
    default:
      return null;
  }
}

/** Whether the workspace is on a view. Today is also where "/" and unknown paths land. */
function isAt(path: string, to: string): boolean {
  if (path === to || path.startsWith(`${to}/`)) return true;
  return to === "/today" && panelOf(path) === null && !path.startsWith("/settings");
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
  const active = isAt(path, to);
  return (
    <button
      type="button"
      {...prefetch}
      onClick={() => go(to)}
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

/**
 * The open projects the rail and the phone's More sheet list, by area in the owner's order,
 * and whether to show them under their areas or as one list (a setting in General).
 */
function useSidebarProjects() {
  const areas = useAreas().data ?? [];
  const projects = useProjects().data ?? [];
  const byArea = useSettings().data?.projects_by_area !== false;
  const live = projects.filter((p) => p.status !== "done" && p.status !== "canceled");
  const groups = [...areas, null]
    .map((area) => ({ area, projects: live.filter((p) => p.area_id === (area?.id ?? null)) }))
    .filter((g) => g.projects.length);
  return { byArea, groups };
}

function Rail({ inert }: { inert: boolean }) {
  const sidebar = useSidebarProjects();
  const inbox = useInbox();
  const triage = useTriage();
  const waiting = useWaiting();
  const todayCount = useTodayCount();
  const theme = useTheme();
  const go = useGo();

  return (
    <nav
      aria-label="Main"
      inert={inert}
      className="flex w-nav shrink-0 flex-col border-r border-line bg-bg"
    >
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
        <div>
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
          <RailItem
            to="/triage"
            icon={<IconTriage />}
            label="Triage"
            count={triage?.length}
            keys="g n"
          />
          <RailItem to="/all" icon={<IconAll />} label="All items" keys="g a" />
          <RailItem
            to="/review"
            icon={<IconReview />}
            label="Review"
            count={waiting}
            badge
            keys="g r"
          />
        </div>

        <div className="mt-5">
          <button
            type="button"
            onClick={() => go("/projects")}
            className="mb-1 flex w-full items-center gap-1.5 px-2.5 text-meta font-medium text-ink3 hover:text-ink"
            title="Projects (G P)"
          >
            Projects
          </button>
          {sidebar.byArea
            ? sidebar.groups.map(({ area, projects }) => (
                <div key={area?.id ?? "none"} className="mb-1.5">
                  <div className="flex h-7 items-center gap-2.5 px-2.5 text-ui text-ink">
                    <span className="flex w-4 justify-center">
                      <Dot color={area?.color ?? "rgb(var(--ink3))"} />
                    </span>
                    <span className="truncate">{area?.name ?? "No area"}</span>
                  </div>
                  {projects.map((p) => (
                    <RailItem
                      key={p.id}
                      to={`/projects/${p.id}`}
                      label={p.name}
                      count={p.open_count}
                      indent
                    />
                  ))}
                </div>
              ))
            : sidebar.groups.flatMap(({ area, projects }) =>
                projects.map((p) => (
                  <RailItem
                    key={p.id}
                    to={`/projects/${p.id}`}
                    icon={<Dot color={p.color ?? area?.color ?? "rgb(var(--ink3))"} />}
                    label={p.name}
                    count={p.open_count}
                  />
                )),
              )}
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

/** Nothing said yet: the date, where things stand in one sentence, and a few ways to start. */
function Welcome({
  agentOn,
  needsKey,
  large,
}: { agentOn: boolean; needsKey: boolean; large?: boolean }) {
  const agenda = useAgenda().data;
  const waiting = useWaiting();
  const go = useGo();
  const settingUp = !useDesk((s) => s.setupHidden);
  const firstRun = useFirstRun() && settingUp;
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
      <div className="mx-auto mt-auto w-full max-w-[680px] px-5 pb-5 pt-4">
        <h2 className={`min-h-[28px] ${large ? "headline" : "font-serif text-heading text-ink"}`}>
          {firstRun ? "Welcome to Slate" : agenda ? formatLong(agenda.today) : ""}
        </h2>
        <p className="mt-2 min-h-[52px] max-w-[54ch] font-serif text-prose text-ink2">
          {firstRun ? (
            // A new account has nothing to count yet, so say how the screen works instead.
            <>
              Your items live in the lists, and I am Slate, working beside them. Type below to add
              your first item. The steps underneath set up the rest, and each one can wait.
            </>
          ) : agenda ? (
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
        {!firstRun && <PlanCard today={agenda?.today} />}
        {settingUp ? (
          <SetupSteps />
        ) : needsKey ? (
          <KeyPrompt />
        ) : agentOn ? (
          <ul className="mt-3">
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
          <p className="mt-3 text-ui text-ink3">
            The agent is off, so what you type is added as written.{" "}
            {link("/settings/agents", "Turn it on")}
          </p>
        )}
      </div>
    </div>
  );
}

/** The agent is on but has no key: say so once, and where to add it. Add still files items. */
export function KeyPrompt({ docked }: { docked?: boolean }) {
  const go = useGo();
  return (
    <p
      className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-ui text-ink2 ${
        docked ? "mb-2 px-1" : "mt-3"
      }`}
    >
      <span>Add your AI key to ask Slate. Until then, what you type is added as written.</span>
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

/** How the agent sits: a column beside the list, over it on a narrow window, the whole
 * window, or a phone's sheet. */
type AgentForm = "docked" | "over" | "full" | "sheet";

/** What the agent does with a change, in a word, linking to where that is set. */
function ModeLink() {
  const settings = useAgentSettings().data;
  const needsKey = useNeedsKey();
  const go = useGo();
  if (!settings) return null;
  const [label, does] = needsKey
    ? ["No AI key", "Add your AI key in Settings to ask Slate."]
    : settings.enabled === false
      ? ["Off", "The agent is off. Turn it on in Settings."]
      : settings.mode === "apply"
        ? [
            "Applies changes",
            "Slate applies changes at once, each with an Undo. Deletes still wait for you.",
          ]
        : ["Proposes changes", "Slate proposes changes and waits for you."];
  return (
    <button
      type="button"
      title={does}
      onClick={() => go("/settings/agents")}
      className="block text-left text-micro leading-[14px] text-ink3 hover:text-ink"
    >
      {label}
    </button>
  );
}

/** The agent's bar: its name and mode, then its conversations, a new one, and its size. */
function AgentHeader({ form, id }: { form: AgentForm; id: string | null }) {
  const list = useDesk((s) => s.agentList);
  const busy = useDesk((s) => (s.live ?? []).some((x) => x.streaming));
  const desk = useDesk.getState;
  const close = () =>
    form === "sheet" ? useDesk.setState({ agentSheet: false }) : showAgent(false);
  if (list && form !== "full") {
    return (
      <header className="flex h-bar shrink-0 items-center gap-1 border-b border-line pl-1.5 pr-2">
        <button
          type="button"
          onClick={() => desk().setAgentList(false)}
          className="flex h-11 items-center gap-1 rounded-md pl-1 pr-2 text-ui text-ink2 hover:bg-hover hover:text-ink desk:h-7"
        >
          <IconBack size={15} />
          Back
        </button>
        <h2 className="min-w-0 flex-1 truncate pl-1 text-title font-semibold tracking-[-0.01em]">
          Conversations
        </h2>
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          onClick={() => desk().openConversation(null)}
        >
          <IconPlus size={13} />
          New
        </button>
      </header>
    );
  }
  return (
    <header className="flex h-bar shrink-0 items-center gap-0.5 border-b border-line pl-4 pr-1.5 desk:pr-2">
      <span className="caret mr-2 text-[15px]" aria-hidden />
      <div className="min-w-0 flex-1">
        <h2 className="text-body font-semibold leading-5 tracking-[-0.01em] text-ink">Slate</h2>
        <ModeLink />
      </div>
      {form !== "full" && (
        <button
          type="button"
          className="icon-btn"
          aria-label="Conversations"
          title="Earlier conversations"
          onClick={() => desk().setAgentList(true)}
        >
          <IconHistory size={15} />
        </button>
      )}
      <button
        type="button"
        className="icon-btn"
        aria-label="New conversation"
        title="New conversation"
        disabled={busy || id === null}
        onClick={() => {
          desk().openConversation(null);
          composer.focus();
        }}
      >
        <IconPlus size={15} />
      </button>
      {form !== "sheet" && (
        <button
          type="button"
          className="icon-btn"
          aria-label="Full screen"
          aria-pressed={form === "full"}
          title={form === "full" ? "Back to the side" : "Fill the window"}
          onClick={() => desk().setAgentFull(form !== "full")}
        >
          {form === "full" ? <IconShrink size={15} /> : <IconExpand size={15} />}
        </button>
      )}
      <button
        type="button"
        className="icon-btn"
        aria-label={form === "sheet" ? "Close" : "Hide Slate"}
        title={form === "sheet" ? "Close" : "Hide Slate (Ctrl J)"}
        onClick={close}
      >
        {form === "sheet" || form === "full" ? <IconClose size={15} /> : <IconColumns size={15} />}
      </button>
    </header>
  );
}

/** The column's left edge: drag it, or focus it and use the arrow keys. Double-click resets. */
function ResizeEdge() {
  const width = useDesk((s) => s.agentWidth);
  const set = useDesk((s) => s.setAgentWidth);
  const drag = useRef<{ x: number; width: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize Slate"
      aria-valuenow={width}
      aria-valuemin={AGENT_WIDTH_MIN}
      aria-valuemax={clampAgentWidth(Number.POSITIVE_INFINITY)}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      className="group absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none"
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, width };
      }}
      onPointerMove={(e) => {
        // The edge is on the column's left: moving left widens it.
        if (drag.current) set(drag.current.width + drag.current.x - e.clientX);
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onDoubleClick={() => set(AGENT_WIDTH_DEFAULT)}
      onKeyDown={(e) => {
        const next = {
          ArrowLeft: width + 16,
          ArrowRight: width - 16,
          Home: AGENT_WIDTH_MIN,
          End: Number.POSITIVE_INFINITY,
        }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        set(next);
      }}
    >
      <span className="absolute inset-y-0 left-[3px] w-0.5 bg-ink/0 group-hover:bg-ink/25 group-focus-visible:bg-ink/40 group-active:bg-ink/40" />
    </div>
  );
}

/**
 * The agent: Slate's conversation above its box. One column beside every list, which
 * Ctrl J shows and hides; dragged wider or narrower; the whole window with its
 * conversations beside it; or a sheet over the list on a phone.
 */
function Agent({ form }: { form: AgentForm }) {
  const { id, exchanges, loading } = useConversation();
  const settings = useAgentSettings().data;
  const needsKey = useNeedsKey();
  const width = useDesk((s) => s.agentWidth);
  const list = useDesk((s) => s.agentList) && form !== "full";
  // A narrower window narrows the column, so the list beside it keeps its room.
  useEffect(() => {
    const fit = () => useDesk.getState().setAgentWidth(useDesk.getState().agentWidth);
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  const talk = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <AgentHeader form={form} id={exchanges.length ? id : null} />
      {list ? (
        <ConversationList current={id} />
      ) : (
        <>
          {exchanges.length ? (
            <Conversation exchanges={exchanges} />
          ) : loading ? (
            <div className="flex-1" />
          ) : (
            <Welcome
              agentOn={settings?.enabled !== false}
              needsKey={needsKey}
              large={form === "full"}
            />
          )}
          <div
            className={`mx-auto w-full max-w-[680px] shrink-0 px-2.5 pb-2.5 desk:px-3 desk:pb-3 ${
              form === "full" ? "desk:px-6 desk:pb-5" : ""
            }`}
          >
            {needsKey && exchanges.length > 0 && <KeyPrompt docked />}
            <Composer autoFocus={form === "sheet"} />
          </div>
        </>
      )}
    </div>
  );
  if (form === "sheet") {
    return (
      <div className="absolute inset-0 z-30 flex flex-col justify-end bg-scrim">
        <button
          type="button"
          aria-label="Close"
          className="absolute inset-0 cursor-default"
          onClick={() => useDesk.setState({ agentSheet: false })}
        />
        <section
          aria-label="Slate"
          className="anim-sheet relative flex h-[calc(100%-44px)] flex-col overflow-hidden rounded-t-2xl bg-bg shadow-pop"
        >
          {talk}
        </section>
      </div>
    );
  }
  if (form === "full") {
    return (
      <section aria-label="Slate" className="absolute inset-0 z-30 flex bg-bg">
        <nav
          aria-label="Conversations"
          className="flex w-64 shrink-0 flex-col border-r border-line wide:w-72"
        >
          <div className="flex h-bar shrink-0 items-center border-b border-line pl-4 pr-2">
            <h2 className="flex-1 text-body font-semibold tracking-[-0.01em]">Conversations</h2>
          </div>
          <ConversationList current={id} side />
        </nav>
        {talk}
      </section>
    );
  }
  return (
    <section
      aria-label="Slate"
      style={form === "docked" ? { width } : undefined}
      className={`anim-pane flex shrink-0 flex-col border-l border-line bg-bg ${
        form === "docked"
          ? "relative"
          : "absolute inset-y-0 right-0 z-20 w-[min(420px,calc(100%-56px))] shadow-pop"
      }`}
    >
      {form === "docked" && <ResizeEdge />}
      {talk}
    </section>
  );
}

/** The agent column, closed: its mark stays at the edge, lit while it has something new. */
function AgentEdge() {
  const { exchanges } = useConversation();
  const busy = exchanges.some((x) => x.streaming);
  return (
    <aside
      aria-label="Slate"
      className="flex w-11 shrink-0 justify-center border-l border-line bg-bg"
    >
      <button
        type="button"
        onClick={() => {
          showAgent();
          window.setTimeout(() => composer.focus(), 0);
        }}
        aria-label="Show Slate"
        title="Ask Slate (Ctrl J)"
        className="mt-2 flex h-8 w-8 items-center justify-center rounded-md hover:bg-hover"
      >
        <span className={`caret text-[15px] ${busy ? "caret-live" : ""}`} />
      </button>
    </aside>
  );
}

/** Phone: the slate docked above the tabs on every list, and what the agent last did. */
function Dock() {
  const { exchanges } = useConversation();
  const live = useDesk((s) => s.live);
  const pending = usePendingChanges().data;
  const open = () => useDesk.setState({ agentSheet: true });
  const last = exchanges[exchanges.length - 1];
  const waiting = (live ?? [])
    .flatMap((x) => x.pendingIds)
    .filter((id) => pending?.find((p) => p.id === id)?.status === "pending").length;
  const changed = (live ?? [])
    .flatMap((x) => x.pendingIds)
    .map((id) => pending?.find((p) => p.id === id))
    .filter((p) => p?.auto_applied && p.status === "applied").length;
  const line = !live?.length
    ? null
    : [
        last?.streaming ? "Working…" : null,
        changed ? `Changed ${changed} item${changed > 1 ? "s" : ""}` : null,
        waiting ? `${waiting} waiting for you` : null,
      ]
        .filter(Boolean)
        .join(" · ") || "Replied";
  return (
    <div className="flex shrink-0 flex-col items-center gap-2 border-t border-line bg-panel px-2.5 pb-2 pt-2">
      {line && (
        <button
          type="button"
          onClick={open}
          className="flex h-9 max-w-full items-center gap-2 rounded-full bg-raise pl-3 pr-3.5 text-ui text-ink2 shadow-pop"
        >
          <span
            className={`caret text-[13px] ${last?.streaming ? "caret-live" : ""}`}
            aria-hidden
          />
          <span className="truncate">{line}</span>
          <span className="font-medium text-ink">Open</span>
        </button>
      )}
      <div className="w-full">
        <Composer variant="dock" onOpen={open} />
      </div>
    </div>
  );
}

/** The key hints along the bottom follow where you are; lists keep the app's own mode line. */
function Hints({ path }: { path: string }) {
  const selected = useUI((s) => s.selectedId !== null || s.checkedIds.length > 0);
  const agentOpen = useDesk((s) => s.agentOpen);
  if (path !== "/review" || selected) return <ModeLine />;
  const hints: [string, string][] = [
    ["j", "next"],
    ["k", "previous"],
    ["a", "apply"],
    ["x", "dismiss"],
  ];
  return (
    <footer className="flex h-8 shrink-0 items-center gap-4 overflow-hidden border-t border-line bg-bg px-4 text-meta text-ink3">
      <span className="min-w-[88px] font-medium text-ink2">Review</span>
      {hints.map(([keys, label]) => (
        <span key={keys} className="flex items-center gap-1.5 whitespace-nowrap">
          <Keys keys={keys} />
          {label}
        </span>
      ))}
      <span className="flex-1" />
      <span className="flex items-center gap-1.5 whitespace-nowrap">
        <Keys keys="mod+j" />
        {agentOpen ? "hide Slate" : "ask Slate"}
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
  const sidebar = useSidebarProjects();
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
        {item("/calendar", <IconCalendar size={18} />, "Calendar")}
        {item("/triage", <IconTriage size={18} />, "Triage")}
        {item("/all", <IconAll size={18} />, "All items")}
        {item("/projects", <IconProjects size={18} />, "Projects")}
        {sidebar.groups.map(({ area, projects }) => (
          <div key={area?.id ?? "none"}>
            {sidebar.byArea && (
              <div className="flex h-8 items-end gap-3 px-5 pb-1 text-meta font-medium text-ink3">
                {area?.name ?? "No area"}
              </div>
            )}
            {projects.map((p) =>
              item(
                `/projects/${p.id}`,
                <Dot color={p.color ?? area?.color ?? "rgb(var(--ink3))"} />,
                p.name,
              ),
            )}
          </div>
        ))}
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
  const tabs: { to: string; label: string; icon: React.ReactNode; count?: number }[] = [
    { to: "/today", label: "Today", icon: <IconToday size={20} /> },
    { to: "/upcoming", label: "Upcoming", icon: <IconUpcoming size={20} /> },
    { to: "/inbox", label: "Inbox", icon: <IconInbox size={20} /> },
    { to: "/review", label: "Review", icon: <IconReview size={20} />, count: waiting },
  ];
  const onTab = tabs.some((t) => isAt(path, t.to));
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
            active={!more && isAt(path, t.to)}
            onClick={() => {
              setMore(false);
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
          active={more || !onTab}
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
 * The app: you land on Today, every list is the main area, and Slate, the agent, is one
 * column beside it that Ctrl J shows and hides. On a phone each list is the whole
 * screen, with the slate docked above the tabs and the conversation a sheet over the list.
 */
export function Workspace() {
  const phone = useIsPhone();
  const roomy = useMedia("(min-width: 1180px)");
  const path = usePath();
  const me = useMe();
  usePushResync(me.data?.id);
  const qc = useQueryClient();
  const agentOpen = useDesk((s) => s.agentOpen);
  const agentFull = useDesk((s) => s.agentFull);
  const agentSheet = useDesk((s) => s.agentSheet);
  const detailId = useUI((s) => s.detailId);
  const { apply, dismiss } = useProposalActions();

  const shown = useRef(path);
  const state = useRef({ path, apply, dismiss });
  state.current = { path, apply, dismiss };
  useGlobalKeys(() => {
    const ui = useUI.getState();
    const desk = useDesk.getState();
    const { path, apply, dismiss } = state.current;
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
        keys: "r",
        when: free,
        run: () => {
          showAgent();
          window.setTimeout(() => composer.record(), 0);
        },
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
    ];
    return bindings;
  });

  // Send what was added while the server could not be reached, now and whenever it may
  // be back. Once someone is known to be signed in: the lines are theirs.
  const signedIn = Boolean(me.data);
  useEffect(() => (signedIn ? watchOutbox(qc) : undefined), [signedIn, qc]);

  // An item's detail belongs to the view it was opened from, and a phone's sheet to its list.
  useEffect(() => {
    useUI.getState().closeDetail();
    useUI.getState().clearChecked();
    useUI.getState().select(null);
    if (shown.current !== path) useDesk.setState({ agentSheet: false });
    shown.current = path;
  }, [path]);

  // Opening an item the agent changed is seeing the change: its mark goes.
  useEffect(() => {
    if (detailId !== null) useDesk.getState().untouch(detailId);
  }, [detailId]);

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
  // You always land on Today: it stands in for "/" and for any path that names no view.
  const panel = panelOf(path) ?? { title: "Today", node: <TodayPanel /> };
  const form: AgentForm | null =
    phone || settings || !agentOpen ? null : agentFull ? "full" : roomy ? "docked" : "over";
  // Beside the docked agent an item opens over its list; otherwise beside it.
  const detailInside = form === "docked";

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-bg pt-[env(safe-area-inset-top)] desk:flex-row">
      {/* Full window, Slate covers the lists: they keep their place but take no focus. */}
      {!phone && <Rail inert={form === "full"} />}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col" inert={form === "full"}>
        <div className="relative flex min-h-0 flex-1">
          {settings ? (
            <Suspense fallback={<div className="flex-1 bg-panel" />}>
              <SettingsScreen path={path} />
            </Suspense>
          ) : (
            <>
              <section
                aria-label={panel.title}
                className="relative flex min-w-0 flex-1 flex-col bg-panel"
              >
                {panel.node}
                {detailId !== null && detailInside && (
                  <TaskDetail id={detailId} phone={false} backTo={panel.title} />
                )}
              </section>
              {detailId !== null && !phone && !detailInside && (
                <TaskDetail id={detailId} phone={false} />
              )}
              {form && form !== "full" && <Agent form={form} />}
              {!phone && !form && <AgentEdge />}
            </>
          )}
        </div>
        {phone && !settings && !agentSheet && <Dock />}
        {phone && agentSheet && <Agent form="sheet" />}
        {!phone && <Hints path={path} />}
      </div>
      {form === "full" && <Agent form="full" />}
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
