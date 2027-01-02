// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P15 Dimension 14 data migration and backward compatibility verification across legacy
 *   localStorage schemas, extra/unknown fields on API imports, and full research-package export ->
 *   download -> inspect -> re-import round-trip.
 * Cases: E2E-P15-MIG-01, E2E-P15-MIG-02, E2E-P15-MIG-03.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Seed corrupted and legacy localStorage values and verify migration and rendered defaults.
 *   3. Export a real .sdresearch package from a populated session, inspect its manifest/checksum, and import it into a fresh project verifying intact message/file fidelity.
 *   4. Feed a legacy malformed package with extra unknown fields and verify existing projects remain untouched.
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
import { SIDEBAR_DEFAULT_WIDTH } from "../src/app/panel-width.js";
import { READER_FONT_DEFAULT } from "../src/app/reader-font.js";
import { GUIDE_STORAGE_KEY, READER_FONT_STORAGE_KEY, RIGHT_PANEL_STORAGE_KEY, SIDEBAR_STORAGE_KEY, SIDEBAR_WIDTH_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P15 Dimension 14 backward compatibility and research package migration", { tag: [...P0_TAGS] }, () => {
  test("E2E-P15-MIG-01 malformed sidebar width and migrated legacy reader font render their defaults", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const legacyFontKey = "science-agent-desktop:reader-font";
    const values: Array<[string, string | null]> = [
      [GUIDE_STORAGE_KEY, "1"],
      [RIGHT_PANEL_STORAGE_KEY, "1"],
      [SIDEBAR_STORAGE_KEY, "1"],
      [SIDEBAR_WIDTH_STORAGE_KEY, JSON.stringify("not-a-number")],
      [READER_FONT_STORAGE_KEY, null],
      [legacyFontKey, "999"],
    ];
    const previousValues = await page.evaluate((entries) => {
      const previous = entries.map(([key]) => [key, localStorage.getItem(key)] as const);
      for (const [key, value] of entries) {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
      return previous;
    }, values);
    const title = `P15-MigPrefs-${randomUUID().slice(0, 6)}`;
    let projectId: string | undefined;
    try {
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(".sidebar")).toHaveCSS("width", `${SIDEBAR_DEFAULT_WIDTH}px`);

      const created = await product.api("/api/projects", { name: title }) as {
        project: { id: string }; firstSession: { id: string };
      };
      projectId = created.project.id;
      const sessionId = created.firstSession.id;
      await product.api(`/api/sessions/${sessionId}`, { title }, "PATCH");
      const upload = await page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: { files: { name: "migration.md", mimeType: "text/markdown", buffer: Buffer.from("Reader font migration fixture.") } },
      });
      expect(upload.status()).toBe(201);
      await openSession(page, product, { id: sessionId, projectId, title });
      const panel = page.locator(".workspace-panel");
      await expect(panel).toBeVisible();
      await panel.getByRole("tab", { name: "工作区", exact: true }).click();
      await panel.getByRole("button", { name: /migration\.md/u }).click();
      await expect(panel.locator(".doc-body")).toContainText("Reader font migration fixture.");
      await page.keyboard.press("Control+Shift+KeyF");
      await expect(panel).toHaveClass(/is-fullscreen/u);
      await expect(panel.locator(".doc-body .text p").first()).toHaveCSS("font-size", `${READER_FONT_DEFAULT}px`);
      expect(await page.evaluate((keys) => keys.map((key) => localStorage.getItem(key)),
        [READER_FONT_STORAGE_KEY, legacyFontKey])).toEqual(["999", null]);
    } finally {
      try {
        if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE");
      } finally {
        await page.evaluate((entries) => {
          for (const [key, value] of entries) {
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
          }
        }, previousValues);
        await page.reload();
      }
    }
  });

  test("E2E-P15-MIG-02 full research package export -> download -> inspect -> re-import preserves history and files", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const src = await product.api("/api/projects", { name: `P15-MigSrc-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const dst = await product.api("/api/projects", { name: `P15-MigDst-${suffix}` }) as {
      project: { id: string };
      firstSession: { id: string };
    };
    const srcTitle = `P15-MigSrc-${suffix}`;
    const fixtureName = "fixture.txt";
    const fixtureContent = `MIG_FILE_${suffix}`;

    try {
      await product.api(`/api/sessions/${src.firstSession.id}`, { title: srcTitle, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${src.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      const up = await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(src.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: fixtureName, mimeType: "text/plain", buffer: Buffer.from(fixtureContent, "utf8") } },
        },
      );
      expect(up.ok()).toBe(true);

      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: src.firstSession.id, projectId: src.project.id, title: srcTitle });
      const run = await sendAndWaitForRun(page, product, src.firstSession.id, `MIG_PROMPT_${suffix}`);
      expect(run.status).toBe("completed");

      const preview = await product.api(
        `/api/projects/${encodeURIComponent(src.project.id)}/research-package/preview?sessionId=${encodeURIComponent(src.firstSession.id)}&defaults=1`,
      ) as { revision?: string; complete?: { revision?: string } };
      const revision = preview.revision ?? preview.complete?.revision;
      expect(revision).toBeTruthy();

      const op = await product.api(`/api/projects/${encodeURIComponent(src.project.id)}/research-package/exports`, {
        sessionId: src.firstSession.id,
        revision,
        level: "complete",
        filePaths: [fixtureName],
        includeFullTrajectory: false,
        includeFullMemoryGraph: false,
      }, "POST") as { id: string };

      let status = "queued";
      await expect.poll(async () => {
        const read = await product.api(`/api/projects/${encodeURIComponent(src.project.id)}/research-package/exports/${encodeURIComponent(op.id)}`) as { status: string };
        status = read.status;
        return status;
      }, { timeout: 60_000 }).toBe("completed");

      const dlRes = await page.request.get(
        `${product.desktop}/api/projects/${encodeURIComponent(src.project.id)}/research-package/exports/${encodeURIComponent(op.id)}/download`,
        { headers: { authorization: `Bearer ${product.token}` } },
      );
      expect(dlRes.ok()).toBe(true);
      const archiveBytes = await dlRes.body();
      expect(archiveBytes.byteLength).toBeGreaterThan(100);

      const inspectRes = await page.request.post(
        `${product.desktop}/api/projects/${encodeURIComponent(dst.project.id)}/research-package/inspect`,
        {
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/octet-stream" },
          data: archiveBytes,
        },
      );
      expect(inspectRes.ok()).toBe(true);
      const inspectJson = await inspectRes.json() as { packageChecksum?: string };

      const query = inspectJson.packageChecksum ? `?inspectionChecksum=${encodeURIComponent(inspectJson.packageChecksum)}` : "";
      const importRes = await page.request.post(
        `${product.desktop}/api/projects/${encodeURIComponent(dst.project.id)}/research-package/import${query}`,
        {
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/octet-stream" },
          data: archiveBytes,
        },
      );
      expect(importRes.ok()).toBe(true);
      const imported = await importRes.json() as { importedSessionIds: string[] };
      expect(imported.importedSessionIds.length).toBeGreaterThanOrEqual(1);

      const importedPath = `/api/sessions/${encodeURIComponent(imported.importedSessionIds[0]!)}`;
      const importedDetail = await product.api(importedPath) as { messages: Array<{ role: string; content: string }> };
      expect(importedDetail.messages).toContainEqual(expect.objectContaining({ role: "user", content: `MIG_PROMPT_${suffix}` }));
      const file = await page.request.get(`${product.desktop}${importedPath}/file?${new URLSearchParams({ path: fixtureName })}`, {
        headers: { authorization: `Bearer ${product.token}` },
      });
      expect(file.status()).toBe(200);
      expect(await file.body()).toEqual(Buffer.from(fixtureContent, "utf8"));
    } finally {
      await product.api(`/api/projects/${src.project.id}`, { confirmationId: src.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${dst.project.id}`, { confirmationId: dst.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P15-MIG-03 importing incompatible legacy package payload fails cleanly leaving existing projects intact", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const created = await product.api("/api/projects", { name: `P15-MigBad-${suffix}` }) as { project: { id: string } };
    try {
      const before = await product.api("/api/projects") as { projects?: unknown[] };
      const countBefore = (before.projects ?? before as unknown[]).length;

      const badRes = await page.request.post(
        `${product.desktop}/api/projects/${encodeURIComponent(created.project.id)}/research-package/import`,
        {
          headers: { authorization: `Bearer ${product.token}`, "content-type": "application/octet-stream" },
          data: Buffer.from(JSON.stringify({ schemaVersion: 9999, legacyJunk: true }), "utf8"),
        },
      );
      expect(badRes.status()).toBeGreaterThanOrEqual(400);
      expect(badRes.status()).toBeLessThan(500);

      const after = await product.api("/api/projects") as { projects?: unknown[] };
      const countAfter = (after.projects ?? after as unknown[]).length;
      expect(countAfter).toBe(countBefore);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });
});
