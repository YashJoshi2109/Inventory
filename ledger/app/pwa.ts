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

/**
 * Register the service worker that precaches the app shell, and watch it for
 * new versions.
 *
 * index.html already started the registration before this bundle was parsed
 * (vite.config.ts, phoneApp), so the shell is cached and the page controlled
 * as early as possible after a first visit; this call returns that same
 * registration and adds the update watch.
 */
export async function registerOfflineShell(): Promise<"registered" | "unsupported" | "failed"> {
  if (!__LEDGER_PWA__) return "unsupported";
  // Only on the web. The desktop program serves the app over its own app://
  // scheme, where a service worker has no meaning and register() rejects.
  if (!/^https?:$/.test(location.protocol)) return "unsupported";
  if ((window as Window & { ledgerDesktop?: unknown }).ledgerDesktop) return "unsupported";
  if (!("serviceWorker" in navigator)) return "unsupported";
  try {
    const reg = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    watchForUpdates(reg);
    return "registered";
  } catch {
    return "failed";
  }
}

// -- new versions ------------------------------------------------------------
//
// A new build installs beside the running one and waits (pwa/sw.js). Here the
// page notices the waiting worker and offers "New version available -- Reload".
// Nothing reloads by itself: a scan in progress is never cut off. The tap
// posts SKIP_WAITING, the worker activates, and the page reloads once the new
// worker controls it.

let registration: ServiceWorkerRegistration | null = null;
let updateReady = false;
let applying = false;
const updateListeners = new Set<() => void>();
const notifyUpdate = () => updateListeners.forEach((l) => l());

/** Look for a new sw.js now and then, never more often than this. */
const UPDATE_CHECK_MIN_MS = 60_000;
let lastCheck = 0;

function markReady() {
  if (updateReady) return;
  updateReady = true;
  notifyUpdate();
}

function trackInstalling(worker: ServiceWorker | null) {
  if (!worker) return;
  const check = () => {
    // "installed" with a page already controlled means it is waiting for us.
    if (worker.state === "installed" && navigator.serviceWorker.controller) markReady();
  };
  worker.addEventListener("statechange", check);
  check();
}

function checkForUpdate(force = false) {
  const reg = registration;
  if (!reg || !navigator.onLine) return;
  const now = Date.now();
  if (!force && now - lastCheck < UPDATE_CHECK_MIN_MS) return;
  lastCheck = now;
  reg.update().catch(() => undefined);      // offline or a flaky network: try again later
}

function watchForUpdates(reg: ServiceWorkerRegistration) {
  if (registration) return;
  registration = reg;
  if (reg.waiting && navigator.serviceWorker.controller) markReady();
  trackInstalling(reg.installing);
  reg.addEventListener("updatefound", () => trackInstalling(reg.installing));
  let hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // Our own Reload tap: load the new shell.
    if (applying) { location.reload(); return; }
    // A first install claiming this page: nothing changed under it, no reload.
    if (!hadController) { hadController = true; return; }
    // Another tab of the app applied the update. This page still runs the old
    // code, so offer the reload rather than doing it under the person.
    markReady();
  });
  // On launch, and whenever the app comes back to the foreground: an
  // installed phone app may stay open for days.
  checkForUpdate(true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkForUpdate();
  });
  window.addEventListener("online", () => checkForUpdate());
}

/** Activate the waiting version and reload into it. */
export function applyUpdate(): void {
  const reg = registration;
  if (!reg) return;
  applying = true;
  if (reg.waiting) reg.waiting.postMessage({ type: "SKIP_WAITING" });
  else location.reload();                  // already active (another tab took it): just reload
}

export interface AppUpdate {
  /** A new version is installed and waiting for the person to reload. */
  available: boolean;
  apply: () => void;
}

export function useAppUpdate(): AppUpdate {
  const [, setTick] = useState(0);
  useEffect(() => {
    const l = () => setTick((t) => t + 1);
    updateListeners.add(l);
    return () => { updateListeners.delete(l); };
  }, []);
  return { available: __LEDGER_PWA__ && updateReady, apply: applyUpdate };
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
