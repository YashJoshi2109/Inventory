/**
 * CloudSync -- the cloud relay transport (plan Phase 4), for any device.
 *
 * Written for phones first, but nothing here assumes a browser: the HTTP
 * client (`fetchImpl`), the token store (`storage`), the clock and the online
 * flag are all injected, and it imports only ledger/core and service types. The
 * desktop program's main process can construct it with Node's global fetch,
 * an absolute `baseUrl`, and a `storage` backed by its own config file, so the
 * device token never reaches the renderer. In a browser the defaults are
 * window.localStorage and navigator.onLine; outside one, the token lives in
 * memory until the caller passes a store.
 *
 * A phone has no host and no folder. When it is online it pushes its own rows
 * to the relay (backend `/api/v1/ledger`) and pulls everyone else's; offline it
 * does nothing at all, and the ledger keeps working from IndexedDB. Every
 * decision -- own rows up, others down, no shrinking, no sandbox -- comes from
 * core/cloudSync.ts, which runs the sync folder's own planner. Merging is the
 * store's union by event_id. Status is recomputed here, never fetched: the
 * relay is a mirror of rows, not an authority.
 *
 * Credentials: the person signs in once with their cloud account. That access
 * token is used for one request -- registering this device id -- and then
 * dropped. What is kept (in `storage`, per device id) is the per-device token
 * the relay issued, which can push rows for this device only and which an owner
 * or admin can revoke. Nothing secret is built into the bundle.
 *
 * "Last synced to cloud" is written only when a sync reached the relay and
 * finished: an offline attempt or a failure updates the attempt time and the
 * error, never the success time.
 */
import { batches, planCloudPush, selectCloudPull, type CloudManifest, type CloudRow } from "../core/cloudSync.ts";
import type { EventRow, ItemRow } from "../core/schema.ts";
import type { LocationCatalog } from "../core/locations.ts";
import type { CloudChannel, CloudSyncReport, CloudSyncStatus, ImportRows } from "./types.ts";

/** The subset of Web Storage this needs, so tests can pass a Map-backed one. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CloudSyncOptions {
  /**
   * The cloud API base: "/api/v1" when served by the cloud app's origin, or an
   * absolute URL (https://<cloud app>/api/v1) from a desktop main process.
   */
  baseUrl: string;
  deviceId: string;
  fetchImpl?: typeof fetch;
  /**
   * Where the device token, cursor and last-synced time are kept. Defaults to
   * window.localStorage in a browser; a desktop main process passes one backed
   * by its config file.
   */
  storage?: KeyValueStore;
  now?: () => number;
  online?: () => boolean;
  /** Only a sandbox install may take in a sandbox device's rows. */
  acceptSandbox?: boolean;
  /** Rows per push request; the relay caps a request at 2000 rows and 1 MiB. */
  batchSize?: number;
  /** Rows per pull page; the relay caps it at 1000. */
  pageSize?: number;
}

interface Persisted {
  token: string;
  label: string;
  cursor: number;
  lastSyncedUtc: string | null;
  lastAttemptUtc: string | null;
  lastError: string | null;
  /** The last sync that sent rows of this device, and how many the relay took. */
  lastSentUtc: string | null;
  lastSentRows: number;
  /** The last sync that brought rows from other devices (the cloud included), and how many were new here. */
  lastReceivedUtc: string | null;
  lastReceivedRows: number;
  /** The cloud's places as last fetched, kept so they scan offline. */
  catalog: LocationCatalog | null;
}

const EMPTY: Persisted = {
  token: "", label: "", cursor: 0, lastSyncedUtc: null, lastAttemptUtc: null, lastError: null, catalog: null,
  lastSentUtc: null, lastSentRows: 0, lastReceivedUtc: null, lastReceivedRows: 0,
};

class RelayError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function memoryStorage(): KeyValueStore {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, v); },
    removeItem: (k) => { m.delete(k); },
  };
}

/** window.localStorage in a page; nothing in Node, whose global one is not a page's. */
function browserStorage(): KeyValueStore | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;                 // blocked by the browser's privacy settings
  }
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export class CloudSync implements CloudChannel {
  private readonly base: string;
  private readonly deviceId: string;
  private readonly doFetch: typeof fetch;
  private readonly storage: KeyValueStore;
  private readonly nowMs: () => number;
  private readonly isOnline: () => boolean;
  private readonly acceptSandbox: boolean;
  private readonly batchSize: number;
  private readonly pageSize: number;
  private readonly key: string;
  private inflight: Promise<CloudSyncReport> | null = null;
  private requests = 0;
  /** What the last disconnect did, in a sentence; cleared by a connect. */
  private notice: string | null = null;

  constructor(opts: CloudSyncOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.deviceId = opts.deviceId;
    this.doFetch = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
    this.storage = opts.storage ?? browserStorage() ?? memoryStorage();
    this.nowMs = opts.now ?? (() => Date.now());
    this.isOnline = opts.online ?? (() => globalThis.navigator?.onLine !== false);
    this.acceptSandbox = opts.acceptSandbox === true;
    this.batchSize = opts.batchSize ?? 500;
    this.pageSize = opts.pageSize ?? 500;
    this.key = `raid_ledger_cloud:${opts.deviceId}`;
  }

  // -- persisted state ------------------------------------------------------

  private load(): Persisted {
    try {
      const raw = this.storage.getItem(this.key);
      return raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<Persisted>) } : { ...EMPTY };
    } catch {
      return { ...EMPTY };
    }
  }

  private save(patch: Partial<Persisted>): Persisted {
    const next = { ...this.load(), ...patch };
    try { this.storage.setItem(this.key, JSON.stringify(next)); } catch { /* storage full or blocked */ }
    return next;
  }

  status(): CloudSyncStatus {
    const s = this.load();
    return {
      connected: Boolean(s.token),
      deviceId: this.deviceId,
      label: s.label,
      endpoint: this.base,
      online: this.isOnline(),
      lastSyncedUtc: s.lastSyncedUtc,
      lastAttemptUtc: s.lastAttemptUtc,
      lastError: s.lastError,
      lastSentUtc: s.lastSentUtc ?? null,
      lastSentRows: s.lastSentRows ?? 0,
      lastReceivedUtc: s.lastReceivedUtc ?? null,
      lastReceivedRows: s.lastReceivedRows ?? 0,
      cursor: s.cursor,
      requests: this.requests,
      notice: this.notice,
      catalog: s.catalog,
    };
  }

  // -- HTTP ---------------------------------------------------------------------

  private async call(path: string, init: RequestInit & { token?: string } = {}): Promise<any> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (init.body) headers["Content-Type"] = "application/json";
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    let res: Response;
    this.requests++;
    try {
      res = await this.doFetch(`${this.base}${path}`, { ...init, headers });
    } catch (e) {
      throw new RelayError(`the cloud is not answering (${(e as Error).message})`, 0);
    }
    let body: any = null;
    try { body = await res.json(); } catch { /* an empty or non-JSON body */ }
    if (!res.ok) {
      const detail = typeof body?.detail === "string" ? body.detail
        : typeof body?.detail?.error === "string" ? body.detail.error
        : `HTTP ${res.status}`;
      throw new RelayError(detail, res.status);
    }
    return body;
  }

  // -- connect ------------------------------------------------------------------

  /**
   * Sign in once and register this device id. The access token lives only for
   * the length of this call; the device token it buys is what is kept.
   */
  async connect(username: string, password: string, label: string): Promise<CloudSyncStatus> {
    if (!this.isOnline()) throw new Error("this device is offline; connect when it is back online");
    const login = await this.call("/auth/login", {
      method: "POST", body: JSON.stringify({ username, password }),
    });
    const access = String(login?.access_token ?? "");
    if (!access) throw new Error("the cloud did not return a session");
    const device = await this.call("/ledger/devices", {
      method: "POST", token: access,
      body: JSON.stringify({ device_id: this.deviceId, label: label.trim() }),
    });
    this.save({ token: String(device.token), label: String(device.label ?? label), lastError: null });
    this.notice = null;
    return this.status();
  }

  /**
   * The phone's Disconnect: revoke this device's token at the relay with the
   * token itself, then forget it here, and say which of the two happened, in
   * the desktop's words. Forgetting the token alone left the device active in
   * the cloud, so anyone holding a copy of the token could still push as it.
   */
  async disconnect(): Promise<void> {
    const r = await this.revoke();
    this.notice = r.revoked
      ? "Cloud sync is off. The cloud revoked this phone's token; the rows it already sent stay there."
      : `Cloud sync is off here, but the cloud could not revoke the token (${r.error}). `
        + `An admin can revoke ${this.deviceId} in the cloud.`;
  }

  /**
   * Revoke this device's token at the relay (`DELETE /ledger/devices/{id}`,
   * authorised by the token itself), then forget it here. The token is
   * forgotten even when the relay cannot be reached: disconnecting must never
   * leave a device still syncing. The rows already pushed stay in the cloud.
   */
  async revoke(): Promise<{ revoked: boolean; error?: string }> {
    const { token } = this.load();
    if (!token) return { revoked: false, error: "this device is not connected to the cloud" };
    try {
      if (!this.isOnline()) throw new RelayError("offline", 0);
      await this.call(`/ledger/devices/${encodeURIComponent(this.deviceId)}`, { method: "DELETE", token });
      return { revoked: true };
    } catch (e) {
      // 401: the relay already refuses this token, which is what revoking asks for.
      if (e instanceof RelayError && e.status === 401) return { revoked: true };
      return { revoked: false, error: (e as Error).message };
    } finally {
      this.save({ token: "", lastError: null });
    }
  }

  // -- sync ---------------------------------------------------------------------

  /** One sync at a time: a second call while one runs gets the same result. */
  sync(local: { items: ItemRow[]; events: EventRow[] }, importRows: ImportRows): Promise<CloudSyncReport> {
    if (!this.inflight) {
      this.inflight = this.run(local, importRows).finally(() => { this.inflight = null; });
    }
    return this.inflight;
  }

  private async run(local: { items: ItemRow[]; events: EventRow[] }, importRows: ImportRows): Promise<CloudSyncReport> {
    const at = isoSeconds(this.nowMs());
    const report: CloudSyncReport = {
      ok: false, at, pushed: { items: 0, events: 0 }, duplicates: 0, pushRefused: [],
      relayCollisions: [], pulled: 0, imported: { items: 0, events: 0 }, collisions: [], skipped: [],
    };
    const state = this.load();
    if (!state.token) {
      report.error = "this device is not connected to the cloud";
      return report;
    }
    if (!this.isOnline()) {
      // Not an error: offline is the normal state of a phone in the lab.
      report.offline = true;
      report.error = "offline";
      this.save({ lastAttemptUtc: at });
      return report;
    }
    try {
      // Push: own rows the relay lacks, decided by the folder's planner.
      const manifest = await this.manifest(state.token);
      const push = planCloudPush(this.deviceId, local, manifest);
      report.pushRefused = push.plan.pushRefused;
      for (const kind of ["items", "events"] as const) {
        for (const chunk of batches<ItemRow | EventRow>(push[kind], this.batchSize)) {
          const r = await this.call("/ledger/rows", {
            method: "POST", token: state.token, body: JSON.stringify({ [kind]: chunk }),
          });
          report.pushed[kind] += Number(r.accepted ?? 0);
          report.duplicates += Number(r.duplicates ?? 0);
          report.relayCollisions.push(...((r.collisions ?? []) as string[]));
        }
      }

      // Pull: every row after the cursor, a page at a time. The cursor is saved
      // after each page is in the store, so an interrupted pull resumes there.
      let cursor = state.cursor;
      for (;;) {
        const page = await this.call(`/ledger/rows?since=${cursor}&limit=${this.pageSize}`, { token: state.token });
        const rows = (page.rows ?? []) as CloudRow[];
        report.pulled += rows.length;
        const picked = selectCloudPull(this.deviceId, rows, { acceptSandbox: this.acceptSandbox });
        report.skipped.push(...picked.skipped);
        if (picked.items.length || picked.events.length) {
          const out = await importRows({ items: picked.items, events: picked.events });
          report.imported.items += out.itemsAdded;
          report.imported.events += out.eventsAdded;
          report.collisions.push(...out.collisions);
        }
        cursor = Number(page.next_cursor ?? cursor);
        this.save({ cursor });
        if (!page.has_more) break;
      }
      // The cloud's places, so its printed shelf labels scan as places here.
      // Derived by the cloud on each call; an older cloud without the route
      // leaves the catalog this device already holds.
      try {
        const cat = await this.call("/ledger/locations", { token: state.token });
        if (cat && typeof cat.locations === "object" && cat.locations) {
          this.save({ catalog: {
            locations: cat.locations, aliases: cat.aliases ?? {},
            ...(typeof cat.cloud_device_id === "string" ? { cloud_device_id: cat.cloud_device_id } : {}),
          } });
        }
      } catch (e) {
        if (e instanceof RelayError && e.status === 401) throw e;
      }
      report.ok = true;
      const sent = report.pushed.items + report.pushed.events;
      const received = report.imported.items + report.imported.events;
      this.save({
        lastSyncedUtc: at, lastAttemptUtc: at, lastError: null,
        ...(sent > 0 ? { lastSentUtc: at, lastSentRows: sent } : {}),
        ...(received > 0 ? { lastReceivedUtc: at, lastReceivedRows: received } : {}),
      });
      return report;
    } catch (e) {
      const err = e instanceof RelayError ? e : new RelayError((e as Error).message, 0);
      report.error = err.status === 401
        ? "the cloud refused this device's token (revoked or replaced); connect again"
        : err.message;
      this.save({
        lastAttemptUtc: at,
        lastError: report.error,
        ...(err.status === 401 ? { token: "" } : {}),
      });
      return report;
    }
  }

  private async manifest(token: string): Promise<CloudManifest> {
    const body = await this.call("/ledger/devices", { token });
    const out: Record<string, Record<string, { rows: number; last_seq: number }>> = {};
    for (const d of (body?.devices ?? []) as { device_id: string; files?: Record<string, { rows: number; last_seq: number }> }[]) {
      out[d.device_id] = {};
      for (const [kind, f] of Object.entries(d.files ?? {})) {
        out[d.device_id][kind] = { rows: Number(f.rows ?? 0), last_seq: Number(f.last_seq ?? 0) };
      }
    }
    return out as CloudManifest;
  }
}
