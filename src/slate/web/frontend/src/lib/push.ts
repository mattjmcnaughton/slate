// Reminders over Web Push: the service worker, this browser's subscription, and its state.
// Ported from koach and aleph. On an iPhone, push works only once Slate is added to the
// Home Screen and opened from there.
import { useEffect } from "react";
import { api } from "./api";

export type PushState =
  | "unsupported" // no service worker or Push API in this browser
  | "needs_home_screen" // an iPhone or iPad Safari tab
  | "blocked" // the person denied notifications for Slate
  | "off"
  | "on";

const supported = () =>
  typeof window !== "undefined" &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

const standalone = () =>
  window.matchMedia?.("(display-mode: standalone)").matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

const iOS = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

// Which account turned reminders on in this browser, and when its subscription was last
// sent to the server. Browser permission outlives both "Turn off" and signing out, so
// permission alone must never be read as "this person wants reminders here".
const OWNER = "slate-push-user";
const SAVED = "slate-push-saved";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private mode: reminders still work for this session.
  }
}

/** The VAPID key, or null when this server sends no notifications. */
let knownKey: string | undefined;

export async function pushKey(): Promise<string | null> {
  if (knownKey) return knownKey;
  try {
    knownKey = (await api.pushConfig()).public_key;
    return knownKey;
  } catch {
    return null;
  }
}

async function registration(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  return navigator.serviceWorker.ready;
}

export async function pushState(userId?: string): Promise<PushState> {
  if (iOS() && !standalone()) return "needs_home_screen";
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  // Someone else's reminders in this browser are not this account's.
  const owner = read(OWNER);
  if (owner !== null && userId && owner !== userId) return "off";
  const reg = await navigator.serviceWorker.getRegistration("/");
  return (await reg?.pushManager.getSubscription()) ? "on" : "off";
}

function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  const b64 = (key + "=".repeat((4 - (key.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * Subscribe and tell the server where to send. The server is told once a day per
 * subscription, not on every return to the app: each save is a database write.
 */
async function subscribe(key: string, force = false): Promise<void> {
  const reg = await registration();
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes(key),
    }));
  const stamp = `${sub.endpoint} ${new Date().toISOString().slice(0, 10)}`;
  if (!force && read(SAVED) === stamp) return;
  await api.savePushDevice(sub.toJSON());
  write(SAVED, stamp);
}

export async function enablePush(key: string, userId: string): Promise<PushState> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "blocked" : "off";
  await subscribe(key, true);
  write(OWNER, userId);
  return "on";
}

/** Stop reminders to this browser. `forget` also clears who turned them on (Turn off). */
export async function disablePush(forget = true): Promise<void> {
  if (forget) write(OWNER, null);
  write(SAVED, null);
  if (!supported()) return;
  const reg = await navigator.serviceWorker.getRegistration("/");
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  try {
    await api.removePushDevice(sub.endpoint);
  } finally {
    // Off in this browser even when the server was not reached; a send to the
    // dead subscription then removes it there too.
    await sub.unsubscribe();
  }
}

/**
 * Keep this device registered, on launch and on each return to the app, for the account
 * that turned reminders on here: iOS can drop a subscription without telling the page.
 */
export function usePushResync(userId: string | undefined) {
  useEffect(() => {
    if (!userId || !supported()) return;
    const resync = async () => {
      if (Notification.permission !== "granted" || document.visibilityState !== "visible") return;
      let owner = read(OWNER);
      if (owner === null) {
        // Turned on before Slate kept track of who did: a live subscription is theirs.
        const reg = await navigator.serviceWorker.getRegistration("/");
        if (!(await reg?.pushManager.getSubscription())) return;
        write(OWNER, userId);
        owner = userId;
      }
      if (owner !== userId) return;
      const key = await pushKey();
      if (key) await subscribe(key).catch(() => undefined);
    };
    void resync();
    document.addEventListener("visibilitychange", resync);
    return () => document.removeEventListener("visibilitychange", resync);
  }, [userId]);
}
