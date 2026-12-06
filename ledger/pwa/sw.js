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
 * Updating. The asset names are fixed (assets/app.js), so the cache is keyed
 * by VERSION, which is a hash of every precached file's bytes: any change to
 * any file is a new cache, and an unchanged build is the same one.
 *
 *   - First install (nothing controls the page yet): activate at once and
 *     claim the open page, so the very next launch is served from the cache
 *     even with no network.
 *   - An update (an older worker is active): precache beside it, then WAIT.
 *     The page sees the waiting worker, shows "New version available", and
 *     only when the person taps Reload does it post SKIP_WAITING; the page
 *     reloads on controllerchange. So a new version never swaps the code
 *     under a scan in progress, and never silently loses the race against
 *     the next reload either.
 *   - Activate deletes every older shell cache, including the pre-banner
 *     generation's "ledger-shell-*" ones.
 *
 * One transition case: a worker from before the update banner existed is
 * paired with pages that cannot show it. If the active worker is one of
 * those (no "ledger-app-*" cache exists yet), the new worker takes over at
 * once as that generation did, rather than waiting behind pages that will
 * never ask it to.
 */
const VERSION = "__VERSION__";
const PREFIX = "ledger-app-";
const LEGACY_PREFIX = "ledger-shell-";
const CACHE = `${PREFIX}${VERSION}`;
const PRECACHE = __PRECACHE__;

const scope = new URL(self.registration.scope);
const shellUrls = new Set(PRECACHE.map((p) => new URL(p, scope).href));
const indexUrl = new URL("./index.html", scope).href;

/** How long a navigation the cache cannot answer may wait on the network. */
const NAVIGATION_NETWORK_MS = 4000;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(PRECACHE.map((p) => new Request(new URL(p, scope), { cache: "reload" })));
    const keys = await caches.keys();
    const updateAware = keys.some((k) => k.startsWith(PREFIX) && k !== CACHE);
    if (!self.registration.active || !updateAware) await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((k) => (k.startsWith(PREFIX) || k.startsWith(LEGACY_PREFIX)) && k !== CACHE)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

/** The network, but never longer than `ms`: a dead or captive network must not hold a launch. */
function networkWithin(req, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("network timeout")), ms);
    fetch(req).then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== scope.origin) return;

  // Opening the app (any path inside the scope): the cached shell. Looked up
  // in this version's cache only, so a launch never mixes an old index.html
  // with new assets.
  if (req.mode === "navigate" && url.href.startsWith(scope.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(indexUrl);
      if (hit) return hit;
      try {
        return await networkWithin(req, NAVIGATION_NETWORK_MS);
      } catch {
        const any = await caches.match(indexUrl);
        return any || Response.error();
      }
    })());
    return;
  }

  const href = url.origin + url.pathname;
  if (!shellUrls.has(href)) return;                 // not ours: straight to the network
  event.respondWith(
    caches.open(CACHE)
      .then((cache) => cache.match(href))
      .then((hit) => hit || fetch(req)),
  );
});
