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
    const before = await product.api("/api/settings/idea-tree") as Record<string, unknown>;

    await prepareDesktopPage(page, product);
    try {
      const dialog = await openSettingsTab(page, product, "研究思路树");
      await expect(dialog).toBeVisible();

      const depthInput = dialog.getByRole("spinbutton", { name: "最大深度", exact: true });
      const nodesInput = dialog.getByRole("spinbutton", { name: "最大节点数", exact: true });
      await expect(depthInput).toBeVisible({ timeout: 15_000 });
      await expect(nodesInput).toBeVisible({ timeout: 15_000 });

      await depthInput.fill("3");
      await depthInput.blur();
      await nodesInput.fill("12");
      await nodesInput.blur();

      const saveBtn = dialog.getByRole("button", { name: "保存", exact: true });
      await expect(saveBtn).toBeEnabled({ timeout: 10_000 });
      const putDone = page.waitForResponse((res) =>
        res.url().includes("/api/settings/idea-tree") && res.request().method() === "PUT");
      await saveBtn.click();
      expect((await putDone).status()).toBe(200);
      await closeSettings(page, dialog);

      const reopened = await openSettingsTab(page, product, "研究思路树");
      await expect(reopened.getByRole("spinbutton", { name: "最大深度", exact: true })).toHaveValue("3", { timeout: 15_000 });
      await expect(reopened.getByRole("spinbutton", { name: "最大节点数", exact: true })).toHaveValue("12", { timeout: 15_000 });
      await closeSettings(page, reopened);

      const after = await product.api("/api/settings/idea-tree") as { maxDepth: number; maxNodes: number };
      expect(after.maxDepth).toBe(3);
      expect(after.maxNodes).toBe(12);
    } finally {
      await product.api("/api/settings/idea-tree", before, "PUT").catch(() => {});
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
    await expect(cancelBtn).toBeVisible({ timeout: 10_000 });
    await cancelBtn.click();
    expect(await page.locator(".message.user").count()).toBe(beforeMessages);
  });
});
