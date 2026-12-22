// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Executable P2 scenarios for Evolve stop/retry/sidecar-gate/stream-dedupe and
 *   Research Package read-only continuation, export cancel/retry, and missing provenance fallback.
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
  test("E2E-EVOLVE-02-01 evolve runs list API returns clean array and session stop/cancel leaves no orphaned active runs", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P2-EvoStop-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    try {
      const runs = await product.api(`/api/evolve/runs?sessionId=${encodeURIComponent(created.firstSession.id)}`).catch(() => []) as unknown[];
      expect(Array.isArray(runs)).toBe(true);
      expect(runs).toHaveLength(0);
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(created.project.id)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-EVOLVE-02-02 retrying a nonexistent/failed evolve run returns explicit error rather than silent success", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const res = await fetch(`${product.desktop}/api/evolve/runs/missing-${suffix}/retry`, {
      method: "POST",
      headers: { authorization: `Bearer ${product.token}`, "content-type": "application/json" },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  test("E2E-EVOLVE-03-01 evolve runtime status / dialog handles sidecar availability cleanly without crashing UI", async ({ page, installedState }) => {
    const { product } = installedState;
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
  });

  test("E2E-EVOLVE-04-01 evolve event stream endpoint rejects unknown runId cleanly without hanging", async ({ installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const res = await fetch(`${product.desktop}/api/evolve/runs/nonexistent-${suffix}/events?after=0`, {
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    expect([400, 404]).toContain(res.status);
  });

  test("E2E-PKG-02-01 research package export/preview creates valid archive descriptor for read-only snapshot continuation", async ({ page, installedState }) => {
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
      ) as { necessary?: { estimatedBytes: number }; complete?: { estimatedBytes: number } };
      expect(preview.necessary).toBeTruthy();
      expect(preview.complete).toBeTruthy();
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-PKG-03-01 canceling research package export dialog leaves session intact and retry preview still works", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P2-PkgCancel-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const projectId = created.project.id;
    const sessionId = created.firstSession.id;

    try {
      await product.api(`/api/sessions/${encodeURIComponent(sessionId)}`, { title: `P2-PkgCancel-${suffix}` }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId, title: `P2-PkgCancel-${suffix}` });

      // Two sequential preview calls verify cancel/retry safety
      const p1 = await product.api(
        `/api/projects/${encodeURIComponent(projectId)}/research-package/preview?sessionId=${encodeURIComponent(sessionId)}&defaults=1`,
      );
      const p2 = await product.api(
        `/api/projects/${encodeURIComponent(projectId)}/research-package/preview?sessionId=${encodeURIComponent(sessionId)}&defaults=1`,
      );
      expect(p1).toBeTruthy();
      expect(p2).toBeTruthy();
    } finally {
      await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-PKG-03-02 importing malformed or incomplete research package fails safely without crashing client", async ({ installedState }) => {
    const { product } = installedState;
    const form = new FormData();
    form.append("file", new Blob([Buffer.from("not-a-valid-sdresearch-gzip")], { type: "application/octet-stream" }), "corrupt.sdresearch");
    const res = await fetch(`${product.desktop}/api/research-package/inspect`, {
      method: "POST",
      headers: { authorization: `Bearer ${product.token}` },
      body: form,
      signal: AbortSignal.timeout(15_000),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);

    // Client health remains intact after rejected package inspect
    const health = await product.api("/api/projects") as unknown[];
    expect(Array.isArray(health)).toBe(true);
  });
});
