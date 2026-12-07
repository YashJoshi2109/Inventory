/**
 * The item master's write side: ids in the cloud's ITM-<install>-<n> shape,
 * draft validation, relabel, and the cycle count's missing verdict as status
 * reads it.
 */
import { describe, expect, it } from "vitest";
import {
  describeEpc, checkItemDraft, formatItemId, itemCommandFields, itemMinter, knownCategories, liveHoldersOf,
  nextItemId, parseItemId, planRelabel, LAB_CATEGORIES,
} from "../items.ts";
import { missingFields, summarizeCount } from "../cycleCount.ts";
import { buildRegistry } from "../registry.ts";
import { computeStatus } from "../status.ts";
import { blankEventRow, blankItemRow, type ItemRow } from "../schema.ts";

const item = (p: Partial<ItemRow>): ItemRow => blankItemRow({ action: "add", datetime_utc: "2026-12-01T00:00:00Z", user: "yash", ...p });

describe("item ids", () => {
  it("match the cloud's migration 014 / baseline format_item_id string for string", () => {
    expect(itemMinter("INV-FA7535")).toBe("FA7535");
    expect(itemMinter("inv01")).toBe("INV01");
    expect(formatItemId("INV-FA7535", 1)).toBe("ITM-FA7535-0001");
    expect(formatItemId("INV01", 12345)).toBe("ITM-INV01-12345");
    expect(() => formatItemId("INV01", 0)).toThrow();
    expect(() => itemMinter(" ")).toThrow();
  });

  it("parse both the new and the legacy shapes", () => {
    expect(parseItemId("ITM-FA7535-0042")).toEqual({ minter: "FA7535", n: 42 });
    expect(parseItemId("ITM-0042")).toEqual({ minter: "", n: 42 });
    expect(parseItemId("ITM--0042")).toBeNull();
    expect(parseItemId("SKU-0042")).toBeNull();
  });

  it("count per install, so two installs never mint the same id", () => {
    const items = [
      item({ event_id: "INV-AAA-I-000001", item_id: "ITM-AAA-0007" }),
      item({ event_id: "INV-BBB-I-000001", item_id: "ITM-BBB-0099" }),
      item({ event_id: "INV-AAA-I-000002", item_id: "ITM-0500" }),
    ];
    expect(nextItemId(items, "INV-AAA")).toBe("ITM-AAA-0008");
    expect(nextItemId(items, "INV-BBB")).toBe("ITM-BBB-0100");
    expect(nextItemId(items, "INV-CCC")).toBe("ITM-CCC-0001");
  });
});

describe("drafts", () => {
  const registry = buildRegistry([
    item({ event_id: "D-I-000001", item_id: "ITM-D-0001", description: "Multimeter", serial_number: "T-0001", epc: "E28011700000020F1AD9C0A1" }),
    item({ event_id: "D-I-000002", item_id: "ITM-D-0002", description: "Old scope", serial_number: "T-0002", action: "retire" }),
  ]);

  it("normalizes a GTIN to 14 digits and refuses a bad check digit", () => {
    const ok = checkItemDraft({ description: " Cell ", gtin: "012345678905" }, registry);
    expect(ok).toEqual({ ok: true, value: { description: "Cell", category: "", gtin: "00012345678905", serial_number: "", epc: "" } });
    const bad = checkItemDraft({ description: "Cell", gtin: "012345678906" }, registry);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors[0]).toMatchObject({ field: "gtin" });
  });

  it("requires a description and a well-formed EPC", () => {
    const r = checkItemDraft({ description: "", epc: "XYZ" }, registry);
    expect(r.ok ? [] : r.errors.map((e) => e.field)).toEqual(["description", "epc"]);
  });

  it("refuses an identifier another item holds, but not its own", () => {
    const dup = checkItemDraft({ description: "x", serial_number: "t-0001" }, registry);
    expect(dup.ok ? "" : dup.errors[0].message).toMatch(/already identifies ITM-D-0001/);
    expect(checkItemDraft({ description: "x", serial_number: "T-0001" }, registry, "ITM-D-0001").ok).toBe(true);
  });

  it("refuses a retired item's identifier: reusing it would hand over that item's history", () => {
    const reuse = checkItemDraft({ description: "x", serial_number: "T-0002" }, registry);
    expect(reuse.ok ? "" : reuse.errors[0].message).toMatch(/ITM-D-0002 .*retired/);
  });

  it("previews what an EPC decodes to", () => {
    expect(describeEpc("3074257BF7194E4000001A85")).toMatch(/^SGTIN-96: GTIN/);
    expect(describeEpc("E28011700000020F1AD9C0A1")).toMatch(/neither SGTIN-96 nor GIAI-96/);
    expect(describeEpc("12")).toMatch(/not an EPC/);
  });

  it("offers the catalog sheet's categories, then the master's own", () => {
    const cats = knownCategories([item({ category: "Batteries" }), item({ category: "tools" })]);
    expect(cats.slice(0, LAB_CATEGORIES.length)).toEqual([...LAB_CATEGORIES]);
    expect(cats.slice(LAB_CATEGORIES.length)).toEqual(["Batteries"]);
  });

  it("writes the lifecycle audit row as a contract command event", () => {
    expect(itemCommandFields("retire", "ITM-D-0001", "admin", "broken beyond repair")).toEqual({
      event_type: "command", value: "ITM-D-0001", user: "admin", command_context: "retire",
      notes: "item_id=ITM-D-0001; broken beyond repair",
    });
  });
});

describe("relabel", () => {
  const registry = buildRegistry([
    item({ event_id: "D-I-000001", item_id: "ITM-D-0001", description: "Multimeter", serial_number: "T-0042" }),
    item({ event_id: "D-I-000002", item_id: "ITM-D-0002", description: "Scope", serial_number: "T-0043", epc: "E28011700000020F1AD9C0A2" }),
  ]);

  it("adds the new EPC and keeps the temporary label as the serial", () => {
    const plan = planRelabel(registry, "t-0042", "e28011700000020f1ad9c0a1");
    expect(plan).toMatchObject({ field: "epc", value: "E28011700000020F1AD9C0A1", from: "T-0042" });
    expect(plan.draft).toMatchObject({ serial_number: "T-0042", epc: "E28011700000020F1AD9C0A1", description: "Multimeter" });
  });

  it("takes a GTIN, normalized", () => {
    expect(planRelabel(registry, "T-0042", "012345678905")).toMatchObject({ field: "gtin", value: "00012345678905" });
  });

  it("refuses an unknown first scan, a second temporary label, a bad code and a taken EPC", () => {
    expect(() => planRelabel(registry, "T-9999", "012345678905")).toThrow(/identifies no item/);
    expect(() => planRelabel(registry, "T-0042", "T-0050")).toThrow(/another temporary label/);
    expect(() => planRelabel(registry, "T-0042", "012345678906")).toThrow(/not an EPC or a GTIN/);
    expect(() => planRelabel(registry, "T-0042", "E28011700000020F1AD9C0A2")).toThrow(/already identifies ITM-D-0002/);
  });
});

describe("relabel keeps history attached (review finding 2)", () => {
  const OLD_EPC = "E28011700000020F1AD9C0A1";
  const NEW_EPC = "E28011700000020F1AD9C0B9";
  const rows = [
    item({ event_id: "D-I-000001", item_id: "ITM-D-0001", description: "Scope", epc: OLD_EPC, gtin: "00614141123452", datetime_utc: "2026-12-01T00:00:00Z" }),
    item({ event_id: "D-I-000002", item_id: "ITM-D-0001", action: "revise", description: "Scope", epc: NEW_EPC, gtin: "00012345678905", datetime_utc: "2026-12-02T00:00:00Z" }),
  ];
  const registry = buildRegistry(rows);

  it("an EPC replaced by another still resolves to the item, and cannot be given to a new one", () => {
    expect(registry.resolve(OLD_EPC)?.item_id).toBe("ITM-D-0001");
    expect(registry.resolve(NEW_EPC)?.item_id).toBe("ITM-D-0001");
    const taken = checkItemDraft({ description: "Other", epc: OLD_EPC }, registry);
    expect(taken.ok ? "" : taken.errors[0].message).toMatch(/already identifies ITM-D-0001/);
    expect(() => planRelabel(buildRegistry([...rows, item({ event_id: "D-I-000003", item_id: "ITM-D-0002", description: "Other", serial_number: "T-0009" })]), "T-0009", OLD_EPC))
      .toThrow(/already identifies ITM-D-0001/);
  });

  it("a GTIN replaced by another still resolves, so old barcode scans stay in the item's history", () => {
    expect(registry.resolve("00614141123452")?.item_id).toBe("ITM-D-0001");
    expect(registry.resolve("614141123452")?.item_id).toBe("ITM-D-0001");
    const ev = (seq: number, value: string, t: string) => blankEventRow({
      event_id: `D-${String(seq).padStart(6, "0")}`, device_id: "D", seq: String(seq), user: "m", datetime_utc: t,
      event_type: "epc", value, location_context: "LOC-BACK-A1", command_context: "place",
    });
    const status = computeStatus({
      items: rows, events: [ev(1, OLD_EPC, "2026-12-01T10:00:00Z")], config: { ambiguitySeconds: 10, locations: {} },
    });
    expect(status.unknownScans).toEqual([]);
    expect(status.rows[0].status).toBe("on-shelf-LOC-BACK-A1");
  });
});

describe("cycle count", () => {
  const items = [
    item({ event_id: "D-I-000001", item_id: "ITM-D-0001", description: "A", serial_number: "T-0001" }),
    item({ event_id: "D-I-000002", item_id: "ITM-D-0002", description: "B", serial_number: "T-0002" }),
    item({ event_id: "D-I-000003", item_id: "ITM-D-0003", description: "C", serial_number: "T-0003" }),
  ];
  const ev = (seq: number, p: Record<string, string>) => blankEventRow({
    event_id: `D-${String(seq).padStart(6, "0")}`, device_id: "D", seq: String(seq), user: "maria",
    datetime_utc: `2026-12-01T10:00:${String(seq).padStart(2, "0")}Z`, ...p,
  });
  const placed = [
    ev(1, { event_type: "gtin", value: "T-0001", location_context: "LOC-BACK-A1", command_context: "place" }),
    ev(2, { event_type: "gtin", value: "T-0002", location_context: "LOC-BACK-A1", command_context: "place" }),
    ev(3, { event_type: "gtin", value: "T-0003", location_context: "LOC-BACK-B2", command_context: "place" }),
  ];
  const config = { ambiguitySeconds: 10, locations: { "LOC-BACK-A1": "Back shelves A-1", "LOC-BACK-B2": "Back shelves B-2" } };

  it("marks expected-but-unscanned items missing, and status says so without a new vocabulary", () => {
    const before = computeStatus({ items, events: placed, config }).rows;
    const placedBefore = new Set(before.filter((r) => r.location === "LOC-BACK-A1").map((r) => r.item_id));
    const counting = [...placed,
      ev(10, { event_type: "gtin", value: "T-0001", location_context: "LOC-BACK-A1", command_context: "count" }),
      ev(11, { event_type: "gtin", value: "T-0003", location_context: "LOC-BACK-A1", command_context: "count" }),
    ];
    const rows = computeStatus({ items, events: counting, config }).rows;
    const summary = summarizeCount({
      place: "loc-back-a1", rows, seenItemIds: new Set(["ITM-D-0001", "ITM-D-0003"]), placedBefore, unknownValues: ["X", "X"],
    });
    expect(summary.found.map((r) => r.item_id)).toEqual(["ITM-D-0001", "ITM-D-0003"]);
    expect(summary.missing.map((r) => r.item_id)).toEqual(["ITM-D-0002"]);
    expect(summary.surprises.map((r) => r.item_id)).toEqual(["ITM-D-0003"]);
    expect(summary.unknown).toEqual(["X"]);

    const missing = missingFields(summary, "maria", "2026-12-01T10:00:09Z");
    expect(missing).toEqual([{
      event_type: "command", value: "ITM-D-0002", user: "maria", location_context: "LOC-BACK-A1",
      command_context: "missing", notes: "not scanned in the cycle count started 2026-12-01T10:00:09Z",
    }]);
    const after = computeStatus({ items, events: [...counting, ev(12, missing[0])], config });
    const b = after.rows.find((r) => r.item_id === "ITM-D-0002")!;
    expect(b).toMatchObject({ status: "unknown", status_label: "missing from Back shelves A-1 (cycle count)", source: "count", location: "" });
    expect(after.stats.nonContractEventTypes).toEqual([]);
    expect(after.unknownScans).toEqual([]);
  });

  it("a void of the missing row puts the item back where it was", () => {
    const miss = ev(12, { event_type: "command", value: "ITM-D-0002", location_context: "LOC-BACK-A1", command_context: "missing" });
    const fix = ev(13, { event_type: "correction", value: miss.event_id, command_context: "void", user: "admin" });
    const row = computeStatus({ items, events: [...placed, miss, fix], config }).rows.find((r) => r.item_id === "ITM-D-0002")!;
    expect(row.status).toBe("on-shelf-LOC-BACK-A1");
  });
});

describe("shared identifiers and future-dated rows (second review, findings 4 and 5)", () => {
  const EPC = "E28011700000020F1AD9C0C3";
  // Two laptops registered the same tag offline: legacy data the master must live with.
  const rows = [
    item({ event_id: "INV-A-I-000001", item_id: "ITM-A-0001", description: "Scope", epc: EPC }),
    item({ event_id: "INV-B-I-000001", item_id: "ITM-B-0001", description: "Probe", epc: EPC, datetime_utc: "2026-12-01T00:00:05Z" }),
  ];

  it("a serial or EPC on two live items names neither, and is reported as a clash", () => {
    const registry = buildRegistry(rows);
    expect(registry.clashes).toEqual([{ identifier: EPC, field: "epc", itemIds: ["ITM-A-0001", "ITM-B-0001"] }]);
    expect(registry.resolve(EPC)).toBeNull();
    const status = computeStatus({ items: rows, events: [], config: { ambiguitySeconds: 10, locations: {} } });
    expect(status.conflicts.map((c) => [c.kind, c.item_id])).toEqual([["identifier-clash", "ITM-A-0001"]]);
  });

  it("a revision of one of them is judged only on what it changes", () => {
    const registry = buildRegistry(rows);
    expect(checkItemDraft({ description: "Scope, 4 ch", epc: EPC }, registry, "ITM-A-0001", rows[0]).ok).toBe(true);
    const moved = checkItemDraft({ description: "Scope", serial_number: "T-0001", epc: "E28011700000020F1AD9C0D4" }, registry, "ITM-A-0001", rows[0]);
    expect(moved.ok).toBe(true);
    const other = item({ event_id: "INV-A-I-000002", item_id: "ITM-A-0002", description: "Other" });
    const onto = checkItemDraft({ description: "Other", epc: EPC }, buildRegistry([...rows, other]), "ITM-A-0002", other);
    expect(onto.ok).toBe(false);
  });

  it("restoring is blocked while another live item carries the retired item's identifier", () => {
    const retired = [
      item({ event_id: "INV-A-I-000001", item_id: "ITM-A-0001", description: "Scope", epc: EPC }),
      item({ event_id: "INV-A-I-000002", item_id: "ITM-A-0001", action: "retire", description: "Scope", epc: EPC, datetime_utc: "2026-12-02T00:00:00Z" }),
      item({ event_id: "INV-B-I-000001", item_id: "ITM-B-0001", description: "Probe", epc: EPC }),
    ];
    const registry = buildRegistry(retired);
    expect(liveHoldersOf(registry, registry.byItemId.get("ITM-A-0001")!).map((h) => h.owner.item_id)).toEqual(["ITM-B-0001"]);
  });

  it("status sets aside a row dated after now, so a fast clock pins nothing", () => {
    const one = [item({ event_id: "INV-A-I-000001", item_id: "ITM-A-0001", description: "Scope", epc: EPC })];
    const ev = (seq: number, t: string, p: Record<string, string>) => blankEventRow({
      event_id: `INV-A-${String(seq).padStart(6, "0")}`, device_id: "INV-A", seq: String(seq), datetime_utc: t, value: EPC, ...p,
    });
    const events = [
      ev(1, "2026-12-06T09:00:00Z", { event_type: "epc", user: "m", location_context: "LOC-BACK-A1", command_context: "place" }),
      ev(2, "2027-12-06T09:00:00Z", { event_type: "observation", location_context: "LOC-ZONE-C", reader_id: "h", antenna_id: "1", notes: "appeared" }),
    ];
    const config = { ambiguitySeconds: 10, locations: {}, nowMs: Date.UTC(2026, 11, 6, 10, 0, 0) };
    const result = computeStatus({ items: one, events, config });
    expect(result.rows[0].status).toBe("on-shelf-LOC-BACK-A1");
    expect(result.futureDated.map((e) => e.event_id)).toEqual(["INV-A-000002"]);
    // Without a clock (the golden scenarios), nothing is set aside.
    expect(computeStatus({ items: one, events, config: { ambiguitySeconds: 10, locations: {} } }).futureDated).toEqual([]);
  });
});
