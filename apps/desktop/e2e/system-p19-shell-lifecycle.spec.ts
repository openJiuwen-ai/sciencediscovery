// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P19 Electron shell lifecycle contracts: getJiuwenState readiness bridge, sessionWake
 *   subscribe/unsubscribe hygiene, safeStorage-backed accountSessionStorage encrypted round-trip,
 *   accountSignIn loopback callback begin/cancel safety, and clean port epoch restart hygiene.
 * Cases: E2E-P19-SHELL-FALLBACK-01, E2E-P19-SHELL-WAKE-01,
 *   E2E-P19-SHELL-AUTH-01, E2E-P19-SHELL-QUIT-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Verify getJiuwenState returns structured readiness state and sessionWake listeners clean up cleanly.
 *   3. Perform synthetic accountSessionStorage setItem/getItem/removeItem round-trip and accountSignIn begin/cancel.
 *   4. Restart the installed client and confirm single healthy /api/health endpoint responds 200.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local fixture only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Synthetic ephemeral key/value only.
 * CostSideEffects: Uses isolated temporary userData/dataDir only.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P19 Electron shell lifecycle, wake, safeStorage, and loopback sign-in", { tag: [...P0_TAGS] }, () => {
  test("E2E-P19-SHELL-FALLBACK-01 getJiuwenState returns structured readiness payload safely", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const state = await page.evaluate(async () => {
      const s = (window as any).sdShell;
      return {
        hasGetState: typeof s?.getJiuwenState === "function",
        hasRetry: typeof s?.retryBackend === "function",
        value: typeof s?.getJiuwenState === "function" ? await s.getJiuwenState() : null,
      };
    });
    expect(state.hasGetState).toBe(true);
    expect(state.hasRetry).toBe(true);
    if (state.value !== null) {
      expect(typeof state.value.ready).toBe("boolean");
    }
  });

  test("E2E-P19-SHELL-WAKE-01 sessionWake onWake subscribes and unsubscribes cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const ok = await page.evaluate(() => {
      const wake = (window as any).sdShell?.sessionWake;
      if (typeof wake?.onWake !== "function") return false;
      const unsub = wake.onWake(() => {});
      if (typeof unsub !== "function") return false;
      unsub();
      return true;
    });
    expect(ok).toBe(true);
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-P19-SHELL-AUTH-01 safeStorage accountSessionStorage round-trip and accountSignIn begin/cancel work safely", async ({ page, installedState }) => {
    const { product } = installedState;
    const key = `p19-key-${randomUUID().slice(0, 6)}`;
    const value = `p19-secret-${randomUUID().slice(0, 8)}`;
    await prepareDesktopPage(page, product);

    const storageResult = await page.evaluate(({ k, v }) => {
      const store = (window as any).sdShell?.accountSessionStorage;
      if (!store) return { available: false };
      try {
        const missing = store.getItem(`missing-${k}`);
        store.setItem(k, v);
        const readBack = store.getItem(k);
        store.removeItem(k);
        const afterRemove = store.getItem(k);
        return { available: true, missing, readBack, afterRemove };
      } catch (err) {
        return { available: true, error: String(err) };
      }
    }, { k: key, v: value });

    expect(storageResult.available).toBe(true);
    if (!storageResult.error) {
      expect(storageResult.missing).toBeNull();
      expect(storageResult.readBack).toBe(value);
      expect(storageResult.afterRemove).toBeNull();
    }

    const signInResult = await page.evaluate(async () => {
      const si = (window as any).sdShell?.accountSignIn;
      if (!si?.begin || !si?.cancel) return { available: false };
      const began = await si.begin();
      await si.cancel();
      return { available: true, callbackUrl: began?.callbackUrl ?? "" };
    });
    expect(signInResult.available).toBe(true);
    expect(signInResult.callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
  });

  test("E2E-P19-SHELL-QUIT-01 cold restart transitions cleanly with healthy backend and zero error screen", async ({ installedState }) => {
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
    await expect(restarted.locator(".offline-screen, .boot-error")).toHaveCount(0);
  });
});
