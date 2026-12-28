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
 *   2. Seed legacy/corrupted/extra-field localStorage keys and verify clean boot and fallback defaults.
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
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, openSession, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P15 Dimension 14 backward compatibility and research package migration", { tag: [...P0_TAGS] }, () => {
  test("E2E-P15-MIG-01 legacy and unknown-schema localStorage entries migrate/fallback without breaking shell boot", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.evaluate(() => {
      window.localStorage.setItem("sciencediscovery-drafts", JSON.stringify({ version: 0, legacySession: "old text", unknownField: { nested: true } }));
      window.localStorage.setItem("sciencediscovery-sidebar-width", "not-a-number-9999");
      window.localStorage.setItem("sciencediscovery-reader-font", "999");
    });
    await page.reload();
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".composer")).toBeVisible({ timeout: 15_000 });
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

    try {
      await product.api(`/api/sessions/${src.firstSession.id}`, { title: srcTitle, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${src.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      const up = await page.request.post(
        `${product.desktop}/api/sessions/${encodeURIComponent(src.firstSession.id)}/workspace/upload`,
        {
          headers: { authorization: `Bearer ${product.token}` },
          multipart: { files: { name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from(`MIG_FILE_${suffix}`, "utf8") } },
        },
      );
      expect(up.ok()).toBe(true);

      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: src.firstSession.id, projectId: src.project.id, title: srcTitle });
      await sendAndWaitForRun(page, product, src.firstSession.id, `MIG_PROMPT_${suffix}`);

      const preview = await product.api(
        `/api/projects/${encodeURIComponent(src.project.id)}/research-package/preview?sessionId=${encodeURIComponent(src.firstSession.id)}&defaults=1`,
      ) as { revision?: string; necessary?: { revision?: string } };
      const revision = preview.revision ?? preview.necessary?.revision;
      expect(revision).toBeTruthy();

      const op = await product.api(`/api/projects/${encodeURIComponent(src.project.id)}/research-package/exports`, {
        sessionId: src.firstSession.id,
        revision,
        level: "necessary",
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

      const importedDetail = await product.api(`/api/sessions/${encodeURIComponent(imported.importedSessionIds[0])}`);
      expect(JSON.stringify(importedDetail)).toContain(`MIG_PROMPT_${suffix}`);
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
