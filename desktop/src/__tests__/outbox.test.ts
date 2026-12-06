/**
 * The reader outbox file (second review, findings 2, 6 and 8): an
 * acknowledgement interleaved with an append never leaves an entry twice, a
 * file that already holds a duplicate is read once, a lost file becomes a new
 * outbox, and a handheld scan must name its reader.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Outbox } from "../reader/files.ts";
import { ReaderHub } from "../reader/hub.ts";
import { AdminSessions } from "../adminSession.ts";
import { DEFAULT_RFID_TUNING } from "../../../ledger/core/rfid.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "outbox-")); dirs.push(d); return d; };
const obs = (value: string) => ({ kind: "observation" as const, fields: { event_type: "observation", value } });

function idsInFile(dir: string): number[] {
  return readFileSync(join(dir, "rfid_outbox.jsonl"), "utf8").trim().split("\n")
    .map((l) => JSON.parse(l) as { id?: number }).filter((v) => typeof v.id === "number").map((v) => v.id as number);
}

describe("Outbox", () => {
  it("an entry added while an acknowledgement is queued is in the file once", async () => {
    const dir = fresh();
    const o = new Outbox(dir);
    await o.load();
    await o.add([obs("A")]);
    const acked = o.ack(1);                // the rewrite is queued first
    const second = o.add([obs("B")]);     // then this append, behind it
    await Promise.all([acked, second]);
    expect(idsInFile(dir)).toEqual([2]);
    const again = new Outbox(dir);
    await again.load();
    expect(again.peek(10).map((e) => e.id)).toEqual([2]);
  });

  it("reads an id the file holds twice (an older version's file) once", async () => {
    const dir = fresh();
    const line = (id: number) => JSON.stringify({ id, ...obs(`V${id}`) });
    writeFileSync(join(dir, "rfid_outbox.jsonl"), [JSON.stringify({ outbox: "abc", next: 3 }), line(1), line(2), line(2)].join("\n") + "\n");
    const o = new Outbox(dir);
    await o.load();
    expect(o.peek(10).map((e) => e.id)).toEqual([1, 2]);
    expect(o.id()).toBe("abc");
  });

  it("has an identity of its own, kept across restarts, and a lost file is a new outbox", async () => {
    const dir = fresh();
    const o = new Outbox(dir);
    await o.load();
    await o.add([obs("A")]);
    const first = o.id();
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    const again = new Outbox(dir);
    await again.load();
    expect(again.id()).toBe(first);
    rmSync(join(dir, "rfid_outbox.jsonl"));
    const lost = new Outbox(dir);
    await lost.load();
    expect(lost.id()).not.toBe(first);
  });

  it("the hub hands the page its outbox's identity with the inputs", async () => {
    const dir = fresh();
    const h = new ReaderHub({
      deviceId: "INVTEST", dataDir: dir, readerId: "r", settings: { antennaMap: { 1: "LOC-ZONE-A" }, tuning: { ...DEFAULT_RFID_TUNING } },
      push: { enabled: false, port: 0, key: "k" }, llrp: { host: "", port: 5084, antennas: [0] },
    });
    await h.start();
    expect(h.take().outbox).toMatch(/^[0-9a-f-]{36}$/);
    await h.stop();
  });
});

describe("AdminSessions.touch", () => {
  it("extends a live session and reports an ended one, so the page can lock", async () => {
    const clock = { ms: 0 };
    const s = new AdminSessions({ verify: async (p) => (p === "2468" ? { ok: true } : { ok: false, reason: "wrong", message: "bad" }) }, () => clock.ms);
    const token = await s.open("2468");
    clock.ms += 4 * 60_000;
    expect(s.touch(token)).toBe(true);
    clock.ms += 4 * 60_000;
    expect(s.touch(token)).toBe(true);                // touched, so still alive past 5 min from opening
    clock.ms += 6 * 60_000;
    expect(s.touch(token)).toBe(false);
    expect(s.touch("adm_not-it")).toBe(false);
  });
});
