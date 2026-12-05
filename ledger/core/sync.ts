/**
 * The sync folder protocol (manual section 3), as pure planning functions.
 *
 * Nothing here touches a file. A caller lists what is on disk -- file names
 * and row counts -- hands that to a planner, and carries out the plan with
 * whatever file API it has. host.py does that with the Python standard library
 * today; an Electron main process does it with node:fs (`node/folderSync.ts`).
 * The decisions are made in exactly one place per language, and
 * fixtures/sync/plan_cases.json is run against both so they cannot drift.
 *
 * Layout of the shared folder:
 *
 *     manifest.csv                     one row per upload
 *     items/    items_<device_id>.csv
 *     logs/     log_<device_id>.csv  +  energy_<device_id>.csv
 *     reconciled/ items_master_<stamp>.csv, event_log_<stamp>.csv, status_<stamp>.csv
 *
 * Rules carried over from the reference implementation, each found by a bug:
 *   - a device only overwrites its OWN files, matched exactly on the part of
 *     the name after the first underscore (a substring test let INV01 treat
 *     INV011's file as its own and never pull it);
 *   - an append-only file never shrinks: a shorter local copy is not pushed
 *     over the published one, and a shorter incoming copy is not pulled over
 *     the one already held -- both are reported, never silent;
 *   - every upload appends a manifest row with `last_seq`, following the
 *     header already in the file so an old five-column manifest stays aligned;
 *   - copies are atomic (temp name + rename), which is the executor's job.
 */
import { EVENT_COLUMNS, ITEM_COLUMNS, type EventRow, type ItemRow } from "./schema.ts";
import { normalizeEventRow, normalizeItemRow, parseEventId, sortEvents } from "./normalize.ts";

export const MANIFEST_COLUMNS = [
  "device_id", "file", "row_count", "last_seq", "uploaded_at_utc", "program_version",
] as const;

/** Sub-folders and file prefixes pulled from the shared folder. */
export const PULL_SPECS: readonly { dir: string; prefix: string }[] = [
  { dir: "items", prefix: "items_" },
  { dir: "logs", prefix: "log_" },
  { dir: "logs", prefix: "energy_" },
];

/** A sandbox's files must never enter a real ledger. */
export const SANDBOX_PREFIX = "SBX-";

/** The base name of a slash- or backslash-separated path. */
export function baseName(path: string): string {
  const parts = (path ?? "").split(/[\\/]/);
  return parts[parts.length - 1];
}

/**
 * Is `name` (log_INV01.csv, items/items_INV01.csv) this device's file? An
 * exact match on the stem after the first underscore.
 */
export function namesDevice(name: string, deviceId: string): boolean {
  const base = baseName(name);
  const stem = base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
  const us = stem.indexOf("_");
  return us !== -1 && stem.slice(us + 1) === deviceId;
}

/** The own files a device publishes, as paths inside the shared folder. */
export function ownSyncPaths(deviceId: string): { items: string; events: string } {
  return { items: `items/items_${deviceId}.csv`, events: `logs/log_${deviceId}.csv` };
}

/** Highest sequence number in a file, from its event_ids. */
export function lastSeq(eventIds: readonly string[]): number {
  let best = 0;
  for (const id of eventIds) {
    const parsed = parseEventId(id);
    if (parsed && parsed.seq > best) best = parsed.seq;
  }
  return best;
}

export interface LocalFile {
  /** Where it goes in the shared folder, e.g. "logs/log_INV01.csv". */
  target: string;
  rows: number;
  lastSeq: number;
}

export interface SyncInventory {
  deviceId: string;
  /** This device's files, with their row counts. */
  local: readonly LocalFile[];
  /** Row counts of files already in the shared folder, by path; absent = not there. */
  published: Readonly<Record<string, number>>;
  /** Pull candidates in the shared folder ("logs/log_INV02.csv") with row counts. */
  remote: readonly { path: string; rows: number }[];
  /** Row counts of the copies already held locally, by base name. */
  held: Readonly<Record<string, number>>;
  /** True only for a sandbox install, which may read sandbox files. */
  acceptSandbox?: boolean;
}

export interface SyncPlan {
  push: LocalFile[];
  pushRefused: { file: string; reason: string }[];
  /** Copy shared-folder `from` over local `to` (a base name in the synced dir). */
  pull: { from: string; to: string; rows: number }[];
  /** Incoming copies with fewer rows than the one held: not pulled. */
  rejected: { file: string; have: number; incoming: number }[];
  skipped: { file: string; reason: string }[];
}

export function planSync(inv: SyncInventory): SyncPlan {
  const plan: SyncPlan = { push: [], pushRefused: [], pull: [], rejected: [], skipped: [] };

  for (const f of inv.local) {
    if (!namesDevice(f.target, inv.deviceId)) {
      plan.pushRefused.push({ file: f.target, reason: `not a ${inv.deviceId} file` });
      continue;
    }
    const published = inv.published[f.target] ?? 0;
    if (f.rows < published) {
      // A shorter local copy (an old backup, a save from Excel) would replace
      // the only full copy left, and every peer would refuse it from then on.
      plan.pushRefused.push({ file: f.target, reason: `${f.rows} rows here, ${published} already published` });
      continue;
    }
    plan.push.push(f);
  }

  const remote = [...inv.remote].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const r of remote) {
    const name = baseName(r.path);
    if (!name.toLowerCase().endsWith(".csv")) continue;
    if (!PULL_SPECS.some((s) => name.startsWith(s.prefix))) continue;
    if (namesDevice(name, inv.deviceId)) continue;          // never pull our own file back
    if (name.toUpperCase().includes(SANDBOX_PREFIX) && !inv.acceptSandbox) {
      plan.skipped.push({ file: r.path, reason: "a sandbox's file" });
      continue;
    }
    const have = inv.held[name];
    if (have !== undefined && r.rows < have) {
      // An append-only file cannot legitimately shrink: someone saved it from
      // Excel, a sync half-wrote it, or a disk filled.
      plan.rejected.push({ file: name, have, incoming: r.rows });
      continue;
    }
    plan.pull.push({ from: r.path, to: name, rows: r.rows });
  }
  return plan;
}

/** One manifest row for one upload. */
export function manifestRow(
  deviceId: string, file: LocalFile, uploadedAtUtc: string, programVersion: string,
): Record<(typeof MANIFEST_COLUMNS)[number], string> {
  return {
    device_id: deviceId,
    file: file.target,
    row_count: String(file.rows),
    last_seq: String(file.lastSeq),
    uploaded_at_utc: uploadedAtUtc,
    program_version: programVersion,
  };
}

/**
 * The values to append, in the order of the manifest's existing header (or
 * the contract header for a new file). A folder made from the old skeleton
 * has no last_seq column; writing six values under five headers would shift
 * every column after the fourth.
 */
export function alignManifestRow(
  existingHeader: readonly string[] | null, row: Readonly<Record<string, string>>,
): { header: string[]; values: string[]; writeHeader: boolean } {
  const header = existingHeader && existingHeader.length ? [...existingHeader] : [...MANIFEST_COLUMNS];
  return { header, values: header.map((c) => row[c] ?? ""), writeHeader: !existingHeader?.length };
}

// -- reconciled checkpoints (manual section 3 rule 3) -------------------------

export const CHECKPOINT_KINDS = ["items_master", "event_log"] as const;
export type CheckpointKind = (typeof CHECKPOINT_KINDS)[number] | "status";

/**
 * `YYYYMMDD_HHMMSS` from an ISO UTC time. The manual names `YYYYMMDD_HHMM`;
 * the seconds are appended so two publishes in one minute do not collide, and
 * the names still sort by time.
 */
export function checkpointStamp(isoUtc: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(isoUtc ?? "");
  if (!m) throw new Error(`not a UTC timestamp: ${isoUtc}`);
  return `${m[1]}${m[2]}${m[3]}_${m[4]}${m[5]}${m[6]}`;
}

export function checkpointName(kind: CheckpointKind, stamp: string): string {
  return `${kind}_${stamp}.csv`;
}

/** Checkpoint files of one kind among `names`, oldest first. */
export function checkpointsOf(kind: CheckpointKind, names: readonly string[]): string[] {
  return names.filter((n) => {
    const b = baseName(n);
    return b.startsWith(`${kind}_`) && b.toLowerCase().endsWith(".csv");
  }).map(baseName).sort();
}

/** Which of the shared folder's checkpoints to copy: the newest of each kind not already held. */
export function planCheckpointCopy(remote: readonly string[], held: readonly string[]): string[] {
  const have = new Set(held.map(baseName));
  const out: string[] = [];
  for (const kind of CHECKPOINT_KINDS) {
    const found = checkpointsOf(kind, remote);
    const newest = found[found.length - 1];
    if (newest && !have.has(newest)) out.push(newest);
  }
  return out;
}

/**
 * Which held checkpoints may be dropped: an older one only when the newest of
 * its kind contains every one of its rows. Two admins can publish from
 * instances that had not yet seen each other, and the older one is then not
 * a subset.
 */
export function planCheckpointPrune(
  held: readonly { name: string; eventIds: readonly string[] }[],
): string[] {
  const drop: string[] = [];
  for (const kind of CHECKPOINT_KINDS) {
    const mine = held.filter((h) => checkpointsOf(kind, [h.name]).length > 0)
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    if (mine.length < 2) continue;
    const newest = new Set(mine[mine.length - 1].eventIds);
    for (const old of mine.slice(0, -1)) {
      if (old.eventIds.every((id) => newest.has(id))) drop.push(old.name);
    }
  }
  return drop;
}

export interface Checkpoint {
  items: ItemRow[];
  events: EventRow[];
  /** event_ids carrying two different payloads. A checkpoint is refused while any exist. */
  collisions: string[];
}

function dedupe<T extends { event_id: string }>(rows: readonly T[], columns: readonly string[]) {
  const byId = new Map<string, T>();
  const collisions = new Set<string>();
  for (const row of rows) {
    if (!row.event_id) continue;
    const prior = byId.get(row.event_id);
    if (!prior) { byId.set(row.event_id, row); continue; }
    const same = columns.every((c) => (prior as Record<string, string>)[c] === (row as Record<string, string>)[c]);
    if (!same) collisions.add(row.event_id);
  }
  return { rows: [...byId.values()], collisions };
}

/**
 * Union every item and event row known, dedupe by event_id, and sort
 * deterministically: what an admin publishes to reconciled/.
 */
export function buildCheckpoint(items: readonly ItemRow[], events: readonly EventRow[]): Checkpoint {
  const i = dedupe(items.map(normalizeItemRow), ITEM_COLUMNS);
  const e = dedupe(events.map(normalizeEventRow), EVENT_COLUMNS);
  const sortedItems = [...i.rows].sort((a, b) =>
    a.datetime_utc !== b.datetime_utc ? (a.datetime_utc < b.datetime_utc ? -1 : 1)
      : a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0);
  return {
    items: sortedItems,
    events: sortEvents(e.rows),
    collisions: [...new Set([...i.collisions, ...e.collisions])].sort(),
  };
}
