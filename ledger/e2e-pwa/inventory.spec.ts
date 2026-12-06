import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  E2E_PASSWORD, E2E_USER, connectCloud, openApp, phoneContext, scan, shot, signIn, statusRows, syncCloud, tab,
} from "./helpers.ts";

/**
 * The lab's real inventory reaches a fresh phone, and a phone scan reaches the cloud.
 *
 * The backend's database is seeded with backend/scripts/ledger_fixture.py (a
 * small lab in production's shape: shelves A1... with LOC:A1 QR labels, items
 * whose labels are 22-hex E280 values, sandbox clones that must never appear)
 * and the cloud app's backfill publishes it to the relay. Then:
 *
 *   a new phone opens with nothing, and its empty Status offers to load the
 *   lab's inventory from the cloud; it signs in and sees all 9 real items on
 *   the shelves the cloud put them on; it scans the cloud's printed LOC:A1
 *   label and an item, syncs, and the cloud's read-only ledger activity
 *   shows that scan against the cloud item.
 *
 * The relay and outbox are emptied afterwards so the other specs start clean.
 */
const BACKEND = fileURLToPath(new URL("../../backend/", import.meta.url));
const python = process.env.BACKEND_PYTHON ?? "python3";

function backend(command: "seed" | "reset"): string {
  return execFileSync(python, ["scripts/e2e_seed_inventory.py", command], {
    cwd: BACKEND,
    env: { ...process.env, PYTHONPATH: ".", ENVIRONMENT: "development", DATABASE_SSL: "false",
           SECRET_KEY: process.env.SECRET_KEY ?? "e2e-only-secret-key-not-for-production-use" },
    encoding: "utf8",
  });
}

async function audit(page: Page, label: string) {
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.map((v) => `${label}: ${v.id} x${v.nodes.length} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
  const small = await page.evaluate(() => Array.from(
    document.querySelectorAll("[data-testid='cloud-first-run'] button, [data-testid='coach-mark'] button"),
  ).map((b) => b.getBoundingClientRect()).filter((r) => r.width && (r.width < 44 || r.height < 44)).length);
  expect(small, `${label}: first-run buttons under 44 px`).toBe(0);
}

test.beforeAll(() => {
  const report = JSON.parse(backend("seed").trim().split("\n").pop()!);
  expect(report.delivered.failed).toBe(0);
});

test.afterAll(() => { backend("reset"); });

test("a fresh phone loads the lab's inventory from the cloud, and its scan shows in the cloud", async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await phoneContext(browser);
  const page = await openApp(ctx);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signIn(page, "maria");

  // Scan's first-run coach mark offers the same action first, beside the codes and labels.
  await tab(page, "scan");
  const coach = page.getByTestId("coach-mark");
  await expect(coach.getByRole("button", { name: "Load the lab's inventory from the cloud" })).toBeVisible();
  await expect(coach.getByRole("button", { name: "Show me the codes" })).toBeVisible();
  await expect(coach.getByRole("button", { name: "Print shelf labels" })).toBeVisible();
  await coach.scrollIntoViewIfNeeded();
  await shot(page, "pwa-first-run-scan-light");
  await audit(page, "first run on Scan, light");
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await shot(page, "pwa-first-run-scan-dark");
  await audit(page, "first run on Scan, dark");
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // Empty, and the empty state offers the cloud first, in light and dark.
  await tab(page, "status");
  const offer = page.getByRole("button", { name: "Load the lab's inventory from the cloud" });
  await expect(offer).toBeVisible();
  await expect(page.getByRole("button", { name: "Add items yourself" })).toBeVisible();
  await shot(page, "pwa-first-run-light");
  await audit(page, "first run, light");
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await shot(page, "pwa-first-run-dark");
  await audit(page, "first run, dark");
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // The offer leads to the sign-in, with the cursor in it.
  await offer.click();
  await expect(page.getByTestId("cloud-sync")).toBeVisible();
  await expect(page.locator("#cloud-username")).toBeFocused();
  await connectCloud(page, "Maria's phone");

  // Every real item, where the cloud put it; none of the sandbox copies.
  const rows = await statusRows(page);
  expect(rows).toHaveLength(9);
  const row = (name: string) => rows.find((r) => r.includes(name)) ?? "";
  expect(row("Hard disk drive")).toContain("on Shelf A1 (Woolf Hall SEAR Lab)");
  expect(row("Infrared body thermometer")).toContain("on Shelf C1 (Woolf Hall SEAR Lab)");
  expect(row("Walkie talkie")).toContain("on Shelf F1 (Woolf Hall SEAR Lab)");
  expect(row("Brown shipping box")).toContain("on Shelf B1 (Woolf Hall SEAR Lab)");
  expect(row("Spare hard disk drive")).toContain("never seen");
  expect(row("Oscilloscope probe kit")).toContain("on Shelf D2 (Woolf Hall SEAR Lab)");     // an opening balance
  await shot(page, "pwa-cloud-inventory-status");
  await tab(page, "items");
  await expect(page.getByText("ITM-", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("SBX-")).toHaveCount(0);
  await shot(page, "pwa-cloud-inventory-items");

  // The cloud's printed shelf QR is a place here; the item's label is the item.
  await scan(page, "LOC:A1");
  await expect(page.locator("[data-scan-result]")).toContainText("Shelf A1");
  // The coach mark has gone: the ledger is no longer empty.
  await expect(page.getByTestId("coach-mark")).toHaveCount(0);
  await scan(page, "E280111222233344440028");
  const after = await statusRows(page);
  expect(after.find((r) => r.includes("Infrared body thermometer"))).toContain("on Shelf A1 (Woolf Hall SEAR Lab)");
  await syncCloud(page);

  // The cloud's read-only view of ledger activity shows it, matched to the cloud item.
  const login = await page.request.post("/api/v1/auth/login", { data: { username: E2E_USER, password: E2E_PASSWORD } });
  expect(login.ok()).toBe(true);
  const jwt = (await login.json()).access_token as string;
  const feed = await page.request.get("/api/v1/ledger/activity", { headers: { Authorization: `Bearer ${jwt}` } });
  const body = await feed.json();
  const placed = body.rows.find((r: { value: string }) => r.value === "E280111222233344440028");
  expect(placed).toMatchObject({
    user: "maria", location_context: "LOC-A1", command_context: "place",
    location_label: "Shelf A1 (Woolf Hall SEAR Lab)",
    item: { name: "Infrared body thermometer", sku: "FE-IR-THERM-001" },
  });
  await ctx.close();
});
