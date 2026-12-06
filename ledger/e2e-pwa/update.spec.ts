import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PHONE, shot, signIn } from "./helpers.ts";

/**
 * A new deploy reaches a phone that already has the app.
 *
 * The phone build's asset names are fixed (assets/app.js), so this is the
 * case that broke in production: a browser that had the old version kept
 * showing it across reloads. Here build A is served and opened, then the same
 * folder is changed into build B in place, the way a deploy replaces files:
 * a different app.js and a new service worker version. The running page must
 * offer "New version available", must not swap itself, and must load B on
 * Reload, leaving one shell cache behind.
 *
 * Served by its own copy of scripts/serve-pwa.mjs on a folder this test owns,
 * so changing files cannot disturb the other specs. No backend is needed.
 */
const LEDGER = fileURLToPath(new URL("..", import.meta.url));
const PORT = Number(process.env.E2E_UPDATE_PORT ?? 4181);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const MARK_A = "Type your name to begin.";
const MARK_B = "Type your name to begin (build B).";

let dir = "";
let server: ChildProcess | null = null;

test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ledger-update-"));
  cpSync(join(LEDGER, "dist-pwa"), dir, { recursive: true });
  expect(readFileSync(join(dir, "assets", "app.js"), "utf8")).toContain(MARK_A);
  server = spawn(process.execPath, [
    join(LEDGER, "scripts", "serve-pwa.mjs"), "--port", String(PORT), "--backend", "http://127.0.0.1:9", "--dir", dir,
  ], { stdio: "ignore" });
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { if ((await fetch(`${ORIGIN}/ledger/`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error("update test server did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
});

test.afterAll(() => {
  server?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Turn the served folder into build B: new app.js bytes, new worker version. */
function deployBuildB() {
  const app = join(dir, "assets", "app.js");
  writeFileSync(app, readFileSync(app, "utf8").replace(MARK_A, MARK_B));
  const sw = join(dir, "sw.js");
  const text = readFileSync(sw, "utf8");
  const next = text.replace(/const VERSION = "([0-9a-f]+)";/, (_, v: string) => `const VERSION = "${v.split("").reverse().join("")}";`);
  expect(next).not.toBe(text);
  writeFileSync(sw, next);
}

test("a new version is offered, never forced, and Reload loads it", async ({ browser }) => {
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => { throw new Error(`uncaught page error: ${e.message}`); });

  // Build A, first visit: the worker installs and claims the page with no banner.
  await page.goto(`${ORIGIN}/ledger/`);
  await expect(page.getByText(MARK_A)).toBeVisible();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { polling: 100, timeout: 15_000 });
  await expect(page.getByTestId("update-available")).toHaveCount(0);

  deployBuildB();

  // The next launch is still served build A from the cache (cache-first), and
  // its launch check finds B, which installs and waits.
  await page.reload();
  await expect(page.getByText(MARK_A)).toBeVisible();
  const banner = page.getByTestId("update-available");
  await expect(banner).toBeVisible({ timeout: 15_000 });
  await expect(banner).toContainText("New version available");
  const reload = page.getByTestId("update-reload");
  const box = await reload.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  expect(box!.width).toBeGreaterThanOrEqual(44);
  await shot(page, "pwa-update-banner-name-gate");

  // Nothing swaps under the person: sign in, scan, and it is still build A.
  await signIn(page, "uma");
  await expect(page.getByTestId("update-available")).toBeVisible();
  await page.getByLabel("scan input").fill("LOC-BACK-A1");
  await page.getByRole("button", { name: "Record scan", exact: true }).click();
  await expect(page.locator("[data-scan-result]")).toContainText("Armed");
  await shot(page, "pwa-update-banner-app");
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => Boolean(r?.waiting)))).toBe(true);

  // Reload: SKIP_WAITING, controllerchange, one reload into build B.
  await Promise.all([
    page.waitForEvent("load", { timeout: 15_000 }),
    page.getByTestId("update-reload").click(),
  ]);
  await expect(page.getByText(MARK_B)).toBeVisible();
  await expect(page.getByTestId("update-available")).toHaveCount(0);
  await shot(page, "pwa-update-after-reload");

  // Exactly one shell cache is left: the old version's was deleted on activate.
  const caches = await page.evaluate(() => caches.keys());
  expect(caches.filter((k) => k.startsWith("ledger-"))).toHaveLength(1);

  // And B is what opens with no network.
  await ctx.setOffline(true);
  await page.reload();
  await expect(page.getByText(MARK_B)).toBeVisible();
  await ctx.close();
});
