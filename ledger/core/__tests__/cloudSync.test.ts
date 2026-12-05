import { describe, it, expect } from "vitest";
import {
  batches, cloudPath, isOwnRow, planCloudPush, selectCloudPull, type CloudRow,
} from "../cloudSync.ts";
import {
  EVENT_COLUMNS, ITEM_COLUMNS, blankEventRow, blankItemRow, type EventRow, type ItemRow,
} from "../schema.ts";
import { parseCsv, toCsv } from "../csv.ts";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ev = (device: string, seq: number, extra: Record<string, string> = {}): EventRow =>
  blankEventRow({
    event_id: `${device}-${String(seq).padStart(6, "0")}`, device_id: device, seq: String(seq),
    datetime_utc: "2026-12-05T09:00:00Z", event_type: "gtin", value: "00614141123452", ...extra,
  });
const it_ = (device: string, seq: number): ItemRow =>
  blankItemRow({ event_id: `${device}-I-${String(seq).padStart(6, "0")}`, item_id: `ITM-${seq}`, action: "add" });
const row = (cursor: number, kind: "items" | "log", device: string, r: ItemRow | EventRow): CloudRow =>
  ({ cursor, kind, device_id: device, event_id: r.event_id, row: r as unknown as Record<string, string> });

describe("cloud relay planning (the sync folder's planner, on rows)", () => {
  it("names the relay's virtual files the way the folder names real ones", () => {
    expect(cloudPath("items", "INVA")).toBe("items/items_INVA.csv");
    expect(cloudPath("log", "RDR-01")).toBe("logs/log_RDR-01.csv");
  });

  it("recognises own rows exactly, never by prefix", () => {
    expect(isOwnRow("log", ev("INVA", 1), "INVA")).toBe(true);
    expect(isOwnRow("log", ev("INVA1", 1), "INVA")).toBe(false);
    expect(isOwnRow("log", { ...ev("INVA", 1), device_id: "INVB" }, "INVA")).toBe(false);
    expect(isOwnRow("items", it_("INVA", 1), "INVA")).toBe(true);
    expect(isOwnRow("items", it_("INVB", 1), "INVA")).toBe(false);
  });

  it("pushes only own rows, all of them when the relay has none", () => {
    const p = planCloudPush("INVA", {
      items: [it_("INVA", 1), it_("INVB", 1)],
      events: [ev("INVA", 2), ev("INVA", 1), ev("INVB", 1)],
    }, {});
    expect(p.items.map((r) => r.event_id)).toEqual(["INVA-I-000001"]);
    expect(p.events.map((r) => r.event_id)).toEqual(["INVA-000001", "INVA-000002"]);   // oldest first
    expect(p.plan.pushRefused).toEqual([]);
  });

  it("pushes only what is above the relay's last_seq", () => {
    const p = planCloudPush("INVA", { items: [], events: [1, 2, 3, 4].map((s) => ev("INVA", s)) },
      { INVA: { log: { rows: 2, last_seq: 2 } } });
    expect(p.events.map((r) => r.event_id)).toEqual(["INVA-000003", "INVA-000004"]);
  });

  it("resends the whole file when the relay has a hole below its last_seq", () => {
    const p = planCloudPush("INVA", { items: [], events: [1, 2, 3].map((s) => ev("INVA", s)) },
      { INVA: { log: { rows: 1, last_seq: 3 } } });
    expect(p.events).toHaveLength(3);
  });

  it("sends nothing when the relay is level", () => {
    const p = planCloudPush("INVA", { items: [it_("INVA", 1)], events: [ev("INVA", 1)] },
      { INVA: { items: { rows: 1, last_seq: 1 }, log: { rows: 1, last_seq: 1 } } });
    expect(p.items).toEqual([]);
    expect(p.events).toEqual([]);
  });

  it("refuses, and reports, a local copy shorter than the published one (no shrinking)", () => {
    const p = planCloudPush("INVA", { items: [], events: [ev("INVA", 1)] },
      { INVA: { log: { rows: 5, last_seq: 5 } } });
    expect(p.events).toEqual([]);
    expect(p.plan.pushRefused).toEqual([{ file: "logs/log_INVA.csv", reason: "1 rows here, 5 already published" }]);
  });

  it("pulls everyone else's rows, never its own, never a sandbox's", () => {
    const rows = [
      row(1, "log", "INVA", ev("INVA", 1)),
      row(2, "log", "INVB", ev("INVB", 1)),
      row(3, "items", "INVB", it_("INVB", 1)),
      row(4, "log", "SBX-INVC", ev("SBX-INVC", 1)),
    ];
    const s = selectCloudPull("INVA", rows);
    expect(s.events.map((r) => r.event_id)).toEqual(["INVB-000001"]);
    expect(s.items.map((r) => r.event_id)).toEqual(["INVB-I-000001"]);
    expect(s.skipped).toEqual([{ file: "logs/log_SBX-INVC.csv", reason: "a sandbox's file" }]);
    expect(selectCloudPull("INVA", rows, { acceptSandbox: true }).events).toHaveLength(2);
  });

  it("does not take a row whose device and event_id disagree", () => {
    const forged = row(1, "log", "INVB", { ...ev("INVC", 1), device_id: "INVB" });
    const s = selectCloudPull("INVA", [forged]);
    expect(s.events).toEqual([]);
    expect(s.malformed).toEqual(["INVC-000001"]);
  });

  it("a relay round trip does not change one byte of a §2 ledger file", () => {
    // Every golden ledger file: parsed, sent as the relay stores it (canonical
    // JSON, sorted keys -- json.dumps(sort_keys=True) in the backend), read
    // back, picked by the pull planner, and written out again with the
    // contract's column order. A desktop that mirrors cloud rows into CSV must
    // get the file it started from.
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "golden");
    let files = 0;
    for (const scenario of readdirSync(root)) {
      const dir = join(root, scenario);
      if (!statSync(dir).isDirectory()) continue;
      for (const name of readdirSync(dir).filter((n) => /^(items|log)_.+\.csv$/.test(n))) {
        const text = readFileSync(join(dir, name), "utf8");
        const kind = name.startsWith("items_") ? "items" : "log";
        const columns = kind === "items" ? ITEM_COLUMNS : EVENT_COLUMNS;
        if (toCsv(parseCsv(text), columns) !== text) continue;      // not in writer form; nothing to compare
        const device = name.slice(name.indexOf("_") + 1, -4);
        const relayed: CloudRow[] = parseCsv(text).map((r, i) => {
          const canonical = JSON.stringify(r, Object.keys(r).sort());
          return { cursor: i + 1, kind, device_id: device, event_id: r.event_id, row: JSON.parse(canonical) };
        });
        const got = selectCloudPull("SOMEONE-ELSE", relayed);
        expect(got.malformed, `${scenario}/${name}`).toEqual([]);
        const rows = kind === "items" ? got.items : got.events;
        expect(toCsv(rows, columns), `${scenario}/${name}`).toBe(text);
        files++;
      }
    }
    expect(files).toBeGreaterThan(10);
  });

  it("batches in order", () => {
    expect(batches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(batches([], 2)).toEqual([]);
  });
});
