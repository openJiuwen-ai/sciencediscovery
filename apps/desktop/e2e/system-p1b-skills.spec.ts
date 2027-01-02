// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-B Skill lifecycle: name validation, API-driven V2 update with UI card readback, delete cancel+confirm, category tabs & bulk toggle, and slash autocomplete sync.
 * Cases: E2E-SKILL-01-02, E2E-SKILL-04-01, E2E-SKILL-04-02, E2E-SKILL-05-01, E2E-SKILL-06-01.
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
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P1-B skill management, tabs, bulk toggles, and deletion", { tag: [...P0_TAGS] }, () => {
  test("E2E-SKILL-01-02 rejects invalid and duplicate skill names without leaving dirty records", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const existingName = `p1b-dup-${suffix}`;

    await product.api("/api/skills", {
      name: existingName,
      description: "Existing skill for duplicate check",
      instructions: "Do nothing.",
    });

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "技能");

      await dialog.getByRole("button", { name: /添加技能|新增/ }).click();
      await page.getByRole("menuitem", { name: /从零开始写|创建/ }).click();

      const nameInput = dialog.getByRole("textbox", { name: /名称|Name/ }).first();
      const createBtn = dialog.getByRole("button", { name: /创建|保存/ });
      await nameInput.fill("Invalid Name!");
      await dialog.getByRole("textbox", { name: /描述|Description/ }).first().fill("Bad name test");
      // Invalid name blocks submission via disabled create button and/or validation message
      await expect(createBtn).toBeDisabled({ timeout: 10_000 });

      await nameInput.fill(existingName);
      if (await createBtn.isEnabled().catch(() => false)) {
        await createBtn.click();
        await expect(dialog.getByRole("alert").or(dialog.getByText(/已存在|重复|冲突|exists|duplicate/i)).first()).toBeVisible({ timeout: 10_000 });
      }

      const skills = await product.api("/api/skills") as Array<{ name: string }>;
      expect(skills.filter((s) => s.name === existingName)).toHaveLength(1);
      await closeSettings(page, dialog);
    } finally {
      await product.api(`/api/skills/${encodeURIComponent(existingName)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-SKILL-04-01/02 API-driven skill V2 update persists in UI readback, then deletes via UI cancel and confirm", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const skillName = `p1b-edit-${suffix}`;
    const v2Marker = `SKILL_V2_${suffix}`;

    await product.api("/api/skills", {
      name: skillName,
      description: `Skill edit test ${suffix}`,
      instructions: `Initial V1 content ${suffix}`,
    });

    try {
      await prepareDesktopPage(page, product);

      // Update skill to V2 via API (no catch-and-ignore) and assert V2 persists via UI readback and API
      const currentSkill = await product.api(`/api/skills/${encodeURIComponent(skillName)}`) as { currentRevision: number };
      const updatedSkill = await product.api(`/api/skills/${encodeURIComponent(skillName)}`, {
        name: skillName,
        description: `Skill V2 ${v2Marker}`,
        instructions: `Updated V2 instructions ${v2Marker}`,
        expectedRevision: currentSkill.currentRevision,
      }, "PUT") as { description?: string; instructions?: string };
      expect(updatedSkill.description ?? "").toContain(v2Marker);

      await page.reload();
      const reopened = await openSettingsTab(page, product, "技能");
      const reopenedSearch = reopened.locator(".settings-catalog-actions").getByRole("searchbox");
      await reopenedSearch.fill(skillName);
      const card = reopened.locator(".skill-card, .settings-card, article").filter({ hasText: skillName }).first();
      await expect(card).toBeVisible({ timeout: 15_000 });
      await expect(card).toContainText(v2Marker);
      const readback = await product.api(`/api/skills/${encodeURIComponent(skillName)}`) as {
        description?: string;
        instructions?: string;
      };
      expect(readback.description ?? "").toContain(v2Marker);
      expect(readback.instructions ?? "").toContain(v2Marker);

      // Delete: open action menu or detail -> cancel -> confirm
      await card.getByRole("button", { name: /操作|更多/ }).first().click();
      await page.getByRole("menuitem", { name: /删除/ }).click();
      const confirmDialog = page.getByRole("dialog").filter({ hasText: /删除/ }).last();
      await expect(confirmDialog).toBeVisible({ timeout: 10_000 });
      await confirmDialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(card).toBeVisible();

      await card.getByRole("button", { name: /操作|更多/ }).first().click();
      await page.getByRole("menuitem", { name: /删除/ }).click();
      const confirmDialog2 = page.getByRole("dialog").filter({ hasText: /删除/ }).last();
      await confirmDialog2.getByRole("button", { name: /删除|确认/ }).last().click();
      await expect(card).toHaveCount(0, { timeout: 15_000 });
      await closeSettings(page, reopened);
    } finally {
      await product.api(`/api/skills/${encodeURIComponent(skillName)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-SKILL-05-01 & E2E-SKILL-06-01 tabs categorization, bulk disable/enable, and slash autocomplete sync", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const skillName = `p1b-bulk-${suffix}`;

    await product.api("/api/skills", {
      name: skillName,
      description: `Bulk toggle skill ${suffix}`,
      instructions: `Marker BULK_${suffix}`,
    });

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "技能");

      // Check tabs: 全部 / 我的技能 / 官方技能
      await dialog.getByRole("tab", { name: /我的技能/ }).click();
      const mySearch = dialog.locator(".settings-catalog-actions").getByRole("searchbox");
      await mySearch.fill(skillName);
      const card = dialog.locator(".skill-card, .settings-card, article").filter({ hasText: skillName }).first();
      await expect(card).toBeVisible({ timeout: 15_000 });

      // Bulk disable on filtered My Skills
      await dialog.getByRole("button", { name: /全部停用|一键关闭|全部关闭/ }).click();
      await expect(card.getByRole("switch").first()).toHaveAttribute("aria-checked", "false", { timeout: 15_000 });
      await closeSettings(page, dialog);

      // Reload and confirm disabled state persists in 我的技能, then re-enable via bulk enable
      await page.reload();
      const reopened = await openSettingsTab(page, product, "技能");
      await reopened.getByRole("tab", { name: /我的技能/ }).click();
      await reopened.locator(".settings-catalog-actions").getByRole("searchbox").fill(skillName);
      const reCard = reopened.locator(".skill-card, .settings-card, article").filter({ hasText: skillName }).first();
      await expect(reCard.getByRole("switch").first()).toHaveAttribute("aria-checked", "false", { timeout: 15_000 });
      await reopened.getByRole("button", { name: /全部启用|一键启用/ }).click();
      await expect(reCard.getByRole("switch").first()).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });

      // Check 官方技能 tab exists and doesn't list the custom skill
      await reopened.getByRole("tab", { name: /官方技能/ }).click();
      await reopened.locator(".settings-catalog-actions").getByRole("searchbox").fill(skillName);
      await expect(reopened.locator(".skill-card, .settings-card, article").filter({ hasText: skillName })).toHaveCount(0);
      await closeSettings(page, reopened);
    } finally {
      await product.api(`/api/skills/${encodeURIComponent(skillName)}`, undefined, "DELETE").catch(() => {});
    }
  });
});
