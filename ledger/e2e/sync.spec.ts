import { test, expect, type Browser, type Page, type Request } from "@playwright/test";
import { pbkdf2Sync } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appReady, startHost, cleanup, type RunningHost } from "./fixtures.ts";

/**
 * Acceptance tests 4, 5, 7 and 11 through the shipped program: real host
 * processes, the real bundle, a real browser per laptop, one shared folder on
 * disk, and every request that is not to a local host ABORTED.
 *
 *   4  two instances sync through the folder and converge; a near-simultaneous
 *      place/take lands in the conflict queue on both
 *   11 the admin resolves it with the PIN and both converge after sync
 *   7  an admin void reaches the other instance; the original row is untouched
 *   5  a brand-new install bootstraps from the published checkpoint and
 *      reaches the same status without the retired laptop's history
 */

const PIN = "246810";
const GTIN = "00614141123452";
/** Salted PBKDF2 in host.py's format; 1000 rounds so the test is quick. */
function pinHash(pin: string): string {
  const salt = Buffer.alloc(16, 5);
  return `pbkdf2_sha256$1000$${salt.toString("hex")}$${pbkdf2Sync(pin, salt, 1000, 32, "sha256").toString("hex")}`;
}

let shared: string;
const hosts: RunningHost[] = [];
const external: string[] = [];

async function launch(deviceId: string): Promise<RunningHost> {
  const h = await startHost(undefined, {
    app: { device_id: deviceId, sync_folder: shared, admin_pin_sha256: pinHash(PIN) },
  });
  hosts.push(h);
  return h;
}

async function open(browser: Browser, host: RunningHost, user: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route("**/*", (route, request: Request) => {
    const url = request.url();
    const local = url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:")
      || url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:");
    if (local) return route.continue();
    external.push(`${request.method()} ${url}`);
    return route.abort();
  });
  page.on("pageerror", (e) => { throw new Error(`uncaught page error: ${e.message}`); });
  await page.goto(host.url);
  await appReady(page);
  await page.getByLabel("your name").fill(user);
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "scan", exact: true })).toBeVisible();
  return page;
}

const tab = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();

async function scan(page: Page, value: string) {
  await tab(page, "scan");
  await page.getByLabel("scan input").fill(value);
  await page.getByRole("button", { name: "Record scan", exact: true }).click();
}

async function syncNow(page: Page) {
  await tab(page, "sync");
  await page.getByRole("button", { name: "Sync now", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: /^synced:/ })).toBeVisible();
}

async function statusCode(page: Page): Promise<string> {
  await tab(page, "status");
  const row = page.locator("tbody tr").first();
  await expect(row).toBeVisible();
  return (await row.locator("td").nth(3).textContent()) ?? "";
}

async function statusTable(page: Page): Promise<string[]> {
  await tab(page, "status");
  await expect(page.locator("tbody tr").first()).toBeVisible();
  return page.locator("tbody tr").allTextContents();
}

test.beforeAll(() => { shared = mkdtempSync(join(tmpdir(), "ledger-e2e-shared-")); });
test.afterAll(async () => {
  for (const h of hosts) { await h.stop(); cleanup(h); }
  rmSync(shared, { recursive: true, force: true });
});

test("two laptops converge, the conflict is queued, resolved with the PIN, corrected, and bootstrapped", async ({ browser }) => {
  test.setTimeout(180_000);
  const hostA = await launch("INVE2EA");
  const hostB = await launch("INVE2EB");
  const hostD = await launch("INVE2ED");
  const a = await open(browser, hostA, "alice");
  const b = await open(browser, hostB, "bob");
  const d = await open(browser, hostD, "dana");

  // A registers the item; everyone syncs it in.
  await tab(a, "items");
  await a.getByLabel("description").fill("NMC 21700 Cell");
  await a.getByLabel("gtin").fill(GTIN);
  await a.getByRole("button", { name: "Register item", exact: true }).click();
  await expect(a.getByRole("button", { name: /^ITM-.+-0001$/ })).toBeVisible();
  await syncNow(a);
  await syncNow(b);
  await expect(b.getByTestId("last-synced")).toContainText("Last synced");

  // D, a laptop that will be retired, registers and places a second item.
  await syncNow(d);
  await tab(d, "items");
  await d.getByLabel("description").fill("Bench supply");
  await d.getByLabel("gtin").fill("00012345678905");
  await d.getByRole("button", { name: "Register item", exact: true }).click();
  await scan(d, "LOC-BACK-C3");
  await scan(d, "00012345678905");
  await syncNow(d);

  // Offline, near-simultaneously: A places, B checks out.
  await scan(a, "LOC-BACK-A1");
  await scan(a, GTIN);
  await scan(b, "CMD-CHECKOUT");
  await scan(b, GTIN);

  // Acceptance 4: sync, converge, conflict queued on both.
  await syncNow(a);
  await syncNow(b);
  await syncNow(a);
  expect(await statusCode(a)).toBe("conflict");
  expect(await statusCode(b)).toBe("conflict");
  expect(await statusTable(a)).toEqual(await statusTable(b));
  for (const p of [a, b]) {
    await tab(p, "sync");
    await expect(p.getByTestId("conflict-queue")).toContainText(/ITM-.+-0001/);
  }

  // Acceptance 11: a wrong PIN is refused; the right one resolves it.
  await tab(b, "sync");
  const keepA = b.getByRole("button", { name: /^Keep INVE2EA-/ });
  await b.getByLabel("admin PIN").fill("000000");
  await keepA.click();
  await expect(b.getByRole("alert")).toContainText("bad admin PIN");
  await b.getByLabel("admin PIN").fill(PIN);
  await keepA.click();
  await expect(b.getByRole("status").filter({ hasText: /^kept INVE2EA-/ })).toBeVisible();
  await syncNow(b);
  await syncNow(a);
  expect(await statusCode(a)).toBe("on-shelf-LOC-BACK-A1");
  expect(await statusTable(a)).toEqual(await statusTable(b));
  for (const p of [a, b]) {
    await tab(p, "sync");
    await expect(p.getByTestId("queue-empty")).toBeVisible();
  }

  // Acceptance 7: A voids its placement with the PIN; B sees it after sync.
  const logA = join(hostA.dataDir, "log_INVE2EA.csv");
  const placeRow = readFileSync(logA, "utf8").split(/\r?\n/).find((l) => l.includes(",place,"))!;
  const placeId = placeRow.split(",")[0];
  await tab(a, "sync");
  await a.getByLabel("admin PIN").fill(PIN);
  await a.getByLabel("reason").fill("fat-finger");
  await a.getByLabel("event to correct").fill(placeId);
  await a.getByRole("button", { name: "Void", exact: true }).click();
  await expect(a.getByRole("status").filter({ hasText: `voided ${placeId}` })).toBeVisible();
  await syncNow(a);
  await syncNow(b);
  await tab(b, "status");
  await expect(b.getByRole("cell", { name: "never seen" })).toBeVisible();
  const after = readFileSync(logA, "utf8");
  expect(after).toContain(placeRow);                                   // original untouched
  expect(after).toMatch(new RegExp(`,correction,${placeId},,void,.*fat-finger`));

  // Acceptance 5: A publishes a checkpoint; D is retired and its files leave
  // the folder; a brand-new install reaches the same status from the checkpoint.
  await tab(a, "sync");
  await a.getByLabel("admin PIN").fill("000000");
  await a.getByRole("button", { name: "Publish checkpoint", exact: true }).click();
  await expect(a.getByRole("alert")).toContainText("bad admin PIN");
  await a.getByLabel("admin PIN").fill(PIN);
  await a.getByRole("button", { name: "Publish checkpoint", exact: true }).click();
  await expect(a.getByRole("status").filter({ hasText: /^published / })).toBeVisible();
  expect(readdirSync(join(shared, "reconciled")).map((n) => n.replace(/_\d{8}_\d{6}\.csv$/, "")).sort())
    .toEqual(["event_log", "items_master", "status"]);
  unlinkSync(join(shared, "logs", "log_INVE2ED.csv"));
  unlinkSync(join(shared, "items", "items_INVE2ED.csv"));

  const expected = await statusTable(a);
  expect(expected.join(" ")).toContain("on Back shelves C-3");        // D's history, via the checkpoint

  const hostC = await launch("INVE2EC");
  const c = await open(browser, hostC, "carol");
  await syncNow(c);
  expect(await statusTable(c)).toEqual(expected);
  await syncNow(b);                                                    // a stale instance catches up
  expect(await statusTable(b)).toEqual(expected);

  expect(external).toEqual([]);
});
