// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P1-C Research package preview API contract (necessary vs complete) and Export History UI tab rendering.
 * Cases: E2E-PKG-01-01, E2E-PKG-01-02.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Verify research-package preview contract and confirm the Export History settings tab renders cleanly.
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
import { P0_TAGS, closeSettings, openSession, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";

test.describe("P1-C research package preview (necessary vs complete)", { tag: [...P0_TAGS] }, () => {
  test("E2E-PKG-01-01/02 preview necessary vs complete research packages on installed client", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P1C-Pkg-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string; title: string };
    };
    const projectId = created.project.id;
    const sessionId = created.firstSession.id;
    const title = `P1C-PkgSess-${suffix}`;

    try {
      await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId, title });

      const preview = await product.api(
        `/api/projects/${encodeURIComponent(projectId)}/research-package/preview?sessionId=${encodeURIComponent(sessionId)}&defaults=1`,
      ) as {
        necessary?: { estimatedBytes: number; omissions: string[] };
        complete?: { estimatedBytes: number; omissions: string[] };
      };
      expect(preview.necessary).toBeTruthy();
      expect(preview.complete).toBeTruthy();
      expect(preview.complete!.estimatedBytes).toBeGreaterThanOrEqual(preview.necessary!.estimatedBytes);

      const history = await openSettingsTab(page, product, "导出记录");
      await expect(history.locator(".export-history-filters")).toBeVisible({ timeout: 10_000 });
      await closeSettings(page, history);
    } finally {
      await product.api(`/api/projects/${projectId}`, undefined, "DELETE").catch(() => {});
    }
  });
});
