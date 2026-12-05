/**
 * Where the program keeps its files.
 *
 * The "root" is the folder holding config.ini and data/, the same shape host.py
 * gives an unzipped folder (manual section 6):
 *
 *   Windows, portable exe   the folder the .exe sits in (PORTABLE_EXECUTABLE_DIR;
 *                           the portable wrapper runs the app from a temp copy,
 *                           so process.execPath is the wrong answer there)
 *   Windows, unpacked       the folder InventoryLedger.exe sits in
 *   macOS                   ~/Library/Application Support/Inventory Ledger
 *                           (an .app bundle is read-only once quarantined or
 *                           translocated by Gatekeeper, so nothing is written
 *                           inside it)
 *   --root=<dir>            any folder; the e2e suite runs each instance in its own
 *
 * Under the root:
 *   config.ini              device id, admin PIN hash, sync folder, locations
 *   data/items_<id>.csv     this device's item ledger
 *   data/log_<id>.csv       this device's event ledger
 *   data/synced/            peers' files and reconciled checkpoints, pulled by sync
 *   data/profile/           Chromium's own profile (IndexedDB index, window state)
 */
import { dirname, join, resolve } from "node:path";

export interface Paths {
  root: string;
  config: string;
  data: string;
  profile: string;
  windowState: string;
}

export function rootArg(argv: readonly string[]): string | null {
  const a = argv.find((x) => x.startsWith("--root="));
  return a ? resolve(a.slice("--root=".length)) : null;
}

export function resolvePaths(opts: {
  argv: readonly string[];
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  isPackaged: boolean;
  execPath: string;
  appData: string;
  productName: string;
}): Paths {
  const root = rootArg(opts.argv)
    ?? (opts.platform === "win32" && opts.env.PORTABLE_EXECUTABLE_DIR ? opts.env.PORTABLE_EXECUTABLE_DIR
      : opts.platform === "win32" && opts.isPackaged ? dirname(opts.execPath)
      : join(opts.appData, opts.productName));
  const data = join(root, "data");
  const profile = join(data, "profile");
  return { root, config: join(root, "config.ini"), data, profile, windowState: join(profile, "window-state.json") };
}
