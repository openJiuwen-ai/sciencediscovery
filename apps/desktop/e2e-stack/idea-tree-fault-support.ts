// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * Shared helpers for the Idea Tree fault journeys. Only the model provider is
 * simulated. The gate, the research control API, the card/panel DOM and the
 * evidence files are the real product surfaces used by the other Idea Tree
 * stack journeys.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import type { IdeaResearchView, IdeaTreeSettingsDetails, SessionRun } from "@sciencediscovery/schema";

import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import { restartRealApi } from "../../../test/helpers/desktop-real-stack.ts";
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
import {
  ideaResearchFaultModel,
  type IdeaResearchFaultModel,
  type ResearchRole,
} from "../../../test/helpers/idea-research-fault-model.ts";
import { api, openProjectSession, requireRealEnv, requireRealStack, sendUserMessage } from "./benchmark-support.ts";
import { DESKTOP_UI_TIMEOUT, desktopSendButton, desktopUi, skipReal } from "../e2e-real/support.js";

export const SETTINGS_PATH = "/api/settings/idea-tree";
export const CREATE_BUDGET_MS = 600_000;
export const TERMINAL_BUDGET_MS = 180_000;
export const QUICK_SETTINGS = {
  explorationIntensity: "quick",
  maxDepth: 2,
  maxNodes: 20,
} as const;

const TERMINAL_STATUSES = ["interrupted", "completed", "ended", "paused", "budget_exhausted"] as const;

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function record(info: TestInfo, relative: string, data: unknown, attachmentName: string): Promise<string> {
  const path = info.outputPath("evidence", relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  await info.attach(attachmentName, { path, contentType: "application/json" });
  return path;
}

export async function screenshot(info: TestInfo, page: Page, name: string, attachmentName: string): Promise<string> {
  const path = info.outputPath("evidence", "screenshots", name);
  mkdirSync(dirname(path), { recursive: true });
  await page.screenshot({ path });
  await info.attach(attachmentName, { path, contentType: "image/png" });
  return path;
}

export interface StackProbe {
  path: string;
  at: string;
  httpStatus: number;
  body: string;
  parsed: unknown;
}

export async function probeStack(page: Page, path: string): Promise<StackProbe> {
  const response = await page.request.get(`${apiBaseUrl().replace(/\/+$/u, "")}${path}`, {
    headers: { ...authorizationHeader(), connection: "close" },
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

/** Gate the shared stack for the fault journeys, recording the same evidence shape as the other R suites. */
export async function requireFaultStack(page: Page, info: TestInfo): Promise<void> {
  const headers = authorizationHeader();
  if (!process.env.E2E_API_TOKEN?.trim()) {
    await record(info, "environment/execution-environment.json", {
      at: new Date().toISOString(),
      apiBaseUrl: apiBaseUrl(),
      env: {
        E2E_API_TOKEN: "missing",
        E2E_BASE_URL: process.env.E2E_BASE_URL ?? null,
        E2E_STACK_PID_FILE: process.env.E2E_STACK_PID_FILE?.trim() ? "present" : "missing",
        E2E_STARTUP_COMMAND: process.env.E2E_STARTUP_COMMAND?.trim() ? "present" : "missing",
      },
      blocked: "requires E2E_API_TOKEN",
    }, "execution-environment-token-missing");
    skipReal(info, "BLOCKED", "requires E2E_API_TOKEN");
  }
  requireRealEnv(info, "E2E_API_TOKEN");

  const health = await probeStack(page, "/health");
  const healthDetail = health.parsed !== null && typeof health.parsed === "object"
    ? health.parsed as Record<string, any>
    : undefined;
  let sessionsProbe: StackProbe | undefined;
  if (health.httpStatus === 200 && (healthDetail?.liveness !== undefined || healthDetail?.runner === undefined)) {
    sessionsProbe = await probeStack(page, "/api/sessions");
  }
  const connectionProbe = await probeStack(page, "/api/hyperbot/connection");
  const skillsProbe = await probeStack(page, "/api/jiuwenswarm/skills");

  const rejected = [health, connectionProbe, skillsProbe, sessionsProbe]
    .filter((entry): entry is NonNullable<typeof entry> =>
      entry !== undefined && (entry.httpStatus === 401 || entry.httpStatus === 403));
  if (rejected.length > 0) {
    const issue = `E2E_API_TOKEN was rejected: ${rejected.map((entry) => `${entry.path} -> HTTP ${entry.httpStatus}`).join(", ")}`;
    await record(info, "environment/execution-environment.json", {
      at: new Date().toISOString(),
      apiBaseUrl: apiBaseUrl(),
      issues: [issue],
      probes: {
        health,
        connection: connectionProbe,
        skills: skillsProbe,
        ...(sessionsProbe ? { sessions: sessionsProbe } : {}),
      },
    }, "execution-environment-auth-failed");
    throw new Error(issue);
  }

  const connectionDetail = connectionProbe.parsed !== null && typeof connectionProbe.parsed === "object"
    ? connectionProbe.parsed as Record<string, any>
    : undefined;
  const skillsDetail = skillsProbe.parsed !== null && typeof skillsProbe.parsed === "object"
    ? skillsProbe.parsed as Record<string, any>
    : undefined;
  const issues: string[] = [];
  if (health.httpStatus !== 200) {
    issues.push(`/health returned HTTP ${health.httpStatus}`);
  } else if (!healthDetail) {
    issues.push("/health did not return a JSON object");
  } else {
    if (healthDetail.service !== "sciencediscovery-api") {
      issues.push(`/health service=${String(healthDetail.service)} (expected sciencediscovery-api)`);
    }
    if (healthDetail.status !== "ok") {
      issues.push(`/health status=${String(healthDetail.status)} (expected ok)`);
    }
    if (healthDetail.agentExecutor !== "hyperbot") {
      issues.push(`/health agentExecutor=${String(healthDetail.agentExecutor)} (expected hyperbot)`);
    }
    if (healthDetail.hyperbotConfigured !== true) {
      issues.push(`/health hyperbotConfigured=${String(healthDetail.hyperbotConfigured)} (expected true)`);
    }
    const runner = healthDetail.runner !== null && typeof healthDetail.runner === "object"
      ? healthDetail.runner as Record<string, any>
      : undefined;
    if (!runner || runner.status === "unavailable") {
      issues.push("runner status=unavailable");
    } else {
      if (runner.platform !== "linux") {
        issues.push(`runner.platform=${String(runner.platform)} (expected linux)`);
      }
      if (!runner.execution) {
        issues.push("runner.execution missing");
      } else if (runner.execution.ready === false) {
        issues.push(`runner.execution.ready=false (${String(runner.execution.reason ?? runner.execution.error ?? "not ready")})`);
      }
    }
  }
  if (connectionProbe.httpStatus !== 200) {
    issues.push(`/api/hyperbot/connection returned HTTP ${connectionProbe.httpStatus}`);
  } else if (!connectionDetail) {
    issues.push("/api/hyperbot/connection did not return a JSON object");
  } else {
    if (connectionDetail.configured !== true) {
      issues.push(`hyperbot connection configured=${String(connectionDetail.configured)} (expected true)`);
    }
    if (connectionDetail.enabled !== true) {
      issues.push(`hyperbot connection enabled=${String(connectionDetail.enabled)} (expected true)`);
    }
    if (!connectionDetail.botId) issues.push("hyperbot connection botId missing");
    if (!connectionDetail.toolCatalog?.id) issues.push("hyperbot connection toolCatalog.id missing");
    if (!connectionDetail.toolCatalog?.version) issues.push("hyperbot connection toolCatalog.version missing");
  }
  if (skillsProbe.httpStatus !== 200) {
    issues.push(`/api/jiuwenswarm/skills returned HTTP ${skillsProbe.httpStatus}`);
  } else if (!skillsDetail) {
    issues.push("/api/jiuwenswarm/skills did not return a JSON object");
  } else {
    if (skillsDetail.backend !== "hyperbot") {
      issues.push(`skills backend=${String(skillsDetail.backend)} (expected hyperbot)`);
    }
    if (!Array.isArray(skillsDetail.skills)) {
      issues.push("skills payload is not an array");
    }
  }

  const skillIds: string[] = Array.isArray(skillsDetail?.skills)
    ? skillsDetail.skills.slice(0, 100).map((skill: any) =>
      typeof skill === "string" ? skill : String(skill?.id ?? skill?.name ?? "?"))
    : [];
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
    probes: {
      health,
      connection: connectionProbe,
      skills: skillsProbe,
      ...(sessionsProbe ? { sessions: sessionsProbe } : {}),
    },
    health: healthDetail ?? null,
    issues,
    skillIds,
    ideaTreeTeamSkillPresent: skillIds.some((id) => /idea-tree-team/iu.test(id)),
    hyperbotBuild: process.env.E2E_HYPERBOT_BUILD ?? null,
    sourceHead: process.env.E2E_SOURCE_HEAD ?? null,
    headers: headers.authorization ? "present" : "missing",
  };
  await record(info, "environment/execution-environment.json", environment, "execution-environment");
  if (issues.length > 0) {
    const reason = `R stack prerequisites are not met: ${issues.join("; ")}`;
    await record(info, "environment/execution-environment.json", { ...environment, blocked: reason }, "execution-environment-blocked");
    skipReal(info, "BLOCKED", reason);
  }
  await requireRealStack(info);

  if (!process.env.E2E_STACK_PID_FILE?.trim() || !process.env.E2E_STARTUP_COMMAND?.trim()) {
    const reason = "restart evidence requires E2E_STACK_PID_FILE and E2E_STARTUP_COMMAND; run through .ci/run-desktop-research.sh with an isolated stack";
    await record(info, "environment/execution-environment.json", {
      ...environment,
      restart: {
        canRestart: false,
        reason,
        pidFile: process.env.E2E_STACK_PID_FILE?.trim() ? "present" : "missing",
        startupCommand: process.env.E2E_STARTUP_COMMAND?.trim() ? "present" : "missing",
      },
    }, "execution-environment-restart-blocked");
    skipReal(info, "BLOCKED", reason);
  }
}

export async function readIdeaSettings(page: Page): Promise<IdeaTreeSettingsDetails> {
  return await api<IdeaTreeSettingsDetails>(page, SETTINGS_PATH, { timeout: 15_000 });
}

export async function useQuickIdeaSettings(page: Page, info: TestInfo): Promise<IdeaTreeSettingsDetails> {
  const before = await readIdeaSettings(page);
  await record(info, "settings-before.json", { at: new Date().toISOString(), settings: before }, "settings-before");
  const updated = await api<IdeaTreeSettingsDetails>(page, SETTINGS_PATH, {
    method: "PUT",
    data: { ...QUICK_SETTINGS },
    timeout: 15_000,
  });
  const readBack = await readIdeaSettings(page);
  expect(updated.explorationIntensity).toBe(QUICK_SETTINGS.explorationIntensity);
  expect(updated.maxDepth).toBe(QUICK_SETTINGS.maxDepth);
  expect(updated.maxNodes).toBe(QUICK_SETTINGS.maxNodes);
  expect(readBack.explorationIntensity).toBe(QUICK_SETTINGS.explorationIntensity);
  expect(readBack.maxDepth).toBe(QUICK_SETTINGS.maxDepth);
  expect(readBack.maxNodes).toBe(QUICK_SETTINGS.maxNodes);
  await record(info, "settings-after.json", {
    at: new Date().toISOString(),
    requested: QUICK_SETTINGS,
    updated,
    readBack,
  }, "settings-after");
  return before;
}

export async function restoreIdeaSettings(page: Page, before: IdeaTreeSettingsDetails): Promise<void> {
  const expected = {
    explorationIntensity: before.explorationIntensity,
    maxDepth: before.maxDepth,
    maxNodes: before.maxNodes,
  };
  const restored = await api<IdeaTreeSettingsDetails>(page, SETTINGS_PATH, {
    method: "PUT",
    data: expected,
    timeout: 15_000,
  });
  const readBack = await readIdeaSettings(page);
  for (const key of ["explorationIntensity", "maxDepth", "maxNodes"] as const) {
    if (restored[key] !== expected[key] || readBack[key] !== expected[key]) {
      throw new Error(`settings restore mismatch: expected ${key}=${String(expected[key])}, PUT=${String(restored[key])}, GET=${String(readBack[key])}`);
    }
  }
}

export interface FaultContext {
  fixture: JourneyFixture;
  stub: IdeaResearchFaultModel;
}

export async function createFaultContext(
  page: Page,
  options: { stamp: number; sessionTitle: string },
): Promise<FaultContext> {
  const stub = await ideaResearchFaultModel();
  try {
    const fixture = await createProjectAndSession(page, {
      approvalMode: "always_allow",
      model: {
        apiToken: stub.apiToken,
        baseUrl: stub.baseUrl,
        model: stub.model,
        name: `Idea Tree FAULT local ${options.stamp}`,
      },
      projectName: `Idea Tree FAULT ${options.stamp}`,
      sessionTitle: options.sessionTitle,
    });
    await openProjectSession(page, fixture);
    return { fixture, stub };
  } catch (error) {
    await stub.stop().catch(() => undefined);
    throw error;
  }
}

/** Seed `/idea-tree <objective>` through the composer parameter dialog, exactly as a user would. */
export async function seedResearchComposer(page: Page, prompt: string, objective: string): Promise<void> {
  await desktopUi("confirm Idea Tree parameters and seed the research draft", async () => {
    const timeout = DESKTOP_UI_TIMEOUT;
    const box = page.locator("#composer-textarea");
    await box.fill(prompt, { timeout });
    await desktopSendButton(page).click({ timeout });
    const parameters = page.getByRole("dialog", { name: /^(Idea Tree parameters|研究思路树参数)$/ });
    await parameters.getByRole("button", { name: /^(Confirm|确定)$/, exact: true }).click({ timeout });
    await expect(parameters).toBeHidden({ timeout });
    await expect(page.locator(".composer-command-text")).toHaveText("/idea-tree", { timeout });
    await expect(box).toHaveValue(objective, { timeout });
  });
}

export async function sessionRuns(page: Page, sessionId: string): Promise<SessionRun[]> {
  return await api<SessionRun[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`, { timeout: 15_000 });
}

export interface LaunchedResearch {
  researchId: string;
  submitted: SessionRun;
}

/** Submit one `/idea-tree` command and wait until its lead run created and finished a new research. */
export async function launchResearch(
  page: Page,
  fixture: JourneyFixture,
  options: {
    objective: string;
    prompt: string;
    existingIds?: string[];
    createBudgetMs?: number;
  },
): Promise<LaunchedResearch> {
  const existing = new Set(options.existingIds ?? []);
  await seedResearchComposer(page, options.prompt, options.objective);
  const submitted = await sendUserMessage(page, fixture.session.id, options.prompt, { seeded: true });
  const createBudget = options.createBudgetMs ?? CREATE_BUDGET_MS;
  const deadline = Date.now() + createBudget;
  let researchId = "";
  let lastStatus = "absent";
  while (Date.now() < deadline) {
    const items = await listIdeaResearches(page.request, fixture.session.id, {
      headers: authorizationHeader(),
      timeout: 10_000,
      maxRetries: 2,
    });
    const created = items.find((item) => !existing.has(item.research.id));
    if (created) {
      researchId = created.research.id;
      break;
    }
    const runs = await sessionRuns(page, fixture.session.id);
    const run = runs.find((entry) => entry.id === submitted.id);
    lastStatus = run?.status ?? "absent";
    if (run && ["failed", "cancelled", "blocked"].includes(run.status)) {
      throw new Error(`submitting run ${run.id} ended as "${run.status}"${run.error ? `: ${run.error}` : ""} before creating a research`);
    }
    await page.waitForTimeout(400);
  }
  if (!researchId) {
    throw new Error(`no new research was created within ${createBudget / 1000}s; lead run status=${lastStatus}`);
  }

  const leadDeadline = Date.now() + TERMINAL_BUDGET_MS;
  let lead: SessionRun | undefined;
  while (Date.now() < leadDeadline) {
    const runs = await sessionRuns(page, fixture.session.id);
    const run = runs.find((entry) => entry.id === submitted.id);
    if (run) {
      if (["failed", "cancelled", "interrupted", "blocked"].includes(run.status)) {
        throw new Error(`submitting run ${run.id} ended as "${run.status}"${run.error ? `: ${run.error}` : ""}`);
      }
      if (run.status === "completed") {
        lead = run;
        break;
      }
    }
    await page.waitForTimeout(500);
  }
  if (!lead) throw new Error(`lead run ${submitted.id} did not complete within ${TERMINAL_BUDGET_MS / 1000}s`);
  return { researchId, submitted: lead };
}

export async function waitForResearch(
  page: Page,
  sessionId: string,
  researchId: string,
  expected: readonly string[],
  options: { timeout?: number; label?: string; ignore?: readonly string[] } = {},
): Promise<IdeaResearchView> {
  const timeout = options.timeout ?? TERMINAL_BUDGET_MS;
  const deadline = Date.now() + timeout;
  let last: IdeaResearchView | undefined;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const current = await getIdeaResearchView(page.request, sessionId, researchId, {
        headers: authorizationHeader(),
        timeout: 10_000,
        maxRetries: 2,
      });
      last = current;
      lastError = "";
      const status = current.research.status;
      if (expected.includes(status)) return current;
      if (options.ignore?.includes(status)) {
        lastError = "";
      } else if (TERMINAL_STATUSES.includes(status as (typeof TERMINAL_STATUSES)[number])) {
        throw new Error(`research ${researchId} settled as "${status}", expected ${expected.join(" | ")}${current.research.reason ? `: ${current.research.reason}` : ""}`);
      }
    } catch (error) {
      if (lastError === "" && last && !expected.includes(last.research.status) && !options.ignore?.includes(last.research.status)) {
        const status = last.research.status;
        if (TERMINAL_STATUSES.includes(status as (typeof TERMINAL_STATUSES)[number])) throw error;
      }
      lastError = describe(error);
    }
    await page.waitForTimeout(350);
  }
  throw new Error(`research ${researchId} did not reach ${expected.join(" | ")} within ${timeout / 1000}s: last=${last?.research.status ?? "unread"}: ${lastError}`);
}

export interface ResearchCommandResult {
  status: number;
  raw: string;
  body: unknown;
  errorText: string;
}

export async function researchCommand(
  page: Page,
  sessionId: string,
  researchId: string,
  operation: "continue" | "pause" | "end",
): Promise<ResearchCommandResult> {
  const url = ideaResearchEndpoint(sessionId, apiBaseUrl());
  const response = await page.request.post(url, {
    headers: {
      ...authorizationHeader(),
      "content-type": "application/json",
      connection: "close",
    },
    data: { operation, researchId },
    timeout: 15_000,
    maxRetries: 0,
  });
  const raw = await response.text();
  let body: unknown = raw;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
  const errorText = body !== null && typeof body === "object" && "error" in body
    ? String((body as { error: unknown }).error)
    : raw;
  return { status: response.status(), raw, body, errorText };
}

export function researchCard(page: Page, status: string): Locator {
  return page.locator(`.idea-run-card.is-${status}`);
}

export async function waitForResearchCard(page: Page, status: string, count = 1): Promise<Locator> {
  const cards = researchCard(page, status);
  await expect.poll(async () => cards.count(), {
    timeout: 60_000,
    intervals: [250, 500, 1000],
    message: `the session should show a ${status} research card`,
  }).toBeGreaterThanOrEqual(count);
  await expect(cards.first()).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
  return cards;
}

/** Open an existing research card; the newest matching card is used by default. */
export async function openResearchPanel(page: Page, status: string, index?: number): Promise<Locator> {
  const cards = await waitForResearchCard(page, status);
  const card = index === undefined ? cards.first() : cards.nth(index);
  await card.locator(".idea-run-open").click({ timeout: DESKTOP_UI_TIMEOUT });
  const panel = page.locator("section.idea-panel");
  await expect(panel).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
  await expect(panel).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
  await expect(panel).toHaveAttribute("aria-label", /^(Idea Tree research|研究思路树)$/u, { timeout: DESKTOP_UI_TIMEOUT });
  return panel;
}

export async function closeResearchPanel(page: Page): Promise<void> {
  const panel = page.locator("section.idea-panel");
  if (await panel.count() === 0) return;
  await panel.locator('button.icon-button[aria-label="关闭设置"]').click({ timeout: DESKTOP_UI_TIMEOUT });
  await expect(panel).toHaveCount(0, { timeout: DESKTOP_UI_TIMEOUT });
}

export async function expectPanelStatus(page: Page, status: string): Promise<Locator> {
  const panel = page.locator("section.idea-panel");
  await expect(panel.locator(`.idea-panel-progress[data-research-status="${status}"]`)).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
  return panel;
}

export async function panelReasonText(page: Page): Promise<string> {
  const reason = page.locator("section.idea-panel .idea-panel-reason");
  await expect(reason).toHaveCount(1, { timeout: DESKTOP_UI_TIMEOUT });
  await expect(reason).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
  return await reason.innerText();
}

export async function clickPanelPause(page: Page): Promise<void> {
  const footer = page.locator("section.idea-panel footer.idea-panel-actions");
  await footer.getByRole("button", { name: /^(暂停|Pause)$/u }).click({ timeout: DESKTOP_UI_TIMEOUT });
}

export async function clickPanelContinue(page: Page): Promise<void> {
  const footer = page.locator("section.idea-panel footer.idea-panel-actions");
  await footer.getByRole("button", { name: /^(继续|Resume)$/u }).click({ timeout: DESKTOP_UI_TIMEOUT });
}

export async function requestPanelEnd(page: Page): Promise<string> {
  const footer = page.locator("section.idea-panel footer.idea-panel-actions");
  await footer.locator("button.secondary-button.is-danger").click({ timeout: DESKTOP_UI_TIMEOUT });
  const confirm = page.locator("section.idea-panel .idea-panel-confirm");
  await expect(confirm).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
  return await confirm.innerText();
}

export async function confirmPanelEnd(page: Page): Promise<void> {
  const footer = page.locator("section.idea-panel footer.idea-panel-actions");
  await footer.locator("button.primary-button.is-danger").click({ timeout: DESKTOP_UI_TIMEOUT });
}

export async function clickCardRetry(page: Page, status = "interrupted"): Promise<void> {
  const cards = await waitForResearchCard(page, status);
  await cards.first().locator(".idea-run-retry-link").click({ timeout: DESKTOP_UI_TIMEOUT });
}

export async function waitForStackHealthy(page: Page, timeout = 120_000): Promise<StackProbe> {
  const deadline = Date.now() + timeout;
  let lastProbe: StackProbe | undefined;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      lastProbe = await probeStack(page, "/health");
      const parsed = lastProbe.parsed as Record<string, any> | null;
      if (lastProbe.httpStatus === 200 && parsed?.status === "ok") return lastProbe;
    } catch (error) {
      lastError = describe(error);
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`the restarted stack did not report health ok: ${lastError}; last=${lastProbe?.body ?? "none"}`);
}

export async function restartFaultStack(page: Page): Promise<{
  restarted: { oldPid: number; newPid: number };
  healthBefore: StackProbe;
  healthAfter: StackProbe;
}> {
  const healthBefore = await probeStack(page, "/health");
  const restarted = await restartRealApi({ timeoutMs: 120_000 });
  const healthAfter = await waitForStackHealthy(page);
  const parsed = healthAfter.parsed as Record<string, any> | null;
  expect(healthAfter.httpStatus).toBe(200);
  expect(parsed?.status).toBe("ok");
  expect(parsed?.agentExecutor).toBe("hyperbot");
  return { restarted, healthBefore, healthAfter };
}

export function stubRoleCounts(stub: IdeaResearchFaultModel): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const role of Object.keys(stub.faults())) counts[role] = stub.requestCount(role as ResearchRole);
  for (const role of [
    "ideate",
    "design",
    "scientificValidity",
    "evidenceReadiness",
    "feasibility",
    "aggregate",
    "propagate",
  ] as const) {
    counts[role] = stub.requestCount(role);
  }
  return counts;
}

export function stubEvidence(stub: IdeaResearchFaultModel): Record<string, unknown> {
  return {
    at: new Date().toISOString(),
    counts: stubRoleCounts(stub),
    leadObjectives: stub.leadObjectives(),
    notificationCount: stub.notificationCount(),
    faults: stub.faults(),
    requests: stub.requests.map((request) => ({
      role: request.role,
      mode: request.mode,
      payload: JSON.stringify(request.payload).slice(0, 2000),
    })),
  };
}

export function viewEvidence(view: IdeaResearchView): Record<string, unknown> {
  const research = view.research;
  return {
    at: new Date().toISOString(),
    research: {
      id: research.id,
      status: research.status,
      phase: research.phase,
      round: research.round,
      batch: research.batch,
      batchCompleted: research.batchCompleted,
      tokens: research.tokens,
      usageKnown: research.usageKnown,
      pendingStop: research.pendingStop ?? null,
      reason: research.reason,
      modelId: research.modelId,
      currentNodeId: research.currentNodeId,
      settings: research.settings,
      activities: (research.activities ?? []).map((activity) => ({
        role: activity.role,
        nodeId: activity.nodeId,
        round: activity.round,
        status: activity.status,
        startedAt: activity.startedAt,
        finishedAt: activity.finishedAt,
        error: activity.error ?? null,
      })),
    },
    graph: {
      treeId: view.graph.treeId,
      revision: view.graph.revision,
      objective: view.graph.objective,
      nodeCount: view.graph.nodes.length,
      nodeIds: view.graph.nodes.map((node) => node.id),
      edges: view.graph.edges,
      nodes: view.graph.nodes.map((node) => {
        const runtime = node as typeof node & { propagatedTo?: string[] | null; cycleComplete?: boolean };
        return {
          id: node.id,
          parentId: node.parentId,
          kind: node.kind,
          depth: node.depth,
          status: node.status,
          score: node.score ?? null,
          insight: node.insight ?? null,
          propagatedTo: runtime.propagatedTo ?? null,
          cycleComplete: runtime.cycleComplete ?? null,
          attemptCount: node.attemptCount,
        };
      }),
    },
  };
}

export function runEvidence(runs: SessionRun[]): Record<string, unknown> {
  return {
    total: runs.length,
    automaticWake: runs.filter((run) => run.automaticWake === true).length,
    runs: runs.map((run) => ({
      id: run.id,
      prompt: run.prompt,
      status: run.status,
      automaticWake: run.automaticWake === true,
      assistantMessageId: run.assistantMessageId ?? null,
      error: run.error ?? null,
    })),
  };
}

export interface CleanupState {
  settingsBefore?: IdeaTreeSettingsDetails;
  settingsRestored: boolean;
  cleanupErrors: string[];
  flowError?: unknown;
  fixture?: JourneyFixture;
  stub?: IdeaResearchFaultModel;
}

/** Finally-block cleanup shared by the fault journeys. */
export async function cleanupFaultRun(
  page: Page,
  info: TestInfo,
  state: CleanupState,
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (state.settingsBefore) {
    try {
      await restoreIdeaSettings(page, state.settingsBefore);
      state.settingsRestored = true;
    } catch (error) {
      state.cleanupErrors.push(`settings restore failed: ${describe(error)}`);
    }
  }
  if (state.stub) {
    try { state.stub.resume(); } catch (error) { state.cleanupErrors.push(`stub resume failed: ${describe(error)}`); }
  }
  if (state.fixture) {
    try {
      await cleanupJourney(page, state.fixture);
    } catch (error) {
      state.cleanupErrors.push(`journey cleanup failed: ${describe(error)}`);
    }
  }
  if (state.stub) {
    try {
      await state.stub.stop();
    } catch (error) {
      state.cleanupErrors.push(`stub stop failed: ${describe(error)}`);
    }
  }
  try {
    await record(info, "cleanup.json", {
      at: new Date().toISOString(),
      settingsRestored: state.settingsRestored,
      settingsExpected: state.settingsBefore
        ? {
          explorationIntensity: state.settingsBefore.explorationIntensity,
          maxDepth: state.settingsBefore.maxDepth,
          maxNodes: state.settingsBefore.maxNodes,
        }
        : null,
      cleanupErrors: state.cleanupErrors,
      flowError: state.flowError === undefined ? null : describe(state.flowError),
      ...extra,
    }, "cleanup");
  } catch (error) {
    state.cleanupErrors.push(`cleanup evidence write failed: ${describe(error)}`);
  }
}
