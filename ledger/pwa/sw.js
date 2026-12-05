/*
 * The phone build's service worker. Template: after the build, vite.config.ts
 * fills in VERSION (a hash of every file it lists) and PRECACHE (those files,
 * relative to this script) and writes the result to sw.js.
 *
 * It does one thing: keep the app shell on the device so the ledger opens and
 * works with no network after the first visit. Precache on install, serve the
 * shell cache-first, drop older shells on activate.
 *
 * It never touches the cloud API. Requests outside the precached shell -- the
 * relay under /api/v1, anything on another origin -- go to the network
 * untouched, so a sync is never answered from a cache and "last synced" can
 * only mean the relay actually answered.
 *
 * Updating: a new build has a new VERSION, so the browser installs the new
 * worker beside the old one; it takes over at once (skipWaiting + claim) and
 * the next launch loads the new shell. The launch that found the update still
 * ran the old one, which is the usual cost of cache-first.
 */
const VERSION = "__VERSION__";
const CACHE = `ledger-shell-${VERSION}`;
const PRECACHE = __PRECACHE__;

const scope = new URL(self.registration.scope);
const shellUrls = new Set(PRECACHE.map((p) => new URL(p, scope).href));
const indexUrl = new URL("./index.html", scope).href;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((p) => new Request(new URL(p, scope), { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k.startsWith("ledger-shell-") && k !== CACHE)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== scope.origin) return;

  // Opening the app (any path inside the scope): the cached shell.
  if (req.mode === "navigate" && url.href.startsWith(scope.href)) {
    event.respondWith(
      caches.match(indexUrl).then((hit) => hit || fetch(req)),
    );
    return;
  }

  const href = url.origin + url.pathname;
  if (!shellUrls.has(href)) return;                 // not ours: straight to the network
  event.respondWith(caches.match(href).then((hit) => hit || fetch(req)));
});
