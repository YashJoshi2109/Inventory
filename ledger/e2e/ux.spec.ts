import { test, expect, type Page, type Request } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { startHost, cleanup, type RunningHost } from "./fixtures.ts";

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

async function login(page: Page, name = "yash") {
  await page.getByLabel("your name").fill(name);
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "scan", exact: true })).toBeVisible();
}

async function tab(page: Page, name: string) {
  await page.getByRole("button", { name, exact: true }).click();
}

/**
 * Time a scan from inside the page: from the form submit that Enter triggers
 * to the moment the finished outcome is in the DOM. Measuring in the page
 * keeps Playwright's own round trips out of the number.
 */
async function timedScan(page: Page, code: string): Promise<{ ackMs: number; doneMs: number }> {
  return page.evaluate(async (value) => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="scan input"]')!;
    const before = Number(document.querySelector("[data-scan-result]")?.getAttribute("data-scan-result") ?? 0);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const t0 = performance.now();
    let ackMs = -1;
    const done = new Promise<number>((resolve) => {
      const check = () => {
        if (ackMs < 0 && document.querySelector(`[data-scan-pending="${before + 1}"]`)) {
          ackMs = performance.now() - t0;
        }
        if (document.querySelector(`[data-scan-result="${before + 1}"]`)) {
          obs.disconnect();
          resolve(performance.now() - t0);
        }
      };
      const obs = new MutationObserver(check);
      obs.observe(document.body, { subtree: true, childList: true, attributes: true });
    });
    input.form!.requestSubmit();
    const doneMs = await done;
    return { ackMs: ackMs < 0 ? doneMs : ackMs, doneMs };
  }, code);
}

test("Doherty: every scan gives feedback in under 400 ms", async ({ page }) => {
  await isolate(page);
  await page.goto(host.url);
  await login(page);

  const timings = [];
  for (const code of ["LOC-BACK-A1", "NOT-A-REAL-CODE-1", "CMD-DONE", "LOC-RFID-DESK", "NOT-A-REAL-CODE-2"]) {
    timings.push(await timedScan(page, code));
  }
  console.log("scan feedback ms (ack/done):",
    timings.map((t) => `${t.ackMs.toFixed(0)}/${t.doneMs.toFixed(0)}`).join(" "));
  for (const t of timings) {
    expect(t.ackMs).toBeLessThan(400);
    expect(t.doneMs).toBeLessThan(400);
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

  const logButton = page.getByRole("button", { name: "Log", exact: true });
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

  for (const name of ["scan", "status", "items", "log", "sync", "health"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box!.height, `nav ${name}`).toBeGreaterThanOrEqual(44);
  }

  await tab(page, "items");
  const register = await page.getByRole("button", { name: "Register item", exact: true }).boundingBox();
  expect(register!.height).toBeGreaterThanOrEqual(44);

  // On a phone the same targets live in the bottom bar, each at least 44 px.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const name of ["scan", "status", "items", "log", "sync", "health"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box!.height, `mobile nav ${name}`).toBeGreaterThanOrEqual(44);
    expect(box!.width, `mobile nav ${name}`).toBeGreaterThanOrEqual(44);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
  }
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

for (const vp of VIEWPORTS) for (const theme of ["light", "dark"] as const) {
  test(`WCAG 2.1 AA: axe finds no violations on any screen (${vp.name}, ${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await isolate(page);
    await page.addInitScript((t) => { localStorage.setItem("ledger-theme", t); }, theme);
    await page.goto(host.url);

    const audit = async (screen: string) => {
      // Let entry animations settle so colours are measured at rest. A fixed
      // 400 ms was not always enough on a loaded CI runner: axe once caught the
      // scan outcome card mid-fade and reported its text as low contrast.
      await page.waitForTimeout(400);
      await page.waitForFunction(() =>
        document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity));
      const result = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      const summary = result.violations.map((v) =>
        `${screen}: ${v.id} (${v.impact}) x${v.nodes.length} — ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
      expect(summary).toEqual([]);
    };

    await audit("name gate");
    await login(page);
    await page.getByLabel("scan input").fill("NOT-A-REAL-CODE-4");
    await page.getByRole("button", { name: "Log", exact: true }).click();
    await expect(page.getByText(/no matching item/i)).toBeVisible();
    await audit("scan");
    for (const name of ["status", "items", "log", "sync", "health"]) {
      await tab(page, name);
      await audit(name);
    }
    expect(external).toEqual([]);
  });
}
