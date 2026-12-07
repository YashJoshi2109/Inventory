/**
 * The desktop program's main process. It does the job host.py does for the
 * browser build, with no Python and no network port:
 *
 *   - serves the built ledger UI (ledger/dist) from disk over a private
 *     `app://` scheme. Nothing listens on a socket, so nothing on the LAN can
 *     reach it;
 *   - owns config.ini and the two CSV ledgers (FolderInstall, from
 *     ledger/node/folderSync.ts, which is built from ledger/core);
 *   - carries out the sync folder's file side with the same planners;
 *   - checks the admin PIN, so the hash never reaches the renderer;
 *   - refuses every network request the window tries to make;
 *   - when the person turns cloud sync on, runs the cloud relay client
 *     (cloud.ts) here, with Node's fetch, to the one configured origin only.
 *     Off by default, and then this process makes no request either.
 *
 * The renderer gets exactly ledger/bridge/desktop.ts's DesktopApi, through
 * preload.ts. Every handler below checks that the call came from the ledger
 * page and validates its arguments, because the renderer is the less trusted
 * side of this boundary.
 */
import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, powerMonitor, protocol, screen, session, shell,
  type IpcMainInvokeEvent, type MenuItemConstructorOptions,
} from "electron";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { FolderInstall } from "../../ledger/node/folderSync.ts";
import { PROGRAM_VERSION, SCHEMA_VERSION, STATUS_ALGORITHM_VERSION } from "../../ledger/core/versions.ts";
import { EVENT_COLUMNS, ITEM_COLUMNS, type EventRow, type ItemRow } from "../../ledger/core/schema.ts";
import type { CheckpointFiles, HostMeta, SyncStatus } from "../../ledger/service/types.ts";
import { ConfigFile } from "./config.ts";
import { AdminPin } from "./adminPin.ts";
import { resolvePaths, type Paths } from "./paths.ts";
import { loadWindowState, saveWindowState, type WindowState } from "./windowState.ts";
import { CH } from "./channels.ts";
import { CloudController } from "./cloud.ts";
import { UpdateChecker, type UpdateStatus } from "./updates.ts";
import { ReaderHub } from "./reader/hub.ts";
import { AdminSessions } from "./adminSession.ts";
import { hubConfig, loadRfidSettings, pushKey, saveRfidSettings } from "./reader/settings.ts";
import { DEFAULT_RFID_TUNING, validateAntennaMap, validateTuning, type RfidTuning } from "../../ledger/core/rfid.ts";
import { RAW_RFID_COLUMNS, type RawRfidRow } from "../../ledger/core/rfidImport.ts";
import type { RfidSettings } from "../../ledger/service/types.ts";

// Compiled in by scripts/build.mjs from the build's environment (the release
// workflow sets them); absent in a plain source build.
declare const __LEDGER_UPDATES_URL__: string | undefined;
declare const __LEDGER_DOWNLOAD_PAGE_URL__: string | undefined;
const BUILD_UPDATES_URL = typeof __LEDGER_UPDATES_URL__ === "string" ? __LEDGER_UPDATES_URL__ : "";
const BUILD_DOWNLOAD_PAGE_URL = typeof __LEDGER_DOWNLOAD_PAGE_URL__ === "string" && __LEDGER_DOWNLOAD_PAGE_URL__
  ? __LEDGER_DOWNLOAD_PAGE_URL__
  : "https://inventory-brown-beta.vercel.app/download";

const SCHEME = "app";
const UI_HOST = "ledger";
const DIALOG_HOST = "desktop";
const UI_URL = `${SCHEME}://${UI_HOST}/index.html`;

/**
 * Served on every response from the app:// scheme. Scripts and styles come
 * only from the bundle; React's style attributes need 'unsafe-inline' for
 * styles, and nothing else is relaxed. connect-src 'self' means the page
 * cannot even attempt a request to another origin.
 */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

// The scheme must be registered before `ready`. Standard + secure gives the
// page a real origin (app://ledger), so IndexedDB, localStorage and ES modules
// work exactly as they do over http://localhost.
protocol.registerSchemesAsPrivileged([{
  scheme: SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, codeCache: true },
}]);

// Chromium's own background traffic: none of it is wanted on a lab laptop
// that is promised to make no network requests.
for (const sw of ["disable-background-networking", "disable-component-update", "disable-domain-reliability",
  "no-pings", "disable-sync", "disable-default-apps", "metrics-recording-only"]) {
  app.commandLine.appendSwitch(sw);
}

const paths: Paths = resolvePaths({
  argv: process.argv,
  platform: process.platform,
  env: process.env,
  isPackaged: app.isPackaged,
  execPath: process.execPath,
  appData: app.getPath("appData"),
  productName: app.getName(),
});
// Chromium's profile lives under data/, beside the ledgers, so the unzipped
// folder is the whole install and the single-instance lock is per folder:
// two copies in two folders run side by side, one folder never runs twice.
app.setPath("userData", paths.profile);
app.setPath("sessionData", paths.profile);

/** Every refused request, for the Health tab's honesty and for the e2e no-network run. */
const blockedRequests: string[] = [];
(globalThis as Record<string, unknown>).__ledgerBlockedRequests = blockedRequests;

let config: ConfigFile;
let pin: AdminPin;
let install: FolderInstall;
let cloud: CloudController;
let reader: ReaderHub;
let adminSessions: AdminSessions;

const MAX_PORT = 65535;

/** RFID settings from the page, as plain records: keys and zones as strings, tuning as numbers. */
function asRfidSettings(v: unknown): RfidSettings {
  const s = (v ?? {}) as { antennaMap?: unknown; tuning?: unknown };
  if (!s.antennaMap || typeof s.antennaMap !== "object" || !s.tuning || typeof s.tuning !== "object") {
    throw new Error("expected {antennaMap, tuning}");
  }
  const antennaMap = Object.fromEntries(Object.entries(s.antennaMap as Record<string, unknown>)
    .slice(0, MAX_ANTENNA_ENTRIES).map(([k, z]) => [asString(k, 128).trim(), asString(z, 64).trim().toUpperCase()]));
  const tuning = { ...DEFAULT_RFID_TUNING };
  for (const key of Object.keys(DEFAULT_RFID_TUNING) as (keyof RfidTuning)[]) {
    const n = (s.tuning as Record<string, unknown>)[key];
    if (n !== undefined) tuning[key] = Number(n);
  }
  return { antennaMap, tuning };
}

/** More antenna entries than any lab install has; bounds what the page can make us write. */
const MAX_ANTENNA_ENTRIES = 256;
let updates: UpdateChecker;
/** The newer version already announced in a dialog this session, so it is said once. */
let announcedVersion = "";
let mainWindow: BrowserWindow | null = null;
let pinWindow: BrowserWindow | null = null;

function resourceDir(name: string): string {
  // Packaged: resources/<name> (extraResources). From source: desktop/build/<name>.
  const packaged = join(process.resourcesPath, name);
  return app.isPackaged && existsSync(packaged) ? packaged : join(__dirname, name);
}

function serveFile(root: string, pathname: string): Response {
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { return new Response("bad path", { status: 400 }); }
  if (rel === "/" || rel === "") rel = "/index.html";
  const file = normalize(join(root, rel));
  if (file !== root && !file.startsWith(root + sep)) return new Response("not found", { status: 404 });
  let body: Buffer;
  try { body = readFileSync(file); } catch { return new Response("not found", { status: 404 }); }
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      "Content-Type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
      "Content-Security-Policy": CSP,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-cache",
    },
  });
}

function installProtocolAndNetworkGuards(): void {
  const uiRoot = normalize(resourceDir("renderer"));
  const dialogRoot = normalize(resourceDir("static"));
  protocol.handle(SCHEME, (req) => {
    const url = new URL(req.url);
    if (url.host === UI_HOST) return serveFile(uiRoot, url.pathname);
    if (url.host === DIALOG_HOST) return serveFile(dialogRoot, url.pathname);
    return new Response("not found", { status: 404 });
  });

  const ses = session.defaultSession;
  ses.webRequest.onBeforeRequest((details, callback) => {
    const u = details.url;
    if (u.startsWith(`${SCHEME}://`) || u.startsWith("devtools://") || u.startsWith("data:")
      || u.startsWith("blob:") || u.startsWith("chrome-extension://")) {
      return callback({});
    }
    if (blockedRequests.length < 500) blockedRequests.push(`${details.method} ${u}`);
    callback({ cancel: true });
  });
  // No camera, no notifications, no geolocation: the ledger UI asks for none.
  ses.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  // The spell checker downloads dictionaries from a Google CDN on Windows.
  ses.setSpellCheckerEnabled(false);
}

app.on("web-contents-created", (_e, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event, url) => {
    if (!url.startsWith(`${SCHEME}://${UI_HOST}/`) && !url.startsWith(`${SCHEME}://${DIALOG_HOST}/`)) {
      event.preventDefault();
    }
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
});

// -- IPC ---------------------------------------------------------------------

function assertFrom(event: IpcMainInvokeEvent, host: string): void {
  const url = event.senderFrame?.url ?? "";
  if (!url.startsWith(`${SCHEME}://${host}/`)) throw new Error("refused: call did not come from the program's own page");
}

function asString(v: unknown, max = 4096): string {
  if (typeof v !== "string") throw new Error("expected a string");
  if (v.length > max) throw new Error("value too long");
  return v;
}

/** Rows as plain string records holding only the contract's columns. */
function asRows<T>(v: unknown, columns: readonly string[]): T[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 100_000) throw new Error("expected an array of rows");
  return v.map((r) => {
    if (!r || typeof r !== "object") throw new Error("expected a row object");
    const rec = r as Record<string, unknown>;
    return Object.fromEntries(columns.map((c) => [c, rec[c] == null ? "" : String(rec[c])])) as T;
  });
}

function meta(): HostMeta {
  return {
    deviceId: config.get("device_id"),
    port: 0,
    programVersion: PROGRAM_VERSION,
    schemaVersion: SCHEMA_VERSION,
    statusAlgorithmVersion: STATUS_ALGORITHM_VERSION,
    locations: config.locations(),
    dataDir: paths.data,
    itemsFile: `items_${config.get("device_id")}.csv`,
    eventsFile: `log_${config.get("device_id")}.csv`,
    demoMode: false,
    adminPinSet: pin.isSet(),
    syncFolder: config.get("sync_folder"),
    lastSyncedUtc: null,
  };
}

async function setFolder(path: string): Promise<SyncStatus> {
  const clean = path.trim();
  config.set("sync_folder", clean);
  return install.setFolder(clean);
}

function registerIpc(): void {
  const ui = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (event, ...args) => { assertFrom(event, UI_HOST); return fn(...args); });

  ui(CH.meta, async () => ({ ...meta(), lastSyncedUtc: (await install.status()).lastSyncedUtc }));
  ui(CH.readAll, () => install.readAll());
  ui(CH.write, async (rows) => {
    const r = (rows ?? {}) as { items?: unknown; events?: unknown };
    const written = await install.write({
      items: asRows<ItemRow>(r.items, ITEM_COLUMNS),
      events: asRows<EventRow>(r.events, EVENT_COLUMNS),
    });
    // The scan is on disk; the cloud catches up a few seconds later, if on.
    if (written.itemsWritten || written.eventsWritten) cloud.nudge();
    return written;
  });
  ui(CH.verifyPin, (p) => pin.verify(asString(p, 256)));
  ui(CH.syncStatus, () => install.status());
  ui(CH.setSyncFolder, (p) => setFolder(asString(p)));
  ui(CH.pickSyncFolder, async () => {
    const current = config.get("sync_folder");
    const opts: Electron.OpenDialogOptions = {
      title: "Choose the shared sync folder",
      buttonLabel: "Use this folder",
      properties: ["openDirectory", "createDirectory", "promptToCreate"],
      ...(current && existsSync(current) ? { defaultPath: current } : {}),
    };
    const res = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths[0]) return null;
    return setFolder(res.filePaths[0]);
  });
  ui(CH.sync, () => install.sync());
  ui(CH.readShared, () => install.readShared());
  ui(CH.publishCheckpoint, (p, files) => {
    const f = (files ?? {}) as Record<string, unknown>;
    const checked: CheckpointFiles = {
      items: asString(f.items, 200_000_000), events: asString(f.events, 200_000_000),
      status: asString(f.status, 200_000_000),
    };
    return install.publishCheckpoint(asString(p, 256), checked);
  });
  // Cloud sync. The page gets status and reports, never the device token; the
  // password passes through once, to connect, and is not kept.
  ui(CH.cloudStatus, () => cloud.status());
  ui(CH.cloudConnect, (u, p, label) => cloud.connect(asString(u, 256).trim(), asString(p, 1024), asString(label ?? "", 100).trim()));
  ui(CH.cloudDisconnect, () => cloud.disconnect());
  ui(CH.cloudSync, () => cloud.syncNow());

  // Live RFID input. Settings and sources are config.ini's, so every change
  // re-checks the PIN here, where the hash lives, whatever the page checked.
  // A PIN, or the token of a session the page opened with one (adminSession.ts).
  const admin = (p: unknown) => adminSessions.check(asString(p, 256));
  ui(CH.adminSession, (p) => adminSessions.open(asString(p, 256)));
  ui(CH.adminSessionClose, () => { adminSessions.close(); });
  ui(CH.adminSessionTouch, (t) => adminSessions.touch(asString(t, 256)));
  ui(CH.rfidStatus, () => reader.status());
  ui(CH.rfidTake, () => reader.take());
  ui(CH.rfidAck, (id) => {
    if (!Number.isSafeInteger(id) || (id as number) < 0) throw new Error("expected an outbox id");
    return reader.ack(id as number);
  });
  ui(CH.rfidArchive, (rows) => reader.archive(asRows<RawRfidRow>(rows, RAW_RFID_COLUMNS)));
  ui(CH.rfidSettings, () => loadRfidSettings(config));
  ui(CH.rfidSaveSettings, async (s, p) => {
    await admin(p);
    const settings = asRfidSettings(s);
    const errors = [
      ...validateTuning(settings.tuning),
      ...validateAntennaMap(settings.antennaMap, Object.keys(config.locations())),
    ];
    if (errors.length) throw new Error(errors.join("; "));
    saveRfidSettings(config, settings);
    await reader.reconfigure(hubConfig(config, paths.data));
  });
  ui(CH.rfidConfigure, async (c, p) => {
    await admin(p);
    const change = (c ?? {}) as Record<string, unknown>;
    const entries: Record<string, string> = {};
    if (change.pushEnabled !== undefined) entries.push_enabled = change.pushEnabled === true ? "true" : "false";
    if (change.llrpHost !== undefined) {
      const host = asString(change.llrpHost, 253).trim();
      if (host && !/^[A-Za-z0-9.-]+$/.test(host)) throw new Error("llrp host must be a host name or IPv4 address");
      entries.llrp_host = host;
    }
    if (change.llrpPort !== undefined) {
      if (!Number.isInteger(change.llrpPort) || (change.llrpPort as number) < 1 || (change.llrpPort as number) > MAX_PORT) {
        throw new Error(`llrp port must be 1-${MAX_PORT}`);
      }
      entries.llrp_port = String(change.llrpPort);
    }
    config.setIn("reader", entries);
    await reader.reconfigure(hubConfig(config, paths.data));
    return reader.status();
  });
  ui(CH.rfidPushKey, async (p) => { await admin(p); return pushKey(config); });

  const dlg = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (event, ...args) => { assertFrom(event, DIALOG_HOST); return fn(...args); });
  dlg(CH.pinDialogInfo, () => ({ isSet: pin.isSet() }));
  dlg(CH.changePin, async (current, next) => {
    const r = await pin.change(asString(current ?? "", 256), asString(next, 256));
    if (r.ok) setTimeout(() => pinWindow?.close(), 900);
    return r;
  });
}

// -- windows -------------------------------------------------------------------

const secureWebPreferences = (preload: string): Electron.WebPreferences => ({
  preload,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  spellcheck: false,
  webviewTag: false,
  navigateOnDragDrop: false,
  devTools: !app.isPackaged || process.argv.includes("--devtools"),
});

const backgroundColor = () => (nativeTheme.shouldUseDarkColors ? "#0b1224" : "#eef2fb");

function createMainWindow(): BrowserWindow {
  const state = loadWindowState(paths.windowState, screen.getAllDisplays().map((d) => d.workArea));
  const win = new BrowserWindow({
    ...(state.x !== undefined ? { x: state.x, y: state.y } : {}),
    width: state.width,
    height: state.height,
    minWidth: 480,
    minHeight: 400,
    show: false,
    title: "Inventory Ledger",
    backgroundColor: backgroundColor(),
    webPreferences: secureWebPreferences(join(__dirname, "preload.cjs")),
  });
  if (state.maximized) win.maximize();

  let saveTimer: NodeJS.Timeout | null = null;
  const remember = () => {
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    const b = win.getNormalBounds();
    const s: WindowState = { ...b, maximized: win.isMaximized() };
    saveWindowState(paths.windowState, s);
  };
  const later = () => { if (saveTimer) clearTimeout(saveTimer); saveTimer = setTimeout(remember, 400); };
  win.on("resize", later);
  win.on("move", later);
  win.on("close", remember);

  // Show when painted, then give the page keyboard focus so the name box (and
  // after it, the scan box) takes a wedge scanner's keystrokes straight away.
  win.once("ready-to-show", () => { win.show(); win.focus(); win.webContents.focus(); });
  win.on("closed", () => { if (mainWindow === win) mainWindow = null; });
  void win.loadURL(UI_URL);
  return win;
}

function openPinWindow(): void {
  if (pinWindow) { pinWindow.focus(); return; }
  pinWindow = new BrowserWindow({
    parent: mainWindow ?? undefined,
    modal: Boolean(mainWindow),
    width: 420,
    height: 400,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: "Set Admin PIN",
    backgroundColor: backgroundColor(),
    webPreferences: secureWebPreferences(join(__dirname, "pinPreload.cjs")),
  });
  pinWindow.setMenu(null);
  pinWindow.once("ready-to-show", () => pinWindow?.show());
  pinWindow.on("closed", () => { pinWindow = null; });
  void pinWindow.loadURL(`${SCHEME}://${DIALOG_HOST}/pin.html`);
}

function showMainWindow(): void {
  if (!mainWindow) { mainWindow = createMainWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// -- menus ---------------------------------------------------------------------

function whereIsMyData(): void {
  const opts: Electron.MessageBoxOptions = {
    type: "info",
    title: "Where your data is",
    message: "Your ledgers are plain CSV files on this computer.",
    detail: [
      `Ledgers: ${paths.data}`,
      `  items_${config.get("device_id")}.csv, log_${config.get("device_id")}.csv`,
      `Settings: ${paths.config}`,
      `Sync folder: ${config.get("sync_folder") || "(none chosen; Sync tab)"}`,
      `Cloud sync: ${cloud.enabled() ? `on, to ${cloud.status().endpoint}; pulled rows in data/synced/cloud` : "off"}`,
      "",
      "Back up by copying the data folder. Never edit a ledger by hand: corrections are new rows.",
    ].join("\n"),
    buttons: ["Open Data Folder", "OK"],
    defaultId: 1,
    cancelId: 1,
  };
  const shown = mainWindow ? dialog.showMessageBox(mainWindow, opts) : dialog.showMessageBox(opts);
  void shown.then((r) => { if (r.response === 0) void shell.openPath(paths.data); });
}

function openDownloadPage(): void {
  const page = updates.downloadPage();
  if ("url" in page) void shell.openExternal(page.url);
  else void dialog.showMessageBox({ type: "warning", message: "No download page is configured.", detail: page.error });
}

function updateStatusLine(s: UpdateStatus): string {
  switch (s.state) {
    case "off": return "";
    case "checking": return "Checking for updates…";
    case "offline": return "Offline: updates not checked";
    case "unconfigured": return "No update address configured";
    case "current": return `Up to date (version ${app.getVersion()})`;
    case "available": return `You have version ${app.getVersion()}`;
    case "error": return "The last update check failed";
  }
}

function updateMenuItems(): MenuItemConstructorOptions[] {
  const s = updates.status();
  const items: MenuItemConstructorOptions[] = [];
  if (s.state === "available") {
    items.push({ label: `Version ${s.latest.version} Available: Download…`, click: openDownloadPage });
  }
  items.push({
    label: "Check for Updates Automatically",
    type: "checkbox",
    checked: updates.enabled(),
    click: (item) => updates.setEnabled(item.checked),
  });
  items.push({
    label: "Check for Updates Now",
    enabled: updates.enabled() && s.state !== "checking",
    click: () => void updates.checkNow().then((r) => { if (r.state !== "available") showUpdateResult(r); }),
  });
  const line = updateStatusLine(s);
  if (line) items.push({ label: line, enabled: false });
  return items;
}

function showUpdateResult(s: UpdateStatus): void {
  const message = updateStatusLine(s);
  if (!message) return;
  const detail = s.state === "error" || s.state === "unconfigured" ? s.error : undefined;
  void dialog.showMessageBox({ type: "info", title: "Check for updates", message, detail });
}

function onUpdateStatus(s: UpdateStatus): void {
  Menu.setApplicationMenu(buildMenu());
  if (s.state !== "available" || s.latest.version === announcedVersion) return;
  announcedVersion = s.latest.version;
  const opts: Electron.MessageBoxOptions = {
    type: "info",
    title: "Update available",
    message: `Inventory Ledger ${s.latest.version} is available.`,
    detail: `You have version ${app.getVersion()}. Download the new version from the lab's download page. Nothing is installed automatically, and your data folder stays as it is.`,
    buttons: ["Download", "Later"],
    defaultId: 0,
    cancelId: 1,
  };
  const shown = mainWindow ? dialog.showMessageBox(mainWindow, opts) : dialog.showMessageBox(opts);
  void shown.then((r) => { if (r.response === 0) openDownloadPage(); });
}

/**
 * File > Print: the ledger page's own print view, opened by its address
 * (#print/shelves | items | commands). In-page navigation only: no new
 * window, no request, nothing the page could not do from its own buttons.
 */
type PrintSheet = "shelves" | "items" | "commands";
function openPrint(sheet: PrintSheet): void {
  if (!mainWindow) mainWindow = createMainWindow();
  const win = mainWindow;
  win.show();
  win.focus();
  const go = () => void win.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify(`#print/${sheet}`)};`);
  if (win.webContents.isLoading()) win.webContents.once("did-finish-load", go);
  else go();
}

function buildMenu(): Menu {
  const mac = process.platform === "darwin";
  const file: MenuItemConstructorOptions = {
    label: "File",
    submenu: [
      { label: "Set Admin PIN…", click: openPinWindow },
      { type: "separator" },
      {
        label: "Print",
        submenu: [
          { label: "Shelf Labels…", accelerator: "CmdOrCtrl+P", click: () => openPrint("shelves") },
          { label: "Item Labels…", click: () => openPrint("items") },
          { label: "Command Sheet…", click: () => openPrint("commands") },
        ],
      },
      { type: "separator" },
      { label: "Open Data Folder", accelerator: "CmdOrCtrl+Shift+D", click: () => void shell.openPath(paths.data) },
      {
        label: "Open Sync Folder",
        click: () => {
          const f = config.get("sync_folder");
          if (f && existsSync(f)) void shell.openPath(f);
          else void dialog.showMessageBox({ type: "info", message: "No reachable sync folder.", detail: "Choose one on the Sync tab." });
        },
      },
      { type: "separator" },
      mac ? { role: "close" } : { role: "quit", label: "Exit" },
    ],
  };
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" } as MenuItemConstructorOptions] : []),
    file,
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        ...(app.isPackaged ? [] : [{ role: "toggleDevTools" } as MenuItemConstructorOptions]),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        { label: "Where Is My Data?", click: whereIsMyData },
        { type: "separator" },
        ...updateMenuItems(),
        ...(mac ? [] : [{ type: "separator" } as MenuItemConstructorOptions, { role: "about" } as MenuItemConstructorOptions]),
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

// -- start -------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  // Another window already owns this data folder; it is brought forward below.
  app.quit();
} else {
  app.on("second-instance", showMainWindow);

  app.whenReady().then(async () => {
    config = new ConfigFile(paths.config);
    pin = new AdminPin(config);
    adminSessions = new AdminSessions(pin);
    install = new FolderInstall({
      dataDir: paths.data,
      deviceId: config.get("device_id"),
      syncFolder: config.get("sync_folder"),
      pin,
    });
    cloud = new CloudController({
      settings: { get: (k) => config.getIn("cloud", k), set: (e) => config.setIn("cloud", e) },
      deviceId: config.get("device_id"),
      install,
      // Node's fetch, not Chromium's: these requests never pass the session's
      // webRequest filter, so cloud.ts enforces the policy itself.
      fetchImpl: globalThis.fetch,
      isOnline: () => net.isOnline(),
      onRefused: (line) => { if (blockedRequests.length < 500) blockedRequests.push(line); },
    });
    (globalThis as Record<string, unknown>).__ledgerCloud = cloud;
    cloud.start();
    reader = new ReaderHub(hubConfig(config, paths.data));
    (globalThis as Record<string, unknown>).__ledgerReader = reader;
    await reader.start();
    // Quit waits for the reader: its open window is decided and queued, and
    // the archive and outbox files are written, before the process exits.
    let readerStopped = false;
    app.on("before-quit", (event) => {
      if (readerStopped) return;
      event.preventDefault();
      void reader.stop().finally(() => { readerStopped = true; app.quit(); });
    });
    powerMonitor.on("resume", () => cloud.tick());
    updates = new UpdateChecker({
      settings: { get: (k) => config.getIn("updates", k), set: (e) => config.setIn("updates", e) },
      currentVersion: app.getVersion(),
      defaultUrl: BUILD_UPDATES_URL,
      defaultDownloadPage: BUILD_DOWNLOAD_PAGE_URL,
      // Node's fetch, like cloud sync's; updates.ts sends to exactly one URL.
      fetchImpl: globalThis.fetch,
      isOnline: () => net.isOnline(),
      onRefused: (line) => { if (blockedRequests.length < 500) blockedRequests.push(line); },
      onChange: onUpdateStatus,
    });
    (globalThis as Record<string, unknown>).__ledgerUpdates = updates;
    updates.start();
    app.setAboutPanelOptions({
      applicationName: "Inventory Ledger",
      applicationVersion: app.getVersion(),
      version: PROGRAM_VERSION,
      copyright: "SEAR Lab, UT Arlington",
    });
    installProtocolAndNetworkGuards();
    registerIpc();
    Menu.setApplicationMenu(buildMenu());
    mainWindow = createMainWindow();
    // macOS convention: closing the window leaves the app in the Dock, and
    // clicking the Dock icon opens it again.
    app.on("activate", showMainWindow);
  }).catch((e) => {
    dialog.showErrorBox("Inventory Ledger could not start", String(e?.stack ?? e));
    app.exit(1);
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
