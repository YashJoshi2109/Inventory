/**
 * "Check for Updates": the program reads the published latest.json and, when
 * a newer version is out, says so and links to the download page. It never
 * downloads or installs anything itself.
 *
 * Off by default. While it is off this file makes no request at all. When the
 * person turns it on (Help > Check for Updates Automatically), the main
 * process may fetch exactly one URL -- the configured latest.json -- and only
 * while the computer is online:
 *
 *   - https only (plain http only to 127.0.0.1 / localhost, for tests), no
 *     user name, password or fragment in the address;
 *   - any other URL is refused and recorded with the program's other refused
 *     requests (the same list the e2e suite asserts is empty);
 *   - no redirects, a 15 s timeout, and a 64 KB cap on the answer.
 *
 * Settings live in config.ini, beside the data, so they travel with the
 * folder (host.py ignores the section):
 *
 *     [updates]
 *     check_for_updates = yes            yes | no (default no)
 *     url = https://.../desktop/latest.json      optional; the build's default otherwise
 *     download_page = https://.../download       optional; the build's default otherwise
 *
 * Nothing here imports Electron: main.ts passes `isOnline`, the settings and
 * the fetch, and the unit tests pass fakes.
 */
import { compareVersions, isPrerelease, isSemver, parseManifest, type ReleaseManifest } from "./releaseManifest.ts";

export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const UPDATE_FIRST_CHECK_DELAY_MS = 15_000;
export const UPDATE_REQUEST_TIMEOUT_MS = 15_000;
export const UPDATE_MAX_BYTES = 64 * 1024;

/** config.ini's [updates] section, as this file needs it. */
export interface UpdateSettings {
  get(key: string): string;
  set(entries: Record<string, string>): void;
}

export type UpdateStatus =
  | { state: "off" }
  | { state: "unconfigured"; error: string }
  | { state: "checking" }
  | { state: "offline" }
  | { state: "current"; latest: string; checkedUtc: string }
  | { state: "available"; latest: ReleaseManifest; checkedUtc: string }
  | { state: "error"; error: string; checkedUtc: string };

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** An address the program may open or fetch, or why it may not. */
export function resolveHttpsUrl(raw: string, what: string): { url: string } | { error: string } {
  const text = raw.trim();
  if (!text) return { error: `no ${what} is configured` };
  let url: URL;
  try { url = new URL(text); } catch { return { error: `${what} is not a URL: ${text}` }; }
  if (url.username || url.password || url.hash) return { error: `${what} may not carry a user name, password or fragment` };
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    return { error: `${what} must be https: ${text}` };
  }
  return { url: url.href };
}

export interface UpdateCheckerOptions {
  settings: UpdateSettings;
  /** app.getVersion(): the version stamped into package.json at build time. */
  currentVersion: string;
  /** Compiled in by the release build (LEDGER_UPDATES_URL); "" when the build had none. */
  defaultUrl: string;
  defaultDownloadPage: string;
  fetchImpl: typeof fetch;
  isOnline: () => boolean;
  onRefused: (line: string) => void;
  onChange?: (status: UpdateStatus) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => Date;
}

export class UpdateChecker {
  private current: UpdateStatus = { state: "off" };
  private timer: unknown = null;
  private inFlight: Promise<UpdateStatus> | null = null;
  /** Every request this checker sent, for the tests and for honesty. */
  readonly requests: string[] = [];

  constructor(private readonly o: UpdateCheckerOptions) {
    this.current = this.idleStatus();
  }

  enabled(): boolean {
    return /^(yes|true|on|1)$/i.test(this.o.settings.get("check_for_updates"));
  }

  /** The one URL this checker may fetch, or why there is none. */
  feedUrl(): { url: string } | { error: string } {
    return resolveHttpsUrl(this.o.settings.get("url") || this.o.defaultUrl, "update address ([updates] url)");
  }

  /** The page "Download" opens in the browser. */
  downloadPage(): { url: string } | { error: string } {
    return resolveHttpsUrl(this.o.settings.get("download_page") || this.o.defaultDownloadPage, "download page");
  }

  status(): UpdateStatus { return this.current; }

  /** Turning it on checks at once; turning it off cancels the schedule and forgets the result. */
  setEnabled(on: boolean): void {
    this.o.settings.set({ check_for_updates: on ? "yes" : "no" });
    this.stop();
    this.set(this.idleStatus());
    if (on) {
      void this.checkNow();
      this.schedule(UPDATE_CHECK_INTERVAL_MS);
    }
  }

  /** At program start: a first check shortly after, then every few hours. Nothing when off. */
  start(): void {
    this.stop();
    if (this.enabled()) this.schedule(UPDATE_FIRST_CHECK_DELAY_MS);
  }

  stop(): void {
    if (this.timer !== null) (this.o.clearTimer ?? clearTimeout)(this.timer as ReturnType<typeof setTimeout>);
    this.timer = null;
  }

  checkNow(): Promise<UpdateStatus> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.run().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private idleStatus(): UpdateStatus {
    if (!this.enabled()) return { state: "off" };
    const feed = this.feedUrl();
    return "error" in feed ? { state: "unconfigured", error: feed.error } : { state: "off" };
  }

  private schedule(ms: number): void {
    const set = this.o.setTimer ?? ((fn: () => void, d: number) => setTimeout(fn, d));
    this.timer = set(() => {
      this.timer = null;
      void this.checkNow().finally(() => { if (this.enabled()) this.schedule(UPDATE_CHECK_INTERVAL_MS); });
    }, ms);
  }

  private set(s: UpdateStatus): UpdateStatus {
    this.current = s;
    this.o.onChange?.(s);
    return s;
  }

  private async run(): Promise<UpdateStatus> {
    if (!this.enabled()) return this.set({ state: "off" });
    const feed = this.feedUrl();
    if ("error" in feed) return this.set({ state: "unconfigured", error: feed.error });
    if (!this.o.isOnline()) return this.set({ state: "offline" });
    this.set({ state: "checking" });
    const checkedUtc = (this.o.now?.() ?? new Date()).toISOString();
    try {
      const body = await this.guardedFetch(feed.url, feed.url);
      let json: unknown;
      try { json = JSON.parse(body); } catch { throw new Error("latest.json is not JSON"); }
      const manifest = parseManifest(json);
      if (!manifest) throw new Error("latest.json is not a release manifest");
      const mine = this.o.currentVersion;
      if (!isSemver(mine)) throw new Error(`this program's version is not a semantic version: ${mine}`);
      // A pre-release is offered only to someone already on a pre-release.
      const newer = compareVersions(manifest.version, mine) > 0 && (!isPrerelease(manifest.version) || isPrerelease(mine));
      return this.set(newer
        ? { state: "available", latest: manifest, checkedUtc }
        : { state: "current", latest: manifest.version, checkedUtc });
    } catch (e) {
      return this.set({ state: "error", error: e instanceof Error ? e.message : String(e), checkedUtc });
    }
  }

  /** Sends only to `allowed`; anything else is refused and recorded. */
  private async guardedFetch(url: string, allowed: string): Promise<string> {
    if (url !== allowed || !this.enabled()) {
      this.o.onRefused(`updates: refused ${url}`);
      throw new Error(`refused: ${url} is not the configured update address`);
    }
    this.requests.push(url);
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), UPDATE_REQUEST_TIMEOUT_MS);
    try {
      const res = await this.o.fetchImpl(url, {
        method: "GET",
        redirect: "error",
        signal: ctl.signal,
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`update address answered ${res.status}`);
      const len = Number(res.headers.get("content-length") ?? "0");
      if (len > UPDATE_MAX_BYTES) throw new Error("latest.json is too large");
      const text = await res.text();
      if (text.length > UPDATE_MAX_BYTES) throw new Error("latest.json is too large");
      return text;
    } catch (e) {
      if (ctl.signal.aborted) throw new Error("the update address did not answer in time");
      throw e;
    } finally {
      clearTimeout(t);
    }
  }
}
