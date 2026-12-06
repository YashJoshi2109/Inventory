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
      byFile.set(f, [...(byFile.get(f) ?? []), r]);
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

export class Outbox {
  private readonly serial = new Serial();
  private entries: Pending[] = [];
  private nextId = 1;
  readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, "rfid_outbox.jsonl");
  }

  /** Read what a previous run left. A damaged line is skipped, the rest kept. */
  async load(): Promise<number> {
    if (!existsSync(this.path)) return 0;
    const text = await readFile(this.path, "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Pending;
        if (typeof e.id === "number" && (e.kind === "observation" || e.kind === "scan")) {
          this.entries.push(e);
          this.nextId = Math.max(this.nextId, e.id + 1);
        }
      } catch {
        // A line cut short by a crash mid-write: the entries before it stand.
      }
    }
    return this.entries.length;
  }

  size(): number { return this.entries.length; }

  /** Queue input for the page; returns the ids given. */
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

  /** Drop everything up to and including `throughId`, and rewrite the file without it. */
  ack(throughId: number): Promise<void> {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id > throughId);
    if (this.entries.length === before) return Promise.resolve();
    const remaining = this.entries.map((e) => JSON.stringify(e)).join("\n");
    return this.serial.run(async () => {
      const tmp = `${this.path}.tmp`;
      await writeFile(tmp, remaining ? remaining + "\n" : "", "utf8");
      await rename(tmp, this.path);
    });
  }

  idle(): Promise<void> { return this.serial.idle(); }
}
