/**
 * The desktop program's published latest.json, as the download page reads it.
 *
 * Written by the release workflow (desktop/scripts/release-manifest.ts; the
 * shape is defined in desktop/src/releaseManifest.ts and documented in
 * desktop/RELEASING.md). Parsing is all or nothing: if any part is not what a
 * release writes, the page says downloads are unavailable instead of showing
 * a version or a link that may be wrong.
 */

export type ReleasePlatform = "windows" | "macos";
export type ReleaseArch = "x64" | "arm64";
export type ReleaseKind = "zip" | "portable-exe" | "dmg";

export interface ReleaseFile {
  platform: ReleasePlatform;
  arch: ReleaseArch;
  kind: ReleaseKind;
  name: string;
  size: number;
  sha256: string;
  url: string;
}

export interface ReleaseManifest {
  version: string;
  released_at: string;
  files: ReleaseFile[];
}

/** Where the lab's downloads bucket is served from, unless VITE_DOWNLOADS_BASE_URL says otherwise. */
export const DEFAULT_DOWNLOADS_BASE_URL = "https://storage.googleapis.com/sierlab-inv-downloads";

export function downloadsBaseUrl(): string {
  const configured = (import.meta.env.VITE_DOWNLOADS_BASE_URL as string | undefined)?.trim();
  return (configured || DEFAULT_DOWNLOADS_BASE_URL).replace(/\/+$/, "");
}

export function latestJsonUrl(base = downloadsBaseUrl()): string {
  return `${base}/desktop/latest.json`;
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PLATFORMS = new Set(["windows", "macos"]);
const ARCHES = new Set(["x64", "arm64"]);
const KINDS = new Set(["zip", "portable-exe", "dmg"]);

export function parseManifest(value: unknown): ReleaseManifest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.version !== "string" || !SEMVER.test(v.version)) return null;
  if (typeof v.released_at !== "string" || Number.isNaN(Date.parse(v.released_at))) return null;
  if (!Array.isArray(v.files) || v.files.length === 0 || v.files.length > 20) return null;
  const files: ReleaseFile[] = [];
  for (const raw of v.files) {
    if (!raw || typeof raw !== "object") return null;
    const f = raw as Record<string, unknown>;
    if (typeof f.platform !== "string" || !PLATFORMS.has(f.platform)) return null;
    if (typeof f.arch !== "string" || !ARCHES.has(f.arch)) return null;
    if (typeof f.kind !== "string" || !KINDS.has(f.kind)) return null;
    if (typeof f.name !== "string" || !/^[\w.-]{1,120}$/.test(f.name)) return null;
    if (typeof f.size !== "number" || !Number.isInteger(f.size) || f.size <= 0) return null;
    if (typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) return null;
    if (typeof f.url !== "string") return null;
    let url: URL;
    try { url = new URL(f.url); } catch { return null; }
    if (url.protocol !== "https:") return null;
    files.push({
      platform: f.platform as ReleasePlatform,
      arch: f.arch as ReleaseArch,
      kind: f.kind as ReleaseKind,
      name: f.name,
      size: f.size,
      sha256: f.sha256,
      url: url.href,
    });
  }
  return { version: v.version, released_at: v.released_at, files };
}

export type LatestResult =
  | { state: "ok"; manifest: ReleaseManifest }
  | { state: "unavailable"; reason: string };

/** Fetches and checks latest.json. Never throws, never invents a version. */
export async function fetchLatest(
  url = latestJsonUrl(),
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<LatestResult> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { cache: "no-store", signal: ctl.signal, headers: { Accept: "application/json" } });
    if (!res.ok) return { state: "unavailable", reason: `the download list answered ${res.status}` };
    let json: unknown;
    try { json = await res.json(); } catch { return { state: "unavailable", reason: "the download list is not readable" }; }
    const manifest = parseManifest(json);
    if (!manifest) return { state: "unavailable", reason: "the download list is not in the expected format" };
    return { state: "ok", manifest };
  } catch {
    return { state: "unavailable", reason: ctl.signal.aborted ? "the download list did not answer in time" : "the download list could not be reached" };
  } finally {
    clearTimeout(timer);
  }
}

export function findFile(m: ReleaseManifest, platform: ReleasePlatform, kind: ReleaseKind): ReleaseFile | undefined {
  return m.files.find((f) => f.platform === platform && f.kind === kind);
}

/** 98765432 -> "94.2 MB" (binary units, as Windows shows them). */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} bytes`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatReleaseDate(iso: string, locale?: string): string {
  return new Intl.DateTimeFormat(locale ?? "en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" })
    .format(new Date(iso));
}
