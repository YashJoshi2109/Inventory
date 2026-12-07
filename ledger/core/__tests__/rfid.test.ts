/**
 * The RFID pipeline against TEAM_INSTRUCTIONS_RFID.md section 3, ported from
 * the reference's tests/test_reader_pipeline.py (windowing, the Confidence
 * Score, hysteresis, lost, volume). The clock is the argument to flush(), so
 * an hour of reads from sixty tags runs in well under a second.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_RFID_TUNING, WindowEngine, antennaLabel, confidenceScore, formatFixed, normalizeAntenna,
  normalizedConfidence, validateAntennaMap, validateTuning, zoneFor,
  type Observation, type RfidTuning,
} from "../rfid.ts";
import { observationFields } from "../rfidImport.ts";

const ZONES = { 1: "LOC-ZONE-A", 2: "LOC-ZONE-B", 3: "LOC-ZONE-C", 4: "LOC-ZONE-D" } as const;
const T0 = 1_800_000_000_000;
const WINDOW_MS = 3000;
const epc = (n: number) => `A02A061028A202123A02${n.toString(16).toUpperCase().padStart(4, "0")}`;

type Script = Record<string, Record<string, [number, number]>>[];

function engine(tuning: Partial<RfidTuning> = {}) {
  return new WindowEngine({ antennaMap: ZONES, startMs: T0, tuning });
}

/** One entry per window: {epc: {antenna: [rssi, count]}}. Returns every observation. */
function run(e: WindowEngine, script: Script, start = T0): { out: Observation[]; end: number } {
  const out: Observation[] = [];
  let t = start;
  for (const window of script) {
    for (const [tag, ants] of Object.entries(window)) {
      for (const [ant, [rssi, count]] of Object.entries(ants)) {
        e.add({ epc: tag, label: ant, rssiDbm: rssi, count, readerId: "impinj-r700-lab01" });
      }
    }
    t += WINDOW_MS;
    out.push(...e.flush(t));
  }
  return { out, end: t };
}

const kinds = (o: Observation[]) => o.map((x) => x.kind);

describe("confidence score", () => {
  it("is C = w1*RC + w2*(RSSI_avg + 90) with the book's default weights", () => {
    expect(confidenceScore(10, -60, DEFAULT_RFID_TUNING.w1, DEFAULT_RFID_TUNING.w2)).toBeCloseTo(0.1 * 10 + 1.5 * 30);
    expect(confidenceScore(10, -60, 1.0, 0.5)).toBeCloseTo(10 + 15);
  });

  it("uses the configured weights: read count can outvote a stronger antenna", () => {
    const tag = epc(1);
    const heavy = run(engine({ w1: 1.0, w2: 1.5 }), [{ [tag]: { 1: [-55, 2], 2: [-58, 40] } }]).out;
    expect(heavy[0].zone).toBe("LOC-ZONE-B");
    const book = run(engine(), [{ [tag]: { 1: [-45, 2], 2: [-70, 40] } }]).out;
    expect(book[0].zone).toBe("LOC-ZONE-A");
  });

  it("averages RSSI weighted by read count within a window", () => {
    const e = engine();
    e.add({ epc: epc(2), label: "1", rssiDbm: -40, count: 3, readerId: "r" });
    e.add({ epc: epc(2), label: "1", rssiDbm: -60, count: 1, readerId: "r" });
    const [o] = e.flush(T0 + WINDOW_MS);
    expect(o.readCount).toBe(4);
    expect(o.avgRssiDbm).toBeCloseTo(-45);
    expect(o.points).toBeCloseTo(0.1 * 4 + 1.5 * 45);
    expect(o.confidence).toBeCloseTo(normalizedConfidence(o.points, 140));
  });

  it("drops a window below the noise floor: a multipath ghost makes no claim", () => {
    const { out } = run(engine(), [{ [epc(3)]: { 1: [-88, 1] } }]);
    expect(out).toEqual([]);
  });
});

describe("windowing", () => {
  it("aggregates per (EPC, antenna) and closes on the given clock, stamping the window", () => {
    const { out } = run(engine(), [{ [epc(4)]: { 2: [-50, 5] } }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "appeared", zone: "LOC-ZONE-B", label: "2", readCount: 5, windowStartMs: T0, windowEndMs: T0 + WINDOW_MS });
  });

  it("keeps the reads of different tags apart", () => {
    const { out } = run(engine(), [{ [epc(5)]: { 1: [-50, 5] }, [epc(6)]: { 3: [-50, 5] } }]);
    expect(out.map((o) => [o.epc, o.zone])).toEqual([[epc(5), "LOC-ZONE-A"], [epc(6), "LOC-ZONE-C"]]);
  });
});

describe("hysteresis", () => {
  const TAG = epc(0x10);
  const at = (ant: number, rssi = -45, count = 8) => ({ [TAG]: { [ant]: [rssi, count] as [number, number] } });

  it("emits once when a tag appears, however long it stays", () => {
    expect(kinds(run(engine(), Array(20).fill(at(1))).out)).toEqual(["appeared"]);
  });

  it("a flip-flopping tag emits nothing beyond its appearance", () => {
    const script = [at(1), ...Array(30).fill([at(2), at(2), at(1)]).flat()];
    expect(kinds(run(engine(), script).out)).toEqual(["appeared"]);
  });

  it("a held move emits exactly once, on the Nth window", () => {
    const e = engine();
    const first = run(e, [at(1), at(1), at(1), at(3), at(3)]);
    expect(kinds(first.out)).toEqual(["appeared"]);
    const third = run(e, [at(3)], first.end);
    expect(kinds(third.out)).toEqual(["moved"]);
    expect(third.out[0].zone).toBe("LOC-ZONE-C");
    expect(kinds(run(e, Array(10).fill(at(3)), third.end).out)).toEqual([]);
  });

  it("honours a configured N", () => {
    const e = engine({ hysteresisWindows: 5 });
    const { out } = run(e, [at(1), ...Array(4).fill(at(2))]);
    expect(kinds(out)).toEqual(["appeared"]);
    expect(kinds(run(e, [at(2)], T0 + 5 * WINDOW_MS).out)).toEqual(["moved"]);
  });

  it("a win inside the margin is not a move", () => {
    const close = [{ [TAG]: { 1: [-50, 8] as [number, number] } },
      ...Array(20).fill({ [TAG]: { 1: [-50, 8], 2: [-48.5, 8] } })];
    expect(kinds(run(engine(), close).out)).toEqual(["appeared"]);
    const clear = [{ [TAG]: { 1: [-50, 8] as [number, number] } },
      ...Array(3).fill({ [TAG]: { 1: [-50, 8], 2: [-40, 8] } })];
    expect(kinds(run(engine(), clear).out)).toEqual(["appeared", "moved"]);
  });

  it("a silent window breaks the run: N must be consecutive", () => {
    const { out } = run(engine({ lostAfterSeconds: 600 }), [at(1), at(2), {}, at(2), {}, at(2), {}, {}]);
    expect(kinds(out)).toEqual(["appeared"]);
  });

  it("is lost after the dwell, keeps the antenna, invents no RSSI, and re-appears", () => {
    const e = engine({ lostAfterSeconds: 30 });
    const quiet = run(e, [at(4), ...Array(9).fill({})]);
    expect(kinds(quiet.out)).toEqual(["appeared"]);
    const later = run(e, [{}, {}], quiet.end);
    expect(kinds(later.out)).toEqual(["lost"]);
    expect(later.out[0]).toMatchObject({ label: "4", avgRssiDbm: null, zone: "", readCount: 0, readerId: "impinj-r700-lab01" });
    expect(kinds(run(e, [at(1)], later.end + 60_000).out)).toEqual(["appeared"]);
  });

  it("is deterministic: the same script gives the same observations", () => {
    const script = [at(1), at(2), at(2), at(2), {}, at(3)];
    expect(run(engine(), script).out).toEqual(run(engine(), script).out);
  });
});

describe("formatFixed rounds as the reference's f-strings do (review finding 5)", () => {
  it("ties go to even, and a value just under a tie stays under", () => {
    expect([formatFixed(0.125, 2), formatFixed(0.375, 2), formatFixed(0.295, 2), formatFixed(2.5, 0), formatFixed(3.5, 0)])
      .toEqual(["0.12", "0.38", "0.29", "2", "4"]);
    expect([formatFixed(-54.25, 1), formatFixed(-54.35, 1), formatFixed(-0.04, 1), formatFixed(-71, 1)])
      .toEqual(["-54.2", "-54.4", "-0.0", "-71.0"]);
    expect(formatFixed(1, 2)).toBe("1.00");
  });

  it("an observation whose confidence is an exact tie is written as the reference writes it", () => {
    // C = 0.1 * 10 + 1.5 * (-79 + 90) = 17.5 points; 17.5 / 140 = 0.125 exactly.
    const e = engine();
    e.add({ epc: epc(5), label: "1", rssiDbm: -79, count: 10, readerId: "r" });
    const [o] = e.flush(T0 + WINDOW_MS);
    expect(o.confidence).toBe(0.125);
    expect(observationFields(o).confidence).toBe("0.12");
  });
});

describe("bounded memory and release (review findings 9, 10)", () => {
  it("forgets a lost tag after two more dwells of silence; a returning tag appears again", () => {
    const e = engine({ lostAfterSeconds: 9 });
    const quiet = run(e, [{ [epc(1)]: { 1: [-45, 8] } }, ...Array(4).fill({})]);
    expect(kinds(quiet.out)).toEqual(["appeared", "lost"]);
    expect(e.stats().tagsTracked).toBe(1);
    const later = run(e, Array(7).fill({}), quiet.end);
    expect(later.out).toEqual([]);
    expect(e.stats().tagsTracked).toBe(0);
    expect(kinds(run(e, [{ [epc(1)]: { 1: [-45, 8] } }], later.end).out)).toEqual(["appeared"]);
  });

  it("release reports every present tag lost and forgets them all", () => {
    const e = engine();
    run(e, [{ [epc(1)]: { 1: [-45, 8] }, [epc(2)]: { 2: [-45, 8] } }]);
    const out = e.release(T0 + 4000);
    expect(out.map((o) => [o.kind, o.epc, o.zone, o.avgRssiDbm])).toEqual([["lost", epc(1), "", null], ["lost", epc(2), "", null]]);
    expect(e.stats().tagsTracked).toBe(0);
  });
});

describe("volume: one hour, sixty tags", () => {
  it("writes only state changes, bounded, while every read is counted", () => {
    // A seeded generator: reproducible, and no Math.random in a test of a pure engine.
    let seed = 20261205;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    const uniform = (a: number, b: number) => a + (b - a) * rand();
    const int = (a: number, b: number) => Math.floor(uniform(a, b + 1));

    const e = engine();
    const tags = Array.from({ length: 60 }, (_, i) => epc(i));
    const stationary = tags.slice(0, 38);
    const between = tags.slice(38, 48);
    const flippers = tags.slice(48, 53);
    const movers = tags.slice(53, 58);
    const leavers = tags.slice(58, 60);
    const home = new Map(tags.map((t, i) => [t, 1 + (i % 4)]));
    const out: Observation[] = [];
    let total = 0;
    const read = (tag: string, ant: number, rssi: number, count: number) => {
      total += count;
      e.add({ epc: tag, label: String(ant), rssiDbm: rssi, count, readerId: "sim" });
    };
    const windows = 3600 / 3;
    for (let w = 0; w < windows; w++) {
      const minute = (w * 3) / 60;
      for (const t of stationary) {
        const h = home.get(t)!;
        read(t, h, -50 + uniform(-3, 3), int(4, 10));
        read(t, 1 + (h % 4), -72 + uniform(-3, 3), int(1, 3));
      }
      for (const t of between) { read(t, 1, -60 + uniform(-1.5, 1.5), int(5, 8)); read(t, 2, -60 + uniform(-1.5, 1.5), int(5, 8)); }
      for (const t of flippers) read(t, w % 2 === 0 ? 1 : 2, -45, 8);
      for (const t of movers) read(t, minute < 20 ? 1 : 3, -48 + uniform(-2, 2), 8);
      leavers.forEach((t, i) => { if (minute < 40 || (i === 0 && minute >= 50)) read(t, 4, -50, 6); });
      out.push(...e.flush(T0 + (w + 1) * WINDOW_MS));
    }
    expect(out.filter((o) => o.kind === "appeared")).toHaveLength(60 + 1);
    expect(out.filter((o) => o.kind === "moved").map((o) => o.epc).sort()).toEqual([...movers].sort());
    expect(out.filter((o) => o.kind === "lost")).toHaveLength(leavers.length);
    expect(out.length).toBeLessThanOrEqual(2 * tags.length);
    expect(total).toBeGreaterThan(1000 * out.length);
    expect(e.stats().windowsClosed).toBe(windows);
    expect(e.stats().readsSeen).toBe(total);
  });
});

describe("properties over random scripts", () => {
  it("for any read pattern: appear/lost alternate, a move changes zone, and moves are at most windows/N", () => {
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    for (let trial = 0; trial < 200; trial++) {
      const n = 1 + Math.floor(rand() * 4);
      const e = engine({ hysteresisWindows: n, lostAfterSeconds: 9 });
      const tag = epc(trial);
      const script: Script = Array.from({ length: 60 }, () => {
        if (rand() < 0.2) return {};
        const ant = 1 + Math.floor(rand() * 3);
        return { [tag]: { [ant]: [-40 - rand() * 40, 1 + Math.floor(rand() * 10)] as [number, number] } };
      });
      const { out } = run(e, script);
      let present = false;
      let zone = "";
      for (const o of out) {
        if (o.kind === "appeared") { expect(present).toBe(false); present = true; zone = o.zone; }
        if (o.kind === "lost") { expect(present).toBe(true); present = false; }
        if (o.kind === "moved") { expect(present).toBe(true); expect(o.zone).not.toBe(zone); zone = o.zone; }
      }
      expect(out.filter((o) => o.kind === "moved").length).toBeLessThanOrEqual(Math.floor(script.length / n));
    }
  });
});

describe("antennas and zones", () => {
  it("normalizes every spelling of a port", () => {
    expect(["ANT-01", "Antenna 1", "01", 1, "1"].map((v) => normalizeAntenna(v))).toEqual(["1", "1", "1", "1", "1"]);
    expect(normalizeAntenna("")).toBe("1");
  });

  it("keys by reader when the map names it, most specific wins", () => {
    const map = { "1": "LOC-ZONE-A", "impinj-xspan": "LOC-ZONE-C", "impinj-r720/9": "LOC-ZONE-B" };
    expect(antennaLabel(map, "Impinj-XSpan", "2")).toBe("impinj-xspan/2");
    expect(zoneFor(map, "impinj-xspan/2")).toBe("LOC-ZONE-C");
    expect(zoneFor(map, antennaLabel(map, "impinj-r720", "9"))).toBe("LOC-ZONE-B");
    expect(antennaLabel(map, "other-reader", "1")).toBe("1");
    expect(zoneFor(map, "7")).toBeNull();
  });

  it("an unmapped antenna is located as antenna-<label> and reported, never as a place", () => {
    const e = new WindowEngine({ antennaMap: { 1: "LOC-ZONE-A" }, startMs: T0 });
    e.add({ epc: epc(9), label: "7", rssiDbm: -45, count: 8, readerId: "r" });
    const [o] = e.flush(T0 + WINDOW_MS);
    expect(o.zone).toBe("antenna-7");
    expect(e.unmappedAntennas()).toEqual(["7"]);
  });

  it("refuses a map naming a place the station does not know", () => {
    expect(validateAntennaMap({ 1: "LOC-ZONE-A" }, ["LOC-ZONE-A"])).toEqual([]);
    expect(validateAntennaMap({ 1: "Zone A (Battery)" }, ["LOC-ZONE-A"])[0]).toMatch(/not a location code/);
    expect(validateAntennaMap({ "a b": "LOC-ZONE-A" }, ["LOC-ZONE-A"])[0]).toMatch(/not a port/);
  });
});

describe("tuning", () => {
  it("the defaults are TEAM_INSTRUCTIONS_RFID.md's", () => {
    expect(DEFAULT_RFID_TUNING).toMatchObject({ w1: 0.1, w2: 1.5, windowSeconds: 3, hysteresisWindows: 3, hysteresisMargin: 0.15, lostAfterSeconds: 30 });
    expect(validateTuning(DEFAULT_RFID_TUNING)).toEqual([]);
  });

  it("refuses a tuning that cannot work, and the engine will not start on one", () => {
    expect(validateTuning({ ...DEFAULT_RFID_TUNING, hysteresisWindows: 0 })).toHaveLength(1);
    expect(validateTuning({ ...DEFAULT_RFID_TUNING, lostAfterSeconds: 2 })).toHaveLength(1);
    expect(validateTuning({ ...DEFAULT_RFID_TUNING, w1: 0, w2: 0 })).toHaveLength(1);
    expect(() => engine({ windowSeconds: 0 })).toThrow(/tuning refused/);
  });
});
