// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify window recovery through the Electron shell.
 * Steps:
 *   1. Verify that legacy decimal window state restores rounded bounds and replaces the legacy values on normal quit.
 *   2. Also verify that hiding to tray leaves window geometry uncommitted until the real quit command.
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

import { access, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./native-fixture.js";

const tags = ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows",
  "@arch:amd64", "@model:mock", "@mocked"];

test.describe("Native Electron restored window and tray behavior", { tag: tags }, () => {
  test("legacy decimal window state restores rounded bounds and replaces the legacy values on normal quit", async ({ native }) => {
    const file = resolve(native.userData, "window-state.json");
    await writeFile(file, JSON.stringify({ width: 1060.8, height: 710.2, maximized: "false" }));
    await native.restart();
    expect(await native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const { width, height } = window.getBounds();
      return { width, height, maximized: window.isMaximized() };
    })).toEqual({ width: 1061, height: 710, maximized: false });
    await native.restartFromTray();
    const stored = JSON.parse(await readFile(file, "utf8"));
    expect(stored).toMatchObject({ width: 1061, height: 710, maximized: false });
    expect(Number.isInteger(stored.x)).toBe(true);
    expect(Number.isInteger(stored.y)).toBe(true);
  });

  test("an off-screen saved position is clamped back onto the primary display work area", async ({ native }) => {
    const file = resolve(native.userData, "window-state.json");
    await writeFile(file, JSON.stringify({ width: 1100, height: 740, x: 60000, y: 300, maximized: false }));
    await native.restart();
    const restored = await native.app.evaluate(({ BrowserWindow, screen }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      return { bounds: window.getBounds(), area: screen.getPrimaryDisplay().workArea, visible: window.isVisible() };
    });
    expect(restored.visible).toBe(true);
    expect(restored.bounds).toMatchObject({ width: 1100, height: 740, x: restored.area.x, y: restored.area.y });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ x: restored.area.x, y: restored.area.y, width: 1100, height: 740 });
  });

  test("a syntactically valid state with a nonfinite size uses a visible default instead of maximizing", async ({ native }) => {
    const file = resolve(native.userData, "window-state.json");
    await writeFile(file, '{"width":"Infinity","height":720,"maximized":true}');
    await native.restart();
    const window = await native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const { width, height } = window.getBounds();
      return { width, height, maximized: window.isMaximized(), visible: window.isVisible() };
    });
    expect(window).toEqual({ width: 1440, height: 900, maximized: false, visible: true });
    expect(await native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
  });

  test("the tray show command reuses the same hidden renderer and preserves the open settings dialog", async ({ native }) => {
    const renderer = await native.app.firstWindow();
    await renderer.evaluate(() => localStorage.setItem("sciencediscovery-desktop:guide", "1"));
    await renderer.reload();
    await renderer.getByRole("button", { name: /^(Settings|设置)$/ }).click();
    const settings = renderer.getByRole("dialog", { name: /^(Settings|设置)$/ });
    await expect(settings).toBeVisible();
    const before = await native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      return { windowId: window.id, contentsId: window.webContents.id };
    });
    for (let cycle = 0; cycle < 2; cycle++) {
      await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
      await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false);
      await native.app.evaluate(({ BrowserWindow }) => {
        const menu = (globalThis as { round2TrayMenu?: Electron.Menu }).round2TrayMenu;
        const command = menu?.items.find(item => item.label === "打开 ScienceDiscovery");
        if (!command) throw new Error("Missing production tray show command");
        const window = BrowserWindow.getAllWindows()[0]!;
        command.click({}, window, window.webContents);
      });
      await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        return { windowId: window.id, contentsId: window.webContents.id, visible: window.isVisible(), count: BrowserWindow.getAllWindows().length };
      })).toEqual({ ...before, visible: true, count: 1 });
      await expect(settings).toBeVisible();
    }
  });

  test("hiding to tray leaves window geometry uncommitted until the real quit command", async ({ native }) => {
    const file = resolve(native.userData, "window-state.json");
    await expect(access(file)).rejects.toMatchObject({ code: "ENOENT" });
    const bounds = await native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.setSize(1090, 725);
      const bounds = window.getBounds();
      window.close();
      return bounds;
    });
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false);
    await expect(access(file)).rejects.toMatchObject({ code: "ENOENT" });
    await native.restartFromTray();
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ ...bounds, maximized: false });
  });
});
