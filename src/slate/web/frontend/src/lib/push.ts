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

/** The VAPID key, or null when this server sends no notifications. */
export async function pushKey(): Promise<string | null> {
  try {
    return (await api.pushConfig()).public_key;
  } catch {
    return null;
  }
}

async function registration(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  return navigator.serviceWorker.ready;
}

export async function pushState(): Promise<PushState> {
  if (iOS() && !standalone()) return "needs_home_screen";
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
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

/** Subscribe (asking permission when needed) and tell the server where to send. */
async function subscribe(key: string): Promise<void> {
  const reg = await registration();
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes(key),
    }));
  await api.savePushDevice(sub.toJSON());
}

export async function enablePush(key: string): Promise<PushState> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "blocked" : "off";
  await subscribe(key);
  return "on";
}

export async function disablePush(): Promise<void> {
  const reg = await navigator.serviceWorker.getRegistration("/");
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await api.removePushDevice(sub.endpoint);
  await sub.unsubscribe();
}

/**
 * Register this device again on every launch and every return to the app, when
 * notifications are allowed: iOS can drop a subscription without telling the page.
 */
export function usePushResync(signedIn: boolean) {
  useEffect(() => {
    if (!signedIn || !supported()) return;
    const resync = async () => {
      if (Notification.permission !== "granted" || document.visibilityState !== "visible") return;
      const key = await pushKey();
      if (key) await subscribe(key).catch(() => undefined);
    };
    void resync();
    document.addEventListener("visibilitychange", resync);
    return () => document.removeEventListener("visibilitychange", resync);
  }, [signedIn]);
}
