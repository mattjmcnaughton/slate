// Three ways to organize the agent and the lists, for the layout decision. Each is built
// from the real panels, conversation, stores, and keys against the mock API, so it can be
// clicked through. Prototype code: the chosen model is built into Workspace.tsx and this
// folder is deleted.
//
//   beside  The agent is one column beside every list. You open and close it.
//   bar     One slate bar on every screen. The conversation rises from it as a sheet.
//   rooms   The agent and the lists never share the screen. One key flips between them.

import { useEffect, useRef, useState } from "react";
import { MenuHost } from "../../components/Menus";
import { ConfirmDialog, ShortcutSheet, Toasts } from "../../components/Overlays";
import { Palette } from "../../components/Palette";
import { QuickAddModal } from "../../components/QuickAdd";
import { useGlobalKeys } from "../../components/Shell";
import { TaskDetail } from "../../components/TaskDetail";
import { panelOf } from "../../components/Workspace";
import { useIsPhone } from "../../hooks/useMedia";
import type { Binding } from "../../lib/keys";
import { useGo, usePath } from "../../lib/nav";
import { useLookups } from "../../lib/queries";
import { useDesk } from "../../stores/desk";
import { anyLayerOpen, useUI } from "../../stores/ui";
import { tid } from "../mockApi";
import {
  AgentHeader,
  AgentMarks,
  DEMO,
  Hints,
  Rail,
  SlateBar,
  SlateKbd,
  Stub,
  Tabs,
  Talk,
  slate,
  useAgentSummary,
} from "./parts";

export type Model = "beside" | "bar" | "rooms";

export interface ProtoProps {
  model: Model;
  /** beside: the column is open. bar and phones: the sheet is up. rooms: the Ask room. */
  agent?: boolean;
  /** Text already in the slate bar. */
  typing?: string;
  /** Nothing said yet today. */
  fresh?: boolean;
  /** Open this item's detail (its SLT number). */
  detail?: number;
  /** Phones in beside and bar: what the docked bar's main button and Enter do. */
  phonePrimary?: "add" | "ask";
}

/** Lists drop their own add line where the slate bar does the adding. */
const ONE_INPUT = `
.one-input div:has(> .group > div > input[aria-label="Add a task"]) { display: none; }
.one-input.pad-bar .scroll-thin > div { padding-bottom: 132px; }
`;

/** The name Add files into: the list on screen. */
function useWhere(path: string, title: string): string {
  const lookups = useLookups();
  const [, head, id] = path.split("/");
  if (head === "projects" && id) return lookups.projects.get(id)?.name ?? "this project";
  return title;
}

function Layers() {
  return (
    <>
      <QuickAddModal />
      <Palette />
      <MenuHost />
      <ShortcutSheet />
      <ConfirmDialog />
      <Toasts />
    </>
  );
}

/** The agent as a sheet over the list (phones in beside and bar). */
function PhoneSheet({
  where,
  primary,
  onClose,
}: {
  where: string;
  primary: "add" | "ask";
  onClose: () => void;
}) {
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
        aria-label="Slate"
        className="anim-sheet relative flex h-[calc(100dvh-52px)] flex-col rounded-t-2xl bg-bg shadow-pop"
      >
        <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-line2" />
        <AgentHeader close={onClose} closeLabel="Close" icon="close" border={false} />
        <Talk />
        <div className="shrink-0 px-2.5 pb-[max(10px,env(safe-area-inset-bottom))] pt-1">
          <SlateBar primary={primary} where={where} />
        </div>
      </div>
    </div>
  );
}

export function LayoutProto({
  model,
  agent = false,
  typing,
  fresh,
  detail,
  phonePrimary = "add",
}: ProtoProps) {
  const phone = useIsPhone();
  const path = usePath();
  const go = useGo();
  const [open, setOpen] = useState(agent);
  const openRef = useRef(open);
  openRef.current = open;
  const detailId = useUI((s) => s.detailId);
  const summary = useAgentSummary();

  // The story's starting state: the conversation, and an open item.
  useState(() => {
    useDesk.setState({
      live: fresh ? null : [DEMO({ errand1: tid(2), errand2: tid(13), call: tid(1) })],
    });
    if (detail) useUI.setState({ detailId: tid(detail), selectedId: tid(detail) });
  });
  // Panels read this to draw full rows and no close button; phones keep compact rows.
  useEffect(() => {
    useDesk.setState({ byHand: !phone });
  }, [phone]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on each view change
  useEffect(() => {
    if (detail && path === "/today") return;
    useUI.getState().closeDetail();
    useUI.getState().select(null);
  }, [path]);

  useGlobalKeys(() => {
    const free = () => !anyLayerOpen();
    const bindings: Binding[] = [
      {
        // One key for the agent in every model: show it and put the cursor in its box.
        keys: "mod+j",
        allowInInput: true,
        run: () => {
          const next = !openRef.current;
          setOpen(next);
          if (next || model === "bar") window.setTimeout(() => slate.focus(), 0);
        },
      },
    ];
    if (model === "bar" || phone) {
      bindings.push({ keys: "c", when: free, run: () => slate.focus() });
    }
    if (model === "bar") {
      bindings.push({
        keys: "escape",
        allowInInput: true,
        when: () => openRef.current && free() && useUI.getState().detailId === null,
        run: () => setOpen(false),
      });
    }
    return bindings;
  });

  const panel = panelOf(path) ?? panelOf("/today");
  const where = useWhere(path, panel?.title ?? "Today");
  if (!panel) return null;
  const nav = (to: string) => {
    if (model === "rooms") setOpen(false);
    go(to);
  };
  const asking = model === "rooms" && open;

  if (phone) {
    const oneBar = model !== "rooms";
    return (
      <div className="flex h-full flex-col overflow-hidden bg-bg">
        <style>{ONE_INPUT}</style>
        <AgentMarks />
        {asking ? (
          <section aria-label="Slate" className="flex min-h-0 flex-1 flex-col">
            <AgentHeader border={Boolean(summary)} />
            <Talk />
            <div className="shrink-0 px-2.5 pb-2.5">
              <SlateBar primary="ask" where="Inbox" seed={typing} tall />
            </div>
          </section>
        ) : (
          <section
            aria-label={panel.title}
            className={`relative flex min-h-0 flex-1 flex-col bg-panel ${oneBar ? "one-input" : ""}`}
          >
            {panel.node}
          </section>
        )}
        {oneBar && (
          <div className="flex shrink-0 flex-col items-center gap-2 border-t border-line bg-panel px-2.5 pb-2 pt-2">
            {!open && <Stub onOpen={() => setOpen(true)} />}
            <SlateBar
              primary={phonePrimary}
              where={where}
              seed={typing}
              slim
              onAsked={() => setOpen(true)}
            />
          </div>
        )}
        <Tabs ask={!oneBar} asking={asking} onGo={nav} onAsk={() => setOpen(true)} />
        {oneBar && open && (
          <PhoneSheet where={where} primary={phonePrimary} onClose={() => setOpen(false)} />
        )}
        {detailId !== null && <TaskDetail id={detailId} phone />}
        <Layers />
      </div>
    );
  }

  const frame = "flex h-full overflow-hidden bg-bg";
  const main = "relative flex min-h-0 min-w-0 flex-1 flex-col";

  if (model === "beside") {
    return (
      <div className={frame}>
        <AgentMarks />
        <Rail onGo={nav} />
        <div className={main}>
          <div className="flex min-h-0 flex-1">
            <section
              aria-label={panel.title}
              className="relative flex min-w-0 flex-1 flex-col bg-panel"
            >
              {panel.node}
              {/* Beside the agent an item opens over its list; alone, beside it. */}
              {detailId !== null && open && (
                <TaskDetail id={detailId} phone={false} backTo={panel.title} />
              )}
            </section>
            {detailId !== null && !open && <TaskDetail id={detailId} phone={false} />}
            {open ? (
              <section
                aria-label="Slate"
                className="anim-pane flex w-[420px] shrink-0 flex-col border-l border-line bg-bg"
              >
                <AgentHeader
                  close={() => setOpen(false)}
                  closeLabel="Hide Slate (Ctrl J)"
                  icon="columns"
                />
                <Talk />
                <div className="shrink-0 px-3 pb-3">
                  <SlateBar primary="ask" where={where} seed={typing} tall />
                </div>
              </section>
            ) : (
              <aside
                aria-label="Slate"
                className="flex w-12 shrink-0 flex-col items-center border-l border-line bg-bg"
              >
                <button
                  type="button"
                  onClick={() => setOpen(true)}
                  aria-label="Show Slate"
                  title={summary ? `Slate: ${summary.line} (Ctrl J)` : "Show Slate (Ctrl J)"}
                  className="mt-2 flex h-8 w-8 items-center justify-center rounded-md hover:bg-hover"
                >
                  <span className="caret text-[15px]" />
                </button>
              </aside>
            )}
          </div>
          <Hints
            left={[
              ["c", "add to this list"],
              ["j", "next"],
              ["k", "previous"],
              ["g t", "today"],
            ]}
            right={[
              ["mod+j", open ? "hide Slate" : "ask Slate"],
              ["mod+k", "commands"],
            ]}
          />
        </div>
        <Layers />
      </div>
    );
  }

  if (model === "bar") {
    return (
      <div className={frame}>
        <style>{ONE_INPUT}</style>
        <AgentMarks />
        <Rail onGo={nav} />
        <div className={main}>
          <div className="flex min-h-0 flex-1">
            <section
              aria-label={panel.title}
              className="one-input pad-bar relative flex min-w-0 flex-1 flex-col bg-panel"
            >
              {panel.node}
              <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex flex-col items-center gap-2 px-6 pb-4">
                {open ? (
                  <div
                    role="dialog"
                    aria-label="Slate"
                    className="anim-rise pointer-events-auto flex max-h-[min(62vh,580px)] w-full max-w-[680px] flex-col overflow-hidden rounded-2xl bg-raise shadow-pop"
                  >
                    <AgentHeader
                      close={() => setOpen(false)}
                      closeLabel="Close (Esc)"
                      icon="close"
                    />
                    <Talk />
                  </div>
                ) : (
                  <Stub onOpen={() => setOpen(true)} />
                )}
                <div className="w-full max-w-[680px]">
                  <SlateBar
                    primary="add"
                    where={where}
                    seed={typing}
                    onAsked={() => setOpen(true)}
                  />
                </div>
              </div>
            </section>
            {detailId !== null && <TaskDetail id={detailId} phone={false} />}
          </div>
          <Hints
            left={[
              ["c", "write"],
              ["enter", "add"],
              ["mod+enter", "ask Slate"],
              ["j", "next"],
              ["k", "previous"],
            ]}
            right={[
              ["mod+j", open ? "close Slate" : "open Slate"],
              ["mod+k", "commands"],
            ]}
          />
        </div>
        <Layers />
      </div>
    );
  }

  // rooms
  return (
    <div className={frame}>
      <AgentMarks />
      <Rail ask asking={asking} onGo={nav} onAsk={() => setOpen(true)} />
      <div className={main}>
        <div className="flex min-h-0 flex-1">
          {asking ? (
            <section aria-label="Slate" className="flex min-w-0 flex-1 flex-col">
              <AgentHeader
                close={() => setOpen(false)}
                closeLabel={`Back to ${panel.title}`}
                closeKeys="mod+j"
              />
              <Talk large />
              <div className="mx-auto w-full max-w-[680px] shrink-0 px-6 pb-5">
                <SlateBar primary="ask" where="Inbox" seed={typing} tall />
              </div>
            </section>
          ) : (
            <section
              aria-label={panel.title}
              className="relative flex min-w-0 flex-1 flex-col bg-panel"
            >
              {panel.node}
              <button
                type="button"
                onClick={() => setOpen(true)}
                className="absolute bottom-4 right-5 z-20 flex h-10 items-center gap-2 rounded-full bg-slate pl-3.5 pr-3 text-ui text-chalk shadow-float ring-1 ring-slate-line"
              >
                <span className="caret text-[14px]" aria-hidden />
                <span className="font-medium">Ask Slate</span>
                {summary && <span className="text-chalk2">{summary.line}</span>}
                <SlateKbd keys="mod+j" />
              </button>
            </section>
          )}
          {detailId !== null && <TaskDetail id={detailId} phone={false} />}
        </div>
        <Hints
          left={
            asking
              ? [
                  ["enter", "ask"],
                  ["mod+enter", "add as typed"],
                  ["g t", "today"],
                ]
              : [
                  ["c", "add to this list"],
                  ["j", "next"],
                  ["k", "previous"],
                  ["g t", "today"],
                ]
          }
          right={[
            ["mod+j", asking ? "back to lists" : "ask Slate"],
            ["mod+k", "commands"],
          ]}
        />
      </div>
      <Layers />
    </div>
  );
}
