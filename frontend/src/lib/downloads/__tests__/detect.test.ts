import { describe, expect, it } from "vitest";
import { detectPlatform, initialChoice, readPlatformHints } from "../detect";

export const UA = {
  windowsChrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  windowsEdge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  macChrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  macSafari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  macFirefox: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:133.0) Gecko/20100101 Firefox/133.0",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  chromeos: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  windowsPhone: "Mozilla/5.0 (Windows Phone 10.0; Android 6.0.1; Microsoft; Lumia 950) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/52.0.2743.116 Mobile Safari/537.36 Edge/15.14977",
};

describe("detectPlatform", () => {
  it("recognises each operating system from the user agent", () => {
    expect(detectPlatform({ userAgent: UA.windowsChrome }).os).toBe("windows");
    expect(detectPlatform({ userAgent: UA.windowsEdge }).os).toBe("windows");
    expect(detectPlatform({ userAgent: UA.macSafari }).os).toBe("macos");
    expect(detectPlatform({ userAgent: UA.iphone }).os).toBe("ios");
    expect(detectPlatform({ userAgent: UA.ipad }).os).toBe("ios");
    expect(detectPlatform({ userAgent: UA.android }).os).toBe("android");
    expect(detectPlatform({ userAgent: UA.linux }).os).toBe("linux");
    expect(detectPlatform({ userAgent: UA.chromeos }).os).toBe("chromeos");
    expect(detectPlatform({ userAgent: UA.windowsPhone }).os).toBe("android");
    expect(detectPlatform({ userAgent: "" }).os).toBe("other");
  });

  it("treats an iPad asking for the desktop site (Mac user agent with touch) as iOS", () => {
    expect(detectPlatform({ userAgent: UA.macSafari, maxTouchPoints: 5 }).os).toBe("ios");
    expect(detectPlatform({ userAgent: UA.macSafari, maxTouchPoints: 0 }).os).toBe("macos");
  });

  it("tells Apple silicon from Intel only from a matching client hint", () => {
    expect(detectPlatform({ userAgent: UA.macChrome, uaPlatform: "macOS", architecture: "arm" }))
      .toEqual({ os: "macos", arch: "arm" });
    expect(detectPlatform({ userAgent: UA.macChrome, uaPlatform: "macOS", architecture: "x86" }))
      .toEqual({ os: "macos", arch: "x86" });
    // Safari and Firefox: no hints, so unknown, not a guess from "Intel Mac OS X".
    expect(detectPlatform({ userAgent: UA.macSafari })).toEqual({ os: "macos", arch: "unknown" });
    expect(detectPlatform({ userAgent: UA.macFirefox })).toEqual({ os: "macos", arch: "unknown" });
    // A hint from a different system (an overridden user agent) is ignored.
    expect(detectPlatform({ userAgent: UA.macChrome, uaPlatform: "Linux", architecture: "x86" }).arch).toBe("unknown");
  });

  it("opens the matching tab, and Windows for systems with no build", () => {
    expect(initialChoice({ os: "windows", arch: "unknown" })).toBe("windows");
    expect(initialChoice({ os: "macos", arch: "x86" })).toBe("mac");
    expect(initialChoice({ os: "android", arch: "unknown" })).toBe("android");
    expect(initialChoice({ os: "ios", arch: "unknown" })).toBe("ios");
    expect(initialChoice({ os: "linux", arch: "unknown" })).toBe("windows");
  });
});

describe("readPlatformHints", () => {
  it("reads client hints when present and survives a refusal", async () => {
    const withHints = {
      userAgent: UA.macChrome,
      maxTouchPoints: 0,
      userAgentData: { platform: "macOS", getHighEntropyValues: async () => ({ architecture: "arm" }) },
    } as unknown as Navigator;
    expect(await readPlatformHints(withHints)).toEqual({
      userAgent: UA.macChrome, maxTouchPoints: 0, uaPlatform: "macOS", architecture: "arm",
    });
    const refusing = {
      userAgent: UA.macChrome,
      maxTouchPoints: 0,
      userAgentData: { platform: "macOS", getHighEntropyValues: async () => { throw new Error("no"); } },
    } as unknown as Navigator;
    expect((await readPlatformHints(refusing)).architecture).toBeUndefined();
    const none = { userAgent: UA.macSafari, maxTouchPoints: 0 } as unknown as Navigator;
    expect(await readPlatformHints(none)).toEqual({ userAgent: UA.macSafari, maxTouchPoints: 0 });
  });
});
