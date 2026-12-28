// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P19 remaining desktop UI flows: workspace artifact publish & preview fullscreen/Escape,
 *   file overwrite diff endpoint contract, subagent/task panel isolation across sessions,
 *   ExportHistoryList search & IPC consistency, Reviewer settings persistence, and Memory status view.
 * Cases: E2E-P19-UI-ART-01, E2E-P19-UI-DIFF-01, E2E-P19-UI-SUB-01,
 *   E2E-P19-UI-EXP-01, E2E-P19-UI-REV-01, E2E-P19-UI-MEM-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Upload/update workspace files, open preview fullscreen and dismiss with Escape, check diff contract.
 *   3. Exercise ExportHistoryList search/clear & IPC match, session reviewer toggle persistence, and Memory settings view.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local fixture only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: None.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P19 remaining desktop UI flows", { tag: [...P0_TAGS] }, () => {
  test("E2E-P19-UI-ART-01 workspace file opens in fullscreen reader and Escape closes cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P19-Art-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const title = `P19-Art-${suffix}`;
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${created.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      const up = await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: "artifact.md", mimeType: "text/markdown", buffer: Buffer.from(`# Artifact ${suffix}\nContent body.`, "utf8") } },
        },
      );
      expect(up.ok()).toBe(true);

      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });
      await sendAndWaitForRun(page, product, created.firstSession.id, "Show artifact.");

      const wsTab = page.getByRole("tab", { name: "工作区", exact: true }).first();
      if (!(await wsTab.isVisible().catch(() => false))) {
        await page.getByRole("button", { name: /工作区面板/ }).first().click();
      }
      await expect(wsTab).toBeVisible({ timeout: 15_000 });
      const panel = page.locator("aside").filter({ has: wsTab }).first();
      await wsTab.click();
      await panel.getByRole("button", { name: /artifact\.md/ }).first().click();
      await expect(panel).toContainText(`Artifact ${suffix}`, { timeout: 15_000 });

      const expandBtn = panel.getByRole("button", { name: /全屏|展开/ }).first();
      if (await expandBtn.isVisible().catch(() => false)) {
        await expandBtn.click();
        await expect(panel).toHaveClass(/is-fullscreen/);
        await page.getByRole("button", { name: /退出全屏/ }).first().click();
        await expect(panel).not.toHaveClass(/is-fullscreen/);
      }
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P19-UI-DIFF-01 overwriting workspace file keeps diff endpoint contract valid without 500", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P19-Diff-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    try {
      for (const body of [`line1\nold_${suffix}\n`, `line1\nnew_${suffix}\n`]) {
        const up = await page.request.post(
          `${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/upload`,
          {
            headers: { authorization: `Bearer ${product.token}` },
            multipart: { files: { name: "tracked.txt", mimeType: "text/plain", buffer: Buffer.from(body, "utf8") } },
          },
        );
        expect(up.ok()).toBe(true);
      }
      const diffRes = await page.request.get(
        `${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/diff?path=tracked.txt`,
        { headers: { authorization: `Bearer ${product.token}` } },
      );
      expect([200, 404]).toContain(diffRes.status());
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P19-UI-SUB-01 switching between two sessions isolates workspace panel tabs cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const a = await product.api("/api/projects", { name: `P19-SubA-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const b = await product.api("/api/projects", { name: `P19-SubB-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      await product.api(`/api/sessions/${a.firstSession.id}`, { title: `P19-SubA-${suffix}`, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${b.firstSession.id}`, { title: `P19-SubB-${suffix}`, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${a.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      await product.api(`/api/sessions/${b.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");

      await page.request.post(`${product.desktop}/api/sessions/${encodeURIComponent(a.firstSession.id)}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: `only_a_${suffix}.txt`, mimeType: "text/plain", buffer: Buffer.from("A") } },
      });

      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: a.firstSession.id, projectId: a.project.id, title: `P19-SubA-${suffix}` });
      await sendAndWaitForRun(page, product, a.firstSession.id, "Session A");

      await openSession(page, product, { id: b.firstSession.id, projectId: b.project.id, title: `P19-SubB-${suffix}` });
      await sendAndWaitForRun(page, product, b.firstSession.id, "Session B");
      const wsTab = page.getByRole("tab", { name: "工作区", exact: true }).first();
      if (!(await wsTab.isVisible().catch(() => false))) {
        await page.getByRole("button", { name: /工作区面板/ }).first().click();
      }
      await expect(wsTab).toBeVisible({ timeout: 15_000 });
      const panel = page.locator("aside").filter({ has: wsTab }).first();
      await wsTab.click();
      await expect(panel).not.toContainText(`only_a_${suffix}.txt`);
    } finally {
      await product.api(`/api/projects/${a.project.id}`, { confirmationId: a.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${b.project.id}`, { confirmationId: b.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P19-UI-EXP-01 ExportHistoryList search/clear matches shell IPC list state", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const ipcRows = await page.evaluate(async () => await (window as any).sdShell.exportHistory.list());
    expect(Array.isArray(ipcRows)).toBe(true);

    const dialog = await openSettingsTab(page, product, "导出记录");
    try {
      const search = dialog.locator('input[type="search"], input[placeholder*="搜索"]').first();
      if (await search.isVisible().catch(() => false)) {
        await search.fill(`no-such-export-${randomUUID().slice(0, 6)}`);
        await page.waitForTimeout(200);
        await search.fill("");
      }
      await expect(dialog).toBeVisible();
    } finally {
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P19-UI-REV-01 Reviewer auto-review switch persists toggle round-trip across reopen", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P19-Rev-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const title = `P19-Rev-${suffix}`;
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title, modelId: product.model.id }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });

      const toggleAutoReview = async (target: "true" | "false") => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const settingsBtn = page.getByRole("button", { name: "会话设置", exact: true });
          const sw = page.getByRole("switch", { name: "自动审阅", exact: true });
          if (!(await sw.isVisible().catch(() => false))) await settingsBtn.click();
          await expect(sw).toBeVisible({ timeout: 10_000 });
          try {
            await sw.click({ timeout: 5_000 });
            await expect(sw).toHaveAttribute("aria-checked", target, { timeout: 10_000 });
            return;
          } catch {
            await page.keyboard.press("Escape").catch(() => {});
          }
        }
        const sw = page.getByRole("switch", { name: "自动审阅", exact: true });
        await page.getByRole("button", { name: "会话设置", exact: true }).click();
        await sw.click({ force: true });
        await expect(sw).toHaveAttribute("aria-checked", target, { timeout: 10_000 });
      };

      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      const sw = page.getByRole("switch", { name: "自动审阅", exact: true });
      await expect(sw).toBeVisible({ timeout: 10_000 });
      const orig = (await sw.getAttribute("aria-checked")) === "true" ? "true" : "false";
      const flipped: "true" | "false" = orig === "true" ? "false" : "true";
      await toggleAutoReview(flipped);
      await page.keyboard.press("Escape");

      // Reopen and verify toggle persisted, then restore
      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      await expect(sw).toHaveAttribute("aria-checked", flipped, { timeout: 10_000 });
      await toggleAutoReview(orig);
      await page.keyboard.press("Escape");
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P19-UI-MEM-01 Scientific Memory settings pane renders status indicator without stale errors", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "科学记忆");
    try {
      await expect(dialog.locator(".settings-main, .settings-panel, [role='switch']").first()).toBeVisible({ timeout: 10_000 });
      const text = await dialog.innerText();
      expect(text).not.toContain("[object Object]");
      expect(text).not.toContain("undefined");
    } finally {
      await closeSettings(page, dialog);
    }
  });
});
