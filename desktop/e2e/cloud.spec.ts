import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  DESKTOP, launch, login, registerItem, removeRoot, tab, wedgeScan, type Instance,
} from "./fixtures.ts";
import { API_PORT, E2E_PASSWORD, E2E_USER } from "../playwright.cloud.config.ts";

/**
 * Cloud sync on the desktop program, against a local backend on PostgreSQL
 * (playwright.cloud.config.ts) -- never the production cloud.
 *
 *   1. The desktop scans with cloud sync off (no request at all), turns it on
 *      from the Sync tab, and a phone (the PWA build in a phone-sized
 *      context) pulls the row. The token stays in the main process.
 *   2. Both go offline; the desktop places, the phone checks out; both come
 *      back (the desktop syncs by itself on reconnecting); the place/take is
 *      in the conflict queue on both.
 *   3. Disconnect revokes the token at the relay, and the program is back to
 *      making no request at all.
 *
 * Along the way: the Sync tab and top bar say "cloud: off", "cloud: last
 * synced ...", "cloud: offline" honestly; every control is at least 44 px and
 * axe finds nothing on the Sync tab in light and dark; screenshots of each
 * state in both themes go to .playwright-mcp/.
 */
const BASE = `http://127.0.0.1:${API_PORT}/api/v1`;
const ORIGIN = `http://127.0.0.1:${API_PORT}`;
const GTIN = "00614141123452";
const ITEM = "NMC 21700 Cell";
const OUT = process.env.SCREENSHOT_DIR ?? join(DESKTOP, "..", ".playwright-mcp");
mkdirSync(OUT, { recursive: true });

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

interface CloudProbe { sent: string[]; refused: string[] }
const probe = (i: Instance) => i.app.evaluate(() => {
  const c = (globalThis as Record<string, unknown>).__ledgerCloud as CloudProbe;
  return { sent: [...c.sent], refused: [...c.refused] };
});
const setOffline = (i: Instance, off: boolean) => i.app.evaluate((_e, v) => {
  ((globalThis as Record<string, unknown>).__ledgerCloud as { forceOffline: boolean }).forceOffline = v;
}, off);

/** Give the desktop window keyboard focus back after the phone's browser had it, as a wedge scanner needs. */
async function focusDesktop(i: Instance) {
  await i.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    w.show(); w.focus(); w.webContents.focus();
  });
  await i.page.bringToFront();
  await tab(i.page, "scan");
  await i.page.getByLabel("scan input").click();
}

/** The page's own requests and the main process's refusals: both must stay empty. */
async function nothingRefusedOrLeaked(i: Instance) {
  expect(i.external, "requests the page made outside app://").toEqual([]);
  expect(await i.blocked(), "requests the main process refused").toEqual([]);
}

async function settle(page: Page) {
  await page.waitForTimeout(400);
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity));
}

/** ledger/e2e/ux.spec.ts's rules on the Sync tab: axe WCAG 2.1 AA clean, every button at least 44 px. */
async function auditSyncTab(page: Page, label: string) {
  await settle(page);
  // Legacy mode: axe runs in this page only; the default opens a second page, which Electron cannot.
  const result = await new AxeBuilder({ page }).setLegacyMode(true).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(result.violations.map((v) => `${label}: ${v.id} x${v.nodes.length} ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  for (const b of await page.getByTestId("cloud-sync").getByRole("button").all()) {
    const box = await b.boundingBox();
    expect(box!.height, `${label}: ${await b.textContent()}`).toBeGreaterThanOrEqual(44);
  }
}

/** The Sync tab in light and dark: screenshot and audit each, then back to light. */
async function shootSyncTab(i: Instance, user: string, state: string) {
  for (const theme of ["light", "dark"] as const) {
    await i.page.evaluate((t) => localStorage.setItem("ledger-theme", t), theme);
    await i.page.reload();
    await login(i.page, user);
    await tab(i.page, "sync");
    await expect(i.page.getByTestId("cloud-sync")).toHaveAttribute("data-cloud-state", state);
    await auditSyncTab(i.page, `${state} ${theme}`);
    await i.page.screenshot({ path: join(OUT, `desktop-cloud-${state}-${theme}.png`) });
  }
  await i.page.evaluate(() => localStorage.setItem("ledger-theme", "light"));
  await i.page.reload();
  await login(i.page, user);
}

// -- the phone ----------------------------------------------------------------

async function openPhone(browser: Browser): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => { throw new Error(`uncaught phone page error: ${e.message}`); });
  await page.goto("/ledger/");
  await page.waitForFunction(async () => Boolean((await navigator.serviceWorker.getRegistration())?.active), undefined, { timeout: 30_000 });
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 30_000 });
  await expect(page.getByTestId("record-story")).toContainText("stored on this device");
  await page.getByLabel("your name").fill("pat");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "scan", exact: true })).toBeVisible();
  return { ctx, page };
}

async function phoneScan(page: Page, value: string) {
  await tab(page, "scan");
  await page.getByLabel("scan input").fill(value);
  await page.getByRole("button", { name: "Record scan", exact: true }).click();
  await expect(page.locator("[data-scan-result]")).toBeVisible();
}

/** Press "Sync with cloud" (desktop or phone) and wait for that run to finish. */
async function syncCloud(page: Page) {
  await tab(page, "sync");
  const card = page.getByTestId("cloud-sync");
  const before = Number(await card.getAttribute("data-sync-runs"));
  await card.getByRole("button", { name: "Sync with cloud" }).click();
  await expect(card).toHaveAttribute("data-sync-runs", String(before + 1));
  await expect(card.getByRole("status")).toContainText("Synced:");
}

async function statusRows(page: Page): Promise<string[]> {
  await tab(page, "status");
  await expect(page.locator("tbody tr").first()).toBeVisible();
  return page.locator("tbody tr").allTextContents();
}

// -- the story ----------------------------------------------------------------

test.describe.serial("desktop and phone on the cloud relay", () => {
  let a: Instance;
  let phone: { ctx: BrowserContext; page: Page };
  let token = "";

  test.afterAll(async () => {
    await phone?.ctx.close().catch(() => undefined);
    if (a) { await a.close(); removeRoot(a.root); }
  });

  test("the desktop scans with cloud sync off, turns it on, and a phone pulls the row", async ({ browser }) => {
    a = await launch({ cloud: { base_url: BASE } });
    await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
    const { page } = a;
    await expect(page.getByTestId("record-story"))
      .toHaveText("The record is two CSV files next to the program. Nothing leaves this computer.");
    await login(page, "yash");
    await expect(page.getByTestId("cloud-badge")).toHaveText("cloud: off");

    // Offline work, exactly as before: nothing leaves.
    await registerItem(page, ITEM, GTIN);
    await tab(page, "scan");
    await wedgeScan(page, "LOC-BACK-A1");
    await wedgeScan(page, GTIN);
    await expect(page.locator("[data-scan-result]")).toContainText(ITEM);
    expect((await probe(a)).sent).toEqual([]);
    await nothingRefusedOrLeaked(a);

    await tab(page, "sync");
    await expect(page.getByTestId("cloud-sync")).toHaveAttribute("data-cloud-state", "off");
    await shootSyncTab(a, "yash", "off");

    // Connect once: username and password, then the password is gone.
    await tab(page, "sync");
    const card = page.getByTestId("cloud-sync");
    await card.getByLabel("Username or email").fill(E2E_USER);
    await card.getByLabel("Password").fill(E2E_PASSWORD);
    await card.getByLabel("Name for this computer").fill("Bench PC");
    await card.getByRole("button", { name: "Connect to cloud" }).click();
    await expect(card.getByText("Connected", { exact: true })).toBeVisible();
    await expect(card.getByRole("status")).toContainText("Synced: 3 row(s) up");
    await expect(page.getByTestId("cloud-badge")).toContainText("cloud: last synced");

    // The token is in config.ini, beside the ledgers; the password is not; the page never saw the token.
    const ini = readFileSync(join(a.root, "config.ini"), "utf8");
    token = /device_token = (ldt_\S+)/.exec(ini)?.[1] ?? "";
    expect(token).not.toBe("");
    expect(ini).not.toContain(E2E_PASSWORD);
    const seen = await page.evaluate(async () => JSON.stringify(
      await (window as unknown as { ledgerDesktop: { cloudStatus(): Promise<unknown> } }).ledgerDesktop.cloudStatus()));
    expect(seen).not.toContain("ldt_");
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("ldt_");

    // Only the configured origin, only from the main process.
    const { sent, refused } = await probe(a);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((l) => l.split(" ")[1].startsWith(`${ORIGIN}/api/v1/`))).toBe(true);
    expect(refused).toEqual([]);
    await nothingRefusedOrLeaked(a);

    // The name gate now says the cloud gets a copy.
    await page.getByRole("button", { name: "Change user" }).click();
    await expect(page.getByTestId("record-story")).toContainText("copied to the cloud whenever this computer is online");
    await login(page, "yash");

    // A phone pulls the desktop's scan.
    phone = await openPhone(browser);
    await tab(phone.page, "sync");
    const pc = phone.page.getByTestId("cloud-sync");
    await pc.getByLabel("Username or email").fill(E2E_USER);
    await pc.getByLabel("Password").fill(E2E_PASSWORD);
    await pc.getByLabel("Name for this phone").fill("Pat's phone");
    await pc.getByRole("button", { name: "Connect this phone" }).click();
    await expect(pc.getByText("Connected", { exact: true })).toBeVisible();
    await expect(pc.getByTestId("cloud-last-synced")).toContainText("Last synced to cloud");
    expect((await statusRows(phone.page))[0]).toContain("on-shelf-LOC-BACK-A1");

    await tab(page, "sync");
    await expect(page.getByTestId("cloud-sync")).toHaveAttribute("data-cloud-state", "online");
    await shootSyncTab(a, "yash", "online");
  });

  test("a place on the desktop and a checkout on the phone, both offline, land in the queue on both", async () => {
    const { page } = a;
    // Airplane mode on the phone; the desktop's main process loses the network.
    await phone.ctx.setOffline(true);
    await setOffline(a, true);
    await expect(page.getByTestId("cloud-badge")).toHaveText("cloud: offline");
    await tab(page, "sync");
    await expect(page.getByTestId("cloud-sync")).toHaveAttribute("data-cloud-state", "offline");
    await expect(page.getByTestId("cloud-sync").getByRole("button", { name: "Sync with cloud" })).toBeDisabled();
    await shootSyncTab(a, "yash", "offline");

    const before = (await probe(a)).sent.length;
    await phoneScan(phone.page, "CMD-CHECKOUT");
    await phoneScan(phone.page, GTIN);
    await focusDesktop(a);
    await wedgeScan(page, "LOC-BACK-A2");
    await wedgeScan(page, GTIN);
    await expect(page.locator("[data-scan-result]")).toContainText(ITEM);
    await page.waitForTimeout(4000);                       // past the after-scan nudge
    expect((await probe(a)).sent.length, "no request while offline").toBe(before);
    expect((await statusRows(page))[0]).toContain("on-shelf-LOC-BACK-A2");

    // Back online: the desktop syncs by itself on reconnecting; the phone too.
    await phone.ctx.setOffline(false);
    await setOffline(a, false);
    await expect.poll(async () => (await probe(a)).sent.length, { timeout: 20_000 }).toBeGreaterThan(before);
    await expect(page.getByTestId("cloud-badge")).toContainText("cloud: last synced", { timeout: 20_000 });
    await syncCloud(phone.page);
    await syncCloud(page);

    const sa = await statusRows(page);
    const sp = await statusRows(phone.page);
    expect(sa[0]).toContain("conflict");
    expect(sp[0]).toContain("conflict");
    for (const p of [page, phone.page]) {
      await tab(p, "sync");
      const queue = p.getByTestId("conflict-queue");
      await expect(queue).toContainText(/ITM-.+-0001/);
      const ids = ((await queue.textContent()) ?? "").match(/INV[0-9A-F]{10}-\d{6}/g) ?? [];
      expect(new Set(ids.map((id) => id.slice(0, 13))).size).toBe(2);   // one from each device
    }
    await page.getByTestId("conflict-queue").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(OUT, "desktop-cloud-conflict-queue-light.png") });
    await phone.page.screenshot({ path: join(OUT, "desktop-cloud-conflict-queue-phone.png") });

    // Pulled rows are CSV beside the folder's, readable in Excel.
    const cloudDir = join(a.dataDir, "synced", "cloud");
    const logs = readdirSync(cloudDir).filter((n) => n.startsWith("log_INV"));
    expect(logs).toHaveLength(1);
    const csv = readFileSync(join(cloudDir, logs[0]), "utf8");
    expect(csv.split("\r\n")[0]).toMatch(/^event_id,device_id,seq,/);
    expect(csv).toContain("CMD-CHECKOUT");
    await nothingRefusedOrLeaked(a);
  });

  test("disconnect revokes the token, and the program is back to making no request at all", async () => {
    const { page } = a;
    await tab(page, "sync");
    const card = page.getByTestId("cloud-sync");
    await card.getByRole("button", { name: "Disconnect" }).click();
    await expect(card).toHaveAttribute("data-cloud-state", "off");
    await expect(card.getByTestId("cloud-notice")).toContainText("revoked");
    await expect(page.getByTestId("cloud-badge")).toHaveText("cloud: off");
    expect(readFileSync(join(a.root, "config.ini"), "utf8")).not.toContain("ldt_");

    // The relay refuses the old token now.
    const me = await fetch(`${BASE}/ledger/devices/me`, { headers: { Authorization: `Bearer ${token}` } });
    expect(me.status).toBe(401);

    // Zero requests from here on, through scans, the nudge and the background tick.
    const n = (await probe(a)).sent.length;
    await focusDesktop(a);
    await wedgeScan(page, "LOC-RFID-DESK");
    await page.waitForTimeout(9000);
    expect((await probe(a)).sent.length).toBe(n);
    await page.getByRole("button", { name: "Change user" }).click();
    await expect(page.getByTestId("record-story"))
      .toHaveText("The record is two CSV files next to the program. Nothing leaves this computer.");
    await nothingRefusedOrLeaked(a);
  });
});
