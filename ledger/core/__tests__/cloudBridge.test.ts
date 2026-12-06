/**
 * The cloud app's inventory, as a phone pulls it, read by this engine.
 *
 * fixtures/cloud/relay_rows.json is written by the backend
 * (tests/test_ledger_publisher.py, from scripts/ledger_fixture.py): the item
 * master and event rows the cloud publishes for a small lab in production's
 * shape, and its location catalog. The backend test fails if the publisher
 * stops producing these bytes; this test fails if the engine stops reading
 * them as the lab's real whereabouts. Together they hold the Python mapping and
 * the TypeScript status algorithm to one file.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { selectCloudPull, type CloudRow } from "../cloudSync.ts";
import { computeStatus } from "../status.ts";
import { buildRegistry } from "../registry.ts";
import {
  LAB_LOCATIONS, canonicalLocationCode, mergeLocationCatalog, type LocationCatalog,
} from "../locations.ts";
import { legacyLocationAlias } from "../codes.ts";

interface Golden { rows: Omit<CloudRow, "cursor">[]; catalog: LocationCatalog }
const golden: Golden = JSON.parse(
  readFileSync(new URL("../../fixtures/cloud/relay_rows.json", import.meta.url), "utf8"),
);
const relay: CloudRow[] = golden.rows.map((r, i) => ({ ...r, cursor: i + 1 }));
const CLOUD = "INV-C10UD0";

function pulled(deviceId = "INVPHONE01") {
  return selectCloudPull(deviceId, relay);
}

describe("location codes the cloud prints", () => {
  it("reads LOC:A1 as LOC-A1, and leaves every other value as it was", () => {
    expect(canonicalLocationCode("LOC:A1")).toBe("LOC-A1");
    expect(canonicalLocationCode(" loc:back:a1 ")).toBe("LOC-BACK-A1");
    expect(canonicalLocationCode("LOC-ZONE-A")).toBe("LOC-ZONE-A");
    expect(canonicalLocationCode("E280111222233344440027")).toBe("E280111222233344440027");
    expect(canonicalLocationCode("LOC:")).toBe("LOC:");
    expect(canonicalLocationCode("LOC:LOC-BACK-A1")).toBe("LOC-BACK-A1");
    expect(canonicalLocationCode("LOC: A1")).toBe("LOC-A1");
    expect(canonicalLocationCode("LOC:A 1")).toBe("LOC:A 1");
  });

  it("is the one reading of a legacy label: Test a scan's legacyLocationAlias agrees on every form", () => {
    for (const raw of ["LOC:A1", " loc:a1 ", "LOC:LOC-BACK-A1", "loc:back:a1", "LOC: A1"]) {
      expect(legacyLocationAlias(raw), raw).toBe(canonicalLocationCode(raw));
    }
    for (const raw of ["LOC-A1", "LOC:", "LOC:A 1", "E280111222233344440027", "CMD-DONE"]) {
      expect(legacyLocationAlias(raw), raw).toBeNull();
      expect(canonicalLocationCode(raw)).toBe(raw.trim().toUpperCase());
    }
  });

  it("merges the cloud's places under the printed ones, never over them", () => {
    const merged = mergeLocationCatalog(LAB_LOCATIONS, {
      locations: { "LOC-A1": "Shelf A1", "LOC-BACK-A1": "Cloud name for it", "not a code": "x" },
      aliases: { "loc:a1": "LOC-A1", "LOC:BACK-A1": "LOC-BACK-A1", "LOC:NOWHERE": "LOC-NOWHERE" },
    });
    expect(merged.locations["LOC-A1"]).toBe("Shelf A1");
    expect(merged.locations["LOC-BACK-A1"]).toBe("Back shelves A-1");     // the printed label wins
    expect(merged.locations["not a code"]).toBeUndefined();
    expect(merged.aliases).toEqual({ "LOC:A1": "LOC-A1", "LOC:BACK-A1": "LOC-BACK-A1" });
    expect(Object.keys(merged.locations).length).toBe(Object.keys(LAB_LOCATIONS).length + 1);
  });
});

describe("the cloud's rows, pulled by a phone", () => {
  it("are taken in whole: the cloud is an ordinary device to the pull planner", () => {
    const p = pulled();
    expect(p.malformed).toEqual([]);
    expect(p.skipped).toEqual([]);
    expect(p.items).toHaveLength(9);
    expect(p.events).toHaveLength(25);                         // 16 history rows + 9 stock rows
    expect(new Set(p.events.map((e) => e.device_id))).toEqual(new Set([CLOUD]));
  });

  it("carry the cloud's item ids, which never collide with a laptop's ITM-NNNN", () => {
    const reg = buildRegistry([
      ...pulled().items,
      { event_id: "INVLAPTOP-I-000001", item_id: "ITM-0001", action: "add", description: "Laptop item",
        category: "", gtin: "", serial_number: "", epc: "", user: "ana", datetime_utc: "2026-12-01T00:00:00Z" },
    ]);
    expect(reg.collisions).toEqual([]);
    expect(reg.resolve("ITM-C10UD0-0001")?.description).toBe("Hard disk drive");
    expect(reg.resolve("ITM-0001")?.description).toBe("Laptop item");
    // The lab's 22-hex labels resolve as serials; a GTIN and an EPC as themselves.
    expect(reg.resolve("E280111222233344440027")?.description).toBe("Hard disk drive");
    expect(reg.resolve("12345678905".padStart(14, "0"))?.description).toBe("Brown shipping box");
    expect(reg.resolve("3074257BF7194E4000001A85")?.description).toBe("RFID patch antenna");
  });

  it("derive each item's real whereabouts", () => {
    const { items, events } = pulled();
    const { locations } = mergeLocationCatalog(LAB_LOCATIONS, golden.catalog);
    const status = computeStatus({ items, events, config: { ambiguitySeconds: 10, locations } });
    const by = Object.fromEntries(status.rows.map((r) => [r.description, r]));
    const where = (d: string) => [by[d].status, by[d].confidence];

    expect(where("Hard disk drive")).toEqual(["on-shelf-LOC-A1", "medium"]);
    expect(by["Hard disk drive"].status_label).toBe("on Shelf A1 (Woolf Hall SEAR Lab)");
    expect(where("Infrared body thermometer")).toEqual(["on-shelf-LOC-C1", "medium"]);   // the last move
    expect(where("Zebra label printer")).toEqual(["on-shelf-LOC-D2", "medium"]);
    expect(where("Walkie talkie")).toEqual(["on-shelf-LOC-F1", "medium"]);              // 3 of 4 remain
    expect(where("Brown shipping box")).toEqual(["on-shelf-LOC-B1", "medium"]);          // the rest are on B1
    expect(where("RFID patch antenna")).toEqual(["on-shelf-LOC-C1", "medium"]);
    // None left: no claim was published, so the last place stands with its uncertainty widened.
    expect(where("Field black box")).toEqual(["on-shelf-LOC-G3", "low"]);
    // Stock the cloud holds with no event behind it arrives as an opening balance.
    expect(where("Oscilloscope probe kit")).toEqual(["on-shelf-LOC-D2", "medium"]);
    // Never stocked in the cloud: never seen.
    expect(by["Spare hard disk drive"].status_label).toBe("never seen");
    expect(status.conflicts).toEqual([]);
    expect(status.unknownScans).toEqual([]);
    expect(status.malformed).toEqual([]);
    expect(status.stats.nonContractEventTypes).toEqual([]);
  });
});
