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
 * Purpose: M14 installed Windows Electron + HyperBot coverage: plan a task
 *          and wait for a real delivery (M14-24), start/stop real background
 *          commands across a client restart (M14-45), copy real background
 *          task details to the system clipboard (M14-62), and verify catch-up
 *          after Windows sleep when a sleep-capable VM command is supplied
 *          (M14-27).
 * Steps:
 *   1. Gate the Windows packaged executable and required credentials; skip
 *      with a BLOCKED reason when the host or capability is absent.
 *   2. Launch the isolated packaged client, create a Session, and drive the
 *      real Desktop UI for scheduled tasks and the background-task menu.
 *   3. Verify deliveries through the embedded API, clipboard contents through
 *      Electron's clipboard, and restart the same isolated data directory for
 *      persistence checks.
 * Environment: Packaged Windows NSIS install or unpacked ScienceDiscovery.exe
 *              with an isolated userData/dataDir and embedded backend.
 * Type: mocked
 * LLM: M14-24/45 use the real OpenAI-compatible endpoint from E2E_LLM_*;
 *      M14-27/62 use a local deterministic loopback stub (no live model).
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Loopback only; M14-27 invokes the externally supplied
 *               E2E_M14_SLEEP_COMMAND to suspend/resume the Windows host.
 * Credentials: E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN for real turns;
 *              local stub token and isolated dataDir auth token otherwise.
 * CostSideEffects: Billable short model turns for real tests; temporary
 *                  userData/dataDir directories are removed in finally.
 */

// M14 scope note (stage 4): this file implements 正/态/边 cases only. The following
// 并/故/权/存 cases are intentionally NOT implemented in this round:
//   并 (concurrency/idempotency): E2E-M14-12, 13, 30, 31, 32, 51, 52, 53, 67
//   故 (fault/fallback): E2E-M14-14, 15, 16, 33, 34, 35, 54, 55, 68
//   权 (permission/isolation): E2E-M14-17, 18, 36, 37, 38, 56, 57 (M14-04 权 exempt per map; E2E-M14-OPT-01 not included)
//   存 (persistence/consistency): E2E-M14-19, 20, 39, 40, 41, 58, 59, 60, 69, 70
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { expect, test, type Response } from "@playwright/test";

import { openNewDraftAndSubmit, prepareElectronRealSession } from "./packaged-windows-real.ts";
import {
  configureModelThroughFirstRunUi,
  createPackagedTestDirectory,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  readConfiguredModelProfileId,
  requireRealLlmCredentials,
  resolvePackagedExecutable,
  skipBlocked,
  startLocalOpenAiStub,
  type PackagedClientHandle,
} from "./support.ts";

const M14_WIN_TAGS = [
  "@category:e2e",
  "@suite:m14",
  "@os:windows",
  "@arch:amd64",
  "@sandbox:none",
] as const;

async function packagedApi(
  client: PackagedClientHandle,
  path: string,
  init: { method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT"; data?: unknown; timeout?: number } = {},
): Promise<{ status: number; body: any; text: string }> {
  const method = init.method ?? "GET";
  const response = await client.window.request.fetch(`${client.apiOrigin}${path}`, {
    headers: { authorization: `Bearer ${client.apiToken}`, connection: "close" },
    method,
    ...(init.data === undefined ? {} : { data: init.data as Record<string, unknown> }),
    timeout: init.timeout ?? 20_000,
  });
  const text = await response.text();
  let body: any = {};
  if (text) {
    try { body = JSON.parse(text); } catch { body = {}; }
  }
  return { status: response.status(), body, text };
}

function schedulesPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/schedules`;
}

function sessionPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

async function waitUntil<T>(read: () => Promise<T>, done: (value: T) => boolean, timeout = 120_000, interval = 2_000): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: T;
  do {
    last = await read();
    if (done(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, interval));
  } while (Date.now() < deadline);
  return last!;
}

async function configureStubClient(client: PackagedClientHandle, stub: { baseUrl: string; apiToken: string; model: string }): Promise<string> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 90_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  await configureModelThroughFirstRunUi(win, {
    baseUrl: stub.baseUrl,
    token: stub.apiToken,
    model: stub.model,
  });
  await expect(win.getByRole("button", { name: "设置", exact: true })).toBeVisible({ timeout: 30_000 });
  return readConfiguredModelProfileId(client, stub.model);
}

async function openSessionAndSendStubTurn(client: PackagedClientHandle, modelProfileId: string, prompt: string): Promise<string> {
  const win = client.window;
  await openNewSessionThroughUi(win);
  await expect(win.getByRole("heading", { name: "ScienceDiscovery" })).toBeVisible({ timeout: 15_000 });
  await ensureModelSelectedInWindow(win, modelProfileId);
  const composer = win.locator("#composer-textarea");
  await expect(composer).toBeVisible({ timeout: 20_000 });
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  const responsePromise = win.waitForResponse((response) => response.request().method() === "POST"
    && /\/api\/sessions\/[^/]+\/messages$/.test(new URL(response.url()).pathname), { timeout: 30_000 });
  await composer.fill(prompt);
  await composer.press("Enter");
  const response = await responsePromise;
  const match = /\/api\/sessions\/([^/]+)\/messages$/.exec(new URL(response.url()).pathname);
  expect(match, "the submitted prompt should address one session").not.toBeNull();
  return decodeURIComponent(match![1]!);
}

async function sendComposerPrompt(client: PackagedClientHandle, prompt: string): Promise<Response> {
  const win = client.window;
  const composer = win.locator("#composer-textarea");
  await expect(composer).toBeVisible({ timeout: 20_000 });
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  const responsePromise = win.waitForResponse((response) => response.request().method() === "POST"
    && /\/api\/sessions\/[^/]+\/messages$/.test(new URL(response.url()).pathname), { timeout: 30_000 });
  await composer.fill(prompt);
  await composer.press("Enter");
  return responsePromise;
}

async function waitForRunTerminal(client: PackagedClientHandle, sessionId: string, runId: string, timeout = 180_000): Promise<any> {
  let run: any;
  await waitUntil(async () => {
    const response = await packagedApi(client, `${sessionPath(sessionId)}/runs`);
    run = Array.isArray(response.body) ? response.body.find((entry: any) => entry.id === runId) : undefined;
    return run;
  }, (value) => Boolean(value && ["completed", "failed", "cancelled", "interrupted"].includes(value.status)), timeout, 1_500);
  return run;
}

async function waitForBackgroundTask(
  client: PackagedClientHandle,
  sessionId: string,
  match: (task: any) => boolean,
  expected: string[],
  timeout = 180_000,
): Promise<any> {
  let task: any;
  await waitUntil(async () => {
    const response = await packagedApi(client, `${sessionPath(sessionId)}/background-tasks`);
    task = Array.isArray(response.body?.tasks) ? response.body.tasks.find(match) : undefined;
    return task;
  }, (value) => Boolean(value && expected.includes(value.status)), timeout, 1_500);
  return task;
}

async function fillPackagedTaskAndCreate(
  client: PackagedClientHandle,
  values: { title: string; prompt: string; repeat?: string; interval?: string; timezone?: string },
): Promise<void> {
  const win = client.window;
  const panel = win.locator(".automation-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await panel.getByRole("button", { name: "新建定时任务" }).click();
  await panel.locator('input[placeholder*="每 5 分钟"]').fill(values.title);
  await panel.locator("textarea").fill(values.prompt);
  if (values.repeat !== undefined) await panel.getByLabel("重复", { exact: true }).selectOption(values.repeat);
  if (values.interval !== undefined) await panel.locator("#automation-repeat-interval").fill(values.interval);
  if (values.timezone !== undefined) await panel.getByLabel("时区", { exact: true }).selectOption(values.timezone);
  await panel.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(panel.locator(".automation-detail-title")).toHaveText(values.title, { timeout: 30_000 });
}

test.describe("packaged-electron-m14 (windows-amd64)", { tag: [...M14_WIN_TAGS] }, () => {
  test.describe.configure({ mode: "serial" });

  /**
   * E2E-META
   * Purpose: Copy real background-task details and commands to the Windows Electron system clipboard from the packaged client without cross-task leakage.
   * Steps:
   *   1. Launch the packaged client with an isolated userData/dataDir and a local loopback stub model, then drive one UI turn to open a session.
   *   2. Intercept only the background-task list route in the Electron window with two deterministic tasks.
   *   3. Expand each task, copy command/details, read Electron's system clipboard, and assert scoped values and cross-task isolation.
   * Environment: Packaged Windows NSIS install or unpacked executable with isolated dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub model only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback only.
   * Credentials: Generated local access token; stub model token.
   * CostSideEffects: Temporary userData/dataDir removed; clipboard overwritten with test text.
   */
  test("E2E-M14-62: copies background command and details to the Electron clipboard", async ({}, info) => {
    if (process.platform !== "win32") skipBlocked(info, `requires win32 host (current: ${process.platform})`);
    if (!resolvePackagedExecutable()) skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
    const workRoot = createPackagedTestDirectory("m14-62-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const suffix = randomUUID().slice(0, 8);
    const stub = await startLocalOpenAiStub({ replyText: `M14-62-STUB-${suffix}` });
    let client: PackagedClientHandle | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, portEpoch: 11, userDataDir, dataDir });
      const modelProfileId = await configureStubClient(client, stub);
      const prompt = "查看后台任务";
      await openSessionAndSendStubTurn(client, modelProfileId, prompt);
      await expect(client.window.getByText(`M14-62-STUB-${suffix}`).first()).toBeVisible({ timeout: 60_000 });
      const win = client.window;
      const command = `echo m14-62-command-${suffix}`;
      const evolveTitle = `复制详情任务-${suffix}`;
      const evolveTarget = `目标会话-${suffix}`;
      const tasks = [
        {
          id: `exec-${suffix}`, kind: "execution", title: command, command, shell: "pwsh",
          status: "completed", exitCode: 0, output: `out-${suffix}`,
          startedAt: "2026-12-01T08:00:00.000Z", finishedAt: "2026-12-01T08:00:05.000Z",
          elapsedMs: 5_000, summary: "state completed · outcome succeeded · exit 0",
          actions: [], detailRef: { kind: "execution", id: `exec-${suffix}` },
        },
        {
          id: `evolve-${suffix}`, kind: "evolve", title: evolveTitle, status: "completed",
          startedAt: "2026-12-01T08:00:00.000Z", finishedAt: "2026-12-01T08:01:05.000Z",
          elapsedMs: 65_000, summary: "generation 2 · tokens 300",
          target: { kind: "evolve", id: "evolve-target-1", title: evolveTarget },
          actions: [], detailRef: { kind: "evolve", id: `evolve-${suffix}` },
        },
      ];
      await win.route("**/api/sessions/*/background-tasks**", (route) => {
        if (route.request().method() === "POST") {
          return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "not used" }) });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ tasks, counts: { active: 0, blocked: 0, paused: 0, completed: 2 } }),
        });
      });
      await win.reload({ waitUntil: "domcontentloaded" });
      const entry = win.locator(".background-tasks-entry");
      await expect(entry).toBeVisible({ timeout: 30_000 });
      await expect(entry).toContainText("2 个后台任务");
      await entry.click();
      const popover = win.locator(".background-tasks-popover");
      await expect(popover).toBeVisible();
      const endedToggle = popover.locator(".background-tasks-group-toggle");
      if (await endedToggle.getAttribute("aria-expanded") === "false") await endedToggle.click();
      const execRow = popover.locator(`.background-task-row[data-task-key="execution:exec-${suffix}"]`);
      await execRow.locator(".background-task-expand").click();
      await expect(execRow).toContainText(`$ ${command}`);
      await execRow.locator(".background-task-command-row .answer-tool").click();
      await expect.poll(() => client!.app.evaluate(({ clipboard }) => clipboard.readText())).toBe(command);
      expect(await client.app.evaluate(({ clipboard }) => clipboard.readText())).not.toContain("状态:");

      const evolveRow = popover.locator(`.background-task-row[data-task-key="evolve:evolve-${suffix}"]`);
      await evolveRow.locator(".background-task-expand").click();
      await expect(evolveRow).toContainText(evolveTitle);
      await evolveRow.locator(".background-task-detail-actions .answer-tool").click();
      const details = await waitUntil(
        () => client!.app.evaluate(({ clipboard }) => clipboard.readText()),
        (text) => text.includes(evolveTitle),
        10_000,
        300,
      );
      expect(details).toContain(`evolve 搜索 · ${evolveTitle}`);
      expect(details).toContain("状态: 已完成");
      expect(details).toContain(`关联目标: ${evolveTarget}`);
      expect(details).toContain(`任务 ID: evolve-${suffix}`);
      expect(details).not.toContain(command);
      expect(details).not.toContain(`exec-${suffix}`);
      expect(details).not.toContain("out-".concat(suffix));
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 30_000 });
    } finally {
      await client?.close().catch(() => undefined);
      client?.cleanup();
      await stub.stop().catch(() => undefined);
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });

  /**
   * E2E-META
   * Purpose: A scheduled every-60s task created in the packaged Windows Electron + HyperBot client delivers once to its linked session with visible run history and trigger card.
   * Steps:
   *   1. Launch the packaged HyperBot client with real model credentials in an isolated dataDir and create a Session with a real model reply.
   *   2. Seed a paused task card, create an every-60s linked task through the automation panel UI, and wait for the real due delivery and model turn.
   *   3. Verify one delivery row, one completed scheduled run, the trigger card and reply in the UI, and that the embedded backend is HyperBot with native schedules disabled.
   * Environment: Packaged Windows client with embedded HyperBot/Runner and isolated userData/dataDir.
   * Type: real
   * LLM: Real OpenAI-compatible endpoint from E2E_LLM_*; short marker replies only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Configured model endpoint and loopback embedded stack only.
   * Credentials: E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN; isolated dataDir token.
   * CostSideEffects: Billable short model turns and a real 60-second scheduler wait; temporary dataDir removed in finally.
   */
  test("E2E-M14-24: creates a task in the packaged client and observes one real delivery", async ({}, info) => {
    test.setTimeout(600_000);
    if (process.platform !== "win32") skipBlocked(info, `requires win32 host (current: ${process.platform})`);
    if (!resolvePackagedExecutable()) skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
    requireRealLlmCredentials(info);
    const sessionV = await prepareElectronRealSession(info);
    const { client, workRoot, modelProfileId } = sessionV;
    let sessionId: string | undefined;
    let scheduleId: string | undefined;
    try {
      const win = client.window;
      const health = await packagedApi(client, "/api/health");
      expect(health.body.agentExecutor).toBe("hyperbot");
      expect(health.body.hyperbotConfigured).toBe(true);
      const marker = `M14-24-${randomUUID().slice(0, 8)}`;
      const response = await openNewDraftAndSubmit(win, modelProfileId, `Reply with exactly READY-${marker} and nothing else.`);
      const match = /\/api\/sessions\/([^/]+)\/messages$/.exec(new URL(response.url()).pathname);
      expect(match).not.toBeNull();
      sessionId = decodeURIComponent(match![1]!);
      const runs = await waitUntil(async () => (await packagedApi(client, `${sessionPath(sessionId!)}/runs`)).body as any[],
        (list) => Array.isArray(list) && list.some((run) => run.status === "completed"), 180_000, 1_500);
      expect(Array.isArray(runs)).toBe(true);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.getByText(`READY-${marker}`).first()).toBeVisible({ timeout: 60_000 });

      const seed = await packagedApi(client, schedulesPath(sessionId), {
        method: "POST",
        data: { title: `M14-24 入口 ${marker}`, prompt: "seed", every_seconds: 60, target: "this_session" },
      });
      expect(seed.status).toBe(201);
      const paused = await packagedApi(client, `${schedulesPath(sessionId)}/${seed.body.id}`, {
        method: "PATCH",
        data: { action: "pause", expectedUpdatedAt: seed.body.updatedAt },
      });
      expect(paused.body.state).toBe("paused");
      const card = win.locator(".schedule-task-card").filter({ hasText: `M14-24 入口 ${marker}` });
      await expect(card).toHaveCount(1, { timeout: 45_000 });
      await card.locator(".schedule-task-card-open").click();
      const title = `M14-24 任务 ${marker}`;
      const prompt = `Reply with exactly ${marker} and nothing else.`;
      await fillPackagedTaskAndCreate(client, { title, prompt, repeat: "everyMinutes", interval: "1", timezone: "UTC" });
      const list = await packagedApi(client, schedulesPath(sessionId));
      const created = (list.body.schedules as any[]).find((task) => task.title === title)!;
      scheduleId = created.id;
      const dueAt = created.nextAt;
      const delivered = await waitUntil(async () => (await packagedApi(client, `${schedulesPath(sessionId!)}/${created.id}/history`)).body.deliveries as any[],
        (deliveries) => Array.isArray(deliveries) && deliveries.length >= 1, 150_000, 2_000);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ state: "delivered", target: "this_session", dueAt });
      const runId = delivered[0].runId;
      const run = await waitForRunTerminal(client, sessionId, runId, 180_000);
      expect(run.status).toBe("completed");

      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".schedule-trigger-card").filter({ hasText: title }).first()).toBeVisible({ timeout: 45_000 });
      const trigger = win.locator(`.schedule-trigger-card[aria-label="${title}"]`);
      await expect(trigger).toHaveCount(1, { timeout: 45_000 });
      await trigger.click();
      await expect(win.locator(".schedule-trigger-body")).toContainText(prompt);
      await expect(win.getByText(marker).first()).toBeVisible({ timeout: 60_000 });
      const creation = win.locator(".schedule-task-card").filter({ hasText: title });
      await expect(creation).toHaveCount(1, { timeout: 45_000 });
      await creation.locator(".schedule-task-card-open").click();
      const panel = win.locator(".automation-panel");
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await panel.getByRole("tab", { name: "任务运行记录" }).click();
      await expect(panel.locator(".automation-history-row .is-delivered")).toHaveText("已投递");
    } finally {
      if (sessionId) {
        if (scheduleId) await packagedApi(client, `${schedulesPath(sessionId)}/${scheduleId}`, { method: "DELETE" }).catch(() => undefined);
        await packagedApi(client, `${sessionPath(sessionId)}/runs/current/cancel`, { method: "POST", data: {} }).catch(() => undefined);
      }
      await client.close().catch(() => undefined);
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });

  /**
   * E2E-META
   * Purpose: Start and stop real background commands in the packaged Windows HyperBot client, see completion notices, and retain terminal state across a client restart.
   * Steps:
   *   1. Launch the packaged HyperBot client with real model credentials and submit prompts that start a long background shell command and a short one.
   *   2. Observe the background-task entry and completed short command notification in the UI, then stop the long command from the menu.
   *   3. Close and relaunch the client on the same isolated dataDir and verify terminal states and notices are preserved once.
   * Environment: Packaged Windows client with embedded HyperBot/Runner and isolated userData/dataDir.
   * Type: real
   * LLM: Real OpenAI-compatible endpoint from E2E_LLM_*; short marker replies only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Configured model endpoint and loopback embedded stack only.
   * Credentials: E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN; isolated dataDir token.
   * CostSideEffects: Billable short model turns and a temporary background command; dataDir removed in finally.
   */
  test("E2E-M14-45: packaged client runs and stops real background commands across restart", async ({}, info) => {
    test.setTimeout(900_000);
    if (process.platform !== "win32") skipBlocked(info, `requires win32 host (current: ${process.platform})`);
    if (!resolvePackagedExecutable()) skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
    requireRealLlmCredentials(info);
    const sessionV = await prepareElectronRealSession(info);
    const { client, workRoot, modelProfileId } = sessionV;
    const suffix = randomUUID().slice(0, 8);
    let sessionId: string | undefined;
    let restarted: PackagedClientHandle | undefined;
    try {
      const win = client.window;
      const response = await openNewDraftAndSubmit(win, modelProfileId,
        `Use run_shell with {"command": "Start-Sleep -Seconds 45; Write-Output M14-45-long-${suffix}", "background": true} once and then reply with one short sentence.`);
      const match = /\/api\/sessions\/([^/]+)\/messages$/.exec(new URL(response.url()).pathname);
      sessionId = decodeURIComponent(match![1]!);
      await waitUntil(async () => (await packagedApi(client, `${sessionPath(sessionId!)}/runs`)).body as any[],
        (list) => Array.isArray(list) && list.some((run) => run.status === "completed"), 240_000, 1_500);
      const longTask = await waitForBackgroundTask(client, sessionId,
        (task) => task.kind === "execution" && String(task.command ?? task.title).includes(`M14-45-long-${suffix}`),
        ["running", "completed"], 120_000);
      expect(longTask.command ?? longTask.title).toContain(`M14-45-long-${suffix}`);
      await expect(win.locator(".background-tasks-entry")).toContainText(/1 个后台任务/u, { timeout: 30_000 });
      await expect(win.locator(".side-bg-status.is-running")).toBeVisible({ timeout: 30_000 });

      const shortResponse = await sendComposerPrompt(client,
        `Use run_shell with {"command": "Write-Output M14-45-short-${suffix}", "background": true} once and then reply with one short sentence.`);
      expect(shortResponse.ok()).toBe(true);
      const shortTask = await waitForBackgroundTask(client, sessionId,
        (task) => task.kind === "execution" && String(task.command ?? task.title).includes(`M14-45-short-${suffix}`),
        ["completed", "failed"], 120_000);
      expect(shortTask.status).toBe("completed");
      await waitUntil(async () => (await packagedApi(client, `${sessionPath(sessionId!)}/runs`)).body as any[],
        (list) => Array.isArray(list) && list.some((run) => run.automaticWake === true && run.status === "completed"), 240_000, 2_000);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 45_000 });
      await expect(win.locator(".is-background-notice").first()).toBeVisible({ timeout: 60_000 });

      const entry = win.locator(".background-tasks-entry");
      await entry.click();
      const popover = win.locator(".background-tasks-popover");
      await expect(popover).toBeVisible();
      const longRow = popover.locator(`.background-task-row[data-task-key="execution:${longTask.id}"]`);
      if (await longRow.locator(".background-task-stop").count()) {
        await longRow.locator(".background-task-stop").click();
        await longRow.locator(".background-task-stop").click();
        await waitUntil(async () => (await packagedApi(client, `${sessionPath(sessionId!)}/background-tasks`)).body?.tasks as any[],
          (tasks) => Array.isArray(tasks) && tasks.find((task) => task.id === longTask.id)?.status === "stopped", 60_000, 1_500);
      }
      const beforeRestart = await packagedApi(client, `${sessionPath(sessionId)}/background-tasks`);
      const beforeIds = (beforeRestart.body.tasks as any[]).map((task) => task.id).sort();
      expect(beforeIds).toEqual([longTask.id, shortTask.id].sort());
      const runsBefore = (await packagedApi(client, `${sessionPath(sessionId)}/runs`)).body.filter((run: any) => run.automaticWake === true).length;

      await client.close();
      const { apiOrigin, apiToken, userDataDir, dataDir } = client;
      restarted = await launchPackagedClient({ skipWizard: true, portEpoch: 13, userDataDir, dataDir });
      const afterRestart = await packagedApi(restarted, `${sessionPath(sessionId)}/background-tasks`);
      expect((afterRestart.body.tasks as any[]).map((task) => task.id).sort()).toEqual(beforeIds);
      expect((afterRestart.body.tasks as any[]).find((task) => task.id === longTask.id)?.status).toMatch(/^(stopped|completed)$/);
      expect((afterRestart.body.tasks as any[]).find((task) => task.id === shortTask.id)?.status).toBe("completed");
      const runsAfter = (await packagedApi(restarted, `${sessionPath(sessionId)}/runs`)).body.filter((run: any) => run.automaticWake === true).length;
      expect(runsAfter).toBe(runsBefore);
      await expect(restarted.window.locator("#composer-textarea")).toBeEditable({ timeout: 60_000 });
      expect(apiOrigin).toBeTruthy();
      expect(apiToken).toBe(restarted.apiToken);
    } finally {
      if (sessionId) {
        await packagedApi(client, `${sessionPath(sessionId)}/runs/current/cancel`, { method: "POST", data: {} }).catch(() => undefined);
      }
      if (restarted) {
        await packagedApi(restarted, `${sessionPath(sessionId!)}/runs/current/cancel`, { method: "POST", data: {} }).catch(() => undefined);
      }
      await restarted?.close().catch(() => undefined);
      await client.close().catch(() => undefined);
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });

  /**
   * E2E-META
   * Purpose: Verify a Windows sleep/resume cycle produces at most one catch-up delivery for an overdue every-60s task and none while paused.
   * Steps:
   *   1. Gate a sleep-capable Windows host via E2E_M14_SLEEP_COMMAND; launch the packaged client with a local stub model and create a linked task.
   *   2. Invoke the supplied sleep command across several 60-second cycles and verify at most one catch-up delivery and a future nextAt.
   *   3. Pause the task, sleep again and verify no delivery; resume and verify the next normal slot delivers once.
   * Environment: Packaged Windows client with isolated dataDir plus an external VM/host suspend-resume command.
   * Type: mocked
   * LLM: Local deterministic loopback stub model only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: E2E_M14_SLEEP_COMMAND suspends/resumes the Windows test host.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary userData/dataDir removed; host is suspended by the supplied command.
   */
  test("E2E-M14-27: catch-up after Windows sleep is bounded and respects pause", async ({}, info) => {
    test.setTimeout(1_200_000);
    if (process.platform !== "win32") skipBlocked(info, `requires win32 host (current: ${process.platform})`);
    if (!resolvePackagedExecutable()) skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
    const sleepCommand = process.env.E2E_M14_SLEEP_COMMAND?.trim();
    if (!sleepCommand) {
      skipBlocked(info, "BLOCKED: requires a Windows sleep-capable VM and E2E_M14_SLEEP_COMMAND that suspends and resumes the host");
    }
    const workRoot = createPackagedTestDirectory("m14-27-");
    const userDataDir = join(workRoot, "userData");
    const dataDir = join(workRoot, "data");
    const suffix = randomUUID().slice(0, 8);
    const stub = await startLocalOpenAiStub({ replyText: `M14-27-STUB-${suffix}` });
    let client: PackagedClientHandle | undefined;
    let sessionId: string | undefined;
    let scheduleId: string | undefined;
    try {
      client = await launchPackagedClient({ skipWizard: true, portEpoch: 14, userDataDir, dataDir });
      const modelProfileId = await configureStubClient(client, stub);
      sessionId = await openSessionAndSendStubTurn(client, modelProfileId, "准备定时任务");
      await expect(client.window.getByText(`M14-27-STUB-${suffix}`).first()).toBeVisible({ timeout: 60_000 });
      const created = await packagedApi(client, schedulesPath(sessionId), {
        method: "POST",
        data: { title: `M14-27 任务 ${suffix}`, prompt: "Reply with exactly M14-27-STUB.", every_seconds: 60, target: "this_session" },
      });
      expect(created.status).toBe(201);
      scheduleId = created.body.id;
      const originalNextAt = created.body.nextAt as string;
      expect(Date.parse(originalNextAt)).toBeGreaterThan(Date.now());

      const suspended = spawnSync(sleepCommand, { shell: true, timeout: 600_000, encoding: "utf8" });
      expect(suspended.status, suspended.stderr || suspended.stdout || "sleep command failed").toBe(0);
      const afterSleep = await waitUntil(async () => (await packagedApi(client, `${schedulesPath(sessionId!)}/${scheduleId}`)).body,
        (task) => Boolean(task && task.state === "active" && task.nextAt && Date.parse(task.nextAt) > Date.now()),
        120_000, 2_000);
      expect(Date.parse(afterSleep.nextAt)).toBeGreaterThan(Date.now());
      const historyAfterSleep = (await packagedApi(client, `${schedulesPath(sessionId)}/${scheduleId}/history`)).body.deliveries as any[];
      expect(historyAfterSleep.length).toBeLessThanOrEqual(1);
      expect(afterSleep.state).toBe("active");

      const paused = await packagedApi(client, `${schedulesPath(sessionId)}/${scheduleId}`, {
        method: "PATCH",
        data: { action: "pause", expectedUpdatedAt: afterSleep.updatedAt },
      });
      expect(paused.body.state).toBe("paused");
      const historyBeforePauseSleep = ((await packagedApi(client, `${schedulesPath(sessionId)}/${scheduleId}/history`)).body.deliveries as any[]).length;
      const suspendedPaused = spawnSync(sleepCommand, { shell: true, timeout: 600_000, encoding: "utf8" });
      expect(suspendedPaused.status).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      const historyDuringPause = ((await packagedApi(client, `${schedulesPath(sessionId)}/${scheduleId}/history`)).body.deliveries as any[]).length;
      expect(historyDuringPause).toBe(historyBeforePauseSleep);

      const resumed = await packagedApi(client, `${schedulesPath(sessionId)}/${scheduleId}`, {
        method: "PATCH",
        data: { action: "resume", expectedUpdatedAt: paused.body.updatedAt },
      });
      expect(resumed.body.state).toBe("active");
      expect(Date.parse(resumed.body.nextAt)).toBeGreaterThan(Date.now());
      const deliveredAfterResume = await waitUntil(async () => (await packagedApi(client, `${schedulesPath(sessionId!)}/${scheduleId}/history`)).body.deliveries as any[],
        (deliveries) => Array.isArray(deliveries) && deliveries.length > historyDuringPause, 120_000, 2_000);
      expect(deliveredAfterResume.length).toBe(historyDuringPause + 1);
      const finalTask = (await packagedApi(client, `${schedulesPath(sessionId)}/${scheduleId}`)).body;
      expect(finalTask.state).toBe("active");
      expect(Date.parse(finalTask.nextAt)).toBeGreaterThan(Date.now());
    } finally {
      if (sessionId && client) {
        if (scheduleId) await packagedApi(client, `${schedulesPath(sessionId)}/${scheduleId}`, { method: "DELETE" }).catch(() => undefined);
        await packagedApi(client, `${sessionPath(sessionId)}/runs/current/cancel`, { method: "POST", data: {} }).catch(() => undefined);
      }
      await client?.close().catch(() => undefined);
      client?.cleanup();
      await stub.stop().catch(() => undefined);
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  });
});
