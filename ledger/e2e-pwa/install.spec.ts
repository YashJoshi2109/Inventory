import { test, expect } from "@playwright/test";
import { IPHONE_UA, openApp, phoneContext, scan, shot, signIn, tab } from "./helpers.ts";

/**
 * Installable and offline: the manifest and every icon it names are real,
 * the service worker precaches the shell so a reload in airplane mode opens
 * the app and records scans, the install prompt is offered on Chrome and the
 * Add to Home Screen steps on iOS, and persistent storage is asked for.
 */

test("the manifest is valid and every icon it names is a real PNG of the stated size", async ({ page }) => {
  const res = await page.request.get("/ledger/manifest.webmanifest");
  expect(res.ok()).toBe(true);
  const manifest = await res.json();
  expect(manifest).toMatchObject({ display: "standalone", start_url: "./", scope: "./" });
  const purposes = new Set<string>();
  await page.goto("/ledger/");
  for (const icon of manifest.icons as { src: string; sizes: string; type: string; purpose: string }[]) {
    purposes.add(icon.purpose);
    const r = await page.request.get(`/ledger/${icon.src}`);
    expect(r.headers()["content-type"]).toBe("image/png");
    const size = await page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      return `${img.naturalWidth}x${img.naturalHeight}`;
    }, `/ledger/${icon.src}`);
    expect(size).toBe(icon.sizes);
  }
  expect([...purposes].sort()).toEqual(["any", "maskable"]);
  for (const sel of ['link[rel="manifest"]', 'link[rel="apple-touch-icon"]', 'meta[name="theme-color"]']) {
    await expect(page.locator(sel)).toHaveCount(1);
  }
  expect(await page.locator('meta[name="viewport"]').getAttribute("content")).toContain("viewport-fit=cover");
});

test("after one visit it opens and records scans in airplane mode", async ({ browser }) => {
  const ctx = await phoneContext(browser);
  const page = await openApp(ctx);
  // The phone build says where its rows really are: this browser, then the cloud. Never "CSV files".
  const story = page.getByTestId("record-story");
  await expect(story).toContainText("Scans are stored on this device, in this browser.");
  await expect(story).not.toContainText(/CSV|Nothing leaves/);
  await signIn(page, "erin");

  await ctx.setOffline(true);
  await page.reload();
  await expect(page.getByLabel("your name")).toBeVisible();
  await shot(page, "pwa-offline-reload-name-gate");
  await signIn(page, "erin");
  await scan(page, "LOC-BACK-A1");
  await expect(page.locator("[data-scan-result]")).toContainText("Armed");
  await shot(page, "pwa-offline-scan");

  // The cloud relay is not reachable and nothing pretends it was.
  await tab(page, "sync");
  await expect(page.getByTestId("cloud-last-synced")).toHaveText("Never synced to cloud");
  await ctx.close();
});

test("the first offline launch right after a first visit opens in under 2 s", async ({ browser }) => {
  // First visit, nothing else: no sign-in, no waiting around. The shell must
  // be cached and the page controlled within seconds of the first load
  // (index.html starts the registration before the bundle runs), and the
  // offline launch that follows must not wait on the network for anything.
  const ctx = await phoneContext(browser);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => { throw new Error(`uncaught page error: ${e.message}`); });
  const t0 = Date.now();
  await page.goto("/ledger/");
  await expect(page.getByLabel("your name")).toBeVisible();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { polling: 50, timeout: 10_000 });
  const readyMs = Date.now() - t0;
  console.log(`offline-ready ${readyMs} ms after the first navigation`);
  expect(readyMs, "shell cached and page controlled").toBeLessThan(5_000);

  await ctx.setOffline(true);
  const t1 = Date.now();
  await page.reload({ timeout: 10_000 });
  await expect(page.getByLabel("your name")).toBeVisible({ timeout: 10_000 });
  const offlineMs = Date.now() - t1;
  console.log(`offline launch rendered in ${offlineMs} ms`);
  expect(offlineMs).toBeLessThan(2_000);

  // A second offline launch, as on every later day.
  const t2 = Date.now();
  await page.reload({ timeout: 10_000 });
  await expect(page.getByLabel("your name")).toBeVisible({ timeout: 10_000 });
  expect(Date.now() - t2).toBeLessThan(2_000);
  await shot(page, "pwa-first-offline-launch");
  await ctx.close();
});

test("Chrome's install prompt becomes an Install button", async ({ browser }) => {
  const ctx = await phoneContext(browser);
  const page = await openApp(ctx);
  await signIn(page, "finn");
  // Headless Chromium never decides a page is installable, so the event the
  // browser would fire is fired here, with the same shape.
  await page.evaluate(() => {
    const e = new Event("beforeinstallprompt", { cancelable: true }) as Event & Record<string, unknown>;
    (window as unknown as Record<string, unknown>).__prompted = false;
    e.prompt = async () => { (window as unknown as Record<string, unknown>).__prompted = true; };
    e.userChoice = Promise.resolve({ outcome: "accepted" });
    window.dispatchEvent(e);
  });
  const install = page.getByTestId("install-app");
  await expect(install).toBeVisible();
  const box = await install.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await shot(page, "pwa-install-prompt-android");
  await install.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as Record<string, unknown>).__prompted)).toBe(true);
  await expect(install).toBeHidden();
  await ctx.close();
});

test("iOS Safari gets the Add to Home Screen steps instead", async ({ browser }) => {
  const ctx = await phoneContext(browser, { userAgent: IPHONE_UA });
  const page = await ctx.newPage();
  await page.goto("/ledger/");
  await signIn(page, "gia");
  await expect(page.getByTestId("ios-install")).toContainText("Add to Home Screen");
  await shot(page, "pwa-install-ios-instructions");
  await page.getByRole("button", { name: "dismiss install hint" }).click();
  await expect(page.getByTestId("ios-install")).toBeHidden();
  await ctx.close();
});

test("persistent storage is asked for and the answer is shown", async ({ browser }) => {
  const ctx = await phoneContext(browser);
  const page = await openApp(ctx);
  await signIn(page, "hal");
  await tab(page, "health");
  await expect(page.getByTestId("persistence")).toHaveText(/^(persisted|best-effort)$/);
  await ctx.close();
});
