// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P2 multi-format file previews in workspace and Reviewer settings controls.
 * Cases: E2E-PREV-01-01, E2E-PREV-01-02, E2E-PREV-01-03, E2E-REV-01-01, E2E-REV-01-02.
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

test.describe("P2 file previews and reviewer controls", { tag: [...P0_TAGS] }, () => {
  test("E2E-PREV-01-01/02/03 upload CSV, Markdown, and JSON files into session workspace", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P2-Prev-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string; title: string };
    };
    const sessionId = created.firstSession.id;
    const title = `P2-PrevSess-${suffix}`;

    try {
      await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH");
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: sessionId, projectId: created.project.id, title });

      const uploadDone = page.waitForResponse((res) =>
        res.url().includes("/workspace/upload") && res.request().method() === "POST");
      const chooser = page.waitForEvent("filechooser");
      await page.locator('button[aria-label="上传文件"], button[title="上传文件"]').first().click();
      await (await chooser).setFiles([
        { buffer: Buffer.from("col1,col2\n1,2\n"), mimeType: "text/csv", name: "data.csv" },
        { buffer: Buffer.from("# Preview Heading\nHello markdown"), mimeType: "text/markdown", name: "notes.md" },
        { buffer: Buffer.from(JSON.stringify({ ok: true, id: suffix })), mimeType: "application/json", name: "meta.json" },
      ]);
      expect((await uploadDone).status()).toBeLessThan(300);

      await expect(page.locator(".attach-tray .attach-card")).toHaveCount(3, { timeout: 15_000 });

      // Open each file preview from the workspace panel and verify content renders
      const workspaceTab = page.getByRole("tab", { name: "工作区", exact: true });
      if (await workspaceTab.isVisible().catch(() => false)) {
        await workspaceTab.click();
      }
      await page.getByRole("button", { name: "data.csv", exact: true }).first().click();
      await expect(page.getByRole("tabpanel", { name: "data.csv" })).toContainText("col1", { timeout: 15_000 });

      await page.getByRole("button", { name: "notes.md", exact: true }).first().click();
      await expect(page.getByRole("tabpanel", { name: "notes.md" })).toContainText("Preview Heading", { timeout: 15_000 });

      await page.getByRole("button", { name: "meta.json", exact: true }).first().click();
      await expect(page.getByRole("tabpanel", { name: "meta.json" })).toContainText(suffix, { timeout: 15_000 });
    } finally {
      await product.api(`/api/projects/${created.project.id}`, undefined, "DELETE").catch(() => {});
    }
  });

  test("E2E-REV-01-01/02 reviewer automatic review toggle switches and level/run-now controls render in session settings", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.getByRole("button", { name: "新建会话", exact: true }).click();
    await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "会话设置", exact: true }).click();
    const autoReview = page.getByRole("switch", { name: "自动审阅", exact: true });
    await expect(autoReview).toBeVisible({ timeout: 10_000 });
    const initial = await autoReview.getAttribute("aria-checked");
    await autoReview.click();
    await expect(autoReview).toHaveAttribute("aria-checked", initial === "true" ? "false" : "true", { timeout: 10_000 });
    await autoReview.click();
    await expect(autoReview).toHaveAttribute("aria-checked", initial ?? "true", { timeout: 10_000 });

    await expect(page.getByRole("button", { name: /审查档位/ })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("button", { name: /立即审查/ })).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
  });
});
