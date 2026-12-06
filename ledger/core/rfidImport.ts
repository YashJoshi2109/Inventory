/**
 * Handheld batch files, and the ledger rows the RFID pipeline writes.
 *
 * Two export formats the lab's handhelds produce (TEAM_INSTRUCTIONS_RFID.md
 * section 4: "the Zebra/ItemTest CSV parsers ... genuinely work"):
 *
 *   Zebra MC3300R summary   free text, then a `none,TAG,COUNT,RSSI` header and
 *                           one row per tag: a total read count and an RSSI,
 *                           no time and no antenna
 *   Impinj ItemTest         `//` comment lines, then a header naming at least
 *                           Timestamp, EPC, Antenna and RSSI, one row per read
 *
 * The reference (reader_pipeline.py) skips a row it cannot read without a
 * word. Here every refusal carries its line number, so the person holding the
 * handheld can find it, and a file with no usable row is an error rather than
 * an empty success.
 *
 * Batch provenance follows TEAM_INSTRUCTIONS_RFID.md section 4: every row is
 * attributed to the operator who ran the scan session.
 */
import type { EventColumn } from "./schema.ts";
import { FUTURE_ALLOWANCE_MS } from "./status.ts";
import { looksLikeEpc } from "./epc.ts";
import {
  DEFAULT_RFID_TUNING, RSSI_MAX_DBM, RSSI_MIN_DBM, WindowEngine, antennaLabel, checkAntenna, confidenceScore, formatFixed,
  isoUtc, normalizeAntenna, normalizedConfidence, splitAntennaLabel,
  type AntennaMap, type Observation, type RfidTuning,
} from "./rfid.ts";

export type BatchFormat = "zebra" | "itemtest";

/** One read from a file, before windowing. */
export interface BatchRead {
  /** 1-based line in the file, for error messages and the raw archive. */
  line: number;
  epc: string;
  /** Port, normalized; "" for a Zebra summary, which has no antenna. */
  antenna: string;
  rssiDbm: number;
  count: number;
  /** Epoch ms, or null when the format carries no time (Zebra). */
  tsMs: number | null;
  tid: string;
}

export interface BatchProblem { line: number; message: string }

export interface BatchParse {
  format: BatchFormat | "unknown";
  reads: BatchRead[];
  problems: BatchProblem[];
}

/** Lines a file may hold before it is refused as not a handheld export. */
export const MAX_BATCH_LINES = 500_000;

const ZEBRA_HEADER = ["TAG", "COUNT", "RSSI"];
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

function cellsOf(line: string): string[] {
  return line.split(",").map((c) => c.trim());
}

function readRssi(raw: string): number | string {
  if (raw === "") return "no RSSI (a read without one is refused, never given one)";
  const v = Number(raw);
  if (!Number.isFinite(v)) return `RSSI '${raw}' is not a number`;
  if (v < RSSI_MIN_DBM || v > RSSI_MAX_DBM) return `RSSI ${v} dBm is outside ${RSSI_MIN_DBM}..${RSSI_MAX_DBM}`;
  return v;
}

/** ISO-8601 with a zone, to epoch ms; NaN otherwise. A zoneless time is ambiguous and refused. */
export function parseReadTimestamp(raw: string): number {
  const s = raw.trim();
  return ISO_TS.test(s) ? Date.parse(s) : Number.NaN;
}

export function parseZebra(text: string): BatchParse {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const reads: BatchRead[] = [];
  const problems: BatchProblem[] = [];
  let inTable = false;
  lines.forEach((raw, i) => {
    const line = i + 1;
    const cells = cellsOf(raw);
    if (!inTable) {
      if (cells.length >= 4 && cells.slice(1, 4).map((c) => c.toUpperCase()).join() === ZEBRA_HEADER.join()) inTable = true;
      return;
    }
    if (!raw.trim()) return;
    if (cells.length < 4) { problems.push({ line, message: "expected 4 columns: none,TAG,COUNT,RSSI" }); return; }
    const epc = cells[1].toUpperCase();
    if (!looksLikeEpc(epc)) { problems.push({ line, message: `'${cells[1]}' is not a 24-hex-digit EPC` }); return; }
    const count = Number(cells[2]);
    if (!Number.isInteger(count) || count < 1) { problems.push({ line, message: `COUNT '${cells[2]}' is not a whole number of reads` }); return; }
    const rssi = readRssi(cells[3]);
    if (typeof rssi === "string") { problems.push({ line, message: rssi }); return; }
    reads.push({ line, epc, antenna: "", rssiDbm: rssi, count, tsMs: null, tid: "" });
  });
  if (!inTable) problems.push({ line: 0, message: "no 'none,TAG,COUNT,RSSI' header: not a Zebra MC3300R summary export" });
  return { format: "zebra", reads, problems };
}

export function parseItemTest(text: string): BatchParse {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const reads: BatchRead[] = [];
  const problems: BatchProblem[] = [];
  let cols: Record<string, number> | null = null;
  lines.forEach((raw, i) => {
    const line = i + 1;
    if (!raw.trim() || raw.startsWith("//")) return;
    const cells = cellsOf(raw);
    if (!cols) {
      const upper = cells.map((c) => c.toUpperCase());
      if (upper.includes("EPC") && upper.includes("RSSI")) {
        cols = Object.fromEntries(upper.map((c, idx) => [c, idx]));
        for (const need of ["TIMESTAMP", "EPC", "ANTENNA", "RSSI"]) {
          if (cols[need] === undefined) problems.push({ line, message: `header has no ${need} column` });
        }
      }
      return;
    }
    const at = (name: string) => (cols && cols[name] !== undefined ? cells[cols[name]] ?? "" : "");
    const epc = at("EPC").toUpperCase();
    if (!looksLikeEpc(epc)) { problems.push({ line, message: `'${at("EPC")}' is not a 24-hex-digit EPC` }); return; }
    const tsMs = parseReadTimestamp(at("TIMESTAMP"));
    if (!Number.isFinite(tsMs)) {
      problems.push({ line, message: `timestamp '${at("TIMESTAMP")}' is not ISO-8601 with a time zone` });
      return;
    }
    const rssi = readRssi(at("RSSI"));
    if (typeof rssi === "string") { problems.push({ line, message: rssi }); return; }
    const ant = at("ANTENNA");
    if (!ant) { problems.push({ line, message: "no antenna: a read cannot be located without one" }); return; }
    reads.push({ line, epc, antenna: normalizeAntenna(ant), rssiDbm: rssi, count: 1, tsMs, tid: at("TID").toUpperCase() });
  });
  if (!cols) problems.push({ line: 0, message: "no header naming EPC and RSSI: not an Impinj ItemTest export" });
  return { format: "itemtest", reads, problems };
}

/** Pick the parser by the file's own header, the way the reference does. */
export function parseBatch(text: string): BatchParse {
  const lineCount = text.split("\n").length;
  if (lineCount > MAX_BATCH_LINES) {
    return { format: "unknown", reads: [], problems: [{ line: 0, message: `${lineCount} lines is more than the ${MAX_BATCH_LINES} a handheld export holds` }] };
  }
  if (text.replace(/ /g, "").toUpperCase().includes("TAG,COUNT,RSSI")) return parseZebra(text);
  const it = parseItemTest(text);
  if (it.reads.length || it.problems.some((p) => p.line > 0)) return it;
  return {
    format: "unknown", reads: [],
    problems: [{ line: 0, message: "not a Zebra MC3300R summary or an Impinj ItemTest export" }],
  };
}

// -- handheld scan metadata ------------------------------------------------

/**
 * What a handheld reader (the RP902 bridge) knows about one trigger pull,
 * kept on the scan row instead of being dropped (requirements gap 9). Every
 * field is optional; any that is present is checked, and a bad one refuses the
 * scan rather than writing a column nobody can trust.
 */
export interface HandheldFields {
  reader_id?: string;
  antenna_id?: string | number;
  /** The tag's TID. The contract has no column for it, so it is written as `tid=` in notes. */
  tid?: string;
  avg_rssi_dbm?: string | number;
  read_count?: string | number;
  window_start_utc?: string;
  window_end_utc?: string;
}

const READER_ID = /^[A-Za-z0-9._:/-]{1,64}$/;
const TID_HEX = /^[0-9A-F]{8,64}$/;

/** HandheldFields as contract columns plus the notes fragment for the TID. Throws on a bad field. */
export function handheldColumns(h: HandheldFields | undefined): { columns: Partial<Record<EventColumn, string>>; tidNote: string } {
  if (!h) return { columns: {}, tidNote: "" };
  const columns: Partial<Record<EventColumn, string>> = {};
  const has = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== "";
  if (has(h.reader_id)) {
    const r = String(h.reader_id).trim();
    if (!READER_ID.test(r)) throw new Error(`reader_id '${r}' must be 1-64 letters, digits or . _ : / -`);
    columns.reader_id = r;
  }
  if (has(h.antenna_id)) columns.antenna_id = checkAntenna(h.antenna_id);
  if (has(h.avg_rssi_dbm)) {
    const v = readRssi(String(h.avg_rssi_dbm).trim());
    if (typeof v === "string") throw new Error(`avg_rssi_dbm: ${v}`);
    columns.avg_rssi_dbm = formatFixed(v, RSSI_DECIMALS);
  }
  if (has(h.read_count)) {
    const n = Number(h.read_count);
    if (!Number.isInteger(n) || n < 1) throw new Error(`read_count '${h.read_count}' must be a whole number of reads`);
    columns.read_count = String(n);
  }
  const stamp = (name: "window_start_utc" | "window_end_utc") => {
    if (!has(h[name])) return null;
    const ms = parseReadTimestamp(String(h[name]));
    if (!Number.isFinite(ms)) throw new Error(`${name} '${h[name]}' is not ISO-8601 with a time zone`);
    columns[name] = isoUtc(ms);
    return ms;
  };
  const start = stamp("window_start_utc");
  const end = stamp("window_end_utc");
  if (start !== null && end !== null && end < start) throw new Error("window_end_utc is before window_start_utc");
  let tidNote = "";
  if (has(h.tid)) {
    const tid = String(h.tid).trim().toUpperCase();
    if (!TID_HEX.test(tid)) throw new Error(`tid '${h.tid}' must be 8-64 hexadecimal digits`);
    tidNote = `tid=${tid}`;
  }
  return { columns, tidNote };
}

// -- ledger rows -----------------------------------------------------------

/** An event row's fields before the store gives it event_id, device_id, seq and datetime. */
export type EventFields = Partial<Record<EventColumn, string>> & { event_type: string; value: string };

/** Raw RFID archive columns (manual section 2.4), the reference's RAW_COLS. */
export const RAW_RFID_COLUMNS = ["datetime_utc", "epc", "antenna", "rssi_dbm", "reader_id", "source", "tid", "count"] as const;
export type RawRfidRow = Record<(typeof RAW_RFID_COLUMNS)[number], string>;

/** Decimal places the ledger writes, matching the reference's emit_observation. */
const RSSI_DECIMALS = 1;
const CONFIDENCE_DECIMALS = 2;

/**
 * The canonical `observation` row for one engine decision (manual section
 * 2.2). `user` is blank for a fixed reader and the operator's name for a
 * handheld batch. A lost row has no RSSI and an empty location: nothing was
 * heard, so nothing is invented.
 */
export function observationFields(obs: Observation, opts: { user?: string; notes?: string } = {}): EventFields {
  const { readerId, port } = splitAntennaLabel(obs.label);
  return {
    event_type: "observation",
    value: obs.epc,
    // When it happened: the end of the window that decided it. A row written
    // later (an import, an outbox drained after a restart) must not outrank a
    // newer scan in the deterministic order.
    datetime_utc: isoUtc(obs.windowEndMs),
    user: opts.user ?? "",
    location_context: obs.zone,
    command_context: "",
    reader_id: obs.readerId || readerId || "",
    antenna_id: port,
    avg_rssi_dbm: obs.avgRssiDbm === null ? "" : formatFixed(obs.avgRssiDbm, RSSI_DECIMALS),
    read_count: String(obs.readCount),
    window_start_utc: isoUtc(obs.windowStartMs),
    window_end_utc: isoUtc(obs.windowEndMs),
    confidence: formatFixed(obs.confidence, CONFIDENCE_DECIMALS),
    notes: opts.notes ?? obs.kind,
  };
}

export function rawRow(r: { tsMs: number; epc: string; antenna: string; rssiDbm: number; readerId: string; source: string; tid?: string; count: number }): RawRfidRow {
  return {
    datetime_utc: isoUtc(r.tsMs), epc: r.epc, antenna: r.antenna, rssi_dbm: String(r.rssiDbm),
    reader_id: r.readerId, source: r.source, tid: r.tid ?? "", count: String(r.count),
  };
}

export interface BatchPlan {
  format: BatchFormat;
  /** Rows to append to the event log, in order. */
  observations: EventFields[];
  /** Rows for the local raw archive; never merged into the log. */
  raw: RawRfidRow[];
  rawReads: number;
  tags: number;
  moves: number;
  /** Antennas that located reads but are not in the antenna map. */
  unmappedAntennas: string[];
  /** Reads left out while planning (a time far from the rest of the session), by line. */
  problems: BatchProblem[];
}

/**
 * How far a read's time may sit from the middle of its session. A handheld
 * session lasts minutes; a read hours or years away is a clock or export
 * fault, and replaying the gap would only invent a lost and an appeared.
 */
export const MAX_SESSION_SPREAD_MS = 24 * 60 * 60 * 1000;

/** A file nothing can be imported from, with the line-numbered reasons. */
export class BatchRefusedError extends Error {
  constructor(message: string, readonly problems: BatchProblem[]) {
    super(message);
    this.name = "BatchRefusedError";
  }
}

export interface BatchOptions {
  operator: string;
  /** Who/what read the tags, e.g. zebra-mc3300r-02. Defaults to the format's handheld. */
  readerId?: string;
  /**
   * Where the operator stood. Required for a Zebra summary (it has no antenna
   * to locate by); when given for ItemTest it overrides the antenna map, so a
   * whole file is placed in one zone.
   */
  zone?: string;
  antennaMap: AntennaMap;
  tuning?: Partial<RfidTuning>;
  /** When the import ran: the window stamp of a Zebra summary, which has no time of its own. */
  nowMs: number;
}

export const DEFAULT_BATCH_READER: Readonly<Record<BatchFormat, string>> = Object.freeze({
  zebra: "zebra-mc3300r",
  itemtest: "impinj-itemtest",
});

/**
 * Turn a parsed file into ledger rows.
 *
 * ItemTest reads carry time and antenna, so they are replayed through the
 * same WindowEngine as a live reader, on the file's own clock: a tag carried
 * from one antenna to another during the session produces `appeared` then
 * `moved`, exactly as it would live. The end of the file is not silence, so
 * the final window is closed at the last read and nothing is reported lost
 * merely because the session stopped.
 *
 * A Zebra summary has neither, so each tag gets one observation at the
 * operator's zone, scored from its total reads (the reference's behaviour).
 */
export function planBatch(parse: BatchParse, opts: BatchOptions): BatchPlan {
  if (parse.format === "unknown") throw new Error(parse.problems[0]?.message ?? "unrecognised file");
  if (!opts.operator.trim()) throw new Error("an import needs the operator's name: who ran the scan session");
  if (!parse.reads.length) throw new Error("no usable reads in the file");
  const tuning = { ...DEFAULT_RFID_TUNING, ...opts.tuning };
  const readerId = (opts.readerId ?? "").trim() || DEFAULT_BATCH_READER[parse.format];
  const user = opts.operator.trim();
  const zone = (opts.zone ?? "").trim().toUpperCase();
  const source = parse.format;

  if (parse.format === "zebra") {
    if (!zone) throw new Error("a Zebra summary has no antenna: choose the zone the operator scanned");
    const raw = parse.reads.map((r) => rawRow({ tsMs: opts.nowMs, epc: r.epc, antenna: "", rssiDbm: r.rssiDbm, readerId, source, count: r.count }));
    const agg = new Map<string, { count: number; rssiSum: number }>();
    for (const r of parse.reads) {
      const a = agg.get(r.epc) ?? { count: 0, rssiSum: 0 };
      a.count += r.count; a.rssiSum += r.rssiDbm * r.count;
      agg.set(r.epc, a);
    }
    const observations: EventFields[] = [];
    for (const [epc, a] of agg) {
      const avg = a.rssiSum / a.count;
      const points = confidenceScore(a.count, avg, tuning.w1, tuning.w2);
      observations.push(observationFields({
        kind: "appeared", epc, zone, points,
        confidence: normalizedConfidence(points, tuning.confidenceFullScalePoints),
        readCount: a.count, avgRssiDbm: avg, label: "", readerId,
        windowStartMs: opts.nowMs, windowEndMs: opts.nowMs,
      }, { user, notes: "batch:zebra" }));
    }
    return { format: "zebra", observations, raw, rawReads: parse.reads.length, tags: agg.size, moves: 0, unmappedAntennas: [], problems: [] };
  }

  const sorted = [...parse.reads].sort((a, b) => (a.tsMs ?? 0) - (b.tsMs ?? 0) || a.line - b.line);
  const median = sorted[Math.floor(sorted.length / 2)].tsMs ?? opts.nowMs;
  const problems: BatchProblem[] = [];
  const reads = sorted.filter((r) => {
    if (r.tsMs !== null && r.tsMs > opts.nowMs + FUTURE_ALLOWANCE_MS) {
      problems.push({ line: r.line, message: `time ${isoUtc(r.tsMs)} is in the future: the handheld's clock is ahead; left out` });
      return false;
    }
    const far = r.tsMs !== null && Math.abs(r.tsMs - median) > MAX_SESSION_SPREAD_MS;
    if (far) problems.push({ line: r.line, message: `time ${isoUtc(r.tsMs ?? 0)} is more than 24 h from the rest of the session; left out` });
    return !far;
  });
  if (!reads.length) throw new BatchRefusedError("no usable reads in the file: every read was left out", problems);
  const map: AntennaMap = zone ? Object.fromEntries(reads.map((r) => [r.antenna, zone])) : opts.antennaMap;
  const firstMs = reads[0].tsMs ?? opts.nowMs;
  const windowMs = tuning.windowSeconds * 1000;
  const engine = new WindowEngine({ tuning, antennaMap: map, startMs: firstMs });
  const decided: Observation[] = [];
  let boundary = firstMs + windowMs;
  for (const r of reads) {
    const ts = r.tsMs ?? firstMs;
    if (ts >= boundary) {
      // Close the window that holds reads, then, across any silence, close one
      // empty window ending where this read's window starts. That one flush
      // does everything walking the empty windows one by one would: it breaks
      // a candidate's run and reports a tag silent past the dwell as lost. It
      // costs the same for a minute of silence as for a year.
      decided.push(...engine.flush(boundary));
      const start = firstMs + Math.floor((ts - firstMs) / windowMs) * windowMs;
      if (start > boundary) decided.push(...engine.flush(start));
      boundary = start + windowMs;
    }
    engine.add({ epc: r.epc, label: antennaLabel(map, readerId, r.antenna), rssiDbm: r.rssiDbm, count: r.count, readerId });
  }
  decided.push(...engine.flush(boundary));
  const observations = decided.map((o) => observationFields(o, { user }));
  return {
    format: "itemtest",
    observations,
    raw: reads.map((r) => rawRow({ tsMs: r.tsMs ?? firstMs, epc: r.epc, antenna: r.antenna, rssiDbm: r.rssiDbm, readerId, source, tid: r.tid, count: r.count })),
    rawReads: reads.length,
    tags: new Set(reads.map((r) => r.epc)).size,
    moves: decided.filter((o) => o.kind === "moved").length,
    unmappedAntennas: engine.unmappedAntennas(),
    problems,
  };
}
