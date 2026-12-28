/**
 * E2E-META
 * Purpose: Verify lifecycle through the Electron shell.
 * Steps:
 *   1. Verify that a second real Electron process restores and focuses the single window without starting another stack.
 *   2. Also verify that native logs rotate at startup, capture real renderer diagnostics and tolerate a blocked log directory.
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

import { test, expect } from "./native-fixture.js";
import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";

test.describe("Round2 native Windows lifecycle", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"] }, () => {
  test("R2-APPC-001 a second real Electron process restores and focuses the single window without starting another stack", { annotation: { type: "case", description: "R2-APPC-001" } }, async ({ native, product }) => {
    const pid = await native.app.evaluate(() => process.pid);
    const backendPid = product.pid;
    const projectsBefore = await product.api("/api/projects");
    await native.app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.minimize(); window.hide();
    });
    const second = await native.launchSecond();
    expect(second.code).toBe(0); expect(second.output).toContain("single-instance lock not acquired");
    expect(second.output).not.toContain("startupFlow-enter");
    await expect.poll(() => native.app.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows(); return windows.length === 1 && windows[0]!.isVisible() && windows[0]!.isFocused() && !windows[0]!.isMinimized();
    })).toBe(true);
    expect(await native.app.evaluate(() => process.pid)).toBe(pid);
    expect(product.pid).toBe(backendPid); expect(() => process.kill(backendPid, 0)).not.toThrow();
    expect(await product.api("/api/projects")).toEqual(projectsBefore);
  });

  test("R2-APPC-006 native logs rotate at startup, capture real renderer diagnostics and tolerate a blocked log directory", { annotation: { type: "case", description: "R2-APPC-006" } }, async ({ native, product }) => {
    const directory = resolve(native.userData, "logs"), file = resolve(directory, "shell.log");
    const old = "owned old log\n" + "x".repeat(5 * 1024 * 1024);
    await native.restart(async () => { await writeFile(file, old); });
    expect((await readFile(resolve(directory, "shell.log.1"), "utf8")).startsWith(old)).toBe(true);
    await native.renderer(() => { console.warn("round2 owned warning"); console.error("round2 owned error"); });
    await native.app.evaluate(async ({ BrowserWindow }, desktop) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      await window.loadURL("http://127.0.0.1:1/owned-unreachable").catch(() => {});
      await window.loadURL(desktop);
    }, product.desktop);
    await expect.poll(async () => readFile(file, "utf8")).toContain("round2 owned warning");
    const log = await readFile(file, "utf8");
    expect(log).toContain("[renderer:warn]"); expect(log).toContain("[renderer:error]");
    expect(log).toContain("round2 owned error"); expect(log).toContain("[renderer:load-fail]");
    expect(log).toContain("owned-unreachable");
    // A regular file at the log-directory path causes a real mkdir/append OS
    // failure. The remainder of userData stays writable for Chromium.
    const saved = resolve(native.userData, "owned-saved-logs");
    // Swap logs/ only while Electron is stopped so no live write handle can
    // race the directory rename on Windows.
    let moved = false;
    let blocked = false;
    try {
      await native.restart(async () => {
        await rename(directory, saved);
        moved = true;
        await writeFile(directory, "blocks directory creation");
        blocked = true;
      });
      expect(await native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
      await native.renderer(() => console.error("cannot persist this owned diagnostic"));
      expect(await readFile(directory, "utf8")).toBe("blocks directory creation");
    } finally {
      if (moved || blocked) {
        await native.stop();
        if (blocked) await unlink(directory);
        if (moved) await rename(saved, directory);
      }
    }
  });
});
