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
 * IDEA-PERSIST-01 (M11-05, P0, W-d, DATA).
 *
 * Ends three independent Idea Tree researches in the three persisted terminal
 * states — paused, ended by the user, and budget exhausted — then restarts the
 * packaged Windows client on the same userData/data directories and verifies
 * that every persisted field, the node tree, recommended candidates, runs,
 * settings and the UI reading are byte-for-byte identical, with no automatic
 * continue, no duplicate execution and no new model request.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { expect, test } from "@playwright/test";

import { createPackagedTestDirectory } from "./support.ts";
import {
  apiJson,
  attachEvidence,
  clickPanelControl,
  collectProcessLogs,
  getResearch,
  ideaResearchStub,
  launchLocalApp,
  listResearches,
  listRuns,
  openIdeaPanel,
  openSessionThroughSidebar,
  prepareSessionWindow,
  registerModel,
  removePackagedDirectories,
  requirePackagedEnvironment,
  screenshot,
  startResearchThroughUi,
  waitForResearchStatus,
  writeEvidence,
  type IdeaNode,
  type IdeaResearchStub,
  type IdeaResearchSummary,
  type IdeaResearchView,
  type PackagedClientHandle,
} from "./idea-persist-support.ts";

const tags = ["@category:e2e", "@os:windows", "@arch:amd64", "@model:mock", "@sandbox:none", "@suite:m11-persist"];

const sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

type CaseName = "paused" | "ended" | "budget_exhausted";

interface CaseRef {
  name: CaseName;
  status: CaseName;
  projectName: string;
  sessionTitle: string;
  objective: string;
  sessionId: string;
  researchId: string;
}

interface UiSnapshot {
  cardClass: string | null;
  panelStatus: string | null;
  continueCount: number;
  endCount: number;
  pauseCount: number;
  nodeCount: number;
  recommendedNodeCount: number;
  treeNodeCount: number;
}

interface CaseSnapshot {
  name: CaseName;
  expectedStatus: string;
  capturedAt: string;
  phase: "before" | "after";
  projectName: string;
  sessionTitle: string;
  sessionId: string;
  researchId: string;
  status: string;
  reason: string | null;
  pendingStop: string | null;
  round: number | null;
  batch: string[] | null;
  batchCompleted: number | null;
  tokens: number | null;
  usageKnown: boolean | null;
  usage: Record<string, unknown> | null;
  settings: Record<string, unknown> | null;
  template: unknown;
  nodeCount: number;
  nodeIds: string[];
  duplicateNodeIds: number;
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
  recommended: string[];
  recommendedUiCount: number | null;
  artifacts: Array<Record<string, unknown>>;
  summaries: string[];
  summary: IdeaResearchSummary | null;
  runIds: string[];
  runStatuses: Array<{ id: string; status: string; automaticWake: boolean }>;
  stubRequestCount: number;
  stubRequestKinds: Record<string, number>;
  globalSettings: Record<string, unknown>;
  hashes: Record<string, string>;
  ui: UiSnapshot | null;
}

const SNAPSHOT_FIELDS = [
  "name",
  "expectedStatus",
  "projectName",
  "sessionTitle",
  "sessionId",
  "researchId",
  "status",
  "reason",
  "pendingStop",
  "round",
  "batch",
  "batchCompleted",
  "tokens",
  "usageKnown",
  "usage",
  "settings",
  "template",
  "nodeCount",
  "nodeIds",
  "duplicateNodeIds",
  "nodes",
  "edges",
  "recommended",
  "artifacts",
  "summaries",
  "summary",
  "runIds",
  "runStatuses",
  "globalSettings",
  "hashes",
] as const;

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted", "ended"]);

function sha256Of(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function countKinds(requests: readonly { kind: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const request of requests) counts[request.kind] = (counts[request.kind] ?? 0) + 1;
  return counts;
}

/** Mirror the desktop panel's recommended-candidate rule (IdeaTree.tsx). */
function recommendedCandidateIds(nodes: readonly IdeaNode[], scoreDirection: "maximize" | "minimize"): string[] {
  const scored = nodes.filter(node =>
    node.kind !== "direction"
    && node.status === "done"
    && node.searchStatus !== "pruned"
    && node.score !== null
    && node.score !== undefined
    && Number.isFinite(Number(node.score)));
  if (scored.length === 0) return [];
  const sorted = [...scored].sort((left, right) =>
    scoreDirection === "minimize" ? Number(left.score) - Number(right.score) : Number(right.score) - Number(left.score));
  const topCount = Math.min(3, Math.max(1, Math.ceil(sorted.length / 2)));
  return sorted.slice(0, topCount).map(node => node.id).sort();
}

function nodeSignature(nodes: readonly IdeaNode[]): Array<Record<string, unknown>> {
  return nodes.map(node => ({
    id: node.id,
    parentId: node.parentId ?? null,
    hypothesis: node.hypothesis ?? "",
    kind: node.kind ?? "",
    depth: node.depth ?? 0,
    status: node.status ?? "",
    score: node.score ?? null,
    insight: node.insight ?? null,
    searchStatus: node.searchStatus ?? null,
    priority: node.priority ?? null,
    pruneReason: node.pruneReason ?? null,
    attemptCount: node.attemptCount ?? null,
    childrenIds: node.childrenIds ?? [],
  }));
}

function artifactSignature(nodes: readonly IdeaNode[]): Array<Record<string, unknown>> {
  return nodes.map(node => ({
    id: node.id,
    artifactRefs: node.artifactRefs ?? [],
    completedResultHandle: node.completedResultHandle ?? null,
    activeExecutionId: node.activeExecutionId ?? null,
    lastExecutionId: node.lastExecutionId ?? null,
    stages: node.stages ?? null,
    result: node.result ?? null,
  }));
}

function compareEvidenceRecord(after: CaseSnapshot, before: CaseSnapshot): Record<string, boolean> {
  const afterRecord = after as unknown as Record<string, unknown>;
  const beforeRecord = before as unknown as Record<string, unknown>;
  const equal: Record<string, boolean> = {};
  for (const field of SNAPSHOT_FIELDS) {
    equal[field] = isDeepStrictEqual(afterRecord[field], beforeRecord[field]);
  }
  return equal;
}

function compareSnapshots(after: CaseSnapshot, before: CaseSnapshot, label: string): Record<string, boolean> {
  const afterRecord = after as unknown as Record<string, unknown>;
  const beforeRecord = before as unknown as Record<string, unknown>;
  const equal: Record<string, boolean> = {};
  for (const field of SNAPSHOT_FIELDS) {
    const matches = isDeepStrictEqual(afterRecord[field], beforeRecord[field]);
    equal[field] = matches;
    expect(matches, `${label}: persisted field "${field}" must be identical`)
      .toBe(true);
  }
  return equal;
}

async function captureData(
  client: PackagedClientHandle,
  stub: IdeaResearchStub,
  ref: CaseRef,
  phase: "before" | "after",
): Promise<{ snapshot: CaseSnapshot; view: IdeaResearchView }> {
  const view = await getResearch(client, ref.sessionId, ref.researchId);
  const research = view.research;
  const nodes = view.graph.nodes;
  const scoreDirection = research.settings?.scoreDirection === "minimize" ? "minimize" : "maximize";
  const recommended = recommendedCandidateIds(nodes, scoreDirection);
  const nodeIds = nodes.map(node => node.id);
  const nodeSigs = nodeSignature(nodes);
  const artifacts = artifactSignature(nodes);
  const summaries = await listResearches(client, ref.sessionId);
  const runs = await listRuns(client, ref.sessionId);
  const globalSettings = await apiJson<Record<string, unknown>>(client, "/api/settings/idea-tree");
  const runStatuses = runs
    .map(run => ({ id: run.id, status: run.status, automaticWake: run.automaticWake === true }))
    .sort((left, right) => left.id.localeCompare(right.id));
  const edges = (view.graph.edges ?? []) as Array<Record<string, unknown>>;
  const settings = (research.settings ?? null) as Record<string, unknown> | null;
  const template = research.template ?? null;
  const snapshot: CaseSnapshot = {
    name: ref.name,
    expectedStatus: ref.status,
    capturedAt: new Date().toISOString(),
    phase,
    projectName: ref.projectName,
    sessionTitle: ref.sessionTitle,
    sessionId: ref.sessionId,
    researchId: ref.researchId,
    status: String(research.status),
    reason: research.reason ?? null,
    pendingStop: research.pendingStop ?? null,
    round: research.round ?? null,
    batch: research.batch ?? null,
    batchCompleted: research.batchCompleted ?? null,
    tokens: research.tokens ?? null,
    usageKnown: research.usageKnown ?? null,
    usage: (research.usage ?? null) as Record<string, unknown> | null,
    settings,
    template,
    nodeCount: nodes.length,
    nodeIds,
    duplicateNodeIds: nodeIds.length - new Set(nodeIds).size,
    nodes: nodeSigs,
    edges,
    recommended,
    recommendedUiCount: null,
    artifacts,
    summaries: summaries.map(item => item.research.id).sort(),
    summary: summaries.find(item => item.research.id === ref.researchId) ?? null,
    runIds: runStatuses.map(run => run.id),
    runStatuses,
    stubRequestCount: stub.requests.length,
    stubRequestKinds: countKinds(stub.requests),
    globalSettings,
    hashes: {
      nodes: sha256Of(nodeSigs),
      edges: sha256Of(edges),
      recommended: sha256Of(recommended),
      artifacts: sha256Of(artifacts),
      settings: sha256Of(settings),
      template: sha256Of(template),
    },
    ui: null,
  };
  return { snapshot, view };
}

async function captureUi(
  info: Parameters<typeof writeEvidence>[0],
  client: PackagedClientHandle,
  ref: CaseRef,
  snapshot: CaseSnapshot,
  phase: "before" | "after",
): Promise<void> {
  const win = client.window;
  await openSessionThroughSidebar(win, ref.projectName, ref.sessionTitle, ref.sessionId);
  const card = win.locator(`.idea-run-card.is-${ref.status}`).first();
  await expect(card, `${phase}/${ref.name}: persisted status card is visible`).toBeVisible({ timeout: 30_000 });
  const panel = await openIdeaPanel(win);
  const statusStrip = panel.locator("[data-research-status]").first();
  await expect(statusStrip, `${phase}/${ref.name}: panel reports the persisted status`).toHaveAttribute(
    "data-research-status",
    ref.status,
    { timeout: 20_000 },
  );
  const treeTab = panel.locator(".idea-panel-tab").first();
  await expect(treeTab, `${phase}/${ref.name}: tree tab is present`).toBeVisible({ timeout: 20_000 });
  if ((await treeTab.getAttribute("aria-selected")) !== "true") await treeTab.click();
  const treeNodes = panel.locator(".idea-tree-node");
  await expect(treeNodes, `${phase}/${ref.name}: every persisted node is rendered`).toHaveCount(
    snapshot.nodeIds.length,
    { timeout: 30_000 },
  );
  await expect(panel.locator(".idea-tree-node.is-recommended"),
    `${phase}/${ref.name}: recommended nodes match the persisted scores`).toHaveCount(
    snapshot.recommended.length,
    { timeout: 20_000 },
  );
  const expectResumable = ref.status === "paused";
  const continueButton = panel.getByRole("button", { name: /^(继续|Continue)$/u });
  const endButton = panel.getByRole("button", { name: /^(结束|End)$/u });
  const pauseButton = panel.getByRole("button", { name: /^(暂停|Pause)$/u });
  await expect(continueButton, `${phase}/${ref.name}: Continue visibility follows the persisted state`).toHaveCount(
    expectResumable ? 1 : 0,
    { timeout: 20_000 },
  );
  await expect(endButton, `${phase}/${ref.name}: End visibility follows the persisted state`).toHaveCount(
    expectResumable ? 1 : 0,
    { timeout: 20_000 },
  );
  await expect(pauseButton, `${phase}/${ref.name}: Pause is never offered on a terminal research`).toHaveCount(
    0,
    { timeout: 20_000 },
  );
  const ui: UiSnapshot = {
    cardClass: await card.getAttribute("class"),
    panelStatus: await statusStrip.getAttribute("data-research-status"),
    continueCount: await continueButton.count(),
    endCount: await endButton.count(),
    pauseCount: await pauseButton.count(),
    nodeCount: snapshot.nodeCount,
    recommendedNodeCount: await panel.locator(".idea-tree-node.is-recommended").count(),
    treeNodeCount: await treeNodes.count(),
  };
  expect(ui.panelStatus, `${phase}/${ref.name}: panel status attribute equals the persisted status`).toBe(ref.status);
  expect(ui.treeNodeCount, `${phase}/${ref.name}: rendered tree nodes equal the persisted node count`).toBe(snapshot.nodeIds.length);
  expect(ui.recommendedNodeCount, `${phase}/${ref.name}: rendered recommended nodes equal the computed set`).toBe(snapshot.recommended.length);
  snapshot.ui = ui;
  snapshot.recommendedUiCount = ui.recommendedNodeCount;
  const shot = `screenshots/${phase}-${ref.name}.png`;
  await screenshot(info, win, shot);
  await attachEvidence(info, `${phase}-${ref.name}`, shot, "image/png");
}

async function captureCase(
  info: Parameters<typeof writeEvidence>[0],
  client: PackagedClientHandle,
  stub: IdeaResearchStub,
  ref: CaseRef,
  phase: "before" | "after",
): Promise<CaseSnapshot> {
  const { snapshot, view } = await captureData(client, stub, ref, phase);
  await captureUi(info, client, ref, snapshot, phase);
  writeEvidence(info, `${phase}/api-${ref.name}.json`, view);
  writeEvidence(info, `${phase}/summary-${ref.name}.json`, snapshot);
  return snapshot;
}

async function waitForQuiescence(
  client: PackagedClientHandle,
  stub: IdeaResearchStub,
  refs: readonly CaseRef[],
  quietMs: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastCount = -1;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    const count = stub.requests.length;
    if (count !== lastCount) {
      lastCount = count;
      quietSince = Date.now();
    }
    let busy = false;
    for (const ref of refs) {
      if (!ref.sessionId || !ref.researchId) continue;
      const view = await getResearch(client, ref.sessionId, ref.researchId).catch(() => null);
      if (view?.research.activities?.some(activity => activity.status === "running")) busy = true;
      const runs = await listRuns(client, ref.sessionId).catch(() => []);
      if (runs.some(run => !TERMINAL_RUN_STATUSES.has(run.status))) busy = true;
    }
    if (busy) quietSince = Date.now();
    if (!busy && Date.now() - quietSince >= quietMs) return;
    await sleep(500);
  }
  throw new Error(`research sessions did not settle within ${timeoutMs}ms (last stub request count ${lastCount})`);
}

test.describe("IDEA-PERSIST-01 terminal persistence across a packaged restart", () => {
  /**
   * E2E-META
   * Purpose: Verify packaged Windows Idea Tree research persists paused, ended-by-user and budget-exhausted terminal states across a client restart with identical nodes, recommended candidates, artifacts, runs, settings and controls, with no automatic continue, duplicate execution or new model request.
   * Steps:
   *   1. Launch the packaged Windows client with isolated userData/data directories, register a local deterministic research stub model, and create three independent project/session pairs.
   *   2. Pause research A while a second design call is held, end research B through the UI confirmation while a second design call is held, and exhaust research C's token budget (maxTokens=1) after restoring the global setting.
   *   3. Wait for all sessions to settle, snapshot each terminal state through the UI and API, then verify the snapshots stay stable for a quiet window.
   *   4. Close and relaunch the packaged client on the same userData/data directories, reopen each session, and compare every persisted field, the tree/recommended UI and the run lists before and after restart while asserting no new model request.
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
  test("IDEA-PERSIST-01 paused, ended and budget-exhausted research survive restart", { tag: tags }, async ({}, info) => {
    test.setTimeout(1_800_000);
    const environment = requirePackagedEnvironment(info);
    const stamp = Date.now();
    const runRoot = createPackagedTestDirectory("idea-");
    const userDataDir = `${runRoot}/userData`;
    const dataDir = `${runRoot}/data`;
    const pausedRef: CaseRef = {
      name: "paused",
      status: "paused",
      projectName: `IDEA-PERSIST-01 paused ${stamp}`,
      sessionTitle: `IDEA-PERSIST-01 paused session ${stamp}`,
      objective: `IDEA-PERSIST-01 暂停持久化 ${stamp}：评估低成本铁锰催化剂的活性与溶出。`,
      sessionId: "",
      researchId: "",
    };
    const endedRef: CaseRef = {
      name: "ended",
      status: "ended",
      projectName: `IDEA-PERSIST-01 ended ${stamp}`,
      sessionTitle: `IDEA-PERSIST-01 ended session ${stamp}`,
      objective: `IDEA-PERSIST-01 结束持久化 ${stamp}：比较低温脱硝催化剂的稳定性。`,
      sessionId: "",
      researchId: "",
    };
    const budgetRef: CaseRef = {
      name: "budget_exhausted",
      status: "budget_exhausted",
      projectName: `IDEA-PERSIST-01 budget ${stamp}`,
      sessionTitle: `IDEA-PERSIST-01 budget session ${stamp}`,
      objective: `IDEA-PERSIST-01 预算耗尽持久化 ${stamp}：筛选高效析氧催化剂。`,
      sessionId: "",
      researchId: "",
    };
    const cases: CaseRef[] = [pausedRef, endedRef, budgetRef];

    let stub: IdeaResearchStub | undefined;
    let client: PackagedClientHandle | undefined;

    try {
      stub = await ideaResearchStub();
      stub.holdDesign();
      client = await launchLocalApp({ info, environment, userDataDir, dataDir });
      const model = await registerModel(client, {
        apiToken: stub.apiToken,
        baseUrl: stub.baseUrl,
        model: stub.model,
        name: `IDEA-PERSIST-01 local ${stamp}`,
      });

      const firstDesignCount = () => stub!.requests.filter(request => request.kind === "design").length;
      const scoredDoneCount = async (ref: CaseRef) => {
        const view = await getResearch(client!, ref.sessionId, ref.researchId);
        return view.graph.nodes.filter(node =>
          node.kind !== "direction"
          && node.status === "done"
          && node.score !== null
          && node.score !== undefined
          && Number.isFinite(Number(node.score))).length;
      };
      // Case A: pause while the second design call is held.
      const createdPaused = await prepareSessionWindow(client, {
        projectName: pausedRef.projectName,
        sessionTitle: pausedRef.sessionTitle,
        modelId: model.id,
      });
      pausedRef.sessionId = createdPaused.session.id;
      const pausedStarted = await startResearchThroughUi(client, pausedRef.objective);
      pausedRef.researchId = pausedStarted.researchId;
      writeEvidence(info, "controls/paused-start.json", pausedStarted);
      await expect.poll(firstDesignCount, {
        timeout: 120_000,
        intervals: [200, 500, 1_000],
        message: "paused: the first design call is dispatched",
      }).toBeGreaterThanOrEqual(1);
      const pausedDesignBeforeRelease = firstDesignCount();
      stub.releaseDesignOne();
      await expect.poll(() => scoredDoneCount(pausedRef), {
        timeout: 180_000,
        intervals: [500, 1_000, 2_000],
        message: "paused: the first candidate completes with a finite score",
      }).toBeGreaterThanOrEqual(1);
      await expect.poll(firstDesignCount, {
        timeout: 120_000,
        intervals: [500, 1_000, 2_000],
        message: "paused: the second design call is dispatched and held",
      }).toBeGreaterThan(pausedDesignBeforeRelease);
      const pausedRunning = await getResearch(client, pausedRef.sessionId, pausedRef.researchId);
      expect(pausedRunning.research.status, "paused: research is running before Pause").toBe("running");
      const pauseCapture = await clickPanelControl(client.window, /^(暂停|Pause)$/u, "pause");
      writeEvidence(info, "controls/pause-response.json", pauseCapture);
      expect(pauseCapture.responseStatus, "paused: Pause command is accepted").toBe(200);
      const pausedView = await waitForResearchStatus(client, pausedRef.sessionId, pausedRef.researchId,
        ["paused"], 60_000, "paused: pause settles while the second design call is held");
      writeEvidence(info, "api/paused-terminal.json", pausedView);
      expect(pausedView.research.reason ?? null, "paused: reason is recorded").toBe("Paused by user");
      expect(pausedView.research.pendingStop ?? null, "paused: pending stop is cleared").toBeNull();
      expect(pausedView.research.activities?.some(activity => activity.status === "running"),
        "paused: no activity remains running").toBe(false);
      stub.releaseDesignOne();

      // Case B: end through the confirmation step while the second design call is held.
      const createdEnded = await prepareSessionWindow(client, {
        projectName: endedRef.projectName,
        sessionTitle: endedRef.sessionTitle,
        modelId: model.id,
      });
      endedRef.sessionId = createdEnded.session.id;
      const endedDesignBaseline = firstDesignCount();
      const startedEnded = await startResearchThroughUi(client, endedRef.objective);
      endedRef.researchId = startedEnded.researchId;
      writeEvidence(info, "controls/ended-start.json", startedEnded);
      await expect.poll(firstDesignCount, {
        timeout: 120_000,
        intervals: [200, 500, 1_000],
        message: "ended: the first design call is dispatched",
      }).toBeGreaterThan(endedDesignBaseline);
      const endedDesignBeforeRelease = firstDesignCount();
      stub.releaseDesignOne();
      await expect.poll(() => scoredDoneCount(endedRef), {
        timeout: 180_000,
        intervals: [500, 1_000, 2_000],
        message: "ended: the first candidate completes with a finite score",
      }).toBeGreaterThanOrEqual(1);
      await expect.poll(firstDesignCount, {
        timeout: 120_000,
        intervals: [500, 1_000, 2_000],
        message: "ended: the second design call is dispatched and held",
      }).toBeGreaterThan(endedDesignBeforeRelease);
      const endedRunning = await getResearch(client, endedRef.sessionId, endedRef.researchId);
      expect(endedRunning.research.status, "ended: research is running before End").toBe("running");
      const endPanel = await openIdeaPanel(client.window);
      const endButton = endPanel.getByRole("button", { name: /^(结束|End)$/u }).first();
      await expect(endButton, "ended: End button is enabled").toBeEnabled({ timeout: 20_000 });
      await endButton.click();
      await expect(endPanel.locator(".idea-panel-confirm"), "ended: confirmation prompt is visible").toBeVisible({ timeout: 20_000 });
      const endCapture = await clickPanelControl(client.window, /^(结束|End)$/u, "end");
      writeEvidence(info, "controls/end-response.json", endCapture);
      expect(endCapture.responseStatus, "ended: confirmed End command is accepted").toBe(200);
      const endedView = await waitForResearchStatus(client, endedRef.sessionId, endedRef.researchId,
        ["ended"], 60_000, "ended: confirmed End settles while the second design call is held");
      writeEvidence(info, "api/ended-terminal.json", endedView);
      expect(endedView.research.reason ?? null, "ended: reason is recorded").toBe("Ended by user");
      expect(endedView.research.pendingStop ?? null, "ended: pending stop is cleared").toBeNull();
      expect(endedView.research.activities?.some(activity => activity.status === "running"),
        "ended: no activity remains running").toBe(false);
      stub.releaseDesignOne();

      // Case C: a one-token budget is spent before the second design call can run.
      const initialSettings = await apiJson<Record<string, unknown>>(client, "/api/settings/idea-tree");
      expect(initialSettings.maxTokens ?? null, "budget: fresh userData has no global token cap").toBeNull();
      const budgetPut = await apiJson<Record<string, unknown>>(client, "/api/settings/idea-tree", {
        method: "PUT",
        body: { maxTokens: 1 },
      });
      expect(budgetPut.maxTokens, "budget: global maxTokens accepts the one-token cap").toBe(1);
      const duringBudget = await apiJson<Record<string, unknown>>(client, "/api/settings/idea-tree");
      expect(duringBudget.maxTokens, "budget: the one-token cap is active while the research starts").toBe(1);
      writeEvidence(info, "settings/global-before.json", initialSettings);
      writeEvidence(info, "settings/budget-put.json", budgetPut);
      writeEvidence(info, "settings/global-during-budget.json", duringBudget);
      const createdBudget = await prepareSessionWindow(client, {
        projectName: budgetRef.projectName,
        sessionTitle: budgetRef.sessionTitle,
        modelId: model.id,
      });
      budgetRef.sessionId = createdBudget.session.id;
      const budgetStarted = await startResearchThroughUi(client, budgetRef.objective);
      budgetRef.researchId = budgetStarted.researchId;
      writeEvidence(info, "controls/budget-start.json", budgetStarted);
      const budgetView = await waitForResearchStatus(client, budgetRef.sessionId, budgetRef.researchId,
        ["budget_exhausted"], 120_000, "budget: a one-token cap exhausts the research");
      writeEvidence(info, "api/budget-exhausted-terminal.json", budgetView);
      const budgetReason = String(budgetView.research.reason ?? "");
      expect(budgetReason, "budget: reason names the unfunded next stage")
        .toMatch(/Remaining token budget cannot fund the next stage/u);
      expect(budgetReason, "budget: reason reports the measured spent/limit numbers").toMatch(/Used 0 of 1 tokens/u);
      expect(budgetView.research.pendingStop ?? null, "budget: pending stop is null").toBeNull();
      expect(budgetView.research.activities?.some(activity => activity.status === "running"),
        "budget: no activity remains running").toBe(false);
      const budgetSettings = (budgetView.research.settings ?? null) as Record<string, unknown> | null;
      expect(Number(budgetSettings?.maxTokens ?? NaN), "budget: the research persisted its one-token cap").toBe(1);
      const restored = await apiJson<Record<string, unknown>>(client, "/api/settings/idea-tree", {
        method: "PUT",
        body: { maxTokens: initialSettings.maxTokens ?? null },
      });
      expect(restored.maxTokens ?? null, "budget: the global cap is restored to its baseline").toBeNull();
      const restoredRead = await apiJson<Record<string, unknown>>(client, "/api/settings/idea-tree");
      expect(restoredRead.maxTokens ?? null, "budget: the restored global cap is null").toBeNull();
      writeEvidence(info, "settings/global-restored.json", { restored, restoredRead });

      // Existing controls for the other two cases must not have moved while Case C ran.
      expect((await getResearch(client, pausedRef.sessionId, pausedRef.researchId)).research.status).toBe("paused");
      expect((await getResearch(client, endedRef.sessionId, endedRef.researchId)).research.status).toBe("ended");

      // Wait for all runs and automatic-wake turns to settle, then take the before snapshots.
      await waitForQuiescence(client, stub, cases, 4_000, 180_000);
      const requestCountBeforeRestart = stub.requests.length;
      const requestKindsBeforeRestart = countKinds(stub.requests);
      const beforeSnapshots: Partial<Record<CaseName, CaseSnapshot>> = {};
      for (const ref of cases) {
        beforeSnapshots[ref.name] = await captureCase(info, client, stub, ref, "before");
      }
      expect(stub.requests.length, "before: opening the terminal sessions dispatches no model call")
        .toBe(requestCountBeforeRestart);
      await sleep(4_000);
      for (const ref of cases) {
        const { snapshot } = await captureData(client, stub, ref, "before");
        compareSnapshots(snapshot, beforeSnapshots[ref.name]!, `before restart stable ${ref.name}`);
        expect(snapshot.stubRequestCount, `before/${ref.name}: no model call during the quiet window`)
          .toBe(requestCountBeforeRestart);
      }
      expect(stub.requests.length, "before: the request count stays flat through the quiet window")
        .toBe(requestCountBeforeRestart);
      writeEvidence(info, "before/requests.json", stub.requests);
      writeEvidence(info, "before/settings.json", { initialSettings, duringBudget, restored, restoredRead });
      writeEvidence(info, "before/summary.json", {
        capturedAt: new Date().toISOString(),
        requestCount: requestCountBeforeRestart,
        requestKinds: requestKindsBeforeRestart,
        cases: cases.map(ref => ({
          name: ref.name,
          expectedStatus: ref.status,
          projectName: ref.projectName,
          sessionTitle: ref.sessionTitle,
          sessionId: ref.sessionId,
          researchId: ref.researchId,
          snapshot: beforeSnapshots[ref.name],
        })),
      });
      const environmentBeforeRestart = readFileSync(info.outputPath("evidence", "environment.json"), "utf8");
      writeEvidence(info, "environment-before-restart.json", environmentBeforeRestart);

      // Restart the packaged client on the same userData/data directories.
      await client.close();
      client = undefined;
      await sleep(1_000);
      client = await launchLocalApp({ info, environment, userDataDir, dataDir });
      const environmentAfterRestart = readFileSync(info.outputPath("evidence", "environment.json"), "utf8");
      writeEvidence(info, "environment-after-restart.json", environmentAfterRestart);

      const afterSnapshots: Partial<Record<CaseName, CaseSnapshot>> = {};
      const comparisonCases: Array<Record<string, unknown>> = [];
      for (const ref of cases) {
        const after = await captureCase(info, client, stub, ref, "after");
        afterSnapshots[ref.name] = after;
        const before = beforeSnapshots[ref.name]!;
        const equal = compareSnapshots(after, before, `after restart ${ref.name}`);
        expect(after.stubRequestCount, `after/${ref.name}: restart and reopen dispatch no new model call`)
          .toBe(requestCountBeforeRestart);
        expect(after.stubRequestKinds, `after/${ref.name}: restart and reopen use no new request kind`)
          .toEqual(requestKindsBeforeRestart);
        expect(isDeepStrictEqual(after.ui, before.ui), `after/${ref.name}: the reopened UI reading equals the before reading`)
          .toBe(true);
        comparisonCases.push({
          name: ref.name,
          expectedStatus: ref.status,
          projectName: ref.projectName,
          sessionTitle: ref.sessionTitle,
          sessionId: ref.sessionId,
          researchId: ref.researchId,
          status: after.status,
          reason: after.reason,
          nodeCount: after.nodeCount,
          recommended: after.recommended,
          beforeHashes: before.hashes,
          afterHashes: after.hashes,
          beforeUi: before.ui,
          afterUi: after.ui,
          equal,
          summary: after.summary,
        });
        if (ref.status === "paused" || ref.status === "ended") {
          expect(after.recommended.length, `after/${ref.name}: recommended candidates are persisted`).toBeGreaterThan(0);
        }
      }

      // The restarted client must stay stable: no delayed automatic continue or duplicate execution.
      await sleep(4_000);
      for (const ref of cases) {
        const { snapshot } = await captureData(client, stub, ref, "after");
        compareSnapshots(snapshot, afterSnapshots[ref.name]!, `after restart stable ${ref.name}`);
        expect(snapshot.stubRequestCount, `after/${ref.name}: no model call during the post-restart quiet window`)
          .toBe(requestCountBeforeRestart);
        writeEvidence(info, `after/stability-${ref.name}.json`, snapshot);
      }
      const requestCountAfterRestart = stub.requests.length;
      expect(requestCountAfterRestart, "after: the request count stays at the pre-restart value")
        .toBe(requestCountBeforeRestart);
      writeEvidence(info, "after/summary.json", {
        capturedAt: new Date().toISOString(),
        requestCount: requestCountAfterRestart,
        requestKinds: countKinds(stub.requests),
        cases: cases.map(ref => ({
          name: ref.name,
          expectedStatus: ref.status,
          projectName: ref.projectName,
          sessionTitle: ref.sessionTitle,
          sessionId: ref.sessionId,
          researchId: ref.researchId,
          snapshot: afterSnapshots[ref.name],
        })),
      });
      writeEvidence(info, "comparison.json", {
        capturedAt: new Date().toISOString(),
        requestCountBeforeRestart,
        requestCountAfterRestart,
        requestKindsBeforeRestart,
        requestKindsAfterRestart: countKinds(stub.requests),
        cases: comparisonCases,
      });

      // Domain guards: the terminal records really carry the expected shapes.
      const pausedSnapshot = beforeSnapshots.paused!;
      const endedSnapshot = beforeSnapshots.ended!;
      const budgetSnapshot = beforeSnapshots.budget_exhausted!;
      expect(pausedSnapshot.nodeCount, "paused: the persisted tree contains the root and the scored candidate")
        .toBeGreaterThanOrEqual(2);
      expect(endedSnapshot.nodeCount, "ended: the persisted tree contains the root and the scored candidate")
        .toBeGreaterThanOrEqual(2);
      expect(pausedSnapshot.recommended.length, "paused: the scored candidate is recommended").toBeGreaterThan(0);
      expect(endedSnapshot.recommended.length, "ended: the scored candidate is recommended").toBeGreaterThan(0);
      expect(budgetSnapshot.nodeCount, "budget: the persisted tree keeps its root node").toBeGreaterThanOrEqual(1);
      for (const snapshot of [pausedSnapshot, endedSnapshot, budgetSnapshot]) {
        expect(snapshot.duplicateNodeIds, `${snapshot.name}: the persisted tree has no duplicate node IDs`).toBe(0);
      }
      expect(budgetSnapshot.settings?.maxTokens, "budget: persisted research settings keep maxTokens=1").toBe(1);
      expect(budgetSnapshot.summary?.research.status, "budget: the persisted summary projection reports budget_exhausted")
        .toBe("budget_exhausted");
      expect(pausedSnapshot.summary?.research.status, "paused: the persisted summary projection reports paused")
        .toBe("paused");
      expect(endedSnapshot.summary?.research.status, "ended: the persisted summary projection reports ended")
        .toBe("ended");
    } finally {
      if (stub && client) {
        writeEvidence(info, "logs/process-logs.json", collectProcessLogs(client));
      }
      await client?.close().catch(() => undefined);
      await stub?.stop().catch(() => undefined);
      removePackagedDirectories([runRoot]);
    }
  });
});
