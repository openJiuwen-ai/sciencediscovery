// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-B Specialist management: 4 runtime options persistence, bulk toggles, disable/delete degradation.
 * Cases: E2E-SPEC-03-01, E2E-SPEC-03-02, E2E-SPEC-04-01, E2E-SPEC-05-01.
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

test.describe("P1-B specialists runtime configs, bulk toggles, and lifecycle", { tag: [...P0_TAGS] }, () => {
  test("E2E-SPEC-05-01 create form exposes 4 runtime options and persists selected runtime across reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const createdIds: string[] = [];

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "专家");
      await dialog.getByRole("button", { name: "新增专家", exact: true }).click();
      const form = dialog.getByRole("region", { name: "新增专家", exact: true });

      const runtimeSelect = form.locator("select").first();
      await expect(runtimeSelect).toBeVisible();
      const values = await runtimeSelect.locator("option").evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
      expect(values).toEqual(expect.arrayContaining(["native", "codex", "claude-code", "acp"]));

      const name = `P1B Codex ${suffix}`;
      await form.getByRole("textbox", { name: "专家名称", exact: true }).fill(name);
      await form.getByRole("textbox", { name: "描述", exact: true }).fill("Runtime config persistence check");
      await form.getByRole("textbox", { name: "指令", exact: true }).fill("Follow codex instructions.");
      await runtimeSelect.selectOption("codex");
      await form.getByRole("button", { name: /保存|创建/ }).click();

      await expect(dialog.getByText(name).first()).toBeVisible({ timeout: 20_000 });
      const list = await product.api("/api/specialists") as Array<{ id: string; name: string; runtime?: { kind: string } }>;
      const match = list.find((s) => s.name === name);
      expect(match?.runtime?.kind).toBe("codex");
      if (match) createdIds.push(match.id);

      await page.reload();
      const reopened = await openSettingsTab(page, product, "专家");
      await expect(reopened.getByText(name).first()).toBeVisible({ timeout: 20_000 });
      await closeSettings(page, reopened);
    } finally {
      for (const id of createdIds) {
        await product.api(`/api/specialists/${encodeURIComponent(id)}`, undefined, "DELETE").catch(() => {});
      }
    }
  });

  test("E2E-SPEC-04-01 & E2E-SPEC-03-01/02 bulk toggle and delete custom specialist cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `P1B Spec ${suffix}`;
    const created = await product.api("/api/specialists", {
      name,
      description: `Bulk toggle specialist ${suffix}`,
      instructions: `Follow P1B_${suffix}`,
      runtime: { kind: "native" },
    }) as { id: string };
    let specialistId: string | undefined = created.id;

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "专家");
      const search = dialog.getByRole("searchbox").first();
      await search.fill(name);

      const card = dialog.locator(".settings-card, article").filter({ hasText: name }).first();
      await expect(card).toBeVisible({ timeout: 15_000 });

      // Bulk disable then enable
      await dialog.getByRole("button", { name: /全部停用|一键关闭|全部关闭/ }).click();
      await expect(card.getByRole("switch").first()).toHaveAttribute("aria-checked", "false", { timeout: 15_000 });
      await dialog.getByRole("button", { name: /全部启用|一键启用/ }).click();
      await expect(card.getByRole("switch").first()).toHaveAttribute("aria-checked", "true", { timeout: 15_000 });

      // Delete specialist via row action menu
      await card.getByRole("button", { name: new RegExp(`「${name}」的操作|操作`) }).click();
      await page.getByRole("menuitem", { name: /删除/ }).click();
      const confirmBtn = page.getByRole("dialog").last().getByRole("button", { name: /删除|确认/ }).last();
      if (await confirmBtn.isVisible().catch(() => false)) {
        await confirmBtn.click();
      }
      await expect(card).toHaveCount(0, { timeout: 15_000 });
      specialistId = undefined;
      await closeSettings(page, dialog);
    } finally {
      if (specialistId) await product.api(`/api/specialists/${encodeURIComponent(specialistId)}`, undefined, "DELETE").catch(() => {});
    }
  });
});
