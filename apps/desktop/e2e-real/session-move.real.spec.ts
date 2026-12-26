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
 * E2E-META
 * Purpose: Move a Session between 会话 (the inbox) and Projects through the real API, store, Runner, scheduled-task and Idea Tree services, with a real model backing the Session turns.
 * Steps:
 *   1. Move an inbox Session carrying an artifact, workspace file, scheduled task and Idea Tree research into a Project; verify the refreshed Artifacts, Workspace, Scheduled tasks and Idea Tree surfaces.
 *   2. Move a Project Session to another Project, delete the old Project, and verify the moved Session, artifact and workspace file survive.
 *   3. Create a shared Artifact across two Sessions, attempt to move its origin Session, and verify the visible 409 refusal leaves everything in place.
 * Environment: Isolated product stack selected by E2E_BASE_URL, plus the desktop Vite entry on 4176.
 * Type: real
 * LLM: Real OpenAI-compatible endpoint; no stub or judge.
 * WebSearch: none requested
 * PaperSources: none
 * MCP: none
 * OtherExternal: Configured model endpoint only.
 * Credentials: E2E_API_TOKEN, E2E_BASE_URL; E2E_MODEL_ID, or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable model calls for the Session turns and the shared-artifact declaration; owned records removed in finally.
 */
import { randomUUID } from "node:crypto";

import { expect, test, type Page } from "@playwright/test";

import {
  API_ORIGIN,
  api,
  cleanupFixture,
  createFixture,
  openSession,
  requireEnv,
  requireModelSource,
  requireStack,
  seedToken,
  showSidebar,
  waitForRun,
  type RealFixture,
  type RealProject,
  type RealRun,
  type RealSession,
} from "./support.js";

const REAL_MOVE_TAGS = ["@real", "@category:e2e", "@os:linux", "@arch:amd64", "@model:real", "@tier:l3"] as const;

function authorization(): Record<string, string> {
  const token = process.env.E2E_API_TOKEN?.trim();
  if (!token) throw new Error("E2E_API_TOKEN is not set");
  return { authorization: `Bearer ${token}`, connection: "close" };
}

const unique = (label: string) => `${label} ${randomUUID().slice(0, 8)}`;

async function createProject(page: Page, name: string): Promise<{ project: RealProject; firstSession: RealSession }> {
  const created = await api<RealProject & { project?: RealProject; firstSession: RealSession }>(page, "/api/projects", {
    data: { name },
    method: "POST",
  });
  return { firstSession: created.firstSession, project: created.project ?? created };
}

async function deleteProject(page: Page, id: string): Promise<void> {
  await api(page, `/api/projects/${encodeURIComponent(id)}`, { data: { confirmationId: id }, method: "DELETE" }).catch(() => undefined);
}

async function deleteSession(page: Page, id: string): Promise<void> {
  const session = await api<RealSession>(page, `/api/sessions/${encodeURIComponent(id)}`).catch(() => undefined);
  if (session) await api(page, `/api/sessions/${encodeURIComponent(id)}`, { data: { confirmationId: id }, method: "DELETE" }).catch(() => undefined);
}

async function uploadFile(page: Page, sessionId: string, name: string, content: string, mimeType = "text/plain"): Promise<string> {
  const response = await page.request.post(`${API_ORIGIN}/api/sessions/${encodeURIComponent(sessionId)}/workspace/upload?conflict=rename`, {
    headers: authorization(),
    multipart: { files: { name, mimeType, buffer: Buffer.from(content) } },
  });
  const text = await response.text();
  expect(response.status(), text).toBe(201);
  return (JSON.parse(text) as { uploaded: Array<{ path: string }> }).uploaded[0]!.path;
}

/** Run one real model turn through the public API and return the terminal Run. */
async function runTurn(page: Page, sessionId: string, prompt: string): Promise<RealRun> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}`;
  const before = new Set((await api<RealRun[]>(page, `${path}/runs`)).map((run) => run.id));
  const response = await page.request.post(`${API_ORIGIN}${path}/messages`, {
    data: { content: prompt },
    headers: authorization(),
    timeout: 180_000,
  });
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  const runs = await api<RealRun[]>(page, `${path}/runs`);
  const created = runs.find((run) => !before.has(run.id)
    && !run.automaticWake && !run.configurationContinuation && !run.configurationResume);
  expect(created, `expected one new user Run after ${JSON.stringify(text.slice(0, 200))}`).toBeTruthy();
  return await waitForRun(page, sessionId, created!.id);
}

async function publishArtifact(page: Page, sessionId: string, runId: string, path: string): Promise<{ artifact: { id: string; name: string }; version: { id: string; version: number } }> {
  const response = await page.request.post(`${API_ORIGIN}/api/sessions/${encodeURIComponent(sessionId)}/workspace/artifacts`, {
    data: { path, runId },
    headers: authorization(),
  });
  const text = await response.text();
  expect(response.status(), text).toBe(201);
  return JSON.parse(text) as { artifact: { id: string; name: string }; version: { id: string; version: number } };
}

async function ensureSidebar(page: Page): Promise<void> {
  if (!await page.locator("aside.sidebar").isVisible()) await showSidebar(page);
}

async function openSessionRow(page: Page, title: string, projectName?: string): Promise<void> {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
  await ensureSidebar(page);
  let group = page.locator("aside.sidebar .side-flat");
  if (projectName !== undefined) {
    const toggle = page.locator(".side-project-toggle").filter({ has: page.getByText(projectName, { exact: true }) });
    await expect(toggle).toBeVisible({ timeout: 20_000 });
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
    group = toggle.locator("xpath=../..");
  }
  const row = group.locator(".side-row.side-sub").filter({ hasText: title }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.locator(".side-session").click();
  await expect(page.locator(".task-head-title")).toHaveText(title, { timeout: 20_000 });
}

async function moveViaMenu(page: Page, title: string, targetName: string, projectName?: string): Promise<{ status: number; body: any }> {
  await ensureSidebar(page);
  let group = page.locator("aside.sidebar .side-flat");
  if (projectName !== undefined) {
    const toggle = page.locator(".side-project-toggle").filter({ has: page.getByText(projectName, { exact: true }) });
    await expect(toggle).toBeVisible({ timeout: 20_000 });
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
    group = toggle.locator("xpath=../..");
  }
  const row = group.locator(".side-row.side-sub").filter({ hasText: title }).first();
  await expect(row).toBeVisible();
  await row.hover();
  await row.getByRole("button", { name: /^(会话菜单|Session menu)$/ }).click();
  await page.getByRole("menuitem", { name: /^(移动到项目|Move to project)$/ }).click();
  const target = page.getByRole("menuitem", { name: targetName, exact: true });
  await expect(target).toBeVisible();
  const responsePromise = page.waitForResponse((response) => response.request().method() === "POST"
    && /\/api\/sessions\/[^/]+\/move$/.test(new URL(response.url()).pathname), { timeout: 60_000 });
  await target.click();
  const response = await responsePromise;
  const text = await response.text();
  let body: unknown;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { body, status: response.status() };
}

async function openPanelTab(page: Page, name: "产物" | "工作区"): Promise<void> {
  const tab = page.locator(".panel-group-tab").filter({ hasText: name });
  if (!await tab.isVisible()) await page.getByRole("button", { name: "工作区面板", exact: true }).click();
  await tab.click();
}

async function startAndPauseIdeaResearch(page: Page, sessionId: string): Promise<string> {
  const created = await page.request.post(`${API_ORIGIN}/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`, {
    data: {
      content: "Compare two candidate catalyst synthesis routes for a short screening exercise.",
      operation: "create",
      settings: { candidatesPerRound: 1, explorationIntensity: "quick", maxRounds: 1, maxTokens: 2000 },
    },
    headers: authorization(),
    timeout: 60_000,
  });
  const createdText = await created.text();
  expect(created.status(), createdText).toBe(200);
  const view = JSON.parse(createdText) as { research: { id: string } };
  await page.request.post(`${API_ORIGIN}/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`, {
    data: { operation: "pause", researchId: view.research.id },
    headers: authorization(),
    timeout: 60_000,
  });
  // Wait until the engine has settled the research so the move's active-research guard allows it.
  await expect.poll(async () => {
    const status = await page.request.post(`${API_ORIGIN}/api/sessions/${encodeURIComponent(sessionId)}/idea-tree/research`, {
      data: { operation: "get", researchId: view.research.id },
      headers: authorization(),
      timeout: 30_000,
    });
    if (!status.ok()) return "";
    const body = await status.json() as { research?: { status?: string } };
    return body.research?.status ?? "";
  }, { timeout: 180_000 }).toMatch(/^(paused|interrupted|ended|completed|budget_exhausted)$/u);
  return view.research.id;
}

test.beforeEach(async ({ page }, info) => {
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  await seedToken(page);
});

test("ST-SESSION-MOVE-REAL-001 an inbox Session moves into a Project with artifact, workspace, scheduled task and Idea Tree refresh", { tag: [...REAL_MOVE_TAGS] }, async ({ page }) => {
  let fixture: RealFixture | undefined;
  let inboxSession: RealSession | undefined;
  try {
    fixture = await createFixture(page);
    expect(fixture.model, "a real model profile is required").toBeTruthy();
    const inbox = await api<RealProject>(page, "/api/inbox", { data: {}, method: "POST" });
    const title = unique("Real inbox move");
    const session = await api<RealSession>(page, `/api/projects/${encodeURIComponent(inbox.id)}/sessions`, {
      data: { modelId: fixture.model!.id, title },
      method: "POST",
    });
    inboxSession = session;
    const run = await runTurn(page, session.id, "Reply with exactly OK and nothing else.");
    expect(run.status).toBe("completed");
    await api<RealSession>(page, `/api/sessions/${encodeURIComponent(session.id)}`, { data: { title }, method: "PATCH" });
    const reportPath = await uploadFile(page, session.id, "real-move-report.md", "# Owned real move report\n\nContent survives the move.\n", "text/markdown");
    const notesPath = await uploadFile(page, session.id, "real-move-notes.txt", "Owned real workspace file");
    const artifact = await publishArtifact(page, session.id, run.id, reportPath);
    const schedule = await api<{ id: string }>(page, `/api/sessions/${encodeURIComponent(session.id)}/schedules`, {
      data: { prompt: "Check the moved real schedule", target: "this_session", timing: { expression: "30 8 * * *", kind: "cron", timezone: "UTC" }, title: "Moved real schedule" },
      method: "POST",
    });
    const researchId = await startAndPauseIdeaResearch(page, session.id);

    await openSessionRow(page, title);
    const moved = await moveViaMenu(page, title, fixture.project.name);
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await expect.poll(async () => (await api<RealSession>(page, `/api/sessions/${encodeURIComponent(session.id)}`)).projectId, { timeout: 30_000 }).toBe(fixture.project.id);

    expect((await api<Array<{ artifact: { id: string } }>>(page, `/api/sessions/${encodeURIComponent(session.id)}/artifact-outputs`))[0]!.artifact.id).toBe(artifact.artifact.id);
    expect((await api<Array<{ path: string }>>(page, `/api/sessions/${encodeURIComponent(session.id)}/files`)).some((file) => file.path === notesPath)).toBe(true);
    const scheduleAfter = await api<{ schedules: Array<{ id: string; projectId: string }> }>(page, `/api/sessions/${encodeURIComponent(session.id)}/schedules`);
    expect(scheduleAfter.schedules.find((task) => task.id === schedule.id)?.projectId).toBe(fixture.project.id);
    const researchList = await api<{ items: Array<{ research: { id: string } }> }>(page, `/api/sessions/${encodeURIComponent(session.id)}/idea-tree/research`);
    expect(researchList.items.some((item) => item.research.id === researchId)).toBe(true);

    await expect(page.locator(".task-head-title")).toHaveText(title);
    await expect(page.locator(".task-head-meta")).toContainText(fixture.project.name, { timeout: 20_000 });
    await openPanelTab(page, "产物");
    await expect(page.locator(".panel-list-row").filter({ hasText: "real-move-report.md" })).toBeVisible({ timeout: 20_000 });
    await page.locator(".panel-list-row").filter({ hasText: "real-move-report.md" }).click();
    await expect(page.locator(".doc-body")).toContainText("Content survives the move.", { timeout: 30_000 });
    await openPanelTab(page, "工作区");
    await expect(page.locator(".panel-list-row").filter({ hasText: "real-move-notes.txt" })).toBeVisible({ timeout: 20_000 });
    await page.locator(".panel-list-row").filter({ hasText: "real-move-notes.txt" }).click();
    await expect(page.locator(".doc-body")).toContainText("Owned real workspace file", { timeout: 30_000 });

    await expect(page.locator(".schedule-task-card").filter({ hasText: "Moved real schedule" })).toBeVisible({ timeout: 20_000 });
    await page.locator(".schedule-task-card").filter({ hasText: "Moved real schedule" }).locator("button").first().click();
    const automation = page.getByRole("complementary", { name: /^(自动化任务|Scheduled tasks)$/ });
    await expect(automation).toBeVisible({ timeout: 20_000 });
    await expect(automation).toContainText("Moved real schedule");

    await openSessionRow(page, title, fixture.project.name);
    await expect(page.locator(".idea-run-card")).toBeVisible({ timeout: 30_000 });
    await page.locator(".idea-run-card").click();
    await expect(page.locator(".idea-panel")).toBeVisible({ timeout: 20_000 });
    await ensureSidebar(page);
    const fold = page.locator(".side-project-toggle").filter({ has: page.getByText(fixture.project.name, { exact: true }) });
    await expect(fold.locator("xpath=../..").locator(".side-row.side-sub").filter({ hasText: title })).toBeVisible();
  } finally {
    if (inboxSession) await deleteSession(page, inboxSession.id);
    await cleanupFixture(fixture);
    await deleteProject(page, fixture?.project.id ?? "");
  }
});

test("ST-SESSION-MOVE-REAL-002 a Project Session moves to another Project and survives deleting the old Project", { tag: [...REAL_MOVE_TAGS] }, async ({ page }) => {
  let fixture: RealFixture | undefined;
  let targetId: string | undefined;
  try {
    fixture = await createFixture(page);
    expect(fixture.model, "a real model profile is required").toBeTruthy();
    const target = await createProject(page, unique("Real move destination"));
    targetId = target.project.id;
    const sourceTitle = unique("Real project move");
    await api<RealSession>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}`, { data: { title: sourceTitle }, method: "PATCH" });
    const run = await runTurn(page, fixture.session.id, "Reply with exactly OK and nothing else.");
    expect(run.status).toBe("completed");
    await api<RealSession>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}`, { data: { title: sourceTitle }, method: "PATCH" });
    const reportPath = await uploadFile(page, fixture.session.id, "real-project-move.md", "# Owned project move\n\nStill readable.\n", "text/markdown");
    const notesPath = await uploadFile(page, fixture.session.id, "real-project-notes.txt", "Owned project workspace file");
    const artifact = await publishArtifact(page, fixture.session.id, run.id, reportPath);

    await openSessionRow(page, sourceTitle, fixture.project.name);
    const moved = await moveViaMenu(page, sourceTitle, target.project.name, fixture.project.name);
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await expect.poll(async () => (await api<RealSession>(page, `/api/sessions/${encodeURIComponent(fixture!.session.id)}`)).projectId, { timeout: 30_000 }).toBe(target.project.id);
    expect(await api<Array<{ id: string }>>(page, `/api/projects/${encodeURIComponent(fixture.project.id)}/sessions?state=active`)).toHaveLength(0);
    expect((await api<Array<{ id: string }>>(page, `/api/projects/${encodeURIComponent(target.project.id)}/sessions?state=active`)).map((item) => item.id)).toContain(fixture.session.id);

    await api(page, `/api/projects/${encodeURIComponent(fixture.project.id)}`, { data: { confirmationId: fixture.project.id }, method: "DELETE" });
    await expect.poll(async () => (await api<Array<{ id: string }>>(page, "/api/projects")).some((project) => project.id === fixture!.project.id), { timeout: 30_000 }).toBe(false);
    expect((await api<RealSession>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}`)).projectId).toBe(target.project.id);
    expect((await api<Array<{ artifact: { id: string } }>>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}/artifact-outputs`))[0]!.artifact.id).toBe(artifact.artifact.id);
    expect((await api<Array<{ path: string }>>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}/files`)).some((file) => file.path === notesPath)).toBe(true);

    await openSessionRow(page, sourceTitle, target.project.name);
    await expect(page.locator(".task-head-meta")).toContainText(target.project.name, { timeout: 20_000 });
    await openPanelTab(page, "产物");
    await expect(page.locator(".panel-list-row").filter({ hasText: "real-project-move.md" })).toBeVisible({ timeout: 20_000 });
    await page.locator(".panel-list-row").filter({ hasText: "real-project-move.md" }).click();
    await expect(page.locator(".doc-body")).toContainText("Still readable.", { timeout: 30_000 });
    await openPanelTab(page, "工作区");
    await expect(page.locator(".panel-list-row").filter({ hasText: "real-project-notes.txt" })).toBeVisible({ timeout: 20_000 });
  } finally {
    if (targetId) await deleteProject(page, targetId);
    await cleanupFixture(fixture);
  }
});

test("ST-SESSION-MOVE-REAL-003 a shared-Artifact conflict refuses the move in the UI and leaves everything in place", { tag: [...REAL_MOVE_TAGS] }, async ({ page }) => {
  let fixture: RealFixture | undefined;
  let targetId: string | undefined;
  let siblingId: string | undefined;
  try {
    fixture = await createFixture(page);
    expect(fixture.model, "a real model profile is required").toBeTruthy();
    const target = await createProject(page, unique("Real conflict target"));
    targetId = target.project.id;
    const ownerTitle = unique("Real shared owner");
    const siblingTitle = unique("Real shared sibling");
    await api<RealSession>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}`, { data: { title: ownerTitle }, method: "PATCH" });
    const ownerRun = await runTurn(page, fixture.session.id, "Reply with exactly OK and nothing else.");
    expect(ownerRun.status).toBe("completed");
    await api<RealSession>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}`, { data: { title: ownerTitle }, method: "PATCH" });
    const sibling = await api<RealSession>(page, `/api/projects/${encodeURIComponent(fixture.project.id)}/sessions`, {
      data: { modelId: fixture.model!.id, title: siblingTitle },
      method: "POST",
    });
    siblingId = sibling.id;
    const ownerPath = await uploadFile(page, fixture.session.id, "real-shared-report.md", "# Owned shared artifact v1\n", "text/markdown");
    const siblingPath = await uploadFile(page, sibling.id, "real-shared-report.md", "# Owned shared artifact v2\n", "text/markdown");
    const owner = await publishArtifact(page, fixture.session.id, ownerRun.id, ownerPath);
    const prompt = `Call the declare_artifact tool now with exactly these arguments: ${JSON.stringify({
      artifact_id: owner.artifact.id,
      base_version_id: owner.version.id,
      path: siblingPath,
    })}. After the tool succeeds, reply with exactly DONE and do not call any other tool.`;
    const siblingRun = await runTurn(page, sibling.id, prompt);
    expect(["completed", "failed"].includes(siblingRun.status)).toBe(true);
    await expect.poll(async () => {
      const outputs = await api<Array<{ artifact: { id: string }; version: { version: number } }>>(page, `/api/sessions/${encodeURIComponent(sibling.id)}/artifact-outputs`);
      return outputs.some((output) => output.artifact.id === owner.artifact.id && output.version.version === 2);
    }, { timeout: 60_000 }).toBe(true);

    await openSessionRow(page, ownerTitle, fixture.project.name);
    const refused = await moveViaMenu(page, ownerTitle, target.project.name, fixture.project.name);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    const toast = page.locator(".toast-error").last();
    await expect(toast).toBeVisible({ timeout: 20_000 });
    await expect(toast).toContainText("share its Artifacts", { timeout: 20_000 });
    await expect(toast).toContainText(siblingTitle, { timeout: 20_000 });
    expect((await api<RealSession>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}`)).projectId).toBe(fixture.project.id);
    expect((await api<Array<{ id: string }>>(page, `/api/projects/${encodeURIComponent(target.project.id)}/sessions?state=active`)).map((item) => item.id)).not.toContain(fixture.session.id);
    expect((await api<Array<{ artifact: { id: string } }>>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}/artifact-outputs`))[0]!.artifact.id).toBe(owner.artifact.id);
    await ensureSidebar(page);
    const targetFold = page.locator(".side-project-toggle").filter({ has: page.getByText(target.project.name, { exact: true }) });
    await expect(targetFold.locator("xpath=../..").locator(".side-row.side-sub").filter({ hasText: ownerTitle })).toHaveCount(0);
  } finally {
    if (targetId) await deleteProject(page, targetId);
    if (siblingId) await deleteSession(page, siblingId);
    await cleanupFixture(fixture);
  }
});
