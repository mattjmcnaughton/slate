import { useEffect, useState, useSyncExternalStore } from "react";
import { discard, useOutbox } from "../lib/outbox";
import { useMe } from "../lib/queries";
import { agentShowing, showAgent, useDesk } from "../stores/desk";
import { composer } from "./Composer";

/** A save this quick shows as the item itself, not as a row that comes and goes. */
const QUIET_MS = 400;

function watchOnline(changed: () => void) {
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  return () => {
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
  };
}

/** Put a refused line back in Slate's box to be fixed and added again. */
function edit(id: string, text: string) {
  discard(id);
  if (agentShowing() && composer.mounted) {
    composer.fill(text);
    return;
  }
  useDesk.setState({ composerSeed: { text } });
  showAgent();
}

/**
 * Lines added by hand that the server does not have yet (lib/outbox.ts), as rows at the
 * head of the list: still being saved, waiting for a connection, or refused. `parentId`
 * shows an item's waiting subtasks instead.
 */
export function Waiting({ parentId }: { parentId?: string }) {
  const me = useMe().data?.id;
  const online = useSyncExternalStore(watchOnline, () => navigator.onLine !== false);
  const captures = useOutbox((s) => s.captures);
  // The browser can say it is online while the server cannot be reached.
  const stuck = useOutbox((s) => s.unreachable) || !online;
  const [now, setNow] = useState(Date.now);
  const mine = captures.filter(
    (c) => c.owner === me && (c.body.parent_id ?? undefined) === parentId,
  );
  const rows = mine.filter((c) => c.refused || stuck || now - c.at >= QUIET_MS);
  const hidden = mine.length - rows.length;
  useEffect(() => {
    if (!hidden) return;
    const t = window.setTimeout(() => setNow(Date.now()), QUIET_MS);
    return () => window.clearTimeout(t);
  }, [hidden]);

  if (rows.length === 0) return null;
  const action = "cursor-pointer font-medium text-ink2 underline-offset-2 hover:underline";
  return (
    <ul aria-label="Not saved yet" aria-live="polite" className={parentId ? "" : "mt-2"}>
      {rows.map((c) => (
        <li
          key={c.id}
          className="flex min-h-[44px] items-center gap-2.5 border-b border-line/70 px-4 text-ui desk:min-h-[36px] desk:px-5"
        >
          <span
            aria-hidden
            className={`h-3.5 w-3.5 shrink-0 rounded-full border border-dashed ${
              c.refused ? "border-red" : "border-ink3"
            }`}
          />
          <span
            className={`min-w-0 truncate text-ink2 ${
              // Beside a reason, the words keep their width and the reason gives way.
              c.refused ? "flex-1 min-[420px]:max-w-[55%] min-[420px]:flex-none" : "flex-1"
            }`}
          >
            {c.body.text}
          </span>
          {c.refused ? (
            <>
              <span className="hidden min-w-0 flex-1 truncate text-meta text-red min-[420px]:inline">
                Not saved: {c.refused}
              </span>
              <button type="button" className={action} onClick={() => edit(c.id, c.body.text)}>
                Edit
              </button>
              <button type="button" className={action} onClick={() => discard(c.id)}>
                Discard
              </button>
            </>
          ) : (
            <span className="shrink-0 text-meta text-ink3">
              {stuck ? "Waiting for a connection" : "Saving…"}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
