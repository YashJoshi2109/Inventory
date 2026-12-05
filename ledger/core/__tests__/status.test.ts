/**
 * The status algorithm (TEAM_INSTRUCTIONS_INVENTORY.md sections 3 and 4).
 *
 * The first half ports the Python reference's own cases
 * (raid-ledger-baseline tests/test_status_algorithm.py) one for one, so a
 * behaviour the reference pins is pinned here too. The second half covers what
 * is ours alone: quarantine, id collisions, non-contract event types.
 */
import { describe, it, expect } from "vitest";
import { computeStatus, opposed, rfidConfidence, type StatusConfig } from "../status.ts";
import { normalizeEventRow, normalizeItemRow } from "../normalize.ts";
import type { EventRow, ItemRow } from "../schema.ts";

const GTIN = "80614141123458";                 // GS1 EPC TDS worked example
const TDS_EPC = "3074257BF7194E4000001A85";    // sgtin-96:3.0614141.812345.6789
const LOCS: StatusConfig["locations"] = { "LOC-A": "Shelf A", "LOC-B": "Shelf B", "LOC-ZONE-B": "Conveyor" };

function item(o: Partial<Record<string, string>> = {}): ItemRow {
  const iid = o.item_id ?? "ITM-1";
  return normalizeItemRow({
    event_id: `INV01-I-${iid}`, item_id: iid, action: "add", description: "Widget",
    gtin: GTIN, datetime_utc: "2026-01-01T00:00:00Z", ...o,
  });
}

function ev(dev: string, seq: number, ts: string, o: Partial<Record<string, string>> = {}): EventRow {
  return normalizeEventRow({
    event_id: `${dev}-${String(seq).padStart(6, "0")}`, device_id: dev, seq: String(seq),
    user: "maria", datetime_utc: `2026-07-05T${ts}Z`, event_type: "gtin", value: GTIN, ...o,
  });
}

function obs(dev: string, seq: number, ts: string, loc: string, o: Partial<Record<string, string>> = {}): EventRow {
  return ev(dev, seq, ts, {
    event_type: "observation", location_context: loc, user: "", confidence: "0.90",
    notes: "appeared", reader_id: "rdr-1", ...o,
  });
}

function run(events: EventRow[], items: ItemRow[] = [item()], cfg: Partial<StatusConfig> = {}) {
  return computeStatus({ items, events, config: { ambiguitySeconds: 10, locations: LOCS, ...cfg } });
}
const one = (events: EventRow[], items?: ItemRow[], cfg?: Partial<StatusConfig>) => {
  const out = run(events, items, cfg);
  return { row: out.rows[0], out };
};

describe("order and corrections", () => {
  it("orders by (datetime, device, seq) numerically, whatever the input order", () => {
    const events = [
      ev("INV01", 9, "10:00:00", { location_context: "LOC-A", command_context: "place" }),
      ev("INV01", 10, "10:00:00", { location_context: "LOC-B", command_context: "place" }),
      ev("INV02", 1, "09:50:00", { location_context: "LOC-A", command_context: "place" }),
    ];
    const want = one(events).row;
    expect(want.status).toBe("on-shelf-LOC-B");
    expect(one([...events].reverse()).row).toEqual(want);
    expect(one([events[1], events[2], events[0]]).row).toEqual(want);
  });

  it("amend replaces the context", () => {
    const { row } = one([
      ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" }),
      ev("INV01", 2, "11:00:00", { event_type: "correction", value: "INV01-000001",
        location_context: "LOC-B", command_context: "amend", user: "admin" }),
    ]);
    expect([row.status, row.status_label]).toEqual(["on-shelf-LOC-B", "on Shelf B"]);
  });

  it("an amend with no location takes a placement back to a sighting", () => {
    const { row } = one([
      ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" }),
      ev("INV01", 2, "11:00:00", { event_type: "correction", value: "INV01-000001",
        command_context: "amend", user: "admin" }),
    ]);
    expect([row.status, row.status_label, row.confidence])
      .toEqual(["unknown", "seen (location unknown)", "low"]);
  });

  it("applies corrections last even when written first", () => {
    const { row } = one([
      ev("ADM", 1, "09:00:00", { event_type: "correction", value: "INV01-000001",
        command_context: "void", user: "admin" }),
      ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" }),
    ]);
    expect(row.status).toBe("unknown");
  });

  it("voiding a void restores the event", () => {
    const events = [
      ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" }),
      ev("INV01", 2, "10:05:00", { event_type: "correction", value: "INV01-000001",
        command_context: "void", user: "admin" }),
      ev("INV01", 3, "10:06:00", { event_type: "correction", value: "INV01-000002",
        command_context: "void", user: "admin" }),
    ];
    expect(one(events).row.status).toBe("on-shelf-LOC-A");
    expect(one(events.slice(0, 2)).row.status).toBe("unknown");   // positive control
  });

  it("voiding an amend restores the original context", () => {
    const { row } = one([
      ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" }),
      ev("INV01", 2, "11:00:00", { event_type: "correction", value: "INV01-000001",
        location_context: "LOC-B", command_context: "amend", user: "admin" }),
      ev("INV01", 3, "12:00:00", { event_type: "correction", value: "INV01-000002",
        command_context: "void", user: "admin" }),
    ]);
    expect(row.status).toBe("on-shelf-LOC-A");
  });
});

describe("ambiguity window", () => {
  const PLACE = ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" });

  it("a place and a take on two stations is a conflict, not a winner", () => {
    const take = ev("INV02", 1, "10:00:03", { command_context: "checkout", user: "derek" });
    const { row, out } = one([PLACE, take]);
    expect(row.status).toBe("conflict");
    expect(row.conflict).toBe(true);
    expect(row.status_label).toContain("Shelf A");
    expect(row.status_label).toContain("derek");
    expect(out.conflicts.map(({ events, ...q }) => q)).toEqual([{
      kind: "conflict", item_id: "ITM-1", description: "Widget",
      event_ids: ["INV01-000001", "INV02-000001"], detail: row.status_label,
    }]);
  });

  it("two stations agreeing is not a conflict", () => {
    const same = ev("INV02", 1, "10:00:03", { location_context: "LOC-A", command_context: "place", user: "derek" });
    const { row, out } = one([PLACE, same]);
    expect([row.status, out.conflicts]).toEqual(["on-shelf-LOC-A", []]);
  });

  it("different shelves inside the window conflict", () => {
    const other = ev("INV02", 1, "10:00:03", { location_context: "LOC-B", command_context: "place" });
    expect(one([PLACE, other]).row.status).toBe("conflict");
  });

  it("the window is configurable and bounded", () => {
    const take = ev("INV02", 1, "10:00:11", { command_context: "checkout", user: "derek" });
    expect(one([PLACE, take]).row.status).toBe("checked-out-by-derek");
    expect(one([PLACE, take], undefined, { ambiguitySeconds: 30 }).row.status).toBe("conflict");
  });

  it("one station is never in conflict with itself", () => {
    const take = ev("INV01", 2, "10:00:03", { command_context: "checkout", user: "maria" });
    expect(one([PLACE, take]).row.status).toBe("checked-out-by-maria");
  });

  it("a later unambiguous scan settles it", () => {
    const take = ev("INV02", 1, "10:00:03", { command_context: "checkout", user: "derek" });
    const later = ev("INV01", 2, "10:30:00", { location_context: "LOC-B", command_context: "place" });
    const { row, out } = one([PLACE, take, later]);
    expect([row.status, row.conflict, out.conflicts]).toEqual(["on-shelf-LOC-B", false, []]);
  });

  it("voiding one side resolves it", () => {
    const take = ev("INV02", 1, "10:00:03", { command_context: "checkout", user: "derek" });
    const voidRow = ev("ADM", 1, "11:00:00", { event_type: "correction", value: "INV02-000001", command_context: "void" });
    expect(one([PLACE, take, voidRow]).row.status).toBe("on-shelf-LOC-A");
  });

  it("only opposing outcomes oppose", () => {
    expect(opposed(["place", "LOC-A"], ["checkout", "x"])).toBe(true);
    expect(opposed(["place", "LOC-A"], ["place", "LOC-A"])).toBe(false);
    expect(opposed(["return", ""], ["place", "LOC-A"])).toBe(false);
    expect(opposed(["checkout", "a"], ["checkout", "b"])).toBe(true);
    expect(opposed(["checkout", "a"], ["checkout", "a"])).toBe(false);
    expect(opposed(["checkout", "a"], ["missing", "LOC-A"])).toBe(false);
    expect(opposed(["place", "LOC-A"], ["missing", "LOC-A"])).toBe(true);
    expect(opposed(["place", "LOC-A"], ["missing", "LOC-B"])).toBe(false);
  });
});

describe("RFID blend", () => {
  const PLACE_B = ev("INV01", 1, "10:00:00", { location_context: "LOC-ZONE-B", command_context: "place" });
  const PLACE_A = ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" });

  it("agreement corroborates", () => {
    const { row, out } = one([PLACE_B, obs("RDR01", 1, "10:01:00", "LOC-ZONE-B")]);
    expect([row.confidence, out.conflicts]).toEqual(["high", []]);
    expect(row.rfid_confidence).toBeCloseTo(0.9);
  });

  it("a newer observation elsewhere wins but is disputed and queued", () => {
    const { row, out } = one([PLACE_A, obs("RDR01", 1, "10:01:00", "LOC-ZONE-B")]);
    expect([row.status, row.confidence]).toEqual(["in-zone-LOC-ZONE-B", "disputed"]);
    expect(out.conflicts.map((q) => [q.kind, q.event_ids]))
      .toEqual([["disputed", ["INV01-000001", "RDR01-000001"]]]);
  });

  it("a newer barcode placement wins but is disputed", () => {
    const { row, out } = one([obs("RDR01", 1, "09:00:00", "LOC-ZONE-B"), PLACE_A]);
    expect([row.status, row.confidence]).toEqual(["on-shelf-LOC-A", "disputed"]);
    expect(out.conflicts).toHaveLength(1);
  });

  it("a checkout the reader contradicts is disputed", () => {
    const take = ev("INV01", 2, "10:00:05", { command_context: "checkout", user: "derek" });
    const { row } = one([obs("RDR01", 1, "10:00:00", "LOC-ZONE-B"), take]);
    expect([row.status, row.confidence]).toEqual(["checked-out-by-derek", "disputed"]);
  });

  it("a lost tag makes no claim", () => {
    const { row, out } = one([
      obs("RDR01", 1, "09:00:00", "LOC-ZONE-B"),
      obs("RDR01", 2, "09:05:00", "", { notes: "lost" }),
      PLACE_A,
    ]);
    expect([row.status, row.confidence, out.conflicts]).toEqual(["on-shelf-LOC-A", "medium", []]);
  });

  it("only a confident observation is a claim", () => {
    const events = [PLACE_A, obs("RDR01", 1, "10:01:00", "LOC-ZONE-B", { confidence: "0.05" })];
    expect(one(events, undefined, { rfidMinConfidence: 0.5 }).row.status).toBe("on-shelf-LOC-A");
    expect(one(events, undefined, { rfidMinConfidence: 0.01 }).row.status).toBe("in-zone-LOC-ZONE-B");
  });

  it("a sub-threshold observation alone leaves the item never seen", () => {
    const { row } = one([obs("RDR01", 1, "10:01:00", "LOC-ZONE-B", { confidence: "0.05" })],
      undefined, { rfidMinConfidence: 0.5 });
    expect([row.status, row.status_label]).toEqual(["unknown", "never seen"]);
  });

  it("a returned item takes its place from the reader", () => {
    const { row, out } = one([obs("RDR01", 1, "09:00:00", "LOC-ZONE-B"),
      ev("INV01", 1, "10:00:00", { command_context: "return" })]);
    expect([row.status, out.conflicts]).toEqual(["in-zone-LOC-ZONE-B", []]);
  });

  it("an unknown zone code is shown verbatim and flagged", () => {
    const { row } = one([obs("RDR01", 1, "09:00:00", "LOC-NOWHERE")]);
    expect([row.status, row.status_label]).toEqual(["in-zone-LOC-NOWHERE", "in LOC-NOWHERE (unknown location code)"]);
  });

  it("reads 0..100 confidences as 0..1", () => {
    expect(rfidConfidence("87")).toBeCloseTo(0.87);
    expect(rfidConfidence("0.87")).toBeCloseTo(0.87);
    expect(rfidConfidence("")).toBeNull();
  });
});

describe("join", () => {
  it("an observation joins by GTIN and serial without a registered EPC", () => {
    const scanned = ev("INV01", 1, "10:00:00", { location_context: "LOC-ZONE-B", command_context: "place" });
    const seen = obs("RDR01", 1, "10:01:00", "LOC-ZONE-B", { value: TDS_EPC });
    const { row, out } = one([scanned, seen], [item({ serial_number: "6789" })]);
    expect([row.confidence, out.unknownScans]).toEqual(["high", []]);
  });
});

describe("pairing and confirmation", () => {
  it("an unpaired scan widens uncertainty and never guesses a place", () => {
    let { row } = one([ev("INV01", 1, "10:00:00")]);
    expect([row.status, row.status_label, row.confidence]).toEqual(["unknown", "seen (location unknown)", "low"]);
    ({ row } = one([
      ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" }),
      ev("INV01", 2, "11:00:00"),
    ]));
    expect([row.status, row.confidence, row.last_event_id]).toEqual(["on-shelf-LOC-A", "low", "INV01-000002"]);
  });

  it("unconfirmed is low until a confirmation names it", () => {
    const placed = ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place", notes: "unconfirmed" });
    expect(one([placed]).row.confidence).toBe("low");
    const confirm = ev("INV01", 2, "10:00:30", { event_type: "confirmation", value: "INV01-000001" });
    expect(one([placed, confirm]).row.confidence).toBe("medium");
  });

  it("a confirmation can supply the missing place", () => {
    const confirm = ev("INV01", 2, "10:00:30", { event_type: "confirmation", value: "INV01-000001", location_context: "LOC-B" });
    expect(one([ev("INV01", 1, "10:00:00"), confirm]).row.status).toBe("on-shelf-LOC-B");
  });

  it("a confirmation can say checking out or returned", () => {
    const out = ev("INV01", 2, "10:00:30", { event_type: "confirmation", value: "INV01-000001", command_context: "checkout" });
    expect(one([ev("INV01", 1, "10:00:00"), out]).row.status).toBe("checked-out-by-maria");
    const back = ev("INV01", 2, "10:00:30", { event_type: "confirmation", value: "INV01-000001", command_context: "return" });
    expect(one([ev("INV01", 1, "10:00:00"), back]).row.status_label).toBe("returned (unplaced)");
  });

  it("a confirmation never overrides a context the scan already had", () => {
    const placed = ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" });
    const confirm = ev("INV01", 2, "10:00:30", { event_type: "confirmation", value: "INV01-000001", location_context: "LOC-B" });
    expect(one([placed, confirm]).row.status).toBe("on-shelf-LOC-A");
  });

  it("a voided confirmation confirms nothing", () => {
    const confirm = ev("INV01", 2, "10:00:30", { event_type: "confirmation", value: "INV01-000001", location_context: "LOC-B" });
    const v = ev("INV01", 3, "10:01:00", { event_type: "correction", value: "INV01-000002", command_context: "void" });
    expect(one([ev("INV01", 1, "10:00:00"), confirm, v]).row.status).toBe("unknown");
  });
});

describe("output columns", () => {
  it("every required column is present", () => {
    const rows = run([ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" })],
      [item(), item({ item_id: "ITM-2", gtin: "00012345678905" })]).rows;
    for (const r of rows) {
      for (const k of ["item_id", "description", "status", "confidence", "last_event_id", "last_seen_utc", "last_user"]) {
        expect(r).toHaveProperty(k);
      }
    }
    expect(Object.fromEntries(rows.map((r) => [r.item_id, [r.status, r.last_seen_utc, r.last_user]])))
      .toEqual({ "ITM-1": ["on-shelf-LOC-A", "2026-07-05T10:00:00Z", "maria"], "ITM-2": ["unknown", "", ""] });
  });

  it("retired is never on a shelf", () => {
    const { row } = one([ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" })],
      [item({ action: "retire" })]);
    expect([row.status, row.status_label]).toEqual(["unknown", "RETIRED"]);
  });

  it("a cycle-count scan reads as present at the counted place", () => {
    const { row } = one([ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "count" })]);
    expect(row.status).toBe("on-shelf-LOC-A");
  });

  it("a missing row from a cycle count says so", () => {
    const { row } = one([
      ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" }),
      ev("INV01", 2, "11:00:00", { event_type: "count", location_context: "LOC-A", command_context: "missing" }),
    ]);
    expect([row.status, row.source, row.status_label]).toEqual(["unknown", "count", "missing from Shelf A (cycle count)"]);
  });
});

describe("ours alone", () => {
  it("does not silently drop rows carrying a non-contract event type", () => {
    const r = run([ev("INV01", 1, "10:00:00", { event_type: "serial", value: "99999999999999" })]);
    expect(r.unknownScans).toHaveLength(1);
    expect(r.stats.nonContractEventTypes).toEqual(["serial"]);
  });

  it("quarantines a row with an unreadable timestamp", () => {
    const r = run([
      ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" }),
      { ...ev("INV01", 2, "10:00:00", { location_context: "LOC-B", command_context: "place" }), datetime_utc: "zzz" },
    ]);
    expect(r.rows[0].status).toBe("on-shelf-LOC-A");
    expect(r.malformed.map((x) => x.event_id)).toEqual(["INV01-000002"]);
  });

  it("marks an item created independently on two devices as an id-collision conflict", () => {
    const r = run([], [
      item({ event_id: "INV01-I-000001", item_id: "ITM-0001" }),
      item({ event_id: "INV02-I-000001", item_id: "ITM-0001", description: "Charger", datetime_utc: "2026-01-02T00:00:00Z" }),
    ]);
    expect(r.conflicts.map((c) => c.kind)).toEqual(["id-collision"]);
    expect(r.rows[0].status).toBe("conflict");
  });

  it("is pure — repeated calls on identical input return identical output", () => {
    const events = [ev("INV01", 1, "10:00:00", { location_context: "LOC-A", command_context: "place" })];
    expect(run(events)).toEqual(run(events));
    expect(run(events).stats.algorithmVersion).toBe(2);
  });
});
