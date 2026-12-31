// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P13 GitHub access token management & sandbox-network hint, FeedbackDialog PII/image/draft/history
 *   flows, positive conversation branching & isolation, and composer thinking selector coverage.
 * Cases: E2E-P13-GH-01, E2E-P13-GH-02, E2E-P13-GH-03, E2E-P13-GH-04,
 *   E2E-P13-FB-01, E2E-P13-FB-02, E2E-P13-FB-03, E2E-P13-FB-04,
 *   E2E-P13-BRANCH-01, E2E-P13-BRANCH-02, E2E-P13-THINK-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise 设置 › 连接 › GitHub 访问 write-only token lifecycle and sandbox network warning coupling.
 *   3. Exercise FeedbackDialog PII warning, invalid image rejection, draft persistence, and history tab.
 *   4. Create a conversation branch from a completed assistant reply, verify context inheritance and isolation, and probe thinking controls.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated synthetic test tokens only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

async function requireGithubAccessApi(page: import("@playwright/test").Page, product: import("./installed-fixture.js").InstalledProduct): Promise<void> {
  const probe = await page.request.get(`${product.desktop}/api/github-access-settings`, {
    headers: { authorization: `Bearer ${product.token}` },
  });
  test.skip(probe.status() === 404, "Installed build predates /api/github-access-settings (#2460)");
  expect(probe.ok(), `GET /api/github-access-settings failed: ${probe.status()}`).toBe(true);
}

test.describe("P13 GitHub access, FeedbackDialog, conversation branch, and thinking controls", { tag: [...P0_TAGS] }, () => {
  test("E2E-P13-GH-01 GitHub access rejects empty token, saves write-only token, and never returns plaintext", async ({ page, installedState }) => {
    const { product } = installedState;
    await requireGithubAccessApi(page, product);
    const canary = `ghp_testOnlyCanary${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "GitHub 访问");
    try {
      await expect(dialog.getByText(/未配置|已配置/)).toBeVisible({ timeout: 10_000 });
      await dialog.getByRole("button", { name: /配置|更换/ }).click();
      const modal = page.getByRole("dialog").last();
      await modal.getByRole("button", { name: "保存" }).click();
      await expect(modal.getByRole("alert")).toContainText("令牌不能为空");

      await modal.locator('input[type="password"]').fill(canary);
      await modal.getByRole("button", { name: "保存" }).click();
      await expect(dialog.getByText("已配置")).toBeVisible({ timeout: 10_000 });

      // API must never echo plaintext token
      const apiState = await product.api("/api/github-access-settings");
      expect(apiState.tokenConfigured).toBe(true);
      expect(JSON.stringify(apiState)).not.toContain(canary);
    } finally {
      await product.api("/api/github-access-settings", { token: null }, "PUT").catch(() => {});
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P13-GH-02 replacing configured GitHub token updates metadata without exposing old or new plaintext", async ({ page, installedState }) => {
    const { product } = installedState;
    await requireGithubAccessApi(page, product);
    const first = `ghp_first${randomUUID().replace(/-/g, "").slice(0, 18)}`;
    const second = `ghp_second${randomUUID().replace(/-/g, "").slice(0, 17)}`;
    await product.api("/api/github-access-settings", { token: first }, "PUT");
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "GitHub 访问");
    try {
      await expect(dialog.getByRole("button", { name: "更换" })).toBeVisible({ timeout: 10_000 });
      await dialog.getByRole("button", { name: "更换" }).click();
      const modal = page.getByRole("dialog").last();
      // Input must start blank (write-only)
      await expect(modal.locator('input[type="password"]')).toHaveValue("");
      await modal.locator('input[type="password"]').fill(second);
      await modal.getByRole("button", { name: "保存" }).click();
      await expect(dialog.getByText("已配置")).toBeVisible({ timeout: 10_000 });

      const apiState = await product.api("/api/github-access-settings");
      expect(apiState.tokenConfigured).toBe(true);
      expect(JSON.stringify(apiState)).not.toContain(first);
      expect(JSON.stringify(apiState)).not.toContain(second);
    } finally {
      await product.api("/api/github-access-settings", { token: null }, "PUT").catch(() => {});
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P13-GH-03 removing GitHub token shows confirmation and reverts to unconfigured", async ({ page, installedState }) => {
    const { product } = installedState;
    await requireGithubAccessApi(page, product);
    await product.api("/api/github-access-settings", { token: "ghp_removeTest1234567890" }, "PUT");
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "GitHub 访问");
    try {
      await dialog.getByRole("button", { name: "移除" }).click();
      const confirm = page.getByRole("dialog").last();
      await expect(confirm).toBeVisible({ timeout: 10_000 });
      await confirm.getByRole("button", { name: /移除|确认/ }).last().click();
      await expect(dialog.getByText("未配置")).toBeVisible({ timeout: 10_000 });
      const apiState = await product.api("/api/github-access-settings");
      expect(apiState.tokenConfigured).toBe(false);
    } finally {
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P13-GH-04 GitHub access warns when sandbox network policy blocks api.github.com and clears when open", async ({ page, installedState }) => {
    const { product } = installedState;
    await requireGithubAccessApi(page, product);
    const orig = await product.api("/api/sandbox-network-settings");
    await prepareDesktopPage(page, product);
    try {
      await product.api("/api/sandbox-network-settings", { mode: "none", allowedDomains: [] }, "PUT");
      let dialog = await openSettingsTab(page, product, "GitHub 访问");
      await expect(dialog.getByRole("status")).toContainText(/api\.github\.com|无网络/, { timeout: 10_000 });
      await expect(dialog.getByRole("button", { name: "前往沙箱网络" })).toBeVisible();
      await closeSettings(page, dialog);

      await product.api("/api/sandbox-network-settings", { mode: "open", allowedDomains: [] }, "PUT");
      dialog = await openSettingsTab(page, product, "GitHub 访问");
      await expect(dialog.locator("p.row-note.is-warn")).toHaveCount(0);
      await closeSettings(page, dialog);
    } finally {
      await product.api("/api/sandbox-network-settings", {
        mode: orig.mode ?? "domain-allowlist",
        allowedDomains: orig.allowedDomains ?? [],
      }, "PUT").catch(() => {});
    }
  });

  test("E2E-P13-FB-01 FeedbackDialog detects PII in draft text and displays warning", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "信息反馈", exact: true }).click();
    await page.getByRole("menuitem", { name: "填写反馈", exact: true }).click();
    const dlg = page.getByRole("dialog").filter({ has: page.locator('[aria-labelledby="feedback-title"], .feedback-tabs') }).first();
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    try {
      const textarea = dlg.locator("textarea").first();
      await textarea.fill("Contact me at leak.user@example.com with token ghp_1234567890abcdefghijklmnop");
      await expect(dlg.locator('[role="status"]').filter({ hasText: /邮箱|令牌|敏感|隐私|email|token/i }).first()).toBeVisible({ timeout: 10_000 });
    } finally {
      await page.keyboard.press("Escape");
    }
  });

  test("E2E-P13-FB-02 FeedbackDialog rejects unsupported non-image attachment cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "信息反馈", exact: true }).click();
    await page.getByRole("menuitem", { name: "填写反馈", exact: true }).click();
    const dlg = page.getByRole("dialog").filter({ has: page.locator(".feedback-tabs") }).first();
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    try {
      const fileInput = dlg.locator('input[type="file"]').first();
      await fileInput.setInputFiles({
        name: "bad.exe",
        mimeType: "application/octet-stream",
        buffer: Buffer.from("not-an-image"),
      });
      await expect(dlg.locator(".feedback-inline-error")).toBeVisible({ timeout: 10_000 });
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await page.keyboard.press("Escape");
    }
  });

  test("E2E-P13-FB-03 FeedbackDialog persists draft text across close and reopen", async ({ page, installedState }) => {
    const { product } = installedState;
    const draftMarker = `FB_DRAFT_${randomUUID().slice(0, 6)}`;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "信息反馈", exact: true }).click();
    await page.getByRole("menuitem", { name: "填写反馈", exact: true }).click();
    let dlg = page.getByRole("dialog").filter({ has: page.locator(".feedback-tabs") }).first();
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await dlg.locator("textarea").first().fill(`Detailed draft report ${draftMarker}`);
    await page.keyboard.press("Escape");
    await expect(dlg).toHaveCount(0);

    await page.getByRole("button", { name: "信息反馈", exact: true }).click();
    await page.getByRole("menuitem", { name: "填写反馈", exact: true }).click();
    dlg = page.getByRole("dialog").filter({ has: page.locator(".feedback-tabs") }).first();
    await expect(dlg.locator("textarea").first()).toHaveValue(`Detailed draft report ${draftMarker}`, { timeout: 10_000 });
    await dlg.locator("textarea").first().fill("");
    await page.keyboard.press("Escape");
  });

  test("E2E-P13-FB-04 FeedbackDialog history tab opens cleanly without crashing or leaving modal stuck", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "信息反馈", exact: true }).click();
    await page.getByRole("menuitem", { name: "填写反馈", exact: true }).click();
    const dlg = page.getByRole("dialog").filter({ has: page.locator(".feedback-tabs") }).first();
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await dlg.getByRole("tab", { name: /我的反馈/ }).click();
    await expect(dlg).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dlg).toHaveCount(0);
  });

  test("E2E-P13-BRANCH-01 creating conversation branch from assistant reply inherits prior turn context", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([
      [{ text: `ROOT_REPLY_${suffix}` }],
    ]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p13-br-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      await sendAndWaitForRun(page, product, bound.session.id, `Root prompt ${suffix}`);
      await expect(page.locator(".message.assistant").last()).toContainText(`ROOT_REPLY_${suffix}`, { timeout: 20_000 });

      const detail = await product.api(`/api/sessions/${bound.session.id}`) as { messages: Array<{ id: string; role: string }> };
      const assistantMsg = [...detail.messages].reverse().find((m) => m.role === "assistant");
      expect(assistantMsg?.id).toBeTruthy();

      const op = await product.api(`/api/sessions/${bound.session.id}/conversation-branches`, {
        messageId: assistantMsg!.id,
        requestId: randomUUID(),
      }, "POST") as { id: string };
      let ready: { state: string; entrySessionId?: string } = { state: "copying" };
      await expect.poll(async () => {
        ready = await product.api(`/api/sessions/${bound.session.id}/research-continuations/${op.id}`) as { state: string; entrySessionId?: string };
        return ready.state;
      }, { timeout: 30_000 }).toBe("ready");
      const branchId = ready.entrySessionId!;
      expect(branchId).toBeTruthy();
      expect(branchId).not.toBe(bound.session.id);

      const branchDetail = await product.api(`/api/sessions/${branchId}`) as { messages: Array<{ content?: string }> };
      expect(JSON.stringify(branchDetail.messages)).toContain(`ROOT_REPLY_${suffix}`);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P13-BRANCH-02 writing follow-up in branched session does not mutate original session", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const stub = await scriptedModel([
      [{ text: `BASE_${suffix}` }],
      [{ text: `BRANCH_ONLY_${suffix}` }],
    ]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p13-br2-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      await sendAndWaitForRun(page, product, bound.session.id, `Base ${suffix}`);
      await expect(page.locator(".message.assistant").last()).toContainText(`BASE_${suffix}`, { timeout: 20_000 });

      const detail = await product.api(`/api/sessions/${bound.session.id}`) as { messages: Array<{ id: string; role: string }> };
      const assistantMsg = [...detail.messages].reverse().find((m) => m.role === "assistant");
      const op = await product.api(`/api/sessions/${bound.session.id}/conversation-branches`, {
        messageId: assistantMsg!.id,
        requestId: randomUUID(),
      }, "POST") as { id: string };
      let ready: { state: string; entrySessionId?: string } = { state: "copying" };
      await expect.poll(async () => {
        ready = await product.api(`/api/sessions/${bound.session.id}/research-continuations/${op.id}`) as { state: string; entrySessionId?: string };
        return ready.state;
      }, { timeout: 30_000 }).toBe("ready");
      const branchId = ready.entrySessionId!;
      await product.api(`/api/sessions/${branchId}`, { modelId: bound.modelId }, "PATCH");

      const branchMeta = await product.api(`/api/sessions/${branchId}`) as { session?: { id: string; projectId: string; title: string }; id?: string; title?: string };
      await openSession(page, product, {
        id: branchId,
        projectId: branchMeta.session?.projectId ?? bound.session.projectId,
        title: branchMeta.session?.title ?? branchMeta.title ?? branchId,
      });
      await sendAndWaitForRun(page, product, branchId, `Branch follow-up ${suffix}`);
      await expect(page.locator(".message.assistant").last()).toContainText(`BRANCH_ONLY_${suffix}`, { timeout: 20_000 });

      const origAfter = await product.api(`/api/sessions/${bound.session.id}`) as { messages: unknown[] };
      expect(JSON.stringify(origAfter.messages)).not.toContain(`BRANCH_ONLY_${suffix}`);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-P13-THINK-01 session thinking configuration PATCH persists without corrupting active session", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P13-Think-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string; title: string };
    };
    try {
      const thinkTitle = `P13-Think-${suffix}`;
      await product.api(`/api/sessions/${created.firstSession.id}`, { title: thinkTitle }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title: thinkTitle });
      const res = await page.request.patch(`${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}`, {
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        data: { thinkingMode: "disabled" },
      });
      expect(res.ok(), `PATCH thinkingMode=disabled failed: ${res.status()} ${await res.text()}`).toBe(true);
      const readback = await product.api(`/api/sessions/${created.firstSession.id}`) as { session?: { thinkingMode?: string }; thinkingMode?: string };
      expect(readback.session?.thinkingMode ?? readback.thinkingMode).toBe("disabled");
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
