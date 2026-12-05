/**
 * Cross-validate the golden scenarios against the Python reference status
 * algorithm (fixtures/reference-integ, run by scripts/xval_golden.py).
 *
 * Every directory under fixtures/golden/ is run through both engines and
 * compared field by field: status, label, location, source, confidence,
 * conflict flag, last event / time / user, the conflict queue, and the unknown
 * scans. A scenario whose expected_status.json names a `referenceDivergence`
 * is reported and skipped -- that is a deliberate, documented difference, and
 * the reason is printed so it cannot hide.
 *
 *   node scripts/crossvalidate-golden.mjs            compare; exit 1 on any disagreement
 *   node scripts/crossvalidate-golden.mjs --write    also (re)write expected_status.json from ours
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv } from "../core/csv.ts";
import { computeStatus } from "../core/status.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = resolve(HERE, "..", "fixtures", "golden");
const WRITE = process.argv.includes("--write");

const py = spawnSync("python3", [join(HERE, "xval_golden.py"), GOLDEN], { encoding: "utf8" });
if (py.status !== 0) {
  console.error("reference engine failed:\n" + py.stderr);
  process.exit(1);
}
const theirs = JSON.parse(py.stdout);
const config = JSON.parse(readFileSync(join(GOLDEN, "config.json"), "utf8"));

function load(dir) {
  const items = [];
  const events = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith(".csv")) continue;
    const rows = parseCsv(readFileSync(join(dir, f), "utf8"));
    if (f.startsWith("items_")) items.push(...rows);
    if (f.startsWith("log_")) events.push(...rows);
  }
  return { items, events };
}

const FIELDS = [
  ["status", "status"], ["status_label", "state"], ["location", "location"],
  ["source", "source"], ["confidence", "confidence"], ["conflict", "conflict"],
  ["last_event_id", "last_event_id"], ["last_seen_utc", "last_seen_utc"],
  ["last_user", "last_user"], ["description", "description"],
];

const findings = [];
let compared = 0;
let skipped = 0;
const scenarios = readdirSync(GOLDEN, { withFileTypes: true })
  .filter((d) => d.isDirectory()).map((d) => d.name).sort();

for (const name of scenarios) {
  const dir = join(GOLDEN, name);
  const { items, events } = load(dir);
  const ours = computeStatus({ items, events, config });
  const expectedPath = join(dir, "expected_status.json");
  const expected = existsSync(expectedPath) ? JSON.parse(readFileSync(expectedPath, "utf8")) : {};

  if (WRITE) {
    const descPath = join(dir, "description.txt");
    const description = expected.description
      ?? (existsSync(descPath) ? readFileSync(descPath, "utf8").trim() : "");
    if (existsSync(descPath)) rmSync(descPath);
    const out = {
      description,
      ...(expected.referenceDivergence ? { referenceDivergence: expected.referenceDivergence } : {}),
      rows: ours.rows,
      conflicts: ours.conflicts.map((c) => ({ kind: c.kind, item_id: c.item_id, event_ids: c.event_ids })),
      unknownScanCount: ours.unknownScans.length,
    };
    writeFileSync(expectedPath, JSON.stringify(out, null, 2) + "\n");
  }

  if (expected.referenceDivergence) {
    skipped++;
    console.log(`${name.padEnd(30)} SKIPPED: ${expected.referenceDivergence}`);
    continue;
  }
  const ref = theirs[name];
  const problems = [];
  const refById = new Map(ref.status.map((r) => [r.item_id, r]));
  if (ref.status.length !== ours.rows.length) {
    problems.push(`row count ours=${ours.rows.length} reference=${ref.status.length}`);
  }
  for (const row of ours.rows) {
    const t = refById.get(row.item_id);
    if (!t) { problems.push(`${row.item_id} missing from the reference`); continue; }
    for (const [mine, theirsKey] of FIELDS) {
      if (row[mine] !== t[theirsKey]) {
        problems.push(`${row.item_id}.${mine}: ours=${JSON.stringify(row[mine])} reference=${JSON.stringify(t[theirsKey])}`);
      }
    }
  }
  const q = (list) => JSON.stringify(list.map((c) => [c.kind, c.item_id, c.event_ids, c.detail]));
  if (q(ours.conflicts) !== q(ref.queue)) {
    problems.push(`queue: ours=${q(ours.conflicts)} reference=${q(ref.queue)}`);
  }
  const ourUnknowns = JSON.stringify(ours.unknownScans.map((u) => u.event_id).sort());
  const refUnknowns = JSON.stringify([...ref.unknowns].sort());
  if (ourUnknowns !== refUnknowns) problems.push(`unknowns: ours=${ourUnknowns} reference=${refUnknowns}`);

  compared++;
  console.log(`${name.padEnd(30)} ${problems.length ? "DISAGREE" : "agree"}`);
  for (const p of problems) findings.push(`${name}: ${p}`);
}

console.log("");
console.log(`golden scenarios compared : ${compared}`);
console.log(`skipped (documented)      : ${skipped}`);
console.log(`disagreements             : ${findings.length}`);
if (findings.length) {
  console.log("\nFINDINGS:");
  for (const f of findings) console.log("  - " + f);
}
process.exit(findings.length ? 1 : 0);
