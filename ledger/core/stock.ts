/**
 * Quantities per shelf, as the cloud app records them.
 *
 * The status algorithm (./status.ts) answers "where is it": one place per
 * item, Dr. Jones's single-location semantics. The cloud app also counts units
 * per shelf. It publishes those counts as stock rows, which this module reads:
 *
 *     event_type=command  command_context=stock  value=<item_id>
 *     notes: on_hand=LOC-A1:3|LOC-B2:1; total=4; unit=pcs
 *
 * A command row makes no claim about where an item is, so the status
 * algorithm skips it (here and in the Python reference): quantities never
 * change a status. Each stock row states an item's whole balance, never a
 * change to it, so the latest one (in the contract's deterministic order, with
 * voided rows left out) is the balance; a missed or repeated row cannot make a
 * count drift. The grammar is documented in docs/LEDGER_CLOUD_BRIDGE.md and
 * written by backend/app/services/ledger_publisher.py `stock_row`.
 *
 * Pure: no clock, no I/O.
 */
import type { EventRow, ItemRow } from "./schema.ts";
import { normalizeEventRow, sortEvents } from "./normalize.ts";
import { buildRegistry } from "./registry.ts";
import { buildCorrections } from "./corrections.ts";

export const STOCK_COMMAND = "stock";

export interface ShelfQuantity {
  /** A location code, e.g. LOC-A1. */
  location: string;
  /** As written in the row (a decimal string), so nothing is lost to floating point. */
  quantity: string;
}

export interface StockBalance {
  item_id: string;
  /** Shelves holding a non-zero quantity, by location code. */
  onHand: ShelfQuantity[];
  total: string;
  unit: string;
  /** The stock row this balance comes from. */
  event_id: string;
  device_id: string;
  datetime_utc: string;
}

export interface StockResult {
  /** item_id -> its latest balance. Items with no stock row are absent: unknown, not zero. */
  byItem: Map<string, StockBalance>;
  /** Stock rows that could not be read, kept out and surfaced rather than guessed at. */
  malformed: EventRow[];
  /** Stock rows from a device that does not count units, left out. */
  ignored: EventRow[];
}

/** True when the row is a stock row (whatever its notes say). */
export function isStockRow(row: Pick<EventRow, "event_type" | "command_context">): boolean {
  return row.event_type === "command" && row.command_context === STOCK_COMMAND;
}

const SHELF = /^(.+):(-?\d+(?:\.\d+)?)$/;

/** The notes of a stock row, or null when they do not follow the grammar. */
export function parseStockNotes(notes: string): Omit<StockBalance, "item_id" | "event_id" | "device_id" | "datetime_utc"> | null {
  const keys = new Map<string, string>();
  for (const part of (notes ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    keys.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
  }
  const raw = keys.get("on_hand");
  if (raw === undefined) return null;
  const onHand: ShelfQuantity[] = [];
  for (const entry of raw.split("|")) {
    if (!entry) continue;
    const m = SHELF.exec(entry);
    if (!m) return null;
    onHand.push({ location: m[1].toUpperCase(), quantity: m[2] });
  }
  onHand.sort((a, b) => (a.location < b.location ? -1 : a.location > b.location ? 1 : 0));
  return { onHand, total: keys.get("total") ?? "", unit: keys.get("unit") ?? "" };
}

export interface StockOptions {
  /**
   * Devices whose stock rows count: the cloud app, the only writer that
   * counts units. A stock row from any other device is ignored (and reported
   * in `ignored`), so no phone can pin a balance with a future-dated row.
   */
  trustedDevices: readonly string[];
}

/** Every item's latest published balance, from the trusted devices only. */
export function computeStock(items: readonly ItemRow[], events: readonly EventRow[], opts: StockOptions): StockResult {
  const trusted = new Set(opts.trustedDevices);
  const registry = buildRegistry(items);
  const ordered = sortEvents(events.map(normalizeEventRow));
  const { voided } = buildCorrections(ordered);
  const byItem = new Map<string, StockBalance>();
  const malformed: EventRow[] = [];
  const ignored: EventRow[] = [];
  for (const row of ordered) {
    if (!isStockRow(row) || voided.has(row.event_id)) continue;
    if (!trusted.has(row.device_id)) { ignored.push(row); continue; }
    const parsed = parseStockNotes(row.notes);
    const item = registry.resolve(row.value);
    if (!parsed || !item) { malformed.push(row); continue; }
    byItem.set(item.item_id, {
      ...parsed, item_id: item.item_id, event_id: row.event_id, device_id: row.device_id,
      datetime_utc: row.datetime_utc,
    });
  }
  return { byItem, malformed, ignored };
}

/** "3 on LOC-A1, 1 on LOC-B2" -- or with labels, when given. */
export function describeBalance(b: StockBalance, label: (code: string) => string = (c) => c): string {
  if (b.onHand.length === 0) return "none in stock";
  return b.onHand.map((s) => `${s.quantity} on ${label(s.location)}`).join(", ");
}
