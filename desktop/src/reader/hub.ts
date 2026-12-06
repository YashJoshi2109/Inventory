/**
 * Live RFID input for the desktop program: every source, one window engine.
 *
 *   push endpoint (handheld bridges)  ┐
 *   LLRP fixed reader (R700)          ┴─> raw archive (every read, data/raw_rfid/)
 *                                     └─> WindowEngine (ledger/core/rfid.ts)
 *                                           └─> observations ─> outbox ─> page ─> ledger
 *   push endpoint /api/scan           ───────────────────────> outbox ─> page ─> scan grammar
 *
 * The main process does not write ledger rows itself. The page's store is
 * the one place that allocates seq numbers for this device, so observations
 * wait in the outbox (a file, so a closed window or a crash loses nothing)
 * until the page writes them and acknowledges.
 *
 * Honesty rule (TEAM_INSTRUCTIONS_RFID.md section 1): `live` is true only
 * while a source is actually delivering, so the page shows READER OFFLINE
 * whenever nothing is.
 */
import { join } from "node:path";
import {
  WindowEngine, antennaLabel, isoUtc, normalizeAntenna, type AntennaMap,
} from "../../../ledger/core/rfid.ts";
import { observationFields, rawRow, type HandheldFields, type RawRfidRow } from "../../../ledger/core/rfidImport.ts";
import type { ReaderInput, ReaderSource, ReaderStatus, RfidSettings } from "../../../ledger/service/types.ts";
import { LlrpReader, DEFAULT_LLRP_PORT, type LiveRead, type LlrpReaderOptions, type LlrpStatus } from "../llrp/client.ts";
import { Outbox, RawDayFiles, type NewReaderInput } from "./files.ts";
import { PushServer, type PushedRead } from "./pushServer.ts";

/** A source with no input for this long is offline. Bridges heartbeat more often than this. */
export const READER_LIVE_SECONDS = 10;
/** The reader id given to pushed reads whose bridge named none. Never the fixed reader's. */
export const UNNAMED_BRIDGE_READER_ID = "handheld-unknown";
/** The reference reader program's default reader_id (reader_ledger/config.ini.example). */
export const DEFAULT_READER_ID = "impinj-r700-lab01";
/** The RFID program's port: a bridge configured for it works against this endpoint unchanged. */
export const DEFAULT_PUSH_PORT = 5002;
/** Raw rows not yet on disk before the push endpoint answers 503. */
export const RAW_BACKLOG_LIMIT = 50_000;
/** Outbox entries the page has not taken before the push endpoint answers 503. */
export const OUTBOX_LIMIT = 20_000;
/** Most entries handed to the page per take, so one call stays small. */
export const TAKE_LIMIT = 2_000;
const MINUTE_MS = 60_000;
/**
 * Tags sent with each status (present ones first). The page polls every
 * second; a busy portal can track thousands, and the live table needs the
 * ones in range, not every tag the reader has ever heard.
 */
export const STATUS_TAGS_LIMIT = 300;

export interface ReaderHubConfig {
  deviceId: string;
  dataDir: string;
  readerId: string;
  settings: RfidSettings;
  push: { enabled: boolean; port: number; key: string };
  llrp: { host: string; port: number; antennas: number[] };
}

/** What the hub needs of a live reader; LlrpReader in production, a stand-in in tests. */
export interface LiveReaderLike {
  start(): void;
  stop(): Promise<void>;
  status(): LlrpStatus;
}

export interface ReaderHubDeps {
  now?: () => number;
  llrp?: (opts: LlrpReaderOptions) => LiveReaderLike;
}

export class ReaderHub {
  private cfg: ReaderHubConfig;
  private readonly now: () => number;
  private readonly makeLlrp: (opts: LlrpReaderOptions) => LiveReaderLike;
  private readonly raw: RawDayFiles;
  private readonly outbox: Outbox;
  private engine: WindowEngine;
  private timer: ReturnType<typeof setInterval> | null = null;
  private push: PushServer | null = null;
  private llrp: LiveReaderLike | null = null;
  private pushLastMs: number | null = null;
  private pushReads = 0;
  private refusedCount = 0;
  private recent: { ms: number; n: number }[] = [];
  private outboxError: string | null = null;
  /** The outbox is read from disk once per process; a reconfigure keeps what memory holds. */
  private loaded = false;
  /** LLRP reads dropped because the archive or the outbox could not take more. */
  private llrpDropped = 0;

  constructor(cfg: ReaderHubConfig, deps: ReaderHubDeps = {}) {
    this.cfg = cfg;
    this.now = deps.now ?? (() => Date.now());
    this.makeLlrp = deps.llrp ?? ((o) => new LlrpReader(o));
    this.raw = new RawDayFiles(join(cfg.dataDir, "raw_rfid"), cfg.deviceId);
    this.outbox = new Outbox(cfg.dataDir);
    this.engine = this.newEngine();
  }

  private newEngine(): WindowEngine {
    return new WindowEngine({ tuning: this.cfg.settings.tuning, antennaMap: this.cfg.settings.antennaMap, startMs: this.now() });
  }

  private map(): AntennaMap { return this.cfg.settings.antennaMap; }

  async start(): Promise<void> {
    if (!this.loaded) {
      await this.outbox.load();
      this.loaded = true;
    }
    this.timer = setInterval(() => this.closeWindow(), this.cfg.settings.tuning.windowSeconds * 1000);
    await this.startSources();
  }

  private async startSources(): Promise<void> {
    if (this.cfg.push.enabled) {
      this.push = new PushServer({
        // Reads a bridge sends without a reader id are not the fixed reader's:
        // they get a reader id of their own, so the two never share a row's
        // provenance. A handheld scan must name its reader (pushServer.ts).
        port: this.cfg.push.port, key: this.cfg.push.key, defaultReaderId: UNNAMED_BRIDGE_READER_ID,
        sink: {
          reads: (reads) => this.ingestPushed(reads),
          scan: (value, handheld) => this.queueScan(value, handheld),
          heartbeat: () => { this.pushLastMs = this.now(); },
          busy: () => this.busy(),
          live: () => this.isLive(),
          refused: (n) => { this.refusedCount += n; },
        },
      });
      await this.push.start();
    }
    if (this.cfg.llrp.host) {
      this.llrp = this.makeLlrp({
        host: this.cfg.llrp.host, port: this.cfg.llrp.port || DEFAULT_LLRP_PORT, readerId: this.cfg.readerId,
        antennas: this.cfg.llrp.antennas, onReads: (reads) => this.ingestLlrp(reads),
      });
      this.llrp.start();
    }
  }

  private async stopSources(): Promise<void> {
    await Promise.all([this.push?.stop(), this.llrp?.stop()]);
    this.push = null;
    this.llrp = null;
  }

  /** True when the archive or the outbox cannot take more right now. */
  busy(): boolean {
    return this.raw.backlog() > RAW_BACKLOG_LIMIT || this.outbox.size() > OUTBOX_LIMIT;
  }

  /**
   * Stop every source, then close the open window so reads already taken in
   * are decided and queued rather than dropped, and wait for the files.
   */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.stopSources();
    this.closeWindow();
    await Promise.all([this.raw.idle(), this.outbox.idle()]);
  }

  /**
   * Apply new settings or sources. With the same antenna map and tuning the
   * engine carries on, so tags already present neither re-appear nor miss
   * their lost. With a new map or tuning, every present tag is reported lost
   * now and the new engine reports what it hears afresh: honest rows, rather
   * than zones a new map may not have.
   */
  async reconfigure(next: ReaderHubConfig): Promise<void> {
    await this.stop();
    const sameEngine = JSON.stringify(next.settings) === JSON.stringify(this.cfg.settings);
    this.cfg = next;
    if (!sameEngine) {
      const released = this.engine.release(this.now());
      if (released.length) this.enqueue(released.map((o) => ({ kind: "observation" as const, fields: observationFields(o) })));
      this.engine = this.newEngine();
    }
    this.pushLastMs = null;
    await this.start();
  }

  config(): ReaderHubConfig { return this.cfg; }

  // -- input ---------------------------------------------------------------------

  private note(n: number): void {
    const ms = this.now();
    this.recent.push({ ms, n });
    while (this.recent.length && ms - this.recent[0].ms > MINUTE_MS) this.recent.shift();
  }

  private ingest(reads: { epc: string; antenna: string; rssi: number; count: number; readerId: string; tid: string; tsMs: number | null }[], source: string): void {
    if (!reads.length) return;
    const raws: RawRfidRow[] = [];
    let n = 0;
    for (const r of reads) {
      const port = normalizeAntenna(r.antenna);
      this.engine.add({ epc: r.epc, label: antennaLabel(this.map(), r.readerId, port), rssiDbm: r.rssi, count: r.count, readerId: r.readerId });
      raws.push(rawRow({ tsMs: r.tsMs ?? this.now(), epc: r.epc, antenna: port, rssiDbm: r.rssi, readerId: r.readerId, source, tid: r.tid, count: r.count }));
      n += r.count;
    }
    this.note(n);
    // The write is chained and its failure recorded in status; a read already
    // windowed is not un-windowed because the archive disk is full.
    this.raw.append(raws).catch(() => undefined);
  }

  private ingestPushed(reads: PushedRead[]): void {
    this.pushLastMs = this.now();
    this.pushReads += reads.reduce((s, r) => s + r.count, 0);
    this.ingest(reads, "push");
  }

  /**
   * A fixed reader cannot be told to slow down, so while the archive or the
   * outbox is full its reads are dropped and counted, and the status says so.
   * The outbox fills when nobody is signed in to write its rows.
   */
  private ingestLlrp(reads: LiveRead[]): void {
    if (this.busy()) {
      this.llrpDropped += reads.reduce((s, r) => s + r.count, 0);
      return;
    }
    this.ingest(reads.map((r) => ({ ...r, tid: "" })), "llrp");
  }

  private queueScan(value: string, handheld: HandheldFields): void {
    this.pushLastMs = this.now();
    this.enqueue([{ kind: "scan", value, handheld }]);
  }

  private enqueue(items: NewReaderInput[]): void {
    this.outbox.add(items).then(() => { this.outboxError = null; }, (e: Error) => { this.outboxError = `outbox write failed: ${e.message}`; });
  }

  /** Close the open window; called by the timer, and by tests with a fake clock. */
  closeWindow(): void {
    const observations = this.engine.flush(this.now());
    if (observations.length) {
      this.enqueue(observations.map((o) => ({ kind: "observation" as const, fields: observationFields(o) })));
    }
  }

  /** Raw rows from a batch import the page ran, into the same day files. */
  archive(rows: readonly RawRfidRow[]): Promise<void> { return this.raw.append(rows); }

  take(): { outbox: string; inputs: ReaderInput[] } { return { outbox: this.outbox.id(), inputs: this.outbox.peek(TAKE_LIMIT) }; }
  ack(throughId: number): Promise<void> { return this.outbox.ack(throughId); }
  idle(): Promise<void> { return Promise.all([this.raw.idle(), this.outbox.idle()]).then(() => undefined); }

  // -- status ------------------------------------------------------------------

  private pushSource(): ReaderSource {
    const id = `127.0.0.1:${this.cfg.push.port}`;
    const lastReadUtc = this.pushLastMs === null ? null : isoUtc(this.pushLastMs);
    if (!this.cfg.push.enabled) return { kind: "push", id, state: "off", reason: "push endpoint turned off", lastReadUtc, reads: this.pushReads };
    if (!this.push?.listening()) {
      return { kind: "push", id, state: "offline", reason: this.push?.failure || "push endpoint not listening", lastReadUtc, reads: this.pushReads };
    }
    const fresh = this.pushLastMs !== null && this.now() - this.pushLastMs <= READER_LIVE_SECONDS * 1000;
    return {
      kind: "push", id, state: fresh ? "online" : "offline",
      reason: fresh ? "receiving" : `listening, but no read or heartbeat in the last ${READER_LIVE_SECONDS} s`,
      lastReadUtc, reads: this.pushReads,
    };
  }

  private llrpSource(): ReaderSource {
    const id = this.cfg.llrp.host ? `${this.cfg.llrp.host}:${this.cfg.llrp.port || DEFAULT_LLRP_PORT}` : "";
    if (!this.llrp) return { kind: "llrp", id, state: "off", reason: "no llrp_host configured", lastReadUtc: null, reads: 0 };
    const s = this.llrp.status();
    const paused = this.busy()
      ? `; paused: ${this.llrpDropped} reads dropped while ${this.outbox.size()} rows wait for someone to sign in and write them`
      : "";
    return {
      kind: "llrp", id, state: s.state, reason: s.reason + paused,
      lastReadUtc: s.lastReportMs === null ? null : isoUtc(s.lastReportMs), reads: s.reads,
    };
  }

  isLive(): boolean {
    return this.pushSource().state === "online" || this.llrpSource().state === "online";
  }

  status(): ReaderStatus {
    const sources = [this.pushSource(), this.llrpSource()];
    const stats = this.engine.stats();
    const now = this.now();
    const errors = [this.raw.lastError, this.outboxError].filter((e): e is string => Boolean(e));
    return {
      live: sources.some((s) => s.state === "online"),
      sources: errors.length
        ? sources.map((s) => (s.state === "online" ? { ...s, reason: `${s.reason}; ${errors.join("; ")}` } : s))
        : sources,
      tags: this.engine.snapshot().slice(0, STATUS_TAGS_LIMIT),
      readsLastMinute: this.recent.filter((r) => now - r.ms <= MINUTE_MS).reduce((s, r) => s + r.n, 0),
      windowsClosed: stats.windowsClosed,
      readsSeen: stats.readsSeen,
      tagsPresent: stats.tagsPresent,
      unmappedAntennas: this.engine.unmappedAntennas(),
      pending: this.outbox.size(),
      refused: this.refusedCount,
      rawArchive: { where: this.raw.directory, rows: this.raw.rowsWritten() },
      push: { enabled: this.cfg.push.enabled, url: `http://127.0.0.1:${this.push?.port() ?? this.cfg.push.port}/api/read` },
      llrp: { host: this.cfg.llrp.host, port: this.cfg.llrp.port || DEFAULT_LLRP_PORT },
      checkedAtUtc: isoUtc(now),
    };
  }
}
