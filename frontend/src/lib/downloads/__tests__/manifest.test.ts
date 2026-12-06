import { describe, expect, it } from "vitest";
import {
  fetchLatest, findFile, formatBytes, formatReleaseDate, latestJsonUrl, parseManifest, type ReleaseManifest,
} from "../manifest";

const HASH = "0123456789abcdef".repeat(4);

export const SAMPLE: ReleaseManifest = {
  version: "1.2.0",
  released_at: "2026-12-05T18:00:00.000Z",
  files: [
    { platform: "windows", arch: "x64", kind: "zip", name: "InventoryLedger-win-x64.zip", size: 98_765_432, sha256: HASH, url: "https://dl.example.test/desktop/1.2.0/InventoryLedger-win-x64.zip" },
    { platform: "windows", arch: "x64", kind: "portable-exe", name: "InventoryLedger.exe", size: 97_000_000, sha256: HASH, url: "https://dl.example.test/desktop/1.2.0/InventoryLedger.exe" },
    { platform: "macos", arch: "arm64", kind: "dmg", name: "InventoryLedger-mac-arm64.dmg", size: 110_000_000, sha256: HASH, url: "https://dl.example.test/desktop/1.2.0/InventoryLedger-mac-arm64.dmg" },
    { platform: "macos", arch: "arm64", kind: "zip", name: "InventoryLedger-mac-arm64.zip", size: 105_000_000, sha256: HASH, url: "https://dl.example.test/desktop/1.2.0/InventoryLedger-mac-arm64.zip" },
  ],
};

const clone = () => JSON.parse(JSON.stringify(SAMPLE));

describe("parseManifest", () => {
  it("accepts what the release workflow writes", () => {
    expect(parseManifest(clone())).toEqual(SAMPLE);
    expect(parseManifest({ ...clone(), version: "2.0.0-rc.1" })?.version).toBe("2.0.0-rc.1");
  });

  it("rejects anything else, whole", () => {
    const bad: unknown[] = [
      null, "1.2.0", [], {},
      { ...clone(), version: "v1.2.0" },
      { ...clone(), version: "latest" },
      { ...clone(), released_at: "yesterday" },
      { ...clone(), files: [] },
      { ...clone(), files: "x" },
      { ...clone(), files: [{ ...SAMPLE.files[0], url: "http://dl.example.test/a.zip" }] },
      { ...clone(), files: [{ ...SAMPLE.files[0], url: "javascript:alert(1)" }] },
      { ...clone(), files: [{ ...SAMPLE.files[0], sha256: HASH.toUpperCase() }] },
      { ...clone(), files: [{ ...SAMPLE.files[0], size: 0 }] },
      { ...clone(), files: [{ ...SAMPLE.files[0], size: 1.5 }] },
      { ...clone(), files: [{ ...SAMPLE.files[0], platform: "linux" }] },
      { ...clone(), files: [{ ...SAMPLE.files[0], kind: "msi" }] },
      { ...clone(), files: [{ ...SAMPLE.files[0], name: "../etc/passwd" }] },
      { ...clone(), files: [SAMPLE.files[0], null] },
    ];
    for (const b of bad) expect(parseManifest(b)).toBeNull();
  });
});

describe("fetchLatest", () => {
  const respond = (body: string, status = 200) =>
    (async () => new Response(body, { status })) as unknown as typeof fetch;

  it("returns the manifest when it is valid", async () => {
    const r = await fetchLatest("https://x.test/desktop/latest.json", respond(JSON.stringify(SAMPLE)));
    expect(r).toEqual({ state: "ok", manifest: SAMPLE });
  });

  it("reports unavailable, with a reason, for every failure", async () => {
    expect((await fetchLatest("u", respond("", 404))).state).toBe("unavailable");
    expect((await fetchLatest("u", respond("<html>"))).state).toBe("unavailable");
    expect((await fetchLatest("u", respond(JSON.stringify({ version: "9.9.9" })))).state).toBe("unavailable");
    const failing = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    expect(await fetchLatest("u", failing)).toEqual({ state: "unavailable", reason: "the download list could not be reached" });
    const hanging = ((_: string, init: RequestInit) => new Promise((_r, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })) as unknown as typeof fetch;
    expect(await fetchLatest("u", hanging, 10)).toEqual({ state: "unavailable", reason: "the download list did not answer in time" });
  });

  it("asks for a fresh copy every time", async () => {
    let init: RequestInit | undefined;
    const spy = (async (_: string, i: RequestInit) => { init = i; return new Response(JSON.stringify(SAMPLE)); }) as unknown as typeof fetch;
    await fetchLatest("u", spy);
    expect(init?.cache).toBe("no-store");
  });
});

describe("helpers", () => {
  it("builds the latest.json address from the base", () => {
    expect(latestJsonUrl("https://storage.googleapis.com/b")).toBe("https://storage.googleapis.com/b/desktop/latest.json");
  });

  it("finds files by platform and kind", () => {
    expect(findFile(SAMPLE, "windows", "zip")?.name).toBe("InventoryLedger-win-x64.zip");
    expect(findFile(SAMPLE, "macos", "dmg")?.name).toBe("InventoryLedger-mac-arm64.dmg");
    expect(findFile(SAMPLE, "macos", "portable-exe")).toBeUndefined();
  });

  it("formats sizes and dates for people", () => {
    expect(formatBytes(512)).toBe("512 bytes");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(98_765_432)).toBe("94.2 MB");
    expect(formatBytes(110_000_000)).toBe("105 MB");
    expect(formatReleaseDate("2026-12-05T18:00:00.000Z")).toBe("December 5, 2026");
  });
});
