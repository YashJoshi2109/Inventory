import { test, expect, type Page, type Request } from "@playwright/test";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startHost, cleanup, type RunningHost } from "./fixtures.ts";

/**
 * What to scan, and printing it: run against the real host with the network
 * cut, like every spec here.
 *
 *   - a first run on an empty ledger shows the guide and the coach mark;
 *   - "Test a scan" explains a code and appends nothing to either ledger;
 *   - every print sheet draws the expected number of labels, offline;
 *   - screenshots (light and dark, phone and desktop) and a PDF of each sheet
 *     land in the worktree's .screenshots/ for review.
 */

const SHOTS = fileURLToPath(new URL("../../.screenshots/", import.meta.url));
mkdirSync(SHOTS, { recursive: true });

let host: RunningHost;
let external: string[] = [];

test.beforeAll(async () => { host = await startHost(); });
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

async function login(page: Page, name = "yash") {
  await page.getByLabel("your name").fill(name);
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "scan", exact: true })).toBeVisible();
}

/** Rows in every log_*.csv and items_*.csv the host has written, headers excluded. */
function ledgerRows(): { items: number; events: number } {
  const count = (prefix: string) => (existsSync(host.dataDir) ? readdirSync(host.dataDir) : [])
    .filter((f) => f.startsWith(prefix) && f.endsWith(".csv"))
    .reduce((n, f) => n + readFileSync(join(host.dataDir, f), "utf8").split(/\r?\n/).filter(Boolean).length - 1, 0);
  return { items: count("items_"), events: count("log_") };
}

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => document.getAnimations().every((a) =>
    a.playState !== "running" || a.effect?.getTiming().iterations === Infinity));
}

test("an empty ledger opens on the guide, with the three kinds of code and the coach mark", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  const guide = page.getByTestId("scan-guide");
  await expect(guide).toBeVisible();
  await expect(page.getByTestId("coach-mark")).toBeVisible();
  for (const kind of ["Shelf label", "Item label", "Command code"]) {
    await expect(guide.getByText(kind, { exact: true })).toBeVisible();
  }
  // The samples are the printed labels, drawn as barcodes.
  await expect(guide.locator('[data-label="LOC-BACK-A1"]')).toBeVisible();
  await expect(guide.locator('[data-label="T-0042"]')).toBeVisible();
  await expect(guide.locator('[data-label="CMD-CHECKOUT"]')).toBeVisible();
  // The guide takes nothing from the scanner: the box still has focus.
  await expect(page.getByLabel("scan input")).toBeFocused();
  for (const theme of ["light", "dark"] as const) {
    for (const vp of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      await page.evaluate((t) => { localStorage.setItem("ledger-theme", t); document.documentElement.setAttribute("data-theme", t); }, theme);
      await page.setViewportSize(vp);
      await settle(page);
      await page.screenshot({ path: join(SHOTS, `first-run-coach-${theme}-${vp.width}.png`) });
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });

  // Hidden, it stays hidden; the header button brings it back.
  await page.getByRole("button", { name: "Hide the scanning guide" }).click();
  await expect(guide).toHaveCount(0);
  await page.reload();
  await login(page);
  await expect(page.getByTestId("scan-guide")).toHaveCount(0);
  await page.getByRole("button", { name: "What to scan", exact: true }).click();
  await expect(page.getByTestId("scan-guide")).toBeVisible();
  await expect(page.getByRole("heading", { name: "What to scan" })).toBeFocused();
  expect(external).toEqual([]);
});

test("Test a scan explains every kind of code, fast, and writes no event", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  const before = ledgerRows();
  const box = page.getByLabel("code to test");
  const result = page.getByTestId("test-scan-result");
  const cases: [string, RegExp][] = [
    ["LOC-BACK-A1", /Shelf or place: Back shelves A-1/],
    ["T-0042", /temporary item label/],
    ["CMD-CHECKOUT", /Command: Check out/],
    ["CMD-DONE", /Command: Done/],
    ["LOC:A1", /Shelf A1 \(older label format\)/],
    ["E280111222233344440001", /tag serial/],
    ["00242041150010", /GTIN-14 product barcode/],
    ["hello", /Not a code this station knows/],
  ];
  for (const [code, want] of cases) {
    await box.fill(code);
    const ms = await page.evaluate(async () => {
      const form = document.querySelector<HTMLInputElement>('input[aria-label="code to test"]')!.form!;
      const region = document.querySelector('[data-testid="test-scan-result"]')!;
      const before = region.textContent;
      const t0 = performance.now();
      const done = new Promise<number>((resolve) => {
        const obs = new MutationObserver(() => {
          if (region.textContent !== before && region.textContent) { obs.disconnect(); resolve(performance.now() - t0); }
        });
        obs.observe(region, { subtree: true, childList: true, characterData: true });
      });
      form.requestSubmit();
      return done;
    });
    await expect(result, code).toContainText(want);
    expect(ms, `${code} answered in ${ms.toFixed(0)} ms`).toBeLessThan(400);
  }
  // One-tap samples answer the same way.
  await page.getByRole("button", { name: "Test LOC:A1" }).click();
  await expect(result).toContainText("older label format");

  await page.getByRole("button", { name: "Event log", exact: true }).click();
  await expect(page.getByText("LOC-BACK-A1")).toHaveCount(0);
  expect(ledgerRows()).toEqual(before);
  expect(before.events).toBe(0);
  expect(external).toEqual([]);
});

test("every print sheet draws its labels offline, and the codes screens list every code", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);

  // Places: the 15 places and 42 back shelves the station knows.
  await page.getByRole("button", { name: "items", exact: true }).click();
  await page.getByRole("button", { name: "Places", exact: true }).click();
  await expect(page.getByRole("list", { name: "place codes" }).getByRole("listitem")).toHaveCount(15);
  await expect(page.locator('ul[aria-label^="shelf row"] > li')).toHaveCount(42);
  await page.getByRole("button", { name: "Commands", exact: true }).click();
  await expect(page.getByRole("list", { name: "command codes" }).getByRole("listitem")).toHaveCount(4);

  // Shelf labels: 57 on two Avery 5160 sheets, drawn to the reference layout.
  await page.getByRole("button", { name: "Places", exact: true }).click();
  await page.getByRole("button", { name: "Print shelf labels" }).click();
  const dialog = page.getByRole("dialog", { name: "Print labels" });
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/#print\/shelves$/);
  await expect(dialog.locator(".sheet [data-label]")).toHaveCount(57);
  await expect(dialog.locator(".sheet")).toHaveCount(2);
  await expect(dialog.getByTestId("print-summary")).toHaveText("57 labels on 2 sheets");

  // A4 stock, back shelves only: 42 on two L7160 sheets.
  await dialog.getByLabel("Label stock").selectOption("avery-l7160");
  await dialog.getByLabel("Which codes").selectOption("shelves");
  await expect(dialog.locator(".sheet [data-label]")).toHaveCount(42);
  await expect(dialog.locator(".sheet")).toHaveCount(2);

  // The command sheet: the four commands, then the 15 places.
  await dialog.getByRole("button", { name: "Command sheet", exact: true }).click();
  await expect(page).toHaveURL(/#print\/commands$/);
  for (const code of ["CMD-CHECKOUT", "CMD-RETURN", "CMD-CYCLE-COUNT", "CMD-DONE"]) {
    await expect(dialog.locator(`[data-code="${code}"]`)).toHaveCount(1);
  }
  await expect(dialog.locator('[data-code^="LOC-"]')).toHaveCount(15);

  // Item labels: thirty new temporary labels, numbered from T-0001.
  await dialog.getByRole("button", { name: "Item labels", exact: true }).click();
  await dialog.getByLabel("Labels for").selectOption("temporary");
  await expect(dialog.locator(".sheet [data-label]")).toHaveCount(30);
  await expect(dialog.locator('.sheet [data-label="T-0001"]')).toHaveCount(1);
  await expect(dialog.locator('.sheet [data-label="T-0030"]')).toHaveCount(1);

  // Escape closes it and clears the address.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page).not.toHaveURL(/#print/);
  expect(external).toEqual([]);
});

test("a registered item shows its codes and prints its label", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  await page.getByRole("button", { name: "items", exact: true }).click();
  await page.getByLabel("description").fill("Fluke 117 multimeter");
  await page.getByLabel("serial number").fill("T-0007");
  await page.getByRole("button", { name: "Register item", exact: true }).click();
  await expect(page.getByRole("button", { name: /^ITM-.+-0001$/ })).toBeVisible();
  await page.getByLabel("description").fill("NMC 21700 Cell");
  await page.getByLabel("gtin").fill("00242041150010");
  await page.getByRole("button", { name: "Register item", exact: true }).click();
  await expect(page.getByRole("button", { name: /^ITM-.+-0002$/ })).toBeVisible();

  await page.getByRole("button", { name: "Item codes", exact: true }).click();
  const list = page.getByRole("list", { name: "item codes" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list.getByRole("img", { name: "Code 128 barcode T-0007" })).toBeVisible();
  await expect(list.getByRole("img", { name: "Code 128 barcode 00242041150010" })).toBeVisible();

  await page.getByRole("button", { name: "Print item labels" }).click();
  const dialog = page.getByRole("dialog", { name: "Print labels" });
  await expect(dialog.locator(".sheet [data-label]")).toHaveCount(2);
  // A new run of temporary labels starts after the highest one in use.
  await dialog.getByLabel("Labels for").selectOption("temporary");
  await expect(dialog.getByLabel("First number")).toHaveValue("8");
  await page.getByRole("button", { name: "Close print preview" }).click();
  expect(external).toEqual([]);
});

test("the desktop Print menu's address opens the sheet directly", async ({ page }) => {
  await isolate(page);
  await page.goto(`${host.url}/#print/commands`);
  await expect(page.getByRole("dialog", { name: "Print labels" })).toBeVisible();
  // Commands, then the places in two columns: two Letter pages, as the reference lays it out.
  await expect(page.locator(".sheet")).toHaveCount(2);
  await expect(page.locator('[data-code="CMD-DONE"]')).toHaveCount(1);
  expect(external).toEqual([]);
});

test("from 360 px portrait to phone landscape, nothing scrolls sideways and no target is under 44 px", async ({ page }) => {
  await isolate(page);
  const check = async (where: string) => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${where}: sideways scroll`).toBeLessThanOrEqual(0);
    const small = await page.evaluate(() => Array.from(document.querySelectorAll(
      "main button, main input:not([type=checkbox]), main select, .print-toolbar button, .print-toolbar select, .print-toolbar input:not([type=checkbox])"))
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ el, r }) => r.width > 0 && r.height > 0 && (el as HTMLInputElement).type !== "file" && (r.width < 44 || r.height < 44))
      .map(({ el, r }) => `${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)} ${Math.round(r.width)}x${Math.round(r.height)}`));
    expect(small, `${where}: targets under 44 px`).toEqual([]);
  };
  for (const vp of [{ width: 360, height: 740 }, { width: 430, height: 932 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(vp);
    await page.goto(host.url);
    await login(page);
    const where = `${vp.width}x${vp.height}`;
    if (await page.getByTestId("scan-guide").count() === 0) {
      await page.getByRole("button", { name: "What to scan", exact: true }).click();
    }
    await check(`${where} scan`);
    await page.getByRole("button", { name: "items", exact: true }).click();
    // Item master's form fields are the shared 43 px input, raised to 44 under a
    // finger (styles.css) and held there by e2e-pwa/layout.spec.ts; not checked here.
    for (const view of ["Item codes", "Places", "Commands"]) {
      await page.getByRole("button", { name: view, exact: true }).click();
      await check(`${where} ${view}`);
    }
    await page.getByRole("button", { name: "Print command sheet" }).click();
    await check(`${where} print`);
    await page.getByRole("button", { name: "Close print preview" }).click();
  }
  expect(external).toEqual([]);
});

test("screenshots and print PDFs for review", async ({ page }) => {
  test.setTimeout(180_000);
  await isolate(page);
  for (const theme of ["light", "dark"] as const) {
    for (const vp of [{ name: "390", width: 390, height: 844 }, { name: "1440", width: 1440, height: 900 }]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript((t) => {
        try { localStorage.setItem("ledger-theme", t); localStorage.removeItem("ledger-scan-guide"); } catch { /* none */ }
      }, theme);
      await page.goto(host.url);
      await login(page);
      await settle(page);
      await page.screenshot({ path: join(SHOTS, `scan-guide-${theme}-${vp.name}.png`), fullPage: true });
      await page.getByLabel("code to test").fill("LOC:A1");
      await page.getByRole("button", { name: "Test", exact: true }).click();
      await expect(page.getByTestId("test-scan-result")).toContainText("older label format");
      await page.getByTestId("test-scan-result").scrollIntoViewIfNeeded();
      await settle(page);
      await page.screenshot({ path: join(SHOTS, `test-a-scan-${theme}-${vp.name}.png`) });
      await page.getByRole("button", { name: "items", exact: true }).click();
      for (const view of ["Item codes", "Places", "Commands"]) {
        await page.getByRole("button", { name: view, exact: true }).click();
        await settle(page);
        await page.screenshot({
          path: join(SHOTS, `${view.toLowerCase().replace(" ", "-")}-${theme}-${vp.name}.png`), fullPage: true,
        });
      }
      await page.goto(`${host.url}/#print/shelves`);
      await expect(page.getByRole("dialog", { name: "Print labels" })).toBeVisible();
      await settle(page);
      await page.screenshot({ path: join(SHOTS, `print-preview-${theme}-${vp.name}.png`) });
    }
  }

  // A PDF of each sheet, as the browser prints it.
  await page.setViewportSize({ width: 1440, height: 900 });
  const sheets: [string, (p: Page) => Promise<void>][] = [
    ["shelf-labels-avery5160", async () => undefined],
    ["shelf-labels-zebra-4x2", async (p) => { await p.getByLabel("Label stock").selectOption("zebra-4x2"); }],
    ["shelf-labels-l7160-qr", async (p) => { await p.getByLabel("Label stock").selectOption("avery-l7160"); }],
  ];
  for (const [name, setup] of sheets) {
    await page.goto(`${host.url}/#print/shelves`);
    await expect(page.getByRole("dialog", { name: "Print labels" })).toBeVisible();
    await setup(page);
    await page.evaluate(() => document.fonts.ready);
    await page.pdf({ path: join(SHOTS, `${name}.pdf`), preferCSSPageSize: true, printBackground: true });
  }
  await page.goto(`${host.url}/#print/items`);
  await page.getByLabel("Labels for").selectOption("temporary");
  await page.pdf({ path: join(SHOTS, "temporary-item-labels-avery5160.pdf"), preferCSSPageSize: true, printBackground: true });
  await page.getByLabel("Labels for").selectOption("registered");
  await page.pdf({ path: join(SHOTS, "item-labels-avery5160.pdf"), preferCSSPageSize: true, printBackground: true });
  await page.goto(`${host.url}/#print/commands`);
  await page.pdf({ path: join(SHOTS, "command-sheet-letter.pdf"), preferCSSPageSize: true, printBackground: true });
  await page.getByLabel("Paper").selectOption("a4");
  await page.pdf({ path: join(SHOTS, "command-sheet-a4.pdf"), preferCSSPageSize: true, printBackground: true });
  expect(external).toEqual([]);
});
