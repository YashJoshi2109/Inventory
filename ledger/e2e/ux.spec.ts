import { test, expect, type Page, type Request } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appReady, startHost, cleanup, type RunningHost } from "./fixtures.ts";
import { BUDGETS } from "./budgets.ts";

/** Screenshots land in the repository's .playwright-mcp/ (gitignored). */
const SHOTS = fileURLToPath(new URL("../../.playwright-mcp/", import.meta.url));
mkdirSync(SHOTS, { recursive: true });

/**
 * UX laws as acceptance checks, not slogans (docs/PLAN_UNIFIED_APP_2026-12.md,
 * decision 6), run against the real host with the network cut like every
 * other spec here:
 *
 *   Doherty   a scan gets visible feedback in under 400 ms
 *   Fitts     primary actions are at least 44 x 44 px and do not move
 *   Hick      at most 7 top-level navigation entries
 *   wedge     the scan box has focus by default, so a USB scanner just works
 *   WCAG      2.1 AA, checked by axe on every screen, light and dark
 *
 * axe is injected from node_modules, not fetched, so this stays offline.
 */

let host: RunningHost;
let external: string[] = [];

test.beforeAll(async () => { host = await startHost(); });
test.afterAll(async () => { await host.stop(); cleanup(host); });

async function isolate(page: Page) {
  external = [];
  await page.route("**/*", (route, request: Request) => {
    const url = request.url();
    const local = url.startsWith(host.url)
      || url.startsWith("http://localhost:")
      || url.startsWith("http://127.0.0.1:")
      || url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:");
    if (local) return route.continue();
    external.push(`${request.method()} ${url}`);
    return route.abort();
  });
  page.on("pageerror", (e) => { throw new Error(`uncaught page error: ${e.message}`); });
}

/** Reject with `message` if `work` takes longer than `ms`, so a stall fails fast and says where. */
async function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait, by condition and never by the clock, until the screen is at rest:
 * fonts loaded and no finite animation or transition still running (an
 * infinite one, like a spinner or the brand glow, never settles and is
 * ignored). Colours are then measured as a person sees them, not mid-fade.
 *
 * Polled on a timer rather than on animation frames: a frame-polled wait
 * depends on the page painting, which is exactly what is in doubt when a run
 * is stalling. And bounded, with a message that names the screen and what was
 * still moving, so a stall is a clear failure in seconds, not a test timeout
 * minutes later.
 */
async function settled(page: Page, screen: string, timeout = BUDGETS.settleMs) {
  try {
    await page.waitForFunction(() => document.fonts.status === "loaded"
      && document.getAnimations().every((a) =>
        a.playState !== "running" || a.effect?.getTiming().iterations === Infinity),
    undefined, { polling: 50, timeout });
  } catch {
    const moving = await page.evaluate(() => document.getAnimations()
      .filter((a) => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity)
      .map((a) => `${(a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? "animation"} on ${
        ((a.effect as KeyframeEffect | null)?.target as Element | null)?.tagName ?? "?"}`))
      .catch(() => ["(page did not answer)"]);
    throw new Error(`${screen}: still animating after ${timeout} ms: ${moving.join(", ") || "nothing reported"}`);
  }
}

async function login(page: Page, name = "yash") {
  await appReady(page);
  await page.getByLabel("your name").fill(name);
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "scan", exact: true })).toBeVisible();
}

async function tab(page: Page, name: string) {
  await page.getByRole("button", { name, exact: true }).click();
}

interface ScanTiming {
  code: string;
  /** Enter to the first painted frame showing "Recording…". */
  ackMs: number;
  /** Enter to the first painted frame showing the outcome. */
  doneMs: number;
  /** Of doneMs, the time spent waiting for the host to write the CSV row. */
  hostMs: number;
}

/**
 * Time one wedge scan from inside the page, with the User Timing API:
 *
 *   scan:input  the Enter keydown that submits the scan, marked in the capture
 *               phase, before the app's own handler runs
 *   scan:ack    the frame that first shows "Recording…" has been painted
 *   scan:done   the frame that shows the outcome has been painted
 *
 * "Painted" is a requestAnimationFrame callback followed by a task posted
 * from it, which runs once that frame has been handed to the compositor; so
 * the figure includes React's commit, style, layout and paint, which is what
 * a person waits for, and none of Playwright's own round trips. The host's
 * share (the POST /api/mirror the outcome waits for) is reported beside it,
 * so a slow scan says whether the page or the disk was slow.
 */
async function timedScan(page: Page, code: string): Promise<ScanTiming> {
  const box = page.getByLabel("scan input");
  await box.fill(code);
  await expect(box).toBeFocused();
  await page.evaluate(() => {
    const w = window as unknown as { __scanTiming: Promise<Omit<ScanTiming, "code">> };
    const seq = Number(document.querySelector("[data-scan-result]")?.getAttribute("data-scan-result") ?? 0) + 1;
    for (const m of ["scan:input", "scan:ack", "scan:done"]) performance.clearMarks(m);
    const paintedThenMark = (name: string) => new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => { performance.mark(name); resolve(); };
        channel.port2.postMessage(null);
      });
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter") return;
      performance.mark("scan:input");
      document.removeEventListener("keydown", onKey, { capture: true });
    };
    document.addEventListener("keydown", onKey, { capture: true });
    w.__scanTiming = new Promise((resolve) => {
      let ack: Promise<void> | null = null;
      const obs = new MutationObserver(() => {
        if (!ack && document.querySelector(`[data-scan-pending="${seq}"]`)) ack = paintedThenMark("scan:ack");
        if (!document.querySelector(`[data-scan-result="${seq}"]`)) return;
        obs.disconnect();
        void Promise.all([ack, paintedThenMark("scan:done")]).then(() => {
          const at = (name: string) => performance.getEntriesByName(name, "mark")[0]?.startTime;
          const input = at("scan:input");
          const done = at("scan:done");
          const shown = at("scan:ack") ?? done;    // no separate "Recording…" frame: the outcome was the first feedback
          const hostMs = performance.getEntriesByType("resource")
            .filter((r) => r.name.includes("/api/mirror") && r.startTime >= input && r.startTime <= done)
            .reduce((sum, r) => sum + r.duration, 0);
          resolve({ ackMs: shown - input, doneMs: done - input, hostMs });
        });
      });
      obs.observe(document.body, { subtree: true, childList: true, attributes: true });
    });
  });
  await page.keyboard.press("Enter");
  const t = await page.evaluate(() => (window as unknown as { __scanTiming: Promise<Omit<ScanTiming, "code">> }).__scanTiming);
  return { code, ...t };
}

test("Doherty: every scan gives feedback in under 400 ms", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);

  const timings: ScanTiming[] = [];
  for (const code of ["LOC-BACK-A1", "NOT-A-REAL-CODE-1", "CMD-DONE", "LOC-RFID-DESK", "NOT-A-REAL-CODE-2"]) {
    timings.push(await timedScan(page, code));
  }
  // Reported on every run, per OS, so a trend is visible before it fails.
  console.log(`scan feedback, in-page, ${process.platform} (ack/done ms, host share of done):`,
    timings.map((t) => `${t.ackMs.toFixed(0)}/${t.doneMs.toFixed(0)} (host ${t.hostMs.toFixed(0)})`).join("  "));
  for (const t of timings) {
    expect(t.ackMs, `${t.code}: "Recording…" painted`).toBeLessThan(BUDGETS.dohertyMs);
    expect(t.doneMs, `${t.code}: outcome painted (host ${t.hostMs.toFixed(0)} ms of it)`).toBeLessThan(BUDGETS.scanOutcomeMs);
  }
  expect(external).toEqual([]);
});

test("wedge: the scan box is focused on arrival and after every scan", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  const box = page.getByLabel("scan input");
  await expect(box).toBeFocused();

  // A wedge scanner is a keyboard: type and press Enter, nothing else.
  await page.keyboard.type("LOC-BACK-A2");
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Armed:/)).toBeVisible();
  await expect(box).toBeFocused();

  // Choosing a mode hands focus straight back to the box.
  await page.getByRole("button", { name: "checkout", exact: true }).click();
  await expect(box).toBeFocused();
  expect(external).toEqual([]);
});

test("Fitts: primary actions are at least 44 px and stay put", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);

  const start = await page.getByRole("button", { name: "Start", exact: true }).boundingBox();
  expect(start!.height).toBeGreaterThanOrEqual(44);
  await login(page);

  const logButton = page.getByRole("button", { name: "Record scan", exact: true });
  const before = await logButton.boundingBox();
  expect(before!.height).toBeGreaterThanOrEqual(44);
  expect(before!.width).toBeGreaterThanOrEqual(44);
  for (const m of ["auto", "checkout", "return"]) {
    const box = await page.getByRole("button", { name: m, exact: true }).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }

  // A scan's outcome renders below the controls, so the button does not move.
  await page.getByLabel("scan input").fill("NOT-A-REAL-CODE-3");
  await logButton.click();
  await expect(page.getByText(/no matching item/i)).toBeVisible();
  await page.mouse.move(0, 0);          // release :active, whose press scale is not a move
  const after = await logButton.boundingBox();
  for (const k of ["x", "y", "width", "height"] as const) {
    expect(Math.abs(after![k] - before![k]), `Log button ${k}`).toBeLessThanOrEqual(1);
  }

  for (const name of ["scan", "status", "items", "Event log", "sync", "health"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box!.height, `nav ${name}`).toBeGreaterThanOrEqual(44);
  }

  await tab(page, "items");
  const register = await page.getByRole("button", { name: "Register item", exact: true }).boundingBox();
  expect(register!.height).toBeGreaterThanOrEqual(44);

  // On a phone the same targets live in the bottom bar, each at least 44 px.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const name of ["scan", "status", "items", "Event log", "sync", "health"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box!.height, `mobile nav ${name}`).toBeGreaterThanOrEqual(44);
    expect(box!.width, `mobile nav ${name}`).toBeGreaterThanOrEqual(44);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
  }
  expect(external).toEqual([]);
});

test("no two controls share a name, and only the visible nav is in the accessibility tree", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(vp);
    const where = `${vp.width}x${vp.height}`;
    // The sidebar and the bottom bar are both in the DOM; exactly one is exposed.
    await expect(page.getByRole("navigation", { name: "Main" }), where).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Record scan", exact: true }), where).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Event log", exact: true }), where).toHaveCount(1);
    await expect(page.getByRole("button", { name: /^log$/i }), where).toHaveCount(0);
    const names = await page.getByRole("button").evaluateAll((els) =>
      els.map((el) => (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().toLowerCase()));
    const dupes = names.filter((n, i) => n && names.indexOf(n) !== i);
    expect(dupes, `${where}: buttons with the same name`).toEqual([]);
  }
  expect(external).toEqual([]);
});

/** True when two client rects overlap by more than a hairline. */
function overlaps(a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }) {
  return a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1
    && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1;
}

test("a toast never covers the top bar or the bottom nav", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 820, height: 1180 }, { width: 390, height: 844 }]) {
    const where = `${vp.width}x${vp.height}`;
    await page.setViewportSize(vp);
    await tab(page, "items");
    await page.getByLabel("description").fill(`Toast probe ${where}`);
    await page.getByRole("button", { name: "Register item", exact: true }).click();
    const toast = page.getByText("Item registered.").last();
    await expect(toast, where).toBeVisible();
    await settled(page, `${where} toast`);              // measured at rest, not sliding in
    // The toast's own card, not just its text.
    const card = await toast.evaluate((el) => {
      const box = (el.closest("[role=status]")?.parentElement ?? el).getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    });
    const header = await page.locator("header").first().boundingBox();
    expect(overlaps(card, header!), `${where}: toast over the top bar`).toBe(false);
    const nav = page.getByRole("navigation", { name: "Main" });
    if (vp.width < 1024) {
      const bar = await nav.boundingBox();
      expect(overlaps(card, bar!), `${where}: toast over the bottom nav`).toBe(false);
    }
    expect(card.y + card.height, `${where}: toast off screen`).toBeLessThanOrEqual(vp.height);
    if (vp.width === 1280) await page.screenshot({ path: join(SHOTS, "ledger-toast-after-1280.png") });
    if (vp.width === 390) await page.screenshot({ path: join(SHOTS, "ledger-toast-after-390.png") });
    await expect(toast).toBeHidden({ timeout: 10_000 });
  }
  expect(external).toEqual([]);
});

test("the status table keeps ids, statuses, codes and times on one line, scrolling inside its card", async ({ page }) => {
  await isolate(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(host.url);
  await login(page);
  await tab(page, "items");
  await page.getByLabel("description").fill("Wide status probe");
  await page.getByLabel("gtin").fill("00614141999996");
  await page.getByRole("button", { name: "Register item", exact: true }).click();
  await tab(page, "scan");
  for (const code of ["LOC-BACK-A1", "00614141999996"]) {
    await page.getByLabel("scan input").fill(code);
    await page.getByRole("button", { name: "Record scan", exact: true }).click();
    await expect(page.locator("[data-scan-pending]")).toHaveCount(0);
  }
  await tab(page, "status");
  await expect(page.locator("tbody tr").filter({ hasText: "on-shelf-LOC-BACK-A1" }).first()).toBeVisible();

  for (const vp of [{ width: 1280, height: 800 }, { width: 1024, height: 768 }, { width: 820, height: 1180 }]) {
    await page.setViewportSize(vp);
    const where = `${vp.width}x${vp.height}`;
    const wrapped = await page.locator("tbody td").evaluateAll((cells) => cells
      .filter((td) => ["Item", "Status", "Code", "Last seen"].includes(td.getAttribute("data-label") ?? ""))
      .filter((td) => {
        // Lines of text only: the status dot is a box of its own and sits mid-line.
        const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
        const tops = new Set<number>();
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          if (!n.textContent?.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          for (const r of range.getClientRects()) tops.add(Math.round(r.top / 4));
        }
        return tops.size > 1;
      })
      .map((td) => `${td.getAttribute("data-label")}: ${td.textContent}`));
    expect(wrapped, `${where}: cells broken across lines`).toEqual([]);
    const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(pageOverflow, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(0);
    if (vp.width === 1280) await page.screenshot({ path: join(SHOTS, "ledger-status-after-1280.png") });
  }
  expect(external).toEqual([]);
});

test("Fitts: the guide, the codes views and the print view keep every control at 44 px", async ({ page }) => {
  await isolate(page);
  for (const vp of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(vp);
    await page.goto(host.url);
    await login(page);
    const where = `${vp.width}x${vp.height}`;
    const small = async (scope: string) => page.locator(scope).locator("button, select, input:not([type=checkbox])")
      .evaluateAll((els) => els
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => ({ name: el.getAttribute("aria-label") ?? el.textContent?.trim() ?? el.tagName, box: el.getBoundingClientRect() }))
        .filter((c) => c.box.height < 44 || c.box.width < 44)
        .map((c) => `${c.name} ${Math.round(c.box.width)}x${Math.round(c.box.height)}`));
    if (await page.getByTestId("scan-guide").count() === 0) {
      await page.getByRole("button", { name: "What to scan", exact: true }).click();
    }
    expect(await small('[data-testid="scan-guide"]'), `${where} guide`).toEqual([]);
    await tab(page, "items");
    expect(await small('[aria-label="items view"]'), `${where} items view`).toEqual([]);
    await page.getByRole("button", { name: "Places", exact: true }).click();
    await page.getByRole("button", { name: "Print shelf labels" }).click();
    expect(await small(".print-toolbar"), `${where} print toolbar`).toEqual([]);
    // Nothing on the page scrolls sideways, at either size.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${where}: sideways scroll`).toBeLessThanOrEqual(0);
    await page.getByRole("button", { name: "Close print preview" }).click();
  }
  expect(external).toEqual([]);
});

test("Doherty and Fitts on the new flows: a count's summary is fed back in time, every new control 44 px", async ({ page }) => {
  await isolate(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(host.url);
  await login(page);
  for (const code of ["LOC-BACK-G6", "CMD-CYCLE-COUNT"]) await timedScan(page, code);
  const done = await timedScan(page, "CMD-DONE");
  expect(done.ackMs, "CMD-DONE: first feedback painted").toBeLessThan(BUDGETS.dohertyMs);
  expect(done.doneMs, "CMD-DONE: count summary painted").toBeLessThan(BUDGETS.scanOutcomeMs);
  const summary = page.getByTestId("count-summary");
  await expect(summary).toBeVisible();
  for (const name of ["Finish count", "Record the count", "Keep counting"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box!.height, name).toBeGreaterThanOrEqual(44);
  }
  await summary.getByRole("button", { name: "Record the count", exact: true }).click();

  await tab(page, "items");
  await page.getByRole("button", { name: "Relabel", exact: true }).click();
  for (const label of ["The label it carries now", "Its new RFID tag or GTIN barcode", "Admin PIN"]) {
    const box = await page.getByLabel(label).boundingBox();
    expect(box!.height, label).toBeGreaterThanOrEqual(44);
  }
  await tab(page, "status");
  for (const name of ["Item status", "Movement"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box!.height, name).toBeGreaterThanOrEqual(44);
  }
  await page.getByRole("button", { name: "Movement", exact: true }).click();
  const choose = await page.getByText("Choose a file").boundingBox();
  expect(choose!.height).toBeGreaterThanOrEqual(44);
  expect(external).toEqual([]);
});

test("Hick and Miller: no more than 7 top-level navigation entries", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);
  const desktop = await page.getByRole("navigation", { name: "Main" }).getByRole("button").count();
  expect(desktop).toBeGreaterThan(0);
  expect(desktop).toBeLessThanOrEqual(7);

  await page.setViewportSize({ width: 390, height: 844 });
  const phone = await page.getByRole("navigation", { name: "Main" }).getByRole("button").count();
  expect(phone).toBeLessThanOrEqual(7);
});

test("the scan box's placeholder fits on a phone, untruncated", async ({ page }) => {
  await isolate(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(host.url);
  await login(page);
  const fit = await page.getByLabel("scan input").evaluate((el) => {
    const input = el as HTMLInputElement;
    const cs = getComputedStyle(input);
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const text = ctx.measureText(input.placeholder).width;
    const room = input.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    return { text, room, placeholder: input.placeholder };
  });
  expect(fit.text, `"${fit.placeholder}" needs ${fit.text}px, has ${fit.room}px`).toBeLessThanOrEqual(fit.room);
  expect(external).toEqual([]);
});

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const;

const WCAG_21_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/**
 * One axe audit of one screen, at rest, inside its own budget.
 *
 * Scope: "page" audits the whole document; "main" audits only <main>. The top
 * bar and the navigation are one component on every tab, so each run audits
 * them whole on the name gate, on the first screen after sign-in, and on the
 * print overlay (rendered outside <main>); the other tabs differ only inside
 * <main>, so that is all they audit. Every WCAG 2.1 A and AA rule stays on:
 * nothing is disabled to save time.
 *
 * Legacy mode runs axe.run in the page. The default mode runs axe in parts and
 * opens a fresh page for the last step of every audit, which exists to reach
 * cross-origin iframes; this app has none, and on a Windows runner that extra
 * page (a renderer process each time, 13 per run) took up to 10 s to create.
 *
 * The time each audit took is logged, so a slow runner shows up as a trend
 * long before it shows up as a failure.
 */
async function axeAudit(page: Page, screen: string, scope: "page" | "main"): Promise<void> {
  await test.step(`axe: ${screen}`, async () => {
    await settled(page, screen);
    const builder = new AxeBuilder({ page }).withTags(WCAG_21_AA).setLegacyMode(true);
    if (scope === "main") builder.include("main");
    const started = Date.now();
    const result = await withDeadline(builder.analyze(), BUDGETS.axeAuditMs,
      `${screen}: axe did not finish in ${BUDGETS.axeAuditMs} ms`);
    const ms = Date.now() - started;
    const nodes = await page.evaluate((sel) => document.querySelectorAll(`${sel} *`).length,
      scope === "main" ? "main" : "html");
    console.log(`axe ${screen} (${scope}, ${nodes} elements): ${ms} ms`);
    const summary = result.violations.map((v) =>
      `${screen}: ${v.id} (${v.impact}) x${v.nodes.length} — ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
    expect(summary).toEqual([]);
  });
}

test("the loading screen is audited on purpose, and it is accessible", async ({ page }) => {
  await isolate(page);
  // Hold the app's first question to the host, so it stays on the loading
  // screen for exactly as long as this test needs.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route("**/api/meta", async (route) => { await held; await route.continue(); });
  await page.goto(host.url);
  await expect(page.locator("[aria-busy=true]")).toBeAttached();
  await expect(page.locator("html")).not.toHaveAttribute("data-app-ready");
  await axeAudit(page, "loading screen", "page");
  await expect(page.getByRole("status").filter({ hasText: "Starting the inventory ledger" })).toBeAttached();
  release();
  await appReady(page);
  await expect(page.getByLabel("your name")).toBeVisible();
  expect(external).toEqual([]);
});

for (const vp of VIEWPORTS) for (const theme of ["light", "dark"] as const) {
  test(`WCAG 2.1 AA: axe finds no violations on any screen (${vp.name}, ${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await isolate(page);
    await page.addInitScript((t) => { localStorage.setItem("ledger-theme", t); }, theme);
    await page.goto(host.url);
    // load fires while the app is still booting behind its loading screen;
    // the name gate is audited once the app says it is ready, never before.
    await appReady(page);

    await axeAudit(page, "name gate", "page");
    await login(page);
    await page.getByLabel("scan input").fill("NOT-A-REAL-CODE-4");
    await page.getByRole("button", { name: "Record scan", exact: true }).click();
    await expect(page.getByText(/no matching item/i)).toBeVisible();
    // The guide is open on a first visit; audit it with a Test-a-scan answer showing.
    await page.getByLabel("code to test").fill("LOC:A1");
    await page.getByRole("button", { name: "Test", exact: true }).click();
    await expect(page.getByTestId("test-scan-result")).toContainText("older label format");
    await axeAudit(page, "scan", "page");
    for (const name of ["status", "items", "Event log", "sync", "health"]) {
      await tab(page, name);
      await axeAudit(page, name, "main");
    }
    await tab(page, "items");
    for (const view of ["Relabel", "Item codes", "Places", "Commands"]) {
      await page.getByRole("button", { name: view, exact: true }).click();
      await axeAudit(page, `items: ${view}`, "main");
    }
    await page.getByRole("button", { name: "Item master", exact: true }).click();
    await page.getByLabel("description").fill(`Axe probe ${vp.name} ${theme}`);
    await page.getByRole("button", { name: "Register item", exact: true }).click();
    await page.getByRole("button", { name: /^ITM-/ }).first().click();
    await axeAudit(page, "item detail", "main");
    await page.getByRole("button", { name: "Retire item", exact: true }).click();
    await axeAudit(page, "item detail: retire form", "main");
    await page.getByRole("button", { name: "Keep it in use", exact: true }).click();
    await tab(page, "status");
    await page.getByRole("button", { name: "Movement", exact: true }).click();
    await page.getByTestId("rfid-settings").locator("summary").click();
    await axeAudit(page, "status: movement, settings open", "main");
    await page.getByRole("button", { name: "Item status", exact: true }).click();
    await tab(page, "items");
    await page.getByRole("button", { name: "Commands", exact: true }).click();
    await page.getByRole("button", { name: "Print command sheet" }).click();
    await axeAudit(page, "print: command sheet", "page");
    await page.getByRole("button", { name: "Shelf labels", exact: true }).click();
    await axeAudit(page, "print: shelf labels", "page");
    await page.getByRole("button", { name: "Close print preview" }).click();
    expect(external).toEqual([]);
  });
}
