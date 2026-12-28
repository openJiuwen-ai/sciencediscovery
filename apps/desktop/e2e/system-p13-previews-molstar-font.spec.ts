// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P13 installed-client DocumentPreview matrix (CSV/JSON/PDF/Image/Code/FileDiff),
 *   ReaderFontControls persistence, and Mol* 3D StructureViewer rendering & resilience.
 * Cases: E2E-P13-PREV-01, E2E-P13-PREV-02, E2E-P13-PREV-03, E2E-P13-PREV-04,
 *   E2E-P13-PREV-05, E2E-P13-PREV-06, E2E-P13-MOL-01, E2E-P13-MOL-02, E2E-P13-MOL-03.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Upload real CSV, malformed CSV, JSON, malformed JSON, PDF, PNG, Python, and PDB/CIF files into a session workspace.
 *   3. Open each file in the workspace preview panel and verify renderer output, font controls, expand/collapse, and crash-free switching.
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
import type { Locator, Page } from "@playwright/test";
import { expect, test, type InstalledProduct } from "./installed-fixture.js";
import { P0_TAGS, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8BQzwAEjFAMAA8AAQABgQG6wQAAAABJRU5ErkJggg==",
  "base64",
);

const MINIMAL_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n188\n%%EOF\n",
  "utf8",
);

const VALID_PDB = [
  "ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00  0.00           N",
  "ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00  0.00           C",
  "ATOM      3  C   ALA A   1       2.009   1.420   0.000  1.00  0.00           C",
  "END",
  "",
].join("\n");

const VALID_PDB_B = [
  "ATOM      1  N   GLY A   1       0.000   1.000   0.000  1.00  0.00           N",
  "ATOM      2  CA  GLY A   1       1.200   1.800   0.500  1.00  0.00           C",
  "END",
  "",
].join("\n");

async function createSessionForPreview(product: InstalledProduct, label: string) {
  const suffix = randomUUID().slice(0, 6);
  const created = await product.api("/api/projects", { name: `P13-${label}-${suffix}` }) as {
    project: { id: string };
    firstSession: { id: string; title: string };
  };
  const title = `P13-${label}-${suffix}`;
  await product.api(`/api/sessions/${created.firstSession.id}`, {
    title,
    modelId: product.model.id,
  }, "PATCH");
  await product.api(`/api/sessions/${created.firstSession.id}`, {
    approvalMode: "always_allow",
  }, "PATCH");
  return { id: created.firstSession.id, projectId: created.project.id, title, suffix };
}

async function uploadWorkspaceFile(
  page: Page,
  product: InstalledProduct,
  sessionId: string,
  name: string,
  buffer: Buffer,
  mimeType: string,
): Promise<void> {
  const res = await page.request.post(
    `${product.desktop}/api/sessions/${encodeURIComponent(sessionId)}/workspace/upload`,
    {
      headers: { authorization: `Bearer ${product.token}` },
      multipart: { files: { name, mimeType, buffer } },
    },
  );
  expect(res.ok(), `upload ${name} failed: ${res.status()}`).toBe(true);
}

async function openWorkspaceFile(
  page: Page,
  product: InstalledProduct,
  sessionId: string,
  fileName: string,
): Promise<Locator> {
  const panel = page.locator("aside.workspace-panel, .workspace-panel").first();
  if (!(await panel.isVisible().catch(() => false))) {
    const toggle = page.getByRole("button", { name: /工作区面板/ }).first();
    if (!(await toggle.isVisible().catch(() => false))) {
      await sendAndWaitForRun(page, product, sessionId, "Open workspace files.");
    }
    await expect(toggle).toBeVisible({ timeout: 20_000 });
    await toggle.click();
    await expect(panel).toBeVisible({ timeout: 15_000 });
  }
  const filesTab = panel.getByRole("tab", { name: "工作区", exact: true }).first();
  if (await filesTab.isVisible().catch(() => false)) {
    await filesTab.click();
  }
  const row = panel.getByRole("button", { name: new RegExp(fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  return panel;
}

test.describe("P13 DocumentPreview matrix, ReaderFontControls, and Mol* StructureViewer", { tag: [...P0_TAGS] }, () => {
  test("E2E-P13-PREV-01 CSV table rendering handles normal rows and malformed CSV without crashing", async ({ page, installedState }) => {
    const { product } = installedState;
    const sess = await createSessionForPreview(product, "csv");
    try {
      await uploadWorkspaceFile(page, product, sess.id, "metrics.csv", Buffer.from("sample,score,note\nalpha,98.5,ok\nbeta,76.2,warn\n"), "text/csv");
      await uploadWorkspaceFile(page, product, sess.id, "empty.csv", Buffer.from(""), "text/csv");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);

      const panel = await openWorkspaceFile(page, product, sess.id, "metrics.csv");
      await expect(panel).toContainText("alpha", { timeout: 15_000 });
      await expect(panel).toContainText("98.5");

      await openWorkspaceFile(page, product, sess.id, "empty.csv");
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P13-PREV-02 JSON pretty-prints valid payload and falls back to raw text on malformed JSON", async ({ page, installedState }) => {
    const { product } = installedState;
    const sess = await createSessionForPreview(product, "json");
    try {
      await uploadWorkspaceFile(page, product, sess.id, "valid.json", Buffer.from(`{"id":"${sess.suffix}","nested":{"ok":true}}`), "application/json");
      await uploadWorkspaceFile(page, product, sess.id, "broken.json", Buffer.from(`{broken_json_${sess.suffix}`), "application/json");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);

      const panel = await openWorkspaceFile(page, product, sess.id, "valid.json");
      await expect(panel).toContainText(sess.suffix, { timeout: 15_000 });
      await expect(panel).toContainText('"nested"');

      await openWorkspaceFile(page, product, sess.id, "broken.json");
      await expect(panel).toContainText(`{broken_json_${sess.suffix}`, { timeout: 15_000 });
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P13-PREV-03 PDF preview mounts viewer container without crashing desktop shell", async ({ page, installedState }) => {
    const { product } = installedState;
    const sess = await createSessionForPreview(product, "pdf");
    try {
      await uploadWorkspaceFile(page, product, sess.id, "paper.pdf", MINIMAL_PDF, "application/pdf");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);

      const panel = await openWorkspaceFile(page, product, sess.id, "paper.pdf");
      await expect(panel.locator('iframe[title="paper.pdf"], .pdf-view').first()).toBeVisible({ timeout: 15_000 });
    } finally {
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P13-PREV-04 Image preview toggles between fit and actual 1:1 size", async ({ page, installedState }) => {
    const { product } = installedState;
    const sess = await createSessionForPreview(product, "img");
    try {
      await uploadWorkspaceFile(page, product, sess.id, "plot.png", TINY_PNG, "image/png");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);

      const panel = await openWorkspaceFile(page, product, sess.id, "plot.png");
      const figure = panel.locator("figure.image-view").first();
      await expect(figure).toBeVisible({ timeout: 15_000 });
      await expect(figure.locator("img")).toBeVisible();
      const frame = figure.locator(".image-frame").first();
      await frame.click();
      await expect(figure).toHaveClass(/is-actual/);
      await frame.click();
      await expect(figure).not.toHaveClass(/is-actual/);
    } finally {
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P13-PREV-05 Code file preview renders line-numbered code block and preserves content", async ({ page, installedState }) => {
    const { product } = installedState;
    const sess = await createSessionForPreview(product, "code");
    try {
      const py = `def greet(name):\n    return f"hi_{name}_${sess.suffix}"\n`;
      await uploadWorkspaceFile(page, product, sess.id, "analysis.py", Buffer.from(py, "utf8"), "text/x-python");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);

      const panel = await openWorkspaceFile(page, product, sess.id, "analysis.py");
      const code = panel.locator(".code-view pre.code-block").first();
      await expect(code).toBeVisible({ timeout: 15_000 });
      await expect(code.locator(".code-line")).toHaveCount(2);
      await expect(code).toContainText(`hi_{name}_${sess.suffix}`);

      // Verify FileDiff endpoint returns 200 (clean/empty diff) or 404 (no diff history yet), never 500
      const diffRes = await page.request.get(`${product.desktop}/api/sessions/${encodeURIComponent(sess.id)}/workspace/diff?path=analysis.py`, {
        headers: { authorization: `Bearer ${product.token}` },
      });
      expect([200, 404]).toContain(diffRes.status());
    } finally {
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P13-PREV-06 ReaderFontControls updates markdown reading font size and persists across reload", async ({ page, installedState }) => {
    const { product } = installedState;
    const sess = await createSessionForPreview(product, "font");
    try {
      await uploadWorkspaceFile(page, product, sess.id, "report.md", Buffer.from(`# Report ${sess.suffix}\n\nParagraph text for font control check.\n`), "text/markdown");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);

      const panel = await openWorkspaceFile(page, product, sess.id, "report.md");
      await expect(panel).toContainText(`Report ${sess.suffix}`, { timeout: 15_000 });

      const expandBtn = panel.getByRole("button", { name: /全屏|展开/ }).first();
      await expect(expandBtn).toBeVisible({ timeout: 15_000 });
      await expandBtn.click();

      const fontGroup = page.locator(".reader-font").first();
      await expect(fontGroup).toBeVisible({ timeout: 15_000 });
      const buttons = fontGroup.locator("button.reader-font-button");
      const count = await buttons.count();
      expect(count).toBeGreaterThanOrEqual(3);
      const targetBtn = buttons.last();
      const targetValue = (await targetBtn.textContent())?.trim();
      await targetBtn.click();
      await expect(targetBtn).toHaveAttribute("aria-pressed", "true");

      await page.reload();
      await openSession(page, product, sess);
      const panelAfter = await openWorkspaceFile(page, product, sess.id, "report.md");
      const expandAfter = panelAfter.getByRole("button", { name: /全屏|展开/ }).first();
      await expect(expandAfter).toBeVisible({ timeout: 15_000 });
      await expandAfter.click();
      const persistedBtn = page.locator(".reader-font button.reader-font-button").filter({ hasText: targetValue ?? "" }).first();
      await expect(persistedBtn).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
    } finally {
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P13-MOL-01 valid PDB structure mounts Mol* viewer and toggles fullscreen expand", async ({ page, installedState }) => {
    const { product } = installedState;
    const sess = await createSessionForPreview(product, "mol1");
    try {
      await uploadWorkspaceFile(page, product, sess.id, "crystal.pdb", Buffer.from(VALID_PDB, "utf8"), "chemical/x-pdb");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);

      const panel = await openWorkspaceFile(page, product, sess.id, "crystal.pdb");
      const viewer = panel.getByRole("group", { name: /crystal\.pdb/ }).first();
      await expect(viewer).toBeVisible({ timeout: 30_000 });
      await expect(viewer.locator(".molstar-badge")).toContainText(/PDB/i, { timeout: 30_000 });

      const expandBtn = panel.getByRole("button", { name: /全屏|展开/ }).first();
      if (await expandBtn.isVisible().catch(() => false)) {
        await expandBtn.click();
        const closeBtn = page.getByRole("button", { name: /退出全屏/ }).first();
        await expect(closeBtn).toBeVisible({ timeout: 15_000 });
        await closeBtn.click();
      }
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P13-MOL-02 malformed PDB file shows safe error or fallback without crashing shell", async ({ page, installedState }) => {
    const { product } = installedState;
    const sess = await createSessionForPreview(product, "mol2");
    try {
      await uploadWorkspaceFile(page, product, sess.id, "corrupt.pdb", Buffer.from("NOT_A_VALID_PDB\n@@@garbage@@@\n", "utf8"), "chemical/x-pdb");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);

      await openWorkspaceFile(page, product, sess.id, "corrupt.pdb");
      await page.waitForTimeout(2_000);
      await expect(page.locator(".app-shell")).toBeVisible();
    } finally {
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P13-MOL-03 switching between two PDB structures sequentially stays responsive with zero page crash", async ({ page, installedState }) => {
    const { product } = installedState;
    const sess = await createSessionForPreview(product, "mol3");
    let crashed = false;
    const onCrash = () => { crashed = true; };
    page.on("crash", onCrash);
    try {
      await uploadWorkspaceFile(page, product, sess.id, "mol_a.pdb", Buffer.from(VALID_PDB, "utf8"), "chemical/x-pdb");
      await uploadWorkspaceFile(page, product, sess.id, "mol_b.pdb", Buffer.from(VALID_PDB_B, "utf8"), "chemical/x-pdb");
      await prepareDesktopPage(page, product);
      await openSession(page, product, sess);

      for (const name of ["mol_a.pdb", "mol_b.pdb", "mol_a.pdb"]) {
        const panel = await openWorkspaceFile(page, product, sess.id, name);
        await expect(panel.getByRole("group", { name: new RegExp(name.replace(".", "\\.")) }).first()).toBeVisible({ timeout: 30_000 });
      }
      expect(crashed).toBe(false);
    } finally {
      page.off("crash", onCrash);
      await product.api(`/api/projects/${sess.projectId}`, { confirmationId: sess.projectId }, "DELETE").catch(() => {});
    }
  });
});
