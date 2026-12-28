// Workspace state that is not server data: how the agent column sits, which conversation
// is open, the board toggle, the review cursor, and the conversation as it streams.

import { create } from "zustand";
import { isPhone } from "../hooks/useMedia";

/** One exchange in the conversation: what the owner sent and the agent's streamed reply. */
export interface Exchange {
  key: string;
  owner: {
    content: string;
    /** Object URLs of pasted images, for this session only. */
    images: string[];
    imageCount: number;
    /** It came from a voice memo; the audio was transcribed and not kept. */
    voice?: boolean;
  };
  /** Tool calls, one short line each. */
  tools: { name: string; status: "started" | "done" | "failed" }[];
  /** Markdown. */
  text: string;
  /** Changes it drafted for you to answer, and those it applied on its own. */
  pendingIds: string[];
  error?: string;
  /** The server's error code, such as model_key_required. */
  errorCode?: string;
  streaming: boolean;
}

/** What the capture box holds when it mounts (stories set this). */
export interface ComposerSeed {
  text?: string;
  recording?: boolean;
  images?: number;
}

const AGENT_CLOSED = "slate-agent-closed";
const AGENT_FULL = "slate-agent-full";
const AGENT_WIDTH = "slate-agent-width";
const SETUP_HIDDEN = "slate-setup-hidden";
const SETUP_SKIPPED = "slate-setup-skipped";
const TODAY_DONE = "slate-today-done";

/** The agent column's width: what it opens at, and the least it can be dragged to. */
export const AGENT_WIDTH_DEFAULT = 420;
export const AGENT_WIDTH_MIN = 340;
/** The rail and a list worth reading stay beside the column. */
export const clampAgentWidth = (width: number) =>
  Math.round(
    Math.min(
      Math.max(AGENT_WIDTH_DEFAULT, window.innerWidth - 236 - 480),
      Math.max(AGENT_WIDTH_MIN, width),
    ),
  );

function readWidth(): number {
  try {
    return clampAgentWidth(Number(localStorage.getItem(AGENT_WIDTH)) || AGENT_WIDTH_DEFAULT);
  } catch {
    return AGENT_WIDTH_DEFAULT;
  }
}

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    // Private mode: keep it for the session.
  }
}

function readList(key: string): string[] {
  try {
    const found = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(found) ? found.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeList(key: string, list: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch {
    // Private mode: keep it for the session.
  }
}

interface DeskState {
  /** The agent column is showing beside the list. Remembered on this device. */
  agentOpen: boolean;
  setAgentOpen: (open: boolean) => void;
  /** Phone: the agent is up as a sheet over the list. It starts down on every launch. */
  agentSheet: boolean;
  /** The agent fills the window, with its conversations beside it. Remembered here. */
  agentFull: boolean;
  setAgentFull: (full: boolean) => void;
  /** The column's width in pixels, dragged from its edge. Remembered here. */
  agentWidth: number;
  setAgentWidth: (width: number) => void;
  /** The agent shows its list of conversations instead of one. */
  agentList: boolean;
  setAgentList: (list: boolean) => void;
  /**
   * The open conversation: undefined until decided (the server says which one resumes),
   * null for a new one, which exists once its first message is sent.
   */
  conversationId: string | null | undefined;
  /** Open a conversation, or a new one with null. Its messages are read again. */
  openConversation: (id: string | null) => void;
  /** Items the agent changed in this conversation, which carry its mark in lists. */
  touched: string[];
  /** Marked items you have opened since: the mark is gone. */
  seen: string[];
  touch: (ids: string[]) => void;
  untouch: (id: string) => void;
  /** The setup steps are done or hidden. Remembered on this device. */
  setupHidden: boolean;
  setSetupHidden: (hidden: boolean) => void;
  /** Setup steps answered "not now": they count as dealt with. Remembered on this device. */
  setupSkipped: string[];
  skipSetup: (key: string) => void;
  /** Today lists what got done today under the open items. Remembered on this device. */
  todayDone: boolean;
  setTodayDone: (on: boolean) => void;
  /** Projects open as a board instead of a list. */
  board: boolean;
  setBoard: (board: boolean) => void;
  /** The keyboard cursor in the review queue. */
  reviewCursor: number;
  setReviewCursor: (at: number) => void;
  /** The open conversation as edited this session; null until the first send (history shows). */
  live: Exchange[] | null;
  setLive: (fn: (xs: Exchange[] | null) => Exchange[] | null) => void;
  patchExchange: (key: string, fn: (x: Exchange) => Exchange) => void;
  composerSeed: ComposerSeed | null;
  /** Open How I work for writing (stories). */
  editingRules: boolean;
}

export const useDesk = create<DeskState>((set) => ({
  agentOpen: !readFlag(AGENT_CLOSED),
  setAgentOpen: (agentOpen) => {
    writeFlag(AGENT_CLOSED, !agentOpen);
    set({ agentOpen });
  },
  agentSheet: false,
  agentFull: readFlag(AGENT_FULL),
  setAgentFull: (agentFull) => {
    writeFlag(AGENT_FULL, agentFull);
    set({ agentFull });
  },
  agentWidth: readWidth(),
  setAgentWidth: (width) => {
    const agentWidth = clampAgentWidth(width);
    try {
      localStorage.setItem(AGENT_WIDTH, String(agentWidth));
    } catch {
      // Private mode: keep it for the session.
    }
    set({ agentWidth });
  },
  agentList: false,
  setAgentList: (agentList) => set({ agentList }),
  conversationId: undefined,
  openConversation: (id) =>
    set({ conversationId: id, live: id === null ? [] : null, touched: [], agentList: false }),
  touched: [],
  seen: [],
  touch: (ids) =>
    set((s) => ({
      touched: [...new Set([...s.touched, ...ids])],
      seen: s.seen.filter((id) => !ids.includes(id)),
    })),
  untouch: (id) =>
    set((s) =>
      s.seen.includes(id)
        ? s
        : { touched: s.touched.filter((x) => x !== id), seen: [...s.seen, id] },
    ),
  setupHidden: readFlag(SETUP_HIDDEN),
  setSetupHidden: (setupHidden) => {
    writeFlag(SETUP_HIDDEN, setupHidden);
    set({ setupHidden });
  },
  setupSkipped: readList(SETUP_SKIPPED),
  skipSetup: (key) =>
    set((s) => {
      const setupSkipped = [...new Set([...s.setupSkipped, key])];
      writeList(SETUP_SKIPPED, setupSkipped);
      return { setupSkipped };
    }),
  todayDone: readFlag(TODAY_DONE),
  setTodayDone: (todayDone) => {
    writeFlag(TODAY_DONE, todayDone);
    set({ todayDone });
  },
  board: false,
  setBoard: (board) => set({ board }),
  reviewCursor: 0,
  setReviewCursor: (reviewCursor) => set({ reviewCursor }),
  live: null,
  setLive: (fn) => set((s) => ({ live: fn(s.live) })),
  patchExchange: (key, fn) =>
    // A reply that ends after its conversation was left has nothing to update.
    set((s) => (s.live ? { live: s.live.map((x) => (x.key === key ? fn(x) : x)) } : s)),
  composerSeed: null,
  editingRules: false,
}));

/** Show or hide the agent where it lives on this screen: the column, or a phone's sheet. */
export function showAgent(open = true) {
  if (isPhone()) useDesk.setState({ agentSheet: open });
  else useDesk.getState().setAgentOpen(open);
}

export const agentShowing = () =>
  isPhone() ? useDesk.getState().agentSheet : useDesk.getState().agentOpen;
