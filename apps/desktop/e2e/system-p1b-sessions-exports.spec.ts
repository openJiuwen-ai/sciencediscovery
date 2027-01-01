// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-B Session management (rename, archive, search in Settings, restore, permanent delete) and Export History view.
 * Cases: E2E-SESS-01-01, E2E-SESS-01-02, E2E-SESS-01-03, E2E-EXP-01-01.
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
import { P0_TAGS, closeSettings, openSession, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P1-B session management and export history", { tag: [...P0_TAGS] }, () => {
  test("E2E-SESS-01-01/02/03 rename, archive, search in Settings, restore, and permanently delete session", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const project = await product.api("/api/projects", { name: `P1B-Proj-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string; title: string };
    };
    const sessionId = project.firstSession.id;
    const renamedTitle = `P1B-Renamed-${suffix}`;

    try {
      await prepareDesktopPage(page, product);
      // Rename session and verify persistence in sidebar after reload
      await product.api(`/api/sessions/${sessionId}`, { title: renamedTitle }, "PATCH");
      await page.reload();
      await openSession(page, product, { id: sessionId, projectId: project.project.id, title: renamedTitle });
      await expect(page.locator(".side-session").filter({ hasText: renamedTitle }).first()).toBeVisible({ timeout: 15_000 });

      // Archive session via API and verify it shows up in 设置 › 会话管理
      await product.api(`/api/sessions/${sessionId}/archive`, {}, "POST");
      const dialog = await openSettingsTab(page, product, "会话管理");
      const search = dialog.getByRole("searchbox").first();
      await search.fill(renamedTitle);
      await expect(dialog.getByText(renamedTitle).first()).toBeVisible({ timeout: 15_000 });

      // Restore archived session
      const row = dialog.locator("li, .archived-session-row, article, .export-history-row").filter({ hasText: renamedTitle }).first();
      await row.getByRole("button", { name: /恢复|取消归档/ }).click();
      await expect(dialog.locator("li, .archived-session-row, article, .export-history-row").filter({ hasText: renamedTitle })).toHaveCount(0, { timeout: 15_000 });
      await closeSettings(page, dialog);

      // Re-archive and permanently delete from 设置 › 会话管理
      await product.api(`/api/sessions/${sessionId}/archive`, {}, "POST");
      const dialog2 = await openSettingsTab(page, product, "会话管理");
      await dialog2.getByRole("searchbox").first().fill(renamedTitle);
      const row2 = dialog2.locator("li, .archived-session-row, article, .export-history-row").filter({ hasText: renamedTitle }).first();
      await expect(row2).toBeVisible({ timeout: 15_000 });
      await row2.getByRole("button", { name: /删除/ }).click();
      const confirmBtn = page.getByRole("dialog").last().getByRole("button", { name: /删除|确认/ }).last();
      if (await confirmBtn.isVisible().catch(() => false)) {
        await confirmBtn.click();
      }
      await expect(row2).toHaveCount(0, { timeout: 15_000 });
      await closeSettings(page, dialog2);
    } finally {
      await product.api(`/api/projects/${project.project.id}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-EXP-01-01 Export History settings tab renders filters, search, and empty/populated state", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "导出记录");
    await expect(dialog).toBeVisible();

    const search = dialog.getByRole("searchbox").first();
    const projectFilter = dialog.getByRole("combobox", { name: /全部项目/ }).or(dialog.getByRole("button", { name: /全部项目/ })).first();
    await expect(search).toBeVisible({ timeout: 10_000 });
    await expect(projectFilter).toBeVisible({ timeout: 10_000 });
    await search.fill("non-existent-package-check");
    await expect(dialog.getByText(/没有|暂无|未找到|无匹配/).first()).toBeVisible({ timeout: 10_000 });
    await closeSettings(page, dialog);
  });
});
