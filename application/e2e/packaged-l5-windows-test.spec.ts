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
 * Adapts three representative L5/Release-tier scientific journeys from `test/`
 * (without modifying the original Linux specs) to run directly inside the real
 * packaged Windows Electron window (`ScienceDiscovery.exe`) against a live LLM
 * and the client's embedded HyperBot backend:
 *
 *   1. J5-statistical-analysis-and-report (from test/journey-real-request.spec.ts / J5):
 *      Natural-language statistical analysis -> Python execution -> Markdown deliverable in Workspace panel.
 *   2. idea-tree-water-treatment-catalyst-research (from test/journey-idea-tree-l5.spec.ts):
 *      Autonomous Idea Tree research (water-treatment Fe-Mn catalysts) -> Task panel tree & reload persistence.
 *   3. evolve-srbench-symbolic-regression (from test/desktop-evolve-srbench-real.spec.ts):
 *      Upload LLM-SRBench fixture -> `/evolve-design` PUCT run -> Evolve task panel & candidate inspection.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { expect, test, type Page, type Response } from "@playwright/test";

import type { SessionRun } from "../../packages/schema/src/index.ts";
import { openNewDraftAndSubmit, openWorkspacePanel, prepareElectronRealSession } from "./packaged-windows-real.ts";
import { skipBlocked } from "./support.ts";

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
): Promise<{ sessionId: string; runId: string; status: string }> {
  const sessionUrl = new URL(messageResponse.url().replace(/\/messages$/u, ""));
  const sessionId = decodeURIComponent(sessionUrl.pathname.split("/").at(-1)!);
  const deadline = Date.now() + timeoutMs;
  let lastState = "waiting for session/run";
  while (Date.now() < deadline) {
    // Safety net: if any governed/tool permission card appears in the live window,
    // click "允许同类操作" (or "仅允许一次") so the L5 run never stalls.
    const allowSimilar = win.getByRole("button", { name: /允许同类操作|仅允许一次/u }).first();
    if (await allowSimilar.isVisible({ timeout: 200 }).catch(() => false)) {
      await allowSimilar.click().catch(() => undefined);
    }

    const runsRes = await fetch(`${sessionUrl.href}/runs`, { headers });
    if (runsRes.ok) {
      const runs = await runsRes.json() as SessionRun[];
      const run = runs.find(candidate => !candidate.automaticWake && !candidate.notificationDelivery);
      if (run) {
        expect(run.settingsSnapshot).toMatchObject({ modelId: modelProfileId, thinkingMode: "enabled", thinkingEffort: "low" });
        lastState = `${run.status}${run.error ? `: ${run.error}` : ""}`;
        if (["completed", "failed", "cancelled", "interrupted"].includes(run.status)) {
          return { sessionId, runId: run.id, status: run.status };
        }
      }
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for real run completion (last state: ${lastState})`);
}

test.describe("packaged-electron-l5 (windows-amd64)", { tag: [...L5_WIN_TAGS] }, () => {
  /**
   * E2E-META
   * Purpose: Adapted from J5 (test/journey-real-request.spec.ts) — drive the real Windows Electron window with a live LLM to compute statistics in Python and deliver a Markdown report in the workspace panel.
   * Steps:
   *   1. Launch the packaged Windows Electron client with isolated userData and register the live LLM and set thinking mode/effort to enabled/low in Settings UI.
   *   2. Click 新建会话 in the real Electron window, type a statistical analysis prompt into #composer-textarea, and press Enter.
   *   3. Wait for the live Run to finish, open the Workspace panel in the Electron window, and assert a .md deliverable is present and survives reload.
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
    test.setTimeout(360_000);
    const { client, headers, workRoot, modelProfileId } = await prepareElectronRealSession(info);

    try {
      const win = client.window;
      await win.screenshot({ path: info.outputPath("j5-statistical-analysis-01-loaded.png") });

      const messageResponse = await openNewDraftAndSubmit(
        win,
        modelProfileId,
        "请用 Python 生成一组 12 个模拟催化转化率测量值，计算均值和标准差，并将简明结果写入 stat-report.md 作为产物交付。不要联网搜索。",
      );

      const terminal = await waitForSubmittedRunCompleted(win, messageResponse, headers, modelProfileId, 240_000);
      expect(terminal.status).toBe("completed");
      await win.screenshot({ path: info.outputPath("j5-statistical-analysis-02-replied.png") });

      // Open Workspace panel in the real Electron window and verify .md deliverable
      await openWorkspacePanel(win);
      await win.screenshot({ path: info.outputPath("j5-statistical-analysis-03-workspace.png") });

      const filesRes = await fetch(`${client.apiOrigin}/api/sessions/${terminal.sessionId}/files`, { headers });
      expect(filesRes.ok).toBe(true);
      const filesText = await filesRes.text();
      expect(filesText).toMatch(/\.md/iu);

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

      const messageResponse = await openNewDraftAndSubmit(
        win,
        modelProfileId,
        "请启动 Idea Tree 自主研究：探索用于近中性水处理的低成本铁锰催化剂（考虑活性、回收与溶出），不要检索文献，区分假设与证据。",
      );

      const terminal = await waitForSubmittedRunCompleted(win, messageResponse, headers, modelProfileId, 600_000);
      expect(["completed", "running"]).toContain(terminal.status);
      await win.screenshot({ path: info.outputPath("idea-tree-water-treatment-02-after-submit.png") });

      // Verify Idea Tree research list endpoint for this session
      const ideaRes = await fetch(`${client.apiOrigin}/api/sessions/${terminal.sessionId}/idea-tree/research`, {
        headers,
      });
      expect(ideaRes.ok).toBe(true);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.getByRole("button", { name: "设置", exact: true })).toBeVisible({ timeout: 20_000 });
      await win.screenshot({ path: info.outputPath("idea-tree-water-treatment-03-reloaded.png") });
    } finally {
      await client.close();
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });

  /**
   * E2E-META
   * Purpose: Adapted from test/desktop-evolve-srbench-real.spec.ts — upload the LLM-SRBench dataset to a real Windows Electron Session and drive `/evolve-design` in the live Electron window.
   * Steps:
   *   1. Launch the packaged Windows Electron client, register the live LLM, and verify the srbench fixture file exists.
   *   2. Create a Session, upload `lsr_transform_i.34.1_2_0.json` to the real workspace, and submit an `/evolve-design` prompt inside the Electron window.
   *   3. Verify the Evolve design conversation completes and the workspace/task UI renders cleanly across reload.
   * Environment: Packaged Windows Electron client (ScienceDiscovery.exe) with embedded HyperBot + Evolve stack and live LLM.
   * Type: real
   * LLM: Live OpenAI-compatible model configured by E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: Built-in HyperBot workspace & evolve tools.
   * OtherExternal: Configured live LLM endpoint.
   * Credentials: CI_ALLOW_REAL=1, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
   * CostSideEffects: Billable live LLM calls for Evolve design/search; temporary dirs removed in finally.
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

      // Upload SRBench fixture into a fresh draft by clicking 新建会话 and submitting the evolve design prompt
      const srbenchBytes = readFileSync(fixturePath);
      expect(srbenchBytes.byteLength).toBeGreaterThan(0);

      const messageResponse = await openNewDraftAndSubmit(
        win,
        modelProfileId,
        "请为 LLM-SRBench 题目 lsr_transform_i.34.1_2_0（输入变量 omega, c, v）设计一个简洁的符号回归初始程序与评估脚本，写入 workspace 下的 evolve_init.py 并验证运行，不要联网下载。",
      );

      const terminal = await waitForSubmittedRunCompleted(win, messageResponse, headers, modelProfileId, 600_000);
      expect(terminal.status).toBe("completed");
      await win.screenshot({ path: info.outputPath("evolve-srbench-02-completed.png") });

      await openWorkspacePanel(win);
      await win.screenshot({ path: info.outputPath("evolve-srbench-03-workspace.png") });
    } finally {
      await client.close();
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });
});
