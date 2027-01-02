// Window bounds persistence: tiny JSON file in userData. Self-managed instead
// of electron-store: one read/write function is all this needs, no dependency.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

export function stateFile(userData: string): string {
  return join(userData, "window-state.json");
}

export function loadWindowState(userData: string): WindowBounds {
  try {
    const raw = JSON.parse(readFileSync(stateFile(userData), "utf8")) as Partial<WindowBounds>;
    const width = Number(raw.width);
    const height = Number(raw.height);
    if (Number.isFinite(width) && Number.isFinite(height) && width >= 800 && height >= 600) {
      return {
        width: Math.round(width),
        height: Math.round(height),
        x: Number.isFinite(Number(raw.x)) ? Math.round(Number(raw.x)) : undefined,
        y: Number.isFinite(Number(raw.y)) ? Math.round(Number(raw.y)) : undefined,
        maximized: raw.maximized === true,
      };
    }
  } catch {
    /* missing or corrupt: fall through to default */
  }
  return { width: 1440, height: 900 };
}

/** A display work area, as much of Electron's Display as placement needs. */
export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The window rectangle as placement sees it: saved size, optional origin. */
export interface WindowRect {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

/** Minimum visible strip that counts as reachable: enough width and height
 *  for the title bar and window controls to be grabbed with the mouse. */
export const MIN_VISIBLE_WIDTH = 120;
export const MIN_VISIBLE_HEIGHT = 80;

function intersectsReachably(rect: Required<WindowRect>, area: DisplayWorkArea): boolean {
  const overlapWidth = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
  const overlapHeight = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
  return overlapWidth >= MIN_VISIBLE_WIDTH && overlapHeight >= MIN_VISIBLE_HEIGHT;
}

/**
 * Clamp restored bounds back onto a visible display when no attached display
 * has a reachable strip of the window (#3058).
 *
 * A window last closed on a monitor that was then disconnected would start
 * fully off-screen: visible and focused as far as Electron is concerned, but
 * unreachable by the user. When the saved position is off-screen (or only a
 * sliver intersects any work area), reset x/y to the primary display's work
 * area origin while keeping width/height/maximized. Bounds without a saved
 * position are left alone so Electron centers the window as before.
 */
export function visibleWindowBounds<T extends WindowRect>(
  bounds: T,
  displays: ReadonlyArray<{ workArea: DisplayWorkArea }>,
  primaryWorkArea?: DisplayWorkArea,
): T {
  if (bounds.x === undefined || bounds.y === undefined) return bounds;
  if (!displays.length || !primaryWorkArea) return bounds;
  const rect = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  if (displays.some((display) => intersectsReachably(rect, display.workArea))) return bounds;
  return { ...bounds, x: primaryWorkArea.x, y: primaryWorkArea.y };
}

/** Atomic-ish write via temp file + rename. */
export function saveWindowState(userData: string, bounds: WindowBounds): void {
  const target = stateFile(userData);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, JSON.stringify(bounds), "utf8");
  renameSync(tmp, target);
}
