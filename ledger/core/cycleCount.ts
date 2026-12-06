/**
 * Cycle counts (station sheet: "CMD-CYCLE-COUNT ... CMD-DONE marks whatever
 * wasn't found as missing"; requirements gap 6; Companion Book section 7.3.2).
 *
 * A count starts from a place. Every item scanned during it is seen there.
 * When it ends, every item status still puts at that place and the count did
 * not see is missing. The reference does exactly this at CMD-DONE
 * (inventory_ledger/app.py, command_scan): expected = status rows located at
 * the place and not retired; missing = expected minus seen.
 *
 * One deliberate difference: the reference writes its missing rows with
 * event_type `count`, which is not in the contract's enum (manual section
 * 2.2). These are written as `command` rows with command_context `missing`
 * and the item_id as the value, which every reader of the contract can parse;
 * core/status.ts reads them as the reference reads its own.
 */
import type { StatusRow } from "./status.ts";
import type { EventFields } from "./rfidImport.ts";

export interface CountSummary {
  place: string;
  /** Items status put at the place, not retired. */
  expected: StatusRow[];
  /** Expected and scanned. */
  found: StatusRow[];
  /** Expected and not scanned: these get a `missing` row on commit. */
  missing: StatusRow[];
  /** Scanned here but expected elsewhere (or nowhere): status moves them here. */
  surprises: StatusRow[];
  /** Scanned values that match no item. */
  unknown: string[];
}

/**
 * `rows` is status as it stands at CMD-DONE (the count's own scans already
 * place what they saw); `seenItemIds` the items the count's scans resolved to;
 * `placedBefore` the item ids status put at the place when the count started,
 * so an item scanned here that lived elsewhere is reported as a surprise.
 */
export function summarizeCount(input: {
  place: string;
  rows: readonly StatusRow[];
  seenItemIds: ReadonlySet<string>;
  placedBefore: ReadonlySet<string>;
  unknownValues: readonly string[];
}): CountSummary {
  const place = input.place.trim().toUpperCase();
  const expected = input.rows.filter((r) => r.location.toUpperCase() === place && r.status_label !== "RETIRED");
  const found = expected.filter((r) => input.seenItemIds.has(r.item_id));
  const missing = expected.filter((r) => !input.seenItemIds.has(r.item_id));
  const surprises = input.rows.filter((r) => input.seenItemIds.has(r.item_id) && !input.placedBefore.has(r.item_id));
  return { place, expected, found, missing, surprises, unknown: [...new Set(input.unknownValues)].sort() };
}

/** The command_context a missing row carries. */
export const MISSING_COMMAND = "missing";

/** One `missing` row per item the count did not find. */
export function missingFields(summary: CountSummary, user: string, startedUtc: string): EventFields[] {
  return summary.missing.map((r) => ({
    event_type: "command",
    value: r.item_id,
    user,
    location_context: summary.place,
    command_context: MISSING_COMMAND,
    notes: `not scanned in the cycle count started ${startedUtc}`,
  }));
}
