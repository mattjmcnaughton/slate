// Slate's service worker: reminders (ported from koach and aleph), and the app's
// shell kept on the device so Slate opens without waiting for the network.
//
// The shell is the page and its hashed files under /assets/. A page load asks the
// server first, so a new release shows at once, and falls back to the copy kept here
// when the server does not answer within a few seconds or the device is offline.
// Nothing under /api is ever kept or answered from here: what you see is the server's
// data, or what the page itself remembered (lib/persist.ts).
//
// A push carries the declarative Web Push format (`web_push: 8030`); anything else is
// ignored, and a tap only ever opens a page of Slate itself.
const SHELL = "slate-shell-v1";
const PAGE = "/";
/** Paths the server owns. Mirrors BACKEND_PREFIXES in web/serve.py. */
const SERVER = [
  "/api/",
  "/auth/",
  "/oauth/",
  "/.well-known/",
  "/mcp",
  "/docs",
  "/openapi.json",
  "/healthz",
  "/readyz",
];
/** How long a page load waits for the server before using the kept copy. */
const PAGE_WAIT_MS = 3000;
/** Hashed files kept: a few releases' worth. The oldest go first. */
const MAX_ASSETS = 80;

async function page(request) {
  const cache = await caches.open(SHELL);
  const kept = await cache.match(PAGE);
  const fresh = fetch(request).then(async (response) => {
    if (response.ok) await cache.put(PAGE, response.clone());
    // A server error while a kept copy exists: open on the copy instead. A redirect is
    // the browser's to follow.
    else if (kept && response.type !== "opaqueredirect") throw new Error(`page ${response.status}`);
    return response;
  });
  if (!kept) return fresh;
  fresh.catch(() => {}); // it may still land after the kept copy was used
  const late = new Promise((resolve) => setTimeout(() => resolve(kept), PAGE_WAIT_MS));
  return Promise.race([fresh, late]).catch(() => kept);
}

async function asset(request) {
  const cache = await caches.open(SHELL);
  const kept = await cache.match(request);
  if (kept) return kept;
  const response = await fetch(request);
  if (response.ok) {
    await cache.put(request, response.clone());
    const keys = (await cache.keys()).filter((k) => new URL(k.url).pathname !== PAGE);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(old);
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(asset(request));
  } else if (request.mode === "navigate" && !SERVER.some((p) => url.pathname.startsWith(p))) {
    event.respondWith(page(request));
  }
});

function sameOrigin(value) {
  if (typeof value !== "string" || !value || value.length > 4096) return null;
  try {
    const url = new URL(value, self.location.origin);
    if (url.origin !== self.location.origin || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function parse(data) {
  try {
    const message = data.json();
    const n = message.notification;
    if (message.web_push !== 8030 || !n || typeof n !== "object") return null;
    if (typeof n.title !== "string" || !n.title || n.title.length > 256) return null;
    if (typeof n.body !== "string" || n.body.length > 2048) return null;
    if (n.tag !== undefined && (typeof n.tag !== "string" || n.tag.length > 256)) return null;
    const navigate = sameOrigin(n.navigate);
    return navigate ? { ...n, navigate } : null;
  } catch {
    return null;
  }
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  const n = event.data ? parse(event.data) : null;
  if (!n) return;
  event.waitUntil(
    self.registration.showNotification(n.title, {
      body: n.body,
      tag: n.tag,
      lang: n.lang,
      icon: "/icon-192.png",
      data: { navigate: n.navigate },
    }),
  );
});

async function openOrFocus(url) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const open =
    windows.find((c) => sameOrigin(c.url) === url) ?? windows.find((c) => sameOrigin(c.url));
  if (open) {
    try {
      const navigated = await open.navigate(url);
      if (navigated) {
        await navigated.focus();
        return;
      }
    } catch {
      // The window went away after matchAll; open a new one below.
    }
  }
  await self.clients.openWindow(url);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = sameOrigin(event.notification.data?.navigate) ?? `${self.location.origin}/today`;
  event.waitUntil(openOrFocus(url));
});
