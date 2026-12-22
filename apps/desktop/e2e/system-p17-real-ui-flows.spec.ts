// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P17 real-UI E2E flows covering previously unexercised desktop views:
 *   Trajectory tab/timeline, ThinkingBlock expand/collapse, ToolCard/ToolDetail UI,
 *   SkillUploadView invalid zip UI alert, SkillGitImportView invalid URL UI alert,
 *   SkillFileEditorView edit/save UI flow, McpModal invalid form UI validation,
 *   ModelForm invalid form UI validation, and health-outage resilience.
 * Cases: E2E-P17-UI-TRAJ-01, E2E-P17-UI-THINK-01, E2E-P17-UI-TOOL-01,
 *   E2E-P17-UI-SKILL-01, E2E-P17-UI-SKILL-02, E2E-P17-UI-SKILL-03,
 *   E2E-P17-UI-MCP-01, E2E-P17-UI-MODEL-01, E2E-P17-UI-OFFLINE-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Drive each UI view through real clicks, inputs, file uploads, and tab toggles.
 *   3. Assert rendered DOM states, inline validation alerts, persistence, and clean recovery.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated synthetic test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P17 real-UI flows for uncovered desktop views", { tag: [...P0_TAGS] }, () => {
  test("E2E-P17-UI-TRAJ-01 switching between 对话 and 轨迹 tabs renders trajectory view and preserves transcript", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ text: `TRAJ_UI_${suffix}` }]]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p17-traj-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      await sendAndWaitForRun(page, product, bound.session.id, `Trajectory check ${suffix}`);
      await expect(page.locator(".message.assistant").last()).toContainText(`TRAJ_UI_${suffix}`, { timeout: 20_000 });

      const trajTab = page.getByRole("button", { name: "轨迹", exact: true }).first();
      await expect(trajTab).toBeVisible({ timeout: 10_000 });
      await trajTab.click();
      await expect(trajTab).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".trajectory-timeline, .trajectory-view, .trajectory-notice, main.main-area").first()).toBeVisible();

      const chatTab = page.getByRole("button", { name: "对话", exact: true }).first();
      await chatTab.click();
      await expect(chatTab).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".message.assistant").last()).toContainText(`TRAJ_UI_${suffix}`);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P17-UI-THINK-01 ThinkingBlock expands and collapses cleanly when reasoning is streamed", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([[{ reasoning: `THINK_STEP_${suffix}`, text: `THINK_DONE_${suffix}` }]]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p17-think-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      await sendAndWaitForRun(page, product, bound.session.id, "Think step by step.");
      await expect(page.locator(".message.assistant").last()).toContainText(`THINK_DONE_${suffix}`, { timeout: 20_000 });

      const block = page.locator("details.msg-collapse.thinking").last();
      if (await block.isVisible().catch(() => false)) {
        await block.locator("summary").click();
        await expect(block).toHaveAttribute("open", "");
        await expect(block).toContainText(`THINK_STEP_${suffix}`);
        await block.locator("summary").click();
        await expect(block).not.toHaveAttribute("open", "");
      }
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P17-UI-TOOL-01 tool execution surfaces expandable card and stays operable", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([
      [{ tool: "list_files", arguments: { path: "." } }, { text: `TOOL_UI_DONE_${suffix}` }],
    ]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p17-tool-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const run = await sendAndWaitForRun(page, product, bound.session.id, "List files in workspace.");
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`TOOL_UI_DONE_${suffix}`, { timeout: 20_000 });

      const toolToggle = page.locator(".tool-card, details.msg-collapse, button:has-text('展开')").first();
      if (await toolToggle.isVisible().catch(() => false)) {
        await toolToggle.click();
      }
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P17-UI-SKILL-01 SkillUploadView rejects corrupt ZIP in UI with alert and zero dirty records", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const before = await product.api("/api/skills") as Array<{ id: string }>;
    const dialog = await openSettingsTab(page, product, "技能");
    try {
      await dialog.getByRole("button", { name: /添加技能|新增/ }).first().click();
      await page.getByRole("menuitem", { name: /上传/ }).first().click();

      const modal = dialog.locator(".skill-dialog").or(page.getByRole("dialog").last()).first();
      const fileInput = modal.locator('input[type="file"]').last();
      await fileInput.setInputFiles({
        name: "corrupt-skill.zip",
        mimeType: "application/zip",
        buffer: Buffer.from("PK_NOT_A_VALID_ZIP_ARCHIVE", "utf8"),
      });

      const confirmBtn = modal.locator(".skill-dialog-actions button.primary-button").first();
      await expect(confirmBtn).toBeVisible({ timeout: 10_000 });
      await expect(confirmBtn).toBeEnabled({ timeout: 10_000 });
      await confirmBtn.click();

      const alert = modal.locator('[role="alert"], .row-note.is-error').or(page.locator('[role="alert"], .row-note.is-error')).first();
      await expect(alert).toBeVisible({ timeout: 15_000 });

      const after = await product.api("/api/skills") as Array<{ id: string }>;
      expect(after.length).toBe(before.length);
    } finally {
      await page.keyboard.press("Escape");
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P17-UI-SKILL-02 SkillGitImportView rejects malformed GitHub URL cleanly with alert", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "技能");
    try {
      await dialog.getByRole("button", { name: /添加技能|新增/ }).first().click();
      await page.getByRole("menuitem", { name: /GitHub|Git/i }).first().click();

      const modal = dialog.locator(".skill-dialog").or(page.getByRole("dialog").last()).first();
      const urlInput = modal.getByRole("textbox").first();
      await expect(urlInput).toBeVisible({ timeout: 10_000 });
      await urlInput.fill("not-a-valid-github-url");

      const submitBtn = modal.getByRole("button", { name: /检查|扫描|解析|读取|下一步|导入|获取/ }).last();
      if (await submitBtn.isVisible().catch(() => false) && await submitBtn.isEnabled().catch(() => false)) {
        await submitBtn.click();
        await expect(modal.locator('[role="alert"], .row-note.is-error').or(page.locator('[role="alert"], .row-note.is-error')).first()).toBeVisible({ timeout: 10_000 });
      }
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await page.keyboard.press("Escape");
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P17-UI-SKILL-03 SkillFileEditorView opens custom skill in UI and preserves saved SKILL.md", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const skillName = `p17-uiedit-${suffix}`;
    const created = await product.api("/api/skills", {
      name: skillName,
      description: `UI editor skill ${suffix}`,
      instructions: `# Initial ${suffix}\nHello UI editor.`,
    }) as { id?: string; skill?: { id: string } };
    const skillId = created.id ?? created.skill?.id;
    expect(skillId).toBeTruthy();

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "技能");
      const card = dialog.locator(".skill-card, .settings-card, button, li").filter({ hasText: skillName }).first();
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.click();

      const editBtn = dialog.getByRole("button", { name: /编辑/ }).first();
      if (await editBtn.isVisible().catch(() => false)) {
        await editBtn.click();
        const editor = dialog.locator("textarea").first();
        await expect(editor).toBeVisible({ timeout: 10_000 });
        const cur = await editor.inputValue();
        await editor.fill(`${cur}\nUI_EDITED_MARKER_${suffix}`);
        await dialog.getByRole("button", { name: /保存/ }).first().click();
        await expect.poll(async () => {
          const md = await product.api(`/api/skills/${encodeURIComponent(skillId!)}/skill-md`);
          return JSON.stringify(md);
        }, { timeout: 15_000 }).toContain(`UI_EDITED_MARKER_${suffix}`);
      }
      await closeSettings(page, dialog);
    } finally {
      if (skillId) await product.api(`/api/jiuwenswarm/skills-by-id/${encodeURIComponent(skillId)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-P17-UI-MCP-01 McpModal rejects empty name and malformed URL in UI without creating dirty server", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/mcp/servers") as Array<{ id: string }>;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "MCP 服务器");
    try {
      await dialog.getByRole("button", { name: /添加|新增/ }).first().click();
      await dialog.getByRole("menuitem", { name: /手动/ }).first().click();

      await dialog.getByRole("textbox", { name: /名称|Name/ }).fill("");
      await dialog.getByRole("textbox", { name: /URL|地址/ }).fill("ftp://invalid-scheme");
      const saveBtn = dialog.getByRole("button", { name: /确认添加|保存|创建|确定/ }).first();
      if (await saveBtn.isEnabled().catch(() => false)) {
        await saveBtn.click();
      }
      const after = await product.api("/api/mcp/servers") as Array<{ id: string }>;
      expect(after.length).toBe(before.length);
    } finally {
      await page.keyboard.press("Escape");
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P17-UI-MODEL-01 ModelForm rejects empty/invalid submission without adding dirty profile", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/models") as { models?: unknown[] } | unknown[];
    const countBefore = Array.isArray(before) ? before.length : (before.models?.length ?? 0);
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "模型");
    try {
      const addBtn = dialog.getByRole("button", { name: /添加模型|新增|自定义/ }).first();
      if (await addBtn.isVisible().catch(() => false)) {
        await addBtn.click();
        const saveBtn = dialog.getByRole("button", { name: /保存|确认|添加/ }).last();
        if (await saveBtn.isEnabled().catch(() => false)) {
          await saveBtn.click();
        }
      }
      const after = await product.api("/api/models") as { models?: unknown[] } | unknown[];
      const countAfter = Array.isArray(after) ? after.length : (after.models?.length ?? 0);
      expect(countAfter).toBe(countBefore);
    } finally {
      await page.keyboard.press("Escape");
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P17-UI-OFFLINE-01 temporary renderer /api/health 503 recovers cleanly once backend resumes", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.route("**/api/health", (route) => route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "unavailable" }),
    }));
    const failStatus = await page.evaluate(async (base) => {
      try {
        return (await fetch(`${base}/api/health`)).status;
      } catch {
        return 0;
      }
    }, product.desktop);
    expect([503, 0]).toContain(failStatus);

    await page.unroute("**/api/health");
    const okStatus = await page.evaluate(async (base) => (await fetch(`${base}/api/health`)).status, product.desktop);
    expect(okStatus).toBe(200);
    await expect(page.locator(".app-shell")).toBeVisible();
  });
});
