import { test, expect, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP, launch, login, packagedExecutable, pinHash, registerItem, removeRoot, statusCode,
  statusTable, syncNow, tab, wedgeScan, type Instance,
} from "./fixtures.ts";

/**
 * The desktop program, end to end, under Playwright's Electron driver.
 *
 * What a lab technician does with it, against real files: the name gate, a
 * wedge scan, two laptops on one sync folder, the conflict queue and the PIN,
 * a void, a relaunch, and a run with the network cut. Every test also checks
 * that no request left the program: the page's own requests are watched, and
 * the main process's refusals are read back.
 */

const PIN = "246810";
const GTIN = "00614141123452";
const ITEM = "NMC 21700 Cell";

const roots: string[] = [];
test.afterAll(() => { for (const r of roots) removeRoot(r); });

function track(i: Instance): Instance { roots.push(i.root); return i; }

async function noRequestsLeft(i: Instance): Promise<void> {
  expect(i.external, "requests the page made outside app://").toEqual([]);
  expect(await i.blocked(), "requests the main process refused").toEqual([]);
}

/** Milliseconds from the Enter of a wedge scan to the outcome naming `text`, timed in the page. */
async function timeWedgeScan(page: Page, value: string, text: string): Promise<number> {
  await page.evaluate((want) => {
    const w = window as unknown as { __scanMs: Promise<number> };
    w.__scanMs = new Promise<number>((resolve) => {
      let start = 0;
      const onKey = (e: KeyboardEvent) => { if (e.key === "Enter") start = performance.now(); };
      document.addEventListener("keydown", onKey, { capture: true });
      const check = () => {
        const el = document.querySelector("[data-scan-result]");
        if (start && el?.textContent?.includes(want)) {
          obs.disconnect();
          document.removeEventListener("keydown", onKey, { capture: true });
          resolve(performance.now() - start);
        }
      };
      const obs = new MutationObserver(check);
      obs.observe(document.body, { subtree: true, childList: true, characterData: true });
    });
  }, text);
  await wedgeScan(page, value);
  return page.evaluate(() => (window as unknown as { __scanMs: Promise<number> }).__scanMs);
}

test.describe.serial("one laptop", () => {
  let root = "";
  let deviceId = "";

  test("opens on the name gate, then Scan with the box focused; a wedge scan places an item in under 1 s, attributed", async () => {
    const a = track(await launch());
    root = a.root;
    const { page } = a;
    await expect(page).toHaveTitle(/Inventory Ledger/);
    await expect(page.getByLabel("your name")).toBeFocused();
    await login(page, "yash");
    await expect(page.getByLabel("scan input")).toBeFocused();

    await registerItem(page, ITEM, GTIN);
    await tab(page, "scan");
    await wedgeScan(page, "LOC-BACK-A1");
    await expect(page.getByText(/Armed:/)).toBeVisible();
    const ms = await timeWedgeScan(page, GTIN, ITEM);
    console.log(`wedge scan to item-on-shelf feedback: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(1000);
    await expect(page.locator("[data-scan-result]")).toContainText("place");

    await tab(page, "status");
    const row = page.locator("tbody tr").filter({ hasText: ITEM });
    await expect(row).toContainText("on Back shelves A-1");
    await expect(row.getByRole("cell", { name: "yash", exact: true })).toBeVisible();

    // The record of truth is the CSV beside the program, in the contract's shape.
    const meta = await page.evaluate(() => (window as unknown as { ledgerDesktop: { meta(): Promise<{ deviceId: string; dataDir: string }> } }).ledgerDesktop.meta());
    deviceId = meta.deviceId;
    expect(meta.dataDir).toBe(a.dataDir);
    const log = readFileSync(join(a.dataDir, `log_${deviceId}.csv`), "utf8");
    expect(log.split(/\r?\n/)[0]).toBe("event_id,device_id,seq,user,datetime_utc,event_type,value,location_context,"
      + "command_context,reader_id,antenna_id,avg_rssi_dbm,read_count,window_start_utc,window_end_utc,confidence,notes");
    expect(log).toMatch(new RegExp(`,yash,[^,]+,gtin,${GTIN},LOC-BACK-A1,place,`));
    expect(existsSync(join(a.dataDir, `items_${deviceId}.csv`))).toBe(true);
    expect(readFileSync(join(root, "config.ini"), "utf8")).toContain(`device_id = ${deviceId}`);

    // Remember a window size for the relaunch test.
    await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 40, y: 40, width: 901, height: 611 }));
    await page.waitForTimeout(700);
    await noRequestsLeft(a);
    await a.close();
  });

  test("a relaunch keeps the data, the device id and the window size", async () => {
    // Drop the browser-side index: the CSV files beside the program are the
    // record, and the relaunch must rebuild everything from them.
    rmSync(join(root, "data", "profile", "IndexedDB"), { recursive: true, force: true });
    const a = await launch({ root });
    const { page } = a;
    const bounds = await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
    expect(bounds.width).toBe(901);
    expect(bounds.height).toBe(611);
    await login(page, "yash");
    const meta = await page.evaluate(() => (window as unknown as { ledgerDesktop: { meta(): Promise<{ deviceId: string }> } }).ledgerDesktop.meta());
    expect(meta.deviceId).toBe(deviceId);
    await tab(page, "status");
    await expect(page.locator("tbody tr").filter({ hasText: ITEM })).toContainText("on Back shelves A-1");

    // A second launch on the same folder hands over to this window and exits.
    const exe = packagedExecutable();
    // Resolve the electron package only for a source run: requiring it when
    // the packaged program is under test made it download its own ~100 MB
    // binary synchronously in the middle of the suite ("Downloading Electron
    // binary..." in the Windows CI log), blocking the test worker meanwhile.
    const command = exe ?? (createRequire(import.meta.url)("electron") as unknown as string);
    const second = spawn(command, [...(exe ? [] : [DESKTOP]), `--root=${root}`], { stdio: "ignore" });
    const code = await new Promise<number | null>((resolve) => {
      const t = setTimeout(() => { second.kill(); resolve(-1); }, 20_000);
      second.on("exit", (c) => { clearTimeout(t); resolve(c); });
    });
    expect(code, "the second launch should exit on its own").toBe(0);
    expect(await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    await noRequestsLeft(a);
    await a.close();
  });
});

test("two instances on one sync folder: the conflict is queued, resolved with the PIN, and a void is a new row", async () => {
  test.setTimeout(240_000);
  const shared = mkdtempSync(join(tmpdir(), "ledger-desktop-shared-"));
  roots.push(shared);
  const a = track(await launch({ app: { device_id: "INVDESKA", sync_folder: shared, admin_pin_sha256: pinHash(PIN) } }));
  const b = track(await launch({ app: { device_id: "INVDESKB", admin_pin_sha256: pinHash(PIN) } }));
  await login(a.page, "alice");
  await login(b.page, "bob");

  // B has no folder yet and picks one with the native picker (stubbed: CI has
  // nobody to click it).
  await b.app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, shared);
  await tab(b.page, "sync");
  await expect(b.page.getByText("No folder set")).toBeVisible();
  await b.page.getByRole("button", { name: "Choose folder…", exact: true }).click();
  await expect(b.page.getByRole("status").filter({ hasText: "Sync folder saved." })).toBeVisible();
  await expect(b.page.getByLabel("Sync folder path")).toHaveValue(shared);
  expect(readFileSync(join(b.root, "config.ini"), "utf8")).toContain(`sync_folder = ${shared}`);

  await registerItem(a.page, ITEM, GTIN);
  await syncNow(a.page);
  await syncNow(b.page);

  // Offline, near-simultaneously: A places it, B checks it out.
  await tab(a.page, "scan");
  await wedgeScan(a.page, "LOC-BACK-A1");
  await wedgeScan(a.page, GTIN);
  await tab(b.page, "scan");
  await wedgeScan(b.page, "CMD-CHECKOUT");
  await wedgeScan(b.page, GTIN);

  await syncNow(a.page);
  await syncNow(b.page);
  await syncNow(a.page);
  expect(await statusCode(a.page)).toBe("conflict");
  expect(await statusCode(b.page)).toBe("conflict");
  expect(await statusTable(a.page)).toEqual(await statusTable(b.page));
  await tab(b.page, "sync");
  await expect(b.page.getByTestId("conflict-queue")).toContainText(/ITM-.+-0001/);

  // A wrong PIN is refused by the main process; the right one resolves it.
  const keepA = b.page.getByRole("button", { name: /^Keep INVDESKA-/ });
  await b.page.getByLabel("admin PIN").fill("000000");
  await keepA.click();
  await expect(b.page.getByRole("alert")).toContainText("bad admin PIN");
  await b.page.getByLabel("admin PIN").fill(PIN);
  await keepA.click();
  await expect(b.page.getByRole("status").filter({ hasText: /^kept INVDESKA-/ })).toBeVisible();
  await syncNow(b.page);
  await syncNow(a.page);
  expect(await statusCode(a.page)).toBe("on-shelf-LOC-BACK-A1");
  expect(await statusTable(a.page)).toEqual(await statusTable(b.page));
  await tab(a.page, "sync");
  await expect(a.page.getByTestId("queue-empty")).toBeVisible();

  // A voids its own placement with the PIN: a correction row is appended and
  // the original row is untouched; B sees it after a sync.
  const logA = join(a.dataDir, "log_INVDESKA.csv");
  const placeRow = readFileSync(logA, "utf8").split(/\r?\n/).find((l) => l.includes(",place,"))!;
  const placeId = placeRow.split(",")[0];
  await tab(a.page, "sync");
  await a.page.getByLabel("admin PIN").fill(PIN);
  await a.page.getByLabel("reason").fill("fat-finger");
  await a.page.getByLabel("event to correct").fill(placeId);
  await a.page.getByRole("button", { name: "Void", exact: true }).click();
  await expect(a.page.getByRole("status").filter({ hasText: `voided ${placeId}` })).toBeVisible();
  const after = readFileSync(logA, "utf8");
  expect(after).toContain(placeRow);
  expect(after).toMatch(new RegExp(`,correction,${placeId},,void,.*fat-finger`));
  await syncNow(a.page);
  await syncNow(b.page);
  await tab(b.page, "status");
  await expect(b.page.getByRole("cell", { name: "never seen" })).toBeVisible();

  // The PIN hash never reached either page.
  for (const i of [a, b]) {
    const seen = await i.page.evaluate(async () => {
      const d = (window as unknown as { ledgerDesktop: { meta(): Promise<unknown>; syncStatus(): Promise<unknown> } }).ledgerDesktop;
      return JSON.stringify([await d.meta(), await d.syncStatus(), localStorage, document.documentElement.outerHTML]);
    });
    expect(seen).not.toContain("pbkdf2");
  }
  await noRequestsLeft(a);
  await noRequestsLeft(b);
  await a.close();
  await b.close();
});

test("with the network cut, the whole workflow runs and no request leaves the program", async () => {
  // A dead proxy and a resolver that resolves nothing: any request Chromium did
  // let out would fail, and the guards below must refuse it before that.
  const a = track(await launch({
    extraArgs: ["--proxy-server=http://127.0.0.1:9", "--host-resolver-rules=MAP * ~NOTFOUND"],
  }));
  const { page } = a;
  await login(page, "dana");
  await registerItem(page, ITEM, GTIN);
  await tab(page, "scan");
  await wedgeScan(page, "LOC-RFID-DESK");
  await wedgeScan(page, GTIN);
  for (const t of ["status", "items", "Event log", "sync", "health"]) await tab(page, t);
  await tab(page, "status");
  await expect(page.locator("tbody tr").filter({ hasText: ITEM })).toContainText("on RFID desk");
  await noRequestsLeft(a);

  // And the guards hold when something does try: the page's CSP refuses a
  // fetch to another origin, and the main process cancels its own.
  const pageTry = await page.evaluate(() => fetch("https://example.com/").then(() => "sent", () => "refused"));
  expect(pageTry).toBe("refused");
  const mainTry = await a.app.evaluate(({ net }) => net.fetch("https://example.com/").then(() => "sent", () => "refused"));
  expect(mainTry).toBe("refused");
  expect(await a.blocked()).toEqual(["GET https://example.com/"]);
  await a.close();
});

test("security: isolated, sandboxed renderer, strict CSP, narrow preload API, no network port", async () => {
  const a = track(await launch());
  const prefs = await a.app.evaluate(({ BrowserWindow }) => {
    // Undocumented in the typings but public at run time: the preferences the page actually got.
    const wc = BrowserWindow.getAllWindows()[0].webContents as unknown as { getLastWebPreferences(): Electron.WebPreferences };
    const p = wc.getLastWebPreferences();
    return { contextIsolation: p.contextIsolation, nodeIntegration: p.nodeIntegration, sandbox: p.sandbox, webSecurity: p.webSecurity };
  });
  expect(prefs).toEqual({ contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true });
  const page = await a.page.evaluate(async () => {
    const w = window as unknown as Record<string, unknown>;
    const res = await fetch(location.href);
    return {
      origin: location.origin,
      node: [typeof w.require, typeof w.process, typeof w.Buffer, typeof w.ipcRenderer],
      api: Object.keys(w.ledgerDesktop as object).sort(),
      csp: res.headers.get("content-security-policy"),
    };
  });
  expect(page.origin).toBe("app://ledger");
  expect(page.node).toEqual(["undefined", "undefined", "undefined", "undefined"]);
  expect(page.api).toEqual([
    "adminSession", "adminSessionClose", "adminSessionTouch", "cloudConnect", "cloudDisconnect", "cloudStatus", "cloudSync",
    "meta", "pickSyncFolder", "publishCheckpoint", "readAll", "readShared",
    "rfidAck", "rfidArchive", "rfidConfigure", "rfidPushKey", "rfidSaveSettings", "rfidSettings", "rfidStatus", "rfidTake",
    "setSyncFolder", "sync", "syncStatus", "transport", "verifyPin", "write",
  ]);
  // The handheld push endpoint is off until an admin turns it on: no port is open by default.
  const reader = await a.page.evaluate(() =>
    (window as unknown as { ledgerDesktop: { rfidStatus(): Promise<{ push: { enabled: boolean }; live: boolean }> } }).ledgerDesktop.rfidStatus());
  expect(reader).toMatchObject({ push: { enabled: false }, live: false });
  // Cloud sync is off by default: the main process has sent nothing, and the page sees no token.
  const cloud = await a.page.evaluate(() =>
    (window as unknown as { ledgerDesktop: { cloudStatus(): Promise<Record<string, unknown>> } }).ledgerDesktop.cloudStatus());
  expect(cloud).toMatchObject({ connected: false, requests: 0, host: "desktop" });
  expect(JSON.stringify(cloud)).not.toMatch(/token/i);
  expect(page.csp).toContain("default-src 'none'");
  expect(page.csp).toContain("script-src 'self'");
  expect(page.csp).toContain("connect-src 'self'");
  // Navigation away and new windows are refused.
  await a.page.evaluate(() => { window.open("https://example.com/"); });
  await a.page.waitForTimeout(300);
  expect(await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  await noRequestsLeft(a);
  await a.close();
});

test("File > Print opens each printable sheet in the ledger page, offline", async () => {
  const a = track(await launch());
  const print = (label: string) => a.app.evaluate(({ Menu }, l) => {
    const file = Menu.getApplicationMenu()!.items.find((i) => i.label === "File")!;
    const sheets = file.submenu!.items.find((i) => i.label === "Print")!;
    sheets.submenu!.items.find((i) => i.label === l)!.click();
  }, label);
  const dialog = a.page.getByRole("dialog", { name: "Print labels" });
  await print("Shelf Labels…");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".sheet [data-label]")).toHaveCount(57);
  await print("Command Sheet…");
  await expect(dialog.locator('[data-code="CMD-DONE"]')).toHaveCount(1);
  await print("Item Labels…");
  await expect(dialog.getByRole("button", { name: "Item labels", exact: true })).toHaveAttribute("aria-pressed", "true");
  await noRequestsLeft(a);
  await a.close();
});

test("menus follow the platform, and File > Set Admin PIN writes a salted hash to config.ini", async () => {
  const a = track(await launch());
  const menu = await a.app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()!.items.map((i) => ({ label: i.label, items: i.submenu?.items.map((s) => s.label) ?? [] })));
  const labels = menu.map((m) => m.label);
  expect(labels).toEqual(expect.arrayContaining(["File", "Edit", "View", "Window", "Help"]));
  if (process.platform === "darwin") expect(labels[0]).toBe("Inventory Ledger");
  const file = menu.find((m) => m.label === "File")!.items;
  expect(file).toEqual(expect.arrayContaining(["Set Admin PIN…", "Print", "Open Data Folder", "Open Sync Folder"]));
  expect(menu.find((m) => m.label === "Edit")!.items).toEqual(expect.arrayContaining(["Copy", "Paste", "Select All"]));
  expect(menu.find((m) => m.label === "Help")!.items).toContain("Where Is My Data?");

  const opened = a.app.waitForEvent("window");
  await a.app.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu()!.items.find((i) => i.label === "File")!;
    file.submenu!.items.find((i) => i.label === "Set Admin PIN…")!.click();
  });
  const dlg = await opened;
  await expect(dlg.getByLabel("New PIN (at least 4 characters)")).toBeFocused();
  await dlg.getByLabel("New PIN (at least 4 characters)").fill("1357");
  await dlg.getByLabel("New PIN again").fill("1357");
  await dlg.getByRole("button", { name: "Save PIN" }).click();
  await expect(dlg.getByRole("status")).toHaveText("Admin PIN saved.");
  expect(readFileSync(join(a.root, "config.ini"), "utf8")).toMatch(/admin_pin_sha256 = pbkdf2_sha256\$600000\$[0-9a-f]{32}\$[0-9a-f]{64}/);
  const verdict = await a.page.evaluate(() =>
    (window as unknown as { ledgerDesktop: { verifyPin(p: string): Promise<{ ok: boolean }> } }).ledgerDesktop.verifyPin("1357"));
  expect(verdict.ok).toBe(true);
  await noRequestsLeft(a);
  await a.close();
});

