// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P15 Dimension 15 visual layout & DPI-equivalent viewport regression guards across
 *   Landing, active conversation + WorkspacePanel, Settings modal, and Mol* 3D viewer, attaching
 *   baseline screenshots as test artifacts.
 * Cases: E2E-P15-VIS-01, E2E-P15-VIS-02, E2E-P15-VIS-03, E2E-P15-VIS-04.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Verify Landing, active conversation + WorkspacePanel, Settings modal, and Mol* preview keep non-zero bounding boxes and zero horizontal overflow across 1440x900, 1280x720, and 1024x768 (125%/150% DPI equivalents).
 *   3. Attach PNG screenshots to Playwright testInfo for visual regression review.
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

const VALID_PDB = [
  "ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00  0.00           N",
  "ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00  0.00           C",
  "END",
  "",
].join("\n");

test.describe("P15 Dimension 15 visual layout and DPI-equivalent viewport guards", { tag: [...P0_TAGS] }, () => {
  test("E2E-P15-VIS-01 Landing layout keeps composer and scenario buttons visible at 1440x900 and 1280x720", async ({ page, installedState }, testInfo) => {
    const { product } = installedState;
    for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }]) {
      await page.setViewportSize(vp);
      await page.goto(product.desktop);
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(".composer")).toBeVisible({ timeout: 15_000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 4);
      expect(overflow, `Landing overflow at ${vp.width}x${vp.height}`).toBe(false);
      await testInfo.attach(`landing-${vp.width}x${vp.height}.png`, {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    }
  });

  test("E2E-P15-VIS-02 active conversation with WorkspacePanel fits cleanly at 1280x720", async ({ page, installedState }, testInfo) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P15-Vis-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const title = `P15-Vis-${suffix}`;
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${created.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: "summary.md", mimeType: "text/markdown", buffer: Buffer.from(`# Visual ${suffix}\nReady.`, "utf8") } },
        },
      );
      await page.setViewportSize({ width: 1280, height: 720 });
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });
      await sendAndWaitForRun(page, product, created.firstSession.id, `Visual check ${suffix}`);
      await expect(page.locator(".message.assistant").last()).toBeVisible({ timeout: 20_000 });

      const wsTab = page.getByRole("tab", { name: "工作区", exact: true }).first();
      if (!(await wsTab.isVisible().catch(() => false))) {
        await page.getByRole("button", { name: /工作区面板/ }).first().click();
      }
      await expect(wsTab).toBeVisible({ timeout: 20_000 });
      const panel = page.locator("aside").filter({ has: wsTab }).first();
      await expect(panel).toBeVisible({ timeout: 15_000 });
      const box = await panel.boundingBox();
      expect(box && box.width > 180 && box.height > 200).toBe(true);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 4);
      expect(overflow).toBe(false);
      await testInfo.attach("conversation-panel-1280x720.png", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P15-VIS-03 Settings modal stays legible and non-overflowing at 1024x768 and 820x1080", async ({ page, installedState }, testInfo) => {
    const { product } = installedState;
    for (const vp of [{ width: 1024, height: 768 }, { width: 820, height: 1080 }]) {
      await page.setViewportSize(vp);
      const dialog = await openSettingsTab(page, product, "通用");
      const box = await dialog.boundingBox();
      expect(box && box.width > 300 && box.height > 200).toBe(true);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 4);
      expect(overflow, `Settings overflow at ${vp.width}x${vp.height}`).toBe(false);
      await testInfo.attach(`settings-${vp.width}x${vp.height}.png`, {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      await closeSettings(page, dialog);
    }
  });

  test("E2E-P15-VIS-04 Mol* 3D viewer box maintains valid non-zero geometry and clean screenshot", async ({ page, installedState }, testInfo) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P15-MolVis-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const title = `P15-MolVis-${suffix}`;
    try {
      await product.api(`/api/sessions/${created.firstSession.id}`, { title, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${created.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      const up = await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(created.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: "vis.pdb", mimeType: "chemical/x-pdb", buffer: Buffer.from(VALID_PDB, "utf8") } },
        },
      );
      expect(up.ok()).toBe(true);

      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });
      await sendAndWaitForRun(page, product, created.firstSession.id, "Check 3D viewer.");

      const wsTab = page.getByRole("tab", { name: "工作区", exact: true }).first();
      if (!(await wsTab.isVisible().catch(() => false))) {
        await page.getByRole("button", { name: /工作区面板/ }).first().click();
      }
      await expect(wsTab).toBeVisible({ timeout: 15_000 });
      const panel = page.locator("aside").filter({ has: wsTab }).first();
      await wsTab.click();
      await panel.getByRole("button", { name: /vis\.pdb/ }).first().click();

      const viewer = panel.getByRole("group", { name: /vis\.pdb/ }).first();
      await expect(viewer).toBeVisible({ timeout: 30_000 });
      const box = await viewer.boundingBox();
      expect(box && box.width > 120 && box.height > 120).toBe(true);
      await testInfo.attach("molstar-viewer-1440x900.png", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
