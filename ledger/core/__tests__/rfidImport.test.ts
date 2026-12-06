/**
 * Handheld batch files: the two parsers, their refusals (with line numbers),
 * and the rows an import writes. The two sample files are the reference's own
 * (tests/test_reader_pipeline.py, TestBatchImport).
 */
import { describe, expect, it } from "vitest";
import {
  RAW_RFID_COLUMNS, parseBatch, parseItemTest, parseReadTimestamp, parseZebra, planBatch,
} from "../rfidImport.ts";
import { EVENT_COLUMNS } from "../schema.ts";

const ZEBRA = "Export,,,\nnone,TAG,COUNT,RSSI\nnone,A02A061028A202123A020201,212,-54.2\nnone,A02A061028A202123A020202,9,-71\n";
const ITEMTEST = "// Impinj ItemTest export\nTimestamp,EPC,TID,Antenna,RSSI,Phase\n"
  + "2026-12-05T10:00:00Z,A02A061028A202123A020301,,2,-50,0\n"
  + "2026-12-05T10:00:01Z,A02A061028A202123A020301,,2,-52,0\n"
  + "2026-12-05T10:00:01Z,A02A061028A202123A020302,,4,-63,0\n";
const MAP = { 1: "LOC-ZONE-A", 2: "LOC-ZONE-B", 3: "LOC-ZONE-C", 4: "LOC-ZONE-D" };
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

/** An ItemTest session in which one tag is carried from antenna 1 to antenna 3. */
function carriedSession(): string {
  const lines = ["// ItemTest", "Timestamp,EPC,TID,Antenna,RSSI"];
  const start = Date.UTC(2026, 11, 5, 10, 0, 0);
  for (let s = 0; s < 30; s++) {
    const ant = s < 12 ? 1 : 3;
    for (let k = 0; k < 4; k++) {
      lines.push(`${new Date(start + s * 1000 + k * 200).toISOString()},A02A061028A202123A020401,E2801170,${ant},-48`);
    }
  }
  return lines.join("\n");
}

describe("parsers", () => {
  it("reads the Zebra summary: one row per tag with its COUNT", () => {
    const p = parseBatch(ZEBRA);
    expect(p.format).toBe("zebra");
    expect(p.problems).toEqual([]);
    expect(p.reads.map((r) => [r.epc, r.count, r.rssiDbm, r.line])).toEqual([
      ["A02A061028A202123A020201", 212, -54.2, 3],
      ["A02A061028A202123A020202", 9, -71, 4],
    ]);
  });

  it("reads ItemTest: one row per read, with antenna and time", () => {
    const p = parseBatch(ITEMTEST);
    expect(p.format).toBe("itemtest");
    expect(p.reads).toHaveLength(3);
    expect(p.reads[2]).toMatchObject({ antenna: "4", rssiDbm: -63, tsMs: Date.UTC(2026, 11, 5, 10, 0, 1), line: 5 });
  });

  it("names the line of every row it refuses, and never invents an RSSI", () => {
    const bad = "none,TAG,COUNT,RSSI\nnone,NOTANEPC,3,-50\nnone,A02A061028A202123A020201,x,-50\nnone,A02A061028A202123A020201,3,\nnone,A02A061028A202123A020201,3,5\n";
    const p = parseZebra(bad);
    expect(p.reads).toEqual([]);
    expect(p.problems.map((x) => x.line)).toEqual([2, 3, 4, 5]);
    expect(p.problems[2].message).toMatch(/no RSSI/);
    expect(p.problems[3].message).toMatch(/outside/);
  });

  it("refuses a zoneless or garbled ItemTest timestamp and a missing antenna", () => {
    const p = parseItemTest("Timestamp,EPC,TID,Antenna,RSSI\n12/5/2026 10:00,A02A061028A202123A020301,,2,-50\n2026-12-05T10:00:00Z,A02A061028A202123A020301,,,-50\n");
    expect(p.problems.map((x) => x.line)).toEqual([2, 3]);
    expect(parseReadTimestamp("2026-12-05T10:00:00.250+00:00")).toBe(Date.UTC(2026, 11, 5, 10, 0, 0, 250));
    expect(parseReadTimestamp("2026-12-05 10:00:00")).toBeNaN();
  });

  it("says what a file that is neither format is", () => {
    const p = parseBatch("name,qty\nbattery,3\n");
    expect(p.format).toBe("unknown");
    expect(p.problems[0].message).toMatch(/not a Zebra/);
  });
});

describe("planBatch", () => {
  it("Zebra: one observation per tag at the operator's zone, attributed to the operator", () => {
    const plan = planBatch(parseBatch(ZEBRA), { operator: "maria", zone: "loc-zone-d", antennaMap: MAP, nowMs: NOW });
    expect(plan.observations).toHaveLength(2);
    expect(plan.observations[0]).toMatchObject({
      event_type: "observation", value: "A02A061028A202123A020201", user: "maria",
      location_context: "LOC-ZONE-D", read_count: "212", avg_rssi_dbm: "-54.2",
      reader_id: "zebra-mc3300r", notes: "batch:zebra", window_start_utc: "2026-12-06T12:00:00Z",
    });
    for (const o of plan.observations) {
      for (const k of Object.keys(o)) expect(EVENT_COLUMNS as readonly string[]).toContain(k);
    }
    expect(plan.raw.reduce((n, r) => n + Number(r.count), 0)).toBe(212 + 9);
    expect(Object.keys(plan.raw[0])).toEqual([...RAW_RFID_COLUMNS]);
  });

  it("Zebra without a zone is refused: it has no antenna to locate by", () => {
    expect(() => planBatch(parseBatch(ZEBRA), { operator: "maria", antennaMap: MAP, nowMs: NOW })).toThrow(/choose the zone/);
  });

  it("refuses an import with no operator name", () => {
    expect(() => planBatch(parseBatch(ITEMTEST), { operator: " ", antennaMap: MAP, nowMs: NOW })).toThrow(/operator/);
  });

  it("ItemTest: replayed on the file's own clock through the antenna map", () => {
    const plan = planBatch(parseBatch(ITEMTEST), { operator: "dev", antennaMap: MAP, nowMs: NOW });
    expect(plan.observations.map((o) => [o.value, o.location_context, o.antenna_id, o.user, o.notes])).toEqual([
      ["A02A061028A202123A020301", "LOC-ZONE-B", "2", "dev", "appeared"],
      ["A02A061028A202123A020302", "LOC-ZONE-D", "4", "dev", "appeared"],
    ]);
    expect(plan.observations[0].window_start_utc).toBe("2026-12-05T10:00:00Z");
  });

  it("ItemTest: a tag carried between antennas produces appeared, then one move", () => {
    const plan = planBatch(parseBatch(carriedSession()), { operator: "dev", antennaMap: MAP, nowMs: NOW });
    expect(plan.observations.map((o) => [o.notes, o.location_context])).toEqual([
      ["appeared", "LOC-ZONE-A"], ["moved", "LOC-ZONE-C"],
    ]);
    expect(plan.moves).toBe(1);
    expect(plan.raw).toHaveLength(120);
    expect(plan.raw[0].tid).toBe("E2801170");
  });

  it("ItemTest with an operator zone places the whole file there: no moves", () => {
    const plan = planBatch(parseBatch(carriedSession()), { operator: "dev", zone: "LOC-RFID-DESK", antennaMap: MAP, nowMs: NOW });
    expect(plan.observations.map((o) => [o.notes, o.location_context])).toEqual([["appeared", "LOC-RFID-DESK"]]);
  });
});
