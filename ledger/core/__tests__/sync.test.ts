import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MANIFEST_COLUMNS, alignManifestRow, buildCheckpoint, checkpointName, checkpointStamp,
  lastSeq, manifestRow, namesDevice, planCheckpointCopy, planCheckpointPrune, planSync,
  type SyncInventory,
} from "../sync.ts";
import { blankEventRow, blankItemRow } from "../schema.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES = JSON.parse(readFileSync(join(HERE, "..", "..", "fixtures", "sync", "plan_cases.json"), "utf8"))
  .cases as { name: string; inventory: SyncInventory; expect: Record<string, string[]> }[];

describe("sync plan (cases shared with host.py)", () => {
  for (const c of CASES) {
    it(c.name, () => {
      const p = planSync(c.inventory);
      expect({
        push: p.push.map((f) => f.target),
        pushRefused: p.pushRefused.map((f) => f.file),
        pull: p.pull.map((f) => f.from),
        rejected: p.rejected.map((f) => f.file),
        skipped: p.skipped.map((f) => f.file),
      }).toEqual(c.expect);
    });
  }
});

describe("sync helpers", () => {
  it("matches a device's own file exactly, never by substring", () => {
    expect(namesDevice("logs/log_INV01.csv", "INV01")).toBe(true);
    expect(namesDevice("log_INV011.csv", "INV01")).toBe(false);
    expect(namesDevice("items_INV-AAAA.csv", "INV-AAAA")).toBe(true);
    expect(namesDevice("manifest.csv", "INV01")).toBe(false);
  });

  it("finds the last seq from event ids, device ids with hyphens included", () => {
    expect(lastSeq(["RDR-01-000003", "RDR-01-000010", "RDR-01-000002"])).toBe(10);
    expect(lastSeq([])).toBe(0);
  });

  it("writes manifest rows with last_seq under the contract header", () => {
    const row = manifestRow("INV01", { target: "logs/log_INV01.csv", rows: 5, lastSeq: 5 }, "2026-12-05T10:00:00Z", "v");
    expect(MANIFEST_COLUMNS).toEqual(["device_id", "file", "row_count", "last_seq", "uploaded_at_utc", "program_version"]);
    expect(alignManifestRow(null, row)).toEqual({
      header: [...MANIFEST_COLUMNS],
      values: ["INV01", "logs/log_INV01.csv", "5", "5", "2026-12-05T10:00:00Z", "v"],
      writeHeader: true,
    });
  });

  it("keeps an old five-column manifest aligned", () => {
    const row = manifestRow("INV01", { target: "logs/log_INV01.csv", rows: 2, lastSeq: 2 }, "T", "v");
    const old = ["device_id", "file", "row_count", "uploaded_at_utc", "program_version"];
    expect(alignManifestRow(old, row).values).toEqual(["INV01", "logs/log_INV01.csv", "2", "T", "v"]);
  });

  it("stamps checkpoints so they sort by time", () => {
    expect(checkpointStamp("2026-12-05T09:08:07Z")).toBe("20261205_090807");
    expect(checkpointName("event_log", "20261205_090807")).toBe("event_log_20261205_090807.csv");
  });

  it("copies only the newest checkpoint of each kind, once", () => {
    const remote = ["event_log_20260701_000000.csv", "event_log_20260702_000000.csv",
      "items_master_20260702_000000.csv", "status_20260702_000000.csv"];
    expect(planCheckpointCopy(remote, [])).toEqual(["items_master_20260702_000000.csv", "event_log_20260702_000000.csv"]);
    expect(planCheckpointCopy(remote, ["event_log_20260702_000000.csv"])).toEqual(["items_master_20260702_000000.csv"]);
  });

  it("drops an older checkpoint only when the newer one contains it", () => {
    const a = { name: "event_log_20260701_000000.csv", eventIds: ["A-1", "B-1"] };
    const b = { name: "event_log_20260702_000000.csv", eventIds: ["A-1", "A-2"] };
    const c = { name: "event_log_20260703_000000.csv", eventIds: ["A-1", "A-2", "B-1"] };
    expect(planCheckpointPrune([a, b])).toEqual([]);
    expect(planCheckpointPrune([a, b, c])).toEqual([a.name, b.name]);
  });

  it("builds a checkpoint that is sorted, unique, and refuses to hide a collision", () => {
    const e = (id: string, dev: string, seq: string, t: string, v = "X") =>
      blankEventRow({ event_id: id, device_id: dev, seq, datetime_utc: t, event_type: "gtin", value: v });
    const cp = buildCheckpoint(
      [blankItemRow({ event_id: "B-I-000001", item_id: "ITM-2", datetime_utc: "2026-01-02T00:00:00Z" }),
       blankItemRow({ event_id: "A-I-000001", item_id: "ITM-1", datetime_utc: "2026-01-01T00:00:00Z" })],
      [e("B-000001", "B", "1", "2026-01-01T00:00:02Z"), e("A-000002", "A", "2", "2026-01-01T00:00:01Z"),
       e("A-000002", "A", "2", "2026-01-01T00:00:01Z"), e("A-000001", "A", "1", "2026-01-01T00:00:01Z")],
    );
    expect(cp.items.map((r) => r.event_id)).toEqual(["A-I-000001", "B-I-000001"]);
    expect(cp.events.map((r) => r.event_id)).toEqual(["A-000001", "A-000002", "B-000001"]);
    expect(cp.collisions).toEqual([]);
    const bad = buildCheckpoint([], [e("A-000001", "A", "1", "2026-01-01T00:00:01Z"), e("A-000001", "A", "1", "2026-01-01T00:00:01Z", "Y")]);
    expect(bad.collisions).toEqual(["A-000001"]);
  });
});
