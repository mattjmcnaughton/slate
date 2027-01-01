import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTaskActions } from "../lib/actions";
import { type Task, api } from "../lib/api";
import { keyLabels } from "../lib/keys";
import { useGo } from "../lib/nav";
import { forgetLists } from "../lib/persist";
import { disablePush } from "../lib/push";
import { isArchived, syncCalendarNow, useDebounced, useLookups, useToday } from "../lib/queries";
import { agentShowing, showAgent, useDesk } from "../stores/desk";
import { useTheme } from "../stores/theme";
import { type MenuKind, targetIds, useUI } from "../stores/ui";
import { composer } from "./Composer";
import { canEditTitle, toggleAgent } from "./Shell";
import { DueChip } from "./TaskMeta";
import {
  Dot,
  IconAll,
  IconAssign,
  IconBoard,
  IconCalendar,
  IconCheck,
  IconColumns,
  IconExport,
  IconMoon,
  IconPencil,
  IconPlus,
  IconProjects,
  IconReview,
  IconSearch,
  IconSettings,
  IconSignOut,
  IconSun,
  IconSync,
  IconTag,
  IconToday,
  IconTrash,
  IconTriage,
  IconUpcoming,
  PriorityIcon,
  StatusIcon,
} from "./icons";

interface Entry {
  id: string;
  group: string;
  label: string;
  icon: React.ReactNode;
  keys?: string;
  hint?: React.ReactNode;
  run: () => void;
}

/** The task key a query names, such as "SLT-37" for "SLT-37", "slt 37", "#37", or "37". */
export function taskKeyIn(query: string): string | null {
  const m = /^(?:slt[-\s]?|#)?(\d{1,9})$/i.exec(query.trim());
  return m ? `SLT-${Number(m[1])}` : null;
}

/** Subsequence match with a bonus for word starts; null when it does not match. */
function score(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 0;
  const idx = t.indexOf(q);
  if (idx >= 0) return idx === 0 || t[idx - 1] === " " ? 100 - idx : 50 - idx;
  let pos = 0;
  for (const ch of q) {
    pos = t.indexOf(ch, pos);
    if (pos === -1) return null;
    pos++;
  }
  return 10;
}

export async function signOut() {
  // Reminders carry item titles: stop them reaching this browser once signed out.
  // Signing back in as the same person turns them on again. Never hold sign-out up.
  await Promise.race([
    disablePush(false).catch(() => undefined),
    new Promise((done) => window.setTimeout(done, 1500)),
  ]);
  forgetLists(); // the lists kept on this device are this person's
  const form = document.createElement("form");
  form.method = "post";
  form.action = "/auth/signout";
  document.body.appendChild(form);
  form.submit();
}

export function Palette() {
  const mode = useUI((s) => s.palette);
  if (!mode) return null;
  return <PaletteDialog key={mode} mode={mode} />;
}

function PaletteDialog({ mode }: { mode: "commands" | "search" }) {
  const navigate = useGo();
  const lookups = useLookups();
  const today = useToday();
  const theme = useTheme();
  const queryClient = useQueryClient();
  const actions = useTaskActions();
  const page = useUI((s) => s.page);
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const close = () => useUI.getState().setPalette(null);
  const debounced = useDebounced(query.trim(), 120);
  const targets = targetIds();

  const search = useQuery({
    queryKey: ["search", debounced],
    queryFn: () =>
      api.tasks({ q: debounced, include_closed: true, sort: "updated", order: "desc", limit: 12 }),
    enabled: debounced.length > 0,
  });
  // A typed key opens that task wherever it is: done, canceled, or in an archived project.
  const typedKey = taskKeyIn(debounced);
  const byKey = useQuery({
    queryKey: ["search-key", typedKey],
    queryFn: () => api.task(typedKey as string),
    enabled: typedKey !== null,
    retry: false,
  });

  const go = (to: string) => () => navigate(to);
  const openMenu = (kind: MenuKind) => () => useUI.getState().openMenu({ kind, taskIds: targets });

  const commands: Entry[] = [];
  if (mode === "commands") {
    if (targets.length) {
      const n = targets.length === 1 ? "task" : `${targets.length} tasks`;
      commands.push(
        {
          id: "complete",
          group: "Selection",
          label: `Complete ${n}`,
          icon: <IconCheck size={14} />,
          keys: "e",
          run: () => actions.toggleComplete(targets),
        },
        ...(targets.length === 1 && canEditTitle(targets[0])
          ? [
              {
                id: "rename",
                group: "Selection",
                label: "Edit title…",
                icon: <IconPencil size={14} />,
                keys: "t",
                run: () => useUI.getState().setEditing(targets[0]),
              },
            ]
          : []),
        {
          id: "status",
          group: "Selection",
          label: "Change status…",
          icon: <StatusIcon status="in_progress" />,
          keys: "s",
          run: openMenu("status"),
        },
        {
          id: "priority",
          group: "Selection",
          label: "Set priority…",
          icon: <PriorityIcon priority={2} />,
          keys: "p",
          run: openMenu("priority"),
        },
        {
          id: "due",
          group: "Selection",
          label: "Set due date…",
          icon: <IconCalendar size={14} />,
          keys: "d",
          run: openMenu("due"),
        },
        {
          id: "labels",
          group: "Selection",
          label: "Edit labels…",
          icon: <IconTag size={14} />,
          keys: "l",
          run: openMenu("labels"),
        },
        {
          id: "assign",
          group: "Selection",
          label: "Assign to…",
          icon: <IconAssign size={14} />,
          keys: "a",
          run: openMenu("assignee"),
        },
        {
          id: "move",
          group: "Selection",
          label: "Move to project…",
          icon: <IconProjects size={14} />,
          run: openMenu("project"),
        },
        {
          id: "delete",
          group: "Selection",
          label: `Delete ${n}…`,
          icon: <IconTrash size={14} />,
          keys: "backspace",
          run: () => actions.remove(targets),
        },
      );
    }
    commands.push(
      {
        id: "new",
        group: "Commands",
        label: "Add a task",
        icon: <IconPlus size={14} />,
        keys: "c",
        run: () => useUI.getState().setQuickAdd(true),
      },
      {
        id: "today",
        group: "Go to",
        label: "Today",
        icon: <IconToday size={14} />,
        keys: "g t",
        run: go("/today"),
      },
      {
        id: "upcoming",
        group: "Go to",
        label: "Upcoming",
        icon: <IconUpcoming size={14} />,
        keys: "g u",
        run: go("/upcoming"),
      },
      {
        id: "calendar",
        group: "Go to",
        label: "Calendar",
        icon: <IconCalendar size={14} />,
        keys: "g c",
        run: go("/calendar"),
      },
      {
        id: "all",
        group: "Go to",
        label: "All items",
        icon: <IconAll size={14} />,
        keys: "g a",
        run: go("/all"),
      },
      {
        id: "projects",
        group: "Go to",
        label: "Projects",
        icon: <IconProjects size={14} />,
        keys: "g p",
        run: go("/projects"),
      },
      {
        id: "triage",
        group: "Go to",
        label: "Triage",
        icon: <IconTriage size={14} />,
        keys: "g n",
        run: go("/triage"),
      },
      {
        id: "review",
        group: "Go to",
        label: "Review queue",
        icon: <IconReview size={14} />,
        keys: "g r",
        run: go("/review"),
      },
      {
        id: "settings",
        group: "Go to",
        label: "Settings",
        icon: <IconSettings size={14} />,
        run: go("/settings"),
      },
      {
        id: "rules",
        group: "Go to",
        label: "Settings: How I work",
        icon: <IconSettings size={14} />,
        run: go("/settings/rules"),
      },
      {
        id: "agent",
        group: "Commands",
        label: agentShowing() ? "Hide Slate" : "Ask Slate",
        icon: <IconColumns size={14} />,
        keys: "mod+j",
        run: toggleAgent,
      },
      {
        id: "new-conversation",
        group: "Commands",
        label: "New conversation with Slate",
        icon: <span className="caret" />,
        run: () => {
          useDesk.getState().openConversation(null);
          showAgent();
          window.setTimeout(() => composer.focus(), 0);
        },
      },
      {
        id: "conversations",
        group: "Commands",
        label: "Earlier conversations with Slate",
        icon: <span className="caret" />,
        run: () => {
          showAgent();
          useDesk.getState().setAgentList(true);
        },
      },
    );
    if (page.editProject) {
      commands.push({
        id: "edit-project",
        group: "Commands",
        label: "Edit project",
        icon: <IconProjects size={14} />,
        keys: "shift+e",
        run: page.editProject,
      });
    }
    if (page.toggleView) {
      commands.push({
        id: "view",
        group: "Commands",
        label: "Switch list / board",
        icon: <IconBoard size={14} />,
        keys: "v",
        run: page.toggleView,
      });
    }
    commands.push(
      {
        id: "theme",
        group: "Commands",
        label: theme.theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
        icon: theme.theme === "dark" ? <IconSun size={14} /> : <IconMoon size={14} />,
        run: theme.toggle,
      },
      {
        id: "setup",
        group: "Commands",
        label: "Show the setup steps",
        icon: <StatusIcon status="todo" />,
        run: () => {
          useDesk.getState().setSetupHidden(false);
          useDesk.getState().openConversation(null);
          showAgent();
        },
      },
      {
        id: "sync-calendar",
        group: "Commands",
        label: "Sync calendar now",
        icon: <IconSync size={14} />,
        run: () =>
          syncCalendarNow(queryClient).then(
            (r) =>
              useUI.getState().toast({
                message: r.syncing
                  ? "Synced with the Slate calendar"
                  : "Turn on sync in Settings → Calendars first",
              }),
            (e: unknown) =>
              useUI.getState().toast({
                tone: "error",
                message: e instanceof Error ? e.message : "The calendar did not answer",
              }),
          ),
      },
      {
        id: "trash",
        group: "Commands",
        label: "Trash",
        icon: <IconTrash size={14} />,
        run: () => navigate("/settings/data"),
      },
      {
        id: "export",
        group: "Commands",
        label: "Export my data",
        icon: <IconExport size={14} />,
        run: () => window.location.assign("/api/export"),
      },
      {
        id: "keys",
        group: "Commands",
        label: "Keyboard shortcuts",
        icon: <span className="text-meta">?</span>,
        keys: "?",
        run: () => useUI.getState().setShortcuts(true),
      },
      {
        id: "signout",
        group: "Commands",
        label: "Sign out",
        icon: <IconSignOut size={14} />,
        run: signOut,
      },
    );
  }

  const projectEntries: Entry[] = [...lookups.projects.values()].map((p) => {
    const area = p.area_id ? lookups.areas.get(p.area_id) : undefined;
    return {
      id: `p${p.id}`,
      group: "Projects",
      label: p.name,
      icon: <Dot color={p.color ?? area?.color ?? "rgb(var(--ink3))"} />,
      hint: isArchived(p, lookups.areas)
        ? [area?.name, "archived"].filter(Boolean).join(" · ")
        : area?.name,
      run: () => navigate(`/projects/${p.id}`),
    };
  });

  const q = query.trim();
  const ranked = (list: Entry[]) =>
    list
      .map((e) => ({ e, s: score(q, `${e.label} ${typeof e.hint === "string" ? e.hint : ""}`) }))
      .filter((x) => x.s !== null)
      .sort((a, b) => (b.s ?? 0) - (a.s ?? 0))
      .map((x) => x.e);

  const taskEntry = (t: Task, group: string): Entry => {
    const project = t.project_id ? lookups.projects.get(t.project_id) : undefined;
    return {
      id: `t${t.id}`,
      group,
      label: t.title,
      icon: <StatusIcon status={t.status} />,
      hint: (
        <span className="flex items-center gap-2">
          {project && isArchived(project, lookups.areas) && <span>archived</span>}
          <DueChip task={t} today={today} />
          <span className="tabular-nums">{t.key}</span>
        </span>
      ),
      run: () => useUI.getState().openDetail(t.id),
    };
  };
  // Only while the query still names it: the answer for "37" is not shown for "37 bags".
  const keyed = q && byKey.data && typedKey === taskKeyIn(q) ? byKey.data : undefined;
  const keyEntries = keyed ? [taskEntry(keyed, "Go to task")] : [];
  const taskEntries: Entry[] =
    q && search.data
      ? search.data.filter((t) => t.id !== keyed?.id).map((t) => taskEntry(t, "Tasks"))
      : [];

  const entries = [
    ...keyEntries,
    ...(mode === "search"
      ? [...taskEntries, ...(q ? ranked(projectEntries).slice(0, 5) : [])]
      : q
        ? [...ranked(commands), ...ranked(projectEntries).slice(0, 5), ...taskEntries]
        : commands),
  ];

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the cursor when results change
  useEffect(() => setAt(0), [query, search.data, byKey.data]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  });

  const run = (e: Entry | undefined) => {
    if (!e) return;
    close();
    e.run();
  };

  // Enter on a typed key goes to that task even when its lookup has not answered yet.
  const enter = () => {
    const key = at === 0 ? taskKeyIn(q) : null;
    const state = key ? queryClient.getQueryState(["search-key", key]) : undefined;
    if (!key || keyed || state?.status === "error") return run(entries[at]);
    close();
    queryClient
      .fetchQuery({ queryKey: ["search-key", key], queryFn: () => api.task(key), retry: false })
      .then(
        (t) => useUI.getState().openDetail(t.id),
        () => useUI.getState().toast({ message: `No task ${key}` }),
      );
  };

  let lastGroup = "";
  return (
    <div className="fixed inset-0 z-50 flex justify-center bg-scrim px-3 pt-[12vh] desk:pt-[14vh]">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 cursor-default"
        onClick={close}
      />
      <div
        role="dialog"
        aria-label={mode === "search" ? "Search" : "Command palette"}
        className="popover anim-rise relative flex h-fit max-h-[64vh] w-full max-w-[620px] flex-col overflow-hidden"
      >
        <div className="flex items-center gap-2.5 border-b border-line px-4">
          <IconSearch className="text-ink3" />
          <input
            // biome-ignore lint/a11y/noAutofocus: the palette opens to type
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
                e.preventDefault();
                setAt((a) => Math.min(entries.length - 1, a + 1));
              } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
                e.preventDefault();
                setAt((a) => Math.max(0, a - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                enter();
              }
            }}
            placeholder={
              mode === "search" ? "Search tasks and projects" : "Type a command or search"
            }
            className="h-12 flex-1 text-body outline-none"
          />
          <kbd className="kbd">Esc</kbd>
        </div>
        <div
          ref={listRef}
          role="listbox"
          tabIndex={-1}
          className="scroll-thin overflow-y-auto py-1.5"
        >
          {entries.length === 0 && (
            <div className="px-4 py-6 text-center text-ui text-ink3">
              {q
                ? search.isFetching || byKey.isFetching
                  ? "Searching…"
                  : `Nothing matches “${q}”`
                : "Type a title, or a task's key such as SLT-12"}
            </div>
          )}
          {entries.map((e, i) => {
            const header = e.group !== lastGroup ? e.group : null;
            lastGroup = e.group;
            return (
              <div key={e.id}>
                {header && (
                  <div className="px-4 pb-1 pt-2 text-meta font-medium text-ink3">{header}</div>
                )}
                <div
                  role="option"
                  tabIndex={-1}
                  aria-selected={i === at}
                  onMouseMove={() => i !== at && setAt(i)}
                  onClick={() => run(e)}
                  onKeyDown={() => {}}
                  className={`mx-1.5 flex h-9 cursor-default items-center gap-3 rounded-md px-2.5 text-ui ${
                    i === at ? "bg-hover text-ink" : "text-ink2"
                  }`}
                >
                  <span className="flex w-4 justify-center">{e.icon}</span>
                  <span className="min-w-0 flex-1 truncate">{e.label}</span>
                  {e.hint && <span className="shrink-0 text-meta text-ink3">{e.hint}</span>}
                  {e.keys && (
                    <span className="flex shrink-0 gap-1">
                      {keyLabels(e.keys).map((k, j) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: static key chips
                        <kbd key={j} className="kbd">
                          {k}
                        </kbd>
                      ))}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
