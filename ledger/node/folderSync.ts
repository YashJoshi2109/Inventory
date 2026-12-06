/**
 * The sync folder's file side on node:fs: the same job host.py does, built
 * from core/sync.ts's planners so the two cannot decide differently.
 *
 * This is what an Electron main process (plan Phase 3) runs: it owns the
 * install's `data/` folder and the configured shared folder, and gives the
 * renderer a LedgerMirror and a SyncChannel. The vitest acceptance suite uses
 * it to run two and three instances against one temp folder with no Python
 * and no browser.
 *
 * Node only. Nothing under core/ imports this file, and the browser bundle
 * never does either.
 */
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { parseCsv, parseCsvRecords, toCsv } from "../core/csv.ts";
import { EVENT_COLUMNS, ITEM_COLUMNS, type EventRow, type ItemRow } from "../core/schema.ts";
import {
  CHECKPOINT_KINDS, PULL_SPECS, alignManifestRow, checkpointName, checkpointStamp, checkpointsOf,
  lastSeq, manifestRow, ownSyncPaths, planCheckpointCopy, planCheckpointPrune, planSync,
} from "../core/sync.ts";
import { PROGRAM_VERSION } from "../core/versions.ts";
import type {
  CheckpointFiles, FolderSyncResult, LedgerMirror, MirrorResult, PublishResult, SharedRows,
  SyncChannel, SyncStatus,
} from "../service/types.ts";
import type { PinVerifier } from "../service/pin.ts";

export interface FolderInstallOptions {
  /** The install's data folder: items_<id>.csv, log_<id>.csv, synced/. */
  dataDir: string;
  deviceId: string;
  /** The shared folder; "" for none. */
  syncFolder?: string;
  /** Checks the PIN for checkpoint publishing. */
  pin: PinVerifier;
  /** ISO UTC "now"; injected so tests can step the clock. */
  nowUtc?: () => string;
}

function readText(path: string): string {
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}

/** Data rows in a CSV file (records, so a quoted newline is one row); 0 when absent. */
export function dataRowCount(path: string): number {
  const text = readText(path);
  if (!text) return 0;
  return Math.max(0, parseCsvRecords(text).filter((r) => !(r.length === 1 && r[0] === "")).length - 1);
}

function idsIn(path: string): string[] {
  return parseCsv(readText(path)).map((r) => r.event_id ?? "").filter(Boolean);
}

/** Copy so a reader sees the old file or the new one, never half of one. */
export function replaceAtomically(src: string, dest: string): void {
  const tmp = dest + ".tmp";
  copyFileSync(src, tmp);
  renameSync(tmp, dest);
}

function writeAtomically(dest: string, text: string): void {
  const tmp = dest + ".tmp";
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, dest);
}

/** A device id as a file name part: the relay allows letters, digits, '_' and '-'. */
function safeDeviceId(id: string): string {
  return /^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : "unknown";
}

function isDir(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

export class FolderInstall implements LedgerMirror, SyncChannel {
  readonly itemsPath: string;
  readonly eventsPath: string;
  readonly syncedDir: string;
  private folder: string;
  private lastSyncedUtc: string | null = null;
  private readonly nowUtc: () => string;

  constructor(private readonly opts: FolderInstallOptions) {
    mkdirSync(opts.dataDir, { recursive: true });
    this.itemsPath = join(opts.dataDir, `items_${opts.deviceId}.csv`);
    this.eventsPath = join(opts.dataDir, `log_${opts.deviceId}.csv`);
    this.syncedDir = join(opts.dataDir, "synced");
    this.folder = opts.syncFolder ?? "";
    this.nowUtc = opts.nowUtc ?? (() => new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    if (!existsSync(this.itemsPath)) writeFileSync(this.itemsPath, toCsv([], ITEM_COLUMNS));
    if (!existsSync(this.eventsPath)) writeFileSync(this.eventsPath, toCsv([], EVENT_COLUMNS));
    const stamp = readText(join(opts.dataDir, "last_sync.txt")).trim();
    this.lastSyncedUtc = stamp || null;
  }

  // -- LedgerMirror: this device's own two files ---------------------------

  available(): boolean { return true; }

  async readAll(): Promise<{ items: ItemRow[]; events: EventRow[] }> {
    return {
      items: parseCsv(readText(this.itemsPath)) as ItemRow[],
      events: parseCsv(readText(this.eventsPath)) as EventRow[],
    };
  }

  async write(rows: { items?: ItemRow[]; events?: EventRow[] }): Promise<MirrorResult> {
    const out: MirrorResult = { itemsWritten: 0, eventsWritten: 0, duplicatesSkipped: 0, collisions: [], foreignRefused: 0 };
    const dev = this.opts.deviceId;
    const append = (path: string, columns: readonly string[], incoming: Record<string, string>[],
      mine: (r: Record<string, string>) => boolean): number => {
      const known = new Map(parseCsv(readText(path)).map((r) => [r.event_id, r]));
      const pending: Record<string, string>[] = [];
      for (const row of incoming) {
        if (!row.event_id) continue;
        if (!mine(row)) { out.foreignRefused!++; continue; }
        const prior = known.get(row.event_id);
        if (prior) {
          if (columns.every((c) => (prior[c] ?? "") === (row[c] ?? ""))) out.duplicatesSkipped++;
          else out.collisions.push(row.event_id);
          continue;
        }
        known.set(row.event_id, row);
        pending.push(row);
      }
      if (pending.length) {
        // Append-only: the header line is dropped from toCsv's output.
        const body = toCsv(pending, columns).split("\r\n").slice(1).join("\r\n");
        appendFileSync(path, body);
      }
      return pending.length;
    };
    out.itemsWritten = append(this.itemsPath, ITEM_COLUMNS, rows.items ?? [],
      (r) => r.event_id.startsWith(`${dev}-I-`));
    out.eventsWritten = append(this.eventsPath, EVENT_COLUMNS, rows.events ?? [],
      (r) => r.device_id === dev && r.event_id.startsWith(`${dev}-`));
    return out;
  }

  // -- SyncChannel ----------------------------------------------------------

  async status(): Promise<SyncStatus> {
    return { syncFolder: this.folder, reachable: !!this.folder && isDir(this.folder), lastSyncedUtc: this.lastSyncedUtc };
  }

  async setFolder(path: string): Promise<SyncStatus> {
    this.folder = (path ?? "").trim();
    return this.status();
  }

  async sync(): Promise<FolderSyncResult> {
    const sf = this.folder;
    if (!sf || !isDir(sf)) {
      return { ok: false, error: `sync folder not reachable: ${sf || "(not set)"}`, lastSyncedUtc: this.lastSyncedUtc };
    }
    try {
      const own = ownSyncPaths(this.opts.deviceId);
      const localFiles = [
        { target: own.items, path: this.itemsPath },
        { target: own.events, path: this.eventsPath },
      ].map((f) => ({ ...f, rows: dataRowCount(f.path), lastSeq: lastSeq(idsIn(f.path)) }));
      const remote: { path: string; rows: number }[] = [];
      for (const spec of PULL_SPECS) {
        const dir = join(sf, spec.dir);
        if (!isDir(dir)) continue;
        for (const name of readdirSync(dir).sort()) {
          if (name.startsWith(spec.prefix) && name.endsWith(".csv")) {
            remote.push({ path: `${spec.dir}/${name}`, rows: dataRowCount(join(dir, name)) });
          }
        }
      }
      mkdirSync(this.syncedDir, { recursive: true });
      const held: Record<string, number> = {};
      for (const name of readdirSync(this.syncedDir)) {
        if (name.endsWith(".csv")) held[name] = dataRowCount(join(this.syncedDir, name));
      }
      const plan = planSync({
        deviceId: this.opts.deviceId,
        local: localFiles,
        published: Object.fromEntries(localFiles.map((f) => [f.target, dataRowCount(join(sf, f.target))])),
        remote,
        held,
      });

      const at = this.nowUtc();
      const pushed: string[] = [];
      for (const f of plan.push) {
        const src = localFiles.find((l) => l.target === f.target)!.path;
        const dest = join(sf, f.target);
        mkdirSync(dirname(dest), { recursive: true });
        replaceAtomically(src, dest);
        this.appendManifest(manifestRow(this.opts.deviceId, f, at, PROGRAM_VERSION));
        pushed.push(f.target);
      }
      for (const p of plan.pull) replaceAtomically(join(sf, p.from), join(this.syncedDir, p.to));
      const checkpoint = this.pullCheckpoint();

      this.lastSyncedUtc = at;
      writeFileSync(join(this.opts.dataDir, "last_sync.txt"), at);
      return {
        ok: true, at, pushed, pulled: plan.pull.map((p) => p.to), pushRefused: plan.pushRefused,
        rejected: plan.rejected, skipped: plan.skipped, checkpoint, lastSyncedUtc: at,
        ...(plan.rejected.length ? { warning: `${plan.rejected.length} synced file(s) had FEWER rows than the copy already held and were not pulled` } : {}),
      };
    } catch (e) {
      // The folder went away mid-sync. Every write goes to a temp name first,
      // so nothing is half written under a real one; the next sync retries.
      return { ok: false, error: `sync folder stopped responding mid-sync: ${(e as Error).message}`, lastSyncedUtc: this.lastSyncedUtc };
    }
  }

  private appendManifest(row: Record<string, string>): void {
    const path = join(this.folder, "manifest.csv");
    const text = readText(path);
    const header = text ? parseCsvRecords(text)[0] ?? null : null;
    const aligned = alignManifestRow(header, row);
    const lines = toCsv([Object.fromEntries(aligned.header.map((c, i) => [c, aligned.values[i]]))], aligned.header)
      .split("\r\n");
    appendFileSync(path, (aligned.writeHeader ? lines : lines.slice(1)).join("\r\n"));
  }

  private pullCheckpoint(): string[] {
    const src = join(this.folder, "reconciled");
    if (!isDir(src)) return [];
    const dest = join(this.syncedDir, "reconciled");
    mkdirSync(dest, { recursive: true });
    const copy = planCheckpointCopy(readdirSync(src), readdirSync(dest));
    for (const name of copy) replaceAtomically(join(src, name), join(dest, name));
    const held = readdirSync(dest).filter((n) => n.endsWith(".csv"))
      .map((name) => ({ name, eventIds: idsIn(join(dest, name)) }));
    for (const name of planCheckpointPrune(held)) unlinkSync(join(dest, name));
    return copy;
  }

  // -- the cloud relay's rows (the desktop program's main process) ----------

  /** Where rows pulled from the cloud relay are kept: data/synced/cloud/. */
  get cloudDir(): string { return join(this.syncedDir, "cloud"); }

  /**
   * Take in rows pulled from the cloud relay, as CSV, beside the folder's.
   *
   * The relay is the sync folder by another road, so its rows land where the
   * folder's do: under data/synced/, one items_<device>.csv and one
   * log_<device>.csv per device, in data/synced/cloud/ so a folder pull (which
   * replaces a peer's whole file) never overwrites them. A row already held
   * anywhere -- this device's own files, a peer's file from the folder, a
   * checkpoint, an earlier cloud pull -- is not written again, so a row that
   * arrives both ways is on disk once from the cloud's side and counted once
   * by the store. The same event_id with a different payload is a collision:
   * reported, never written, never overwriting. Append-only, with the same
   * writer as this device's own ledgers, so the bytes are what the device that
   * recorded them wrote.
   */
  async importCloudRows(rows: { items: ItemRow[]; events: EventRow[] }): Promise<{
    itemsAdded: number; eventsAdded: number; duplicatesSkipped: number; collisions: string[];
  }> {
    const out = { itemsAdded: 0, eventsAdded: 0, duplicatesSkipped: 0, collisions: [] as string[] };
    const own = await this.readAll();
    const shared = await this.readShared();
    const index = (list: Record<string, string>[]) => new Map(list.map((r) => [r.event_id, r]));
    const knownItems = index([...own.items, ...shared.items]);
    const knownEvents = index([...own.events, ...shared.events]);

    const take = (incoming: Record<string, string>[], columns: readonly string[],
      known: Map<string, Record<string, string>>, prefix: "items_" | "log_",
      owner: (r: Record<string, string>) => string): number => {
      const byFile = new Map<string, Record<string, string>[]>();
      for (const row of incoming) {
        if (!row.event_id) continue;
        const prior = known.get(row.event_id);
        if (prior) {
          if (columns.every((c) => (prior[c] ?? "") === (row[c] ?? ""))) out.duplicatesSkipped++;
          else if (!out.collisions.includes(row.event_id)) out.collisions.push(row.event_id);
          continue;
        }
        known.set(row.event_id, row);
        const file = `${prefix}${safeDeviceId(owner(row))}.csv`;
        byFile.set(file, [...(byFile.get(file) ?? []), row]);
      }
      let added = 0;
      for (const [file, list] of byFile) {
        mkdirSync(this.cloudDir, { recursive: true });
        const path = join(this.cloudDir, file);
        if (!existsSync(path)) writeFileSync(path, toCsv([], columns));
        // Append-only: the header line is dropped from toCsv's output.
        const body = toCsv(list, columns).split("\r\n").slice(1).join("\r\n");
        appendFileSync(path, body);
        added += list.length;
      }
      return added;
    };
    out.itemsAdded = take(rows.items, ITEM_COLUMNS, knownItems, "items_",
      (r) => r.event_id.split("-I-")[0] ?? "");
    out.eventsAdded = take(rows.events, EVENT_COLUMNS, knownEvents, "log_",
      (r) => r.device_id || r.event_id.replace(/-\d+$/, ""));
    return out;
  }

  async readShared(): Promise<SharedRows> {
    const out: SharedRows = { items: [], events: [], files: [] };
    const take = (dir: string, names: string[]) => {
      for (const name of names) {
        const rows = parseCsv(readText(join(dir, name)));
        if (name.startsWith("items_")) out.items.push(...(rows as ItemRow[]));
        else out.events.push(...(rows as EventRow[]));
        out.files.push(name);
      }
    };
    const rec = join(this.syncedDir, "reconciled");
    if (isDir(rec)) {
      const names = readdirSync(rec);
      take(rec, CHECKPOINT_KINDS.flatMap((k) => checkpointsOf(k, names)));
    }
    const peers = (dir: string) => readdirSync(dir)
      .filter((n) => (n.startsWith("items_") || n.startsWith("log_")) && n.endsWith(".csv")).sort();
    if (isDir(this.syncedDir)) take(this.syncedDir, peers(this.syncedDir));
    // Rows the cloud relay brought (importCloudRows), listed as cloud/<name>.
    if (isDir(this.cloudDir)) {
      const before = out.files.length;
      take(this.cloudDir, peers(this.cloudDir));
      for (let i = before; i < out.files.length; i++) out.files[i] = `cloud/${out.files[i]}`;
    }
    return out;
  }

  async publishCheckpoint(pin: string, files: CheckpointFiles): Promise<PublishResult> {
    const verdict = await this.opts.pin.verify(pin);
    if (!verdict.ok) return { ok: false, error: verdict.message, reason: verdict.reason, retryAfterS: verdict.retryAfterS };
    if (!this.folder || !isDir(this.folder)) return { ok: false, error: `sync folder not reachable: ${this.folder || "(not set)"}` };
    const stamp = checkpointStamp(this.nowUtc());
    const rec = join(this.folder, "reconciled");
    mkdirSync(rec, { recursive: true });
    const plan: [string, string][] = [
      [checkpointName("items_master", stamp), files.items],
      [checkpointName("event_log", stamp), files.events],
      [checkpointName("status", stamp), files.status],
    ];
    if (plan.some(([name]) => existsSync(join(rec, name)))) {
      return { ok: false, error: "a checkpoint with this timestamp already exists; wait a second and retry" };
    }
    for (const [name, text] of plan) writeAtomically(join(rec, name), text);
    return { ok: true, files: plan.map(([n]) => n) };
  }
}
