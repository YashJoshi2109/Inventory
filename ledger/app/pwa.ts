/**
 * The installable phone app: service worker, install prompt, persistent
 * storage, and the online flag. Platform plumbing only -- no ledger logic.
 *
 * Everything here is gated on __LEDGER_PWA__, so the host's offline bundle
 * (`npm run build`) carries none of it.
 */
import { useEffect, useState } from "react";

/** Chrome's install event; not in the DOM typings. */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

// Chrome fires beforeinstallprompt once, possibly before React has mounted, so
// it is caught at module load and held until the person asks to install.
if (__LEDGER_PWA__ && typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener("appinstalled", () => { deferred = null; notify(); });
}

/** Register the service worker that precaches the app shell. */
export async function registerOfflineShell(): Promise<"registered" | "unsupported" | "failed"> {
  if (!__LEDGER_PWA__) return "unsupported";
  // Only on the web. The desktop program serves the app over its own app://
  // scheme, where a service worker has no meaning and register() rejects.
  if (!/^https?:$/.test(location.protocol)) return "unsupported";
  if ((window as Window & { ledgerDesktop?: unknown }).ledgerDesktop) return "unsupported";
  if (!("serviceWorker" in navigator)) return "unsupported";
  try {
    await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    return "registered";
  } catch {
    return "failed";
  }
}

export type Persistence = "persisted" | "best-effort" | "unsupported";

/**
 * Ask the browser not to evict this origin's IndexedDB. On a phone the ledger
 * rows live only there until they reach the cloud, so eviction would lose
 * scans. Browsers may say no (Chrome grants it to installed apps; Safari after
 * Add to Home Screen); the answer is shown, not assumed.
 */
export async function requestPersistence(): Promise<Persistence> {
  if (!__LEDGER_PWA__) return "unsupported";
  const storage = (navigator as Navigator & { storage?: StorageManager }).storage;
  if (!storage?.persist) return "unsupported";
  try {
    if (await storage.persisted()) return "persisted";
    return (await storage.persist()) ? "persisted" : "best-effort";
  } catch {
    return "unsupported";
  }
}

export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia?.("(display-mode: standalone)").matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** iPhone and iPad (iPadOS reports itself as a Mac with touch). */
export function isIos(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

export interface InstallState {
  /** Chrome/Edge (Android, desktop) have offered an install prompt. */
  canPrompt: boolean;
  /** iOS has no prompt; the person adds it from the Share sheet. */
  iosInstructions: boolean;
  standalone: boolean;
  prompt: () => Promise<"accepted" | "dismissed" | "unavailable">;
}

export function useInstall(): InstallState {
  const [, setTick] = useState(0);
  useEffect(() => {
    const l = () => setTick((t) => t + 1);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  const standalone = isStandalone();
  return {
    canPrompt: __LEDGER_PWA__ && !standalone && deferred !== null,
    iosInstructions: __LEDGER_PWA__ && !standalone && isIos(),
    standalone,
    prompt: async () => {
      if (!deferred) return "unavailable";
      const e = deferred;
      deferred = null;
      notify();
      await e.prompt();
      return (await e.userChoice).outcome;
    },
  };
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine !== false);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);
  return online;
}
