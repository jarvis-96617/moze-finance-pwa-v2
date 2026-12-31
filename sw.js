const CACHE_PREFIX = "finance-pwa-v2-";
const CACHE_NAME = CACHE_PREFIX + "10";
const CDN_CACHE = "finance-cdn-v2";
const CORE_ASSETS = [
  "./index.html",
  "./manifest.json",
  "./js/utils.js?v=3",
  "./js/core.js?v=6",
  "./quick-entry.js?v=47",
  "./stage3-addons.js?v=49",
  "./features.js?v=9",
  "./modern-theme.css?v=25",
  "./themes.css?v=3",
  "./responsive-shell.css?v=5",
  "./themes.js?v=1",
  "./layout.js?v=6",
  "./push-config.js?v=1",
  "./tailwind.css?v=1",
  "./icon-192x192.png",
  "./icon-512x512.png"
];

const CDN_ASSETS = [
  { url: "https://unpkg.com/lucide@0.460.0/dist/umd/lucide.min.js", mode: "no-cors" },
  { url: "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js", mode: "cors" },
  { url: "https://www.gstatic.com/firebasejs/10.9.0/firebase-auth.js", mode: "cors" },
  { url: "https://www.gstatic.com/firebasejs/10.9.0/firebase-firestore.js", mode: "cors" }
];

function isCdn(url) {
  return url.hostname === "unpkg.com" ||
    (url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/"));
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cdn = await caches.open(CDN_CACHE);
    await Promise.all([
      ...CORE_ASSETS.map(async (asset) => {
        try {
          const res = await fetch(asset, { cache: "reload" });
          if (res && res.ok) await cache.put(asset, res);
        } catch (e) {}
      }),
      ...CDN_ASSETS.map(async (a) => {
        try {
          const res = await fetch(a.url, { mode: a.mode });
          if (res && (res.ok || res.type === "opaque")) await cdn.put(a.url, res);
        } catch (e) {}
      })
    ]);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

const NAV_KEY = new URL("./index.html", self.registration.scope).href;

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (isCdn(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const hit = await cache.match(req);
      const net = fetch(req).then((res) => {
        if (res && (res.ok || res.type === "opaque")) cache.put(req, res.clone());
        return res;
      }).catch(() => null);
      if (hit) { event.waitUntil(net); return hit; }
      return (await net) || Response.error();
    })());
    return;
  }

  if (
    url.hostname.includes("googleapis.com") ||
    url.hostname.includes("gstatic.com") ||
    url.hostname.includes("er-api.com") ||
    url.hostname.includes("script.google.com")
  ) {
    return;
  }

  if (url.origin === location.origin) {
    const isNav = req.mode === "navigate" || url.pathname.endsWith("/") || url.pathname.endsWith("/index.html");
    const key = isNav ? NAV_KEY : req;
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      // P2-2：HTML 導覽改用 Network-First（2.5 秒逾時回退快取），避免發版瞬間舊 index.html 混載新模組造成版本錯位
      if (isNav) {
        try {
          const netRes = await Promise.race([
            fetch(req, { cache: "no-cache" }).then((res) => {
              if (!res || !res.ok) throw new Error("bad-nav");
              cache.put(NAV_KEY, res.clone());
              return res;
            }),
            new Promise((_, rej) => setTimeout(() => rej(new Error("nav-timeout")), 2500))
          ]);
          return netRes;
        } catch (e) {
          const navFallback = await cache.match(NAV_KEY);
          if (navFallback) return navFallback;
          const anyNav = await caches.match(NAV_KEY);
          if (anyNav) return anyNav;
          return Response.error();
        }
      }

      const hit = await cache.match(key);
      const update = fetch(req).then((res) => {
        if (res && res.ok) cache.put(key, res.clone());
        return res;
      }).catch(() => null);
      if (hit) { event.waitUntil(update); return hit; }
      try {
        const res = await Promise.race([
          update.then((r) => { if (!r) throw new Error("net"); return r; }),
          new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000))
        ]);
        return res;
      } catch (e) {
        const matched = await caches.match(req, { ignoreSearch: true });
        if (matched) return matched;
        return Response.error();
      }
    })());
  }
});

// ===== 手機推播（Web Push） =====
self.addEventListener("push", (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { title: "財務管家", body: event.data ? event.data.text() : "" }; }
  event.waitUntil(self.registration.showNotification(d.title || "財務管家", {
    body: d.body || "",
    icon: "./icon-192x192.png",
    badge: "./icon-192x192.png",
    tag: d.tag || "finance",
    data: { url: d.url || "./index.html?src=push" }
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || "./index.html";
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ("focus" in c) return c.focus(); }
    return self.clients.openWindow(target);
  }));
});
