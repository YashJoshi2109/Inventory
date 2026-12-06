/**
 * Which device is looking at the download page, so it can offer the right
 * file first. Detection only chooses what is highlighted: every option stays
 * one tap away, because a guess can be wrong.
 *
 * The user-agent string decides the operating system. On a Mac it cannot tell
 * Apple silicon from Intel (every Mac browser says "Intel Mac OS X"), so the
 * CPU comes from User-Agent Client Hints where the browser offers them
 * (Chromium-based browsers); Safari and Firefox leave it unknown, and the page
 * then explains how to check.
 */

export type OsFamily = "windows" | "macos" | "android" | "ios" | "linux" | "chromeos" | "other";
export type CpuArch = "arm" | "x86" | "unknown";

export interface PlatformHints {
  userAgent: string;
  /** navigator.maxTouchPoints: an iPad asking for the desktop site reports a Mac user agent and touch. */
  maxTouchPoints?: number;
  /** navigator.userAgentData.platform, e.g. "macOS", "Windows". */
  uaPlatform?: string;
  /** High-entropy client hint: "arm" or "x86". */
  architecture?: string;
}

export interface DetectedPlatform {
  os: OsFamily;
  arch: CpuArch;
}

/** The tab the page opens on. */
export type PlatformChoice = "windows" | "mac" | "android" | "ios";

export function detectPlatform(h: PlatformHints): DetectedPlatform {
  const ua = h.userAgent || "";
  let os: OsFamily;
  if (/Android/i.test(ua)) os = "android";
  else if (/iPhone|iPad|iPod/i.test(ua)) os = "ios";
  else if (/Macintosh|Mac OS X/i.test(ua)) os = (h.maxTouchPoints ?? 0) > 1 ? "ios" : "macos";
  else if (/Windows Phone/i.test(ua)) os = "other";
  else if (/Windows NT|Win64|Win32|Windows/i.test(ua)) os = "windows";
  else if (/CrOS/i.test(ua)) os = "chromeos";
  else if (/Linux|X11/i.test(ua)) os = "linux";
  else os = "other";

  let arch: CpuArch = "unknown";
  // Trust the hint only when it describes the same system as the user agent.
  const hintOs = (h.uaPlatform ?? "").toLowerCase();
  const sameSystem =
    (os === "macos" && hintOs === "macos") || (os === "windows" && hintOs === "windows");
  if (sameSystem) {
    const a = (h.architecture ?? "").toLowerCase();
    if (a === "arm") arch = "arm";
    else if (a === "x86") arch = "x86";
  }
  return { os, arch };
}

export function initialChoice(d: DetectedPlatform): PlatformChoice {
  switch (d.os) {
    case "macos": return "mac";
    case "android": return "android";
    case "ios": return "ios";
    default: return "windows";
  }
}

interface NavigatorUAData {
  platform?: string;
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; platform?: string }>;
}

/** Reads the hints from the browser. Never throws; a refused hint is left out. */
export async function readPlatformHints(nav: Navigator = navigator): Promise<PlatformHints> {
  const hints: PlatformHints = { userAgent: nav.userAgent, maxTouchPoints: nav.maxTouchPoints };
  const uaData = (nav as Navigator & { userAgentData?: NavigatorUAData }).userAgentData;
  if (uaData) {
    hints.uaPlatform = uaData.platform;
    try {
      const high = await uaData.getHighEntropyValues?.(["architecture"]);
      if (high?.architecture) hints.architecture = high.architecture;
    } catch {
      // The browser declined; the CPU stays unknown.
    }
  }
  return hints;
}
