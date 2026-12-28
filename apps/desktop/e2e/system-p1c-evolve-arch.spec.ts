// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-C Evolve dialog entry/cancel and archived session read-only -> restore writable lifecycle.
 * Cases: E2E-EVOLVE-01-01, E2E-EVOLVE-01-02, E2E-ARCH-01-01.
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

test.describe("P1-C evolve entry and archive read-only recovery", { tag: [...P0_TAGS] }, () => {
  test("E2E-EVOLVE-01-01/02 open 程序演进实验 dialog from session settings and cancel without dirty state", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "会话设置", exact: true }).click();
    const evolveBtn = page.getByRole("button", { name: /程序演进实验/ }).first();
    await expect(evolveBtn).toBeVisible({ timeout: 10_000 });
    try {
      await evolveBtn.click();
    } catch {
      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      await page.getByRole("button", { name: /程序演进实验/ }).first().click();
    }

    const dialog = page.getByRole("dialog").filter({ hasText: /程序演进|演进实验|Evolve/ }).last();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    const cancelBtn = dialog.getByRole("button", { name: "取消", exact: true }).first();
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click();
    } else {
      await page.keyboard.press("Escape");
    }
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });
  });

  test("E2E-ARCH-01-01 archive session disables composer/marks read-only, restore makes it writable again", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P1C-Arch-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string; title: string };
    };
    const sessionId = created.firstSession.id;
    const title = `P1C-ArchSess-${suffix}`;

    try {
      await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId: created.project.id, title });

      // Archive session via API and verify read-only/disabled state in UI before restoring
      await product.api(`/api/sessions/${sessionId}/archive`, {}, "POST");
      const archived = await product.api(`/api/sessions/${sessionId}`) as { archivedAt?: string | null };
      expect(archived.archivedAt).toBeTruthy();

      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      // Open the archived session from 设置 › 会话管理 and assert read-only/disabled composer before restoring
      const settings = await openSettingsTab(page, product, "会话管理");
      const archivedRow = settings.locator("li.session-management-row", { hasText: title });
      await expect(archivedRow).toBeVisible({ timeout: 15_000 });
      await archivedRow.getByRole("button", { name: "打开", exact: true }).click();
      await expect(settings).toHaveCount(0, { timeout: 10_000 });
      await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", sessionId, { timeout: 15_000 });
      await expect(page.locator("#composer-textarea")).toBeDisabled({ timeout: 10_000 });

      // Restore the session from 设置 › 会话管理 via UI
      const settings2 = await openSettingsTab(page, product, "会话管理");
      const archivedRow2 = settings2.locator("li.session-management-row", { hasText: title });
      await expect(archivedRow2).toBeVisible({ timeout: 15_000 });
      await archivedRow2.getByRole("button", { name: "恢复", exact: true }).click();
      await expect(archivedRow2).toHaveCount(0, { timeout: 15_000 });
      await closeSettings(page, settings2);

      const restored = await product.api(`/api/sessions/${sessionId}`) as { archivedAt?: string | null };
      expect(restored.archivedAt).toBeFalsy();

      await page.reload();
      await openSession(page, product, { id: sessionId, projectId: created.project.id, title });
      const composer = page.locator("#composer-textarea");
      await expect(composer).toBeEnabled({ timeout: 15_000 });
    } finally {
      await product.api(`/api/projects/${created.project.id}`, undefined, "DELETE").catch(() => {});
    }
  });
});
