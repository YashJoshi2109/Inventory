/**
 * The desktop's live reader input: the local push endpoint's refusals, the
 * hub's windowing into the outbox, the raw day files, liveness, and an LLRP
 * reader (the simulated R700) feeding the same engine.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReaderHub, READER_LIVE_SECONDS, type ReaderHubConfig, type ReaderHubDeps } from "../reader/hub.ts";
import { MAX_READS_PER_REQUEST } from "../reader/pushServer.ts";
import { SimulatedR700 } from "../llrp/simulator.ts";
import { LlrpReader } from "../llrp/client.ts";
import { DEFAULT_RFID_TUNING } from "../../../ledger/core/rfid.ts";

const KEY = "k".repeat(48);
const EPC = "A02A061028A202123A020401";
const T0 = Date.UTC(2026, 11, 6, 23, 59, 50);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

function config(dataDir: string, over: Partial<ReaderHubConfig> = {}): ReaderHubConfig {
  return {
    deviceId: "INVTEST", dataDir, readerId: "impinj-r700-lab01",
    settings: { antennaMap: { 1: "LOC-ZONE-A", 2: "LOC-ZONE-B", 3: "LOC-ZONE-C" }, tuning: { ...DEFAULT_RFID_TUNING } },
    push: { enabled: true, port: 0, key: KEY },
    llrp: { host: "", port: 5084, antennas: [0] },
    ...over,
  };
}

async function hub(over: Partial<ReaderHubConfig> = {}, llrp?: ReaderHubDeps["llrp"]) {
  const dir = mkdtempSync(join(tmpdir(), "reader-"));
  const clock = { ms: T0 };
  const h = new ReaderHub(config(dir, over), { now: () => clock.ms, llrp });
  await h.start();
  cleanups.push(async () => { await h.stop(); rmSync(dir, { recursive: true, force: true }); });
  const url = h.status().push.url.replace("/api/read", "");
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(url + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Scanner-Key": KEY, ...headers }, body: JSON.stringify(body),
  });
  return { h, dir, clock, url, post };
}

describe("push endpoint", () => {
  it("refuses a missing key, a foreign Host, a browser Origin, and a non-JSON body", async () => {
    const { post, url, h } = await hub();
    expect((await post("/api/read", { epc: EPC, rssi: -50 }, { "X-Scanner-Key": "wrong" })).status).toBe(401);
    expect((await post("/api/read", { epc: EPC, rssi: -50 }, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await fetch(url + "/api/read", { method: "POST", headers: { "X-Scanner-Key": KEY, "Content-Type": "text/plain" }, body: "x" })).status).toBe(415);
    const port = new URL(url).port;
    const rebound = await new Promise<number>((resolve) => {
      // fetch cannot forge Host; a raw request can, which is what a rebinding page achieves.
      void import("node:http").then(({ request }) => {
        const r = request({ host: "127.0.0.1", port, path: "/api/health", headers: { Host: `attacker.example:${port}`, "X-Scanner-Key": KEY } },
          (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        r.end();
      });
    });
    expect(rebound).toBe(403);
    expect(h.status().refused).toBeGreaterThanOrEqual(3);
  });

  it("never invents an RSSI, and in a batch skips the bad read but keeps the rest", async () => {
    const { post } = await hub();
    const single = await post("/api/read", { epc: EPC, antenna: 1 });
    expect(single.status).toBe(400);
    expect((await single.json()).error).toMatch(/rssi required/);
    const batch = await post("/api/read", { reads: [{ epc: EPC, antenna: 1 }, { epc: EPC, antenna: 1, rssi: -50, count: 4 }] });
    expect(await batch.json()).toMatchObject({ accepted: 1, rejected: 1 });
    const tooMany = await post("/api/read", { reads: Array(MAX_READS_PER_REQUEST + 1).fill({ epc: EPC, rssi: -50 }) });
    expect(tooMany.status).toBe(413);
  });

  it("refuses an antenna or a code that is not a short plain value (review finding 11)", async () => {
    const { post, h } = await hub();
    expect((await post("/api/read", { epc: EPC, antenna: { port: 1 }, rssi: -50 })).status).toBe(400);
    expect((await post("/api/read", { epc: EPC, antenna: "A".repeat(300), rssi: -50 })).status).toBe(400);
    const batch = await post("/api/read", { reads: [{ epc: EPC, antenna: [1], rssi: -50 }, { epc: EPC, antenna: "ANT-02", rssi: -50 }] });
    expect(await batch.json()).toMatchObject({ accepted: 1, rejected: 1 });
    expect((await post("/api/scan", { epc: EPC, antenna_id: { x: 1 } })).status).toBe(400);
    expect((await post("/api/scan", { epc: { nested: true } })).status).toBe(400);
    await h.idle();
    expect(h.take().inputs).toEqual([]);
  });

  it("a handheld scan must name its reader; pushed reads without one never take the fixed reader's id (second review, 8)", async () => {
    const { post, h, clock } = await hub();
    const missing = await post("/api/scan", { epc: EPC });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toMatch(/reader_id required/);
    for (let i = 0; i < 2; i++) await post("/api/read", { epc: EPC, antenna: 1, rssi: -45, count: 8 });
    clock.ms += 3000;
    h.closeWindow();
    await h.idle();
    expect(h.take().inputs[0]).toMatchObject({ kind: "observation", fields: { reader_id: "handheld-unknown" } });
  });

  it("validates a handheld scan's fields before queueing it", async () => {
    const { post, h } = await hub();
    expect((await post("/api/scan", { epc: EPC, avg_rssi_dbm: "loud" })).status).toBe(400);
    expect((await post("/api/scan", { epc: EPC, reader_id: "unitech-rp902-01", read_count: 3, tid: "E2801170200000001" })).status).toBe(200);
    await h.idle();
    expect(h.take().inputs).toEqual([{ id: 1, kind: "scan", value: EPC, handheld: expect.objectContaining({ reader_id: "unitech-rp902-01", read_count: 3 }) }]);
  });
});

describe("hub", () => {
  it("windows pushed reads into one observation, archives every read, and survives a restart", async () => {
    const { h, post, clock, dir } = await hub();
    for (let i = 0; i < 3; i++) expect((await post("/api/read", { epc: EPC, antenna: 2, rssi: -48, count: 5 })).status).toBe(200);
    clock.ms += 3000;
    h.closeWindow();
    await h.idle();
    const taken = h.take().inputs;
    expect(taken).toHaveLength(1);
    expect(taken[0]).toMatchObject({ kind: "observation", fields: { event_type: "observation", value: EPC, location_context: "LOC-ZONE-B", antenna_id: "2", read_count: "15", user: "", notes: "appeared", reader_id: "handheld-unknown" } });

    // The raw archive holds all three reads, in the UTC day's file, with their counts.
    const files = readdirSync(join(dir, "raw_rfid"));
    expect(files).toEqual(["INVTEST_20261206.csv"]);
    const lines = readFileSync(join(dir, "raw_rfid", files[0]), "utf8").trim().split("\r\n");
    expect(lines[0]).toBe("datetime_utc,epc,antenna,rssi_dbm,reader_id,source,tid,count");
    expect(lines.slice(1).map((l) => l.split(",").at(-1))).toEqual(["5", "5", "5"]);

    // Unacknowledged input is still there after a restart.
    const again = new ReaderHub(config(dir, { push: { enabled: false, port: 0, key: KEY } }), { now: () => clock.ms });
    await again.start();
    expect(again.take().inputs.map((t) => t.id)).toEqual([1]);
    await again.ack(1);
    expect(again.take().inputs).toEqual([]);
    await again.stop();
  });

  it("is live only while input arrives: READER OFFLINE after the liveness window", async () => {
    const { h, post, clock } = await hub();
    expect(h.status().live).toBe(false);
    expect(h.status().sources[0]).toMatchObject({ kind: "push", state: "offline" });
    expect(h.status().sources[1]).toMatchObject({ kind: "llrp", state: "off", reason: "no llrp_host configured" });
    await post("/api/heartbeat", { reader_id: "unitech-rp902-01" });
    expect(h.status().live).toBe(true);
    clock.ms += (READER_LIVE_SECONDS + 1) * 1000;
    expect(h.status().live).toBe(false);
    expect(h.status().sources[0].reason).toMatch(/no read or heartbeat/);
  });

  it("says why the endpoint is down when the port is taken", async () => {
    const first = await hub();
    const port = Number(new URL(first.url).port);
    const { h } = await hub({ push: { enabled: true, port, key: KEY } });
    expect(h.status().sources[0]).toMatchObject({ state: "offline", reason: expect.stringMatching(/in use/) });
    expect(h.status().live).toBe(false);
  });

  it("an LLRP reader feeds the same engine; it is live only while connected", async () => {
    const sim = new SimulatedR700();
    const port = await sim.start(0);
    cleanups.push(() => sim.stop());
    const { h, clock } = await hub(
      { push: { enabled: false, port: 0, key: KEY }, llrp: { host: "127.0.0.1", port, antennas: [0] } },
      (o) => new LlrpReader({ ...o, keepaliveMs: 200, reconnectMs: 100, responseTimeoutMs: 1000 }),
    );
    await waitFor(() => h.status().sources[1].state === "online");
    expect(h.status().live).toBe(true);
    sim.emitTags([{ epc: EPC, antenna: 3, rssi: -45, count: 9 }]);
    await waitFor(() => h.status().readsSeen === 9);
    clock.ms += 3000;
    h.closeWindow();
    await h.idle();
    expect(h.take().inputs[0]).toMatchObject({ kind: "observation", fields: { location_context: "LOC-ZONE-C", antenna_id: "3", read_count: "9" } });
    await sim.stop();
    await waitFor(() => h.status().sources[1].state !== "online");
    expect(h.status().live).toBe(false);
  });
});

describe("hub: reconfigure, stop and growth (review findings 1, 9, 10)", () => {
  async function pushThreeWindows(post: (p: string, b: unknown) => Promise<Response>) {
    for (let i = 0; i < 3; i++) expect((await post("/api/read", { epc: EPC, antenna: 2, rssi: -48, count: 5 })).status).toBe(200);
  }

  it("a reconfigure never duplicates the entries waiting in the outbox", async () => {
    const { h, post, clock } = await hub();
    await pushThreeWindows(post);
    clock.ms += 3000;
    h.closeWindow();
    await h.idle();
    expect(h.take().inputs.map((t) => t.id)).toEqual([1]);
    await h.reconfigure(h.config());
    await h.reconfigure(h.config());
    expect(h.take().inputs.map((t) => t.id)).toEqual([1]);
  });

  it("with the same settings the engine carries on: a present tag neither re-appears nor is lost", async () => {
    const { h, post, clock } = await hub();
    await pushThreeWindows(post);
    clock.ms += 3000;
    h.closeWindow();
    await h.reconfigure({ ...h.config(), push: { ...h.config().push } });
    await h.idle();
    expect(h.take().inputs.map((t) => t.kind === "observation" ? t.fields.notes : t.kind)).toEqual(["appeared"]);
    expect(h.status().tagsPresent).toBe(1);
  });

  it("a new antenna map reports every present tag lost, then hears afresh", async () => {
    const { h, post, clock } = await hub();
    await pushThreeWindows(post);
    clock.ms += 3000;
    h.closeWindow();
    const cfg = h.config();
    await h.reconfigure({ ...cfg, settings: { ...cfg.settings, antennaMap: { 2: "LOC-ZONE-D" } } });
    await h.idle();
    expect(h.take().inputs.map((t) => t.kind === "observation" ? `${t.fields.notes}:${t.fields.location_context}` : t.kind))
      .toEqual(["appeared:LOC-ZONE-B", "lost:"]);
  });

  it("stop closes the open window, so reads already taken in are decided", async () => {
    const { h, post, clock } = await hub();
    await pushThreeWindows(post);
    clock.ms += 1000;
    await h.stop();
    expect(h.take().inputs.map((t) => t.kind === "observation" ? t.fields.notes : t.kind)).toEqual(["appeared"]);
  });

  it("an LLRP reader is paused, honestly, while the outbox is full", async () => {
    type Opts = Parameters<NonNullable<ReaderHubDeps["llrp"]>>[0];
    let feed: Opts["onReads"] = () => undefined;
    const fake = (o: Opts) => {
      feed = o.onReads;
      return {
        start: () => undefined, stop: async () => undefined,
        status: () => ({ state: "online" as const, reason: "connected", reports: 0, reads: 0, skipped: 0, lastReportMs: null, connectedAtMs: 0 }),
      };
    };
    const { h } = await hub({ push: { enabled: false, port: 0, key: KEY }, llrp: { host: "reader.local", port: 5084, antennas: [0] } }, fake);
    const busy = vi.spyOn(h, "busy").mockReturnValue(true);
    feed([{ epc: EPC, antenna: "1", rssi: -45, count: 7, readerId: "r", tsMs: null }]);
    expect(h.status().readsSeen).toBe(0);
    expect(h.status().sources[1].reason).toMatch(/paused: 7 reads dropped/);
    busy.mockRestore();
  });

  it("archives a large batch spread over days in linear time", async () => {
    const { h, dir } = await hub({ push: { enabled: false, port: 0, key: KEY } });
    const rows = Array.from({ length: 150_000 }, (_, i) => ({
      datetime_utc: `2026-12-0${1 + (i % 3)}T10:00:00Z`, epc: EPC, antenna: "1", rssi_dbm: "-50", reader_id: "r", source: "import", tid: "", count: "1",
    }));
    const started = performance.now();
    await h.archive(rows);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(readdirSync(join(dir, "raw_rfid")).sort()).toEqual(["INVTEST_20261201.csv", "INVTEST_20261202.csv", "INVTEST_20261203.csv"]);
  });
});

async function waitFor(ok: () => boolean, timeoutMs = 4000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > until) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 20));
  }
}
