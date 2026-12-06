/**
 * Cloud sync for the desktop program, run in the main process only.
 *
 * The program keeps both of its offline storages exactly as before -- the CSV
 * ledgers in data/ (the record, readable in Excel) and the shared sync folder
 * -- and, when the person turns cloud sync on, also pushes its own rows to the
 * cloud relay (backend /api/v1/ledger) and pulls everyone else's whenever the
 * internet is there. The relay client is ledger/service/cloudSync.ts's
 * CloudSync, the phone's own, given:
 *
 *   - Node's fetch, wrapped by `guardedFetch`: a request leaves only when
 *     cloud sync is on (or while connecting), and only to the one configured
 *     origin. Anything else is refused and recorded with the program's other
 *     refused requests;
 *   - an absolute base URL from config.ini `[cloud] base_url` (default the
 *     lab's cloud app). https only, except a loopback address for testing;
 *   - a token store backed by config.ini's [cloud] section, so the device
 *     token stays in the main process and never reaches the page.
 *
 * Pulled rows go into data/synced/cloud/ through FolderInstall.importCloudRows
 * (ledger/node/folderSync.ts), beside the folder's pulled files, and reach the
 * page through the same readShared the folder uses. So a row that arrives by
 * both roads is one row.
 *
 * Nothing here imports Electron: main.ts passes `isOnline` (net.isOnline) and
 * the config, and the unit tests pass fakes.
 */
import { CloudSync, type KeyValueStore } from "../../ledger/service/cloudSync.ts";
import type { CloudSyncReport, CloudSyncStatus, ImportRows } from "../../ledger/service/types.ts";
import type { EventRow, ItemRow } from "../../ledger/core/schema.ts";

export const DEFAULT_CLOUD_BASE_URL = "https://inventory-brown-beta.vercel.app/api/v1";
/** A background sync this often while online and connected (the brief: every 30-60 s). */
export const CLOUD_INTERVAL_MS = 45_000;
/** How often the main process looks at the network, to sync at once on reconnecting. */
export const CLOUD_POLL_MS = 5_000;
/** After a scan, a sync this soon, so a row reaches the cloud without waiting a full interval. */
export const CLOUD_NUDGE_MS = 3_000;
/** A request that has not answered by then is treated as the cloud being unreachable. */
export const CLOUD_REQUEST_TIMEOUT_MS = 20_000;

/** config.ini's [cloud] section, as this file needs it. */
export interface CloudSettings {
  get(key: string): string;
  set(entries: Record<string, string>): void;
}

/** What the controller needs from the install: the own ledgers, and a place for pulled rows. */
export interface CloudInstall {
  readAll(): Promise<{ items: ItemRow[]; events: EventRow[] }>;
  importCloudRows: ImportRows;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The configured relay base, or why it is refused. https only, so a token
 * never crosses the network in the clear; plain http only to this computer
 * (a local backend under test).
 */
export function resolveCloudBase(raw: string): { baseUrl: string; origin: string } | { error: string } {
  const text = raw.trim() || DEFAULT_CLOUD_BASE_URL;
  let url: URL;
  try { url = new URL(text); } catch { return { error: `[cloud] base_url is not a URL: ${text}` }; }
  if (url.username || url.password || url.search || url.hash) {
    return { error: "[cloud] base_url may not carry a user name, password, query or fragment" };
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    return { error: `[cloud] base_url must be https (plain http only to this computer): ${text}` };
  }
  return { baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, origin: url.origin };
}

/**
 * CloudSync's token store, kept as plain keys in config.ini's [cloud] section
 * (configparser-safe: one line, no `%`, which host.py's interpolation would
 * choke on). CloudSync stores one JSON value per device id; this device has
 * one id, so the key is ignored and the fields are spread over named keys.
 */
const FIELDS: [json: string, ini: string][] = [
  ["token", "device_token"],
  ["label", "device_label"],
  ["cursor", "cursor"],
  ["lastSyncedUtc", "last_synced_utc"],
  ["lastAttemptUtc", "last_attempt_utc"],
  ["lastError", "last_error"],
  ["lastSentUtc", "last_sent_utc"],
  ["lastSentRows", "last_sent_rows"],
  ["lastReceivedUtc", "last_received_utc"],
  ["lastReceivedRows", "last_received_rows"],
];
const NUMERIC = new Set(["cursor", "lastSentRows", "lastReceivedRows"]);

const iniSafe = (v: string) => v.replace(/[\r\n%]+/g, " ").slice(0, 400);

export function configTokenStore(settings: CloudSettings): KeyValueStore {
  return {
    getItem: () => {
      const out: Record<string, unknown> = {};
      for (const [json, ini] of FIELDS) {
        const v = settings.get(ini);
        out[json] = NUMERIC.has(json) ? Number(v || 0) : json === "token" || json === "label" ? v : (v || null);
      }
      return JSON.stringify(out);
    },
    setItem: (_key, value) => {
      const parsed = JSON.parse(value) as Record<string, unknown>;
      const entries: Record<string, string> = {};
      for (const [json, ini] of FIELDS) {
        if (json in parsed) entries[ini] = iniSafe(parsed[json] == null ? "" : String(parsed[json]));
      }
      settings.set(entries);
    },
    removeItem: () => settings.set(Object.fromEntries(FIELDS.map(([, ini]) => [ini, ""]))),
  };
}

export interface CloudControllerOptions {
  settings: CloudSettings;
  deviceId: string;
  install: CloudInstall;
  /** Node's global fetch in the program; a fake relay in the tests. */
  fetchImpl?: typeof fetch;
  isOnline: () => boolean;
  now?: () => number;
  intervalMs?: number;
  pollMs?: number;
  nudgeMs?: number;
  /** Called with "METHOD url" for every request the network policy refused. */
  onRefused?: (request: string) => void;
}

export class CloudController {
  /** Every request that left for the cloud, "METHOD url", in order. */
  readonly sent: string[] = [];
  /** Every request the network policy refused. */
  readonly refused: string[] = [];
  /** Test hook: pretend the computer is offline. */
  forceOffline = false;

  private readonly client: CloudSync | null;
  private readonly origin: string;
  private readonly configError: string | null;
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;
  private connecting = false;
  private reachable: boolean | undefined;
  private notice: string | null = null;
  private generation = 0;
  private lastRun = 0;
  private wasOnline = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: CloudControllerOptions) {
    this.doFetch = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
    this.now = opts.now ?? (() => Date.now());
    const base = resolveCloudBase(opts.settings.get("base_url"));
    if ("error" in base) {
      this.client = null;
      this.origin = "";
      this.configError = base.error;
      return;
    }
    this.origin = base.origin;
    this.configError = null;
    this.client = new CloudSync({
      baseUrl: base.baseUrl,
      deviceId: opts.deviceId,
      fetchImpl: this.guardedFetch,
      storage: configTokenStore(opts.settings),
      now: this.now,
      online: () => this.online(),
    });
  }

  private online(): boolean { return !this.forceOffline && this.opts.isOnline(); }

  /** On when this computer holds a device token. Off is the default: no request at all. */
  enabled(): boolean { return Boolean(this.client?.status().connected); }

  /**
   * The network policy for the main process. A request leaves only while
   * cloud sync is on (or for the connect call itself), only to the configured
   * origin, never following a redirect elsewhere.
   */
  private guardedFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    let url: URL;
    try { url = new URL(input instanceof Request ? input.url : String(input)); } catch { url = new URL("invalid:"); }
    const allowed = (this.connecting || this.enabled()) && url.origin === this.origin;
    if (!allowed) {
      const line = `${method} ${url.href}`;
      this.refused.push(line);
      this.opts.onRefused?.(line);
      throw new Error("refused by the desktop program's network policy");
    }
    this.sent.push(`${method} ${url.href}`);
    try {
      const res = await this.doFetch(url, {
        ...init, redirect: "error", signal: AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT_MS),
      });
      this.reachable = true;
      return res;
    } catch (e) {
      this.reachable = false;
      throw e;
    }
  };

  status(): CloudSyncStatus {
    const base: CloudSyncStatus = this.client ? this.client.status() : {
      connected: false, deviceId: this.opts.deviceId, label: "", endpoint: "", online: false,
      lastSyncedUtc: null, lastAttemptUtc: null, lastError: this.configError, cursor: 0, requests: 0,
    };
    return {
      ...base,
      online: this.online(),
      requests: this.sent.length,
      host: "desktop",
      ...(this.reachable === undefined ? {} : { reachable: this.reachable }),
      generation: this.generation,
      notice: this.notice,
    };
  }

  /** Sign in once and register this computer. The password lives only for this call. */
  async connect(username: string, password: string, label: string): Promise<CloudSyncStatus> {
    if (!this.client) throw new Error(this.configError ?? "cloud sync is not configured");
    if (!username || !password) throw new Error("a username and a password are needed, once");
    this.connecting = true;
    try {
      await this.client.connect(username, password, label || "Lab computer");
    } finally {
      this.connecting = false;
    }
    this.notice = "Cloud sync is on. The CSV ledgers and the sync folder carry on as before.";
    this.lastRun = this.now();
    return this.status();
  }

  /** Revoke the token at the relay and forget it here. From then on no request leaves. */
  async disconnect(): Promise<CloudSyncStatus> {
    if (!this.client || !this.enabled()) return this.status();
    const r = await this.client.revoke();
    this.reachable = undefined;
    this.notice = r.revoked
      ? "Cloud sync is off. The cloud revoked this computer's token; the rows it already sent stay there."
      : `Cloud sync is off here, but the cloud could not revoke the token (${r.error}). `
        + `An admin can revoke ${this.opts.deviceId} in the cloud.`;
    return this.status();
  }

  /** One sync now: own rows from the CSV files up, everyone else's down into data/synced/cloud/. */
  async syncNow(): Promise<CloudSyncReport> {
    if (!this.client) {
      return {
        ok: false, error: this.configError ?? "cloud sync is not configured", at: new Date(this.now()).toISOString(),
        pushed: { items: 0, events: 0 }, duplicates: 0, pushRefused: [], relayCollisions: [], pulled: 0,
        imported: { items: 0, events: 0 }, collisions: [], skipped: [],
      };
    }
    this.lastRun = this.now();
    const local = this.enabled() ? await this.opts.install.readAll() : { items: [], events: [] };
    return this.client.sync(local, async (rows) => {
      const r = await this.opts.install.importCloudRows(rows);
      if (r.itemsAdded || r.eventsAdded) this.generation++;
      return r;
    });
  }

  /**
   * The schedule: called every few seconds. Syncs when connected and online,
   * at once after the network comes back, and otherwise once an interval.
   */
  tick(): void {
    const online = this.online();
    const back = online && !this.wasOnline;
    this.wasOnline = online;
    if (!online || !this.enabled()) return;
    if (back || this.now() - this.lastRun >= (this.opts.intervalMs ?? CLOUD_INTERVAL_MS)) {
      void this.syncNow().catch(() => undefined);
    }
  }

  /** After a scan: sync soon, without making the scan wait for it. */
  nudge(): void {
    if (!this.enabled() || this.nudgeTimer) return;
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null;
      if (this.enabled() && this.online()) void this.syncNow().catch(() => undefined);
    }, this.opts.nudgeMs ?? CLOUD_NUDGE_MS);
    this.nudgeTimer.unref?.();
  }

  start(): void {
    if (this.timer) return;
    this.wasOnline = this.online();
    this.timer = setInterval(() => this.tick(), this.opts.pollMs ?? CLOUD_POLL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.timer = null;
    this.nudgeTimer = null;
  }
}
