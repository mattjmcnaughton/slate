import { useEffect, useRef } from "react";
import { TypeGlyph } from "../../components/ItemType";
import { MenuHost } from "../../components/Menus";
import { ConfirmDialog, Keys, ShortcutSheet, Toasts } from "../../components/Overlays";
import { Palette } from "../../components/Palette";
import { QuickAddModal } from "../../components/QuickAdd";
import { ModeLine, useGlobalKeys } from "../../components/Shell";
import { TaskDetail } from "../../components/TaskDetail";
import {
  Dot,
  IconAll,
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
} from "../../components/icons";
import { useIsPhone } from "../../hooks/useMedia";
import { formatLong } from "../../lib/dates";
import type { Binding } from "../../lib/keys";
import { useAgenda, useAreas, useMe, useProjects, useTasks } from "../../lib/queries";
import { useTheme } from "../../stores/theme";
import { anyLayerOpen, useUI } from "../../stores/ui";
import { Composer, composer } from "./Composer";
import { Conversation } from "./Conversation";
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
} from "./Panels";
import { useProposalActions } from "./Proposals";
import { ReviewPanel, reviewOrder } from "./Review";
import { SettingsScreen } from "./Settings";
import { useDesk, useQueue } from "./desk";
import { useGo, usePath } from "./nav";

/** The side panel a path opens, and what its back button is called from an item's detail. */
function panelOf(path: string): { title: string; node: React.ReactNode } | null {
  const [, head, id] = path.split("/");
  switch (head) {
    case "today":
      return { title: "Today", node: <TodayPanel /> };
    case "upcoming":
      return { title: "Upcoming", node: <UpcomingPanel /> };
    case "inbox":
      return { title: "Inbox", node: <InboxPanel /> };
    case "all":
      return { title: "All items", node: <AllPanel /> };
    case "projects":
      return id
        ? { title: "Project", node: <ProjectPanel id={id} /> }
        : { title: "Projects", node: <ProjectsPanel /> };
    case "types":
      return id ? { title: "List", node: <TypePanel id={id} /> } : null;
    case "notes":
      return id
        ? { title: "Note", node: <NotePanel key={id} id={id} /> }
        : { title: "Notes", node: <NotesPanel /> };
    case "review":
      return { title: "Review", node: <ReviewPanel /> };
    default:
      return null;
  }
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
  const active = to === "/" ? path === "/" : path === to || path.startsWith(`${to}/`);
  return (
    <button
      type="button"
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

function Rail() {
  const areas = useAreas().data ?? [];
  const projects = useProjects().data ?? [];
  const agenda = useAgenda().data;
  const inbox = useTasks({ inbox: true, top_level: true }).data;
  const types = useDesk((s) => s.types);
  const notes = useDesk((s) => s.notes);
  const queue = useQueue();
  const theme = useTheme();
  const go = useGo();
  const todayCount = agenda
    ? agenda.overdue.length +
      (agenda.days.find((d) => d.date === agenda.today)?.tasks.filter((t) => t.status !== "done")
        .length ?? 0)
    : undefined;
  const live = projects.filter((p) => p.status !== "done" && p.status !== "canceled");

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
          <RailItem
            to="/inbox"
            icon={<IconInbox />}
            label="Inbox"
            count={inbox?.length}
            keys="g i"
          />
          <RailItem to="/all" icon={<IconAll />} label="All items" keys="g a" />
          <RailItem to="/notes" icon={<IconNote />} label="Notes" count={notes.length} keys="g n" />
          <RailItem
            to="/review"
            icon={<IconReview />}
            label="Review"
            count={queue.length}
            badge
            keys="g r"
          />
        </div>

        {types.some((t) => !t.builtin) && (
          <div className="mt-5">
            <div className="mb-1 px-2.5 text-meta font-medium text-ink3">Types</div>
            {types
              .filter((t) => !t.builtin)
              .map((t) => (
                <RailItem
                  key={t.id}
                  to={`/types/${t.id}`}
                  icon={
                    <span style={{ color: `rgb(var(--${t.color}))` }}>
                      <TypeGlyph icon={t.icon} size={16} />
                    </span>
                  }
                  label={t.plural}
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
          {areas.map((area) => {
            const own = live.filter((p) => p.area_id === area.id);
            if (!own.length) return null;
            return (
              <div key={area.id} className="mb-1.5">
                <div className="flex h-7 items-center gap-2.5 px-2.5 text-ui text-ink">
                  <span className="flex w-4 justify-center">
                    <Dot color={area.color} />
                  </span>
                  <span className="truncate">{area.name}</span>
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
function Welcome() {
  const agenda = useAgenda().data;
  const queue = useQueue();
  const go = useGo();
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
    <div className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden">
      <div className="mx-auto w-full max-w-[680px] px-6 pb-9">
        <h1 className="headline min-h-[40px]">{agenda ? formatLong(agenda.today) : ""}</h1>
        <p className="mt-3 min-h-[52px] max-w-[54ch] font-serif text-prose text-ink2">
          {agenda ? (
            <>
              {link("/today", `${todo} to do today`)}
              {agenda.overdue.length > 0 && <>, and {agenda.overdue.length} overdue</>}.{" "}
              {queue.length > 0 ? (
                <>Your agents have {link("/review", `${queue.length} changes`)} waiting for you.</>
              ) : (
                "Nothing is waiting for your review."
              )}
            </>
          ) : (
            <span className="skel block h-4 w-80" />
          )}
        </p>
        <ul className="mt-5">
          {SUGGESTIONS.map((s) => (
            <li key={s}>
              <button
                type="button"
                onClick={() => composer.fill(s)}
                className="-mx-2 flex h-8 items-center rounded-md px-2 text-ui text-ink2 hover:bg-hover hover:text-ink"
              >
                {s}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** The agent: the conversation above, the slate docked below. The slate never moves. */
function AgentColumn({ beside }: { beside: boolean }) {
  const exchanges = useDesk((s) => s.exchanges);
  const clear = useDesk((s) => s.clearConversation);
  const setByHand = useDesk((s) => s.setByHand);
  return (
    <section aria-label="Slate" className="flex min-w-0 flex-1 flex-col desk:min-w-[380px]">
      <header
        className={`flex h-bar shrink-0 items-center justify-end gap-1 px-2.5 ${
          exchanges.length ? "border-b border-line" : ""
        }`}
      >
        {exchanges.length > 0 && (
          <button type="button" className="btn-ghost btn-sm" onClick={clear}>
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
      {exchanges.length ? <Conversation /> : <Welcome />}
      <div className="mx-auto w-full max-w-[680px] shrink-0 px-4 pb-4 desk:px-6 desk:pb-5">
        <Composer autoFocus={!beside} />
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

function TabBar() {
  const path = usePath();
  const go = useGo();
  const queue = useQueue();
  const tabs = [
    { to: "/", label: "Ask", icon: <span className="caret text-[18px]" /> },
    { to: "/today", label: "Today", icon: <IconToday size={20} /> },
    { to: "/inbox", label: "Inbox", icon: <IconInbox size={20} /> },
    { to: "/review", label: "Review", icon: <IconReview size={20} />, count: queue.length },
    { to: "/projects", label: "Projects", icon: <IconProjects size={20} /> },
  ];
  return (
    <nav
      aria-label="Main"
      className="flex shrink-0 border-t border-line bg-panel pb-[env(safe-area-inset-bottom)]"
    >
      {tabs.map((t) => {
        const active = t.to === "/" ? path === "/" : path.startsWith(t.to);
        return (
          <button
            key={t.to}
            type="button"
            onClick={() => go(t.to)}
            aria-current={active ? "page" : undefined}
            className={`relative flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-micro ${
              active ? "font-semibold text-ink" : "text-ink3"
            }`}
          >
            <span className="flex h-5 items-center">{t.icon}</span>
            {t.label}
            {t.count ? (
              <span className="absolute right-[calc(50%-20px)] top-1.5 rounded-full bg-accent px-1 text-[10px] font-semibold leading-[14px] text-on-accent">
                {t.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}

/**
 * The revamped app: the agent is home, and every list opens beside it as a side panel.
 * Ctrl J hides the agent, and the same panels become the whole app, worked by hand.
 */
export function Workspace() {
  const phone = useIsPhone();
  const path = usePath();
  const go = useGo();
  const me = useMe();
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
    const reviewing = () => free() && path === "/review" && ui.detailId === null;
    const step = (delta: number) => () => {
      const n = reviewOrder().length;
      desk.setReviewCursor(Math.max(0, Math.min(n - 1, desk.reviewCursor + delta)));
    };
    const focused = () => {
      const order = reviewOrder();
      return order[Math.min(desk.reviewCursor, order.length - 1)];
    };
    const bindings: Binding[] = [
      { keys: "mod+j", allowInInput: true, run: () => desk.setByHand(!desk.byHand) },
      { keys: "g h", when: free, run: () => go("/") },
      { keys: "g n", when: free, run: () => go("/notes") },
      { keys: "g r", when: free, run: () => go("/review") },
      {
        keys: "c",
        when: () => free() && !ui.inlineQuickAdd && !desk.byHand,
        run: () => composer.focus(),
      },
      { keys: "r", when: () => free() && !desk.byHand, run: () => composer.record() },
      { keys: "j", when: reviewing, run: step(1) },
      { keys: "k", when: reviewing, run: step(-1) },
      { keys: "arrowdown", when: reviewing, run: step(1) },
      { keys: "arrowup", when: reviewing, run: step(-1) },
      {
        keys: "a",
        when: () => reviewing() && Boolean(focused()),
        run: () => apply(focused(), true),
      },
      {
        keys: "x",
        when: () => reviewing() && Boolean(focused()),
        run: () => dismiss(focused(), true),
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
  const showAgent = !settings && !byHand && !(phone && (panel || detailId !== null));

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg desk:flex-row">
      {!phone && <Rail />}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1">
          {settings ? (
            <SettingsScreen path={path} />
          ) : (
            <>
              {showAgent && <AgentColumn beside={Boolean(panel)} />}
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
                  {detailId !== null && (
                    <TaskDetail id={detailId} phone={phone} backTo={panel.title} />
                  )}
                </section>
              )}
              {!panel && detailId !== null && <TaskDetail id={detailId} phone={phone} />}
            </>
          )}
        </div>
        {!phone && <Hints path={path} />}
      </div>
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
