#!/usr/bin/env node
/**
 * Serve the phone build the way production does, for local checks and e2e-pwa.
 *
 * Production (vercel.json): the cloud app's origin serves dist-pwa at /ledger/
 * and rewrites /api/v1/* to the backend, so the phone app and the relay share
 * one origin. This does the same on localhost, which browsers treat as a
 * secure context, so the service worker registers over plain http here.
 *
 *   node scripts/serve-pwa.mjs [--port 4173] [--backend http://127.0.0.1:8000] [--dir dist-pwa]
 */
import { createServer, request as httpRequest } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const port = Number(args.port ?? 4173);
const backend = new URL(args.backend ?? "http://127.0.0.1:8000");
const root = resolve(fileURLToPath(new URL("..", import.meta.url)), args.dir ?? "dist-pwa");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
};

function proxy(req, res) {
  const upstream = httpRequest({
    hostname: backend.hostname, port: backend.port, method: req.method, path: req.url,
    headers: { ...req.headers, host: backend.host },
  }, (up) => { res.writeHead(up.statusCode ?? 502, up.headers); up.pipe(res); });
  upstream.on("error", () => { res.writeHead(502, { "content-type": "application/json" }); res.end('{"detail":"backend unreachable"}'); });
  req.pipe(upstream);
}

async function file(res, path, status = 200) {
  const body = await readFile(path);
  res.writeHead(status, {
    "content-type": TYPES[extname(path)] ?? "application/octet-stream",
    // As on Vercel: revalidate everything; the service worker is the cache.
    "cache-control": "no-cache",
  });
  res.end(body);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname.startsWith("/api/")) return proxy(req, res);
  if (url.pathname === "/" || url.pathname === "/ledger") {
    res.writeHead(302, { location: "/ledger/" });
    return res.end();
  }
  if (!url.pathname.startsWith("/ledger/")) { res.writeHead(404); return res.end("not found"); }
  const rel = normalize(decodeURIComponent(url.pathname.slice("/ledger/".length))).replace(/^(\.\.[/\\])+/, "");
  const target = join(root, rel);
  if (!target.startsWith(root)) { res.writeHead(403); return res.end(); }
  try {
    if ((await stat(target)).isFile()) return await file(res, target);
  } catch { /* fall through to the app shell */ }
  // Any other path under /ledger/ is the app (the vercel.json rewrite).
  try { await file(res, join(root, "index.html")); } catch { res.writeHead(500); res.end("build dist-pwa first"); }
}).listen(port, "127.0.0.1", () => {
  console.log(`phone build at http://localhost:${port}/ledger/  (api -> ${backend.origin})`);
});
