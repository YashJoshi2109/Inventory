/**
 * THE STATUS ALGORITHM.
 *
 * A pure function of the ledgers: (items, every event log, corrections) ->
 * status table. TEAM_INSTRUCTIONS_INVENTORY.md section 4 is the specification,
 * and the Python reference (raid-ledger-baseline, inventory_ledger/
 * status_algorithm.py `replay`) is the behaviour this ports rule for rule. The
 * golden fixtures are run through both engines by `npm run crossvalidate`.
 *
 * Purity is load-bearing: no clock reads, no randomness, no I/O. Identical
 * input always produces identical output, which is what lets two instances
 * converge after a sync without coordinating.
 *
 * Output `status` is the contract vocabulary:
 *
 *     on-shelf-<location code>   a barcode placement
 *     in-zone-<location code>    an RFID observation
 *     checked-out-by-<user>
 *     conflict                   two stations disagree inside the ambiguity window
 *     unknown                    never seen, returned unplaced, seen unpaired,
 *                                counted missing, retired, or lost by the reader
 *
 * and `confidence` is one of
 *
 *     high       a barcode placement and the reader agree
 *     medium     one source, nothing against it
 *     low        an unpaired or unconfirmed scan, or a conflict
 *     disputed   barcode and RFID disagree; the newer one is shown
 *
 * Deliberate divergences from the reference, each a correctness improvement
 * that changes nothing for input the reference handles correctly:
 *   - an unparseable datetime_utc quarantines the row (`malformed`) instead of
 *     sorting it to 1970 where it could fabricate a conflict;
 *   - an item_id `add`ed on two devices is reported as an `id-collision`
 *     conflict rather than silently keeping the first;
 *   - `count` (this program's cycle-count scan) reads as a placement at the
 *     counted place, which is what the reference writes for the same scan;
 *   - a sub-threshold RFID observation that is an item's only event leaves it
 *     "never seen" (the reference raises KeyError there);
 *   - a cycle count's `missing` verdict is a `command` row (core/cycleCount.ts),
 *     because the reference's own `count` event type is not in the contract.
 *
 * Complexity is one sort plus one linear pass with Map lookups.
 */
import { type EventRow, type ItemRow } from "./schema.ts";
import { normalizeEventRow, parseTimestamp, sortEvents } from "./normalize.ts";
import { buildRegistry } from "./registry.ts";
import { buildCorrections, type CorrectionWarning } from "./corrections.ts";
import { STATUS_ALGORITHM_VERSION } from "./versions.ts";
import { MISSING_COMMAND } from "./cycleCount.ts";

export interface StatusConfig {
  /** Opposing cross-device events within this many seconds become a conflict. */
  ambiguitySeconds: number;
  /** Location code to human label, e.g. LOC-BACK-A1 -> "Back shelves A-1". */
  locations: Record<string, string>;
  /** RFID observations below this confidence (0..1) make no claim. Default 0. */
  rfidMinConfidence?: number;
  /**
   * The present, when the caller knows it. Rows dated later than this plus
   * FUTURE_ALLOWANCE_MS are set aside as `futureDated` and make no claim: a
   * handheld with its clock a year ahead would otherwise pin an item where it
   * says until that date. Omitted, nothing is set aside (the golden scenarios
   * and the reference have no clock).
   */
  nowMs?: number;
}

export type StatusSource = "barcode" | "rfid" | "count" | "";
export type Confidence = "high" | "medium" | "low" | "disputed" | "";

export interface StatusRow {
  item_id: string;
  description: string;
  category: string;
  gtin: string;
  serial_number: string;
  epc: string;
  /** Contract vocabulary: on-shelf-X | checked-out-by-N | in-zone-Y | conflict | unknown. */
  status: string;
  /** Human sentence; the reference calls it `state`. */
  status_label: string;
  location: string;
  source: StatusSource;
  confidence: Confidence;
  conflict: boolean;
  /** The reader's last confidence for this item, 0..1, or null. */
  rfid_confidence: number | null;
  last_event_id: string;
  last_seen_utc: string;
  last_user: string;
}

/** conflict: ambiguity window. disputed: barcode vs RFID. id-collision: one item_id minted twice. */
export type ConflictKind = "conflict" | "disputed" | "id-collision" | "identifier-clash";

/** How far ahead of the present a row's time may be before it is set aside. Clocks drift; minutes, not hours. */
export const FUTURE_ALLOWANCE_MS = 5 * 60 * 1000;

/** One entry of the admin conflict queue. Computed, never stored. */
export interface Conflict {
  kind: ConflictKind;
  item_id: string;
  description: string;
  /** The events an admin chooses between. Resolution voids every other one. */
  event_ids: string[];
  events: EventRow[];
  detail: string;
}

export interface StatusInput {
  items: readonly ItemRow[];
  events: readonly EventRow[];
  config: StatusConfig;
}

export interface StatusResult {
  rows: StatusRow[];
  /** The conflict queue, in item order. */
  conflicts: Conflict[];
  unknownScans: EventRow[];
  /**
   * Rows whose datetime_utc is not in the contract format. They are kept out of
   * the replay and surfaced here so someone fixes the row instead of trusting a
   * status it quietly corrupted.
   */
  malformed: EventRow[];
  /** Rows dated after the present (StatusConfig.nowMs): kept out of the replay and listed. */
  futureDated: EventRow[];
  warnings: CorrectionWarning[];
  stats: {
    eventsConsidered: number;
    voided: number;
    amended: number;
    algorithmVersion: number;
    /** event_type values outside the contract enum, e.g. the baseline's "serial". */
    nonContractEventTypes: string[];
  };
}

/** Barcode commands that assert where an item is. */
const AUTHORITATIVE = new Set(["place", "checkout", "return", "missing"]);
/** Contract event types that carry an item identifier. */
const IDENTIFIER_TYPES = new Set(["gtin", "epc", "observation"]);
/** Contract event types that arm state or correct history rather than move an item. */
const CONTROL_TYPES = new Set(["location", "command", "correction", "confirmation"]);

/**
 * Does this row carry an item identifier? Anything that is not a known control
 * type is treated as an identifier scan -- the baseline writes
 * event_type=serial, and a swallowed row is an item that quietly stops being
 * tracked.
 */
function bearsItem(eventType: string, command: string): boolean {
  if (IDENTIFIER_TYPES.has(eventType)) return true;
  // A cycle count's verdict on an item it did not find (core/cycleCount.ts):
  // a command row whose value is the item_id.
  if (eventType === "command" && command === MISSING_COMMAND) return true;
  if (CONTROL_TYPES.has(eventType)) return false;
  return eventType !== "";
}

/** An observation's confidence as 0..1, or null. Readers write 0..1; older rows 0..100. */
export function rfidConfidence(value: string): number | null {
  if ((value ?? "").trim() === "") return null;
  const c = Number(value);
  if (!Number.isFinite(c)) return null;
  return c > 1 ? c / 100 : c;
}

type Outcome = [string, string];

function outcomeOf(ev: EventRow): Outcome {
  const cmd = ev.command_context;
  if (cmd === "checkout") return ["checkout", ev.user || "?"];
  if (cmd === "place" || cmd === "missing") return [cmd, ev.location_context.toUpperCase()];
  return [cmd, ""];
}

/**
 * Do two barcode outcomes contradict each other? place/take do; two placements
 * on the same shelf, or a return then a placement, do not.
 */
export function opposed(a: Outcome, b: Outcome): boolean {
  const [ka, kb] = [a[0], b[0]];
  if (ka === "checkout" || kb === "checkout") {
    if (ka === kb) return a[1] !== b[1];
    const pair = new Set([ka, kb]);
    return !(pair.size === 2 && pair.has("checkout") && pair.has("missing"));
  }
  if (ka === "place" && kb === "place") return a[1] !== b[1];
  if ((ka === "place" && kb === "missing") || (ka === "missing" && kb === "place")) {
    return a[1] === b[1];
  }
  return false;
}

interface Fact { idx: number; ev: EventRow }
interface BarcodeFact extends Fact { low: boolean }
interface Recent { ts: number; dev: string; out: Outcome; ev: EventRow }

interface ItemState {
  bc: BarcodeFact | null;
  rf: Fact | null;
  lost: Fact | null;
  recent: Recent[];
  pairs: [EventRow, EventRow][];
  pairTs: number;
  last: EventRow | null;
}

interface Blend {
  status: string;
  label: string;
  location: string;
  source: StatusSource;
  confidence: Confidence;
  dispute?: { ids: string[]; events: EventRow[]; detail: string };
}

export function computeStatus(input: StatusInput): StatusResult {
  const { config } = input;
  const windowMs = config.ambiguitySeconds * 1000;
  const minConf = config.rfidMinConfidence ?? 0;

  const names = new Map<string, string>();
  for (const [code, label] of Object.entries(config.locations)) {
    names.set(code.trim().toUpperCase(), label);
  }
  const name = (code: string): string | undefined => names.get((code ?? "").toUpperCase());

  const registry = buildRegistry(input.items);
  const ordered = sortEvents(input.events.map(normalizeEventRow));
  const corrections = buildCorrections(ordered);

  const state = new Map<string, ItemState>();
  const unknownScans: EventRow[] = [];
  const malformed: EventRow[] = [];
  const futureDated: EventRow[] = [];
  const latestAllowed = config.nowMs === undefined ? null : config.nowMs + FUTURE_ALLOWANCE_MS;
  const nonContractTypes = new Set<string>();
  let considered = 0;
  let amended = 0;

  for (let idx = 0; idx < ordered.length; idx++) {
    const raw = ordered[idx];
    const et = raw.event_type;
    if (!bearsItem(et, raw.command_context)) continue;
    if (corrections.voided.has(raw.event_id)) continue;
    if (!IDENTIFIER_TYPES.has(et) && !CONTROL_TYPES.has(et)) nonContractTypes.add(et);

    const stamp = parseTimestamp(raw.datetime_utc);
    if (!Number.isFinite(stamp)) { malformed.push(raw); continue; }
    if (latestAllowed !== null && stamp > latestAllowed) { futureDated.push(raw); continue; }

    let ev = corrections.apply(raw);
    if (corrections.amendments.has(raw.event_id)) amended++;

    const item = registry.resolve(ev.value);
    if (!item) { unknownScans.push(raw); continue; }
    considered++;

    let st = state.get(item.item_id);
    if (!st) {
      st = { bc: null, rf: null, lost: null, recent: [], pairs: [], pairTs: 0, last: null };
      state.set(item.item_id, st);
    }

    if (et === "observation") {
      if (ev.notes.trim().toLowerCase() === "lost") {
        st.rf = null;
        st.lost = { idx, ev };
      } else {
        const conf = rfidConfidence(ev.confidence);
        if (conf !== null && conf < minConf) continue;   // not confident: no claim
        st.rf = { idx, ev };
      }
    } else {
      let cmd = ev.command_context;
      if (cmd === "count") cmd = "place";                // a count saw it at the counted place
      if (!cmd && ev.location_context) cmd = "place";    // a context with no command is a placement
      if (cmd !== ev.command_context) ev = { ...ev, command_context: cmd };

      if (AUTHORITATIVE.has(cmd)) {
        const ts = parseTimestamp(ev.datetime_utc);
        const out = outcomeOf(ev);
        const dev = ev.device_id;
        const recent = st.recent.filter((r) => ts - r.ts <= windowMs);
        const rivals = recent.filter((r) => r.dev !== dev && opposed(r.out, out));
        if (rivals.length) {
          for (const r of rivals) st.pairs.push([r.ev, ev]);
          st.pairTs = ts;
        } else if (st.pairs.length && ts - st.pairTs > windowMs) {
          st.pairs = [];                                 // a later, unambiguous event settles it
        }
        recent.push({ ts, dev, out, ev });
        st.recent = recent;
      }
      if (!cmd) {
        // Unpaired: seen, but it says nothing about where. The last barcode
        // fact stands, with its uncertainty widened.
        st.bc = st.bc ? { ...st.bc, low: true } : { idx, ev, low: true };
      } else {
        const unconfirmed = raw.notes.toLowerCase().includes("unconfirmed")
          && !corrections.confirmations.has(raw.event_id);
        st.bc = { idx, ev, low: unconfirmed };
      }
    }
    st.last = ev;
  }

  const barcodeState = (ev: EventRow): string => {
    const cmd = ev.command_context;
    const loc = ev.location_context;
    if (cmd === "checkout") return `checked out by ${ev.user || "?"}`;
    if (cmd === "return") return "returned (unplaced)";
    if (cmd === "missing") return `missing from ${name(loc) || loc} (cycle count)`;
    if (cmd === "place") return `on ${name(loc) || loc}`;
    return "seen (location unknown)";
  };

  const fromBarcode = (bc: BarcodeFact): Blend => {
    const { ev, low } = bc;
    const cmd = ev.command_context;
    const loc = ev.location_context;
    const out: Blend = {
      status: "unknown", label: barcodeState(ev), location: "", source: "barcode",
      confidence: low ? "low" : "medium",
    };
    if (cmd === "checkout") out.status = `checked-out-by-${ev.user || "?"}`;
    else if (cmd === "place") { out.status = `on-shelf-${loc}`; out.location = loc; }
    else if (cmd === "missing") out.source = "count";
    return out;
  };

  const fromRfid = (rf: Fact): Blend => {
    const code = rf.ev.location_context.trim();
    const label = !code ? "unknown zone" : (name(code) || `${code} (unknown location code)`);
    return {
      status: code ? `in-zone-${code}` : "unknown", label: `in ${label}`,
      location: code, source: "rfid", confidence: "medium",
    };
  };

  /**
   * Barcode and RFID into one answer (section 4, "Blend RFID observations").
   * Agreement corroborates (high); contradiction shows the newer event as
   * `disputed` and queues the pair. A barcode fact with no place (returned,
   * seen unpaired) takes its place from the reader.
   */
  const blend = (st: ItemState): Blend | null => {
    const { bc, rf, lost } = st;
    if (!rf) {
      if (lost && (!bc || lost.idx > bc.idx)) {
        return { status: "unknown", label: "not detected", location: "", source: "rfid", confidence: "medium" };
      }
      return bc ? fromBarcode(bc) : null;
    }
    if (!bc) return fromRfid(rf);
    const b = fromBarcode(bc);
    const r = fromRfid(rf);
    const cmd = bc.ev.command_context;
    const zone = r.location.toUpperCase();
    if (cmd === "place" && b.location.toUpperCase() === zone) {
      return { ...(bc.idx > rf.idx ? b : r), confidence: "high" };
    }
    const contradicts = cmd === "place" || cmd === "checkout"
      || (cmd === "missing" && bc.ev.location_context.toUpperCase() === zone);
    if (!contradicts) return { ...r, confidence: rf.idx > bc.idx ? "medium" : "low" };
    return {
      ...(bc.idx > rf.idx ? b : r),
      confidence: "disputed",
      dispute: {
        ids: [bc.ev.event_id, rf.ev.event_id],
        events: [bc.ev, rf.ev],
        detail: `barcode: ${b.label}; rfid: ${r.label}`,
      },
    };
  };

  const collided = new Map(registry.collisions.map((c) => [c.item_id, c.devices]));
  const rows: StatusRow[] = [];
  const conflicts: Conflict[] = [];
  const itemsSorted = [...registry.byItemId].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  for (const [itemId, item] of itemsSorted) {
    const row: StatusRow = {
      item_id: itemId,
      description: item.description,
      category: item.category,
      gtin: item.gtin,
      serial_number: item.serial_number,
      epc: item.epc,
      status: "unknown",
      status_label: "never seen",
      location: "",
      source: "",
      confidence: "",
      conflict: false,
      rfid_confidence: null,
      last_event_id: "",
      last_seen_utc: "",
      last_user: "",
    };
    const st = state.get(itemId);
    if (st?.last) {
      row.last_event_id = st.last.event_id;
      row.last_seen_utc = st.last.datetime_utc;
      row.last_user = st.last.user || st.last.reader_id;
      row.rfid_confidence = st.rf ? rfidConfidence(st.rf.ev.confidence) : null;
      const b = blend(st);
      if (b) {
        row.status = b.status;
        row.status_label = b.label;
        row.location = b.location;
        row.source = b.source;
        row.confidence = b.confidence;
      }
      if (st.pairs.length) {
        const ids: string[] = [];
        const events: EventRow[] = [];
        const sides: string[] = [];
        for (const pair of st.pairs) {
          for (const e of pair) {
            if (!ids.includes(e.event_id)) { ids.push(e.event_id); events.push(e); }
            const side = `${barcodeState(e)} (${e.device_id})`;
            if (!sides.includes(side)) sides.push(side);
          }
        }
        row.status = "conflict";
        row.conflict = true;
        row.location = "";
        row.confidence = "low";
        row.source = "barcode";
        row.status_label = "conflict: " + sides.join(" vs ");
        conflicts.push({
          kind: "conflict", item_id: itemId, description: item.description,
          event_ids: ids, events, detail: row.status_label,
        });
      } else if (b?.dispute) {
        conflicts.push({
          kind: "disputed", item_id: itemId, description: item.description,
          event_ids: b.dispute.ids, events: b.dispute.events, detail: b.dispute.detail,
        });
      }
    }

    // An item_id minted on two devices is two records wearing one name.
    const devices = collided.get(itemId);
    if (devices) {
      row.status = "conflict";
      row.conflict = true;
      row.location = "";
      row.confidence = "low";
      row.status_label = `conflict: item id created independently on ${devices.join(" and ")}`;
      conflicts.push({
        kind: "id-collision", item_id: itemId, description: item.description,
        event_ids: [], events: [],
        detail: `created independently on ${devices.join(" and ")}`,
      });
    }

    if (item.action === "retire") {
      row.status = "unknown";
      row.status_label = "RETIRED";
      row.location = "";
      row.conflict = false;
    }
    rows.push(row);
  }

  // A serial or EPC on two live items: neither gets the scan (registry), and
  // an admin decides which item really carries it.
  for (const clash of registry.clashes) {
    conflicts.push({
      kind: "identifier-clash", item_id: clash.itemIds[0],
      description: registry.byItemId.get(clash.itemIds[0])?.description ?? "",
      event_ids: [], events: [],
      detail: `${clash.field === "epc" ? "EPC" : "serial"} ${clash.identifier} is carried by ${clash.itemIds.join(" and ")}; scans of it name neither until one is relabelled`,
    });
  }

  return {
    rows,
    conflicts,
    unknownScans,
    malformed,
    futureDated,
    warnings: corrections.warnings,
    stats: {
      eventsConsidered: considered,
      voided: corrections.voided.size,
      amended,
      algorithmVersion: STATUS_ALGORITHM_VERSION,
      nonContractEventTypes: [...nonContractTypes].sort(),
    },
  };
}

/** Columns of the informational `status_*.csv` snapshot (manual section 3 rule 4). */
export const STATUS_SNAPSHOT_COLUMNS = [
  "item_id", "description", "status", "confidence", "last_event_id",
  "last_seen_utc", "last_user", "status_label", "location", "source",
] as const;

/** Status rows as string records for the snapshot CSV. */
export function statusSnapshotRows(rows: readonly StatusRow[]): Record<string, string>[] {
  return rows.map((r) => Object.fromEntries(
    STATUS_SNAPSHOT_COLUMNS.map((c) => [c, String(r[c] ?? "")]),
  ));
}
