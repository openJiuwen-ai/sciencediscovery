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
      await expect(page.locator(".trajectory-timeline")).toBeVisible();
      await expect(page.getByRole("button", { name: new RegExp(`助手 TRAJ_UI_${suffix}`) })).toBeVisible();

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

      const turn = page.locator(".message.assistant").last();
      await turn.locator("details.run-fold > summary").click();
      const block = turn.locator("details.msg-collapse.thinking");
      const step = block.locator(".thinking-list li").filter({ hasText: `THINK_STEP_${suffix}` });
      await expect(block).toBeVisible();
      await expect(step).toHaveCount(1);
      await expect(step).toBeHidden();
      await block.locator("summary").click();
      await expect(step).toBeVisible();
      await block.locator("summary").click();
      await expect(step).toBeHidden();
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P17-UI-TOOL-01 tool execution surfaces expandable card and stays operable", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([
      [{ tool: "read_file", arguments: { path: "observation.txt" } }, { text: `TOOL_UI_DONE_${suffix}` }],
    ]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p17-tool-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await product.api(`/api/sessions/${bound.session.id}/files`, {
        path: "observation.txt", content: `TOOL_RESULT_${suffix}`,
      }, "POST", 201);
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const run = await sendAndWaitForRun(page, product, bound.session.id, "Read observation.txt in the workspace.");
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`TOOL_UI_DONE_${suffix}`, { timeout: 20_000 });

      const turn = page.locator(".message.assistant").last();
      await turn.locator("details.run-fold > summary").click();
      const tool = turn.locator("details.tool-card.is-completed").filter({ has: page.locator('[title="read_file"]') });
      await expect(tool).toBeVisible();
      await tool.locator("summary").click();
      const output = tool.locator(".collapse-body");
      await expect(output).toContainText(`TOOL_RESULT_${suffix}`);
      await expect(output).toBeVisible();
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

      const modal = dialog.locator(".skill-git");
      const urlInput = modal.locator(".skill-git-url-row").getByRole("textbox");
      await expect(urlInput).toBeVisible({ timeout: 10_000 });
      await urlInput.fill("not-a-valid-github-url");

      const inspect = modal.getByRole("button", { name: "检查", exact: true });
      await expect(inspect).toBeEnabled();
      await inspect.click();
      await expect(modal.getByRole("alert")).toHaveText("URL格式不正确，请重新输入");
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
      const card = dialog.locator(".settings-card").filter({ hasText: skillName }).locator(".settings-card-main");
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.click();

      await dialog.locator(".skill-detail-page-actions").getByRole("button", { name: "编辑", exact: true }).click();
      const editor = dialog.locator(".skill-editor-page").getByRole("textbox", { name: "内容", exact: true });
      await expect(editor).toBeVisible();
      await editor.fill(`${await editor.inputValue()}\nUI_EDITED_MARKER_${suffix}`);
      await dialog.locator(".skill-editor-page").getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(async () => {
        const md = await product.api(`/api/skills/${encodeURIComponent(skillId!)}/skill-md`);
        return JSON.stringify(md);
      }, { timeout: 15_000 }).toContain(`UI_EDITED_MARKER_${suffix}`);
      await closeSettings(page, dialog);
    } finally {
      if (skillId) await product.api(`/api/skills/${encodeURIComponent(skillId)}`, undefined, "DELETE");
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

      const form = page.getByRole("dialog", { name: "新增 MCP 服务器", exact: true });
      const name = form.getByRole("textbox", { name: "名称", exact: true });
      const save = form.getByRole("button", { name: "确认添加", exact: true });
      const url = form.getByRole("textbox", { name: /URL|地址/ });
      await url.fill("http://127.0.0.1:18881/mcp");
      await name.fill("   ");
      await save.click();
      await expect(form.getByRole("alert")).toContainText(/名称/);
      await name.fill("Invalid MCP draft");
      await url.fill("not-a-url");
      await save.click();
      await expect(form).toBeVisible();
      await expect(url).toBeFocused();
      expect(await url.evaluate((input: HTMLInputElement) => input.validity.typeMismatch && Boolean(input.validationMessage))).toBe(true);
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
      await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
      const form = page.getByRole("dialog", { name: "添加模型", exact: true });
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await expect(form.locator(".test-result.is-fail")).toContainText(/请先填写 API key|请先选择或填写模型名/);
      const after = await product.api("/api/models") as { models?: unknown[] } | unknown[];
      const countAfter = Array.isArray(after) ? after.length : (after.models?.length ?? 0);
      expect(countAfter).toBe(countBefore);
    } finally {
      await page.keyboard.press("Escape");
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P17-UI-OFFLINE-01 a failed boot health check shows an offline screen and Retry restores the workspace", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const health = "**/api/health";
    await page.route(health, (route) => route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "unavailable" }),
    }));
    const offline = page.locator(".boot-card.is-offline");
    try {
      await page.reload();
      await expect(offline.getByRole("heading", { name: "连不上本地服务" })).toBeVisible();
      await expect(page.locator(".app-shell")).toHaveCount(0);
    } finally {
      await page.unroute(health);
    }
    const healthy = page.waitForResponse(response => response.url() === `${product.desktop}/api/health`);
    await offline.getByRole("button", { name: "重试", exact: true }).click();
    expect((await healthy).status()).toBe(200);
    await expect(page.locator(".app-shell")).toBeVisible();
    await expect(offline).toHaveCount(0);
  });
});
