/**
 * FolderInstall.importCloudRows: rows the desktop program pulls from the cloud
 * relay go to disk beside the folder's, as CSV, and count once.
 *
 *   - the bytes a device wrote are the bytes another device holds after a
 *     pull (unicode, an embedded newline, quotes, commas, padding);
 *   - a row already held -- own, from the folder, from an earlier pull -- is
 *     not written again; one id with two payloads is a collision, not written;
 *   - readShared hands them to the store with the folder's, and a row that
 *     arrived both ways is one row in the store.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderInstall } from "../folderSync.ts";
import { EVENT_COLUMNS, ITEM_COLUMNS, type EventRow, type ItemRow } from "../../core/schema.ts";
import { MemoryLedgerStore } from "../../store/memory.ts";

const noPin = { verify: async () => ({ ok: false as const, reason: "unset" as const, message: "no PIN" }) };
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cloud-import-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function install(id: string, folder = ""): FolderInstall {
  return new FolderInstall({ dataDir: join(root, id, "data"), deviceId: id, syncFolder: folder, pin: noPin as never });
}

function event(dev: string, seq: number, extra: Partial<EventRow> = {}): EventRow {
  const row = Object.fromEntries(EVENT_COLUMNS.map((c) => [c, ""])) as EventRow;
  return {
    ...row, event_id: `${dev}-${String(seq).padStart(6, "0")}`, device_id: dev, seq: String(seq),
    user: "ana", datetime_utc: `2026-12-05T10:00:0${seq}Z`, event_type: "gtin", value: "00614141123452",
    command_context: "place", location_context: "LOC-BACK-A1", ...extra,
  };
}

function item(dev: string, seq: number, extra: Partial<ItemRow> = {}): ItemRow {
  const row = Object.fromEntries(ITEM_COLUMNS.map((c) => [c, ""])) as ItemRow;
  return {
    ...row, event_id: `${dev}-I-${String(seq).padStart(6, "0")}`, item_id: `ITM-${String(seq).padStart(4, "0")}`,
    action: "add", description: "NMC 21700 Cell", gtin: "00614141123452", user: "ana",
    datetime_utc: "2026-12-05T09:00:00Z", ...extra,
  };
}

/** What the relay hands back: each row as a plain object of strings, as JSON carries it. */
const viaRelay = <T>(rows: T): T => JSON.parse(JSON.stringify(rows)) as T;

describe("importCloudRows", () => {
  it("writes a peer's rows to data/synced/cloud/ with the bytes the peer wrote", async () => {
    const b = install("INVBBBBBBBBBB");
    const odd = [
      event("INVBBBBBBBBBB", 1, { notes: "Grüße, \"quoted\", and a\nnewline" }),
      event("INVBBBBBBBBBB", 2, { notes: "  padded  ", value: "0061,4141" }),
    ];
    await b.write({ items: [item("INVBBBBBBBBBB", 1, { description: "Ωhm meter — 10 MΩ" })], events: odd });

    const a = install("INVAAAAAAAAAA");
    const pulled = await b.readAll();
    const r = await a.importCloudRows(viaRelay(pulled));
    expect(r).toEqual({ itemsAdded: 1, eventsAdded: 2, duplicatesSkipped: 0, collisions: [] });

    const cloud = join(root, "INVAAAAAAAAAA", "data", "synced", "cloud");
    expect(readdirSync(cloud).sort()).toEqual(["items_INVBBBBBBBBBB.csv", "log_INVBBBBBBBBBB.csv"]);
    expect(readFileSync(join(cloud, "log_INVBBBBBBBBBB.csv"), "utf8"))
      .toBe(readFileSync(join(root, "INVBBBBBBBBBB", "data", "log_INVBBBBBBBBBB.csv"), "utf8"));
    expect(readFileSync(join(cloud, "items_INVBBBBBBBBBB.csv"), "utf8"))
      .toBe(readFileSync(join(root, "INVBBBBBBBBBB", "data", "items_INVBBBBBBBBBB.csv"), "utf8"));
  });

  it("appends a later page to the same file, and the result still matches byte for byte", async () => {
    const b = install("INVBBBBBBBBBB");
    const a = install("INVAAAAAAAAAA");
    await b.write({ events: [event("INVBBBBBBBBBB", 1)] });
    await a.importCloudRows(viaRelay({ items: [], events: (await b.readAll()).events }));
    await b.write({ events: [event("INVBBBBBBBBBB", 2)] });
    const again = await a.importCloudRows(viaRelay({ items: [], events: (await b.readAll()).events }));
    expect(again).toMatchObject({ eventsAdded: 1, duplicatesSkipped: 1 });
    expect(readFileSync(join(root, "INVAAAAAAAAAA", "data", "synced", "cloud", "log_INVBBBBBBBBBB.csv"), "utf8"))
      .toBe(readFileSync(join(root, "INVBBBBBBBBBB", "data", "log_INVBBBBBBBBBB.csv"), "utf8"));
  });

  it("does not write a row already held through the sync folder, and refuses a changed payload", async () => {
    const shared = join(root, "OneDrive");
    const a = install("INVAAAAAAAAAA", shared);
    const b = install("INVBBBBBBBBBB", shared);
    await b.write({ events: [event("INVBBBBBBBBBB", 1)] });
    mkdirSync(shared, { recursive: true });           // the OneDrive folder exists before anyone syncs
    expect((await b.sync()).ok).toBe(true);
    expect((await a.sync()).ok).toBe(true);

    const r = await a.importCloudRows(viaRelay({
      items: [],
      events: [event("INVBBBBBBBBBB", 1), event("INVBBBBBBBBBB", 2, { notes: "late" })],
    }));
    expect(r.duplicatesSkipped).toBe(1);
    expect(r.eventsAdded).toBe(1);

    const changed = await a.importCloudRows(viaRelay({
      items: [], events: [event("INVBBBBBBBBBB", 2, { notes: "a different payload" })],
    }));
    expect(changed).toEqual({ itemsAdded: 0, eventsAdded: 0, duplicatesSkipped: 0, collisions: ["INVBBBBBBBBBB-000002"] });
    const held = readFileSync(join(root, "INVAAAAAAAAAA", "data", "synced", "cloud", "log_INVBBBBBBBBBB.csv"), "utf8");
    expect(held).toContain("late");
    expect(held).not.toContain("a different payload");

    // Both roads into one store: the row the folder and the cloud both carried is one row.
    const shared2 = await a.readShared();
    expect(shared2.files).toEqual(expect.arrayContaining(["log_INVBBBBBBBBBB.csv", "cloud/log_INVBBBBBBBBBB.csv"]));
    const store = new MemoryLedgerStore({ deviceId: "INVAAAAAAAAAA" });
    await store.importRows({ items: shared2.items, events: shared2.events });
    expect((await store.getEvents()).map((e) => e.event_id).sort())
      .toEqual(["INVBBBBBBBBBB-000001", "INVBBBBBBBBBB-000002"]);
  });

  it("never writes this device's own rows into the cloud folder, and makes no folder for nothing", async () => {
    const a = install("INVAAAAAAAAAA");
    await a.write({ events: [event("INVAAAAAAAAAA", 1)] });
    const r = await a.importCloudRows({ items: [], events: (await a.readAll()).events });
    expect(r).toEqual({ itemsAdded: 0, eventsAdded: 0, duplicatesSkipped: 1, collisions: [] });
    expect(existsSync(join(root, "INVAAAAAAAAAA", "data", "synced", "cloud"))).toBe(false);
  });

  it("names the file after a safe device id only", async () => {
    const a = install("INVAAAAAAAAAA");
    await a.importCloudRows({ items: [], events: [event("../../evil", 1)] });
    expect(readdirSync(join(root, "INVAAAAAAAAAA", "data", "synced", "cloud"))).toEqual(["log_unknown.csv"]);
  });
});
