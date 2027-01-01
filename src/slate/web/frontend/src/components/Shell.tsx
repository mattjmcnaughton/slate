import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { useTaskActions } from "../lib/actions";
import { type Binding, createDispatcher } from "../lib/keys";
import { useGo } from "../lib/nav";
import { findTask } from "../lib/queries";
import { agentShowing, showAgent, useDesk } from "../stores/desk";
import { type MenuKind, anyLayerOpen, targetIds, useUI } from "../stores/ui";
import { composer } from "./Composer";
import { Keys } from "./Overlays";

/**
 * The app-wide shortcuts. Call once, from whichever shell is mounted. `extra` bindings
 * come first, so a shell can add its own keys or take one over while a view is open.
 */
export function useGlobalKeys(extra?: () => Binding[]) {
  const navigate = useGo();
  const actions = useTaskActions();
  const actionsRef = useMemo(() => ({ current: actions }), [actions]);
  actionsRef.current = actions;
  const extraRef = useMemo(() => ({ current: extra }), [extra]);
  extraRef.current = extra;

  useEffect(() => {
    const ui = () => useUI.getState();
    const free = () => !anyLayerOpen();
    const hasTarget = () => free() && targetIds().length > 0;
    const menu = (kind: MenuKind) => () => ui().openMenu({ kind, taskIds: targetIds() });
    const go = (to: string) => () => {
      ui().closeDetail();
      navigate(to);
    };

    const bindings: Binding[] = [
      {
        keys: "mod+j",
        allowInInput: true,
        run: toggleAgent,
      },
      {
        keys: "mod+k",
        allowInInput: true,
        run: () => ui().setPalette(ui().palette ? null : "commands"),
      },
      { keys: "escape", allowInInput: true, run: closeTop, when: () => hasLayer() },
      {
        keys: "c",
        when: free,
        run: () => {
          const inline = ui().inlineQuickAdd;
          if (inline && !ui().detailId) inline();
          else ui().setQuickAdd(true);
        },
      },
      { keys: "/", when: free, run: () => ui().setPalette("search") },
      { keys: "?", when: free, run: () => ui().setShortcuts(true) },
      { keys: "g t", when: free, run: go("/today") },
      { keys: "g u", when: free, run: go("/upcoming") },
      { keys: "g c", when: free, run: go("/calendar") },
      { keys: "g a", when: free, run: go("/all") },
      { keys: "g p", when: free, run: go("/projects") },
      { keys: "g n", when: free, run: go("/triage") },
      { keys: "g r", when: free, run: go("/review") },
      { keys: "j", when: free, run: () => ui().move(1) },
      { keys: "k", when: free, run: () => ui().move(-1) },
      { keys: "arrowdown", when: free, run: () => ui().move(1) },
      { keys: "arrowup", when: free, run: () => ui().move(-1) },
      {
        keys: "enter",
        when: () => free() && ui().selectedId !== null,
        run: () => ui().openDetail(ui().selectedId as string),
      },
      {
        keys: "x",
        when: () => free() && ui().selectedId !== null,
        run: () => ui().toggleChecked(ui().selectedId as string),
      },
      {
        keys: "t",
        when: () => free() && canEditTitle(ui().selectedId),
        run: () => ui().setEditing(ui().selectedId),
      },
      { keys: "e", when: hasTarget, run: () => actionsRef.current.toggleComplete(targetIds()) },
      { keys: "s", when: hasTarget, run: menu("status") },
      { keys: "p", when: hasTarget, run: menu("priority") },
      { keys: "d", when: hasTarget, run: menu("due") },
      { keys: "l", when: hasTarget, run: menu("labels") },
      { keys: "m", when: hasTarget, run: menu("project") },
      { keys: "a", when: hasTarget, run: menu("assignee") },
      {
        keys: "backspace",
        when: hasTarget,
        run: () => actionsRef.current.remove(targetIds()),
      },
      { keys: "delete", when: hasTarget, run: () => actionsRef.current.remove(targetIds()) },
      ...(
        [
          ["alt+arrowup", "up"],
          ["alt+arrowdown", "down"],
          ["alt+shift+arrowup", "top"],
          ["alt+shift+arrowdown", "bottom"],
          ["alt+arrowleft", "left"],
          ["alt+arrowright", "right"],
        ] as const
      ).map(
        ([keys, step]): Binding => ({
          keys,
          when: () => free() && ui().selectedId !== null && ui().rankGroups !== null,
          run: () => actionsRef.current.move(ui().selectedId as string, step),
        }),
      ),
      {
        keys: "shift+e",
        when: () => free() && ui().detailId === null && Boolean(ui().page.editProject),
        run: () => ui().page.editProject?.(),
      },
      {
        keys: "v",
        when: () => free() && Boolean(ui().page.toggleView),
        run: () => ui().page.toggleView?.(),
      },
    ];

    const dispatch = createDispatcher(() => [...(extraRef.current?.() ?? []), ...bindings]);
    const onKey = (e: KeyboardEvent) => {
      dispatch(e);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, actionsRef, extraRef]);
}

/** The item's row or card is on screen with a title that can be edited in place. */
export function canEditTitle(id: string | null) {
  return (
    id !== null && document.querySelector(`[data-task-id="${id}"] [data-edit="title"]`) !== null
  );
}

function hasLayer() {
  const s = useUI.getState();
  return anyLayerOpen() || s.detailId !== null || s.checkedIds.length > 0;
}

/** Esc closes the top layer only. */
function closeTop() {
  const s = useUI.getState();
  if (s.confirm) s.setConfirm(null);
  else if (s.menu) s.closeMenu();
  else if (s.palette) s.setPalette(null);
  else if (s.quickAdd) s.setQuickAdd(false);
  else if (s.shortcuts) s.setShortcuts(false);
  else if (s.detailId !== null) s.closeDetail();
  else if (s.checkedIds.length) s.clearChecked();
}

/** Ctrl J: show the agent with the cursor in its box, or hide it. */
export function toggleAgent() {
  const next = !agentShowing();
  showAgent(next);
  if (next) window.setTimeout(() => composer.focus(), 0);
}

export function ModeLine() {
  const selected = useUI((s) => s.selectedId);
  const qc = useQueryClient();
  const selectedKey = selected === null ? undefined : findTask(qc, selected)?.key;
  const checked = useUI((s) => s.checkedIds.length);
  const detail = useUI((s) => s.detailId);
  const view = useUI((s) => Boolean(s.page.toggleView));
  const agentOpen = useDesk((s) => s.agentOpen);
  const hint = (keys: string, label: string) => (
    <span key={keys} className="flex items-center gap-1.5 whitespace-nowrap">
      <Keys keys={keys} />
      <span>{label}</span>
    </span>
  );
  const target = checked > 0 || selected !== null;
  return (
    <footer className="flex h-8 shrink-0 items-center gap-4 overflow-hidden border-t border-line bg-bg px-4 text-meta text-ink3">
      <span className="min-w-[88px] font-medium text-ink2">
        {checked > 0 ? `${checked} selected` : (selectedKey ?? "Slate")}
      </span>
      {target ? (
        <>
          {hint("e", "complete")}
          {checked === 0 && hint("t", "title")}
          {hint("s", "status")}
          {hint("p", "priority")}
          {hint("d", "due")}
          {hint("l", "labels")}
          {hint("x", "select")}
          {detail === null ? hint("enter", "open") : hint("escape", "close")}
          {hint("backspace", "delete")}
        </>
      ) : (
        <>
          {hint("j", "next")}
          {hint("k", "previous")}
          {hint("c", "add")}
          {hint("g t", "today")}
        </>
      )}
      <span className="flex-1" />
      {view && hint("v", "list / board")}
      {hint("mod+j", agentOpen ? "hide Slate" : "ask Slate")}
      {hint("mod+k", "commands")}
      {hint("?", "shortcuts")}
    </footer>
  );
}
