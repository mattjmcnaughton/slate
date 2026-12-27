// Workspace state that is not server data: whether the agent column is shown, the board
// toggle, the review cursor, and the conversation as it streams in this session.

import { create } from "zustand";
import type { AppliedEvent } from "../lib/agentStream";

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
  pendingIds: string[];
  applied: AppliedEvent[];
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

const BY_HAND = "slate-by-hand";
const SETUP_HIDDEN = "slate-setup-hidden";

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

interface DeskState {
  /** The agent column is hidden: the app by hand. Remembered on this device. */
  byHand: boolean;
  setByHand: (byHand: boolean) => void;
  /** Home's setup steps are done or hidden. Remembered on this device. */
  setupHidden: boolean;
  setSetupHidden: (hidden: boolean) => void;
  /** Projects open as a board instead of a list. */
  board: boolean;
  setBoard: (board: boolean) => void;
  /** The keyboard cursor in the review queue. */
  reviewCursor: number;
  setReviewCursor: (at: number) => void;
  /** The conversation as edited this session; null until the first send (history shows). */
  live: Exchange[] | null;
  setLive: (fn: (xs: Exchange[] | null) => Exchange[] | null) => void;
  patchExchange: (key: string, fn: (x: Exchange) => Exchange) => void;
  composerSeed: ComposerSeed | null;
  /** Open How I work for writing (stories). */
  editingRules: boolean;
}

export const useDesk = create<DeskState>((set) => ({
  byHand: readFlag(BY_HAND),
  setByHand: (byHand) => {
    writeFlag(BY_HAND, byHand);
    set({ byHand });
  },
  setupHidden: readFlag(SETUP_HIDDEN),
  setSetupHidden: (setupHidden) => {
    writeFlag(SETUP_HIDDEN, setupHidden);
    set({ setupHidden });
  },
  board: false,
  setBoard: (board) => set({ board }),
  reviewCursor: 0,
  setReviewCursor: (reviewCursor) => set({ reviewCursor }),
  live: null,
  setLive: (fn) => set((s) => ({ live: fn(s.live) })),
  patchExchange: (key, fn) =>
    set((s) => ({ live: (s.live ?? []).map((x) => (x.key === key ? fn(x) : x)) })),
  composerSeed: null,
  editingRules: false,
}));
