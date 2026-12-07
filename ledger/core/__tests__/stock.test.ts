/**
 * Quantities per shelf (core/stock.ts): the latest stock row of an item is its
 * balance, and no stock row ever changes a status.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { blankEventRow, blankItemRow } from "../schema.ts";
import { computeStatus } from "../status.ts";
import { computeStock, describeBalance, isStockRow, parseStockNotes } from "../stock.ts";
import { selectCloudPull, type CloudRow } from "../cloudSync.ts";

const item = blankItemRow({
  event_id: "INV-C10UD0-I-000001", item_id: "ITM-C10UD0-0001", action: "add",
  description: "Walkie talkie", serial_number: "E280111222233344440031", datetime_utc: "2026-12-01T00:00:00Z",
});

const CLOUD = { trustedDevices: ["INV-C10UD0"] };

let seq = 0;
function stockRow(at: string, notes: string, device = "INV-C10UD0") {
  seq += 1;
  return blankEventRow({
    event_id: `${device}-${String(seq).padStart(6, "0")}`, device_id: device, seq: String(seq), user: "cloud-app",
    datetime_utc: at, event_type: "command", value: "ITM-C10UD0-0001", command_context: "stock", notes,
  });
}

function place(at: string, loc: string) {
  seq += 1;
  return blankEventRow({
    event_id: `PHONE1-${String(seq).padStart(6, "0")}`, device_id: "PHONE1", seq: String(seq), user: "maria",
    datetime_utc: at, event_type: "gtin", value: "E280111222233344440031", location_context: loc,
    command_context: "place",
  });
}

describe("the stock grammar", () => {
  it("reads the publisher's notes, shelves sorted, decimals kept as written", () => {
    expect(parseStockNotes("on_hand=LOC-B1:2.5|LOC-A1:3; total=5.5; unit=pcs")).toEqual({
      onHand: [{ location: "LOC-A1", quantity: "3" }, { location: "LOC-B1", quantity: "2.5" }],
      total: "5.5", unit: "pcs",
    });
    expect(parseStockNotes("on_hand=; total=0; unit=pcs")?.onHand).toEqual([]);
  });

  it("refuses notes that do not follow it, rather than guessing", () => {
    expect(parseStockNotes("qty=3")).toBeNull();
    expect(parseStockNotes("on_hand=LOC-A1")).toBeNull();
    expect(parseStockNotes("on_hand=LOC-A1:three")).toBeNull();
  });

  it("is a command row, which the status algorithm never reads as a claim", () => {
    expect(isStockRow(stockRow("2026-12-01T00:00:00Z", "on_hand="))).toBe(true);
    expect(isStockRow(place("2026-12-01T00:00:00Z", "LOC-A1"))).toBe(false);
  });
});

describe("computeStock", () => {
  it("takes the latest balance in the contract's order, whatever order rows arrive in", () => {
    const old = stockRow("2026-12-01T10:00:00Z", "on_hand=LOC-F1:3; total=3; unit=pcs");
    const now = stockRow("2026-12-01T10:05:00Z", "on_hand=LOC-A1:1|LOC-F1:2; total=3; unit=pcs");
    const { byItem, malformed } = computeStock([item], [now, old], CLOUD);
    expect(malformed).toEqual([]);
    const b = byItem.get("ITM-C10UD0-0001");
    expect(b?.onHand).toEqual([{ location: "LOC-A1", quantity: "1" }, { location: "LOC-F1", quantity: "2" }]);
    expect(b?.event_id).toBe(now.event_id);
    expect(describeBalance(b!, (c) => c.replace("LOC-", "Shelf "))).toBe("1 on Shelf A1, 2 on Shelf F1");
  });

  it("ignores a voided stock row and surfaces an unreadable one", () => {
    const good = stockRow("2026-12-01T10:00:00Z", "on_hand=LOC-F1:3; total=3; unit=pcs");
    const voidedRow = stockRow("2026-12-01T10:05:00Z", "on_hand=LOC-Z9:99; total=99; unit=pcs");
    const bad = stockRow("2026-12-01T10:06:00Z", "on_hand=nonsense");
    const voidIt = blankEventRow({
      event_id: "INV-C10UD0-000999", device_id: "INV-C10UD0", seq: "999", user: "admin",
      datetime_utc: "2026-12-01T11:00:00Z", event_type: "correction", value: voidedRow.event_id,
      command_context: "void",
    });
    const { byItem, malformed } = computeStock([item], [good, voidedRow, bad, voidIt], CLOUD);
    expect(byItem.get("ITM-C10UD0-0001")?.event_id).toBe(good.event_id);
    expect(malformed.map((r) => r.event_id)).toEqual([bad.event_id]);
  });

  it("believes the cloud's stock rows only: a phone cannot pin a balance, even dated in the future", () => {
    const real = stockRow("2026-12-01T10:00:00Z", "on_hand=LOC-F1:3; total=3; unit=pcs");
    const forged = stockRow("2099-01-01T00:00:00Z", "on_hand=LOC-Z9:99; total=99; unit=pcs", "PHONE1");
    const { byItem, ignored } = computeStock([item], [real, forged], CLOUD);
    expect(byItem.get("ITM-C10UD0-0001")?.event_id).toBe(real.event_id);
    expect(ignored.map((r) => r.event_id)).toEqual([forged.event_id]);
    // With no cloud known yet, no count is believed at all.
    expect(computeStock([item], [real], { trustedDevices: [] }).byItem.size).toBe(0);
  });

  it("has no balance for an item with no stock row: unknown, not zero", () => {
    expect(computeStock([item], [place("2026-12-01T10:00:00Z", "LOC-A1")], CLOUD).byItem.size).toBe(0);
  });

  it("never changes a status: the same rows with and without stock rows derive the same status", () => {
    const history = [place("2026-12-01T10:00:00Z", "LOC-A1")];
    const stock = [stockRow("2026-12-01T10:00:01Z", "on_hand=LOC-A1:1|LOC-B1:4; total=5; unit=pcs")];
    const config = { ambiguitySeconds: 10, locations: {} };
    const without = computeStatus({ items: [item], events: history, config });
    const withStock = computeStatus({ items: [item], events: [...history, ...stock], config });
    expect(withStock.rows).toEqual(without.rows);
    expect(withStock.conflicts).toEqual([]);
    expect(withStock.unknownScans).toEqual([]);
  });

  it("reads the balances the cloud publishes for the fixture lab", () => {
    const golden = JSON.parse(readFileSync(new URL("../../fixtures/cloud/relay_rows.json", import.meta.url), "utf8")) as {
      rows: Omit<CloudRow, "cursor">[];
    };
    const { items, events } = selectCloudPull("INVPHONE01", golden.rows.map((r, i) => ({ ...r, cursor: i + 1 })));
    const { byItem, malformed } = computeStock(items, events, CLOUD);
    expect(malformed).toEqual([]);
    expect(byItem.size).toBe(9);
    const by = (desc: string) => {
      const id = items.find((i) => i.description === desc)?.item_id ?? "";
      return byItem.get(id)?.onHand;
    };
    expect(by("Infrared body thermometer")).toEqual([
      { location: "LOC-B1", quantity: "7" }, { location: "LOC-C1", quantity: "3" }]);
    expect(by("Walkie talkie")).toEqual([{ location: "LOC-F1", quantity: "3" }]);
    expect(by("Field black box")).toEqual([]);
    expect(by("Oscilloscope probe kit")).toEqual([{ location: "LOC-D2", quantity: "3" }]);
  });
});
