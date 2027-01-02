import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWindowState, saveWindowState, visibleWindowBounds } from "../src/window-state.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "sd-shell-test-"));
  dirs.push(d);
  return d;
}
process.on("exit", () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test("missing state file yields the default bounds", () => {
  const s = loadWindowState(tempDir());
  assert.deepEqual(s, { width: 1440, height: 900 });
});

test("corrupt state file yields the default bounds", () => {
  const d = tempDir();
  saveWindowState(d, { width: 1280, height: 800, x: 10, y: 20, maximized: true });
  const s = loadWindowState(d);
  assert.deepEqual(s, { width: 1280, height: 800, x: 10, y: 20, maximized: true });
});

test("garbage content falls back to default", () => {
  const d = tempDir();
  writeFileSync(join(d, "window-state.json"), "not json {", "utf8");
  assert.deepEqual(loadWindowState(d), { width: 1440, height: 900 });
});

test("absurd sizes are rejected (main-monitor sanity floor)", () => {
  const d = tempDir();
  saveWindowState(d, { width: 100, height: 100 });
  assert.deepEqual(loadWindowState(d), { width: 1440, height: 900 });
});

test("off-screen restored positions are clamped onto the primary display work area", () => {
  const displays = [{ workArea: { x: 0, y: 40, width: 1920, height: 1000 } }];
  const primary = displays[0]!.workArea;
  const positive = visibleWindowBounds({ width: 1100, height: 740, x: 6000, y: 300, maximized: false }, displays, primary);
  assert.deepEqual(positive, { width: 1100, height: 740, x: 0, y: 40, maximized: false });
  const negative = visibleWindowBounds({ width: 1100, height: 740, x: -5000, y: 300 }, displays, primary);
  assert.deepEqual(negative, { width: 1100, height: 740, x: 0, y: 40 });
});

test("a window on an attached secondary display keeps its restored position", () => {
  const displays = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 2560, height: 1400 } },
  ];
  const bounds = { width: 1100, height: 740, x: 2400, y: 200, maximized: false };
  assert.deepEqual(visibleWindowBounds(bounds, displays, displays[0]!.workArea), bounds);
});

test("a window with a reachable strip stays put; one with less than a strip is clamped", () => {
  const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
  const reachable = { width: 1100, height: 740, x: 1920 - 120, y: 0 };
  assert.deepEqual(visibleWindowBounds(reachable, displays, displays[0]!.workArea), reachable);
  const sliver = { width: 1100, height: 740, x: 1920 - 10, y: 0 };
  assert.deepEqual(visibleWindowBounds(sliver, displays, displays[0]!.workArea), {
    width: 1100, height: 740, x: 0, y: 0,
  });
});

test("bounds without a saved position or with no displays are left for Electron to place", () => {
  const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
  const centered = { width: 1100, height: 740 };
  assert.deepEqual(visibleWindowBounds(centered, displays, displays[0]!.workArea), centered);
  const offscreen = { width: 1100, height: 740, x: 6000, y: 300 };
  assert.deepEqual(visibleWindowBounds(offscreen, [], undefined), offscreen);
});
