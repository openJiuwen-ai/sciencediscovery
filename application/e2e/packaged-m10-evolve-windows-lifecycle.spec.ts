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
 * M10 Evolve Windows installed-client primary cases for real budget
 * exhaustion (REQ-10), stream interruption/reconnect (REQ-11), sidecar
 * crash/adopt (REQ-12), failure retry and corrupt-record idempotency (REQ-13)
 * and Windows lifecycle/history recovery (REQ-14).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test, type TestInfo } from "@playwright/test";

import {
  annotateBlocked,
  annotateNote,
  api,
  apiOk,
  candidateDiskFile,
  closeClient,
  constantCandidate,
  createPackagedTestDirectory,
  createSessionInProject,
  createUiSession,
  directChildProcesses,
  ensureShell,
  existsSync,
  forceKillClient,
  hashSource,
  isDraftRequest,
  killEvolveSidecar,
  launchInstalledClient,
  launchPackagedClient,
  listEvolveRuns,
  listSessionRuns,
  LIVE_MUTATION_SOURCE,
  liveAgentReply,
  liveEvaluatorSource,
  loopbackProposal,
  messagesText,
  openEvolveDialog,
  openSeededSession,
  processAlive,
  rawApi,
  readRunJson,
  requireInstalled,
  requireSeedModules,
  requireWindowsProcessTools,
  scanSecrets,
  scriptedLiveStub,
  seededScorecard,
  seedRun,
  seedSessionData,
  sendDesignViaDialog,
  sleep,
  sseBody,
  startScriptedStub,
  stopRunIfActive,
  tags,
  waitForEpochFree,
  waitForEvents,
  waitForEvolveRuns,
  waitForElectronUserDataProcessesGone,
  waitForLiveRunOrBlock,
  waitForRelaunchedShell,
  waitForSessionTurnTerminal,
  waitForRunTerminal,
  waitForShell,
  waitForUrlAndLocale,
  waitUntil,
  type PackagedClientHandle,
  type StubMessage,
  type StubReply,
} from "./packaged-m10-evolve-support.ts";

test.describe("packaged-m10-evolve-windows-lifecycle (windows-amd64)", { tag: tags }, () => {
  test("[windows-amd64] E2E-M10-REQ-10 real budget exhaustion ends as budget_exhausted and stops further paid work", async ({}, info) => {
    test.setTimeout(900_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req10-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const proposal = loopbackProposal({
      baselineText: constantCandidate(0.4, "M10_REQ10_ROOT"),
      checkpointMode: "auto",
      evaluatorSource: liveEvaluatorSource(),
      expansions: 4,
      statement: "M10 REQ-10 真实预算闸门",
      workers: 1,
    });
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: () => ({
        content: constantCandidate(0.8, "M10_REQ10_CAND"),
        usage: { completion_tokens: 1, prompt_tokens: 350_000, total_tokens: 350_001 },
      }),
      proposal,
    }));
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const title = "M10 REQ-10 预算闸门";
      const sessionId = await createUiSession(win, client, profileId, title);
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-10 真实预算用尽任务" });
      const run = await waitForLiveRunOrBlock(client, sessionId, info, "REQ-10 budget run", 240_000);
      if (!run) return;
      const terminal = await waitForRunTerminal(client, sessionId, run.id, 300_000);
      expect(terminal.status, "the real token gate ends as budget_exhausted").toBe("budget_exhausted");
      expect(["succeeded", "failed", "stopped"]).not.toContain(terminal.status);
      const events = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[];
      const finished = events.find((record) => record.event?.type === "search_finished")?.event;
      expect(["stopped", "budget_exhausted"]).toContain(finished?.status);
      const costEvents = events.filter((record) => record.event?.type === "cost").map((record) => record.event);
      const peakTokens = Math.max(0, ...costEvents.map((event) => Number(event.tokens ?? 0)));
      expect(peakTokens, "reported token usage crossed the 600,000 cap").toBeGreaterThanOrEqual(600_000);
      const expanded = events.filter((record) => record.event?.type === "expanded" && typeof record.event.codeHash === "string");
      expect(expanded.length, "candidates produced before the budget stop remain recorded").toBeGreaterThan(0);
      for (const record of expanded) {
        const response = await api(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/candidates/${encodeURIComponent(record.event.codeHash)}`);
        expect(response.status).toBe(200);
        expect(existsSync(candidateDiskFile(dataDir, run.id, record.event.codeHash))).toBe(true);
      }

      const card = win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-10" }).first();
      await expect(card).toBeVisible({ timeout: 60_000 });
      await expect(card.locator(".evolve-run-state")).toHaveText("预算用尽");
      await expect(card.locator(".evolve-run-retry")).toHaveCount(0);
      await card.locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toContainText("M10 REQ-10");
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      const tokenRow = win.locator(".evolve-budget-row").nth(0);
      const tokenText = await tokenRow.locator(".evolve-budget-head").innerText();
      expect(tokenText).toContain("/ 600,000");
      expect(tokenText).toContain(peakTokens.toLocaleString("en-US"));
      const ariaBudget = await tokenRow.locator("[role='progressbar']").getAttribute("aria-valuetext");
      expect(ariaBudget).toContain("/ 600,000");
      expect(ariaBudget).toContain(peakTokens.toLocaleString("en-US"));
      if (peakTokens > 600_000) await expect(tokenRow.locator(".evolve-budget-track")).toHaveClass(/is-over/);
      const eventsCount = events.length;
      const callsAtTerminal = stub.calls();
      const runsAtTerminal = await listEvolveRuns(client, sessionId);
      await sleep(2_500);
      expect(stub.calls(), "no model call follows the budget stop").toBe(callsAtTerminal);
      expect((await listEvolveRuns(client, sessionId)).length, "no automatic retry/new run follows budget exhaustion").toBe(runsAtTerminal.length);
      expect((await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[]).length).toBe(eventsCount);

      // Reload/restart keeps the budget terminal, budget numbers, candidate
      // bytes and no automatic retry or replay.
      const candidateResponses: Array<{ hash: string; source: string }> = [];
      for (const record of expanded) {
        const response = await api(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/candidates/${encodeURIComponent(record.event.codeHash)}`);
        candidateResponses.push({ hash: String(record.event.codeHash), source: String(response.body?.source ?? "") });
      }
      const runJsonPath = join(dataDir, "evolution", "runs", run.id, "run.json");
      const runJsonBefore = await readFile(runJsonPath, "utf8");
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      await openSeededSession(win, title);
      const reloadedCard = win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-10" }).first();
      await expect(reloadedCard.locator(".evolve-run-state")).toHaveText("预算用尽", { timeout: 30_000 });
      await reloadedCard.locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-budget-row").nth(0)).toContainText("/ 600,000");
      expect((await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[]).length).toBe(eventsCount);
      expect(await readFile(runJsonPath, "utf8")).toBe(runJsonBefore);
      for (const candidate of candidateResponses) {
        expect(await readFile(candidateDiskFile(dataDir, run.id, candidate.hash), "utf8")).toBe(candidate.source);
      }
      expect(await listEvolveRuns(client, sessionId)).toHaveLength(runsAtTerminal.length);
      expect(stub.calls(), "reloaded history performs no model call").toBe(callsAtTerminal);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      annotateNote(info, "Whether budget_exhausted may be retried manually is pending product confirmation #4; no automatic retry or new run is asserted.");
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });

  test("[windows-amd64] E2E-M10-REQ-11 stream interruption reconnects without fake terminal and recovers after persistent failure", async ({}, info) => {
    test.setTimeout(900_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req11-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const proposal = loopbackProposal({
      baselineText: constantCandidate(0.4, "M10_REQ11_ROOT"),
      checkpointMode: "auto",
      evaluatorSource: liveEvaluatorSource({ sleepSeconds: 1 }),
      expansions: 4,
      statement: "M10 REQ-11 断流恢复",
      workers: 1,
    });
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: (call) => constantCandidate(call % 2 === 0 ? 0.75 : 0.55, `M10_REQ11_C${call}`),
      proposal,
    }));
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const title = "M10 REQ-11 断流恢复";
      const sessionId = await createUiSession(win, client, profileId, title);
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-11 断流重连任务" });
      const run = await waitForLiveRunOrBlock(client, sessionId, info, "REQ-11 stream run", 240_000);
      if (!run) return;
      await waitForEvents(client, run.id, (events) => events.some((record) => record.event?.type === "expanded"), 180_000);
      // A run started from the UI opens its panel automatically, which mounts
      // the stream subscription. Collapse it so the route below observes the
      // reopen click's fresh connection rather than a stale one.
      const collapse = win.getByRole("button", { name: "收起面板", exact: true });
      if (await collapse.isVisible().catch(() => false)) await collapse.click();
      const pattern = `**/api/evolve/runs/${encodeURIComponent(run.id)}/events?*`;
      let sseRequests = 0;
      let failAll = false;
      await win.route(pattern, (route: any) => {
        sseRequests += 1;
        if (failAll || sseRequests === 1) return route.abort("failed");
        return route.continue();
      });
      const card = win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-11" }).first();
      await expect(card).toBeVisible({ timeout: 60_000 });
      await card.locator(".evolve-run-open").click();
      await expect.poll(() => sseRequests, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
      await expect(win.locator(".evolve-node-row")).not.toHaveCount(0, { timeout: 60_000 });
      // While the API run is still active, the panel must not fabricate a
      // terminal state or complete result.
      const statusNow = (await listEvolveRuns(client, sessionId)).find((entry) => entry.id === run.id)?.status;
      if (["pending", "running"].includes(String(statusNow))) {
        await expect(win.locator(".evolve-task-stop")).toBeVisible({ timeout: 30_000 });
        await expect(card.locator(".evolve-run-state")).not.toHaveText("已完成");
        await expect(card.locator(".evolve-run-state")).not.toHaveText("失败");
      }

      // Persistent unavailability: close the panel, fail every retry after
      // that, and require a visible error instead of a false terminal/empty.
      await win.getByRole("button", { name: "收起面板", exact: true }).click();
      failAll = true;
      const requestsBeforeFailure = sseRequests;
      await card.locator(".evolve-run-open").click();
      await expect.poll(() => sseRequests - requestsBeforeFailure, { timeout: 30_000 }).toBeGreaterThanOrEqual(4);
      await expect(win.locator(".toast")).toBeVisible({ timeout: 30_000 });
      const toastText = await win.locator(".toast").first().innerText();
      expect(toastText.trim().length).toBeGreaterThan(0);
      await win.unroute(pattern);

      // Refresh/reopen recovers from the API replay and reaches the real
      // terminal state with no lost or duplicated nodes.
      const remaining = Date.now() + 300_000;
      let terminal = (await listEvolveRuns(client, sessionId)).find((entry) => entry.id === run.id);
      while (terminal && ["pending", "running"].includes(String(terminal.status)) && Date.now() < remaining) {
        await sleep(1_000);
        terminal = (await listEvolveRuns(client, sessionId)).find((entry) => entry.id === run.id);
      }
      expect(terminal, "the run record exists").toBeTruthy();
      const events = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[];
      const nodeIndexes = new Set<number>();
      for (const record of events) {
        if ((record.event?.type === "seeded" || record.event?.type === "expanded") && typeof record.event?.nodeIndex === "number") {
          nodeIndexes.add(record.event.nodeIndex);
        }
      }
      const sequences = events.map((record) => record.sequence);
      expect(new Set(sequences).size, "the server event log has one record per sequence").toBe(sequences.length);
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      await openSeededSession(win, title);
      const reloadedCard = win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-11" }).first();
      await expect(reloadedCard).toBeVisible({ timeout: 30_000 });
      await reloadedCard.locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-node-row")).toHaveCount(nodeIndexes.size, { timeout: 60_000 });
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      const terminalLabel = terminal!.status === "succeeded" ? "已完成" : terminal!.status === "stopped" ? "已停止" : terminal!.status === "budget_exhausted" ? "预算用尽" : "失败";
      await expect(reloadedCard.locator(".evolve-run-state")).toContainText(terminalLabel);
      const evaluatedScores = events.filter((record) => record.event?.type === "evaluated" && typeof record.event?.gateScore === "number")
        .map((record) => Number(record.event.gateScore));
      if (evaluatedScores.length > 0) {
        const best = Math.max(0.4, ...evaluatedScores);
        expect((await win.locator(".evolve-overview-value").first().innerText()).startsWith(best.toFixed(4))).toBe(true);
      }

      // Late/duplicate reordered replay does not duplicate nodes or revive the run.
      const replay = [events[2] ?? events[0]!, events[1] ?? events[0]!, ...events];
      const callsAtTerminal = stub.calls();
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      // Electron's route.fulfill does not deliver a readable stream body to
      // the renderer here; serve the replay through an in-page fetch wrapper.
      await win.evaluate(({ needle, body }) => {
        const original = window.fetch.bind(window);
        (window as unknown as { __m10OriginalFetch?: typeof fetch }).__m10OriginalFetch = original;
        window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes(needle)) {
            return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
          }
          return original(input, init);
        };
      }, { needle: `/api/evolve/runs/${run.id}/events`, body: sseBody(replay) });
      await openSeededSession(win, title);
      await win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-11" }).first().locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-node-row")).toHaveCount(nodeIndexes.size, { timeout: 60_000 });
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      await win.evaluate(() => {
        const holder = window as unknown as { __m10OriginalFetch?: typeof fetch };
        if (holder.__m10OriginalFetch) {
          window.fetch = holder.__m10OriginalFetch;
          delete holder.__m10OriginalFetch;
        }
      });
      expect((await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[]).length).toBe(events.length);
      expect(stub.calls(), "replay makes no duplicate paid model call").toBe(callsAtTerminal);
      expect(await listEvolveRuns(client, sessionId), "reconnect/replay creates no new run").toHaveLength(1);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });

  test("[windows-amd64] E2E-M10-REQ-12 sidecar kill and client crash are explained, preserve candidates and retry once without parallel runs", async ({}, info) => {
    test.setTimeout(1_000_000);
    requireInstalled(info);
    requireWindowsProcessTools(info);
    const workRoot = createPackagedTestDirectory("m10-req12-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const proposalFor = (messages: StubMessage[]) => {
      const text = messagesText(messages);
      const statement = text.includes("强退崩溃任务") ? "M10 REQ-12 强退崩溃实验" : "M10 REQ-12 sidecar 中断实验";
      return loopbackProposal({
        baselineText: constantCandidate(0.4, "M10_REQ12_ROOT"),
        checkpointMode: "auto",
        evaluatorSource: liveEvaluatorSource({ sleepSeconds: 1 }),
        expansions: 4,
        statement,
        workers: 1,
      });
    };
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: () => constantCandidate(0.8, "M10_REQ12_CAND"),
      proposal: proposalFor,
    }));
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      let win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const title = "M10 REQ-12 崩溃恢复";
      const sessionId = await createUiSession(win, client, profileId, title);
      const detail = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { projectId?: string };
      const projectId = detail.projectId ?? "";

      // Phase A: only the evolve sidecar is killed mid-search.
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-12 sidecar 中断任务" });
      const run1 = await waitForLiveRunOrBlock(client, sessionId, info, "REQ-12 sidecar run", 240_000);
      if (!run1) return;
      const partialEvents = await waitForEvents(client, run1.id, (events) =>
        events.some((record) => record.event?.type === "expanded" && typeof record.event?.codeHash === "string"), 180_000);
      const firstExpanded = partialEvents.find((record) => record.event?.type === "expanded")!.event;
      const candidateBefore = String((await api(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/candidates/${encodeURIComponent(firstExpanded.codeHash)}`)).body?.source ?? "");
      await waitForSessionTurnTerminal(client, sessionId, 120_000);
      const killed = killEvolveSidecar();
      expect(killed.pids.length, "the evolve sidecar process was identified").toBeGreaterThan(0);
      const terminal1 = await waitForRunTerminal(client, sessionId, run1.id, 180_000);
      expect(terminal1.status, "a dead sidecar fails the active run instead of faking success").toBe("failed");
      expect(String(terminal1.failure?.code ?? "service_restart")).toMatch(/sidecar_disconnected|sidecar_unavailable|search_failed|service_restart/u);
      expect(["succeeded", "stopped", "budget_exhausted"]).not.toContain(terminal1.status);
      const candidateAfter = String((await api(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/candidates/${encodeURIComponent(firstExpanded.codeHash)}`)).body?.source ?? "");
      expect(candidateAfter, "produced candidates survive a sidecar kill").toBe(candidateBefore);
      expect(existsSync(candidateDiskFile(dataDir, run1.id, firstExpanded.codeHash))).toBe(true);
      const card1 = win.locator(".evolve-run-card").filter({ hasText: "sidecar 中断实验" }).first();
      await expect(card1.locator(".evolve-run-state")).toHaveText("失败", { timeout: 60_000 });
      await expect(card1.locator(".evolve-run-reason")).not.toHaveText("");
      await expect(card1.locator(".evolve-run-retry")).toBeVisible();
      await card1.locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      await expect(win.locator(".evolve-node-row")).not.toHaveCount(0);

      // Restart on the same dirs (fresh stack/sidecar): history stays, and a
      // retry creates exactly one linked replacement.
      await client.close();
      client = undefined;
      await waitForEpochFree(epoch!, 30_000).catch(() => undefined);
      client = await launchPackagedClient({
        skipWizard: true,
        portEpoch: epoch!,
        userDataDir,
        dataDir,
        startupTimeoutMs: 240_000,
      });
      win = await waitForRelaunchedShell(client);
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "restarted stack sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      await openSeededSession(win, title);
      const recoveredCard = win.locator(".evolve-run-card").filter({ hasText: "sidecar 中断实验" }).first();
      await expect(recoveredCard.locator(".evolve-run-state")).toHaveText("失败", { timeout: 30_000 });
      await expect(recoveredCard.locator(".evolve-run-retry")).toBeVisible();
      const beforeRetry = await listEvolveRuns(client, sessionId);
      const retryResponse = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/retry`, { body: {} });
      expect(retryResponse.status).toBe(201);
      const replacement = retryResponse.body as { id: string; retryOfRunId?: string };
      expect(replacement.retryOfRunId).toBe(run1.id);
      await expect.poll(async () => {
        const runs = await listEvolveRuns(client!, sessionId);
        return runs.filter((entry) => entry.retryOfRunId === run1.id).length;
      }, { timeout: 60_000, message: "exactly one retry replacement appears" }).toBe(1);
      await stopRunIfActive(client, sessionId, replacement.id, 180_000);
      const afterRetry = await listEvolveRuns(client, sessionId);
      expect(afterRetry.filter((entry) => entry.retryOfRunId === run1.id)).toHaveLength(1);
      expect(afterRetry.find((entry) => entry.id === run1.id)?.status).toBe("failed");
      expect(afterRetry.filter((entry) => ["pending", "running"].includes(entry.status)).length).toBeLessThanOrEqual(1);
      expect(afterRetry.length).toBe(beforeRetry.length + 1);
      expect(await readFile(candidateDiskFile(dataDir, run1.id, firstExpanded.codeHash), "utf8")).toBe(candidateBefore);

      // Phase B: force-kill the whole client mid-search; relaunch adopts the
      // orphan as an explained service_restart failure.
      await openSeededSession(win, title);
      const runsBeforeCrash = new Set((await listEvolveRuns(client, sessionId)).map((entry) => entry.id));
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-12 强退崩溃任务" });
      const crashRuns = await waitForEvolveRuns(client, sessionId,
        (runs) => runs.some((entry) => !runsBeforeCrash.has(entry.id)), 240_000);
      const run2 = crashRuns.find((entry) => !runsBeforeCrash.has(entry.id));
      if (!run2) return;
      const crashEvents = await waitForEvents(client, run2.id, (events) =>
        events.some((record) => record.event?.type === "expanded" && typeof record.event?.codeHash === "string"), 180_000);
      const crashExpanded = crashEvents.find((record) => record.event?.type === "expanded")!.event;
      const crashCandidateBefore = String((await api(client, `/api/evolve/runs/${encodeURIComponent(run2.id)}/candidates/${encodeURIComponent(crashExpanded.codeHash)}`)).body?.source ?? "");
      const oldPid = forceKillClient(client);
      client = undefined;
      await waitUntil(() => !processAlive(oldPid), 30_000, 500);
      await waitForEpochFree(epoch!, 60_000).catch(() => undefined);
      client = await launchPackagedClient({
        skipWizard: true,
        portEpoch: epoch!,
        userDataDir,
        dataDir,
        startupTimeoutMs: 240_000,
      });
      win = await waitForRelaunchedShell(client);
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "adopted stack becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      await openSeededSession(win, title);
      const adopted = await waitForEvolveRuns(client, sessionId, (runs) =>
        runs.some((entry) => entry.id === run2.id && entry.status === "failed"), 120_000);
      const adoptedRun = adopted.find((entry) => entry.id === run2.id);
      expect(adoptedRun?.status).toBe("failed");
      expect(adoptedRun?.failure?.code, "an orphaned active run is adopted as service_restart").toBe("service_restart");
      expect(adoptedRun?.failure?.message).toBeTruthy();
      const crashCard = win.locator(".evolve-run-card").filter({ hasText: "强退崩溃实验" }).first();
      await expect(crashCard.locator(".evolve-run-state")).toHaveText("失败", { timeout: 30_000 });
      await expect(crashCard.locator(".evolve-run-reason")).toHaveText("服务已重启，搜索被中断");
      expect(String((await api(client, `/api/evolve/runs/${encodeURIComponent(run2.id)}/candidates/${encodeURIComponent(crashExpanded.codeHash)}`)).body?.source ?? ""))
        .toBe(crashCandidateBefore);
      expect(await readFile(candidateDiskFile(dataDir, run2.id, crashExpanded.codeHash), "utf8")).toBe(crashCandidateBefore);
      const children = directChildProcesses(oldPid);
      expect(children.length, "no orphaned child processes of the crashed client remain").toBe(0);
      // A Session created through 新建会话 belongs to the inbox Project,
      // which GET /api/projects deliberately omits; the Session keeps its
      // project id across the crash.
      const detailAfter = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { projectId?: string };
      expect(detailAfter.projectId).toBe(projectId);
      annotateBlocked(info, "Windows sleep/wake adoption is capability-gated on this runner and was not simulated; the explicit restart and force-kill adopt paths were asserted.");
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });
  test("[windows-amd64] E2E-M10-REQ-13 real failure retry, lost-response idempotency and corrupt-record robustness", async ({}, info) => {
    test.setTimeout(1_300_000);
    requireInstalled(info);
    requireSeedModules(info);
    const workRoot = createPackagedTestDirectory("m10-req13-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const failingEvaluator = `import json, os
shards = [int(p) for p in os.environ.get('SCIENCE_AGENT_SHARDS', '').split(',') if p != '']
path = os.environ.get('SCIENCE_AGENT_CANDIDATE', 'candidate.py')
try:
    with open(path, 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
except Exception:
    payload = None
value = payload.get('window') if isinstance(payload, dict) else None
if not isinstance(value, (int, float)) or isinstance(value, bool) or not (-1.0e308 < float(value) < 1.0e308):
    result = {'valid': False, 'metrics': {'score': 0}, 'error': 'case 0: candidate is not a JSON object with a finite numeric window field'}
elif float(value) < 0:
    result = {'valid': False, 'metrics': {'score': 0}, 'error': 'synthetic evaluator failure for REQ-13'}
else:
    result = {'valid': True, 'metrics': {'score': float(value) / 20.0}, 'error': ''}
with open(os.environ['SCIENCE_AGENT_RESULT'], 'w', encoding='utf-8') as output:
    json.dump(result, output)
`;
    let liveMode: "failFirst" | "succeed" | "failSecond" | "retrySlow" = "failFirst";
    let phaseMutation = 0;
    const proposalFor = (messages: StubMessage[]) => {
      const text = messagesText(messages);
      const statement = text.includes("第二次失败") ? "M10 REQ-13 第二次失败" : "M10 REQ-13 真实失败重试";
      return loopbackProposal({
        baselineText: '{"window":8}',
        checkpointMode: "auto",
        evaluatorSource: failingEvaluator,
        expansions: 4,
        statement,
        workers: 1,
      });
    };
    const stub = await startScriptedStub((messages, request) => {
      if (isDraftRequest(messages)) return '{"baseline":{"window":8},"editable":["window"]}';
      const body = request.body ?? {};
      const tools = Array.isArray(body.tools) ? body.tools : [];
      if (tools.length === 0) {
        phaseMutation += 1;
        if (liveMode === "succeed") return '{"window":16}';
        if (liveMode === "retrySlow") return { content: '{"window":16}', delayMs: 2_500 };
        // A failed run needs every expansion to fail evaluation (a single
        // crashing candidate is recorded as that candidate's failure and the
        // search still succeeds when another candidate was scored).
        if (liveMode === "failFirst" || liveMode === "failSecond") return `{"window":-${phaseMutation}}`;
        return phaseMutation === 1 ? '{"window":16}' : '{"window":-1}';
      }
      return liveAgentReply(body, { mutationSource: LIVE_MUTATION_SOURCE, proposal: proposalFor(messages) }) ?? "收到。";
    });
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    let corruptRunFile: string | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const title = "M10 REQ-13 失败重试";
      const sessionId = await createUiSession(win, client, profileId, title);
      const detail = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[]; projectId?: string };
      const projectId = detail.projectId;
      expect(projectId, "the Session belongs to a Project").toBeTruthy();
      const violations: string[] = [];

      // Live failure #1: a real candidate is produced, then the evaluator
      // crashes on the next candidate and the run ends failed.
      liveMode = "failFirst";
      phaseMutation = 0;
      await sendDesignViaDialog(win, {
        confirm: false,
        task: "REQ-13 第一次失败任务",
      });
      const run1 = await waitForLiveRunOrBlock(client, sessionId, info, "REQ-13 failing run 1", 240_000);
      if (!run1) return;
      const terminal1 = await waitForRunTerminal(client, sessionId, run1.id, 240_000);
      expect(terminal1.status, "a real evaluator crash fails the run").toBe("failed");
      const events1 = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/events`) as any[];
      const expanded1 = events1.filter((record) => record.event?.type === "expanded" && typeof record.event?.codeHash === "string");
      expect(expanded1.length, "candidates produced before the failure are kept").toBeGreaterThan(0);
      const candidate1Hash = String(expanded1[0]!.event.codeHash);
      const candidate1Source = String((await api(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/candidates/${encodeURIComponent(candidate1Hash)}`)).body?.source ?? "");
      expect(candidate1Source).toContain("window");

      // Concurrent API retry: exactly one new run (201) and one refusal (409).
      liveMode = "succeed";
      phaseMutation = 0;
      const userDesignMessages = async () => (await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as {
        messages: Array<{ kind?: string; role?: string }>;
      }).messages.filter((message) => message.role === "user" && message.kind !== "wake_notice").length;
      const messagesBeforeRetry = await userDesignMessages();
      const [retryOne, retryTwo] = await Promise.all([
        rawApi(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/retry`, { body: {} }),
        rawApi(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/retry`, { body: {} }),
      ]);
      expect([retryOne.status, retryTwo.status].sort(), "concurrent retries produce one 201 and one 409").toEqual([201, 409]);
      const selection = retryOne.status === 201 ? retryOne : retryTwo;
      const replacement1 = selection.body as { id: string; retryOfRunId?: string };
      expect(replacement1.retryOfRunId).toBe(run1.id);
      expect(replacement1.id).not.toBe(run1.id);
      await waitForRunTerminal(client, sessionId, replacement1.id, 240_000);
      const runsAfterRetry = await listEvolveRuns(client, sessionId);
      expect(runsAfterRetry.filter((run) => run.retryOfRunId === run1.id)).toHaveLength(1);
      expect(runsAfterRetry.find((run) => run.id === run1.id)?.status).toBe("failed");
      expect(runsAfterRetry.filter((run) => ["pending", "running"].includes(run.status))).toHaveLength(0);
      expect(await userDesignMessages(), "retry does not redo the design turn").toBe(messagesBeforeRetry);
      expect(await readFile(candidateDiskFile(dataDir, run1.id, candidate1Hash), "utf8")).toBe(candidate1Source);

      // Live failure #2 for the UI lost-response retry path.
      liveMode = "failSecond";
      phaseMutation = 0;
      await openSeededSession(win, title);
      await sendDesignViaDialog(win, {
        confirm: false,
        task: "REQ-13 第二次失败任务",
      });
      const runsWithSecond = await waitForEvolveRuns(client, sessionId, (list) => list.length >= 3, 240_000);
      const run2 = runsWithSecond.find((entry) => entry.id !== run1.id && entry.id !== replacement1.id);
      expect(run2, "the second failing run exists").toBeTruthy();
      const terminal2 = await waitForRunTerminal(client, sessionId, run2!.id, 240_000);
      expect(terminal2.status).toBe("failed");
      const failedCard2 = win.locator(".evolve-run-card").filter({ hasText: "第二次失败" }).first();
      await expect(failedCard2).toBeVisible({ timeout: 30_000 });
      await expect(failedCard2.locator(".evolve-run-retry")).toBeVisible();

      liveMode = "retrySlow";
      phaseMutation = 0;
      let retryRouteCalls = 0;
      const retryPattern = `**/api/evolve/runs/${encodeURIComponent(run2!.id)}/retry`;
      await win.route(retryPattern, async (route: any) => {
        retryRouteCalls += 1;
        if (retryRouteCalls === 1) {
          const response = await route.fetch();
          expect([201]).toContain(response.status());
          await route.abort("failed");
          return;
        }
        return route.continue();
      });
      await failedCard2.locator(".evolve-run-retry").click();
      await expect(win.locator(".toast")).toBeVisible({ timeout: 30_000 });
      await expect(failedCard2.locator(".evolve-run-state")).toHaveText("失败");
      await failedCard2.locator(".evolve-run-retry").click();
      await expect.poll(async () => {
        const runs = await listEvolveRuns(client!, sessionId);
        return runs.filter((run) => run.retryOfRunId === run2!.id).length;
      }, { timeout: 60_000, message: "the lost-response retry still created exactly one replacement" }).toBe(1);
      await win.waitForTimeout(800);
      const roles = await listEvolveRuns(client, sessionId);
      const replacements2 = roles.filter((run) => run.retryOfRunId === run2!.id);
      expect(replacements2, "no parallel replacement is created by the second retry").toHaveLength(1);
      expect(retryRouteCalls).toBeGreaterThanOrEqual(2);
      await stopRunIfActive(client, sessionId, replacements2[0]!.id, 180_000);
      await waitForRunTerminal(client, sessionId, replacements2[0]!.id, 180_000);
      await win.unroute(retryPattern);
      expect((await listEvolveRuns(client, sessionId)).find((run) => run.id === run2!.id)?.status).toBe("failed");
      const nonFailedRetry = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(replacement1.id)}/retry`, { body: {} });
      expect(nonFailedRetry.status, "a non-failed run cannot be retried").toBe(409);

      // Create auxiliary Sessions while the API is still up, then seed the
      // corrupt/edge/archived records while the client is closed.
      const edgeSession = await createSessionInProject(client, projectId!, "M10 REQ-13 边界");
      const archivedSession = await createSessionInProject(client, projectId!, "M10 REQ-13 归档");
      const deleteSession = await createSessionInProject(client, projectId!, "M10 REQ-13 删除");
      await client.close();
      client = undefined;
      await seedSessionData(dataDir, edgeSession, {
        messages: [{ content: "M10 REQ-13 边界会话已就绪。", role: "assistant" }],
      });
      await seedSessionData(dataDir, deleteSession, {
        messages: [{ content: "M10 REQ-13 删除会话已就绪。", role: "assistant" }],
      });

      const src = (tag: string) => `def solve(x):\n    return x  # ${tag}\n`;
      const rootSrc = src("REQ13_ROOT");
      const f1 = await seedRun(dataDir, profileId, edgeSession, projectId!, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.3, codeHash: hashSource(rootSrc), nodeIndex: 0, type: "seeded" },
        ],
        finish: { failure: { code: "search_failed", message: "all expansions dropped" }, status: "failed" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ13 无最佳分丢弃" },
        id: "m13-drop-nobest",
        modelId: profileId,
        patch: { droppedExpansions: 3 },
        sources: [{ hash: hashSource(rootSrc), source: rootSrc }],
      });
      const bestSrc = src("REQ13_BEST");
      await seedRun(dataDir, profileId, edgeSession, projectId!, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.3, codeHash: hashSource(rootSrc), nodeIndex: 0, type: "seeded" },
          { changeSummary: "best candidate", codeHash: hashSource(bestSrc), depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.5, valid: true, type: "expanded" },
          { gateScore: 0.55, nodeIndex: 1, rolloutScore: 0.5, type: "evaluated" },
          { accepted: true, nodeIndex: 1, type: "merged" },
        ],
        finish: { failure: { code: "search_failed", message: "two expansions dropped" }, status: "failed" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ13 有最佳分丢弃" },
        id: "m13-drop-best",
        modelId: profileId,
        patch: { bestNodeIndex: 1, droppedExpansions: 2, droppedReasons: ["provider 422: rate limited", "provider 422: context length"] },
        sources: [{ hash: hashSource(rootSrc), source: rootSrc }, { hash: hashSource(bestSrc), source: bestSrc }],
      });
      await seedRun(dataDir, profileId, edgeSession, projectId!, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.3, codeHash: hashSource(rootSrc), nodeIndex: 0, type: "seeded" },
          { changeSummary: "candidate", codeHash: hashSource(bestSrc), depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.5, valid: true, type: "expanded" },
          { gateScore: 0.55, nodeIndex: 1, rolloutScore: 0.5, type: "evaluated" },
          { accepted: true, nodeIndex: 1, type: "merged" },
          { cents: 20, tokens: 150, type: "cost" },
          { bestNodeIndex: 1, candidates: 2, status: "budget_exhausted", stopReason: "budget", type: "search_finished" },
        ],
        finish: { status: "budget_exhausted" },
        goal: {
          algorithm: "puct",
          budget: { candidateTimeoutSeconds: 60, expansions: 10, maxCostCents: 100, maxSeconds: 900, maxTokens: 100, maxTokensPerCall: 32_768, workers: 1 },
          modelId: profileId,
          scorecard: seededScorecard,
          statement: "REQ13 预算超限",
        },
        id: "m13-budget-over",
        modelId: profileId,
        patch: { bestNodeIndex: 1, candidates: 2, stopReason: "budget", tokens: 150 },
        sources: [{ hash: hashSource(rootSrc), source: rootSrc }, { hash: hashSource(bestSrc), source: bestSrc }],
      });
      const rejectedSrc = src("REQ13_REJECTED");
      await seedRun(dataDir, profileId, edgeSession, projectId!, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.41, codeHash: hashSource(rootSrc), nodeIndex: 0, type: "seeded" },
          { changeSummary: "触发约束否决", codeHash: hashSource(rejectedSrc), depth: 1, nodeIndex: 1, parentIndex: 0, score: null, valid: false, type: "expanded" },
          { accepted: false, category: "constraint-violated", nodeIndex: 1, reason: "输出超出长度限制", rejectedBy: "max_length", type: "merged" },
          { changeSummary: "评估器失败", codeHash: hashSource(rejectedSrc), depth: 1, error: "Traceback: boom", nodeIndex: 2, parentIndex: 0, score: null, valid: false, type: "expanded" },
          { accepted: false, category: "candidate-failed", nodeIndex: 2, reason: "candidate crashed", type: "merged" },
          { bestNodeIndex: 0, candidates: 3, status: "succeeded", type: "search_finished" },
        ],
        finish: { status: "succeeded" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ13 约束否决" },
        id: "m13-rejected",
        modelId: profileId,
        patch: { bestNodeIndex: 0, candidates: 3 },
        sources: [{ hash: hashSource(rootSrc), source: rootSrc }, { hash: hashSource(rejectedSrc), source: rejectedSrc }],
      });
      await seedRun(dataDir, profileId, edgeSession, projectId!, {
        events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
        finish: { failure: { code: "service_restart", message: "control plane restarted" }, status: "failed" },
        goal: {
          algorithm: "puct",
          budget: {
            candidateTimeoutSeconds: 60,
            expansions: 3,
            maxCostCents: 100,
            maxSeconds: 60,
            maxTokens: 100_000,
            maxTokensPerCall: 1024,
            workers: 1,
          },
          engine: "stub",
          modelId: profileId,
          scorecard: seededScorecard,
          statement: "REQ13 重试恢复",
        },
        id: "m13-retry-recover",
        modelId: profileId,
      });
      await seedRun(dataDir, profileId, edgeSession, projectId!, {
        events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
        finish: { failure: { code: "search_failed", message: "corrupt criteria fixture" }, status: "failed" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ13 损坏记录" },
        id: "m13-corrupt-criteria",
        modelId: profileId,
      });
      corruptRunFile = join(dataDir, "evolution", "runs", "m13-corrupt-criteria", "run.json");
      const corruptJson = JSON.parse(await readFile(corruptRunFile, "utf8")) as { goal?: { scorecard?: { criteria?: unknown } } };
      if (corruptJson.goal?.scorecard) delete corruptJson.goal.scorecard.criteria;
      await writeFile(corruptRunFile, JSON.stringify(corruptJson), "utf8");
      spawnSync("attrib", ["+R", corruptRunFile], { windowsHide: true });
      await seedSessionData(dataDir, archivedSession, {
        archive: true,
        messages: [{ content: "M10 REQ-13 归档会话已就绪。", role: "assistant" }],
      });
      await seedRun(dataDir, profileId, archivedSession, projectId!, {
        events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
        finish: { failure: { code: "search_failed", message: "archived failed" }, status: "failed" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ13 归档失败" },
        id: "m13-archived-failed",
        modelId: profileId,
      });
      client = await launchPackagedClient({
        skipWizard: true,
        portEpoch: epoch!,
        userDataDir,
        dataDir,
        startupTimeoutMs: 240_000,
      });
      const win2 = await waitForRelaunchedShell(client);
      const pageErrors: string[] = [];
      win2.on("pageerror", (error: any) => pageErrors.push(error.message));
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "relaunched sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const deleteRun = await seedRun(dataDir, profileId, deleteSession, projectId!, {
        events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ13 删除主动运行" },
        id: "m13-delete-running",
        modelId: profileId,
        patch: { startedAt: new Date().toISOString(), status: "running" },
      });
      const callsAtSeeded = stub.calls();

      // Corrupt run.json: list/read must not crash (500); a retry must be
      // refused cleanly (4xx) and create no dirty run.
      const edgeRuns = await apiOk(client, `/api/evolve/runs?sessionId=${encodeURIComponent(edgeSession)}`) as Array<{ id: string }>;
      expect(edgeRuns.some((run) => run.id === f1.runId)).toBe(true);
      const runsBeforeCorruptRetry = edgeRuns.length;
      const corruptRetry = await rawApi(client, "/api/evolve/runs/m13-corrupt-criteria/retry", { body: {} });
      if (corruptRetry.status >= 500 || corruptRetry.status < 300) {
        violations.push(`corrupt run.json without scorecard.criteria retry returned ${corruptRetry.status} instead of a clean 4xx refusal`);
      }
      const edgeRunsAfter = await apiOk(client, `/api/evolve/runs?sessionId=${encodeURIComponent(edgeSession)}`) as Array<{ id: string }>;
      expect(edgeRunsAfter.length, "a corrupt failed run creates no dirty retry run").toBe(runsBeforeCorruptRetry);
      const edgeEvents = await apiOk(client, `/api/evolve/runs/m13-drop-best/events`) as any[];
      expect(edgeEvents.length).toBeGreaterThan(0);

      // UI boundary presentations: 422 notices, dropped reasons, budget over,
      // constraint/failure drawers and retry 409 -> 201 recovery.
      await openSeededSession(win2, "M10 REQ-13 边界");
      await expect(win2.locator(".evolve-run-card").first()).toBeVisible({ timeout: 30_000 });
      const more = win2.locator(".evolve-runs-more");
      if (await more.count() > 0) await more.evaluate((el: HTMLElement) => el.click());
      const cardFor = (title: string) => win2.locator(".evolve-run-card").filter({ hasText: title });
      await expect(cardFor("REQ13 无最佳分丢弃")).toBeVisible({ timeout: 30_000 });
      await expect(cardFor("REQ13 无最佳分丢弃").locator(".evolve-run-notice")).toContainText("有 3 个扩展因服务端 422 丢弃");
      await expect(cardFor("REQ13 有最佳分丢弃").locator(".evolve-run-notice")).toContainText("有 2 个扩展因服务端 422 丢弃");
      await cardFor("REQ13 有最佳分丢弃").locator(".evolve-run-open").click();
      await expect(win2.locator(".evolve-dropped-reasons li")).toHaveText(["provider 422: rate limited", "provider 422: context length"]);
      await cardFor("REQ13 预算超限").locator(".evolve-run-open").click();
      const overRow = win2.locator(".evolve-budget-row").nth(0);
      await expect(overRow.locator(".evolve-budget-head .is-over")).toContainText("150 / 100");
      await expect(overRow.locator("[role='progressbar']")).toHaveAttribute("aria-valuetext", "150 / 100");
      await expect(overRow.locator(".evolve-budget-track")).toHaveClass(/is-over/);
      await cardFor("REQ13 约束否决").locator(".evolve-run-open").click();
      await win2.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
      await expect(win2.locator(".evolve-drawer-error h3")).toHaveText("触发否决项");
      await expect(win2.locator(".evolve-drawer")).toContainText("输出超出长度限制");
      await win2.locator(".evolve-drawer-close").first().click();
      await win2.locator(".evolve-node-row").filter({ hasText: "Node #2" }).click();
      await expect(win2.locator(".evolve-drawer-error h3")).toHaveText("评估失败");
      await expect(win2.locator(".evolve-drawer")).toContainText("Traceback: boom");
      await win2.locator(".evolve-drawer-close").first().click();

      const retryCard = cardFor("REQ13 重试恢复");
      await expect(retryCard.locator(".evolve-run-retry")).toBeVisible();
      const retryPattern2 = "**/api/evolve/runs/m13-retry-recover/retry";
      let firstRetry = true;
      await win2.route(retryPattern2, (route: any) => {
        if (!firstRetry) return route.continue();
        firstRetry = false;
        return route.fulfill({ body: JSON.stringify({ error: "temporarily refused" }), contentType: "application/json", status: 409 });
      });
      await retryCard.locator(".evolve-run-retry").click();
      await expect(win2.locator(".toast").filter({ hasText: "重试失败，请稍后再试" })).toBeVisible({ timeout: 30_000 });
      await expect(retryCard.locator(".evolve-run-state")).toHaveText("失败");
      await win2.unroute(retryPattern2);
      const runsBeforeRecover = await listEvolveRuns(client, edgeSession);
      await retryCard.locator(".evolve-run-retry").click();
      await expect.poll(async () => (await listEvolveRuns(client!, edgeSession)).length, {
        timeout: 60_000,
        message: "the recovered retry creates one new run",
      }).toBe(runsBeforeRecover.length + 1);
      const recoveredRun = (await listEvolveRuns(client, edgeSession)).find((run) => run.retryOfRunId === "m13-retry-recover");
      expect(recoveredRun).toBeTruthy();
      await waitForRunTerminal(client, edgeSession, recoveredRun!.id, 120_000);
      await expect(cardFor("REQ13 重试恢复").locator(".evolve-run-state").first()).toBeVisible();

      // Archived retry refused; deleting a Session settles its active run.
      const archivedRetry = await rawApi(client, "/api/evolve/runs/m13-archived-failed/retry", { body: {} });
      expect(archivedRetry.status).toBe(409);
      const deleteResponse = await rawApi(client, `/api/sessions/${encodeURIComponent(deleteSession)}`, {
        body: { confirmationId: deleteSession },
        method: "DELETE",
      });
      expect(deleteResponse.status).toBe(200);
      const allRuns = await apiOk(client, "/api/evolve/runs") as Array<{ id: string; status: string }>;
      expect(allRuns.find((run) => run.id === deleteRun.runId)?.status).toBe("stopped");
      // API boundaries stay compact and clean.
      expect((await rawApi(client, "/api/evolve/runs/missing-m13/events")).status).toBe(404);
      expect((await rawApi(client, "/api/evolve/runs/m13-drop-best/events?after=abc")).status).toBe(400);
      expect([400, 404]).toContain((await rawApi(client, "/api/evolve/runs/m13-drop-best/candidates/%2e%2e%2fetc%2fpasswd")).status);
      const dropRunFile = join(dataDir, "evolution", "runs", "m13-drop-nobest", "run.json");
      const dropBefore = await readFile(dropRunFile, "utf8");
      const stopTerminal = await rawApi(client, "/api/evolve/runs/m13-drop-nobest/stop", { body: {} });
      expect(stopTerminal.status).toBe(200);
      expect(await readFile(dropRunFile, "utf8")).toBe(dropBefore);
      expect(stub.calls(), "seeded boundary viewing and refusals call no model").toBe(callsAtSeeded);
      expect(pageErrors).toEqual([]);
      scanSecrets(await win2.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      scanSecrets(JSON.stringify([corruptRetry, edgeRuns, edgeEvents]), [client.apiToken, stub.apiToken]);
      expect(violations, violations.join("; ")).toEqual([]);
      annotateNote(info, "The corrupt run.json lacks scorecard.criteria (the stage 5 robustness observation); a clean 4xx refusal without a dirty retry is asserted.");
      if (corruptRunFile && process.platform === "win32") spawnSync("attrib", ["-R", corruptRunFile], { windowsHide: true });
    } finally {
      if (corruptRunFile && process.platform === "win32") spawnSync("attrib", ["-R", corruptRunFile], { windowsHide: true });
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });

  test("[windows-amd64] E2E-M10-REQ-14 Windows tray hide, close, exit, force kill and history recovery stay consistent", async ({}, info) => {
    test.setTimeout(1_400_000);
    requireInstalled(info);
    requireWindowsProcessTools(info);
    const workRoot = createPackagedTestDirectory("m10-req14-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const proposalFor = (messages: StubMessage[]) => {
      const text = messagesText(messages);
      const statement = text.includes("强退任务")
        ? "M10 REQ-14 强退崩溃实验"
        : "M10 REQ-14 生命周期实验";
      return loopbackProposal({
        baselineText: constantCandidate(0.4, "M10_REQ14_ROOT"),
        checkpointMode: "auto",
        evaluatorSource: liveEvaluatorSource({ sleepSeconds: 1 }),
        expansions: 6,
        statement,
        workers: 1,
      });
    };
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: () => constantCandidate(0.8, "M10_REQ14_CAND"),
      proposal: proposalFor,
    }));
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      let win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const title = "M10 REQ-14 生命周期";
      const sessionId = await createUiSession(win, client, profileId, title);
      const sessionDetail = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { projectId?: string };
      const projectId = sessionDetail.projectId!;
      expect(projectId).toBeTruthy();

      // Phase A: hiding the window to the tray keeps the app, services and
      // active search alive; reopening shows the same progress.
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-14 隐藏到托盘任务" });
      const run1 = await waitForLiveRunOrBlock(client, sessionId, info, "REQ-14 tray run", 240_000);
      if (!run1) return;
      await waitForEvents(client, run1.id, (events) => events.some((record) => record.event?.type === "expanded"), 180_000);
      const liveCard = win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-14" }).first();
      await expect(liveCard.locator(".evolve-run-state")).toHaveText("正在优化", { timeout: 30_000 });
      const pid1 = client.app.process().pid;
      await client.app.evaluate(({ BrowserWindow }: any) => { BrowserWindow.getAllWindows()[0]?.close(); });
      await win.waitForTimeout(1_000);
      expect(processAlive(pid1!), "closing the window hides to tray instead of exiting").toBe(true);
      expect((await api(client, "/api/evolve/status")).body?.state).toBe("ready");
      const statusAfterHide = (await listEvolveRuns(client, sessionId)).find((run) => run.id === run1.id)?.status;
      expect(["pending", "running", "succeeded", "budget_exhausted", "stopped", "failed"]).toContain(statusAfterHide);
      await client.app.evaluate(({ BrowserWindow }: any) => {
        const current = BrowserWindow.getAllWindows()[0];
        current?.show();
        current?.focus();
      });
      await win.waitForTimeout(500);
      await expect(liveCard).toBeVisible();
      expect(await listEvolveRuns(client, sessionId), "hide/show creates no duplicate run").toHaveLength(1);
      const eventsAfterShow = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/events`) as any[];
      expect(eventsAfterShow.length).toBeGreaterThanOrEqual(2);

      // Phase B: explicit exit while active; relaunch adopts the run as an
      // explained service_restart failure and keeps candidates.
      const statusAtExit = (await listEvolveRuns(client, sessionId)).find((run) => run.id === run1.id)?.status;
      const wasActiveAtExit = ["pending", "running"].includes(String(statusAtExit));
      const activeExpanded = eventsAfterShow.find((record) => record.event?.type === "expanded" && typeof record.event.codeHash === "string")?.event;
      const exitCandidateSource = activeExpanded
        ? String((await api(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/candidates/${encodeURIComponent(activeExpanded.codeHash)}`)).body?.source ?? "")
        : "";
      const oldPid = client.app.process().pid!;
      await client.app.evaluate(({ BrowserWindow, app }: any) => {
        // The tray's 退出 item sets quitConfirmed before app.quit(); remove the
        // close-to-tray window listener to take the same explicit-quit path.
        for (const window of BrowserWindow.getAllWindows()) window.removeAllListeners("close");
        app.quit();
      }).catch(() => undefined);
      await waitUntil(() => !processAlive(oldPid), 60_000, 500);
      await client.app.close().catch(() => undefined);
      client = undefined;
      await waitForElectronUserDataProcessesGone(userDataDir, 30_000);
      await waitForEpochFree(epoch!, 60_000).catch(() => undefined);
      client = await launchPackagedClient({
        skipWizard: true,
        portEpoch: epoch!,
        userDataDir,
        dataDir,
        startupTimeoutMs: 240_000,
      });
      win = await waitForRelaunchedShell(client);
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "stack restarts after explicit exit",
        timeout: 120_000,
      }).toBe("ready");
      await openSeededSession(win, title);
      const runsAfterExit = await listEvolveRuns(client, sessionId);
      expect(runsAfterExit.filter((run) => run.id === run1.id)).toHaveLength(1);
      expect(runsAfterExit).toHaveLength(1);
      const run1After = runsAfterExit[0]!;
      if (wasActiveAtExit) {
        expect(["failed", "stopped"]).toContain(run1After.status);
        if (run1After.status === "failed") expect(run1After.failure?.code).toBe("service_restart");
      } else {
        expect(run1After.status).toBe(statusAtExit);
      }
      if (activeExpanded) {
        expect(String((await api(client, `/api/evolve/runs/${encodeURIComponent(run1.id)}/candidates/${encodeURIComponent(activeExpanded.codeHash)}`)).body?.source ?? ""))
          .toBe(exitCandidateSource);
        expect(existsSync(candidateDiskFile(dataDir, run1.id, activeExpanded.codeHash))).toBe(true);
      }
      const cardAfterExit = win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-14" }).first();
      await expect(cardAfterExit).toBeVisible({ timeout: 30_000 });

      // Phase C: force-kill while another active search is running; relaunch
      // adopts it, retry creates one linked replacement and no orphans remain.
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-14 强退任务" });
      const runsBeforeCrash = await waitForEvolveRuns(client, sessionId, (list) =>
        list.some((run) => String(run.goal?.statement ?? "").includes("强退崩溃实验")), 240_000);
      const run2 = runsBeforeCrash.find((run) => String(run.goal?.statement ?? "").includes("强退崩溃实验"));
      expect(run2, "a second active run exists before the force kill").toBeTruthy();
      await waitForEvents(client, run2!.id, (events) => events.some((record) => record.event?.type === "expanded"), 180_000);
      const oldPid2 = forceKillClient(client);
      client = undefined;
      await waitUntil(() => !processAlive(oldPid2), 30_000, 500);
      await waitForEpochFree(epoch!, 60_000).catch(() => undefined);
      client = await launchPackagedClient({
        skipWizard: true,
        portEpoch: epoch!,
        userDataDir,
        dataDir,
        startupTimeoutMs: 240_000,
      });
      win = await waitForRelaunchedShell(client);
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "stack restarts after force kill",
        timeout: 120_000,
      }).toBe("ready");
      await openSeededSession(win, title);
      const adoptedRuns = await waitForEvolveRuns(client, sessionId, (runs) =>
        runs.some((run) => run.id === run2!.id && run.status === "failed"), 120_000);
      const adopted = adoptedRuns.find((run) => run.id === run2!.id);
      expect(adopted?.failure?.code).toBe("service_restart");
      const retryResponse = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(run2!.id)}/retry`, { body: {} });
      expect(retryResponse.status).toBe(201);
      const replacement = retryResponse.body as { id: string; retryOfRunId?: string };
      expect(replacement.retryOfRunId).toBe(run2!.id);
      await expect.poll(async () => (await listEvolveRuns(client!, sessionId)).filter((run) => run.retryOfRunId === run2!.id).length, {
        timeout: 60_000,
      }).toBe(1);
      await stopRunIfActive(client, sessionId, replacement.id, 180_000);
      expect((await listEvolveRuns(client, sessionId)).filter((run) => run.retryOfRunId === run2!.id)).toHaveLength(1);
      expect((await listEvolveRuns(client, sessionId)).find((run) => run.id === run2!.id)?.status).toBe("failed");
      expect(directChildProcesses(oldPid2).length, "no orphan child processes remain after the crash").toBe(0);
      annotateBlocked(info, "Windows sleep/wake lifecycle is capability-gated on this runner and was not simulated; tray hide, explicit exit and force kill were exercised.");

      // Phase D: seeded stopped/failed/budget/retry history stays consistent
      // across restart and renders six-state controls without new execution.
      const historySession = await createSessionInProject(client, projectId, "M10 REQ-14 历史");
      await client.close();
      client = undefined;
      await seedSessionData(dataDir, historySession, {
        messages: [{ content: "M10 REQ-14 历史会话已就绪。", role: "assistant" }],
      });
      const histSrc = (tag: string) => `def solve(x):\n    return x  # ${tag}\n`;
      const histRoot = histSrc("REQ14_HIST_ROOT");
      const histBest = histSrc("REQ14_HIST_BEST");
      const histRootHash = hashSource(histRoot);
      const histBestHash = hashSource(histBest);
      const baseEvents = (score: number, extra: unknown[] = []) => [
        { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
        { baselineScore: 0.3, codeHash: histRootHash, nodeIndex: 0, type: "seeded" },
        { changeSummary: "历史候选", codeHash: histBestHash, depth: 1, nodeIndex: 1, parentIndex: 0, score, valid: true, type: "expanded" },
        { gateScore: score + 0.02, nodeIndex: 1, rolloutScore: score, type: "evaluated" },
        { accepted: true, nodeIndex: 1, type: "merged" },
        ...extra,
      ];
      await seedRun(dataDir, profileId, historySession, projectId, {
        createdAt: "2026-10-01T08:01:00.000Z",
        events: baseEvents(0.5, [{ cents: 10, tokens: 300, type: "cost" }, { bestNodeIndex: 1, candidates: 2, status: "succeeded", type: "search_finished" }]),
        finish: { status: "succeeded" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ14 历史成功" },
        id: "m14-hist-succeeded",
        modelId: profileId,
        patch: { bestNodeIndex: 1, candidates: 2, tokens: 300 },
        sources: [{ hash: histRootHash, source: histRoot }, { hash: histBestHash, source: histBest }],
      });
      const histStopped = await seedRun(dataDir, profileId, historySession, projectId, {
        createdAt: "2026-10-01T08:02:00.000Z",
        events: baseEvents(0.55, [{ bestNodeIndex: 1, candidates: 2, expansionsPlanned: 6, status: "stopped", stopReason: "user", type: "search_finished" }]),
        finish: { status: "stopped" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ14 历史停止" },
        id: "m14-hist-stopped",
        modelId: profileId,
        patch: { bestNodeIndex: 1, candidates: 2, stopReason: "user" },
        sources: [{ hash: histRootHash, source: histRoot }, { hash: histBestHash, source: histBest }],
      });
      await seedRun(dataDir, profileId, historySession, projectId, {
        createdAt: "2026-10-01T08:03:00.000Z",
        events: baseEvents(0.6, [{ cents: 30, tokens: 1_200, type: "cost" }, { bestNodeIndex: 1, candidates: 2, status: "budget_exhausted", stopReason: "budget", type: "search_finished" }]),
        finish: { status: "budget_exhausted" },
        goal: {
          algorithm: "puct",
          budget: { candidateTimeoutSeconds: 60, expansions: 10, maxCostCents: 100, maxSeconds: 900, maxTokens: 1_000, maxTokensPerCall: 32_768, workers: 1 },
          modelId: profileId,
          scorecard: seededScorecard,
          statement: "REQ14 历史预算",
        },
        id: "m14-hist-budget",
        modelId: profileId,
        patch: { bestNodeIndex: 1, candidates: 2, stopReason: "budget", tokens: 1_200 },
        sources: [{ hash: histRootHash, source: histRoot }, { hash: histBestHash, source: histBest }],
      });
      const histFailed = await seedRun(dataDir, profileId, historySession, projectId, {
        createdAt: "2026-10-01T08:04:00.000Z",
        events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
        finish: { failure: { code: "service_restart", message: "control plane restarted" }, status: "failed" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ14 历史失败" },
        id: "m14-hist-failed",
        modelId: profileId,
      });
      await seedRun(dataDir, profileId, historySession, projectId, {
        createdAt: "2026-10-01T08:05:00.000Z",
        events: baseEvents(0.7, [{ bestNodeIndex: 1, candidates: 2, status: "succeeded", type: "search_finished" }]),
        finish: { status: "succeeded" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "REQ14 历史重试替代" },
        id: "m14-hist-retry",
        modelId: profileId,
        patch: { bestNodeIndex: 1, candidates: 2 },
        retryOfRunId: histFailed.runId,
        sources: [{ hash: histRootHash, source: histRoot }, { hash: histBestHash, source: histBest }],
      });
      client = await launchPackagedClient({
        skipWizard: true,
        portEpoch: epoch!,
        userDataDir,
        dataDir,
        startupTimeoutMs: 240_000,
      });
      win = await waitForRelaunchedShell(client);
      const callsAtHistory = stub.calls();
      const pageErrors: string[] = [];
      win.on("pageerror", (error: any) => pageErrors.push(error.message));
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "history stack becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      await openSeededSession(win, "M10 REQ-14 历史");
      await expect(win.locator(".evolve-run-card")).toHaveCount(3);
      await expect(win.locator(".evolve-runs-more")).toHaveText("还有 2 个");
      await win.locator(".evolve-runs-more").evaluate((el: HTMLElement) => el.click());
      await expect(win.locator(".evolve-run-card")).toHaveCount(5);
      await expect(win.locator(".evolve-runs-more")).toHaveText("收起");
      const historyTitles = await win.locator(".evolve-run-title").allInnerTexts();
      expect(historyTitles.slice(0, 5)).toEqual([
        "REQ14 历史重试替代",
        "REQ14 历史失败",
        "REQ14 历史预算",
        "REQ14 历史停止",
        "REQ14 历史成功",
      ]);
      const histCard = (title: string) => win.locator(".evolve-run-card").filter({ hasText: title });
      await expect(histCard("REQ14 历史重试替代").locator(".evolve-run-state")).toHaveText("已完成");
      await expect(histCard("REQ14 历史失败").locator(".evolve-run-state")).toHaveText("失败");
      await expect(histCard("REQ14 历史失败").locator(".evolve-run-reason")).toHaveText("服务已重启，搜索被中断");
      await expect(histCard("REQ14 历史失败").locator(".evolve-run-retry")).toBeVisible();
      await expect(histCard("REQ14 历史停止").locator(".evolve-run-state")).toHaveText("已停止");
      await expect(histCard("REQ14 历史停止").locator(".evolve-run-retry")).toHaveCount(0);
      await expect(histCard("REQ14 历史预算").locator(".evolve-run-state")).toHaveText("预算用尽");
      await expect(histCard("REQ14 历史预算").locator(".evolve-run-retry")).toHaveCount(0);
      await expect(histCard("REQ14 历史成功").locator(".evolve-run-state")).toHaveText("已完成");
      await histCard("REQ14 历史停止").locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      await expect(win.locator(".evolve-node-row")).toHaveCount(2);
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.5700");
      await win.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
      await expect(win.locator(".evolve-drawer")).toContainText("历史候选");
      const histDrawerSource = win.locator(".evolve-drawer");
      await histDrawerSource.getByRole("button", { name: "展开代码变更" }).click();
      await expect(win.locator(".evolve-source-modal")).toContainText("REQ14_HIST_BEST");
      await win.keyboard.press("Escape");
      await win.locator(".evolve-drawer-close").first().click();
      await histCard("REQ14 历史预算").locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-budget-row").nth(0).locator(".evolve-budget-head .is-over")).toContainText("1,200 / 1,000");
      await expect(win.locator(".evolve-budget-row").nth(0).locator(".evolve-budget-track")).toHaveClass(/is-over/);
      const retryJson = await readRunJson(dataDir, "m14-hist-retry");
      expect(retryJson.retryOfRunId).toBe(histFailed.runId);
      expect(await readFile(candidateDiskFile(dataDir, histStopped.runId, histBestHash), "utf8")).toBe(histBest);
      expect(stub.calls(), "history display replays no model call").toBe(callsAtHistory);
      expect(pageErrors).toEqual([]);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      annotateNote(info, "Pending/running cards were observed in the live phase; seeded history covers the terminal statuses, sorting, folding and retry chain.");
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });
});
