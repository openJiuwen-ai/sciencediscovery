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
 * Installed-client M07 real-model journeys (`E2E-M07-RL-01`, `E2E-M07-RL-02`).
 *
 * Both cases drive the real Windows installed client, its embedded HyperBot
 * backend with the bundled real Runner, and the live model configured through
 * the first-run UI from `.env` / `E2E_LLM_*`. The model is asked to use the
 * product's real tools to write and execute a small script/workspace file, so
 * the provenance and trajectory records under test come from a genuine Run.
 *
 * The journeys are capability-gated: missing `.env`/`CI_ALLOW_REAL`, an
 * installed HyperBot executable, the hosted Runner shell or the bundled
 * memory-graph sidecar skip with a BLOCKED annotation. No local stub model and
 * no mocked API can stand in for these cases.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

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
  exportM07TrajectoryFrom,
  M07_REAL_RUN_WAIT_MS,
  M07_REAL_TEST_TIMEOUT_MS,
  m07AllTrajectoryEntries,
  m07ApiJson,
  m07ApiText,
  m07RelaunchClient,
  m07Runs,
  m07TrajectoryDetail,
  m07TrajectoryIndex,
  openM07SessionAfterRestart,
  openM07TrajectoryView,
  parseM07TrajectoryNdjson,
  waitForM07SubmittedRunCompleted,
  type M07TrajectoryEntry,
  type M07TrajectoryIndex,
} from "./packaged-m07-real.ts";
import { openNewDraftAndSubmit, openWorkspaceArtifacts, prepareElectronRealSession } from "./packaged-windows-real.ts";
import {
  openNewSessionThroughUi,
  stubSaveDialog,
  type PackagedClientHandle,
} from "./support.ts";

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

async function collectDownload(page: Page, action: () => Promise<void>): Promise<{ bytes: Buffer; name: string }> {
  const pending = page.waitForEvent("download");
  await action();
  const download = await pending;
  const path = await download.path();
  expect(path, "the artifact download must produce a local file").toBeTruthy();
  return { bytes: readFileSync(path!), name: download.suggestedFilename() };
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
  const summary = environment.locator("summary");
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

  /**
   * E2E-META
   * Purpose: A live model calls a real Runner tool to write a unique M07RL02 marker file and reports it; the trajectory view and exported NDJSON show the real model request, tool arguments and result belonging to the same Run, unchanged across reload, restart and another Session (E2E-M07-RL-02).
   * Steps:
   *   1. Launch the installed HyperBot client with an isolated dataDir, configure the `.env` model through first-run UI and wait for Runner shell readiness.
   *   2. Ask the live model to create marker.txt with a unique marker via run_shell, read it back and report the marker; open the trajectory view while the Run executes and wait for completion.
   *   3. Verify real model usage, the Run's model request/response and tool entries in the trajectory API and UI inspect the tool row and request inspector.
   *   4. Reload the window, then cold-restart the client and confirm entry identities and order are unchanged.
   *   5. Export the Session trajectory through the native save dialog, verify the NDJSON has one entry per indexed entry, real model/tool records, no duplicates, no credentials, and a sibling Session export remains empty and isolated.
   * Environment: Installed NSIS Windows client with embedded HyperBot stack and real Runner; isolated userData/dataDir.
   * Type: real
   * LLM: Live OpenAI-compatible model configured from `.env` (E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN).
   * WebSearch: none requested.
   * PaperSources: none requested.
   * MCP: Built-in HyperBot workspace and Runner shell tools.
   * OtherExternal: Configured live model endpoint and local bundled services only.
   * Credentials: CI_ALLOW_REAL=1 and E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN; generated local API token.
   * CostSideEffects: Billable live model calls; temporary userData/dataDir and exported NDJSON removed in finally.
   */
  test("[windows-amd64] E2E-M07-RL-02 installed real model trajectory and export belong to one Run without secrets", async ({}, info) => {
    test.setTimeout(M07_REAL_TEST_TIMEOUT_MS);
    const marker = `M07RL02-${randomUUID()}`;
    const title = `M07RL02-${marker.slice(-6)}`;
    const prepared = await prepareElectronRealSession(info);
    let client: PackagedClientHandle = prepared.client;
    let headers = headersFor(client);
    const { workRoot, modelProfileId } = prepared;
    let sessionId: string | undefined;
    let runId: string | undefined;
    try {
      let win = client.window;
      const profile: ModelProfile = await assertM07RealModelProfile(client, headers, modelProfileId);
      expect(profile.hasApiToken, "the configured real model must hold a credential").toBe(true);
      const readiness = await waitForRunnerShellReadiness({
        apiOrigin: client.apiOrigin,
        headers,
        timeoutMs: PACKAGED_L5_J5_READINESS_TIMEOUT_MS,
      });
      await info.attach("m07-rl-02-runner-shell-readiness", {
        body: JSON.stringify(readiness, null, 2),
        contentType: "application/json",
      });

      const prompt = [
        "在当前会话的 workspace 根目录用真实工具完成一个很小的任务，不要联网。",
        `唯一标记：${marker}`,
        "1. 必须用 run_shell 工具执行 Python 命令在当前 workspace 根目录创建 marker.txt，文件内容恰好是唯一标记（不要换行），命令里直接写这个标记。",
        "2. 再用一次 run_shell 调用读取并打印 marker.txt 的内容确认。",
        "3. 最后在回复里明确写出这个唯一标记。",
        "不要使用 write_file 或 edit_file；不要输出任何 API key、token 或环境变量。",
      ].join("\n");

      const messageResponse = await openNewDraftAndSubmit(win, modelProfileId, prompt);
      // Open the live trajectory while the Run is in flight; the board also
      // settles on the same recorded ledger when the Run finishes first.
      await openM07TrajectoryView(win);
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
      const usage = reportedModelUsage(events);
      expect(usage.input + usage.output, "the live model must report token usage").toBeGreaterThan(0);
      await patchSessionTitle(client, headers, sessionId, title);

      const index = await m07TrajectoryIndex(client, headers, sessionId);
      expect(index.sessionId).toBe(sessionId);
      const allEntries = m07AllTrajectoryEntries(index);
      expect(allEntries.length).toBeGreaterThan(0);
      const entryIds = allEntries.map((entry) => entry.id);
      expect(new Set(entryIds).size, "trajectory entries must not duplicate identities").toBe(entryIds.length);
      const foreignOwned = allEntries.filter((entry) => entry.requestExecutionId !== undefined
        && entry.requestExecutionId !== runId);
      expect(foreignOwned, "trajectory entries must belong to this Run").toEqual([]);
      const owned = allEntries.filter((entry) => entry.requestExecutionId === runId || entry.runId === runId);
      expect(owned.length, "the trajectory must contain entries attributed to the Run").toBeGreaterThan(0);
      const modelCompleted = allEntries.filter((entry) => entry.kind === "output" && entry.eventType === "model.completed");
      expect(modelCompleted.length, "the trajectory must record the real model response").toBeGreaterThan(0);
      expect(owned.some((entry) => entry.kind === "output" && entry.eventType === "model.completed")).toBe(true);
      expect(modelCompleted.some((entry) => (entry.usage?.input ?? 0) + (entry.usage?.output ?? 0) > 0)
        || usage.input + usage.output > 0, "the trajectory must show real model usage").toBe(true);

      const toolEntries = allEntries.filter((entry) => entry.kind === "tool");
      expect(toolEntries.length, "the trajectory must record the real tool call").toBeGreaterThan(0);
      const shellEntry = toolEntries.find((entry) => entry.label === "run_shell" || (entry.preview ?? "").includes("run_shell"));
      expect(shellEntry, "the model must have called run_shell").toBeDefined();
      const matchingTool = toolEntries.find((entry) => JSON.stringify(entry).includes(marker));
      const toolOwned = matchingTool ?? shellEntry!;
      const toolDetail = await m07TrajectoryDetail(client, headers, sessionId, toolOwned.id);
      expect(JSON.stringify(toolDetail), "the tool entry must carry the marker argument or result").toContain(marker);
      expect(JSON.stringify(toolDetail.value)).toMatch(/run_shell|marker\.txt/u);

      const contextEntry = allEntries.find((entry) => entry.contextId !== undefined);
      expect(contextEntry, "the trajectory must expose a model request context").toBeDefined();
      const contextDetail = await m07TrajectoryDetail(client, headers, sessionId, contextEntry!.id);
      expect(contextDetail.context, "the request detail must include its recorded model input").toBeDefined();
      expect(JSON.stringify(contextDetail.context?.input ?? {}), "the model request must carry the user's marker prompt")
        .toContain(marker);

      const board = win.locator(".trajectory");
      await expect(board).toBeVisible({ timeout: 30_000 });
      await expect(board.locator(".trajectory-request-dot").first()).toHaveAttribute("aria-label", /请求 1/u);
      await expect(board).toContainText(marker.slice(0, 16), { timeout: 60_000 });
      const toolRow = board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first();
      await expect(toolRow, "the trajectory board must render the run_shell tool row").toBeVisible({ timeout: 60_000 });
      await toolRow.click();
      const inspector = board.locator(".trajectory-inspector");
      await expect(inspector).toBeVisible();
      await inspector.getByRole("tab", { name: "原始 JSON" }).click();
      await expect(inspector).toContainText(marker, { timeout: 30_000 });
      await win.keyboard.press("Escape");
      await board.locator(".trajectory-request-dot").first().click();
      await expect(inspector).toBeVisible();
      await win.keyboard.press("Escape");
      await win.screenshot({ path: info.outputPath("m07-rl-02-trajectory.png") });

      // Reload: the same entry identities and order come back.
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      const reloadedRow = win.locator(".side-session-name", { hasText: title }).first();
      await expect(reloadedRow).toBeVisible({ timeout: 60_000 });
      await reloadedRow.click();
      await expect(win.locator(".task-head-title")).toHaveText(title);
      await openM07TrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText(marker.slice(0, 16), { timeout: 60_000 });
      await expect(win.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first()).toBeVisible();
      const afterReload = await m07TrajectoryIndex(client, headers, sessionId);
      expect(m07AllTrajectoryEntries(afterReload)).toEqual(allEntries);

      // Cold restart: the persisted ledger and its board are unchanged.
      client = await m07RelaunchClient(client, info);
      headers = headersFor(client);
      win = await openM07SessionAfterRestart(client, title);
      await openM07TrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText(marker.slice(0, 16), { timeout: 60_000 });
      await expect(win.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first()).toBeVisible();
      const afterRestart = await m07TrajectoryIndex(client, headers, sessionId);
      expect(m07AllTrajectoryEntries(afterRestart)).toEqual(allEntries);

      // Export the trajectory through the native save dialog into a temp file.
      const exportDir = join(workRoot, "exports");
      mkdirSync(exportDir, { recursive: true });
      const exportPath = join(exportDir, "m07-rl-02-trajectory.ndjson");
      await stubSaveDialog(client.app, exportPath);
      await client.app.evaluate(({ shell }) => {
        shell.showItemInFolder = (target: string) => {
          (globalThis as { __m07Rl02Revealed?: string }).__m07Rl02Revealed = target;
        };
      });
      await exportM07TrajectoryFrom(win, title);
      const toast = win.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" });
      await expect(toast).toBeVisible({ timeout: 60_000 });
      await toast.getByRole("button", { name: "打开文件位置" }).evaluate((el) => (el as HTMLButtonElement).click());
      await expect.poll(() => client!.app.evaluate(
        () => (globalThis as { __m07Rl02Revealed?: string }).__m07Rl02Revealed,
      )).toBe(exportPath);
      const exportedText = readFileSync(exportPath, "utf8");
      const parsed = parseM07TrajectoryNdjson(exportedText);
      expect(parsed.header.type).toBe("trajectory");
      expect(parsed.header.sessionId).toBe(sessionId);
      expect(parsed.footer.type).toBe("complete");
      expect(parsed.footer.entries).toBe(parsed.entries.length);
      expect(parsed.entries.length).toBe(allEntries.length);
      expect(parsed.entries.every((line) => line.type === "entry")).toBe(true);
      const exportedEntries = parsed.entries.map((line) => line.entry as M07TrajectoryEntry);
      const exportedIds = exportedEntries.map((entry) => entry.id);
      expect(new Set(exportedIds).size, "exported trajectory entries must not duplicate").toBe(exportedIds.length);
      expect(exportedIds).toEqual(entryIds);
      expect(exportedEntries).toEqual(allEntries);
      expect(exportedText).toContain(marker);
      expect(exportedEntries.some((entry) => entry.kind === "output" && entry.eventType === "model.completed"
        && (entry.usage?.input ?? 0) + (entry.usage?.output ?? 0) > 0), "export must carry real model usage").toBe(true);
      expect(parsed.entries.some((line) => {
        const entry = line.entry as M07TrajectoryEntry;
        return entry.kind === "tool" && JSON.stringify(line).includes(marker);
      }), "export must carry the real tool call and result").toBe(true);
      expect(exportedEntries.filter((entry) => entry.requestExecutionId !== undefined
        && entry.requestExecutionId !== runId)).toEqual([]);
      const secrets = [client.apiToken, process.env.E2E_LLM_TOKEN ?? ""];
      assertNoCredentialLeak([exportedText, JSON.stringify(afterRestart)], secrets);

      // S-15: appending a second Run keeps every old entry unchanged; the old
      // export file is byte-identical and a new export carries the addition.
      const oldExportedBytes = readFileSync(exportPath);
      await win.keyboard.press("Escape");
      const conversationToggle = win.locator(".view-toggle").getByRole("button", { name: "对话", exact: true });
      if (await conversationToggle.count() > 0) await conversationToggle.click();
      const composer = win.locator("#composer-textarea");
      await expect(composer).toBeEnabled({ timeout: 30_000 });
      await composer.fill(`继续一步：用 run_shell 读取 marker.txt 并在回复里写出同一标记 ${marker}`);
      const secondMessage = win.waitForResponse((response) => response.request().method() === "POST"
        && /\/api\/sessions\/[^/]+\/messages$/u.test(new URL(response.url()).pathname), { timeout: 60_000 });
      await composer.press("Enter");
      const secondResponse = await secondMessage;
      expect(secondResponse.status()).toBe(200);
      const secondTerminal = await waitForM07SubmittedRunCompleted(
        win, secondResponse, client, headers, modelProfileId, M07_REAL_RUN_WAIT_MS, info, new Set([runId!]),
      );
      expect(secondTerminal.status, "the appended real run must complete").toBe("completed");
      expect(secondTerminal.runId).not.toBe(runId);
      await openM07TrajectoryView(win);
      const appendedIndex = await m07TrajectoryIndex(client, headers, sessionId);
      const appendedEntries = m07AllTrajectoryEntries(appendedIndex);
      expect(appendedEntries.length).toBeGreaterThan(allEntries.length);
      expect(appendedEntries.slice(0, allEntries.length)).toEqual(allEntries);
      expect(appendedEntries.filter((entry) => entry.requestExecutionId === secondTerminal.runId).length).toBeGreaterThan(0);
      const secondExportPath = join(workRoot, "exports", "m07-rl-02-appended.ndjson");
      await stubSaveDialog(client.app, secondExportPath);
      await exportM07TrajectoryFrom(win, title);
      await expect.poll(() => existsSync(secondExportPath), { timeout: 60_000 }).toBe(true);
      await expect(win.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" }).last()).toBeVisible({ timeout: 60_000 });
      expect(readFileSync(exportPath).equals(oldExportedBytes), "the old export file must not be rewritten").toBe(true);
      const appendedExport = readFileSync(secondExportPath);
      expect(appendedExport.equals(await fetch(`${client.apiOrigin}/api/sessions/${encodeURIComponent(sessionId)}/trajectory/export`, { headers })
        .then(async (response) => { expect(response.ok).toBe(true); return Buffer.from(await response.arrayBuffer()); }))).toBe(true);
      const appendedParsed = parseM07TrajectoryNdjson(appendedExport);
      expect(appendedParsed.entries.length).toBe(appendedEntries.length);
      expect(appendedParsed.entries.map((line) => (line.entry as M07TrajectoryEntry).id))
        .toEqual(appendedEntries.map((entry) => entry.id));
      expect(appendedExport.toString("utf8").includes(marker)).toBe(true);
      assertNoCredentialLeak([appendedExport.toString("utf8"), JSON.stringify(appendedIndex)], secrets);

      // Sibling Session isolation: its trajectory is empty, the first Run's
      // entry is not addressable there and the export never names it.
      await win.keyboard.press("Escape");
      await openNewSessionThroughUi(win);
      const siblingId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
      expect(siblingId).toBeTruthy();
      expect(siblingId).not.toBe(sessionId);
      const siblingIndex: M07TrajectoryIndex = await m07TrajectoryIndex(client, headers, siblingId!);
      expect(siblingIndex.sessionId).toBe(siblingId);
      expect(m07AllTrajectoryEntries(siblingIndex)).toEqual([]);
      const forbidden = await fetch(
        `${client.apiOrigin}/api/sessions/${encodeURIComponent(siblingId!)}/trajectory/detail?id=${encodeURIComponent(entryIds[0]!)}`,
        { headers },
      );
      expect(forbidden.status).toBe(404);
      expect(exportedText.includes(String(siblingId))).toBe(false);
      await openM07TrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("这个会话还没有轨迹。", { timeout: 60_000 });
      await expect(win.locator(".trajectory")).not.toContainText(marker);
    } finally {
      if (sessionId !== undefined && runId !== undefined) {
        await cancelM07RunIfActive(client, headers, sessionId, runId).catch(() => undefined);
      }
      try { await client.close(); } catch { /* report the primary failure */ }
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });
});
