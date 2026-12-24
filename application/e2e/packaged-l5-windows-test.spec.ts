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
 * Windows Desktop Electron Client L5 Real-Model E2E Suite.
 *
 * Adapts representative L5/Release-tier scientific journeys from `test/`
 * (without modifying the original Linux specs) to run directly inside the real
 * packaged Windows Electron window (`ScienceDiscovery.exe`) against a live LLM
 * and the client's embedded HyperBot backend:
 *
 *   1. J5-statistical-analysis-and-report (from test/journey-real-request.spec.ts / J5):
 *      Natural-language statistical analysis -> Python execution -> declared Markdown deliverable in Workspace panel.
 *   2. idea-tree-water-treatment-catalyst-research (from test/journey-idea-tree-l5.spec.ts):
 *      Autonomous Idea Tree research (water-treatment Fe-Mn catalysts) -> Task panel tree & reload persistence.
 *   3. evolve-srbench-symbolic-regression (adapted from apps/desktop/e2e-real/evolve-srbench.real.spec.ts):
 *      Upload LLM-SRBench fixture to the session workspace -> ask the live LLM to write & verify `evolve_init.py` -> open Workspace panel.
 *      (Narrower Windows slice than the Linux spec: full `/evolve-design` PUCT search and candidate inspection are deferred to a follow-up PR.)
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { expect, test, type Page, type Response } from "@playwright/test";

import type { IdeaResearchSummary, SessionRun, WorkspaceUploadResult } from "../../packages/schema/src/index.ts";
import { readDeclaredArtifact } from "./declared-artifact.ts";
import { openNewDraftAndSubmit, openWorkspacePanel, prepareElectronRealSession } from "./packaged-windows-real.ts";
import {
  ensureFullAccessPermission,
  ensureModelSelectedInWindow,
  openNewSessionThroughUi,
  skipBlocked,
} from "./support.ts";
import {
  cancelPendingExecutionBlocks,
  collectRunTimeoutDiagnosticsMessage,
  formatPendingExecutionBlockFailure,
  PACKAGED_L5_J5_RUN_WAIT_MS,
  PACKAGED_L5_J5_TEST_TIMEOUT_MS,
  type RunTimeoutOutput,
  waitForRunnerShellReadiness,
} from "./packaged-l5-timeouts.ts";

const L5_WIN_TAGS = [
  "@real",
  "@category:e2e",
  "@tier:l5",
  "@os:windows",
  "@arch:amd64",
  "@model:real",
  "@sandbox:none",
] as const;

async function waitForSubmittedRunCompleted(
  win: Page,
  messageResponse: Response,
  headers: Record<string, string>,
  modelProfileId: string,
  timeoutMs: number,
  info: RunTimeoutOutput,
): Promise<{ sessionId: string; runId: string; status: string }> {
  const sessionUrl = new URL(messageResponse.url().replace(/\/messages$/u, ""));
  const sessionId = decodeURIComponent(sessionUrl.pathname.split("/").at(-1)!);
  const deadline = Date.now() + timeoutMs;
  let lastState = "waiting for session/run";
  let lastRunId: string | undefined;
  while (Date.now() < deadline) {
    // Safety net: if any governed/tool permission card appears in the live window,
    // click "允许同类操作" (or "仅允许一次") so the L5 run never stalls.
    const allowSimilar = win.getByRole("button", { name: /允许同类操作|仅允许一次/u }).first();
    if (await allowSimilar.isVisible({ timeout: 200 }).catch(() => false)) {
      await allowSimilar.click().catch(() => undefined);
    }

    // Desktop has no Runner recovery decision consumer; a pending execution
    // block would otherwise park wait_for_runner until its 10-minute timeout.
    const pendingBlocks = await cancelPendingExecutionBlocks({ sessionUrl: sessionUrl.href, headers });
    if (pendingBlocks) throw new Error(formatPendingExecutionBlockFailure(pendingBlocks));

    const runsRes = await fetch(`${sessionUrl.href}/runs`, { headers });
    if (runsRes.ok) {
      const runs = await runsRes.json() as SessionRun[];
      const run = runs.find(candidate => !candidate.automaticWake && !candidate.notificationDelivery);
      if (run) {
        expect(run.settingsSnapshot).toMatchObject({ modelId: modelProfileId, thinkingMode: "enabled", thinkingEffort: "low" });
        lastRunId = run.id;
        lastState = `${run.status}${run.error ? `: ${run.error}` : ""}`;
        if (["completed", "failed", "cancelled", "interrupted"].includes(run.status)) {
          return { sessionId, runId: run.id, status: run.status };
        }
      }
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  const pendingAtTimeout = await cancelPendingExecutionBlocks({ sessionUrl: sessionUrl.href, headers });
  const timeoutMessage = await collectRunTimeoutDiagnosticsMessage({
    headers,
    lastRunId,
    lastState,
    ...(pendingAtTimeout ? { pendingBlock: pendingAtTimeout.blocks[0] } : {}),
    output: info,
    screenshot: async (path) => { await win.screenshot({ path }); },
    sessionUrl: sessionUrl.href,
    timeoutMs,
  });
  if (pendingAtTimeout) {
    throw new Error(`${formatPendingExecutionBlockFailure(pendingAtTimeout)}; ${timeoutMessage}`);
  }
  throw new Error(timeoutMessage);
}

test.describe("packaged-electron-l5 (windows-amd64)", { tag: [...L5_WIN_TAGS] }, () => {
  /**
   * E2E-META
   * Purpose: Adapted from J5 (test/journey-real-request.spec.ts) — wait for managed Runner/Shell readiness, then drive the real Windows Electron window with a live LLM to compute statistics in Python and deliver a declared stat-report.md Markdown artifact in the workspace panel.
   * Steps:
   *   1. Launch the packaged Windows Electron client with isolated userData and register the live LLM and set thinking mode/effort to enabled/low in Settings UI.
   *   2. Wait in a bounded way for the embedded Runner managed Shell readiness (capability/setup diagnostics on failure), then click 新建会话 in the real Electron window, type a statistical analysis prompt into #composer-textarea, and press Enter.
   *   3. Wait for the live Run to finish (failing fast and cancelling any pending execution block with operationId diagnostics), open the Workspace panel in the Electron window, assert the declared stat-report.md artifact exists with readable non-empty Markdown content via the packaged client API, and verify the Settings UI survives reload.
   * Environment: Packaged Windows Electron client (ScienceDiscovery.exe) with embedded HyperBot stack and live LLM.
   * Type: real
   * LLM: Live OpenAI-compatible model configured by E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: Built-in HyperBot workspace/code execution tools.
   * OtherExternal: Configured live LLM endpoint.
   * Credentials: CI_ALLOW_REAL=1, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * CostSideEffects: Billable live LLM calls; isolated temporary userData and dataDir removed in finally.
   */
  test("J5-statistical-analysis-and-report", async ({}, info) => {
    test.setTimeout(PACKAGED_L5_J5_TEST_TIMEOUT_MS);
    const { client, headers, workRoot, modelProfileId } = await prepareElectronRealSession(info);

    try {
      const win = client.window;
      const readiness = await waitForRunnerShellReadiness({
        apiOrigin: client.apiOrigin,
        headers,
      });
      await info.attach("runner-shell-readiness", {
        body: JSON.stringify(readiness, null, 2),
        contentType: "application/json",
      });
      await win.screenshot({ path: info.outputPath("j5-statistical-analysis-01-loaded.png") });

      const messageResponse = await openNewDraftAndSubmit(
        win,
        modelProfileId,
        "请用 Python 生成一组 12 个模拟催化转化率测量值，计算均值和标准差，并将简明结果写入 stat-report.md 作为产物交付。不要联网搜索。",
      );

      const terminal = await waitForSubmittedRunCompleted(win, messageResponse, headers, modelProfileId, PACKAGED_L5_J5_RUN_WAIT_MS, info);
      expect(terminal.status).toBe("completed");
      await win.screenshot({ path: info.outputPath("j5-statistical-analysis-02-replied.png") });

      // Open Workspace panel in the real Electron window and verify the declared stat-report.md artifact.
      await openWorkspacePanel(win);
      await win.screenshot({ path: info.outputPath("j5-statistical-analysis-03-workspace.png") });

      const declaredReport = await readDeclaredArtifact({
        apiOrigin: client.apiOrigin,
        artifactName: "stat-report.md",
        headers,
        sessionId: terminal.sessionId,
      });
      expect(declaredReport.artifactName).toMatch(/(?:^|\/)stat-report\.md$/u);
      expect(declaredReport.content.trim().length).toBeGreaterThan(0);

      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.getByRole("button", { name: "设置", exact: true })).toBeVisible({ timeout: 20_000 });
      await win.screenshot({ path: info.outputPath("j5-statistical-analysis-04-reloaded.png") });
    } finally {
      await client.close();
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });

  /**
   * E2E-META
   * Purpose: Adapted from test/journey-idea-tree-l5.spec.ts — launch an autonomous Idea Tree research (water-treatment Fe-Mn catalysts) from the real Windows Electron UI and verify the Idea Tree card and Task panel render and persist across reload.
   * Steps:
   *   1. Launch the packaged Windows Electron client and register the live LLM and set thinking mode/effort to enabled/low in Settings UI.
   *   2. Click 新建会话 in the Electron window and submit the water-treatment catalyst Idea Tree research prompt.
   *   3. Verify an Idea Tree research is created via the live API and surfaces in the Electron window, then reload and verify persistence.
   * Environment: Packaged Windows Electron client (ScienceDiscovery.exe) with embedded HyperBot + Evolve stack and live LLM.
   * Type: real
   * LLM: Live OpenAI-compatible model configured by E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: Built-in HyperBot Idea Tree tools.
   * OtherExternal: Configured live LLM endpoint.
   * Credentials: CI_ALLOW_REAL=1, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * CostSideEffects: Billable live LLM calls for Idea Tree exploration; temporary dirs removed in finally.
   */
  test("idea-tree-water-treatment-catalyst-research", async ({}, info) => {
    test.setTimeout(900_000);
    const { client, headers, workRoot, modelProfileId } = await prepareElectronRealSession(info);

    try {
      const win = client.window;
      await win.screenshot({ path: info.outputPath("idea-tree-water-treatment-01-loaded.png") });

      const objective = "探索用于近中性水处理的低成本铁锰催化剂（考虑活性、回收与溶出），不要检索文献，区分假设与证据。";
      await openNewSessionThroughUi(win);
      await expect(win.getByRole("heading", { name: "ScienceDiscovery" })).toBeVisible({ timeout: 15_000 });

      const composer = win.locator("#composer-textarea");
      await expect(composer).toBeVisible({ timeout: 20_000 });
      await expect(composer).toBeEnabled({ timeout: 30_000 });
      await ensureModelSelectedInWindow(win, modelProfileId);
      await ensureFullAccessPermission(win);

      // Follow the product /idea-tree command path (mirrors journey-idea-tree-l5.real.spec.ts):
      // first click seeds the command and opens the parameters dialog; second click submits.
      const sendBtn = win.getByRole("button", { name: "发送", exact: true });
      await composer.click();
      await composer.fill(`/idea-tree ${objective}`);
      await expect(sendBtn).toBeEnabled({ timeout: 20_000 });
      await sendBtn.click();

      const parameters = win.getByRole("dialog", { name: /^(Idea Tree parameters|研究思路树参数)$/ });
      await expect(parameters).toBeVisible({ timeout: 20_000 });
      await parameters.getByRole("button", { name: /^(Confirm|确定)$/, exact: true }).click();
      await expect(parameters).toBeHidden({ timeout: 20_000 });
      await expect(win.locator(".composer-command-text")).toHaveText("/idea-tree", { timeout: 20_000 });
      await expect(composer).toHaveValue(objective, { timeout: 20_000 });

      const messageResponsePromise = win.waitForResponse(response =>
        response.request().method() === "POST"
          && /\/api\/sessions\/[^/]+\/messages$/.test(new URL(response.url()).pathname),
      { timeout: 60_000 });
      await sendBtn.click();
      const messageResponse = await messageResponsePromise;
      expect(messageResponse.status()).toBe(200);

      const terminal = await waitForSubmittedRunCompleted(win, messageResponse, headers, modelProfileId, 600_000, info);
      expect(terminal.status).toBe("completed");
      await win.screenshot({ path: info.outputPath("idea-tree-water-treatment-02-after-submit.png") });

      // Poll until a real Idea Tree research record exists for this session (HTTP 200 with items: [] must fail).
      const researchUrl = `${client.apiOrigin}/api/sessions/${terminal.sessionId}/idea-tree/research`;
      let researchId = "";
      let researchStatus = "";
      await expect.poll(async () => {
        const res = await fetch(researchUrl, { headers });
        if (!res.ok) return "";
        const body = await res.json() as { items?: IdeaResearchSummary[] };
        const created = body.items?.[0];
        if (!created?.research?.id) return "";
        researchId = created.research.id;
        researchStatus = created.research.status;
        return researchId;
      }, { timeout: 120_000, intervals: [1_000, 2_000, 5_000], message: "expected /idea-tree to create a research record" }).toBeTruthy();
      expect(researchStatus).toBeTruthy();

      const ideaCard = win.locator(".idea-run-card");
      const ideaPanel = win.getByRole("region", { name: /^(Idea Tree research|研究思路树)$/ });
      await expect(ideaCard).toBeVisible({ timeout: 30_000 });
      await ideaCard.click();
      await expect(ideaPanel).toBeVisible({ timeout: 30_000 });
      await win.screenshot({ path: info.outputPath("idea-tree-water-treatment-03-panel.png") });

      // Reload and assert both API record and UI card/panel persist.
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.getByRole("button", { name: "设置", exact: true })).toBeVisible({ timeout: 20_000 });
      const reloadedRes = await fetch(researchUrl, { headers });
      expect(reloadedRes.ok).toBe(true);
      const reloadedBody = await reloadedRes.json() as { items?: IdeaResearchSummary[] };
      expect(reloadedBody.items?.some((item) => item.research.id === researchId)).toBe(true);
      await expect(ideaCard).toBeVisible({ timeout: 30_000 });
      await ideaCard.click();
      await expect(ideaPanel).toBeVisible({ timeout: 30_000 });
      await win.screenshot({ path: info.outputPath("idea-tree-water-treatment-04-reloaded.png") });
    } finally {
      await client.close();
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });

  /**
   * E2E-META
   * Purpose: Narrowed Windows slice adapted from apps/desktop/e2e-real/evolve-srbench.real.spec.ts — upload the LLM-SRBench dataset to a real Windows Electron Session workspace, ask the live LLM to draft and verify `evolve_init.py`, and confirm the workspace panel opens. (Full `/evolve-design` PUCT search, candidate inspection, and reload assertions are deferred to a follow-up PR.)
   * Steps:
   *   1. Launch the packaged Windows Electron client, register the live LLM, and verify the SRBench fixture file exists.
   *   2. Create a Session, upload `lsr_transform_i.34.1_2_0.json` to the workspace and verify upload completes (`.attach-card.is-uploaded`).
   *   3. Submit the `evolve_init.py` task to the same Session, wait for the Run to complete, and open the Workspace panel.
   * Environment: Packaged Windows Electron client (ScienceDiscovery.exe) with embedded HyperBot + Evolve stack and live LLM.
   * Type: real
   * LLM: Live OpenAI-compatible model configured by E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: Built-in HyperBot workspace & code execution tools.
   * OtherExternal: Configured live LLM endpoint.
   * Credentials: CI_ALLOW_REAL=1, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * CostSideEffects: Billable live LLM calls; isolated temporary userData and dataDir removed in finally.
   */
  test("evolve-srbench-symbolic-regression", async ({}, info) => {
    test.setTimeout(900_000);
    const fixturePath = resolve("test/fixtures/srbench/lsr_transform_i.34.1_2_0.json");
    if (!existsSync(fixturePath)) {
      skipBlocked(info, `missing SRBench fixture: ${fixturePath}`);
    }

    const { client, headers, workRoot, modelProfileId } = await prepareElectronRealSession(info);

    try {
      const win = client.window;
      await win.screenshot({ path: info.outputPath("evolve-srbench-01-loaded.png") });

      // Upload SRBench fixture into the draft session before submitting the prompt.
      const srbenchBytes = readFileSync(fixturePath);
      expect(srbenchBytes.byteLength).toBeGreaterThan(0);

      let uploadSession: string | undefined;
      let uploadedPath: string | undefined;
      const messageResponse = await openNewDraftAndSubmit(
        win,
        modelProfileId,
        "请基于已上传到当前 workspace 的 LLM-SRBench 数据文件 lsr_transform_i.34.1_2_0.json（输入变量 omega, c, v）设计一个简洁的符号回归初始程序与评估脚本，写入 workspace 下的 evolve_init.py 并验证运行，不要联网下载。",
        async () => {
          const uploaded = win.waitForResponse(response =>
            response.request().method() === "POST"
              && /^\/api\/sessions\/[^/]+\/workspace\/upload$/.test(new URL(response.url()).pathname),
          { timeout: 30_000 });
          const [uploadResponse] = await Promise.all([
            uploaded,
            win.locator(".composer-file-input").setInputFiles(fixturePath),
          ]);
          expect(uploadResponse.ok(), "SRBench fixture upload must succeed").toBe(true);
          const result = await uploadResponse.json() as WorkspaceUploadResult;
          const file = result.uploaded.find(item => item.originalName === "lsr_transform_i.34.1_2_0.json");
          if (!file?.path || file.status === "failed") {
            throw new Error("Uploaded SRBench fixture is missing from the session workspace");
          }
          uploadedPath = file.path;
          uploadSession = new URL(uploadResponse.url()).pathname.replace(/\/workspace\/upload$/u, "");
          await expect(win.locator(".attach-card.is-failed")).toHaveCount(0);
          await expect(win.locator(".attach-card.is-uploaded").filter({ hasText: "lsr_transform_i.34.1_2_0.json" }).first()).toBeVisible({ timeout: 20_000 });
        },
      );
      const sessionPath = new URL(messageResponse.url()).pathname.replace(/\/messages$/u, "");
      expect(sessionPath, "The prompt must be submitted to the session that owns the SRBench fixture").toBe(uploadSession);

      const terminal = await waitForSubmittedRunCompleted(win, messageResponse, headers, modelProfileId, 600_000, info);
      expect(terminal.status).toBe("completed");
      await win.screenshot({ path: info.outputPath("evolve-srbench-02-completed.png") });

      await openWorkspacePanel(win);
      const sessionBase = `${client.apiOrigin}/api/sessions/${encodeURIComponent(terminal.sessionId)}`;
      const storedFixture = await fetch(`${sessionBase}/file?path=${encodeURIComponent(uploadedPath!)}`, { headers });
      expect(storedFixture.ok, `uploaded SRBench fixture must be readable in the session workspace (HTTP ${storedFixture.status})`).toBe(true);
      expect(Buffer.from(await storedFixture.arrayBuffer()).equals(srbenchBytes), "uploaded SRBench fixture bytes must match").toBe(true);
      const produced = await fetch(`${sessionBase}/file?path=${encodeURIComponent("evolve_init.py")}`, { headers });
      expect(produced.ok, `evolve_init.py must exist in the session workspace (HTTP ${produced.status})`).toBe(true);
      expect((await produced.text()).trim().length).toBeGreaterThan(0);
      await win.screenshot({ path: info.outputPath("evolve-srbench-03-workspace.png") });
    } finally {
      await client.close();
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });
});
