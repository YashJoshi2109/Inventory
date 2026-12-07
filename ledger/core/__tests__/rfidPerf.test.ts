/**
 * Budgets for the new read paths, measured and printed (the numbers go in the
 * PR): a million raw reads through the window engine, and a 100k-event ledger
 * with RFID observations, cycle-count verdicts and corrections through status,
 * an item's history and the movement view.
 */
import { describe, expect, it } from "vitest";
import { WindowEngine } from "../rfid.ts";
import { computeStatus } from "../status.ts";
import { itemHistory, movementSummary, correctionMarks } from "../history.ts";
import { blankEventRow, blankItemRow, type EventRow, type ItemRow } from "../schema.ts";
import { formatEventId } from "../normalize.ts";

const READS = 1_000_000;
const TAGS = 500;
const READS_PER_WINDOW = 2_500;
/** A lab laptop is slower than CI; the budget leaves room for that. */
const ENGINE_BUDGET_MS = 6_000;
const LEDGER_BUDGET_MS = 6_000;

const epc = (n: number) => `E2801170${n.toString(16).toUpperCase().padStart(16, "0")}`;

describe("RFID and history performance", () => {
  it("windows a million raw reads within budget, writing only state changes", () => {
    const e = new WindowEngine({ antennaMap: { 1: "LOC-ZONE-A", 2: "LOC-ZONE-B", 3: "LOC-ZONE-C", 4: "LOC-ZONE-D" }, startMs: 0 });
    let observations = 0;
    const started = performance.now();
    for (let i = 0; i < READS; i++) {
      const tag = i % TAGS;
      // Every tag sits on its home antenna, with a weaker neighbour hearing it too.
      e.add({ epc: epc(tag), label: String(1 + ((tag + (i % 7 === 0 ? 1 : 0)) % 4)), rssiDbm: i % 7 === 0 ? -72 : -50, count: 1, readerId: "bench" });
      if ((i + 1) % READS_PER_WINDOW === 0) observations += e.flush(((i + 1) / READS_PER_WINDOW) * 3000).length;
    }
    const elapsed = performance.now() - started;
    console.log(`\n  1M raw reads, ${TAGS} tags, ${READS / READS_PER_WINDOW} windows: ${elapsed.toFixed(0)} ms, ${observations} observations`);
    expect(observations).toBe(TAGS);
    expect(elapsed).toBeLessThan(ENGINE_BUDGET_MS);
  });

  it("replays 100k mixed events through status, one item's history and movement within budget", () => {
    const items: ItemRow[] = [];
    for (let i = 0; i < 2_000; i++) {
      items.push(blankItemRow({
        event_id: `INVP-I-${String(i + 1).padStart(6, "0")}`, item_id: `ITM-P-${String(i + 1).padStart(4, "0")}`,
        action: "add", description: `Item ${i}`, serial_number: `T-${String(i).padStart(4, "0")}`, epc: epc(i),
        user: "bench", datetime_utc: "2026-12-01T00:00:00Z",
      }));
    }
    const events: EventRow[] = [];
    const base = Date.UTC(2026, 11, 1, 1, 0, 0);
    for (let i = 0; i < 100_000; i++) {
      const item = i % 2_000;
      const t = new Date(base + i * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      const kind = i % 10;
      const row: Record<string, string> = kind < 6
        ? { event_type: "gtin", value: `T-${String(item).padStart(4, "0")}`, location_context: "LOC-BACK-A1", command_context: "place" }
        : kind < 9
          ? { event_type: "observation", value: epc(item), location_context: kind === 8 ? "LOC-ZONE-B" : "LOC-BACK-A1", reader_id: "r", antenna_id: "1", confidence: "0.6", notes: kind === 8 ? "moved" : "appeared" }
          : { event_type: "command", value: `ITM-P-${String(item + 1).padStart(4, "0")}`, location_context: "LOC-BACK-A1", command_context: "missing" };
      events.push(blankEventRow({ event_id: formatEventId("INVP", i + 1), device_id: "INVP", seq: String(i + 1), user: "bench", datetime_utc: t, ...row }));
    }
    for (let i = 0; i < 500; i++) {
      events.push(blankEventRow({
        event_id: formatEventId("INVP", 100_001 + i), device_id: "INVP", seq: String(100_001 + i), user: "admin",
        datetime_utc: new Date(base + (100_001 + i) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
        event_type: "correction", value: formatEventId("INVP", i * 7 + 1), command_context: "void", notes: "bench",
      }));
    }
    const started = performance.now();
    const status = computeStatus({ items, events, config: { ambiguitySeconds: 10, locations: {} } });
    const t1 = performance.now();
    const history = itemHistory(items, events, "ITM-P-0001");
    const t2 = performance.now();
    const movement = movementSummary(items, events, 50);
    const marks = correctionMarks(events);
    const t3 = performance.now();
    console.log(`  100.5k events: status ${(t1 - started).toFixed(0)} ms, history ${(t2 - t1).toFixed(0)} ms, movement+marks ${(t3 - t2).toFixed(0)} ms`);
    expect(status.rows).toHaveLength(2_000);
    expect(history.entries.length).toBeGreaterThan(40);
    expect(movement.observations).toBeGreaterThan(20_000);
    expect(Object.keys(marks)).toHaveLength(500);
    expect(t3 - started).toBeLessThan(LEDGER_BUDGET_MS);
  });
});
