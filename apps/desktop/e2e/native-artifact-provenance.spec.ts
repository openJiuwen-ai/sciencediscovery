// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * E2E-META
 * Purpose: Exercise artifact provenance on the real Windows Electron shell, Store and CAS (E2E-M07-02, E2E-M07-04, E2E-M07-05).
 * Steps:
 *   1. Seed two Sessions' same-named artifacts through the production Store and CAS; open the pinned report, compare UI preview, provenance, downloads and API bytes (E2E-M07-02).
 *   2. Delete the source Session through the API, read the deleted-source notice, verify content survives and the state holds after an API restart (E2E-M07-04).
 *   3. Open an artifact while a controlled turn is still running, release it to completion and verify the reopened provenance reflects the final run state (E2E-M07-05).
 * Environment: Native Windows/macOS Electron with the real main process, preload, API, Store and CAS; local deterministic model stub.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: generated test token only
 * CostSideEffects: test-owned loopback services and temporary directories only
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Page } from "@playwright/test";
import type { ScientificArtifact, ScientificArtifactVersion, SessionRun } from "@sciencediscovery/schema";

import { test, expect } from "./native-fixture.js";
import type { Product } from "./system-fixture.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const casModule = `file://${resolve(root, "packages/cas/dist/index.js")}`;

const tag = ["@category:st", "@isolation:global", "@os:windows", "@arch:amd64", "@model:mock", "@mocked"];

async function openWindow(native: { app: import("@playwright/test").ElectronApplication }, title: string): Promise<Page> {
  const page = await native.app.firstWindow();
  await page.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await page.reload();
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
  const row = page.locator(".side-session-name", { hasText: title });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page.locator(".task-head-title")).toHaveText(title);
  return page;
}

async function openReport(page: Page, reportName: string): Promise<void> {
  const panel = page.locator(".workspace-panel");
  if (!(await panel.isVisible().catch(() => false))) await page.getByRole("button", { name: "工作区面板" }).click();
  await expect(panel).toBeVisible();
  await panel.getByRole("tab", { name: "产物" }).click();
  await panel.getByRole("button", { name: reportName }).click();
  await expect(panel.locator(".doc-body")).toContainText("数据见");
}

type SeedConfig = {
  crossReference?: boolean;
  sessionA: string;
  sessionB: string;
  titleA: string;
  titleB: string;
};

/** Seed artifacts, CAS blobs and execution runs through the production Store
 *  offline (API stopped) so the real routes are what the window reads. */
async function seedArtifacts(product: Product, config: SeedConfig): Promise<{
  runId: string;
}> {
  const runA1 = "run-a1b2c3d4e5f6";
  const operation = `
    const { CasStore } = await import(${JSON.stringify(casModule)});
    const cfg = ${JSON.stringify(config)};
    const r = ${JSON.stringify({ runA1 })};
    const cas = new CasStore(store.dataDir);
    const put = async (value) => cas.put(value);
    const at = "2026-10-01T08:00:00.000Z";
    await store.appendMessage(cfg.sessionA, "user", "分析实验数据");
    await store.appendMessage(cfg.sessionA, "assistant", "已生成报告。");
    await store.appendMessage(cfg.sessionB, "user", "分析另一组数据");
    await store.appendMessage(cfg.sessionB, "assistant", "已生成 B 报告。");
    const codeA = await put("import pandas as pd\\nraw = pd.read_csv('raw-a-1.csv')\\nraw.to_csv('结果.csv')");
    const stdoutA = await put("wrote a-v1");
    const stderrA = await put("");
    const envA = await put(JSON.stringify({ OMP_NUM_THREADS: "4", MKL_NUM_THREADS: "2" }));
    const run = {
      cgroupMode: "none", code: codeA, createdFiles: [], environmentRevisionId: null, envSnapshot: envA,
      exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", id: r.runA1, kernelId: "kernel-a1",
      kernelMode: "ephemeral", language: "python", modifiedFiles: [], networkPolicy: "none",
      permissionEpochId: "permission-1", runnerVersion: "runner-test", sandbox: "bubblewrap",
      sessionId: cfg.sessionA, startedAt: at, status: "succeeded", stderr: stderrA, stdout: stdoutA,
      tool: "run_python", toolVersion: "1", turnId: "turn-a1", workingDirectory: "/runs/a1",
    };
    await store.appendExecutionRun(run);
    const trend = await store.createArtifactVersion({
      content: await put("月,值\\n1,3\\n"), kind: "table", logicalName: "trend.csv",
      mediaType: "text/csv", origin: "llm_declared", sessionId: cfg.sessionA, turnId: "turn-a1",
    });
    const first = await store.createArtifactVersion({
      content: await put("样品,值\\nA,旧值\\n"), executionRunIds: [r.runA1],
      inputArtifactVersionIds: [trend.version.id], kind: "table", logicalName: "结果.csv",
      mediaType: "text/csv", origin: "llm_declared", sessionId: cfg.sessionA, turnId: "turn-a1",
    });
    const second = await store.createArtifactVersion({
      artifactId: first.artifact.id, baseVersionId: first.version.id,
      content: await put("样品,值\\nA,新值\\n"), kind: "table", logicalName: "结果.csv",
      mediaType: "text/csv", origin: "llm_declared", sessionId: cfg.sessionA, turnId: "turn-a1",
    });
    await store.createArtifactVersion({
      content: await put("# 报告\\n\\n数据见 [artifact1]。\\n"), kind: "markdown",
      logicalName: "report.md", mediaType: "text/markdown", origin: "llm_declared", sessionId: cfg.sessionA,
      references: [{ id: first.artifact.id, kind: "artifact", label: "artifact1", version: 1 }],
      turnId: "turn-a1",
    });
    const bFirst = await store.createArtifactVersion({
      content: await put("样品,值\\nB,旧值\\n"), forceNewArtifact: true, kind: "table", logicalName: "结果.csv",
      mediaType: "text/csv", origin: "llm_declared", sessionId: cfg.sessionB, turnId: "turn-b1",
    });
    await store.createArtifactVersion({
      artifactId: bFirst.artifact.id, baseVersionId: bFirst.version.id,
      content: await put("样品,值\\nB,新值\\n"), kind: "table", logicalName: "结果.csv",
      mediaType: "text/csv", origin: "llm_declared", sessionId: cfg.sessionB, turnId: "turn-b1",
    });
    await store.createArtifactVersion({
      content: await put("# 报告\\n\\nB 数据见 [artifact1]。\\n"), kind: "markdown",
      logicalName: "report-b.md", mediaType: "text/markdown", origin: "llm_declared", sessionId: cfg.sessionB,
      references: [{
        id: cfg.crossReference ? first.artifact.id : bFirst.artifact.id,
        kind: "artifact", label: "artifact1", version: 1,
      }],
      turnId: "turn-b1",
    });
  `;
  await product.migrateOfflineStore(operation);
  return { runId: runA1 };
}

async function apiJson<T>(product: Product, path: string, init: { body?: unknown; method?: string } = {}): Promise<T> {
  return product.api(path, init.body, init.method ?? (init.body === undefined ? "GET" : "POST")) as Promise<T>;
}

async function apiContent(product: Product, sessionId: string, versionId: string): Promise<string> {
  const response = await fetch(`${product.origin}/api/sessions/${sessionId}/artifact-versions/${versionId}/content`, {
    headers: { authorization: `Bearer ${product.token}` },
  });
  expect(response.ok, `content ${versionId}: ${response.status}`).toBe(true);
  return response.text();
}

test.describe("Native artifact provenance on Windows Electron", { tag }, () => {
  test("E2E-M07-02 a cited artifact opens the pinned version, reads real provenance and downloads the API's bytes", async ({ native, product, workspace }) => {
    test.setTimeout(180_000);
    const titleA = "原生溯源会话A";
    const titleB = "原生溯源会话B";
    const sessionA = workspace.sessionId;
    await product.api(`/api/sessions/${sessionA}`, { title: titleA }, "PATCH");
    const created = await apiJson<{ id: string; firstSession: { id: string } }>(product, `/api/projects/${workspace.id}/sessions`, {
      body: { title: titleB, modelId: product.model.id }, method: "POST",
    });
    const sessionB = created.firstSession.id;
    const { runId } = await seedArtifacts(product, { sessionA, sessionB, titleA, titleB });

    const page = await openWindow(native, titleA);
    await openReport(page, "report.md");
    await page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" }).click();
    const dialog = page.locator(".artifact-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("h2")).toHaveText("结果.csv");

    const artifacts = await apiJson<ScientificArtifact[]>(product, `/api/sessions/${sessionA}/artifacts`);
    const artifactA = artifacts.find((item) => item.logicalName === "结果.csv")!;
    expect(artifactA).toBeDefined();
    const versions = await apiJson<ScientificArtifactVersion[]>(product, `/api/sessions/${sessionA}/artifacts/${artifactA.id}/versions`);
    expect(versions.map((version) => version.version)).toEqual([1, 2]);
    const v1 = versions[0]!, v2 = versions[1]!;
    const picker = dialog.getByRole("combobox", { name: "产物版本" });
    await expect(picker).toHaveValue(v1.id);
    await expect(dialog.locator(".artifact-dialog-source")).toHaveText(`更新于会话 ${titleA}`);
    await expect(dialog.locator(".artifact-dialog-version")).toHaveCount(0);
    await expect(dialog.locator(".data-table tbody")).toContainText("旧值");
    await expect(dialog.locator(".data-table tbody")).not.toContainText("新值");

    // Preview bytes equal the API's CAS bytes for the pinned version.
    expect(await apiContent(product, sessionA, v1.id)).toBe("样品,值\nA,旧值\n");

    // Download current version and the script through the real window.
    const downloads: Array<{ body: Buffer; name: string }> = [];
    const collect = async (action: () => Promise<void>) => {
      const pending = page.waitForEvent("download");
      await action();
      const download = await pending;
      downloads.push({ body: await readFile((await download.path())!), name: download.suggestedFilename() });
    };
    await collect(() => dialog.getByRole("button", { name: "下载当前版本" }).click());
    expect(downloads.at(-1)!.name).toBe("结果.csv");
    expect(downloads.at(-1)!.body.toString("utf8")).toBe(await apiContent(product, sessionA, v1.id));

    await dialog.getByRole("button", { name: "溯源" }).click();
    const provenance = dialog.locator(".memory-artifact-provenance");
    await expect(provenance.locator(".memory-dependency.is-file")).toHaveCount(0);
    await expect(provenance.getByRole("button", { name: /trend\.csv/u })).toBeVisible();
    await expect(provenance.locator(".memory-code-body")).toContainText("raw-a-1.csv");
    await expect(provenance.locator(".memory-code-head")).toContainText(`python · ${runId.slice(0, 8)}`);
    await expect(provenance.locator(".memory-log-body")).toContainText("wrote a-v1");
    await expect(provenance.locator(".memory-process-environment")).toContainText("OMP_NUM_THREADS");
    await collect(() => provenance.getByRole("button", { name: "下载脚本" }).click());
    expect(downloads.at(-1)!.name).toBe(`artifact-v1-${runId}.py`);
    expect(downloads.at(-1)!.body.toString("utf8")).toContain("pd.read_csv('raw-a-1.csv')");

    // Upstream artifact opens in the panel and the dialog stays on v1.
    await provenance.getByRole("button", { name: /trend\.csv/u }).click();
    await expect(page.locator(".workspace-panel .doc-tab.is-active .doc-tab-name")).toHaveText("trend.csv");
    await expect(dialog.locator("h2")).toHaveText("结果.csv");

    // API provenance matches the rendered record and the UI switches to v2.
    const apiProvenance = await apiJson<{
      executionLog: Array<{ processEnvironment: Record<string, string>; runId: string; stdout: string }>;
      code: Array<{ code: string }>;
      version: { id: string };
    }>(product, `/api/sessions/${sessionA}/artifact-versions/${v1.id}/provenance`);
    expect(apiProvenance.version.id).toBe(v1.id);
    expect(apiProvenance.executionLog[0]?.stdout).toBe("wrote a-v1");
    expect(apiProvenance.executionLog[0]?.processEnvironment).toEqual({ MKL_NUM_THREADS: "2", OMP_NUM_THREADS: "4" });
    expect(apiProvenance.code[0]?.code).toContain("raw-a-1.csv");

    await picker.selectOption(v2.id);
    await expect(dialog.locator(".artifact-dialog-version")).toHaveText("第 2 版 / 共 2 版");
    await dialog.getByRole("button", { name: "预览" }).click();
    await expect(dialog.locator(".data-table tbody")).toContainText("新值");
    expect(await apiContent(product, sessionA, v2.id)).toBe("样品,值\nA,新值\n");
    await page.keyboard.press("Escape");

    // Session B's same-named artifact never shows A's bytes.
    await page.locator(".side-session-name", { hasText: titleB }).click();
    await expect(page.locator(".task-head-title")).toHaveText(titleB);
    await openReport(page, "report-b.md");
    await page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" }).click();
    await expect(dialog.locator("h2")).toHaveText("结果.csv");
    await expect(dialog.locator(".data-table tbody")).toContainText("B,旧值");
    await expect(dialog.locator(".data-table tbody")).not.toContainText("A,");
    await page.keyboard.press("Escape");
  });

  test("E2E-M07-04 deleting the source Session keeps versions readable, explains the loss and survives an API restart", async ({ native, product, workspace }) => {
    test.setTimeout(180_000);
    const titleA = "来源会话甲";
    const titleB = "来源会话乙";
    const sessionA = workspace.sessionId;
    await product.api(`/api/sessions/${sessionA}`, { title: titleA }, "PATCH");
    const created = await apiJson<{ id: string; firstSession: { id: string } }>(product, `/api/projects/${workspace.id}/sessions`, {
      body: { title: titleB, modelId: product.model.id }, method: "POST",
    });
    const sessionB = created.firstSession.id;
    await seedArtifacts(product, { crossReference: true, sessionA, sessionB, titleA, titleB });
    const artifactsA = await apiJson<ScientificArtifact[]>(product, `/api/sessions/${sessionA}/artifacts`);
    const artifactA = artifactsA.find((item) => item.logicalName === "结果.csv")!;
    const versions = await apiJson<ScientificArtifactVersion[]>(product, `/api/sessions/${sessionA}/artifacts/${artifactA.id}/versions`);
    const v1 = versions[0]!;

    const page = await openWindow(native, titleB);
    await openReport(page, "report-b.md");
    const chip = page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" });
    const dialog = page.locator(".artifact-dialog");
    await chip.click();
    await expect(dialog.locator("h2")).toHaveText("结果.csv");
    await expect(dialog.locator(".artifact-dialog-source")).toHaveText(`更新于会话 ${titleA}`);
    await expect(dialog.locator(".data-table tbody")).toContainText("A,旧值");
    await expect(dialog.getByRole("combobox", { name: "产物版本" })).toHaveValue(v1.id);
    await page.keyboard.press("Escape");

    // Delete source Session A through the real API.
    await product.api(`/api/sessions/${sessionA}`, { confirmationId: sessionA }, "DELETE");
    const sessions = await apiJson<Array<{ id: string }>>(product, `/api/projects/${workspace.id}/sessions?state=all`);
    expect(sessions.some((session) => session.id === sessionA)).toBe(false);

    // The artifact's content and version history survive; provenance says the
    // source Session is gone and invents no execution details.
    expect(await apiContent(product, sessionB, v1.id)).toBe("样品,值\nA,旧值\n");
    const provenance = await apiJson<{
      sourceSessionDeleted?: boolean;
      code: unknown[];
      executionLog: unknown[];
      environments: unknown[];
    }>(product, `/api/sessions/${sessionB}/artifact-versions/${v1.id}/provenance`);
    expect(provenance.sourceSessionDeleted).toBe(true);
    expect(provenance.code).toEqual([]);
    expect(provenance.executionLog).toEqual([]);
    expect(provenance.environments).toEqual([]);

    await chip.click();
    await expect(dialog.locator("h2")).toHaveText("结果.csv");
    await expect(dialog.locator(".artifact-dialog-source")).toHaveText("更新于会话 已删除会话");
    await expect(dialog.getByRole("combobox", { name: "产物版本" })).toHaveValue(v1.id);
    await expect(dialog.locator(".data-table tbody")).toContainText("A,旧值");
    await expect(dialog.getByRole("button", { name: "下载当前版本" })).toBeEnabled();
    await dialog.getByRole("button", { name: "溯源" }).click();
    const prov = dialog.locator(".memory-artifact-provenance");
    await expect(prov.locator(".memory-trace-empty")).toContainText("来源会话已被删除");
    await expect(prov.locator(".memory-code")).toHaveCount(0);
    await expect(prov.locator(".memory-execution")).toHaveCount(0);
    await expect(prov).not.toContainText("raw-a-1.csv");
    await page.keyboard.press("Escape");

    // Restart the API: the deleted source stays deleted and the content stays.
    await product.restartApi();
    const afterRestart = await apiJson<{ sourceSessionDeleted?: boolean }>(
      product, `/api/sessions/${sessionB}/artifact-versions/${v1.id}/provenance`,
    );
    expect(afterRestart.sourceSessionDeleted).toBe(true);
    expect(await apiContent(product, sessionB, v1.id)).toBe("样品,值\nA,旧值\n");
    await page.locator(".side-session-name", { hasText: titleB }).click();
    await expect(page.locator(".task-head-title")).toHaveText(titleB);
    await openReport(page, "report-b.md");
    await chip.click();
    await expect(dialog.locator(".artifact-dialog-source")).toHaveText("更新于会话 已删除会话");
    await dialog.getByRole("button", { name: "溯源" }).click();
    await expect(prov.locator(".memory-trace-empty")).toContainText("来源会话已被删除");
    await page.keyboard.press("Escape");
  });

  test("E2E-M07-05 a running turn keeps the version readable and the reopened dialog shows the final state", async ({ native, product, workspace }) => {
    test.setTimeout(180_000);
    const title = "运行中溯源";
    const sessionA = workspace.sessionId;
    await product.api(`/api/sessions/${sessionA}`, { title }, "PATCH");
    const created = await apiJson<{ id: string; firstSession: { id: string } }>(product, `/api/projects/${workspace.id}/sessions`, {
      body: { title: "辅助会话", modelId: product.model.id }, method: "POST",
    });
    await seedArtifacts(product, { sessionA, sessionB: created.firstSession.id, titleA: title, titleB: "辅助会话" });
    const page = await openWindow(native, title);
    const artifacts = await apiJson<ScientificArtifact[]>(product, `/api/sessions/${sessionA}/artifacts`);
    const artifactA = artifacts.find((item) => item.logicalName === "结果.csv")!;
    const versions = await apiJson<ScientificArtifactVersion[]>(product, `/api/sessions/${sessionA}/artifacts/${artifactA.id}/versions`);
    const v1 = versions[0]!;

    // Keep the model stream open so the Session's run stays running.
    product.protocol.hold = true;
    try {
      await page.locator("#composer-textarea").fill("运行中查看产物");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect.poll(async () => {
        const runs = await apiJson<SessionRun[]>(product, `/api/sessions/${sessionA}/runs`);
        return runs.some((run) => run.status === "running");
      }, { timeout: 30_000 }).toBe(true);

      await openReport(page, "report.md");
      await page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" }).click();
      const dialog = page.locator(".artifact-dialog");
      await expect(dialog.locator("h2")).toHaveText("结果.csv");
      await expect(dialog.getByRole("combobox", { name: "产物版本" })).toHaveValue(v1.id);
      await expect(dialog.locator(".data-table tbody")).toContainText("旧值");
      await dialog.getByRole("button", { name: "溯源" }).click();
      const prov = dialog.locator(".memory-artifact-provenance");
      await expect(prov.locator(".memory-log-body")).toContainText("wrote a-v1");
      await expect(prov.locator(".memory-code-body")).toContainText("raw-a-1.csv");
      await page.keyboard.press("Escape");
    } finally {
      product.protocol.release();
    }

    await expect.poll(async () => {
      const runs = await apiJson<SessionRun[]>(product, `/api/sessions/${sessionA}/runs`);
      return runs.map((run) => run.status);
    }, { timeout: 45_000 }).toEqual(["completed"]);

    // Reopen after completion: the version is unchanged and the provenance of
    // v1 still carries only its own run; a later v2 keeps its own version id.
    await openReport(page, "report.md");
    await page.locator(".workspace-panel .graph-chip").filter({ hasText: "artifact1" }).click();
    const dialog = page.locator(".artifact-dialog");
    await expect(dialog.getByRole("combobox", { name: "产物版本" })).toHaveValue(v1.id);
    await dialog.getByRole("button", { name: "溯源" }).click();
    const prov = dialog.locator(".memory-artifact-provenance");
    await expect(prov.locator(".memory-log-body")).toContainText("wrote a-v1");
    await expect(prov.locator(".memory-log-body")).not.toContainText("review");
    const versionsAfter = await apiJson<ScientificArtifactVersion[]>(product, `/api/sessions/${sessionA}/artifacts/${artifactA.id}/versions`);
    expect(versionsAfter.map((version) => version.id)).toEqual(versions.map((version) => version.id));
    expect(await apiContent(product, sessionA, v1.id)).toBe("样品,值\nA,旧值\n");
    await expect(dialog.locator(".data-table tbody, .memory-code-body").first()).toBeVisible();
  });
});
