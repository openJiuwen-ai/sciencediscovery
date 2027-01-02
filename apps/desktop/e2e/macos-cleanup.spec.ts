/**
 * E2E-META
 * Purpose: Verify cleanup through the Electron shell.
 * Steps:
 *   1. Verify that cancelling any real native cleanup confirmation preserves the running backend and owned user data.
 *   2. Also verify that confirmed native Mac cleanup stops its actual backend before deleting data and a real permission failure keeps the app open.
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

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./native-fixture.js";
import { cleanupMenu, dialogButton } from "./macos-ui.js";

test.describe("Round2 actual Mac cleanup safeguards with owned filesystem roots", { tag: ["@category:st", "@status:external", "@isolation:global", "@os:macos", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  test("R2-APP-026 cancelling any real native cleanup confirmation preserves the running backend and owned user data", { annotation: [{ type: "case", description: "R2-APP-026" }, { type: "capability", description: "Actual macOS graphical desktop with System Events Accessibility permission" }] }, async ({ native, product }) => {
    expect(process.platform).toBe("darwin");
    const paths = await native.app.evaluate(({ app }) => ({ home: app.getPath("home"), userData: app.getPath("userData"), logs: app.getPath("logs"), pid: process.pid }));
    for (const value of [paths.home, paths.userData, paths.logs]) expect(resolve(value).startsWith(resolve(native.directory) + "/")).toBe(true);
    const marker = resolve(product.data, "owned-cancel-sentinel.txt"); await writeFile(marker, "must survive all native cancellations");
    for (const stage of [0, 1, 2]) {
      await cleanupMenu(native.app);
      if (stage === 0) await dialogButton(native.app, "关闭");
      else {
        await dialogButton(native.app, "删除全部用户数据…");
        if (stage === 2) await dialogButton(native.app, "仍要删除");
        await dialogButton(native.app, "取消");
      }
      expect(await readFile(marker, "utf8")).toBe("must survive all native cancellations");
      expect(() => process.kill(product.pid, 0)).not.toThrow(); expect(() => process.kill(paths.pid, 0)).not.toThrow();
      expect(await product.api("/api/projects")).toEqual([]);
      expect(await native.renderer(() => Boolean(document.querySelector(".app-shell")))).toBe(true);
      expect((await readFile(resolve(paths.logs, "shell.log"), "utf8"))).not.toContain("deep-clean confirmed");
    }
  });

  test("R2-APP-027 confirmed native Mac cleanup stops its actual backend before deleting data and a real permission failure keeps the app open", { annotation: [{ type: "case", description: "R2-APP-027" }, { type: "capability", description: "Actual macOS unprivileged user, native System Events dialogs and owned filesystem permission enforcement" }] }, async ({ native, product }) => {
    expect(process.platform).toBe("darwin"); expect(process.getuid?.()).not.toBe(0);
    const paths = await native.app.evaluate(({ app }) => ({ home: app.getPath("home"), userData: app.getPath("userData"), logs: app.getPath("logs"), pid: process.pid }));
    for (const value of [paths.home, paths.userData, paths.logs]) expect(resolve(value).startsWith(resolve(native.directory) + "/")).toBe(true);
    expect(resolve(product.data)).not.toBe(resolve(paths.home));
    const protectedParent = resolve(paths.home, "Library/Preferences"), protectedFile = resolve(protectedParent, "cn.sciencediscovery.desktop.plist");
    await mkdir(protectedParent, { recursive: true }); await writeFile(protectedFile, "owned actual OS denial sentinel");
    const dataMarker = resolve(product.data, "owned-delete-sentinel.txt"), stateMarker = resolve(paths.userData, "owned-delete-state.txt");
    await writeFile(dataMarker, "owned data"); await writeFile(stateMarker, "owned state"); await chmod(protectedParent, 0o555);
    try {
      await cleanupMenu(native.app); await dialogButton(native.app, "删除全部用户数据…"); await dialogButton(native.app, "仍要删除");
      expect(await readFile(dataMarker, "utf8")).toBe("owned data"); expect(() => process.kill(product.pid, 0)).not.toThrow();
      await dialogButton(native.app, "删除并退出");
      await expect.poll(async () => readFile(dataMarker, "utf8").then(() => false).catch(() => true)).toBe(true);
      expect(() => process.kill(product.pid, 0)).toThrow();
      expect(await readFile(stateMarker, "utf8").catch(() => undefined)).toBeUndefined();
      expect(await readFile(protectedFile, "utf8")).toBe("owned actual OS denial sentinel");
      expect(() => process.kill(paths.pid, 0)).not.toThrow();
      const log = await readFile(resolve(paths.logs, "shell.log"), "utf8"); expect(log).toContain("NOT quitting"); expect(log).toContain(protectedFile);
      await dialogButton(native.app, "确定");
      expect(await native.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    } finally { await chmod(protectedParent, 0o755); }
  });
});
