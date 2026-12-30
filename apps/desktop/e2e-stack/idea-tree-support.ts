// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/** Shared, product-facing helpers for the Idea Tree boundary Specs.
 *
 * Only the model provider is deterministic. The API, Hyperbot executor, Python
 * research engine, persistence and Desktop UI are the real stack.
 */
import { expect, type Page, type TestInfo } from "@playwright/test";
import { apiBaseUrl, authorizationHeader } from "../../../test/e2e-auth.ts";
import { cleanupJourney, createProjectAndSession, waitForRunTerminal, type JourneyFixture } from "../../../test/helpers/journeys.ts";
import { ideaResearchModel } from "../../../test/helpers/idea-research-model.ts";
import { scriptedModel } from "../../../test/helpers/scripted-model.ts";
import { skipReal, desktopSendButton } from "../e2e-real/support.js";
import { openProjectSession, sendUserMessage, test } from "./benchmark-support.ts";

const TERMINAL_RESEARCH = new Set(["completed", "interrupted", "paused", "ended", "budget_exhausted"]);

export interface HyperbotStackEvidence {
  health: Record<string, any>;
  connection: Record<string, any>;
}

export async function readJson<T = any>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(`${apiBaseUrl()}${path}`, { headers: authorizationHeader() });
  if (!response.ok()) throw new Error(`GET ${path} -> ${response.status()}: ${(await response.text()).slice(0, 300)}`);
  return await response.json() as T;
}

export async function requestJson(page: Page, method: string, path: string, data?: unknown) {
  return page.request.fetch(`${apiBaseUrl()}${path}`, {
    method,
    headers: {
      ...authorizationHeader(),
      ...(data === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(data === undefined ? {} : { data }),
  });
}

/** Read the live execution contract and refuse to count a non-Hyperbot stack as R. */
export async function requireHyperbotStack(page: Page, info: TestInfo): Promise<HyperbotStackEvidence> {
  const health = await readJson<Record<string, any>>(page, "/health");
  const connection = await readJson<Record<string, any>>(page, "/api/hyperbot/connection");
  const problems: string[] = [];
  if (health.agentExecutor !== "hyperbot") problems.push(`agentExecutor=${String(health.agentExecutor)}`);
  if (health.hyperbotConfigured !== true) problems.push(`hyperbotConfigured=${String(health.hyperbotConfigured)}`);
  if (health.status !== "ok") problems.push(`health.status=${String(health.status)}`);
  if (connection.enabled !== true) problems.push(`connection.enabled=${String(connection.enabled)}`);
  if (connection.configured !== true) problems.push(`connection.configured=${String(connection.configured)}`);
  if (connection.hasToken !== true) problems.push("connection.hasToken=false");
  if (typeof connection.botId !== "string" || connection.botId.length === 0) problems.push("missing botId");
  if (typeof connection.modelRoute !== "string" || connection.modelRoute.length === 0) problems.push("missing modelRoute");
  if (typeof connection.url !== "string" || connection.url.length === 0) problems.push("missing url");
  if (typeof connection.toolCatalog?.id !== "string" || typeof connection.toolCatalog?.version !== "string") problems.push("missing toolCatalog");
  if (problems.length > 0) {
    skipReal(info, "BLOCKED", `R layer requires a live Hyperbot executor with bot binding and tools: ${problems.join("; ")}`);
  }
  await info.attach("hyperbot-stack.json", {
    contentType: "application/json",
    body: JSON.stringify({ health, connection }, null, 2),
  });
  return { health, connection };
}

export async function ideaTreeSettings(page: Page): Promise<Record<string, any>> {
  return readJson(page, "/api/settings/idea-tree");
}

export async function putIdeaTreeSettings(page: Page, body: unknown): Promise<Record<string, any>> {
  const response = await requestJson(page, "PUT", "/api/settings/idea-tree", body);
  expect(response.ok(), `PUT /api/settings/idea-tree -> ${response.status()}: ${(await response.text()).slice(0, 300)}`).toBe(true);
  return await response.json() as Record<string, any>;
}

export async function restoreIdeaTreeSettings(page: Page, before: Record<string, any>): Promise<void> {
  const response = await requestJson(page, "PUT", "/api/settings/idea-tree", before);
  if (!response.ok()) throw new Error(`restore idea-tree settings failed: ${response.status()} ${(await response.text()).slice(0, 300)}`);
}

/** Open System Settings → Research Idea Tree (zh-CN UI). */
export async function openIdeaTreeSettings(page: Page) {
  await page.locator('[data-guide="settings"]').click();
  const nav = page.locator("#settings-nav-option-idea-tree");
  if (!(await nav.isVisible().catch(() => false))) {
    await page.locator('button[aria-controls="settings-category-intelligence"]').click();
  }
  await nav.click();
  const root = page.locator(".idea-settings-page");
  await expect(root).toBeVisible();
  return root;
}

/** Open the per-session parameters card from the Session settings menu. */
export async function openIdeaOverrideFromSessionMenu(page: Page) {
  await page.locator('button[aria-label="会话设置"]').click();
  const row = page.locator(".session-menu-panel .session-menu-row").filter({ hasText: "研究思路树" });
  await expect(row).toBeVisible();
  await row.click();
  const dialog = page.getByRole("dialog", { name: "研究思路树参数", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("#idea-override-max-depth")).toBeEditable();
  return dialog;
}

/** Type an Idea Tree command in the composer and confirm its parameters card. */
export async function seedIdeaCommandFromComposer(page: Page, command: string, task: string) {
  await page.locator("#composer-textarea").fill(`${command} ${task}`);
  await desktopSendButton(page).click();
  const dialog = page.getByRole("dialog", { name: "研究思路树参数", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.locator(".evolve-create-submit").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".composer-command-text")).toHaveText(command);
  await expect(page.locator("#composer-textarea")).toHaveValue(task);
}

export async function researchList(page: Page, sessionId: string): Promise<any[]> {
  const body = await readJson<{ items?: any[] }>(page, `/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`);
  return body.items ?? [];
}

export async function researchIds(page: Page, sessionId: string): Promise<Set<string>> {
  return new Set((await researchList(page, sessionId)).map(item => item.research.id));
}

export async function researchView(page: Page, sessionId: string, researchId: string): Promise<Record<string, any>> {
  const response = await requestJson(page, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`, {
    operation: "get",
    researchId,
  });
  if (!response.ok()) throw new Error(`research get ${researchId} -> ${response.status()}: ${(await response.text()).slice(0, 300)}`);
  return await response.json() as Record<string, any>;
}

export async function waitForNewResearch(
  page: Page,
  sessionId: string,
  before: Set<string>,
  timeout = 180_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeout;
  let latest: string = "not listed";
  let lastError: string | undefined;
  while (Date.now() < deadline) {
    try {
      const list = await researchList(page, sessionId);
      const found = list.map(item => item.research).find(research => !before.has(research.id));
      if (found) {
        latest = `${found.id} status=${found.status} phase=${found.phase} round=${found.round} tokens=${found.tokens} reason=${found.reason ?? "none"}`;
        if (TERMINAL_RESEARCH.has(found.status)) {
          const view = await researchView(page, sessionId, found.id);
          if (view.research.status !== "completed") {
            throw new Error(`research ${found.id} settled as ${view.research.status}: ${view.research.reason ?? "no reason"}`);
          }
          return view;
        }
      }
      lastError = undefined;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("research ")) throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
    await page.waitForTimeout(1_000);
  }
  throw new Error(`no completed research within ${timeout}ms (latest=${latest}${lastError ? `; lastError=${lastError}` : ""})`);
}

/** Send the command the parameters card already seeded, then wait for the real research. */
export async function launchSeededResearch(page: Page, sessionId: string, task: string, timeout = 180_000) {
  const before = await researchIds(page, sessionId);
  const run = await sendUserMessage(page, sessionId, task, { seeded: true });
  const finished = await waitForRunTerminal(page, sessionId, run.id, timeout);
  expect(finished.status, `run ${run.id} should complete: ${finished.error ?? finished.reason ?? ""}`).toBe("completed");
  const view = await waitForNewResearch(page, sessionId, before, timeout);
  return { before, run: finished, view };
}

export async function startIdeaResearch(page: Page, sessionId: string, task: string, command = "/idea-tree-team", timeout = 180_000) {
  await seedIdeaCommandFromComposer(page, command, task);
  return launchSeededResearch(page, sessionId, task, timeout);
}

/** Create a session fixture and a local deterministic provider; Hyperbot stays real. */
export async function createIdeaJourney(page: Page, options: { open?: boolean; replyOnly?: boolean } = {}) {
  const stub = options.replyOnly ? await scriptedModel([[{ text: "OK" }]]) : await ideaResearchModel();
  if (!options.replyOnly) await (stub as Awaited<ReturnType<typeof ideaResearchModel>>).resume();
  const fixture = await createProjectAndSession(page, {
    approvalMode: "always_allow",
    model: { apiToken: stub.apiToken, baseUrl: stub.baseUrl, model: stub.model, name: `Idea boundary ${Date.now()}` },
    projectName: `idea-boundary-${Date.now()}`,
    sessionTitle: `研究思路树边界 ${Date.now()}`,
  });
  if (options.open !== false) await openProjectSession(page, fixture);
  return { stub, fixture };
}

export async function createSiblingSession(page: Page, fixture: JourneyFixture, title: string): Promise<Record<string, any>> {
  const response = await requestJson(page, "POST", `/api/projects/${encodeURIComponent(fixture.project.id)}/sessions`, {
    title,
    ...(fixture.model ? { modelId: fixture.model.id } : {}),
  });
  if (!response.ok()) throw new Error(`create sibling session -> ${response.status()}: ${(await response.text()).slice(0, 300)}`);
  return await response.json() as Record<string, any>;
}

export async function openCompletedResearchPanel(page: Page, locale = "研究思路树") {
  const card = page.locator(".idea-run-card.is-completed").first();
  await expect(card).toBeVisible({ timeout: 60_000 });
  await card.click();
  const panel = page.locator(`section.idea-panel[aria-label="${locale}"]`).first();
  await expect(panel).toBeVisible();
  return panel;
}

export async function closeResearchPanel(panel: ReturnType<Page["locator"]>) {
  await panel.locator('button[aria-label="关闭设置"]').click();
  await expect(panel).toBeHidden();
}

export async function cleanupIdeaJourney(page: Page, fixture: JourneyFixture, stub: { stop: () => Promise<void> }) {
  await cleanupJourney(page, fixture);
  await stub.stop();
}

export { test, openProjectSession };
