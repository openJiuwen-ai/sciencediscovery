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
 * IDEA-LIFE-01 (M11-04, P0, W-d, STATE).
 *
 * Runs a research through the packaged Windows client + HyperBot tool loop
 * with a local deterministic provider, pauses while a node is in flight,
 * verifies no further dispatch, reloads the paused session, continues to grow
 * the tree, ends through the confirmation step, and reopens the ended record.
 */

import { expect, test } from "@playwright/test";

import { createPackagedTestDirectory } from "../support.ts";
import {
  attachEvidence,
  clickPanelControl,
  collectProcessLogs,
  getResearch,
  ideaResearchStub,
  launchLocalApp,
  listRuns,
  openIdeaPanel,
  prepareSessionWindow,
  recordResearchEvents,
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
  type ResearchEventRecorder,
} from "./support.ts";

const tags = ["@category:e2e", "@tier:l5", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none"];

const sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

test.describe("IDEA-LIFE-01 research pause, continue, end and reopen", () => {
  /**
   * E2E-META
   * Purpose: Verify packaged Windows Idea Tree research pauses in flight, stays paused across reload, continues to grow the tree, ends through confirmation and reopens the ended record with a local deterministic model through the real HyperBot tool loop.
   * Steps:
   *   1. Launch the packaged Windows client with isolated userData/data directories, register a local deterministic research stub model and create a project/session.
   *   2. Start Idea Tree research, hold an in-flight design call, pause through the UI and verify no further dispatch, no running activity and a paused SSE state.
   *   3. Reload while paused, verify the paused record and controls survive, continue research to grow the node tree, cancel the End confirmation once, then confirm End.
   *   4. Reopen the ended research and verify it stays ended with no new run, no model calls and no continue/end controls.
   * Environment: Packaged Windows Electron client (ScienceDiscovery.exe) with embedded HyperBot stack and a local deterministic research stub; isolated temporary userData/data directories.
   * Type: real
   * LLM: Local deterministic OpenAI-compatible research stub; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: Built-in HyperBot tool loop for Idea Tree research.
   * OtherExternal: Local loopback research stub only.
   * Credentials: none
   * CostSideEffects: No billable model calls; temporary project, model registration, userData and data directories are removed in finally.
   */
  test("IDEA-LIFE-01 pause, continue, end and reopen", { tag: tags }, async ({}, info) => {
    test.setTimeout(900_000);
    const environment = requirePackagedEnvironment(info);
    const stamp = Date.now();
    const projectName = `IDEA-LIFE-01 project ${stamp}`;
    const sessionTitle = `IDEA-LIFE-01 session ${stamp}`;
    const objective = `IDEA-LIFE-01 催化剂研究 ${stamp}：比较低成本铁锰催化剂的活性与溶出。`;
    // Keep the working tree outside the (long) Playwright output path: the
    // Windows package stores research under <data>/idea-research/<project>/
    // <session>/<research>.json, which otherwise exceeds the 260-char path limit.
    const runRoot = createPackagedTestDirectory("idea-");
    const userDataDir = `${runRoot}/userData`;
    const dataDir = `${runRoot}/data`;

    let stub: IdeaResearchStub | undefined;
    let client: PackagedClientHandle | undefined;
    let sessionId = "";
    let researchId = "";
    let recorder: ResearchEventRecorder | undefined;
    let resumedRecorder: ResearchEventRecorder | undefined;
    let stopPolling = false;
    let poller: Promise<void> | undefined;

    try {
      stub = await ideaResearchStub();
      stub.holdDesign();
      client = await launchLocalApp({ info, environment, userDataDir, dataDir });
      const win = client.window;
      const model = await registerModel(client, {
        apiToken: stub.apiToken,
        baseUrl: stub.baseUrl,
        model: stub.model,
        name: `IDEA-LIFE-01 local ${stamp}`,
      });
      const created = await prepareSessionWindow(client, { projectName, sessionTitle, modelId: model.id });
      sessionId = created.session.id;

      const started = await startResearchThroughUi(client, objective);
      researchId = started.researchId;
      recorder = recordResearchEvents(client, sessionId, researchId);
      const observed: Array<Record<string, unknown>> = [];
      const observe = (label: string, view: IdeaResearchView) => {
        observed.push({
          at: new Date().toISOString(),
          label,
          status: view.research.status,
          pendingStop: view.research.pendingStop ?? null,
          phase: view.research.phase ?? null,
          round: view.research.round ?? null,
          nodes: view.graph.nodes.length,
          nodeIds: view.graph.nodes.map(node => node.id),
          designRequests: stub!.requests.filter(request => request.kind === "design").length,
        });
      };

      poller = (async () => {
        while (!stopPolling) {
          try {
            const view = await getResearch(client!, sessionId, researchId);
            const latest = observed[observed.length - 1];
            const signature = `${view.research.status}|${view.research.pendingStop ?? ""}|${view.graph.nodes.length}|${view.research.round ?? ""}`;
            const previousSignature = latest
              ? `${latest.status}|${latest.pendingStop ?? ""}|${latest.nodes}|${latest.round ?? ""}` : "";
            if (signature !== previousSignature) {
              observed.push({
                at: new Date().toISOString(),
                label: "poll",
                status: view.research.status,
                pendingStop: view.research.pendingStop ?? null,
                phase: view.research.phase ?? null,
                round: view.research.round ?? null,
                nodes: view.graph.nodes.length,
                nodeIds: view.graph.nodes.map(node => node.id),
                designRequests: stub!.requests.filter(request => request.kind === "design").length,
              });
            }
          } catch { /* transient read during lifecycle transitions */ }
          await sleep(150);
        }
      })();

      // 1. The first design call is held, so the research stays running with a real candidate in flight.
      await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
        timeout: 120_000,
        intervals: [200, 500, 1_000],
        message: "the research engine should dispatch its first design call",
      }).toBeGreaterThanOrEqual(1);
      await expect.poll(async () => (await getResearch(client!, sessionId, researchId)).graph.nodes.length, {
        timeout: 60_000,
        message: "ideation should create at least one node before design",
      }).toBeGreaterThanOrEqual(1);
      const runningView = await getResearch(client, sessionId, researchId);
      expect(runningView.research.status).toBe("running");
      observe("running-before-pause", runningView);
      const panel = await openIdeaPanel(win);
      await expect(panel.locator('[data-research-status="running"]')).toBeVisible({ timeout: 20_000 });
      await screenshot(info, win, "screenshots/01-running-held-design.png");
      const nodesBeforePause = runningView.graph.nodes.map(node => node.id).sort();
      const designCountBeforePause = stub.requests.filter(request => request.kind === "design").length;
      const requestCountBeforePause = stub.requests.length;

      // 2. Pause through the UI while the node's design call is held.
      const pause = await clickPanelControl(win, /^(暂停|Pause)$/u, "pause");
      writeEvidence(info, "controls/pause-response.json", pause);
      expect(pause.responseStatus, "pause command should be accepted").toBe(200);
      const paused = await waitForResearchStatus(client, sessionId, researchId, ["paused"], 60_000,
        "pause should settle to paused after the in-flight node is cancelled");
      observe("paused-settled", paused);
      expect(paused.research.pendingStop ?? null, "paused must clear the pending stop mark").toBeNull();
      expect(paused.research.reason, "paused reason is recorded").toBe("Paused by user");
      expect(paused.research.activities?.some(activity => activity.status === "running"),
        "no activity may stay running after pause settles").toBe(false);
      const designCountAtPause = stub.requests.filter(request => request.kind === "design").length;
      expect(designCountAtPause, "pause must not dispatch another design stage").toBe(designCountBeforePause);
      // The stream that followed the running phase reports paused and then closes:
      // the server ends a stream once its frame leaves `running`/`pausing`.
      await recorder.waitFor(frame => frame.data?.research?.status === "paused", 20_000);
      await recorder.waitForClose(15_000);
      writeEvidence(info, "sse/pause-frames.json", {
        frames: recorder.frames,
        errors: recorder.errors,
        closedAt: recorder.closedAt,
      });
      expect(recorder.errors, "the pause-phase SSE stream should not error").toEqual([]);
      // Release the abandoned HTTP request on the provider side; the engine dropped its result.
      stub.releaseDesignOne();

      // Paused is stable and does not dispatch more work.
      await sleep(2_500);
      const stillPaused = await getResearch(client, sessionId, researchId);
      observe("paused-after-stability-window", stillPaused);
      expect(stillPaused.research.status, "paused must stay stable").toBe("paused");
      expect(stillPaused.graph.nodes.map(node => node.id).sort(), "paused must not add nodes").toEqual(nodesBeforePause);
      expect(stub.requests.length, "paused must not dispatch additional model calls").toBe(requestCountBeforePause);
      await screenshot(info, win, "screenshots/02-paused.png");
      await attachEvidence(info, "paused", "screenshots/02-paused.png", "image/png");

      // 3. Reload while paused: the paused session survives and offers Continue/End.
      await reloadAndOpenSession(win, projectName, sessionTitle, sessionId);
      const pausedAfterReload = await getResearch(client, sessionId, researchId);
      observe("paused-after-reload", pausedAfterReload);
      expect(pausedAfterReload.research.status).toBe("paused");
      expect(pausedAfterReload.graph.nodes.map(node => node.id).sort()).toEqual(nodesBeforePause);
      await expect(win.locator(".idea-run-card.is-paused")).toBeVisible({ timeout: 30_000 });
      const reloadedPanel = await openIdeaPanel(win);
      await expect(reloadedPanel.getByRole("button", { name: /^(继续|Continue)$/u })).toBeVisible({ timeout: 20_000 });
      await expect(reloadedPanel.getByRole("button", { name: /^(结束|End)$/u })).toBeVisible({ timeout: 20_000 });
      await screenshot(info, win, "screenshots/03-paused-after-reload.png");

      // 4. Continue: a new design call is dispatched; releasing it grows the tree further.
      const continueCapture = await clickPanelControl(win, /^(继续|Continue)$/u, "continue");
      writeEvidence(info, "controls/continue-response.json", continueCapture);
      expect(continueCapture.responseStatus, "continue command should be accepted").toBe(200);
      // Continue resumes a live run, so the desktop opens a fresh stream. Record it
      // from here through the ended frame (one connection again, until ended closes it).
      resumedRecorder = recordResearchEvents(client, sessionId, researchId);
      await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
        timeout: 60_000,
        intervals: [200, 500, 1_000],
        message: "continue should dispatch another design stage",
      }).toBeGreaterThan(designCountAtPause);
      const continued = await waitForResearchStatus(client, sessionId, researchId,
        ["running", "pausing", "paused", "completed", "ended"], 30_000, "continue should restart the run");
      observe("continued", continued);
      // Release only the in-flight design call; keep the hold for the next candidate so the tree grows then stops again.
      const designBeforeRelease = stub.requests.filter(request => request.kind === "design").length;
      stub.releaseDesignOne();
      await expect.poll(async () => (await getResearch(client!, sessionId, researchId)).graph.nodes.length, {
        timeout: 180_000,
        intervals: [500, 1_000, 2_000],
        message: "continue should add at least one more node",
      }).toBeGreaterThan(nodesBeforePause.length);
      await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
        timeout: 120_000,
        intervals: [500, 1_000, 2_000],
        message: "the new candidate should dispatch its own design call",
      }).toBeGreaterThan(designBeforeRelease);
      const grown = await getResearch(client, sessionId, researchId);
      observe("continued-and-grown", grown);
      expect(grown.research.status, "research should still be running for the end step").toBe("running");
      const grownNodeIds = grown.graph.nodes.map(node => node.id);
      expect(grownNodeIds.length, "continue must grow the node tree").toBeGreaterThan(nodesBeforePause.length);
      expect(new Set(grownNodeIds).size, "node ids must stay unique across continue").toBe(grownNodeIds.length);
      await screenshot(info, win, "screenshots/04-continued-grown.png");

      // 5. End requires a confirmation click; cancel keeps it running, confirm ends it.
      const panelForEnd = await openIdeaPanel(win);
      const endButton = panelForEnd.getByRole("button", { name: /^(结束|End)$/u }).first();
      await expect(endButton).toBeEnabled({ timeout: 20_000 });
      await endButton.click();
      const confirm = panelForEnd.locator(".idea-panel-confirm");
      await expect(confirm).toBeVisible({ timeout: 20_000 });
      await expect(panelForEnd.getByRole("button", { name: /^(取消|Cancel)$/u })).toBeVisible({ timeout: 20_000 });
      await screenshot(info, win, "screenshots/05-end-confirm.png");
      // Cancel once: the research must remain running after the end confirmation is dismissed.
      await panelForEnd.getByRole("button", { name: /^(取消|Cancel)$/u }).click();
      await expect(confirm).toBeHidden({ timeout: 20_000 });
      const afterCancel = await getResearch(client, sessionId, researchId);
      expect(afterCancel.research.status, "cancelling the end confirmation must not end the research").toBe("running");
      observe("end-cancelled", afterCancel);

      // Confirm End.
      await endButton.click();
      await expect(confirm).toBeVisible({ timeout: 20_000 });
      const endCapture = await clickPanelControl(win, /^(结束|End)$/u, "end");
      writeEvidence(info, "controls/end-response.json", endCapture);
      expect(endCapture.responseStatus, "end command should be accepted").toBe(200);
      const ended = await waitForResearchStatus(client, sessionId, researchId, ["ended"], 60_000,
        "the confirmed end should reach the ended state");
      observe("ended", ended);
      expect(ended.research.reason, "ended reason is recorded").toBe("Ended by user");
      expect(ended.research.pendingStop ?? null).toBeNull();
      expect(ended.research.activities?.some(activity => activity.status === "running"),
        "ended must not leave running activities").toBe(false);
      expect(ended.graph.nodes.map(node => node.id), "ended keeps the grown nodes").toEqual(expect.arrayContaining(grownNodeIds));
      await expect.poll(async () => (await getResearch(client!, sessionId, researchId)).research.status, {
        timeout: 20_000,
        message: "ended must remain terminal",
      }).toBe("ended");
      const endedPanel = await openIdeaPanel(win);
      await expect(endedPanel.getByRole("button", { name: /^(继续|Continue)$/u })).toHaveCount(0);
      await expect(endedPanel.getByRole("button", { name: /^(结束|End)$/u })).toHaveCount(0);
      await expect(endedPanel.getByRole("button", { name: /^(暂停|Pause)$/u })).toHaveCount(0);
      await screenshot(info, win, "screenshots/06-ended.png");
      await attachEvidence(info, "ended", "screenshots/06-ended.png", "image/png");

      // 6. Reopen: ended must not revive, no new model dispatch or run.
      const runsBeforeReopen = (await listRuns(client, sessionId)).map(run => run.id);
      const requestsAtEnd = stub.requests.length;
      await reloadAndOpenSession(win, projectName, sessionTitle, sessionId);
      const reopened = await getResearch(client, sessionId, researchId);
      observe("ended-after-reload", reopened);
      expect(reopened.research.status, "reopen must keep ended").toBe("ended");
      expect(reopened.research.reason).toBe("Ended by user");
      expect(reopened.research.pendingStop ?? null).toBeNull();
      expect(reopened.graph.nodes.map(node => node.id).sort()).toEqual(ended.graph.nodes.map(node => node.id).sort());
      expect(stub.requests.length, "reopening an ended research must not dispatch model calls").toBe(requestsAtEnd);
      await expect(win.locator(".idea-run-card.is-ended")).toBeVisible({ timeout: 30_000 });
      const reopenedPanel = await openIdeaPanel(win);
      await expect(reopenedPanel.getByRole("button", { name: /^(继续|Continue)$/u })).toHaveCount(0);
      await expect(reopenedPanel.getByRole("button", { name: /^(结束|End)$/u })).toHaveCount(0);
      expect((await listRuns(client, sessionId)).map(run => run.id).sort(),
        "reopen must not create a ghost run").toEqual(runsBeforeReopen.sort());
      await screenshot(info, win, "screenshots/07-ended-after-reload.png");
      await attachEvidence(info, "ended-after-reload", "screenshots/07-ended-after-reload.png", "image/png");

      // SSE evidence: the paused stream carried paused, and the stream opened on
      // continue carried the resumed run through the ended frame.
      await resumedRecorder!.waitFor(frame => frame.data?.research?.status === "ended", 30_000);
      await resumedRecorder!.waitForClose(15_000);
      writeEvidence(info, "sse/continue-frames.json", {
        frames: resumedRecorder!.frames,
        errors: resumedRecorder!.errors,
        closedAt: resumedRecorder!.closedAt,
      });
      expect(resumedRecorder!.errors, "the resumed SSE stream should not error").toEqual([]);
      const sseStatuses = new Set([...recorder.statuses(), ...resumedRecorder!.statuses()]);
      expect(sseStatuses.has("running"), "SSE should report running").toBe(true);
      expect(sseStatuses.has("paused"), "SSE should report paused").toBe(true);
      expect(sseStatuses.has("ended"), "SSE should report ended").toBe(true);

      writeEvidence(info, "state-sequence.json", observed);
      writeEvidence(info, "stub-requests.json", stub.requests);
      writeEvidence(info, "api/running-before-pause.json", runningView);
      writeEvidence(info, "api/paused.json", paused);
      writeEvidence(info, "api/paused-after-reload.json", pausedAfterReload);
      writeEvidence(info, "api/continued.json", grown);
      writeEvidence(info, "api/ended.json", ended);
      writeEvidence(info, "api/ended-after-reload.json", reopened);
      const pausedPoint = observed.find(item => item.status === "paused");
      expect(pausedPoint, "state sequence records the paused state").toBeTruthy();
      const endedPoint = observed.find(item => item.status === "ended");
      expect(endedPoint, "state sequence records the ended state").toBeTruthy();
      expect(observed.some(item => item.status === "ended" && item.label === "ended-after-reload"),
        "state sequence records the reopened ended state").toBe(true);
    } finally {
      stopPolling = true;
      await poller?.catch(() => undefined);
      recorder?.close();
      resumedRecorder?.close();
      if (stub && client) {
        writeEvidence(info, "logs/process-logs.json", collectProcessLogs(client));
      }
      await client?.close().catch(() => undefined);
      await stub?.stop().catch(() => undefined);
      removePackagedDirectories([runRoot]);
    }
  });
});
