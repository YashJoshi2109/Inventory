/**
 * RFID movement detection: raw reads in, `observation` rows out.
 *
 * TEAM_INSTRUCTIONS_RFID.md section 3 is the specification, and the reader
 * program's pipeline in the Python baseline (reader_ledger/reader_pipeline.py,
 * `WindowEngine`) is the behaviour ported here rule for rule. The vendored
 * copy under fixtures/reference-integ/reader_ledger/ is run against the same
 * scripts by `npm run crossvalidate`, so the two engines cannot drift.
 *
 *   raw reads   every read, archived elsewhere and never merged into the log
 *   windows     per (EPC, antenna) over `windowSeconds`: read count RC and the
 *               read-weighted average RSSI
 *   score       C = w1*RC + w2*(RSSI_avg + 90)   (Companion Book section 8.2.3)
 *   arbitrate   the antenna with the highest C wins the window for that tag
 *   hysteresis  a tag's zone changes only when another zone wins
 *               `hysteresisWindows` consecutive windows, each by more than
 *               `hysteresisMargin` over the current zone's own score
 *   emit        an observation only when a tag appears, moves, or has been
 *               silent for `lostAfterSeconds` (lost)
 *
 * The engine is deterministic: it reads no clock. Every call that closes a
 * window is told the time, so a test can push an hour of reads through it in
 * milliseconds and the live reader drives it from a timer.
 */

/** The tuning a lab may change in its configuration (manual section 4: admin PIN). */
export interface RfidTuning {
  /** Weight of the read count in C. */
  w1: number;
  /** Weight of the RSSI above the -90 dBm floor in C. */
  w2: number;
  /** Length of one aggregation window. */
  windowSeconds: number;
  /** Consecutive windows a new zone must win before a move is emitted. */
  hysteresisWindows: number;
  /** A challenger must beat the current zone's score by this fraction. */
  hysteresisMargin: number;
  /** Silence after which a placed tag is reported lost. */
  lostAfterSeconds: number;
  /** Windows scoring below this many points are multipath ghosts or noise. */
  minConfidencePoints: number;
  /** Points that map to confidence 1.0 when C is written to the ledger (0..1). */
  confidenceFullScalePoints: number;
}

/** TEAM_INSTRUCTIONS_RFID.md section 3 and the reference's config.ini.example. */
export const DEFAULT_RFID_TUNING: Readonly<RfidTuning> = Object.freeze({
  w1: 0.1,
  w2: 1.5,
  windowSeconds: 3,
  hysteresisWindows: 3,
  hysteresisMargin: 0.15,
  lostAfterSeconds: 30,
  minConfidencePoints: 10,
  // "140 pts ~ the book's 'close tag'" (reference norm_conf).
  confidenceFullScalePoints: 140,
});

/** The RSSI floor the score measures from (Companion Book section 8.2.3). */
export const RSSI_FLOOR_DBM = -90;

/** Readers report dBm in this range; anything outside it is not a measurement. */
export const RSSI_MIN_DBM = -130;
export const RSSI_MAX_DBM = 0;

/** Every reason a tuning cannot be used, or [] when it can. */
export function validateTuning(t: RfidTuning): string[] {
  const errors: string[] = [];
  const finite = (name: keyof RfidTuning) => {
    if (!Number.isFinite(t[name])) errors.push(`${name} must be a number`);
  };
  (Object.keys(DEFAULT_RFID_TUNING) as (keyof RfidTuning)[]).forEach(finite);
  if (errors.length) return errors;
  if (t.w1 < 0 || t.w2 < 0) errors.push("weights w1 and w2 must not be negative");
  if (t.w1 === 0 && t.w2 === 0) errors.push("w1 and w2 cannot both be zero: nothing would score");
  if (t.windowSeconds <= 0) errors.push("windowSeconds must be positive");
  if (!Number.isInteger(t.hysteresisWindows) || t.hysteresisWindows < 1) {
    errors.push("hysteresisWindows must be a whole number of at least 1");
  }
  if (t.hysteresisMargin < 0) errors.push("hysteresisMargin must not be negative");
  if (t.lostAfterSeconds <= t.windowSeconds) {
    errors.push("lostAfterSeconds must be longer than one window, or every tag is lost between windows");
  }
  if (t.minConfidencePoints < 0) errors.push("minConfidencePoints must not be negative");
  if (t.confidenceFullScalePoints <= 0) errors.push("confidenceFullScalePoints must be positive");
  return errors;
}

/** C = w1*RC + w2*(RSSI_avg + 90), in raw points. */
export function confidenceScore(readCount: number, avgRssiDbm: number, w1: number, w2: number): number {
  return w1 * readCount + w2 * (avgRssiDbm - RSSI_FLOOR_DBM);
}

/** Raw points as the 0..1 confidence the ledger's `confidence` column holds. */
export function normalizedConfidence(points: number, fullScale: number): number {
  return Math.max(0, Math.min(1, points / fullScale));
}

// -- antennas and zones ------------------------------------------------------

/**
 * Antenna -> location code. Keyed three ways, most specific wins, exactly as
 * the reference's [antenna_zones]:
 *
 *   "3"                        port 3, on a one-reader install
 *   "impinj-xspan-a648"        every antenna of that reader
 *   "impinj-r720-conveyor/9"   port 9 of that reader only
 *
 * Values are location codes (LOC-ZONE-A), never display names: the code is
 * what an observation's location_context carries, and what status resolves.
 */
export type AntennaMap = Readonly<Record<string, string>>;

/**
 * Any spelling of an antenna -> the port number the map is keyed by. ItemTest
 * exports a bare port, Zebra summaries say "Antenna 2", bridges send "ANT-02",
 * LLRP an integer. An unrecognisable value is kept, upper-cased, so the
 * unmapped-antenna warning can name it.
 */
export function normalizeAntenna(value: string | number | null | undefined): string {
  const s = String(value ?? "").trim().toUpperCase();
  if (!s) return "1";
  const digits = s.replace(/\D/g, "");
  return digits ? String(Number(digits)) : s;
}

/** An antenna as an input may spell it: a port number, or a short name such as "ANT-02". */
const ANTENNA_INPUT = /^[A-Za-z0-9 _./-]{1,16}$/;

/**
 * An antenna from outside the program (a bridge, a handheld field), checked
 * and normalized. Only a number or a short plain string is an antenna; an
 * object, an array or a long string is refused rather than written.
 */
export function checkAntenna(value: unknown): string {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return normalizeAntenna(value);
  if (typeof value === "string" && ANTENNA_INPUT.test(value.trim())) return normalizeAntenna(value);
  throw new Error("antenna must be a port number or a name of at most 16 letters, digits or - _ . /");
}

function lowerKeys(map: AntennaMap): Map<string, string> {
  return new Map(Object.entries(map).map(([k, v]) => [k.trim().toLowerCase(), v.trim().toUpperCase()]));
}

/**
 * The key a read is windowed, arbitrated and located under: "<reader>/<port>"
 * when the map names that reader, else the bare port. Several readers each
 * have an antenna 1; keyed by port alone they would all land in one zone.
 */
export function antennaLabel(map: AntennaMap, readerId: string, port: string): string {
  const keys = lowerKeys(map);
  const r = (readerId ?? "").trim().toLowerCase();
  if (r && (keys.has(r) || keys.has(`${r}/${port}`))) return `${r}/${port}`;
  return port;
}

/** Location code for an antenna label, or null when the map has none. */
export function zoneFor(map: AntennaMap, label: string): string | null {
  const keys = lowerKeys(map);
  const key = label.toLowerCase();
  const exact = keys.get(key);
  if (exact !== undefined) return exact;
  const slash = key.indexOf("/");
  return slash > 0 ? keys.get(key.slice(0, slash)) ?? null : null;
}

/** The zone the engine records for an antenna nobody mapped. Never a location code. */
export function unmappedZone(label: string): string {
  return `antenna-${label}`;
}

/** "<reader>/<port>" -> its two ledger columns; a bare port has no reader in it. */
export function splitAntennaLabel(label: string): { readerId: string | null; port: string } {
  const slash = label.indexOf("/");
  return slash > 0 ? { readerId: label.slice(0, slash), port: label.slice(slash + 1) } : { readerId: null, port: label };
}

/** Problems with an antenna map, for the admin form; [] when it is usable. */
export function validateAntennaMap(map: AntennaMap, knownLocations: readonly string[]): string[] {
  const known = new Set(knownLocations.map((c) => c.trim().toUpperCase()));
  const errors: string[] = [];
  for (const [key, zone] of Object.entries(map)) {
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?$/.test(key.trim())) {
      errors.push(`'${key}' is not a port, a reader id, or reader/port`);
    }
    if (!known.has(zone.trim().toUpperCase())) {
      errors.push(`${key} maps to '${zone}', which is not a location code this station knows`);
    }
  }
  return errors;
}

// -- the window engine -------------------------------------------------------

/** One read, as every input path delivers it. */
export interface TagRead {
  epc: string;
  /** The antenna label (see antennaLabel). */
  label: string;
  rssiDbm: number;
  /** How many reads this stands for: 1, LLRP TagSeenCount, or a summary COUNT. */
  count: number;
  /** Which reader heard it; the observation row carries it. */
  readerId: string;
}

export type ObservationKind = "appeared" | "moved" | "lost";

/** What the engine decided to write. One per state change, never one per window. */
export interface Observation {
  kind: ObservationKind;
  epc: string;
  /** Location code, `antenna-<label>` for an unmapped antenna, or "" when lost. */
  zone: string;
  /** Raw C points of the winning antenna; 0 when lost. */
  points: number;
  /** 0..1, for the `confidence` column. */
  confidence: number;
  readCount: number;
  /** Null when lost: nothing was heard, and no RSSI may be invented. */
  avgRssiDbm: number | null;
  /** The antenna label that won (or that last heard a lost tag). */
  label: string;
  readerId: string;
  windowStartMs: number;
  windowEndMs: number;
}

/** One antenna's view of a tag in the last window, for the live view only. */
export interface AntennaWindow {
  label: string;
  zone: string;
  readCount: number;
  avgRssiDbm: number;
  points: number;
}

/** A tag as the engine holds it now. Never written to the ledger. */
export interface LiveTag {
  epc: string;
  /** Current zone, or null when not present (never seen in range, or lost). */
  zone: string | null;
  candidate: string | null;
  candidateWindows: number;
  lastSeenMs: number;
  lastLabel: string;
  readerId: string;
  /** The last window it was heard in, strongest antenna first. */
  antennas: AntennaWindow[];
  lastWindowEndMs: number;
}

interface Bucket { count: number; rssiSum: number; readerId: string }

interface TagState {
  zone: string | null;
  candidate: string | null;
  candidateWindows: number;
  lastSeenMs: number;
  label: string;
  readerId: string;
  antennas: AntennaWindow[];
  lastWindowEndMs: number;
}

export interface WindowEngineOptions {
  tuning?: Partial<RfidTuning>;
  antennaMap: AntennaMap;
  /** When the first window opens. */
  startMs: number;
}

export class WindowEngine {
  readonly tuning: RfidTuning;
  private readonly map: AntennaMap;
  /** (epc, label) -> the window's reads. Insertion order is arbitration order. */
  private buffer = new Map<string, Map<string, Bucket>>();
  private readonly tags = new Map<string, TagState>();
  private readonly unmapped = new Set<string>();
  private windowStartMs: number;
  private windowsClosed = 0;
  private readsSeen = 0;

  constructor(opts: WindowEngineOptions) {
    this.tuning = { ...DEFAULT_RFID_TUNING, ...opts.tuning };
    const errors = validateTuning(this.tuning);
    if (errors.length) throw new Error(`RFID tuning refused: ${errors.join("; ")}`);
    this.map = opts.antennaMap;
    this.windowStartMs = opts.startMs;
  }

  /** The zone this engine records for a label. */
  zoneOf(label: string): string {
    const z = zoneFor(this.map, label);
    return z ?? unmappedZone(label);
  }

  /** Buffer one read into the open window. */
  add(read: TagRead): void {
    if (!Number.isFinite(read.rssiDbm)) throw new Error(`read for ${read.epc} has no RSSI`);
    const count = Math.max(1, Math.floor(read.count));
    let byLabel = this.buffer.get(read.epc);
    if (!byLabel) {
      byLabel = new Map();
      this.buffer.set(read.epc, byLabel);
    }
    const b = byLabel.get(read.label) ?? { count: 0, rssiSum: 0, readerId: read.readerId };
    b.count += count;
    b.rssiSum += read.rssiDbm * count;
    b.readerId = read.readerId;
    byLabel.set(read.label, b);
    this.readsSeen += count;
  }

  /** When the open window started. */
  openedAtMs(): number { return this.windowStartMs; }

  /** Antenna labels that won a window but have no zone in the map. */
  unmappedAntennas(): string[] { return [...this.unmapped].sort(); }

  stats(): { windowsClosed: number; readsSeen: number; tagsPresent: number; tagsTracked: number } {
    let present = 0;
    for (const st of this.tags.values()) if (st.zone !== null) present++;
    return { windowsClosed: this.windowsClosed, readsSeen: this.readsSeen, tagsPresent: present, tagsTracked: this.tags.size };
  }

  /** Every tag the engine is tracking, present ones first, then by EPC. */
  snapshot(): LiveTag[] {
    return [...this.tags.entries()]
      .map(([epc, st]) => ({
        epc, zone: st.zone, candidate: st.candidate, candidateWindows: st.candidateWindows,
        lastSeenMs: st.lastSeenMs, lastLabel: st.label, readerId: st.readerId,
        antennas: st.antennas, lastWindowEndMs: st.lastWindowEndMs,
      }))
      .sort((a, b) => (a.zone === null) !== (b.zone === null) ? (a.zone === null ? 1 : -1)
        : a.epc < b.epc ? -1 : a.epc > b.epc ? 1 : 0);
  }

  /**
   * Close the open window at `nowMs` and open the next. Returns the
   * observations to write, in a deterministic order: state changes of tags
   * heard in this window (in the order they were first read), then tags lost.
   */
  flush(nowMs: number): Observation[] {
    const t = this.tuning;
    const buffer = this.buffer;
    this.buffer = new Map();
    const wStart = this.windowStartMs;
    const wEnd = nowMs;
    this.windowStartMs = nowMs;
    this.windowsClosed++;
    const out: Observation[] = [];
    const won = new Set<string>();

    for (const [epc, byLabel] of buffer) {
      const antennas: AntennaWindow[] = [];
      /** Strongest score per zone, so the current zone is judged by its own best antenna. */
      const zoneBest = new Map<string, number>();
      let best: AntennaWindow | null = null;
      let bestReader = "";
      for (const [label, b] of byLabel) {
        const avg = b.rssiSum / b.count;
        const points = confidenceScore(b.count, avg, t.w1, t.w2);
        const zone = this.zoneOf(label);
        const a: AntennaWindow = { label, zone, readCount: b.count, avgRssiDbm: avg, points };
        antennas.push(a);
        zoneBest.set(zone, Math.max(zoneBest.get(zone) ?? 0, points));
        if (!best || points > best.points) { best = a; bestReader = b.readerId; }
      }
      if (!best || best.points < t.minConfidencePoints) continue;   // multipath ghost / noise floor
      won.add(epc);
      if (zoneFor(this.map, best.label) === null) this.unmapped.add(best.label);

      let st = this.tags.get(epc);
      if (!st) {
        st = { zone: null, candidate: null, candidateWindows: 0, lastSeenMs: 0, label: "", readerId: "", antennas: [], lastWindowEndMs: 0 };
        this.tags.set(epc, st);
      }
      st.lastSeenMs = nowMs;
      st.label = best.label;
      st.readerId = bestReader;
      st.antennas = [...antennas].sort((a, b) => b.points - a.points);
      st.lastWindowEndMs = wEnd;

      const emit = (kind: ObservationKind) => out.push({
        kind, epc, zone: best.zone, points: best.points,
        confidence: normalizedConfidence(best.points, t.confidenceFullScalePoints),
        readCount: best.readCount, avgRssiDbm: best.avgRssiDbm, label: best.label,
        readerId: bestReader, windowStartMs: wStart, windowEndMs: wEnd,
      });

      if (st.zone === null) {
        st.zone = best.zone; st.candidate = null; st.candidateWindows = 0;
        emit("appeared");
      } else if (best.zone === st.zone) {
        st.candidate = null; st.candidateWindows = 0;
      } else if (best.points < (zoneBest.get(st.zone) ?? 0) * (1 + t.hysteresisMargin)) {
        // The current zone is within the margin of the strongest: a tag between
        // two antennas stays put instead of flickering.
        st.candidate = null; st.candidateWindows = 0;
      } else {
        if (st.candidate === best.zone) st.candidateWindows++;
        else { st.candidate = best.zone; st.candidateWindows = 1; }
        if (st.candidateWindows >= t.hysteresisWindows) {
          st.zone = best.zone; st.candidate = null; st.candidateWindows = 0;
          emit("moved");
        }
      }
    }

    const lostMs = t.lostAfterSeconds * 1000;
    for (const [epc, st] of this.tags) {
      // N CONSECUTIVE windows: a window the candidate did not win -- silent or
      // below the noise floor -- breaks the run.
      if (!won.has(epc) && st.candidate) { st.candidate = null; st.candidateWindows = 0; }
      if (st.zone !== null && nowMs - st.lastSeenMs > lostMs) {
        out.push({
          kind: "lost", epc, zone: "", points: 0, confidence: 0, readCount: 0, avgRssiDbm: null,
          label: st.label, readerId: st.readerId, windowStartMs: wStart, windowEndMs: wEnd,
        });
        st.zone = null; st.candidate = null; st.candidateWindows = 0;
      }
      // A tag already reported lost and silent for another full dwell is
      // forgotten, so a reader that has seen thousands of passing tags does not
      // hold them all forever. If it comes back it appears again, exactly as it
      // would had it been remembered.
      if (st.zone === null && nowMs - st.lastSeenMs > FORGET_AFTER_DWELLS * lostMs) this.tags.delete(epc);
    }
    return out;
  }

  /**
   * Stop tracking every tag, honestly: each present tag gets a `lost`
   * observation stamped now. Used when the antenna map or tuning changes and
   * this engine is replaced, so the ledger never shows a tag in a zone the new
   * map may no longer have, and the new engine's `appeared` rows follow a
   * `lost` rather than contradicting a stale placement.
   */
  release(nowMs: number): Observation[] {
    const out: Observation[] = [];
    for (const [epc, st] of this.tags) {
      if (st.zone === null) continue;
      out.push({
        kind: "lost", epc, zone: "", points: 0, confidence: 0, readCount: 0, avgRssiDbm: null,
        label: st.label, readerId: st.readerId, windowStartMs: this.windowStartMs, windowEndMs: nowMs,
      });
    }
    this.tags.clear();
    this.buffer = new Map();
    return out;
  }
}

/** Dwells of silence, after the lost one, before a tag is forgotten. */
export const FORGET_AFTER_DWELLS = 2;

/** Digits JavaScript prints of a number's exact binary value (toFixed's maximum). */
const EXACT_FRACTION_DIGITS = 100;

/**
 * `value` with `decimals` places, rounded exactly as Python's
 * `f"{value:.{decimals}f}"` rounds: on the number's exact binary value, ties
 * to even. The reference writes avg_rssi_dbm and confidence that way; JS
 * `toFixed` sends an exact tie (0.125) up, and `Math.round(x * 100)` rounds
 * a value that is not a tie at all (0.295 is 0.29499...) up as well.
 */
export function formatFixed(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return String(value);
  const negative = value < 0 || Object.is(value, -0);
  const exact = Math.abs(value).toFixed(EXACT_FRACTION_DIGITS);
  const [whole, fraction] = exact.split(".");
  const kept = fraction.slice(0, decimals);
  const rest = fraction.slice(decimals);
  const digits = whole + kept;
  let roundUp = false;
  if (rest[0] > "5") roundUp = true;
  else if (rest[0] === "5") {
    const beyond = /[1-9]/.test(rest.slice(1));
    roundUp = beyond || Number(digits[digits.length - 1]) % 2 === 1;
  }
  let n = BigInt(digits);
  if (roundUp) n += 1n;
  const padded = n.toString().padStart(decimals + 1, "0");
  const body = decimals ? `${padded.slice(0, -decimals)}.${padded.slice(-decimals)}` : padded;
  return negative ? `-${body}` : body;
}

/** ISO-8601 UTC to the second, the contract's timestamp format. */
export function isoUtc(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}
