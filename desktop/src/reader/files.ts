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
import { randomUUID } from "node:crypto";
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
 * The first line of the outbox file: who this outbox is and the next id it
 * gives. Ids never repeat within one outbox, even after every entry has been
 * acknowledged and the file emptied, because the page remembers the last id
 * it wrote per outbox (in the same transaction as the rows) and skips
 * anything at or below it. The random `outbox` id makes a lost or replaced
 * file a new outbox, whose ids start again without colliding with that
 * record.
 */
interface Header { outbox: string; next: number }

function isHeader(v: unknown): v is Header {
  return Boolean(v) && typeof (v as Header).next === "number" && !("kind" in (v as object));
}

export class Outbox {
  private readonly serial = new Serial();
  /** Entries known to be in the file, in id order. Changed only inside the file's queue. */
  private entries: Pending[] = [];
  private nextId = 1;
  private identity = "";
  readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, "rfid_outbox.jsonl");
  }

  /** This outbox's random identity, minted with its file. */
  id(): string { return this.identity; }

  /**
   * Read what a previous run left. Replaces what is held, so a second call
   * (a reconfigured hub) never doubles the pending entries. A damaged line is
   * skipped, and an id seen twice (a file written by an older version) is
   * kept once. A file with no identity gets one, written straight away.
   */
  load(): Promise<number> {
    return this.serial.run(async () => {
      const entries: Pending[] = [];
      const seen = new Set<number>();
      let next = 1;
      let identity = "";
      if (existsSync(this.path)) {
        const text = await readFile(this.path, "utf8");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const v = JSON.parse(line) as unknown;
            if (isHeader(v)) {
              next = Math.max(next, v.next);
              if (typeof v.outbox === "string" && v.outbox) identity = v.outbox;
              continue;
            }
            const e = v as Pending;
            if (typeof e.id === "number" && (e.kind === "observation" || e.kind === "scan") && !seen.has(e.id)) {
              seen.add(e.id);
              entries.push(e);
              next = Math.max(next, e.id + 1);
            }
          } catch {
            // A line cut short by a crash mid-write: the entries before it stand.
          }
        }
      }
      entries.sort((a, b) => a.id - b.id);
      this.entries = entries;
      this.nextId = Math.max(this.nextId, next);
      if (!identity) {
        identity = randomUUID();
        this.identity = identity;
        await this.rewrite();
      }
      this.identity = identity;
    }).then(() => this.entries.length);
  }

  size(): number { return this.entries.length; }

  /**
   * Queue input for the page. The ids are given now, but an entry joins what
   * peek() offers only once it is in the file, inside the same queue as every
   * rewrite: an acknowledgement can never rewrite the file with an entry whose
   * own append is still to come, which would leave that entry in it twice.
   */
  add(items: readonly NewReaderInput[]): Promise<void> {
    if (!items.length) return Promise.resolve();
    const stamped = items.map((i) => ({ ...i, id: this.nextId++ }) as Pending);
    const text = stamped.map((e) => JSON.stringify(e)).join("\n") + "\n";
    return this.serial.run(async () => {
      await mkdir(join(this.path, ".."), { recursive: true });
      if (!existsSync(this.path)) {
        this.identity = this.identity || randomUUID();
        await writeFile(this.path, JSON.stringify({ outbox: this.identity, next: this.nextId } satisfies Header) + "\n", "utf8");
      }
      await appendFile(this.path, text, "utf8");
      this.entries.push(...stamped);
    });
  }

  peek(limit: number): Pending[] { return this.entries.slice(0, limit); }

  /** Inside the queue: the file as memory holds it, via a temp name and a rename. */
  private async rewrite(): Promise<void> {
    const lines = [JSON.stringify({ outbox: this.identity, next: this.nextId } satisfies Header), ...this.entries.map((e) => JSON.stringify(e))];
    const tmp = `${this.path}.tmp`;
    await mkdir(join(this.path, ".."), { recursive: true });
    await writeFile(tmp, lines.join("\n") + "\n", "utf8");
    await rename(tmp, this.path);
  }

  /**
   * Drop everything up to and including `throughId`. The file is rewritten
   * first (temp name, then rename, so a crash leaves the old or the new file,
   * never half of one) and memory changes only once that succeeded: a failed
   * rewrite leaves the entries to be offered again, which the page's
   * delivered-id check makes harmless.
   */
  ack(throughId: number): Promise<void> {
    return this.serial.run(async () => {
      if (!this.entries.some((e) => e.id <= throughId)) return;
      const kept = this.entries;
      this.entries = kept.filter((e) => e.id > throughId);
      try {
        await this.rewrite();
      } catch (e) {
        this.entries = kept;
        throw e;
      }
    });
  }

  idle(): Promise<void> { return this.serial.idle(); }
}
