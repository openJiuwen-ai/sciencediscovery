// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P0 custom specialist creation with specific skill binding, reload persistence, and Try conversation execution.
 * Cases: E2E-SPEC-01-01.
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
  openSettingsTab,
  prepareDesktopPage,
  sendAndWaitForRun,
} from "./system-p0-helpers.js";

test.describe("P0 custom specialist lifecycle and Try session", { tag: [...P0_TAGS] }, () => {
  test("E2E-SPEC-01-01 create specialist with specific capabilities, persist across reload, and run via Try", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 8);
    const skillName = `p0-spec-skill-${suffix}`;
    const specialistName = `P0 科研专家 ${suffix}`;
    const specialistTag = `SPEC_TAG_${suffix}`;
    const skillMarker = `SKILL_BOUND_${suffix}`;

    await product.api("/api/skills", {
      description: `Specialist bound skill ${suffix}`,
      instructions: `Use bound skill marker ${skillMarker}`,
      name: skillName,
    });
    const stub = await scriptedModel([
      [
        { tool: "read_skill", arguments: { name: skillName } },
        { text: `【专家回复】${specialistTag}` },
      ],
    ], undefined, { captureContext: true });

    const stubModel = await product.api("/api/models", {
      apiToken: stub.apiToken,
      apiVariant: "openai",
      baseUrl: stub.baseUrl,
      model: stub.model,
      name: `P0 Specialist Stub ${suffix}`,
    }) as { id: string };

    let specialistId: string | undefined;
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "专家");
      await dialog.getByRole("button", { name: "新增专家", exact: true }).click();

      const form = dialog.getByRole("region", { name: "新增专家", exact: true });
      await form.getByRole("textbox", { name: "专家名称", exact: true }).fill(specialistName);
      await form.getByRole("textbox", { name: "描述", exact: true }).fill("P0 专家端到端验证");
      await form.getByRole("textbox", { name: "指令", exact: true }).fill(`回答必须包含 ${specialistTag}`);

      await form.getByRole("radio", { name: /指定可用能力/ }).click();
      await form.getByRole("button", { name: /配置技能/ }).click();
      const drawer = page.getByRole("dialog", { name: /技能/ });
      await drawer.locator(".specialist-capability-card").filter({ hasText: skillName }).first().click();
      await drawer.getByRole("button", { name: "确定", exact: true }).click();

      await form.getByRole("button", { name: /保存|创建/ }).click();
      await expect(dialog.getByText(specialistName).first()).toBeVisible({ timeout: 30_000 });
      await expect(dialog.getByText(skillName)).toBeVisible();
      await closeSettings(page, dialog);

      await page.reload();
      const reopened = await openSettingsTab(page, product, "专家");
      const persistedCard = reopened.locator(".settings-card, article").filter({ hasText: specialistName }).first();
      await expect(persistedCard).toBeVisible({ timeout: 30_000 });

      const specialists = await product.api("/api/specialists") as Array<{
        id: string;
        name: string;
        enabledSkillIds?: string[];
      }>;
      const persisted = specialists.find((item) => item.name === specialistName);
      specialistId = persisted?.id;
      expect(specialistId).toBeTruthy();
      expect(persisted?.enabledSkillIds ?? []).toContain(skillName);

      await persistedCard.getByRole("button", { name: new RegExp(`查看专家.*${specialistName}`) }).click();
      await reopened.getByRole("button", { name: /去试试|试用/ }).click();
      await expect(reopened).toHaveCount(0);

      const main = page.locator("main.main-area");
      const boundSessionId = await main.getAttribute("data-session-id");
      expect(boundSessionId).toBeTruthy();
      await product.api(`/api/sessions/${boundSessionId}`, {
        modelId: stubModel.id,
      }, "PATCH");

      const terminal = await sendAndWaitForRun(page, product, boundSessionId!, `请执行绑定技能测试 ${suffix}`);
      expect(terminal.status).toBe("completed");
      await expect(page.locator(".message.assistant").last()).toContainText(specialistTag);
      const sawSpecialistInstructions = stub.calls.some((call) =>
        (call.systemPrompt ?? "").includes(specialistTag));
      const sawBoundSkillContent = stub.calls.some((call) =>
        (call.systemPrompt ?? "").includes(skillMarker)
        || (call.toolResults ?? []).some((res) => res.includes(skillMarker)));
      expect(sawSpecialistInstructions).toBe(true);
      expect(sawBoundSkillContent).toBe(true);
    } finally {
      await stub.stop();
      if (specialistId) await product.api(`/api/specialists/${specialistId}`, undefined, "DELETE").catch(() => {});
      await product.api(`/api/skills/${encodeURIComponent(skillName)}`, undefined, "DELETE").catch(() => {});
    }
  });
});
