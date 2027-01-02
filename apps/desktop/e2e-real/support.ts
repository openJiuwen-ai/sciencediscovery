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
 * Wiring for the real (L3) desktop journeys.
 *
 * The suite owns every record it creates: a Project, its Session and the model
 * profile all carry a random suffix and are removed in `finally`. The model
 * itself is the operator's real endpoint, passed in through the same
 * `E2E_LLM_*` variables the shared real suite uses, or named by `E2E_MODEL_ID`
 * when the key already lives on the stack; nothing here invents a credential.
 *
 * A missing credential or stack skips with a named reason instead of failing.
 * The L3 gate is allowed to be skipped on a workstation, but a silent pass is
 * not: `info.skip` records why the case did not run.
 */
import { randomUUID } from "node:crypto";

import { expect, request, type Locator, type Page, type TestInfo } from "@playwright/test";
import type { SessionRun } from "@sciencediscovery/schema";

import { sessionTitle } from "../src/app/session-title.js";
import { GUIDE_STORAGE_KEY } from "../src/state/storage.js";

export const TOKEN_STORAGE_KEY = "sciencediscovery-token";

export const API_ORIGIN = (
  process.env.E2E_BASE_URL ?? process.env.E2E_API_URL ?? "http://127.0.0.1:4410"
).replace(/\/+$/, "");

export interface RealModel {
  id: string;
  model: string;
  name: string;
}

export interface RealSession {
  id: string;
  projectId: string;
  title: string;
}

export interface RealProject {
  id: string;
  name: string;
}

export interface RealFixture {
  model?: RealModel;
  /** False when the profile was already on the stack and must not be removed. */
  modelOwned: boolean;
  project: RealProject;
  session: RealSession;
}

export type RealRun = Pick<SessionRun, "id" | "sessionId" | "createdAt" | "prompt" | "status"
  | "automaticWake" | "configurationContinuation" | "configurationResume">;

export type ApprovalMode = "always_allow" | "ask_for_dangerous";

const TERMINAL = /^(cancelled|completed|failed|interrupted)$/;

function token(): string {
  return process.env.E2E_API_TOKEN?.trim() ?? "";
}

/** Skip, with the missing names, before the first external action. */
export function skipReal(info: TestInfo, outcome: "BLOCKED" | "CAPABILITY_NOT_PRESENT", reason: string): never {
  info.annotations.push({ type: outcome, description: reason });
  info.skip(true, reason);
  throw new Error(reason);
}

export function requireEnv(info: TestInfo, ...names: string[]): Record<string, string> {
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length) skipReal(info, "BLOCKED", `requires ${missing.join(", ")}`);
  return Object.fromEntries(names.map((name) => [name, process.env[name] ?? ""]));
}

/** Seed the same localStorage key a person sets by pasting the printed token. */
export async function seedToken(page: Page): Promise<void> {
  await page.addInitScript(
    ([key, value, guideKey]) => {
      localStorage.setItem(key, value);
      // The separate guide opens a draft and can replace the Session under test.
      localStorage.setItem(guideKey, "1");
    },
    [TOKEN_STORAGE_KEY, token(), GUIDE_STORAGE_KEY] as const,
  );
}

/**
 * Skip when the configured stack is absent or incomplete.
 *
 * The authenticated API health reports `status: "ok"` only when the Runner
 * answered too, so one probe covers both services once the token is sent. The
 * public answer is liveness only — `service` and `liveness`, with no `status`
 * and no `runner` — so a body carrying `liveness` means the credential was not
 * accepted as a detail reader, not that the stack is down. That case is told
 * apart on an authenticated route: a 401/403 there is the wrong credential (a
 * failure, not a skip), anything else is a stack this suite may not diagnose.
 */
export async function requireStack(info: TestInfo): Promise<void> {
  const headers = { authorization: `Bearer ${token()}`, connection: "close" };
  let health: Response;
  try {
    health = await fetch(`${API_ORIGIN}/health`, { headers, signal: AbortSignal.timeout(3_000) });
  } catch (error) {
    skipReal(info, "BLOCKED", `ScienceDiscovery stack is unavailable at ${API_ORIGIN}: ${String(error)}`);
    return;
  }
  if (health.status === 401 || health.status === 403) {
    throw new Error(`${API_ORIGIN}/health rejected the configured credential (HTTP ${health.status})`);
  }
  if (!health.ok) skipReal(info, "BLOCKED", `ScienceDiscovery stack health is HTTP ${health.status}`);
  const body = await health.json() as { liveness?: string; runner?: { status?: string }; service?: string; status?: string };
  // No detail was read: either the credential is not the one this stack was
  // started with, or it is missing. Both are a skip, and the reason says which.
  if (body.liveness !== undefined || body.runner === undefined) {
    const context = await request.newContext();
    try {
      const probe = await context.get(`${API_ORIGIN}/api/sessions`, { headers });
      if (probe.status() === 401 || probe.status() === 403) {
        throw new Error(`${API_ORIGIN} rejected the configured credential (HTTP ${probe.status()})`);
      }
    } finally {
      await context.dispose();
    }
    skipReal(info, "BLOCKED", `ScienceDiscovery stack answered liveness only, so ${token() ? "E2E_API_TOKEN" : "no E2E_API_TOKEN"} cannot read the Runner detail this suite needs`);
    return;
  }
  if (body.service !== "sciencediscovery-api" || body.status !== "ok") {
    skipReal(info, "BLOCKED", `ScienceDiscovery stack health is incomplete (service=${body.service ?? "unknown"}, status=${body.status ?? "unknown"})`);
    return;
  }
  if (body.runner.status === "unavailable") {
    skipReal(info, "BLOCKED", "ScienceDiscovery stack health is incomplete (runner=unavailable)");
  }
}

/** One authenticated REST call against the stack, bypassing the browser. */
export async function api<T>(
  page: Page,
  path: string,
  init: { data?: unknown; method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT"; timeout?: number } = {},
): Promise<T> {
  const method = init.method ?? "GET";
  const response = await page.request.fetch(`${API_ORIGIN}${path}`, {
    ...(init.data === undefined ? {} : { data: init.data as Record<string, unknown> }),
    // The service closes idle keep-alive sockets after a few seconds. A test
    // that spends longer than that in the UI would otherwise retry a socket
    // the server has just closed and see ECONNRESET on a healthy API.
    headers: { authorization: `Bearer ${token()}`, connection: "close" },
    method,
    timeout: init.timeout,
  });
  if (!response.ok()) {
    throw new Error(`${method} ${path} -> ${response.status()}: ${await response.text()}`);
  }
  return response.json() as Promise<T>;
}

/**
 * A real model is either an owned profile built from `E2E_LLM_*`, or a profile
 * already on the stack named by `E2E_MODEL_ID`. The second form is for a stack
 * whose key is stored server-side and cannot be exported; the probe and the
 * conversation still reach the real endpoint, they just reuse that profile.
 */
export function requireModelSource(info: TestInfo): void {
  if (process.env.E2E_MODEL_ID?.trim()) return;
  requireEnv(info, "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
}

/** Find the reused profile, or register an owned one for this journey. */
export async function resolveModel(
  page: Page,
  name: string,
): Promise<{ model: RealModel; owned: boolean }> {
  const reuseId = process.env.E2E_MODEL_ID?.trim();
  if (reuseId) {
    const models = await api<RealModel[]>(page, "/api/models");
    const model = models.find((profile) => profile.id === reuseId);
    if (model === undefined) {
      throw new Error(`E2E_MODEL_ID ${reuseId} is not a profile on ${API_ORIGIN}/api/models`);
    }
    return { model, owned: false };
  }

  const baseUrl = process.env.E2E_LLM_BASE_URL?.trim();
  const model = process.env.E2E_LLM_MODEL?.trim();
  const llmToken = process.env.E2E_LLM_TOKEN?.trim();
  if (!baseUrl || !model || !llmToken) {
    throw new Error("requires E2E_MODEL_ID or E2E_LLM_BASE_URL, E2E_LLM_MODEL and E2E_LLM_TOKEN");
  }
  const profile = await api<RealModel>(page, "/api/models", {
    data: {
      apiToken: llmToken,
      apiVariant: process.env.E2E_LLM_VARIANT?.trim() || process.env.E2E_LLM_API_VARIANT?.trim() || "openai",
      baseUrl,
      model,
      name,
    },
    method: "POST",
  });
  return { model: profile, owned: true };
}

/**
 * Create the records one journey owns: a model profile pointed at the real
 * endpoint, a Project, and its Session. The suffix keeps two runs that overlap
 * on the same stack from reading each other's rows.
 */
export async function createFixture(
  page: Page,
  options: { approvalMode?: ApprovalMode } = {},
): Promise<RealFixture> {
  const suffix = randomUUID().slice(0, 8);
  const { model: profile, owned } = await resolveModel(page, `Desktop real ${suffix}`);
  let project: RealProject | undefined;
  try {
    const created = await api<RealProject & { firstSession: RealSession; project?: RealProject }>(
      page,
      "/api/projects",
      { data: { name: `Desktop real ${suffix}` }, method: "POST" },
    );
    project = created.project ?? created;
    const sessionPath = `/api/sessions/${encodeURIComponent(created.firstSession.id)}`;
    const session = await api<RealSession>(page, sessionPath, {
      data: { modelId: profile.id, title: `Desktop real ${suffix}` },
      method: "PATCH",
    });
    // The service refuses a mode switch that shares a request with other
    // fields, because the switch tears down kernels and must be auditable on
    // its own. A fixture sets it as a second, dedicated PATCH.
    if (options.approvalMode !== undefined) {
      await api<RealSession>(page, sessionPath, {
        data: { approvalMode: options.approvalMode },
        method: "PATCH",
      });
    }
    return { model: profile, modelOwned: owned, project, session };
  } catch (error) {
    if (owned) {
      await api(page, `/api/models/${encodeURIComponent(profile.id)}`, { method: "DELETE" }).catch(() => undefined);
    }
    if (project !== undefined) {
      await api(page, `/api/projects/${encodeURIComponent(project.id)}`, {
        data: { confirmationId: project.id },
        method: "DELETE",
      }).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Remove the owned records through a fresh request context, because a failed
 * test may already have torn down the page that created them.
 */
export async function cleanupFixture(fixture: RealFixture | undefined): Promise<void> {
  if (fixture === undefined) return;
  const context = await request.newContext();
  try {
    const headers = { authorization: `Bearer ${token()}`, connection: "close" };
    const remove = (path: string, data?: unknown) => context.fetch(`${API_ORIGIN}${path}`, {
      ...(data === undefined ? {} : { data: data as Record<string, unknown> }),
      headers,
      method: "DELETE",
    });
    await remove(`/api/projects/${encodeURIComponent(fixture.project.id)}`, {
      confirmationId: fixture.project.id,
    }).catch(() => undefined);
    if (fixture.model && fixture.modelOwned) {
      await remove(`/api/models/${encodeURIComponent(fixture.model.id)}`).catch(() => undefined);
    }
  } finally {
    await context.dispose();
  }
}

/**
 * Bring the task column back.
 *
 * Desktop gives the column to the right panel: `taskSidebar = sidebarOpen &&
 * !panelOpen` in `App.tsx` drops the whole Sidebar from the tree while the
 * panel is open, so no `.side-session` row exists to click. That panel flag is
 * a persisted preference (`RIGHT_PANEL_STORAGE_KEY`), so a journey that opens
 * the panel and then reloads comes back with the panel still owning the column.
 * The 显示侧栏 control is the way back, and it folds the panel away as it goes.
 */
export const DESKTOP_UI_TIMEOUT = 20_000;
export const DESKTOP_UI_FAILURE = "DESKTOP_UI_PREREQUISITE:";

export async function desktopUi<T>(step: string, action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    // Put the diagnostic in the message as well as the cause so it survives
    // Playwright's serialized errors and the bounded retry classifier.
    throw new Error(`${DESKTOP_UI_FAILURE} ${step}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function desktopSendButton(page: Page): Locator {
  return page.locator(".composer").getByRole("button", { name: /^(Send|Add to queue|发送|加入队列)$/ });
}

export async function showSidebar(page: Page): Promise<void> {
  // `.side-toggle` is drawn by whichever head is on screen, so seeing it means
  // the shell has repainted and the one-shot count below is not a guess.
  await expect(page.locator(".side-toggle").first()).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
  const expand = page.getByRole("button", { name: /^(显示侧栏|Show sidebar)$/ });
  if (await expand.count()) await expand.first().click({ timeout: DESKTOP_UI_TIMEOUT });
  await expect(page.locator("aside.sidebar")).toBeVisible({ timeout: DESKTOP_UI_TIMEOUT });
}

/**
 * Open the created Session through the app.
 *
 * Boot resumes the most recent Session, but the row is clicked explicitly so
 * the test still targets its own Session when another run wrote in between.
 */
export async function openSession(
  page: Page, fixture: Pick<RealFixture, "project" | "session">, { inbox = false } = {},
): Promise<void> {
  // The Desktop may have changed the title during the previous turn.
  const current = await api<RealSession>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}`, { timeout: DESKTOP_UI_TIMEOUT });
  expect(current.projectId).toBe(fixture.project.id);
  await desktopUi(`open Desktop session ${current.id}`, async () => {
    const timeout = DESKTOP_UI_TIMEOUT;
    await page.goto("/", { timeout, waitUntil: "domcontentloaded" });
    await showSidebar(page);
    let group = page.locator("aside.sidebar .side-flat");
    if (!inbox) {
      const project = page.locator(".side-project-toggle").filter({
        has: page.getByText(fixture.project.name, { exact: true }),
      });
      await expect(project).toBeVisible({ timeout });
      if (await project.getAttribute("aria-expanded", { timeout }) === "false") await project.click({ timeout });
      group = project.locator("xpath=../..");
    }
    const row = group.locator(".side-row.side-sub").filter({
      has: page.locator(".side-session-name").and(page.getByText(sessionTitle(current.title), { exact: true })),
    });
    await row.locator(".side-session").click({ timeout });
    // Empty Sessions have no task header.
    await expect(row).toHaveClass(/\bis-active\b/, { timeout });
    await expect(page.locator("#composer-textarea")).toBeEditable({ timeout });
  });
}

/** Submit one prompt from the composer and return the Run the service created. */
export async function sendMessage(page: Page, sessionId: string, prompt: string, { seeded = false } = {}): Promise<RealRun> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}`;
  const readRuns = () => api<RealRun[]>(page, `${path}/runs`, { timeout: 10_000 });
  const before = new Set((await readRuns()).map((run) => run.id));
  const response = await desktopUi(`send from Desktop composer to ${sessionId}`, async () => {
    const timeout = DESKTOP_UI_TIMEOUT;
    if (!seeded) await page.locator("#composer-textarea").fill(prompt, { timeout });
    const [response] = await Promise.all([
      page.waitForResponse(candidate => candidate.request().method() === "POST"
        && new URL(candidate.url()).pathname === `${path}/messages`, { timeout }),
      desktopSendButton(page).click({ timeout }),
    ]);
    return response;
  });
  // Don't read the SSE body here; its stream can outlive the UI submission.
  expect(response.ok(), `Desktop send returned HTTP ${response.status()}`).toBe(true);

  let created: RealRun | undefined;
  await expect.poll(async () => {
    const submitted = (await readRuns()).filter(run => !before.has(run.id)
      && !run.automaticWake && !run.configurationContinuation && !run.configurationResume);
    created = submitted.length === 1 ? submitted[0] : undefined;
    return submitted.length;
  }, { message: "the composer submission should create one persisted user Run", timeout: 30_000 }).toBe(1);
  return created!;
}

/** Wait on persisted Run state, not on a transient button. */
export async function waitForRun(
  page: Page,
  sessionId: string,
  runId: string,
  timeout = 180_000,
): Promise<RealRun> {
  let current: RealRun | undefined;
  await expect.poll(async () => {
    current = (await api<RealRun[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`))
      .find((run) => run.id === runId);
    return current?.status;
  }, { message: `Run ${runId} should reach a terminal state`, timeout }).toMatch(TERMINAL);
  return current!;
}

/** The tags the catalog uses for the first real tier. */
export const REAL_TAGS = [
  "@real",
  "@desktop-smoke",
  "@os:linux",
  "@arch:amd64",
  "@model:real",
  "@tier:l3",
] as const;
