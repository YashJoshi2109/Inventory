/**
 * The local push endpoint for handheld bridges (the RP902 bridge in
 * tools/rfid_bridge.py, or anything that speaks the reference reader's
 * POST /api/read).
 *
 * Local only, by construction rather than by configuration: it binds
 * 127.0.0.1, refuses a Host header that is not 127.0.0.1 or localhost (so a
 * web page cannot reach it through DNS rebinding), refuses any request a
 * browser marks with an Origin, and requires this install's key in
 * X-Scanner-Key, compared in constant time. Bodies are JSON, at most
 * MAX_BODY_BYTES, at most MAX_READS_PER_REQUEST reads; when the archive or the
 * outbox is behind, it answers 503 with Retry-After instead of queueing
 * without bound, so a bursty reader slows down rather than exhausting memory.
 *
 *   POST /api/read       {epc, antenna?, rssi, count?, reader_id?, tid?, ts?}
 *                        or {reads: [...]}: raw reads into the window engine
 *   POST /api/scan       {epc, reader_id?, antenna_id?, tid?, avg_rssi_dbm?,
 *                        read_count?, window_start_utc?, window_end_utc?}:
 *                        one handheld trigger pull, through the scan grammar
 *   POST /api/heartbeat  {reader_id}: the bridge is up, even with no tags
 *   GET  /api/health     {live}
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { looksLikeEpc } from "../../../ledger/core/epc.ts";
import { RSSI_MAX_DBM, RSSI_MIN_DBM, checkAntenna } from "../../../ledger/core/rfid.ts";
import { handheldColumns, parseReadTimestamp, type HandheldFields } from "../../../ledger/core/rfidImport.ts";

export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_READS_PER_REQUEST = 5000;
/** How many refused reads a response lists; the rest are only counted. */
const ERRORS_SHOWN = 5;
const MAX_SCAN_VALUE = 128;
const RETRY_AFTER_S = 1;

/** One validated read from a bridge. */
export interface PushedRead {
  epc: string;
  antenna: string;
  rssi: number;
  count: number;
  readerId: string;
  tid: string;
  tsMs: number | null;
}

export interface PushSink {
  reads(reads: PushedRead[]): void;
  scan(value: string, handheld: HandheldFields): void;
  heartbeat(readerId: string): void;
  /** True when the archive or outbox cannot take more right now. */
  busy(): boolean;
  live(): boolean;
  refused(n: number): void;
}

export interface PushServerOptions {
  port: number;
  key: string;
  defaultReaderId: string;
  sink: PushSink;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function asRecord(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "expected a JSON object");
  return v as Record<string, unknown>;
}

/** One read, checked. Throws a message saying what is wrong; never fills a gap. */
export function checkRead(raw: unknown, defaultReaderId: string): PushedRead {
  const r = asRecord(raw);
  const epc = String(r.epc ?? "").trim().toUpperCase();
  if (!looksLikeEpc(epc)) throw new Error("epc must be 24 hex characters");
  // Required, never defaulted: an invented -60 dBm is worth 45 confidence points.
  if (r.rssi === undefined || r.rssi === null || r.rssi === "") throw new Error("rssi required (dBm)");
  const rssi = Number(r.rssi);
  if (!Number.isFinite(rssi)) throw new Error("rssi must be a number (dBm)");
  if (rssi < RSSI_MIN_DBM || rssi > RSSI_MAX_DBM) throw new Error(`rssi must be between ${RSSI_MIN_DBM} and ${RSSI_MAX_DBM} dBm`);
  const count = r.count === undefined || r.count === null || r.count === "" ? 1 : Number(r.count);
  if (!Number.isInteger(count) || count < 1) throw new Error("count must be a whole number of reads");
  const readerId = String(r.reader_id ?? "").trim() || defaultReaderId;
  if (!/^[A-Za-z0-9._:/-]{1,64}$/.test(readerId)) throw new Error("reader_id must be 1-64 letters, digits or . _ : / -");
  const tid = String(r.tid ?? "").trim().toUpperCase();
  if (tid && !/^[0-9A-F]{8,64}$/.test(tid)) throw new Error("tid must be 8-64 hex characters");
  let tsMs: number | null = null;
  if (r.ts !== undefined && r.ts !== null && r.ts !== "") {
    tsMs = parseReadTimestamp(String(r.ts));
    if (!Number.isFinite(tsMs)) throw new Error("ts must be ISO-8601 with a time zone");
  }
  const antenna = r.antenna === undefined || r.antenna === null || r.antenna === "" ? "1" : checkAntenna(r.antenna);
  return { epc, antenna, rssi, count, readerId, tid, tsMs };
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? "0");
    if (declared > MAX_BODY_BYTES) { reject(new HttpError(413, `body over ${MAX_BODY_BYTES} bytes`)); req.resume(); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new HttpError(413, `body over ${MAX_BODY_BYTES} bytes`)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null")); } catch { reject(new HttpError(400, "body is not JSON")); }
    });
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

export class PushServer {
  private server: Server | null = null;
  /** Why the server is not listening, or "" when it is. */
  failure = "";
  private readonly key: Buffer;

  constructor(private readonly opts: PushServerOptions) {
    this.key = Buffer.from(opts.key, "utf8");
  }

  listening(): boolean { return this.server?.listening === true; }
  port(): number {
    const a = this.server?.address();
    return a && typeof a === "object" ? a.port : this.opts.port;
  }

  start(): Promise<void> {
    return new Promise((resolve) => {
      const server = createServer((req, res) => { void this.handle(req, res); });
      server.on("error", (e: NodeJS.ErrnoException) => {
        this.failure = e.code === "EADDRINUSE"
          ? `port ${this.opts.port} is in use (is the RFID program running?)`
          : `push endpoint failed: ${e.message}`;
        resolve();
      });
      server.listen(this.opts.port, "127.0.0.1", () => { this.failure = ""; resolve(); });
      this.server = server;
    });
  }

  stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => { s.close(() => resolve()); s.closeAllConnections(); });
  }

  private authorised(req: IncomingMessage): boolean {
    const given = Buffer.from(String(req.headers["x-scanner-key"] ?? ""), "utf8");
    return given.length === this.key.length && timingSafeEqual(given, this.key);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { sink } = this.opts;
    try {
      const host = String(req.headers.host ?? "").toLowerCase();
      const port = this.port();
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, "local requests only");
      if (req.headers.origin) throw new HttpError(403, "browser requests are refused");
      if (!this.authorised(req)) throw new HttpError(401, "bad or missing X-Scanner-Key");
      const path = (req.url ?? "").split("?")[0];

      if (req.method === "GET" && path === "/api/health") { send(res, 200, { ok: true, live: sink.live() }); return; }
      if (req.method !== "POST") throw new HttpError(405, "POST only");
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        throw new HttpError(415, "Content-Type must be application/json");
      }
      if (sink.busy()) {
        send(res, 503, { error: "busy: the archive is catching up" }, { "Retry-After": String(RETRY_AFTER_S) });
        return;
      }
      const body = await readBody(req);

      if (path === "/api/read") {
        const b = asRecord(body);
        const list = "reads" in b ? b.reads : [b];
        if (!Array.isArray(list)) throw new HttpError(400, "reads must be a list");
        if (list.length > MAX_READS_PER_REQUEST) throw new HttpError(413, `at most ${MAX_READS_PER_REQUEST} reads per request`);
        const accepted: PushedRead[] = [];
        const errors: { index: number; error: string }[] = [];
        list.forEach((r, index) => {
          try { accepted.push(checkRead(r, this.opts.defaultReaderId)); } catch (e) { errors.push({ index, error: (e as Error).message }); }
        });
        if (errors.length) sink.refused(errors.length);
        if (!("reads" in b) && errors.length) throw new HttpError(400, errors[0].error);
        sink.reads(accepted);
        send(res, 200, { result: "buffered", accepted: accepted.length, rejected: errors.length, errors: errors.slice(0, ERRORS_SHOWN) });
        return;
      }
      if (path === "/api/scan") {
        const b = asRecord(body);
        const given = b.epc ?? b.value;
        if (typeof given !== "string") throw new HttpError(400, "epc (or value) must be a string");
        const value = given.trim();
        if (!value || value.length > MAX_SCAN_VALUE) throw new HttpError(400, `epc (or value) required, at most ${MAX_SCAN_VALUE} characters`);
        // A trigger pull is attributed and armed per handheld, so it must say
        // which one; guessing would merge two handhelds' stations into one.
        if (typeof b.reader_id !== "string" || !b.reader_id.trim()) {
          sink.refused(1);
          throw new HttpError(400, "reader_id required: which handheld pulled the trigger");
        }
        const handheld: HandheldFields = {
          reader_id: b.reader_id,
          antenna_id: b.antenna_id as string | undefined, tid: b.tid as string | undefined,
          avg_rssi_dbm: b.avg_rssi_dbm as string | undefined, read_count: b.read_count as string | undefined,
          window_start_utc: b.window_start_utc as string | undefined, window_end_utc: b.window_end_utc as string | undefined,
        };
        try { handheldColumns(handheld); } catch (e) { sink.refused(1); throw new HttpError(400, (e as Error).message); }
        sink.scan(value, handheld);
        send(res, 200, { result: "queued" });
        return;
      }
      if (path === "/api/heartbeat") {
        const b = asRecord(body);
        sink.heartbeat(String(b.reader_id ?? "").trim() || this.opts.defaultReaderId);
        send(res, 200, { result: "ok", live: sink.live() });
        return;
      }
      throw new HttpError(404, "no such endpoint");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 401 || status === 403) sink.refused(1);
      send(res, status, { error: e instanceof Error ? e.message : String(e) });
    }
  }
}
