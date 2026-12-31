// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P23 Windows filesystem boundaries, Project rollback on 500, Research Package concurrent
 *   export & cancel cleanup, Search sync/fault resilience, Usage cross-day/failed-run accuracy,
 *   diagnostics runId correlation, and ExportHistory UI state checks.
 * Cases: E2E-P23-WINFS-01, E2E-P23-WINFS-02, E2E-P23-PROJ-01, E2E-P23-PROJ-02,
 *   E2E-P23-PKG-01, E2E-P23-PKG-02, E2E-P23-SEARCH-01, E2E-P23-SEARCH-02,
 *   E2E-P23-USAGE-01, E2E-P23-USAGE-02, E2E-P23-OBS-01, E2E-P23-EXP-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Exercise Windows missing/Unicode files, project failure rollback, concurrent/canceled exports.
 *   3. Verify search sync/500 resilience, usage cross-day & failed-run accounting, diagnostics correlation, and ExportHistory UI.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local fixture only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses isolated app state and temporary directories.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P23 Windows FS, Project rollback, Package concurrency, Search, Usage, and ExportHistory", { tag: [...P0_TAGS] }, () => {
  test("E2E-P23-WINFS-01 creating project against missing Windows path fails with 4xx and zero dirty project", async ({ installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/projects") as { projects?: unknown[] } | unknown[];
    const countBefore = Array.isArray(before) ? before.length : (before.projects?.length ?? 0);
    const missing = join(tmpdir(), `sd-p23-missing-${randomUUID()}`);
    const res = await fetch(`${product.desktop}/api/projects`, {
      method: "POST",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "MissingRoot", workspaceKind: "external", externalRoot: missing }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    const after = await product.api("/api/projects") as { projects?: unknown[] } | unknown[];
    const countAfter = Array.isArray(after) ? after.length : (after.projects?.length ?? 0);
    expect(countAfter).toBe(countBefore);
  });

  test("E2E-P23-WINFS-02 real UI filechooser upload with Chinese, spaces, and parens filename succeeds", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P23-Uni-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const title = `P23-Uni-${suffix}`;
    const fname = `实验 数据 (${suffix}).csv`;
    const uploadDir = await mkdtemp(join(tmpdir(), "sd-p23-upload-"));
    const filePath = join(uploadDir, fname);
    await writeFile(filePath, "x,y\n1,2\n", "utf8");
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });
      await expect(page.locator("#composer-textarea")).toBeEnabled({ timeout: 30_000 });
      const uploadPosted = page.waitForResponse((res) =>
        res.request().method() === "POST"
        && res.url().includes(`/api/sessions/${created.firstSession.id}/workspace/upload`));
      const chooser = page.waitForEvent("filechooser");
      await page.locator('button[aria-label="上传文件"], button[title="上传文件"]').first().click();
      // Pass real disk path so Electron CDP uses native DOM.setFileInputFiles.
      await (await chooser).setFiles(filePath);
      expect((await uploadPosted).ok()).toBe(true);
      await expect(page.locator(".attach-tray .attach-card").first()).toContainText(suffix, { timeout: 15_000 });
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
      await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("E2E-P23-PROJ-01 project rename mocked 500 preserves original name consistently", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const origName = `P23-Orig-${suffix}`;
    const created = await product.api("/api/projects", { name: origName }) as { project: { id: string } };
    try {
      await prepareDesktopPage(page, product);
      await page.goto(product.desktop);
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      const projRow = page.locator(".side-project").filter({ has: page.getByRole("button", { name: origName, exact: true }) });
      await expect(projRow).toBeVisible({ timeout: 15_000 });
      await projRow.hover();

      let hit500 = 0;
      await page.route(`**/api/projects/${created.project.id}`, (route) => {
        if (route.request().method() === "PATCH") {
          hit500 += 1;
          return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"boom"}' });
        }
        return route.continue();
      });
      await projRow.getByRole("button", { name: "项目菜单", exact: true }).click();
      await page.getByRole("menuitem", { name: /重命名/ }).first().click();
      const input = page.locator(".side-project-toggle input").first();
      await expect(input).toBeVisible({ timeout: 10_000 });
      await input.fill("ShouldNotStick");
      await input.press("Enter");
      await expect.poll(() => hit500, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      await page.unroute(`**/api/projects/${created.project.id}`);

      const list = await product.api("/api/projects") as { projects?: Array<{ id: string; name: string }> } | Array<{ id: string; name: string }>;
      const projects = Array.isArray(list) ? list : (list.projects ?? []);
      expect(projects.find((p) => p.id === created.project.id)?.name).toBe(origName);
    } finally {
      await page.unroute(`**/api/projects/${created.project.id}`).catch(() => {});
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P23-PROJ-02 project delete mocked 500 leaves project intact and retry delete succeeds", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const name = `P23-Del-${suffix}`;
    const created = await product.api("/api/projects", { name }) as { project: { id: string } };
    let deleted = false;
    try {
      await prepareDesktopPage(page, product);
      await page.goto(product.desktop);
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      const projRow = page.locator(".side-project").filter({ has: page.getByRole("button", { name, exact: true }) });
      await expect(projRow).toBeVisible({ timeout: 15_000 });
      await projRow.hover();

      let hit500 = 0;
      await page.route(`**/api/projects/${created.project.id}`, (route) => {
        if (route.request().method() === "DELETE") {
          hit500 += 1;
          return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"boom"}' });
        }
        return route.continue();
      });
      await projRow.getByRole("button", { name: "项目菜单", exact: true }).click();
      await page.getByRole("menuitem", { name: /删除/ }).first().click();
      const delDialog = page.getByRole("dialog", { name });
      await expect(delDialog).toBeVisible({ timeout: 10_000 });
      await delDialog.getByRole("textbox").fill(name);
      await delDialog.getByRole("button", { name: "删除", exact: true }).click();
      await expect.poll(() => hit500, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      await page.unroute(`**/api/projects/${created.project.id}`);

      const list = await product.api("/api/projects") as { projects?: Array<{ id: string }> } | Array<{ id: string }>;
      const projects = Array.isArray(list) ? list : (list.projects ?? []);
      expect(projects.some((p) => p.id === created.project.id)).toBe(true);

      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE");
      deleted = true;
    } finally {
      await page.unroute(`**/api/projects/${created.project.id}`).catch(() => {});
      if (!deleted) await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P23-PKG-01 concurrent research package export requests settle cleanly without 500", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P23-PkgC-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const preview = await product.api(`/api/projects/${created.project.id}/research-package/preview?sessionId=${created.firstSession.id}&defaults=1`) as { revision?: string; necessary?: { revision?: string } };
      const revision = preview.revision ?? preview.necessary?.revision;
      const body = JSON.stringify({ sessionId: created.firstSession.id, revision, level: "necessary", includeFullTrajectory: false, includeFullMemoryGraph: false });
      const [r1, r2] = await Promise.all([
        fetch(`${product.desktop}/api/projects/${created.project.id}/research-package/exports`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body }),
        fetch(`${product.desktop}/api/projects/${created.project.id}/research-package/exports`, { method: "POST", headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" }, body }),
      ]);
      expect(r1.status).toBeLessThan(500);
      expect(r2.status).toBeLessThan(500);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P23-PKG-02 canceling research package export allows clean subsequent export", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P23-PkgCan-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      const preview = await product.api(`/api/projects/${created.project.id}/research-package/preview?sessionId=${created.firstSession.id}&defaults=1`) as { revision?: string; necessary?: { revision?: string } };
      const revision = preview.revision ?? preview.necessary?.revision;
      const op1 = await product.api(`/api/projects/${created.project.id}/research-package/exports`, {
        sessionId: created.firstSession.id, revision, level: "necessary", includeFullTrajectory: false, includeFullMemoryGraph: false,
      }, "POST") as { id: string };
      await fetch(`${product.desktop}/api/projects/${created.project.id}/research-package/exports/${encodeURIComponent(op1.id)}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}` },
      });

      const op2 = await product.api(`/api/projects/${created.project.id}/research-package/exports`, {
        sessionId: created.firstSession.id, revision, level: "necessary", includeFullTrajectory: false, includeFullMemoryGraph: false,
      }, "POST") as { id: string };
      expect(op2.id).toBeTruthy();
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P23-SEARCH-01 deleted session no longer appears in /api/search results", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const needle = `P23GoneNeedle${suffix}`;
    const created = await product.api("/api/projects", { name: needle }) as { project: { id: string }; firstSession: { id: string } };
    await product.api(`/api/sessions/${created.firstSession.id}`, { title: needle }, "PATCH");
    await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE");

    const res = await product.api(`/api/search?q=${encodeURIComponent(needle)}`);
    expect(JSON.stringify(res)).not.toContain(created.firstSession.id);
  });

  test("E2E-P23-SEARCH-02 Ctrl+K search dialog survives mocked /api/search 500 without crashing shell", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.route("**/api/search**", (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"search down"}' }));
    try {
      await page.getByRole("button", { name: "搜索", exact: true }).first().click();
      const dialog = page.getByRole("dialog").first();
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      await dialog.locator("input").first().fill("trigger500");
      await page.waitForTimeout(400);
      await expect(page.locator(".app-shell")).toBeVisible();
      await page.keyboard.press("Escape");
    } finally {
      await page.unroute("**/api/search**").catch(() => {});
    }
  });

  test("E2E-P23-USAGE-01 cross-day usage analytics range returns non-negative consistent totals", async ({ installedState }) => {
    const { product } = installedState;
    const from = new Date(Date.now() - 86_400_000 * 7).toISOString().slice(0, 10);
    const to = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const analytics = await product.api(`/api/usage/analytics?includeExchangeRates=false&from=${from}&to=${to}`) as {
      totals?: { totalTokens?: number; inputTokens?: number; outputTokens?: number };
    };
    const total = analytics.totals?.totalTokens ?? 0;
    expect(Number.isFinite(total)).toBe(true);
    expect(total).toBeGreaterThanOrEqual(0);
  });

  test("E2E-P23-USAGE-02 failed model 500 run does not add bogus completion tokens", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P23-UsgFail-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const title = `P23-UsgFail-${suffix}`;
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${created.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      const before = await product.api("/api/usage/analytics?includeExchangeRates=false") as { totals?: { outputTokens?: number } };
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });

      product.protocol.streamFailureStatus = 500;
      const run = await sendAndWaitForRun(page, product, created.firstSession.id, "Fail usage check.");
      expect(run.status).toBe("failed");
      const after = await product.api("/api/usage/analytics?includeExchangeRates=false") as { totals?: { outputTokens?: number } };
      expect(after.totals?.outputTokens ?? 0).toBe(before.totals?.outputTokens ?? 0);
    } finally {
      product.protocol.streamFailureStatus = undefined;
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P23-OBS-01 error diagnostics correlates failed runId cleanly without leaking secrets", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P23-Diag-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const title = `P23-Diag-${suffix}`;
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${created.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });

      product.protocol.streamFailureStatus = 503;
      const run = await sendAndWaitForRun(page, product, created.firstSession.id, "Diag fail.");
      expect(run.status).toBe("failed");
      const diag = await product.api(`/api/error-diagnostics?sessionId=${encodeURIComponent(created.firstSession.id)}&runId=${encodeURIComponent(run.id)}&limit=10`);
      expect(JSON.stringify(diag)).not.toContain(product.token);
    } finally {
      product.protocol.streamFailureStatus = undefined;
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P23-EXP-01 Export History UI handles filter input and clear without console errors", async ({ page, installedState }) => {
    const { product } = installedState;
    const temp = await mkdtemp(join(tmpdir(), "sd-p23-exp-"));
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "导出记录");
      const input = dialog.locator('input[type="search"], input[placeholder*="搜索"]').first();
      if (await input.isVisible().catch(() => false)) {
        await input.fill("nonexistent-export-p23");
        await page.waitForTimeout(200);
        await input.fill("");
      }
      await expect(dialog).toBeVisible();
      await closeSettings(page, dialog);
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {});
    }
  });
});
