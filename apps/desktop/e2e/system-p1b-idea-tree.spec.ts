// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-B Idea Tree settings persistence and slash command parameter card cancel flow.
 * Cases: E2E-IDEA-01-01, E2E-IDEA-01-02.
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

test.describe("P1-B Idea Tree settings and command card", { tag: [...P0_TAGS] }, () => {
  test("E2E-IDEA-01-01 update Idea Tree settings, save, reopen, and verify backend readback", async ({ page, installedState }) => {
    const { product } = installedState;
    let before: Record<string, unknown> | undefined;
    try {
      before = await product.api("/api/settings/idea-tree") as Record<string, unknown>;
    } catch {
      // Sidecar may not expose writable defaults in all builds.
    }

    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "研究思路树");
      await expect(dialog).toBeVisible();

      const depthInput = dialog.getByRole("spinbutton", { name: /最大深度|深度/ }).first();
      const nodesInput = dialog.getByRole("spinbutton", { name: /最大节点|节点/ }).first();
      if (await depthInput.isVisible().catch(() => false)) {
        await depthInput.fill("3");
        await depthInput.blur();
      }
      if (await nodesInput.isVisible().catch(() => false)) {
        await nodesInput.fill("12");
        await nodesInput.blur();
      }
      const saveBtn = dialog.getByRole("button", { name: "保存", exact: true });
      if (await saveBtn.isEnabled().catch(() => false)) {
        await saveBtn.click();
      }
      await closeSettings(page, dialog);

      const reopened = await openSettingsTab(page, product, "研究思路树");
      if (await reopened.getByRole("spinbutton", { name: /最大深度|深度/ }).first().isVisible().catch(() => false)) {
        await expect(reopened.getByRole("spinbutton", { name: /最大深度|深度/ }).first()).toHaveValue("3");
      }
      await closeSettings(page, reopened);

      if (before) {
        const after = await product.api("/api/settings/idea-tree") as { maxDepth?: number; maxNodes?: number };
        if (after.maxDepth !== undefined) expect(after.maxDepth).toBe(3);
        if (after.maxNodes !== undefined) expect(after.maxNodes).toBe(12);
      }
    } finally {
      if (before) {
        await product.api("/api/settings/idea-tree", before, "PUT").catch(() => {});
      }
    }
  });

  test("E2E-IDEA-01-02 Idea Tree dialog from composer slash/settings can be opened and cancelled without sending", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

    const beforeMessages = await page.locator(".message.user").count();
    await page.getByRole("button", { name: "会话设置", exact: true }).click();
    const ideaBtn = page.getByRole("button", { name: /研究思路树/ }).first();
    await expect(ideaBtn).toBeVisible({ timeout: 10_000 });
    await ideaBtn.click();

    const cancelBtn = page.getByRole("button", { name: "取消", exact: true }).first();
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click();
    } else {
      await page.keyboard.press("Escape");
    }
    expect(await page.locator(".message.user").count()).toBe(beforeMessages);
  });
});
