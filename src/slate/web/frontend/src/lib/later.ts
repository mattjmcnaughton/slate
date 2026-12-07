// Writes that wait out their Undo toast: the screen changes at once, the request is sent
// when the toast ends, and Undo in the meantime cancels it without a round trip.
// Leaving the page sends whatever is still waiting.

/** How long an Undo toast stays up; the write goes out when it closes. */
export const UNDO_MS = 6000;

const waiting = new Map<number, () => void>();
let seq = 0;

function flush() {
  for (const [id, commit] of [...waiting]) {
    waiting.delete(id);
    commit();
  }
}

if (typeof window !== "undefined") window.addEventListener("pagehide", flush);

/** Run `commit` after `ms`, unless cancelled first. `cancel` says whether it was in time. */
export function later(commit: () => void, ms = UNDO_MS): { cancel: () => boolean } {
  const id = ++seq;
  waiting.set(id, commit);
  const timer = window.setTimeout(() => {
    if (!waiting.delete(id)) return;
    commit();
  }, ms);
  return {
    cancel: () => {
      window.clearTimeout(timer);
      return waiting.delete(id);
    },
  };
}
