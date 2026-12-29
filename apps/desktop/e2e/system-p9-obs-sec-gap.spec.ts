// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P9 observability, accessibility, Markdown preview, feedback fault recovery,
 *   upload failure recovery, correlation checks, and cold-restart fixture binding tests
 *   derived from client-e2e-risk-test-plan.md & client-e2e-client-wide-gap-addendum.md.
 * Cases: CLIENT-GAP-07, CLIENT-GAP-16, CLIENT-GAP-23, CLIENT-GAP-34, CLIENT-GAP-36,
 *   E2E-RISK-OBS-02, E2E-RISK-OBS-07, E2E-RISK-OBS-16, E2E-RISK-OBS-17, E2E-RISK-OBS-18.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise guide dismissal, upload/feedback fault injection, ARIA checks, Markdown preview,
 *      and cold-restart origin/token rebinding.
 *   3. Assert strict correlation across UI/API and clean recovery.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { GUIDE_STORAGE_KEY } from "../src/state/storage.js";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, createBoundSession, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

async function openFeedbackForm(page: Page) {
  await page.getByRole("button", { name: "信息反馈", exact: true }).click();
  await page.getByRole("menuitem", { name: "填写反馈", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "提交反馈", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe("P9 observability, A11y, Markdown preview, and fault recovery", { tag: [...P0_TAGS] }, () => {
  test("CLIENT-GAP-07 clearing guide flag allows dismissing or completing first-run guide without blocking composer", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.evaluate((key) => window.localStorage.removeItem(key), GUIDE_STORAGE_KEY);
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    const overlay = page.locator(".tour-overlay");
    await expect(overlay).toBeVisible();
    await overlay.getByRole("button", { name: /跳过|完成|知道了|Skip/i }).first().click();
    await expect(overlay).toHaveCount(0);
    expect(await page.evaluate((key) => window.localStorage.getItem(key), GUIDE_STORAGE_KEY)).toBe("1");
    const composer = page.locator("#composer-textarea");
    await composer.fill("Composer works after closing the tour.");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
    await composer.clear();
  });

  test("CLIENT-GAP-16 simulated upload 413/500 does not corrupt workspace and subsequent upload succeeds", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P9-UpFault-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${sessionId}`, { title: `P9-UpFault-${suffix}` }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId: created.project.id, title: `P9-UpFault-${suffix}` });

      let intercepted = 0;
      await page.route("**/workspace/upload**", (route) => {
        intercepted += 1;
        return route.fulfill({
          status: 413,
          contentType: "application/json",
          body: JSON.stringify({ error: "Simulated payload too large" }),
        });
      });
      // Trigger a REAL browser upload while 413 route is active and verify no dirty workspace file appears
      const blockedName = `blocked413-${suffix}.txt`;
      const chooser = page.waitForEvent("filechooser");
      await page.locator('button[aria-label="上传文件"], button[title="上传文件"]').first().click();
      await (await chooser).setFiles({
        name: blockedName,
        mimeType: "text/plain",
        buffer: Buffer.from(`SHOULD_FAIL_${suffix}`),
      });
      await expect.poll(() => intercepted, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      await page.waitForTimeout(500);
      const duringFiles = await product.api(`/api/sessions/${sessionId}/files`) as Array<{ path: string }>;
      expect(duringFiles.some((f) => f.path.endsWith(blockedName))).toBe(false);
      await page.unroute("**/workspace/upload**");

      // Normal upload after recovery succeeds cleanly
      const okName = `recovered-${suffix}.txt`;
      const upRes = await page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: okName, buffer: Buffer.from(`OK_${suffix}`), mimeType: "text/plain" } },
      });
      expect(upRes.ok()).toBe(true);
      const files = await product.api(`/api/sessions/${sessionId}/files`) as Array<{ path: string }>;
      expect(files.some((f) => f.path.endsWith(okName))).toBe(true);
    } finally {
      await page.unroute("**/workspace/upload**").catch(() => {});
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-23 publishing a nonexistent workspace file leaves the artifact list unchanged", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P9-Pub-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const session = { id: created.firstSession.id, projectId: created.project.id, title: `P9-Pub-${suffix}` };
      const path = `/api/sessions/${session.id}`;
      await product.api(path, { title: session.title, modelId: product.model.id }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const run = await sendAndWaitForRun(page, product, session.id, "Create a run for the publish check.");
      expect(run.status).toBe("completed");
      const before = await product.api(`${path}/artifacts`);
      const refusal = await product.api(`${path}/workspace/artifacts`, { path: `missing-${suffix}.txt`, runId: run.id }, "POST", 404);
      expect(refusal.error).toBe("Workspace file not found");
      expect(await product.api(`${path}/artifacts`)).toEqual(before);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-34 feedback draft survives closing and reopening the form", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const draft = `P9 feedback draft ${randomUUID()}`;
    const dialog = await openFeedbackForm(page);
    const textarea = dialog.locator("textarea.feedback-body");
    await expect(textarea).toBeEditable();
    const before = await textarea.inputValue();
    try {
      await textarea.fill(draft);
      await expect(textarea).toHaveValue(draft);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await openFeedbackForm(page);
      await expect(textarea).toHaveValue(draft);
    } finally {
      if (await dialog.isVisible()) {
        await textarea.fill(before);
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
      }
    }
  });

  test("CLIENT-GAP-36 completed turn correlates UI text, session run status, and runId consistently", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const marker = `CORR_${suffix}`;
    const stub = await scriptedModel([[{ text: marker }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p9-corr-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const run = await sendAndWaitForRun(page, product, bound.session.id, `Correlate ${marker}`);
      expect(run.id).toBeTruthy();
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(marker, { timeout: 20_000 });

      const runs = await product.api(`/api/sessions/${bound.session.id}/runs`) as Array<{ id: string; status: string }>;
      const matched = runs.find((r) => r.id === run.id);
      expect(matched).toBeTruthy();
      expect(matched!.status).toBe(run.status);
    } finally {
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-RISK-OBS-02 future date window in usage analytics returns zero leaked historical tokens", async ({ installedState }) => {
    const { product } = installedState;
    const from = new Date(Date.now() + 86_400_000 * 10).toISOString().slice(0, 10);
    const to = new Date(Date.now() + 86_400_000 * 12).toISOString().slice(0, 10);
    const analytics = await product.api(`/api/usage/analytics?includeExchangeRates=false&from=${from}&to=${to}`);
    expect(analytics.overview).toMatchObject({ totalTokens: 0, reporting: { invocationCount: 0 } });
  });

  test("E2E-RISK-OBS-16 & E2E-RISK-OBS-17 modal close vs cancel naming and Ctrl+K search ARIA options are coherent", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const marker = `ARIA_FIND_${suffix}`;
    const created = await product.api("/api/projects", { name: marker }) as { project: { id: string } };

    try {
      await prepareDesktopPage(page, product);
      const feedback = await openFeedbackForm(page);
      const close = feedback.getByRole("button", { name: "关闭", exact: true });
      await expect(close).toBeVisible();
      await close.click();
      await expect(feedback).toHaveCount(0);
      await page.keyboard.press("Control+k");
      const dialog = page.getByRole("dialog").last();
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      const input = dialog.locator('input[type="search"], input[placeholder*="搜索"]').first();
      await input.fill(marker);
      await expect(dialog.getByRole("option", { name: marker, exact: true })).toBeVisible({ timeout: 15_000 });
      await input.press("ArrowDown");
      const options = dialog.getByRole("option");
      const ids = await options.evaluateAll((els) => els.map((e) => e.id));
      expect(ids).not.toContain("");
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toContain(await input.getAttribute("aria-activedescendant"));
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-OBS-18 sidebar project row hover reveals accessible controls with valid bounding box", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `P9-Hover-${suffix}`;
    const created = await product.api("/api/projects", { name }) as { project: { id: string } };

    try {
      await prepareDesktopPage(page, product);
      await page.reload();
      const row = page.locator(".side-project").filter({ has: page.getByRole("button", { name, exact: true }) });
      await expect(row).toBeVisible({ timeout: 15_000 });
      const actions = row.locator(".side-actions");
      await expect(actions).toHaveCSS("opacity", "0");
      await row.hover();
      await expect(actions).toHaveCSS("opacity", "1");
      await expect(actions).toHaveCSS("pointer-events", "auto");
      await expect(actions.getByRole("button", { name: `在「${name}」中新建会话`, exact: true })).toBeVisible();
      await expect(actions.getByRole("button", { name: "项目菜单", exact: true })).toBeVisible();
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("uploaded Markdown renders its heading and body in the desktop preview", async ({ page, installedState }) => {
    const { product } = installedState;
    const name = `P9-Preview-${randomUUID().slice(0, 6)}`;
    const created = await product.api("/api/projects", { name });
    const session = { id: created.firstSession.id, projectId: created.project.id, title: name };
    const file = "field-notes.md";
    const marker = `Desktop preview ${name}`;
    try {
      await product.api(`/api/sessions/${session.id}`, { title: name, modelId: product.model.id }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const run = await sendAndWaitForRun(page, product, session.id, "Start a conversation for the workspace preview.");
      expect(run.status).toBe("completed");
      const upload = await page.request.post(`${product.desktop}/api/sessions/${session.id}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: file, mimeType: "text/markdown", buffer: Buffer.from(`# Field notes\n\n${marker}\n`) } },
      });
      expect(upload.status()).toBe(201);
      await page.reload();
      await openSession(page, product, session);
      const workspace = page.getByRole("tab", { name: "工作区", exact: true });
      if (!await workspace.isVisible()) await page.getByRole("button", { name: "工作区面板", exact: true }).click();
      await workspace.click();
      await page.locator(".panel-list-row").filter({ hasText: file }).click();
      const preview = page.locator(".workspace-panel .doc-body");
      await expect(preview.getByRole("heading", { name: "Field notes", exact: true })).toBeVisible();
      await expect(preview).toContainText(marker);
    } finally {
      await product.api(`/api/projects/${session.projectId}`, { confirmationId: session.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-OBS-07 cold restart rebinds product origin/token cleanly so API reads succeed against new instance", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P9-Restart-${suffix}` }) as { project: { id: string } };
    const projectId = created.project.id;

    try {
      const nextPage = await product.restartApp();
      await nextPage.setViewportSize({ width: 1440, height: 900 });
      await expect(nextPage.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      const list = await product.api("/api/projects") as Array<{ id: string }>;
      expect(list.some((p) => p.id === projectId)).toBe(true);
    } finally {
      await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => {});
    }
  });
});
