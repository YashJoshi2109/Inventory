/**
 * One item's unified history (TEAM_INSTRUCTIONS_INVENTORY.md acceptance 3,
 * "Join test": barcode scans and RFID observations in one history), and the
 * movement picture the reader's observations draw.
 *
 * Both are read models: pure functions of the ledgers, recomputed on demand,
 * never stored. Corrections are shown, not applied away: a voided row stays in
 * the history struck through with the row that voided it (manual section 4,
 * "The UI shows 'corrected' strikethrough, never deletion").
 */
import type { EventRow, ItemRow } from "./schema.ts";
import { normalizeEventRow, normalizeItemRow, sortEvents } from "./normalize.ts";
import { buildRegistry } from "./registry.ts";
import { buildCorrections } from "./corrections.ts";

export type HistoryKind = "scan" | "observation" | "command" | "confirmation" | "correction";

export interface HistoryEntry {
  event: EventRow;
  kind: HistoryKind;
  /** Set when a later correction voided this row. */
  voidedBy: EventRow | null;
  /** Set when a later correction amended this row's context. */
  amendedBy: EventRow | null;
}

export interface ItemHistory {
  /** Every item master row for the item, oldest first. */
  itemRows: ItemRow[];
  /** Every event about it, newest first. */
  entries: HistoryEntry[];
}

const SCAN_TYPES = new Set(["gtin", "epc"]);
const ITEM_ID_NOTE = /(?:^|;\s*)item_id=([^;]+)/i;

function kindOf(e: EventRow): HistoryKind | null {
  if (SCAN_TYPES.has(e.event_type)) return "scan";
  if (e.event_type === "observation") return "observation";
  if (e.event_type === "command") return "command";
  if (e.event_type === "confirmation") return "confirmation";
  if (e.event_type === "correction") return "correction";
  return null;
}

export function itemHistory(items: readonly ItemRow[], events: readonly EventRow[], itemId: string): ItemHistory {
  const id = itemId.trim().toUpperCase();
  const registry = buildRegistry(items);
  const ordered = sortEvents(events.map(normalizeEventRow));
  const corrections = buildCorrections(ordered);

  const mine = new Set<string>();
  const picked: EventRow[] = [];
  for (const e of ordered) {
    const kind = kindOf(e);
    if (!kind || kind === "correction" || kind === "confirmation") continue;
    let about = false;
    if (kind === "command") {
      const noted = ITEM_ID_NOTE.exec(e.notes)?.[1]?.trim().toUpperCase();
      about = e.value === id || noted === id;
    } else {
      about = registry.resolve(e.value)?.item_id.toUpperCase() === id;
    }
    if (about) { mine.add(e.event_id); picked.push(e); }
  }
  // Confirmations and corrections belong to the history of the row they name.
  for (const e of ordered) {
    if ((e.event_type === "confirmation" || e.event_type === "correction") && mine.has(e.value)) {
      mine.add(e.event_id);
      picked.push(e);
    }
  }
  // A correction of a correction (a void undone) joins the history too.
  for (const e of ordered) {
    if (e.event_type === "correction" && !mine.has(e.event_id) && mine.has(e.value)) picked.push(e);
  }

  const voider = new Map<string, EventRow>();
  for (const e of ordered) {
    if (e.event_type === "correction" && e.command_context === "void" && corrections.voided.has(e.value) && !corrections.voided.has(e.event_id)) {
      voider.set(e.value, e);
    }
  }
  const entries = sortEvents(picked).reverse().map((event) => ({
    event,
    kind: kindOf(event) ?? "scan",
    voidedBy: corrections.voided.has(event.event_id) ? voider.get(event.event_id) ?? null : null,
    amendedBy: corrections.amendments.get(event.event_id)?.row ?? null,
  }));

  const itemRows = items.map(normalizeItemRow).filter((r) => r.item_id.toUpperCase() === id)
    .sort((a, b) => (a.datetime_utc < b.datetime_utc ? -1 : a.datetime_utc > b.datetime_utc ? 1 : a.event_id < b.event_id ? -1 : 1));
  return { itemRows, entries };
}

/** How a row has been corrected, for the log's strikethrough (manual section 4). */
export interface CorrectionMark {
  verb: "void" | "amend";
  /** The correction row that did it. */
  by: string;
  reason: string;
  /** For an amend, the place it now reads as ("" un-places it). */
  location: string;
}

/** event_id -> how it was corrected, for every row an effective correction names. */
export function correctionMarks(events: readonly EventRow[]): Record<string, CorrectionMark> {
  const ordered = sortEvents(events.map(normalizeEventRow));
  const c = buildCorrections(ordered);
  const out: Record<string, CorrectionMark> = {};
  for (const e of ordered) {
    if (e.event_type !== "correction" || c.voided.has(e.event_id)) continue;
    if (e.command_context === "void" && c.voided.has(e.value)) {
      out[e.value] = { verb: "void", by: e.event_id, reason: e.notes, location: "" };
    }
  }
  for (const [target, a] of c.amendments) {
    if (!out[target]) out[target] = { verb: "amend", by: a.row.event_id, reason: a.row.notes, location: a.location };
  }
  return out;
}

// -- movement ------------------------------------------------------------------

export interface TagPosition {
  epc: string;
  itemId: string | null;
  description: string;
  /** Location code; "" once lost. */
  zone: string;
  /** appeared | moved | lost, or batch:<format> for a handheld import. */
  lastKind: string;
  lastSeenUtc: string;
  readerId: string;
  antenna: string;
  confidence: string;
  user: string;
}

export interface MovementSummary {
  /** The latest observation per tag, newest first. */
  tags: TagPosition[];
  /** `moved` observations, newest first, at most `limit`. */
  recentMoves: EventRow[];
  /** Tags whose latest observation says lost. */
  lost: TagPosition[];
  /** Tags present per zone. */
  byZone: Record<string, number>;
  observations: number;
}

export function movementSummary(items: readonly ItemRow[], events: readonly EventRow[], limit: number): MovementSummary {
  const registry = buildRegistry(items);
  const ordered = sortEvents(events.map(normalizeEventRow));
  const corrections = buildCorrections(ordered);
  const latest = new Map<string, EventRow>();
  const moves: EventRow[] = [];
  let observations = 0;
  for (const e of ordered) {
    if (e.event_type !== "observation" || corrections.voided.has(e.event_id)) continue;
    observations++;
    latest.set(e.value, e);
    if (e.notes.trim().toLowerCase() === "moved") moves.push(e);
  }
  const tags: TagPosition[] = [...latest.values()].reverse().map((e) => {
    const item = registry.resolve(e.value);
    const lost = e.notes.trim().toLowerCase() === "lost";
    return {
      epc: e.value, itemId: item?.item_id ?? null, description: item?.description ?? "",
      zone: lost ? "" : e.location_context, lastKind: e.notes.trim().toLowerCase() || "observed",
      lastSeenUtc: e.datetime_utc, readerId: e.reader_id, antenna: e.antenna_id,
      confidence: e.confidence, user: e.user,
    };
  });
  const byZone: Record<string, number> = {};
  for (const t of tags) if (t.zone) byZone[t.zone] = (byZone[t.zone] ?? 0) + 1;
  return {
    tags,
    recentMoves: moves.reverse().slice(0, limit),
    lost: tags.filter((t) => t.lastKind === "lost"),
    byZone,
    observations,
  };
}
