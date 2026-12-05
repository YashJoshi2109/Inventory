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
  CheckpointFiles, FolderSyncResult, HostMeta, LedgerMirror, MirrorResult, PinVerdict,
  PinVerifier, PublishResult, SharedRows, SyncChannel, SyncStatus,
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
