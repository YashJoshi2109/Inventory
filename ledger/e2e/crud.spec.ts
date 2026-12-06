import { test, expect, type Page, type Request } from "@playwright/test";
import { pbkdf2Sync } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appReady, startHost, cleanup, type RunningHost } from "./fixtures.ts";
import { BUDGETS } from "./budgets.ts";

/**
 * Item CRUD, relabel, the cycle count and the RFID import, end to end on the
 * host with every external request aborted: everything here must work on a
 * laptop with no network. Each step is checked in the UI and then in the CSV
 * on disk, because the CSV is the record the cloud ingester will read.
 */

const PIN = "4826";
/** Review screenshots (gitignored), light and dark at 390 and 1440. */
const SHOTS = fileURLToPath(new URL("../../.screenshots/", import.meta.url));
mkdirSync(SHOTS, { recursive: true });

function pinHash(pin: string): string {
  const salt = Buffer.alloc(16, 3);
  return `pbkdf2_sha256$1000$${salt.toString("hex")}$${pbkdf2Sync(pin, salt, 1000, 32, "sha256").toString("hex")}`;
}

let host: RunningHost;
let external: string[] = [];

test.beforeAll(async () => { host = await startHost(undefined, { app: { admin_pin_sha256: pinHash(PIN) } }); });
test.afterAll(async () => { await host.stop(); cleanup(host); });

async function isolate(page: Page) {
  external = [];
  await page.route("**/*", (route, request: Request) => {
    const url = request.url();
    const local = url.startsWith(host.url) || url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:");
    if (local) return route.continue();
    external.push(`${request.method()} ${url}`);
    return route.abort();
  });
  page.on("pageerror", (e) => { throw new Error(`uncaught page error: ${e.message}`); });
}

const tab = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();

async function login(page: Page, name = "maria") {
  await appReady(page);
  await page.getByLabel("your name").fill(name);
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "scan", exact: true })).toBeVisible();
}

async function scan(page: Page, value: string) {
  await page.getByLabel("scan input").fill(value);
  await page.getByRole("button", { name: "Record scan", exact: true }).click();
  await expect(page.locator("[data-scan-pending]")).toHaveCount(0);
}

async function register(page: Page, description: string, serial: string) {
  await tab(page, "items");
  await page.getByLabel("description").fill(description);
  await page.getByLabel("Serial number").fill(serial);
  await page.getByRole("button", { name: "Register item", exact: true }).click();
  await expect(page.getByText("Item registered.").last()).toBeVisible();
}

function csv(kind: "items" | "log"): string[][] {
  const file = readdirSync(host.dataDir).find((f) => f.startsWith(`${kind}_`) && f.endsWith(".csv"))!;
  return readFileSync(join(host.dataDir, file), "utf8").trim().split(/\r?\n/).slice(1).map((l) => l.split(","));
}

async function shots(page: Page, name: string) {
  for (const theme of ["light", "dark"] as const) {
    const current = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    if (current !== theme) await page.getByRole("button", { name: `Switch to ${theme} mode` }).click();
    await atRest(page, theme);
    for (const width of [390, 1440]) {
      // The shell scrolls inside <main>, so a full-page shot is the viewport
      // grown to the content's height, from the top.
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const tall = await page.evaluate(() => {
        const main = document.querySelector("main")!;
        main.scrollTo(0, 0);
        return main.scrollHeight + (window.innerHeight - main.clientHeight);
      });
      await page.setViewportSize({ width, height: Math.min(Math.max(tall, 844), 6000) });
      await page.screenshot({ path: join(SHOTS, `ledger-${name}-${theme}-${width}.png`) });
    }
  }
  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
}

/**
 * The theme is applied and nothing finite is still moving: a screenshot
 * taken mid cross-fade shows neither theme. Waited for by condition, inside
 * the suite's settle allowance, never by the clock.
 */
async function atRest(page: Page, theme: "light" | "dark") {
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await page.waitForFunction(() => document.fonts.status === "loaded"
    && document.getAnimations().every((a) =>
      a.playState !== "running" || a.effect?.getTiming().iterations === Infinity),
  undefined, { polling: 50, timeout: BUDGETS.settleMs });
}

test("create, edit, retire and restore an item, offline, with the admin PIN", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);

  await tab(page, "items");
  await page.getByLabel("description").fill("Fluke 87V multimeter");
  await page.getByLabel("Category", { exact: true }).selectOption("Test and measurement");
  await page.getByLabel("gtin").fill("614141123453");
  await page.getByLabel("Serial number").fill("T-0042");
  await page.getByRole("button", { name: "Register item", exact: true }).click();
  await expect(page.getByText(/fails the GTIN check digit/)).toBeVisible();
  await page.getByLabel("gtin").fill("614141123452");
  await page.getByRole("button", { name: "Register item", exact: true }).click();
  const id = page.getByRole("button", { name: /^ITM-.+-0001$/ });
  await expect(id).toBeVisible();
  const itemId = (await id.textContent())!.trim();
  expect(itemId).toMatch(/^ITM-INV[0-9A-F]+-0001$/);

  await id.click();
  await expect(page.getByRole("heading", { name: "Fluke 87V multimeter" })).toBeVisible();
  await expect(page.getByRole("img", { name: /barcode 00614141123452/ })).toBeVisible();
  await shots(page, "item-detail");

  await page.getByRole("button", { name: "Edit item", exact: true }).click();
  await page.getByLabel("New description").fill("Fluke 87V multimeter (calibrated)");
  await page.getByLabel("Admin PIN").fill("0000");
  await page.getByRole("button", { name: "Save revision", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("That PIN is not right");
  await page.getByLabel("Admin PIN").fill(PIN);
  await page.getByRole("button", { name: "Save revision", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fluke 87V multimeter (calibrated)" })).toBeVisible();

  await page.getByRole("button", { name: "Retire item", exact: true }).click();
  await page.getByLabel("Why it is retired (required)").fill("sent for repair");
  await page.getByLabel("Admin PIN").fill(PIN);
  await page.getByRole("button", { name: "Retire this item", exact: true }).click();
  await expect(page.getByText(/^Retired\. Kept in the ledger/)).toBeVisible();
  await page.getByRole("button", { name: "Back to items", exact: true }).click();
  await expect(page.getByRole("cell", { name: /retired/ }).first()).toBeVisible();
  await shots(page, "items-retired");

  await page.getByRole("button", { name: itemId, exact: true }).click();
  await page.getByRole("button", { name: "Restore item", exact: true }).click();
  await page.getByLabel("Why it is restored (required)").fill("back from repair");
  await page.getByLabel("Admin PIN").fill(PIN);
  await page.getByRole("button", { name: "Restore this item", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retire item", exact: true })).toBeVisible();

  const items = csv("items").filter((r) => r[1] === itemId).map((r) => r[2]);
  expect(items).toEqual(["add", "revise", "retire", "revise"]);
  const commands = csv("log").filter((r) => r[5] === "command").map((r) => r[8]);
  expect(commands).toEqual(["retire", "restore"]);
  expect(external).toEqual([]);
});

test("relabel a temporary label to its RFID tag; both codes find the item", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  await tab(page, "items");
  await page.getByRole("button", { name: "Relabel", exact: true }).click();
  await page.getByLabel("The label it carries now").fill("T-0042");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Its new RFID tag or GTIN barcode")).toBeFocused();
  await page.keyboard.type("E28011700000020F1AD9C0A1");
  await expect(page.getByTestId("relabel-plan")).toContainText("Adds EPC E28011700000020F1AD9C0A1");
  await shots(page, "relabel");
  await page.getByLabel("Admin PIN").fill(PIN);
  await page.getByRole("button", { name: "Relabel item", exact: true }).click();
  await expect(page.getByText(/relabelled\. T-0042 still finds it/)).toBeVisible();

  await tab(page, "scan");
  await scan(page, "LOC-BACK-A1");
  await scan(page, "E28011700000020F1AD9C0A1");
  await tab(page, "status");
  await expect(page.getByRole("cell", { name: "on Back shelves A-1" })).toBeVisible();
  const last = csv("log").filter((r) => r[8] === "relabel");
  expect(last).toHaveLength(1);
  expect(external).toEqual([]);
});

test("a cycle count shows its summary, then marks the unscanned item missing", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  await register(page, "Label printer", "T-0101");
  await register(page, "Spare RFID antenna", "T-0102");
  await tab(page, "scan");
  for (const code of ["LOC-BACK-B2", "T-0101", "LOC-BACK-B2", "T-0102"]) await scan(page, code);

  await scan(page, "LOC-BACK-B2");
  await scan(page, "CMD-CYCLE-COUNT");
  await scan(page, "T-0101");
  const rowsBefore = csv("log").length;
  await scan(page, "CMD-DONE");
  const summary = page.getByTestId("count-summary");
  await expect(summary).toContainText("1 of 2 expected found");
  await expect(summary).toContainText("Spare RFID antenna");
  expect(csv("log").length, "nothing is written before the summary is accepted").toBe(rowsBefore);
  await shots(page, "count-summary");
  await summary.getByRole("button", { name: "Mark 1 missing and finish" }).click();

  await tab(page, "status");
  await expect(page.getByRole("cell", { name: "missing from Back shelves B-2 (cycle count)" })).toBeVisible();
  const missing = csv("log").filter((r) => r[8] === "missing");
  expect(missing).toHaveLength(1);
  expect(missing[0][5]).toBe("command");
  expect(missing[0][7]).toBe("LOC-BACK-B2");
  expect(external).toEqual([]);
});

/** An ItemTest session: one tag on antenna 1 for 12 s, then carried to antenna 3. */
function itemTest(): string {
  const lines = ["// Impinj ItemTest export", "Timestamp,EPC,TID,Antenna,RSSI,Phase"];
  const start = Date.UTC(2026, 11, 5, 10, 0, 0);
  for (let s = 0; s < 30; s++) {
    for (let k = 0; k < 4; k++) {
      lines.push(`${new Date(start + s * 1000 + k * 200).toISOString()},E28011700000020F1AD9C0A1,E2801170200000001,${s < 12 ? 1 : 3},-48,0`);
    }
  }
  lines.push("2026-12-05T10:00:31Z,NOT-AN-EPC,,1,-50,0");
  return lines.join("\n");
}

test("Movement says READER OFFLINE, and an ItemTest import records an appearance and a move", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  await tab(page, "status");
  await page.getByRole("button", { name: "Movement", exact: true }).click();
  const banner = page.getByTestId("reader-banner");
  await expect(banner).toContainText("READER OFFLINE");
  await expect(banner).toHaveAttribute("data-live", "false");

  await page.getByLabel("handheld export file").setInputFiles({ name: "itemtest.csv", mimeType: "text/csv", buffer: Buffer.from(itemTest()) });
  const preview = page.getByTestId("rfid-import-preview");
  await expect(preview).toContainText("2 observations");
  await expect(preview).toContainText("including 1 move");
  await expect(preview).toContainText(/line 123: 'NOT-AN-EPC' is not a 24-hex-digit EPC/);
  await page.getByRole("button", { name: "Import 2 observations", exact: true }).click();
  await expect(page.getByTestId("recent-moves")).toContainText("moved to");
  await expect(page.locator('[data-zone="LOC-ZONE-C"]')).toContainText("1");
  await expect(banner).toContainText("READER OFFLINE");
  await shots(page, "movement");

  const observations = csv("log").filter((r) => r[5] === "observation");
  expect(observations.map((r) => [r[16], r[7], r[3]])).toEqual([["appeared", "LOC-ZONE-A", "maria"], ["moved", "LOC-ZONE-C", "maria"]]);
  expect(external).toEqual([]);
});
