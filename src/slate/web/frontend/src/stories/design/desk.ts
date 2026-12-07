// State for the revamp prototype: the conversation, the review queue, agent modes,
// types, and notes. Everything here answers at once, the way the real app should feel:
// applying a proposal updates the list in the same frame and offers an undo.

import { create } from "zustand";
import type { ItemType } from "../../components/ItemType";
import type { TaskPatch } from "../../lib/api";
import {
  agentActions,
  agents,
  chatProposals,
  homeConversation,
  howIWork,
  itemTypes,
  notes,
  proposals,
} from "../mockApi";
import type { AgentAction, AgentMode, BackgroundAgent, Exchange, Note, Proposal } from "./model";

/** Per-story setup, read from `parameters.slate.design`. */
export interface DeskParams {
  /** Where the workspace opens: "/" is the agent alone; "/today" opens Today beside it. */
  path: string;
  /** none: a fresh day. demo: the seeded conversation. streaming: a reply mid-stream. */
  conversation?: "none" | "demo" | "streaming";
  /** What the capture box holds when the story opens. */
  composer?: { text?: string; recording?: boolean; images?: number };
  /** Hide the agent column: the app by hand. */
  byHand?: boolean;
  /** Empty the review queue. */
  quiet?: boolean;
  /** Open the How I work document for writing. */
  editingRules?: boolean;
  /** Open projects as a board. */
  board?: boolean;
}

export type ProposalState = "pending" | "applied" | "dismissed";

interface DeskState {
  params: DeskParams;
  exchanges: Exchange[];
  proposals: Proposal[];
  proposalState: Record<string, ProposalState>;
  /** What applying a proposal changed, kept so undo can put it back. */
  proposalUndo: Record<string, { id: string; patch: TaskPatch }[]>;
  actions: AgentAction[];
  agents: BackgroundAgent[];
  chatMode: AgentMode;
  types: ItemType[];
  notes: Note[];
  rules: string;
  /** The agent column is hidden: the app by hand. */
  byHand: boolean;
  setByHand: (byHand: boolean) => void;
  /** Projects open as a board instead of a list. */
  board: boolean;
  setBoard: (board: boolean) => void;
  /** The keyboard cursor in the review queue. */
  reviewCursor: number;
  setReviewCursor: (at: number) => void;
  clearConversation: () => void;

  setProposal: (
    id: string,
    state: ProposalState,
    undo?: { id: string; patch: TaskPatch }[],
  ) => void;
  setUndone: (id: string, undone: boolean) => void;
  setAgentMode: (id: string, mode: AgentMode) => void;
  setChatMode: (mode: AgentMode) => void;
  saveType: (type: ItemType) => void;
  deleteType: (id: string) => void;
  addNote: (title: string) => void;
  saveNote: (id: string, body: string) => void;
  setRules: (text: string) => void;
  pushExchange: (x: Exchange) => void;
  patchExchange: (id: string, patch: Partial<Exchange>) => void;
}

const STREAMING: Exchange = {
  id: "x3",
  owner: { text: "Plan my Saturday around the tile shop." },
  steps: ["Read Saturday", "Read Kitchen refresh"],
  reply:
    "Saturday has three stops and they are close together. Start at the tile shop when it opens at 9, since the samples",
  cards: [],
  streaming: true,
};

export function initialDesk(params: DeskParams) {
  const conversation = params.conversation ?? "demo";
  return {
    params,
    exchanges:
      conversation === "none"
        ? []
        : conversation === "streaming"
          ? [homeConversation[0], STREAMING]
          : homeConversation,
    proposals: params.quiet ? chatProposals : [...proposals, ...chatProposals],
    proposalState: {},
    proposalUndo: {},
    actions: params.quiet ? [] : agentActions,
    agents,
    chatMode: "propose" as AgentMode,
    types: itemTypes,
    notes,
    rules: howIWork,
    byHand: Boolean(params.byHand),
    board: Boolean(params.board),
    reviewCursor: 0,
  };
}

export const useDesk = create<DeskState>((set) => ({
  ...initialDesk({ path: "/" }),
  setProposal: (id, state, undo) =>
    set((s) => ({
      proposalState: { ...s.proposalState, [id]: state },
      proposalUndo: undo ? { ...s.proposalUndo, [id]: undo } : s.proposalUndo,
    })),
  setUndone: (id, undone) =>
    set((s) => ({ actions: s.actions.map((a) => (a.id === id ? { ...a, undone } : a)) })),
  setAgentMode: (id, mode) =>
    set((s) => ({ agents: s.agents.map((a) => (a.id === id ? { ...a, mode } : a)) })),
  setChatMode: (chatMode) => set({ chatMode }),
  saveType: (type) =>
    set((s) => ({
      types: s.types.some((t) => t.id === type.id)
        ? s.types.map((t) => (t.id === type.id ? type : t))
        : [...s.types, type],
    })),
  deleteType: (id) => set((s) => ({ types: s.types.filter((t) => t.id !== id) })),
  addNote: (title) =>
    set((s) => ({
      notes: [
        {
          id: `note-${Date.now()}`,
          key: `SLT-${50 + s.notes.length}`,
          title,
          body: "",
          project_id: null,
          area_id: null,
          linked_task_ids: [],
          source: "typed",
          updated_at: new Date().toISOString(),
        },
        ...s.notes,
      ],
    })),
  saveNote: (id, body) =>
    set((s) => ({
      notes: s.notes.map((n) =>
        n.id === id ? { ...n, body, updated_at: new Date().toISOString() } : n,
      ),
    })),
  setRules: (rules) => set({ rules }),
  setByHand: (byHand) => set({ byHand }),
  setBoard: (board) => set({ board }),
  setReviewCursor: (reviewCursor) => set({ reviewCursor }),
  clearConversation: () => set({ exchanges: [] }),
  pushExchange: (x) => set((s) => ({ exchanges: [...s.exchanges, x] })),
  patchExchange: (id, patch) =>
    set((s) => ({ exchanges: s.exchanges.map((x) => (x.id === id ? { ...x, ...patch } : x)) })),
}));

/** Proposals from background agents still waiting in the review queue. */
export function useQueue(): Proposal[] {
  const all = useDesk((s) => s.proposals);
  const state = useDesk((s) => s.proposalState);
  return all.filter((p) => p.agent_id !== "chat" && (state[p.id] ?? "pending") === "pending");
}

export function agentName(id: string): string {
  if (id === "chat") return "Slate";
  return useDesk.getState().agents.find((a) => a.id === id)?.name ?? id;
}
