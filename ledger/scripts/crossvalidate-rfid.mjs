/**
 * Cross-validate the RFID window engine against the Python reference.
 *
 * Every script in fixtures/rfid/scenarios.json is run through core/rfid.ts and
 * through the vendored reader_pipeline.WindowEngine (scripts/xval_rfid.py),
 * and the emitted observations are compared field by field: kind, EPC, zone,
 * antenna, read count, average RSSI, confidence and the window stamps.
 *
 *   node scripts/crossvalidate-rfid.mjs      exit 1 on any disagreement
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WindowEngine, formatFixed, isoUtc } from "../core/rfid.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCENARIOS = resolve(HERE, "..", "fixtures", "rfid", "scenarios.json");
const WINDOW_MS = 3000;
/** The fixture's tuning keys are the reference's config names; these are ours. */
const TUNING_NAMES = { w1: "w1", w2: "w2", hyst_n: "hysteresisWindows", margin: "hysteresisMargin", lost_s: "lostAfterSeconds", min_c: "minConfidencePoints" };

const py = spawnSync("python3", [join(HERE, "xval_rfid.py"), SCENARIOS], { encoding: "utf8" });
if (py.status !== 0) {
  console.error("reference engine failed:\n" + py.stderr);
  process.exit(1);
}
const theirs = JSON.parse(py.stdout);
const spec = JSON.parse(readFileSync(SCENARIOS, "utf8"));

function engineFor(scenario, startMs) {
  const tuning = Object.fromEntries(Object.entries(scenario.tuning ?? {}).map(([k, v]) => [TUNING_NAMES[k], v]));
  return new WindowEngine({ tuning, antennaMap: spec.zones, startMs });
}

/** One entry per 3 s window, flushed at t0 + 3 s * n: the reference tests' run_windows. */
function runWindows(scenario) {
  const t0 = spec.t0_s * 1000;
  const engine = engineFor(scenario, t0);
  const out = [];
  let t = t0;
  for (const window of scenario.windows) {
    for (const [epc, ants] of Object.entries(window)) {
      for (const [ant, [rssi, count]] of Object.entries(ants)) {
        engine.add({ epc, label: ant, rssiDbm: rssi, count, readerId: "xval" });
      }
    }
    t += WINDOW_MS;
    out.push(...engine.flush(t));
  }
  return out;
}

/** Timestamped reads on a clock that starts off any whole second. */
function runReads(scenario) {
  // Milliseconds, rounded once: the offsets are written to the millisecond.
  const start = Math.round((spec.t0_s + scenario.start_offset_s) * 1000);
  const engine = engineFor(scenario, start);
  const out = [];
  let boundary = start + WINDOW_MS;
  for (const r of [...scenario.reads].sort((a, b) => a.at - b.at)) {
    const at = start + Math.round(r.at * 1000);
    while (at >= boundary) { out.push(...engine.flush(boundary)); boundary += WINDOW_MS; }
    engine.add({ epc: r.epc, label: String(r.antenna), rssiDbm: r.rssi, count: r.count ?? 1, readerId: "xval" });
  }
  const end = start + Math.round(scenario.end_s * 1000);
  while (boundary <= end) { out.push(...engine.flush(boundary)); boundary += WINDOW_MS; }
  return out;
}

function ours(scenario) {
  const decided = scenario.reads ? runReads(scenario) : runWindows(scenario);
  return decided.map((o) => ({
    kind: o.kind, epc: o.epc, zone: o.zone, label: o.label, read_count: o.readCount,
    avg_rssi_dbm: o.avgRssiDbm === null ? null : formatFixed(o.avgRssiDbm, 1),
    confidence: formatFixed(o.confidence, 2),
    window_start_utc: isoUtc(o.windowStartMs), window_end_utc: isoUtc(o.windowEndMs),
  }));
}

/** JSON with keys sorted, so field order never reads as a disagreement. */
const canonical = (list) => JSON.stringify(list.map((o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)))));

const findings = [];
let observations = 0;
for (const scenario of spec.scenarios) {
  const a = canonical(ours(scenario));
  const b = canonical(theirs[scenario.name]);
  observations += theirs[scenario.name].length;
  const same = a === b;
  console.log(`${scenario.name.padEnd(36)} ${same ? "agree" : "DISAGREE"}`);
  if (!same) findings.push(`${scenario.name}\n    ours:      ${a}\n    reference: ${b}`);
}
console.log("");
console.log(`rfid scenarios compared : ${spec.scenarios.length} (${observations} observations)`);
console.log(`disagreements           : ${findings.length}`);
for (const f of findings) console.log("  - " + f);
process.exit(findings.length ? 1 : 0);
