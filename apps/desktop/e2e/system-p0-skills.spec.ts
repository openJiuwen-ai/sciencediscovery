// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P0 Skill creation from scratch (添加技能 › 从零开始写) and real invocation via `/` palette.
 * Cases: E2E-SKILL-01-01, E2E-SKILL-02-01.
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
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import {
  P0_TAGS,
  closeSettings,
  createBoundSession,
  openSession,
  openSettingsTab,
  prepareDesktopPage,
} from "./system-p0-helpers.js";

test.describe("P0 skill creation from scratch and slash invocation", { tag: [...P0_TAGS] }, () => {
  test("E2E-SKILL-01-01 & E2E-SKILL-02-01 create skill from scratch, persist across reload, and invoke via slash palette", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 8);
    const skillName = `p0-scratch-${suffix}`;
    const skillMarker = `SKILL_TOKEN_${suffix}`;
    const instructions = `当执行本技能时，必须输出标记 ${skillMarker} 并完成三点摘要。`;

    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "技能");

    await dialog.getByRole("button", { name: "添加技能", exact: true }).click();
    await dialog.getByRole("menuitem", { name: /从零开始写/ }).click();

    await dialog.getByRole("textbox", { name: "名称", exact: true }).fill(skillName);
    await dialog.getByRole("textbox", { name: "描述", exact: true }).fill(`P0 从零创建测试技能 ${suffix}`);
    await dialog.getByRole("textbox", { name: "指令", exact: true }).fill(instructions);
    await dialog.getByRole("button", { name: "创建", exact: true }).click();

    const card = dialog.locator(".skill-card, .settings-card").filter({ hasText: skillName }).first();
    await expect(card).toBeVisible({ timeout: 30_000 });
    await closeSettings(page, dialog);

    // 刷新页面验证持久化
    await page.reload();
    const reopened = await openSettingsTab(page, product, "技能");
    await expect(reopened.locator(".skill-card, .settings-card").filter({ hasText: skillName }).first()).toBeVisible({ timeout: 30_000 });
    await closeSettings(page, reopened);

    // 使用 `/` 面板在会话中真实调用该技能
    const stub = await scriptedModel([
      [
        { tool: "read_skill", arguments: { name: skillName } },
        { text: `已按技能执行，回执标记：${skillMarker}` },
      ],
    ], undefined, { captureContext: true });

    try {
      const { session } = await createBoundSession(product, stub, "skill-use", { skillIds: [skillName], forceStub: true });
      await openSession(page, product, session);

      const composer = page.locator("#composer-textarea");
      await composer.click();
      await composer.fill(`/${skillName}`);
      const palette = page.locator('.composer-skills[role="listbox"]');
      await expect(palette).toBeVisible({ timeout: 10_000 });
      const paletteItem = palette.getByRole("option").filter({ hasText: skillName }).first();
      await expect(paletteItem).toBeVisible({ timeout: 10_000 });
      await paletteItem.click();

      const beforeRuns = await product.api(`/api/sessions/${session.id}/runs`) as Array<{ id: string }>;
      const beforeIds = new Set(beforeRuns.map((item) => item.id));
      const selectedDraft = await composer.inputValue();
      expect(selectedDraft).toContain(skillName);
      await composer.fill(`${selectedDraft} 请执行此技能总结`);
      const sendBtn = page.getByRole("button", { name: "发送", exact: true });
      await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
      const posted = page.waitForResponse((response) => (
        response.request().method() === "POST"
        && new URL(response.url()).pathname === `/api/sessions/${session.id}/messages`
      ));
      await sendBtn.click();
      expect((await posted).ok()).toBe(true);

      let terminal: { id: string; status: string } | undefined;
      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${session.id}/runs`) as Array<{ id: string; status: string }>;
        const found = runs.find((item) => !beforeIds.has(item.id));
        if (!found || found.status === "queued" || found.status === "running" || found.status === "blocked") return false;
        terminal = found;
        return true;
      }, { timeout: 180_000 }).toBe(true);

      expect(terminal?.status).toBe("completed");
      await expect(page.locator(".message.assistant").last()).toContainText(skillMarker);
      // Require the actual skill instructions or marker (not just the skill name listed in <available_skills>)
      const sawSkillContext = stub.calls.some((call) =>
        (call.systemPrompt ?? "").includes(skillMarker)
        || (call.toolResults ?? []).some((res) => res.includes(skillMarker) || res.includes(instructions)));
      expect(sawSkillContext).toBe(true);
    } finally {
      await stub.stop();
      await product.api(`/api/skills/${encodeURIComponent(skillName)}`, undefined, "DELETE").catch(() => {});
    }
  });
});
