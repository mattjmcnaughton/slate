import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { type PushState, disablePush, enablePush, pushKey, pushState } from "../lib/push";
import { useMe } from "../lib/queries";

export const EXPLAIN: Partial<Record<PushState, string>> = {
  unsupported: "This browser can’t show notifications.",
  needs_home_screen:
    "On iPhone, add Slate to your Home Screen (Share, then Add to Home Screen) and open it from there to turn on reminders.",
  blocked: "Notifications are blocked for Slate. Allow them in this browser’s settings.",
};

/** Settings → General: reminders on this device. Hidden when the server sends none. */
export function Notifications() {
  const [key, setKey] = useState<string | null | undefined>(undefined);
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const me = useMe().data;
  useEffect(() => {
    void pushKey().then(setKey);
    void pushState(me?.id).then(setState);
  }, [me?.id]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    try {
      await work();
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  if (key === undefined || state === null) return <span className="text-meta text-ink3">…</span>;
  if (key === null) {
    return <span className="text-meta text-ink3">Not set up on this server.</span>;
  }
  const explain = EXPLAIN[state];
  if (explain) return <p className="text-meta text-ink2">{explain}</p>;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {state === "on" ? (
          <>
            <span className="text-ui text-ink">On for this device</span>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const { devices } = await api.testPush();
                  setNote(
                    devices
                      ? "Sent. It should appear in a few seconds."
                      : "No device accepted it. Turn notifications off and on again.",
                  );
                })
              }
            >
              Send a test
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await disablePush();
                  setState("off");
                })
              }
            >
              Turn off
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn"
            disabled={busy || !me}
            onClick={() => run(async () => setState(await enablePush(key, me?.id ?? "")))}
          >
            Turn on reminders
          </button>
        )}
      </div>
      {note && <p className="text-meta text-ink2">{note}</p>}
    </div>
  );
}
