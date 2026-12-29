// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0

/**
 * IDEA-FAULT-01/02/03 (R layer): provider failures, restart, pause and end are
 * isolated to the running stage, keep the tree consistent, never wake the Agent
 * on a resting state and recover once the cause is gone. Only the model
 * provider is simulated: the API, Runner, HyperBot tool loop, Python research
 * engine and persistence are real.
 */
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import type { IdeaResearchView, SessionRun } from "@sciencediscovery/schema";

import { authorizationHeader } from "../../../test/e2e-auth.ts";
import { getIdeaResearchView, listIdeaResearches } from "../../../test/helpers/idea-research-api.ts";
import type { JourneyReporter } from "../../../test/helpers/journey-report.ts";
import type {
  FaultMode,
  IdeaResearchFaultModel,
  ResearchRole,
} from "../../../test/helpers/idea-research-fault-model.ts";
import { openProjectSession, test } from "./benchmark-support.ts";
import { DESKTOP_UI_TIMEOUT } from "../e2e-real/support.js";
import {
  cleanupFaultRun,
  clickCardRetry,
  clickPanelContinue,
  clickPanelPause,
  closeResearchPanel,
  confirmPanelEnd,
  createFaultContext,
  expectPanelStatus,
  launchResearch,
  openResearchPanel,
  panelReasonText,
  record,
  requestPanelEnd,
  requireFaultStack,
  researchCommand,
  researchCard,
  restartFaultStack,
  screenshot,
  sessionRuns,
  stubEvidence,
  TERMINAL_BUDGET_MS,
  useQuickIdeaSettings,
  viewEvidence,
  waitForResearch,
  waitForResearchCard,
  type CleanupState,
} from "./idea-tree-fault-support.ts";


const OBJECTIVE = "Explore low-cost iron catalysts for near-neutral water treatment, considering recovery and metal leaching.";
const PROMPT = `/idea-tree ${OBJECTIVE}`;
const ASSESSORS = ["scientificValidity", "evidenceReadiness", "feasibility"] as const;

type RuntimeNode = IdeaResearchView["graph"]["nodes"][number] & {
  propagatedTo?: string[] | null;
  cycleComplete?: boolean;
};

function nodesOf(view: IdeaResearchView): RuntimeNode[] {
  return view.graph.nodes as RuntimeNode[];
}

function candidatesOf(view: IdeaResearchView): RuntimeNode[] {
  return nodesOf(view).filter((node) => node.kind === "candidate");
}

function directionsOf(view: IdeaResearchView): RuntimeNode[] {
  return nodesOf(view).filter((node) => node.kind === "direction" && node.id !== "ROOT");
}

function rootOf(view: IdeaResearchView): RuntimeNode | undefined {
  return nodesOf(view).find((node) => node.id === "ROOT");
}

function activitiesOf(view: IdeaResearchView): NonNullable<IdeaResearchView["research"]["activities"]> {
  return view.research.activities ?? [];
}

function stagesOf(node: RuntimeNode): Record<string, { text: string; score?: number }> {
  return (node.stages ?? {}) as Record<string, { text: string; score?: number }>;
}

function normalize(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function reasonLabel(reason: string): string {
  switch (reason) {
    case "Service restarted; continue manually": return "服务已重启，可手动继续";
    case "Paused by user": return "用户已暂停";
    case "Ended by user": return "用户已结束";
    case "Exploration round limit reached": return "已达到探索轮次上限";
    default: return reason;
  }
}

async function fetchView(page: Page, sessionId: string, researchId: string): Promise<IdeaResearchView> {
  return await getIdeaResearchView(page.request, sessionId, researchId, {
    headers: authorizationHeader(),
    timeout: 15_000,
    maxRetries: 2,
  });
}

function assertTreeConsistent(view: IdeaResearchView): void {
  const nodes = nodesOf(view);
  const ids = nodes.map((node) => node.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toContain("ROOT");
  for (const node of nodes) {
    if (node.parentId !== null && node.parentId !== undefined) expect(ids).toContain(node.parentId);
    for (const childId of node.childrenIds ?? []) expect(ids).toContain(childId);
  }
  const edges = view.graph.edges;
  expect(edges).toHaveLength(nodes.length - 1);
  for (const edge of edges) {
    expect(ids).toContain(edge.source);
    expect(ids).toContain(edge.target);
  }
  for (const node of nodes) {
    if (node.id === "ROOT") continue;
    expect(edges.filter((edge) => edge.target === node.id)).toHaveLength(1);
  }
}

function assertInterruptedBasics(view: IdeaResearchView, role: ResearchRole, expectedParts: readonly string[]): void {
  expect(view.research.status).toBe("interrupted");
  expect(view.research.reason).not.toBeNull();
  const reason = view.research.reason ?? "";
  for (const part of expectedParts) expect(reason).toContain(part);
  expect(view.research.pendingStop ?? null).toBeNull();
  expect(view.research.phase.length).toBeGreaterThan(0);
  const activities = activitiesOf(view);
  expect(activities.filter((activity) => activity.status === "running")).toHaveLength(0);
  const failed = activities.filter((activity) => activity.role === role && activity.status === "failed");
  expect(failed.length).toBeGreaterThanOrEqual(1);
  expect(failed.at(-1)?.error).toBe(reason);
  assertTreeConsistent(view);
}

function assertHistory(
  view: IdeaResearchView,
  role: ResearchRole,
  status: "failed" | "stopped",
  error: string | null,
  count = 1,
): void {
  const matches = activitiesOf(view).filter((activity) =>
    activity.role === role && activity.status === status && (activity.error ?? null) === error);
  expect(matches.length).toBeGreaterThanOrEqual(count);
}

/** A restart settles the in-flight design either through boot reconciliation or through the engine's own transport error. */
function assertRestartHistory(view: IdeaResearchView, reason: string): void {
  if (reason === "Service restarted; continue manually") {
    assertHistory(view, "design", "stopped", "Service restarted");
    return;
  }
  assertHistory(view, "design", "failed", reason);
}

function assertCompleted(view: IdeaResearchView): void {
  expect(view.research.status).toBe("completed");
  expect(view.research.phase).toBe("complete");
  expect(view.research.round).toBe(2);
  expect(view.research.batch).toEqual([]);
  expect(view.research.batchCompleted).toBe(1);
  expect(view.research.reason).toBe("Exploration round limit reached");
  expect(view.research.pendingStop ?? null).toBeNull();
  assertTreeConsistent(view);

  const nodes = nodesOf(view);
  expect(nodes).toHaveLength(4);
  const candidates = candidatesOf(view);
  expect(candidates).toHaveLength(2);
  const directions = directionsOf(view);
  expect(directions).toHaveLength(1);
  const direction = directions[0];
  const root = rootOf(view);
  expect(direction).toBeDefined();
  expect(root).toBeDefined();
  if (!direction || !root) throw new Error("completed research lost its direction or root");
  expect(root.insight).toBeTruthy();
  expect(direction.insight).toBeTruthy();

  expect(activitiesOf(view).filter((activity) => activity.status === "running")).toHaveLength(0);
  for (const candidate of candidates) {
    expect(candidate.status).toBe("done");
    expect(candidate.score).toBe(7);
    const stages = stagesOf(candidate);
    expect(stages).toHaveProperty("design");
    for (const assessor of ASSESSORS) expect(stages).toHaveProperty(assessor);
    expect(stages).toHaveProperty("aggregate");
    expect(stages).not.toHaveProperty("propagate");
    expect(candidate.propagatedTo ?? []).toEqual(expect.arrayContaining([direction.id, "ROOT"]));
    expect(candidate.cycleComplete).toBe(true);
    expect(candidate.attemptCount).toBeGreaterThanOrEqual(1);
  }
}

async function footerButtons(panel: Locator): Promise<string[]> {
  const texts = await panel.locator("footer.idea-panel-actions button").allInnerTexts();
  return texts.map((text) => text.trim()).filter((text) => text.length > 0);
}

function assertButtons(actual: string[], expected: string[]): void {
  expect([...actual].sort()).toEqual([...expected].sort());
}

interface PanelEvidence {
  reason: string;
  detailCount: number;
  footerButtons: string[];
  treeNodes: number;
  treeNodeHeads: number;
  directionLabels: string[];
  hypotheses: string[];
  pendingCount: number;
  errorCount: number;
  confirmCount: number;
}

async function panelEvidence(page: Page): Promise<PanelEvidence> {
  const panel = page.locator("section.idea-panel");
  return {
    reason: normalize(await panelReasonText(page)),
    detailCount: await panel.locator(".idea-panel-reason-detail").count(),
    footerButtons: await footerButtons(panel),
    treeNodes: await panel.locator(".idea-tree-node").count(),
    treeNodeHeads: await panel.locator(".idea-tree-node-head").count(),
    directionLabels: await panel.locator(".idea-dir-label").allInnerTexts(),
    hypotheses: await panel.locator(".idea-tree-hypothesis").allInnerTexts(),
    pendingCount: await panel.locator(".idea-panel-pending").count(),
    errorCount: await panel.locator(".idea-panel-error").count(),
    confirmCount: await panel.locator(".idea-panel-confirm").count(),
  };
}

/** The interrupted card, failure reason and panel controls the user sees for a failed run. */
async function assertFailureUi(page: Page, reason: string): Promise<Record<string, unknown>> {
  const expected = normalize(reasonLabel(reason));
  const cards = await waitForResearchCard(page, "interrupted");
  const card = cards.first();
  await expect(card).toHaveClass(/is-idea-failed/u);
  await expect(card.locator(".idea-run-state")).toHaveText("生成失败", { timeout: DESKTOP_UI_TIMEOUT });
  const failureText = normalize(await card.locator(".idea-run-failure-text").innerText());
  expect(failureText).toContain(expected);
  await expect(card.locator(".idea-run-retry-link")).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });

  const panel = await openResearchPanel(page, "interrupted");
  await expectPanelStatus(page, "interrupted");
  const evidence = await panelEvidence(page);
  expect(evidence.reason).toBe(expected);
  expect(evidence.detailCount).toBe(0);
  expect(evidence.pendingCount).toBe(0);
  expect(evidence.errorCount).toBe(0);
  expect(evidence.treeNodes).toBeGreaterThan(0);
  assertButtons(evidence.footerButtons as string[], ["继续", "结束"]);
  const pauseButtons = await panel.locator("footer.idea-panel-actions").getByRole("button", { name: /^(暂停|Pause)$/u }).count();
  expect(pauseButtons).toBe(0);
  return {
    cardClass: await card.getAttribute("class"),
    cardState: normalize(await card.locator(".idea-run-state").innerText()),
    failureText,
    ...evidence,
  };
}

/** The paused card and panel controls after a user pause. */
async function assertPausedUi(page: Page): Promise<Record<string, unknown>> {
  const cards = await waitForResearchCard(page, "paused");
  const card = cards.first();
  await expect(card).toHaveClass(/is-paused/u);
  await expect(card).not.toHaveClass(/is-idea-failed/u);
  await expect(card.locator(".idea-run-state")).toHaveText("已暂停", { timeout: DESKTOP_UI_TIMEOUT });
  await expect(card.locator(".idea-run-failure-line")).toHaveCount(0);
  await expect(card.locator(".idea-run-retry-link")).toHaveCount(0);

  const panel = await openResearchPanel(page, "paused");
  await expectPanelStatus(page, "paused");
  const evidence = await panelEvidence(page);
  expect(evidence.reason).toBe("用户已暂停");
  expect(evidence.detailCount).toBe(0);
  expect(evidence.treeNodes).toBeGreaterThan(0);
  expect(evidence.directionLabels.map((text) => normalize(text))).toContain("Refinement 1");
  assertButtons(evidence.footerButtons as string[], ["继续", "结束"]);
  expect(await panel.locator("footer.idea-panel-actions").getByRole("button", { name: /^(暂停|Pause|重试|Retry)$/u }).count()).toBe(0);
  return {
    cardClass: await card.getAttribute("class"),
    cardState: normalize(await card.locator(".idea-run-state").innerText()),
    ...evidence,
  };
}

/** The ended card and panel controls after a user end. */
async function assertEndedUi(page: Page): Promise<Record<string, unknown>> {
  const cards = await waitForResearchCard(page, "ended");
  const card = cards.first();
  await expect(card).toHaveClass(/is-ended/u);
  await expect(card).not.toHaveClass(/is-idea-failed/u);
  await expect(card.locator(".idea-run-state")).toHaveText("已结束", { timeout: DESKTOP_UI_TIMEOUT });
  await expect(card.locator(".idea-run-failure-line")).toHaveCount(0);
  await expect(card.locator(".idea-run-retry-link")).toHaveCount(0);

  const panel = await openResearchPanel(page, "ended");
  await expectPanelStatus(page, "ended");
  const evidence = await panelEvidence(page);
  expect(evidence.reason).toBe("用户已结束");
  expect(evidence.detailCount).toBe(0);
  expect(evidence.treeNodes).toBeGreaterThan(0);
  expect(evidence.directionLabels.map((text) => normalize(text))).toContain("Refinement 1");
  expect(evidence.footerButtons).toEqual([]);
  expect(evidence.confirmCount).toBe(0);
  return {
    cardClass: await card.getAttribute("class"),
    cardState: normalize(await card.locator(".idea-run-state").innerText()),
    ...evidence,
  };
}

/** The completed card and panel after a recovered or normal exploration. */
async function assertCompletedUi(page: Page): Promise<Record<string, unknown>> {
  const cards = await waitForResearchCard(page, "completed");
  const card = cards.first();
  await expect(card).toHaveClass(/is-completed/u);
  await expect(card.locator(".idea-run-state")).toHaveText("已完成", { timeout: DESKTOP_UI_TIMEOUT });
  await expect(card.locator(".idea-run-failure-line")).toHaveCount(0);
  await expect(card.locator(".idea-run-retry-link")).toHaveCount(0);

  const panel = await openResearchPanel(page, "completed");
  await expectPanelStatus(page, "completed");
  const evidence = await panelEvidence(page);
  expect(evidence.reason).toBe("已达到探索轮次上限");
  expect(evidence.detailCount).toBe(0);
  expect(evidence.footerButtons).toEqual([]);
  expect(evidence.confirmCount).toBe(0);
  expect(evidence.pendingCount).toBe(0);
  expect(evidence.errorCount).toBe(0);
  expect(evidence.treeNodes).toBeGreaterThanOrEqual(3);
  expect(evidence.directionLabels.map((text) => normalize(text))).toContain("Refinement 1");
  const hypotheses = (evidence.hypotheses as string[]).map((text) => normalize(text));
  expect(hypotheses.join(" | ")).toContain("Candidate 1: reduce metal leaching");
  expect(hypotheses.join(" | ")).toContain("Candidate 2: reduce metal leaching");
  return {
    cardClass: await card.getAttribute("class"),
    cardState: normalize(await card.locator(".idea-run-state").innerText()),
    ...evidence,
  };
}

async function waitForNoWake(page: Page, sessionId: string, expectedWakeCount: number): Promise<void> {
  await page.waitForTimeout(2_500);
  const runs = await sessionRuns(page, sessionId);
  expect(runs.filter((run) => run.automaticWake === true)).toHaveLength(expectedWakeCount);
}

async function waitForCompletionWakes(page: Page, sessionId: string, expected: number): Promise<SessionRun[]> {
  const deadline = Date.now() + 120_000;
  let last: SessionRun[] = [];
  while (Date.now() < deadline) {
    last = await sessionRuns(page, sessionId);
    const wakes = last.filter((run) => run.automaticWake === true);
    if (wakes.length > expected) {
      throw new Error(`expected ${expected} automatic wake runs, found ${wakes.length}`);
    }
    const failed = wakes.find((run) => ["failed", "cancelled", "blocked"].includes(run.status));
    if (failed) throw new Error(`automatic wake run ${failed.id} ended as ${failed.status}: ${failed.error ?? "no error"}`);
    if (wakes.length === expected && wakes.every((run) => run.status === "completed")) return last;
    await page.waitForTimeout(500);
  }
  const wakes = last.filter((run) => run.automaticWake === true);
  throw new Error(`expected ${expected} completed automatic wake runs, saw ${wakes.length}: ${wakes.map((run) => `${run.id}:${run.status}`).join(", ")}`);
}

function assertWakeEvidence(runs: SessionRun[], stub: IdeaResearchFaultModel, expected: number): void {
  const wakes = runs.filter((run) => run.automaticWake === true);
  expect(wakes).toHaveLength(expected);
  for (const wake of wakes) expect(wake.prompt ?? "").toMatch(/^\[Execution notifications\]/u);
  expect(stub.notificationCount()).toBe(expected);
}

async function runFault01(
  page: Page,
  journey: JourneyReporter,
  testInfo: TestInfo,
  role: Exclude<ResearchRole, "evidenceReadiness" | "feasibility">,
  label: string,
): Promise<void> {
  const prefix = `fault-01/${label}`;
  const state: CleanupState = { settingsRestored: false, cleanupErrors: [] };
  journey.scenario({
    goal: `Inject a provider HTTP 500 during the ${role} stage, verify the failure is isolated to that stage with a consistent tree and no Agent wake, then recover the same research after the provider is healthy.`,
    preconditions: [
      "Isolated Linux product stack with agentExecutor=hyperbot, a configured HyperBot Bot/tool catalog and a ready Runner",
      "Wrapper-provided E2E_BASE_URL, E2E_API_TOKEN, E2E_STACK_PID_FILE and E2E_STARTUP_COMMAND from .ci/run-desktop-research.sh",
      "Local deterministic model stub reachable from the stack on 127.0.0.1 with one injected HTTP 500 for the target stage",
    ],
  });

  let researchId = "";
  let failedView: IdeaResearchView | undefined;
  let failureReason = "";
  let failedCandidateId = "";

  try {
    await requireFaultStack(page, testInfo);
    const context = await createFaultContext(page, { stamp: Date.now(), sessionTitle: `Idea Tree FAULT ${label}` });
    state.fixture = context.fixture;
    state.stub = context.stub;
    const { fixture, stub } = context;
    state.settingsBefore = await useQuickIdeaSettings(page, testInfo);

    await journey.step("start with an injected HTTP 500", `Set the Idea Tree settings to quick and start a research whose ${role} model call returns HTTP 500.`, async () => {
      stub.setFault(role, "http-500");
      const launched = await launchResearch(page, fixture, { objective: OBJECTIVE, prompt: PROMPT });
      researchId = launched.researchId;
      expect(researchId.length).toBeGreaterThan(0);
      failedView = await waitForResearch(page, fixture.session.id, researchId, ["interrupted"], { timeout: TERMINAL_BUDGET_MS });
      failureReason = failedView.research.reason ?? "";
      assertInterruptedBasics(failedView, role, ["Model HTTP 500", "retry budget exhausted after 2 attempts", "internal provider failure"]);
      expect(await stub.requestCount(role)).toBe(2);
      expect(stub.leadObjectives()).toHaveLength(1);

      switch (role) {
        case "ideate": {
          expect(nodesOf(failedView)).toHaveLength(1);
          expect(candidatesOf(failedView)).toHaveLength(0);
          expect(failedView.research.round).toBe(0);
          expect(failedView.research.batch).toEqual([]);
          expect(failedView.research.currentNodeId).toBeNull();
          expect(activitiesOf(failedView).every((activity) => activity.role === "ideate")).toBe(true);
          break;
        }
        case "design": {
          expect(nodesOf(failedView)).toHaveLength(3);
          expect(candidatesOf(failedView)).toHaveLength(1);
          expect(directionsOf(failedView)).toHaveLength(1);
          expect(failedView.research.round).toBe(1);
          expect(failedView.research.batch).toHaveLength(1);
          const candidate = candidatesOf(failedView)[0];
          expect(candidate).toBeDefined();
          failedCandidateId = candidate?.id ?? "";
          expect(candidate?.status).toBe("running");
          expect(candidate?.attemptCount).toBe(1);
          expect(candidate?.score ?? null).toBeNull();
          expect(stagesOf(candidate as RuntimeNode)).not.toHaveProperty("design");
          expect(candidate?.kind).toBe("candidate");
          break;
        }
        case "scientificValidity": {
          expect(nodesOf(failedView)).toHaveLength(3);
          expect(candidatesOf(failedView)).toHaveLength(1);
          expect(failedView.research.round).toBe(1);
          expect(failedView.research.batch).toHaveLength(1);
          const candidate = candidatesOf(failedView)[0];
          expect(candidate).toBeDefined();
          failedCandidateId = candidate?.id ?? "";
          expect(candidate?.status).toBe("running");
          expect(candidate?.score ?? null).toBeNull();
          expect(stagesOf(candidate as RuntimeNode)).toHaveProperty("design");
          expect(stagesOf(candidate as RuntimeNode)).not.toHaveProperty("scientificValidity");
          expect(stagesOf(candidate as RuntimeNode)).not.toHaveProperty("aggregate");
          break;
        }
        case "aggregate": {
          expect(nodesOf(failedView)).toHaveLength(3);
          expect(candidatesOf(failedView)).toHaveLength(1);
          expect(failedView.research.round).toBe(1);
          expect(failedView.research.batch).toHaveLength(1);
          const candidate = candidatesOf(failedView)[0];
          expect(candidate).toBeDefined();
          failedCandidateId = candidate?.id ?? "";
          expect(candidate?.status).toBe("running");
          expect(candidate?.score ?? null).toBeNull();
          const stages = stagesOf(candidate as RuntimeNode);
          expect(stages).toHaveProperty("design");
          for (const assessor of ASSESSORS) expect(stages).toHaveProperty(assessor);
          expect(stages).not.toHaveProperty("aggregate");
          break;
        }
        case "propagate": {
          expect(nodesOf(failedView)).toHaveLength(3);
          expect(candidatesOf(failedView)).toHaveLength(1);
          expect(failedView.research.round).toBe(1);
          expect(failedView.research.batch).toHaveLength(1);
          const candidate = candidatesOf(failedView)[0];
          expect(candidate).toBeDefined();
          failedCandidateId = candidate?.id ?? "";
          expect(candidate?.status).toBe("done");
          expect(candidate?.score).toBe(7);
          const stages = stagesOf(candidate as RuntimeNode);
          expect(stages).toHaveProperty("design");
          for (const assessor of ASSESSORS) expect(stages).toHaveProperty(assessor);
          expect(stages).toHaveProperty("aggregate");
          expect(stages).not.toHaveProperty("propagate");
          expect(candidate?.propagatedTo ?? []).toEqual([]);
          expect(candidate?.cycleComplete).not.toBe(true);
          const direction = directionsOf(failedView)[0];
          const root = rootOf(failedView);
          expect(direction?.insight ?? null).toBeNull();
          expect(root?.insight ?? null).toBeNull();
          break;
        }
      }
      await record(testInfo, `${prefix}-interrupted.json`, {
        at: new Date().toISOString(),
        stage: role,
        reason: failureReason,
        view: viewEvidence(failedView),
        stub: stubEvidence(stub),
      }, `${label}-interrupted`);
    });

    await journey.step("verify the failed UI and no automatic wake", `Confirm the interrupted card and panel expose the stage failure, retry/continue/end controls and the preserved tree, with no background wake.`, async () => {
      if (!failedView) throw new Error("missing interrupted view");
      const ui = await assertFailureUi(page, failureReason);
      await screenshot(testInfo, page, `${prefix}-interrupted.png`, `${label}-interrupted-ui`);
      await waitForNoWake(page, fixture.session.id, 0);
      await record(testInfo, `${prefix}-interrupted-ui.json`, {
        at: new Date().toISOString(),
        ui,
        stub: stubEvidence(stub),
        runs: (await sessionRuns(page, fixture.session.id)).map((run) => ({
          id: run.id, status: run.status, automaticWake: run.automaticWake === true,
        })),
      }, `${label}-interrupted-ui`);
    });

    await journey.step("recover the same research", `Clear the provider fault, resume the interrupted research and wait for it to complete both exploration rounds.`, async () => {
      if (!failedView) throw new Error("missing interrupted view");
      stub.clearFault();
      if (role === "ideate") {
        await closeResearchPanel(page);
        await clickCardRetry(page, "interrupted");
      } else {
        await clickPanelContinue(page);
      }
      const completed = await waitForResearch(page, fixture.session.id, researchId, ["completed"], {
        ignore: ["interrupted"],
        timeout: TERMINAL_BUDGET_MS,
      });
      assertCompleted(completed);
      assertHistory(completed, role, "failed", failureReason);
      if (failedCandidateId.length > 0) {
        expect(candidatesOf(completed).map((candidate) => candidate.id)).toContain(failedCandidateId);
        const first = candidatesOf(completed).find((candidate) => candidate.id === failedCandidateId);
        expect(first?.attemptCount).toBe(role === "propagate" ? 1 : 2);
      } else {
        expect(candidatesOf(completed)).toHaveLength(2);
      }
      const expectedRequests: Record<string, Record<string, number>> = {
        ideate: { ideate: 4 },
        design: { design: 4 },
        scientificValidity: { scientificValidity: 4 },
        aggregate: { aggregate: 4 },
        propagate: { propagate: 6 },
      };
      for (const [countedRole, count] of Object.entries(expectedRequests[role] ?? {})) {
        expect(stub.requestCount(countedRole as ResearchRole)).toBe(count);
      }
      const runs = await waitForCompletionWakes(page, fixture.session.id, 1);
      assertWakeEvidence(runs, stub, 1);
      expect(stub.leadObjectives()).toHaveLength(1);
      await record(testInfo, `${prefix}-completed.json`, {
        at: new Date().toISOString(),
        stage: role,
        view: viewEvidence(completed),
        stub: stubEvidence(stub),
        runs: runs.map((run) => ({
          id: run.id, status: run.status, automaticWake: run.automaticWake === true,
          prompt: run.prompt?.slice(0, 300) ?? null,
        })),
      }, `${label}-completed`);
    });

    await journey.step("verify the completed UI and reopen", `Confirm the card and panel show the completed research with both candidates, preserved stages and no pause/resume/end controls, then reopen the session and check again.`, async () => {
      const ui = await assertCompletedUi(page);
      await screenshot(testInfo, page, `${prefix}-completed.png`, `${label}-completed-ui`);
      await closeResearchPanel(page);
      await openProjectSession(page, fixture);
      const reopenedUi = await assertCompletedUi(page);
      await screenshot(testInfo, page, `${prefix}-reopened.png`, `${label}-reopened-ui`);
      const views = await listIdeaResearches(page.request, fixture.session.id, {
        headers: authorizationHeader(), timeout: 15_000, maxRetries: 2,
      });
      expect(views).toHaveLength(1);
      const reopened = await fetchView(page, fixture.session.id, researchId);
      assertCompleted(reopened);
      await record(testInfo, `${prefix}-reopened-ui.json`, {
        at: new Date().toISOString(),
        ui,
        reopenedUi,
        researchCount: views.length,
        view: viewEvidence(reopened),
        stub: stubEvidence(stub),
      }, `${label}-reopened-ui`);
      await closeResearchPanel(page);
    });
  } catch (error) {
    state.flowError = error;
    throw error;
  } finally {
    await cleanupFaultRun(page, testInfo, state, { test: prefix });
  }
}

async function runFault02(page: Page, journey: JourneyReporter, testInfo: TestInfo): Promise<void> {
  const prefix = "fault-02/lifecycle";
  const state: CleanupState = { settingsRestored: false, cleanupErrors: [] };
  const sessionId = (): string => {
    if (!state.fixture) throw new Error("missing journey fixture");
    return state.fixture.session.id;
  };
  journey.scenario({
    goal: "Hold a genuinely in-flight design stage, then exercise an isolated stack restart, a user pause and a user end; every resting state must preserve the tree and never wake the Agent, and only the resumed runs may complete and wake once.",
    preconditions: [
      "Isolated Linux product stack with agentExecutor=hyperbot, a configured HyperBot Bot/tool catalog and a ready Runner",
      "Wrapper-provided E2E_BASE_URL, E2E_API_TOKEN, E2E_STACK_PID_FILE and E2E_STARTUP_COMMAND from .ci/run-desktop-research.sh",
      "Local deterministic model stub reachable from the stack on 127.0.0.1 that can hold a design call until released",
    ],
  });
  const ids: string[] = [];
  let firstId = "";
  let secondId = "";
  let thirdId = "";
  let restartReason = "";

  try {
    await requireFaultStack(page, testInfo);
    const context = await createFaultContext(page, { stamp: Date.now(), sessionTitle: "Idea Tree FAULT lifecycle" });
    state.fixture = context.fixture;
    state.stub = context.stub;
    const { fixture, stub } = context;
    state.settingsBefore = await useQuickIdeaSettings(page, testInfo);

    await journey.step("restart while design is in flight", "Hold the first research's design call, restart the isolated stack on the same data directory and verify the run settles as an interrupted research with a stopped activity and preserved nodes.", async () => {
      stub.holdDesign();
      const launched = await launchResearch(page, fixture, { objective: OBJECTIVE, prompt: PROMPT });
      firstId = launched.researchId;
      ids.push(firstId);
      await expect.poll(async () => stub.requestCount("design"), { timeout: 60_000, intervals: [250, 500, 1_000] }).toBeGreaterThanOrEqual(1);
      await expect.poll(async () => {
        const view = await fetchView(page, sessionId(), firstId);
        return view.research.status === "running"
          && activitiesOf(view).some((activity) => activity.role === "design" && activity.status === "running");
      }, { timeout: 60_000, intervals: [250, 500, 1_000] }).toBe(true);

      const restart = await restartFaultStack(page);
      const interrupted = await waitForResearch(page, sessionId(), firstId, ["interrupted"], {
        ignore: ["running", "pausing"],
        timeout: TERMINAL_BUDGET_MS,
      });
      restartReason = interrupted.research.reason ?? "";
      expect(restartReason.length).toBeGreaterThan(0);
      expect(interrupted.research.round).toBe(1);
      expect(interrupted.research.batch).toHaveLength(1);
      expect(nodesOf(interrupted)).toHaveLength(3);
      const candidate = candidatesOf(interrupted)[0];
      expect(candidate).toBeDefined();
      expect(candidate?.status).toBe("running");
      expect(stagesOf(candidate as RuntimeNode)).not.toHaveProperty("design");
      assertTreeConsistent(interrupted);
      expect(activitiesOf(interrupted).filter((activity) => activity.status === "running")).toHaveLength(0);
      assertRestartHistory(interrupted, restartReason);
      await waitForNoWake(page, sessionId(), 0);
      await record(testInfo, `${prefix}-restart-interrupted.json`, {
        at: new Date().toISOString(),
        restart,
        view: viewEvidence(interrupted),
        stub: stubEvidence(stub),
      }, "restart-interrupted");

      await openProjectSession(page, fixture);
      const ui = await assertFailureUi(page, restartReason);
      expect(ui.reason).toBe(normalize(reasonLabel(restartReason)));
      await screenshot(testInfo, page, `${prefix}-restart-interrupted.png`, "restart-interrupted-ui");
      await record(testInfo, `${prefix}-restart-interrupted-ui.json`, {
        at: new Date().toISOString(),
        ui,
        view: viewEvidence(interrupted),
        stub: stubEvidence(stub),
      }, "restart-interrupted-ui");
    });

    await journey.step("recover after restart", "Release the held call, continue the interrupted research from the panel and verify completion with one automatic wake.", async () => {
      stub.resume();
      await clickPanelContinue(page);
      const completed = await waitForResearch(page, sessionId(), firstId, ["completed"], {
        ignore: ["interrupted"],
        timeout: TERMINAL_BUDGET_MS,
      });
      assertCompleted(completed);
      assertRestartHistory(completed, restartReason);
      expect(candidatesOf(completed).map((candidate) => candidate.id)).toContain("2");
      const runs = await waitForCompletionWakes(page, sessionId(), 1);
      assertWakeEvidence(runs, stub, 1);
      const ui = await assertCompletedUi(page);
      await screenshot(testInfo, page, `${prefix}-restart-completed.png`, "restart-completed-ui");
      await closeResearchPanel(page);
      await openProjectSession(page, fixture);
      const reopenedUi = await assertCompletedUi(page);
      await record(testInfo, `${prefix}-restart-completed.json`, {
        at: new Date().toISOString(),
        ui,
        reopenedUi,
        view: viewEvidence(completed),
        stub: stubEvidence(stub),
        runs: runs.map((run) => ({
          id: run.id, status: run.status, automaticWake: run.automaticWake === true,
          prompt: run.prompt?.slice(0, 300) ?? null,
        })),
      }, "restart-completed");
      await closeResearchPanel(page);
    });

    await journey.step("pause a held design call and resume", "Start a second research under a held design call, pause it from the running panel, verify the paused resting state survives reopen with no wake, then resume it to completion.", async () => {
      const designBefore = stub.requestCount("design");
      stub.holdDesign();
      const pauseObjective = `${OBJECTIVE} Pause cohort`;
      const launched = await launchResearch(page, fixture, { objective: pauseObjective, prompt: `/idea-tree ${pauseObjective}`, existingIds: [...ids] });
      secondId = launched.researchId;
      ids.push(secondId);
      await expect.poll(async () => stub.requestCount("design"), { timeout: 60_000, intervals: [250, 500, 1_000] }).toBeGreaterThan(designBefore);
      await expect.poll(async () => {
        const view = await fetchView(page, sessionId(), secondId);
        return view.research.status === "running"
          && activitiesOf(view).some((activity) => activity.role === "design" && activity.status === "running");
      }, { timeout: 60_000, intervals: [250, 500, 1_000] }).toBe(true);

      await openResearchPanel(page, "running");
      await expectPanelStatus(page, "running");
      await clickPanelPause(page);
      const paused = await waitForResearch(page, sessionId(), secondId, ["paused"], {
        ignore: ["running", "pausing"],
        timeout: TERMINAL_BUDGET_MS,
      });
      expect(paused.research.reason).toBe("Paused by user");
      expect(paused.research.round).toBe(1);
      expect(paused.research.batch).toHaveLength(1);
      expect(nodesOf(paused)).toHaveLength(3);
      expect(candidatesOf(paused)[0]?.status).toBe("running");
      expect(stagesOf(candidatesOf(paused)[0] as RuntimeNode)).not.toHaveProperty("design");
      assertTreeConsistent(paused);
      expect(activitiesOf(paused).filter((activity) => activity.status === "running")).toHaveLength(0);
      assertHistory(paused, "design", "stopped", null);
      await waitForNoWake(page, sessionId(), 1);
      await record(testInfo, `${prefix}-paused.json`, {
        at: new Date().toISOString(),
        view: viewEvidence(paused),
        stub: stubEvidence(stub),
      }, "paused");

      await closeResearchPanel(page);
      const pausedUi = await assertPausedUi(page);
      await screenshot(testInfo, page, `${prefix}-paused.png`, "paused-ui");
      await closeResearchPanel(page);
      await openProjectSession(page, fixture);
      const pausedReopenedUi = await assertPausedUi(page);
      await screenshot(testInfo, page, `${prefix}-paused-reopened.png`, "paused-reopened-ui");
      await record(testInfo, `${prefix}-paused-ui.json`, {
        at: new Date().toISOString(),
        pausedUi,
        pausedReopenedUi,
        view: viewEvidence(paused),
        stub: stubEvidence(stub),
      }, "paused-ui");

      stub.resume();
      await clickPanelContinue(page);
      const completed = await waitForResearch(page, sessionId(), secondId, ["completed"], {
        ignore: ["paused"],
        timeout: TERMINAL_BUDGET_MS,
      });
      assertCompleted(completed);
      assertHistory(completed, "design", "stopped", null);
      expect(candidatesOf(completed).map((candidate) => candidate.id)).toContain("2");
      expect(candidatesOf(completed).map((candidate) => candidate.id)).toContain("3");
      const runs = await waitForCompletionWakes(page, sessionId(), 2);
      assertWakeEvidence(runs, stub, 2);
      const completedUi = await assertCompletedUi(page);
      await screenshot(testInfo, page, `${prefix}-paused-completed.png`, "paused-completed-ui");
      await closeResearchPanel(page);
      await openProjectSession(page, fixture);
      const completedReopenedUi = await assertCompletedUi(page);
      await record(testInfo, `${prefix}-paused-completed.json`, {
        at: new Date().toISOString(),
        completedUi,
        completedReopenedUi,
        view: viewEvidence(completed),
        stub: stubEvidence(stub),
      }, "paused-completed");
      await closeResearchPanel(page);
    });

    await journey.step("end a held design call and refuse continue", "Start a third research under a held design call, end it through the confirmation, verify continue is refused with the API guard error and the ended resting state survives reopen with no new wake.", async () => {
      const designBefore = stub.requestCount("design");
      stub.holdDesign();
      const endObjective = `${OBJECTIVE} End cohort`;
      const launched = await launchResearch(page, fixture, { objective: endObjective, prompt: `/idea-tree ${endObjective}`, existingIds: [...ids] });
      thirdId = launched.researchId;
      ids.push(thirdId);
      await expect.poll(async () => stub.requestCount("design"), { timeout: 60_000, intervals: [250, 500, 1_000] }).toBeGreaterThan(designBefore);
      await expect.poll(async () => {
        const view = await fetchView(page, sessionId(), thirdId);
        return view.research.status === "running"
          && activitiesOf(view).some((activity) => activity.role === "design" && activity.status === "running");
      }, { timeout: 60_000, intervals: [250, 500, 1_000] }).toBe(true);

      await openResearchPanel(page, "running");
      await expectPanelStatus(page, "running");
      const confirmText = await requestPanelEnd(page);
      expect(confirmText).toContain("结束后不可恢复");
      expect(confirmText).toContain("树里已有的节点会保留");
      await confirmPanelEnd(page);
      const ended = await waitForResearch(page, sessionId(), thirdId, ["ended"], {
        ignore: ["running", "pausing"],
        timeout: TERMINAL_BUDGET_MS,
      });
      expect(ended.research.reason).toBe("Ended by user");
      expect(ended.research.round).toBe(1);
      expect(ended.research.batch).toHaveLength(1);
      expect(nodesOf(ended)).toHaveLength(3);
      expect(candidatesOf(ended)[0]?.status).toBe("running");
      expect(stagesOf(candidatesOf(ended)[0] as RuntimeNode)).not.toHaveProperty("design");
      assertTreeConsistent(ended);
      expect(activitiesOf(ended).filter((activity) => activity.status === "running")).toHaveLength(0);
      assertHistory(ended, "design", "stopped", null);
      stub.resume();

      const refused = await researchCommand(page, sessionId(), thirdId, "continue");
      expect(refused.status).toBe(400);
      expect(refused.errorText).toContain("Research is not resumable");
      await waitForNoWake(page, sessionId(), 2);
      const listed = await listIdeaResearches(page.request, sessionId(), {
        headers: authorizationHeader(), timeout: 15_000, maxRetries: 2,
      });
      expect(listed).toHaveLength(3);
      expect(listed.map((item) => item.research.id).sort()).toEqual([...ids].sort());
      await record(testInfo, `${prefix}-ended.json`, {
        at: new Date().toISOString(),
        refused,
        listed: listed.map((item) => ({ id: item.research.id, status: item.research.status })),
        view: viewEvidence(ended),
        stub: stubEvidence(stub),
      }, "ended");

      await closeResearchPanel(page);
      const endedUi = await assertEndedUi(page);
      await screenshot(testInfo, page, `${prefix}-ended.png`, "ended-ui");
      await closeResearchPanel(page);
      await openProjectSession(page, fixture);
      const endedReopenedUi = await assertEndedUi(page);
      await screenshot(testInfo, page, `${prefix}-ended-reopened.png`, "ended-reopened-ui");
      const runs = await waitForCompletionWakes(page, sessionId(), 2);
      assertWakeEvidence(runs, stub, 2);
      expect(stub.leadObjectives()).toHaveLength(3);
      await record(testInfo, `${prefix}-ended-ui.json`, {
        at: new Date().toISOString(),
        endedUi,
        endedReopenedUi,
        view: viewEvidence(ended),
        stub: stubEvidence(stub),
        runs: runs.map((run) => ({
          id: run.id, status: run.status, automaticWake: run.automaticWake === true,
          prompt: run.prompt?.slice(0, 300) ?? null,
        })),
      }, "ended-ui");
      await closeResearchPanel(page);
    });
  } catch (error) {
    state.flowError = error;
    throw error;
  } finally {
    await cleanupFaultRun(page, testInfo, state, { test: prefix, researches: ids });
  }
}

async function runFault03Single(
  page: Page,
  journey: JourneyReporter,
  testInfo: TestInfo,
  options: {
    prefix: string;
    role: "ideate" | "design";
    mode: FaultMode;
    expectedParts: readonly string[];
    mustNotContain?: readonly string[];
    requestCount: number;
    finalRequestCount: number;
    candidateAttempts: number;
    goal: string;
  },
): Promise<void> {
  const { prefix, role, mode, expectedParts, mustNotContain, requestCount, finalRequestCount, candidateAttempts, goal } = options;
  const state: CleanupState = { settingsRestored: false, cleanupErrors: [] };
  journey.scenario({
    goal,
    preconditions: [
      "Isolated Linux product stack with agentExecutor=hyperbot, a configured HyperBot Bot/tool catalog and a ready Runner",
      "Wrapper-provided E2E_BASE_URL, E2E_API_TOKEN, E2E_STACK_PID_FILE and E2E_STARTUP_COMMAND from .ci/run-desktop-research.sh",
      `Local deterministic model stub reachable from the stack on 127.0.0.1 with one injected ${mode} failure for ${role}`,
    ],
  });
  let researchId = "";
  let failedView: IdeaResearchView | undefined;
  let failureReason = "";
  let failedCandidateId = "";

  try {
    await requireFaultStack(page, testInfo);
    const context = await createFaultContext(page, { stamp: Date.now(), sessionTitle: `Idea Tree FAULT ${role} ${mode}` });
    state.fixture = context.fixture;
    state.stub = context.stub;
    const { fixture, stub } = context;
    state.settingsBefore = await useQuickIdeaSettings(page, testInfo);

    await journey.step("start under the injected provider failure", `Start a research and wait for the injected ${mode} ${role} failure to settle as interrupted.`, async () => {
      stub.setFault(role, mode);
      const launched = await launchResearch(page, fixture, { objective: OBJECTIVE, prompt: PROMPT });
      researchId = launched.researchId;
      failedView = await waitForResearch(page, fixture.session.id, researchId, ["interrupted"], { timeout: TERMINAL_BUDGET_MS });
      failureReason = failedView.research.reason ?? "";
      assertInterruptedBasics(failedView, role, expectedParts);
      for (const part of mustNotContain ?? []) expect(failureReason).not.toContain(part);
      expect(stub.requestCount(role)).toBe(requestCount);
      expect(stub.leadObjectives()).toHaveLength(1);

      if (role === "ideate") {
        expect(nodesOf(failedView)).toHaveLength(1);
        expect(candidatesOf(failedView)).toHaveLength(0);
        expect(failedView.research.round).toBe(0);
        expect(failedView.research.batch).toEqual([]);
        expect(failedView.research.currentNodeId).toBeNull();
      } else {
        expect(nodesOf(failedView)).toHaveLength(3);
        const candidate = candidatesOf(failedView)[0];
        expect(candidate).toBeDefined();
        failedCandidateId = candidate?.id ?? "";
        expect(candidate?.status).toBe("running");
        expect(candidate?.attemptCount).toBe(candidateAttempts);
        expect(candidate?.score ?? null).toBeNull();
        expect(stagesOf(candidate as RuntimeNode)).not.toHaveProperty("design");
        expect(failedView.research.round).toBe(1);
        expect(failedView.research.batch).toHaveLength(1);
      }
      await record(testInfo, `${prefix}-interrupted.json`, {
        at: new Date().toISOString(),
        reason: failureReason,
        view: viewEvidence(failedView),
        stub: stubEvidence(stub),
      }, `${prefix}-interrupted`);
    });

    await journey.step("verify the failure UI and no wake", "Check the failure card, panel reason and controls and confirm the resting state does not wake the Agent.", async () => {
      if (!failedView) throw new Error("missing interrupted view");
      const ui = await assertFailureUi(page, failureReason);
      await screenshot(testInfo, page, `${prefix}-interrupted.png`, `${prefix}-interrupted-ui`);
      await waitForNoWake(page, fixture.session.id, 0);
      await record(testInfo, `${prefix}-interrupted-ui.json`, {
        at: new Date().toISOString(),
        ui,
        view: viewEvidence(failedView),
        stub: stubEvidence(stub),
      }, `${prefix}-interrupted-ui`);
    });

    await journey.step("recover after the provider is healthy", "Clear the injected failure, continue the same research and verify it completes, preserves the failed history and wakes the Agent once.", async () => {
      stub.clearFault();
      await clickPanelContinue(page);
      const completed = await waitForResearch(page, fixture.session.id, researchId, ["completed"], {
        ignore: ["interrupted"],
        timeout: TERMINAL_BUDGET_MS,
      });
      assertCompleted(completed);
      assertHistory(completed, role, "failed", failureReason);
      expect(stub.requestCount(role)).toBe(finalRequestCount);
      if (failedCandidateId.length > 0) {
        const first = candidatesOf(completed).find((candidate) => candidate.id === failedCandidateId);
        expect(first?.attemptCount).toBe(candidateAttempts + 1);
      }
      const runs = await waitForCompletionWakes(page, fixture.session.id, 1);
      assertWakeEvidence(runs, stub, 1);
      expect(stub.leadObjectives()).toHaveLength(1);
      await record(testInfo, `${prefix}-completed.json`, {
        at: new Date().toISOString(),
        view: viewEvidence(completed),
        stub: stubEvidence(stub),
        runs: runs.map((run) => ({
          id: run.id, status: run.status, automaticWake: run.automaticWake === true,
          prompt: run.prompt?.slice(0, 300) ?? null,
        })),
      }, `${prefix}-completed`);
    });

    await journey.step("verify completion and reopen", "Confirm the completed UI, reopen the session and check the finished research and its single wake survive.", async () => {
      const ui = await assertCompletedUi(page);
      await screenshot(testInfo, page, `${prefix}-completed.png`, `${prefix}-completed-ui`);
      await closeResearchPanel(page);
      await openProjectSession(page, fixture);
      const reopenedUi = await assertCompletedUi(page);
      await screenshot(testInfo, page, `${prefix}-reopened.png`, `${prefix}-reopened-ui`);
      const reopened = await fetchView(page, fixture.session.id, researchId);
      assertCompleted(reopened);
      await record(testInfo, `${prefix}-reopened-ui.json`, {
        at: new Date().toISOString(),
        ui,
        reopenedUi,
        view: viewEvidence(reopened),
        stub: stubEvidence(stub),
      }, `${prefix}-reopened-ui`);
      await closeResearchPanel(page);
    });
  } catch (error) {
    state.flowError = error;
    throw error;
  } finally {
    await cleanupFaultRun(page, testInfo, state, { test: prefix });
  }
}

test.describe("Idea Tree provider faults and lifecycle control", () => {
  test.use({ locale: "zh-CN" });

  /**
   * E2E-META
   * Purpose: Inject a provider HTTP 500 during ideation and verify the interrupted state, consistent root-only tree, visible retry UI and no wake, then recover the same research to completion with two candidates.
   * Steps:
   *   1. Gate the isolated Linux stack, set quick Idea Tree settings and start a research whose ideate model call returns HTTP 500 twice.
   *   2. Wait for the interrupted state, assert the root-only tree, failed ideate activity, failure/no-wake behavior and failure card/panel controls.
   *   3. Clear the fault, retry from the card, wait for completion, assert two candidates, preserved failed history, one automatic wake and the completed UI across reopen.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; an injected HTTP 500 retried by the real engine; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally.
   */
  test("IDEA-FAULT-01 ideate provider failure is isolated, retryable and keeps the tree consistent", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    await runFault01(page, journey, testInfo, "ideate", "ideate");
  });

  /**
   * E2E-META
   * Purpose: Inject a provider HTTP 500 during candidate design and verify the candidate stays running without a design stage, the tree and failure UI are consistent with no wake, then recover to completion.
   * Steps:
   *   1. Gate the isolated Linux stack, set quick Idea Tree settings and start a research whose design model call returns HTTP 500 twice.
   *   2. Wait for the interrupted state, assert the preserved candidate without a design stage, failed history, failure/no-wake behavior and failure panel controls.
   *   3. Clear the fault, continue from the panel, wait for completion, assert both candidates, preserved failed history, expected request counts, one automatic wake and the completed UI across reopen.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; an injected HTTP 500 retried by the real engine; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally.
   */
  test("IDEA-FAULT-01 design provider failure preserves the candidate and resumes", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    await runFault01(page, journey, testInfo, "design", "design");
  });

  /**
   * E2E-META
   * Purpose: Inject a provider HTTP 500 in one assessor during the parallel assessment gather and verify the partial stages, missing assessor and no aggregate, the failure UI with no wake, then complete recovery.
   * Steps:
   *   1. Gate the isolated Linux stack, set quick Idea Tree settings and start a research whose scientificValidity model call returns HTTP 500 twice.
   *   2. Wait for the interrupted state, assert design remains stored, scientificValidity and aggregate are absent, the failed activity matches the reason, and the failure UI has no wake.
   *   3. Clear the fault, continue, wait for completion, assert all stages and both candidates, preserved failed history, expected request counts, one automatic wake and the completed UI across reopen.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; an injected HTTP 500 retried by the real engine; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally.
   */
  test("IDEA-FAULT-01 scientificValidity provider failure preserves the design and resumes", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    await runFault01(page, journey, testInfo, "scientificValidity", "scientific-validity");
  });

  /**
   * E2E-META
   * Purpose: Inject a provider HTTP 500 during aggregate scoring after all design and assessor stages succeed, verify the candidate has no aggregate/score or aggregate stage and the UI exposes failure with no wake, then recover.
   * Steps:
   *   1. Gate the isolated Linux stack, set quick Idea Tree settings and start a research whose aggregate model call returns HTTP 500 twice.
   *   2. Wait for the interrupted state, assert design and all assessor stages exist, aggregate is absent, the candidate is still running with no score, and the failure UI has no wake.
   *   3. Clear the fault, continue, wait for completion, assert the aggregate stage on the same candidate, propagatedTo on both candidates, preserved failed history, expected request counts, one automatic wake and the completed UI across reopen.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; an injected HTTP 500 retried by the real engine; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally.
   */
  test("IDEA-FAULT-01 aggregate provider failure preserves the assessment and resumes", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    await runFault01(page, journey, testInfo, "aggregate", "aggregate");
  });

  /**
   * E2E-META
   * Purpose: Inject a provider HTTP 500 during insight propagation after a candidate is scored, verify the candidate stays done while the direction and root insights remain empty, the UI exposes failure with no wake, then recover.
   * Steps:
   *   1. Gate the isolated Linux stack, set quick Idea Tree settings and start a research whose propagate model call returns HTTP 500 twice.
   *   2. Wait for the interrupted state, assert the scored candidate has design, assessor and aggregate stages but no propagate, propagatedTo is empty, direction/root insights are null, and the failure UI has no wake.
   *   3. Clear the fault, continue, wait for completion, assert insights on the direction and root, both candidates, preserved failed history, expected request counts, one automatic wake and the completed UI across reopen.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; an injected HTTP 500 retried by the real engine; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally.
   */
  test("IDEA-FAULT-01 propagate provider failure keeps the scored candidate and resumes", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    await runFault01(page, journey, testInfo, "propagate", "propagate");
  });

  /**
   * E2E-META
   * Purpose: Exercise a held in-flight design stage across an isolated stack restart, a user pause and a user end; verify restart, pause and end settle correctly, preserve nodes, never wake the Agent, refuse continue after end, and that resumed runs complete with one wake each.
   * Steps:
   *   1. Hold a first research's design call, restart the isolated stack, verify the interrupted/stopped state, preserved tree, failure UI and no automatic wake, then release and resume to completion with one wake.
   *   2. Hold a second research's design call, pause from the running panel, verify the paused state and UI across reopen with no new wake, then release and resume to completion with the second wake.
   *   3. Hold a third research's design call, end through the confirmation, verify the ended state and UI across reopen, no new wake, stored three researches, and an API continue returning 400 with the not-resumable guard error.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; design calls are held to exercise restart, pause and end against a genuinely in-flight stage; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally; the stack restart reuses the same isolated data directory.
   */
  test("IDEA-FAULT-02 restart, pause and end settle a held stage without waking the Agent", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    await runFault02(page, journey, testInfo);
  });

  /**
   * E2E-META
   * Purpose: Inject an HTTP 401 authentication refusal during ideation and verify it is not retried, the research interrupts with one request and no candidate, the UI exposes failure with no wake, and it completes normally after the fault is cleared.
   * Steps:
   *   1. Gate the isolated Linux stack, set quick Idea Tree settings and start a research whose ideate model call returns HTTP 401.
   *   2. Wait for the interrupted state, assert one ideate request, the 401 reason without a retry budget, root-only tree, failed activity, failure UI and no wake.
   *   3. Clear the fault, continue from the panel, wait for completion with both candidates, one automatic wake and the completed UI across reopen.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; an injected HTTP 401 refusal; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally.
   */
  test("IDEA-FAULT-03 an authentication refusal is not retried and resumes after recovery", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    await runFault03Single(page, journey, testInfo, {
      prefix: "fault-03/auth",
      role: "ideate",
      mode: "http-401",
      expectedParts: ["Model HTTP 401", "invalid api key"],
      mustNotContain: ["retry budget exhausted"],
      requestCount: 1,
      finalRequestCount: 3,
      candidateAttempts: 1,
      goal: "Inject an HTTP 401 during ideation, verify the refusal is not retried and the research interrupts with no candidate, then resume it to completion after clearing the fault.",
    });
  });

  /**
   * E2E-META
   * Purpose: Inject an HTTP 429 rate limit during design and verify the transport retries once, the candidate stays running without a design stage and the panel recovers to completion after the fault is cleared.
   * Steps:
   *   1. Gate the isolated Linux stack, set quick Idea Tree settings and start a research whose design model call returns HTTP 429 twice.
   *   2. Wait for the interrupted state, assert two design requests, the 429 retry-budget reason, root-only direction plus running candidate, failed activity, failure UI and no wake.
   *   3. Clear the fault, continue from the panel, wait for completion with two candidates, preserved failed history, expected request counts, one automatic wake and the completed UI across reopen.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; an injected HTTP 429 rate limit retried by the real engine; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally.
   */
  test("IDEA-FAULT-03 rate limiting retries once, interrupts and resumes", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    await runFault03Single(page, journey, testInfo, {
      prefix: "fault-03/rate-limit",
      role: "design",
      mode: "http-429",
      expectedParts: ["Model HTTP 429", "retry budget exhausted after 2 attempts", "rate limit exceeded"],
      requestCount: 2,
      finalRequestCount: 4,
      candidateAttempts: 1,
      goal: "Inject an HTTP 429 rate limit during design, verify the transport retries once and the research interrupts on the same candidate, then resume it to completion after clearing the fault.",
    });
  });

  /**
   * E2E-META
   * Purpose: Inject a malformed design answer and a second empty answer on the same research; verify each becomes a distinct, named correction failure on the same candidate, no phantom design stage is stored, and the third attempt after clearing succeeds.
   * Steps:
   *   1. Gate the isolated Linux stack, set quick Idea Tree settings, inject a malformed design answer and verify the interrupted reason, four-request history after the second failure and failure UI with no wake.
   *   2. Switch the design fault to an empty answer, continue the same research, wait for the second interrupted state and assert the empty-answer reason, two failed design activities, attemptCount 2, no design stage and no wake.
   *   3. Clear the fault, continue, wait for completion with two candidates, preserved failed history, expected request counts, one automatic wake and the completed UI across reopen.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; injected malformed JSON and empty responses exercise the engine's single correction; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, evolve service, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Project, Session and model are removed and the global Idea Tree settings are restored in finally.
   */
  test("IDEA-FAULT-03 malformed and empty answers remain distinct and recover", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page, journey }, testInfo) => {
    test.setTimeout(1_200_000);
    const prefix = "fault-03/malformed-empty";
    const state: CleanupState = { settingsRestored: false, cleanupErrors: [] };
    journey.scenario({
      goal: "Inject a malformed design answer followed by an empty design answer on the same research, verify each is named distinctly on the same candidate with no phantom stage or wake, then complete after clearing the fault.",
      preconditions: [
        "Isolated Linux product stack with agentExecutor=hyperbot, a configured HyperBot Bot/tool catalog and a ready Runner",
        "Wrapper-provided E2E_BASE_URL, E2E_API_TOKEN, E2E_STACK_PID_FILE and E2E_STARTUP_COMMAND from .ci/run-desktop-research.sh",
        "Local deterministic model stub reachable from the stack on 127.0.0.1 with switchable malformed and empty design answers",
      ],
    });
    let researchId = "";
    let malformedView: IdeaResearchView | undefined;
    let emptyView: IdeaResearchView | undefined;
    let malformedReason = "";
    let emptyReason = "";
    let failedCandidateId = "";

    try {
      await requireFaultStack(page, testInfo);
      const context = await createFaultContext(page, { stamp: Date.now(), sessionTitle: "Idea Tree FAULT malformed empty" });
      state.fixture = context.fixture;
      state.stub = context.stub;
      const { fixture, stub } = context;
      state.settingsBefore = await useQuickIdeaSettings(page, testInfo);

      await journey.step("fail with a malformed design answer", "Inject malformed JSON for design, start one research and wait for the interrupted state with a named correction failure.", async () => {
        stub.setFault("design", "malformed");
        const launched = await launchResearch(page, fixture, { objective: OBJECTIVE, prompt: PROMPT });
        researchId = launched.researchId;
        malformedView = await waitForResearch(page, fixture.session.id, researchId, ["interrupted"], { timeout: TERMINAL_BUDGET_MS });
        malformedReason = malformedView.research.reason ?? "";
        assertInterruptedBasics(malformedView, "design", ["design: invalid model result after one correction:", "Expecting value"]);
        expect(stub.requestCount("design")).toBe(2);
        expect(stub.leadObjectives()).toHaveLength(1);
        expect(nodesOf(malformedView)).toHaveLength(3);
        const candidate = candidatesOf(malformedView)[0];
        expect(candidate).toBeDefined();
        failedCandidateId = candidate?.id ?? "";
        expect(failedCandidateId.length).toBeGreaterThan(0);
        expect(candidate?.status).toBe("running");
        expect(candidate?.attemptCount).toBe(1);
        expect(candidate?.score ?? null).toBeNull();
        expect(stagesOf(candidate as RuntimeNode)).not.toHaveProperty("design");
        expect(malformedView.research.round).toBe(1);
        expect(malformedView.research.batch).toHaveLength(1);
        await record(testInfo, `${prefix}-malformed.json`, {
          at: new Date().toISOString(),
          reason: malformedReason,
          view: viewEvidence(malformedView),
          stub: stubEvidence(stub),
        }, "malformed-interrupted");
      });

      await journey.step("verify the malformed failure UI and no wake", "Check the failure card and panel for the malformed reason with no automatic wake.", async () => {
        if (!malformedView) throw new Error("missing malformed view");
        const ui = await assertFailureUi(page, malformedReason);
        await screenshot(testInfo, page, `${prefix}-malformed.png`, "malformed-interrupted-ui");
        await waitForNoWake(page, fixture.session.id, 0);
        await record(testInfo, `${prefix}-malformed-ui.json`, {
          at: new Date().toISOString(),
          ui,
          view: viewEvidence(malformedView),
          stub: stubEvidence(stub),
        }, "malformed-interrupted-ui");
      });

      await journey.step("fail the same candidate with an empty answer", "Switch the design fault to empty, continue without clearing, wait for the second interrupted state and verify two failed design activities, attemptCount 2 and no design stage.", async () => {
        if (!malformedView) throw new Error("missing malformed view");
        const candidateId = failedCandidateId;
        expect(candidateId.length).toBeGreaterThan(0);
        stub.setFault("design", "empty");
        await clickPanelContinue(page);
        await expect.poll(async () => stub.requestCount("design"), { timeout: TERMINAL_BUDGET_MS, intervals: [250, 500, 1_000] }).toBeGreaterThanOrEqual(4);
        await expect.poll(async () => {
          const view = await fetchView(page, fixture.session.id, researchId);
          const failed = activitiesOf(view).filter((activity) => activity.role === "design" && activity.status === "failed");
          return view.research.status === "interrupted" && failed.length >= 2;
        }, { timeout: TERMINAL_BUDGET_MS, intervals: [250, 500, 1_000] }).toBe(true);
        emptyView = await fetchView(page, fixture.session.id, researchId);
        emptyReason = emptyView.research.reason ?? "";
        assertInterruptedBasics(emptyView, "design", ["design: invalid model result after one correction:", "empty or truncated model output; stage cannot continue"]);
        expect(stub.requestCount("design")).toBe(4);
        expect(emptyView.research.round).toBe(1);
        expect(emptyView.research.batch).toHaveLength(1);
        const candidate = candidatesOf(emptyView)[0];
        expect(candidate?.id).toBe(candidateId);
        expect(candidate?.status).toBe("running");
        expect(candidate?.attemptCount).toBe(2);
        expect(candidate?.score ?? null).toBeNull();
        expect(stagesOf(candidate as RuntimeNode)).not.toHaveProperty("design");
        assertHistory(emptyView, "design", "failed", malformedReason);
        assertHistory(emptyView, "design", "failed", emptyReason);
        await waitForNoWake(page, fixture.session.id, 0);
        await record(testInfo, `${prefix}-empty.json`, {
          at: new Date().toISOString(),
          reason: emptyReason,
          view: viewEvidence(emptyView),
          stub: stubEvidence(stub),
        }, "empty-interrupted");
      });

      await journey.step("verify the empty failure UI and no wake", "Check the card and panel for the empty-answer reason, still on the same candidate and with no wake.", async () => {
        if (!emptyView) throw new Error("missing empty view");
        await expectPanelStatus(page, "interrupted");
        const ui = await panelEvidence(page);
        expect(ui.reason).toBe(normalize(emptyReason));
        expect(ui.detailCount).toBe(0);
        assertButtons(ui.footerButtons as string[], ["继续", "结束"]);
        const failureText = normalize(await waitForResearchCard(page, "interrupted").then((cards) => cards.first().locator(".idea-run-failure-text").innerText()));
        expect(failureText).toContain(normalize(emptyReason));
        await screenshot(testInfo, page, `${prefix}-empty.png`, "empty-interrupted-ui");
        await record(testInfo, `${prefix}-empty-ui.json`, {
          at: new Date().toISOString(),
          ui,
          failureText,
          view: viewEvidence(emptyView),
          stub: stubEvidence(stub),
        }, "empty-interrupted-ui");
      });

      await journey.step("recover after clearing all faults", "Clear the design fault, continue the same research, wait for completion with both candidates and assert the exact request history, preserved failed activities, one wake and the completed UI across reopen.", async () => {
        stub.clearFault();
        await clickPanelContinue(page);
        const completed = await waitForResearch(page, fixture.session.id, researchId, ["completed"], {
          ignore: ["interrupted"],
          timeout: TERMINAL_BUDGET_MS,
        });
        assertCompleted(completed);
        assertHistory(completed, "design", "failed", malformedReason);
        assertHistory(completed, "design", "failed", emptyReason);
        expect(stub.requestCount("design")).toBe(6);
        const first = candidatesOf(completed).find((candidate) => candidate.id === failedCandidateId);
        expect(first?.attemptCount).toBe(3);
        const runs = await waitForCompletionWakes(page, fixture.session.id, 1);
        assertWakeEvidence(runs, stub, 1);
        expect(stub.leadObjectives()).toHaveLength(1);
        const ui = await assertCompletedUi(page);
        await screenshot(testInfo, page, `${prefix}-completed.png`, "malformed-empty-completed-ui");
        await closeResearchPanel(page);
        await openProjectSession(page, fixture);
        const reopenedUi = await assertCompletedUi(page);
        await screenshot(testInfo, page, `${prefix}-reopened.png`, "malformed-empty-reopened-ui");
        const reopened = await fetchView(page, fixture.session.id, researchId);
        assertCompleted(reopened);
        await record(testInfo, `${prefix}-completed.json`, {
          at: new Date().toISOString(),
          ui,
          reopenedUi,
          view: viewEvidence(reopened),
          stub: stubEvidence(stub),
          runs: runs.map((run) => ({
            id: run.id, status: run.status, automaticWake: run.automaticWake === true,
            prompt: run.prompt?.slice(0, 300) ?? null,
          })),
        }, "malformed-empty-completed");
        await closeResearchPanel(page);
      });
    } catch (error) {
      state.flowError = error;
      throw error;
    } finally {
      await cleanupFaultRun(page, testInfo, state, { test: prefix });
    }
  });
});
