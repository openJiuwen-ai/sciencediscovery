// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-C Scientific Memory toggle persistence across reload and status indicator behavior.
 * Cases: E2E-MEM-03-01, E2E-MEM-04-01.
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

test.describe("P1-C scientific memory toggle and status lifecycle", { tag: [...P0_TAGS] }, () => {
  test("E2E-MEM-03-01 disabling scientific memory persists across reload and re-enables cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/memory/settings") as { enabled: boolean };

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "科学记忆");
      const toggle = dialog.getByRole("switch").first();
      await expect(toggle).toBeVisible({ timeout: 10_000 });

      // Ensure enabled first
      if ((await toggle.getAttribute("aria-checked")) !== "true") {
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });
      }

      // Disable and verify backend + reload persistence
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "false", { timeout: 15_000 });
      await closeSettings(page, dialog);

      const offState = await product.api("/api/memory/settings") as { enabled: boolean };
      expect(offState.enabled).toBe(false);

      await page.reload();
      const reopened = await openSettingsTab(page, product, "科学记忆");
      await expect(reopened.getByRole("switch").first()).toHaveAttribute("aria-checked", "false", { timeout: 15_000 });

      // Re-enable and verify backend
      await reopened.getByRole("switch").first().click();
      await expect(reopened.getByRole("switch").first()).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });
      const onState = await product.api("/api/memory/settings") as { enabled: boolean };
      expect(onState.enabled).toBe(true);
      await closeSettings(page, reopened);
    } finally {
      await product.api("/api/memory/settings", { enabled: before.enabled }, "PUT").catch(() => {});
    }
  });
});
