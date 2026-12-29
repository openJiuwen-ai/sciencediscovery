// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P19 remaining desktop UI flows: workspace artifact publish & preview fullscreen/Escape,
 *   run-scoped file overwrite diffs, workspace file-list isolation across sessions,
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
 * OtherExternal: DIFF-01 may use configured package channels to provision the Windows managed Shell in isolated app data.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { saveExportHistory } from "../../../application/src/export-history.js";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import type { ScientificEnvironmentSetup, SessionFileDiff } from "@sciencediscovery/schema";
import { RIGHT_PANEL_STORAGE_KEY } from "../src/state/storage.js";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, createBoundSession, openSession, openSettingsTab, prepareDesktopPage, sendAndWaitForRun } from "./system-p0-helpers.js";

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

      await panel.getByRole("button", { name: "全屏阅读", exact: true }).click();
      await expect(panel).toHaveClass(/is-fullscreen/);
      await page.keyboard.press("Escape");
      await expect(panel).not.toHaveClass(/is-fullscreen/);
      await expect(panel).toContainText(`Artifact ${suffix}`);
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P19-UI-DIFF-01 a completed run reports the exact lines it changed in a workspace file", async ({ page, installedState }) => {
    test.setTimeout(720_000);
    const { product } = installedState;
    const setupPath = "/api/environment-setup";
    let setup = await product.api(setupPath) as ScientificEnvironmentSetup;
    if (setup.state !== "ready") {
      await product.api(setupPath, {}, "POST", 200);
      await expect.poll(async () => {
        setup = await product.api(setupPath) as ScientificEnvironmentSetup;
        return setup.state;
      }, { timeout: 540_000, intervals: [1_000, 3_000, 5_000] }).toMatch(/^(ready|failed)$/);
      expect(setup.state, setup.error ?? setup.message).toBe("ready");
    }
    const suffix = randomUUID().slice(0, 6);
    const filename = "tracked.txt";
    const stub = await scriptedModel([[
      { tool: "run_shell", arguments: { command: `printf 'line1\\nnew_${suffix}\\n' > ${filename}` } },
      { text: "Updated tracked.txt." },
    ]], undefined, { waitForShellCompletion: true });
    let projectId: string | undefined;
    try {
      const { session } = await createBoundSession(product, stub, `p19-diff-${suffix}`, { forceStub: true });
      projectId = session.projectId;
      const base = `/api/sessions/${session.id}`;
      await product.api(`${base}/files`, { path: filename, content: `line1\nold_${suffix}\n` }, "POST", 201);
      await prepareDesktopPage(page, product);
      await openSession(page, product, session);
      const run = await sendAndWaitForRun(page, product, session.id, "Update tracked.txt in the workspace.");
      expect(run.status, run.error).toBe("completed");
      const diff = await product.api(
        `${base}/runs/${run.id}/file-diff?${new URLSearchParams({ path: filename })}`, undefined, "GET", 200,
      ) as SessionFileDiff;
      expect(diff).toMatchObject({ path: filename, kind: "text", before: true, added: 1, deleted: 1 });
      expect(diff.hunks?.flatMap((hunk) => hunk.lines)).toEqual([" line1", `-old_${suffix}`, `+new_${suffix}`]);
    } finally {
      await stub.stop();
      if (projectId) await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE");
    }
  });

  test("E2E-P19-UI-SUB-01 switching sessions displays only the active workspace's file list", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomUUID().slice(0, 6);
    const a = await product.api("/api/projects", { name: `P19-SubA-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    const b = await product.api("/api/projects", { name: `P19-SubB-${suffix}` }) as { project: { id: string }; firstSession: { id: string } };
    try {
      await product.api(`/api/sessions/${a.firstSession.id}`, { title: `P19-SubA-${suffix}`, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${b.firstSession.id}`, { title: `P19-SubB-${suffix}`, modelId: product.model.id }, "PATCH");
      await product.api(`/api/sessions/${a.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");
      await product.api(`/api/sessions/${b.firstSession.id}`, { approvalMode: "always_allow" }, "PATCH");

      const names = { A: `only_a_${suffix}.txt`, B: `only_b_${suffix}.txt` };
      await prepareDesktopPage(page, product);
      await page.evaluate((key) => localStorage.setItem(key, "1"), RIGHT_PANEL_STORAGE_KEY);
      await page.reload();
      for (const [entry, label] of [[a, "A"], [b, "B"]] as const) {
        await product.api(`/api/sessions/${entry.firstSession.id}/files`, { path: names[label], content: label }, "POST", 201);
        await openSession(page, product, { id: entry.firstSession.id, projectId: entry.project.id, title: `P19-Sub${label}-${suffix}` });
        const run = await sendAndWaitForRun(page, product, entry.firstSession.id, "Acknowledge this workspace.");
        expect(run.status, run.error).toBe("completed");
      }
      const panel = page.locator(".workspace-panel");
      for (const [entry, label, other] of [[a, "A", "B"], [b, "B", "A"], [a, "A", "B"]] as const) {
        await openSession(page, product, { id: entry.firstSession.id, projectId: entry.project.id, title: `P19-Sub${label}-${suffix}` });
        await panel.getByRole("tab", { name: "工作区", exact: true }).click();
        await expect(panel).toContainText(names[label]);
        await expect(panel).not.toContainText(names[other]);
      }
    } finally {
      await product.api(`/api/projects/${a.project.id}`, { confirmationId: a.project.id }, "DELETE").catch(() => {});
      await product.api(`/api/projects/${b.project.id}`, { confirmationId: b.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P19-UI-EXP-01 ExportHistoryList search/clear matches shell IPC list state", async ({ installedState }) => {
    const { product, directory, userData } = installedState;
    const rows = await Promise.all(["north", "south"].map(async (label, index) => {
      const filename = `${label}-observations.sdresearch`;
      const path = join(directory, filename);
      await writeFile(path, label, "utf8");
      return { id: label, token: randomUUID(), path, filename, bytes: label.length, savedAt: new Date(index * 1_000).toISOString() };
    }));
    saveExportHistory(userData, rows);
    const page = await product.restartApp();
    await prepareDesktopPage(page, product);
    const ipcRows = await page.evaluate(async () => await (window as any).sdShell.exportHistory.list());
    const names = rows.map((row) => row.filename).reverse();
    expect(ipcRows.map((row: { filename: string }) => row.filename)).toEqual(names);

    const dialog = await openSettingsTab(page, product, "导出记录");
    try {
      const pane = dialog.locator(".export-history-settings");
      const search = pane.getByRole("searchbox");
      const renderedNames = pane.locator(".export-history-name");
      await expect(renderedNames).toHaveText(names);
      await search.fill("north");
      await expect(renderedNames).toHaveText(["north-observations.sdresearch"]);
      await search.fill("no-such-export");
      await expect(renderedNames).toHaveCount(0);
      await expect(pane.getByText("没有符合筛选条件的研究包。")).toBeVisible();
      await search.clear();
      await expect(renderedNames).toHaveText(names);
    } finally {
      await closeSettings(page, dialog);
      await page.evaluate(async (ids) => {
        for (const id of ids) await (window as any).sdShell.exportHistory.forget(id);
      }, rows.map((row) => row.id));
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

      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      const sw = page.getByRole("switch", { name: "自动审阅", exact: true });
      await expect(sw).toBeVisible({ timeout: 10_000 });
      const orig = await sw.getAttribute("aria-checked");
      expect(["true", "false"]).toContain(orig);
      const flipped: "true" | "false" = orig === "true" ? "false" : "true";
      await sw.click();
      await expect(sw).toHaveAttribute("aria-checked", flipped);
      await page.reload();
      await openSession(page, product, { id: created.firstSession.id, projectId: created.project.id, title });

      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      await expect(sw).toHaveAttribute("aria-checked", flipped, { timeout: 10_000 });
    } finally {
      await product.api(`/api/projects/${created.project.id}`, { confirmationId: created.project.id }, "DELETE").catch(() => {});
    }
  });

  test("E2E-P19-UI-MEM-01 Scientific Memory settings pane renders status indicator without stale errors", async ({ page, installedState }) => {
    const { product } = installedState;
    const previous = await product.api("/api/memory/settings") as { enabled: boolean };
    await prepareDesktopPage(page, product);
    try {
      if (!previous.enabled) await product.api("/api/memory/settings", { enabled: true }, "PUT");
      const health = page.waitForResponse(response => new URL(response.url()).pathname === "/api/health");
      const dialog = await openSettingsTab(page, product, "科学记忆");
      try {
        const { memoryGraph } = await (await health).json() as { memoryGraph?: string };
        const expected = memoryGraph === "needs-password" ? "degraded"
          : memoryGraph === "healthy" || memoryGraph === "degraded" || memoryGraph === "unauthorized" ? memoryGraph : "unknown";
        await expect(dialog.locator(".memory-switch").getByRole("switch")).toBeChecked();
        await expect(dialog.locator(".memory-switch").getByRole("status")).toHaveClass(`memory-status is-${expected}`);
      } finally {
        await closeSettings(page, dialog);
      }
    } finally {
      if (!previous.enabled) await product.api("/api/memory/settings", { enabled: false }, "PUT");
    }
  });
});
