/**
 * latest.json: what a release publishes, what the download page shows and what
 * "Check for Updates" reads. One file per release folder and one at
 * desktop/latest.json for the newest stable release:
 *
 *     {
 *       "version": "1.2.0",
 *       "released_at": "2026-12-05T18:00:00Z",
 *       "files": [
 *         { "platform": "windows", "arch": "x64", "kind": "zip",
 *           "name": "InventoryLedger-win-x64.zip", "size": 98765432,
 *           "sha256": "<64 hex>", "url": "https://.../desktop/1.2.0/InventoryLedger-win-x64.zip" },
 *         ...
 *       ]
 *     }
 *
 * Built by scripts/release-manifest.ts in the release workflow, parsed here by
 * the update checker. frontend/src/lib/downloads/manifest.ts parses the same
 * shape for the download page. Nothing here imports Electron or touches disk.
 */

export type Platform = "windows" | "macos";
export type Arch = "x64" | "arm64";
/** zip: the folder to unzip (Windows) or the zipped .app (macOS); portable-exe: the bare exe; dmg: the disk image. */
export type Kind = "zip" | "portable-exe" | "dmg";

export interface ReleaseFile {
  platform: Platform;
  arch: Arch;
  kind: Kind;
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

/** Semantic version without build metadata: 1.2.3 or 1.2.3-rc.1. */
export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/**
 * Every file a release carries, by the name electron-builder and zip-win.mjs
 * give it. A release with a missing or unexpected file is refused, so the
 * page never offers a download that is not there.
 */
export const RELEASE_FILES: Readonly<Record<string, Pick<ReleaseFile, "platform" | "arch" | "kind">>> = {
  "InventoryLedger-win-x64.zip": { platform: "windows", arch: "x64", kind: "zip" },
  "InventoryLedger.exe": { platform: "windows", arch: "x64", kind: "portable-exe" },
  "InventoryLedger-mac-arm64.dmg": { platform: "macos", arch: "arm64", kind: "dmg" },
  "InventoryLedger-mac-arm64.zip": { platform: "macos", arch: "arm64", kind: "zip" },
};

export function isSemver(v: string): boolean {
  return SEMVER.test(v);
}

export function isPrerelease(v: string): boolean {
  return isSemver(v) && v.includes("-");
}

/**
 * Semver precedence (section 11 of the spec): -1, 0 or 1. Both must be valid;
 * an invalid version throws, because comparing garbage silently is how an
 * update notice tells someone to "upgrade" to an older build.
 */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER.exec(a);
  const pb = SEMVER.exec(b);
  if (!pa || !pb) throw new Error(`not a semantic version: ${!pa ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  const ra = pa[4];
  const rb = pb[4];
  if (ra === undefined && rb === undefined) return 0;
  if (ra === undefined) return 1;
  if (rb === undefined) return -1;
  const xa = ra.split(".");
  const xb = rb.split(".");
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    const na = /^\d+$/.test(xa[i]);
    const nb = /^\d+$/.test(xb[i]);
    if (na && nb) {
      const d = Number(xa[i]) - Number(xb[i]);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (xa[i] !== xb[i]) {
      return xa[i] < xb[i] ? -1 : 1;
    }
  }
  return 0;
}

/** The manifest for one release, files in a fixed order (Windows first). */
export function buildManifest(input: {
  version: string;
  releasedAt: string;
  baseUrl: string;
  files: { name: string; size: number; sha256: string }[];
}): ReleaseManifest {
  if (!isSemver(input.version)) throw new Error(`not a semantic version: ${input.version}`);
  if (Number.isNaN(Date.parse(input.releasedAt))) throw new Error(`not a date: ${input.releasedAt}`);
  const base = input.baseUrl.replace(/\/+$/, "");
  const byName = new Map(input.files.map((f) => [f.name, f]));
  for (const f of input.files) {
    if (!RELEASE_FILES[f.name]) throw new Error(`unexpected file in the release: ${f.name}`);
  }
  const files: ReleaseFile[] = [];
  for (const [name, meta] of Object.entries(RELEASE_FILES)) {
    const f = byName.get(name);
    if (!f) throw new Error(`missing from the release: ${name}`);
    if (!/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`bad SHA-256 for ${name}`);
    if (!Number.isInteger(f.size) || f.size <= 0) throw new Error(`bad size for ${name}: ${f.size}`);
    files.push({ ...meta, name, size: f.size, sha256: f.sha256, url: `${base}/${encodeURIComponent(name)}` });
  }
  return { version: input.version, released_at: new Date(input.releasedAt).toISOString(), files };
}

const PLATFORMS = new Set<string>(["windows", "macos"]);
const ARCHES = new Set<string>(["x64", "arm64"]);
const KINDS = new Set<string>(["zip", "portable-exe", "dmg"]);

/**
 * A latest.json as fetched, or null when any part of it is not what a release
 * writes. All or nothing: a half-valid manifest is not shown.
 */
export function parseManifest(value: unknown): ReleaseManifest | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.version !== "string" || !isSemver(v.version)) return null;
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
      platform: f.platform as Platform, arch: f.arch as Arch, kind: f.kind as Kind,
      name: f.name, size: f.size, sha256: f.sha256, url: url.href,
    });
  }
  return { version: v.version, released_at: v.released_at, files };
}
