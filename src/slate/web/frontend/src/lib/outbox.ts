// Lines added by hand are kept on this device first and sent after, so Add never waits
// for the network and nothing typed is lost to a bad connection. A line is sent as soon
// as it is added; one that cannot reach the server stays here and is sent again on a
// timer, when the connection returns or the server answers anything else, when the page
// is looked at again, and when Slate is next opened.
//
// Each line carries the id its item will have. The server saves an id once, so a line
// sent twice (the first answer was lost) is still one item.

import type { QueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { useUI } from "../stores/ui";
import { ApiError, type Label, type QuickAddIn, type Task, api } from "./api";

const KEY = "slate-outbox";
/** A line that waited longer than this is reported with the others, not one by one. */
const WAITED_MS = 10_000;
const RETRY_MS = [2000, 5000, 15_000, 60_000];

export interface Capture {
  /** Also the id of the item it becomes. */
  id: string;
  /** Whose it is: sent and shown only while they are signed in. */
  owner: string;
  body: QuickAddIn;
  /** Named in the toast: "Added SLT-4 to Today". */
  where?: string;
  quiet?: boolean;
  at: number;
  /** Why the server refused it. It is not sent again as it is. */
  refused?: string;
}

function kept(): Capture[] {
  try {
    const lines = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(lines) ? lines : [];
  } catch {
    return [];
  }
}

/** What is waiting. The copy in storage follows it, so the lines outlast the page, and
 * another tab's changes arrive through `watchOutbox`. */
export const useOutbox = create<{
  captures: Capture[];
  /** The last try did not reach the server, whatever the browser says about being online. */
  unreachable: boolean;
}>(() => ({ captures: kept(), unreachable: false }));
const waiting = () => useOutbox.getState().captures;

function set(change: (now: Capture[]) => Capture[]) {
  const captures = change(waiting());
  useOutbox.setState({ captures });
  try {
    if (captures.length) localStorage.setItem(KEY, JSON.stringify(captures));
    else localStorage.removeItem(KEY);
  } catch {
    // No storage (private mode): the lines live as long as this page does.
  }
}

const drop = (id: string) => set((now) => now.filter((c) => c.id !== id));

const toast = (message: string, tone?: "error") => useUI.getState().toast({ message, tone });
const owner = (qc: QueryClient) => (qc.getQueryData(["me"]) as { id?: string } | undefined)?.id;

let sending = false;
let failures = 0;
let timer: number | undefined;

function saved(qc: QueryClient, capture: Capture, task?: Task) {
  drop(capture.id);
  failures = 0;
  useOutbox.setState({ unreachable: false });
  qc.invalidateQueries({ queryKey: ["tasks"] });
  qc.invalidateQueries({ queryKey: ["agenda"] });
  qc.invalidateQueries({ queryKey: ["projects"] });
  if (capture.body.parent_id) {
    qc.invalidateQueries({ queryKey: ["task", capture.body.parent_id] });
    qc.invalidateQueries({ queryKey: ["activity", capture.body.parent_id] });
  }
  // The line named a label that did not exist until now.
  const labels = qc.getQueryData<Label[]>(["labels"]);
  if (task?.label_ids.some((id) => !labels?.some((l) => l.id === id))) {
    qc.invalidateQueries({ queryKey: ["labels"] });
  }
}

/** Send what is waiting, oldest first. Stops at the first line the server cannot be
 * reached for, and tries again later. */
export async function sendWaiting(qc: QueryClient) {
  if (sending) return;
  sending = true;
  window.clearTimeout(timer);
  let late = 0;
  try {
    for (;;) {
      const me = owner(qc);
      const next = waiting().find((c) => c.owner === me && !c.refused);
      if (!next) break;
      try {
        const task = await api.quickAdd(next.body);
        saved(qc, next, task);
        if (Date.now() - next.at > WAITED_MS) late += 1;
        else if (!next.quiet) toast(`Added ${task.key}${next.where ? ` to ${next.where}` : ""}`);
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        if (status === 409) {
          saved(qc, next); // an earlier try got through
        } else if (status === 401) {
          break; // the page is leaving for the sign-in page; the line waits here
        } else if (status >= 400 && status < 500) {
          const refused = err instanceof Error ? err.message : "The server refused it";
          set((now) => now.map((c) => (c.id === next.id ? { ...c, refused } : c)));
          toast(`Not saved: ${refused}`, "error");
        } else {
          useOutbox.setState({ unreachable: true });
          const wait = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)];
          failures += 1;
          timer = window.setTimeout(() => void sendWaiting(qc), wait);
          break;
        }
      }
    }
  } finally {
    sending = false;
  }
  if (late) toast(late === 1 ? "Saved the item that was waiting" : `Saved ${late} waiting items`);
}

/** Keep a line and send it. Returns at once. */
export function capture(
  qc: QueryClient,
  line: Omit<Capture, "id" | "owner" | "at" | "body"> & { body: Omit<QuickAddIn, "id"> },
) {
  const me = owner(qc);
  if (!me) return;
  const id = crypto.randomUUID();
  set((now) => [...now, { ...line, id, owner: me, at: Date.now(), body: { ...line.body, id } }]);
  // Said once: after that the lines say it themselves, in the list.
  if (navigator.onLine === false && waiting().filter((c) => c.owner === me).length === 1) {
    toast("Kept on this device. Slate saves it when you are online.");
  }
  void sendWaiting(qc);
}

/** Throw a line away: one the server refused, or one no longer wanted. */
export const discard = drop;

/** Send what waited from an earlier visit, and again whenever the network may be back. */
export function watchOutbox(qc: QueryClient) {
  const send = () => void sendWaiting(qc);
  const seen = () => document.visibilityState === "visible" && send();
  const other = (e: StorageEvent) => e.key === KEY && useOutbox.setState({ captures: kept() });
  // Any answer from the server means it can be reached again: do not wait for the timer.
  const answered = qc.getQueryCache().subscribe((e) => {
    if (e.type !== "updated" || e.action.type !== "success" || e.action.manual) return;
    if (useOutbox.getState().unreachable) send();
  });
  window.addEventListener("online", send);
  document.addEventListener("visibilitychange", seen);
  window.addEventListener("storage", other);
  send();
  return () => {
    window.removeEventListener("online", send);
    document.removeEventListener("visibilitychange", seen);
    window.removeEventListener("storage", other);
    answered();
    window.clearTimeout(timer);
  };
}
