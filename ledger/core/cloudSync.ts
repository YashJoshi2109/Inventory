/**
 * The cloud relay, planned with the sync folder's own rules.
 *
 * A phone cannot reach the shared folder, so it syncs through the cloud relay
 * (backend `/api/v1/ledger`) instead. The relay holds rows, not files, but the
 * decisions are the folder's: this module describes the relay as a virtual
 * folder -- `items/items_<device>.csv` and `logs/log_<device>.csv` with their
 * row counts -- and hands that to `planSync` in ./sync.ts. So the cloud gets
 * exactly the folder's rules, from the same function:
 *
 *   - a device pushes only its OWN rows (exact device match, never a prefix);
 *   - a shorter local copy is not pushed over a longer published one, and is
 *     reported instead (on a phone that means its IndexedDB lost rows);
 *   - incoming rows from this device itself are never pulled back;
 *   - a sandbox device's rows never enter a real ledger.
 *
 * Merging is then the store's union by event_id, as for the folder.
 *
 * Pure: no fetch, no clock, no storage. service/cloudSync.ts does the I/O.
 */
import type { EventRow, ItemRow } from "./schema.ts";
import { parseEventId } from "./normalize.ts";
import { lastSeq, ownSyncPaths, planSync, type LocalFile, type SyncPlan } from "./sync.ts";

/** The relay's two file kinds: items_<device>.csv and log_<device>.csv. */
export type CloudKind = "items" | "log";

export interface CloudFileState {
  rows: number;
  last_seq: number;
}

/** What the relay holds, per device and file kind (GET /ledger/devices). */
export type CloudManifest = Readonly<Record<string, Partial<Record<CloudKind, CloudFileState>>>>;

/** A row as the relay returns it (GET /ledger/rows). */
export interface CloudRow {
  cursor: number;
  kind: string;
  device_id: string;
  event_id: string;
  row: Record<string, string>;
}

/** The virtual path a device's file of one kind has in the relay. */
export function cloudPath(kind: CloudKind, deviceId: string): string {
  const own = ownSyncPaths(deviceId);
  return kind === "items" ? own.items : own.events;
}

/** True when `row` was written by `deviceId`: its event_id, and for events its device_id. */
export function isOwnRow(kind: CloudKind, row: { event_id?: string; device_id?: string }, deviceId: string): boolean {
  const owner = parseEventId(row.event_id ?? "")?.deviceId;
  if (kind === "items") return owner === `${deviceId}-I`;
  return owner === deviceId && row.device_id === deviceId;
}

function seqOf(eventId: string): number {
  return parseEventId(eventId)?.seq ?? 0;
}

export interface CloudPushPlan {
  /** The folder planner's verdict on this device's two virtual files. */
  plan: SyncPlan;
  /** Rows to send, own only, oldest first. */
  items: ItemRow[];
  events: EventRow[];
}

/**
 * Which of this device's rows to send. The relay dedupes by event_id, so
 * sending a row twice is harmless; the plan avoids it only to keep pushes small.
 * Rows above the relay's last_seq are new. If the relay holds fewer rows than
 * the device has at or below that seq, it has holes (a push that half-failed),
 * and the whole file is sent again.
 */
export function planCloudPush(
  deviceId: string,
  local: { items: readonly ItemRow[]; events: readonly EventRow[] },
  manifest: CloudManifest,
): CloudPushPlan {
  const own = {
    items: local.items.filter((r) => isOwnRow("items", r, deviceId)),
    log: local.events.filter((r) => isOwnRow("log", r, deviceId)),
  };
  const held = manifest[deviceId] ?? {};
  const files: LocalFile[] = [];
  const published: Record<string, number> = {};
  for (const kind of ["items", "log"] as const) {
    const rows = own[kind];
    const path = cloudPath(kind, deviceId);
    if (held[kind]) published[path] = held[kind]!.rows;
    if (rows.length === 0) continue;
    files.push({ target: path, rows: rows.length, lastSeq: lastSeq(rows.map((r) => r.event_id)) });
  }
  const plan = planSync({ deviceId, local: files, published, remote: [], held: {} });

  const pick = <T extends { event_id: string }>(kind: CloudKind, rows: T[]): T[] => {
    if (!plan.push.some((f) => f.target === cloudPath(kind, deviceId))) return [];
    const state = held[kind];
    if (!state) return sorted(rows);
    const atOrBelow = rows.filter((r) => seqOf(r.event_id) <= state.last_seq).length;
    if (state.rows < atOrBelow) return sorted(rows);
    return sorted(rows.filter((r) => seqOf(r.event_id) > state.last_seq));
  };
  return { plan, items: pick("items", own.items), events: pick("log", own.log) };
}

function sorted<T extends { event_id: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => seqOf(a.event_id) - seqOf(b.event_id));
}

export interface CloudPullSelection {
  items: ItemRow[];
  events: EventRow[];
  /** Virtual files the folder planner would not pull, with its reason. */
  skipped: { file: string; reason: string }[];
  /** Rows dropped because a row claims a device its event_id does not name. */
  malformed: string[];
}

/**
 * Which of a page of relay rows to take in. Grouped into the virtual files
 * they belong to and put through `planSync`'s pull side, so own rows and
 * sandbox rows are refused by the same rules as in the folder.
 */
export function selectCloudPull(
  deviceId: string, rows: readonly CloudRow[], opts: { acceptSandbox?: boolean } = {},
): CloudPullSelection {
  const out: CloudPullSelection = { items: [], events: [], skipped: [], malformed: [] };
  const byPath = new Map<string, CloudRow[]>();
  for (const r of rows) {
    if (r.kind !== "items" && r.kind !== "log") continue;
    if (!isOwnRow(r.kind, r.row, r.device_id)) {
      // The relay checks this on push; a row that fails it here did not come
      // through that check and is not taken on trust.
      out.malformed.push(r.event_id);
      continue;
    }
    const path = cloudPath(r.kind, r.device_id);
    const list = byPath.get(path) ?? [];
    list.push(r);
    byPath.set(path, list);
  }
  const plan = planSync({
    deviceId,
    local: [],
    published: {},
    remote: [...byPath].map(([path, list]) => ({ path, rows: list.length })),
    held: {},
    acceptSandbox: opts.acceptSandbox,
  });
  out.skipped = plan.skipped;
  for (const p of plan.pull) {
    for (const r of byPath.get(p.from) ?? []) {
      if (r.kind === "items") out.items.push(r.row as unknown as ItemRow);
      else out.events.push(r.row as unknown as EventRow);
    }
  }
  return out;
}

/** Split rows into batches of at most `size`, keeping order. */
export function batches<T>(rows: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}
