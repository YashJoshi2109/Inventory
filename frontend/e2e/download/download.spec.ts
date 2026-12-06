import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/**
 * /download with a mocked latest.json. Each visitor's device must get the
 * right primary action; an unreachable or malformed latest.json must say
 * downloads are unavailable and show no version; axe finds nothing in light
 * or dark.
 */

const HASH = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const VERSION = "1.4.2";
const BASE = `https://storage.googleapis.com/sierlab-inv-downloads/desktop/${VERSION}`;
const MANIFEST = {
  version: VERSION,
  released_at: "2026-12-04T17:30:00.000Z",
  files: [
    { platform: "windows", arch: "x64", kind: "zip", name: "InventoryLedger-win-x64.zip", size: 103_809_024, sha256: HASH, url: `${BASE}/InventoryLedger-win-x64.zip` },
    { platform: "windows", arch: "x64", kind: "portable-exe", name: "InventoryLedger.exe", size: 103_500_000, sha256: HASH, url: `${BASE}/InventoryLedger.exe` },
    { platform: "macos", arch: "arm64", kind: "dmg", name: "InventoryLedger-mac-arm64.dmg", size: 118_489_088, sha256: HASH, url: `${BASE}/InventoryLedger-mac-arm64.dmg` },
    { platform: "macos", arch: "arm64", kind: "zip", name: "InventoryLedger-mac-arm64.zip", size: 114_294_784, sha256: HASH, url: `${BASE}/InventoryLedger-mac-arm64.zip` },
  ],
};

const UA = {
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  macChrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  macSafari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

type Manifest = "ok" | "unreachable" | "malformed" | "404";

async function setup(page: Page, context: BrowserContext, opts: {
  manifest?: Manifest; theme?: "light" | "dark"; uaData?: { platform: string; architecture?: string } | null;
} = {}) {
  const { manifest = "ok", theme = "light", uaData = null } = opts;
  await context.addInitScript(([t, hints]) => {
    localStorage.setItem("sierlab-theme", JSON.stringify({ state: { theme: t }, version: 0 }));
    // Client hints as a Chromium browser on that system would give them; null removes them (Safari, Firefox).
    Object.defineProperty(Navigator.prototype, "userAgentData", {
      configurable: true,
      get: () => hints === null ? undefined : {
        platform: hints.platform,
        getHighEntropyValues: async () => (hints.architecture ? { architecture: hints.architecture } : {}),
      },
    });
  }, [theme, uaData] as const);
  await page.route("**/desktop/latest.json", (route) => {
    if (manifest === "unreachable") return route.abort("internetdisconnected");
    if (manifest === "404") return route.fulfill({ status: 404, body: "<Error>NoSuchKey</Error>" });
    if (manifest === "malformed") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ version: "9.9.9", files: [] }) });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MANIFEST) });
  });
  await page.goto("/download");
  await expect(page.getByRole("heading", { level: 1, name: "Get the Inventory Ledger" })).toBeVisible();
}

test.describe("each device gets the right primary action", () => {
  test.describe("Windows", () => {
    test.use({ userAgent: UA.windows });
    test("Windows zip, with version, date, size and SHA-256", async ({ page, context }) => {
      await setup(page, context, { uaData: { platform: "Windows", architecture: "x86" } });
      await expect(page.getByRole("tab", { name: /Windows/ })).toHaveAttribute("aria-selected", "true");
      const primary = page.getByTestId("primary-download");
      await expect(primary).toHaveAttribute("href", `${BASE}/InventoryLedger-win-x64.zip`);
      await expect(primary).toHaveText(/Download for Windows/);
      await expect(page.getByTestId("release-version")).toHaveText(VERSION);
      await expect(page.getByTestId("file-size")).toHaveText("99.0 MB");
      await expect(page.getByTestId("file-sha256")).toHaveAttribute("data-sha256", HASH);
      await expect(page.getByText("December 4, 2026")).toBeVisible();
      await expect(page.getByText("Run anyway")).toBeVisible();
    });
  });

  test.describe("Mac, Apple silicon (Chromium client hints)", () => {
    test.use({ userAgent: UA.macChrome });
    test("Mac dmg, no warning", async ({ page, context }) => {
      await setup(page, context, { uaData: { platform: "macOS", architecture: "arm" } });
      await expect(page.getByRole("tab", { name: /^Mac/ })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("primary-download")).toHaveAttribute("href", `${BASE}/InventoryLedger-mac-arm64.dmg`);
      await expect(page.getByTestId("intel-notice")).toHaveCount(0);
      await expect(page.getByTestId("mac-check")).toHaveCount(0);
      await expect(page.getByText("Open Anyway")).toBeVisible();
    });
  });

  test.describe("Mac, Intel (Chromium client hints)", () => {
    test.use({ userAgent: UA.macChrome });
    test("explains Intel is not supported; the dmg is not the primary action", async ({ page, context }) => {
      await setup(page, context, { uaData: { platform: "macOS", architecture: "x86" } });
      await expect(page.getByTestId("intel-notice")).toBeVisible();
      await expect(page.getByTestId("intel-notice")).toContainText("Intel processor");
      await expect(page.getByTestId("primary-download")).toHaveCount(0);
      await expect(page.getByTestId("secondary-download")).toHaveText(/Apple silicon/);
    });
  });

  test.describe("Mac, Safari (CPU unknown)", () => {
    test.use({ userAgent: UA.macSafari });
    test("offers the dmg and says how to check the chip", async ({ page, context }) => {
      await setup(page, context, { uaData: null });
      await expect(page.getByTestId("primary-download")).toHaveAttribute("href", /mac-arm64\.dmg$/);
      await expect(page.getByTestId("mac-check")).toContainText("About This Mac");
    });
  });

  test.describe("Android", () => {
    test.use({ userAgent: UA.android, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    test("the phone app, with Chrome install steps", async ({ page, context }) => {
      await setup(page, context, { uaData: { platform: "Android" } });
      await expect(page.getByRole("tab", { name: /Android/ })).toHaveAttribute("aria-selected", "true");
      const primary = page.getByTestId("primary-download");
      await expect(primary).toHaveAttribute("href", /\/ledger\/$/);
      await expect(primary).toHaveText(/Open the phone app/);
      await expect(page.getByRole("tabpanel")).toContainText("Install app");
    });
  });

  test.describe("iPhone", () => {
    test.use({ userAgent: UA.iphone, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    test("the phone app, with Safari Add to Home Screen steps", async ({ page, context }) => {
      await setup(page, context, { uaData: null });
      await expect(page.getByRole("tab", { name: /iPhone/ })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("primary-download")).toHaveAttribute("href", /\/ledger\/$/);
      await expect(page.getByRole("tabpanel")).toContainText("Add to Home Screen");
    });
  });

  test.describe("Linux", () => {
    test.use({ userAgent: UA.linux });
    test("says there is no Linux build and opens on Windows", async ({ page, context }) => {
      await setup(page, context, { uaData: { platform: "Linux" } });
      await expect(page.getByTestId("detected")).toContainText("no desktop program for Linux");
      await expect(page.getByRole("tab", { name: /Windows/ })).toHaveAttribute("aria-selected", "true");
    });
  });
});

test.describe("honest when latest.json cannot be used", () => {
  test.use({ userAgent: UA.windows });
  for (const manifest of ["unreachable", "404", "malformed"] as const) {
    test(`${manifest}: downloads unavailable, no version anywhere`, async ({ page, context }) => {
      await setup(page, context, { manifest, uaData: { platform: "Windows" } });
      await expect(page.getByTestId("downloads-unavailable")).toContainText("Desktop downloads are unavailable right now.");
      await expect(page.getByTestId("primary-download")).toHaveCount(0);
      await expect(page.getByTestId("release-version")).toHaveCount(0);
      await expect(page.locator("main")).not.toContainText("9.9.9");
      await expect(page.locator("main")).not.toContainText(VERSION);
      // The phone app does not depend on latest.json.
      await page.getByRole("tab", { name: /Android/ }).click();
      await expect(page.getByTestId("primary-download")).toHaveAttribute("href", /\/ledger\/$/);
    });
  }

  test("Try again recovers once latest.json is back", async ({ page, context }) => {
    let up = false;
    await setup(page, context, { manifest: "unreachable", uaData: { platform: "Windows" } });
    await page.unroute("**/desktop/latest.json");
    await page.route("**/desktop/latest.json", (route) => up
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MANIFEST) })
      : route.abort());
    up = true;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("release-version")).toHaveText(VERSION);
  });
});

test.describe("tabs and layout", () => {
  test.use({ userAgent: UA.windows });
  test("arrow keys move between devices", async ({ page, context }) => {
    await setup(page, context, { uaData: { platform: "Windows" } });
    await page.getByRole("tab", { name: /Windows/ }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name: /^Mac/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: /^Mac/ })).toBeFocused();
    await page.keyboard.press("End");
    await expect(page.getByRole("tab", { name: /iPhone/ })).toHaveAttribute("aria-selected", "true");
  });

  for (const width of [360, 768, 1440]) {
    test(`no horizontal scroll at ${width}px`, async ({ page, context }) => {
      await page.setViewportSize({ width, height: 900 });
      await setup(page, context, { uaData: { platform: "Windows" } });
      await expect(page.getByTestId("release-version")).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }

  test("the QR code points at the phone app", async ({ page, context }) => {
    await setup(page, context, { uaData: { platform: "Windows" } });
    await expect(page.getByTestId("ledger-qr")).toHaveAttribute("aria-label", /\/ledger\/$/);
    await expect(page.getByTestId("ledger-qr").locator("path")).toHaveCount(1);
  });
});

test.describe("accessibility", () => {
  for (const theme of ["light", "dark"] as const) {
    for (const [name, ua, hints, manifest] of [
      ["windows", UA.windows, { platform: "Windows" }, "ok"],
      ["mac intel", UA.macChrome, { platform: "macOS", architecture: "x86" }, "ok"],
      ["iphone", UA.iphone, null, "ok"],
      ["unavailable", UA.windows, { platform: "Windows" }, "unreachable"],
    ] as const) {
      test.describe(`${name}, ${theme}`, () => {
        test.use({ userAgent: ua });
        test(`axe: 0 violations (${name}, ${theme})`, async ({ page, context }) => {
          await setup(page, context, { theme, uaData: hints, manifest });
          await expect(page.getByTestId(manifest === "ok" ? (name === "iphone" ? "primary-download" : "file-name") : "downloads-unavailable").first()).toBeVisible();
          await expect(page.getByTestId("ledger-qr").locator("path")).toHaveCount(1);
          const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
          expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
        });
      });
    }
  }
});

const SHOTS = process.env.SCREENSHOT_DIR
  ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".screenshots");

test.describe("screenshots", () => {
  for (const [label, viewport, ua, hints] of [
    ["390x844", { width: 390, height: 844 }, UA.iphone, null],
    ["1440x900", { width: 1440, height: 900 }, UA.windows, { platform: "Windows" }],
  ] as const) {
    for (const theme of ["light", "dark"] as const) {
      test.describe(`${label} ${theme}`, () => {
        test.use({ userAgent: ua, viewport });
        test(`download-${label}-${theme}`, async ({ page, context }) => {
          await setup(page, context, { theme, uaData: hints });
          await expect(page.getByTestId("ledger-qr").locator("path")).toHaveCount(1);
          mkdirSync(SHOTS, { recursive: true });
          await page.screenshot({ path: join(SHOTS, `download-${label}-${theme}.png`), fullPage: true });
        });
      });
    }
  }
});
