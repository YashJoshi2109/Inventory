import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Must match the user playwright.pwa.config.ts creates. */
export const E2E_USER = "e2e-phone";
export const E2E_PASSWORD = "e2e-password-1";

/** Screenshots land in the repository's .playwright-mcp/ (gitignored). */
export const SHOTS = fileURLToPath(new URL("../../.playwright-mcp/", import.meta.url));
mkdirSync(SHOTS, { recursive: true });
export const shot = (page: Page, name: string) =>
  page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false });

export const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

export const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 "
  + "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

export async function phoneContext(browser: Browser, extra: Parameters<Browser["newContext"]>[0] = {}): Promise<BrowserContext> {
  return browser.newContext({ ...PHONE, ...extra });
}

/** Open the app and wait until its service worker controls the page. */
export async function openApp(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (e) => { throw new Error(`uncaught page error: ${e.message}`); });
  await page.goto("/ledger/");
  await page.waitForFunction(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    return Boolean(reg?.active);
  }, undefined, { timeout: 30_000 });
  // The first load is not controlled until the worker claims it.
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 30_000 });
  return page;
}

export async function signIn(page: Page, user: string) {
  await page.getByLabel("your name").fill(user);
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "scan", exact: true })).toBeVisible();
}

export const tab = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();

export async function scan(page: Page, value: string) {
  await tab(page, "scan");
  await page.getByLabel("scan input").fill(value);
  await page.getByRole("button", { name: "Record scan", exact: true }).click();
  await expect(page.locator("[data-scan-result]")).toBeVisible();
}

export async function connectCloud(page: Page, label: string) {
  await tab(page, "sync");
  const card = page.getByTestId("cloud-sync");
  await card.getByLabel("Username or email").fill(E2E_USER);
  await card.getByLabel("Password").fill(E2E_PASSWORD);
  await card.getByLabel("Name for this phone").fill(label);
  await card.getByRole("button", { name: "Connect this phone" }).click();
  await expect(card.getByText("Connected", { exact: true })).toBeVisible();
  await expect(card.getByTestId("cloud-last-synced")).toContainText("Last synced to cloud");
}

export async function syncCloud(page: Page) {
  await tab(page, "sync");
  const card = page.getByTestId("cloud-sync");
  const before = Number(await card.getAttribute("data-sync-runs"));
  await card.getByRole("button", { name: "Sync with cloud" }).click();
  await expect(card).toHaveAttribute("data-sync-runs", String(before + 1));
  await expect(card.getByRole("status")).toContainText("Synced:");
}

export async function statusRows(page: Page): Promise<string[]> {
  await tab(page, "status");
  await expect(page.locator("tbody tr").first()).toBeVisible();
  return page.locator("tbody tr").allTextContents();
}
