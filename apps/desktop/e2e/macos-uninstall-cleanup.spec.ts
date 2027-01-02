/**
 * E2E-META
 * Purpose: Verify that macOS uninstall deep-clean leaves none of the five listed footprints, including the userData directory itself, after the shell quits.
 * Steps:
 *   1. Seed all five listed cleanup footprints in an isolated home/userData/logs/data root, drive the real cleanup menu through all three confirmations, wait for the shell process to exit, and assert every footprint including userData is absent.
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

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./native-fixture.js";

test.describe("macOS uninstall cleanup leaves no recreated userData behind", { tag: ["@category:st", "@status:external", "@isolation:global", "@os:macos", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("E2E-M0107-03 confirmed deep-clean removes all five listed footprints including userData after shell exit", { annotation: [{ type: "case", description: "E2E-M0107-03" }, { type: "capability", description: "Native macOS Electron shell menu and cleanup confirmation dialogs with isolated app paths" }] }, async ({ native, product }) => {
    expect(process.platform).toBe("darwin");
    const paths = await native.app.evaluate(({ app }) => ({
      home: app.getPath("home"),
      userData: app.getPath("userData"),
      logs: app.getPath("logs"),
      pid: process.pid,
    }));
    for (const value of [paths.home, paths.userData, paths.logs]) {
      expect(resolve(value).startsWith(resolve(native.directory) + "/")).toBe(true);
    }

    const prefs = resolve(paths.home, "Library", "Preferences", "cn.sciencediscovery.desktop.plist");
    const savedState = resolve(paths.home, "Library", "Saved Application State", "cn.sciencediscovery.desktop.savedState");
    const footprints = [resolve(product.data), resolve(paths.userData), resolve(paths.logs), prefs, savedState];

    // Seed every listed footprint so the post-quit assertion proves real removal.
    await mkdir(resolve(paths.userData, "Cache"), { recursive: true });
    await writeFile(resolve(paths.userData, "Preferences"), "owned preferences");
    await writeFile(resolve(paths.userData, "window-state.json"), JSON.stringify({ width: 1440, height: 900 }));
    await writeFile(resolve(paths.userData, "Cache", "entry"), "owned cache");
    await mkdir(paths.logs, { recursive: true });
    await writeFile(resolve(paths.logs, "shell.log"), "owned shell log\n", { flag: "a" });
    await mkdir(resolve(paths.home, "Library", "Preferences"), { recursive: true });
    await writeFile(prefs, "owned preferences plist");
    await mkdir(savedState, { recursive: true });
    await writeFile(resolve(savedState, "owned-state"), "owned saved state");
    for (const path of footprints) expect(existsSync(path), `${path} must exist before cleanup`).toBe(true);

    // Drive the production menu and all three native dialogs from the main
    // process so the journey does not depend on macOS Accessibility grants.
    await native.app.evaluate(async ({ Menu, dialog, BrowserWindow }, responses) => {
      const electronDialog = dialog as unknown as {
        showMessageBox: (...args: unknown[]) => Promise<{ response: number; checkboxChecked: boolean }>;
      };
      electronDialog.showMessageBox = async (...args: unknown[]) => {
        const first = args[0] as { title?: string } | undefined;
        const second = args[1] as { title?: string } | undefined;
        const options = second && typeof second === "object" && "title" in second ? second : first;
        const title = String(options?.title ?? "");
        return { response: responses[title] ?? 0, checkboxChecked: false };
      };
      const menu = Menu.getApplicationMenu();
      let target: any;
      for (const group of menu?.items ?? []) {
        for (const item of group.submenu?.items ?? []) {
          if (item.label === "卸载与数据清理…") target = item;
        }
      }
      if (!target) throw new Error("Production Mac cleanup menu entry is missing");
      const window = BrowserWindow.getAllWindows()[0];
      target.click(target, window, {});
    }, { "卸载与数据清理": 1, "删除全部用户数据": 1, "最后确认": 1 });

    // Wait for the shell process itself to exit, then assert the detached
    // post-exit cleanup removed every footprint including userData itself.
    await expect.poll(() => {
      try { process.kill(paths.pid, 0); return true; } catch { return false; }
    }, { timeout: 60_000 }).toBe(false);
    await expect.poll(() => footprints.every((path) => !existsSync(path)), { timeout: 15_000, intervals: [50, 100, 200, 500] }).toBe(true);
    for (const path of footprints) {
      expect(existsSync(path), `${path} must be absent after the shell exits`).toBe(false);
    }
  });
});
