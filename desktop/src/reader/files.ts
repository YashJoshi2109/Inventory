/**
 * The reader's two files, both written asynchronously so a burst of reads
 * never blocks the main process (and with it the window):
 *
 *   RawDayFiles   data/raw_rfid/<device>_<YYYYMMDD>.csv, manual section 2.4:
 *                 every read, one file per UTC day, append-only, never synced
 *                 and never merged into the event log.
 *   Outbox        data/rfid_outbox.jsonl: observations and handheld scans the
 *                 page has not yet written to the ledger. It survives a crash
 *                 or a closed window; entries leave it only when the page
 *                 acknowledges them.
 *
 * Writes to one file are chained, so they land in order and never interleave.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { toCsv } from "../../../ledger/core/csv.ts";
import { RAW_RFID_COLUMNS, type RawRfidRow } from "../../../ledger/core/rfidImport.ts";
import type { ReaderInput } from "../../../ledger/service/types.ts";

/** A promise chain per file: each write starts when the previous one settled. */
class Serial {
  private tail: Promise<void> = Promise.resolve();
  run(task: () => Promise<void>): Promise<void> {
    const next = this.tail.then(task);
    this.tail = next.catch(() => undefined);
    return next;
  }
  idle(): Promise<void> { return this.tail; }
}

export class RawDayFiles {
  private readonly serial = new Serial();
  private queued = 0;
  private written = 0;
  /** The last write's failure, shown in the reader status rather than lost. */
  lastError: string | null = null;

  constructor(readonly directory: string, private readonly deviceId: string) {}

  /** Rows accepted but not yet on disk: the push endpoint's backpressure signal. */
  backlog(): number { return this.queued; }
  rowsWritten(): number { return this.written; }

  fileFor(datetimeUtc: string): string {
    return join(this.directory, `${this.deviceId}_${datetimeUtc.slice(0, 10).replace(/-/g, "")}.csv`);
  }

  append(rows: readonly RawRfidRow[]): Promise<void> {
    if (!rows.length) return Promise.resolve();
    this.queued += rows.length;
    const byFile = new Map<string, RawRfidRow[]>();
    for (const r of rows) {
      const f = this.fileFor(r.datetime_utc);
      const list = byFile.get(f);
      if (list) list.push(r);
      else byFile.set(f, [r]);
    }
    return this.serial.run(async () => {
      try {
        await mkdir(this.directory, { recursive: true });
        for (const [file, list] of byFile) {
          const csv = toCsv(list, RAW_RFID_COLUMNS);
          // toCsv writes a header; an existing day file already has one.
          await appendFile(file, existsSync(file) ? csv.slice(csv.indexOf("\n") + 1) : csv, "utf8");
        }
        this.written += rows.length;
        this.lastError = null;
      } catch (e) {
        this.lastError = `raw archive write failed: ${(e as Error).message}`;
        throw e;
      } finally {
        this.queued -= rows.length;
      }
    });
  }

  idle(): Promise<void> { return this.serial.idle(); }
}

type Pending = ReaderInput;
/** A ReaderInput before the outbox numbers it. */
export type NewReaderInput = ReaderInput extends infer T ? (T extends ReaderInput ? Omit<T, "id"> : never) : never;

/**
 * The first line of a rewritten outbox: the next id to give. Ids must never
 * repeat, even after every entry has been acknowledged and the file emptied,
 * because the page remembers the last id it wrote (in the same transaction as
 * the rows) and skips anything at or below it.
 */
interface Header { next: number }

function isHeader(v: unknown): v is Header {
  return Boolean(v) && typeof (v as Header).next === "number" && !("kind" in (v as object));
}

export class Outbox {
  private readonly serial = new Serial();
  private entries: Pending[] = [];
  private nextId = 1;
  readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, "rfid_outbox.jsonl");
  }

  /**
   * Read what a previous run left. Replaces what is held, so a second call
   * (a reconfigured hub) never doubles the pending entries. A damaged line is
   * skipped, the rest kept.
   */
  async load(): Promise<number> {
    const entries: Pending[] = [];
    let next = 1;
    if (existsSync(this.path)) {
      const text = await readFile(this.path, "utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const v = JSON.parse(line) as unknown;
          if (isHeader(v)) { next = Math.max(next, v.next); continue; }
          const e = v as Pending;
          if (typeof e.id === "number" && (e.kind === "observation" || e.kind === "scan")) {
            entries.push(e);
            next = Math.max(next, e.id + 1);
          }
        } catch {
          // A line cut short by a crash mid-write: the entries before it stand.
        }
      }
    }
    this.entries = entries;
    this.nextId = Math.max(this.nextId, next);
    return this.entries.length;
  }

  size(): number { return this.entries.length; }

  /** Queue input for the page. Ids only ever increase, across restarts too. */
  add(items: readonly NewReaderInput[]): Promise<void> {
    if (!items.length) return Promise.resolve();
    const stamped = items.map((i) => ({ ...i, id: this.nextId++ }) as Pending);
    this.entries.push(...stamped);
    const text = stamped.map((e) => JSON.stringify(e)).join("\n") + "\n";
    return this.serial.run(async () => {
      await mkdir(join(this.path, ".."), { recursive: true });
      await appendFile(this.path, text, "utf8");
    });
  }

  peek(limit: number): Pending[] { return this.entries.slice(0, limit); }

  /**
   * Drop everything up to and including `throughId`. The file is rewritten
   * first (temp name, then rename, so a crash leaves the old or the new file,
   * never half of one) and memory changes only once that succeeded: a failed
   * rewrite leaves the entries to be offered again, which the page's
   * delivered-id check makes harmless.
   */
  ack(throughId: number): Promise<void> {
    if (!this.entries.some((e) => e.id <= throughId)) return Promise.resolve();
    return this.serial.run(async () => {
      const remaining = this.entries.filter((e) => e.id > throughId);
      const lines = [JSON.stringify({ next: this.nextId } satisfies Header), ...remaining.map((e) => JSON.stringify(e))];
      const tmp = `${this.path}.tmp`;
      await mkdir(join(this.path, ".."), { recursive: true });
      await writeFile(tmp, lines.join("\n") + "\n", "utf8");
      await rename(tmp, this.path);
      this.entries = this.entries.filter((e) => e.id > throughId);
    });
  }

  idle(): Promise<void> { return this.serial.idle(); }
}
