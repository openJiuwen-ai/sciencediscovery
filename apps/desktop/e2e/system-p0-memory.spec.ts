// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P0 scientific memory toggle persistence and switch-adjacent status readout.
 * Cases: E2E-MEM-01-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Enable scientific memory, verify backend persistence and settled MemoryStatus readout across reload, then disable and verify status hides.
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
import {
  P0_TAGS,
  closeSettings,
  openSettingsTab,
  prepareDesktopPage,
} from "./system-p0-helpers.js";

test.describe("P0 scientific memory settings and status readout", { tag: [...P0_TAGS] }, () => {
  test("E2E-MEM-01-01 enable scientific memory, persist across reload, verify status readout, and hide status when disabled", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);

    const before = await product.api("/api/memory/settings") as { enabled: boolean };
    try {
      const dialog = await openSettingsTab(page, product, "科学记忆");
      const toggle = dialog.getByRole("switch", { name: /启用科学记忆/ });
      await expect(toggle).toBeVisible();
      if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });

      await expect.poll(async () => {
        const s = await product.api("/api/memory/settings") as { enabled: boolean };
        return s.enabled;
      }, { timeout: 15_000 }).toBe(true);

      // Verify /api/health reports memoryGraph when enabled (not "disabled")
      const health = await product.api("/api/health") as { memoryGraph?: string };
      expect(health.memoryGraph).toBeTruthy();
      expect(health.memoryGraph).not.toBe("disabled");

      // Verify the MemoryStatus indicator beside the switch settles out of "检查中"
      const statusArea = dialog.locator(".memory-switch");
      await expect(statusArea).toContainText(/运行正常|凭据被拒绝|连接失败|状态未知/, { timeout: 15_000 });
      await closeSettings(page, dialog);

      await page.reload();
      const reopened = await openSettingsTab(page, product, "科学记忆");
      await expect(reopened.getByRole("switch", { name: /启用科学记忆/ })).toHaveAttribute("aria-checked", "true");
      await expect(reopened.locator(".memory-switch")).toContainText(/运行正常|凭据被拒绝|连接失败|状态未知/, { timeout: 15_000 });

      // Disable and verify backend persistence + status indicator disappears
      await reopened.getByRole("switch", { name: /启用科学记忆/ }).click();
      await expect(reopened.getByRole("switch", { name: /启用科学记忆/ })).toHaveAttribute("aria-checked", "false", { timeout: 15_000 });
      await expect.poll(async () => {
        const s = await product.api("/api/memory/settings") as { enabled: boolean };
        return s.enabled;
      }, { timeout: 15_000 }).toBe(false);
      await expect(reopened.locator(".memory-switch")).not.toContainText(/运行正常|凭据被拒绝|连接失败|状态未知|检查中/);
      await closeSettings(page, reopened);
    } finally {
      await product.api("/api/memory/settings", { enabled: before.enabled }, "PUT").catch(() => {});
    }
  });
});
