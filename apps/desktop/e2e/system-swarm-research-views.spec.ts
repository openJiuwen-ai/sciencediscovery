// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm research views through the Desktop product flow.
 * Steps:
 *   1. Verify that Desktop shows the general assessor label from the running Swarm research even after the global template changes.
 *   2. Also verify that Desktop keeps a measured lower Evolve candidate separate from the next candidate stopped before evaluation.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { replyWithDiscovery } from "../../../test/helpers/tool-discovery.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import type { EvolveRun, IdeaResearchSummary, IdeaResearchView, SessionRun } from "@sciencediscovery/schema";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test as base, type Product } from "./system-fixture.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked", "@swarm:required"];
const general = "scientific-hypothesis-general/v1";
const water = "water-treatment-materials/v1";
const hypothesis = "Repeated reference readings reduce measurement drift.";
const assessment = "Calibrated reference measurements with repeat controls.";
const validAssessment = { text: assessment, score: 6, strengths: [], failureModes: [], uncertainties: [],
  evidenceGaps: [], recommendedNextMoves: [], constraintFlags: [], confidence: 0.7 };

const test = base.extend<{}, { researchRuntime: { origin: string; token: string; candidateDir: string } }>({
  researchRuntime: [async ({}, use) => {
    const dataDir = await mkdtemp(resolve(tmpdir(), "owned-desktop-idea-"));
    const candidateDir = resolve(dataDir, "evolve-candidates");
    const token = randomUUID();
    const python = process.env.SCIENCE_ST_EVOLVE_PYTHON || resolve(repo, "services/evolve/.venv/bin/python");
    const child = spawn(python, ["-m", "uvicorn", "sciencediscovery_evolve.server:app", "--host", "127.0.0.1", "--port", "0"], {
      cwd: repo, env: { ...process.env, PYTHONPATH: resolve(repo, "services/evolve/src"),
        SCIENCE_AGENT_DATA_DIR: dataDir, SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: token, SCIENCE_AGENT_EVOLVE_CANDIDATE_DIR: candidateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    let spawnFailure: Error | undefined;
    child.once("error", error => { spawnFailure = error; });
    child.stdout.on("data", value => { logs += String(value); });
    child.stderr.on("data", value => { logs += String(value); });
    const address = () => /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/u.exec(logs)?.[1];
    try {
      await expect.poll(() => {
        if (spawnFailure) throw spawnFailure;
        expect(child.exitCode, logs).toBeNull();
        return address();
      }, { timeout: 30_000 }).toBeDefined();
      await use({ origin: address()!, token, candidateDir });
    } finally {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exit = new Promise<void>(done => child.once("exit", () => done()));
        child.kill("SIGTERM");
        const fallback = setTimeout(() => child.kill("SIGKILL"), 5_000);
        try { await exit; } finally { clearTimeout(fallback); }
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  }, { scope: "worker" }],
  productEnvironment: [async ({ researchRuntime }, use) => {
    // [windows-desktop, issue #1690] `always_allow` is refused unless a sandboxed
    // provider backs it (F16), so the real bubblewrap Runner is started too.
    await use({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_EVOLVE_URL: researchRuntime.origin,
      SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: researchRuntime.token, SCIENCE_AGENT_EVOLVE_CANDIDATE_DIR: researchRuntime.candidateDir,
      ROUND2_REAL_RUNNER: "1" });
  }, { scope: "worker" }],
});
test.beforeAll(verifySwarmRuntime);

type Stage = { objective: string; materials: string; perspective?: string; selectedParentIds?: string[] };
type Message = { role: string; content?: unknown; tool_call_id?: string };
type EvolveSearch = {
  judgeToken: string;
  proposal: Record<string, unknown>;
  score: (prompt: string) => string;
  rewrite: () => string | Promise<string>;
};

async function configureProvider(product: Product, sessionId: string, objective: string, options: { holdRole?: string; evolve?: EvolveSearch } = {}) {
  const stages: Stage[] = [];
  const receipts: Message[] = [];
  const toolId = `create-research-${randomUUID()}`;
  let toolOffered = false;
  let held = 0;
  let release = () => {};
  const blocked = new Promise<void>(done => { release = done; });
  const provider = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const input = JSON.parse(raw) as { messages: Message[]; stream?: boolean };
    const content = input.messages.at(-1)?.content;
    const evolve = options.evolve;
    const score = evolve && typeof content === "string" && request.headers.authorization === `Bearer ${evolve.judgeToken}`;
    const rewrite = evolve && typeof content === "string" && content.startsWith("You are rewriting a piece of writing");
    let stage: Stage | undefined;
    if (typeof content === "string" && content.startsWith("{")) {
      // Swarm tool receipts also start with a brace, but may use a Python mapping.
      try {
        const decoded = JSON.parse(content) as Stage;
        if (typeof decoded.objective === "string" && typeof decoded.materials === "string") stage = decoded;
      } catch { /* only JSON research stages use this fixture response */ }
    }
    let answer = "The calibration research is recorded.";
    const usage = { prompt_tokens: 17, completion_tokens: 11, total_tokens: 28 };
    if (stage) {
      stages.push(stage);
      if (options.holdRole && stage.perspective === options.holdRole) {
        held++;
        await blocked;
      }
      answer = JSON.stringify(stage.selectedParentIds
        ? { candidates: [{ parentId: stage.selectedParentIds[0], direction: "Repeatable calibration", hypothesis }], reason: "One reference comparison" }
        : validAssessment);
    } else if (score) {
      answer = evolve.score(content);
    } else if (rewrite) {
      answer = await evolve.rewrite();
    }
    if (response.destroyed) return;
    if (!input.stream) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: stage || score || rewrite ? answer : '{"title":"Owned calibration research"}' }, finish_reason: "stop" }], usage }));
      return;
    }
    const receipt = input.messages.find(message => message.role === "tool" && message.tool_call_id === toolId);
    // Count the follow-up request of the turn that made the tool call, where the
    // tool result is the latest message. A completed research/evolve run wakes
    // the idle Agent once; that wake turn replays the same tool receipt from its
    // history, and its latest message is the completion notice rather than the
    // tool result. Keep this independent of whether the wake lands before the
    // view assertions run.
    if (receipt && input.messages.at(-1) === receipt && !receipts.some((entry) => entry.tool_call_id === receipt.tool_call_id)) receipts.push(receipt);
    const invoke = !stage && !score && !rewrite && !toolOffered;
    const tool = evolve ? { name: "create_evolve_run", arguments: JSON.stringify(evolve.proposal) }
      : { name: "create_idea_research", arguments: JSON.stringify({ objective, materials: "Compare repeated reference readings." }) };
    if (invoke && replyWithDiscovery(input, [tool.name], response)) return;
    if (invoke) toolOffered = true;
    const delta = invoke ? { role: "assistant", tool_calls: [{ index: 0, id: toolId, type: "function", function: tool }] }
      : { role: "assistant", content: answer };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "owned-idea-wire", object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: invoke ? "tool_calls" : "stop" }], usage })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(done => provider.listen(0, "127.0.0.1", done));
  const port = (provider.address() as { port: number }).port;
  try {
    const model = await product.api("/api/models", { name: `Calibration provider ${objective}`, model: "owned-calibration",
      apiVariant: "openai", apiToken: "owned-idea-provider", baseUrl: `http://127.0.0.1:${port}/v1` }, "POST", 201);
    await product.api("/api/settings", { modelId: model.id }, "PUT", 200);
    await product.api(`/api/sessions/${sessionId}`, { title: objective, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH", 200);
  } catch (error) {
    release();
    provider.closeAllConnections();
    await new Promise<void>(done => provider.close(() => done()));
    throw error;
  }
  return { stages, receipts, baseUrl: `http://127.0.0.1:${port}/v1`, get held() { return held; }, release, async close() {
    release();
    provider.closeAllConnections();
    await new Promise<void>(done => provider.close(() => done()));
  } };
}

const researchList = (sessionId: string) => `/api/sessions/${sessionId}/idea-tree/research`;
const researchView = (product: Product, sessionId: string, id: string) =>
  product.api(researchList(sessionId), { operation: "get", researchId: id }, "POST", 200) as Promise<IdeaResearchView>;

async function startResearch(product: Product, sessionId: string, objective: string, options: { budget?: number; templateId?: string } = {}) {
  expect(await product.api("/api/evolve/status")).toMatchObject({ state: "ready" });
  await product.api("/api/settings/idea-tree", { templateId: options.templateId ?? general, explorationIntensity: "quick",
    maxDepth: 1, maxNodes: 2, maxTokens: options.budget ?? 200_000 }, "PUT", 200);
  const run = await product.api(`/api/sessions/${sessionId}/runs`, { content: `Start: ${objective}` }, "POST", 201) as SessionRun;
  await expect.poll(async () => (await product.api(`/api/sessions/${sessionId}/runs/${run.id}`) as SessionRun).status, { timeout: 30_000 }).toBe("completed");
  const list = await product.api(researchList(sessionId)) as { items: IdeaResearchSummary[] };
  expect(list.items).toHaveLength(1);
  expect(list.items[0]?.research.objective).toBe(objective);
  return list.items[0]!.research.id;
}

// Research completion wakes the idle Agent on the next notification tick.
// Keep the provider alive through that turn, including the gap before it queues.
async function waitForResearchWake(product: Product, sessionId: string, researchId: string) {
  await expect.poll(async () => {
    const runs = await product.api(`/api/sessions/${sessionId}/runs`) as SessionRun[];
    return runs.find(run => run.automaticWake && run.notificationDelivery?.notifications
      .some(notice => notice.kind === "background" && notice.sourceId === researchId))?.status;
  }, { message: "Research completion notification delivered" }).toBe("completed");
}

async function openResearch(page: Page, objective: string) {
  await page.reload();
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.locator(".side-session-name").filter({ hasText: objective }).click();
  const card = page.locator(".idea-run-card").filter({ hasText: objective });
  await expect(card).toBeVisible();
  await card.click();
  const panel = page.locator(".idea-panel");
  await expect(panel.locator(".idea-panel-header").getByText(objective, { exact: true })).toBeVisible();
  return { card, panel, progress: panel.locator(".idea-panel-progress") };
}

test("Desktop shows the general assessor label from the running Swarm research even after the global template changes", { tag }, async ({ page, product, workspace }) => {
  const objective = "General calibration assessor labels";
  const provider = await configureProvider(product, workspace.sessionId, objective, { holdRole: "scientificValidity" });
  try {
    const id = await startResearch(product, workspace.sessionId, objective);
    await expect.poll(async () => {
      const { status, phase, reason } = (await researchView(product, workspace.sessionId, id)).research;
      return { held: provider.held, status, phase, reason };
    }).toMatchObject({ held: 1, status: "running", phase: "scientificValidity" });
    expect(provider.receipts).toHaveLength(1);
    const before = await researchView(product, workspace.sessionId, id);
    expect(before.research).toMatchObject({ phase: "scientificValidity", template: { id: general } });
    expect(before.research.template?.assessors.find(role => role.id === "scientificValidity")?.label).toBe("科学合理性");
    await product.api("/api/settings/idea-tree", { templateId: water }, "PUT", 200);

    const { card, progress } = await openResearch(page, objective);
    await expect(card.locator(".evolve-run-meta")).toContainText("科学合理性");
    await expect(progress).toContainText("科学合理性");
    await expect(progress).not.toContainText("scientificValidity");
    expect((await researchView(product, workspace.sessionId, id)).research.template?.id).toBe(general);
    provider.release();
    await expect(progress).toContainText("Research completed", { timeout: 30_000 });
    await waitForResearchWake(product, workspace.sessionId, id);
  } finally { await provider.close(); }
});

test("Desktop lists a Swarm research's measured candidate and the evidence from its selected tree node", { tag }, async ({ page, product, workspace }) => {
  const objective = "Calibration candidate detail from real research";
  const provider = await configureProvider(product, workspace.sessionId, objective);
  try {
    const id = await startResearch(product, workspace.sessionId, objective);
    await expect.poll(async () => (await researchView(product, workspace.sessionId, id)).research.status, { timeout: 30_000 }).toBe("completed");
    const view = await researchView(product, workspace.sessionId, id);
    const candidate = view.graph.nodes.find(node => node.kind === "candidate");
    expect(candidate).toMatchObject({ hypothesis, status: "done", score: 6, insight: assessment });
    expect(provider.receipts).toHaveLength(1);

    const { panel } = await openResearch(page, objective);
    const row = panel.locator(".idea-tree-node").filter({ hasText: hypothesis });
    await expect(row).toHaveCount(1);
    await row.click();
    await expect(panel).toContainText(assessment);
    await expect(panel.locator(".idea-node-detail")).toContainText(hypothesis);
    await waitForResearchWake(product, workspace.sessionId, id);
  } finally { await provider.close(); }
});

test("Desktop surfaces a real Swarm research's spent-budget explanation and offers no resume", { tag }, async ({ page, product, workspace }) => {
  const objective = "Research limited by a one-token budget";
  const provider = await configureProvider(product, workspace.sessionId, objective);
  try {
    const id = await startResearch(product, workspace.sessionId, objective, { budget: 1 });
    await expect.poll(async () => (await researchView(product, workspace.sessionId, id)).research.status).toBe("budget_exhausted");
    const view = await researchView(product, workspace.sessionId, id);
    expect(view.research).toMatchObject({ tokens: 0, usageKnown: true, settings: { maxTokens: 1 } });
    expect(provider.stages).toHaveLength(0);
    expect(provider.receipts).toHaveLength(1);

    const { card, panel } = await openResearch(page, objective);
    await expect(card.locator(".evolve-run-state")).toHaveText("Ended (budget used up)");
    await expect(panel.locator(".idea-panel-reason")).toContainText("0 tokens used, limit 1 tokens");
    await expect(panel.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Pause", exact: true })).toHaveCount(0);
    await waitForResearchWake(product, workspace.sessionId, id);
  } finally { await provider.close(); }
});

test("Desktop resumes the same paused Swarm research without repeating its saved design stage", { tag }, async ({ page, product, workspace }) => {
  const objective = "Resume a paused calibration assessment";
  const provider = await configureProvider(product, workspace.sessionId, objective, { holdRole: "activity" });
  try {
    const id = await startResearch(product, workspace.sessionId, objective, { templateId: water });
    await expect.poll(async () => {
      const { status, phase, reason } = (await researchView(product, workspace.sessionId, id)).research;
      return { held: provider.held, status, phase, reason };
    }).toMatchObject({ held: 1, status: "running", phase: "activity" });
    const candidateOf = (view: IdeaResearchView) => view.graph.nodes.find(node => node.kind === "candidate");
    const first = candidateOf(await researchView(product, workspace.sessionId, id));
    const savedDesign = first?.stages?.design;
    expect(savedDesign?.text).toBe(assessment);
    const { card, panel, progress } = await openResearch(page, objective);
    await expect(progress).toContainText("activity");
    await panel.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(panel.getByRole("button", { name: "Continue", exact: true })).toBeEnabled({ timeout: 30_000 });
    await expect(card).toHaveClass(/is-paused/u);
    expect((await researchView(product, workspace.sessionId, id)).research.status).toBe("paused");

    provider.release();
    await panel.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(progress).toContainText("Research completed", { timeout: 30_000 });
    const resumed = candidateOf(await researchView(product, workspace.sessionId, id));
    expect(resumed).toMatchObject({ id: first?.id, stages: { design: savedDesign }, status: "done", score: 6 });
    const research = await product.api(researchList(workspace.sessionId)) as { items: IdeaResearchSummary[] };
    expect(research.items.map(item => item.research.id)).toEqual([id]);
    expect(provider.receipts).toHaveLength(1);
    await waitForResearchWake(product, workspace.sessionId, id);
  } finally { await provider.close(); }
});

const seed = "Initial measurement: 17 units at the reference mark.";
const winningText = "Reference mark: 17 units. Three equal readings support this measurement.";
const lowerText = "Read the instrument without repeating the reference measurement.";
const rubric = "Award up to 10 for reporting the traceable reading and its repeats.";

async function configureEvolve(product: Product, sessionId: string, objective: string, rewrite: EvolveSearch["rewrite"]) {
  const judgeToken = `calibration-judge-${randomUUID()}`;
  const proposal: Record<string, unknown> = {
    mode: "llm_judge", algorithm: "puct", statement: objective, howScored: "Explicit reporting of the reference reading",
    startingPointText: seed, rubric, expansions: 4, workers: 1,
    split: { gateShards: 8, rolloutShards: 4, seed: 13, shardRows: 1, testShards: 0 },
  };
  const provider = await configureProvider(product, sessionId, objective, { evolve: {
    judgeToken, proposal, rewrite,
    score: prompt => prompt.includes(winningText) ? "9" : prompt.includes(seed) ? "6" : prompt.includes(lowerText) ? "4" : "2",
  } });
  try {
    const judge = await product.api("/api/models", { name: `Independent judge ${objective}`, model: "owned-judge",
      apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: judgeToken, baseUrl: provider.baseUrl }, "POST", 201);
    proposal.judgeModelId = judge.id;
    await product.api(`/api/sessions/${sessionId}`, { approvalMode: "always_allow" }, "PATCH", 200);
    return provider;
  } catch (error) {
    await provider.close();
    throw error;
  }
}

async function openEvolve(page: Page, product: Product, sessionId: string, objective: string) {
  expect(await product.api("/api/evolve/status")).toMatchObject({ state: "ready" });
  const turn = await product.api(`/api/sessions/${sessionId}/runs`, { content: `Evaluate: ${objective}` }, "POST", 201) as SessionRun;
  const list = () => product.api(`/api/evolve/runs?sessionId=${sessionId}`) as Promise<EvolveRun[]>;
  await expect.poll(async () => (await list()).length, { timeout: 30_000 }).toBe(1);
  const id = (await list())[0]!.id;
  await expect.poll(async () => (await product.api(`/api/sessions/${sessionId}/runs/${turn.id}`) as SessionRun).status, { timeout: 30_000 }).toBe("completed");
  await page.reload();
  await page.locator(".side-session-name").filter({ hasText: objective }).click();
  await page.locator(".evolve-run-open").click();
  const detail = page.locator(".evolve-detail");
  await expect(detail).toBeVisible();
  return { detail, rows: detail.locator(".evolve-node-row"), read: async () => (await list()).find(run => run.id === id) };
}

const candidateReply = (text: string) => `The candidate calibration summary.\n\n\`\`\`\n${text}\n\`\`\`\n`;

test("Desktop keeps the measured Evolve winner and its source selected when leaving full screen", { tag }, async ({ page, product, workspace }) => {
  const objective = "Compare two versions of the reference summary";
  const provider = await configureEvolve(product, workspace.sessionId, objective, () => candidateReply(winningText));
  try {
    const { detail, rows, read } = await openEvolve(page, product, workspace.sessionId, objective);
    await expect.poll(async () => (await read())?.status, { timeout: 45_000 }).toBe("succeeded");
    expect(provider.receipts).toHaveLength(1);
    const best = rows.filter({ has: page.locator(".evolve-node-best") });
    await expect(best).toHaveCount(1);
    await expect(best).not.toHaveText(/Not evaluated/u);
    await detail.locator(".evolve-task-fullscreen").click();
    await expect(detail).toHaveClass(/is-fullscreen/u);
    await best.click();
    const drawer = detail.locator(".evolve-drawer");
    await expect(drawer).toContainText(winningText);
    await expect(best).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(detail).not.toHaveClass(/is-fullscreen/u);
    await expect(best).toHaveAttribute("aria-pressed", "true");
    await expect(drawer).toContainText(winningText);
  } finally { await provider.close(); }
});

test("Desktop keeps a measured lower Evolve candidate separate from the next candidate stopped before evaluation", { tag }, async ({ page, product, workspace }) => {
  const objective = "Stop the next calibration candidate during generation";
  const gate = Promise.withResolvers<string>();
  let mutations = 0;
  const provider = await configureEvolve(product, workspace.sessionId, objective,
    () => ++mutations === 1 ? candidateReply(lowerText) : gate.promise);
  try {
    const { detail, rows, read } = await openEvolve(page, product, workspace.sessionId, objective);
    await expect.poll(() => mutations, { timeout: 35_000 }).toBe(2);
    await detail.locator(".evolve-task-stop").click();
    await expect.poll(async () => (await read())?.status, { timeout: 40_000 }).toBe("stopped");
    const measured = rows.nth(1);
    await expect(measured).toHaveClass(/is-significant/u);
    await expect(measured.locator(".evolve-node-score")).toHaveText(/^0\.4/u);
    const cancelled = rows.filter({ hasText: "Not evaluated" }).filter({ hasText: "Node #2" });
    await expect(cancelled).toHaveCount(1);
    await cancelled.click();
    const drawer = detail.locator(".evolve-drawer");
    await expect(drawer.locator(".evolve-drawer-error")).toHaveClass(/is-not-evaluated/u);
    await expect(drawer).not.toContainText(lowerText);
    await drawer.locator(".evolve-drawer-close").click();
    await expect(drawer).toHaveCount(0);
    await measured.click();
    await expect(drawer).toContainText(lowerText);
    await expect(drawer.locator(".evolve-drawer-error")).toHaveCount(0);
    expect(provider.receipts).toHaveLength(1);
  } finally {
    gate.resolve("");
    await provider.close();
  }
});
