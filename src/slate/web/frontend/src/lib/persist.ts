// What the lists last showed, kept on this device, so Slate opens on your items instead
// of on skeletons. The copy is shown at once and every list still asks the server, so
// it is replaced as soon as the answer arrives. Nothing here is ever sent anywhere.
//
// The copy belongs to one build and one person: a new release drops it (a list written
// by older code may not have what newer code reads), and so does signing out, a 401, or
// the server answering as someone else.

import { type DehydratedState, type QueryClient, dehydrate, hydrate } from "@tanstack/react-query";

const KEY = "slate-lists";
/** A copy older than this is not worth showing. */
export const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const WRITE_EVERY_MS = 1000;

/** Reads worth keeping: the lists and what they need to draw. Not single items, their
 * comments and history, the conversation, keys, or the quick-add preview. */
const KEPT = new Set([
  "me",
  "settings",
  "areas",
  "projects",
  "labels",
  "item-types",
  "tasks",
  "agenda",
  "pending-changes",
  "agent-settings",
  "agents",
  "mcp-agents",
  "calendar-accounts",
  "calendar-events",
]);

interface Kept {
  build: string;
  at: number;
  owner: string | null;
  state: DehydratedState;
}

function ownerOf(qc: QueryClient): string | null {
  return (qc.getQueryData(["me"]) as { id?: string } | undefined)?.id ?? null;
}

/** True from `keepLists` until the person is signed out: after that this page keeps
 * nothing more, not even as it leaves for the sign-in page. */
let keeping = false;

function drop() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Private mode: nothing was kept.
  }
}

/** Drop the kept copy and keep nothing more from this page: on sign-out or a 401. */
export function forgetLists() {
  keeping = false;
  drop();
}

/** Fill the cache from the kept copy, if it is this build's and recent. Returns its owner. */
export function restoreLists(qc: QueryClient, build: string, now = Date.now()): string | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const kept = JSON.parse(raw) as Kept;
    if (kept.build !== build || now - kept.at > MAX_AGE_MS || !kept.owner) {
      drop();
      return null;
    }
    hydrate(qc, kept.state);
    return kept.owner;
  } catch {
    drop();
    return null;
  }
}

function write(qc: QueryClient, build: string) {
  const owner = ownerOf(qc);
  if (!owner || !keeping) return;
  const state = dehydrate(qc, {
    shouldDehydrateQuery: (q) => q.state.status === "success" && KEPT.has(String(q.queryKey[0])),
  });
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({ build, at: Date.now(), owner, state } satisfies Kept),
    );
  } catch {
    // Full or private storage: Slate works without the copy.
    drop();
  }
}

/**
 * Keep the lists as they change, and stop trusting a restored copy the moment the
 * server says someone else is signed in. Call once, after `restoreLists`.
 */
export function keepLists(qc: QueryClient, build: string, restoredOwner: string | null) {
  keeping = true;
  let owner = restoredOwner;
  let timer: number | undefined;
  const flush = () => {
    window.clearTimeout(timer);
    timer = undefined;
    write(qc, build);
  };
  qc.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" && event.type !== "removed") return;
    const now = ownerOf(qc);
    if (owner && now && now !== owner) {
      // Another account in this browser: what was restored is not theirs to see.
      owner = now;
      drop();
      void qc.resetQueries({ predicate: (q) => q.queryKey[0] !== "me" });
      return;
    }
    if (now) owner = now;
    timer ??= window.setTimeout(flush, WRITE_EVERY_MS);
  });
  window.addEventListener("pagehide", flush);
}
