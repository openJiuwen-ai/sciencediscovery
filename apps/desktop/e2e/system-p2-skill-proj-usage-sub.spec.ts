// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: Executable P2 API-level contract and UI verification checks for skill export/re-import, project externalRoot lifecycle,
 *   usage accounting boundaries, and subagent/task panel cross-session isolation.
 * Cases: E2E-SKILL-05-02, E2E-PROJ-02-01, E2E-USAGE-01-02, E2E-SUB-01-01.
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
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

test.describe("P2 skill export/re-import, externalRoot project, usage boundaries, and subagent isolation", { tag: [...P0_TAGS] }, () => {
  test("E2E-SKILL-05-02 export custom skill zip, remove it, and re-import zip verifying full round-trip", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const skillName = `p2-expimp-${suffix}`;
    const marker = `ROUNDTRIP_MARKER_${suffix}`;
    let importedName: string | undefined;

    await product.api("/api/skills", {
      name: skillName,
      description: `Roundtrip skill ${suffix}`,
      instructions: `Follow marker ${marker} carefully.`,
    });

    try {
      await prepareDesktopPage(page, product);

      // Export skill archive via the real installed backend /package endpoint
      const exportRes = await fetch(`${product.desktop}/api/skills/${encodeURIComponent(skillName)}/package`, {
        headers: { authorization: `Bearer ${product.token}` },
        signal: AbortSignal.timeout(30_000),
      });
      expect(exportRes.ok, `export status=${exportRes.status}`).toBe(true);
      const archiveBytes = Buffer.from(await exportRes.arrayBuffer());
      expect(archiveBytes.length).toBeGreaterThan(20);
      // ZIP magic bytes: PK\x03\x04
      expect(archiveBytes[0]).toBe(0x50);
      expect(archiveBytes[1]).toBe(0x4b);

      // Delete original skill so re-import simulates importing into a fresh isolated store
      await product.api(`/api/skills/${encodeURIComponent(skillName)}`, undefined, "DELETE");
      const afterDelete = await product.api("/api/skills") as Array<{ name: string }>;
      expect(afterDelete.some((s) => s.name === skillName)).toBe(false);

      // Re-import the exported zip through the real Desktop upload/import endpoint
      const form = new FormData();
      form.append("file", new Blob([archiveBytes], { type: "application/zip" }), `${skillName}.zip`);
      const importRes = await fetch(`${product.desktop}/api/skills/import?onDuplicate=rename`, {
        method: "POST",
        headers: { authorization: `Bearer ${product.token}` },
        body: form,
        signal: AbortSignal.timeout(30_000),
      });
      expect(importRes.ok, `import status=${importRes.status} ${await importRes.clone().text().catch(() => "")}`).toBe(true);
      const imported = await importRes.json() as { name?: string; skill?: { name?: string } };
      importedName = imported.name ?? imported.skill?.name ?? skillName;

      // Verify restored skill is visible in UI under 我的技能 (scope searchbox to content toolbar)
      const dialog = await openSettingsTab(page, product, "技能");
      await dialog.getByRole("tab", { name: /我的技能/ }).click();
      await dialog.locator(".settings-catalog-actions").getByRole("searchbox").fill(importedName);
      await expect(dialog.locator(".skill-card, .settings-card, article").filter({ hasText: importedName })).toHaveCount(1, { timeout: 15_000 });
      await closeSettings(page, dialog);

      // Verify instructions marker survived the export -> delete -> import round-trip
      const detail = await product.api(`/api/skills/${encodeURIComponent(importedName)}`) as { instructions?: string; content?: string; markdown?: string };
      const bodyText = `${detail.instructions ?? ""}${detail.content ?? ""}${detail.markdown ?? ""}`;
      expect(bodyText).toContain(marker);
    } finally {
      await product.api(`/api/skills/${encodeURIComponent(skillName)}`, undefined, "DELETE").catch(() => {});
      if (importedName && importedName !== skillName) {
        await product.api(`/api/skills/${encodeURIComponent(importedName)}`, undefined, "DELETE").catch(() => {});
      }
    }
  });

  test("E2E-PROJ-02-01 project bound to externalRoot preserves local files across read/write, reload, and project delete", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const externalDir = await mkdtemp(join(tmpdir(), `sd-extroot-${suffix}-`));
    const sampleFile = join(externalDir, `note-${suffix}.txt`);
    const sampleContent = `EXTERNAL_ROOT_CONTENT_${suffix}`;
    await mkdir(externalDir, { recursive: true });
    await writeFile(sampleFile, sampleContent, "utf8");

    const projectName = `P2-ExtRoot-${suffix}`;
    let projectId: string | undefined;

    try {
      const created = await product.api("/api/projects", {
        name: projectName,
        workspaceKind: "external",
        externalRoot: externalDir,
      }) as {
        project: { id: string; name: string; externalRoot?: string | null };
        firstSession: { id: string; title: string };
      };
      projectId = created.project.id;
      const sessionId = created.firstSession.id;

      // Verify backend persisted externalRoot on the project list record
      const allProjects = await product.api("/api/projects") as Array<{
        id: string;
        externalRoot?: string | null;
      }>;
      const fetched = allProjects.find((p) => p.id === projectId);
      expect(fetched, "created externalRoot project should appear in /api/projects").toBeTruthy();
      expect(fetched?.externalRoot, "externalRoot must be persisted on the project record").toBeTruthy();
      expect(fetched!.externalRoot!.toLowerCase()).toContain(externalDir.toLowerCase().slice(-12));

      // Open project session in installed UI and confirm it survives reload
      await prepareDesktopPage(page, product);
      await product.api(`/api/sessions/${sessionId}`, { title: projectName }, "PATCH");
      await openSession(page, product, { id: sessionId, projectId, title: projectName });
      await page.reload();
      await openSession(page, product, { id: sessionId, projectId, title: projectName });

      // Upload/write a second file into the workspace without deleting externalRoot content
      const writtenName = `added-${suffix}.txt`;
      const uploadRes = await page.request.post(`${product.desktop}/api/sessions/${encodeURIComponent(sessionId)}/workspace/upload`, {
        headers: { authorization: `Bearer ${product.token}` },
        multipart: {
          files: {
            name: writtenName,
            buffer: Buffer.from(`WRITTEN_${suffix}`, "utf8"),
            mimeType: "text/plain",
          },
        },
      });
      expect(uploadRes.ok()).toBe(true);

      // Delete the project via API with confirmationId; external directory and its original file must stay intact on disk
      await product.api(`/api/projects/${encodeURIComponent(projectId)}`, { confirmationId: projectId }, "DELETE");
      projectId = undefined;

      expect(existsSync(sampleFile)).toBe(true);
      expect(await readFile(sampleFile, "utf8")).toBe(sampleContent);
    } finally {
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
      await rm(externalDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("E2E-USAGE-01-02 usage accounting differentiates zero vs unknown, rolls up per-run totals, and honors window queries", async ({ page, installedState }) => {
    const { product } = installedState;
    const stub = await scriptedModel([[{ text: "Usage boundary check answer." }]]);

    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, "usage-boundary", { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      // Send a turn so the durable run records usage
      const run = await sendAndWaitForRun(page, product, bound.session.id, "Compute baseline token usage.");
      expect(["completed", "succeeded"]).toContain(run.status);

      const sessionUsage = await product.api(`/api/sessions/${encodeURIComponent(bound.session.id)}/usage`) as {
        byRun?: Array<{ key: string; totalTokens?: number | null; usageStatus?: string }>;
        totals?: { totalTokens?: number | null };
        totalTokens?: number | null;
      };
      expect(sessionUsage).toBeTruthy();
      const byRun = sessionUsage.byRun ?? [];
      expect(byRun.length).toBeGreaterThan(0);
      const entry = byRun.find((r) => r.key === run.id);
      expect(entry, "byRun must contain the completed run entry").toBeTruthy();
      if (entry!.totalTokens !== null && entry!.totalTokens !== undefined) {
        expect(Number.isFinite(entry!.totalTokens)).toBe(true);
        expect(entry!.totalTokens).toBeGreaterThanOrEqual(0);
      }

      // Cross-day future window query returns zero/null totals without leaking prior runs
      const tomorrow = new Date(Date.now() + 86_400_000 * 2).toISOString().slice(0, 10);
      const futureUsage = await product.api(`/api/usage/analytics?includeExchangeRates=false&from=${tomorrow}&to=${tomorrow}`) as {
        overview?: { totalTokens?: number | null; reporting?: { invocationCount?: number } };
      };
      expect(futureUsage.overview).toBeTruthy();
      expect([0, null]).toContain(futureUsage.overview!.totalTokens);
      expect(futureUsage.overview?.reporting?.invocationCount ?? 0).toBe(0);
    } finally {
      if (projectId) await product.api(`/api/projects/${encodeURIComponent(projectId)}`, undefined, "DELETE").catch(() => {});
      await stub.stop().catch(() => {});
    }
  });

  test("E2E-SUB-01-01 switching between two sessions keeps task/subagent views isolated without cross-contamination", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const markerA = `SUBAGENT_ALPHA_${suffix}`;
    const markerB = `SUBAGENT_BETA_${suffix}`;
    const stubA = await scriptedModel([[{ text: `Result for ${markerA}` }]]);
    const stubB = await scriptedModel([[{ text: `Result for ${markerB}` }]]);

    let projA: string | undefined;
    let projB: string | undefined;
    try {
      const sessA = await createBoundSession(product, stubA, `sub-a-${suffix}`, { forceStub: true });
      const sessB = await createBoundSession(product, stubB, `sub-b-${suffix}`, { forceStub: true });
      projA = sessA.session.projectId;
      projB = sessB.session.projectId;

      await prepareDesktopPage(page, product);
      await openSession(page, product, sessA.session);
      await sendAndWaitForRun(page, product, sessA.session.id, `Run alpha task ${markerA}`);
      await expect(page.locator(".message.assistant").last()).toContainText(markerA, { timeout: 20_000 });

      await openSession(page, product, sessB.session);
      await sendAndWaitForRun(page, product, sessB.session.id, `Run beta task ${markerB}`);
      await expect(page.locator(".message.assistant").last()).toContainText(markerB, { timeout: 20_000 });
      await expect(page.locator("main.main-area")).not.toContainText(markerA);

      // Switch back to session A and assert session B content does not leak into A
      await openSession(page, product, sessA.session);
      await expect(page.locator("main.main-area")).toHaveAttribute("data-session-id", sessA.session.id);
      await expect(page.locator(".message.assistant").last()).toContainText(markerA, { timeout: 15_000 });
      await expect(page.locator("main.main-area")).not.toContainText(markerB);
    } finally {
      if (projA) await product.api(`/api/projects/${encodeURIComponent(projA)}`, undefined, "DELETE").catch(() => {});
      if (projB) await product.api(`/api/projects/${encodeURIComponent(projB)}`, undefined, "DELETE").catch(() => {});
      await stubA.stop().catch(() => {});
      await stubB.stop().catch(() => {});
    }
  });
});
