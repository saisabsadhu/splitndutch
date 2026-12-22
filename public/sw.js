// Service worker: makes SplitnDutch installable and quick to open.
// - Pages and files come from the network when online, from the cache when offline.
// - Trip data (GET /api/...) is network-first, with the last copy shown when offline
//   or when the network is too slow (patchy mobile data in the hills).
// - Changes (POST/PUT/DELETE) always go to the network; the app keeps new entries on the phone while offline.
const SHELL = "snd-shell-v12";
const DATA = "snd-data-v2";
const FILES = ["/", "/app.js", "/style.css", "/icon.svg", "/icon-192.png", "/manifest.webmanifest"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== DATA).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

// Wait for the network up to `ms`, then use the saved copy if there is one (the network answer still updates the cache).
function networkFirst(req, cacheName, key, ms, fallback) {
  const net = fetch(req).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      caches.open(cacheName).then((c) => c.put(key, copy));
    }
    return res;
  });
  const slow = new Promise((_, reject) => setTimeout(() => reject(new Error("slow")), ms));
  return Promise.race([net, slow]).catch(() => caches.match(key).then((hit) => hit ?? net.catch(fallback)));
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;

  if (url.pathname.startsWith("/api/")) {
    if (url.pathname.startsWith("/api/auth/") || url.pathname.includes("/receipts/") || url.pathname.endsWith(".csv")) return;
    const offline = () => new Response(JSON.stringify({ error: "You're offline and this hasn't been opened on this phone before" }), { status: 503, headers: { "Content-Type": "application/json" } });
    e.respondWith(networkFirst(req, DATA, req, 6000, offline));
    return;
  }

  // Pages and static files: network first (so a new version shows up at once), cache when offline.
  const key = req.mode === "navigate" ? "/" : req;
  e.respondWith(networkFirst(req, SHELL, key, 4000, () => Response.error()));
});

// Phone notifications: the push is empty, so fetch the newest notification and show it.
self.addEventListener("push", (e) => {
  e.waitUntil(
    fetch("/api/notifications", { credentials: "same-origin", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((data) => {
        const n = data?.items?.find((x) => !x.read) ?? data?.items?.[0];
        const more = data?.unread > 1 ? ` (+${data.unread - 1} more)` : "";
        return self.registration.showNotification("SplitnDutch", {
          body: n ? n.text + more : "You have a new update on a trip",
          icon: "/icon-192.png",
          badge: "/icon-192.png",
          tag: "snd-update",
          renotify: true,
          data: { url: n?.trip_id ? `/t/${n.trip_id}` : "/" },
        });
      }),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = e.notification.data?.url ?? "/";
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      const open = list.find((c) => new URL(c.url).origin === location.origin);
      if (open) return open.focus().then((c) => c.navigate(url));
      return self.clients.openWindow(url);
    }),
  );
});
