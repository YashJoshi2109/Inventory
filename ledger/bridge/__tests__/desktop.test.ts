/**
 * The desktop transport (bridge/desktop.ts) against a stand-in for the
 * Electron main process: the same FolderInstall and PIN verifier the main
 * process runs, behind the DesktopApi shape the preload script exposes. Each
 * call goes through structuredClone, as IPC does, so nothing that cannot
 * cross the process boundary can pass here either.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_GLOBAL, DesktopMirror, DesktopPinVerifier, DesktopSync, desktopApi, type DesktopApi,
} from "../desktop.ts";
import { FolderInstall } from "../../node/folderSync.ts";
import { LocalPinVerifier, webCryptoKdf } from "../../service/pin.ts";
import { LedgerService } from "../../service/ledgerService.ts";
import { DEFAULT_CONFIG, type CloudSyncStatus, type HostMeta } from "../../service/types.ts";
import { MemoryLedgerStore } from "../../store/memory.ts";
import { defaultRfidSettings } from "../../store/rfid.ts";
import { hashPin } from "../../core/pin.ts";

const PIN = "246810";
let root: string;

/** Cloud sync off: the desktop's default (desktop/src/cloud.ts covers it switched on). */
const cloudOff = (id: string): CloudSyncStatus => ({
  connected: false, deviceId: id, label: "", endpoint: "", online: true, lastSyncedUtc: null,
  lastAttemptUtc: null, lastError: null, cursor: 0, requests: 0, host: "desktop", generation: 0, notice: null,
});

/** What desktop/src/main.ts answers, minus Electron. */
function fakeMain(id: string, dataDir: string, pinHash: string, folder = ""): DesktopApi & { picks: string[] } {
  const pin = new LocalPinVerifier(() => pinHash);
  const files = new FolderInstall({ dataDir, deviceId: id, syncFolder: folder, pin });
  const ipc = async <T>(v: T | Promise<T>): Promise<T> => structuredClone(await v);
  const picks: string[] = [];
  return {
    transport: "electron",
    picks,
    meta: () => ipc({
      deviceId: id, port: 0, programVersion: "x", schemaVersion: 1, statusAlgorithmVersion: 2,
      locations: { ...DEFAULT_CONFIG.locations }, dataDir, itemsFile: `items_${id}.csv`,
      eventsFile: `log_${id}.csv`, adminPinSet: true,
    } satisfies HostMeta),
    readAll: () => ipc(files.readAll()),
    write: (rows) => ipc(files.write(structuredClone(rows))),
    verifyPin: (p) => ipc(pin.verify(p)),
    syncStatus: () => ipc(files.status()),
    setSyncFolder: (p) => ipc(files.setFolder(p)),
    pickSyncFolder: async () => { const p = picks.shift(); return p === undefined ? null : ipc(files.setFolder(p)); },
    sync: () => ipc(files.sync()),
    readShared: () => ipc(files.readShared()),
    publishCheckpoint: (p, f) => ipc(files.publishCheckpoint(p, f)),
    cloudStatus: () => ipc(cloudOff(id)),
    cloudConnect: () => Promise.reject(new Error("no relay in this test")),
    cloudDisconnect: () => ipc(cloudOff(id)),
    cloudSync: () => Promise.reject(new Error("no relay in this test")),
    rfidStatus: () => Promise.reject(new Error("no reader in this test")),
    rfidTake: () => ipc({ outbox: "test", inputs: [] }),
    rfidAck: () => ipc(undefined),
    rfidArchive: () => ipc(undefined),
    rfidSettings: () => ipc(defaultRfidSettings()),
    rfidSaveSettings: () => ipc(undefined),
    rfidConfigure: () => Promise.reject(new Error("no reader in this test")),
    rfidPushKey: () => Promise.reject(new Error("no reader in this test")),
    adminSession: () => Promise.reject(new Error("no sessions in this test")),
    adminSessionClose: () => ipc(undefined),
    adminSessionTouch: () => ipc(false),
  };
}

async function service(api: DesktopApi, user: string) {
  const meta = await api.meta();
  const s = new LedgerService({
    store: new MemoryLedgerStore({ deviceId: meta.deviceId }),
    config: { ...DEFAULT_CONFIG },
    mirror: new DesktopMirror(api),
    pin: new DesktopPinVerifier(api),
    sync: new DesktopSync(api),
  });
  s.setUser(user);
  await s.bootstrap();
  return s;
}

let pinHash: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "ledger-desktop-bridge-"));
  pinHash = await hashPin(PIN, new Uint8Array(16).fill(9), webCryptoKdf.pbkdf2, 1000);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("desktopApi()", () => {
  it("finds the preload's global only when it says it is the electron transport", () => {
    expect(desktopApi({})).toBeNull();
    expect(desktopApi({ [DESKTOP_GLOBAL]: { transport: "http" } })).toBeNull();
    const api = fakeMain("INVT1", join(root, "a"), pinHash);
    expect(desktopApi({ [DESKTOP_GLOBAL]: api })).toBe(api);
  });
});

describe("the service over the desktop transport", () => {
  it("writes scans to the CSV files beside the program and reads them back on relaunch", async () => {
    const dataDir = join(root, "a", "data");
    const api = fakeMain("INVT1", dataDir, pinHash);
    const s = await service(api, "yash");
    await s.addItem({ description: "NMC 21700 Cell", gtin: "00614141123452" });
    await s.scan("LOC-BACK-A1");
    await s.scan("00614141123452");
    const log = readFileSync(join(dataDir, "log_INVT1.csv"), "utf8");
    expect(log).toMatch(/,yash,[^,]+,gtin,00614141123452,LOC-BACK-A1,place,/);

    const again = await service(fakeMain("INVT1", dataDir, pinHash), "yash");
    const row = (await again.getStatus()).rows.find((r) => r.description === "NMC 21700 Cell")!;
    expect(row.status).toBe("on-shelf-LOC-BACK-A1");
  });

  it("checks the PIN on the far side and offers the native folder picker", async () => {
    const api = fakeMain("INVT1", join(root, "a", "data"), pinHash);
    const s = await service(api, "yash");
    expect(await new DesktopPinVerifier(api).verify("000000")).toMatchObject({ ok: false, reason: "wrong" });
    expect(await new DesktopPinVerifier(api).verify(PIN)).toEqual({ ok: true });

    expect(s.canPickSyncFolder()).toBe(true);
    expect(await s.pickSyncFolder()).toBeNull();               // cancelled
    const shared = join(root, "shared");
    mkdirSync(shared);
    api.picks.push(shared);
    expect(await s.pickSyncFolder()).toMatchObject({ syncFolder: shared, reachable: true });
    const r = await s.sync();
    expect(r.ok, r.error).toBe(true);
  });

  it("reports an unreachable main process as unavailable rather than throwing", async () => {
    const api = { ...fakeMain("INVT1", join(root, "a", "data"), pinHash), verifyPin: () => Promise.reject(new Error("gone")) };
    expect(await new DesktopPinVerifier(api).verify(PIN)).toMatchObject({ ok: false, reason: "unavailable" });
    const sync = { ...api, sync: () => Promise.reject(new Error("gone")) };
    expect(await new DesktopSync(sync).sync()).toMatchObject({ ok: false });
  });
});
