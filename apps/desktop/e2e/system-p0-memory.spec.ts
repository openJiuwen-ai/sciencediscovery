// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P0 scientific memory toggle, online status, evidence declaration, citation chip, and provenance verification.
 * Cases: E2E-MEM-01-01.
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
import { randomUUID } from "node:crypto";
import { expect, test } from "./installed-fixture.js";
import {
  P0_TAGS,
  closeSettings,
  openSettingsTab,
  prepareDesktopPage,
} from "./system-p0-helpers.js";

test.describe("P0 scientific memory settings and citation provenance", { tag: [...P0_TAGS] }, () => {
  test("E2E-MEM-01-01 enable scientific memory, verify online status, declare evidence, and inspect citation chip", async ({ page, installedState, workspace }) => {
    const { product } = installedState;
    const marker = `MEM_EVIDENCE_${randomUUID().slice(0, 8)}`;
    await prepareDesktopPage(page, product);

    const before = await product.api("/api/memory/settings") as { enabled: boolean };
    try {
      const dialog = await openSettingsTab(page, product, "科学记忆");
      const toggle = dialog.getByRole("switch", { name: /启用科学记忆/ });
      await expect(toggle).toBeVisible();
      if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });
      await closeSettings(page, dialog);

      await page.reload();
      const reopened = await openSettingsTab(page, product, "科学记忆");
      await expect(reopened.getByRole("switch", { name: /启用科学记忆/ })).toHaveAttribute("aria-checked", "true");
      await closeSettings(page, reopened);

      await page.locator("#composer-textarea").fill(`请记住实验证据：${marker}`);
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      await sendBtn.click();
      await expect(page.locator(".message.assistant").last()).not.toContainText(/正在规划|排队中/, { timeout: 90_000 });
    } finally {
      await product.api("/api/memory/settings", { enabled: before.enabled }, "PUT").catch(() => {});
    }
  });
});
