/**
 * Launches the desktop program under Playwright's Electron driver.
 *
 * The packaged binary is used when one has been built (release/), so CI tests
 * the program it ships; otherwise the source build (build/main.cjs) runs under
 * the electron package. Each instance gets its own root folder (config.ini +
 * data/), exactly as two unzipped copies on two laptops would have.
 */
import { _electron as electron, expect, type ElectronApplication, type Page } from "@playwright/test";
import { pbkdf2Sync } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The packaged executable, if release/ holds one for this platform. */
export function packagedExecutable(): string | null {
  if (process.env.LEDGER_DESKTOP_SOURCE === "1") return null;
  const release = join(DESKTOP, "release");
  if (!existsSync(release)) return null;
  if (process.platform === "win32") {
    const exe = join(release, "win-unpacked", "InventoryLedger.exe");
    return existsSync(exe) ? exe : null;
  }
  if (process.platform === "darwin") {
    for (const d of readdirSync(release).filter((n) => n.startsWith("mac"))) {
      const exe = join(release, d, "Inventory Ledger.app", "Contents", "MacOS", "Inventory Ledger");
      if (existsSync(exe)) return exe;
    }
  }
  return null;
}

/** Salted PBKDF2 in config.ini's format; 1000 rounds so the tests stay quick. */
export function pinHash(pin: string): string {
  const salt = Buffer.alloc(16, 7);
  return `pbkdf2_sha256$1000$${salt.toString("hex")}$${pbkdf2Sync(pin, salt, 1000, 32, "sha256").toString("hex")}`;
}

export interface Instance {
  app: ElectronApplication;
  page: Page;
  root: string;
  dataDir: string;
  /** Every request the main process refused (should stay empty). */
  blocked: () => Promise<string[]>;
  /** Every request the page made that was not to the app:// scheme. */
  external: string[];
  /** The main process's stdout and stderr and the page's console, for a failure report. */
  log: string[];
  close: () => Promise<void>;
}

export interface LaunchOptions {
  root?: string;
  /** Keys written into config.ini's [app] section before the first launch. */
  app?: Record<string, string>;
  /** Keys written into config.ini's [cloud] section, e.g. a local backend's base_url. */
  cloud?: Record<string, string>;
  /** Keys written into config.ini's [reader] section, e.g. the push endpoint's port and key. */
  reader?: Record<string, string>;

  /** Extra Chromium switches, e.g. a dead proxy for the no-network run. */
  extraArgs?: string[];
  colorScheme?: "light" | "dark";
}

export async function launch(opts: LaunchOptions = {}): Promise<Instance> {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), "ledger-desktop-"));
  if ((opts.app || opts.cloud || opts.reader) && !existsSync(join(root, "config.ini"))) {
    const lines = Object.entries(opts.app ?? {}).map(([k, v]) => `${k} = ${v}`);
    const cloud = Object.entries(opts.cloud ?? {}).map(([k, v]) => `${k} = ${v}`);
    const reader = Object.entries(opts.reader ?? {}).map(([k, v]) => `${k} = ${v}`);
    writeFileSync(join(root, "config.ini"), [
      "[app]", ...lines, "",
      ...(cloud.length ? ["[cloud]", ...cloud, ""] : []),
      ...(reader.length ? ["[reader]", ...reader, ""] : []),
    ].join("\n"));
  }
  const exe = packagedExecutable();
  const args = [...(exe ? [] : [DESKTOP]), `--root=${root}`, ...(opts.extraArgs ?? [])];
  const app = await electron.launch({
    ...(exe ? { executablePath: exe } : {}),
    args,
    colorScheme: opts.colorScheme ?? "light",
    timeout: 60_000,
  });
  const log: string[] = [];
  const stamp = () => new Date().toISOString().slice(11, 23);
  const proc = app.process();
  proc.stdout?.on("data", (b: Buffer) => log.push(`${stamp()} main: ${b.toString().trimEnd()}`));
  proc.stderr?.on("data", (b: Buffer) => log.push(`${stamp()} main!: ${b.toString().trimEnd()}`));
  const page = await app.firstWindow();
  if (process.env.E2E_LAG_DIR) {
    await app.evaluate((_e, dir) => {
      const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
      const f = `${dir}/main-lag-${process.pid}.log`;
      let last = Date.now();
      setInterval(() => {
        const now = Date.now();
        const lag = now - last - 50;
        if (lag > 100) fs.appendFileSync(f, `${new Date(now).toISOString()} ${lag}\n`);
        last = now;
      }, 50);
    }, process.env.E2E_LAG_DIR);
  }
  page.on("console", (m) => log.push(`${stamp()} page ${m.type()}: ${m.text()}`));
  const external: string[] = [];
  page.on("request", (r) => {
    const u = r.url();
    if (!u.startsWith("app://") && !u.startsWith("data:") && !u.startsWith("blob:")) external.push(`${r.method()} ${u}`);
  });
  page.on("pageerror", (e) => { throw new Error(`uncaught page error: ${e.message}`); });
  await page.waitForLoadState("domcontentloaded");
  const instance: Instance = {
    app, page, root, dataDir: join(root, "data"), external, log,
    blocked: () => app.evaluate(() => [...((globalThis as Record<string, unknown>).__ledgerBlockedRequests as string[])]),
    close: async () => { await app.close().catch(() => undefined); },
  };
  await appReady(instance);
  return instance;
}

/** `work`'s result, or `fallback` if it takes longer than `ms`. */
async function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/**
 * What the program looked like when it was not ready: the window as the main
 * process sees it, the document as the page sees it, and the tail of both
 * processes' output. Each probe is bounded, because an unresponsive page is
 * one of the things being diagnosed.
 */
export async function describeInstance(i: Instance): Promise<string> {
  const win = await within(i.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w) return "no window";
    const wc = w.webContents;
    return JSON.stringify({
      visible: w.isVisible(), focused: w.isFocused(), minimized: w.isMinimized(), bounds: w.getBounds(),
      url: wc.getURL(), loading: wc.isLoading(), crashed: wc.isCrashed(), pid: wc.getOSProcessId(),
    });
  }).catch((e) => `main process did not answer: ${e}`), 5_000, "main process did not answer in 5 s");
  const doc = await within(i.page.evaluate(() => JSON.stringify({
    readyState: document.readyState,
    visibility: document.visibilityState,
    appReady: document.documentElement.dataset.appReady ?? null,
    text: document.body?.innerText.slice(0, 160) ?? null,
  })).catch((e) => `page did not answer: ${e}`), 5_000, "page did not answer in 5 s");
  return [`window: ${win}`, `document: ${doc}`, "log (last 40 lines):", ...i.log.slice(-40)].join("\n  ");
}

/**
 * Wait for the app's own readiness marker, <html data-app-ready="ready">, set
 * once the ledger UI has booted (the preload bridge, IndexedDB, the CSV
 * reconcile) and its first real screen has committed. A launch is not done
 * until then; when it never comes, the failure says what the window and the
 * page were doing instead of "waiting for getByLabel".
 */
export async function appReady(i: Instance, timeout = 60_000): Promise<void> {
  const started = Date.now();
  try {
    await i.page.locator("html[data-app-ready]").waitFor({ state: "attached", timeout });
  } catch {
    throw new Error(`the program did not report ready within ${timeout} ms\n  ${await describeInstance(i)}`);
  }
  const state = await i.page.locator("html").getAttribute("data-app-ready");
  if (state !== "ready") throw new Error(`the program failed to boot (data-app-ready="${state}")\n  ${await describeInstance(i)}`);
  i.log.push(`ready ${Date.now() - started} ms after domcontentloaded`);
}

export function removeRoot(root: string): void {
  // A temp folder Windows still holds open is left for the runner to clear,
  // rather than failing a test that already passed.
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); } catch { /* ignore */ }
}

export const tab = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();

export async function login(page: Page, user: string): Promise<void> {
  await page.getByLabel("your name").fill(user);
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "scan", exact: true })).toBeVisible();
}

/** A USB keyboard-wedge scanner: keystrokes into the focused box, then Enter. */
export async function wedgeScan(page: Page, value: string): Promise<void> {
  await expect(page.getByLabel("scan input")).toBeFocused();
  await page.keyboard.type(value, { delay: 2 });
  await page.keyboard.press("Enter");
}

export async function registerItem(page: Page, description: string, gtin: string): Promise<void> {
  await tab(page, "items");
  await page.getByLabel("description").fill(description);
  await page.getByLabel("gtin").fill(gtin);
  await page.getByRole("button", { name: "Register item", exact: true }).click();
  await expect(page.getByText(description).first()).toBeVisible();
}

export async function syncNow(page: Page): Promise<void> {
  await tab(page, "sync");
  await page.getByRole("button", { name: "Sync now", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: /^synced:/ })).toBeVisible();
}

export async function statusTable(page: Page): Promise<string[]> {
  await tab(page, "status");
  await expect(page.locator("tbody tr").first()).toBeVisible();
  return page.locator("tbody tr").allTextContents();
}

export async function statusCode(page: Page): Promise<string> {
  await tab(page, "status");
  const row = page.locator("tbody tr").first();
  await expect(row).toBeVisible();
  return (await row.locator("td").nth(3).textContent()) ?? "";
}
