/**
 * The desktop transport: the same three boundaries as the HTTP client in
 * client.ts (LedgerMirror, PinVerifier, SyncChannel), carried over the
 * Electron preload bridge instead of fetch.
 *
 * The desktop program (`desktop/` at the repository root) has no local port at
 * all. Its main process owns config.ini, the two CSV ledgers and the sync
 * folder, and exposes a narrow, typed API on `window.ledgerDesktop` through
 * contextBridge. This file is the only place the renderer touches it, so the
 * service and the UI cannot tell which transport they were given.
 *
 * It performs no domain logic, exactly like client.ts: the main process runs
 * node/folderSync.ts, which is built from ledger/core, so a CSV row on disk is
 * produced by one code path whichever program wrote it. The admin PIN is
 * checked in the main process; the hash never crosses this bridge.
 */
import type { EventRow, ItemRow } from "../core/schema.ts";
import type {
  CheckpointFiles, CloudChannel, CloudSyncReport, CloudSyncStatus, FolderSyncResult, HostMeta,
  ImportRows, LedgerMirror, MirrorResult, PinVerdict, PinVerifier, PublishResult, SharedRows,
  SyncChannel, SyncStatus,
} from "../service/types.ts";

/**
 * What the preload script exposes. `desktop/src/preload.ts` implements it and
 * `desktop/src/main.ts` answers each call; both import this type, so a change
 * here fails the desktop typecheck instead of failing at run time.
 */
export interface DesktopApi {
  readonly transport: "electron";
  meta(): Promise<HostMeta>;
  readAll(): Promise<{ items: ItemRow[]; events: EventRow[] }>;
  write(rows: { items?: ItemRow[]; events?: EventRow[] }): Promise<MirrorResult>;
  verifyPin(pin: string): Promise<PinVerdict>;
  syncStatus(): Promise<SyncStatus>;
  setSyncFolder(path: string): Promise<SyncStatus>;
  /** Opens the native folder picker. Null when the user cancelled it. */
  pickSyncFolder(): Promise<SyncStatus | null>;
  sync(): Promise<FolderSyncResult>;
  readShared(): Promise<SharedRows>;
  publishCheckpoint(pin: string, files: CheckpointFiles): Promise<PublishResult>;
  /**
   * The cloud relay, run by the main process. The page sends the password
   * once, to connect, and never sees the device token: it gets this status
   * and the sync reports. The rows the main process pulls are written beside
   * the folder's (data/synced/cloud/) and reach the page through readShared.
   */
  cloudStatus(): Promise<CloudSyncStatus>;
  cloudConnect(username: string, password: string, label: string): Promise<CloudSyncStatus>;
  cloudDisconnect(): Promise<CloudSyncStatus>;
  cloudSync(): Promise<CloudSyncReport>;
}

/** The global the preload script defines. */
export const DESKTOP_GLOBAL = "ledgerDesktop";

/** The desktop API when running inside the desktop program, otherwise null. */
export function desktopApi(target: object = globalThis): DesktopApi | null {
  const api = (target as Record<string, unknown>)[DESKTOP_GLOBAL] as DesktopApi | undefined;
  return api && api.transport === "electron" ? api : null;
}

export class DesktopMirror implements LedgerMirror {
  constructor(private readonly api: DesktopApi) {}
  available(): boolean { return true; }
  readAll() { return this.api.readAll(); }
  write(rows: { items?: ItemRow[]; events?: EventRow[] }): Promise<MirrorResult> {
    if (!rows.items?.length && !rows.events?.length) {
      return Promise.resolve({ itemsWritten: 0, eventsWritten: 0, duplicatesSkipped: 0, collisions: [] });
    }
    return this.api.write(rows);
  }
}

/** The PIN is checked in the main process, which also keeps the attempt count. */
export class DesktopPinVerifier implements PinVerifier {
  constructor(private readonly api: DesktopApi) {}
  async verify(pin: string): Promise<PinVerdict> {
    try {
      return await this.api.verifyPin(pin);
    } catch {
      return { ok: false, reason: "unavailable", message: "the desktop program is not answering; admin actions need it" };
    }
  }
}

export class DesktopSync implements SyncChannel {
  constructor(private readonly api: DesktopApi) {}
  status() { return this.api.syncStatus(); }
  setFolder(path: string) { return this.api.setSyncFolder(path); }
  pickFolder() { return this.api.pickSyncFolder(); }
  async sync(): Promise<FolderSyncResult> {
    try {
      return await this.api.sync();
    } catch (e) {
      return { ok: false, error: `the desktop program is not answering: ${(e as Error).message}` };
    }
  }
  readShared() { return this.api.readShared(); }
  publishCheckpoint(pin: string, files: CheckpointFiles) { return this.api.publishCheckpoint(pin, files); }
}

const FAILED_REPORT = (error: string): CloudSyncReport => ({
  ok: false, error, at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  pushed: { items: 0, events: 0 }, duplicates: 0, pushRefused: [], relayCollisions: [], pulled: 0,
  imported: { items: 0, events: 0 }, collisions: [], skipped: [],
});

/**
 * The cloud relay on the desktop: a view of the main process's client.
 *
 * The main process holds the device token, makes every request, keeps the
 * schedule (every 45 s while online, at once on reconnecting, and on demand)
 * and writes what it pulls into data/synced/cloud/. This side makes no
 * request at all. Its `status()` is synchronous, as the card expects, so it
 * answers from the last status the main process sent and asks for a fresh
 * one in the background.
 */
export class DesktopCloud implements CloudChannel {
  readonly selfScheduled = true;
  private cached: CloudSyncStatus;
  private refreshing: Promise<void> | null = null;
  /** The generation whose rows the store has already taken in. */
  private takenGeneration = -1;

  constructor(private readonly api: DesktopApi, initial: CloudSyncStatus) {
    this.cached = initial;
  }

  /** Read the main process's status now. */
  async refresh(): Promise<CloudSyncStatus> {
    try {
      this.cached = await this.api.cloudStatus();
    } catch {
      // The main process is not answering; keep showing the last status.
    }
    return this.cached;
  }

  status(): CloudSyncStatus {
    if (!this.refreshing) {
      this.refreshing = this.refresh().then(() => undefined).finally(() => { this.refreshing = null; });
    }
    return this.cached;
  }

  async connect(username: string, password: string, label: string): Promise<CloudSyncStatus> {
    this.cached = await this.api.cloudConnect(username, password, label);
    return this.cached;
  }

  async disconnect(): Promise<void> {
    this.cached = await this.api.cloudDisconnect();
  }

  /**
   * Sync now, in the main process, then take its rows into the store. The
   * `local` rows are not sent: the main process reads this device's own
   * rows from its CSV files, which are the record.
   */
  async sync(_local: unknown, importRows: ImportRows): Promise<CloudSyncReport> {
    let report: CloudSyncReport;
    try {
      report = await this.api.cloudSync();
    } catch (e) {
      return FAILED_REPORT(`the desktop program is not answering: ${(e as Error).message}`);
    }
    const taken = await this.takeIn(importRows, true);
    // What this window newly shows, which includes rows a background sync
    // brought in since the page last looked.
    report.imported = { items: taken.itemsAdded, events: taken.eventsAdded };
    for (const id of taken.collisions) if (!report.collisions.includes(id)) report.collisions.push(id);
    return report;
  }

  /** Rows the main process pulled since the store last looked. No request leaves the computer. */
  async takeIn(importRows: ImportRows, force = false): Promise<{ itemsAdded: number; eventsAdded: number; collisions: string[] }> {
    const generation = (await this.refresh()).generation ?? 0;
    if (!force && generation === this.takenGeneration) return { itemsAdded: 0, eventsAdded: 0, collisions: [] };
    const shared = await this.api.readShared();
    const out = await importRows({ items: shared.items, events: shared.events });
    this.takenGeneration = generation;
    return out;
  }
}
