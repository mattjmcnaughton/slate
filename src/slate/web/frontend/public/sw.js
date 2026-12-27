// Slate's service worker: reminders only (ported from koach and aleph). It caches
// nothing, so the app always loads from the server. A push carries the
// declarative Web Push format (`web_push: 8030`); anything else is ignored, and
// a tap only ever opens a page of Slate itself.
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
