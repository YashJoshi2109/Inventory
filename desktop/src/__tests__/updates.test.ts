import { describe, expect, it } from "vitest";
import { buildManifest, compareVersions, parseManifest, type ReleaseManifest } from "../releaseManifest.ts";
import { resolveHttpsUrl, UpdateChecker, type UpdateSettings } from "../updates.ts";

const FEED = "https://storage.example.test/lab-downloads/desktop/latest.json";
const HASH = "a".repeat(64);

function manifest(version: string): ReleaseManifest {
  return buildManifest({
    version,
    releasedAt: "2026-12-05T18:00:00Z",
    baseUrl: `https://storage.example.test/lab-downloads/desktop/${version}`,
    files: [
      { name: "InventoryLedger-win-x64.zip", size: 100, sha256: HASH },
      { name: "InventoryLedger.exe", size: 90, sha256: HASH },
      { name: "InventoryLedger-mac-arm64.dmg", size: 120, sha256: HASH },
      { name: "InventoryLedger-mac-arm64.zip", size: 110, sha256: HASH },
    ],
  });
}

function settings(initial: Record<string, string> = {}): UpdateSettings & { values: Record<string, string> } {
  const values = { ...initial };
  return { values, get: (k) => values[k] ?? "", set: (e) => Object.assign(values, e) };
}

function harness(opts: { initial?: Record<string, string>; online?: boolean; body?: unknown; status?: number; current?: string } = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const refused: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const text = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body ?? manifest("1.1.0"));
    return new Response(text, { status: opts.status ?? 200 });
  }) as unknown as typeof fetch;
  const timers: { fn: () => void; ms: number }[] = [];
  const checker = new UpdateChecker({
    settings: settings(opts.initial),
    currentVersion: opts.current ?? "1.0.0",
    defaultUrl: FEED,
    defaultDownloadPage: "https://inventory.example.test/download",
    fetchImpl,
    isOnline: () => opts.online ?? true,
    onRefused: (l) => refused.push(l),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
  });
  return { checker, calls, refused, timers };
}

describe("release manifest", () => {
  it("lists the four release files with https URLs under the version folder", () => {
    const m = manifest("1.2.0");
    expect(m.files.map((f) => `${f.platform}/${f.arch}/${f.kind}/${f.name}`)).toEqual([
      "windows/x64/zip/InventoryLedger-win-x64.zip",
      "windows/x64/portable-exe/InventoryLedger.exe",
      "macos/arm64/dmg/InventoryLedger-mac-arm64.dmg",
      "macos/arm64/zip/InventoryLedger-mac-arm64.zip",
    ]);
    expect(m.files[0].url).toBe("https://storage.example.test/lab-downloads/desktop/1.2.0/InventoryLedger-win-x64.zip");
    expect(m.released_at).toBe("2026-12-05T18:00:00.000Z");
    expect(parseManifest(JSON.parse(JSON.stringify(m)))).toEqual(m);
  });

  it("refuses a release with a missing or unexpected file, a bad hash or a bad version", () => {
    const base = { version: "1.0.0", releasedAt: "2026-12-05T00:00:00Z", baseUrl: "https://x.test/d/1.0.0" };
    expect(() => buildManifest({ ...base, files: [] })).toThrow(/missing/);
    expect(() => buildManifest({ ...base, files: [{ name: "evil.exe", size: 1, sha256: HASH }] })).toThrow(/unexpected/);
    expect(() => buildManifest({ ...manifest("1.0.0"), ...base, version: "v1.0" })).toThrow(/semantic/);
    const files = manifest("1.0.0").files.map((f) => ({ ...f, sha256: "nothex" }));
    expect(() => buildManifest({ ...base, files })).toThrow(/SHA-256/);
  });

  it("parses all or nothing", () => {
    const good = JSON.parse(JSON.stringify(manifest("1.2.0")));
    expect(parseManifest(null)).toBeNull();
    expect(parseManifest({ ...good, version: "latest" })).toBeNull();
    expect(parseManifest({ ...good, files: [] })).toBeNull();
    expect(parseManifest({ ...good, files: [{ ...good.files[0], url: "http://x.test/a.zip" }] })).toBeNull();
    expect(parseManifest({ ...good, files: [{ ...good.files[0], sha256: "abc" }] })).toBeNull();
    expect(parseManifest({ ...good, files: [{ ...good.files[0], platform: "linux" }] })).toBeNull();
  });

  it("orders versions by semver precedence", () => {
    expect(compareVersions("1.0.0", "1.0.1")).toBe(-1);
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("2.0.0-rc.1", "2.0.0")).toBe(-1);
    expect(compareVersions("2.0.0-rc.2", "2.0.0-rc.10")).toBe(-1);
    expect(compareVersions("2.0.0-alpha", "2.0.0-alpha.1")).toBe(-1);
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(() => compareVersions("1.2", "1.2.3")).toThrow();
  });
});

describe("update checker", () => {
  it("is off by default and then sends nothing, even when asked", async () => {
    const h = harness();
    expect(h.checker.enabled()).toBe(false);
    h.checker.start();
    expect(h.timers).toHaveLength(0);
    expect((await h.checker.checkNow()).state).toBe("off");
    expect(h.calls).toHaveLength(0);
    expect(h.refused).toHaveLength(0);
  });

  it("when on, fetches exactly the configured URL, without redirects, and reports a newer version", async () => {
    const h = harness({ initial: { check_for_updates: "yes" } });
    const s = await h.checker.checkNow();
    expect(s.state).toBe("available");
    if (s.state === "available") expect(s.latest.version).toBe("1.1.0");
    expect(h.calls.map((c) => c.url)).toEqual([FEED]);
    expect(h.calls[0].init?.redirect).toBe("error");
    expect(h.calls[0].init?.method).toBe("GET");
  });

  it("says up to date for the same or an older version, and ignores a pre-release on a stable build", async () => {
    for (const latest of ["1.0.0", "0.9.0", "2.0.0-rc.1"]) {
      const h = harness({ initial: { check_for_updates: "yes" }, body: manifest(latest) });
      expect((await h.checker.checkNow()).state).toBe("current");
    }
  });

  it("does not try while offline", async () => {
    const h = harness({ initial: { check_for_updates: "yes" }, online: false });
    expect((await h.checker.checkNow()).state).toBe("offline");
    expect(h.calls).toHaveLength(0);
  });

  it("reports an error for a bad answer and never a version", async () => {
    for (const [body, status] of [["<html>", 200], [{ version: "9.9.9" }, 200], [manifest("2.0.0"), 404]] as const) {
      const h = harness({ initial: { check_for_updates: "yes" }, body, status });
      const s = await h.checker.checkNow();
      expect(s.state).toBe("error");
    }
  });

  it("refuses a non-https address and makes no request", async () => {
    const h = harness({ initial: { check_for_updates: "yes", url: "http://evil.example.test/latest.json" } });
    const s = await h.checker.checkNow();
    expect(s.state).toBe("unconfigured");
    expect(h.calls).toHaveLength(0);
  });

  it("schedules a first check after start, and turning it off stops and forgets", async () => {
    const h = harness();
    h.checker.setEnabled(true);
    await Promise.resolve();
    expect(h.calls).toHaveLength(1);
    expect(h.timers.length).toBeGreaterThan(0);
    h.checker.setEnabled(false);
    expect(h.checker.status().state).toBe("off");
    const h2 = harness({ initial: { check_for_updates: "yes" } });
    h2.checker.start();
    expect(h2.timers).toHaveLength(1);
    expect(h2.calls).toHaveLength(0);
  });

  it("accepts only https (or loopback http) addresses", () => {
    expect(resolveHttpsUrl("https://a.test/x.json", "x")).toEqual({ url: "https://a.test/x.json" });
    expect(resolveHttpsUrl("http://127.0.0.1:9/x.json", "x")).toEqual({ url: "http://127.0.0.1:9/x.json" });
    expect("error" in resolveHttpsUrl("http://a.test/x.json", "x")).toBe(true);
    expect("error" in resolveHttpsUrl("https://u:p@a.test/x.json", "x")).toBe(true);
    expect("error" in resolveHttpsUrl("", "x")).toBe(true);
  });
});
