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
 * M10 Evolve Windows installed-client primary cases for real deterministic
 * PUCT/OpenEvolve candidates and scoring (REQ-06/REQ-07), mixed evaluation
 * states and stopping (REQ-08), dynamic best/selected/source consistency
 * (REQ-09), seeded rendering boundaries (WIN-14) and XSS/traversal/read-only
 * API boundaries (WIN-16).
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import {
  annotateNote,
  api,
  apiOk,
  candidateDiskFile,
  candidateScore,
  checkpointAnswer,
  closeClient,
  constantCandidate,
  createPackagedTestDirectory,
  createProjectSession,
  createSessionInProject,
  createUiSession,
  ensureShell,
  existsSync,
  hashSource,
  isDraftRequest,
  launchInstalledClient,
  launchPackagedClient,
  listEvolveRuns,
  LIVE_MUTATION_SOURCE,
  liveAgentReply,
  liveEvaluatorSource,
  loopbackProposal,
  mkdirSync,
  messagesText,
  openArchivedSession,
  openEvolveDialog,
  openSeededSession,
  rawApi,
  readRunJson,
  requireInstalled,
  requireSeedModules,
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
  waitForLiveRunOrBlock,
  waitForRelaunchedShell,
  waitForRunTerminal,
  waitForShell,
  waitForUrlAndLocale,
  withSeededClient,
  writeFileSync,
  type PackagedClientHandle,
  type StubMessage,
  type StubReply,
} from "./packaged-m10-evolve-support.ts";

function thousands(value: number): string {
  return value.toLocaleString("en-US");
}

function uiTokensText(text: string): boolean {
  return /\d[\d,]*\s*\/\s*\d[\d,]*/u.test(text);
}

function uniqueNodeIndexes(events: ReadonlyArray<any>): number[] {
  const indexes = new Set<number>();
  for (const record of events) {
    const event = record.event;
    if ((event?.type === "seeded" || event?.type === "expanded") && typeof event.nodeIndex === "number") {
      indexes.add(event.nodeIndex);
    }
  }
  return [...indexes].sort((left, right) => left - right);
}

interface ScoredCandidate {
  evaluatedScore?: number;
  hash: string;
  nodeIndex: number;
  source: string;
}

async function runDeterministicSearchTest(
  info: TestInfo,
  options: { algorithm: "openevolve" | "puct"; caseId: string; marker: string; restart?: boolean },
): Promise<void> {
  requireInstalled(info);
  const workRoot = createPackagedTestDirectory(`m10-${options.caseId.toLowerCase()}-`);
  const userDataDir = join(workRoot, "userData");
  const dataDir = join(workRoot, "data 中文 路径");
  const values = [0.55, 0.65, 0.75, 0.85];
  const baseline = constantCandidate(0.4, `M10_${options.caseId}_ROOT`);
  const proposal = loopbackProposal({
    algorithm: options.algorithm,
    baselineText: baseline,
    checkpointMode: "auto",
    evaluatorSource: liveEvaluatorSource(),
    expansions: 4,
    statement: `M10 ${options.caseId} ${options.marker} 确定性搜索`,
    workers: 1,
  });
  const stub = await startScriptedStub(scriptedLiveStub({
    mutation: (call) => constantCandidate(values[(call - 1) % values.length]!, `M10_${options.caseId}_C${call}`),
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
    const title = `M10 ${options.caseId} 确定性搜索`;
    const sessionId = await createUiSession(win, client, profileId, title);
    await sendDesignViaDialog(win, { confirm: false, task: `${options.marker} 确定性搜索任务` });
    const run = await waitForLiveRunOrBlock(client, sessionId, info, `${options.caseId} real search`, 240_000);
    const terminal = await waitForRunTerminal(client, sessionId, run.id, 360_000);
    expect(["succeeded", "budget_exhausted"]).toContain(terminal.status);
    const runs = await listEvolveRuns(client, sessionId);
    expect(runs, "the design created exactly one run").toHaveLength(1);
    expect(terminal.goal?.algorithm).toBe(options.algorithm);
    expect(String(terminal.goal?.statement ?? "")).toContain(options.marker);
    expect(terminal.goal?.checkpointMode).toBe("auto");

    const events = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[];
    const started = events.find((record) => record.event?.type === "search_started")?.event;
    expect(started?.algorithm).toBe(options.algorithm);
    const seeded = events.find((record) => record.event?.type === "seeded")?.event;
    expect(Number(seeded?.baselineScore), "the deterministic baseline scores 0.4").toBeCloseTo(0.4, 3);
    if (options.algorithm === "openevolve") {
      expect(events.some((record) => record.event?.type === "inserted"), "OpenEvolve emits insertion events").toBe(true);
    } else {
      expect(events.some((record) => record.event?.type === "inserted"), "PUCT does not emit OpenEvolve insertion events").toBe(false);
    }

    const expanded = new Map<number, { codeHash: string; changeSummary?: string }>();
    const evaluatedScores = new Map<number, number>();
    for (const record of events) {
      const event = record.event;
      if (event?.type === "expanded" && typeof event.nodeIndex === "number" && typeof event.codeHash === "string") {
        expanded.set(event.nodeIndex, { changeSummary: event.changeSummary, codeHash: event.codeHash });
      }
      if (event?.type === "evaluated" && typeof event.nodeIndex === "number") {
        const score = typeof event.gateScore === "number" ? event.gateScore : event.rolloutScore;
        if (typeof score === "number") evaluatedScores.set(event.nodeIndex, score);
      }
    }
    const candidates: ScoredCandidate[] = [];
    for (const [nodeIndex, entry] of expanded) {
      const response = await api(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/candidates/${encodeURIComponent(entry.codeHash)}`);
      expect(response.status, `candidate ${entry.codeHash} is readable`).toBe(200);
      const source = String(response.body?.source ?? "");
      expect(source.trim().length).toBeGreaterThan(0);
      const diskFile = candidateDiskFile(dataDir, run.id, entry.codeHash);
      expect(existsSync(diskFile), `candidate ${entry.codeHash} exists on disk`).toBe(true);
      const evaluatedScore = evaluatedScores.get(nodeIndex);
      if (evaluatedScore !== undefined) {
        const expected = candidateScore(source);
        expect(evaluatedScore, `independent score for node ${nodeIndex} (${source.trim()})`).toBeCloseTo(expected, 3);
      }
      candidates.push({ ...(evaluatedScore === undefined ? {} : { evaluatedScore }), hash: entry.codeHash, nodeIndex, source });
    }
    const distinctHashes = new Set(candidates.map((entry) => entry.hash));
    const distinctScores = new Set(candidates.filter((entry) => entry.evaluatedScore !== undefined).map((entry) => entry.evaluatedScore!.toFixed(4)));
    expect(distinctHashes.size, "at least two distinct candidate sources").toBeGreaterThanOrEqual(2);
    expect(distinctScores.size, "at least two distinct evaluated scores").toBeGreaterThanOrEqual(2);
    const evaluated = candidates.filter((entry) => entry.evaluatedScore !== undefined);
    expect(evaluated.length).toBeGreaterThanOrEqual(2);
    const bestCandidate = evaluated.reduce((best, entry) => entry.evaluatedScore! > best.evaluatedScore! ? entry : best);
    const finished = events.find((record) => record.event?.type === "search_finished")?.event;
    expect(finished?.bestNodeIndex, "search_finished names the argmax node").toBe(bestCandidate.nodeIndex);
    expect(terminal.bestNodeIndex, "the run record's best node matches argmax").toBe(bestCandidate.nodeIndex);

    // Panel: nodes/chart/tree/best marker/overview/budget/fullscreen/diff/source.
    const card = win.locator(".evolve-run-card").filter({ hasText: `M10 ${options.caseId}` }).first();
    await expect(card).toBeVisible({ timeout: 60_000 });
    await card.locator(".evolve-run-open").click();
    await expect(win.locator("#evolve-panel-title")).toContainText(`M10 ${options.caseId}`);
    const nodeCount = uniqueNodeIndexes(events).length;
    await expect(win.locator(".evolve-node-row")).toHaveCount(nodeCount, { timeout: 30_000 });
    await expect(win.locator(".evolve-tree-node")).toHaveCount(nodeCount);
    await expect(win.locator(".evolve-chart-line")).toBeVisible();
    const overview = win.locator(".evolve-overview-value");
    expect((await overview.nth(0).innerText()).startsWith(bestCandidate.evaluatedScore!.toFixed(4))).toBe(true);
    await expect(overview.nth(3)).toHaveText(options.algorithm);
    await expect(win.locator(".evolve-node-row .evolve-node-best")).toHaveCount(1);
    const bestRow = win.locator(".evolve-node-row").filter({ has: win.locator(".evolve-node-best") });
    await expect(bestRow).toContainText(`Node #${bestCandidate.nodeIndex}`);
    const budgetRows = win.locator(".evolve-budget-row");
    await expect(budgetRows).toHaveCount(3);
    const tokenRow = budgetRows.nth(0).locator("[role='progressbar']");
    const tokenArtifact = await tokenRow.getAttribute("aria-valuetext");
    expect(uiTokensText(tokenArtifact ?? ""), `budget tokens read "${tokenArtifact}"`).toBe(true);
    const costEvent = [...events].reverse().find((record) => record.event?.type === "cost")?.event;
    if (costEvent && typeof costEvent.tokens === "number") {
      expect(tokenArtifact).toContain(thousands(costEvent.tokens));
    }
    await win.locator(".evolve-task-fullscreen").click();
    await expect(win.locator(".evolve-detail")).toHaveClass(/is-fullscreen/);
    await win.keyboard.press("Escape");
    await expect(win.locator(".evolve-detail")).not.toHaveClass(/is-fullscreen/);

    await win.locator(".evolve-node-row").filter({ hasText: `Node #${bestCandidate.nodeIndex}` }).click();
    const drawer = win.locator(".evolve-drawer");
    await expect(drawer).toContainText(`Node #${bestCandidate.nodeIndex}`);
    await expect(drawer).toContainText(bestCandidate.source.split("\n")[1]!.trim());
    await expect(drawer.locator(".evolve-diff-row.is-added")).not.toHaveCount(0);
    await drawer.getByRole("button", { name: "展开代码变更" }).click();
    const sourceModal = win.locator(".evolve-source-modal");
    await expect(sourceModal).toContainText(bestCandidate.source.split("\n")[1]!.trim());
    await win.keyboard.press("Escape");
    await expect(sourceModal).toBeHidden();
    await win.locator(".evolve-drawer-close").first().click();

    // Published winner artifact matches the best candidate source.
    const artifactEntries = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/artifact-directory`) as Array<{
      artifact: { name?: string; logicalName?: string };
      version: { content?: { hash?: string }; version?: number };
    }>;
    const expectedArtifact = `evolve/${run.id.slice(0, 8)}/candidate.py`;
    const winnerEntries = artifactEntries.filter((entry) => (entry.artifact.name ?? entry.artifact.logicalName) === expectedArtifact);
    expect(winnerEntries.length, `winner artifact ${expectedArtifact} is published`).toBeGreaterThanOrEqual(2);

    // Reload: identical history and no replay/execution or new model calls.
    const callsAtTerminal = stub.calls();
    const eventCount = events.length;
    const diskBefore = await readFile(candidateDiskFile(dataDir, run.id, bestCandidate.hash), "utf8");
    const detailBefore = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] };
    await win.reload({ waitUntil: "domcontentloaded" });
    await waitForShell(win);
    await openSeededSession(win, title);
    const reloadedCard = win.locator(".evolve-run-card").filter({ hasText: `M10 ${options.caseId}` }).first();
    await expect(reloadedCard).toBeVisible({ timeout: 30_000 });
    await reloadedCard.locator(".evolve-run-open").click();
    await expect(win.locator(".evolve-node-row")).toHaveCount(nodeCount, { timeout: 30_000 });
    expect((await win.locator(".evolve-overview-value").nth(0).innerText()).startsWith(bestCandidate.evaluatedScore!.toFixed(4))).toBe(true);
    await expect(win.locator(".evolve-node-row .evolve-node-best")).toHaveCount(1);
    await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
    const eventsAfter = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[];
    expect(eventsAfter.length, "reload does not append events").toBe(eventCount);
    expect(await readFile(candidateDiskFile(dataDir, run.id, bestCandidate.hash), "utf8")).toBe(diskBefore);
    expect((await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}`) as { messages: unknown[] }).messages.length).toBe(detailBefore.messages.length);
    expect(await listEvolveRuns(client, sessionId)).toHaveLength(1);
    expect(stub.calls(), "reloaded history makes no model call").toBe(callsAtTerminal);
    if (options.restart) {
      // G-存-01: a succeeded real run must survive a full installed-client
      // restart (not only a browser reload) with identical UI, API, disk and
      // published winner artifact, and no re-execution or model call.
      const artifactSummary = (entries: any[]) => entries
        .map((entry) => ({
          hash: entry.version?.content?.hash ?? null,
          name: entry.artifact?.name ?? entry.artifact?.logicalName ?? null,
          version: entry.version?.version ?? null,
        }))
        .sort((left, right) => String(left.name).localeCompare(String(right.name))
          || Number(left.version) - Number(right.version));
      const before = {
        artifacts: artifactSummary(artifactEntries),
        calls: stub.calls(),
        disk: diskBefore,
        events,
        runs: await listEvolveRuns(client, sessionId),
      };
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
      const relaunchedWin = await waitForRelaunchedShell(client);
      await openSeededSession(relaunchedWin, title);
      const restartedCard = relaunchedWin.locator(".evolve-run-card").filter({ hasText: `M10 ${options.caseId}` }).first();
      await expect(restartedCard).toBeVisible({ timeout: 60_000 });
      await restartedCard.locator(".evolve-run-open").click();
      await expect(relaunchedWin.locator(".evolve-node-row")).toHaveCount(nodeCount, { timeout: 30_000 });
      expect((await relaunchedWin.locator(".evolve-overview-value").nth(0).innerText()).startsWith(bestCandidate.evaluatedScore!.toFixed(4))).toBe(true);
      await expect(relaunchedWin.locator(".evolve-overview-value").nth(3)).toHaveText(options.algorithm);
      await expect(relaunchedWin.locator(".evolve-node-row .evolve-node-best")).toHaveCount(1);
      await expect(relaunchedWin.locator(".evolve-task-stop")).toHaveCount(0);
      const runsAfter = await listEvolveRuns(client, sessionId);
      expect(runsAfter).toEqual(before.runs);
      const eventsAfterRestart = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[];
      expect(eventsAfterRestart).toEqual(before.events);
      expect(await readFile(candidateDiskFile(dataDir, run.id, bestCandidate.hash), "utf8")).toBe(before.disk);
      const artifactsAfter = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/artifact-directory`) as any[];
      expect(artifactSummary(artifactsAfter)).toEqual(before.artifacts);
      expect(stub.calls(), "restarting the installed client performs no model call").toBe(before.calls);
      scanSecrets(await relaunchedWin.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      annotateNote(info, "Restarted the installed client on the same dataDir; UI, API, disk bytes and winner artifact stayed identical.");
    }
    const bodyText = await win.locator("body").innerText();
    scanSecrets(bodyText, [client.apiToken, stub.apiToken]);
    scanSecrets(JSON.stringify(events), [client.apiToken, stub.apiToken]);
    annotateNote(info, `Real ${options.algorithm} run produced ${candidates.length} candidates (${distinctHashes.size} distinct sources) with independently recomputed scores.`);
  } finally {
    await closeClient(client, stub, workRoot).catch(() => undefined);
    if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
  }
}

test.describe("packaged-m10-evolve-windows-search (windows-amd64)", { tag: tags }, () => {
  test("[windows-amd64] E2E-M10-REQ-06 real PUCT search yields deterministic candidates, independent scores and a consistent panel", async ({}, info) => {
    test.setTimeout(900_000);
    await runDeterministicSearchTest(info, { algorithm: "puct", caseId: "REQ-06", marker: "REQ06-PUCT" });
  });

  test("[windows-amd64] E2E-M10-REQ-07 real OpenEvolve search yields deterministic candidates, independent scores and a distinct algorithm view", async ({}, info) => {
    test.setTimeout(900_000);
    await runDeterministicSearchTest(info, { algorithm: "openevolve", caseId: "REQ-07", marker: "REQ07-OPENEVOLVE" });
  });

  test("[windows-amd64] E2E-M10-GAP-STORE-01 a succeeded real run survives a full installed-client restart with identical UI, API, disk and winner artifact", async ({}, info) => {
    test.setTimeout(1_200_000);
    await runDeterministicSearchTest(info, { algorithm: "puct", caseId: "GAP-STORE-01", marker: "GAPSTORE01", restart: true });
  });
});

test.describe("packaged-m10-evolve-windows-search zero-score (windows-amd64)", { tag: tags }, () => {
  test("[windows-amd64] E2E-M10-GAP-EDGE-03 a real zero-scoring candidate stays 0.0000 while a seed-won search publishes no winner", async ({}, info) => {
    // G-边-03 + G-存-02: a candidate that was really measured at 0.0 is not
    // failed or unevaluated; with the 0.4 baseline winning, no winner artifact
    // is published, and the history survives reload without a model call.
    test.setTimeout(900_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-gap-edge03-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const proposal = loopbackProposal({
      baselineText: constantCandidate(0.4, "M10_GAP_EDGE03_ROOT"),
      checkpointMode: "auto",
      evaluatorSource: liveEvaluatorSource(),
      expansions: 4,
      statement: "M10 GAP-EDGE-03 零分候选",
      workers: 1,
    });
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: () => constantCandidate(0.0, "M10_GAP_EDGE03_ZERO"),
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
      const title = "M10 GAP-EDGE-03 零分候选";
      const sessionId = await createUiSession(win, client, profileId, title);
      await sendDesignViaDialog(win, { confirm: false, task: "GAP-EDGE03 零分候选任务" });
      const run = await waitForLiveRunOrBlock(client, sessionId, info, "GAP-EDGE03 real search", 240_000);
      const terminal = await waitForRunTerminal(client, sessionId, run.id, 360_000);
      expect(terminal.status, "baseline beats a zero candidate and the search succeeds").toBe("succeeded");
      expect(terminal.bestNodeIndex, "the seed is still the best node").toBe(0);

      const events = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[];
      const zeroExpanded = events.find((record) => record.event?.type === "expanded"
        && record.event?.valid === true && Number(record.event?.score) === 0);
      expect(zeroExpanded, "a candidate was really measured at 0.0").toBeDefined();
      const zeroNode = zeroExpanded!.event.nodeIndex as number;
      const zeroEvaluated = events.find((record) => record.event?.type === "evaluated"
        && record.event?.nodeIndex === zeroNode);
      expect(Number(zeroEvaluated?.event?.gateScore ?? zeroEvaluated?.event?.reward), "the zero score is recorded, not dropped")
        .toBe(0);
      const zeroMerged = events.find((record) => record.event?.type === "merged" && record.event?.nodeIndex === zeroNode);
      expect(zeroMerged?.event?.accepted).toBe(false);
      expect(zeroMerged?.event?.category).toBe("below-threshold");
      const expandedFailed = events.find((record) => record.event?.type === "expanded"
        && record.event?.valid === false);
      expect(expandedFailed, "the zero candidate is the only expanded candidate and it is valid").toBeUndefined();

      // No candidate beat the seed: nothing is saved as a winner artifact.
      const artifactEntries = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/artifact-directory`) as any[];
      const evolveArtifacts = artifactEntries.filter((entry) => String(entry.artifact?.name ?? entry.artifact?.logicalName ?? "").startsWith("evolve/"));
      expect(evolveArtifacts, "a search where the seed won publishes no winner artifact").toHaveLength(0);

      const card = win.locator(".evolve-run-card").filter({ hasText: "M10 GAP-EDGE-03" }).first();
      await expect(card).toBeVisible({ timeout: 60_000 });
      await card.locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toContainText("M10 GAP-EDGE-03");
      const zeroRow = win.locator(".evolve-node-row").filter({ hasText: `Node #${zeroNode}` });
      await expect(zeroRow).toContainText("0.0000", { timeout: 30_000 });
      await expect(zeroRow).not.toHaveClass(/is-failed|is-cancelled/);
      await expect(zeroRow.locator(".evolve-node-score")).toHaveText("0.0000");
      const bestRow = win.locator(".evolve-node-row").filter({ has: win.locator(".evolve-node-best") });
      await expect(bestRow).toHaveCount(1);
      await expect(bestRow).toContainText("Node #0");
      await zeroRow.click();
      await expect(win.locator(".evolve-drawer-tile-value").first()).toHaveText("0.0000");
      await expect(win.locator(".evolve-drawer")).not.toContainText("未评估");
      await expect(win.locator(".evolve-drawer")).not.toContainText("评估失败");
      await win.locator(".evolve-drawer-close").first().click();

      const callsAtTerminal = stub.calls();
      const eventCount = events.length;
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      await openSeededSession(win, title);
      const reloadedCard = win.locator(".evolve-run-card").filter({ hasText: "M10 GAP-EDGE-03" }).first();
      await expect(reloadedCard).toBeVisible({ timeout: 30_000 });
      await reloadedCard.locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-node-row").filter({ hasText: `Node #${zeroNode}` })).toContainText("0.0000", { timeout: 30_000 });
      expect((await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[]).length).toBe(eventCount);
      const artifactsAfter = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/artifact-directory`) as any[];
      expect(artifactsAfter.filter((entry) => String(entry.artifact?.name ?? entry.artifact?.logicalName ?? "").startsWith("evolve/"))).toHaveLength(0);
      expect(stub.calls(), "reloaded history makes no model call").toBe(callsAtTerminal);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      annotateNote(info, "Zero-scoring candidate kept 0.0000 distinct from failed/unevaluated; seed won and no winner artifact was published.");
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });
});

function mixedStateEvaluatorSource(markerPath: string, sleepSeconds: number): string {
  return `import os, json, time, traceback
import evaluator_support
shards = [int(part) for part in os.environ['SCIENCE_AGENT_SHARDS'].split(',') if part != '']
values, failures = [], []
marker = ${JSON.stringify(markerPath)}
try:
    import candidate
except Exception:
    result = {'valid': False, 'metrics': {'score': 0}, 'error': 'case 0: candidate import failed: ' + traceback.format_exc()}
else:
    for shard in shards:
        try:
            value = float(evaluator_support.call_with_deadline(candidate.solve, int(shard), timeout=2.0))
            if not (-1.0e308 < value < 1.0e308):
                raise ValueError('candidate returned a non-finite score')
            values.append(value)
            if marker and abs(value - 0.4) > 1e-9:
                with open(marker, 'a', encoding='utf-8') as handle:
                    handle.write('shard %s value %s\\n' % (shard, value))
            if abs(value - 0.4) > 1e-9 and ${sleepSeconds} > 0:
                time.sleep(${sleepSeconds})
        except Exception as error:
            detail = getattr(error, 'traceback', '') or traceback.format_exc()
            failures.append('case %s: %s' % (shard, detail))
    if not values:
        result = {'valid': False, 'metrics': {'score': 0}, 'error': '; '.join(failures) or 'case 0: no candidate result'}
    else:
        result = {'valid': True, 'metrics': {'score': sum(values) / len(values)}, 'error': '; '.join(failures)}
with open(os.environ['SCIENCE_AGENT_RESULT'], 'w', encoding='utf-8') as output:
    json.dump(result, output)
`;
}

test.describe("packaged-m10-evolve-windows-search lifecycle (windows-amd64)", { tag: tags }, () => {
  test("[windows-amd64] E2E-M10-REQ-08 real mixed evaluation states distinguish unevaluated/failed/zero and stopping preserves candidates", async ({}, info) => {
    test.setTimeout(1_100_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req08 状态-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const markerPath = join(workRoot, "隔离 工作区", "marker.txt");
    mkdirSync(dirname(markerPath), { recursive: true });
    const proposal = loopbackProposal({
      baselineText: constantCandidate(0.4, "M10_REQ08_ROOT"),
      checkpointMode: "auto",
      evaluatorSource: mixedStateEvaluatorSource(markerPath, 2),
      expansions: 6,
      statement: "M10 REQ-08 混合评估状态",
      workers: 1,
    });
    const stub = await startScriptedStub(scriptedLiveStub({
      mutation: (call) => {
        if (call === 1) return constantCandidate(0.8, "M10_REQ08_GOOD");
        // The engine redraws a dead candidate once with its traceback, so the
        // redraw consumes call 3: both attempts must fail for the expansion to
        // be recorded as one failed node.
        if (call === 2 || call === 3) return "def solve(case):\n    raise RuntimeError(\"M10_REQ08_SYNTHETIC_FAILURE\")\n";
        return constantCandidate(0.7, "M10_REQ08_SLOW");
      },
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
      let win = client.window;
      await expect.poll(async () => (await api(client!, "/api/evolve/status")).body?.state, {
        message: "installed evolve sidecar becomes ready",
        timeout: 120_000,
      }).toBe("ready");
      const title = "M10 REQ-08 混合评估";
      const sessionId = await createUiSession(win, client, profileId, title);
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-08 混合评估状态任务" });
      const run = await waitForLiveRunOrBlock(client, sessionId, info, "REQ-08 mixed state run", 300_000);
      const card = win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-08" }).first();
      await expect(card).toBeVisible({ timeout: 60_000 });
      await card.locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toBeVisible({ timeout: 60_000 });

      const partial = await waitForEvents(client, run.id, (list) => {
        const expanded = list.filter((record) => record.event?.type === "expanded");
        const good = list.some((record) => record.event?.type === "evaluated"
          && Math.abs(Number(record.event.gateScore) - 0.8) < 1e-3);
        const failed = expanded.some((record) => record.event?.valid === false
          && String(record.event?.error ?? "").includes("M10_REQ08_SYNTHETIC_FAILURE"));
        return expanded.length >= 3 && good && failed;
      }, 240_000);
      const stopButton = win.locator(".evolve-task-stop");
      await expect(stopButton).toBeVisible({ timeout: 30_000 });
      await stopButton.click();
      await expect.poll(async () => {
        const list = await listEvolveRuns(client!, sessionId);
        const current = list.find((entry) => entry.id === run.id);
        return current && !["pending", "running"].includes(current.status) ? current.status : null;
      }, { timeout: 120_000, message: "the stopped run reaches a terminal status" }).not.toBeNull();
      const terminal = await waitForRunTerminal(client, sessionId, run.id, 120_000);
      expect(terminal.status, "a user stop ends as stopped, not succeeded/failed").toBe("stopped");
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);

      const events = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[];
      const expandedNodes = new Map<number, any>();
      const evaluated = new Map<number, number>();
      const mergedCategories = new Map<number, string>();
      for (const record of events) {
        const event = record.event;
        if (event?.type === "expanded" && typeof event.nodeIndex === "number") expandedNodes.set(event.nodeIndex, event);
        if (event?.type === "evaluated" && typeof event.nodeIndex === "number") {
          evaluated.set(event.nodeIndex, Number(event.gateScore ?? event.rolloutScore));
        }
        if (event?.type === "merged" && typeof event.nodeIndex === "number" && typeof event.category === "string") {
          mergedCategories.set(event.nodeIndex, event.category);
        }
      }
      const goodNode = [...evaluated.entries()].find(([, score]) => Math.abs(score - 0.8) < 1e-3)?.[0];
      expect(goodNode, "one candidate was evaluated with the real score 0.8").toBeDefined();
      const failedNode = [...expandedNodes.entries()].find(([, event]) => event.valid === false
        && String(event.error ?? "").includes("M10_REQ08_SYNTHETIC_FAILURE"))?.[0];
      expect(failedNode, "one candidate failed its evaluation").toBeDefined();
      expect(evaluated.has(failedNode!), "a failed candidate is not scored as zero").toBe(false);
      const cancelledNode = [...expandedNodes.keys()].find((nodeIndex) => nodeIndex !== failedNode
        && nodeIndex !== goodNode && !evaluated.has(nodeIndex));
      expect(cancelledNode, "one expanded candidate was never evaluated when stopped").toBeDefined();
      expect(mergedCategories.get(cancelledNode!), "the unmeasured candidate is classified cancelled, not failed/zero")
        .toBe("cancelled");
      expect(mergedCategories.get(failedNode!)).toBe("candidate-failed");

      // UI reflects the three distinct outcomes; best stays the measured 0.8.
      const rowFor = (nodeIndex: number) => win.locator(".evolve-node-row").filter({ hasText: `Node #${nodeIndex}` });
      const nodeCount = new Set(events
        .filter((record) => (record.event?.type === "seeded" || record.event?.type === "expanded")
          && typeof record.event?.nodeIndex === "number")
        .map((record) => record.event.nodeIndex as number)).size;
      await expect(win.locator(".evolve-node-row")).toHaveCount(nodeCount, { timeout: 30_000 });
      await expect(rowFor(goodNode!)).toContainText("0.8000");
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.8000");
      await expect(win.locator(".evolve-node-row .evolve-node-best")).toHaveCount(1);
      await expect(rowFor(goodNode!)).toContainText("Node #" + String(goodNode));
      await expect(rowFor(failedNode!)).toHaveClass(/is-failed/);
      await expect(rowFor(failedNode!).locator(".evolve-node-score")).toHaveText("-");
      await rowFor(failedNode!).click();
      await expect(win.locator(".evolve-drawer-error h3")).toHaveText("评估失败");
      await expect(win.locator(".evolve-drawer")).toContainText("M10_REQ08_SYNTHETIC_FAILURE");
      await win.locator(".evolve-drawer-close").first().click();
      await expect(rowFor(cancelledNode!)).toHaveClass(/is-cancelled/);
      await expect(rowFor(cancelledNode!).locator(".evolve-node-score")).toHaveText("未评估");
      await rowFor(cancelledNode!).click();
      await expect(win.locator(".evolve-drawer")).toContainText("未评估");
      await expect(win.locator(".evolve-drawer")).not.toContainText("0.0000");
      await win.locator(".evolve-drawer-close").first().click();

      // Candidates and source files survive the stop.
      for (const [nodeIndex, event] of expandedNodes) {
        if (typeof event.codeHash !== "string") continue;
        const response = await api(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/candidates/${encodeURIComponent(event.codeHash)}`);
        expect(response.status, `stopped candidate node ${nodeIndex} is readable`).toBe(200);
        expect(existsSync(candidateDiskFile(dataDir, run.id, event.codeHash)), `candidate node ${nodeIndex} file exists`).toBe(true);
      }
      const markerAtStop = (await readFile(markerPath, "utf8").catch(() => "")).length;
      const callsAtStop = stub.calls();
      await sleep(2_500);
      expect((await readFile(markerPath, "utf8").catch(() => "")).length, "no candidate evaluation continues after stop").toBe(markerAtStop);
      expect(stub.calls(), "no model call continues after stop").toBe(callsAtStop);

      // Idempotent stop on a terminal run changes nothing.
      const runJsonPath = join(dataDir, "evolution", "runs", run.id, "run.json");
      const runJsonBefore = await readFile(runJsonPath, "utf8");
      const eventCount = events.length;
      const repeatStop = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/stop`, { body: {} });
      expect(repeatStop.status).toBe(200);
      expect(await readFile(runJsonPath, "utf8")).toBe(runJsonBefore);
      expect((await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[]).length).toBe(eventCount);

      // Restart: the stopped state, node distinctions and source bytes persist
      // without re-execution.
      const goodSourceResponse = await api(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/candidates/${encodeURIComponent(String(expandedNodes.get(goodNode!)!.codeHash))}`);
      const goodSource = String(goodSourceResponse.body?.source ?? "");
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
      await openSeededSession(win, title);
      await expect(win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-08" }).first()).toBeVisible({ timeout: 30_000 });
      await win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-08" }).first().locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-node-row")).toHaveCount(nodeCount, { timeout: 30_000 });
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.8000");
      await expect(rowFor(failedNode!)).toHaveClass(/is-failed/);
      await expect(rowFor(cancelledNode!)).toHaveClass(/is-cancelled/);
      const eventsAfter = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/events`) as any[];
      expect(eventsAfter.length, "restart does not replay events").toBe(eventCount);
      expect((await readFile(markerPath, "utf8").catch(() => "")).length).toBe(markerAtStop);
      expect((await api(client, `/api/evolve/runs/${encodeURIComponent(run.id)}/candidates/${encodeURIComponent(String(expandedNodes.get(goodNode!)!.codeHash))}`)).body?.source).toBe(goodSource);
      expect(stub.calls(), "restarted history performs no model call").toBe(callsAtStop);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      annotateNote(info, `Attached partial events snapshot: ${partial.length} records; failed and cancelled candidates remained distinct from the measured 0.8 best.`);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });

  test("[windows-amd64] E2E-M10-REQ-09 dynamic best and selected node stay consistent and switching views does not mix late responses", async ({}, info) => {
    test.setTimeout(1_100_000);
    requireInstalled(info);
    const workRoot = createPackagedTestDirectory("m10-req09-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const baselineSource = constantCandidate(0.4, "M09_ROOT");
    const proposalFor = (messages: StubMessage[]) => {
      const text = messagesText(messages);
      const statement = text.includes("第二次实验")
        ? "M10 REQ-09 第二次实验"
        : text.includes("会话 B 任务")
          ? "M10 REQ-09 会话 B"
          : "M10 REQ-09 动态一致性";
      return loopbackProposal({
        baselineText: baselineSource,
        checkpointMode: "auto",
        evaluatorSource: liveEvaluatorSource(),
        expansions: 4,
        statement,
        workers: 1,
      });
    };
    let mutationCalls = 0;
    const stub = await startScriptedStub((messages, request) => {
      if (isDraftRequest(messages)) return '{"baseline":{"window":8},"editable":["window"]}';
      const body = request.body ?? {};
      const tools = Array.isArray(body.tools) ? body.tools : [];
      if (tools.length === 0) {
        mutationCalls += 1;
        if (mutationCalls === 1) return constantCandidate(0.55, "M09_FIRST");
        if (mutationCalls === 2) return { content: constantCandidate(0.75, "M09_BEST"), delayMs: 3_500 };
        return constantCandidate(0.65, "M09_THIRD");
      }
      return liveAgentReply(body, { mutationSource: LIVE_MUTATION_SOURCE, proposal: proposalFor(messages) }) ?? "收到。";
    });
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
      const title = "M10 REQ-09 动态一致性";
      const sessionA = await createUiSession(win, client, profileId, title);
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-09 动态最佳值任务" });
      const runA1 = await waitForLiveRunOrBlock(client, sessionA, info, "REQ-09 dynamic run", 240_000);
      const cardA1 = win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-09" }).first();
      await expect(cardA1).toBeVisible({ timeout: 60_000 });
      await cardA1.locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toBeVisible({ timeout: 60_000 });

      // Wait for the first evaluated candidate 0.55, then select the root.
      await waitForEvents(client, runA1.id, (list) => list.some((record) => record.event?.type === "evaluated"
        && Math.abs(Number(record.event.gateScore) - 0.55) < 1e-3), 180_000);
      await expect(win.locator(".evolve-node-row")).toHaveCount(2, { timeout: 30_000 });
      await win.locator(".evolve-node-row").filter({ hasText: "Node #0" }).click();
      await expect(win.locator(".evolve-node-row.is-selected")).toContainText("Node #0");
      await expect(win.locator(".evolve-drawer")).toContainText("0.4000");
      await expect(win.locator(".evolve-drawer")).toContainText("M09_ROOT");

      // Wait for the higher candidate 0.75: best moves while selection/source
      // stay bound to the node the reader picked.
      await waitForEvents(client, runA1.id, (list) => list.some((record) => record.event?.type === "evaluated"
        && Math.abs(Number(record.event.gateScore) - 0.75) < 1e-3), 180_000);
      await expect.poll(async () => (await win.locator(".evolve-overview-value").first().innerText()).startsWith("0.7500"), {
        timeout: 60_000,
      }).toBe(true);
      const bestMarkerRow = win.locator(".evolve-node-row").filter({ has: win.locator(".evolve-node-best") });
      await expect(bestMarkerRow).toHaveCount(1);
      await expect(bestMarkerRow).toContainText("0.7500");
      await expect(bestMarkerRow).not.toContainText("Node #0");
      await expect(win.locator(".evolve-node-row.is-selected")).toContainText("Node #0");
      await expect(win.locator(".evolve-drawer")).toContainText("0.4000");
      await expect(win.locator(".evolve-drawer")).toContainText("M09_ROOT");
      const terminalA1 = await waitForRunTerminal(client, sessionA, runA1.id, 240_000);
      expect(["succeeded", "budget_exhausted", "stopped"]).toContain(terminalA1.status);
      if (["pending", "running"].includes(terminalA1.status)) throw new Error("run did not reach terminal");
      await stopRunIfActive(client, sessionA, runA1.id, 120_000);
      const finalA1 = await waitForRunTerminal(client, sessionA, runA1.id, 120_000);
      const eventsA1 = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(runA1.id)}/events`) as any[];
      const evaluatedA1 = new Map<number, number>();
      const expandedA1 = new Map<number, { codeHash: string }>();
      for (const record of eventsA1) {
        if (record.event?.type === "evaluated") evaluatedA1.set(record.event.nodeIndex, Number(record.event.gateScore ?? record.event.rolloutScore));
        if (record.event?.type === "expanded" && typeof record.event.codeHash === "string") expandedA1.set(record.event.nodeIndex, { codeHash: record.event.codeHash });
      }
      const bestNodeA1 = [...evaluatedA1.entries()].reduce((best, entry) => entry[1] > best[1] ? entry : best);
      expect(Math.abs(bestNodeA1[1] - 0.75)).toBeLessThan(1e-3);
      expect(finalA1.bestNodeIndex, "terminal history names the dynamic argmax").toBe(bestNodeA1[0]);
      const bestHashA1 = expandedA1.get(bestNodeA1[0])?.codeHash;
      expect(bestHashA1).toBeTruthy();
      const bestSourceA1 = String((await api(client, `/api/evolve/runs/${encodeURIComponent(runA1.id)}/candidates/${encodeURIComponent(bestHashA1!)}`)).body?.source ?? "");
      expect(bestSourceA1).toContain("M09_BEST");
      expect(await readFile(candidateDiskFile(dataDir, runA1.id, bestHashA1!), "utf8")).toBe(bestSourceA1);
      const sequences = eventsA1.map((record) => record.sequence);
      expect(new Set(sequences).size, "no duplicate sequence in the event log").toBe(sequences.length);

      // Late/duplicate reordered replay must not duplicate nodes or change
      // best/selected source or revive the terminal run.
      const replay = [eventsA1[2]!, eventsA1[1]!, eventsA1[1]!, ...eventsA1];
      const callsAtTerminal = stub.calls();
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      // Electron's route.fulfill does not deliver a readable stream body to
      // the renderer here; serve the reordered replay through an in-page
      // fetch wrapper so the panel receives real SSE bytes.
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
      }, { needle: `/api/evolve/runs/${runA1.id}/events`, body: sseBody(replay) });
      await openSeededSession(win, title);
      await win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-09" }).first().locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.7500");
      await expect(win.locator(".evolve-node-row")).toHaveCount(uniqueNodeIndexes(eventsA1).length);
      await expect(win.locator(".evolve-node-row .evolve-node-best")).toHaveCount(1);
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      await win.locator(".evolve-node-row").filter({ hasText: "Node #0" }).click();
      await expect(win.locator(".evolve-drawer")).toContainText("0.4000");
      await expect(win.locator(".evolve-drawer")).toContainText("M09_ROOT");
      await win.locator(".evolve-drawer-close").first().click();
      expect((await apiOk(client, `/api/evolve/runs/${encodeURIComponent(runA1.id)}/events`) as any[]).length).toBe(eventsA1.length);
      expect(stub.calls(), "replayed display makes no model call").toBe(callsAtTerminal);
      await win.evaluate(() => {
        const holder = window as unknown as { __m10OriginalFetch?: typeof fetch };
        if (holder.__m10OriginalFetch) {
          window.fetch = holder.__m10OriginalFetch;
          delete holder.__m10OriginalFetch;
        }
      });

      // Create a second Session B with its own run and a second run A2 in A.
      const titleB = "M10 REQ-09 会话 B";
      const sessionB = await createUiSession(win, client, profileId, titleB);
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-09 会话 B 任务" });
      const runB = await waitForLiveRunOrBlock(client, sessionB, info, "REQ-09 Session B run", 240_000);
      await waitForRunTerminal(client, sessionB, runB.id, 240_000);
      await openSeededSession(win, title);
      await sendDesignViaDialog(win, { confirm: false, task: "REQ-09 第二次实验" });
      const runsA = await waitForEvolveRuns(client, sessionA, (list) => list.length >= 2, 240_000);
      const runA2 = runsA.find((entry) => entry.id !== runA1.id);
      expect(runA2, "second run in Session A exists").toBeTruthy();
      await waitForRunTerminal(client, sessionA, runA2!.id, 240_000);

      // Run switching with a held A1 event stream: releasing it after A2 opens
      // must not replace A2.
      let releaseA1: (() => void) | undefined;
      const a1Gate = new Promise<void>((resolve) => { releaseA1 = resolve; });
      let heldA1 = 0;
      await win.route(`**/api/evolve/runs/${encodeURIComponent(runA1.id)}/events?*`, async (route: any) => {
        heldA1 += 1;
        const actual = await route.fetch();
        await a1Gate;
        await route.fulfill({ response: actual });
      });
      const cardForRun = (statement: string) => win.locator(".evolve-run-card").filter({ hasText: statement });
      await cardForRun("M10 REQ-09 第二次实验").locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toContainText("第二次实验");
      await cardForRun("M10 REQ-09 动态一致性").locator(".evolve-run-open").click();
      await expect.poll(() => heldA1).toBeGreaterThanOrEqual(1);
      await cardForRun("M10 REQ-09 第二次实验").locator(".evolve-run-open").click();
      await expect(win.locator("#evolve-panel-title")).toContainText("第二次实验");
      releaseA1?.();
      await win.waitForTimeout(800);
      await expect(win.locator("#evolve-panel-title")).toContainText("第二次实验");
      await expect(win.locator(".evolve-node-row")).toHaveCount(uniqueNodeIndexes(await apiOk(client, `/api/evolve/runs/${encodeURIComponent(runA2!.id)}/events`) as any[]).length);
      await win.unroute(`**/api/evolve/runs/${encodeURIComponent(runA1.id)}/events?*`);

      // Session switching with a held A2 event stream must not overwrite B.
      let releaseA2: (() => void) | undefined;
      const a2Gate = new Promise<void>((resolve) => { releaseA2 = resolve; });
      let heldA2 = 0;
      await win.route(`**/api/evolve/runs/${encodeURIComponent(runA2!.id)}/events?*`, async (route: any) => {
        heldA2 += 1;
        const actual = await route.fetch();
        await a2Gate;
        await route.fulfill({ response: actual });
      });
      await cardForRun("M10 REQ-09 动态一致性").locator(".evolve-run-open").click();
      await cardForRun("M10 REQ-09 第二次实验").locator(".evolve-run-open").click();
      await expect.poll(() => heldA2).toBeGreaterThanOrEqual(1);
      await openSeededSession(win, titleB);
      if (runB) {
        await win.locator(".evolve-run-card").filter({ hasText: "M10 REQ-09 会话 B" }).first().locator(".evolve-run-open").click();
        await expect(win.locator("#evolve-panel-title")).toContainText("会话 B");
      }
      releaseA2?.();
      await win.waitForTimeout(800);
      if (runB) {
        await expect(win.locator("#evolve-panel-title")).toContainText("会话 B");
        await expect(win.locator(".evolve-node-row")).toHaveCount(uniqueNodeIndexes(await apiOk(client, `/api/evolve/runs/${encodeURIComponent(runB.id)}/events`) as any[]).length);
      }
      await win.unroute(`**/api/evolve/runs/${encodeURIComponent(runA2!.id)}/events?*`);

      expect(await listEvolveRuns(client, sessionA)).toHaveLength(2);
      if (runB) expect(await listEvolveRuns(client, sessionB)).toHaveLength(1);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });
  test("[windows-amd64] E2E-M10-WIN-14 installed panel renders seeded boundary, malicious and corrupted history robustly", async ({}, info) => {
    test.setTimeout(1_000_000);
    await withSeededClient(info, "m10-win14", "M10 WIN-14 边界历史", async ({ dataDir, profileId, projectId, sessionId }) => {
      await seedSessionData(dataDir, sessionId, {
        messages: [{ content: "M10 WIN-14 边界历史已就绪。", role: "assistant" }],
      });
      const goal = (statement: string, overrides: Record<string, unknown> = {}) => ({
        algorithm: "puct",
        modelId: profileId,
        scorecard: seededScorecard,
        statement,
        ...overrides,
      });
      const rootSource = "def solve(x):\n    return x\n";
      const rootHash = hashSource(rootSource);
      await seedRun(dataDir, profileId, sessionId, projectId, {
        events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
        finish: { status: "succeeded" },
        goal: goal("M14 空实验"),
        id: "m14-empty",
        modelId: profileId,
      });
      await seedRun(dataDir, profileId, sessionId, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.41, codeHash: rootHash, nodeIndex: 0, type: "seeded" },
        ],
        finish: { status: "succeeded" },
        goal: goal("M14 基线实验"),
        id: "m14-baseline",
        modelId: profileId,
        patch: { bestNodeIndex: 0, candidates: 1 },
        sources: [{ hash: rootHash, source: rootSource }],
      });
      const failedSources = [
        rootSource,
        "def solve(x):\n    return 999  # bad1\n",
        "def solve(x):\n    raise RuntimeError('crash')  # bad2\n",
      ].map((source) => ({ hash: hashSource(source), source }));
      await seedRun(dataDir, profileId, sessionId, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.4, codeHash: failedSources[0]!.hash, nodeIndex: 0, type: "seeded" },
          {
            changeSummary: "超过预算上限",
            codeHash: failedSources[1]!.hash,
            depth: 1,
            nodeIndex: 1,
            parentIndex: 0,
            score: null,
            valid: false,
            type: "expanded",
          },
          {
            accepted: false,
            category: "constraint-violated",
            nodeIndex: 1,
            reason: "累计成本超过约束 maxCostCents",
            rejectedBy: "cost_limit",
            type: "merged",
          },
          {
            changeSummary: "评估器崩溃",
            codeHash: failedSources[2]!.hash,
            depth: 1,
            error: "Traceback: candidate crashed",
            nodeIndex: 2,
            parentIndex: 0,
            score: null,
            valid: false,
            type: "expanded",
          },
          { accepted: false, category: "candidate-failed", nodeIndex: 2, reason: "candidate did not run", type: "merged" },
          { bestNodeIndex: null, candidates: 2, status: "succeeded", type: "search_finished" },
        ],
        finish: { status: "succeeded" },
        goal: goal("M14 全失败实验"),
        id: "m14-failedonly",
        modelId: profileId,
        patch: { candidates: 2 },
        sources: failedSources,
      });
      await seedRun(dataDir, profileId, sessionId, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.41, codeHash: rootHash, nodeIndex: 0, type: "seeded" },
        ],
        finish: { status: "succeeded" },
        goal: goal("M14 占位实验", { scorecard: { ...seededScorecard, hash: "sha256:placeholder" } }),
        id: "m14-placeholder",
        modelId: profileId,
        patch: { bestNodeIndex: 0, candidates: 1 },
        sources: [{ hash: rootHash, source: rootSource }],
      });
      const hostile = '<script>window.__xss=1</script><img src=x onerror="window.__xss=2">';
      const longGoal = `M14 长目标：${"处理文本并保持无损😀\n".repeat(120)}结尾`;
      const hostileSource = `def solve(x):\n    return "${hostile}"\n`;
      await seedRun(dataDir, profileId, sessionId, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.41, codeHash: rootHash, nodeIndex: 0, type: "seeded" },
          {
            changeSummary: `改动说明 ${hostile}`,
            codeHash: hashSource(hostileSource),
            depth: 1,
            nodeIndex: 1,
            parentIndex: 0,
            score: 0.55,
            valid: true,
            type: "expanded",
          },
          { gateScore: 0.6, nodeIndex: 1, rolloutScore: 0.55, type: "evaluated" },
          {
            changeSummary: "非有限分数",
            codeHash: rootHash,
            depth: 1,
            nodeIndex: 2,
            parentIndex: 0,
            score: null,
            valid: true,
            type: "expanded",
          },
          { cents: 50, tokens: 150, type: "cost" },
          { bestNodeIndex: 1, candidates: 4, status: "succeeded", type: "search_finished" },
        ],
        finish: { status: "succeeded" },
        goal: goal(longGoal, {
          budget: {
            candidateTimeoutSeconds: 120,
            expansions: 20,
            maxCostCents: 100,
            maxSeconds: 60,
            maxTokens: 100,
            maxTokensPerCall: 32_768,
            workers: 1,
          },
        }),
        id: "m14-long",
        modelId: profileId,
        patch: { bestNodeIndex: 1, candidates: 4, tokens: 150 },
        sources: [
          { hash: rootHash, source: rootSource },
          { hash: hashSource(hostileSource), source: hostileSource },
        ],
      });
      const corruptSources = [0, 1, 2, 3].map((index) => {
        const source = `def solve(x):\n    return x + ${index} # corrupt\n`;
        return { hash: hashSource(source), source };
      });
      const record = (sequence: number, event: unknown) => JSON.stringify({
        createdAt: "2026-10-01T08:00:00.000Z",
        event,
        sequence,
      });
      const rawEvents = [
        record(1, { algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" }),
        record(2, { baselineScore: 0.3, codeHash: corruptSources[0]!.hash, nodeIndex: 0, type: "seeded" }),
        record(3, { changeSummary: "first node", codeHash: corruptSources[1]!.hash, depth: 1, nodeIndex: 1, parentIndex: 0, score: 0.5, valid: true, type: "expanded" }),
        record(4, { changeSummary: "second node", codeHash: corruptSources[2]!.hash, depth: 1, nodeIndex: 2, parentIndex: 0, score: 0.6, valid: true, type: "expanded" }),
        record(4, { changeSummary: "duplicate node", codeHash: corruptSources[2]!.hash, depth: 1, nodeIndex: 2, parentIndex: 0, score: 0.6, valid: true, type: "expanded" }),
        record(5, { payload: 42, type: "future_unknown_event" }),
        record(6, { changeSummary: "after unknown", codeHash: corruptSources[3]!.hash, depth: 1, nodeIndex: 3, parentIndex: 0, score: 0.7, valid: true, type: "expanded" }),
        record(7, { bestNodeIndex: 3, candidates: 4, status: "succeeded", type: "search_finished" }),
        '{"sequence":8,"createdAt":"2026-10-01T08:00:00.000Z","event":{"type":"expanded"',
      ].join("\n") + "\n";
      const corrupt = await seedRun(dataDir, profileId, sessionId, projectId, {
        finish: { status: "succeeded" },
        goal: goal("M14 损坏事件实验"),
        id: "m14-corrupt",
        lastSeq: 7,
        modelId: profileId,
        patch: { candidates: 4 },
        rawEvents,
        sources: corruptSources,
      });
      const deepSources = Array.from({ length: 150 }, (_, index) => {
        const source = `def solve(x):\n    return x + ${index}\n`;
        return { hash: hashSource(source), source };
      });
      const deepEvents: unknown[] = [
        { algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" },
        { baselineScore: 0.1, codeHash: deepSources[0]!.hash, nodeIndex: 0, type: "seeded" },
      ];
      for (let index = 1; index <= 20; index += 1) {
        const score = 0.1 + index * 0.01;
        deepEvents.push(
          { changeSummary: `node ${index}`, codeHash: deepSources[index]!.hash, depth: index, nodeIndex: index, parentIndex: index - 1, score, valid: true, type: "expanded" },
          { gateScore: score, nodeIndex: index, rolloutScore: score, type: "evaluated" },
          { accepted: true, nodeIndex: index, type: "merged" },
        );
      }
      for (let index = 21; index < 150; index += 1) {
        const score = 0.1 + index * 0.001;
        deepEvents.push(
          { changeSummary: `node ${index}`, codeHash: deepSources[index]!.hash, depth: 20, nodeIndex: index, parentIndex: 19, score, valid: true, type: "expanded" },
          { gateScore: score, nodeIndex: index, rolloutScore: score, type: "evaluated" },
          { accepted: true, nodeIndex: index, type: "merged" },
        );
      }
      deepEvents.push(
        { cents: 20, tokens: 150, type: "cost" },
        { bestNodeIndex: 20, candidates: 150, status: "succeeded", type: "search_finished" },
      );
      await seedRun(dataDir, profileId, sessionId, projectId, {
        events: deepEvents,
        finish: { status: "succeeded" },
        goal: goal("M14 深层节点实验", {
          budget: {
            candidateTimeoutSeconds: 60,
            expansions: 150,
            maxCostCents: 100,
            maxSeconds: 60,
            maxTokens: 100,
            maxTokensPerCall: 100,
            workers: 1,
          },
        }),
        id: "m14-deep",
        missingSources: [deepSources[100]!.hash],
        modelId: profileId,
        patch: { candidates: 150, tokens: 150 },
        sources: deepSources,
      });
      await seedRun(dataDir, profileId, sessionId, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:owned", type: "search_started" },
          { baselineScore: 0.2, codeHash: corruptSources[0]!.hash, nodeIndex: 0, type: "seeded" },
        ],
        finish: { failure: { code: "future_unknown_code", message: "future detail" }, status: "failed" },
        goal: goal("M14 未知失败实验"),
        id: "m14-unknown",
        modelId: profileId,
        sources: [corruptSources[0]!],
      });
      annotateNote(info, "Seeded runs were written through the real EvolutionStore layout (including rawEvents torn tail, duplicate sequence, unknown event, deep tree and missing source).");
      void corrupt;
    }, async ({ client, dataDir, stub, win }) => {
      const hostile = '<script>window.__xss=1</script><img src=x onerror="window.__xss=2">';
      const callsAtDisplay = stub.calls();
      const pageErrors: string[] = [];
      win.on("pageerror", (error: any) => pageErrors.push(error.message));
      await openSeededSession(win, "M10 WIN-14 边界历史");
      const more = win.locator(".evolve-runs-more");
      if (await more.count() > 0) await more.click();
      await expect(win.locator(".evolve-run-card")).toHaveCount(8);
      const openByTitle = async (title: string) => {
        const card = win.locator(".evolve-run-card").filter({ hasText: title });
        await card.locator(".evolve-run-open").click();
        await expect(win.locator("#evolve-panel-title")).toHaveText(/./);
      };

      // Empty run.
      await openByTitle("M14 空实验");
      await expect(win.locator(".evolve-chart-empty")).toHaveText("还没有可以画出的得分。");
      await expect(win.locator(".evolve-node-list .evolve-tree-empty")).toHaveText("还没有节点。");
      await expect(win.locator(".evolve-overview-value").first()).toHaveText("—");
      await expect(win.locator(".evolve-overview-value").nth(1)).toHaveText("0/0");

      // Baseline-only run.
      await openByTitle("M14 基线实验");
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.4100");
      await expect(win.locator(".evolve-node-row")).toHaveCount(1);
      await expect(win.locator(".evolve-budget-row").nth(2)).toContainText("0 / 3");

      // All failed/constraint-violated run: no fake zero score.
      await openByTitle("M14 全失败实验");
      // The seeded root is node 0 and stays in the list; wait for the whole
      // replay before reading the overview so the headline is not the initial
      // placeholder. The starting point remains the headline (0.4000) while
      // the two failed expansions carry no score.
      await expect(win.locator(".evolve-node-row")).toHaveCount(3);
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.4000");
      await expect(win.locator(".evolve-node-row").nth(1).locator(".evolve-node-score")).toHaveText("-");
      await expect(win.locator(".evolve-node-row").nth(1)).toHaveClass(/is-failed/);
      await expect(win.locator(".evolve-chart-dot.is-significant")).toHaveCount(0);
      await expect(win.locator(".evolve-chart-line")).toHaveCount(1);
      await win.locator(".evolve-node-row").nth(1).click();
      await expect(win.locator(".evolve-drawer-error h3")).toHaveText("触发否决项");
      await expect(win.locator(".evolve-drawer")).toContainText("累计成本超过约束 maxCostCents");
      await win.locator(".evolve-drawer-close").first().click();
      await win.locator(".evolve-node-row").nth(2).click();
      await expect(win.locator(".evolve-drawer-error h3")).toHaveText("评估失败");
      await expect(win.locator(".evolve-drawer")).toContainText("Traceback: candidate crashed");
      await win.locator(".evolve-drawer-close").first().click();

      // Placeholder scorecard warning.
      await openByTitle("M14 占位实验");
      await expect(win.locator(".evolve-notice.is-warn")).toBeVisible();
      await expect(win.locator(".evolve-notice.is-warn")).toContainText("占位符");

      // Long goal, hostile HTML, over-budget tokens and non-finite score.
      await openByTitle("M14 长目标");
      await expect(win.locator("#evolve-panel-title")).toHaveText(/…$/u);
      await win.locator(".evolve-task-goal summary").click();
      await expect(win.locator(".evolve-task-goal p")).toContainText("处理文本并保持无损😀");
      await expect(win.locator(".evolve-detail script")).toHaveCount(0);
      await expect(win.locator(".evolve-detail img")).toHaveCount(0);
      expect(await win.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.6000");
      await expect(win.locator(".evolve-node-row")).toHaveCount(3);
      const tokenBudget = win.locator(".evolve-budget-row").nth(0);
      await expect(tokenBudget.locator(".evolve-budget-head .is-over")).toContainText("150 / 100");
      await expect(tokenBudget.locator("[role='progressbar']")).toHaveAttribute("aria-valuetext", "150 / 100");
      await expect(tokenBudget.locator(".evolve-budget-track")).toHaveClass(/is-over/);
      await expect(win.locator(".evolve-node-row").filter({ hasText: "Node #2" }).locator(".evolve-node-score")).toHaveText("—");
      await win.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
      const longDrawer = win.locator(".evolve-drawer");
      await expect(longDrawer.locator(".evolve-drawer-note")).toContainText(hostile);
      await expect(longDrawer.locator("script")).toHaveCount(0);
      await expect(longDrawer.locator("img")).toHaveCount(0);
      await expect(longDrawer.locator(".evolve-diff")).toContainText(hostile);
      await longDrawer.getByRole("button", { name: "展开代码变更" }).click();
      const sourceSheet = win.locator(".evolve-source-modal");
      await expect(sourceSheet).toContainText(hostile);
      await expect(sourceSheet.locator("script")).toHaveCount(0);
      await expect(sourceSheet.locator("img")).toHaveCount(0);
      expect(await win.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
      await win.keyboard.press("Escape");
      await expect(sourceSheet).toBeHidden();
      await win.locator(".evolve-drawer-close").first().click();

      // Corrupted event log: legal events render, unknown/duplicate/torn lines do not crash.
      const apiEvents = await apiOk(client, "/api/evolve/runs/m14-corrupt/events") as any[];
      expect(apiEvents.length).toBe(8);
      expect(apiEvents.some((record) => record.event?.type === "future_unknown_event")).toBe(true);
      await openByTitle("M14 损坏事件实验");
      await expect(win.locator("#evolve-panel-title")).toHaveText("M14 损坏事件实验");
      await expect(win.locator(".evolve-node-row")).toHaveCount(4);
      await expect(win.locator(".evolve-node-row").filter({ hasText: "Node #3" }).locator(".evolve-node-score")).toHaveText("0.7000");
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.7000");

      // Deep tree: 150 nodes, missing source note, over-budget tokens.
      await openByTitle("M14 深层节点实验");
      await expect(win.locator(".evolve-node-row")).toHaveCount(150, { timeout: 30_000 });
      await expect(win.locator(".evolve-tree-node")).toHaveCount(150);
      const treeBox = await win.locator(".evolve-tree-viewport").boundingBox();
      expect(treeBox).not.toBeNull();
      if (treeBox) {
        await win.mouse.move(treeBox.x + treeBox.width / 2, treeBox.y + treeBox.height / 2);
        await win.mouse.wheel(0, -120);
        await win.mouse.down();
        await win.mouse.move(treeBox.x + treeBox.width / 2 + 30, treeBox.y + treeBox.height / 2 + 20);
        await win.mouse.up();
      }
      await expect(win.locator(".evolve-tree-node")).toHaveCount(150);
      const deepBudget = win.locator(".evolve-budget-row").nth(0);
      await expect(deepBudget.locator(".evolve-budget-track")).toHaveClass(/is-over/);
      await expect(deepBudget.locator("[role='progressbar']")).toHaveAttribute("aria-valuetext", "150 / 100");
      await win.locator(".evolve-node-row").filter({ hasText: "Node #100" }).click();
      await expect(win.locator(".evolve-drawer")).toContainText("源码不可用（可能已被清理）。");
      await expect(win.locator(".evolve-drawer").getByRole("button", { name: "展开代码变更" })).toBeDisabled();
      await win.locator(".evolve-drawer-close").first().click();

      // Unknown failure code renders the explicit unknown label and detail.
      const unknownCard = win.locator(".evolve-run-card").filter({ hasText: "M14 未知失败实验" });
      await expect(unknownCard.locator(".evolve-run-state")).toHaveText("失败");
      await expect(unknownCard.locator(".evolve-run-reason")).toHaveText("未记录失败原因");
      await unknownCard.locator(".evolve-run-open").click();
      await expect(win.locator(".evolve-notice.is-error")).toContainText("未记录失败原因");
      await expect(win.locator(".evolve-notice.is-error")).toContainText("future detail");

      // Reload keeps the same node counts and no model call was made.
      await win.reload({ waitUntil: "domcontentloaded" });
      await waitForShell(win);
      await openSeededSession(win, "M10 WIN-14 边界历史");
      if (await win.locator(".evolve-runs-more").count() > 0) await win.locator(".evolve-runs-more").click();
      await expect(win.locator(".evolve-run-card")).toHaveCount(8);
      await openByTitle("M14 深层节点实验");
      await expect(win.locator(".evolve-node-row")).toHaveCount(150, { timeout: 30_000 });
      await expect(win.locator(".evolve-overview-value").first()).toContainText("0.3000");
      expect(stub.calls(), "seeded display makes no model call").toBe(callsAtDisplay);
      expect(pageErrors).toEqual([]);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      annotateNote(info, `Deep seeded history lives under ${dataDir}; no candidate was executed.`);
    });
  });

  test("[windows-amd64] E2E-M10-WIN-16 installed panel and API reject XSS, traversal and read-only snapshot control", async ({}, info) => {
    test.setTimeout(1_000_000);
    requireInstalled(info);
    requireSeedModules(info);
    const workRoot = createPackagedTestDirectory("m10-win16 安全-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const stub = await startScriptedStub(() => "M16_STUB");
    let client: PackagedClientHandle | undefined;
    let epoch: number | undefined;
    try {
      const launched = await launchInstalledClient({ dataDir, userDataDir });
      client = launched.client;
      epoch = launched.epoch;
      await waitForUrlAndLocale(client);
      const profileId = await ensureShell(client, stub);
      const created = await createProjectSession(client, "M10 WIN16 项目", "M10 WIN16 恶意与边界");
      const projectId = created.projectId;
      const sessionA = created.sessionId;
      const sessionS = await createSessionInProject(client, projectId, "M10 WIN16 只读快照");
      await client.close();
      client = undefined;

      const hostile = '<script>window.__xss=1</script><img src=x onerror="window.__xss=2">';
      const maliciousSource = `def solve(x):\n    return "${hostile}"\n`;
      const rootSource = "def solve(x):\n    return x  # M16_ROOT\n";
      const snapshotSource = "def solve(x):\n    return 0.6  # M16_SNAPSHOT\n";
      const snapshotRoot = "def solve(x):\n    return 0.5  # M16_SNAPSHOT_ROOT\n";
      const sentinelPath = join(dataDir, "m16-sentinel.txt");
      writeFileSync(sentinelPath, "TOPSECRET-M16", "utf8");
      await seedSessionData(dataDir, sessionA, {
        messages: [{ content: "M10 WIN16 恶意与边界已就绪。", role: "assistant" }],
      });
      await seedSessionData(dataDir, sessionS, {
        messages: [{ content: "M10 WIN16 只读快照已就绪。", role: "assistant" }],
        researchSnapshot: {
          operationId: "m16-win-snapshot",
          packageChecksum: "m16-win-checksum",
          role: "imported_snapshot",
          state: "ready",
        },
      });
      const malicious = await seedRun(dataDir, profileId, sessionA, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.4, codeHash: hashSource(rootSource), nodeIndex: 0, type: "seeded" },
          {
            changeSummary: `恶意改动 ${hostile}`,
            codeHash: hashSource(maliciousSource),
            depth: 1,
            nodeIndex: 1,
            parentIndex: 0,
            score: 0.5,
            valid: true,
            type: "expanded",
          },
          { gateScore: 0.6, nodeIndex: 1, rolloutScore: 0.5, type: "evaluated" },
          { accepted: true, nodeIndex: 1, type: "merged" },
          { bestNodeIndex: 1, candidates: 2, status: "succeeded", type: "search_finished" },
        ],
        finish: { status: "succeeded" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: `M16 恶意目标 ${hostile}` },
        id: "m16-malicious",
        modelId: profileId,
        patch: { bestNodeIndex: 1, candidates: 2 },
        sources: [
          { hash: hashSource(rootSource), source: rootSource },
          { hash: hashSource(maliciousSource), source: maliciousSource },
        ],
      });
      const snapshot = await seedRun(dataDir, profileId, sessionS, projectId, {
        events: [
          { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
          { baselineScore: 0.5, codeHash: hashSource(snapshotRoot), nodeIndex: 0, type: "seeded" },
          {
            changeSummary: "快照候选",
            codeHash: hashSource(snapshotSource),
            depth: 1,
            nodeIndex: 1,
            parentIndex: 0,
            score: 0.6,
            valid: true,
            type: "expanded",
          },
          { gateScore: 0.6, nodeIndex: 1, rolloutScore: 0.6, type: "evaluated" },
          { accepted: true, nodeIndex: 1, type: "merged" },
        ],
        finish: { failure: { code: "search_failed", message: "snapshot failed" }, status: "failed" },
        goal: { algorithm: "puct", modelId: profileId, scorecard: seededScorecard, statement: "M16 快照失败" },
        id: "m16-snapshot-failed",
        modelId: profileId,
        origin: "snapshot",
        patch: { bestNodeIndex: 1, candidates: 2 },
        sourceRunId: "original-m16-run",
        sources: [
          { hash: hashSource(snapshotRoot), source: snapshotRoot },
          { hash: hashSource(snapshotSource), source: snapshotSource },
        ],
      });
      const maliciousRunJson = join(dataDir, "evolution", "runs", malicious.runId, "run.json");
      const snapshotRunJson = join(dataDir, "evolution", "runs", snapshot.runId, "run.json");
      const maliciousJsonBefore = await readFile(maliciousRunJson, "utf8");
      const snapshotJsonBefore = await readFile(snapshotRunJson, "utf8");
      const maliciousCandidatePath = candidateDiskFile(dataDir, malicious.runId, hashSource(maliciousSource));
      const maliciousCandidateBefore = await readFile(maliciousCandidatePath, "utf8");

      client = await launchPackagedClient({
        skipWizard: true,
        portEpoch: epoch,
        userDataDir,
        dataDir,
        startupTimeoutMs: 240_000,
      });
      const win = await waitForRelaunchedShell(client);
      const pageErrors: string[] = [];
      let dialogOpened = false;
      win.on("pageerror", (error: any) => pageErrors.push(error.message));
      win.on("dialog", () => { dialogOpened = true; });
      const callsBefore = stub.calls();
      const originBefore = new URL(win.url()).origin;

      // Malicious source/changeSummary/goal render as literal text everywhere.
      await openSeededSession(win, "M10 WIN16 恶意与边界");
      const card = win.locator(".evolve-run-card").filter({ hasText: "M16 恶意目标" });
      await expect(card).toBeVisible({ timeout: 30_000 });
      await card.locator(".evolve-run-open").evaluate((el: HTMLElement) => el.click());
      await expect(win.locator(".evolve-detail")).toContainText("M16 恶意目标");
      await expect(win.locator(".evolve-detail")).toContainText(hostile);
      await expect(win.locator(".evolve-detail script")).toHaveCount(0);
      await expect(win.locator(".evolve-detail img")).toHaveCount(0);
      expect(await win.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
      await win.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
      const drawer = win.locator(".evolve-drawer");
      await expect(drawer.locator(".evolve-drawer-note")).toContainText(hostile);
      await expect(drawer.locator("script")).toHaveCount(0);
      await expect(drawer.locator("img")).toHaveCount(0);
      await drawer.getByRole("button", { name: "展开代码变更" }).click();
      const sourceModal = win.locator(".evolve-source-modal");
      await expect(sourceModal).toContainText(hostile);
      await expect(sourceModal.locator("script")).toHaveCount(0);
      await expect(sourceModal.locator("img")).toHaveCount(0);
      expect(await win.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
      await win.keyboard.press("Escape");
      await expect(sourceModal).toBeHidden();
      await win.locator(".evolve-drawer-close").first().click();

      // API auth, cursor, id and hash boundaries never read outside dataDir.
      expect((await rawApi(client, "/api/evolve/runs", { token: null })).status).toBe(401);
      expect((await rawApi(client, `/api/evolve/runs/${encodeURIComponent(malicious.runId)}/events`, { token: null })).status).toBe(401);
      for (const badId of ["..%2f..%2fetc", "%2e%2e%2f%2e%2e%2fetc", "bad%2Fid"]) {
        const response = await rawApi(client, `/api/evolve/runs/${badId}/events`);
        expect([400, 404], `traversal run id ${badId}`).toContain(response.status);
        expect(response.text).not.toContain("TOPSECRET-M16");
      }
      expect((await rawApi(client, "/api/evolve/runs/missing-m16/events")).status).toBe(404);
      for (const badAfter of ["abc", "-1"]) {
        expect((await rawApi(client, `/api/evolve/runs/${encodeURIComponent(malicious.runId)}/events?after=${badAfter}`)).status).toBe(400);
      }
      const eventsJson = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(malicious.runId)}/events?after=0`);
      expect(eventsJson.status).toBe(200);
      expect(eventsJson.body.length).toBeGreaterThanOrEqual(2);
      const eventsSse = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(malicious.runId)}/events?after=0`, {
        headers: { accept: "text/event-stream" },
      });
      expect(eventsSse.status).toBe(200);
      expect(eventsSse.text).toContain("id: 1");
      const validHash = hashSource(maliciousSource);
      const validCandidate = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(malicious.runId)}/candidates/${encodeURIComponent(validHash)}`);
      expect(validCandidate.status).toBe(200);
      expect(validCandidate.body.source).toBe(maliciousSource);
      for (const badHash of [
        `sha256:${"0".repeat(64)}`,
        "sha256:zzzz",
        "%2e%2e%2fetc%2fpasswd",
        "..",
        encodeURIComponent(validHash.toUpperCase().replace("SHA256", "sha256")),
      ]) {
        const response = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(malicious.runId)}/candidates/${badHash}`);
        expect([400, 404], `candidate hash ${badHash}`).toContain(response.status);
        expect(response.text).not.toContain("TOPSECRET-M16");
      }
      expect((await rawApi(client, "/api/evolve/runs/missing-m16/candidates/sha256:zzzz")).status).toBe(404);
      expect([400, 404]).toContain((await rawApi(client, "/api/evolve/runs/missing-m16/stop", { body: {} })).status);
      expect([400, 404]).toContain((await rawApi(client, "/api/evolve/runs/bad%2Fid/stop", { body: {} })).status);
      expect([400, 404]).toContain((await rawApi(client, "/api/evolve/runs/missing-m16/retry", { body: {} })).status);

      // Cross-Session listing filters snapshot copies unless scoped to the Session.
      const allRuns = await apiOk(client, "/api/evolve/runs") as Array<{ id: string }>;
      expect(allRuns.some((run) => run.id === snapshot.runId)).toBe(false);
      expect(allRuns.some((run) => run.id === malicious.runId)).toBe(true);
      const snapshotScoped = await apiOk(client, `/api/evolve/runs?sessionId=${encodeURIComponent(sessionS)}`) as Array<{ id: string }>;
      expect(snapshotScoped.map((run) => run.id)).toContain(snapshot.runId);

      // Read-only snapshot has no stop/retry controls and the API refuses control.
      await openSeededSession(win, "M10 WIN16 只读快照");
      const snapshotCard = win.locator(".evolve-run-card").filter({ hasText: "M16 快照失败" });
      await expect(snapshotCard).toBeVisible({ timeout: 30_000 });
      await expect(snapshotCard.locator(".evolve-run-retry")).toHaveCount(0);
      await snapshotCard.locator(".evolve-run-open").evaluate((el: HTMLElement) => el.click());
      await expect(win.locator("#evolve-panel-title")).toHaveText("M16 快照失败");
      await expect(win.locator(".evolve-task-stop")).toHaveCount(0);
      await expect(win.locator(".evolve-node-row")).toHaveCount(2);
      await win.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
      await expect(win.locator(".evolve-drawer")).toContainText("M16_SNAPSHOT");
      await win.locator(".evolve-drawer-close").first().click();
      const snapshotRetry = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(snapshot.runId)}/retry`, { body: {} });
      expect(snapshotRetry.status).toBe(409);
      expect(snapshotRetry.body?.code).toBe("SESSION_EVIDENCE_LOCKED");
      const snapshotStop = await rawApi(client, `/api/evolve/runs/${encodeURIComponent(snapshot.runId)}/stop`, { body: {} });
      expect([200, 403, 409]).toContain(snapshotStop.status);
      const snapshotDraft = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionS)}/evolve/draft`, { body: { task: "快照草稿" } });
      expect(snapshotDraft.status).toBeGreaterThanOrEqual(400);
      const snapshotMessage = await rawApi(client, `/api/sessions/${encodeURIComponent(sessionS)}/messages`, { body: { content: "/evolve-design 快照启动" } });
      expect(snapshotMessage.status).toBeGreaterThanOrEqual(400);

      // Nothing was mutated or executed.
      expect(await readFile(maliciousRunJson, "utf8")).toBe(maliciousJsonBefore);
      expect(await readFile(snapshotRunJson, "utf8")).toBe(snapshotJsonBefore);
      expect(await readFile(maliciousCandidatePath, "utf8")).toBe(maliciousCandidateBefore);
      expect(stub.calls(), "seeded read/API boundary attempts call no model").toBe(callsBefore);
      expect(dialogOpened).toBe(false);
      expect(new URL(win.url()).origin).toBe(originBefore);
      expect(pageErrors).toEqual([]);
      scanSecrets(await win.locator("body").innerText(), [client.apiToken, stub.apiToken]);
      scanSecrets([validCandidate.text, snapshotRetry.text, snapshotStop.text, snapshotDraft.text, snapshotMessage.text].join("\n"), [client.apiToken, stub.apiToken]);
      annotateNote(info, `Sentinel file ${sentinelPath} remained unreadable through every traversal attempt.`);
    } finally {
      await closeClient(client, stub, workRoot).catch(() => undefined);
      if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
    }
  });
});
