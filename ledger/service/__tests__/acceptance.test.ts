/**
 * Acceptance tests 4, 5, 7 and 11 (manual §7 and TEAM_INSTRUCTIONS_INVENTORY
 * §Acceptance), run as real instances: a LedgerService each, its own data
 * folder on disk, and one shared temp folder between them. The file side is
 * node/folderSync.ts -- core/sync.ts's planners on node:fs, the same rules
 * host.py follows (fixtures/sync/plan_cases.json holds both to them).
 *
 * The e2e suite runs the same story through two real host.py processes and a
 * browser (e2e/sync.spec.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerService } from "../ledgerService.ts";
import { LocalPinVerifier } from "../pin.ts";
import { DEFAULT_CONFIG } from "../types.ts";
import { MemoryLedgerStore } from "../../store/memory.ts";
import { FolderInstall } from "../../node/folderSync.ts";
import { parseCsv } from "../../core/csv.ts";
import { hashPin } from "../../core/pin.ts";
import { webCryptoKdf } from "../pin.ts";

const PIN = "246810";
const GTIN = "00614141123452";

/** One clock for every instance, so "near-simultaneous" means something. */
const clock = { ms: Date.UTC(2026, 11, 5, 9, 0, 0) };
const iso = () => new Date(clock.ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const tick = (s = 1) => { clock.ms += s * 1000; };

let root: string;
let shared: string;
let pinHash: string;

interface Instance {
  id: string;
  service: LedgerService;
  files: FolderInstall;
}

async function instance(id: string, user: string): Promise<Instance> {
  const store = new MemoryLedgerStore({ deviceId: id, now: () => { const t = iso(); tick(); return t; } });
  const verifier = new LocalPinVerifier(() => pinHash, () => clock.ms);
  const files = new FolderInstall({
    dataDir: join(root, id, "data"), deviceId: id, syncFolder: shared, pin: verifier, nowUtc: iso,
  });
  const service = new LedgerService({
    store, mirror: files, sync: files, pin: verifier, now: () => clock.ms,
    config: { ...DEFAULT_CONFIG, ambiguitySeconds: 10 },
  });
  service.setUser(user);
  await service.bootstrap();
  return { id, service, files };
}

async function syncAll(...xs: Instance[]) {
  for (const x of xs) {
    const r = await x.service.sync();
    expect(r.ok, r.error).toBe(true);
  }
}

const statusOf = async (x: Instance) => (await x.service.getStatus()).rows;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "ledger-accept-"));
  shared = join(root, "RAID_Ledger_Sync");
  (await import("node:fs")).mkdirSync(shared);
  pinHash = await hashPin(PIN, new Uint8Array(16).fill(3), webCryptoKdf.pbkdf2, 1000);
  clock.ms = Date.UTC(2026, 11, 5, 9, 0, 0);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("acceptance 4: two-laptop sync", () => {
  it("two offline instances converge through the shared folder; a place/take lands in the queue on both", async () => {
    const a = await instance("INVAAAA", "alice");
    const b = await instance("INVBBBB", "bob");
    const cell = await a.service.addItem({ description: "NMC 21700 Cell", gtin: GTIN });
    await syncAll(a, b);

    // Both laptops are now offline and work independently.
    await a.service.scan("LOC-BACK-A1");
    const t0 = clock.ms;
    const placed = await a.service.scan(GTIN);
    clock.ms = t0 + 3000;                                    // three seconds later, elsewhere
    const taken = await b.service.scan(GTIN, { mode: "checkout" });
    expect(placed.result === "logged" && placed.applied).toBe("place");
    expect(taken.result === "logged" && taken.applied).toBe("checkout");

    // Before sync each sees only its own story.
    expect((await statusOf(a))[0].status).toBe("on-shelf-LOC-BACK-A1");
    expect((await statusOf(b))[0].status).toBe("checked-out-by-bob");

    await syncAll(a, b, a);
    const sa = await statusOf(a);
    const sb = await statusOf(b);
    expect(sa).toEqual(sb);
    expect(sa[0]).toMatchObject({ item_id: cell.item_id, status: "conflict", conflict: true });

    for (const x of [a, b]) {
      const queue = await x.service.getConflictQueue();
      expect(queue.map((q) => [q.kind, [...q.event_ids].sort()])).toEqual([[
        "conflict",
        [placed.result === "logged" ? placed.event.event_id : "", taken.result === "logged" ? taken.event.event_id : ""].sort(),
      ]]);
    }

    // The manifest names every upload, with last_seq.
    const manifest = parseCsv(readFileSync(join(shared, "manifest.csv"), "utf8"));
    expect(Object.keys(manifest[0])).toEqual(["device_id", "file", "row_count", "last_seq", "uploaded_at_utc", "program_version"]);
    expect(manifest.some((r) => r.device_id === "INVBBBB" && r.file === "logs/log_INVBBBB.csv")).toBe(true);
    // Each device wrote only its own files.
    expect(parseCsv(readFileSync(join(shared, "logs", "log_INVAAAA.csv"), "utf8")).every((r) => r.device_id === "INVAAAA")).toBe(true);
    expect(parseCsv(readFileSync(join(root, "INVBBBB", "data", "log_INVBBBB.csv"), "utf8")).every((r) => r.device_id === "INVBBBB")).toBe(true);
  });

  it("keeps working and keeps its 'last synced' time when the folder vanishes", async () => {
    const a = await instance("INVAAAA", "alice");
    await a.service.addItem({ description: "Scope" });
    await syncAll(a);
    const before = (await a.service.syncStatus())!.lastSyncedUtc;
    expect(before).toBeTruthy();
    rmSync(shared, { recursive: true, force: true });
    const r = await a.service.sync();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not reachable/);
    expect((await a.service.syncStatus())!).toMatchObject({ reachable: false, lastSyncedUtc: before });
    await a.service.scan("LOC-BACK-A1");                      // still scanning
    expect((await a.service.getEvents()).length).toBeGreaterThan(0);
  });
});

describe("acceptance 11: conflict resolved with the PIN, both converge", () => {
  it("refuses a wrong PIN, resolves with the right one, and both instances converge", async () => {
    const a = await instance("INVAAAA", "alice");
    const b = await instance("INVBBBB", "bob");
    const cell = await a.service.addItem({ description: "Cell", gtin: GTIN });
    await syncAll(a, b);
    await a.service.scan("LOC-BACK-A1");
    const t0 = clock.ms;
    const placed = await a.service.scan(GTIN);
    clock.ms = t0 + 2000;
    await b.service.scan(GTIN, { mode: "checkout" });
    await syncAll(a, b, a);
    const keep = placed.result === "logged" ? placed.event.event_id : "";

    await expect(b.service.resolveConflict(cell.item_id, keep, { pin: "000000" })).rejects.toThrow(/bad admin PIN/);
    const res = await b.service.resolveConflict(cell.item_id, keep, { pin: PIN });
    expect(res.voided).toHaveLength(1);

    await syncAll(b, a);
    const sa = await statusOf(a);
    expect(sa).toEqual(await statusOf(b));
    expect(sa[0]).toMatchObject({ status: "on-shelf-LOC-BACK-A1", conflict: false });
    expect(await a.service.getConflictQueue()).toEqual([]);
    expect(await b.service.getConflictQueue()).toEqual([]);
  });

  it("rate-limits wrong PINs", async () => {
    const a = await instance("INVAAAA", "alice");
    for (let i = 0; i < 5; i++) expect(await a.service.unlockAdmin("000000")).toBe(false);
    await expect(a.service.unlockAdmin(PIN)).rejects.toThrow(/too many wrong admin PINs/);
    tick(30);
    expect(await a.service.unlockAdmin(PIN)).toBe(true);
  });
});

describe("acceptance 7: correction", () => {
  it("an admin void reaches every instance after sync; the original row is untouched", async () => {
    const a = await instance("INVAAAA", "alice");
    const b = await instance("INVBBBB", "bob");
    await a.service.addItem({ description: "Cell", gtin: GTIN });
    await a.service.scan("LOC-BACK-A1");
    const placed = await a.service.scan(GTIN);
    const target = placed.result === "logged" ? placed.event : null;
    await syncAll(a, b);
    expect((await statusOf(b))[0].status).toBe("on-shelf-LOC-BACK-A1");

    await expect(a.service.voidEvent(target!.event_id)).rejects.toThrow(/admin PIN required/);
    const corr = await a.service.voidEvent(target!.event_id, { pin: PIN, reason: "fat-finger" });
    await syncAll(a, b);

    expect((await statusOf(a))[0].status).toBe("unknown");
    expect(await statusOf(b)).toEqual(await statusOf(a));
    const onDisk = parseCsv(readFileSync(join(shared, "logs", "log_INVAAAA.csv"), "utf8"));
    expect(onDisk.find((r) => r.event_id === target!.event_id)).toMatchObject({
      location_context: "LOC-BACK-A1", command_context: "place",
    });
    expect(onDisk.find((r) => r.event_id === corr.event_id)).toMatchObject({
      event_type: "correction", value: target!.event_id, command_context: "void", notes: "fat-finger",
    });
  });

  it("an amend moves the item on every instance; voiding the amend restores it", async () => {
    const a = await instance("INVAAAA", "alice");
    const b = await instance("INVBBBB", "bob");
    await a.service.addItem({ description: "Cell", gtin: GTIN });
    await a.service.scan("LOC-BACK-A1");
    const placed = await a.service.scan(GTIN);
    const id = placed.result === "logged" ? placed.event.event_id : "";
    await a.service.unlockAdmin(PIN);
    const amend = await a.service.amendEvent(id, "LOC-BACK-B2", { reason: "wrong shelf" });
    await syncAll(a, b);
    expect((await statusOf(b))[0].status).toBe("on-shelf-LOC-BACK-B2");
    await a.service.voidEvent(amend.event_id);
    await syncAll(a, b);
    expect((await statusOf(b))[0].status).toBe("on-shelf-LOC-BACK-A1");
  });
});

describe("acceptance 5: bootstrap from a reconciled checkpoint", () => {
  it("a fresh and a stale instance reach identical status from the checkpoint plus newer files", async () => {
    const a = await instance("INVAAAA", "alice");
    const b = await instance("INVBBBB", "bob");
    const scope = await a.service.addItem({ description: "Oscilloscope", gtin: GTIN });
    await syncAll(a, b);                                     // b goes stale after this

    const d = await instance("INVDDDD", "dana");             // a laptop later decommissioned
    await syncAll(d);
    const supply = await d.service.addItem({ description: "Bench supply", gtin: "00012345678905" });
    await d.service.scan("LOC-BACK-C3");
    await d.service.scan("00012345678905");
    await syncAll(d, a);

    await a.service.scan("LOC-BACK-A1");
    await a.service.scan(GTIN);

    await expect(a.service.publishCheckpoint("000000")).resolves.toMatchObject({ ok: false });
    expect(readdirSync(shared)).not.toContain("reconciled");
    const pub = await a.service.publishCheckpoint(PIN);
    expect(pub.ok, pub.error).toBe(true);
    expect(readdirSync(join(shared, "reconciled")).map((n) => n.replace(/_\d{8}_\d{6}\.csv$/, "")).sort())
      .toEqual(["event_log", "items_master", "status"]);

    // D's history now exists only in the checkpoint.
    unlinkSync(join(shared, "logs", "log_INVDDDD.csv"));
    unlinkSync(join(shared, "items", "items_INVDDDD.csv"));

    // A keeps working after the checkpoint: the tail newer than it.
    tick(5);
    await a.service.scan("LOC-BACK-B2");
    await a.service.scan(GTIN);
    await syncAll(a);
    const expected = await statusOf(a);
    expect(Object.fromEntries(expected.map((r) => [r.item_id, r.status]))).toEqual({
      [scope.item_id]: "on-shelf-LOC-BACK-B2",
      [supply.item_id]: "on-shelf-LOC-BACK-C3",
    });

    const c = await instance("INVCCCC", "carol");            // brand-new install
    await syncAll(c);
    expect(await statusOf(c)).toEqual(expected);
    await syncAll(b);                                        // stale instance catches up
    expect(await statusOf(b)).toEqual(expected);

    // The checkpoint is sorted and unique.
    const name = readdirSync(join(shared, "reconciled")).find((n) => n.startsWith("event_log_"))!;
    const rows = parseCsv(readFileSync(join(shared, "reconciled", name), "utf8"));
    expect(new Set(rows.map((r) => r.event_id)).size).toBe(rows.length);
  });

  it("refuses to publish a checkpoint that would hide an event_id collision", async () => {
    const a = await instance("INVAAAA", "alice");
    await a.service.scan("LOC-BACK-A1");
    // Two copies of one event_id with different payloads -- what a cloned
    // device id produces. Planted directly: no public path can write it.
    const store = (a.service as unknown as { store: { events: Record<string, string>[] } }).store;
    store.events.push({ ...store.events[0], value: "LOC-BACK-B2" });
    await expect(a.service.publishCheckpoint(PIN)).rejects.toThrow(/refusing to publish/);
  });
});
