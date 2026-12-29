// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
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
 * Installed-client M07 real-model journey (`E2E-M07-RL-01`).
 *
 * Drives the real Windows installed client, its embedded HyperBot backend with
 * the bundled real Runner, and the live model configured through the first-run
 * UI from `.env` / `E2E_LLM_*`. The model is asked to use the product's real
 * tools to write and execute a small script/workspace file, so the provenance
 * records under test come from a genuine Run.
 *
 * The journey is capability-gated: missing `.env`/`CI_ALLOW_REAL`, an installed
 * HyperBot executable, the hosted Runner shell or the bundled memory-graph
 * sidecar skip with a BLOCKED annotation. No local stub model and no mocked
 * API can stand in for this case.
 */
import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";

import { expect, test, type Locator, type Page } from "@playwright/test";
import type {
  ArtifactVersionProvenance,
  ModelProfile,
  ScientificArtifact,
  ScientificArtifactVersion,
} from "../../packages/schema/src/index.ts";

import { PACKAGED_L5_J5_READINESS_TIMEOUT_MS, waitForRunnerShellReadiness } from "./packaged-l5-timeouts.ts";
import {
  assertM07RealModelProfile,
  assertNoCredentialLeak,
  cancelM07RunIfActive,
  ensureM07MemoryGraphReady,
  M07_REAL_RUN_WAIT_MS,
  M07_REAL_TEST_TIMEOUT_MS,
  m07AllTrajectoryEntries,
  m07ApiJson,
  m07ApiText,
  m07RelaunchClient,
  m07Runs,
  m07TrajectoryIndex,
  openM07SessionAfterRestart,
  waitForM07SubmittedRunCompleted,
} from "./packaged-m07-real.ts";
import { openNewDraftAndSubmit, openWorkspaceArtifacts, prepareElectronRealSession } from "./packaged-windows-real.ts";
import { openNewSessionThroughUi, type PackagedClientHandle } from "./support.ts";
import { processEnvironmentOuterSummary } from "../../test/helpers/artifact-provenance.ts";

const tags = ["@real", "@category:e2e", "@tier:l5", "@os:windows", "@arch:amd64", "@model:real", "@sandbox:none"];

type Headers = Record<string, string>;

function headersFor(client: PackagedClientHandle): Headers {
  return { authorization: `Bearer ${client.apiToken}`, "content-type": "application/json" };
}

function sha256(value: string): string {
  return createHash("sha256").update(Buffer.from(value, "utf8")).digest("hex");
}

function runEventOf(record: unknown): Record<string, unknown> {
  if (record === null || typeof record !== "object") return {};
  const item = record as Record<string, unknown>;
  return item.event !== null && typeof item.event === "object"
    ? item.event as Record<string, unknown>
    : item;
}

function reportedModelUsage(events: readonly unknown[]): { input: number; output: number } {
  let input = 0;
  let output = 0;
  for (const record of events) {
    const event = runEventOf(record);
    if (String(event.type) !== "model.usage") continue;
    const usage = event.usage !== null && typeof event.usage === "object"
      ? event.usage as Record<string, unknown>
      : {};
    input += Number(usage.inputTokens ?? 0) || 0;
    output += Number(usage.outputTokens ?? 0) || 0;
  }
  return { input, output };
}

async function runEvents(
  client: PackagedClientHandle,
  headers: Headers,
  sessionId: string,
  runId: string,
): Promise<unknown[]> {
  return await m07ApiJson<unknown[]>(
    client,
    headers,
    `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/events`,
  );
}

async function waitForArtifact(
  client: PackagedClientHandle,
  headers: Headers,
  sessionId: string,
  name: string,
  timeout = 60_000,
): Promise<ScientificArtifact> {
  let found: ScientificArtifact | undefined;
  await expect.poll(async () => {
    const artifacts = await m07ApiJson<ScientificArtifact[]>(
      client,
      headers,
      `/api/sessions/${encodeURIComponent(sessionId)}/artifacts`,
    );
    found = artifacts.find((artifact) => artifact.name === name || artifact.logicalName === name);
    return found !== undefined;
  }, { message: `expected declared artifact ${name}`, timeout, intervals: [1_000, 2_000] }).toBe(true);
  return found!;
}

async function latestArtifactVersion(
  client: PackagedClientHandle,
  headers: Headers,
  sessionId: string,
  artifactId: string,
): Promise<ScientificArtifactVersion> {
  const versions = await m07ApiJson<ScientificArtifactVersion[]>(
    client,
    headers,
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/versions`,
  );
  expect(versions.length, `artifact ${artifactId} must have at least one version`).toBeGreaterThan(0);
  return [...versions].sort((left, right) => left.version - right.version).at(-1)!;
}

async function artifactContent(
  client: PackagedClientHandle,
  headers: Headers,
  sessionId: string,
  versionId: string,
): Promise<string> {
  return await m07ApiText(
    client,
    headers,
    `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(versionId)}/content`,
  );
}

async function workspaceFile(
  client: PackagedClientHandle,
  headers: Headers,
  sessionId: string,
  path: string,
): Promise<string> {
  return await m07ApiText(
    client,
    headers,
    `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`,
  );
}

async function patchSessionTitle(
  client: PackagedClientHandle,
  headers: Headers,
  sessionId: string,
  title: string,
): Promise<void> {
  await m07ApiJson(client, headers, `/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: { title },
  });
}

async function openWorkspaceFilePanel(win: Page, reportName: string, marker: string) {
  const panel = await openWorkspaceArtifacts(win);
  const row = panel.locator(".panel-list-row", { hasText: reportName }).first();
  await expect(row, `the workspace panel must list ${reportName}`).toBeVisible({ timeout: 60_000 });
  await row.click();
  await expect(panel.locator(".doc-body")).toContainText(marker, { timeout: 60_000 });
  return panel;
}

async function openCitedArtifactDialog(win: Page, marker: string) {
  const panel = await openWorkspaceFilePanel(win, "report.md", marker);
  const chip = panel.locator(".graph-chip").filter({ hasText: "artifact1" }).first();
  await expect(chip, "report.md must render its [artifact1] citation chip").toBeVisible({ timeout: 60_000 });
  await chip.click();
  const dialog = win.locator(".artifact-dialog");
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await expect(dialog.locator("h2")).toContainText("calc.py", { timeout: 30_000 });
  return { dialog, panel };
}

/**
 * Click a UI download action and capture its generated Blob URL.
 *
 * Electron's packaged renderer does not surface anchor downloads as Playwright
 * Download events, so the real handler still runs (anchor created and clicked)
 * while the test reads the bytes the page would have saved. Copied from the
 * M07 Windows suite so this archived case does not pull in that whole helper.
 */
async function collectUiDownload(win: Page, action: () => Promise<void>): Promise<{ bytes: Buffer; name: string }> {
  await win.evaluate(() => {
    const w = window as unknown as {
      __m07Download?: { href: string; name: string };
      __m07OriginalAnchorClick?: (this: HTMLAnchorElement) => void;
      __m07OriginalRevoke?: (url: string) => void;
    };
    if (w.__m07OriginalAnchorClick === undefined) {
      w.__m07OriginalAnchorClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function captureDownload(this: HTMLAnchorElement) {
        if (this.download) {
          w.__m07Download = { href: this.href, name: this.download };
          return;
        }
        w.__m07OriginalAnchorClick?.call(this);
      };
    }
    if (w.__m07OriginalRevoke === undefined) {
      w.__m07OriginalRevoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = () => undefined;
    }
    w.__m07Download = undefined;
  });
  try {
    await action();
    const downloaded = await win.evaluate(async () => {
      const w = window as unknown as { __m07Download?: { href: string; name: string } };
      const captured = w.__m07Download;
      if (captured === undefined) throw new Error("download action did not create a download link");
      const response = await fetch(captured.href);
      if (!response.ok) throw new Error(`download link returned HTTP ${response.status}`);
      return { bytes: Array.from(new Uint8Array(await response.arrayBuffer())), name: captured.name };
    });
    return { bytes: Buffer.from(downloaded.bytes), name: downloaded.name };
  } finally {
    await win.evaluate(() => {
      const w = window as unknown as {
        __m07Download?: { href: string; name: string };
        __m07OriginalAnchorClick?: (this: HTMLAnchorElement) => void;
        __m07OriginalRevoke?: (url: string) => void;
      };
      if (w.__m07OriginalAnchorClick !== undefined) HTMLAnchorElement.prototype.click = w.__m07OriginalAnchorClick;
      if (w.__m07OriginalRevoke !== undefined) URL.revokeObjectURL = w.__m07OriginalRevoke;
      const href = w.__m07Download?.href;
      if (href !== undefined) w.__m07OriginalRevoke?.call(URL, href);
      delete w.__m07Download;
      delete w.__m07OriginalAnchorClick;
      delete w.__m07OriginalRevoke;
    }).catch(() => undefined);
  }
}

async function collectDownload(page: Page, action: () => Promise<void>): Promise<{ bytes: Buffer; name: string }> {
  return collectUiDownload(page, action);
}

async function assertProvenancePanel(dialog: Locator, marker: string): Promise<void> {
  await dialog.getByRole("button", { name: "溯源", exact: true }).click();
  const provenance = dialog.locator(".memory-artifact-provenance");
  await expect(provenance).toBeVisible({ timeout: 30_000 });
  await expect(provenance.locator(".memory-code-body").first()).toContainText(marker, { timeout: 30_000 });
  const execution = provenance.locator(".memory-execution").first();
  await expect(execution).toBeVisible({ timeout: 30_000 });
  await expect(execution.locator(".memory-execution-head")).toContainText("succeeded");
  await expect(execution.locator(".memory-execution-head")).toContainText("退出码 0");
  const environment = execution.locator(".memory-process-environment");
  await expect(environment).toBeVisible({ timeout: 30_000 });
  const summary = processEnvironmentOuterSummary(environment);
  await expect(summary).toHaveText(/进程环境（\d+ 个变量）/u);
  await summary.click();
  await expect(environment.locator(".memory-process-environment-row").first()).toBeVisible({ timeout: 10_000 });
}

async function uiList(panel: Locator): Promise<string[]> {
  return await panel.locator(".panel-list-row").allTextContents();
}

test.describe("packaged-installed M07 real-model journeys (windows-amd64)", { tag: tags }, () => {
  /**
   * E2E-META
   * Purpose: A live model and real Runner create report.md and calc.py in an isolated installed-client Session, and the report's artifact citation opens provenance whose version bytes, upstream file, code, execution log and process environment belong to that real Run and survive restart (E2E-M07-RL-01).
   * Steps:
   *   1. Launch the installed HyperBot client with an isolated dataDir, configure the `.env` model through first-run UI and wait for Runner shell and bundled memory-graph readiness.
   *   2. Ask the live model to build and run calc.py with a unique M07RL01 marker via run_shell, declare calc.py, write report.md citing it as [artifact1], declare the claim and declare report.md last.
   *   3. Verify real model usage, both artifact versions against workspace bytes and report provenance (upstream calc.py, code, execution log, sorted process environment) via the API, then open report.md's [artifact1] chip and inspect/download calc.py provenance in the dialog.
   *   4. Cold-restart the installed client, reopen the Session and dialog, confirm the same version bytes, code, log and environment persist, and a sibling Session holds none of them.
   * Environment: Installed NSIS Windows client with embedded HyperBot stack, real Runner and bundled memory-graph sidecar; isolated userData/dataDir.
   * Type: real
   * LLM: Live OpenAI-compatible model configured from `.env` (E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN).
   * WebSearch: none requested.
   * PaperSources: none requested.
   * MCP: Built-in HyperBot workspace, Runner shell and artifact tools.
   * OtherExternal: Configured live model endpoint and local bundled services only.
   * Credentials: CI_ALLOW_REAL=1 and E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN; generated local API token.
   * CostSideEffects: Billable live model calls; temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-RL-01 installed real model produces report.md and calc.py whose provenance survives restart", async ({}, info) => {
    test.setTimeout(M07_REAL_TEST_TIMEOUT_MS);
    const marker = `M07RL01-${randomUUID()}`;
    const title = `M07RL01-${marker.slice(-6)}`;
    const prepared = await prepareElectronRealSession(info);
    let client: PackagedClientHandle = prepared.client;
    let headers = headersFor(client);
    const { workRoot, modelProfileId } = prepared;
    let sessionId: string | undefined;
    let runId: string | undefined;
    try {
      const win = client.window;
      const profile: ModelProfile = await assertM07RealModelProfile(client, headers, modelProfileId);
      expect(profile.hasApiToken, "the configured real model must hold a credential").toBe(true);
      const readiness = await waitForRunnerShellReadiness({
        apiOrigin: client.apiOrigin,
        headers,
        timeoutMs: PACKAGED_L5_J5_READINESS_TIMEOUT_MS,
      });
      await info.attach("m07-rl-01-runner-shell-readiness", {
        body: JSON.stringify(readiness, null, 2),
        contentType: "application/json",
      });
      await ensureM07MemoryGraphReady(client, headers, info);

      const prompt = [
        "在当前会话的 workspace 根目录完成下面这个很小的文件任务，不要联网。",
        `唯一标记：${marker}`,
        "严格按顺序执行。创建文件必须用 run_shell 里的 Python 命令（不要用 write_file/edit_file），这样执行与溯源会记录到真实 Runner：",
        `1. 用一次 run_shell 调用执行 Python 命令创建 calc.py：文件里包含注释 # ${marker}，并打印标记 ${marker} 和 1 到 10 的整数和 55；然后在同一次 run_shell 命令里运行它（或紧接着再运行一次），让标准输出包含标记和 55。`,
        "2. 调用 declare_artifact 声明 calc.py（path='calc.py'，name='calc.py'），记住返回的 artifact_id。",
        `3. 用一次新的 run_shell 调用执行 Python 命令生成 report.md：这条命令的代码/命令字符串必须显式出现 calc.py，并读取或运行 calc.py；report.md 正文包含 # 报告、唯一标记 ${marker}、结果 55 和引用标记 [artifact1]；这条命令的标准输出也要打印标记和 55。`,
        "4. 调用 declare_claim：content 写一句包含 [artifact1] 的结论，claim_type='computed'，confidence='high'，locator='report.md'，cites_artifact_aliases 为 {\"artifact1\": \"<calc.py 的 artifact_id>\"}。",
        "5. 最后调用 declare_artifact 声明 report.md（path='report.md'），让 [artifact1] 引用挂到报告版本上。",
        `完成后用一句话回复，提到 ${marker} 和 55；不要输出任何 API key、token 或环境变量。`,
      ].join("\n");

      const messageResponse = await openNewDraftAndSubmit(win, modelProfileId, prompt);
      const terminal = await waitForM07SubmittedRunCompleted(
        win,
        messageResponse,
        client,
        headers,
        modelProfileId,
        M07_REAL_RUN_WAIT_MS,
        info,
      );
      sessionId = terminal.sessionId;
      runId = terminal.runId;
      expect(terminal.status, "the real model run must complete").toBe("completed");

      const runs = await m07Runs(client, headers, sessionId);
      const userRuns = runs.filter((run) => !run.automaticWake && !run.notificationDelivery);
      expect(userRuns.map((run) => run.id)).toEqual([runId]);
      const events = await runEvents(client, headers, sessionId, runId);
      expect(events.some((record) => String(runEventOf(record).type) === "run.started")).toBe(true);
      const usage = reportedModelUsage(events);
      expect(usage.input + usage.output, "the live model must report token usage").toBeGreaterThan(0);

      await patchSessionTitle(client, headers, sessionId, title);

      const calcArtifact = await waitForArtifact(client, headers, sessionId, "calc.py");
      const reportArtifact = await waitForArtifact(client, headers, sessionId, "report.md");
      const calcVersion = await latestArtifactVersion(client, headers, sessionId, calcArtifact.id);
      const reportVersion = await latestArtifactVersion(client, headers, sessionId, reportArtifact.id);
      const calcContent = await artifactContent(client, headers, sessionId, calcVersion.id);
      const reportContent = await artifactContent(client, headers, sessionId, reportVersion.id);

      // Artifact version bytes equal the workspace files and their CAS digests.
      expect(calcContent).toContain(marker);
      expect(sha256(calcContent)).toBe(calcVersion.content.hash);
      expect(await workspaceFile(client, headers, sessionId, calcVersion.sourcePath ?? "calc.py")).toBe(calcContent);
      expect(reportContent).toContain(marker);
      expect(reportContent).toContain("55");
      expect(reportContent).toContain("[artifact1]");
      expect(sha256(reportContent)).toBe(reportVersion.content.hash);
      expect(await workspaceFile(client, headers, sessionId, reportVersion.sourcePath ?? "report.md")).toBe(reportContent);
      expect(reportVersion.references ?? []).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: calcArtifact.id, kind: "artifact", label: "artifact1" }),
      ]));

      // The report's provenance names calc.py as its upstream file and carries
      // the real execution's code, log and process environment.
      const reportProvenance = await m07ApiJson<ArtifactVersionProvenance>(
        client,
        headers,
        `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(reportVersion.id)}/provenance`,
      );
      expect(reportProvenance.version.id).toBe(reportVersion.id);
      expect(reportProvenance.version.sessionId).toBe(sessionId);
      expect(reportProvenance.sourceSessionDeleted).not.toBe(true);
      expect(reportProvenance.dependencies).toEqual(expect.arrayContaining([
        expect.objectContaining({
          artifact: expect.objectContaining({ id: calcArtifact.id, name: "calc.py" }),
          version: expect.objectContaining({ id: calcVersion.id }),
        }),
      ]));
      expect(reportProvenance.code.length).toBeGreaterThan(0);
      expect(reportProvenance.code.some((item) => item.code.includes("calc.py"))).toBe(true);
      const reportLog = reportProvenance.executionLog.find((log) => log.stdout.includes(marker))
        ?? reportProvenance.executionLog[0];
      expect(reportLog, "the report version must carry an execution log").toBeDefined();
      expect(reportLog!.runId).toBeTruthy();
      expect(reportLog!.status).toBe("succeeded");
      expect(reportLog!.exitCode).toBe(0);
      expect(reportLog!.stdout).toContain(marker);
      expect(reportLog!.processEnvironment).not.toBeNull();
      expect(Object.keys(reportLog!.processEnvironment ?? {}).length).toBeGreaterThan(0);

      const calcProvenance = await m07ApiJson<ArtifactVersionProvenance>(
        client,
        headers,
        `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(calcVersion.id)}/provenance`,
      );
      expect(calcProvenance.version.id).toBe(calcVersion.id);
      expect(calcProvenance.code.some((item) => item.code.includes(marker))).toBe(true);
      expect(calcProvenance.executionLog.length).toBeGreaterThan(0);
      expect(calcProvenance.executionLog.some((log) => log.status === "succeeded")).toBe(true);
      expect(calcProvenance.executionLog.some((log) => log.processEnvironment !== null)).toBe(true);

      const trajectoryExport = await m07ApiText(
        client,
        headers,
        `/api/sessions/${encodeURIComponent(sessionId)}/trajectory/export`,
      );
      const secrets = [client.apiToken, process.env.E2E_LLM_TOKEN ?? ""];
      assertNoCredentialLeak([
        reportContent,
        calcContent,
        JSON.stringify(reportProvenance),
        JSON.stringify(calcProvenance),
        trajectoryExport,
      ], secrets);

      await win.screenshot({ path: info.outputPath("m07-rl-01-report-preview.png") });
      const { dialog } = await openCitedArtifactDialog(win, marker);
      await expect(dialog.locator(".doc-body")).toContainText(marker, { timeout: 30_000 });
      const picker = dialog.getByRole("combobox", { name: "产物版本" });
      await expect(picker).toHaveValue(calcVersion.id);
      const download = await collectDownload(win, () => dialog.getByRole("button", { name: "下载当前版本" }).click());
      expect(download.name).toBe("calc.py");
      expect(download.bytes.equals(Buffer.from(calcContent, "utf8"))).toBe(true);
      await assertProvenancePanel(dialog, marker);
      await win.screenshot({ path: info.outputPath("m07-rl-01-provenance.png") });
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // Cold restart the installed application on the same owned dataDir.
      client = await m07RelaunchClient(client, info);
      headers = headersFor(client);
      const reopened = await openM07SessionAfterRestart(client, title);
      const restored = await openCitedArtifactDialog(reopened, marker);
      await expect(restored.dialog.locator(".doc-body")).toContainText(marker, { timeout: 30_000 });
      await assertProvenancePanel(restored.dialog, marker);
      await reopened.keyboard.press("Escape");
      await expect(restored.dialog).toHaveCount(0);

      const reportAfterRestart = await latestArtifactVersion(client, headers, sessionId, reportArtifact.id);
      expect(reportAfterRestart.id).toBe(reportVersion.id);
      expect(await artifactContent(client, headers, sessionId, reportAfterRestart.id)).toBe(reportContent);
      const provenanceAfterRestart = await m07ApiJson<ArtifactVersionProvenance>(
        client,
        headers,
        `/api/sessions/${encodeURIComponent(sessionId)}/artifact-versions/${encodeURIComponent(reportVersion.id)}/provenance`,
      );
      expect(provenanceAfterRestart.version.id).toBe(reportVersion.id);
      expect(provenanceAfterRestart.version.sessionId).toBe(sessionId);
      expect(provenanceAfterRestart.dependencies).toEqual(expect.arrayContaining([
        expect.objectContaining({ artifact: expect.objectContaining({ id: calcArtifact.id }) }),
      ]));
      expect(provenanceAfterRestart.code.map((item) => item.runId)).toEqual(reportProvenance.code.map((item) => item.runId));
      expect(provenanceAfterRestart.executionLog.map((log) => log.runId))
        .toEqual(reportProvenance.executionLog.map((log) => log.runId));
      expect(provenanceAfterRestart.executionLog.some((log) => log.stdout.includes(marker))).toBe(true);

      // A sibling Session in the same Project never carries this Session's
      // artifacts, versions or messages.
      await openNewSessionThroughUi(reopened);
      const siblingId = await reopened.locator("main[data-session-id]").getAttribute("data-session-id");
      expect(siblingId).toBeTruthy();
      expect(siblingId).not.toBe(sessionId);
      expect(await m07ApiJson<ScientificArtifact[]>(
        client,
        headers,
        `/api/sessions/${encodeURIComponent(siblingId!)}/artifacts`,
      )).toEqual([]);
      const siblingTrajectory = await m07TrajectoryIndex(client, headers, siblingId!);
      expect(m07AllTrajectoryEntries(siblingTrajectory)).toEqual([]);
      const siblingUi = await uiList(await openWorkspaceArtifacts(reopened));
      expect(siblingUi.some((label) => label.includes(marker))).toBe(false);
    } finally {
      if (sessionId !== undefined && runId !== undefined) {
        await cancelM07RunIfActive(client, headers, sessionId, runId).catch(() => undefined);
      }
      try { await client.close(); } catch { /* report the primary failure */ }
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });
});
