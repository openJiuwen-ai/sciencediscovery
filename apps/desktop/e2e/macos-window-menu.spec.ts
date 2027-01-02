/**
 * E2E-META
 * Purpose: Verify window menu through the Electron shell.
 * Steps:
 *   1. Verify that closing the final actual Mac window keeps the app alive and a real Dock activation restores the workspace.
 *   2. Also verify that actual Mac Edit menu copies and pastes composer text and Window menu minimizes and restores its window.
 * Environment: Native macOS Electron and an isolated local product stack. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { requireValue } from "../../../test/helpers/st-assertions.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test, expect } from "./native-fixture.js";

const execute = promisify(execFile);
const appleString = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
async function nativeMenu(appName: string, menu: number, item: number) {
  await execute("/usr/bin/osascript", ["-e", `tell application "System Events" to tell process ${appleString(appName)}\nset frontmost to true\nclick menu item ${item} of menu 1 of menu bar item ${menu} of menu bar 1\nend tell`]);
}

test.describe("Round2 actual macOS window and native menu roles", { tag: ["@category:st", "@status:external", "@isolation:global", "@os:macos", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-004 closing the final actual Mac window keeps the app alive and a real Dock activation restores the workspace", { annotation: [{ type: "case", description: "R2-APPC-004" }, { type: "capability", description: "Actual macOS graphical session with System Events Accessibility permission and the Electron Dock item visible" }] }, async ({ native, product }) => {
    expect(process.platform).toBe("darwin");
    const identity = await native.app.evaluate(({ app }) => ({ name: app.getName(), pid: process.pid }));
    await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
    expect(() => process.kill(identity.pid, 0)).not.toThrow();
    await execute("/usr/bin/osascript", ["-e", `tell application "System Events" to tell process "Dock" to perform action "AXPress" of UI element ${appleString(identity.name)} of list 1`]);
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows(); return windows.length === 1 && windows[0]!.isVisible() && windows[0]!.isFocused();
    })).toBe(true);
    await expect.poll(() => native.renderer(() => Boolean(document.querySelector(".app-shell")))) .toBe(true);
    expect(await native.app.evaluate(() => process.pid)).toBe(identity.pid);
    expect(new URL(await native.renderer(() => location.href)).origin).toBe(product.desktop);
    expect(await native.renderer(() => localStorage.getItem("sciencediscovery-token"))).toBe(product.token);
  });

  test("R2-APPC-093 actual Mac Edit menu copies and pastes composer text and Window menu minimizes and restores its window", { annotation: [{ type: "case", description: "R2-APPC-093" }, { type: "capability", description: "Actual macOS native application menu, clipboard, System Events Accessibility permission and graphical desktop" }] }, async ({ native }) => {
    expect(process.platform).toBe("darwin");
    const menus = await native.app.evaluate(({ app, Menu }) => ({ name: app.getName(), items: Menu.getApplicationMenu()!.items.map((entry, index) => ({ role: entry.role, index: index + 1, submenu: entry.submenu?.items.map((item, offset) => ({ role: item.role, index: offset + 1 })) })) }));
    const edit = requireValue(menus.items.find(entry => entry.role?.toLowerCase() === "editmenu"), "Edit menu");
    const windowMenu = requireValue(menus.items.find(entry => entry.role?.toLowerCase() === "windowmenu"), "Window menu");
    const role = (menu: typeof edit, name: string) => {
      const item = menu.submenu?.find(entry => entry.role?.toLowerCase() === name.toLowerCase());
      return requireValue(item, `macOS menu action ${name}`).index;
    };
    await native.renderer(() => {
      const input = document.querySelector<HTMLTextAreaElement>(".composer textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (!input || !setter) {
        throw new Error("Expected the composer textarea and its value setter");
      }
      input.focus();
      setter.call(input, "Owned real Mac clipboard text");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await nativeMenu(menus.name, edit.index, role(edit, "selectAll"));
    await nativeMenu(menus.name, edit.index, role(edit, "copy"));
    expect(await native.app.evaluate(({ clipboard }) => clipboard.readText())).toBe("Owned real Mac clipboard text");
    await nativeMenu(menus.name, edit.index, role(edit, "cut"));
    await expect.poll(() => native.renderer(() => document.querySelector<HTMLTextAreaElement>(".composer textarea")?.value)).toBe("");
    await nativeMenu(menus.name, edit.index, role(edit, "paste"));
    await expect.poll(() => native.renderer(() => document.querySelector<HTMLTextAreaElement>(".composer textarea")?.value)).toBe("Owned real Mac clipboard text");
    await nativeMenu(menus.name, windowMenu.index, role(windowMenu, "minimize"));
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized())).toBe(true);
    await execute("/usr/bin/osascript", ["-e", `tell application "System Events" to tell process "Dock" to perform action "AXPress" of UI element ${appleString(menus.name)} of list 1`]);
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => !BrowserWindow.getAllWindows()[0]!.isMinimized())).toBe(true);
  });
});
