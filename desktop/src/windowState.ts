/**
 * Window size and position, remembered between runs. A saved position that is
 * no longer on any display (a projector unplugged since) is dropped rather
 * than opening a window nobody can see.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export const DEFAULT_STATE: WindowState = { width: 1280, height: 820, maximized: false };

interface Rect { x: number; y: number; width: number; height: number }

export function loadWindowState(path: string, displays: Rect[]): WindowState {
  let s: Partial<WindowState>;
  try { s = JSON.parse(readFileSync(path, "utf8")); } catch {
    return { ...DEFAULT_STATE, ...fitTo(displays, DEFAULT_STATE.width, DEFAULT_STATE.height) };
  }
  const width = Number.isFinite(s.width) && s.width! >= 480 ? Math.round(s.width!) : DEFAULT_STATE.width;
  const height = Number.isFinite(s.height) && s.height! >= 400 ? Math.round(s.height!) : DEFAULT_STATE.height;
  const out: WindowState = { ...fitTo(displays, width, height), maximized: s.maximized === true };
  if (Number.isFinite(s.x) && Number.isFinite(s.y)) {
    const x = s.x!, y = s.y!;
    // Visible if the title bar's top-left 100 x 40 lies on some display.
    const onScreen = displays.some((d) =>
      x + 100 > d.x && x < d.x + d.width && y >= d.y && y + 40 <= d.y + d.height);
    if (onScreen) { out.x = Math.round(x); out.y = Math.round(y); }
  }
  return out;
}

/** No bigger than the largest display: a 1366 x 768 laptop gets a window that fits. */
function fitTo(displays: Rect[], width: number, height: number): { width: number; height: number } {
  if (!displays.length) return { width, height };
  const maxW = Math.max(...displays.map((d) => d.width));
  const maxH = Math.max(...displays.map((d) => d.height));
  return { width: Math.min(width, maxW), height: Math.min(height, maxH) };
}

export function saveWindowState(path: string, state: WindowState): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(state));
    renameSync(`${path}.tmp`, path);
  } catch { /* losing a window position is not worth an error */ }
}
