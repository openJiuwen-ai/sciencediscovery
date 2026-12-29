// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0

/**
 * IDEA-RACE-01/02 (R layer): Idea Tree race conditions. Double submissions
 * start one run and one control; simultaneous pause/end settles one terminal
 * state without deadlock; a late continue response cannot revive an ended
 * research; and delayed list / panel / SSE responses from another Session do
 * not leak into the Session the user switched to. Duplicate terminal SSE
 * frames are de-duplicated and counts stay stable. Only the model provider is
 * simulated; the API, Runner, HyperBot tool loop, Python research engine,
 * persistence and the real Desktop UI are exercised.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { expect, type Page, type TestInfo } from "@playwright/test";
import type { IdeaResearchSummary, IdeaResearchView } from "@sciencediscovery/schema";

import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import {
  getIdeaResearchView,
  ideaResearchEndpoint,
  listIdeaResearches,
} from "../../../test/helpers/idea-research-api.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  type JourneyFixture,
} from "../../../test/helpers/journeys.ts";
import { ideaResearchStub, type IdeaResearchStub } from "../../../application/e2e/idea-tree-race/model-stub.ts";
import { openProjectSession, requireRealStack, test } from "./benchmark-support.ts";
import { DESKTOP_UI_TIMEOUT, desktopSendButton, skipReal } from "../e2e-real/support.js";
import { sessionTitle } from "../src/app/session-title.js";

const TERMINAL = new Set(["completed", "ended", "paused", "budget_exhausted"]);

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function record(info: TestInfo, relative: string, data: unknown, attachmentName: string): Promise<string> {
  const path = info.outputPath("evidence", relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  await info.attach(attachmentName, { path, contentType: "application/json" });
  return path;
}

async function screenshot(info: TestInfo, page: Page, name: string, attachmentName: string): Promise<string> {
  const path = info.outputPath("evidence", "screenshots", name);
  mkdirSync(dirname(path), { recursive: true });
  await page.screenshot({ path });
  await info.attach(attachmentName, { path, contentType: "image/png" });
  return path;
}

async function probe(page: Page, path: string, headers: Record<string, string>): Promise<{
  path: string;
  at: string;
  httpStatus: number;
  body: string;
  parsed: unknown;
}> {
  const response = await page.request.get(`${apiBaseUrl().replace(/\/+$/u, "")}${path}`, {
    headers: { ...headers, connection: "close" },
    timeout: 15_000,
    maxRetries: 0,
  });
  const raw = await response.text();
  let parsed: unknown = null;
  if (raw) {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  }
  return { path, at: new Date().toISOString(), httpStatus: response.status(), body: raw.slice(0, 8000), parsed };
}

async function requireStack(page: Page, info: TestInfo): Promise<Record<string, string>> {
  const headers = authorizationHeader();
  if (!process.env.E2E_API_TOKEN?.trim()) {
    await record(info, "environment/execution-environment.json", {
      at: new Date().toISOString(),
      apiBaseUrl: apiBaseUrl(),
      blocked: "requires E2E_API_TOKEN",
    }, "execution-environment-token-missing");
    skipReal(info, "BLOCKED", "requires E2E_API_TOKEN");
  }
  const health = await probe(page, "/health", headers);
  const connectionProbe = await probe(page, "/api/hyperbot/connection", headers);
  const skillsProbe = await probe(page, "/api/jiuwenswarm/skills", headers);
  const rejected = [health, connectionProbe, skillsProbe].filter(entry => entry.httpStatus === 401 || entry.httpStatus === 403);
  if (rejected.length > 0) {
    const issue = `E2E_API_TOKEN was rejected: ${rejected.map(entry => `${entry.path} -> HTTP ${entry.httpStatus}`).join(", ")}`;
    await record(info, "environment/execution-environment.json", {
      at: new Date().toISOString(), apiBaseUrl: apiBaseUrl(), issues: [issue], probes: { health, connection: connectionProbe, skills: skillsProbe },
    }, "execution-environment-auth-failed");
    throw new Error(issue);
  }
  const healthDetail = health.parsed !== null && typeof health.parsed === "object" ? health.parsed as Record<string, any> : undefined;
  const connectionDetail = connectionProbe.parsed !== null && typeof connectionProbe.parsed === "object" ? connectionProbe.parsed as Record<string, any> : undefined;
  const skillsDetail = skillsProbe.parsed !== null && typeof skillsProbe.parsed === "object" ? skillsProbe.parsed as Record<string, any> : undefined;
  const issues: string[] = [];
  if (health.httpStatus !== 200) issues.push(`/health returned HTTP ${health.httpStatus}`);
  else if (!healthDetail) issues.push("/health did not return a JSON object");
  else {
    if (healthDetail.service !== "sciencediscovery-api") issues.push(`/health service=${String(healthDetail.service)} (expected sciencediscovery-api)`);
    if (healthDetail.status !== "ok") issues.push(`/health status=${String(healthDetail.status)} (expected ok)`);
    if (healthDetail.agentExecutor !== "hyperbot") issues.push(`/health agentExecutor=${String(healthDetail.agentExecutor)} (expected hyperbot)`);
    if (healthDetail.hyperbotConfigured !== true) issues.push(`/health hyperbotConfigured=${String(healthDetail.hyperbotConfigured)} (expected true)`);
    const runner = healthDetail.runner !== null && typeof healthDetail.runner === "object" ? healthDetail.runner as Record<string, any> : undefined;
    if (!runner || runner.status === "unavailable") issues.push("runner status=unavailable");
    else {
      if (runner.platform !== "linux") issues.push(`runner.platform=${String(runner.platform)} (expected linux)`);
      if (!runner.execution) issues.push("runner.execution missing");
      else if (runner.execution.ready === false) issues.push(`runner.execution.ready=false (${String(runner.execution.reason ?? runner.execution.error ?? "not ready")})`);
    }
  }
  if (connectionProbe.httpStatus !== 200) issues.push(`/api/hyperbot/connection returned HTTP ${connectionProbe.httpStatus}`);
  else if (!connectionDetail) issues.push("/api/hyperbot/connection did not return a JSON object");
  else {
    if (connectionDetail.configured !== true) issues.push(`hyperbot connection configured=${String(connectionDetail.configured)} (expected true)`);
    if (connectionDetail.enabled !== true) issues.push(`hyperbot connection enabled=${String(connectionDetail.enabled)} (expected true)`);
    if (!connectionDetail.botId) issues.push("hyperbot connection botId missing");
    if (!connectionDetail.toolCatalog?.id) issues.push("hyperbot connection toolCatalog.id missing");
    if (!connectionDetail.toolCatalog?.version) issues.push("hyperbot connection toolCatalog.version missing");
  }
  if (skillsProbe.httpStatus !== 200) issues.push(`/api/jiuwenswarm/skills returned HTTP ${skillsProbe.httpStatus}`);
  else if (!skillsDetail) issues.push("/api/jiuwenswarm/skills did not return a JSON object");
  else {
    if (skillsDetail.backend !== "hyperbot") issues.push(`skills backend=${String(skillsDetail.backend)} (expected hyperbot)`);
    if (!Array.isArray(skillsDetail.skills)) issues.push("skills payload is not an array");
  }
  const environment = {
    at: new Date().toISOString(),
    apiBaseUrl: apiBaseUrl(),
    node: process.version,
    platform: process.platform,
    env: {
      E2E_API_TOKEN: "present",
      E2E_STACK_PID_FILE: process.env.E2E_STACK_PID_FILE?.trim() ? "present" : "missing",
      E2E_STARTUP_COMMAND: process.env.E2E_STARTUP_COMMAND?.trim() ? "present" : "missing",
      E2E_HYPERBOT_BUILD: process.env.E2E_HYPERBOT_BUILD ?? null,
      E2E_SOURCE_HEAD: process.env.E2E_SOURCE_HEAD ?? null,
    },
    probes: { health, connection: connectionProbe, skills: skillsProbe },
    issues,
  };
  await record(info, "environment/execution-environment.json", environment, "execution-environment");
  if (issues.length > 0) {
    const reason = `R stack prerequisites are not met: ${issues.join("; ")}`;
    await record(info, "environment/execution-environment.json", { ...environment, blocked: reason }, "execution-environment-blocked");
    skipReal(info, "BLOCKED", reason);
  }
  await requireRealStack(info);
  return headers;
}

interface ApiResult {
  status: number;
  raw: string;
  json: any;
  contentType: string;
}

async function apiCall(
  page: Page,
  method: "GET" | "POST" | "DELETE",
  path: string,
  headers: Record<string, string>,
  data?: unknown,
): Promise<ApiResult> {
  const url = `${apiBaseUrl().replace(/\/+$/u, "")}${path}`;
  const options: any = {
    headers: { ...headers, ...(data !== undefined ? { "content-type": "application/json" } : {}), connection: "close" },
    timeout: 120_000,
    maxRetries: 0,
  };
  if (data !== undefined) options.data = data;
  const response = method === "GET" ? await page.request.get(url, options)
    : method === "DELETE" ? await page.request.delete(url, options)
      : await page.request.post(url, options);
  const raw = await response.text();
  let json: any = null;
  try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
  return { status: response.status(), raw, json, contentType: response.headers()["content-type"] ?? "" };
}

async function control(
  page: Page, sessionId: string, payload: Record<string, unknown>, headers: Record<string, string>,
): Promise<ApiResult> {
  return apiCall(page, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`, headers, payload);
}

async function createResearch(
  page: Page, sessionId: string, objective: string, headers: Record<string, string>,
): Promise<ApiResult> {
  return control(page, sessionId, { operation: "create", objective }, headers);
}

async function createPausedResearch(
  page: Page, fixture: JourneyFixture, stub: IdeaResearchStub, headers: Record<string, string>,
  objective: string, label: string,
): Promise<{ id: string; view: IdeaResearchView }> {
  const beforeDesign = stub.requests.filter(request => request.kind === "design").length;
  const created = await createResearch(page, fixture.session.id, objective, headers);
  expect(created.status, `create ${label}: ${created.raw.slice(0, 400)}`).toBe(200);
  const id = String(created.json?.research?.id ?? "");
  expect(id, `create ${label} returned a research id`).toMatch(/^research-/u);
  await expect.poll(
    () => stub.requests.filter(request => request.kind === "design").length,
    { message: `${label} should reach the design stage`, timeout: 60_000 },
  ).toBeGreaterThan(beforeDesign);
  const paused = await control(page, fixture.session.id, { operation: "pause", researchId: id }, headers);
  expect(paused.status, `pause ${label}: ${paused.raw.slice(0, 400)}`).toBe(200);
  stub.releaseDesignOne();
  let view: IdeaResearchView | undefined;
  await expect.poll(async () => {
    view = await getIdeaResearchView(page.request, fixture.session.id, id);
    return view?.research?.status;
  }, { message: `${label} should settle in paused`, timeout: 90_000 }).toBe("paused");
  expect(view?.research?.id).toBe(id);
  return { id, view: view! };
}

async function stopResearch(page: Page, sessionId: string, researchId: string, headers: Record<string, string>): Promise<void> {
  try {
    await control(page, sessionId, { operation: "end", researchId }, headers);
    await expect.poll(async () => {
      try {
        return (await getIdeaResearchView(page.request, sessionId, researchId)).research?.status;
      } catch {
        return undefined;
      }
    }, { timeout: 60_000 }).toMatch(/^(ended|completed|budget_exhausted)$/u);
  } catch {
    // Best-effort cleanup; the assertions above own the case result.
  }
}

async function viewStatus(page: Page, sessionId: string, researchId: string): Promise<string | undefined> {
  const view = await getIdeaResearchView(page.request, sessionId, researchId);
  return view.research?.status;
}

function summaryCore(view: IdeaResearchView): unknown {
  return {
    id: view.research?.id,
    status: view.research?.status,
    reason: view.research?.reason,
    round: view.research?.round,
    updatedAt: view.research?.updatedAt,
    graphRevision: view.graph?.revision,
    nodeCount: view.graph?.nodes?.length,
  };
}

function cardFor(page: Page, token: string) {
  return page.locator(`.idea-run-card[title*="${token}"]`);
}

async function openResearchPanel(page: Page, token: string) {
  const card = cardFor(page, token);
  await expect(card, `research card ${token}`).toHaveCount(1, { timeout: 90_000 });
  await card.locator(".idea-run-open").click({ timeout: DESKTOP_UI_TIMEOUT });
  const panel = page.locator("section.idea-panel");
  await expect(panel).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
  await expect(panel).toHaveAttribute("aria-label", /^(Idea Tree research|研究思路树)$/u, { timeout: DESKTOP_UI_TIMEOUT });
  return panel;
}

async function openSessionThroughSidebar(page: Page, fixture: JourneyFixture, headers: Record<string, string>): Promise<void> {
  const timeout = DESKTOP_UI_TIMEOUT;
  const current = await apiCall(page, "GET", `/api/sessions/${encodeURIComponent(fixture.session.id)}`, headers);
  const title = current.json?.title ?? fixture.session.title;
  const project = page.locator(".side-project-toggle").filter({ has: page.getByText(fixture.project.name, { exact: true }) });
  await expect(project, `sidebar project ${fixture.project.name}`).toBeVisible({ timeout });
  if (await project.getAttribute("aria-expanded", { timeout }) === "false") await project.click({ timeout });
  const group = project.locator("xpath=../..");
  const row = group.locator(".side-row.side-sub").filter({
    has: page.locator(".side-session-name").and(page.getByText(sessionTitle(title), { exact: true })),
  });
  await row.locator(".side-session").click({ timeout });
  await expect(row).toHaveClass(/\bis-active\b/u, { timeout });
  await expect(page.locator("#composer-textarea")).toBeVisible({ timeout });
}

async function startResearchFromComposer(
  page: Page, fixture: JourneyFixture, objective: string,
): Promise<string> {
  const timeout = DESKTOP_UI_TIMEOUT;
  const composer = page.locator("#composer-textarea");
  await expect(composer).toBeVisible({ timeout });
  await composer.fill(`/idea-tree ${objective}`, { timeout });
  await desktopSendButton(page).click({ timeout });
  const dialog = page.getByRole("dialog", { name: /^(Idea Tree parameters|研究思路树参数)$/u });
  await expect(dialog).toBeVisible({ timeout });
  await dialog.getByRole("button", { name: /^(Confirm|确定)$/u }).click({ timeout });
  await expect(dialog).toBeHidden({ timeout });
  await expect(composer).toHaveValue(objective, { timeout });
  await Promise.all([
    page.waitForResponse((response) => {
      const request = response.request();
      return request.method() === "POST"
        && new URL(response.url()).pathname === `/api/sessions/${encodeURIComponent(fixture.session.id)}/messages`;
    }, { timeout: 30_000 }),
    desktopSendButton(page).click({ timeout }),
  ]);
  await expect.poll(async () => (await listIdeaResearches(page.request, fixture.session.id)).length, {
    message: `the /idea-tree command should create one research for ${fixture.session.title}`,
    timeout: 90_000,
  }).toBe(1);
  const list = await listIdeaResearches(page.request, fixture.session.id);
  const id = list[0]!.research.id;
  expect(id).toMatch(/^research-/u);
  await expect.poll(() => viewStatus(page, fixture.session.id, id), {
    message: `research ${id} should be running`, timeout: 90_000,
  }).toBe("running");
  return id;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function cleanHeaders(headers: Record<string, string>): Record<string, string> {
  const copy = { ...headers };
  delete copy["content-length"];
  delete copy["transfer-encoding"];
  return copy;
}

function parseSseFrames(raw: string): Array<{ json: any; text: string }> {
  return raw.split("\n\n")
    .map(chunk => chunk.trimEnd())
    .filter(chunk => chunk.startsWith("data: "))
    .map((text) => {
      const payload = text.slice(6);
      try { return { json: JSON.parse(payload), text }; } catch { return { json: null, text }; }
    });
}

test.describe("Idea Tree race conditions", () => {
  test.describe.configure({ mode: "serial" });
  test.use({ locale: "en-US" });

  /**
   * E2E-META
   * Purpose: Verify double Confirm/Send starts one Idea Tree research and one user run, double Pause/Continue issue single controls, simultaneous pause+end settles one terminal state without deadlock, and a late Continue response cannot revive an ended research.
   * Steps:
   *   1. Gate the isolated Linux R stack (agentExecutor=hyperbot, configured Bot/tool catalog, skills backend, ready Runner), start the local deterministic model stub and create a Project and Session with a stub-backed model.
   *   2. Send an Idea Tree prompt from the composer and double-submit Confirm/Send; verify exactly one research and one user run, then double Pause and double Continue and verify one control request per action and the same research resumes.
   *   3. Trigger pause and end simultaneously and verify one terminal state without deadlock; deliver a late Continue response after end and verify the research remains terminal with unchanged persisted state and recorded evidence.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog, skills backend and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, HyperBot executor, research engine, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Projects, Sessions, models and Idea Tree research are stopped and removed in finally.
   */
  test("IDEA-RACE-01: double submits start once; pause+end settles once; late continue cannot revive", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page }, testInfo) => {
    test.setTimeout(1_200_000);
    const headers = await requireStack(page, testInfo);
    let stub: IdeaResearchStub | undefined;
    const fixtures: JourneyFixture[] = [];
    const goals: Array<{ sessionId: string; researchId: string }> = [];
    try {
      stub = await ideaResearchStub();
      stub.holdDesign();
      const suffix = Date.now();
      const fixture = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `idea-race01-${suffix}` },
        projectName: `RACE01 Session ${suffix}`, sessionTitle: `RACE01 session ${suffix}`,
      });
      fixtures.push(fixture);

      const objective = "RACE01 first objective: survey low-cost iron catalysts for water treatment.";
      const lateObjective = "RACE01 late-response target: survey iron catalysts after a terminal state.";
      const controlRequests: Array<Record<string, unknown>> = [];
      const controlResponses: Array<Record<string, unknown>> = [];
      const messagePosts: Array<Record<string, unknown>> = [];
      const stateSequence: Array<Record<string, unknown>> = [];

      page.on("request", (request) => {
        if (request.method() !== "POST") return;
        const pathname = new URL(request.url()).pathname;
        let body: any = null;
        try { body = request.postDataJSON(); } catch { body = null; }
        if (pathname === `/api/sessions/${encodeURIComponent(fixture.session.id)}/idea-tree/research`) {
          controlRequests.push({ at: Date.now(), atIso: new Date().toISOString(), pathname, body });
        } else if (pathname === `/api/sessions/${encodeURIComponent(fixture.session.id)}/messages`) {
          messagePosts.push({ at: Date.now(), atIso: new Date().toISOString(), pathname, body });
        }
      });
      page.on("response", (response) => {
        const request = response.request();
        if (request.method() !== "POST") return;
        const pathname = new URL(response.url()).pathname;
        if (pathname !== `/api/sessions/${encodeURIComponent(fixture.session.id)}/idea-tree/research`) return;
        let payload: any = null;
        try { payload = request.postDataJSON(); } catch { payload = null; }
        controlResponses.push({
          at: Date.now(), atIso: new Date().toISOString(), pathname, body: payload,
          status: response.status(), url: response.url(),
        });
      });

      await openProjectSession(page, fixture);

      await test.step("double Confirm and double Send start exactly one research and one user run", async () => {
        const prompt = `/idea-tree ${objective}`;
        const composer = page.locator("#composer-textarea");
        await composer.fill(prompt, { timeout: DESKTOP_UI_TIMEOUT });
        await desktopSendButton(page).click({ timeout: DESKTOP_UI_TIMEOUT });
        const dialog = page.getByRole("dialog", { name: /^(Idea Tree parameters|研究思路树参数)$/u });
        await expect(dialog).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
        const confirm = dialog.getByRole("button", { name: /^(Confirm|确定)$/u });
        await confirm.dblclick({ timeout: DESKTOP_UI_TIMEOUT });
        await expect(dialog).toBeHidden({ timeout: DESKTOP_UI_TIMEOUT });
        await expect(page.locator(".composer-command-text")).toHaveText(/\/idea-tree/u, { timeout: DESKTOP_UI_TIMEOUT });
        await expect(composer).toHaveValue(objective, { timeout: DESKTOP_UI_TIMEOUT });

        const beforeRuns = await apiCall(page, "GET", `/api/sessions/${encodeURIComponent(fixture.session.id)}/runs`, headers);
        expect(beforeRuns.status).toBe(200);
        const beforeIds = new Set((beforeRuns.json as any[]).map(run => run.id));
        await Promise.all([
          page.waitForResponse((response) => {
            const request = response.request();
            return request.method() === "POST"
              && new URL(response.url()).pathname === `/api/sessions/${encodeURIComponent(fixture.session.id)}/messages`;
          }, { timeout: 30_000 }),
          desktopSendButton(page).dblclick({ timeout: DESKTOP_UI_TIMEOUT }),
        ]);
        await expect.poll(async () => (await listIdeaResearches(page.request, fixture.session.id)).length, {
          message: "the seeded Idea Tree command should create one research", timeout: 90_000,
        }).toBe(1);
        await expect.poll(async () => {
          const runs = await apiCall(page, "GET", `/api/sessions/${encodeURIComponent(fixture.session.id)}/runs`, headers);
          return (runs.json as any[]).filter(run => !beforeIds.has(run.id)
            && !run.automaticWake && !run.configurationContinuation && !run.configurationResume).length;
        }, { message: "double send should create one user run", timeout: 60_000 }).toBe(1);
        await expect.poll(
          () => stub!.requests.filter(request => request.kind === "design").length,
          { message: "the created research should reach the design stage", timeout: 90_000 },
        ).toBeGreaterThanOrEqual(1);
        await page.waitForTimeout(1_500);

        const list = await listIdeaResearches(page.request, fixture.session.id);
        expect(list).toHaveLength(1);
        const researchId = list[0]!.research.id;
        goals.push({ sessionId: fixture.session.id, researchId });
        expect(list[0]!.research.status).toBe("running");
        expect(messagePosts, "one double-clicked Send should issue one message request").toHaveLength(1);
        const runs = await apiCall(page, "GET", `/api/sessions/${encodeURIComponent(fixture.session.id)}/runs`, headers);
        const userRuns = (runs.json as any[]).filter(run => !beforeIds.has(run.id)
          && !run.automaticWake && !run.configurationContinuation && !run.configurationResume);
        expect(userRuns).toHaveLength(1);
        stateSequence.push({
          step: "start", at: new Date().toISOString(), researchId, status: "running",
          messagePosts: messagePosts.length, userRunIds: userRuns.map(run => run.id),
          leadCalls: stub!.requests.filter(request => request.kind === "lead").length,
          designCalls: stub!.requests.filter(request => request.kind === "design").length,
        });
        const panel = await openResearchPanel(page, "RACE01 first objective");
        await expect(panel.locator('.idea-panel-progress[data-research-status="running"]')).toBeVisible({ timeout: 90_000 });
        await screenshot(testInfo, page, "race01-01-running.png", "race01-running");
        await record(testInfo, "race01/start.json", {
          objective, researchId, messagePosts, userRuns, researchList: list,
          stateSequence, controlRequests, controlResponses,
        }, "race01-start");
      });

      const firstId = goals[0]!.researchId;

      await test.step("double Pause sends one control and settles paused", async () => {
        const panel = page.locator("section.idea-panel");
        const pause = panel.locator("footer.idea-panel-actions").getByRole("button", { name: /^(Pause|暂停)$/u });
        await expect(pause).toBeVisible({ timeout: 60_000 });
        const beforeControls = controlRequests.filter(item => (item.body as any)?.operation === "pause" && (item.body as any)?.researchId === firstId).length;
        await pause.dblclick({ timeout: DESKTOP_UI_TIMEOUT });
        await expect.poll(() => controlRequests.filter(item => (item.body as any)?.operation === "pause"
          && (item.body as any)?.researchId === firstId).length, {
          message: "double-clicked Pause should issue a control request", timeout: 30_000,
        }).toBeGreaterThan(beforeControls);
        stub!.releaseDesignOne();
        await expect.poll(() => viewStatus(page, fixture.session.id, firstId), {
          message: "pause should settle paused after the held design call is released", timeout: 90_000,
        }).toBe("paused");
        await expect(panel.locator('.idea-panel-progress[data-research-status="paused"]')).toBeVisible({ timeout: 90_000 });
        await page.waitForTimeout(500);
        const pauseRequests = controlRequests.filter(item => (item.body as any)?.operation === "pause"
          && (item.body as any)?.researchId === firstId);
        expect(pauseRequests, "double Pause must issue one command").toHaveLength(beforeControls + 1);
        expect((pauseRequests.at(-1)!.body as any).researchId).toBe(firstId);
        stateSequence.push({ step: "double-pause", at: new Date().toISOString(), researchId: firstId, status: "paused", pauseRequestCount: pauseRequests.length });
        await screenshot(testInfo, page, "race01-02-paused.png", "race01-paused");
        await record(testInfo, "race01/pause.json", {
          researchId: firstId, pauseRequests, pauseResponses: controlResponses.filter(item => (item.body as any)?.operation === "pause"),
          stateSequence,
        }, "race01-pause");
      });

      await test.step("double Continue sends one control and resumes the same research", async () => {
        const panel = page.locator("section.idea-panel");
        const beforeContinue = controlRequests.filter(item => (item.body as any)?.operation === "continue" && (item.body as any)?.researchId === firstId).length;
        const beforeDesign = stub!.requests.filter(request => request.kind === "design").length;
        const resume = panel.locator("footer.idea-panel-actions").getByRole("button", { name: /^(Continue|继续)$/u });
        await expect(resume).toBeVisible({ timeout: 60_000 });
        await resume.dblclick({ timeout: DESKTOP_UI_TIMEOUT });
        await expect.poll(() => viewStatus(page, fixture.session.id, firstId), {
          message: "double-clicked Continue should resume the research", timeout: 90_000,
        }).toBe("running");
        await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
          message: "the continued research should reach the design stage again", timeout: 60_000,
        }).toBeGreaterThan(beforeDesign);
        await page.waitForTimeout(500);
        const continueRequests = controlRequests.filter(item => (item.body as any)?.operation === "continue"
          && (item.body as any)?.researchId === firstId);
        expect(continueRequests, "double Continue must issue one command").toHaveLength(beforeContinue + 1);
        expect((continueRequests.at(-1)!.body as any).researchId).toBe(firstId);
        const list = await listIdeaResearches(page.request, fixture.session.id);
        expect(list).toHaveLength(1);
        expect(list[0]!.research.id).toBe(firstId);
        expect(list[0]!.research.status).toBe("running");
        await expect(panel.locator('.idea-panel-progress[data-research-status="running"]')).toBeVisible({ timeout: 90_000 });
        stateSequence.push({ step: "double-continue", at: new Date().toISOString(), researchId: firstId, status: "running", continueRequestCount: continueRequests.length });
        await screenshot(testInfo, page, "race01-03-resumed.png", "race01-resumed");
        await record(testInfo, "race01/continue.json", {
          researchId: firstId, continueRequests, continueResponses: controlResponses.filter(item => (item.body as any)?.operation === "continue"),
          researchList: list, stateSequence,
        }, "race01-continue");
      });

      await test.step("simultaneous pause and end settles one terminal state without deadlock", async () => {
        const startedAt = Date.now();
        const [pause, end] = await Promise.all([
          control(page, fixture.session.id, { operation: "pause", researchId: firstId }, headers),
          control(page, fixture.session.id, { operation: "end", researchId: firstId }, headers),
        ]);
        const settledAt = Date.now();
        const results = [
          { operation: "pause", status: pause.status, body: pause.json ?? pause.raw.slice(0, 500), at: Date.now() },
          { operation: "end", status: end.status, body: end.json ?? end.raw.slice(0, 500), at: Date.now() },
        ];
        for (const result of results) {
          expect(result.status, `simultaneous ${result.operation} must not be a server error`).toBeLessThan(500);
          expect([200, 400, 409], `simultaneous ${result.operation} status`).toContain(result.status);
          if (result.status === 400) {
            expect(JSON.stringify(result.body), "the loser reports the in-flight control guard").toContain("Another research control request is in progress");
          }
        }
        expect(results.some(result => result.status === 200), "one concurrent control must be accepted").toBe(true);
        stub!.releaseDesignAll();
        let finalView: IdeaResearchView | undefined;
        await expect.poll(async () => {
          const view = await getIdeaResearchView(page.request, fixture.session.id, firstId);
          finalView = view;
          return view.research.status;
        }, { message: "simultaneous pause+end should settle to one terminal state", timeout: 90_000 }).toMatch(/^(paused|ended)$/u);
        expect(finalView!.research.pendingStop, "no pending stop remains after settlement").toBeFalsy();
        const settledStatus = finalView!.research.status;
        const snapshot = summaryCore(finalView!);
        await page.waitForTimeout(3_000);
        expect(await viewStatus(page, fixture.session.id, firstId), "terminal state must not drift after pause+end").toBe(settledStatus);
        expect(summaryCore(await getIdeaResearchView(page.request, fixture.session.id, firstId))).toEqual(snapshot);
        expect((await listIdeaResearches(page.request, fixture.session.id)).map(item => item.research.id)).toEqual([firstId]);
        stateSequence.push({
          step: "simultaneous-pause-end", at: new Date().toISOString(), researchId: firstId, startedAt, settledAt,
          statuses: results.map(result => ({ operation: result.operation, status: result.status })),
          terminalStatus: settledStatus, pendingStop: finalView!.research.pendingStop ?? null,
        });
        await record(testInfo, "race01/simultaneous.json", {
          startedAt, settledAt, elapsedMs: settledAt - startedAt, results, finalStatus: settledStatus,
          snapshot, researchList: await listIdeaResearches(page.request, fixture.session.id), stateSequence,
        }, "race01-simultaneous");
      });

      let secondId = "";
      await test.step("a late continue response cannot revive an ended research", async () => {
        const beforeDesign = stub!.requests.filter(request => request.kind === "design").length;
        const created = await createResearch(page, fixture.session.id, lateObjective, headers);
        expect(created.status, `create late target: ${created.raw.slice(0, 400)}`).toBe(200);
        secondId = String(created.json?.research?.id ?? "");
        expect(secondId).toMatch(/^research-/u);
        goals.push({ sessionId: fixture.session.id, researchId: secondId });
        await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
          message: "late target should reach design", timeout: 60_000,
        }).toBeGreaterThan(beforeDesign);
        const pauseSecond = await control(page, fixture.session.id, { operation: "pause", researchId: secondId }, headers);
        expect(pauseSecond.status, `pause late target: ${pauseSecond.raw.slice(0, 400)}`).toBe(200);
        stub!.releaseDesignOne();
        await expect.poll(() => viewStatus(page, fixture.session.id, secondId), {
          message: "late target should settle paused before the delayed continue", timeout: 90_000,
        }).toBe("paused");
        const firstBefore = summaryCore(await getIdeaResearchView(page.request, fixture.session.id, firstId));

        await openProjectSession(page, fixture);
        const panel = await openResearchPanel(page, "RACE01 late-response target");
        await expect(panel.locator('.idea-panel-progress[data-research-status="paused"]')).toBeVisible({ timeout: 90_000 });
        const beforeContinueDesign = stub!.requests.filter(request => request.kind === "design").length;

        const applied = deferred();
        const release = deferred();
        const fulfilled = deferred();
        let lateRequestAt = 0;
        let lateResponseAt = 0;
        let lateFulfillAt = 0;
        let lateFulfillError: string | undefined;
        let staleResponse: { status: number; body: any; raw: string } | undefined;
        await page.route(`**/api/sessions/${encodeURIComponent(fixture.session.id)}/idea-tree/research`, async (route) => {
          const request = route.request();
          if (request.method() !== "POST") { await route.continue(); return; }
          let payload: any = null;
          try { payload = request.postDataJSON(); } catch { payload = null; }
          if (payload?.operation !== "continue" || payload?.researchId !== secondId) { await route.continue(); return; }
          lateRequestAt = Date.now();
          const response = await route.fetch();
          lateResponseAt = Date.now();
          const raw = await response.text();
          let parsed: any = null;
          try { parsed = JSON.parse(raw); } catch { parsed = null; }
          staleResponse = { status: response.status(), body: parsed, raw };
          applied.resolve();
          await release.promise;
          try {
            await route.fulfill({ status: response.status(), headers: cleanHeaders(response.headers()), body: raw });
            lateFulfillAt = Date.now();
          } catch (error) {
            lateFulfillError = describe(error);
          } finally {
            fulfilled.resolve();
          }
        });

        const resume = panel.locator("footer.idea-panel-actions").getByRole("button", { name: /^(Continue|继续)$/u });
        await expect(resume).toBeVisible({ timeout: 60_000 });
        await resume.click({ timeout: DESKTOP_UI_TIMEOUT });
        await applied.promise;
        expect(staleResponse, "the delayed continue response was captured").toBeTruthy();
        expect(staleResponse!.status, "the server accepted continue before the external end").toBe(200);
        expect(staleResponse!.body?.research?.id, "continue targets the current research id").toBe(secondId);
        expect(staleResponse!.body?.research?.status, "the stale response says running").toBe("running");
        await expect.poll(() => viewStatus(page, fixture.session.id, secondId), {
          message: "server is running while the continue response is withheld", timeout: 30_000,
        }).toBe("running");
        await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
          message: "continued late target reaches design", timeout: 60_000,
        }).toBeGreaterThan(beforeContinueDesign);
        const endResponse = await control(page, fixture.session.id, { operation: "end", researchId: secondId }, headers);
        expect(endResponse.status, `external end: ${endResponse.raw.slice(0, 400)}`).toBe(200);
        stub!.releaseDesignOne();
        await expect.poll(() => viewStatus(page, fixture.session.id, secondId), {
          message: "external end should settle ended", timeout: 90_000,
        }).toBe("ended");
        const listBeforeFulfill = await listIdeaResearches(page.request, fixture.session.id);
        expect(listBeforeFulfill).toHaveLength(2);
        const secondBeforeFulfill = await getIdeaResearchView(page.request, fixture.session.id, secondId);
        const runsBeforeFulfill = await apiCall(page, "GET", `/api/sessions/${encodeURIComponent(fixture.session.id)}/runs`, headers);
        release.resolve();
        await fulfilled.promise;
        await expect(panel.locator('.idea-panel-progress[data-research-status="ended"]')).toBeVisible({ timeout: 90_000 });
        await expect(panel.locator("footer.idea-panel-actions").getByRole("button", { name: /^(Continue|继续)$/u })).toHaveCount(0);
        await page.waitForTimeout(2_500);
        expect(await viewStatus(page, fixture.session.id, secondId), "late continue must not revive the ended research").toBe("ended");
        expect(summaryCore(await getIdeaResearchView(page.request, fixture.session.id, firstId))).toEqual(firstBefore);
        const listAfter = await listIdeaResearches(page.request, fixture.session.id);
        expect(listAfter).toHaveLength(2);
        expect(listAfter.map(item => item.research.id).sort()).toEqual([firstId, secondId].sort());
        const runsAfter = await apiCall(page, "GET", `/api/sessions/${encodeURIComponent(fixture.session.id)}/runs`, headers);
        const userRunsBefore = (runsBeforeFulfill.json as any[]).filter(run => !run.automaticWake
          && !run.configurationContinuation && !run.configurationResume).length;
        const userRunsAfter = (runsAfter.json as any[]).filter(run => !run.automaticWake
          && !run.configurationContinuation && !run.configurationResume).length;
        expect(userRunsAfter, "the late continue does not start a new user run").toBe(userRunsBefore);
        await expect(panel.locator('.idea-panel-progress[data-research-status="ended"]')).toBeVisible({ timeout: 30_000 });
        await screenshot(testInfo, page, "race01-04-late-ended.png", "race01-late-ended");
        const secondAfter = await getIdeaResearchView(page.request, fixture.session.id, secondId);
        stateSequence.push({
          step: "late-continue", at: new Date().toISOString(), researchId: secondId,
          requestAt: lateRequestAt, responseAt: lateResponseAt, fulfillAt: lateFulfillAt,
          staleStatus: staleResponse!.body?.research?.status, serverFinalStatus: secondAfter.research.status,
          uiStatus: "ended", fulfillError: lateFulfillError ?? null,
        });
        await record(testInfo, "race01/late-response.json", {
          firstId, secondId, lateRequestAt, lateResponseAt, lateFulfillAt,
          staleResponseStatus: staleResponse!.status,
          staleResearch: { id: staleResponse!.body?.research?.id, status: staleResponse!.body?.research?.status },
          serverBeforeFulfill: summaryCore(secondBeforeFulfill), serverAfter: summaryCore(secondAfter),
          finalStatus: secondAfter.research.status, uiStatus: "ended",
          fulfillError: lateFulfillError ?? null, listBeforeFulfill, listAfter,
          userRunsBefore, userRunsAfter, stateSequence,
          controlRequests, controlResponses,
        }, "race01-late-response");
      });
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => undefined);
      for (const goal of goals) {
        const fixture = fixtures[0];
        if (fixture) await stopResearch(page, fixture.session.id, goal.researchId, headers).catch(() => undefined);
      }
      for (const fixture of fixtures.reverse()) await cleanupJourney(page, fixture).catch(() => undefined);
      if (stub) await stub.stop().catch(() => undefined);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify delayed Idea Tree list, panel and SSE responses from Session A cannot render in or overwrite Session B after switching, and duplicate terminal SSE frames for B are de-duplicated with stable counts.
   * Steps:
   *   1. Gate the isolated Linux R stack (agentExecutor=hyperbot, configured Bot/tool catalog, skills backend, ready Runner), start the local deterministic model stub and create two Projects/Sessions A and B with stub-backed models.
   *   2. Start one held research in each Session and verify isolated lists and cards; hold A's list response while switching to B and verify only B renders, then hold A's panel get while switching to B and verify B's panel is not overwritten.
   *   3. Hold A's SSE stream across the switch to B and release it; verify no A event renders in B, send duplicate terminal SSE frames for B and verify de-duplication and stable counts, then clean up and record evidence.
   * Environment: R layer: Linux real service stack with Hyperbot executor, Bot binding/tool catalog, skills backend and ready Runner, plus a local deterministic OpenAI-compatible model stub on 127.0.0.1; Desktop Vite entry on 4176.
   * Type: mocked
   * LLM: Local deterministic OpenAI-compatible HTTP stub; no external model or API key.
   * WebSearch: none requested
   * PaperSources: none requested
   * MCP: none requested
   * OtherExternal: Local API, Runner, HyperBot executor, research engine, sandbox and browser only.
   * Credentials: E2E_API_TOKEN for the isolated stack; no external model credentials.
   * CostSideEffects: No billable model calls; temporary Projects, Sessions, models and Idea Tree research are stopped and removed in finally.
   */
  test("IDEA-RACE-02: late list, panel and SSE responses stay in their Session; duplicate terminal frames are de-duplicated", {
    tag: ["@mocked", "@category:e2e", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@sandbox:bubblewrap", "@fixture:research"],
  }, async ({ page }, testInfo) => {
    test.setTimeout(1_200_000);
    const headers = await requireStack(page, testInfo);
    let stub: IdeaResearchStub | undefined;
    const fixtures: JourneyFixture[] = [];
    const researchIds: string[] = [];
    try {
      stub = await ideaResearchStub();
      stub.holdDesign();
      const suffix = Date.now();
      const fixtureA = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `idea-race02-a-${suffix}` },
        projectName: `RACE02 Project A ${suffix}`, sessionTitle: `RACE02 session A ${suffix}`,
      });
      fixtures.push(fixtureA);
      const fixtureB = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `idea-race02-b-${suffix}` },
        projectName: `RACE02 Project B ${suffix}`, sessionTitle: `RACE02 session B ${suffix}`,
      });
      fixtures.push(fixtureB);

      const objectiveA = "Alpha RACE02 objective: survey low-cost iron catalysts.";
      const objectiveB = "Bravo RACE02 objective: survey low-cost iron catalysts.";
      await openProjectSession(page, fixtureA);
      const aId = await startResearchFromComposer(page, fixtureA, objectiveA);
      researchIds.push(aId);
      await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
        message: "A should reach the held design call before B is created", timeout: 90_000,
      }).toBe(1);
      await expect.poll(() => viewStatus(page, fixtureA.session.id, aId), { timeout: 60_000 }).toBe("running");
      await expect(cardFor(page, "Alpha RACE02")).toHaveCount(1, { timeout: 90_000 });

      await openSessionThroughSidebar(page, fixtureB, headers);
      const bId = await startResearchFromComposer(page, fixtureB, objectiveB);
      researchIds.push(bId);
      await expect.poll(() => stub!.requests.filter(request => request.kind === "design").length, {
        message: "B should reach the held design call", timeout: 90_000,
      }).toBe(2);
      await expect.poll(() => viewStatus(page, fixtureB.session.id, bId), { timeout: 60_000 }).toBe("running");
      await expect(cardFor(page, "Bravo RACE02")).toHaveCount(1, { timeout: 90_000 });

      const listA0 = await listIdeaResearches(page.request, fixtureA.session.id);
      const listB0 = await listIdeaResearches(page.request, fixtureB.session.id);
      expect(listA0.map(item => item.research.id)).toEqual([aId]);
      expect(listB0.map(item => item.research.id)).toEqual([bId]);
      const viewA0 = await getIdeaResearchView(page.request, fixtureA.session.id, aId);
      const viewB0 = await getIdeaResearchView(page.request, fixtureB.session.id, bId);
      const researchMapping = {
        at: new Date().toISOString(),
        a: { projectId: fixtureA.project.id, sessionId: fixtureA.session.id, researchId: aId, objective: objectiveA, initial: summaryCore(viewA0) },
        b: { projectId: fixtureB.project.id, sessionId: fixtureB.session.id, researchId: bId, objective: objectiveB, initial: summaryCore(viewB0) },
        designCalls: stub.requests.filter(request => request.kind === "design").length,
      };

      let listRequestAt = 0;
      let listResponseAt = 0;
      let listFulfillAt = 0;
      let listHeld = false;
      let delayListA = true;
      const listGate = deferred();
      const listHeldGate = deferred();
      await page.route(`**/api/sessions/${encodeURIComponent(fixtureA.session.id)}/idea-tree/research`, async (route) => {
        const request = route.request();
        if (request.method() !== "GET" || !delayListA) { await route.continue(); return; }
        listRequestAt = Date.now();
        const response = await route.fetch();
        listResponseAt = Date.now();
        listHeld = true;
        listHeldGate.resolve();
        await listGate.promise;
        await route.fulfill({ status: response.status(), headers: cleanHeaders(response.headers()), body: await response.text() });
        listFulfillAt = Date.now();
        delayListA = false;
      });

      await test.step("a delayed list from Session A does not render after switching to Session B", async () => {
        await openProjectSession(page, fixtureA);
        await listHeldGate.promise;
        expect(listHeld).toBe(true);
        await expect(cardFor(page, "Alpha RACE02")).toHaveCount(0);
        await openSessionThroughSidebar(page, fixtureB, headers);
        await expect(cardFor(page, "Bravo RACE02")).toHaveCount(1, { timeout: 90_000 });
        await expect(cardFor(page, "Alpha RACE02")).toHaveCount(0);
        await expect(page.locator(".idea-run-card")).toHaveCount(1);
        listGate.resolve();
        await expect.poll(() => listFulfillAt, { message: "delayed list fulfilled after switching", timeout: 30_000 }).toBeGreaterThan(0);
        await page.waitForTimeout(700);
        await expect(cardFor(page, "Bravo RACE02")).toHaveCount(1);
        await expect(cardFor(page, "Alpha RACE02")).toHaveCount(0);
        await expect(page.locator(".idea-run-card")).toHaveCount(1);
        await expect(page.locator("section.idea-panel")).toHaveCount(0);
        await record(testInfo, "race02/delayed-list.json", {
          researchMapping, requestAt: listRequestAt, responseAt: listResponseAt, fulfillAt: listFulfillAt,
          uiCards: await page.locator(".idea-run-card").evaluateAll(elements => elements.map(element => element.getAttribute("title"))),
          researchListA: await listIdeaResearches(page.request, fixtureA.session.id),
          researchListB: await listIdeaResearches(page.request, fixtureB.session.id),
        }, "race02-delayed-list");
      });

      await test.step("a delayed panel get from Session A does not overwrite Session B", async () => {
        await openSessionThroughSidebar(page, fixtureA, headers);
        await expect(cardFor(page, "Alpha RACE02")).toHaveCount(1, { timeout: 90_000 });
        let getRequestAt = 0;
        let getResponseAt = 0;
        let getFulfillAt = 0;
        let delayGetA = true;
        const getGate = deferred();
        const getHeldGate = deferred();
        await page.route(`**/api/sessions/${encodeURIComponent(fixtureA.session.id)}/idea-tree/research`, async (route) => {
          const request = route.request();
          if (request.method() !== "POST" || !delayGetA) { await route.continue(); return; }
          let payload: any = null;
          try { payload = request.postDataJSON(); } catch { payload = null; }
          if (payload?.operation !== "get") { await route.continue(); return; }
          getRequestAt = Date.now();
          const response = await route.fetch();
          getResponseAt = Date.now();
          const raw = await response.text();
          getHeldGate.resolve();
          await getGate.promise;
          await route.fulfill({ status: response.status(), headers: cleanHeaders(response.headers()), body: raw });
          getFulfillAt = Date.now();
          delayGetA = false;
        });
        await cardFor(page, "Alpha RACE02").locator(".idea-run-open").click({ timeout: DESKTOP_UI_TIMEOUT });
        await getHeldGate.promise;
        // The panel is open while its first read is still unanswered: either
        // the loading row or (if the SSE snapshot already landed) the panel.
        await expect(page.locator(".idea-panel-loading, section.idea-panel").first()).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
        await openSessionThroughSidebar(page, fixtureB, headers);
        await expect(cardFor(page, "Bravo RACE02")).toHaveCount(1, { timeout: 90_000 });
        getGate.resolve();
        await expect.poll(() => getFulfillAt, { message: "delayed panel get fulfilled after switching", timeout: 30_000 }).toBeGreaterThan(0);
        await page.waitForTimeout(700);
        await expect(cardFor(page, "Bravo RACE02")).toHaveCount(1);
        await expect(cardFor(page, "Alpha RACE02")).toHaveCount(0);
        await expect(page.locator(".idea-run-card")).toHaveCount(1);
        await expect(page.locator("section.idea-panel")).toHaveCount(0);
        await expect(page.locator(".idea-panel-loading")).toHaveCount(0);
        expect(await viewStatus(page, fixtureB.session.id, bId)).toBe("running");
        await record(testInfo, "race02/delayed-get.json", {
          researchMapping, requestAt: getRequestAt, responseAt: getResponseAt, fulfillAt: getFulfillAt,
          cardsAfter: await page.locator(".idea-run-card").evaluateAll(elements => elements.map(element => element.getAttribute("title"))),
          panelVisible: await page.locator("section.idea-panel").count(),
          bStatus: await viewStatus(page, fixtureB.session.id, bId),
        }, "race02-delayed-get");
      });

      await test.step("a late SSE stream from Session A cannot write into Session B", async () => {
        await openSessionThroughSidebar(page, fixtureA, headers);
        await expect(cardFor(page, "Alpha RACE02")).toHaveCount(1, { timeout: 90_000 });
        let sseRequestAt = 0;
        let sseBodyAt = 0;
        let sseFulfillAt = 0;
        let sseFulfillError: string | undefined;
        let sseRaw = "";
        let sseFrames: Array<{ json: any; text: string }> = [];
        const sseRequested = deferred();
        const sseBodyCaptured = deferred();
        const sseRelease = deferred();
        const sseDone = deferred();
        await page.route(`**/api/sessions/${encodeURIComponent(fixtureA.session.id)}/idea-tree/research/*/events*`, async (route) => {
          sseRequestAt = Date.now();
          sseRequested.resolve();
          const response = await route.fetch();
          sseRaw = await response.text();
          sseFrames = parseSseFrames(sseRaw);
          sseBodyAt = Date.now();
          sseBodyCaptured.resolve();
          await sseRelease.promise;
          try {
            await route.fulfill({ status: response.status(), headers: cleanHeaders(response.headers()), body: sseRaw });
            sseFulfillAt = Date.now();
          } catch (error) {
            sseFulfillError = describe(error);
          } finally {
            sseDone.resolve();
          }
        });
        await openResearchPanel(page, "Alpha RACE02");
        await sseRequested.promise;
        expect(await page.locator("section.idea-panel").count()).toBeGreaterThan(0);
        const endA = await control(page, fixtureA.session.id, { operation: "end", researchId: aId }, headers);
        expect(endA.status, `end A: ${endA.raw.slice(0, 400)}`).toBe(200);
        stub!.releaseDesignOne();
        await expect.poll(() => viewStatus(page, fixtureA.session.id, aId), {
          message: "A should settle ended before its SSE body is released", timeout: 90_000,
        }).toBe("ended");
        await sseBodyCaptured.promise;
        const frames = sseFrames.map(frame => ({
          researchStatus: frame.json?.research?.status,
          revision: frame.json?.graph?.revision,
          graphType: frame.json?.graph?.type,
        }));
        await openSessionThroughSidebar(page, fixtureB, headers);
        await expect(cardFor(page, "Bravo RACE02")).toHaveCount(1, { timeout: 90_000 });
        sseRelease.resolve();
        await sseDone.promise;
        await page.waitForTimeout(700);
        await expect(cardFor(page, "Bravo RACE02")).toHaveCount(1);
        await expect(cardFor(page, "Alpha RACE02")).toHaveCount(0);
        await expect(page.locator(".idea-run-card")).toHaveCount(1);
        await expect(page.locator("section.idea-panel")).toHaveCount(0);
        expect(await viewStatus(page, fixtureB.session.id, bId)).toBe("running");
        await expect(page.locator(".idea-run-card")).toHaveAttribute("title", /Bravo RACE02/u);
        await record(testInfo, "race02/late-sse.json", {
          researchMapping,
          sse: {
            requestAt: sseRequestAt, bodyAt: sseBodyAt, fulfillAt: sseFulfillAt,
            fulfillError: sseFulfillError ?? null, frameCount: sseFrames.length, frames,
            rawBody: sseRaw,
          },
          cardsAfter: await page.locator(".idea-run-card").evaluateAll(elements => elements.map(element => element.getAttribute("title"))),
          panelVisible: await page.locator("section.idea-panel").count(),
          bStatus: await viewStatus(page, fixtureB.session.id, bId),
          researchListB: await listIdeaResearches(page.request, fixtureB.session.id),
        }, "race02-late-sse");
      });

      await test.step("duplicate terminal SSE frames for B are de-duplicated and counts stay stable", async () => {
        let sseRequestAt = 0;
        let sseRaw = "";
        let sseRawAt = 0;
        let sseFulfillAt = 0;
        let sseFulfillError: string | undefined;
        let modifiedRaw = "";
        let rawFrames: Array<{ json: any; text: string }> = [];
        let deliveredFrames: Array<{ json: any; text: string }> = [];
        let duplicateTerminalCount = 0;
        const sseRequested = deferred();
        const sseBodyCaptured = deferred();
        const sseDone = deferred();
        await page.route(`**/api/sessions/${encodeURIComponent(fixtureB.session.id)}/idea-tree/research/*/events*`, async (route) => {
          sseRequestAt = Date.now();
          sseRequested.resolve();
          const response = await route.fetch();
          sseRaw = await response.text();
          rawFrames = parseSseFrames(sseRaw);
          sseRawAt = Date.now();
          const terminal = rawFrames.at(-1);
          if (terminal) {
            const terminalRaw = terminal.text;
            const firstRaw = rawFrames[0]!.text;
            // Repeat the terminal frame twice, then replay the first (older,
            // running) frame. A de-duplicating client keeps the ended view.
            duplicateTerminalCount = 2;
            modifiedRaw = `${[...rawFrames.map(frame => frame.text), terminalRaw, terminalRaw, firstRaw].join("\n\n")}\n\n`;
            deliveredFrames = parseSseFrames(modifiedRaw);
          } else {
            modifiedRaw = sseRaw;
            deliveredFrames = rawFrames;
          }
          sseBodyCaptured.resolve();
          try {
            await route.fulfill({ status: response.status(), headers: cleanHeaders(response.headers()), body: modifiedRaw });
            sseFulfillAt = Date.now();
          } catch (error) {
            sseFulfillError = describe(error);
          } finally {
            sseDone.resolve();
          }
        });
        const panel = await openResearchPanel(page, "Bravo RACE02");
        await sseRequested.promise;
        const endB = await control(page, fixtureB.session.id, { operation: "end", researchId: bId }, headers);
        expect(endB.status, `end B: ${endB.raw.slice(0, 400)}`).toBe(200);
        stub!.releaseDesignOne();
        await expect.poll(() => viewStatus(page, fixtureB.session.id, bId), {
          message: "B should settle ended", timeout: 90_000,
        }).toBe("ended");
        await sseBodyCaptured.promise;
        await sseDone.promise;
        await expect(panel.locator('.idea-panel-progress[data-research-status="ended"]')).toBeVisible({ timeout: 90_000 });
        const serverAfter = await getIdeaResearchView(page.request, fixtureB.session.id, bId);
        const serverNodeCount = serverAfter.graph?.nodes?.length ?? 0;
        const uiNodeCount = await panel.locator(".idea-tree-node").count();
        expect(uiNodeCount, "the ended panel keeps the server graph node count").toBe(serverNodeCount);
        expect(await listIdeaResearches(page.request, fixtureB.session.id)).toHaveLength(1);
        await expect(cardFor(page, "Bravo RACE02")).toHaveCount(1);
        await expect(page.locator(".idea-run-card")).toHaveCount(1);
        await expect(page.locator("section.idea-panel")).toHaveCount(1);
        await expect(panel.locator('.idea-panel-progress[data-research-status="ended"]')).toBeVisible({ timeout: 30_000 });
        await page.waitForTimeout(2_500);
        expect(await viewStatus(page, fixtureB.session.id, bId), "duplicate terminal frames do not change the terminal state").toBe("ended");
        expect(await panel.locator(".idea-tree-node").count(), "node count is stable after duplicate terminal frames").toBe(uiNodeCount);
        expect(await listIdeaResearches(page.request, fixtureB.session.id)).toHaveLength(1);
        await expect(page.locator(".idea-run-card")).toHaveCount(1);
        expect((await getIdeaResearchView(page.request, fixtureB.session.id, bId)).research.id).toBe(bId);
        expect((await getIdeaResearchView(page.request, fixtureA.session.id, aId)).research.status).toBe("ended");
        await screenshot(testInfo, page, "race02-01-duplicate-terminal.png", "race02-duplicate-terminal");
        await record(testInfo, "race02/duplicate-terminal.json", {
          researchMapping,
          sse: {
            requestAt: sseRequestAt, rawAt: sseRawAt, fulfillAt: sseFulfillAt, fulfillError: sseFulfillError ?? null,
            rawFrameCount: rawFrames.length, deliveredFrameCount: deliveredFrames.length,
            duplicateTerminalCount,
            rawFrames: rawFrames.map(frame => ({ researchStatus: frame.json?.research?.status, revision: frame.json?.graph?.revision })),
            deliveredFrames: deliveredFrames.map(frame => ({ researchStatus: frame.json?.research?.status, revision: frame.json?.graph?.revision })),
            rawBody: sseRaw, modifiedBody: modifiedRaw,
          },
          counts: {
            serverNodeCount, uiNodeCount, cardCount: await page.locator(".idea-run-card").count(),
            listedResearch: (await listIdeaResearches(page.request, fixtureB.session.id)).length,
            serverStatus: (await getIdeaResearchView(page.request, fixtureB.session.id, bId)).research.status,
          },
          researchListB: await listIdeaResearches(page.request, fixtureB.session.id),
        }, "race02-duplicate-terminal");
      });
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => undefined);
      for (let index = 0; index < researchIds.length; index += 1) {
        const fixture = fixtures[index];
        if (!fixture) continue;
        await stopResearch(page, fixture.session.id, researchIds[index]!, headers).catch(() => undefined);
      }
      for (const fixture of fixtures.reverse()) await cleanupJourney(page, fixture).catch(() => undefined);
      if (stub) await stub.stop().catch(() => undefined);
    }
  });
});
