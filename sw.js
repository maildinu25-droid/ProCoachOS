// ProCoach OS service worker.
//
// Purpose: let the app's own shells load when there's genuinely no network
// connection — e.g. mid-session at a ground with no signal. This covers the
// main app plus the three Analysis Tools (Pitch Map, Batting Map, Live
// Session), since a coach is just as likely, maybe more likely, to open one
// of those specifically during a session with patchy signal. Each of these
// already works offline once loaded (local data, no live dependency) — this
// only solves "can the page itself load in the first place."
//
// Strategy: network-first, cache as fallback only. Every load with a real
// connection always fetches the current file fresh from the server; the
// cached copy is only ever used when the network request genuinely fails.
// This is the opposite of cache-first on purpose — cache-first would be
// faster, but risks silently serving a stale version indefinitely, which is
// exactly the staleness problem the app's own in-app refresh button exists
// to fix. A service worker cache doesn't expire on its own the way a normal
// browser HTTP cache does, so getting this direction right matters.
//
// Versioning: CACHE_VERSION is bumped on meaningful releases. On activation,
// any cache from an older version is deleted automatically, so an update
// doesn't leave a stale cache lingering for someone who hasn't opened the
// app in a while.

const CACHE_VERSION = "procoachos-v223";

// Every real, installable shell this service worker covers. Each entry's
// filename is also what the fetch handler matches request URLs against, and
// what a failed shell falls back to caching-wise — matched to its OWN
// cached copy, never a different tool's shell.
const SHELL_FILES = ["app.html", "pitchmap.html", "battingmap.html", "livesession.html", "scorer.html", "video.html"];

const PRECACHE_URLS = [
  ...SHELL_FILES.map((f) => `./${f}`),
  // app.html's font stack
  "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Sora:wght@600;700;800&display=swap",
  // the Analysis Tools' shared font stack
  "https://fonts.googleapis.com/css2?family=Poppins:wght@600;700;800&family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => {
      // Best-effort — a font or a page itself failing to precache shouldn't
      // block installation; the fetch handler still falls back to whatever's
      // genuinely available at request time.
      return Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url)));
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_VERSION)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;

  // Only handle GET requests for our own shells and the font assets they
  // need — never intercept anything else (the booking Worker's API calls,
  // the QR code image, etc.), so those always behave exactly as if no
  // service worker were present at all.
  if (req.method !== "GET") return;
  const matchedShell = SHELL_FILES.find((f) => req.url.includes(`/${f}`));
  const isFontAsset = req.url.startsWith("https://fonts.googleapis.com") || req.url.startsWith("https://fonts.gstatic.com");
  if (!matchedShell && !isFontAsset) return;

  event.respondWith(
    fetch(req)
      .then((networkResponse) => {
        // Network succeeded — this is always the current, correct version,
        // so use it, and refresh the cache with this latest copy for next
        // time the network genuinely isn't available.
        const copy = networkResponse.clone();
        caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
        return networkResponse;
      })
      .catch(() => {
        // Network genuinely failed — fall back to whatever's cached. For a
        // shell page specifically, fall back to THAT SAME shell's own plain
        // entry even if this exact URL (with its own cache-busting query
        // string, if the refresh button was used) was never itself cached —
        // never a different tool's shell.
        return caches.match(req).then((cached) => {
          if (cached) return cached;
          if (matchedShell) return caches.match(`./${matchedShell}`);
          return undefined;
        });
      })
  );
});

// --- Push notifications ---
// A push arriving carries the exact { title, body, url } payload the
// booking Worker encrypted and sent — display it, and route a tap on it
// to the right page rather than just opening the app's front door.
// Daily nudges: the server sends a plain { nudge: "m"|"e" } push. The wording
// is chosen HERE, from a tiny summary the app keeps in IndexedDB, so session
// details never leave the phone. If the summary is missing, the server's
// generic wording is shown instead.
function nudgeRead() {
  return new Promise((res) => {
    try {
      const rq = indexedDB.open("coachbook_idb", 1);
      // Same schema the app creates, in case a push ever arrives before the app has run.
      rq.onupgradeneeded = (e) => { const d = e.target.result; if (!d.objectStoreNames.contains("profiles")) d.createObjectStore("profiles"); };
      rq.onerror = () => res(null);
      rq.onsuccess = () => {
        try {
          const d = rq.result;
          const g = d.transaction("profiles", "readonly").objectStore("profiles").get("nudge_snapshot");
          g.onsuccess = () => { d.close(); res(g.result || null); };
          g.onerror = () => { d.close(); res(null); };
        } catch (e) { res(null); }
      };
    } catch (e) { res(null); }
  });
}
function nudgeFmt(t) {
  if (!t || !/^\d{2}:\d{2}/.test(t)) return "";
  const [h, m] = t.slice(0, 5).split(":").map(Number);
  return (h % 12 || 12) + ":" + String(m).padStart(2, "0") + " " + (h >= 12 ? "PM" : "AM");
}
function nudgeText(kind, snap) {
  const d = new Date();
  const today = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const todays = snap.s.filter((x) => x.d === today).sort((a, b) => String(a.t).localeCompare(String(b.t)));
  const enc = (id) => "./app.html#nudge=" + id;
  if (kind === "m") {
    if (todays.length === 1) {
      const x = todays[0], t = nudgeFmt(x.t);
      return { title: "Session today" + (t ? " · " + t : ""), body: x.n + ". Open your plan.", url: enc("plan:" + encodeURIComponent(x.id)) };
    }
    if (todays.length > 1) {
      const times = todays.map((x) => nudgeFmt(x.t)).filter(Boolean);
      return { title: todays.length + " sessions today", body: (times.length ? times.join(", ") + ". " : "") + "Open your plan.", url: enc("sessions") };
    }
    return { title: "Nothing planned today", body: "Rest day, or a session to plan? Tap to plan one.", url: enc("new") };
  }
  const pend = todays.filter((x) => !x.r);
  if (pend.length === 1) return { title: "Reflect on today's session", body: pend[0].n + " isn't reflected yet. It takes 2 minutes.", url: enc("reflect:" + encodeURIComponent(pend[0].id)) };
  if (pend.length > 1) return { title: "Reflect on today's sessions", body: pend.length + " sessions aren't reflected yet.", url: enc("reflect:" + encodeURIComponent(pend[0].id)) };
  return { title: "All caught up", body: todays.length ? "Today's reflections are done. See you tomorrow." : "No session today, so nothing to reflect on.", url: enc("home") };
}

self.addEventListener("push", (event) => {
  let data = { title: "ProCoach OS", body: "You have a new notification.", url: "./app.html" };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch (e) {}
  event.waitUntil((async () => {
    if (data.nudge) {
      try {
        const snap = await nudgeRead();
        const t = snap && snap.v === 1 && Array.isArray(snap.s) ? nudgeText(data.nudge, snap) : null;
        if (t) { data.title = t.title; data.body = t.body; data.url = t.url; }
      } catch (e) {}
    }
    await self.registration.showNotification(data.title, {
      body: data.body,
      icon: "icon-192.png",
      badge: "icon-192.png",
      tag: data.nudge ? "pcos-nudge-" + data.nudge : undefined,
      data: { url: data.url || "./app.html", nudge: !!data.nudge },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const nd = event.notification.data || {};
  const targetUrl = new URL(nd.url || "./app.html", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      // Prefer focusing an already-open tab over opening a duplicate one.
      for (const client of clients) {
        if (client.url.includes("app.html") && "focus" in client) {
          if (nd.nudge) {
            // Daily nudge: tell the open app where to go instead of reloading it.
            client.postMessage({ type: "nudge", hash: targetUrl.split("#nudge=")[1] || "home" });
            return client.focus();
          }
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
