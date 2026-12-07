// Shapes for the parts of the revamp that have no API yet (plan steps 3 to 6).
// They are the design's proposal for those DTOs; stories fill them from mockApi.ts.

import type { ItemType } from "../../components/ItemType";
import type { TaskPatch } from "../../lib/api";

/** A note: an item with no status or due date. It stays out of Today and Upcoming. */
export interface Note {
  id: string;
  key: string;
  title: string;
  /** Markdown. */
  body: string;
  project_id: string | null;
  area_id: string | null;
  /** Tasks made from this note, or that it is about. */
  linked_task_ids: string[];
  /** How it was captured. */
  source: "typed" | "voice" | "image";
  updated_at: string;
}

/** Propose: waits for you. Auto-apply: applies safe changes, asks about the rest. Autonomous: applies everything. */
export type AgentMode = "propose" | "auto" | "autonomous";

export const AGENT_MODES: { value: AgentMode; label: string; does: string }[] = [
  {
    value: "propose",
    label: "Propose",
    does: "Suggests changes and waits. Nothing changes until you apply it.",
  },
  {
    value: "auto",
    label: "Auto-apply",
    does: "Applies changes that are easy to undo, such as labels, projects, and dates. Merges and deletes still wait for you.",
  },
  {
    value: "autonomous",
    label: "Autonomous",
    does: "Applies everything on its own. Each change is logged with its reason and an undo.",
  },
];

export interface BackgroundAgent {
  id: string;
  name: string;
  /** One sentence: what it does. */
  does: string;
  /** When it runs. */
  runs: string;
  mode: AgentMode;
  /** Model calls today, within the daily cap. */
  budget: { used: number; cap: number };
  last_run_at: string;
}

/** One field an agent wants to change, shown as before and after. */
export interface FieldChange {
  field: string;
  from: string | null;
  to: string | null;
}

export interface Proposal {
  id: string;
  agent_id: string;
  /** merge: fold a duplicate into the item it repeats. update: change fields on one item. */
  kind: "merge" | "update";
  /** The item the change applies to. */
  task_id: string;
  /** merge only: the duplicate that would be removed. */
  duplicate_id?: string;
  changes: FieldChange[];
  /** What applying it sends for task_id. */
  patch?: TaskPatch;
  /** Why, in the agent's words. */
  reason: string;
  created_at: string;
}

/** A change an agent applied on its own. Every one can be undone. */
export interface AgentAction {
  id: string;
  agent_id: string;
  task_id: string;
  /** What changed, as a sentence. */
  summary: string;
  changes: FieldChange[];
  reason: string;
  applied_at: string;
  undone: boolean;
}

/** What an agent reply carries besides prose. */
export type ReplyCard =
  | { kind: "items"; title: string; task_ids: string[]; note_ids: string[] }
  | { kind: "proposals"; proposal_ids: string[] };

export interface Exchange {
  id: string;
  owner: {
    text: string;
    /** A voice memo: its length in seconds. The audio is transcribed, then discarded. */
    voice_seconds?: number;
    /** Pasted images, shown as thumbnails while the session lasts. */
    images?: { name: string; hue: number; url?: string }[];
  };
  /** What the agent did before answering, one short line each. */
  steps: string[];
  /** Markdown. */
  reply: string;
  cards: ReplyCard[];
  streaming?: boolean;
}

export type { ItemType };
