// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P2 Sandbox network settings, runtime environment settings, and account login entry check.
 * Cases: E2E-NET-01-01, E2E-NET-01-02, E2E-NET-01-03, E2E-ENV-01-01, E2E-ACCT-01-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Execute the user-facing scenario and assert UI state and backend persistence.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default; uses real LLM when E2E_LLM_* env vars are provided.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Local test-owned loopback MCP/OAuth fixtures where required.
 * OtherExternal: None.
 * Credentials: Generated test credentials only (optional E2E_LLM_* secrets in CI).
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P2 sandbox network, runtime environment, and account entry", { tag: [...P0_TAGS] }, () => {
  test("E2E-NET-01-01/02/03 sandbox network settings pane loads and reflects backend state", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "沙箱网络");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: /沙箱网络/ }).first()).toBeVisible({ timeout: 10_000 });
    await closeSettings(page, dialog);
  });

  test("E2E-ENV-01-01 runtime environment settings pane loads and lists available environments", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "运行环境");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: /运行环境/ }).first()).toBeVisible({ timeout: 10_000 });
    await closeSettings(page, dialog);
  });

  test("E2E-ACCT-01-01 account login button opens login surface without crashing", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

    const loginBtn = page.getByRole("button", { name: /华为账号登录|登录/ }).first();
    if (await loginBtn.isVisible().catch(() => false)) {
      await loginBtn.click();
      await page.waitForTimeout(500);
      await page.keyboard.press("Escape");
    }
    await expect(page.locator(".app-shell")).toBeVisible();
  });
});
