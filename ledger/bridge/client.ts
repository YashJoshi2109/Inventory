/**
 * Browser-side client for the local CSV bridge.
 *
 * Talks only to the local host on the same origin. It performs no domain
 * logic: CSV parsing and serialization both come from ledger/core, so the
 * bytes on disk are produced by exactly one code path no matter which mode
 * wrote them.
 *
 * When no host is present -- the PWA opened directly in a browser tab, say --
 * `available()` is false and the application runs on IndexedDB alone. That is
 * a degraded mode, not a broken one, and the UI says so.
 */
import { parseCsv, toCsv } from "../core/csv.ts";
import { EVENT_COLUMNS, ITEM_COLUMNS, type EventRow, type ItemRow } from "../core/schema.ts";
import type {
  CheckpointFiles, FolderSyncResult, HostMeta, LedgerMirror, MirrorResult, PinVerdict,
  PinVerifier, PublishResult, SharedRows, SyncChannel, SyncStatus,
} from "../service/types.ts";

export type { HostMeta } from "../service/types.ts";

export interface BridgeOptions {
  /** Same-origin by default. Tests override it. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Probe for a local host. Resolves to its meta, or null when absent. */
export async function probeHost(opts: BridgeOptions = {}): Promise<HostMeta | null> {
  const base = opts.baseUrl ?? "";
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  if (!doFetch) return null;
  try {
    const res = await doFetch(`${base}/api/meta`, { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const meta = (await res.json()) as HostMeta;
    return meta?.deviceId ? meta : null;
  } catch {
    return null;                 // no host: offline-only mode, not an error
  }
}

export class HostMirror implements LedgerMirror {
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private online: boolean;

  constructor(private readonly meta: HostMeta, opts: BridgeOptions = {}) {
    this.base = opts.baseUrl ?? "";
    this.doFetch = opts.fetchImpl ?? globalThis.fetch;
    this.online = true;
  }

  available(): boolean { return this.online; }
  hostMeta(): HostMeta { return this.meta; }

  async readAll(): Promise<{ items: ItemRow[]; events: EventRow[] }> {
    const res = await this.doFetch(`${this.base}/api/ledgers`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`bridge read failed: HTTP ${res.status}`);
    const body = (await res.json()) as { items: string; events: string };
    return {
      items: parseCsv(body.items ?? "") as ItemRow[],
      events: parseCsv(body.events ?? "") as EventRow[],
    };
  }

  async write(rows: { items?: ItemRow[]; events?: EventRow[] }): Promise<MirrorResult> {
    const payload: Record<string, string> = {};
    if (rows.items?.length) payload.items = toCsv(rows.items, ITEM_COLUMNS);
    if (rows.events?.length) payload.events = toCsv(rows.events, EVENT_COLUMNS);
    if (!payload.items && !payload.events) {
      return { itemsWritten: 0, eventsWritten: 0, duplicatesSkipped: 0, collisions: [] };
    }

    const res = await this.doFetch(`${this.base}/api/mirror`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`bridge write failed: HTTP ${res.status}`);
    return (await res.json()) as MirrorResult;
  }

  /** Mark the host unreachable so the app degrades instead of throwing per scan. */
  markUnavailable(): void { this.online = false; }
}

/** Used when there is no host at all. Every call is a no-op. */
export class NullMirror implements LedgerMirror {
  available(): boolean { return false; }
  async readAll() { return { items: [] as ItemRow[], events: [] as EventRow[] }; }
  async write(): Promise<MirrorResult> {
    return { itemsWritten: 0, eventsWritten: 0, duplicatesSkipped: 0, collisions: [] };
  }
}

async function postJson(doFetch: typeof fetch, url: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await doFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let parsed: any = {};
  try { parsed = await res.json(); } catch { /* an empty or non-JSON body */ }
  return { status: res.status, body: parsed };
}

/**
 * The admin PIN, checked by the host: hashlib PBKDF2 against config.ini, with
 * an attempt count that lives in the host process, so reloading the page does
 * not reset it. The hash never reaches the browser.
 */
export class HostPinVerifier implements PinVerifier {
  private readonly base: string;
  private readonly doFetch: typeof fetch;

  constructor(opts: BridgeOptions = {}) {
    this.base = opts.baseUrl ?? "";
    this.doFetch = opts.fetchImpl ?? globalThis.fetch;
  }

  async verify(pin: string): Promise<PinVerdict> {
    try {
      const { body } = await postJson(this.doFetch, `${this.base}/api/admin/pin`, { pin });
      if (body?.ok === true) return { ok: true };
      return {
        ok: false,
        reason: body?.reason ?? "wrong",
        retryAfterS: body?.retryAfterS,
        message: body?.message ?? "bad admin PIN",
      };
    } catch {
      return { ok: false, reason: "unavailable", message: "the local host is not answering; admin actions need it" };
    }
  }
}

/**
 * The sync folder through the host. The browser cannot open a folder; the
 * host carries out core/sync.ts's rules on the file side and hands back the
 * peers' rows as CSV, which is parsed here by ledger/core.
 */
export class HostSync implements SyncChannel {
  private readonly base: string;
  private readonly doFetch: typeof fetch;

  constructor(opts: BridgeOptions = {}) {
    this.base = opts.baseUrl ?? "";
    this.doFetch = opts.fetchImpl ?? globalThis.fetch;
  }

  async status(): Promise<SyncStatus> {
    const res = await this.doFetch(`${this.base}/api/sync`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`sync status failed: HTTP ${res.status}`);
    return (await res.json()) as SyncStatus;
  }

  async setFolder(path: string): Promise<SyncStatus> {
    const { status, body } = await postJson(this.doFetch, `${this.base}/api/sync/folder`, { path });
    if (status !== 200) throw new Error(body?.error ?? `HTTP ${status}`);
    return body as SyncStatus;
  }

  async sync(): Promise<FolderSyncResult> {
    try {
      const { status, body } = await postJson(this.doFetch, `${this.base}/api/sync`, {});
      if (status !== 200) return { ok: false, error: body?.error ?? `HTTP ${status}` };
      return body as FolderSyncResult;
    } catch (e) {
      return { ok: false, error: `the local host is not answering: ${(e as Error).message}` };
    }
  }

  async readShared(): Promise<SharedRows> {
    const res = await this.doFetch(`${this.base}/api/ledgers`, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`bridge read failed: HTTP ${res.status}`);
    const body = (await res.json()) as {
      synced?: { name: string; text: string }[];
      checkpoints?: { name: string; text: string }[];
    };
    const out: SharedRows = { items: [], events: [], files: [] };
    for (const f of [...(body.checkpoints ?? []), ...(body.synced ?? [])]) {
      const rows = parseCsv(f.text ?? "");
      if (f.name.startsWith("items_")) out.items.push(...(rows as ItemRow[]));
      else out.events.push(...(rows as EventRow[]));      // log_* and event_log_*
      out.files.push(f.name);
    }
    return out;
  }

  async publishCheckpoint(pin: string, files: CheckpointFiles): Promise<PublishResult> {
    const { body } = await postJson(this.doFetch, `${this.base}/api/admin/checkpoint`, { pin, ...files });
    return body as PublishResult;
  }
}
