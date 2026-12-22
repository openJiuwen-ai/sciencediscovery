// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P18 deep Electron shell hardening tests: navigation-guard blocking will-navigate and
 *   dangerous schemes, window-state.json corruption/undersized recovery across cold restarts,
 *   true second-instance single-instance lock verification, and clean port/process restart hygiene.
 * Cases: E2E-P18-NAV-01, E2E-P18-NAV-02, E2E-P18-WIN-01, E2E-P18-WIN-02,
 *   E2E-P18-LOCK-01, E2E-P18-RESTART-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Attempt same-window navigation to external origins and dangerous schemes; verify window stays on loopback origin.
 *   3. Write corrupt and undersized window-state.json files and verify safe recovery after cold restart.
 *   4. Launch a second ScienceDiscovery.exe process against the same userData dir and verify single-instance lock keeps the first instance healthy.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local fixture only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: None.
 * CostSideEffects: Uses isolated temporary userData/dataDir only.
 */
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, prepareDesktopPage } from "./system-p0-helpers.js";

function findExe(): string {
  return process.env.SD_INSTALLED_EXE?.trim() || "D:\\software\\sd\\ScienceDiscovery\\ScienceDiscovery.exe";
}

test.describe("P18 deep Electron shell hardening", { tag: [...P0_TAGS] }, () => {
  test("E2E-P18-NAV-01 will-navigate to external origin does not hijack app window", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const originalOrigin = new URL(page.url()).origin;
    const pagesBefore = page.context().pages().length;

    // Use evaluate to inspect DOM directly because Playwright's locator waiter can stall on a cancelled main-frame navigation.
    const state = await page.evaluate(async () => {
      const a = document.createElement("a");
      a.id = "p18-nav-ext";
      a.href = "https://example.invalid/must-not-navigate";
      a.textContent = "ext";
      document.body.appendChild(a);
      a.click();
      a.remove();
      await new Promise((r) => setTimeout(r, 800));
      return {
        origin: window.location.origin,
        hasShell: Boolean(document.querySelector(".app-shell")),
      };
    });

    expect(state.origin).toBe(originalOrigin);
    expect(state.hasShell).toBe(true);
    expect(page.context().pages().length).toBe(pagesBefore);
  });

  test("E2E-P18-NAV-02 dangerous schemes (file/javascript) are rejected by navigation guard and openExternal bridge", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const originalOrigin = new URL(page.url()).origin;

    // 1. file:// link click must NOT navigate the main Electron window away from loopback origin.
    await page.evaluate(async () => {
      const a = document.createElement("a");
      a.href = "file:///C:/Windows/System32/drivers/etc/hosts";
      a.textContent = "bad-file";
      document.body.appendChild(a);
      a.click();
      a.remove();
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(new URL(page.url()).origin).toBe(originalOrigin);

    // 2. openExternal bridge must reject javascript: and file: schemes cleanly (returns false).
    const bridgeResults = await page.evaluate(async () => {
      const fn = (window as any).sdShell?.openExternal;
      if (typeof fn !== "function") return { available: false, js: false, file: false };
      return {
        available: true,
        js: await fn("javascript:alert(1)"),
        file: await fn("file:///C:/Windows/System32/drivers/etc/hosts"),
      };
    });
    if (bridgeResults.available) {
      expect(bridgeResults.js).toBe(false);
      expect(bridgeResults.file).toBe(false);
    }
    const shellAlive = await page.evaluate(() => Boolean(document.querySelector(".app-shell")));
    expect(shellAlive).toBe(true);
  });

  test("E2E-P18-WIN-01 corrupt window-state.json recovers safely to usable window across cold restart", async ({ installedState }) => {
    const { product, userData } = installedState;
    await writeFile(join(userData, "window-state.json"), "{corrupt-json-!!!", "utf8");
    const restarted = await product.restartApp();
    await expect(restarted.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    const size = await restarted.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    expect(size.w).toBeGreaterThanOrEqual(700);
    expect(size.h).toBeGreaterThanOrEqual(500);
  });

  test("E2E-P18-WIN-02 undersized window-state.json falls back cleanly to safe default bounds", async ({ installedState }) => {
    const { product, userData } = installedState;
    await writeFile(join(userData, "window-state.json"), JSON.stringify({ width: 100, height: 100, x: -9999, y: -9999 }), "utf8");
    const restarted = await product.restartApp();
    await expect(restarted.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    const size = await restarted.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    expect(size.w).toBeGreaterThanOrEqual(700);
    expect(size.h).toBeGreaterThanOrEqual(500);
  });

  test("E2E-P18-LOCK-01 second ScienceDiscovery.exe launch with same userData exits cleanly under single-instance lock", async ({ page, installedState }) => {
    const { product, userData, dataDir } = installedState;
    await prepareDesktopPage(page, product);
    const second = spawn(findExe(), [`--user-data-dir=${userData}`], {
      env: { ...process.env, SCIENCE_DISCOVERY_DATA_DIR: dataDir },
      stdio: "ignore",
      windowsHide: true,
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => { second.kill(); resolve(-999); }, 15_000);
      second.once("exit", (code) => { clearTimeout(timer); resolve(code); });
    });

    // Single-instance lock causes the duplicate instance to exit immediately without replacing the live app.
    expect(exitCode).not.toBe(-999);
    expect((await fetch(`${product.desktop}/api/health`)).ok).toBe(true);
    const shellAlive = await page.evaluate(() => Boolean(document.querySelector(".app-shell")));
    expect(shellAlive).toBe(true);
  });

  test("E2E-P18-RESTART-01 cold restart leaves healthy API responding 200 with zero stale origin hang", async ({ installedState }) => {
    const { product } = installedState;
    const restarted = await product.restartApp();
    await expect(restarted.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    await expect.poll(async () => {
      try {
        return (await fetch(`${product.desktop}/api/health`, { signal: AbortSignal.timeout(2_000) })).status;
      } catch {
        return 0;
      }
    }, { timeout: 60_000, intervals: [500, 1000] }).toBe(200);
  });
});
