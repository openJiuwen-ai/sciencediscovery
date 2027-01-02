/**
 * E2E-META
 * Purpose: Verify window state through the Electron shell.
 * Steps:
 *   1. Verify that real native close persists bounds and maximization while corrupt state and minimization keep a usable window.
 * Environment: Native Windows Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./native-fixture.js";

test("R2-APPC-002 real native close persists bounds and maximization while corrupt state and minimization keep a usable window", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"], annotation: [{ type: "case", description: "R2-APPC-002" }, { type: "boundary_fixture", description: "Fixture observes the actual Tray and invokes its production quit menu action to exercise normal window close; no main/preload handlers are replaced." }] }, async ({ native }) => {
  const bounds = await native.app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    window.unmaximize(); window.restore();
    const area = screen.getPrimaryDisplay().workArea;
    window.setBounds({ x: area.x + 30, y: area.y + 30, width: Math.min(1100, area.width - 60), height: Math.min(740, area.height - 60) });
    return window.getBounds();
  });
  const file = resolve(native.userData, "window-state.json");
  await native.restartFromTray();
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ ...bounds, maximized: false });
  expect(await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getBounds())).toEqual(bounds);
  await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.maximize());
  await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMaximized())).toBe(true);
  await native.restartFromTray();
  expect(JSON.parse(await readFile(file, "utf8")).maximized).toBe(true);
  expect(await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMaximized())).toBe(true);
  await native.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!; window.unmaximize(); window.minimize();
  });
  await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized())).toBe(true);
  await native.restartFromTray();
  const restored = await native.app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    return { bounds: window.getBounds(), minimized: window.isMinimized(), visible: window.isVisible(), area: screen.getDisplayMatching(window.getBounds()).workArea };
  });
  expect(restored.minimized).toBe(false); expect(restored.visible).toBe(true);
  expect(restored.bounds.width).toBeGreaterThanOrEqual(960); expect(restored.bounds.height).toBeGreaterThanOrEqual(640);
  expect(restored.bounds.x + restored.bounds.width).toBeGreaterThan(restored.area.x);
  expect(restored.bounds.y + restored.bounds.height).toBeGreaterThan(restored.area.y);
  await writeFile(file, "{owned corrupt window state");
  await native.restart();
  const fallback = await native.app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!; return { bounds: window.getBounds(), maximized: window.isMaximized() };
  });
  expect(fallback.bounds.width).toBe(1440); expect(fallback.bounds.height).toBe(900); expect(fallback.maximized).toBe(false);
  expect(await native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
});
