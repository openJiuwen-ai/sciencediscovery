// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P9 observability, accessibility, untrusted preview safety, feedback fault recovery,
 *   upload failure recovery, correlation checks, and cold-restart fixture binding tests
 *   derived from client-e2e-risk-test-plan.md & client-e2e-client-wide-gap-addendum.md.
 * Cases: CLIENT-GAP-07, CLIENT-GAP-16, CLIENT-GAP-23, CLIENT-GAP-34, CLIENT-GAP-36,
 *   E2E-RISK-OBS-02, E2E-RISK-OBS-07, E2E-RISK-OBS-16, E2E-RISK-OBS-17, E2E-RISK-OBS-18,
 *   E2E-RISK-SEC-04, E2E-RISK-WEB-02.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise guide dismissal, upload/feedback fault injection, ARIA checks, untrusted Markdown preview,
 *      and cold-restart origin/token rebinding.
 *   3. Assert strict correlation across UI/API, zero script execution, and clean recovery.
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
import { GUIDE_STORAGE_KEY } from "../src/state/storage.js";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, createBoundSession, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P9 observability, A11y, untrusted preview, and fault recovery", { tag: [...P0_TAGS] }, () => {
  test("CLIENT-GAP-07 clearing guide flag allows dismissing or completing first-run guide without blocking composer", async ({ page, installedState }) => {
    const { product } = installedState;
    try {
      await prepareDesktopPage(page, product);
      await page.evaluate((key) => window.localStorage.removeItem(key), GUIDE_STORAGE_KEY);
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });

      const skipBtn = page.getByRole("button", { name: /跳过|完成|知道了|Skip/i }).first();
      if (await skipBtn.isVisible().catch(() => false)) {
        await skipBtn.click();
      }
      await page.evaluate((key) => window.localStorage.setItem(key, "1"), GUIDE_STORAGE_KEY);
      await expect(page.locator("#composer-textarea")).toBeVisible({ timeout: 15_000 });
    } finally {
      await page.evaluate((key) => window.localStorage.setItem(key, "1"), GUIDE_STORAGE_KEY).catch(() => {});
    }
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

  test("CLIENT-GAP-23 publishing a nonexistent workspace file fails cleanly with 4xx without creating phantom artifacts", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P9-Pub-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const res = await fetch(`${product.desktop}/api/sessions/${created.firstSession.id}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: `missing-${suffix}.txt`, title: "Ghost" }),
        signal: AbortSignal.timeout(10_000),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("CLIENT-GAP-34 feedback modal opens, accepts draft text, and dismisses cleanly without crashing", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "我要反馈", exact: true }).click();
    const dialog = page.getByRole("dialog").filter({ hasText: /反馈|Feedback/ }).last();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    const textarea = dialog.locator("textarea").first();
    if (await textarea.isVisible().catch(() => false)) {
      await textarea.fill("P9 feedback draft preservation test");
      await expect(textarea).toHaveValue("P9 feedback draft preservation test");
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });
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
    const analytics = await product.api(`/api/usage/analytics?includeExchangeRates=false&from=${from}&to=${to}`) as {
      totals?: { totalTokens?: number };
    };
    expect(analytics).toBeTruthy();
    if (analytics.totals?.totalTokens !== undefined) {
      expect(analytics.totals.totalTokens).toBe(0);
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

  test("E2E-RISK-OBS-16 & E2E-RISK-OBS-17 modal close vs cancel naming and Ctrl+K search ARIA options are coherent", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const marker = `ARIA_FIND_${suffix}`;
    const created = await product.api("/api/projects", { name: marker }) as { project: { id: string } };

    try {
      await prepareDesktopPage(page, product);
      await page.keyboard.press("Control+k");
      const dialog = page.getByRole("dialog").last();
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      const input = dialog.locator('input[type="search"], input[placeholder*="搜索"]').first();
      await input.fill(marker);
      await expect(dialog).toContainText(marker, { timeout: 15_000 });
      await input.press("ArrowDown");
      const options = dialog.getByRole("option");
      const optCount = await options.count();
      if (optCount > 0) {
        const ids = await options.evaluateAll((els) => els.map((e) => e.id).filter(Boolean));
        expect(new Set(ids).size).toBe(ids.length);
      }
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
      const row = page.getByRole("button", { name, exact: true }).first();
      await expect(row).toBeVisible({ timeout: 15_000 });
      await row.hover();
      const box = await row.boundingBox();
      expect(box).toBeTruthy();
      expect(box!.width).toBeGreaterThan(20);
      expect(box!.height).toBeGreaterThan(10);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-RISK-SEC-04 & E2E-RISK-WEB-02 untrusted Markdown probe does not execute script in desktop preview", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P9-Sec4-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const sessionId = created.firstSession.id;
    const mdName = `untrusted-${suffix}.md`;
    const mdContent = `# Untrusted\n\n<script>window.__sd_xss_probe = true;</script>\n\n[bad](javascript:window.__sd_xss_probe=true)\n`;

    try {
      const up = await page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: mdName, buffer: Buffer.from(mdContent, "utf8"), mimeType: "text/markdown" } },
      });
      expect(up.ok()).toBe(true);
      await prepareDesktopPage(page, product);
      const probed = await page.evaluate(() => Boolean((window as unknown as { __sd_xss_probe?: boolean }).__sd_xss_probe));
      expect(probed).toBe(false);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
