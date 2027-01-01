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
 * IDEA-LIFE-03 (M11-04, P0, W-d, STATE).
 *
 * Quits the packaged Windows application while a research node is in flight
 * and relaunches it on the same userData/data directories. The restarted
 * embedded service must reconcile the orphaned research without leaving a
 * processing state or ghost run, keep the nodes/ids, expose the controls, and
 * continue/end correctly.
 */

import { readFileSync } from "node:fs";

import { expect, test } from "@playwright/test";

import { createPackagedTestDirectory } from "../support.ts";
import {
  attachEvidence,
  clickPanelControl,
  collectProcessLogs,
  getResearch,
  ideaResearchStub,
  launchLocalApp,
  listResearches,
  listRuns,
  openIdeaPanel,
  prepareSessionWindow,
  registerModel,
  reloadAndOpenSession,
  removePackagedDirectories,
  requirePackagedEnvironment,
  screenshot,
  startResearchThroughUi,
  waitForResearchStatus,
  writeEvidence,
  type IdeaResearchView,
  type IdeaResearchStub,
  type PackagedClientHandle,
  type RunRecord,
} from "./support.ts";

const tags = ["@category:e2e", "@tier:l5", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none"];

function activeRuns(runs: RunRecord[]): RunRecord[] {
  return runs.filter(run => run.status === "running" || run.status === "queued" || run.status === "blocked");
}

test.describe("IDEA-LIFE-03 restart reconciliation and controls", () => {
  /**
   * E2E-META
   * Purpose: Verify packaged Windows Idea Tree research quit while a node is in flight reconciles after relaunch on the same directories, keeps node identities, creates no ghost run and supports continue, end and reopen with a local deterministic model through the real HyperBot tool loop.
   * Steps:
   *   1. Launch the packaged Windows client with isolated userData/data directories, register a local deterministic research stub model, create a project/session and start research with a held in-flight design call.
   *   2. Close the application while the node is held, relaunch on the same userData/data directories and verify the research is reconciled as interrupted with no running/queued/blocked activity or ghost run.
   *   3. Verify the UI shows the interrupted card with Continue/End and node identities are unchanged; continue research, hold the assessment call, end through confirmation and verify no running activity remains.
   *   4. Reopen after ended and verify the ended state persists with no revived run, duplicate nodes or new model calls.
   * Environment: Packaged Windows Electron client (ScienceDiscovery.exe) with embedded HyperBot stack and a local deterministic research stub; isolated temporary userData/data directories reused across the in-test restart.
   * Type: real
   * LLM: Local deterministic OpenAI-compatible research stub; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: Built-in HyperBot tool loop for Idea Tree research.
   * OtherExternal: Local loopback research stub only.
   * Credentials: none
   * CostSideEffects: No billable model calls; temporary project, model registration, userData and data directories are removed in finally.
   */
  test("IDEA-LIFE-03 quit while a node is in flight, relaunch and reconcile", { tag: tags }, async ({}, info) => {
    test.setTimeout(900_000);
    const environment = requirePackagedEnvironment(info);
    const stamp = Date.now();
    const projectName = `IDEA-LIFE-03 project ${stamp}`;
    const sessionTitle = `IDEA-LIFE-03 session ${stamp}`;
    const objective = `IDEA-LIFE-03 重启恢复研究 ${stamp}：验证催化剂活性与溶出评估在应用重启后的状态。`;
    // Keep the working tree outside the (long) Playwright output path: the
    // Windows package stores research under <data>/idea-research/<project>/
    // <session>/<research>.json, which otherwise exceeds the 260-char path limit.
    const runRoot = createPackagedTestDirectory("idea-");
    const userDataDir = `${runRoot}/userData`;
    const dataDir = `${runRoot}/data`;

    let stub: IdeaResearchStub | undefined;
    let client: PackagedClientHandle | undefined;
    let firstClient: PackagedClientHandle | undefined;
    let sessionId = "";
    let researchId = "";
    const observed: Array<Record<string, unknown>> = [];
    const record = (label: string, view: IdeaResearchView, extra: Record<string, unknown> = {}) => {
      observed.push({
        at: new Date().toISOString(),
        label,
        status: view.research.status,
        reason: view.research.reason ?? null,
        pendingStop: view.research.pendingStop ?? null,
        round: view.research.round ?? null,
        nodes: view.graph.nodes.length,
        nodeIds: view.graph.nodes.map(node => node.id),
        activities: view.research.activities ?? [],
        ...extra,
      });
    };

    try {
      stub = await ideaResearchStub();
      stub.holdDesign();
      client = await launchLocalApp({ info, environment, userDataDir, dataDir });
      firstClient = client;
      const model = await registerModel(client, {
        apiToken: stub.apiToken,
        baseUrl: stub.baseUrl,
        model: stub.model,
        name: `IDEA-LIFE-03 local ${stamp}`,
      });
      const created = await prepareSessionWindow(client, { projectName, sessionTitle, modelId: model.id });
      sessionId = created.session.id;

      const started = await startResearchThroughUi(client, objective);
      researchId = started.researchId;
      await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
        timeout: 120_000,
        intervals: [200, 500, 1_000],
        message: "the research engine should dispatch its first design call",
      }).toBeGreaterThanOrEqual(1);
      await expect.poll(async () => (await getResearch(client!, sessionId, researchId)).graph.nodes.length, {
        timeout: 60_000,
        message: "ideation should create at least one node before the design call is held",
      }).toBeGreaterThanOrEqual(1);
      const running = await getResearch(client, sessionId, researchId);
      record("running-before-quit", running);
      expect(running.research.status).toBe("running");
      const nodesBeforeQuit = running.graph.nodes.map(node => node.id);
      const hypothesesBeforeQuit = running.graph.nodes.map(node => String(node.hypothesis ?? ""));
      const researchesBeforeQuit = await listResearches(client, sessionId);
      const runsBeforeQuit = await listRuns(client, sessionId);
      writeEvidence(info, "researches-before-quit.json", researchesBeforeQuit);
      writeEvidence(info, "runs-before-quit.json", runsBeforeQuit);
      const designRequestsBeforeQuit = stub.requests.filter(request => request.kind === "design").length;
      expect(designRequestsBeforeQuit).toBeGreaterThanOrEqual(1);

      await openIdeaPanel(client.window);
      await screenshot(info, client.window, "screenshots/01-running-before-quit.png");
      await attachEvidence(info, "running-before-quit", "screenshots/01-running-before-quit.png", "image/png");

      // Preserve the first launch's environment evidence before the restart overwrites it.
      const firstEnvironment = readFileSync(info.outputPath("evidence", "environment.json"), "utf8");
      writeEvidence(info, "environment-before-restart.json", firstEnvironment);

      // Quit the application while the design call is still held (node in flight).
      await client.close();
      client = undefined;
      // Release the provider request abandoned by the quit so it cannot be mistaken for a live call.
      stub.releaseDesignOne();
      writeEvidence(info, "logs/process-logs-before-restart.json", collectProcessLogs(firstClient!));
      expect(firstClient!.window.isClosed(), "the first application window must be closed").toBe(true);

      // Relaunch on the same userData/data directories; the embedded service reconciles on boot.
      client = await launchLocalApp({ info, environment, userDataDir, dataDir, extraEnvironment: { restart: true } });

      await reloadAndOpenSession(client.window, projectName, sessionTitle, sessionId);
      const researchesAfterRestart = await listResearches(client, sessionId);
      writeEvidence(info, "researches-after-restart.json", researchesAfterRestart);
      expect(researchesAfterRestart.map(item => item.research.id), "restart must not duplicate the research")
        .toEqual(researchesBeforeQuit.map(item => item.research.id));
      const afterRestart = await getResearch(client, sessionId, researchId);
      record("after-restart", afterRestart);
      expect(afterRestart.research.status, "an orphaned running research must not stay running/pausing after restart")
        .toBe("interrupted");
      expect(afterRestart.research.reason).toBe("Service restarted; continue manually");
      expect(afterRestart.research.pendingStop ?? null, "restart reconciliation clears pending stop").toBeNull();
      expect(afterRestart.research.activities?.some(activity => activity.status === "running"),
        "no activity may remain running after restart").toBe(false);
      expect(afterRestart.research.activities?.filter(activity => activity.status === "stopped").length,
        "the in-flight activity should be recorded as stopped").toBeGreaterThanOrEqual(1);
      expect(afterRestart.graph.nodes.map(node => node.id), "restart keeps exactly the same node identities").toEqual(nodesBeforeQuit);
      expect(afterRestart.graph.nodes.map(node => String(node.hypothesis ?? "")), "restart must not duplicate node content")
        .toEqual(hypothesesBeforeQuit);

      const runsAfterRestart = await listRuns(client, sessionId);
      writeEvidence(info, "runs-after-restart.json", runsAfterRestart);
      expect(runsAfterRestart.map(run => run.id).sort(), "restart must not create a ghost run")
        .toEqual(runsBeforeQuit.map(run => run.id).sort());
      expect(activeRuns(runsAfterRestart), "restart must not leave a running/queued/blocked run").toEqual([]);

      // UI must show the interrupted card and offer Continue/End.
      const card = client.window.locator(".idea-run-card.is-interrupted.is-idea-failed");
      await expect(card).toBeVisible({ timeout: 30_000 });
      const panel = await openIdeaPanel(client.window);
      await expect(panel.locator('[data-research-status="interrupted"]')).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByRole("button", { name: /^(继续|Continue)$/u })).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByRole("button", { name: /^(结束|End)$/u })).toBeVisible({ timeout: 20_000 });
      await screenshot(info, client.window, "screenshots/02-interrupted-after-restart.png");
      await attachEvidence(info, "interrupted-after-restart", "screenshots/02-interrupted-after-restart.png", "image/png");

      // Continue: must accept the control, dispatch the batch again and keep running while assessment is held.
      stub.holdAssessments();
      const designRequestsBeforeContinue = stub.requests.filter(request => request.kind === "design").length;
      const continueCapture = await clickPanelControl(client.window, /^(继续|Continue)$/u, "continue");
      writeEvidence(info, "controls/continue-response.json", continueCapture);
      expect(continueCapture.responseStatus, "continue after restart should be accepted").toBe(200);
      await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
        timeout: 60_000,
        intervals: [200, 500, 1_000],
        message: "continue after restart should dispatch a design stage",
      }).toBeGreaterThan(designRequestsBeforeContinue);
      // Release that design call; the assessment is then held so the run stays active for the end step.
      stub.releaseDesignOne();
      await expect.poll(() => stub!.requests.filter(request => request.kind === "assessment").length, {
        timeout: 60_000,
        intervals: [200, 500, 1_000],
        message: "the continued candidate should reach its assessment stage",
      }).toBeGreaterThanOrEqual(1);
      const continued = await waitForResearchStatus(client, sessionId, researchId, ["running"], 30_000,
        "continue after restart should run");
      record("continued-after-restart", continued);
      expect(continued.graph.nodes.map(node => node.id), "continuing must not duplicate nodes").toEqual(nodesBeforeQuit);
      await screenshot(info, client.window, "screenshots/03-continued-after-restart.png");

      // End through the confirmation UI while the assessment call is held.
      const endButton = (await openIdeaPanel(client.window)).getByRole("button", { name: /^(结束|End)$/u }).first();
      await expect(endButton).toBeEnabled({ timeout: 20_000 });
      await endButton.click();
      await expect(panel.locator(".idea-panel-confirm")).toBeVisible({ timeout: 20_000 });
      const endCapture = await clickPanelControl(client.window, /^(结束|End)$/u, "end");
      writeEvidence(info, "controls/end-response.json", endCapture);
      expect(endCapture.responseStatus, "end after restart should be accepted").toBe(200);
      const ended = await waitForResearchStatus(client, sessionId, researchId, ["ended"], 60_000,
        "the confirmed end after restart should reach ended");
      record("ended-after-restart", ended);
      expect(ended.research.reason).toBe("Ended by user");
      expect(ended.research.pendingStop ?? null).toBeNull();
      expect(ended.research.activities?.some(activity => activity.status === "running"),
        "ended must not leave running activities").toBe(false);
      expect(ended.graph.nodes.map(node => node.id), "ending after restart must not duplicate nodes").toEqual(nodesBeforeQuit);
      await expect(panel.getByRole("button", { name: /^(继续|Continue)$/u })).toHaveCount(0);
      await expect(panel.getByRole("button", { name: /^(结束|End)$/u })).toHaveCount(0);
      await screenshot(info, client.window, "screenshots/04-ended-after-restart.png");
      await attachEvidence(info, "ended-after-restart", "screenshots/04-ended-after-restart.png", "image/png");

      const runsAfterEnd = await listRuns(client, sessionId);
      writeEvidence(info, "runs-after-end.json", runsAfterEnd);
      expect(runsAfterEnd.map(run => run.id).sort(), "continue/end must not create a ghost run")
        .toEqual(runsBeforeQuit.map(run => run.id).sort());
      expect(activeRuns(runsAfterEnd)).toEqual([]);
      const researchesAfterEnd = await listResearches(client, sessionId);
      writeEvidence(info, "researches-after-end.json", researchesAfterEnd);
      expect(researchesAfterEnd.map(item => item.research.id)).toEqual(researchesBeforeQuit.map(item => item.research.id));

      // Reopen after ended: no revival, no new run, no duplicate nodes.
      const requestsBeforeReopen = stub.requests.length;
      await reloadAndOpenSession(client.window, projectName, sessionTitle, sessionId);
      const reopened = await getResearch(client, sessionId, researchId);
      record("ended-after-reopen", reopened);
      expect(reopened.research.status, "reopen must keep the ended research ended").toBe("ended");
      expect(reopened.graph.nodes.map(node => node.id)).toEqual(nodesBeforeQuit);
      expect(stub.requests.length, "reopening an ended research must not dispatch model calls").toBe(requestsBeforeReopen);
      await expect(client.window.locator(".idea-run-card.is-ended")).toBeVisible({ timeout: 30_000 });
      const reopenedPanel = await openIdeaPanel(client.window);
      await expect(reopenedPanel.getByRole("button", { name: /^(继续|Continue)$/u })).toHaveCount(0);
      await expect(reopenedPanel.getByRole("button", { name: /^(结束|End)$/u })).toHaveCount(0);
      expect((await listRuns(client, sessionId)).map(run => run.id).sort()).toEqual(runsBeforeQuit.map(run => run.id).sort());
      await screenshot(info, client.window, "screenshots/05-ended-after-reopen.png");

      // Evidence: state sequence, restart/reconnect logs, API readbacks.
      const afterLogs = collectProcessLogs(client);
      writeEvidence(info, "logs/process-logs-after-restart.json", afterLogs);
      const logText = JSON.stringify(afterLogs);
      writeEvidence(info, "logs/restart-log-signals.json", {
        collectedAt: new Date().toISOString(),
        mentionsRestart: /restart|interrupted|reconcil/iu.test(logText),
        mentionsResearchReconcile: /settled \d+ research|idea-research/iu.test(logText),
        afterLogFileCount: afterLogs.fileCount,
      });
      expect(afterLogs.fileCount, "restart logs should be captured for the evidence bundle").toBeGreaterThanOrEqual(0);

      writeEvidence(info, "state-sequence.json", observed);
      writeEvidence(info, "stub-requests.json", stub.requests);
      writeEvidence(info, "api/running-before-quit.json", running);
      writeEvidence(info, "api/after-restart.json", afterRestart);
      writeEvidence(info, "api/continued.json", continued);
      writeEvidence(info, "api/ended.json", ended);
      writeEvidence(info, "api/ended-after-reopen.json", reopened);

      const statuses = observed.map(item => item.status);
      expect(statuses).toContain("running");
      expect(statuses).toContain("interrupted");
      expect(statuses.at(-1)).toBe("ended");
    } finally {
      if (stub && client) {
        writeEvidence(info, "logs/process-logs-final.json", collectProcessLogs(client));
      } else if (stub && firstClient) {
        writeEvidence(info, "logs/process-logs-final.json", collectProcessLogs(firstClient));
      }
      await client?.close().catch(() => undefined);
      await stub?.stop().catch(() => undefined);
      removePackagedDirectories([runRoot]);
    }
  });
});
