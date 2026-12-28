// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Executable P2 API-level contract & UI resilience checks for Evolve runs/retry/sidecar-gate/events and
 *   Research Package preview/cancel-retry/malformed-inspect contracts.
 * Cases: E2E-EVOLVE-02-01, E2E-EVOLVE-02-02, E2E-EVOLVE-03-01, E2E-EVOLVE-04-01, E2E-PKG-02-01, E2E-PKG-03-01, E2E-PKG-03-02.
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
import { P0_TAGS, openSession, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P2 Evolve lifecycle and Research Package continuation/fallback", { tag: [...P0_TAGS] }, () => {
  test("E2E-EVOLVE-02-01 evolve runs list API returns clean empty array for new session", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P2-EvoStop-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    try {
      const result = await product.api(`/api/evolve/runs?sessionId=${encodeURIComponent(created.firstSession.id)}`) as unknown[] | { runs: unknown[] };
      const runs = Array.isArray(result) ? result : result.runs;
      expect(Array.isArray(runs)).toBe(true);
      expect(runs).toHaveLength(0);
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(created.project.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-EVOLVE-02-02 retrying a nonexistent evolve run returns 404 JSON error", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const res = await fetch(`${product.desktop}/api/evolve/runs/missing-${suffix}/retry`, {
      method: "POST",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(404);
    const body = await res.json() as { error?: string };
    expect(body.error).toBeTruthy();
  });

  test("E2E-EVOLVE-03-01 evolve dialog handles simulated sidecar 503 unavailability cleanly without crashing UI", async ({ page, installedState }) => {
    const { product } = installedState;
    await page.route("**/api/evolve/**", (route) => route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "Simulated evolve sidecar unavailable" }),
    }));
    try {
      await prepareDesktopPage(page, product);
      await page.getByRole("button", { name: "新建会话", exact: true }).click();
      await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      const evolveBtn = page.getByRole("button", { name: /程序演进实验/ }).first();
      await expect(evolveBtn).toBeVisible({ timeout: 10_000 });
      await evolveBtn.click();

      const dialog = page.getByRole("dialog").filter({ hasText: /程序演进|演进实验|Evolve/ }).last();
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0, { timeout: 10_000 });
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await page.unroute("**/api/evolve/**").catch(() => {});
    }
  });

  test("E2E-EVOLVE-04-01 evolve event stream endpoint rejects unknown runId cleanly with error JSON", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const res = await fetch(`${product.desktop}/api/evolve/runs/nonexistent-${suffix}/events?after=0`, {
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect([400, 404]).toContain(res.status);
    const body = await res.json() as { error?: string };
    expect(body.error).toBeTruthy();
  });

  test("E2E-PKG-02-01 research package preview returns structured necessary and complete descriptors", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P2-PkgCont-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const projectId = created.project.id;
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, { title: `P2-PkgCont-${suffix}` }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId, title: `P2-PkgCont-${suffix}` });

      const preview = await product.api(
        `/api/projects/${encodeURIComponent(projectId)}/research-package/preview?sessionId=${encodeURIComponent(sessionId)}&defaults=1`,
      ) as {
        necessary?: { estimatedBytes: number; omissions: string[] };
        complete?: { estimatedBytes: number; omissions: string[] };
      };
      expect(typeof preview.necessary?.estimatedBytes).toBe("number");
      expect(typeof preview.complete?.estimatedBytes).toBe("number");
      expect(preview.complete!.estimatedBytes).toBeGreaterThanOrEqual(preview.necessary!.estimatedBytes);
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-PKG-03-01 canceling 导出会话 dialog leaves session intact and retry opens cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const title = `P2-PkgCancel-${suffix}`;
    const created = await product.api("/api/projects", { name: title }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const projectId = created.project.id;
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, { title }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId, title });

      // Open the real 导出 › 导出会话 dialog via session menu, cancel, then reopen to verify retry works
      const openExportDialog = async () => {
        const sessRow = page.locator("div").filter({ has: page.getByRole("button", { name: new RegExp(title) }) }).filter({ has: page.getByRole("button", { name: "会话菜单" }) }).last();
        await sessRow.hover();
        await sessRow.getByRole("button", { name: "会话菜单" }).first().click({ force: true });
        await page.getByRole("menuitem", { name: "导出", exact: true }).hover();
        await page.getByRole("menuitem", { name: "导出会话", exact: true }).click();
        const dlg = page.getByRole("dialog").filter({ hasText: /导出|科研证据包/ }).last();
        await expect(dlg).toBeVisible({ timeout: 15_000 });
        return dlg;
      };

      const dlg1 = await openExportDialog();
      await dlg1.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dlg1).toHaveCount(0, { timeout: 10_000 });
      await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", sessionId);

      const dlg2 = await openExportDialog();
      await dlg2.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dlg2).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-PKG-03-02 inspecting malformed raw archive bytes via project inspect route fails safely", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P2-PkgBad-${suffix}` }) as {
      project: { id: string };
    };
    try {
      const res = await fetch(`${product.desktop}/api/projects/${encodeURIComponent(created.project.id)}/research-package/inspect`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${product.token}`,
          "content-type": "application/octet-stream",
        },
        body: Buffer.from("not-a-valid-sdresearch-gzip"),
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).not.toBe(404);
      const body = await res.json() as { error?: string };
      expect(body.error).toBeTruthy();

      // Client health remains intact after rejected package inspect
      const projects = await product.api("/api/projects") as unknown[];
      expect(Array.isArray(projects)).toBe(true);
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(created.project.id)}`, undefined, "DELETE").catch(() => {});
    }
  });
});
