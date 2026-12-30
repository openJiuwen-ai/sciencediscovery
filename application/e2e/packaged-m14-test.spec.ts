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
 * Purpose: Verify the final M14 installed Windows Electron + HyperBot suite:
 *          scheduled automation task creation/editing/lifecycle, real delivery
 *          and restart consistency, background command/Evolve/Idea aggregation
 *          and stopping, and background-task copy/expand/clear behaviour.
 * Steps:
 *   1. Launch the packaged Windows Electron + HyperBot client with isolated
 *      userData/dataDir and a local loopback model or real E2E_LLM_* endpoint.
 *   2. Drive the real Desktop UI, embedded API, SQLite catalog and Runner
 *      through the 24 Windows-primary journeys: the 18 merged final-plan
 *      journeys plus 6 gap-scan cases (9 issue-linked journeys are archived in
 *      issue-tests-m14-final pending fix PRs; gap issue candidates are archived
 *      outside this suite).
 *   3. Assert UI/API/SQLite/clipboard/process/restart consistency; record
 *      capability-gated subitems as BLOCKED annotations and missing whole-run
 *      capabilities as skipped BLOCKED results.
 * Environment: Packaged Windows NSIS install or unpacked ScienceDiscovery.exe
 *              with isolated userData/dataDir and embedded HyperBot backend.
 * Type: mocked
 * LLM: Real E2E_LLM_* endpoint where required; local deterministic loopback
 *      stub for controlled schedule/boundary journeys and route-injected UI.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: Loopback only; E2E_M14_SLEEP_COMMAND when a sleep-capable
 *               Windows host is supplied for E2E-M14-27.
 * Credentials: E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN for real turns;
 *              local stub token and isolated dataDir auth token otherwise.
 * CostSideEffects: Billable short model turns for real tests; temporary
 *                  userData/dataDir directories and test commands/files are
 *                  removed in finally.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { expect, test, type Locator } from "@playwright/test";

import {
  M14_WIN_TAGS,
  TERMINAL_RUN,
  allocatePortEpoch,
  backgroundPopoverRow,
  backgroundTasksPath,
  captureWindowRequests,
  closeAutomationPanel,
  createRouteResponder,
  killProcessesUnder,
  closeM14Client,
  createM14ProjectSession,
  createM14SessionInProject,
  createScheduleApi,
  currentSessionId,
  deleteM14Project,
  deleteM14Schedule,
  deleteM14Session,
  deleteShellExecutionRows,
  deliveryRows,
  ensureHyperbot,
  ensureSidebarVisible,
  expandBackgroundRow,
  fillAndCreateTask,
  insertBackgroundNotification,
  insertDeliveries,
  insertShellExecutionRows,
  installBackgroundRoute,
  installScheduleRoute,
  launchM14Client,
  listBackgroundTasks,
  listSchedules,
  m14Suffix,
  moveNextAtDue,
  openBackgroundPopover,
  openM14Session,
  openSchedulePanelFromCard,
  openTaskInPanel,
  packagedApi,
  readClipboard,
  readHistory,
  readRuns,
  readSchedule,
  readSessionDetail,
  relaunchM14Client,
  rendererErrors,
  saveScheduleUi,
  schedulePath,
  scheduleRow,
  scheduleSessionRows,
  schedulesPath,
  seedAssistantTurn,
  sendUiPrompt,
  sessionPath,
  startM14ScriptedModelStub,
  startStubForM14,
  stopBackgroundTaskApi,
  notificationRows,
  stubCredentials,
  trackRendererErrors,
  waitForBackgroundNotice,
  waitForBackgroundTask,
  waitForDelivery,
  waitForPersistedAssistant,
  waitForPortsFree,
  waitForRunnerShellReady,
  waitForRunTerminal,
  waitForTaskCard,
  waitUntil,
  withCatalogDb,
  workspacePath,
  type ControlledRouteReply,
  writeClipboard,
  writeWorkspaceMarker,
  annotateBlocked,
  optionalRealLlmCredentials,
  zonedFields,
} from "./packaged-m14-support.ts";
import {
  createPackagedTestDirectory,
  launchPackagedClient,
  requireRealLlmCredentials,
  resolvePackagedExecutable,
  skipBlocked,
  startLocalOpenAiStub,
  type PackagedClientHandle,
} from "./support.ts";

async function setupStubClient(
  info: Parameters<typeof skipBlocked>[0],
  label: string,
  options: { realIfAvailable?: boolean; replyText?: string; approvalMode?: string } = {},
) {
  const suffix = m14Suffix();
  const replyText = options.replyText ?? `M14-${label}-STUB-${suffix}`;
  const stub = await startLocalOpenAiStub({ replyText });
  const real = options.realIfAvailable ? optionalRealLlmCredentials() : undefined;
  if (options.realIfAvailable && !real) {
    annotateBlocked(info, `${label}: real model credentials are unavailable; tool-calling subitems use the local loopback stub and are recorded BLOCKED`);
  }
  const creds = real ?? stubCredentials(stub);
  try {
    const launched = await launchM14Client(info, { prefix: `m14-${label.toLowerCase()}-`, creds });
    return { ...launched, stub, replyText, suffix, real, creds };
  } catch (error) {
    await stub.stop().catch(() => undefined);
    throw error;
  }
}

async function setupRealClient(info: Parameters<typeof skipBlocked>[0], label: string) {
  if (process.platform !== "win32") skipBlocked(info, `requires win32 host (current: ${process.platform})`);
  if (!resolvePackagedExecutable()) skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
  const creds = requireRealLlmCredentials(info);
  const suffix = m14Suffix();
  const launched = await launchM14Client(info, { prefix: `m14-${label.toLowerCase()}-`, creds });
  return { ...launched, suffix, real: creds, creds };
}

async function setupToolClient(
  info: Parameters<typeof skipBlocked>[0],
  label: string,
  options: { replyText?: string; wakeReplyText?: string } = {},
) {
  const suffix = m14Suffix();
  const replyText = options.replyText ?? `M14-${label}-REPLY-${suffix}`;
  const wakeText = options.wakeReplyText ?? `M14-${label}-WAKE-${suffix}`;
  const stub = await startM14ScriptedModelStub({ replyText, wakeReplyText: wakeText });
  const creds = stubCredentials(stub);
  try {
    const launched = await launchM14Client(info, { prefix: `m14-${label.toLowerCase()}-`, creds });
    return { ...launched, stub, replyText, wakeText, suffix, creds };
  } catch (error) {
    await stub.stop().catch(() => undefined);
    throw error;
  }
}

async function waitForNewRunTerminal(
  client: PackagedClientHandle,
  sessionId: string,
  before: ReadonlySet<string>,
  timeout = 180_000,
): Promise<any> {
  let run: any;
  await waitUntil(async () => {
    const runs = await readRuns(client, sessionId);
    run = runs.find((entry) => !before.has(entry.id));
    return run;
  }, (value) => Boolean(value && TERMINAL_RUN.test(String(value.status))), timeout, 1_500);
  expect(run, "a new run should be created").toBeDefined();
  return run;
}

function scheduleRequestsFor(captured: ReturnType<typeof captureWindowRequests>, sessionId: string) {
  return captured.filter((request) => request.pathname.startsWith(`/api/sessions/${encodeURIComponent(sessionId)}/schedules`));
}

function lastScheduleRequest(
  captured: ReturnType<typeof captureWindowRequests>,
  sessionId: string,
  method: string,
) {
  const requests = scheduleRequestsFor(captured, sessionId).filter((request) => request.method === method);
  return requests.at(-1);
}

async function readPermissionRequests(client: Parameters<typeof packagedApi>[0], sessionId: string): Promise<any[]> {
  const response = await packagedApi(client, `/api/permission-requests?sessionId=${encodeURIComponent(sessionId)}`);
  expect(response.status, response.text).toBe(200);
  return Array.isArray(response.body) ? response.body : response.body.requests ?? [];
}

function backgroundCommandPrompt(command: string): string {
  return [
    `Use the run_shell tool exactly once to start this command in the background: ${command}`,
    `Pass only these two tool fields: {"command": ${JSON.stringify(command)}, "background": true}.`,
    "Do not include scriptPath, arguments, wait_ms, timeout, or any other field.",
    "Do not change the command, run it in the foreground, wait for it, or call execution_status or any other tool after that call.",
    "Keep the command string exactly as given: do not add sleep, wrappers, redirections, or extra commands.",
    "After run_shell accepts the background command, reply with one short sentence that it started and end your turn.",
  ].join("\n");
}

async function stopAllBackgroundTasks(client: PackagedClientHandle, sessionId: string): Promise<void> {
  const list = await listBackgroundTasks(client, sessionId).catch(() => undefined);
  for (const task of list?.tasks ?? []) {
    if (Array.isArray(task.actions) && task.actions.includes("stop")) {
      await stopBackgroundTaskApi(client, sessionId, task.kind, task.id).catch(() => undefined);
    }
  }
}

async function startEvolveViaDesign(client: PackagedClientHandle, sessionId: string, marker: string): Promise<any | undefined> {
  const win = client.window;
  const area = win.locator("#composer-textarea");
  await expect(area).toBeVisible({ timeout: 30_000 });
  const task = `写一段不超过 60 字的中文说明，解释为什么海水淡化反渗透膜需要定期清洗（${marker}）。`
    + "评分模式必须使用 llm_judge（由评分模型按下面的 rubric 按 0-10 打分），只做 4 次扩展、1 个 worker，尽快完成搜索。";
  const rubric = "准确性：陈述符合反渗透膜结垢与清洗的基本事实，不编造数字。";
  await area.fill(`/evolve-design --no-confirm ${task}\n\n评分标准（冻结的 rubric）：\n${rubric}`);
  await area.press("Enter");
  const dialog = win.locator(".evolve-create");
  await expect(dialog).toContainText("新建程序演进实验", { timeout: 60_000 });
  const start = dialog.getByRole("button", { name: "填入输入框" });
  await expect(start).toBeEnabled({ timeout: 5 * 60_000 });
  await start.click();
  // A direct-sandbox runtime asks for one explicit unisolated confirmation before
  // the dialog closes and the command lands in the composer.
  const confirmContinue = win.locator(".evolve-unisolated-confirm .evolve-confirm-continue");
  await confirmContinue.waitFor({ state: "visible", timeout: 3_000 }).catch(() => undefined);
  if (await confirmContinue.isVisible().catch(() => false)) await confirmContinue.click();
  await expect(dialog).toBeHidden({ timeout: 60_000 });
  await expect(area).toHaveValue(/反渗透膜/u);
  const before = new Set((await readRuns(client, sessionId)).map((run) => run.id));
  const sendResponse = win.waitForResponse((response) => response.request().method() === "POST"
    && new URL(response.url()).pathname === `${sessionPath(sessionId)}/messages`, { timeout: 30_000 });
  await area.press("Enter");
  await sendResponse;
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const searches = await packagedApi(client, `/api/evolve/runs?sessionId=${encodeURIComponent(sessionId)}`);
    if (searches.status === 200 && Array.isArray(searches.body) && searches.body.length > 0) {
      return [...searches.body].sort((left: any, right: any) => String(left.createdAt).localeCompare(String(right.createdAt))).at(-1);
    }
    const runs = await readRuns(client, sessionId);
    const created = runs.find((run) => !before.has(run.id) && ["failed", "cancelled"].includes(String(run.status)));
    if (created) throw new Error(`evolve design run ended ${created.status} before creating a search: ${created.error ?? ""}`);
    await delay(5_000);
  }
  throw new Error("no real evolve search started from /evolve-design");
}

async function createIdeaResearchViaApi(client: PackagedClientHandle, sessionId: string, content: string): Promise<string | undefined> {
  const response = await packagedApi(client, `${sessionPath(sessionId)}/idea-tree/research`, {
    method: "POST",
    timeout: 60_000,
    data: {
      operation: "create",
      content,
      settings: { templateId: "water-treatment-materials/v1", explorationIntensity: "quick" },
    },
  });
  if (response.status < 200 || response.status >= 300) return undefined;
  const id = response.body?.research?.id ?? response.body?.id;
  return typeof id === "string" ? id : undefined;
}

async function evolveEngineReady(client: PackagedClientHandle): Promise<boolean> {
  const status = await packagedApi(client, "/api/evolve/status").catch(() => ({ status: 0, body: {} }));
  return status.status === 200 && status.body?.state === "ready";
}

test.describe("packaged-electron-m14 (windows-amd64)", { tag: [...M14_WIN_TAGS] }, () => {
  /**
   * E2E-META
   * Purpose: Conversation/tool-generated and panel-created scheduled tasks: rules, targets, edit/delete, fixed-interval real delivery and restart.
   * Steps:
   *   1. Open a packaged HyperBot session, create rules/targets through the automation panel, and verify UI/API/SQLite consistency.
   *   2. Rename one task only, run everyHours/everyDays deliveries through an isolated SQLite next_at fixture, and check pause + restart.
   *   3. When real model credentials exist, call schedule_create behind one permission card, edit, delete and restart the anchored card.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local loopback stub, or real E2E_LLM_* when available for the tool-call subitem.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite fixture.
   * Credentials: Isolated dataDir token; stub or real model credentials.
   * CostSideEffects: Temporary dataDir/project/schedules removed; short real turns only when configured.
   */
  test("E2E-M14-WIN-01: panel creation, rules/targets, edit/delete and fixed-interval real delivery survive restart", async ({}, info) => {
    test.setTimeout(1_800_000);
    const setup = await setupStubClient(info, "WIN-01", { realIfAvailable: true });
    const { client, stub, replyText, suffix, real, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    const scheduleIds: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      const readyMarker = real ? `READY-${suffix}` : replyText;
      const readyPrompt = real ? `Reply with exactly ${readyMarker} and nothing else.` : "Reply with READY.";
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-01 会话 ${suffix}`, { approvalMode: "always_allow" });
      await seedAssistantTurn(client, fixture, modelProfileId, readyPrompt, readyMarker);
      const captured = captureWindowRequests(win);

      // Seed one paused entry task so the conversation-created card can open the panel.
      const seedTitle = `入口任务-${suffix}`;
      const seed = await createScheduleApi(client, fixture!.sessionId, {
        title: seedTitle, prompt: "seed", every_seconds: 60, target: "this_session",
      });
      expect(seed.status, seed.text).toBe(201);
      scheduleIds.push(seed.body.id);
      const seedPaused = await packagedApi(client, schedulePath(fixture!.sessionId, seed.body.id), {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: seed.body.updatedAt },
      });
      expect(seedPaused.status, seedPaused.text).toBe(200);
      expect(seedPaused.body.state).toBe("paused");

      const panel = await openSchedulePanelFromCard(win, seedTitle);
      const timezoneOptions = await panel.getByLabel("时区", { exact: true }).locator("option")
        .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
      expect(timezoneOptions.every((value) => value.trim() !== "")).toBe(true);
      for (const fixed of ["Asia/Shanghai", "Etc/GMT-8", "UTC", "Asia/Tokyo", "Europe/London", "America/New_York"]) {
        expect(timezoneOptions).toContain(fixed);
      }

      const variants = [
        {
          title: `每2小时-${suffix}`, prompt: `每2小时内容-${suffix}`,
          values: { repeat: "everyHours" as const, interval: "2", timezone: "Asia/Shanghai", target: "this_session" as const },
          timing: { kind: "every", expression: "7200", intervalSeconds: 7200 }, intervalMs: 7_200_000,
        },
        {
          title: `每3天-${suffix}`, prompt: `每3天内容-${suffix}`,
          values: { repeat: "everyDays" as const, interval: "3", timezone: "America/New_York", target: "new_once" as const },
          timing: { kind: "every", expression: "259200", intervalSeconds: 259_200 }, intervalMs: 259_200_000,
        },
        {
          title: `每天-${suffix}`, prompt: `每天内容-${suffix}`,
          values: { repeat: "daily" as const, time: "08:30", timezone: "Asia/Shanghai", target: "new" as const },
          timing: { kind: "cron", expression: "30 8 * * *", timezone: "Asia/Shanghai" }, intervalMs: 0,
        },
        {
          title: `每周-${suffix}`, prompt: `每周内容-${suffix}`,
          values: { repeat: "weekly" as const, weekday: "1", time: "08:30", timezone: "UTC", target: "this_session" as const },
          timing: { kind: "cron", expression: "30 8 * * 1", timezone: "UTC" }, intervalMs: 0,
        },
        {
          title: `Cron-${suffix}`, prompt: `Cron内容-${suffix}`,
          values: { repeat: "cron" as const, cron: "*/5 * * * *", timezone: "America/New_York", target: "new_once" as const },
          timing: { kind: "cron", expression: "*/5 * * * *", timezone: "America/New_York" }, intervalMs: 0,
        },
      ];
      const createdTasks: Array<{ id: string; title: string; timing: any; intervalMs: number; nextAt: string; createdAt: string }> = [];
      for (const variant of variants) {
        const postsBefore = scheduleRequestsFor(captured, fixture!.sessionId).filter((r) => r.method === "POST").length;
        await fillAndCreateTask(panel, { title: variant.title, prompt: variant.prompt, ...variant.values });
        const list = await listSchedules(client, fixture!.sessionId);
        const task = list.schedules.find((entry) => entry.title === variant.title);
        expect(task, `created task ${variant.title}`).toBeDefined();
        scheduleIds.push(task.id);
        expect(task.state).toBe("active");
        expect(task.timing).toMatchObject(variant.timing);
        expect(task.target).toBe(variant.values.target);
        expect(task.prompt).toBe(variant.prompt);
        expect(task.nextAt).toBeTruthy();
        const posts = scheduleRequestsFor(captured, fixture!.sessionId).filter((r) => r.method === "POST");
        expect(posts.length).toBe(postsBefore + 1);
        expect(posts.at(-1)!.body).toMatchObject({ title: variant.title, prompt: variant.prompt, target: variant.values.target });
        if (variant.timing.timezone) expect(zonedFields(task.nextAt, variant.timing.timezone)).toBeTruthy();
        if (variant.intervalMs > 0) {
          expect(Date.parse(task.nextAt) - Date.parse(task.createdAt)).toBe(variant.intervalMs);
        }
        const row = await scheduleRow(dataDir, task.id);
        expect(row).toBeTruthy();
        expect(row.title).toBe(variant.title);
        expect(row.target).toBe(variant.values.target);
        expect(row.state).toBe("active");
        expect(Number(row.next_at)).toBe(Date.parse(task.nextAt));
        expect(Number(row.anchor_at)).toBe(Date.parse(task.createdAt));
        createdTasks.push({
          id: task.id, title: variant.title, timing: variant.timing, intervalMs: variant.intervalMs,
          nextAt: task.nextAt, createdAt: task.createdAt,
        });
      }

      // Reopen each created task through the list and verify the form readback.
      await panel.getByRole("button", { name: "返回列表" }).click();
      for (const variant of variants) {
        await openTaskInPanel(panel, variant.title);
        await expect(panel.getByLabel("重复", { exact: true })).toHaveValue(
          variant.values.target === undefined ? "everyMinutes" : variant.values.repeat,
        );
        if (variant.values.repeat === "daily" || variant.values.repeat === "weekly") {
          await expect(panel.getByLabel("时间", { exact: true })).toHaveValue("08:30");
        }
        if (variant.values.repeat === "weekly") {
          await expect(panel.getByLabel("星期", { exact: true })).toHaveValue("1");
        }
        if (variant.values.repeat === "cron") {
          await expect(panel.locator('input[placeholder*="*/5"]')).toHaveValue("*/5 * * * *");
        }
        if (variant.values.interval) {
          await expect(panel.locator("#automation-repeat-interval")).toHaveValue(variant.values.interval);
        }
        if (variant.timing.timezone) {
          await expect(panel.getByLabel("时区", { exact: true })).toHaveValue(variant.values.timezone);
        } else {
          await expect(panel.getByLabel("时区", { exact: true })).not.toHaveValue("");
        }
        await expect(panel.getByLabel("执行位置")).toHaveValue(variant.values.target);
        await panel.getByRole("button", { name: "返回列表" }).click();
      }

      // Rename only: no timing/target in PATCH, nextAt and anchor unchanged.
      const daily = createdTasks.find((task) => task.title.startsWith("每天-"))!;
      await openTaskInPanel(panel, daily.title);
      const renamedTitle = `每天改名-${suffix}`;
      const patchCountBefore = scheduleRequestsFor(captured, fixture!.sessionId).filter((r) => r.method === "PATCH").length;
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(renamedTitle);
      const renameResponse = await saveScheduleUi(client, panel, fixture!.sessionId, daily.id, () =>
        panel.getByRole("button", { name: "保存修改" }).click());
      expect(renameResponse.status, renameResponse.text).toBe(200);
      expect(renameResponse.body.title).toBe(renamedTitle);
      expect(renameResponse.body.nextAt).toBe(daily.nextAt);
      expect(renameResponse.body.timing).toEqual(daily.timing);
      expect(renameResponse.body.target).toBe("new");
      expect(Date.parse(renameResponse.body.createdAt)).toBe(Date.parse(daily.createdAt));
      const renamePatch = scheduleRequestsFor(captured, fixture!.sessionId)
        .filter((r) => r.method === "PATCH").slice(patchCountBefore).at(-1)!;
      expect(renamePatch.body).toMatchObject({ title: renamedTitle, action: "update" });
      expect(renamePatch.body).not.toHaveProperty("timing");
      expect(renamePatch.body).not.toHaveProperty("target");
      daily.title = renamedTitle;
      await expect(panel.locator(".automation-detail-title")).toHaveText(renamedTitle);

      // Changing only the target sends target and no timing.
      const everyTwoHours = createdTasks.find((task) => task.title.startsWith("每2小时-"))!;
      await openTaskInPanel(panel, everyTwoHours.title);
      await panel.getByLabel("执行位置").selectOption("new");
      const targetResponse = await saveScheduleUi(client, panel, fixture!.sessionId, everyTwoHours.id, () =>
        panel.getByRole("button", { name: "保存修改" }).click());
      expect(targetResponse.status, targetResponse.text).toBe(200);
      expect(targetResponse.body.target).toBe("new");
      expect(targetResponse.body.timing).toEqual(everyTwoHours.timing);
      expect(targetResponse.body.nextAt).toBe(everyTwoHours.nextAt);
      const targetPatch = lastScheduleRequest(captured, fixture!.sessionId, "PATCH")!;
      expect(targetPatch.body).toMatchObject({ target: "new", action: "update" });
      expect(targetPatch.body).not.toHaveProperty("timing");
      await panel.getByRole("button", { name: "返回列表" }).click();

      // everyHours / everyDays: move next_at due, one real delivery, anchor-aligned slot.
      for (const intervalTask of [everyTwoHours, createdTasks.find((task) => task.title.startsWith("每3天-"))!]) {
        const before = await readHistory(client, fixture!.sessionId, intervalTask.id);
        const movedDueAt = await moveNextAtDue(dataDir, intervalTask.id);
        const delivered = await waitForDelivery(client, fixture!.sessionId, intervalTask.id, before.length + 1, 90_000);
        expect(delivered.history).toHaveLength(before.length + 1);
        const entry = delivered.history.find((row) => row.dueAt === movedDueAt)!;
        const expectedTarget = intervalTask.title.startsWith("每2小时") ? "new" : "new_once";
        expect(entry).toMatchObject({ state: "delivered", target: expectedTarget, dueAt: movedDueAt });
        expect(entry.runId).toBeTruthy();
        const runSessionId = String(entry.targetSessionId ?? fixture!.sessionId);
        const run = await waitForRunTerminal(client, runSessionId, entry.runId, 90_000);
        expect(run?.prompt).toBe(intervalTask.title.startsWith("每2小时") ? `每2小时内容-${suffix}` : `每3天内容-${suffix}`);
        const configInteractions = await withCatalogDb(dataDir, (db) => {
          const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='configuration_requests_v2'").get();
          if (!table) return [];
          return (db.prepare("SELECT record_json FROM configuration_requests_v2 WHERE session_id = ?").all(runSessionId) as any[])
            .map((row) => {
              const record = JSON.parse(String(row.record_json));
              return { capabilityId: record.view?.capabilityId, state: record.view?.state, runId: record.view?.runId, input: record.input };
            });
        });
        expect(run?.status, JSON.stringify({
          id: run?.id, status: run?.status, error: run?.error, blockedReason: run?.blockedReason,
          configurationWait: run?.configurationWait, configurationCheckpoint: run?.configurationCheckpoint,
          scheduleDelivery: run?.scheduleDelivery, sessionId: runSessionId,
          modelId: (await readSessionDetail(client, runSessionId)).modelId,
          configInteractions,
        })).toBe("completed");
        const now = Date.now();
        const anchor = Date.parse(intervalTask.createdAt);
        const expectedStep = anchor + Math.max(1, Math.floor((now - anchor) / intervalTask.intervalMs) + 1) * intervalTask.intervalMs;
        expect(Date.parse(delivered.task.nextAt)).toBe(expectedStep);
        expect(Date.parse(delivered.task.nextAt)).toBeGreaterThan(Date.parse(movedDueAt));
        if (!real) await waitForPersistedAssistant(client, runSessionId, replyText, 60_000);
        else {
          await expect.poll(async () => (await readSessionDetail(client, runSessionId)).messages?.some((message: any) => message.role === "assistant" && String(message.content ?? "").trim() !== ""), { timeout: 60_000 }).toBe(true);
        }
      }

      // Pause keeps zero deliveries even if a stale next_at is forced due.
      const pauseTarget = everyTwoHours;
      const paused = await packagedApi(client, schedulePath(fixture!.sessionId, pauseTarget.id), {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: (await readSchedule(client, fixture!.sessionId, pauseTarget.id)).updatedAt },
      });
      expect(paused.status, paused.text).toBe(200);
      expect(paused.body.state).toBe("paused");
      expect(paused.body.nextAt).toBeUndefined();
      const pausedHistory = await readHistory(client, fixture!.sessionId, pauseTarget.id);
      await moveNextAtDue(dataDir, pauseTarget.id);
      await delay(4_000);
      expect(await readHistory(client, fixture!.sessionId, pauseTarget.id)).toHaveLength(pausedHistory.length);

      // Arbitrary IANA timezone accepted by the API and echoed by the form.
      const ianaTitle = `任意时区-${suffix}`;
      const iana = await createScheduleApi(client, fixture!.sessionId, {
        title: ianaTitle, prompt: "iana", cron: "0 9 * * *", timezone: "Pacific/Kiritimati", target: "this_session",
      });
      expect(iana.status, iana.text).toBe(201);
      expect(iana.body.timing).toMatchObject({ kind: "cron", expression: "0 9 * * *", timezone: "Pacific/Kiritimati" });
      scheduleIds.push(iana.body.id);

      // Tool-generated creation entry (REQ-01) when a real model is available.
      await closeAutomationPanel(win);
      let toolTitle = "";
      let toolTaskId: string | undefined;
      if (real) {
        const setAsk = await packagedApi(client, sessionPath(fixture!.sessionId), { method: "PATCH", data: { approvalMode: "ask_for_dangerous" } });
        expect(setAsk.status, setAsk.text).toBe(200);
        toolTitle = `工具创建-${suffix}`;
        const toolPrompt = `Reply with exactly TOOL-${suffix} and nothing else.`;
        await seedAssistantTurn(client, fixture, modelProfileId, `Reply with exactly TOOL-${suffix} and nothing else.`, `TOOL-${suffix}`);
        const beforeRunIds = new Set((await readRuns(client, fixture!.sessionId)).map((run) => run.id));
        await sendUiPrompt(client,
          `Use the schedule_create tool exactly once with these exact fields: {"title":${JSON.stringify(toolTitle)},"prompt":${JSON.stringify(toolPrompt)},"target":"this_session","every_seconds":60}. Do not change any field. After the tool succeeds, reply with one short sentence.`,
          { waitForRun: false, modelProfileId });
        const card = win.locator(".permission-card").first();
        await expect(card).toBeVisible({ timeout: 120_000 });
        const pendingRequests = await readPermissionRequests(client, fixture!.sessionId);
        expect(pendingRequests.some((request) => String(request.state) === "pending" || request.state === undefined)).toBe(true);
        await card.getByRole("button", { name: "仅允许一次" }).click();
        const toolRun = await waitUntil(async () => {
          const runs = await readRuns(client, fixture!.sessionId);
          return runs.find((run) => !beforeRunIds.has(run.id));
        }, (run) => Boolean(run && ["completed", "failed", "cancelled", "interrupted"].includes(run.status)), 240_000, 1_500);
        expect(toolRun?.status, toolRun?.error).toBe("completed");
        const tasksAfterTool = await listSchedules(client, fixture!.sessionId);
        const toolTasks = tasksAfterTool.schedules.filter((task) => task.title === toolTitle);
        expect(toolTasks).toHaveLength(1);
        toolTaskId = String(toolTasks[0].id);
        scheduleIds.push(toolTaskId!);
        expect(toolTasks[0].timing).toMatchObject({ kind: "every", expression: "60", intervalSeconds: 60 });
        expect(toolTasks[0].prompt).toBe(toolPrompt);
        const decisions = await readPermissionRequests(client, fixture!.sessionId);
        expect(decisions.filter((request) => request.resource === `schedule:create:${fixture!.sessionId}`)).toHaveLength(1);
        await expect(win.locator(".schedule-task-card").filter({ hasText: toolTitle })).toHaveCount(1, { timeout: 45_000 });
        const anchorText = await win.locator(".schedule-create-card-row").filter({ hasText: toolTitle }).evaluate((element) => {
          let previous = element.previousElementSibling;
          for (let depth = 0; previous && depth < 3; depth += 1) {
            if (previous.classList.contains("message") && previous.classList.contains("assistant")) return previous.textContent ?? "";
            previous = previous.previousElementSibling;
          }
          return "";
        });
        expect(anchorText.trim().length).toBeGreaterThan(0);
        const toolPanel = await openSchedulePanelFromCard(win, toolTitle);
        await expect(toolPanel.getByLabel("执行位置")).toHaveValue("this_session");
        await expect(toolPanel.locator("textarea")).toHaveValue(toolPrompt);
        await expect(toolPanel.locator(".automation-detail-subtitle")).toContainText("下次运行");
        const apiToolTask = await readSchedule(client, fixture!.sessionId, toolTaskId!);
        const sqlToolTask = await scheduleRow(dataDir, toolTaskId!);
        expect(sqlToolTask.title).toBe(apiToolTask.title);
        expect(Number(sqlToolTask.next_at)).toBe(Date.parse(apiToolTask.nextAt));
        const renamedTool = `工具改名-${suffix}`;
        await toolPanel.locator('input[placeholder*="每 5 分钟"]').fill(renamedTool);
        const toolRename = await saveScheduleUi(client, toolPanel, fixture!.sessionId, toolTaskId!, () =>
          toolPanel.getByRole("button", { name: "保存修改" }).click());
        expect(toolRename.status, toolRename.text).toBe(200);
        expect(toolRename.body.timing).toEqual(apiToolTask.timing);
        expect(toolRename.body.nextAt).toBe(apiToolTask.nextAt);
        expect(Date.parse(toolRename.body.createdAt)).toBe(Date.parse(apiToolTask.createdAt));
        await toolPanel.getByRole("button", { name: "更多操作" }).click();
        const menuDelete = toolPanel.getByRole("menuitem", { name: /删除/ });
        await menuDelete.click();
        await expect(menuDelete).toContainText("再按一次删除");
        const deleteResponsePromise = win.waitForResponse((response) => response.request().method() === "DELETE"
          && new URL(response.url()).pathname === schedulePath(fixture!.sessionId, toolTaskId!), { timeout: 30_000 });
        await menuDelete.click();
        expect((await deleteResponsePromise).status()).toBe(200);
        await expect.poll(async () => (await packagedApi(client, schedulePath(fixture!.sessionId, toolTaskId!))).status).toBe(404);
        scheduleIds.splice(scheduleIds.indexOf(toolTaskId!), 1);
        await expect(win.locator(".schedule-task-card").filter({ hasText: toolTitle })).toContainText("已删除", { timeout: 45_000 });
        await expect(win.locator(".schedule-task-card").filter({ hasText: toolTitle }).locator("button")).toHaveCount(0);
        await win.reload({ waitUntil: "domcontentloaded" });
        await expect(win.locator(".schedule-task-card").filter({ hasText: toolTitle })).toContainText("已删除", { timeout: 45_000 });
      } else {
        annotateBlocked(info, "WIN-01/REQ-01 real-model schedule_create permission-card subitem requires E2E_LLM_*");
      }

      // Delete a panel-created task through the list and keep its card deleted.
      const deleteTarget = createdTasks.find((task) => task.title.startsWith("Cron-"))!;
      await win.reload({ waitUntil: "domcontentloaded" });
      const deletePanel = await openSchedulePanelFromCard(win, seedTitle);
      await deletePanel.getByRole("button", { name: "返回列表" }).click();
      const deleteCard = deletePanel.locator(".automation-card").filter({ hasText: deleteTarget.title });
      await deleteCard.getByRole("button", { name: "删除", exact: true }).click();
      await deleteCard.getByRole("button", { name: `再按一次删除「${deleteTarget.title}」` }).click();
      await expect.poll(async () => (await packagedApi(client, schedulePath(fixture!.sessionId, deleteTarget.id))).status).toBe(404);
      scheduleIds.splice(scheduleIds.indexOf(deleteTarget.id), 1);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".schedule-task-card").filter({ hasText: deleteTarget.title })).toContainText("已删除", { timeout: 45_000 });

      // Restart the exact same userData/dataDir and verify persisted state.
      const snapshot = [];
      for (const id of scheduleIds) {
        snapshot.push({
          id,
          task: await readSchedule(client, fixture!.sessionId, id),
          row: await scheduleRow(dataDir, id),
          history: await readHistory(client, fixture!.sessionId, id),
          runs: (await readRuns(client, fixture!.sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === id),
        });
      }
      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(3_000);
      for (const entry of snapshot) {
        const task = await readSchedule(restarted, fixture!.sessionId, entry.id);
        const row = await scheduleRow(dataDir, entry.id);
        const history = await readHistory(restarted, fixture!.sessionId, entry.id);
        const runs = (await readRuns(restarted, fixture!.sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === entry.id);
        expect(task.state).toBe(entry.task.state);
        expect(task.nextAt).toBe(entry.task.nextAt);
        expect(task.timing).toEqual(entry.task.timing);
        expect(task.target).toBe(entry.task.target);
        expect(task.title).toBe(entry.task.title);
        expect(Number(row.next_at)).toBe(Number(entry.row.next_at));
        expect(row.state).toBe(entry.row.state);
        expect(history).toEqual(entry.history);
        expect(runs.map((run) => run.id)).toEqual(entry.runs.map((run) => run.id));
      }
      await openM14Session(restarted, fixture);
      await expect(restarted.window.locator(".schedule-task-card").filter({ hasText: deleteTarget.title })).toContainText("已删除", { timeout: 45_000 });
      await expect(restarted.window.locator(".schedule-task-card").filter({ hasText: renamedTitle })).toContainText("每天", { timeout: 45_000 });
      if (toolTitle) {
        await expect(restarted.window.locator(".schedule-task-card").filter({ hasText: toolTitle })).toContainText("已删除", { timeout: 45_000 });
      }
      expect(await readSchedule(restarted, fixture!.sessionId, daily.id).then((task) => task.title)).toBe(renamedTitle);
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) {
        for (const id of scheduleIds) await deleteM14Schedule(client, fixture!.sessionId, id);
        await deleteM14Project(client, fixture);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });


  /**
   * E2E-META
   * Purpose: Scheduled-task editing lifecycle: abandon/reload, multi-tab, external delete, after/rrule compatibility and pause/resume/delete/ended transitions.
   * Steps:
   *   1. Open the automation panel, abandon and reload unsaved timing/timezone/target edits and verify no write was sent.
   *   2. Keep unsaved edits across refresh, handle external edits/deletes, and verify after/rrule timing is retained (including a strict rrule timezone check).
   *   3. Pause/resume/delete with idempotency, arm cancellation and ended-state refusals; verify SQLite consistency.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite fixture.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */

  /**
   * E2E-META
   * Purpose: Server and form boundaries for scheduled tasks inside the installed Windows client.
   * Steps:
   *   1. Drive the installer-embedded API/SQLite through title, prompt, interval, Cron, timezone, target, pagination, 404, and quota boundaries.
   *   2. Show server 400/409/404 failures in the automation panel without losing the form; confirm no 500s and no dirty rows.
   *   3. Verify the fixed timezone select and arbitrary IANA timezone readback.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite fixture.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */
  test("E2E-M14-WIN-03: form and embedded API/SQLite boundaries, pagination, 404/409 and quota", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupStubClient(info, "WIN-03");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixtureA: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let fixtureB: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    const scheduleIds: Array<{ sessionId: string; id: string }> = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixtureA = await createM14ProjectSession(client, modelProfileId, `M14-WIN-03 面板 ${suffix}`);
      await seedAssistantTurn(client, fixtureA, modelProfileId, "Reply with READY.", replyText);
      fixtureB = await createM14ProjectSession(client, modelProfileId, `M14-WIN-03 边界 ${suffix}`);
      const boundarySession = fixtureB.sessionId;
      const base = schedulesPath(boundarySession);
      const create = (data: Record<string, unknown>) => createScheduleApi(client, boundarySession, data);
      const remove = async (id: string, updatedAt: string, expectedStatus = 200) => {
        const response = await packagedApi(client, `${base}/${encodeURIComponent(id)}?expectedUpdatedAt=${encodeURIComponent(updatedAt)}`, { method: "DELETE" });
        expect(response.status, response.text).toBe(expectedStatus);
        return response;
      };
      const totalNow = async () => (await listSchedules(client, boundarySession)).total;
      expect(await totalNow()).toBe(0);

      const okTitle = await create({ title: "T".repeat(120), prompt: "p", every_seconds: 60, target: "this_session" });
      expect(okTitle.status, okTitle.text).toBe(201);
      expect(okTitle.body.title).toBe("T".repeat(120));
      await remove(okTitle.body.id, okTitle.body.updatedAt);
      expect((await create({ title: "T".repeat(121), prompt: "p", every_seconds: 60 })).status).toBe(400);
      const blankTitle = await create({ title: "   ", prompt: "p", every_seconds: 60 });
      expect(blankTitle.status).toBe(400);
      expect(blankTitle.body.code).toBe("SCHEDULE_INVALID_INPUT");
      const collapsed = await create({ title: `a${" ".repeat(200)}b`, prompt: "p", every_seconds: 60 });
      expect(collapsed.status).toBe(201);
      expect(collapsed.body.title).toBe("a b");
      await remove(collapsed.body.id, collapsed.body.updatedAt);
      expect(await totalNow()).toBe(0);

      const okPrompt = await create({ title: "prompt max", prompt: "P".repeat(8_000), every_seconds: 60 });
      expect(okPrompt.status).toBe(201);
      expect(okPrompt.body.prompt).toBe("P".repeat(8_000));
      await remove(okPrompt.body.id, okPrompt.body.updatedAt);
      const longPrompt = await create({ title: "prompt long", prompt: "P".repeat(8_001), every_seconds: 60 });
      expect(longPrompt.status).toBe(400);
      expect(longPrompt.body.code).toBe("SCHEDULE_INVALID_INPUT");
      const blankPrompt = await create({ title: "prompt blank", prompt: "   ", every_seconds: 60 });
      expect(blankPrompt.status).toBe(400);
      expect(blankPrompt.body.code).toBe("SCHEDULE_INVALID_INPUT");

      const shortInterval = await create({ title: "short", prompt: "p", every_seconds: 59 });
      expect(shortInterval.status).toBe(400);
      expect(shortInterval.body.code).toBe("SCHEDULE_INTERVAL_TOO_SHORT");
      const shortAfter = await create({ title: "after short", prompt: "p", after_seconds: 59 });
      expect(shortAfter.status).toBe(400);
      expect(shortAfter.body.code).toBe("SCHEDULE_INTERVAL_TOO_SHORT");
      const fractional = await create({ title: "fraction", prompt: "p", every_seconds: 60.5 });
      expect(fractional.status).toBe(400);
      expect(fractional.body.code).toBe("SCHEDULE_INVALID_TIMING");
      const interval60 = await create({ title: "interval 60", prompt: "p", every_seconds: 60 });
      expect(interval60.status, interval60.text).toBe(201);
      expect(interval60.body.timing).toMatchObject({ kind: "every", expression: "60", intervalSeconds: 60 });

      for (const limit of ["0", "51", "abc"]) {
        const response = await packagedApi(client, `${base}/${interval60.body.id}/history?limit=${limit}`);
        expect(response.status).toBe(400);
        expect(response.body.code).toBe("SCHEDULE_INVALID_INPUT");
      }
      expect((await packagedApi(client, `${base}/${interval60.body.id}/history?limit=1`)).status).toBe(200);
      expect((await packagedApi(client, `${base}/${interval60.body.id}/history?limit=50`)).status).toBe(200);
      for (const query of ["limit=0", "limit=101", "offset=-1", "limit=abc"]) {
        const response = await packagedApi(client, `${base}?${query}`);
        expect(response.status).toBe(400);
        expect(response.body.code).toBe("SCHEDULE_INVALID_INPUT");
      }
      expect((await packagedApi(client, `${base}?limit=100&offset=0`)).status).toBe(200);
      expect((await packagedApi(client, "/api/sessions/no-such-m14-session/schedules")).status).toBe(404);
      const missing = await packagedApi(client, `${base}/missing-m14-task`);
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe("SCHEDULE_NOT_FOUND");
      const missingPatch = await packagedApi(client, `${base}/missing-m14-task`, { method: "PATCH", data: { action: "pause" } });
      expect(missingPatch.status).toBe(404);
      const missingDelete = await packagedApi(client, `${base}/missing-m14-task`, { method: "DELETE" });
      expect(missingDelete.status).toBe(404);
      await remove(interval60.body.id, interval60.body.updatedAt);

      for (const bad of [
        { cron: "0 0 1 1 * *", timezone: "UTC" },
        { cron: "61 25 * * *", timezone: "UTC" },
        { cron: "0 9 * * *" },
        { cron: "0 9 * * *", timezone: "" },
        { cron: "0 9 * * *", timezone: "Mars/Olympus" },
      ]) {
        const response = await create({ title: "bad cron", prompt: "p", ...bad });
        expect(response.status, JSON.stringify(bad)).toBe(400);
        expect(response.body.code).toBe("SCHEDULE_INVALID_TIMING");
      }
      expect((await create({ title: "bad target", prompt: "p", every_seconds: 60, target: "somewhere" })).body.code).toBe("SCHEDULE_INVALID_TARGET");
      expect((await create({ title: "no timing", prompt: "p" })).body.code).toBe("SCHEDULE_INVALID_TIMING");
      const iana = await create({ title: "kiritimati", prompt: "p", cron: "0 9 * * *", timezone: "Pacific/Kiritimati" });
      expect(iana.status, iana.text).toBe(201);
      expect(iana.body.timing).toMatchObject({ kind: "cron", expression: "0 9 * * *", timezone: "Pacific/Kiritimati" });
      await remove(iana.body.id, iana.body.updatedAt);
      expect(await totalNow()).toBe(0);

      // Quota: 10 active/paused fit, the 11th is refused, pausing still counts, deleting frees one.
      const quotaIds: string[] = [];
      for (let index = 0; index < 10; index += 1) {
        const response = await create({ title: `quota ${index + 1}`, prompt: "p", every_seconds: 3600 });
        expect(response.status, response.text).toBe(201);
        quotaIds.push(response.body.id);
        scheduleIds.push({ sessionId: boundarySession, id: response.body.id });
      }
      const eleventh = await create({ title: "quota 11", prompt: "p", every_seconds: 60 });
      expect(eleventh.status).toBe(409);
      expect(eleventh.body.code).toBe("SCHEDULE_QUOTA_EXCEEDED");
      expect(await totalNow()).toBe(10);
      const pausedFirst = await packagedApi(client, `${base}/${quotaIds[0]}`, {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: (await readSchedule(client, boundarySession, quotaIds[0]!)).updatedAt },
      });
      expect(pausedFirst.status).toBe(200);
      expect((await create({ title: "quota 11 paused", prompt: "p", every_seconds: 60 })).status).toBe(409);
      await remove(quotaIds[0]!, pausedFirst.body.updatedAt);
      scheduleIds.splice(scheduleIds.findIndex((entry) => entry.id === quotaIds[0]), 1);
      const afterFree = await create({ title: "quota 11 freed", prompt: "p", every_seconds: 60 });
      expect(afterFree.status, afterFree.text).toBe(201);
      scheduleIds.push({ sessionId: boundarySession, id: afterFree.body.id });
      expect(await totalNow()).toBe(10);
      expect(await scheduleSessionRows(dataDir, boundarySession)).toHaveLength(10);

      // Panel UI: server errors surface in .automation-error and keep the form.
      const seedTitle = `表单入口-${suffix}`;
      const seed = await createScheduleApi(client, fixtureA.sessionId, { title: seedTitle, prompt: "seed", every_seconds: 3600, target: "this_session" });
      expect(seed.status, seed.text).toBe(201);
      scheduleIds.push({ sessionId: fixtureA.sessionId, id: seed.body.id });
      const ianaUiTitle = `任意时区UI-${suffix}`;
      const ianaUi = await createScheduleApi(client, fixtureA.sessionId, {
        title: ianaUiTitle, prompt: "iana ui", cron: "0 9 * * *", timezone: "Pacific/Kiritimati", target: "this_session",
      });
      expect(ianaUi.status, ianaUi.text).toBe(201);
      scheduleIds.push({ sessionId: fixtureA.sessionId, id: ianaUi.body.id });
      await packagedApi(client, schedulePath(fixtureA.sessionId, ianaUi.body.id), {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: ianaUi.body.updatedAt },
      });
      await openM14Session(client, fixtureA);
      const responses: Array<{ status: number; path: string }> = [];
      win.on("response", (response) => {
        const path = new URL(response.url()).pathname;
        if (path.includes("/schedules")) responses.push({ status: response.status(), path });
      });
      const panel = await openSchedulePanelFromCard(win, seedTitle);
      const timezoneOptions = await panel.getByLabel("时区", { exact: true }).locator("option")
        .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
      expect(timezoneOptions.every((value) => value.trim() !== "")).toBe(true);
      for (const fixed of ["Asia/Shanghai", "UTC", "Europe/London", "America/New_York"]) expect(timezoneOptions).toContain(fixed);
      await panel.getByRole("button", { name: "返回列表" }).click();
      await openTaskInPanel(panel, ianaUiTitle);
      await expect(panel.getByLabel("时区", { exact: true })).toHaveValue("Pacific/Kiritimati");
      await panel.getByRole("button", { name: "返回列表" }).click();

      // 400 title length through the real UI.
      await panel.getByRole("button", { name: "新建定时任务" }).click();
      await panel.locator('input[placeholder*="每 5 分钟"]').fill("T".repeat(121));
      await panel.locator("textarea").fill("标题过长");
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      const error = panel.locator(".automation-error[role=alert]");
      await expect(error).toContainText("title must contain 1-120 characters");
      await expect(panel.locator('input[placeholder*="每 5 分钟"]')).toHaveValue("T".repeat(121));
      await expect(panel.locator("textarea")).toHaveValue("标题过长");
      expect((await listSchedules(client, fixtureA.sessionId)).total).toBe(2);

      // 400 short interval through the real UI.
      const intervalTitle = `短间隔-${suffix}`;
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(intervalTitle);
      await panel.locator("textarea").fill("短间隔内容");
      await panel.getByLabel("重复", { exact: true }).selectOption("everyMinutes");
      await panel.locator("#automation-repeat-interval").fill("0.5");
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(error).toContainText("interval must be at least 60 seconds");
      await expect(panel.locator('input[placeholder*="每 5 分钟"]')).toHaveValue(intervalTitle);
      expect((await listSchedules(client, fixtureA.sessionId)).total).toBe(2);
      await panel.locator("#automation-repeat-interval").fill("1");
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(panel.locator(".automation-detail-title")).toHaveText(intervalTitle, { timeout: 30_000 });
      const intervalTask = (await listSchedules(client, fixtureA.sessionId)).schedules.find((t) => t.title === intervalTitle);
      scheduleIds.push({ sessionId: fixtureA.sessionId, id: intervalTask.id });

      // 400 invalid cron through the real UI.
      await panel.getByRole("button", { name: "新建定时任务" }).click();
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(`非法Cron-${suffix}`);
      await panel.locator("textarea").fill("Cron内容");
      await panel.getByLabel("重复", { exact: true }).selectOption("cron");
      await panel.locator('input[placeholder*="*/5"]').fill("61 25 * * *");
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(error).toContainText(/cron/i);
      expect((await listSchedules(client, fixtureA.sessionId)).total).toBe(3);
      await panel.locator(".automation-window-tab.is-active .automation-tab-close").click();
      await expect(panel.locator(".automation-detail-title")).toHaveText(intervalTitle, { timeout: 15_000 });

      // Top up to the quota through the API, then show the 409 in the UI, free one and retry.
      const existing = (await listSchedules(client, fixtureA.sessionId)).schedules;
      for (let index = existing.length; index < 10; index += 1) {
        const filled = await createScheduleApi(client, fixtureA.sessionId, {
          title: `配额填充-${index + 1}-${suffix}`, prompt: "fill", every_seconds: 3600, target: "this_session",
        });
        expect(filled.status, filled.text).toBe(201);
        scheduleIds.push({ sessionId: fixtureA.sessionId, id: filled.body.id });
      }
      await panel.getByRole("button", { name: "新建定时任务" }).click();
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(`超配额-${suffix}`);
      await panel.locator("textarea").fill("配额内容");
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(error).toContainText("At most 10 active scheduled tasks per Agent");
      await expect(panel.locator('input[placeholder*="每 5 分钟"]')).toHaveValue(`超配额-${suffix}`);
      expect((await listSchedules(client, fixtureA.sessionId)).total).toBe(10);
      const freed = scheduleIds.find((entry) => entry.sessionId === fixtureA!.sessionId && entry.id !== seed.body.id && entry.id !== ianaUi.body.id)!;
      const freedTask = await readSchedule(client, fixtureA.sessionId, freed.id);
      const freedResponse = await packagedApi(client, schedulePath(fixtureA.sessionId, freed.id), {
        method: "DELETE", data: { expectedUpdatedAt: freedTask.updatedAt },
      });
      expect(freedResponse.status, freedResponse.text).toBe(200);
      scheduleIds.splice(scheduleIds.indexOf(freed), 1);
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(panel.locator(".automation-detail-title")).toHaveText(`超配额-${suffix}`, { timeout: 30_000 });
      const quotaTask = (await listSchedules(client, fixtureA.sessionId)).schedules.find((t) => t.title === `超配额-${suffix}`);
      scheduleIds.push({ sessionId: fixtureA.sessionId, id: quotaTask.id });
      expect((await listSchedules(client, fixtureA.sessionId)).total).toBe(10);

      // 404 external deletion shown through pause/delete actions.
      await panel.getByRole("button", { name: "返回列表" }).click();
      const goneTitle = `外部已删-${suffix}`;
      const goneCreated = await createScheduleApi(client, fixtureA.sessionId, {
        title: goneTitle, prompt: "gone", every_seconds: 3600, target: "this_session",
      });
      // Free a slot first because the session is at quota; use the seed as the deleted one.
      expect(goneCreated.status).toBe(409);
      const seedNow = await readSchedule(client, fixtureA.sessionId, seed.body.id);
      const seedDelete = await packagedApi(client, schedulePath(fixtureA.sessionId, seed.body.id), {
        method: "DELETE", data: { expectedUpdatedAt: seedNow.updatedAt },
      });
      expect(seedDelete.status).toBe(200);
      scheduleIds.splice(scheduleIds.findIndex((entry) => entry.id === seed.body.id), 1);
      const createdGone = await createScheduleApi(client, fixtureA.sessionId, {
        title: goneTitle, prompt: "gone", every_seconds: 3600, target: "this_session",
      });
      expect(createdGone.status, createdGone.text).toBe(201);
      scheduleIds.push({ sessionId: fixtureA.sessionId, id: createdGone.body.id });
      await expect(panel.locator(".automation-card").filter({ hasText: goneTitle })).toHaveCount(1, { timeout: 15_000 });
      await openTaskInPanel(panel, goneTitle);
      const goneNow = await readSchedule(client, fixtureA.sessionId, createdGone.body.id);
      const externalDelete = await packagedApi(client, schedulePath(fixtureA.sessionId, createdGone.body.id), {
        method: "DELETE", data: { expectedUpdatedAt: goneNow.updatedAt },
      });
      expect(externalDelete.status).toBe(200);
      scheduleIds.splice(scheduleIds.findIndex((entry) => entry.id === createdGone.body.id), 1);
      await panel.getByRole("button", { name: "更多操作" }).click();
      await panel.getByRole("menuitem", { name: "暂停", exact: true }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText("Scheduled task not found");
      await expect.poll(async () => (await packagedApi(client, schedulePath(fixtureA!.sessionId, createdGone.body.id))).status).toBe(404);
      expect(responses.filter((entry) => entry.status >= 500)).toEqual([]);
    } finally {
      if (fixtureA || fixtureB) {
        for (const entry of scheduleIds) await deleteM14Schedule(client, entry.sessionId, entry.id);
        if (fixtureA) await deleteM14Project(client, fixtureA);
        if (fixtureB) await deleteM14Project(client, fixtureB);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Double-click idempotency, concurrent quota creation and stale expectedUpdatedAt conflicts on the installed client.
   * Steps:
   *   1. Double-click create/save/pause/resume/delete and verify one effective request and one state change.
   *   2. Race two POSTs near quota (one 409), two PATCHes with the same old version (one 200/one 409), and retry via the UI.
   *   3. Verify repeated pause/DELETE invariants and SQLite row/version consistency.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite fixture.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */
  test("E2E-M14-WIN-04: double-click idempotency, quota race and stale version conflicts", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupStubClient(info, "WIN-04");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let quotaFixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    const scheduleIds: Array<{ sessionId: string; id: string }> = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-04 会话 ${suffix}`);
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const seedTitle = `入口-${suffix}`;
      const seed = await createScheduleApi(client, fixture.sessionId, { title: seedTitle, prompt: "seed", every_seconds: 3600, target: "this_session" });
      scheduleIds.push({ sessionId: fixture.sessionId, id: seed.body.id });
      const captured = captureWindowRequests(win);
      const panel = await openSchedulePanelFromCard(win, seedTitle);

      // Double-click create -> one POST and one task.
      const createdTitle = `双击创建-${suffix}`;
      await panel.getByRole("button", { name: "新建定时任务" }).click();
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(createdTitle);
      await panel.locator("textarea").fill("双击创建内容");
      await panel.getByLabel("重复", { exact: true }).selectOption("everyMinutes");
      await panel.locator("#automation-repeat-interval").fill("1");
      await panel.getByRole("button", { name: "创建任务", exact: true }).dblclick();
      await expect(panel.locator(".automation-detail-title")).toHaveText(createdTitle, { timeout: 30_000 });
      await expect.poll(async () => (await listSchedules(client, fixture!.sessionId)).schedules.filter((t: any) => t.title === createdTitle).length).toBe(1);
      const createPosts = scheduleRequestsFor(captured, fixture.sessionId).filter((r) => r.method === "POST");
      expect(createPosts).toHaveLength(1);
      const created = (await listSchedules(client, fixture.sessionId)).schedules.find((t: any) => t.title === createdTitle);
      scheduleIds.push({ sessionId: fixture.sessionId, id: created.id });
      expect(created.state).toBe("active");

      // Double-click save -> one PATCH success and one version bump.
      const savedTitle = `双击保存-${suffix}`;
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(savedTitle);
      const patchBefore = scheduleRequestsFor(captured, fixture.sessionId).filter((r) => r.method === "PATCH").length;
      await panel.getByRole("button", { name: "保存修改" }).dblclick();
      await expect.poll(async () => (await readSchedule(client, fixture!.sessionId, created.id)).title).toBe(savedTitle);
      await delay(500);
      const afterSave = await readSchedule(client, fixture.sessionId, created.id);
      expect(Date.parse(afterSave.updatedAt)).toBeGreaterThan(Date.parse(created.updatedAt));
      expect(scheduleRequestsFor(captured, fixture.sessionId).filter((r) => r.method === "PATCH").length).toBe(patchBefore + 1);

      // Double-click pause and resume -> one action and one state transition each.
      await panel.getByRole("button", { name: "返回列表" }).click();
      const card = () => panel.locator(".automation-card").filter({ hasText: savedTitle });
      const pausePatchesBefore = scheduleRequestsFor(captured, fixture.sessionId)
        .filter((r) => r.method === "PATCH" && (r.body as any)?.action === "pause").length;
      await card().getByRole("button", { name: "暂停", exact: true }).dblclick();
      await expect.poll(async () => (await readSchedule(client, fixture!.sessionId, created.id)).state).toBe("paused");
      await delay(500);
      expect(scheduleRequestsFor(captured, fixture.sessionId)
        .filter((r) => r.method === "PATCH" && (r.body as any)?.action === "pause").length).toBe(pausePatchesBefore + 1);
      const resumePatchesBefore = scheduleRequestsFor(captured, fixture.sessionId)
        .filter((r) => r.method === "PATCH" && (r.body as any)?.action === "resume").length;
      await card().getByRole("button", { name: "恢复", exact: true }).dblclick();
      await expect.poll(async () => (await readSchedule(client, fixture!.sessionId, created.id)).state).toBe("active");
      await delay(500);
      expect(scheduleRequestsFor(captured, fixture.sessionId)
        .filter((r) => r.method === "PATCH" && (r.body as any)?.action === "resume").length).toBe(resumePatchesBefore + 1);

      // Double-click delete confirm -> one DELETE and no leftover row.
      await card().getByRole("button", { name: "删除", exact: true }).click();
      await card().getByRole("button", { name: `再按一次删除「${savedTitle}」` }).dblclick();
      await expect.poll(async () => (await packagedApi(client, schedulePath(fixture!.sessionId, created.id))).status).toBe(404);
      await delay(500);
      expect(scheduleRequestsFor(captured, fixture.sessionId).filter((r) => r.method === "DELETE")).toHaveLength(1);
      scheduleIds.splice(scheduleIds.findIndex((entry) => entry.id === created.id), 1);
      expect(await scheduleRow(dataDir, created.id)).toBeUndefined();

      // Stale expectedUpdatedAt through the UI: 409 keeps the draft, refresh + retry succeeds.
      await openTaskInPanel(panel, seedTitle);
      const draft = `我的修改-${suffix}`;
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(draft);
      const externalTitle = `另一窗口修改-${suffix}`;
      const external = await packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), {
        method: "PATCH", data: { title: externalTitle, expectedUpdatedAt: seed.body.updatedAt, action: "update" },
      });
      expect(external.status, external.text).toBe(200);
      await panel.getByRole("button", { name: "保存修改" }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText("The scheduled task changed since it was read; reload it and retry");
      await expect(panel.locator('input[placeholder*="每 5 分钟"]')).toHaveValue(draft);
      expect((await readSchedule(client, fixture.sessionId, seed.body.id)).title).toBe(externalTitle);
      await panel.getByRole("button", { name: "刷新" }).click();
      await expect(panel.locator(".automation-error")).toHaveCount(0);
      await expect(panel.locator('input[placeholder*="每 5 分钟"]')).toHaveValue(draft);
      const retryResponse = await saveScheduleUi(client, panel, fixture.sessionId, seed.body.id, () =>
        panel.getByRole("button", { name: "保存修改" }).click());
      expect(retryResponse.status, retryResponse.text).toBe(200);
      expect(retryResponse.body.title).toBe(draft);
      expect(Date.parse(retryResponse.body.updatedAt)).toBeGreaterThan(Date.parse(external.body.updatedAt));
      await panel.getByRole("button", { name: "返回列表" }).click();

      // Two PATCHes with the same old version: one wins, one 409, no lost update; loser retries after refresh.
      const original = await readSchedule(client, fixture.sessionId, seed.body.id);
      const [raceA, raceB] = await Promise.all([
        packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), {
          method: "PATCH", data: { title: `并发甲-${suffix}`, expectedUpdatedAt: original.updatedAt, action: "update" },
        }),
        packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), {
          method: "PATCH", data: { title: `并发乙-${suffix}`, expectedUpdatedAt: original.updatedAt, action: "update" },
        }),
      ]);
      expect([raceA.status, raceB.status].sort()).toEqual([200, 409]);
      const winner = raceA.status === 200 ? raceA : raceB;
      const loser = raceA.status === 409 ? raceA : raceB;
      expect(loser.body.code).toBe("SCHEDULE_CONFLICT");
      const afterRace = await readSchedule(client, fixture.sessionId, seed.body.id);
      expect(afterRace.title).toBe(winner.body.title);
      expect(Date.parse(afterRace.updatedAt)).toBeGreaterThan(Date.parse(original.updatedAt));
      const retryLoser = await packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), {
        method: "PATCH", data: { title: `冲突后重试-${suffix}`, expectedUpdatedAt: afterRace.updatedAt, action: "update" },
      });
      expect(retryLoser.status, retryLoser.text).toBe(200);
      expect(retryLoser.body.title).toBe(`冲突后重试-${suffix}`);

      // Concurrent quota race in a fresh session: 9 exist, two POSTs -> one 201, one 409.
      quotaFixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-04 配额 ${suffix}`);
      await seedAssistantTurn(client, quotaFixture, modelProfileId, "Reply with READY.", replyText);
      for (let index = 0; index < 9; index += 1) {
        const task = await createScheduleApi(client, quotaFixture.sessionId, {
          title: `并发配额-${index + 1}-${suffix}`, prompt: "quota", every_seconds: 3600, target: "this_session",
        });
        expect(task.status, task.text).toBe(201);
        scheduleIds.push({ sessionId: quotaFixture.sessionId, id: task.body.id });
      }
      const [quotaA, quotaB] = await Promise.all([
        createScheduleApi(client, quotaFixture.sessionId, { title: `配额甲-${suffix}`, prompt: "a", every_seconds: 3600, target: "this_session" }),
        createScheduleApi(client, quotaFixture.sessionId, { title: `配额乙-${suffix}`, prompt: "b", every_seconds: 3600, target: "this_session" }),
      ]);
      expect([quotaA.status, quotaB.status].sort()).toEqual([201, 409]);
      const rejected = quotaA.status === 409 ? quotaA : quotaB;
      expect(rejected.body.code).toBe("SCHEDULE_QUOTA_EXCEEDED");
      const accepted = quotaA.status === 201 ? quotaA : quotaB;
      scheduleIds.push({ sessionId: quotaFixture.sessionId, id: accepted.body.id });
      expect((await listSchedules(client, quotaFixture.sessionId)).total).toBe(10);
      expect(await scheduleSessionRows(dataDir, quotaFixture.sessionId)).toHaveLength(10);
      await openM14Session(client, quotaFixture);
      const quotaPanel = await openSchedulePanelFromCard(win, (await listSchedules(client, quotaFixture.sessionId)).schedules[0].title);
      await quotaPanel.getByRole("button", { name: "新建定时任务" }).click();
      await quotaPanel.locator('input[placeholder*="每 5 分钟"]').fill(`配额第11条-${suffix}`);
      await quotaPanel.locator("textarea").fill("quota error");
      await quotaPanel.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(quotaPanel.locator(".automation-error[role=alert]")).toContainText("At most 10 active scheduled tasks per Agent");
      expect((await listSchedules(client, quotaFixture.sessionId)).total).toBe(10);

      // Repeated pause idempotency and duplicate DELETE leave no side effects.
      const seedPaused = await packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: retryLoser.body.updatedAt },
      });
      expect(seedPaused.status).toBe(200);
      const againPause = await packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: seedPaused.body.updatedAt },
      });
      expect(againPause.status).toBe(200);
      expect(againPause.body.updatedAt).toBe(seedPaused.body.updatedAt);
      const firstDelete = await packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), {
        method: "DELETE", data: { expectedUpdatedAt: seedPaused.body.updatedAt },
      });
      expect(firstDelete.status).toBe(200);
      scheduleIds.splice(scheduleIds.findIndex((entry) => entry.id === seed.body.id), 1);
      const secondDelete = await packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), { method: "DELETE" });
      expect([404, 409]).toContain(secondDelete.status);
      expect(await scheduleRow(dataDir, seed.body.id)).toBeUndefined();
      expect(await deliveryRows(dataDir, seed.body.id)).toHaveLength(0);
    } finally {
      for (const entry of scheduleIds) await deleteM14Schedule(client, entry.sessionId, entry.id);
      if (fixture) await deleteM14Project(client, fixture);
      if (quotaFixture) await deleteM14Project(client, quotaFixture);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Scheduled-task dependency faults: route-injected 500/abort/timeout, retries and a full client restart on the same dataDir.
   * Steps:
   *   1. Fail list/history GETs and save/pause/delete requests via the Electron window route; verify errors keep old state and drafts.
   *   2. Recover and retry each operation exactly once; verify SQLite/API consistency.
   *   3. Restart the embedded stack on the same dataDir and verify persisted tasks and retried actions.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack, isolated SQLite fixture and window route faults.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */
  test("E2E-M14-WIN-05: list/save/history/pause/delete faults retain state and recover across restart", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupStubClient(info, "WIN-05");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    const scheduleIds: string[] = [];
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-05 会话 ${suffix}`);
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const seedTitle = `故障入口-${suffix}`;
      const seed = await createScheduleApi(client, fixture.sessionId, { title: seedTitle, prompt: "原始提示", every_seconds: 3600, target: "this_session" });
      expect(seed.status, seed.text).toBe(201);
      scheduleIds.push(seed.body.id);
      await waitForTaskCard(win, seedTitle);
      const fail = { list: false, create: false, patch: false, delete: false, history: false };
      const mode: { kind: "500" | "abort" } = { kind: "500" };
      const scheduleRoute = await installScheduleRoute(win, (request) => {
        const failing = request.method === "GET" && request.history ? fail.history
          : request.method === "GET" && request.id === undefined ? fail.list
            : request.method === "POST" ? fail.create
              : request.method === "PATCH" ? fail.patch
                : request.method === "DELETE" ? fail.delete : false;
        if (!failing) return undefined;
        if (mode.kind === "abort") return { abort: "failed" };
        return { status: 500, body: { error: "injected schedule 500" } };
      });

      // List GET failure shows an error and retains the initial task rather than forging an empty list.
      fail.list = true;
      let panel = await openSchedulePanelFromCard(win, seedTitle);
      await expect(panel.locator(".automation-error[role=alert]")).toBeVisible({ timeout: 15_000 });
      await expect(panel.locator(".automation-error[role=alert]")).not.toHaveText("");
      await expect(panel.locator(".automation-detail-title")).toHaveText(seedTitle);
      fail.list = false;
      await panel.getByRole("button", { name: "刷新" }).click();
      await expect(panel.locator(".automation-error")).toHaveCount(0);
      await panel.getByRole("button", { name: "返回列表" }).click();
      await expect(panel.locator(".automation-card").filter({ hasText: seedTitle })).toHaveCount(1);

      const tasksBefore = await scheduleSessionRows(dataDir, fixture.sessionId);
      // Save/create 500 then abort: form and draft retained, no row written; retry writes exactly one.
      await panel.getByRole("button", { name: "新建定时任务" }).click();
      const createTitle = `失败后重试-${suffix}`;
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(createTitle);
      await panel.locator("textarea").fill("故障创建内容");
      fail.create = true;
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText("injected schedule 500");
      await expect(panel.locator('input[placeholder*="每 5 分钟"]')).toHaveValue(createTitle);
      await expect(panel.locator("textarea")).toHaveValue("故障创建内容");
      expect(await scheduleSessionRows(dataDir, fixture.sessionId)).toHaveLength(tasksBefore.length);
      mode.kind = "abort";
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(panel.locator(".automation-error[role=alert]")).not.toHaveText("");
      await expect(panel.locator('input[placeholder*="每 5 分钟"]')).toHaveValue(createTitle);
      expect(await scheduleSessionRows(dataDir, fixture.sessionId)).toHaveLength(tasksBefore.length);
      fail.create = false;
      mode.kind = "500";
      const postResponsePromise = win.waitForResponse((response) => response.request().method() === "POST"
        && new URL(response.url()).pathname === schedulesPath(fixture!.sessionId));
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      expect((await postResponsePromise).status()).toBe(201);
      await expect(panel.locator(".automation-detail-title")).toHaveText(createTitle, { timeout: 30_000 });
      const created = (await listSchedules(client, fixture.sessionId)).schedules.find((t: any) => t.title === createTitle);
      scheduleIds.push(created.id);
      expect(await scheduleSessionRows(dataDir, fixture.sessionId)).toHaveLength(tasksBefore.length + 1);

      // Edit PATCH failures keep the draft and server value.
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(`${createTitle}-草稿`);
      await panel.locator("textarea").fill("草稿内容");
      fail.patch = true;
      await panel.getByRole("button", { name: "保存修改" }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText("injected schedule 500");
      await expect(panel.locator('input[placeholder*="每 5 分钟"]')).toHaveValue(`${createTitle}-草稿`);
      expect((await readSchedule(client, fixture.sessionId, created.id)).title).toBe(createTitle);
      mode.kind = "abort";
      await panel.getByRole("button", { name: "保存修改" }).click();
      await expect(panel.locator(".automation-error[role=alert]")).not.toHaveText("");
      expect((await readSchedule(client, fixture.sessionId, created.id)).title).toBe(createTitle);
      fail.patch = false;
      mode.kind = "500";
      const savedTitle = `${createTitle}-已保存`;
      await panel.locator('input[placeholder*="每 5 分钟"]').fill(savedTitle);
      const patchResponsePromise = win.waitForResponse((response) => response.request().method() === "PATCH"
        && new URL(response.url()).pathname === schedulePath(fixture!.sessionId, created.id));
      await panel.getByRole("button", { name: "保存修改" }).click();
      expect((await patchResponsePromise).status()).toBe(200);
      expect((await readSchedule(client, fixture.sessionId, created.id)).title).toBe(savedTitle);
      await expect(panel.locator(".automation-error")).toHaveCount(0);

      // History GET 500 shows an error without crashing; recovery reads history.
      fail.history = true;
      await panel.getByRole("tab", { name: "任务运行记录" }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText("injected schedule 500");
      await expect(panel.locator(".automation-hint")).toContainText("还没有运行记录");
      fail.history = false;
      await panel.getByRole("tab", { name: "规则" }).click();
      await panel.getByRole("tab", { name: "任务运行记录" }).click();
      await expect(panel.locator(".automation-error")).toHaveCount(0);
      await expect(panel.locator(".automation-hint")).toContainText("还没有运行记录");

      // Pause/resume/delete failures keep server state unchanged and can be retried.
      await panel.getByRole("button", { name: "返回列表" }).click();
      const card = () => panel.locator(".automation-card").filter({ hasText: savedTitle });
      fail.patch = true;
      await card().getByRole("button", { name: "暂停", exact: true }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText("injected schedule 500");
      expect((await readSchedule(client, fixture.sessionId, created.id)).state).toBe("active");
      mode.kind = "abort";
      await card().getByRole("button", { name: "暂停", exact: true }).click();
      await expect(panel.locator(".automation-error[role=alert]")).not.toHaveText("");
      expect((await readSchedule(client, fixture.sessionId, created.id)).state).toBe("active");
      fail.patch = false;
      mode.kind = "500";
      await card().getByRole("button", { name: "暂停", exact: true }).click();
      await expect.poll(async () => (await readSchedule(client, fixture!.sessionId, created.id)).state).toBe("paused");
      expect((await readSchedule(client, fixture.sessionId, created.id)).nextAt).toBeUndefined();
      await expect(card().locator(".automation-state")).toHaveText("已暂停");
      fail.patch = true;
      await card().getByRole("button", { name: "恢复", exact: true }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText("injected schedule 500");
      expect((await readSchedule(client, fixture.sessionId, created.id)).state).toBe("paused");
      fail.patch = false;
      await card().getByRole("button", { name: "恢复", exact: true }).click();
      await expect.poll(async () => (await readSchedule(client, fixture!.sessionId, created.id)).state).toBe("active");

      fail.delete = true;
      await card().getByRole("button", { name: "删除", exact: true }).click();
      await card().getByRole("button", { name: `再按一次删除「${savedTitle}」` }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText("injected schedule 500");
      expect(await scheduleRow(dataDir, created.id)).toBeTruthy();
      mode.kind = "abort";
      await card().getByRole("button", { name: "删除", exact: true }).click();
      await card().getByRole("button", { name: `再按一次删除「${savedTitle}」` }).click();
      await expect(panel.locator(".automation-error[role=alert]")).not.toHaveText("");
      expect(await scheduleRow(dataDir, created.id)).toBeTruthy();
      fail.delete = false;
      mode.kind = "500";
      await card().getByRole("button", { name: "删除", exact: true }).click();
      await card().getByRole("button", { name: `再按一次删除「${savedTitle}」` }).click();
      await expect.poll(async () => (await packagedApi(client, schedulePath(fixture!.sessionId, created.id))).status).toBe(404);
      scheduleIds.splice(scheduleIds.indexOf(created.id), 1);
      expect(await scheduleRow(dataDir, created.id)).toBeUndefined();
      expect(scheduleRoute.requests.length).toBeGreaterThan(5);

      // Restart the embedded stack on the same isolated dataDir.
      const beforeRestart = await readSchedule(client, fixture.sessionId, seed.body.id);
      const rowsBefore = await scheduleSessionRows(dataDir, fixture.sessionId);
      await scheduleRoute.dispose();
      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(2_500);
      const afterRestart = await readSchedule(restarted, fixture.sessionId, seed.body.id);
      expect(afterRestart.title).toBe(beforeRestart.title);
      expect(afterRestart.state).toBe(beforeRestart.state);
      expect(afterRestart.nextAt).toBe(beforeRestart.nextAt);
      expect(afterRestart.updatedAt).toBe(beforeRestart.updatedAt);
      expect(await scheduleSessionRows(dataDir, fixture.sessionId)).toHaveLength(rowsBefore.length);
      const resumed = await packagedApi(restarted, schedulePath(fixture.sessionId, seed.body.id), {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: afterRestart.updatedAt },
      });
      expect(resumed.status, resumed.text).toBe(200);
      expect(resumed.body.state).toBe("paused");
      expect((await scheduleRow(dataDir, seed.body.id)).state).toBe("paused");
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) {
        for (const id of scheduleIds) await deleteM14Schedule(client, fixture.sessionId, id);
        await deleteM14Project(client, fixture);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });


  /**
   * E2E-META
   * Purpose: Permission and isolation for scheduled-task CRUD: archive auto-pause, read-only refusals, cross-session 404 and real tool permission cards.
   * Steps:
   *   1. Archive/restore a session with an active task and check automatic pause, zero deliveries and read-only refusals in API and UI.
   *   2. Access another session's schedule path and verify 404 with no mutation; switch sessions without leaking tasks/cards.
   *   3. With real credentials, call schedule_create/edit/resume behind permission cards (deny zero writes, approve once, pause/delete without a card).
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local loopback stub, or real E2E_LLM_* when available for the tool-call permission subitem.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite fixture.
   * Credentials: Isolated dataDir token; stub or real model credentials.
   * CostSideEffects: Temporary dataDir/project/schedules removed; short real turns only when configured.
   */
  test("E2E-M14-WIN-06: archive/read-only zero write, cross-session isolation and tool permission cards", async ({}, info) => {
    test.setTimeout(1_800_000);
    const setup = await setupStubClient(info, "WIN-06", { realIfAvailable: true });
    const { client, stub, replyText, suffix, real, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixtureA: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let fixtureB: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    const scheduleIds: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      const marker = real ? `READY-${suffix}` : replyText;
      fixtureA = await createM14ProjectSession(client, modelProfileId, `M14-WIN-06 会话A ${suffix}`, { approvalMode: "ask_for_dangerous" });
      fixtureB = await createM14ProjectSession(client, modelProfileId, `M14-WIN-06 会话B ${suffix}`);
      await seedAssistantTurn(client, fixtureA, modelProfileId, real ? `Reply with exactly ${marker} and nothing else.` : "Reply with READY.", marker);
      const title = `归档任务-${suffix}`;
      const task = await createScheduleApi(client, fixtureA!.sessionId, { title, prompt: "archive", every_seconds: 60, target: "this_session" });
      expect(task.status, task.text).toBe(201);
      scheduleIds.push(task.body.id);

      // Archive auto-pauses and restore never revives; a forced stale next_at delivers nothing.
      const archived = await packagedApi(client, `${sessionPath(fixtureA!.sessionId)}/archive`, { method: "POST" });
      expect(archived.status, archived.text).toBe(200);
      const paused = await readSchedule(client, fixtureA!.sessionId, task.body.id);
      expect(paused.state).toBe("paused");
      expect(paused.nextAt).toBeUndefined();
      const restored = await packagedApi(client, `${sessionPath(fixtureA!.sessionId)}/restore`, { method: "POST" });
      expect(restored.status, restored.text).toBe(200);
      await delay(2_000);
      const afterRestore = await readSchedule(client, fixtureA!.sessionId, task.body.id);
      expect(afterRestore.state).toBe("paused");
      expect(afterRestore.nextAt).toBeUndefined();
      expect(await readHistory(client, fixtureA!.sessionId, task.body.id)).toHaveLength(0);
      expect((await readRuns(client, fixtureA!.sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === task.body.id)).toHaveLength(0);
      await moveNextAtDue(dataDir, task.body.id);
      await delay(4_000);
      expect(await readHistory(client, fixtureA!.sessionId, task.body.id)).toHaveLength(0);

      // Open session A and its task card/panel, then archive externally for UI read-only errors.
      await openM14Session(client, fixtureA);
      const panel = await openSchedulePanelFromCard(win, title);
      await panel.getByRole("button", { name: "返回列表" }).click();
      const captured = captureWindowRequests(win);
      await packagedApi(client, `${sessionPath(fixtureA!.sessionId)}/archive`, { method: "POST" });
      const totalsBefore = await scheduleSessionRows(dataDir, fixtureA!.sessionId);
      const blockedCreate = await createScheduleApi(client, fixtureA!.sessionId, { title: "archived-new", prompt: "p", every_seconds: 60 });
      expect(blockedCreate.status).toBe(409);
      expect(String(blockedCreate.body.error)).toMatch(/archived/i);
      const blockedPatch = await packagedApi(client, schedulePath(fixtureA!.sessionId, task.body.id), { method: "PATCH", data: { action: "resume" } });
      expect(blockedPatch.status).toBe(409);
      const blockedDelete = await packagedApi(client, schedulePath(fixtureA!.sessionId, task.body.id), { method: "DELETE" });
      expect(blockedDelete.status).toBe(409);
      await panel.getByRole("button", { name: "新建定时任务" }).click();
      await panel.locator('input[placeholder*="每 5 分钟"]').fill("只读新建");
      await panel.locator("textarea").fill("只读内容");
      await panel.getByRole("button", { name: "创建任务", exact: true }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText(/archived|read-only/i);
      expect(await scheduleSessionRows(dataDir, fixtureA!.sessionId)).toHaveLength(totalsBefore.length);
      await panel.locator(".automation-window-tab.is-active .automation-tab-close").click();
      await panel.getByRole("button", { name: "返回列表" }).click();
      await expect(panel.locator(".automation-card").filter({ hasText: title })).toHaveCount(1);
      await panel.locator(".automation-card").filter({ hasText: title }).getByRole("button", { name: "恢复", exact: true }).click();
      await expect(panel.locator(".automation-error[role=alert]")).toContainText(/archived|read-only/i);
      expect((await readSchedule(client, fixtureA!.sessionId, task.body.id)).state).toBe("paused");
      // Restoring writability allows the same manual action to succeed exactly once.
      await packagedApi(client, `${sessionPath(fixtureA!.sessionId)}/restore`, { method: "POST" });
      await panel.locator(".automation-card").filter({ hasText: title }).getByRole("button", { name: "恢复", exact: true }).click();
      await expect.poll(async () => (await readSchedule(client, fixtureA!.sessionId, task.body.id)).state).toBe("active");
      const resumedTask = await readSchedule(client, fixtureA!.sessionId, task.body.id);
      expect(resumedTask.nextAt).toBeTruthy();
      expect(scheduleRequestsFor(captured, fixtureA!.sessionId).filter((r) => r.method === "POST").length).toBeGreaterThanOrEqual(1);

      // Cross-session access is 404 with no mutation to A.
      const crossSession = fixtureB.sessionId;
      const crossGet = await packagedApi(client, schedulePath(crossSession, task.body.id));
      expect(crossGet.status).toBe(404);
      expect(crossGet.body.code).toBe("SCHEDULE_NOT_FOUND");
      const crossHistory = await packagedApi(client, `${schedulePath(crossSession, task.body.id)}/history`);
      expect(crossHistory.status).toBe(404);
      const crossPatch = await packagedApi(client, schedulePath(crossSession, task.body.id), { method: "PATCH", data: { action: "pause" } });
      expect(crossPatch.status).toBe(404);
      const crossDelete = await packagedApi(client, schedulePath(crossSession, task.body.id), { method: "DELETE" });
      expect(crossDelete.status).toBe(404);
      expect((await readSchedule(client, fixtureA!.sessionId, task.body.id)).state).toBe("active");
      expect(await scheduleSessionRows(dataDir, crossSession)).toHaveLength(0);

      // UI session switch does not leak A's task cards into B.
      const markerB = real ? `READY-B-${suffix}` : replyText;
      await seedAssistantTurn(client, fixtureB, modelProfileId, real ? `Reply with exactly ${markerB} and nothing else.` : "Reply with READY-B.", markerB);
      await openM14Session(client, fixtureB);
      await expect(win.locator(".schedule-task-card").filter({ hasText: title })).toHaveCount(0);
      expect((await listSchedules(client, crossSession)).total).toBe(0);
      await openM14Session(client, fixtureA);
      await expect(win.locator(".schedule-task-card").filter({ hasText: title })).toHaveCount(1, { timeout: 45_000 });

      // Real-model tool permission cards (if configured): deny zero writes, approve once,
      // pause/delete need no new card, resume/update need a card.
      if (real) {
        await closeAutomationPanel(win);
        const baseRequests = (await readPermissionRequests(client, fixtureA!.sessionId)).length;
        const toolTitle = `权限卡任务-${suffix}`;
        const toolPrompt = `Reply with exactly ${marker} and nothing else.`;
        const toolInstructions = `Use the schedule_create tool exactly once with these exact fields: {"title":${JSON.stringify(toolTitle)},"prompt":${JSON.stringify(toolPrompt)},"target":"this_session","every_seconds":60}. Do not change any field. After the tool returns, reply with one short sentence.`;
        // Deny the first request: zero tasks written.
        const runsBeforeDeny = new Set((await readRuns(client, fixtureA!.sessionId)).map((run) => run.id));
        await sendUiPrompt(client, toolInstructions, { waitForRun: false, modelProfileId });
        let card = win.locator(".permission-card").last();
        await expect(card).toBeVisible({ timeout: 120_000 });
        const beforeDeny = (await listSchedules(client, fixtureA!.sessionId)).total;
        await card.getByRole("button", { name: "拒绝" }).click();
        const deniedRun = await waitUntil(async () => {
          const runs = await readRuns(client, fixtureA!.sessionId);
          return runs.find((run) => !runsBeforeDeny.has(run.id));
        }, (run) => Boolean(run && ["completed", "failed", "cancelled", "interrupted"].includes(run.status)), 180_000, 1_500);
        expect(deniedRun).toBeDefined();
        expect((await listSchedules(client, fixtureA!.sessionId)).total).toBe(beforeDeny);
        const afterDeny = await readPermissionRequests(client, fixtureA!.sessionId);
        expect(afterDeny).toHaveLength(baseRequests + 1);
        expect(afterDeny.find((request) => request.resource === `schedule:create:${fixtureA!.sessionId}`)?.state).toBe("denied");

        // Approve once: exactly one task.
        const runsBeforeAllow = new Set((await readRuns(client, fixtureA!.sessionId)).map((run) => run.id));
        await sendUiPrompt(client, toolInstructions, { waitForRun: false, modelProfileId });
        card = win.locator(".permission-card").last();
        await expect(card).toBeVisible({ timeout: 120_000 });
        await card.getByRole("button", { name: "仅允许一次" }).click();
        const allowedRun = await waitUntil(async () => {
          const runs = await readRuns(client, fixtureA!.sessionId);
          return runs.find((run) => !runsBeforeAllow.has(run.id));
        }, (run) => Boolean(run && ["completed", "failed", "cancelled", "interrupted"].includes(run.status)), 180_000, 1_500);
        expect(allowedRun?.status, allowedRun?.error).toBe("completed");
        const toolTasks = (await listSchedules(client, fixtureA!.sessionId)).schedules.filter((entry: any) => entry.title === toolTitle);
        expect(toolTasks).toHaveLength(1);
        const toolTask = toolTasks[0];
        scheduleIds.push(toolTask.id);
        const afterAllow = await readPermissionRequests(client, fixtureA!.sessionId);
        expect(afterAllow).toHaveLength(baseRequests + 2);
        expect(afterAllow.find((request) => request.resource === `schedule:create:${fixtureA!.sessionId}` && request.state === "allowed")).toBeTruthy();

        // Pause through schedule_edit needs no new permission card.
        const requestsBeforePause = afterAllow.length;
        await sendUiPrompt(client,
          `Use the schedule_edit tool exactly once with these exact fields: {"id":${JSON.stringify(toolTask.id)},"action":"pause"}. Do not use any other tool or field. After it succeeds, reply with one short sentence.`,
          { waitForRun: false, modelProfileId });
        await expect.poll(async () => (await readSchedule(client, fixtureA!.sessionId, toolTask.id)).state, { timeout: 180_000 }).toBe("paused");
        await delay(1_000);
        expect(await readPermissionRequests(client, fixtureA!.sessionId)).toHaveLength(requestsBeforePause);
        expect(await win.locator(".permission-card").count()).toBe(0);

        // Resume needs a card; approve once.
        await sendUiPrompt(client,
          `Use the schedule_edit tool exactly once with these exact fields: {"id":${JSON.stringify(toolTask.id)},"action":"resume"}. Do not use any other tool or field. After it succeeds, reply with one short sentence.`,
          { waitForRun: false, modelProfileId });
        card = win.locator(".permission-card").last();
        await expect(card).toBeVisible({ timeout: 120_000 });
        await card.getByRole("button", { name: "仅允许一次" }).click();
        await expect.poll(async () => (await readSchedule(client, fixtureA!.sessionId, toolTask.id)).state, { timeout: 180_000 }).toBe("active");
        const afterResume = await readPermissionRequests(client, fixtureA!.sessionId);
        expect(afterResume.length).toBeGreaterThan(requestsBeforePause);

        // Update title needs a card; approve once; delete needs no new card.
        const updatedTitle = `权限卡改名-${suffix}`;
        await sendUiPrompt(client,
          `Use the schedule_edit tool exactly once with these exact fields: {"id":${JSON.stringify(toolTask.id)},"action":"update","title":${JSON.stringify(updatedTitle)}}. Do not use any other tool or field. After it succeeds, reply with one short sentence.`,
          { waitForRun: false, modelProfileId });
        card = win.locator(".permission-card").last();
        await expect(card).toBeVisible({ timeout: 120_000 });
        await card.getByRole("button", { name: "仅允许一次" }).click();
        await expect.poll(async () => (await readSchedule(client, fixtureA!.sessionId, toolTask.id)).title, { timeout: 180_000 }).toBe(updatedTitle);
        const requestsBeforeDelete = (await readPermissionRequests(client, fixtureA!.sessionId)).length;
        await sendUiPrompt(client,
          `Use the schedule_edit tool exactly once with these exact fields: {"id":${JSON.stringify(toolTask.id)},"action":"delete"}. Do not use any other tool or field. After it succeeds, reply with one short sentence.`,
          { waitForRun: false, modelProfileId });
        await expect.poll(async () => (await packagedApi(client, schedulePath(fixtureA!.sessionId, toolTask.id))).status, { timeout: 180_000 }).toBe(404);
        scheduleIds.splice(scheduleIds.indexOf(toolTask.id), 1);
        await delay(1_000);
        expect(await readPermissionRequests(client, fixtureA!.sessionId)).toHaveLength(requestsBeforeDelete);
      } else {
        annotateBlocked(info, "WIN-06 tool permission-card subitem (schedule_create/edit/resume) requires E2E_LLM_*");
      }
      annotateBlocked(info, "evidence-snapshot read-only session and sub-agent access could not be constructed through the packaged HTTP API; primary archive/read-only/cross-session paths ran");
    } finally {
      if (fixtureA) {
        await packagedApi(client, `${sessionPath(fixtureA!.sessionId)}/restore`, { method: "POST" }).catch(() => undefined);
        await deleteM14Project(client, fixtureA);
      }
      if (fixtureB) await deleteM14Project(client, fixtureB);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Restart persistence for multi-rule/three-target schedules, paused/ended/deleted cards and creation-card anchors.
   * Steps:
   *   1. Create multi-rule and three-target tasks, a paused task, an ended task and a deleted card in one session.
   *   2. Snapshot UI cards/anchors, API and SQLite; close and relaunch the same isolated userData/dataDir.
   *   3. Verify full field/nextAt/version/state equality, deleted card not clickable, no duplicate delivery/run and corrupt-cache tolerance.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite fixture.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */
  test("E2E-M14-20: multi-rule targets, paused/ended/deleted cards and anchors persist across restart", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupStubClient(info, "WIN-20");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    const scheduleIds: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-20 会话 ${suffix}`);
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const definitions = [
        { title: `每2小时-${suffix}`, timing: { every_seconds: 7200 }, target: "this_session", state: "active" },
        { title: `每3天-${suffix}`, timing: { every_seconds: 259200 }, target: "new_once", state: "active" },
        { title: `每天-${suffix}`, timing: { cron: "30 8 * * *", timezone: "Asia/Shanghai" }, target: "new", state: "active" },
        { title: `每周-${suffix}`, timing: { cron: "30 8 * * 1", timezone: "UTC" }, target: "this_session", state: "paused" },
        { title: `Cron-${suffix}`, timing: { cron: "0 0 29 2 *", timezone: "America/New_York" }, target: "new_once", state: "active" },
      ];
      const created: any[] = [];
      for (const definition of definitions) {
        const response = await createScheduleApi(client, fixture.sessionId, {
          title: definition.title, prompt: `内容-${definition.title}`, target: definition.target, ...definition.timing,
        });
        expect(response.status, response.text).toBe(201);
        scheduleIds.push(response.body.id);
        if (definition.state === "paused") {
          const paused = await packagedApi(client, schedulePath(fixture.sessionId, response.body.id), {
            method: "PATCH", data: { action: "pause", expectedUpdatedAt: response.body.updatedAt },
          });
          expect(paused.status, paused.text).toBe(200);
          created.push(paused.body);
        } else {
          created.push(response.body);
        }
      }
      // Ended task from a one-shot rule.
      const endedTitle = `已结束-${suffix}`;
      const ended = await createScheduleApi(client, fixture.sessionId, {
        title: endedTitle, prompt: "ended", rrule: "DTSTART:20271201T090000Z\nRRULE:FREQ=DAILY;COUNT=1", target: "this_session",
      });
      expect(ended.status, ended.text).toBe(201);
      scheduleIds.push(ended.body.id);
      await moveNextAtDue(dataDir, ended.body.id);
      const endedDelivery = await waitForDelivery(client, fixture.sessionId, ended.body.id, 1, 90_000);
      await waitForRunTerminal(client, fixture.sessionId, endedDelivery.history[0].runId, 90_000);
      expect((await readSchedule(client, fixture.sessionId, ended.body.id)).state).toBe("ended");

      // Deleted creation card: observe the card in the UI, delete the task, keep the deleted card state.
      const deletedTitle = `已删除-${suffix}`;
      const deletedTask = await createScheduleApi(client, fixture.sessionId, { title: deletedTitle, prompt: "deleted", every_seconds: 3600, target: "this_session" });
      expect(deletedTask.status, deletedTask.text).toBe(201);
      scheduleIds.push(deletedTask.body.id);
      await openM14Session(client, fixture);
      const deletedCard = await waitForTaskCard(win, deletedTitle);
      await expect(deletedCard.locator(".schedule-task-card-open")).toContainText("打开");
      const deletedNow = await readSchedule(client, fixture.sessionId, deletedTask.body.id);
      const deletedResponse = await packagedApi(client, schedulePath(fixture.sessionId, deletedTask.body.id), {
        method: "DELETE", data: { expectedUpdatedAt: deletedNow.updatedAt },
      });
      expect(deletedResponse.status).toBe(200);
      scheduleIds.splice(scheduleIds.indexOf(deletedTask.body.id), 1);
      await expect(win.locator(".schedule-task-card").filter({ hasText: deletedTitle })).toContainText("已删除", { timeout: 45_000 });
      await expect(win.locator(".schedule-task-card").filter({ hasText: deletedTitle }).locator("button")).toHaveCount(0);

      const anchorFor = async (title: string): Promise<string> => win.locator(".schedule-create-card-row").filter({ hasText: title }).evaluate((element) => {
        let previous = element.previousElementSibling;
        while (previous) {
          if (previous.classList.contains("message") && previous.classList.contains("assistant")) return (previous.textContent ?? "").trim();
          previous = previous.previousElementSibling;
        }
        return "";
      });
      const titles = [...created.map((task) => task.title), endedTitle];
      const anchorsBefore: Record<string, string> = {};
      for (const title of titles) {
        await waitForTaskCard(win, title);
        anchorsBefore[title] = await anchorFor(title);
        expect(anchorsBefore[title]).toContain(replyText);
      }
      const apiBefore = (await listSchedules(client, fixture.sessionId)).schedules;
      const rowsBefore = await scheduleSessionRows(dataDir, fixture.sessionId);
      const historyBefore = await readHistory(client, fixture.sessionId, ended.body.id);
      const runsBefore = await readRuns(client, fixture.sessionId);

      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await openM14Session(restarted, fixture);
      const apiAfter = (await listSchedules(restarted, fixture.sessionId)).schedules;
      expect(apiAfter.map((task: any) => task.id).sort()).toEqual(apiBefore.map((task: any) => task.id).sort());
      for (const before of apiBefore) {
        const after = apiAfter.find((task: any) => task.id === before.id);
        expect(after.title).toBe(before.title);
        expect(after.timing).toEqual(before.timing);
        expect(after.target).toBe(before.target);
        expect(after.state).toBe(before.state);
        expect(after.nextAt).toBe(before.nextAt);
        expect(after.updatedAt).toBe(before.updatedAt);
        expect(after.createdAt).toBe(before.createdAt);
      }
      const rowsAfter = await scheduleSessionRows(dataDir, fixture.sessionId);
      const projectRow = (row: any) => ({
        id: row.id, title: row.title, state: row.state, next_at: row.next_at, updated: row.updated,
        anchor_at: row.anchor_at, timing_kind: row.timing_kind, timing_expression: row.timing_expression,
        timezone: row.timezone, target: row.target, target_session: row.target_session,
      });
      expect(rowsAfter.map(projectRow)).toEqual(rowsBefore.map(projectRow));
      expect(await readHistory(restarted, fixture.sessionId, ended.body.id)).toEqual(historyBefore);
      expect((await readRuns(restarted, fixture.sessionId)).map((run) => run.id).sort()).toEqual(runsBefore.map((run) => run.id).sort());

      const restartWin = restarted.window;
      const anchorAfter = async (title: string): Promise<string> => restartWin.locator(".schedule-create-card-row").filter({ hasText: title }).evaluate((element) => {
        let previous = element.previousElementSibling;
        while (previous) {
          if (previous.classList.contains("message") && previous.classList.contains("assistant")) return (previous.textContent ?? "").trim();
          previous = previous.previousElementSibling;
        }
        return "";
      });
      for (const title of titles) {
        await waitForTaskCard(restartWin, title);
        expect(await anchorAfter(title)).toBe(anchorsBefore[title]);
      }
      const deletedAfter = restartWin.locator(".schedule-task-card").filter({ hasText: deletedTitle });
      await expect(deletedAfter).toContainText("已删除", { timeout: 45_000 });
      await expect(deletedAfter.locator("button")).toHaveCount(0);
      const pausePanel = await openSchedulePanelFromCard(restartWin, `每天-${suffix}`);
      await expect(pausePanel.getByLabel("重复", { exact: true })).toHaveValue("daily");
      await expect(pausePanel.getByLabel("时间", { exact: true })).toHaveValue("08:30");
      await expect(pausePanel.getByLabel("时区", { exact: true })).toHaveValue("Asia/Shanghai");
      await closeAutomationPanel(restartWin);

      // Corrupt localStorage tolerance: no crash and the existing cards rebuild from the API.
      const errors = trackRendererErrors(restartWin);
      await restartWin.evaluate((sessionId) => {
        localStorage.setItem(`schedule-create-cards:${sessionId}`, "{broken json");
      }, fixture.sessionId);
      await restartWin.reload({ waitUntil: "domcontentloaded" });
      await expect(restartWin.locator("main[data-session-id]")).toHaveAttribute("data-session-id", fixture.sessionId, { timeout: 20_000 });
      for (const title of titles) {
        await waitForTaskCard(restartWin, title);
      }
      expect(await rendererErrors(restartWin, errors)).toEqual([]);
      expect(await readSchedule(restarted, fixture.sessionId, ended.body.id).then((task) => task.state)).toBe("ended");
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) {
        for (const id of scheduleIds) await deleteM14Schedule(client, fixture.sessionId, id);
        await deleteM14Project(client, fixture);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Real-model scheduled delivery of every-60s/daily/weekly/Cron rules, new_once/new targets, linked-session navigation and HyperBot independence.
   * Steps:
   *   1. Launch with real E2E_LLM_* credentials and create a real session + every-60s task through the automation panel.
   *   2. Verify one real delivery, run, trigger card and reply; create daily/weekly/Cron tasks and trigger them via isolated next_at fixtures.
   *   3. Verify new_once reuses its first target, new creates distinct targets, navigation/labels are correct, and restart keeps everything once.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: real
   * LLM: Real OpenAI-compatible endpoint from E2E_LLM_*; short marker replies only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Configured model endpoint and loopback embedded stack only.
   * Credentials: E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN; isolated dataDir token.
   * CostSideEffects: Billable short model turns and a real 60-second wait; temporary dataDir removed.
   */
  test("E2E-M14-24: real model every 60s, daily/weekly/Cron deliveries, new_once/new targets and navigation survive restart", async ({}, info) => {
    test.setTimeout(2_400_000);
    const setup = await setupRealClient(info, "WIN-24");
    const { client, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    const scheduleIds: string[] = [];
    const targetSessionIds: string[] = [];
    try {
      const health = await ensureHyperbot(client);
      expect(health.agentExecutor).toBe("hyperbot");
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-24 会话 ${suffix}`);
      const readyMarker = `READY-${suffix}`;
      await seedAssistantTurn(client, fixture, modelProfileId, `Reply with exactly ${readyMarker} and nothing else.`, readyMarker);
      // Seed a paused entry card to open the automation panel.
      const seedTitle = `入口-${suffix}`;
      const seed = await createScheduleApi(client, fixture.sessionId, { title: seedTitle, prompt: "seed", every_seconds: 3600, target: "this_session" });
      expect(seed.status, seed.text).toBe(201);
      scheduleIds.push(seed.body.id);
      await packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: seed.body.updatedAt },
      });
      const panel = await openSchedulePanelFromCard(win, seedTitle);
      const marker60 = `DELIV-${suffix}`;
      const prompt60 = `Reply with exactly ${marker60} and nothing else.`;
      const title60 = `每分钟-${suffix}`;
      await fillAndCreateTask(panel, { title: title60, prompt: prompt60, repeat: "everyMinutes", interval: "1", timezone: "UTC", target: "this_session" });
      const task60 = (await listSchedules(client, fixture.sessionId)).schedules.find((task: any) => task.title === title60);
      expect(task60).toBeTruthy();
      scheduleIds.push(task60.id);
      expect(task60.timing).toMatchObject({ kind: "every", expression: "60", intervalSeconds: 60 });
      const originalNextAt = task60.nextAt;
      const delivery60 = await waitForDelivery(client, fixture.sessionId, task60.id, 1, 150_000);
      expect(delivery60.history).toHaveLength(1);
      expect(delivery60.history[0]).toMatchObject({ state: "delivered", target: "this_session", dueAt: originalNextAt });
      expect(delivery60.history[0].runId).toBeTruthy();
      const run60 = delivery60.runs.find((run) => run.id === delivery60.history[0].runId);
      expect(run60?.prompt).toBe(prompt60);
      expect(run60?.status, run60?.error).toBe("completed");
      expect(Date.parse(delivery60.task.nextAt)).toBeGreaterThan(Date.parse(originalNextAt));
      await waitForPersistedAssistant(client, fixture.sessionId, marker60, 120_000);
      await panel.getByRole("tab", { name: "任务运行记录" }).click();
      await expect(panel.locator(".automation-history-row")).toHaveCount(1);
      await expect(panel.locator(".automation-history-row .is-delivered")).toHaveText("已投递");
      await delay(4_000);
      expect(await readHistory(client, fixture.sessionId, task60.id)).toHaveLength(1);
      expect((await readRuns(client, fixture.sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === task60.id)).toHaveLength(1);
      expect(await scheduleRow(dataDir, task60.id)).toBeTruthy();
      expect(await deliveryRows(dataDir, task60.id)).toHaveLength(1);
      expect((await readRuns(client, fixture.sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(0);
      annotateBlocked(info, "product confirmation #8: HyperBot native schedules observability is not exposed by the packaged HTTP API; assertions cover the product Host scheduler SQLite/delivery path and absence of extra runs");

      // daily / weekly / Cron via isolated next_at fixtures (one real delivery each).
      await panel.getByRole("button", { name: "返回列表" }).click();
      const schedulable = [
        { key: "daily", title: `每天-${suffix}`, prompt: `Reply with exactly DAILY-${suffix} and nothing else.`, values: { repeat: "daily" as const, time: "08:30", timezone: "Asia/Shanghai" }, check: (nextAt: string) => expect(zonedFields(nextAt, "Asia/Shanghai")).toMatchObject({ hour: 8, minute: 30 }) },
        { key: "weekly", title: `每周-${suffix}`, prompt: `Reply with exactly WEEKLY-${suffix} and nothing else.`, values: { repeat: "weekly" as const, weekday: "1", time: "08:30", timezone: "UTC" }, check: (nextAt: string) => expect(zonedFields(nextAt, "UTC")).toMatchObject({ hour: 8, minute: 30, weekday: "Mon" }) },
        { key: "cron", title: `Cron-${suffix}`, prompt: `Reply with exactly CRON-${suffix} and nothing else.`, values: { repeat: "cron" as const, cron: "*/5 * * * *", timezone: "America/New_York" }, check: (nextAt: string) => expect(zonedFields(nextAt, "America/New_York").minute % 5).toBe(0) },
      ];
      for (const variant of schedulable) {
        await fillAndCreateTask(panel, { title: variant.title, prompt: variant.prompt, ...variant.values, target: "this_session" });
        const task = (await listSchedules(client, fixture.sessionId)).schedules.find((entry: any) => entry.title === variant.title);
        scheduleIds.push(task.id);
        expect(task.state).toBe("active");
        variant.check(task.nextAt);
        const movedDueAt = await moveNextAtDue(dataDir, task.id);
        const delivered = await waitForDelivery(client, fixture.sessionId, task.id, 1, 150_000);
        expect(delivered.history[0]).toMatchObject({ state: "delivered", target: "this_session", dueAt: movedDueAt });
        const run = delivered.runs.find((entry) => entry.id === delivered.history[0].runId);
        expect(run?.prompt).toBe(variant.prompt);
        expect(run?.status, run?.error).toBe("completed");
        expect(Date.parse(delivered.task.nextAt)).toBeGreaterThan(Date.parse(movedDueAt));
        variant.check(delivered.task.nextAt);
        expect(await readHistory(client, fixture.sessionId, task.id)).toHaveLength(1);
      }
      await panel.getByRole("button", { name: "返回列表" }).click();

      // new_once: first delivery creates T1, second reuses it.
      const onceTitle = `首次新建-${suffix}`;
      const oncePrompt = `Reply with exactly ONCE-${suffix} and nothing else.`;
      const once = await createScheduleApi(client, fixture.sessionId, {
        title: onceTitle, prompt: oncePrompt, every_seconds: 60, target: "new_once",
      });
      expect(once.status, once.text).toBe(201);
      scheduleIds.push(once.body.id);
      const reservedId = once.body.targetSessionId;
      expect(reservedId).toBeTruthy();
      const dueOnce1 = await moveNextAtDue(dataDir, once.body.id);
      const onceFirst = await waitForDelivery(client, fixture.sessionId, once.body.id, 1, 150_000);
      expect(onceFirst.history[0]).toMatchObject({ state: "delivered", target: "new_once", dueAt: dueOnce1 });
      const targetOnce = onceFirst.history[0].targetSessionId;
      expect(targetOnce).toBeTruthy();
      expect(targetOnce).not.toBe(reservedId);
      expect(targetOnce).not.toBe(fixture.sessionId);
      targetSessionIds.push(targetOnce);
      const onceRun1 = await waitForRunTerminal(client, targetOnce, onceFirst.history[0].runId, 180_000);
      expect(onceRun1.status, onceRun1.error).toBe("completed");
      await waitForPersistedAssistant(client, targetOnce, `ONCE-${suffix}`, 120_000);
      expect((await readSessionDetail(client, targetOnce)).title).toContain(onceTitle);
      const dueOnce2 = await moveNextAtDue(dataDir, once.body.id);
      const onceSecond = await waitForDelivery(client, fixture.sessionId, once.body.id, 2, 150_000);
      expect(onceSecond.history).toHaveLength(2);
      expect(onceSecond.history.every((entry) => entry.state === "delivered" && entry.target === "new_once")).toBe(true);
      expect(onceSecond.history.map((entry) => entry.targetSessionId)).toEqual([targetOnce, targetOnce]);
      const onceRunIds = onceSecond.history.map((entry) => entry.runId);
      expect(new Set(onceRunIds).size).toBe(2);
      expect(onceSecond.history.some((entry) => entry.dueAt === dueOnce2)).toBe(true);
      for (const runId of onceRunIds) {
        const terminal = await waitForRunTerminal(client, targetOnce, runId, 180_000);
        expect(terminal.status, terminal.error).toBe("completed");
      }
      expect((await readRuns(client, targetOnce)).filter((run) => run.scheduleDelivery?.scheduleId === once.body.id)).toHaveLength(2);
      expect((await readRuns(client, fixture.sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === once.body.id)).toHaveLength(0);

      // new: each delivery creates a fresh target session.
      const newTitle = `每次新建-${suffix}`;
      const newPrompt = `Reply with exactly NEW-${suffix} and nothing else.`;
      const fresh = await createScheduleApi(client, fixture.sessionId, {
        title: newTitle, prompt: newPrompt, every_seconds: 60, target: "new",
      });
      expect(fresh.status, fresh.text).toBe(201);
      scheduleIds.push(fresh.body.id);
      const dueNew1 = await moveNextAtDue(dataDir, fresh.body.id);
      const freshFirst = await waitForDelivery(client, fixture.sessionId, fresh.body.id, 1, 150_000);
      expect(freshFirst.history[0]).toMatchObject({ state: "delivered", target: "new", dueAt: dueNew1 });
      const dueNew2 = await moveNextAtDue(dataDir, fresh.body.id);
      const freshSecond = await waitForDelivery(client, fixture.sessionId, fresh.body.id, 2, 150_000);
      const newTargets = freshSecond.history.map((entry) => entry.targetSessionId);
      expect(new Set(newTargets).size).toBe(2);
      expect(newTargets.every((id) => id && id !== fixture!.sessionId)).toBe(true);
      expect(freshSecond.history.some((entry) => entry.dueAt === dueNew2)).toBe(true);
      targetSessionIds.push(...newTargets);
      for (const targetId of newTargets) {
        const scheduled = (await readRuns(client, targetId)).filter((run) => run.scheduleDelivery?.scheduleId === fresh.body.id);
        expect(scheduled).toHaveLength(1);
        const terminal = await waitForRunTerminal(client, targetId, scheduled[0].id, 180_000);
        expect(terminal.status, terminal.error).toBe("completed");
        await waitForPersistedAssistant(client, targetId, `NEW-${suffix}`, 120_000);
        expect((await readSessionDetail(client, targetId)).title).toContain(newTitle);
      }
      expect((await readRuns(client, fixture.sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === fresh.body.id)).toHaveLength(0);

      // Navigation/labels: linked-session button opens/locates the current session; history shows target labels.
      await openM14Session(client, fixture);
      await expect(win.locator(`.schedule-trigger-card[aria-label="${title60}"]`).first()).toBeVisible({ timeout: 45_000 });
      const trigger = win.locator(`.schedule-trigger-card[aria-label="${title60}"]`);
      await expect(trigger).toHaveCount(1, { timeout: 45_000 });
      await trigger.click();
      await expect(win.locator(".schedule-trigger-body")).toContainText(prompt60);
      await expect(win.locator(".schedule-trigger-body")).toContainText(marker60, { timeout: 60_000 });
      const navPanel = await openSchedulePanelFromCard(win, title60);
      const linked = navPanel.locator(".automation-linked-row button");
      await expect(linked).toContainText(fixture.title);
      await linked.click();
      await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", fixture.sessionId);
      await expect(navPanel.locator(".automation-detail-title")).toHaveText(title60);
      await navPanel.getByRole("button", { name: "返回列表" }).click();
      await openTaskInPanel(navPanel, onceTitle);
      await navPanel.getByRole("tab", { name: "任务运行记录" }).click();
      await expect(navPanel.locator(".automation-history-row")).toHaveCount(2);
      await expect(navPanel.locator(".automation-history-row").first()).toContainText("首次触发时新建会话");
      await navPanel.getByRole("button", { name: "返回列表" }).click();
      await openTaskInPanel(navPanel, newTitle);
      await navPanel.getByRole("tab", { name: "任务运行记录" }).click();
      await expect(navPanel.locator(".automation-history-row")).toHaveCount(2);
      await expect(navPanel.locator(".automation-history-row").first()).toContainText("每次触发新建会话");
      annotateBlocked(info, "product confirmation #10: the history list exposes target labels/times but no per-row open-target navigation; target session ids were verified through the API and persisted run targets");
      // Open the new_once target session through the sidebar and verify its own trigger cards/reply.
      await closeAutomationPanel(win);
      await openM14Session(client, { sessionId: targetOnce, title: onceTitle, projectName: fixture.projectName });
      await expect(win.locator('.schedule-trigger-card[aria-label]')).toHaveCount(2, { timeout: 45_000 });
      await expect(win.getByText(`ONCE-${suffix}`).first()).toBeVisible({ timeout: 60_000 });

      // Restart consistency: no duplicate delivery/run/message and target ids unchanged.
      const beforeRestart = {
        tasks: (await listSchedules(client, fixture.sessionId)).schedules,
        onceHistory: await readHistory(client, fixture.sessionId, once.body.id),
        freshHistory: await readHistory(client, fixture.sessionId, fresh.body.id),
        onceRuns: (await readRuns(client, targetOnce)).map((run) => run.id).sort(),
        runsCreator: (await readRuns(client, fixture.sessionId)).map((run) => run.id).sort(),
      };
      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(4_000);
      const afterTasks = (await listSchedules(restarted, fixture.sessionId)).schedules;
      expect(afterTasks.map((task: any) => task.id).sort()).toEqual(beforeRestart.tasks.map((task: any) => task.id).sort());
      expect(await readHistory(restarted, fixture.sessionId, once.body.id)).toEqual(beforeRestart.onceHistory);
      expect(await readHistory(restarted, fixture.sessionId, fresh.body.id)).toEqual(beforeRestart.freshHistory);
      expect((await readRuns(restarted, targetOnce)).map((run) => run.id).sort()).toEqual(beforeRestart.onceRuns);
      expect((await readRuns(restarted, fixture.sessionId)).map((run) => run.id).sort()).toEqual(beforeRestart.runsCreator);
      for (const targetId of newTargets) {
        expect((await readRuns(restarted, targetId)).filter((run) => run.scheduleDelivery?.scheduleId === fresh.body.id)).toHaveLength(1);
      }
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) {
        for (const id of scheduleIds) await deleteM14Schedule(client, fixture.sessionId, id);
        for (const targetId of targetSessionIds) await deleteM14Session(client, targetId);
        await deleteM14Project(client, fixture);
      }
      await closeM14Client(client, portEpoch);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Real-time pause/resume/delete and ended-state transitions plus bounded Windows sleep catch-up for scheduled tasks.
   * Steps:
   *   1. Create an every-60s task, pause it past two slots with zero delivery, resume and observe one real delivery.
   *   2. Delete before the next slot and verify no late delivery/resurrection; drive an rrule task to ended and check refusals.
   *   3. When E2E_M14_SLEEP_COMMAND is supplied, verify at most one catch-up delivery, zero while paused and the next normal slot.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir; sleep command on a sleep-capable VM.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack; E2E_M14_SLEEP_COMMAND suspends/resumes the Windows host when supplied.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed; host suspended by the supplied command.
   */
  test("E2E-M14-27: real-time pause/resume/delete, ended state machine and bounded Windows sleep catch-up", async ({}, info) => {
    test.setTimeout(2_400_000);
    const setup = await setupStubClient(info, "WIN-27");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    const scheduleIds: string[] = [];
    const sleepCommand = process.env.E2E_M14_SLEEP_COMMAND?.trim();
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-27 会话 ${suffix}`);
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const seedTitle = `入口-${suffix}`;
      const seed = await createScheduleApi(client, fixture.sessionId, { title: seedTitle, prompt: "seed", every_seconds: 3600, target: "this_session" });
      scheduleIds.push(seed.body.id);
      await packagedApi(client, schedulePath(fixture.sessionId, seed.body.id), {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: seed.body.updatedAt },
      });
      const panel = await openSchedulePanelFromCard(win, seedTitle);
      const title = `实时任务-${suffix}`;
      const marker = `M14-27-${suffix}`;
      await fillAndCreateTask(panel, { title, prompt: `Reply with exactly ${marker} and nothing else.`, repeat: "everyMinutes", interval: "1", timezone: "UTC", target: "this_session" });
      const task = (await listSchedules(client, fixture.sessionId)).schedules.find((entry: any) => entry.title === title);
      scheduleIds.push(task.id);
      await panel.getByRole("button", { name: "返回列表" }).click();
      const card = () => panel.locator(".automation-card").filter({ hasText: title });
      await card().getByRole("button", { name: "暂停", exact: true }).click();
      await expect.poll(async () => (await readSchedule(client, fixture!.sessionId, task.id)).state).toBe("paused");
      const pausedAt = Date.now();
      expect((await readSchedule(client, fixture.sessionId, task.id)).nextAt).toBeUndefined();
      await delay(125_000);
      expect(Date.now() - pausedAt).toBeGreaterThan(120_000);
      const duringPause = await readSchedule(client, fixture.sessionId, task.id);
      expect(duringPause.state).toBe("paused");
      expect(duringPause.nextAt).toBeUndefined();
      expect(await readHistory(client, fixture.sessionId, task.id)).toHaveLength(0);
      expect((await readRuns(client, fixture.sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === task.id)).toHaveLength(0);

      const resumeWall = Date.now();
      await card().getByRole("button", { name: "恢复", exact: true }).click();
      await expect.poll(async () => (await readSchedule(client, fixture!.sessionId, task.id)).state).toBe("active");
      const resumed = await readSchedule(client, fixture.sessionId, task.id);
      expect(Date.parse(resumed.nextAt)).toBeGreaterThan(resumeWall);
      const delivered = await waitForDelivery(client, fixture.sessionId, task.id, 1, 150_000);
      expect(delivered.history).toHaveLength(1);
      expect(delivered.history[0]).toMatchObject({ state: "delivered", target: "this_session", dueAt: resumed.nextAt });
      const run = delivered.runs.find((entry) => entry.id === delivered.history[0].runId);
      expect(run?.status, run?.error).toBe("completed");
      await waitForPersistedAssistant(client, fixture.sessionId, replyText, 90_000);
      expect(Date.parse(delivered.task.nextAt)).toBeGreaterThan(Date.now());
      await waitForTaskCard(win, title);

      // Delete before the next slot: no delivery and no resurrection.
      await panel.locator(".automation-card").filter({ hasText: title }).getByRole("button", { name: "编辑", exact: true }).click();
      await panel.getByRole("button", { name: "更多操作" }).click();
      const menuDelete = panel.getByRole("menuitem", { name: /删除/ });
      await menuDelete.click();
      await expect(menuDelete).toContainText("再按一次删除");
      await menuDelete.click();
      await expect.poll(async () => (await packagedApi(client, schedulePath(fixture!.sessionId, task.id))).status).toBe(404);
      scheduleIds.splice(scheduleIds.indexOf(task.id), 1);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".schedule-task-card").filter({ hasText: title })).toContainText("已删除", { timeout: 45_000 });
      await expect(win.locator(".schedule-task-card").filter({ hasText: title }).locator("button")).toHaveCount(0);
      const runCountAfterDelete = (await readRuns(client, fixture.sessionId)).filter((entry) => entry.scheduleDelivery?.scheduleId === task.id).length;
      await delay(65_000);
      expect((await packagedApi(client, schedulePath(fixture.sessionId, task.id))).status).toBe(404);
      expect((await readRuns(client, fixture.sessionId)).filter((entry) => entry.scheduleDelivery?.scheduleId === task.id)).toHaveLength(runCountAfterDelete);

      // Ended state machine: one-shot rrule delivers and ends; no self-revival; pause/resume rejected.
      const endedTitle = `已结束-${suffix}`;
      const ended = await createScheduleApi(client, fixture.sessionId, {
        title: endedTitle, prompt: "ended", rrule: "DTSTART:20271201T090000Z\nRRULE:FREQ=DAILY;COUNT=1", target: "this_session",
      });
      expect(ended.status, ended.text).toBe(201);
      scheduleIds.push(ended.body.id);
      const endedDue = await moveNextAtDue(dataDir, ended.body.id);
      const endedDelivered = await waitForDelivery(client, fixture.sessionId, ended.body.id, 1, 90_000);
      expect(endedDelivered.history[0]).toMatchObject({ state: "delivered", dueAt: endedDue });
      await waitForRunTerminal(client, fixture.sessionId, endedDelivered.history[0].runId, 90_000);
      expect(endedDelivered.task.state).toBe("ended");
      expect(endedDelivered.task.nextAt).toBeUndefined();
      const pauseEnded = await packagedApi(client, schedulePath(fixture.sessionId, ended.body.id), { method: "PATCH", data: { action: "pause" } });
      expect(pauseEnded.status).toBe(409);
      expect(pauseEnded.body.code).toBe("SCHEDULE_INVALID_STATE");
      const resumeEnded = await packagedApi(client, schedulePath(fixture.sessionId, ended.body.id), { method: "PATCH", data: { action: "resume" } });
      expect(resumeEnded.status).toBe(409);
      expect(resumeEnded.body.code).toBe("SCHEDULE_RULE_EXHAUSTED");
      const endedPanel = await openSchedulePanelFromCard(win, endedTitle);
      await expect(endedPanel.locator(".automation-detail-subtitle")).toContainText("没有下次执行");
      await endedPanel.getByRole("button", { name: "更多操作" }).click();
      await expect(endedPanel.getByRole("menuitem", { name: "暂停", exact: true })).toHaveCount(0);
      await expect(endedPanel.getByRole("menuitem", { name: "恢复", exact: true })).toHaveCount(0);
      await expect(endedPanel.getByRole("menuitem", { name: /删除/ })).toHaveCount(1);
      await endedPanel.getByRole("button", { name: "更多操作" }).click();
      await closeAutomationPanel(win);
      await delay(2_500);
      expect((await readSchedule(client, fixture.sessionId, ended.body.id)).state).toBe("ended");
      annotateBlocked(info, "product confirmation #4: explicit timing edit reactivation of an ended task is not asserted as a requirement");

      // Restart consistency for ended state.
      const snapshot = await readSchedule(client, fixture.sessionId, ended.body.id);
      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(2_000);
      const endedAfterRestart = await readSchedule(restarted, fixture.sessionId, ended.body.id);
      expect(endedAfterRestart.state).toBe("ended");
      expect(endedAfterRestart.nextAt).toBeUndefined();
      expect(endedAfterRestart.updatedAt).toBe(snapshot.updatedAt);

      // Windows sleep subitem (T1): every-60s and Cron tasks both catch up
      // exactly once across >=2 missed slots; paused tasks deliver nothing and
      // stay paused; the next normal slot delivers once.
      if (sleepCommand) {
        const baseClient = restarted;
        const sleepTitle = `休眠任务-${suffix}`;
        const sleepTask = await createScheduleApi(baseClient, fixture.sessionId, {
          title: sleepTitle, prompt: `Reply with exactly ${marker} and nothing else.`, every_seconds: 60, target: "this_session",
        });
        expect(sleepTask.status, sleepTask.text).toBe(201);
        scheduleIds.push(sleepTask.body.id);
        const cronTitle = `休眠Cron-${suffix}`;
        const cronTask = await createScheduleApi(baseClient, fixture.sessionId, {
          title: cronTitle, prompt: `Reply with exactly ${marker} and nothing else.`, cron: "* * * * *", timezone: "UTC", target: "this_session",
        });
        expect(cronTask.status, cronTask.text).toBe(201);
        scheduleIds.push(cronTask.body.id);
        const startedSleepAt = Date.now();
        const { spawnSync } = await import("node:child_process");
        const suspended = spawnSync(sleepCommand, { shell: true, timeout: 900_000, encoding: "utf8" });
        expect(suspended.status, suspended.stderr || suspended.stdout || "sleep command failed").toBe(0);
        const sleptMs = Date.now() - startedSleepAt;
        await delay(8_000);
        const historyAfterSleep = await readHistory(baseClient, fixture.sessionId, sleepTask.body.id);
        expect(historyAfterSleep.length).toBeLessThanOrEqual(1);
        const cronHistoryAfterSleep = await readHistory(baseClient, fixture.sessionId, cronTask.body.id);
        expect(cronHistoryAfterSleep.length, "Cron catch-up must not replay missed minute slots in a burst").toBeLessThanOrEqual(1);
        if (sleptMs >= 120_000) {
          expect(historyAfterSleep.length, "crossing more than one 60s slot should produce exactly one catch-up delivery").toBe(1);
          expect(cronHistoryAfterSleep.length, "crossing more than one minute boundary should produce exactly one Cron catch-up").toBe(1);
        } else {
          annotateBlocked(info, `E2E_M14_SLEEP_COMMAND returned after ${sleptMs}ms (< 2 slots); exact catch-up count could not be verified`);
        }
        const taskAfterSleep = await readSchedule(baseClient, fixture.sessionId, sleepTask.body.id);
        expect(taskAfterSleep.state).toBe("active");
        expect(Date.parse(taskAfterSleep.nextAt)).toBeGreaterThan(Date.now());
        const sleepRuns = (await readRuns(baseClient, fixture.sessionId)).filter((entry) => entry.scheduleDelivery?.scheduleId === sleepTask.body.id);
        expect(sleepRuns).toHaveLength(historyAfterSleep.length);
        const cronAfterSleep = await readSchedule(baseClient, fixture.sessionId, cronTask.body.id);
        expect(cronAfterSleep.state).toBe("active");
        expect(Date.parse(cronAfterSleep.nextAt)).toBeGreaterThan(Date.now());
        expect(Date.parse(cronAfterSleep.nextAt) % 60_000, "Cron nextAt advances to a future minute boundary").toBe(0);
        const cronRuns = (await readRuns(baseClient, fixture.sessionId)).filter((entry) => entry.scheduleDelivery?.scheduleId === cronTask.body.id);
        expect(cronRuns).toHaveLength(cronHistoryAfterSleep.length);
        await delay(3_000);
        expect(await readHistory(baseClient, fixture.sessionId, sleepTask.body.id)).toHaveLength(historyAfterSleep.length);
        expect(await readHistory(baseClient, fixture.sessionId, cronTask.body.id)).toHaveLength(cronHistoryAfterSleep.length);

        // Paused across sleep -> zero delivery and still paused after wake.
        const pausedSleep = await packagedApi(baseClient, schedulePath(fixture.sessionId, sleepTask.body.id), {
          method: "PATCH", data: { action: "pause", expectedUpdatedAt: taskAfterSleep.updatedAt },
        });
        expect(pausedSleep.status, pausedSleep.text).toBe(200);
        const pausedCron = await packagedApi(baseClient, schedulePath(fixture.sessionId, cronTask.body.id), {
          method: "PATCH", data: { action: "pause", expectedUpdatedAt: cronAfterSleep.updatedAt },
        });
        expect(pausedCron.status, pausedCron.text).toBe(200);
        const beforePausedSleep = (await readHistory(baseClient, fixture.sessionId, sleepTask.body.id)).length;
        const beforePausedCron = (await readHistory(baseClient, fixture.sessionId, cronTask.body.id)).length;
        const pausedSleepResult = spawnSync(sleepCommand, { shell: true, timeout: 900_000, encoding: "utf8" });
        expect(pausedSleepResult.status).toBe(0);
        await delay(5_000);
        expect(await readHistory(baseClient, fixture.sessionId, sleepTask.body.id)).toHaveLength(beforePausedSleep);
        expect(await readHistory(baseClient, fixture.sessionId, cronTask.body.id)).toHaveLength(beforePausedCron);
        expect((await readSchedule(baseClient, fixture.sessionId, sleepTask.body.id)).state).toBe("paused");
        expect((await readSchedule(baseClient, fixture.sessionId, cronTask.body.id)).state).toBe("paused");
        // Resume and verify the next normal slot delivers once for each task.
        const resumedAfterSleep = await packagedApi(baseClient, schedulePath(fixture.sessionId, sleepTask.body.id), {
          method: "PATCH", data: { action: "resume", expectedUpdatedAt: pausedSleep.body.updatedAt },
        });
        expect(resumedAfterSleep.status, resumedAfterSleep.text).toBe(200);
        expect(Date.parse(resumedAfterSleep.body.nextAt)).toBeGreaterThan(Date.now());
        const resumedCron = await packagedApi(baseClient, schedulePath(fixture.sessionId, cronTask.body.id), {
          method: "PATCH", data: { action: "resume", expectedUpdatedAt: pausedCron.body.updatedAt },
        });
        expect(resumedCron.status, resumedCron.text).toBe(200);
        expect(Date.parse(resumedCron.body.nextAt)).toBeGreaterThan(Date.now());
        expect(Date.parse(resumedCron.body.nextAt) % 60_000).toBe(0);
        const resumedDelivery = await waitForDelivery(baseClient, fixture.sessionId, sleepTask.body.id, beforePausedSleep + 1, 150_000);
        expect(resumedDelivery.history).toHaveLength(beforePausedSleep + 1);
        expect(Date.parse(resumedDelivery.task.nextAt)).toBeGreaterThan(Date.now());
        const resumedCronDelivery = await waitForDelivery(baseClient, fixture.sessionId, cronTask.body.id, beforePausedCron + 1, 150_000);
        expect(resumedCronDelivery.history).toHaveLength(beforePausedCron + 1);
        expect(Date.parse(resumedCronDelivery.task.nextAt)).toBeGreaterThan(Date.now());
        annotateBlocked(info, "real host clock rollback and a date-specific DST boundary cannot be injected by E2E_M14_SLEEP_COMMAND; catch-up/once/paused/next-slot are verified on real sleep");
      } else {
        annotateBlocked(info, "E2E-M14-27 Windows sleep catch-up subitem requires a sleep-capable Windows VM and E2E_M14_SLEEP_COMMAND");
      }
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) {
        for (const id of scheduleIds) await deleteM14Schedule(client, fixture.sessionId, id);
        await deleteM14Project(client, fixture);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });


  /**
   * E2E-META
   * Purpose: Scheduling boundaries on the installed client: DST, rule exhaustion, arbitrary IANA, 59/60s, quota, history cap and target failure.
   * Steps:
   *   1. Verify fixed UI timezones and arbitrary IANA through the embedded API; create DST spring/fall rrule tasks and check computed nextAt.
   *   2. Trigger a real delivery for the DST task through an isolated next_at fixture and verify dueAt/timezone/run separation.
   *   3. Verify exhaustion, 59/60s, invalid cron/timezone atomic rejection, quota, history 50 cap, and archived/deleted target failures with no fallback.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite fixture.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */
  test("E2E-M14-WIN-07: DST, exhaustion, IANA, interval/quota/history boundaries and target failures", async ({}, info) => {
    test.setTimeout(1_500_000);
    const setup = await setupStubClient(info, "WIN-07");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixtureA: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let fixtureB: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    const scheduleIds: Array<{ sessionId: string; id: string }> = [];
    const targetSessions: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixtureA = await createM14ProjectSession(client, modelProfileId, `M14-WIN-07 会话A ${suffix}`);
      fixtureB = await createM14ProjectSession(client, modelProfileId, `M14-WIN-07 配额 ${suffix}`);
      await seedAssistantTurn(client, fixtureA, modelProfileId, "Reply with READY.", replyText);
      const sessionId = fixtureA.sessionId;
      const create = (data: Record<string, unknown>, session = sessionId) => createScheduleApi(client, session, data);
      const seedTitle = `入口-${suffix}`;
      const seed = await create({ title: seedTitle, prompt: "seed", every_seconds: 3600, target: "this_session" });
      scheduleIds.push({ sessionId, id: seed.body.id });
      await packagedApi(client, schedulePath(sessionId, seed.body.id), { method: "PATCH", data: { action: "pause", expectedUpdatedAt: seed.body.updatedAt } });
      const panel = await openSchedulePanelFromCard(win, seedTitle);
      const timezoneOptions = await panel.getByLabel("时区", { exact: true }).locator("option")
        .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
      expect(timezoneOptions.every((value) => value.trim() !== "")).toBe(true);
      for (const fixed of ["Asia/Shanghai", "UTC", "Europe/London", "America/New_York"]) expect(timezoneOptions).toContain(fixed);
      await closeAutomationPanel(win);

      // DST math: invalid nonexistent DTSTART is refused; expansion skips spring 02:30 and picks the first fall 01:30.
      const invalidSpring = await create({
        title: `DST 春季非法 ${suffix}`, prompt: "DST invalid",
        rrule: "DTSTART;TZID=America/New_York:20270314T023000\nRRULE:FREQ=DAILY;COUNT=2",
      });
      expect(invalidSpring.status, invalidSpring.text).toBe(400);
      expect(invalidSpring.body.code).toBe("SCHEDULE_INVALID_TIMING");
      expect(String(invalidSpring.body.error)).toMatch(/valid local time/u);
      const spring = await create({
        title: `DST 春季 ${suffix}`, prompt: `Reply with exactly DST-SPRING-${suffix} and nothing else.`,
        rrule: "DTSTART;TZID=America/New_York:20270314T030000\nRRULE:FREQ=DAILY;BYHOUR=2;BYMINUTE=30;COUNT=2",
      });
      expect(spring.status, spring.text).toBe(201);
      scheduleIds.push({ sessionId, id: spring.body.id });
      expect(spring.body.timing).toMatchObject({ kind: "rrule", timezone: "America/New_York" });
      expect(spring.body.nextAt).toBe("2027-03-15T06:30:00.000Z");
      expect(spring.body.state).toBe("active");
      const fall = await create({
        title: `DST 秋季 ${suffix}`, prompt: "DST fall",
        rrule: "DTSTART;TZID=America/New_York:20271107T013000\nRRULE:FREQ=DAILY;COUNT=2",
      });
      expect(fall.status, fall.text).toBe(201);
      scheduleIds.push({ sessionId, id: fall.body.id });
      expect(fall.body.nextAt).toBe("2027-11-07T05:30:00.000Z");
      expect(fall.body.timing).toMatchObject({ kind: "rrule", timezone: "America/New_York" });

      // Trigger a real delivery for the DST task through the isolated SQLite next_at fixture.
      const springDue = await moveNextAtDue(dataDir, spring.body.id);
      let springDelivery: any[] = [];
      await waitUntil(async () => {
        springDelivery = await readHistory(client, sessionId, spring.body.id);
        return springDelivery;
      }, (rows) => rows.some((row) => row.dueAt === springDue), 90_000, 1_200);
      const springRow = springDelivery.find((row) => row.dueAt === springDue)!;
      expect(springRow).toMatchObject({ state: "delivered", target: "this_session", dueAt: springDue });
      expect(springRow.runId).toBeTruthy();
      const springRun = await waitForRunTerminal(client, sessionId, springRow.runId, 90_000);
      expect(springRun.status, springRun.error).toBe("completed");
      await waitForPersistedAssistant(client, sessionId, replyText, 60_000);
      const springAfter = await readSchedule(client, sessionId, spring.body.id);
      if (springAfter.nextAt) {
        expect(Date.parse(springAfter.nextAt)).toBeGreaterThan(Date.parse(springDue));
        expect(zonedFields(springAfter.nextAt, "America/New_York")).toMatchObject({ hour: 2, minute: 30 });
      }
      expect(springDelivery.filter((row) => row.dueAt === springDue)).toHaveLength(1);

      // Exhausted future COUNT=1 -> 409; ended resume -> 409.
      const past = await create({
        title: `耗尽 ${suffix}`, prompt: "past", rrule: "DTSTART:20200101T090000Z\nRRULE:FREQ=DAILY;COUNT=1",
      });
      expect(past.status).toBe(409);
      expect(past.body.code).toBe("SCHEDULE_RULE_EXHAUSTED");
      const oneShot = await create({
        title: `一次 ${suffix}`, prompt: "one", rrule: "DTSTART:20271201T090000Z\nRRULE:FREQ=DAILY;COUNT=1",
      });
      expect(oneShot.status, oneShot.text).toBe(201);
      scheduleIds.push({ sessionId, id: oneShot.body.id });
      await moveNextAtDue(dataDir, oneShot.body.id);
      const oneDelivered = await waitForDelivery(client, sessionId, oneShot.body.id, 1, 90_000);
      expect(oneDelivered.history[0]).toMatchObject({ state: "delivered" });
      await waitForRunTerminal(client, sessionId, oneDelivered.history[0].runId, 90_000);
      expect(oneDelivered.task.state).toBe("ended");
      const resumeEnded = await packagedApi(client, schedulePath(sessionId, oneShot.body.id), { method: "PATCH", data: { action: "resume" } });
      expect(resumeEnded.status).toBe(409);
      expect(resumeEnded.body.code).toBe("SCHEDULE_RULE_EXHAUSTED");

      // 59s rejected, 60s accepted; bad cron/timezone rejected without writing rows.
      const rowsBeforeBad = (await scheduleSessionRows(dataDir, sessionId)).length;
      const short = await create({ title: "59s", prompt: "p", every_seconds: 59 });
      expect(short.status).toBe(400);
      expect(short.body.code).toBe("SCHEDULE_INTERVAL_TOO_SHORT");
      const shortAfter = await create({ title: "after 59", prompt: "p", after_seconds: 59 });
      expect(shortAfter.status).toBe(400);
      expect(shortAfter.body.code).toBe("SCHEDULE_INTERVAL_TOO_SHORT");
      const sixty = await create({ title: `60s ${suffix}`, prompt: "p", every_seconds: 60 });
      expect(sixty.status, sixty.text).toBe(201);
      scheduleIds.push({ sessionId, id: sixty.body.id });
      for (const bad of [
        { cron: "0 0 1 1 * *", timezone: "UTC" },
        { cron: "61 25 * * *", timezone: "UTC" },
        { cron: "0 9 * * *" },
        { cron: "0 9 * * *", timezone: "" },
        { cron: "0 9 * * *", timezone: "Mars/Olympus" },
        { every_seconds: 60.5 },
      ]) {
        const response = await create({ title: "bad", prompt: "p", ...bad });
        expect(response.status, JSON.stringify(bad)).toBe(400);
      }
      expect((await scheduleSessionRows(dataDir, sessionId)).length).toBe(rowsBeforeBad + 1);
      const iana = await create({ title: `任意IANA ${suffix}`, prompt: "p", cron: "0 9 * * *", timezone: "Pacific/Kiritimati" });
      expect(iana.status, iana.text).toBe(201);
      scheduleIds.push({ sessionId, id: iana.body.id });
      expect(iana.body.timing).toMatchObject({ kind: "cron", timezone: "Pacific/Kiritimati" });
      expect(zonedFields(iana.body.nextAt, "Pacific/Kiritimati")).toMatchObject({ hour: 9, minute: 0 });

      // Quota in a fresh session: 10 fit; 11th 409; paused still counts; delete frees one.
      const quotaSession = fixtureB.sessionId;
      const quotaIds: string[] = [];
      for (let index = 0; index < 10; index += 1) {
        const response = await create({ title: `quota ${index + 1}`, prompt: "p", every_seconds: 3600 }, quotaSession);
        expect(response.status, response.text).toBe(201);
        quotaIds.push(response.body.id);
        scheduleIds.push({ sessionId: quotaSession, id: response.body.id });
      }
      const eleventh = await create({ title: "quota 11", prompt: "p", every_seconds: 60 }, quotaSession);
      expect(eleventh.status).toBe(409);
      expect(eleventh.body.code).toBe("SCHEDULE_QUOTA_EXCEEDED");
      const firstPaused = await packagedApi(client, schedulePath(quotaSession, quotaIds[0]!), {
        method: "PATCH", data: { action: "pause", expectedUpdatedAt: (await readSchedule(client, quotaSession, quotaIds[0]!)).updatedAt },
      });
      expect(firstPaused.status).toBe(200);
      expect((await create({ title: "quota 11 paused", prompt: "p", every_seconds: 60 }, quotaSession)).status).toBe(409);
      const freed = await packagedApi(client, `${schedulesPath(quotaSession)}/${quotaIds[0]}?expectedUpdatedAt=${encodeURIComponent(firstPaused.body.updatedAt)}`, { method: "DELETE" });
      expect(freed.status).toBe(200);
      scheduleIds.splice(scheduleIds.findIndex((entry) => entry.id === quotaIds[0]), 1);
      const freedCreate = await create({ title: "quota freed", prompt: "p", every_seconds: 60 }, quotaSession);
      expect(freedCreate.status, freedCreate.text).toBe(201);
      scheduleIds.push({ sessionId: quotaSession, id: freedCreate.body.id });
      expect((await listSchedules(client, quotaSession)).total).toBe(10);
      expect(await scheduleSessionRows(dataDir, quotaSession)).toHaveLength(10);

      // History cap 50: 51 inserted rows + one real delivery trims to 50 and enforces limits.
      const capTitle = `历史上限-${suffix}`;
      const capTask = await create({ title: capTitle, prompt: "cap", every_seconds: 3600, target: "this_session" });
      expect(capTask.status, capTask.text).toBe(201);
      scheduleIds.push({ sessionId, id: capTask.body.id });
      await insertDeliveries(dataDir, { id: capTask.body.id, sessionId, agentId: "main" }, 51, Date.now() - 100_000);
      expect(await deliveryRows(dataDir, capTask.body.id)).toHaveLength(51);
      const capDue = await moveNextAtDue(dataDir, capTask.body.id);
      await waitUntil(async () => (await readHistory(client, sessionId, capTask.body.id)).some((row) => row.dueAt === capDue), Boolean, 90_000, 1_200);
      await waitForRunTerminal(client, sessionId, (await readHistory(client, sessionId, capTask.body.id)).find((row) => row.dueAt === capDue).runId, 90_000);
      const capped = await readHistory(client, sessionId, capTask.body.id);
      expect(capped).toHaveLength(50);
      expect(capped.some((row) => row.dueAt === capDue)).toBe(true);
      expect(await deliveryRows(dataDir, capTask.body.id)).toHaveLength(50);
      expect(await readHistory(client, sessionId, capTask.body.id, 50)).toHaveLength(50);
      expect(await readHistory(client, sessionId, capTask.body.id, 1)).toHaveLength(1);
      expect((await packagedApi(client, `${schedulePath(sessionId, capTask.body.id)}/history?limit=51`)).status).toBe(400);

      // Target archived/deleted for new_once: failed delivery + auto pause, never a fallback target.
      for (const mode of ["archived", "missing"] as const) {
        const targetTitle = `目标${mode}-${suffix}`;
        const targetTask = await create({ title: targetTitle, prompt: `TARGET-${mode}-${suffix}`, every_seconds: 60, target: "new_once" });
        expect(targetTask.status, targetTask.text).toBe(201);
        scheduleIds.push({ sessionId, id: targetTask.body.id });
        await moveNextAtDue(dataDir, targetTask.body.id);
        const first = await waitForDelivery(client, sessionId, targetTask.body.id, 1, 90_000);
        expect(first.history[0]).toMatchObject({ state: "delivered", target: "new_once" });
        const targetId = first.history[0].targetSessionId;
        targetSessions.push(targetId);
        await waitForRunTerminal(client, targetId, first.history[0].runId, 90_000);
        if (mode === "archived") {
          const archived = await packagedApi(client, `${sessionPath(targetId)}/archive`, { method: "POST" });
          expect(archived.status, archived.text).toBe(200);
        } else {
          const deleted = await packagedApi(client, sessionPath(targetId), { method: "DELETE", data: { confirmationId: targetId } });
          expect(deleted.status, deleted.text).toBe(200);
        }
        const failureDue = await moveNextAtDue(dataDir, targetTask.body.id);
        await waitUntil(async () => (await readHistory(client, sessionId, targetTask.body.id)).filter((row) => row.dueAt === failureDue), (rows) => rows.length === 1, 90_000, 1_200);
        const history = await readHistory(client, sessionId, targetTask.body.id);
        const failed = history.find((row) => row.dueAt === failureDue)!;
        expect(failed).toMatchObject({ state: "failed", target: "new_once" });
        expect(failed.targetSessionId === undefined || failed.targetSessionId === targetId).toBe(true);
        expect(String(failed.error)).toMatch(mode === "archived" ? /target_session_archived/ : /target_session_missing/);
        const pausedTask = await readSchedule(client, sessionId, targetTask.body.id);
        expect(pausedTask.state).toBe("paused");
        expect(pausedTask.nextAt).toBeUndefined();
        expect(history).toHaveLength(2);
        expect(history.every((row) => row.targetSessionId === undefined || row.targetSessionId === targetId)).toBe(true);
        expect((await readRuns(client, sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === targetTask.body.id)).toHaveLength(0);
        const targetRuns = mode === "archived" ? await readRuns(client, targetId) : [];
        expect(targetRuns.filter((run) => run.scheduleDelivery?.scheduleId === targetTask.body.id)).toHaveLength(mode === "archived" ? 1 : 0);
        await delay(2_000);
        expect(await readHistory(client, sessionId, targetTask.body.id)).toHaveLength(2);
      }

      // Archiving the creator session with a this_session task pauses it and delivers nothing.
      const creatorFixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-07 归档 ${suffix}`);
      const archiveTask = await create({ title: `归档本会话-${suffix}`, prompt: "arch", every_seconds: 60, target: "this_session" }, creatorFixture.sessionId);
      expect(archiveTask.status, archiveTask.text).toBe(201);
      scheduleIds.push({ sessionId: creatorFixture.sessionId, id: archiveTask.body.id });
      const archiveCreator = await packagedApi(client, `${sessionPath(creatorFixture.sessionId)}/archive`, { method: "POST" });
      expect(archiveCreator.status).toBe(200);
      const archivedTask = await readSchedule(client, creatorFixture.sessionId, archiveTask.body.id);
      expect(archivedTask.state).toBe("paused");
      expect(archivedTask.nextAt).toBeUndefined();
      await moveNextAtDue(dataDir, archiveTask.body.id);
      await delay(4_000);
      expect(await readHistory(client, creatorFixture.sessionId, archiveTask.body.id)).toHaveLength(0);
      expect((await readRuns(client, creatorFixture.sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === archiveTask.body.id)).toHaveLength(0);
      await packagedApi(client, `${sessionPath(creatorFixture.sessionId)}/restore`, { method: "POST" });
      expect((await readSchedule(client, creatorFixture.sessionId, archiveTask.body.id)).state).toBe("paused");
      await deleteM14Project(client, creatorFixture);
    } finally {
      if (fixtureA || fixtureB) {
        for (const entry of scheduleIds) await deleteM14Schedule(client, entry.sessionId, entry.id);
        if (fixtureA) await deleteM14Project(client, fixtureA);
        if (fixtureB) await deleteM14Project(client, fixtureB);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Single-instance and multi-instance scheduler concurrency, in-flight pause/edit/delete, config version consistency and multi-instance dataDir isolation.
   * Steps:
   *   1. Drive several due tasks at once and race pause/delete/edit against the real dispatcher; verify at most one delivery/run and new-config retention.
   *   2. Verify UI double-click actions send one effective request.
   *   3. Launch a second packaged client on the same dataDir (or verify an explicit refusal) and check one delivery per due slot.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack, isolated SQLite fixture and a second packaged client sharing dataDir.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */

  /**
   * E2E-META
   * Purpose: Delivery vs run failure separation, target failure auto-pause, faulted reads and catch-up after an API restart.
   * Steps:
   *   1. Make the stub return 500 for the model turn: delivery is delivered while the run fails and the next slot proceeds.
   *   2. Verify target deletion fails the delivery and auto-pauses; exercise list/history fault recovery.
   *   3. Stop the client before a due slot, mark it due in SQLite, relaunch and verify one catch-up delivery without a burst.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local loopback stub with controllable failure modes.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback stub/embedded stack, isolated SQLite fixture and window route faults.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */
  test("E2E-M14-WIN-09: delivered vs failed run, target failure auto-pause, read faults and restart catch-up", async ({}, info) => {
    test.setTimeout(1_500_000);
    const setup = await setupStubClient(info, "WIN-09");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    const scheduleIds: string[] = [];
    const targetSessions: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-09 会话 ${suffix}`);
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const sessionId = fixture.sessionId;
      const create = (data: Record<string, unknown>) => createScheduleApi(client, sessionId, data);
      const marker = `M14-09-${suffix}`;
      const title = `模型失败-${suffix}`;
      const task = await create({ title, prompt: `Reply with exactly ${marker} and nothing else.`, every_seconds: 60, target: "this_session" });
      expect(task.status, task.text).toBe(201);
      scheduleIds.push(task.body.id);

      stub.setFailure("http-500");
      const due1 = await moveNextAtDue(dataDir, task.body.id);
      let history: any[] = [];
      await waitUntil(async () => {
        history = await readHistory(client, sessionId, task.body.id);
        return history;
      }, (rows) => rows.some((row) => row.dueAt === due1), 90_000, 1_200);
      expect(history.filter((row) => row.dueAt === due1)).toHaveLength(1);
      const failedRow = history.find((row) => row.dueAt === due1)!;
      expect(failedRow).toMatchObject({ state: "delivered", target: "this_session", dueAt: due1 });
      expect(failedRow.runId).toBeTruthy();
      expect(stub.failureRequests()).toBeGreaterThan(0);
      const failedRun = await waitForRunTerminal(client, sessionId, failedRow.runId, 120_000);
      expect(failedRun.status).toBe("failed");
      const afterFailure = await readSchedule(client, sessionId, task.body.id);
      expect(afterFailure.state).toBe("active");
      expect(Date.parse(afterFailure.nextAt)).toBeGreaterThan(Date.parse(due1));
      await delay(5_000);
      expect(await readHistory(client, sessionId, task.body.id)).toHaveLength(1);
      expect((await readRuns(client, sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === task.body.id)).toHaveLength(1);
      const faultPanel = await openSchedulePanelFromCard(win, title);
      await faultPanel.getByRole("tab", { name: "任务运行记录" }).click();
      await expect(faultPanel.locator(".automation-history-row")).toHaveCount(1);
      await expect(faultPanel.locator(".automation-history-row .is-delivered")).toHaveText("已投递");
      await faultPanel.getByRole("tab", { name: "规则" }).click();

      // Recover the stub: the next slot delivers and the run completes.
      stub.setFailure("none");
      const due2 = await moveNextAtDue(dataDir, task.body.id);
      await waitUntil(async () => (await readHistory(client, sessionId, task.body.id)).some((row) => row.dueAt === due2), Boolean, 90_000, 1_200);
      const secondHistory = await readHistory(client, sessionId, task.body.id);
      expect(secondHistory).toHaveLength(2);
      const okRow = secondHistory.find((row) => row.dueAt === due2)!;
      expect(okRow.state).toBe("delivered");
      const okRun = await waitForRunTerminal(client, sessionId, okRow.runId, 120_000);
      expect(okRun.status, okRun.error).toBe("completed");
      await waitForPersistedAssistant(client, sessionId, replyText, 90_000);
      await expect(faultPanel.getByRole("tab", { name: "任务运行记录" })).toBeVisible();

      // UI list/history fault: readable error, no fake tasks, recovery.
      const fail = { list: false, history: false };
      const route = await installScheduleRoute(win, (request) => {
        const failing = request.method === "GET" && request.history ? fail.history : request.method === "GET" && request.id === undefined ? fail.list : false;
        if (!failing) return undefined;
        return { status: 503, body: { error: "injected read fault" } };
      });
      fail.history = true;
      await faultPanel.getByRole("tab", { name: "规则" }).click();
      await faultPanel.getByRole("tab", { name: "任务运行记录" }).click();
      await expect(faultPanel.locator(".automation-error[role=alert]")).toContainText("injected read fault");
      fail.history = false;
      await faultPanel.getByRole("tab", { name: "规则" }).click();
      await faultPanel.getByRole("tab", { name: "任务运行记录" }).click();
      await expect(faultPanel.locator(".automation-error")).toHaveCount(0);
      await expect(faultPanel.locator(".automation-history-row")).toHaveCount(2);
      fail.list = true;
      await faultPanel.getByRole("button", { name: "刷新" }).click();
      await expect(faultPanel.locator(".automation-error[role=alert]")).toContainText("injected read fault");
      await expect(faultPanel.locator(".automation-window-tab.is-active .automation-tab-label")).toContainText(title);
      fail.list = false;
      await faultPanel.getByRole("button", { name: "刷新" }).click();
      await expect(faultPanel.locator(".automation-error")).toHaveCount(0);
      await route.dispose();
      await closeAutomationPanel(win);

      // Target failure: delete the reserved new_once target after its first delivery.
      const targetTitle = `目标删除-${suffix}`;
      const targetTask = await create({ title: targetTitle, prompt: `TARGET-${suffix}`, every_seconds: 60, target: "new_once" });
      expect(targetTask.status, targetTask.text).toBe(201);
      scheduleIds.push(targetTask.body.id);
      await moveNextAtDue(dataDir, targetTask.body.id);
      const firstTarget = await waitForDelivery(client, sessionId, targetTask.body.id, 1, 90_000);
      const targetId = firstTarget.history[0].targetSessionId;
      targetSessions.push(targetId);
      await waitForRunTerminal(client, targetId, firstTarget.history[0].runId, 90_000);
      const deletedTarget = await packagedApi(client, sessionPath(targetId), { method: "DELETE", data: { confirmationId: targetId } });
      expect(deletedTarget.status, deletedTarget.text).toBe(200);
      const failDue = await moveNextAtDue(dataDir, targetTask.body.id);
      await waitUntil(async () => (await readHistory(client, sessionId, targetTask.body.id)).some((row) => row.dueAt === failDue), Boolean, 90_000, 1_200);
      const targetHistory = await readHistory(client, sessionId, targetTask.body.id);
      expect(targetHistory).toHaveLength(2);
      const failedTargetRow = targetHistory.find((row) => row.dueAt === failDue)!;
      expect(failedTargetRow).toMatchObject({ state: "failed", target: "new_once" });
      expect(failedTargetRow.targetSessionId === undefined || failedTargetRow.targetSessionId === targetId).toBe(true);
      expect(String(failedTargetRow.error)).toMatch(/target_session_missing/);
      const pausedTarget = await readSchedule(client, sessionId, targetTask.body.id);
      expect(pausedTarget.state).toBe("paused");
      expect(pausedTarget.nextAt).toBeUndefined();
      expect((await readRuns(client, sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === targetTask.body.id)).toHaveLength(0);

      // Restart catch-up: stop before due, mark due while stopped, relaunch -> one delivery, no burst.
      const restartTitle = `重启补投-${suffix}`;
      const restartTask = await create({ title: restartTitle, prompt: `RESTART-${suffix}`, every_seconds: 60, target: "this_session" });
      expect(restartTask.status, restartTask.text).toBe(201);
      scheduleIds.push(restartTask.body.id);
      const beforeTask = await readSchedule(client, sessionId, task.body.id);
      const beforeFailedTarget = await readSchedule(client, sessionId, targetTask.body.id);
      await client.close();
      await waitForPortsFree(portEpoch);
      const overdue = Date.now() - 5_000;
      await withCatalogDb(dataDir, (db) => {
        db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").run(overdue, restartTask.body.id);
      });
      restarted = await launchPackagedClient({
        skipWizard: true,
        portEpoch,
        userDataDir: setup.userDataDir,
        dataDir,
        startupTimeoutMs: 600_000,
      });
      await ensureHyperbot(restarted);
      const overdueIso = new Date(overdue).toISOString();
      await waitUntil(async () => (await readHistory(restarted!, sessionId, restartTask.body.id)).some((row) => row.dueAt === overdueIso), Boolean, 90_000, 1_200);
      const restartHistory = await readHistory(restarted!, sessionId, restartTask.body.id);
      expect(restartHistory.filter((row) => row.dueAt === overdueIso)).toHaveLength(1);
      const restartRow = restartHistory.find((row) => row.dueAt === overdueIso)!;
      expect(restartRow.state).toBe("delivered");
      const restartRun = await waitForRunTerminal(restarted!, sessionId, restartRow.runId, 120_000);
      expect(restartRun.status, restartRun.error).toBe("completed");
      await delay(5_000);
      expect(await readHistory(restarted!, sessionId, restartTask.body.id)).toHaveLength(1);
      const restartAfter = await readSchedule(restarted, sessionId, restartTask.body.id);
      expect(restartAfter.state).toBe("active");
      expect(Date.parse(restartAfter.nextAt)).toBeGreaterThan(Date.now());
      expect(await readHistory(restarted!, sessionId, task.body.id)).toHaveLength(2);
      expect((await readSchedule(restarted!, sessionId, task.body.id)).state).toBe(beforeTask.state);
      expect((await readSchedule(restarted!, sessionId, targetTask.body.id)).state).toBe("paused");
      expect(await readSchedule(restarted!, sessionId, targetTask.body.id).then((t) => t.state)).toBe(beforeFailedTarget.state);
      annotateBlocked(info, "product confirmation #9: crash after delivery claim before handler completion visibility is not injectable here; restart catch-up verified one delivery without burst");
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) {
        for (const id of scheduleIds) await deleteM14Schedule(client, fixture.sessionId, id);
        await deleteM14Project(client, fixture);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Delivery-time permission and isolation: archive/read-only zero write, low-permission scheduled tool card and cross-session isolation.
   * Steps:
   *   1. Archive/restore a session with a task and verify paused state and 409 refusals; verify cross-session 404.
   *   2. With real credentials, let a scheduled run request tool permission, deny (zero write) and approve once; verify revoked-identity subitem is blocked.
   *   3. Verify no cross-session task/card leakage.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local loopback stub, or real E2E_LLM_* when available for the delivery permission subitem.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite fixture.
   * Credentials: Isolated dataDir token; stub or real model credentials.
   * CostSideEffects: Temporary dataDir/project/schedules removed; short real turns only when configured.
   */

  /**
   * E2E-META
   * Purpose: Post-delivery restart consistency, SQLite cascades, history cap, session move and project/session deletion.
   * Steps:
   *   1. Deliver an every-60s task once, snapshot UI/API/SQLite, close and relaunch the same dataDir, and verify no duplicate.
   *   2. Verify task deletion clears history, session/project deletion cascades rows, archive pauses, session move updates project, and history trims to 50.
   *   3. Move the next slot due after restart and observe exactly one more delivery.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite fixture.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */
  test("E2E-M14-41: delivery restart consistency, SQLite cascades, history cap and session move", async ({}, info) => {
    test.setTimeout(1_800_000);
    const setup = await setupStubClient(info, "WIN-41");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    let project2Id: string | undefined;
    const scheduleIds: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-41 会话 ${suffix}`);
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const sessionId = fixture.sessionId;
      const seedTitle = `入口-${suffix}`;
      const seed = await createScheduleApi(client, sessionId, { title: seedTitle, prompt: "seed", every_seconds: 3600, target: "this_session" });
      scheduleIds.push(seed.body.id);
      await packagedApi(client, schedulePath(sessionId, seed.body.id), { method: "PATCH", data: { action: "pause", expectedUpdatedAt: seed.body.updatedAt } });
      const panel = await openSchedulePanelFromCard(win, seedTitle);
      const title = `投递重启-${suffix}`;
      const marker = `M14-41-${suffix}`;
      await fillAndCreateTask(panel, { title, prompt: `Reply with exactly ${marker} and nothing else.`, repeat: "everyMinutes", interval: "1", timezone: "UTC", target: "this_session" });
      const task = (await listSchedules(client, sessionId)).schedules.find((entry) => entry.title === title);
      scheduleIds.push(task.id);
      const due = await moveNextAtDue(dataDir, task.id);
      const delivered = await waitForDelivery(client, sessionId, task.id, 1, 150_000);
      expect(delivered.history[0]).toMatchObject({ state: "delivered", dueAt: due });
      const run = await waitForRunTerminal(client, sessionId, delivered.history[0].runId, 120_000);
      expect(run.status, run.error).toBe("completed");
      await waitForPersistedAssistant(client, sessionId, replyText, 90_000);
      await openM14Session(client, fixture);
      await expect(win.locator(`.schedule-trigger-card[aria-label="${title}"]`)).toHaveCount(1, { timeout: 45_000 });
      const before = {
        task: await readSchedule(client, sessionId, task.id),
        history: await readHistory(client, sessionId, task.id),
        runs: (await readRuns(client, sessionId)).map((entry) => entry.id).sort(),
        scheduleRow: await scheduleRow(dataDir, task.id),
        deliveryRows: await deliveryRows(dataDir, task.id),
        messages: (await readSessionDetail(client, sessionId)).messages?.length,
      };
      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(4_000);
      const afterTask = await readSchedule(restarted, sessionId, task.id);
      expect(afterTask.state).toBe(before.task.state);
      expect(afterTask.nextAt).toBe(before.task.nextAt);
      expect(afterTask.updatedAt).toBe(before.task.updatedAt);
      expect(await readHistory(restarted, sessionId, task.id)).toEqual(before.history);
      expect((await readRuns(restarted, sessionId)).map((entry) => entry.id).sort()).toEqual(before.runs);
      expect(await readHistory(restarted, sessionId, task.id)).toHaveLength(1);
      expect(await deliveryRows(dataDir, task.id)).toHaveLength(1);
      await openM14Session(restarted, fixture);
      await expect(restarted.window.locator(`.schedule-trigger-card[aria-label="${title}"]`)).toHaveCount(1, { timeout: 45_000 });
      await expect(restarted.window.getByText(replyText).first()).toBeVisible({ timeout: 60_000 });
      const due2 = await moveNextAtDue(dataDir, task.id);
      const delivered2 = await waitForDelivery(restarted, sessionId, task.id, 2, 150_000);
      expect(delivered2.history.filter((row) => row.dueAt === due2)).toHaveLength(1);
      await waitForRunTerminal(restarted, sessionId, delivered2.history[0].runId, 120_000);
      await delay(2_000);
      expect(await readHistory(restarted, sessionId, task.id)).toHaveLength(2);

      const activeRestarted = restarted;
      // Task delete clears its history and never revives after reload.
      const deleteTaskId = task.id;
      await packagedApi(activeRestarted, `${schedulePath(sessionId, deleteTaskId)}?expectedUpdatedAt=${encodeURIComponent((await readSchedule(activeRestarted, sessionId, deleteTaskId)).updatedAt)}`, { method: "DELETE" });
      scheduleIds.splice(scheduleIds.indexOf(deleteTaskId), 1);
      expect(await scheduleRow(dataDir, deleteTaskId)).toBeUndefined();
      expect(await deliveryRows(dataDir, deleteTaskId)).toHaveLength(0);
      await delay(1_500);
      expect((await packagedApi(activeRestarted, schedulePath(sessionId, deleteTaskId))).status).toBe(404);
      expect(await deliveryRows(dataDir, deleteTaskId)).toHaveLength(0);

      // Session deletion cascades schedules and deliveries.
      const tempSession = await createM14SessionInProject(activeRestarted, { projectId: fixture.projectId }, modelProfileId, `M14-WIN-41 删除会话 ${suffix}`);
      const tempTask = await createScheduleApi(activeRestarted, tempSession.sessionId, { title: "cascade", prompt: "p", every_seconds: 3600, target: "this_session" });
      expect(tempTask.status, tempTask.text).toBe(201);
      await insertDeliveries(dataDir, { id: tempTask.body.id, sessionId: tempSession.sessionId }, 2);
      const deletedSession = await packagedApi(activeRestarted, sessionPath(tempSession.sessionId), { method: "DELETE", data: { confirmationId: tempSession.sessionId } });
      expect(deletedSession.status, deletedSession.text).toBe(200);
      expect((await scheduleSessionRows(dataDir, tempSession.sessionId))).toHaveLength(0);
      expect(await deliveryRows(dataDir, tempTask.body.id)).toHaveLength(0);

      // Archive auto-pauses the SQLite row; restore keeps it paused.
      const archiveSession = await createM14SessionInProject(activeRestarted, { projectId: fixture.projectId }, modelProfileId, `M14-WIN-41 归档 ${suffix}`);
      const archiveTask = await createScheduleApi(activeRestarted, archiveSession.sessionId, { title: "arch", prompt: "p", every_seconds: 3600, target: "this_session" });
      expect(archiveTask.status, archiveTask.text).toBe(201);
      const archived = await packagedApi(activeRestarted, `${sessionPath(archiveSession.sessionId)}/archive`, { method: "POST" });
      expect(archived.status).toBe(200);
      const archivedRow = await scheduleRow(dataDir, archiveTask.body.id);
      expect(archivedRow.state).toBe("paused");
      expect(archivedRow.next_at).toBeNull();
      await packagedApi(activeRestarted, `${sessionPath(archiveSession.sessionId)}/restore`, { method: "POST" });
      expect((await scheduleRow(dataDir, archiveTask.body.id)).state).toBe("paused");

      // Session move updates schedules.project.
      const project2 = await packagedApi(activeRestarted, "/api/projects", { method: "POST", data: { name: `M14-WIN-41 项目2 ${suffix}` } });
      expect(project2.status, project2.text).toBe(201);
      project2Id = String(project2.body.project?.id ?? project2.body.id);
      const movedSession = await createM14SessionInProject(activeRestarted, { projectId: fixture.projectId }, modelProfileId, `M14-WIN-41 移动 ${suffix}`);
      const movedTask = await createScheduleApi(activeRestarted, movedSession.sessionId, { title: "moved", prompt: "p", every_seconds: 3600, target: "this_session" });
      expect(movedTask.status, movedTask.text).toBe(201);
      const move = await packagedApi(activeRestarted, `${sessionPath(movedSession.sessionId)}/move`, { method: "POST", data: { projectId: project2Id } });
      expect(move.status, move.text).toBe(200);
      const movedRow = await scheduleRow(dataDir, movedTask.body.id);
      expect(movedRow.project).toBe(project2Id);
      expect((await readSchedule(activeRestarted, movedSession.sessionId, movedTask.body.id)).projectId).toBe(project2Id);

      // Project deletion cascades schedules.
      const project3 = await packagedApi(activeRestarted, "/api/projects", { method: "POST", data: { name: `M14-WIN-41 项目3 ${suffix}` } });
      expect(project3.status).toBe(201);
      const project3Id = String(project3.body.project?.id ?? project3.body.id);
      const project3Session = String(project3.body.firstSession.id);
      const project3Task = await createScheduleApi(activeRestarted, project3Session, { title: "proj", prompt: "p", every_seconds: 3600, target: "this_session" });
      expect(project3Task.status, project3Task.text).toBe(201);
      const deletedProject = await packagedApi(activeRestarted, `/api/projects/${encodeURIComponent(project3Id)}`, { method: "DELETE", data: { confirmationId: project3Id } });
      expect(deletedProject.status, deletedProject.text).toBe(200);
      expect(await scheduleSessionRows(dataDir, project3Session)).toHaveLength(0);

      // History 50 cap in another session.
      const capSession = await createM14SessionInProject(activeRestarted, { projectId: fixture.projectId }, modelProfileId, `M14-WIN-41 历史上限 ${suffix}`);
      const capTask = await createScheduleApi(activeRestarted, capSession.sessionId, { title: "cap", prompt: "cap", every_seconds: 3600, target: "this_session" });
      expect(capTask.status, capTask.text).toBe(201);
      await insertDeliveries(dataDir, { id: capTask.body.id, sessionId: capSession.sessionId }, 51, Date.now() - 100_000);
      const capDue = await moveNextAtDue(dataDir, capTask.body.id);
      await waitUntil(async () => (await readHistory(activeRestarted, capSession.sessionId, capTask.body.id)).some((row) => row.dueAt === capDue), Boolean, 90_000, 1_200);
      const capHistory = await readHistory(activeRestarted, capSession.sessionId, capTask.body.id);
      expect(capHistory).toHaveLength(50);
      expect(await deliveryRows(dataDir, capTask.body.id)).toHaveLength(50);
      expect((await packagedApi(activeRestarted, `${schedulePath(capSession.sessionId, capTask.body.id)}/history?limit=51`)).status).toBe(400);
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) await deleteM14Project(client, fixture);
      if (project2Id) await packagedApi(restarted ?? client, `/api/projects/${encodeURIComponent(project2Id)}`, { method: "DELETE", data: { confirmationId: project2Id } }).catch(() => undefined);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });





  /**
   * E2E-META
   * Purpose: Long-output truncation, non-zero exit, UTF-8/long paths, foreground exclusion, boundary payload rendering and cross-endpoint statistics.
   * Steps:
   *   1. With real credentials, run a >4000-char non-zero-exit background command and a Chinese UTF-8 long-path command; verify truncated tail, exit warning, full clipboard copy and foreground exclusion.
   *   2. Inject boundary task payloads through the window route and verify folding, clamps, aliases, exit codes, unknown-kind filtering, long command copy and no renderer errors.
   *   3. Insert 21 terminal shell rows in SQLite, verify the API/UI 20 cap, sidebar priority and summary/menu consistency recovery.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local loopback stub, or real E2E_LLM_* when available for the Runner output subitem.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack, isolated SQLite fixture and window route boundary payloads.
   * Credentials: Isolated dataDir token; stub or real model credentials.
   * CostSideEffects: Temporary dataDir/project/schedules/rows removed; short real turns only when configured.
   */
  test("E2E-M14-WIN-12: long output tail, non-zero exit, UTF-8 path, route boundaries and stats consistency", async ({}, info) => {
    test.setTimeout(1_800_000);
    const setup = await setupStubClient(info, "WIN-12", { realIfAvailable: true });
    const { client, stub, replyText, suffix, real, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let capSession: Awaited<ReturnType<typeof createM14SessionInProject>> | undefined;
    const insertedIds: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      const readyMarker = real ? `READY-${suffix}` : replyText;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-12 会话 ${suffix}`, { approvalMode: "always_allow" });
      await seedAssistantTurn(client, fixture, modelProfileId, real ? `Reply with exactly ${readyMarker} and nothing else.` : "Reply with READY.", readyMarker);

      if (real) {
        await waitForRunnerShellReady(client);
        const tailMarker = `TAIL-${suffix}`;
        const headMarker = `HEAD-${suffix}`;
        const longCommand = `echo ${headMarker}; printf 'Z%.0s' {1..5000}; echo; echo ${tailMarker}; exit 3`;
        const longRun = await sendUiPrompt(client, backgroundCommandPrompt(longCommand), { modelProfileId });
        expect((await waitForRunTerminal(client, fixture.sessionId, longRun.runId!, 240_000)).status).toBe("completed");
        const longTask = await waitForBackgroundTask(client, fixture.sessionId,
          (task) => task.kind === "execution" && String(task.command ?? task.title).includes(tailMarker), ["completed", "failed"], 120_000);
        expect(longTask.exitCode).toBe(3);
        expect(longTask.output).toBeTruthy();
        expect(longTask.output.length).toBeLessThanOrEqual(4_000);
        expect(longTask.output.endsWith(tailMarker)).toBe(true);
        expect(longTask.output.includes(headMarker)).toBe(false);

        const chineseFile = `中文文件-${suffix}-${"长".repeat(20)}.txt`;
        const chineseMarker = `中文输出-${suffix}`;
        const chineseCommand = `printf '${chineseMarker}\\n' > '${chineseFile}'; cat '${chineseFile}'`;
        const chineseRun = await sendUiPrompt(client, backgroundCommandPrompt(chineseCommand), { modelProfileId });
        expect((await waitForRunTerminal(client, fixture.sessionId, chineseRun.runId!, 240_000)).status).toBe("completed");
        const chineseTask = await waitForBackgroundTask(client, fixture.sessionId,
          (task) => task.kind === "execution" && String(task.command ?? task.title).includes(chineseFile), ["completed", "failed"], 120_000);
        expect(chineseTask.exitCode).toBe(0);
        expect(chineseTask.output).toContain(chineseMarker);
        expect(chineseTask.output).not.toContain("\uFFFD");

        const fgToken = `FG-${suffix}`;
        const fgRun = await sendUiPrompt(client, `Use the run_shell tool exactly once in the foreground with this command and then reply with one short sentence: echo ${fgToken}`, { modelProfileId });
        expect((await waitForRunTerminal(client, fixture.sessionId, fgRun.runId!, 240_000)).status).toBe("completed");
        const apiTasks = (await listBackgroundTasks(client, fixture.sessionId)).tasks;
        expect(apiTasks.some((task) => String(task.command ?? task.title).includes(fgToken))).toBe(false);
        expect(apiTasks.filter((task) => task.kind === "execution")).toHaveLength(2);

        await openM14Session(client, fixture);
        await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 45_000 });
        const popover = await openBackgroundPopover(win);
        const row = await expandBackgroundRow(popover, "execution", longTask.id);
        await expect(row.locator(".background-task-output")).toContainText(tailMarker);
        await expect(row.locator(".background-task-output")).not.toContainText(headMarker);
        await expect(row.locator(".background-task-status-mark.is-warning, .background-task-status-mark.is-failed")).toHaveCount(1);
        await expect(row).toContainText("exit code: 3");
        await row.locator(".background-task-command-row .answer-tool").click();
        await expect.poll(() => readClipboard(client)).toBe(longCommand);
        const chineseRow = await expandBackgroundRow(popover, "execution", chineseTask.id);
        await expect(chineseRow.locator(".background-task-output")).toContainText(chineseMarker);
        await chineseRow.locator(".background-task-command-row .answer-tool").click();
        await expect.poll(() => readClipboard(client)).toContain(chineseFile);
        await expect.poll(() => readClipboard(client)).toContain(chineseMarker);
        const projectSessions = await packagedApi(client, `/api/projects/${encodeURIComponent(fixture.projectId)}/sessions`);
        expect(projectSessions.status).toBe(200);
        const summary = (projectSessions.body as any[]).find((session) => session.id === fixture!.sessionId)?.background;
        const counts = (await listBackgroundTasks(client, fixture.sessionId)).counts;
        expect(summary).toMatchObject({ active: counts.active, blocked: counts.blocked, paused: counts.paused });
        const dbBackground = await withCatalogDb(dataDir, (db) => {
          const rows = db.prepare("SELECT record FROM shell_executions WHERE session = ?").all(fixture!.sessionId) as Array<{ record: string }>;
          return rows.map((row) => JSON.parse(row.record)).filter((record) => record.background === true).length;
        });
        expect(dbBackground).toBe(2);
        annotateBlocked(info, "snapshot-origin Evolve exclusion could not be constructed through the packaged API; covered by service/Linux auxiliary evidence");
      } else {
        annotateBlocked(info, "WIN-12 real background long-output/UTF-8 Runner subitem requires E2E_LLM_*");
      }

      // Route-injected boundary payloads (always).
      const errors = trackRendererErrors(win);
      let payload: any = { tasks: [], counts: { active: 0, blocked: 0, paused: 0, completed: 0 } };
      const route = await installBackgroundRoute(win, (request) => {
        if (request.method === "GET" && request.kind === undefined) return { status: 200, body: payload };
        if (request.method === "POST" && request.action === "stop") return { status: 409, body: { error: "stop not used in boundary payload" } };
        return { status: 404, body: { error: "unexpected" } };
      });
      const make = (kind: string, id: string, status: string, extra: Record<string, unknown> = {}) => ({
        id, kind, title: `任务-${id}`, status, startedAt: "2026-12-01T08:00:00.000Z",
        summary: "summary", actions: ["stop"], detailRef: { kind, id }, ...extra,
      });
      const resetStoredUi = () => win.evaluate((sid) => { localStorage.removeItem(`background-tasks:${sid}`); }, fixture!.sessionId);
      const setPayload = (tasks: any[], counts?: any) => {
        payload = { tasks, counts: counts ?? {
          active: tasks.filter((task) => ["running", "paused", "blocked"].includes(task.status)).length,
          blocked: tasks.filter((task) => task.status === "blocked").length,
          paused: tasks.filter((task) => task.status === "paused").length,
          completed: tasks.filter((task) => !["running", "paused", "blocked"].includes(task.status)).length,
        } };
      };

      // 0 tasks: entry disappears with no zero/empty copy.
      setPayload([]);
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toHaveCount(0, { timeout: 15_000 });
      await expect(win.locator("body")).not.toContainText("0 个后台任务");
      await expect(win.locator("body")).not.toContainText("暂无后台任务");

      // 6 active rows do not fold; 7 fold and expand.
      setPayload(Array.from({ length: 6 }, (_, index) => make("execution", `a-${index + 1}`, "running")));
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("6 个后台任务", { timeout: 15_000 });
      let pop = await openBackgroundPopover(win);
      await expect(pop).toContainText("进行中 · 6");
      await expect(pop.locator(".background-task-row")).toHaveCount(6);
      await expect(pop.locator(".background-tasks-more")).toHaveCount(0);
      setPayload(Array.from({ length: 7 }, (_, index) => make("execution", `b-${index + 1}`, "running")));
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("7 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop.locator(".background-task-row")).toHaveCount(5);
      await expect(pop.locator(".background-tasks-more")).toHaveText("显示其余 2 个");
      await pop.locator(".background-tasks-more").click();
      await expect(pop.locator(".background-task-row")).toHaveCount(7);
      await expect(pop.locator(".background-tasks-more")).toHaveText("收起");

      // 7 ended rows fold at the same threshold.
      setPayload(Array.from({ length: 7 }, (_, index) => make("evolve", `e-${index + 1}`, "completed", { actions: [] })));
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("7 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop).toContainText("已结束 · 7");
      await expect(pop.locator(".background-task-row")).toHaveCount(5);
      await expect(pop.locator(".background-tasks-more")).toHaveText("显示其余 2 个");
      await pop.locator(".background-tasks-more").click();
      await expect(pop.locator(".background-task-row")).toHaveCount(7);

      // Boundary fields, aliases, clamps, malformed payload, inconsistent counts resolved by tasks.
      const longChineseCommand = `echo ${"中文路径-".repeat(12)}${suffix}`;
      const malformed = [
        { id: "sparse-1", kind: "execution", status: "running", actions: ["stop"] },
        { id: "sparse-2", kind: "evolve", status: "queued", actions: ["stop"] },
        { id: "unknown-kind", kind: "mystery", title: `未知类型-${suffix}`, status: "running", actions: ["stop"] },
        { id: "alias-succeeded", kind: "evolve", title: `已完成别名-${suffix}`, status: "succeeded", actions: [] },
        { id: "alias-cancelled", kind: "evolve", title: `已停止别名-${suffix}`, status: "cancelled", actions: [] },
        { id: "alias-timedout", kind: "evolve", title: `失败别名-${suffix}`, status: "timed_out", actions: [] },
        { id: "alias-pausing", kind: "evolve", title: `暂停中别名-${suffix}`, status: "pausing", actions: ["stop"] },
        { id: "unknown-status", kind: "evolve", title: `未知状态-${suffix}`, status: "weird", actions: ["stop"] },
        { id: "bad-time", kind: "evolve", title: `非法时间-${suffix}`, status: "completed", startedAt: "not-a-date", finishedAt: "also-bad", actions: [] },
        { id: "pct-over", kind: "idea", title: `进度超限-${suffix}`, status: "running", progress: { percent: 150 }, actions: ["stop"] },
        { id: "pct-neg", kind: "idea", title: `进度负值-${suffix}`, status: "running", progress: { percent: -5 }, actions: ["stop"] },
        { id: "count-mid", kind: "idea", title: `计数进度-${suffix}`, status: "paused", progress: { current: 3, total: 10 }, actions: ["stop"] },
        { id: "count-over", kind: "idea", title: `计数超限-${suffix}`, status: "running", progress: { current: 12, total: 10 }, actions: ["stop"] },
        { id: "no-total", kind: "idea", title: `缺总数-${suffix}`, status: "running", progress: { current: 2 }, actions: ["stop"] },
        { id: "exit-zero", kind: "execution", title: `零退出-${suffix}`, status: "completed", exitCode: 0, actions: [] },
        { id: "exit-nonzero", kind: "execution", title: `非零退出-${suffix}`, status: "completed", exitCode: 3, actions: [] },
        { id: "exit-missing", kind: "execution", title: `缺退出码-${suffix}`, status: "completed", actions: [] },
        { id: "long-cmd", kind: "execution", status: "running", title: longChineseCommand, command: longChineseCommand, shell: "bash", actions: ["stop"] },
        { id: "no-actions", kind: "evolve", title: `无动作-${suffix}`, status: "running" },
        { id: "weird-actions", kind: "evolve", title: `非数组动作-${suffix}`, status: "running", actions: "stop" },
        { id: "mixed-actions", kind: "evolve", title: `混合动作-${suffix}`, status: "running", actions: ["pause", "stop", "unknown"] },
      ];
      setPayload(malformed as any[], { active: 99, blocked: 99, paused: 99, completed: 99 });
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("20 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop).toContainText("进行中 · 13");
      await expect(pop).toContainText("已结束 · 7");
      await expect(pop).not.toContainText(`未知类型-${suffix}`);
      const activeSection = pop.locator(".background-tasks-group").filter({ hasText: /进行中/ });
      const endedSection = pop.locator(".background-tasks-group").filter({ hasText: /已结束/ });
      if (await activeSection.locator(".background-tasks-more").count() && /显示其余/.test(await activeSection.locator(".background-tasks-more").innerText())) await activeSection.locator(".background-tasks-more").click();
      if (await endedSection.locator(".background-tasks-group-toggle").count() && await endedSection.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await endedSection.locator(".background-tasks-group-toggle").click();
      }
      if (await endedSection.locator(".background-tasks-more").count() && /显示其余/.test(await endedSection.locator(".background-tasks-more").innerText())) await endedSection.locator(".background-tasks-more").click();
      await expect(pop.locator(".background-task-row")).toHaveCount(20);
      await expect(win.locator("body")).not.toContainText("NaN");
      await expect(await backgroundPopoverRow(pop, "evolve", "alias-succeeded")).toHaveClass(/is-completed/);
      await expect(await backgroundPopoverRow(pop, "evolve", "alias-cancelled")).toHaveClass(/is-stopped/);
      await expect(await backgroundPopoverRow(pop, "evolve", "alias-timedout")).toHaveClass(/is-failed/);
      await expect(await backgroundPopoverRow(pop, "evolve", "alias-pausing")).toHaveClass(/is-running/);
      await expect(await backgroundPopoverRow(pop, "evolve", "unknown-status")).toHaveClass(/is-running/);
      await expect(await backgroundPopoverRow(pop, "evolve", "bad-time")).toContainText(`非法时间-${suffix}`);
      const pctOver = await expandBackgroundRow(pop, "idea", "pct-over");
      await expect(pctOver.locator(".background-task-progress-text")).toHaveText("100%");
      const pctNeg = await expandBackgroundRow(pop, "idea", "pct-neg");
      await expect(pctNeg.locator(".background-task-progress-text")).toHaveText("0%");
      const countMid = await expandBackgroundRow(pop, "idea", "count-mid");
      await expect(countMid.locator(".background-task-progress-text")).toHaveText("3 / 10 · 30%");
      const countOver = await expandBackgroundRow(pop, "idea", "count-over");
      await expect(countOver.locator(".background-task-progress-text")).toHaveText("12 / 10 · 100%");
      const noTotal = await expandBackgroundRow(pop, "idea", "no-total");
      await expect(noTotal.locator(".background-task-progress")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", "exit-zero")).toContainText("exit code: 0");
      const exitNonZero = await backgroundPopoverRow(pop, "execution", "exit-nonzero");
      await expect(exitNonZero.locator(".background-task-status-mark.is-warning")).toHaveCount(1);
      await expect(await backgroundPopoverRow(pop, "execution", "exit-missing").locator(".background-task-exit")).toHaveCount(0);
      const longRow = await backgroundPopoverRow(pop, "execution", "long-cmd");
      await expect(longRow.locator(".background-task-title")).toHaveAttribute("title", longChineseCommand);
      const expandedLong = await expandBackgroundRow(pop, "execution", "long-cmd");
      await expect(expandedLong.locator(".background-task-command")).toContainText(longChineseCommand);
      await expandedLong.locator(".background-task-command-row .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toBe(longChineseCommand);
      await expect(await backgroundPopoverRow(pop, "evolve", "no-actions").locator(".background-task-stop")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "evolve", "weird-actions").locator(".background-task-stop")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "evolve", "mixed-actions").locator(".background-task-stop")).toHaveCount(1);
      await expect(await backgroundPopoverRow(pop, "execution", "exit-nonzero").locator(".background-task-stop")).toHaveCount(0);

      // Server 20-terminal cap: 21 DB rows -> API returns 20 and UI shows 20 consistently.
      await route.dispose();
      capSession = await createM14SessionInProject(client, fixture, modelProfileId, `M14-WIN-12 终态上限 ${suffix}`);
      insertedIds.push(...await insertShellExecutionRows(dataDir, capSession.sessionId, 21, `cap21-${suffix}`));
      const cappedList = await listBackgroundTasks(client, capSession.sessionId);
      expect(cappedList.tasks).toHaveLength(20);
      expect(cappedList.tasks.every((task) => task.kind === "execution")).toBe(true);
      expect(cappedList.counts.completed).toBe(20);
      const dbRowCount = await withCatalogDb(dataDir, (db) => Number((db.prepare("SELECT COUNT(*) AS count FROM shell_executions WHERE session = ?").get(capSession!.sessionId) as any).count));
      expect(dbRowCount).toBe(21);
      const capMarker = real ? readyMarker : replyText;
      await seedAssistantTurn(client, { ...capSession, projectName: fixture.projectName }, modelProfileId, real ? `Reply with exactly ${capMarker} and nothing else.` : "Reply with READY.", capMarker);
      await openM14Session(client, { ...capSession, projectName: fixture.projectName });
      await expect(win.locator(".background-tasks-entry")).toContainText("20 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop).toContainText("已结束 · 20");
      await expect(pop.locator(".background-task-row")).toHaveCount(5);
      await expect(pop.locator(".background-tasks-more")).toHaveText("显示其余 15 个");
      await pop.locator(".background-tasks-more").click();
      await expect(pop.locator(".background-task-row")).toHaveCount(20);
      await pop.locator(".background-tasks-clear").click();
      await expect(win.locator(".background-tasks-entry")).toHaveCount(0, { timeout: 15_000 });
      await deleteShellExecutionRows(dataDir, insertedIds);
      insertedIds.length = 0;
      await deleteM14Session(client, capSession.sessionId);
      capSession = undefined;

      // Sidebar priority blocked > running > paused and menu/entry based on actual tasks.
      const summaryRoute = await installBackgroundRoute(win, (request) => {
        if (request.method === "GET" && request.kind === undefined) {
          return { status: 200, body: { tasks: [make("execution", "one-running", "running")], counts: { active: 3, blocked: 1, paused: 1, completed: 0 } } };
        }
        return { status: 409, body: { error: "not used" } };
      });
      let summary = { active: 3, blocked: 1, paused: 1 };
      const sessionListPattern = "**/api/projects/*/sessions**";
      const sessionListResponder = await createRouteResponder();
      const sessionListHandler = async (routeArg: any) => {
        if (routeArg.request().method() !== "GET") return routeArg.continue();
        const target = new URL(routeArg.request().url());
        const listResponse = await packagedApi(client, `${target.pathname}${target.search}`);
        if (listResponse.status !== 200) return routeArg.continue();
        const list = listResponse.body;
        const next = Array.isArray(list) ? list.map((session: any) => session.id === fixture!.sessionId ? { ...session, background: summary } : session) : list;
        await sessionListResponder.fulfill(routeArg, { status: 200, body: next });
      };
      await win.route(sessionListPattern, sessionListHandler);
      for (const [value, expected] of [
        [{ active: 3, blocked: 1, paused: 1 }, "blocked"],
        [{ active: 2, blocked: 0, paused: 1 }, "running"],
        [{ active: 1, blocked: 0, paused: 1 }, "paused"],
      ] as const) {
        summary = { ...value };
        await openM14Session(client, fixture);
        const activeRow = win.locator(".side-row.side-sub.is-active");
        await expect(activeRow.locator(`.side-bg-status.is-${expected}`)).toBeVisible({ timeout: 15_000 });
        await expect(win.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 15_000 });
      }
      summary = { active: 5, blocked: 4, paused: 3 };
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 15_000 });
      const actualPop = await openBackgroundPopover(win);
      await expect(actualPop.locator(".background-task-row")).toHaveCount(1);
      await expect(actualPop).toContainText("进行中 · 1");
      annotateBlocked(info, "product confirmation #11: session summary and background list can diverge briefly; menu/entry strictly use the actual task list and the sidebar priority was verified for consistent summaries");
      await win.unroute(sessionListPattern, sessionListHandler).catch(() => undefined);
      await sessionListResponder.close();
      await summaryRoute.dispose();
      await openM14Session(client, fixture);
      expect(await rendererErrors(win, errors)).toEqual([]);
    } finally {
      if (insertedIds.length) await deleteShellExecutionRows(dataDir, insertedIds).catch(() => undefined);
      if (capSession) await deleteM14Session(client, capSession.sessionId);
      if (fixture) await deleteM14Project(client, fixture);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Background-task UI concurrency: dismissed persistence, in-flight stop/clear, list ordering, session isolation and duplicate notification wakes.
   * Steps:
   *   1. Control list/stop responses through the window route to verify cleared items do not revive, stop/clear/duplicate clicks are idempotent and final states converge.
   *   2. Switch sessions with per-session dismissed state and verify no popover/task leakage.
   *   3. Insert duplicate and batched background notifications in SQLite: one wake per event, merged busy-wait batch and restart uniqueness.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub (with optional response delay).
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack, controlled window route and isolated SQLite notification fixtures.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/sessions/rows removed.
   */
  test("E2E-M14-WIN-13: clear/stop/poll races, session isolation and duplicate notification wake idempotency", async ({}, info) => {
    test.setTimeout(1_800_000);
    const setup = await setupStubClient(info, "WIN-13");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixtureA: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let fixtureB: Awaited<ReturnType<typeof createM14SessionInProject>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    const extraSessions: string[] = [];
    const scheduleIds: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixtureA = await createM14ProjectSession(client, modelProfileId, `M14-WIN-13 会话A ${suffix}`);
      await seedAssistantTurn(client, fixtureA, modelProfileId, "Reply with READY-A.", replyText);
      fixtureB = await createM14SessionInProject(client, fixtureA, modelProfileId, `M14-WIN-13 会话B ${suffix}`);
      await seedAssistantTurn(client, { ...fixtureB, projectName: fixtureA.projectName }, modelProfileId, "Reply with READY-B.", replyText);
      const sessionA = fixtureA.sessionId;
      const sessionB = fixtureB.sessionId;
      const make = (kind: string, id: string, status: string, extra: Record<string, unknown> = {}) => ({
        id, kind, title: `任务-${id}`, status, startedAt: "2026-12-01T08:00:00.000Z",
        summary: "summary", actions: ["running", "paused", "blocked"].includes(status) ? ["stop"] : [],
        detailRef: { kind, id }, ...extra,
      });
      const countsFor = (tasks: any[]) => ({
        active: tasks.filter((task) => ["running", "paused", "blocked"].includes(task.status)).length,
        blocked: tasks.filter((task) => task.status === "blocked").length,
        paused: tasks.filter((task) => task.status === "paused").length,
        completed: tasks.filter((task) => !["running", "paused", "blocked"].includes(task.status)).length,
      });
      const tasksBySession = new Map<string, any[]>([
        [sessionA, []],
        [sessionB, []],
      ]);
      let listOverride: ((request: any, index: number) => ControlledRouteReply | undefined | Promise<ControlledRouteReply | undefined>) | undefined;
      let stopOverride: ((request: any) => ControlledRouteReply | undefined | Promise<ControlledRouteReply | undefined>) | undefined;
      const listCounts: Record<string, number> = {};
      const stopRequests: any[] = [];
      const route = await installBackgroundRoute(win, async (request) => {
        const tasks = tasksBySession.get(request.sessionId) ?? [];
        if (request.method === "GET" && request.kind === undefined) {
          listCounts[request.sessionId] = (listCounts[request.sessionId] ?? 0) + 1;
          const over = listOverride ? await listOverride(request, listCounts[request.sessionId]) : undefined;
          if (over) return over;
          return { status: 200, body: { tasks: [...tasks], counts: countsFor(tasks) } };
        }
        if (request.method === "POST" && request.action === "stop") {
          stopRequests.push(request);
          const over = stopOverride ? await stopOverride(request) : undefined;
          if (over) return over;
          const target = tasks.find((task) => task.kind === request.kind && task.id === request.id);
          if (!target) return { status: 404, body: { error: "Background task not found" } };
          target.status = "stopped";
          target.actions = [];
          target.finishedAt = new Date().toISOString();
          return { status: 200, body: { task: { ...target } } };
        }
        return { status: 404, body: { error: "not found" } };
      });

      // 1. Cleared ended item persists and a new terminal item appears.
      tasksBySession.set(sessionA, [
        make("execution", "active-a1", "running"),
        make("execution", "ended-e1", "completed"),
      ]);
      await openM14Session(client, fixtureA);
      await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 30_000 });
      let pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "ended-e1")).toBeVisible();
      await pop.locator(".background-tasks-clear").click();
      await expect(await backgroundPopoverRow(pop, "execution", "ended-e1")).toHaveCount(0);
      const stored = await win.evaluate((sid) => localStorage.getItem(`background-tasks:${sid}`) ?? "", sessionA);
      expect(stored).toContain("execution:ended-e1");
      tasksBySession.set(sessionA, [
        make("execution", "active-a1", "running"),
        make("execution", "ended-e1", "completed"),
        make("execution", "ended-e2", "completed"),
      ]);
      await openM14Session(client, fixtureA);
      await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "ended-e1")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", "ended-e2")).toBeVisible();

      // 2. Stop in flight while clearing ended: clear does not call stop and does not hit another active task.
      tasksBySession.set(sessionA, [
        make("execution", "active-c1", "running"),
        make("execution", "active-c2", "running"),
        make("execution", "ended-c3", "completed"),
      ]);
      let stopStartedResolve: (() => void) | undefined;
      const stopStarted = new Promise<void>((resolveStop) => { stopStartedResolve = resolveStop; });
      stopOverride = async (request) => {
        if (request.id !== "active-c1") return undefined;
        stopStartedResolve?.();
        await delay(1_200);
        const target = tasksBySession.get(sessionA)!.find((task) => task.id === "active-c1")!;
        target.status = "stopped";
        target.actions = [];
        return { status: 200, body: { task: { ...target } } };
      };
      await openM14Session(client, fixtureA);
      await expect(win.locator(".background-tasks-entry")).toContainText("3 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      const rowC1 = await backgroundPopoverRow(pop, "execution", "active-c1");
      const stopBefore = stopRequests.length;
      await rowC1.locator(".background-task-stop").click();
      await rowC1.locator(".background-task-stop").click();
      await stopStarted;
      await pop.locator(".background-tasks-clear").click();
      await expect(await backgroundPopoverRow(pop, "execution", "ended-c3")).toHaveCount(0);
      const rowC2 = await backgroundPopoverRow(pop, "execution", "active-c2");
      await expect(rowC2).toBeVisible();
      await expect(rowC2.locator(".background-task-stop")).toBeVisible();
      await expect(rowC1).toHaveClass(/is-stopped/, { timeout: 15_000 });
      await expect(rowC2).toHaveClass(/is-running/);
      expect(stopRequests.slice(stopBefore).map((request) => `${request.kind}:${request.id}`)).toEqual(["execution:active-c1"]);
      stopOverride = undefined;

      // 3. Delayed/old list responses do not leave a stale running state.
      tasksBySession.set(sessionA, [make("execution", "stale-d1", "stopped", { actions: [] })]);
      let delayedServed = 0;
      listOverride = (request, index) => {
        if (request.sessionId !== sessionA) return undefined;
        if (index <= 2) {
          delayedServed += 1;
          return { status: 200, body: { tasks: [make("execution", "stale-d1", "running")], counts: { active: 1, blocked: 0, paused: 0, completed: 0 } }, delayMs: 1_200 };
        }
        return undefined;
      };
      listCounts[sessionA] = 0;
      await openM14Session(client, fixtureA);
      await expect.poll(() => delayedServed, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
      await delay(4_500);
      pop = await openBackgroundPopover(win);
      await expect(await backgroundPopoverRow(pop, "execution", "stale-d1")).toHaveClass(/is-stopped/);
      listOverride = undefined;

      // 4. Stop/complete race converges to one terminal state.
      tasksBySession.set(sessionA, [make("execution", "race-e1", "running")]);
      stopOverride = async (request) => {
        const target = tasksBySession.get(sessionA)!.find((task) => task.id === "race-e1")!;
        target.status = "completed";
        target.actions = [];
        return { status: 200, body: { task: { ...target } } };
      };
      await openM14Session(client, fixtureA);
      await expect(win.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      const rowE1 = await backgroundPopoverRow(pop, "execution", "race-e1");
      await rowE1.locator(".background-task-stop").click();
      await rowE1.locator(".background-task-stop").click();
      await expect(rowE1).toHaveClass(/is-completed/, { timeout: 15_000 });
      await expect(rowE1.locator(".background-task-stop")).toHaveCount(0);
      await expect(pop.locator(".background-task-error")).toHaveCount(0);
      stopOverride = undefined;

      // 5. Rapid duplicate clicks: stop confirm is one POST; clear/expand stay idempotent.
      tasksBySession.set(sessionA, [make("execution", "idem-f1", "running"), make("execution", "ended-f2", "completed")]);
      await openM14Session(client, fixtureA);
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      const beforeIdem = stopRequests.length;
      const rowF1 = await backgroundPopoverRow(pop, "execution", "idem-f1");
      await rowF1.locator(".background-task-stop").click();
      stopOverride = async (request) => {
        await delay(250);
        const target = tasksBySession.get(sessionA)!.find((task) => task.id === "idem-f1")!;
        target.status = "stopped";
        target.actions = [];
        return { status: 200, body: { task: { ...target } } };
      };
      await rowF1.locator(".background-task-stop").dblclick();
      await expect(rowF1).toHaveClass(/is-stopped/, { timeout: 15_000 });
      expect(stopRequests.slice(beforeIdem)).toHaveLength(1);
      stopOverride = undefined;
      await pop.locator(".background-tasks-clear").dblclick().catch(() => undefined);
      await expect(await backgroundPopoverRow(pop, "execution", "ended-f2")).toHaveCount(0);

      // 6. Session isolation: same ended key cleared in A remains visible in B.
      await win.evaluate(([a, b]) => {
        localStorage.removeItem(`background-tasks:${a}`);
        localStorage.removeItem(`background-tasks:${b}`);
      }, [sessionA, sessionB]);
      tasksBySession.set(sessionA, [make("execution", "active-aa", "running"), make("execution", "shared-ended", "completed")]);
      tasksBySession.set(sessionB, [make("execution", "active-bb", "running"), make("execution", "shared-ended", "completed")]);
      await openM14Session(client, fixtureA);
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "shared-ended")).toBeVisible();
      await pop.locator(".background-tasks-clear").click();
      await expect(await backgroundPopoverRow(pop, "execution", "shared-ended")).toHaveCount(0);
      // Switch to B while the popover is open: old popover closes and B has its own dismissed state.
      const bRow = win.locator(".side-row.side-sub").filter({ has: win.locator(".side-session-name").filter({ hasText: fixtureB.title }) }).first();
      await expect(bRow).toBeVisible({ timeout: 15_000 });
      await bRow.locator(".side-session").click();
      await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", sessionB, { timeout: 15_000 });
      await expect(win.locator(".background-tasks-popover")).toHaveCount(0, { timeout: 10_000 });
      await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "shared-ended")).toBeVisible();
      const aRow = win.locator(".side-row.side-sub").filter({ has: win.locator(".side-session-name").filter({ hasText: fixtureA.title }) }).first();
      await aRow.locator(".side-session").click();
      await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", sessionA, { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "shared-ended")).toHaveCount(0);

      // 7. Duplicate notification replay and busy-wait batch wake exactly once.
      const sessionC = await createM14SessionInProject(client, fixtureA, modelProfileId, `M14-WIN-13 通知C ${suffix}`);
      extraSessions.push(sessionC.sessionId);
      await seedAssistantTurn(client, { ...sessionC, projectName: fixtureA.projectName }, modelProfileId, "Reply with READY-C.", replyText);
      const dupSource = `dup-${suffix}`;
      const firstInsert = await insertBackgroundNotification(dataDir, sessionC.sessionId, dupSource);
      expect(firstInsert.changes).toBe(1);
      const secondInsert = await insertBackgroundNotification(dataDir, sessionC.sessionId, dupSource);
      expect(secondInsert.changes).toBe(0);
      expect((await withCatalogDb(dataDir, (db) => db.prepare("SELECT id FROM agent_notifications WHERE session = ? AND source = ?").all(sessionC.sessionId, dupSource))).length).toBe(1);
      const dupWake = await waitForBackgroundNotice(client, sessionC.sessionId, dupSource, 120_000);
      expect(dupWake.run.notificationDelivery?.notifications?.filter((notice: any) => notice.sourceId === dupSource)).toHaveLength(1);
      await delay(3_000);
      expect((await readRuns(client, sessionC.sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(1);
      expect((await insertBackgroundNotification(dataDir, sessionC.sessionId, dupSource)).changes).toBe(0);
      await delay(3_000);
      expect((await readRuns(client, sessionC.sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(1);
      const dupRows = await withCatalogDb(dataDir, (db) => db.prepare("SELECT * FROM agent_notifications WHERE session = ? AND source = ?").all(sessionC.sessionId, dupSource));
      expect(dupRows).toHaveLength(1);
      expect(dupRows[0].read_at).not.toBeNull();
      expect((await readRuns(client, sessionB)).filter((run) => run.automaticWake === true)).toHaveLength(0);

      const sessionD = await createM14SessionInProject(client, fixtureA, modelProfileId, `M14-WIN-13 忙等D ${suffix}`);
      extraSessions.push(sessionD.sessionId);
      await seedAssistantTurn(client, { ...sessionD, projectName: fixtureA.projectName }, modelProfileId, "Reply with READY-D.", replyText);
      await openM14Session(client, { ...sessionD, projectName: fixtureA.projectName });
      stub.setDelay(4_000);
      const beforeBusyRunIds = new Set((await readRuns(client, sessionD.sessionId)).map((run) => run.id));
      const busyComposer = win.locator("#composer-textarea");
      await expect(busyComposer).toBeEnabled({ timeout: 20_000 });
      await busyComposer.fill("Busy foreground short reply.");
      await busyComposer.press("Enter");
      let busyRun: any;
      await waitUntil(async () => {
        const runs = await readRuns(client, sessionD.sessionId);
        busyRun = runs.find((run) => !beforeBusyRunIds.has(run.id));
        return busyRun;
      }, Boolean, 20_000, 500);
      await expect.poll(async () => (await readRuns(client, sessionD.sessionId)).find((run) => run.id === busyRun.id)?.status, { timeout: 15_000 }).toBe("running");
      const source1 = `busy-one-${suffix}`;
      const source2 = `busy-two-${suffix}`;
      await insertBackgroundNotification(dataDir, sessionD.sessionId, source1);
      await insertBackgroundNotification(dataDir, sessionD.sessionId, source2);
      await delay(2_000);
      const runningAtBusy = await readRuns(client, sessionD.sessionId);
      expect(runningAtBusy.filter((run) => run.status === "running")).toHaveLength(1);
      expect(runningAtBusy.filter((run) => run.automaticWake === true)).toHaveLength(0);
      const busyTerminal = await waitForRunTerminal(client, sessionD.sessionId, busyRun.id, 60_000);
      expect(busyTerminal.status, busyTerminal.error).toBe("completed");
      let mergedWake: any;
      await waitUntil(async () => {
        const runs = await readRuns(client, sessionD.sessionId);
        mergedWake = runs.find((run) => run.automaticWake === true);
        return mergedWake;
      }, (run) => Boolean(run && TERMINAL_RUN.test(String(run.status))), 60_000, 1_500);
      expect(mergedWake.status, mergedWake.error).toBe("completed");
      const wakesD = (await readRuns(client, sessionD.sessionId)).filter((run) => run.automaticWake === true);
      expect(wakesD).toHaveLength(1);
      const noticeSources = (mergedWake.notificationDelivery?.notifications ?? []).map((notice: any) => notice.sourceId);
      expect(noticeSources).toEqual(expect.arrayContaining([source1, source2]));
      await delay(4_000);
      expect((await readRuns(client, sessionD.sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(1);
      stub.setDelay(0);

      // Restart: duplicate notifications/wakes stay unique.
      const beforeWakeIds = {
        c: (await readRuns(client, sessionC.sessionId)).filter((run) => run.automaticWake === true).map((run) => run.id),
        d: (await readRuns(client, sessionD.sessionId)).filter((run) => run.automaticWake === true).map((run) => run.id),
      };
      await route.dispose();
      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(4_000);
      expect((await readRuns(restarted, sessionC.sessionId)).filter((run) => run.automaticWake === true).map((run) => run.id)).toEqual(beforeWakeIds.c);
      expect((await readRuns(restarted, sessionD.sessionId)).filter((run) => run.automaticWake === true).map((run) => run.id)).toEqual(beforeWakeIds.d);
      expect((await insertBackgroundNotification(dataDir, sessionC.sessionId, dupSource)).changes).toBe(0);
      await delay(2_000);
      expect((await readRuns(restarted, sessionC.sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(1);
      annotateBlocked(info, "real background command stop/complete concurrency subitem is covered by E2E-M14-45/WIN-11/60; this journey drives the same UI/notification channel with deterministic payloads and SQLite notification fixtures");
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixtureA) await deleteM14Project(client, fixtureA);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });


  /**
   * E2E-META
   * Purpose: Background-task list/history/stop failures, partial engine sources, visibility polling and API restart recovery.
   * Steps:
   *   1. Fail list GETs before and after a successful list; verify entry visibility and retained expansion, then recover.
   *   2. Return 403/404/409/500 stop failures and 502 engine/Runner failures; verify inline errors, no optimistic change and retry.
   *   3. Test Idea source absence, hidden/visible polling, real API restart persistence and renderer error absence.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack, controlled window route and isolated SQLite execution fixture.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/rows removed.
   */
  test("E2E-M14-WIN-14: polling/stop faults, partial sources, visibility and API restart recovery", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupStubClient(info, "WIN-14");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    const insertedIds: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-14 会话 ${suffix}`);
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const errors = trackRendererErrors(win);
      const make = (kind: string, id: string, status: string, extra: Record<string, unknown> = {}) => ({
        id, kind, title: `任务-${id}`, status, startedAt: "2026-12-01T08:00:00.000Z", summary: "summary",
        command: `echo ${id}`, actions: ["running", "paused", "blocked"].includes(status) ? ["stop"] : [],
        detailRef: { kind, id }, ...extra,
      });
      let tasks: any[] = [make("execution", "f1", "running", { command: "echo m14-f1" })];
      let listMode: "ok" | "500" | "abort" = "abort";
      let listCalls = 0;
      const stopQueue: Array<{ status: number; body: any }> = [];
      const stopCalls: any[] = [];
      const route = await installBackgroundRoute(win, (request) => {
        if (request.method === "GET" && request.kind === undefined) {
          listCalls += 1;
          if (listMode === "500") return { status: 500, body: { error: "injected background list 500" } };
          if (listMode === "abort") return { abort: "failed" };
          return {
            status: 200,
            body: {
              tasks: [...tasks],
              counts: {
                active: tasks.filter((task) => ["running", "paused", "blocked"].includes(task.status)).length,
                blocked: tasks.filter((task) => task.status === "blocked").length,
                paused: tasks.filter((task) => task.status === "paused").length,
                completed: tasks.filter((task) => !["running", "paused", "blocked"].includes(task.status)).length,
              },
            },
          };
        }
        if (request.method === "POST" && request.action === "stop") {
          stopCalls.push(request);
          const reply = stopQueue.shift();
          if (reply) return { status: reply.status, body: reply.body };
          const target = tasks.find((task) => task.kind === request.kind && task.id === request.id);
          if (!target) return { status: 404, body: { error: "Background task not found" } };
          target.status = "stopped";
          target.actions = [];
          return { status: 200, body: { task: { ...target } } };
        }
        return { status: 404, body: { error: "not found" } };
      });

      // First GET fails: the entry stays hidden and appears once the route recovers.
      await openM14Session(client, fixture);
      await delay(3_000);
      expect(listCalls).toBeGreaterThanOrEqual(1);
      await expect(win.locator(".background-tasks-entry")).toHaveCount(0);
      listMode = "ok";
      await expect(win.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 15_000 });
      let pop = await openBackgroundPopover(win);
      let row = await expandBackgroundRow(pop, "execution", "f1");
      await expect(row.locator(".background-task-command")).toContainText("m14-f1");

      // Polling failures keep the open popover and expanded content; recovery updates it.
      listMode = "500";
      await delay(3_000);
      await expect(pop).toBeVisible();
      await expect(pop.locator(".background-task-row")).toHaveCount(1);
      await expect(row.locator(".background-task-command")).toContainText("m14-f1");
      listMode = "abort";
      await delay(3_000);
      await expect(pop).toBeVisible();
      await expect(row.locator(".background-task-command")).toContainText("m14-f1");
      tasks = [make("execution", "f1", "running", { command: "echo m14-f1", summary: "updated-summary" })];
      listMode = "ok";
      await expect(row).toContainText("updated-summary", { timeout: 15_000 });
      await expect(pop).toBeVisible();

      // Stop failures: 403/404/409/500 inline errors, row stays active and retry succeeds.
      for (const status of [403, 404, 409, 500]) {
        stopQueue.push({ status, body: { error: `stop refused ${status}` } });
        const stop = row.locator(".background-task-stop");
        await stop.click();
        await expect(stop).toHaveText("确认停止");
        await stop.click();
        await expect(row.locator(".background-task-error[role=alert]")).toContainText(`stop refused ${status}`);
        await expect(row).toHaveClass(/is-running/);
        await expect(stop).toBeEnabled();
        await expect(stop).toHaveText("停止");
      }
      const stop = row.locator(".background-task-stop");
      await stop.click();
      await stop.click();
      await expect(row).toHaveClass(/is-stopped/, { timeout: 15_000 });
      await expect(row.locator(".background-task-error")).toHaveCount(0);
      expect(stopCalls).toHaveLength(5);

      // Partial source / Idea missing: local items still expand, copy and clear.
      await writeClipboard(client, "");
      tasks = [
        make("execution", "exec-local", "running", { command: "echo exec-local" }),
        make("evolve", "evolve-local", "running", { title: `本地Evolve-${suffix}` }),
        make("evolve", "ended-local", "completed", { title: `已结束本地-${suffix}` }),
      ];
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("3 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      const evolveRow = await expandBackgroundRow(pop, "evolve", "evolve-local");
      await expect(evolveRow.locator(".background-task-detail-title")).toContainText(`本地Evolve-${suffix}`);
      await evolveRow.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain(`本地Evolve-${suffix}`);
      await expect.poll(() => readClipboard(client)).toContain("任务 ID: evolve-local");
      // Engine/Runner errors do not fake completion.
      tasks = [
        make("idea", "idea-engine", "running", { title: `Idea引擎-${suffix}` }),
        make("execution", "runner-down", "running", { command: "echo runner-down" }),
      ];
      stopQueue.push({ status: 502, body: { error: "Idea engine unavailable" } });
      stopQueue.push({ status: 502, body: { error: "Runner unavailable" } });
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      const ideaRow = await backgroundPopoverRow(pop, "idea", "idea-engine");
      await ideaRow.locator(".background-task-stop").click();
      await ideaRow.locator(".background-task-stop").click();
      await expect(ideaRow.locator(".background-task-error")).toContainText("Idea engine unavailable");
      await expect(ideaRow).toHaveClass(/is-running/);
      await expect(ideaRow.locator(".background-task-stop")).toBeEnabled();
      const runnerRow = await backgroundPopoverRow(pop, "execution", "runner-down");
      await runnerRow.locator(".background-task-stop").click();
      await runnerRow.locator(".background-task-stop").click();
      await expect(runnerRow.locator(".background-task-error")).toContainText("Runner unavailable");
      await expect(runnerRow).toHaveClass(/is-running/);
      await expect(runnerRow.locator(".background-task-stop")).toBeEnabled();

      // Hidden window stops polling; visible refreshes immediately.
      const beforeHidden = listCalls;
      await win.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await delay(600);
      const hiddenCount = listCalls;
      await delay(3_200);
      expect(listCalls).toBe(hiddenCount);
      expect(hiddenCount).toBeGreaterThanOrEqual(beforeHidden);
      await win.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await expect.poll(() => listCalls, { timeout: 5_000 }).toBeGreaterThan(hiddenCount);

      // Real API restart recovery: insert a terminal execution row and re-open without the route.
      const evolveStatus = await packagedApi(client, "/api/evolve/status");
      annotateBlocked(info, `packaged runtime evolve engine state during test: ${evolveStatus.body?.state ?? "unknown"}; real engine-unavailable failure path was driven through controlled responses`);
      await route.dispose();
      insertedIds.push(...await insertShellExecutionRows(dataDir, fixture.sessionId, 1, `win14-${suffix}`));
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      const persistedRow = await expandBackgroundRow(pop, "execution", insertedIds[0]!);
      await expect(persistedRow).toHaveClass(/is-completed/);
      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(3_000);
      const afterTasks = await listBackgroundTasks(restarted, fixture.sessionId);
      expect(afterTasks.tasks.map((task) => task.id)).toEqual(insertedIds);
      expect(afterTasks.tasks[0].status).toBe("completed");
      expect((await readRuns(restarted, fixture.sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(0);
      await openM14Session(restarted, fixture);
      await expect(restarted.window.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 30_000 });
      expect(await rendererErrors(win, errors)).toEqual([]);
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (insertedIds.length) await deleteShellExecutionRows(dataDir, insertedIds).catch(() => undefined);
      if (fixture) await deleteM14Project(client, fixture);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Background-task stop permissions: cross-session 404, unknown/invalid/foreground rejection, exact target stop and archived-session refusal.
   * Steps:
   *   1. Start two real background commands in session A; stop via session B returns 404 while A tasks stay running.
   *   2. Verify unknown kind/id/actions and foreground executions are rejected; stop one target from A's menu without touching the other.
   *   3. Verify archived-session stop follows the confirmed refuse contract (Bug candidate if accepted) and UI session isolation.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: real
   * LLM: Real OpenAI-compatible endpoint from E2E_LLM_*; short marker replies only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Configured model endpoint, embedded stack and local Runner.
   * Credentials: E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN; isolated dataDir token.
   * CostSideEffects: Billable short model turns and real background commands; temporary dataDir removed.
   */

  /**
   * E2E-META
   * Purpose: Background-task terminal/notification/wake/reply persistence across restart, archive notification drop and DB/count consistency.
   * Steps:
   *   1. Complete a short command, stop a long command, and aggregate Idea/Evolve where available; snapshot tasks, wakes, notifications and messages.
   *   2. Archive a session while its command runs; verify its notification is dropped and restore never wakes.
   *   3. Restart the same dataDir, verify uniqueness of wakes/notices/replies and no duplicate notification after replay.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: real
   * LLM: Real OpenAI-compatible endpoint from E2E_LLM_*; short marker replies only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Configured model endpoint, embedded stack and local Runner.
   * Credentials: E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN; isolated dataDir token.
   * CostSideEffects: Billable short model turns and real background commands; temporary dataDir removed.
   */



  /**
   * E2E-META
   * Purpose: UI boundary payloads for background tasks: fold thresholds, progress clamps, invalid times, exit codes, unknown kinds, long commands, 20 terminal cap and malformed payloads.
   * Steps:
   *   1. Inject 0/6/7 active and ended payloads; verify entry absence, fold thresholds and expand/collapse.
   *   2. Inject sparse/aliased/malformed boundary entries; verify clamps, warning styles, safe titles, full long-command copy and no renderer errors.
   *   3. Verify 20 terminal rows display and a 21-row SQLite input caps to 20 via API/UI, then unroute and recover the real list.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack, controlled window route and isolated SQLite execution fixture.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/sessions/rows removed.
   */
  test("E2E-M14-WIN-17: expand/copy/clear boundary payloads, 20 terminal cap and malformed payloads", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupStubClient(info, "WIN-17");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let capSession: Awaited<ReturnType<typeof createM14SessionInProject>> | undefined;
    const insertedIds: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-WIN-17 会话 ${suffix}`);
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const errors = trackRendererErrors(win);
      let payload: any = { tasks: [], counts: { active: 0, blocked: 0, paused: 0, completed: 0 } };
      const resetStoredUi = () => win.evaluate((sid) => { localStorage.removeItem(`background-tasks:${sid}`); }, fixture!.sessionId);
      const route = await installBackgroundRoute(win, (request) => {
        if (request.method === "GET" && request.kind === undefined) return { status: 200, body: payload };
        if (request.method === "POST" && request.action === "stop") return { status: 409, body: { error: "not used" } };
        return { status: 404, body: { error: "unexpected" } };
      });
      const make = (kind: string, id: string, status: string, extra: Record<string, unknown> = {}) => ({
        id, kind, title: `任务-${id}`, status, startedAt: "2026-12-01T08:00:00.000Z", summary: "summary",
        actions: ["running", "paused", "blocked"].includes(status) ? ["stop"] : [],
        detailRef: { kind, id }, ...extra,
      });
      const setPayload = (tasks: any[]) => {
        payload = {
          tasks, counts: {
            active: tasks.filter((task) => ["running", "paused", "blocked"].includes(task.status)).length,
            blocked: tasks.filter((task) => task.status === "blocked").length,
            paused: tasks.filter((task) => task.status === "paused").length,
            completed: tasks.filter((task) => !["running", "paused", "blocked"].includes(task.status)).length,
          },
        };
      };

      setPayload([]);
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toHaveCount(0, { timeout: 15_000 });
      await expect(win.locator("body")).not.toContainText("0 个后台任务");
      await expect(win.locator("body")).not.toContainText("暂无后台任务");

      setPayload(Array.from({ length: 6 }, (_, index) => make("execution", `six-${index + 1}`, "running")));
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("6 个后台任务", { timeout: 15_000 });
      let pop = await openBackgroundPopover(win);
      await expect(pop.locator(".background-task-row")).toHaveCount(6);
      await expect(pop.locator(".background-tasks-more")).toHaveCount(0);
      setPayload(Array.from({ length: 7 }, (_, index) => make("execution", `seven-${index + 1}`, "running")));
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("7 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop.locator(".background-task-row")).toHaveCount(5);
      await expect(pop.locator(".background-tasks-more")).toHaveText("显示其余 2 个");
      await pop.locator(".background-tasks-more").click();
      await expect(pop.locator(".background-task-row")).toHaveCount(7);
      await expect(pop.locator(".background-tasks-more")).toHaveText("收起");
      setPayload(Array.from({ length: 6 }, (_, index) => make("evolve", `ended-six-${index + 1}`, "completed")));
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("6 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop.locator(".background-task-row")).toHaveCount(6);
      await expect(pop.locator(".background-tasks-more")).toHaveCount(0);
      setPayload(Array.from({ length: 7 }, (_, index) => make("evolve", `ended-seven-${index + 1}`, "completed")));
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("7 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop.locator(".background-task-row")).toHaveCount(5);
      await expect(pop.locator(".background-tasks-more")).toHaveText("显示其余 2 个");

      // Malformed boundary payload.
      const longCommand = `echo ${"中文路径-".repeat(20)}${suffix}`;
      const malformed = [
        { id: "sparse-1", kind: "execution", status: "running", actions: ["stop"] },
        { id: "sparse-2", kind: "evolve", status: "queued", actions: ["stop"] },
        { id: "unknown-kind", kind: "mystery", title: `未知类型-${suffix}`, status: "running", actions: ["stop"] },
        { id: "alias-succeeded", kind: "evolve", title: `已完成别名-${suffix}`, status: "succeeded", actions: [] },
        { id: "alias-cancelled", kind: "evolve", title: `已停止别名-${suffix}`, status: "cancelled", actions: [] },
        { id: "alias-timedout", kind: "evolve", title: `失败别名-${suffix}`, status: "timed_out", actions: [] },
        { id: "alias-pausing", kind: "evolve", title: `暂停中别名-${suffix}`, status: "pausing", actions: ["stop"] },
        { id: "unknown-status", kind: "evolve", title: `未知状态-${suffix}`, status: "weird", actions: ["stop"] },
        { id: "bad-time", kind: "evolve", title: `非法时间-${suffix}`, status: "completed", startedAt: "not-a-date", finishedAt: "also-bad", actions: [] },
        { id: "pct-over", kind: "idea", title: `进度超限-${suffix}`, status: "running", progress: { percent: 150 }, actions: ["stop"] },
        { id: "pct-neg", kind: "idea", title: `进度负值-${suffix}`, status: "running", progress: { percent: -5 }, actions: ["stop"] },
        { id: "count-mid", kind: "idea", title: `计数进度-${suffix}`, status: "paused", progress: { current: 3, total: 10 }, actions: ["stop"] },
        { id: "count-over", kind: "idea", title: `计数超限-${suffix}`, status: "running", progress: { current: 12, total: 10 }, actions: ["stop"] },
        { id: "no-total", kind: "idea", title: `缺总数-${suffix}`, status: "running", progress: { current: 2 }, actions: ["stop"] },
        { id: "exit-zero", kind: "execution", title: `零退出-${suffix}`, status: "completed", exitCode: 0, actions: [] },
        { id: "exit-nonzero", kind: "execution", title: `非零退出-${suffix}`, status: "completed", exitCode: 3, actions: [] },
        { id: "exit-missing", kind: "execution", title: `缺退出码-${suffix}`, status: "completed", actions: [] },
        { id: "long-cmd", kind: "execution", title: longCommand, command: longCommand, shell: "bash", status: "running", actions: ["stop"] },
        { id: "no-actions", kind: "evolve", title: `无动作-${suffix}`, status: "running" },
        { id: "weird-actions", kind: "evolve", title: `非数组动作-${suffix}`, status: "running", actions: "stop" },
        { id: "mixed-actions", kind: "evolve", title: `混合动作-${suffix}`, status: "running", actions: ["pause", "stop", "unknown"] },
      ];
      setPayload(malformed as any[]);
      await resetStoredUi();
      await openM14Session(client, fixture);
      // Independent contract: visible total and groups match the valid task list (unknown kind filtered).
      await expect(win.locator(".background-tasks-entry")).toContainText("20 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop).toContainText("进行中 · 13");
      await expect(pop).toContainText("已结束 · 7");
      await expect(pop).not.toContainText(`未知类型-${suffix}`);
      const activeSection = pop.locator(".background-tasks-group").filter({ hasText: /进行中/ });
      const endedSection = pop.locator(".background-tasks-group").filter({ hasText: /已结束/ });
      if (await activeSection.locator(".background-tasks-more").count() && /显示其余/.test(await activeSection.locator(".background-tasks-more").innerText())) await activeSection.locator(".background-tasks-more").click();
      if (await endedSection.locator(".background-tasks-group-toggle").count() && await endedSection.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await endedSection.locator(".background-tasks-group-toggle").click();
      }
      if (await endedSection.locator(".background-tasks-more").count() && /显示其余/.test(await endedSection.locator(".background-tasks-more").innerText())) await endedSection.locator(".background-tasks-more").click();
      await expect(pop.locator(".background-task-row")).toHaveCount(20);
      await expect(win.locator("body")).not.toContainText("NaN");
      await expect(await backgroundPopoverRow(pop, "evolve", "alias-succeeded")).toHaveClass(/is-completed/);
      await expect(await backgroundPopoverRow(pop, "evolve", "alias-cancelled")).toHaveClass(/is-stopped/);
      await expect(await backgroundPopoverRow(pop, "evolve", "alias-timedout")).toHaveClass(/is-failed/);
      await expect(await backgroundPopoverRow(pop, "evolve", "alias-pausing")).toHaveClass(/is-running/);
      await expect(await backgroundPopoverRow(pop, "evolve", "unknown-status")).toHaveClass(/is-running/);
      await expect(await backgroundPopoverRow(pop, "evolve", "bad-time")).toContainText(`非法时间-${suffix}`);
      await expect((await expandBackgroundRow(pop, "idea", "pct-over")).locator(".background-task-progress-text")).toHaveText("100%");
      await expect((await expandBackgroundRow(pop, "idea", "pct-neg")).locator(".background-task-progress-text")).toHaveText("0%");
      await expect((await expandBackgroundRow(pop, "idea", "count-mid")).locator(".background-task-progress-text")).toHaveText("3 / 10 · 30%");
      await expect((await expandBackgroundRow(pop, "idea", "count-over")).locator(".background-task-progress-text")).toHaveText("12 / 10 · 100%");
      await expect((await expandBackgroundRow(pop, "idea", "no-total")).locator(".background-task-progress")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", "exit-zero")).toContainText("exit code: 0");
      await expect(await backgroundPopoverRow(pop, "execution", "exit-nonzero").locator(".background-task-status-mark.is-warning")).toHaveCount(1);
      await expect(await backgroundPopoverRow(pop, "execution", "exit-missing").locator(".background-task-exit")).toHaveCount(0);
      // Sparse rows do not fabricate missing titles or stop buttons.
      const sparseExec = await expandBackgroundRow(pop, "execution", "sparse-1");
      await expect(sparseExec.locator(".background-task-title")).toContainText("sparse-1");
      await expect(await backgroundPopoverRow(pop, "evolve", "no-actions").locator(".background-task-stop")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "evolve", "weird-actions").locator(".background-task-stop")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "evolve", "mixed-actions").locator(".background-task-stop")).toHaveCount(1);
      await expect(await backgroundPopoverRow(pop, "execution", "exit-nonzero").locator(".background-task-stop")).toHaveCount(0);
      const longRow = await backgroundPopoverRow(pop, "execution", "long-cmd");
      await expect(longRow.locator(".background-task-title")).toHaveAttribute("title", longCommand);
      const expandedLong = await expandBackgroundRow(pop, "execution", "long-cmd");
      await expect(expandedLong.locator(".background-task-command")).toContainText(longCommand);
      await expandedLong.locator(".background-task-command-row .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toBe(longCommand);

      // 20 terminal rows in one payload.
      setPayload(Array.from({ length: 20 }, (_, index) => make("evolve", `term-${index + 1}`, "completed")));
      await resetStoredUi();
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("20 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop).toContainText("已结束 · 20");
      await expect(pop.locator(".background-task-row")).toHaveCount(5);
      await expect(pop.locator(".background-tasks-more")).toHaveText("显示其余 15 个");
      await pop.locator(".background-tasks-more").click();
      await expect(pop.locator(".background-task-row")).toHaveCount(20);

      // 21 terminal inputs in SQLite cap to 20 at the API and UI.
      await route.dispose();
      capSession = await createM14SessionInProject(client, fixture, modelProfileId, `M14-WIN-17 终态 ${suffix}`);
      insertedIds.push(...await insertShellExecutionRows(dataDir, capSession.sessionId, 21, `w17-${suffix}`));
      const capList = await listBackgroundTasks(client, capSession.sessionId);
      expect(capList.tasks).toHaveLength(20);
      expect(capList.counts.completed).toBe(20);
      await seedAssistantTurn(client, { ...capSession, projectName: fixture.projectName }, modelProfileId, "Reply with READY.", replyText);
      await openM14Session(client, { ...capSession, projectName: fixture.projectName });
      await expect(win.locator(".background-tasks-entry")).toContainText("20 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      await expect(pop.locator(".background-task-row")).toHaveCount(5);
      await expect(pop.locator(".background-tasks-more")).toHaveText("显示其余 15 个");
      await deleteShellExecutionRows(dataDir, insertedIds);
      insertedIds.length = 0;
      await deleteM14Session(client, capSession.sessionId);
      capSession = undefined;
      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toHaveCount(0, { timeout: 15_000 });
      expect(await rendererErrors(win, errors)).toEqual([]);
      annotateBlocked(info, "UI fold/clamp thresholds and payload formats are retained as internal UI regression; independent assertions cover no-crash, no wrong stop entries and statistics consistency");
    } finally {
      if (insertedIds.length) await deleteShellExecutionRows(dataDir, insertedIds).catch(() => undefined);
      if (capSession) await deleteM14Session(client, capSession.sessionId);
      if (fixture) await deleteM14Project(client, fixture);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });


  /**
   * E2E-META
   * Purpose: Clear/stop/poll races, stale responses, duplicate clicks, copy/expand current target and cross-session isolation for background tasks.
   * Steps:
   *   1. Verify dismissed persistence, old list responses not reviving cleared rows, in-flight stop + clear, duplicate clicks and stop/complete races.
   *   2. Expand/copy same-title tasks before and after terminal migration and across session switches, including cleared local state isolation.
   *   3. Verify no renderer errors and no unexpected stop requests.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and controlled window route.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/sessions removed.
   */
  test("E2E-M14-WIN-18: clear/stop/poll races, dismiss persistence and cross-session copy isolation", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupStubClient(info, "WIN-18");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixtureA: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let fixtureB: Awaited<ReturnType<typeof createM14SessionInProject>> | undefined;
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixtureA = await createM14ProjectSession(client, modelProfileId, `M14-WIN-18 会话A ${suffix}`);
      await seedAssistantTurn(client, fixtureA, modelProfileId, "Reply with READY-A.", replyText);
      fixtureB = await createM14SessionInProject(client, fixtureA, modelProfileId, `M14-WIN-18 会话B ${suffix}`);
      await seedAssistantTurn(client, { ...fixtureB, projectName: fixtureA.projectName }, modelProfileId, "Reply with READY-B.", replyText);
      const errors = trackRendererErrors(win);
      const sessionA = fixtureA.sessionId;
      const sessionB = fixtureB.sessionId;
      const make = (kind: string, id: string, status: string, extra: Record<string, unknown> = {}) => ({
        id, kind, title: `任务-${id}`, status, startedAt: "2026-12-01T08:00:00.000Z", summary: "summary",
        actions: ["running", "paused", "blocked"].includes(status) ? ["stop"] : [],
        detailRef: { kind, id }, ...extra,
      });
      const countsFor = (tasks: any[]) => ({
        active: tasks.filter((task) => ["running", "paused", "blocked"].includes(task.status)).length,
        blocked: tasks.filter((task) => task.status === "blocked").length,
        paused: tasks.filter((task) => task.status === "paused").length,
        completed: tasks.filter((task) => !["running", "paused", "blocked"].includes(task.status)).length,
      });
      const tasksBySession = new Map<string, any[]>([[sessionA, []], [sessionB, []]]);
      let listOverride: ((request: any, index: number) => ControlledRouteReply | undefined) | undefined;
      let stopOverride: ((request: any) => ControlledRouteReply | undefined | Promise<ControlledRouteReply | undefined>) | undefined;
      const listCounts: Record<string, number> = {};
      const stopRequests: any[] = [];
      const route = await installBackgroundRoute(win, async (request) => {
        const tasks = tasksBySession.get(request.sessionId) ?? [];
        if (request.method === "GET" && request.kind === undefined) {
          listCounts[request.sessionId] = (listCounts[request.sessionId] ?? 0) + 1;
          const over = listOverride ? listOverride(request, listCounts[request.sessionId]) : undefined;
          if (over) return over;
          return { status: 200, body: { tasks: [...tasks], counts: countsFor(tasks) } };
        }
        if (request.method === "POST" && request.action === "stop") {
          stopRequests.push(request);
          const over = stopOverride ? await stopOverride(request) : undefined;
          if (over) return over;
          const target = tasks.find((task) => task.kind === request.kind && task.id === request.id);
          if (!target) return { status: 404, body: { error: "not found" } };
          target.status = "stopped";
          target.actions = [];
          return { status: 200, body: { task: { ...target } } };
        }
        return { status: 404, body: { error: "not found" } };
      });

      // 1. Clear writes dismissed; stale old response does not revive it; new ended id appears.
      tasksBySession.set(sessionA, [make("execution", "a1", "running"), make("execution", "ended-e1", "completed")]);
      await openM14Session(client, fixtureA);
      await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 30_000 });
      let pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await pop.locator(".background-tasks-clear").click();
      await expect(await backgroundPopoverRow(pop, "execution", "ended-e1")).toHaveCount(0);
      expect(await win.evaluate((sid) => localStorage.getItem(`background-tasks:${sid}`) ?? "", sessionA)).toContain("execution:ended-e1");
      listOverride = (request, index) => {
        if (request.sessionId !== sessionA || index > 2) return undefined;
        return {
          status: 200,
          body: { tasks: [make("execution", "a1", "running"), make("execution", "ended-e1", "completed")], counts: { active: 1, blocked: 0, paused: 0, completed: 1 } },
          delayMs: 900,
        };
      };
      await openM14Session(client, fixtureA);
      await delay(2_500);
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "ended-e1")).toHaveCount(0);
      listOverride = undefined;
      tasksBySession.set(sessionA, [make("execution", "a1", "running"), make("execution", "ended-e1", "completed"), make("execution", "ended-e2", "completed")]);
      await openM14Session(client, fixtureA);
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "ended-e1")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", "ended-e2")).toBeVisible();

      // 2. Stop in flight + clear: target correct, other active untouched, clear no POST.
      tasksBySession.set(sessionA, [make("execution", "s1", "running"), make("execution", "s2", "running"), make("execution", "ended-s3", "completed")]);
      await openM14Session(client, fixtureA);
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      let releaseStop: (() => void) | undefined;
      const stopGate = new Promise<void>((resolveStop) => { releaseStop = resolveStop; });
      stopOverride = async (request) => {
        if (request.id !== "s1") return undefined;
        await stopGate;
        const target = tasksBySession.get(sessionA)!.find((task) => task.id === "s1")!;
        target.status = "stopped";
        target.actions = [];
        return { status: 200, body: { task: { ...target } } };
      };
      const stopBefore = stopRequests.length;
      const rowS1 = await backgroundPopoverRow(pop, "execution", "s1");
      await rowS1.locator(".background-task-stop").click();
      await rowS1.locator(".background-task-stop").click();
      await expect.poll(() => stopRequests.length).toBe(stopBefore + 1);
      await pop.locator(".background-tasks-clear").click();
      await expect(await backgroundPopoverRow(pop, "execution", "ended-s3")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", "s2")).toHaveClass(/is-running/);
      await expect(await backgroundPopoverRow(pop, "execution", "s2").locator(".background-task-stop")).toBeVisible();
      releaseStop?.();
      await expect(rowS1).toHaveClass(/is-stopped/, { timeout: 15_000 });
      expect(stopRequests.slice(stopBefore).map((request) => `${request.kind}:${request.id}`)).toEqual(["execution:s1"]);
      stopOverride = undefined;

      // 3. Rapid duplicate stop confirm sends one POST; clear/expand stay idempotent.
      tasksBySession.set(sessionA, [make("execution", "d1", "running"), make("execution", "ended-d2", "completed")]);
      await openM14Session(client, fixtureA);
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      stopOverride = async (request) => {
        await delay(250);
        const target = tasksBySession.get(sessionA)!.find((task) => task.id === "d1")!;
        target.status = "stopped";
        target.actions = [];
        return { status: 200, body: { task: { ...target } } };
      };
      const dBefore = stopRequests.length;
      const rowD1 = await backgroundPopoverRow(pop, "execution", "d1");
      await rowD1.locator(".background-task-stop").click();
      await rowD1.locator(".background-task-stop").dblclick();
      await expect(rowD1).toHaveClass(/is-stopped/, { timeout: 15_000 });
      expect(stopRequests.slice(dBefore)).toHaveLength(1);
      stopOverride = undefined;
      await pop.locator(".background-tasks-clear").dblclick().catch(() => undefined);
      await expect(await backgroundPopoverRow(pop, "execution", "ended-d2")).toHaveCount(0);

      // 4. Stop/complete race converges to one terminal state.
      tasksBySession.set(sessionA, [make("execution", "r1", "running")]);
      stopOverride = async () => {
        const target = tasksBySession.get(sessionA)!.find((task) => task.id === "r1")!;
        target.status = "completed";
        target.actions = [];
        return { status: 200, body: { task: { ...target } } };
      };
      await openM14Session(client, fixtureA);
      pop = await openBackgroundPopover(win);
      const rowR1 = await backgroundPopoverRow(pop, "execution", "r1");
      await rowR1.locator(".background-task-stop").click();
      await rowR1.locator(".background-task-stop").click();
      await expect(rowR1).toHaveClass(/is-completed/, { timeout: 15_000 });
      await expect(pop.locator(".background-task-error")).toHaveCount(0);
      stopOverride = undefined;

      // 5. Copy/expand points at the current task and latest terminal data; clear is local.
      const sameTitle = `同名任务-${suffix}`;
      tasksBySession.set(sessionA, [
        make("evolve", "copy-a1", "running", { title: sameTitle, summary: "run①运行中", target: { kind: "evolve", id: "targetA1", title: `目标A1-${suffix}` } }),
        make("evolve", "copy-a2", "completed", { title: sameTitle, summary: "run②", target: { kind: "evolve", id: "targetA2", title: `目标A2-${suffix}` } }),
        make("evolve", "ended-a3", "completed", { title: `已结束A3-${suffix}`, summary: "a3" }),
      ]);
      await openM14Session(client, fixtureA);
      await expect(win.locator(".background-tasks-entry")).toContainText("3 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      const rowA1 = await expandBackgroundRow(pop, "evolve", "copy-a1");
      await rowA1.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("任务 ID: copy-a1");
      let clip = await readClipboard(client);
      expect(clip).toContain(sameTitle);
      expect(clip).toContain(`目标A1-${suffix}`);
      expect(clip).toContain("run①运行中");
      expect(clip).not.toContain("copy-a2");
      expect(clip).not.toContain(`目标A2-${suffix}`);
      // Transition to completed and copy the latest state for the same task.
      const a1 = tasksBySession.get(sessionA)!.find((task) => task.id === "copy-a1")!;
      a1.status = "completed";
      a1.actions = [];
      a1.summary = "run①已完成";
      a1.finishedAt = "2026-12-01T08:05:00.000Z";
      a1.elapsedMs = 300_000;
      await expect(rowA1).toHaveClass(/is-completed/, { timeout: 15_000 });
      await rowA1.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("run①已完成");
      clip = await readClipboard(client);
      expect(clip).toContain("状态: 已完成");
      expect(clip).toContain("任务 ID: copy-a1");
      expect(clip).toContain(`目标A1-${suffix}`);
      expect(clip).not.toContain("运行中");
      expect(clip).not.toContain("copy-a2");
      const rowA2 = await expandBackgroundRow(pop, "evolve", "copy-a2");
      await rowA2.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("任务 ID: copy-a2");
      clip = await readClipboard(client);
      expect(clip).toContain(`目标A2-${suffix}`);
      expect(clip).not.toContain("copy-a1");
      expect(clip).not.toContain(`目标A1-${suffix}`);
      const stopBeforeClear = stopRequests.length;
      await pop.locator(".background-tasks-clear").click();
      expect(stopRequests.length).toBe(stopBeforeClear);
      await expect(await backgroundPopoverRow(pop, "evolve", "ended-a3")).toHaveCount(0);
      await expect(rowA1).toHaveCount(0);

      // 6. Fast session switch: no leftover popover; copy points at B; dismissed states stay isolated.
      tasksBySession.set(sessionB, [
        make("evolve", "copy-b1", "running", { title: sameTitle, summary: "B唯一", target: { kind: "evolve", id: "targetB1", title: `目标B1-${suffix}` } }),
        make("evolve", "copy-b2", "completed", { title: `已结束B2-${suffix}`, summary: "b2" }),
      ]);
      const rowB = win.locator(".side-row.side-sub").filter({ has: win.locator(".side-session-name").filter({ hasText: fixtureB.title }) }).first();
      await ensureSidebarVisible(win);
      await expect(rowB).toBeVisible({ timeout: 15_000 });
      await rowB.locator(".side-session").click();
      await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", sessionB, { timeout: 15_000 });
      await expect(win.locator(".background-tasks-popover")).toHaveCount(0, { timeout: 10_000 });
      await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "evolve", "copy-b2")).toBeVisible();
      const rowB1 = await expandBackgroundRow(pop, "evolve", "copy-b1");
      await rowB1.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("任务 ID: copy-b1");
      clip = await readClipboard(client);
      expect(clip).toContain(`目标B1-${suffix}`);
      expect(clip).toContain("B唯一");
      expect(clip).not.toContain("copy-a1");
      expect(clip).not.toContain(`目标A1-${suffix}`);
      await win.evaluate((sid) => localStorage.getItem(`background-tasks:${sid}`), sessionB);
      await pop.locator(".background-tasks-clear").click();
      await expect(await backgroundPopoverRow(pop, "evolve", "copy-b2")).toHaveCount(0);
      await openM14Session(client, fixtureA);
      // A's only remaining rows were ended and cleared locally, so the entry is hidden until a new active appears.
      await expect(win.locator(".background-tasks-entry")).toHaveCount(0, { timeout: 30_000 });
      await expect(win.locator(".background-tasks-popover")).toHaveCount(0);
      tasksBySession.get(sessionA)!.push(make("evolve", "copy-a4", "running", { title: `活动A4-${suffix}`, summary: "a4", target: { kind: "evolve", id: "targetA4", title: `目标A4-${suffix}` } }));
      await expect(win.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      const rowA4 = await expandBackgroundRow(pop, "evolve", "copy-a4");
      await rowA4.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("任务 ID: copy-a4");
      expect(await rendererErrors(win, errors)).toEqual([]);
    } finally {
      if (fixtureA) await deleteM14Project(client, fixtureA);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Read/stop/copy failure degradation: retained expansion, entry hide/recover, inline stop retry, clipboard rejection/missing and partial sources.
   * Steps:
   *   1. Fail the first GET (entry hidden), recover, then fail polling with a row expanded and verify open/expanded content is retained and updated on recovery.
   *   2. Return 409/500 stop errors (inline retry), partial local sources (expand/copy/clear still work).
   *   3. Make clipboard reject or disappear: no ✓ and no uncaught rejection; restore clipboard and verify ✓ feedback.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and controlled window route.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/sessions removed.
   */

  /**
   * E2E-META
   * Purpose: Electron system-clipboard copy of background commands and same-title task details, terminal transition copy, session isolation and local clear.
   * Steps:
   *   1. Launch the packaged client and open a session with controlled tasks including two same-title tasks.
   *   2. Copy command/details through Electron's system clipboard; verify current-task fields, no sibling/session leakage, latest terminal state and ✓ feedback.
   *   3. Clear ended rows locally without POST, switch sessions and reload, and verify copy/clear isolation and reload persistence.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack, controlled window route and Electron clipboard.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/sessions removed; clipboard overwritten with test text.
   */
  test("E2E-M14-62: copies commands/details with system clipboard, same-title isolation, terminal updates and clear", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupStubClient(info, "WIN-62");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixtureA: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let fixtureB: Awaited<ReturnType<typeof createM14SessionInProject>> | undefined;
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixtureA = await createM14ProjectSession(client, modelProfileId, `M14-WIN-62 会话A ${suffix}`);
      await seedAssistantTurn(client, fixtureA, modelProfileId, "查看后台任务", replyText);
      fixtureB = await createM14SessionInProject(client, fixtureA, modelProfileId, `M14-WIN-62 会话B ${suffix}`);
      await seedAssistantTurn(client, { ...fixtureB, projectName: fixtureA.projectName }, modelProfileId, "查看后台任务", replyText);
      const sessionA = fixtureA.sessionId;
      const sessionB = fixtureB.sessionId;
      const sameTitle = `同标题任务-${suffix}`;
      const commandA = `echo m14-62-command-${suffix}`;
      const commandB = `echo m14-62-B-${suffix}`;
      const make = (kind: string, id: string, status: string, extra: Record<string, unknown> = {}) => ({
        id, kind, title: `任务-${id}`, status, startedAt: "2026-12-01T08:00:00.000Z", summary: "summary",
        actions: ["running", "paused", "blocked"].includes(status) ? ["stop"] : [],
        detailRef: { kind, id }, ...extra,
      });
      const tasksBySession = new Map<string, any[]>([
        [sessionA, [
          make("execution", `exec-${suffix}`, "completed", { title: commandA, command: commandA, shell: "bash", exitCode: 0, output: `out-${suffix}`, summary: "state completed · outcome succeeded · exit 0", actions: [] }),
          make("evolve", "evolve-a1", "running", { title: sameTitle, summary: "generation 1 · tokens 100", target: { kind: "evolve", id: "target-a1", title: `目标会话A1-${suffix}` } }),
          make("evolve", "evolve-a2", "completed", { title: sameTitle, summary: "generation 2 · tokens 300", target: { kind: "evolve", id: "target-a2", title: `目标会话A2-${suffix}` }, actions: [] }),
          make("idea", "idea-a1", "completed", { title: `Idea研究-${suffix}`, summary: "phase done · tokens 50", target: { kind: "idea", id: "idea-target", title: `Idea目标-${suffix}` }, actions: [] }),
          make("execution", `exec-active-${suffix}`, "running", { title: "sleep 90", command: "sleep 90", shell: "bash", actions: ["stop"] }),
        ]],
        [sessionB, [
          make("evolve", "evolve-b1", "completed", { title: sameTitle, summary: "B-only-summary", target: { kind: "evolve", id: "target-b1", title: `目标会话B1-${suffix}` }, actions: [] }),
          make("execution", `exec-b-${suffix}`, "completed", { title: commandB, command: commandB, shell: "bash", exitCode: 0, output: "b-out", actions: [] }),
        ]],
      ]);
      const stopRequests: any[] = [];
      const listCounts: Record<string, number> = {};
      const route = await installBackgroundRoute(win, (request) => {
        const tasks = tasksBySession.get(request.sessionId) ?? [];
        if (request.method === "GET" && request.kind === undefined) {
          listCounts[request.sessionId] = (listCounts[request.sessionId] ?? 0) + 1;
          return {
            status: 200,
            body: {
              tasks: [...tasks],
              counts: {
                active: tasks.filter((task) => ["running", "paused", "blocked"].includes(task.status)).length,
                blocked: 0, paused: 0,
                completed: tasks.filter((task) => !["running", "paused", "blocked"].includes(task.status)).length,
              },
            },
          };
        }
        if (request.method === "POST" && request.action === "stop") {
          stopRequests.push(request);
          return { status: 409, body: { error: "not used" } };
        }
        return { status: 404, body: { error: "not found" } };
      });
      await openM14Session(client, fixtureA);
      await expect(win.locator(".background-tasks-entry")).toContainText("5 个后台任务", { timeout: 30_000 });
      expect(listCounts[sessionA]).toBeGreaterThan(0);
      let pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      // Execution row: copy only the command text; ✓ feedback lasts about 1.6s.
      let execRow = await expandBackgroundRow(pop, "execution", `exec-${suffix}`);
      await expect(execRow).toContainText(`$ ${commandA}`);
      const commandCopy = execRow.locator(".background-task-command-row .answer-tool");
      await commandCopy.click();
      await expect.poll(() => readClipboard(client)).toBe(commandA);
      expect(await readClipboard(client)).not.toContain("状态:");
      await expect(commandCopy).toHaveText("✓");
      await delay(900);
      await expect(commandCopy).toHaveText("✓");
      await expect(commandCopy).not.toHaveText("✓", { timeout: 2_500 });
      await openM14Session(client, fixtureA);
      expect(listCounts[sessionA]).toBeGreaterThan(1);
      await expect(win.locator(".background-tasks-entry")).toContainText("5 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      execRow = await expandBackgroundRow(pop, "execution", `exec-${suffix}`);
      await execRow.locator(".background-task-command-row .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toBe(commandA);

      // Same-title evolve tasks: each copy carries its own ID/target/summary only.
      const evolveA1 = await expandBackgroundRow(pop, "evolve", "evolve-a1");
      await evolveA1.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("任务 ID: evolve-a1");
      let clip = await readClipboard(client);
      expect(clip).toContain(sameTitle);
      expect(clip).toContain("状态: 运行中");
      expect(clip).toContain(`目标会话A1-${suffix}`);
      expect(clip).toContain("generation 1 · tokens 100");
      expect(clip).not.toContain("evolve-a2");
      expect(clip).not.toContain(`目标会话A2-${suffix}`);
      expect(clip).not.toContain(commandA);
      // Transition evolve-a1 to completed and copy the latest state/time/summary.
      const evolveA1State = tasksBySession.get(sessionA)!.find((task) => task.id === "evolve-a1")!;
      evolveA1State.status = "completed";
      evolveA1State.actions = [];
      evolveA1State.summary = "generation 3 · tokens 600";
      evolveA1State.finishedAt = "2026-12-01T08:05:00.000Z";
      evolveA1State.elapsedMs = 65_000;
      await expect(evolveA1).toHaveClass(/is-completed/, { timeout: 15_000 });
      await evolveA1.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("generation 3 · tokens 600");
      clip = await readClipboard(client);
      expect(clip).toContain("状态: 已完成");
      expect(clip).toContain("任务 ID: evolve-a1");
      expect(clip).toContain(`目标会话A1-${suffix}`);
      expect(clip).not.toContain("运行中");
      expect(clip).not.toContain("evolve-a2");
      const evolveA2 = await expandBackgroundRow(pop, "evolve", "evolve-a2");
      await evolveA2.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("任务 ID: evolve-a2");
      clip = await readClipboard(client);
      expect(clip).toContain(`目标会话A2-${suffix}`);
      expect(clip).toContain("generation 2 · tokens 300");
      expect(clip).not.toContain("evolve-a1");
      expect(clip).not.toContain(`目标会话A1-${suffix}`);
      const ideaA1 = await expandBackgroundRow(pop, "idea", "idea-a1");
      await ideaA1.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("任务 ID: idea-a1");
      clip = await readClipboard(client);
      expect(clip).toContain(`Idea目标-${suffix}`);
      expect(clip).toContain("Idea研究-".concat(suffix));
      expect(clip).not.toContain("evolve-a1");

      // Clear ended only locally (no POST); active execution remains copyable.
      const stopBefore = stopRequests.length;
      await pop.locator(".background-tasks-clear").click();
      expect(stopRequests.length).toBe(stopBefore);
      await expect(await backgroundPopoverRow(pop, "evolve", "evolve-a1")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", `exec-active-${suffix}`)).toBeVisible();
      const activeRow = await expandBackgroundRow(pop, "execution", `exec-active-${suffix}`);
      await activeRow.locator(".background-task-command-row .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toBe("sleep 90");

      // Fast switch to B while popover open: no leftover popover; B copy points at B.
      const rowB = win.locator(".side-row.side-sub").filter({ has: win.locator(".side-session-name").filter({ hasText: fixtureB.title }) }).first();
      await ensureSidebarVisible(win);
      await rowB.locator(".side-session").click();
      await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", sessionB, { timeout: 15_000 });
      await expect(win.locator(".background-tasks-popover")).toHaveCount(0, { timeout: 10_000 });
      await expect(win.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 15_000 });
      pop = await openBackgroundPopover(win);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      const evolveB1 = await expandBackgroundRow(pop, "evolve", "evolve-b1");
      await evolveB1.locator(".background-task-detail-actions .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toContain("任务 ID: evolve-b1");
      clip = await readClipboard(client);
      expect(clip).toContain(`目标会话B1-${suffix}`);
      expect(clip).toContain("B-only-summary");
      expect(clip).not.toContain("evolve-a1");
      expect(clip).not.toContain("evolve-a2");
      const execB = await expandBackgroundRow(pop, "execution", `exec-b-${suffix}`);
      await execB.locator(".background-task-command-row .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toBe(commandB);
      // Switch back to A: its local clear state persists.
      await openM14Session(client, fixtureA);
      await expect(win.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(win);
      await expect(await backgroundPopoverRow(pop, "evolve", "evolve-a1")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", `exec-active-${suffix}`)).toBeVisible();
      annotateBlocked(info, "real Windows Runner Chinese/UTF-8/long-path copy subitem is covered by E2E-M14-WIN-12 when real_model_required credentials are present");
    } finally {
      if (fixtureA) await deleteM14Project(client, fixtureA);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Per-session clear/expand/fold persistence across a full restart, stale dismissal non-revival, new terminals, active stop and corrupt storage fallback.
   * Steps:
   *   1. With seven active and two ended rows, expand/live-all/clear, then fully close and relaunch the same userData/dataDir.
   *   2. Verify dismissed old rows stay hidden, fold state persists, active rows remain stoppable, and a new terminal appears and can be cleared.
   *   3. Verify session B isolation, corrupt localStorage fallback without crashing and unchanged service data.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and controlled window route.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/sessions removed.
   */
  test("E2E-M14-70: clear/expand state persists per session across restart and corrupt storage falls back", async ({}, info) => {
    test.setTimeout(1_500_000);
    const setup = await setupStubClient(info, "WIN-70");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixtureA: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let fixtureB: Awaited<ReturnType<typeof createM14SessionInProject>> | undefined;
    let restarted: PackagedClientHandle | undefined;
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixtureA = await createM14ProjectSession(client, modelProfileId, `M14-WIN-70 会话A ${suffix}`);
      await seedAssistantTurn(client, fixtureA, modelProfileId, "Reply with READY-A.", replyText);
      fixtureB = await createM14SessionInProject(client, fixtureA, modelProfileId, `M14-WIN-70 会话B ${suffix}`);
      await seedAssistantTurn(client, { ...fixtureB, projectName: fixtureA.projectName }, modelProfileId, "Reply with READY-B.", replyText);
      const sessionA = fixtureA.sessionId;
      const sessionB = fixtureB.sessionId;
      const make = (kind: string, id: string, status: string, extra: Record<string, unknown> = {}) => ({
        id, kind, title: `任务-${id}`, status, startedAt: "2026-12-01T08:00:00.000Z", summary: "summary",
        actions: ["running", "paused", "blocked"].includes(status) ? ["stop"] : [],
        detailRef: { kind, id }, ...extra,
      });
      const tasksBySession = new Map<string, any[]>([
        [sessionA, [
          ...Array.from({ length: 7 }, (_, index) => make("execution", `a${index + 1}`, "running")),
          make("execution", "e1", "completed"),
          make("execution", "e2", "completed"),
        ]],
        [sessionB, [make("execution", "b1", "running"), make("execution", "f1", "completed")]],
      ]);
      const stopRequests: any[] = [];
      const attachRoute = (page: any) => installBackgroundRoute(page, (request) => {
        const tasks = tasksBySession.get(request.sessionId) ?? [];
        if (request.method === "GET" && request.kind === undefined) {
          return {
            status: 200,
            body: {
              tasks: [...tasks],
              counts: {
                active: tasks.filter((task) => ["running", "paused", "blocked"].includes(task.status)).length,
                blocked: 0, paused: 0,
                completed: tasks.filter((task) => !["running", "paused", "blocked"].includes(task.status)).length,
              },
            },
          };
        }
        if (request.method === "POST" && request.action === "stop") {
          stopRequests.push(request);
          const target = tasks.find((task) => task.kind === request.kind && task.id === request.id);
          if (!target) return { status: 404, body: { error: "not found" } };
          target.status = "stopped";
          target.actions = [];
          return { status: 200, body: { task: { ...target } } };
        }
        return { status: 404, body: { error: "not found" } };
      });
      let route = await attachRoute(win);
      await openM14Session(client, fixtureA);
      await expect(win.locator(".background-tasks-entry")).toContainText("9 个后台任务", { timeout: 30_000 });
      let pop = await openBackgroundPopover(win);
      await expect(pop.locator(".background-task-row")).toHaveCount(5);
      await expect(pop.locator(".background-tasks-more")).toHaveText("显示其余 2 个");
      await pop.locator(".background-tasks-more").click();
      await expect(pop.locator(".background-task-row")).toHaveCount(7);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "e1")).toBeVisible();
      await pop.locator(".background-tasks-clear").click();
      await expect(await backgroundPopoverRow(pop, "execution", "e1")).toHaveCount(0);
      const storedA = await win.evaluate((sid) => localStorage.getItem(`background-tasks:${sid}`) ?? "", sessionA);
      expect(storedA).toContain("execution:e1");
      expect(storedA).toContain("execution:e2");
      expect(stopRequests).toHaveLength(0);
      expect(tasksBySession.get(sessionA)!.some((task) => task.id === "e1" && task.status === "completed")).toBe(true);

      // Full close and relaunch the same userData/dataDir/epoch (same origin for localStorage).
      await route.dispose();
      await client.close();
      await waitForPortsFree(portEpoch);
      restarted = await launchPackagedClient({
        skipWizard: true,
        portEpoch,
        userDataDir: setup.userDataDir,
        dataDir,
        startupTimeoutMs: 600_000,
      });
      await ensureHyperbot(restarted);
      route = await attachRoute(restarted.window);
      await openM14Session(restarted, fixtureA);
      const restartWin = restarted.window;
      await expect(restartWin.locator(".background-tasks-entry")).toContainText("7 个后台任务", { timeout: 45_000 });
      pop = await openBackgroundPopover(restartWin);
      // liveAll persisted: all 7 active rows are shown and the control reads 收起.
      await expect(pop.locator(".background-task-row")).toHaveCount(7);
      await expect(pop.locator(".background-tasks-more")).toHaveText("收起");
      await expect(await backgroundPopoverRow(pop, "execution", "e1")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", "e2")).toHaveCount(0);

      // A new terminal id appears after clear; clear hides it; old dismissed stay hidden.
      tasksBySession.get(sessionA)!.push(make("execution", "e3", "completed"));
      await expect(restartWin.locator(".background-tasks-entry")).toContainText("8 个后台任务", { timeout: 15_000 });
      await expect(await backgroundPopoverRow(pop, "execution", "e3")).toBeVisible({ timeout: 15_000 });
      await pop.locator(".background-tasks-clear").click();
      await expect(await backgroundPopoverRow(pop, "execution", "e3")).toHaveCount(0);
      await expect(restartWin.locator(".background-tasks-entry")).toContainText("7 个后台任务", { timeout: 15_000 });

      // Active tasks remain stoppable after restart.
      const rowA1 = await backgroundPopoverRow(pop, "execution", "a1");
      await rowA1.locator(".background-task-stop").click();
      await rowA1.locator(".background-task-stop").click();
      await expect(rowA1).toHaveClass(/is-stopped/, { timeout: 15_000 });
      expect(stopRequests.map((request) => `${request.kind}:${request.id}`)).toEqual(["execution:a1"]);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "a1")).toBeVisible();

      // Session B keeps its own dismissed state; A's clear does not hide B's f1.
      await openM14Session(restarted, { ...fixtureB, projectName: fixtureA.projectName });
      await expect(restartWin.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(restartWin);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "f1")).toBeVisible();
      await pop.locator(".background-tasks-clear").click();
      await expect(await backgroundPopoverRow(pop, "execution", "f1")).toHaveCount(0);
      await openM14Session(restarted, fixtureA);
      // A has 6 active + a1 stopped + 3 dismissed => visible 7.
      await expect(restartWin.locator(".background-tasks-entry")).toContainText("7 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(restartWin);
      await expect(await backgroundPopoverRow(pop, "execution", "e1")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", "e3")).toHaveCount(0);
      await expect(await backgroundPopoverRow(pop, "execution", "b1")).toHaveCount(0);
      if (await pop.locator(".background-tasks-group-toggle").count() && await pop.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
        await pop.locator(".background-tasks-group-toggle").click();
      }
      await expect(await backgroundPopoverRow(pop, "execution", "a1")).toBeVisible();

      // Corrupt localStorage falls back to defaults without crashing; service data is unchanged.
      const errors = trackRendererErrors(restartWin);
      await restartWin.evaluate((sid) => { localStorage.setItem(`background-tasks:${sid}`, "{broken json"); }, sessionA);
      await restartWin.reload({ waitUntil: "domcontentloaded" });
      await expect(restartWin.locator("main[data-session-id]")).toBeVisible({ timeout: 20_000 });
      await openM14Session(restarted, fixtureA, { reload: false });
      await expect(restartWin.locator("main[data-session-id]")).toHaveAttribute("data-session-id", sessionA, { timeout: 20_000 });
      // All 10 services rows are visible again (7 original + 3 ended, a1 is one of the 7).
      await expect(restartWin.locator(".background-tasks-entry")).toContainText("10 个后台任务", { timeout: 30_000 });
      pop = await openBackgroundPopover(restartWin);
      await expect(pop.locator(".background-task-row").first()).toBeVisible();
      expect(await rendererErrors(restartWin, errors)).toEqual([]);
      expect(tasksBySession.get(sessionA)!.length).toBe(10);
      expect(stopRequests.map((request) => `${request.kind}:${request.id}`)).toEqual(["execution:a1"]);
      annotateBlocked(info, "localStorage keys/fields were used only as auxiliary checks; behaviour assertions cover restart/switch/poll/corrupt fallback");
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixtureA) await deleteM14Project(client, fixtureA);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort: Runner may still release its workspace directory */ }
    }
  });


  /**
   * E2E-META
   * Purpose: Scripted tool-calling loopback model drives schedule_create and schedule_edit through real permission cards without real-model credentials.
   * Steps:
   *   1. Queue a schedule_create tool call from the local scripted model; deny the permission card and verify zero tasks.
   *   2. Queue the same creation again, approve once, verify one persisted task, its anchored card and panel details.
   *   3. Pause with schedule_edit without a card, approve resume and title update cards, restart and verify the persisted card/panel, then delete without a card.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local scripted tool-calling loopback model (no E2E_LLM_* required).
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback scripted model, embedded stack and isolated SQLite.
   * Credentials: Isolated dataDir token; scripted loopback model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed.
   */
  test("E2E-M14-GAP-Z3: scripted tool model runs schedule_create/edit through permission cards", async ({}, info) => {
    test.setTimeout(1_500_000);
    const setup = await setupToolClient(info, "GAP-Z3");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    let scheduleId: string | undefined;
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-GAP-Z3 会话 ${suffix}`, { approvalMode: "ask_for_dangerous" });
      const sessionId = fixture.sessionId;
      await openM14Session(client, fixture);
      const seed = await sendUiPrompt(client, "Say hello so the session has a settled assistant turn.", { modelProfileId });
      expect((await waitForRunTerminal(client, sessionId, seed.runId!, 120_000)).status).toBe("completed");
      await waitForPersistedAssistant(client, sessionId, replyText, 60_000);

      const resource = `schedule:create:${sessionId}`;
      const permissionRequests = () => readPermissionRequests(client, sessionId);
      const createTitle = `工具创建-${suffix}`;
      const createPrompt = `Check release status ${suffix}`;
      const toolCall = { title: createTitle, prompt: createPrompt, target: "this_session", every_seconds: 300 };

      // 1. Deny: zero writes, one denied permission record.
      stub.queueToolCall("schedule_create", toolCall);
      const denyBefore = new Set((await readRuns(client, sessionId)).map((run) => run.id));
      await sendUiPrompt(client, "Use schedule_create to create the scheduled task.", { waitForRun: false, modelProfileId });
      let card = win.locator(".permission-card").last();
      await expect(card).toBeVisible({ timeout: 120_000 });
      const beforeDenyTasks = (await listSchedules(client, sessionId)).total;
      await card.getByRole("button", { name: "拒绝" }).click();
      const deniedRun = await waitForNewRunTerminal(client, sessionId, denyBefore, 180_000);
      expect(deniedRun.status, deniedRun.error).toBe("completed");
      expect((await listSchedules(client, sessionId)).total).toBe(beforeDenyTasks);
      expect((await listSchedules(client, sessionId)).schedules.filter((task: any) => task.title === createTitle)).toHaveLength(0);
      let records = await permissionRequests();
      expect(records.filter((request) => request.resource === resource)).toHaveLength(1);
      expect(records.find((request) => request.resource === resource)?.state).toBe("denied");

      // 2. Approve once: exactly one task, its anchored card and panel values.
      stub.queueToolCall("schedule_create", toolCall);
      const allowBefore = new Set((await readRuns(client, sessionId)).map((run) => run.id));
      await sendUiPrompt(client, "Try creating the scheduled task again.", { waitForRun: false, modelProfileId });
      card = win.locator(".permission-card").last();
      await expect(card).toBeVisible({ timeout: 120_000 });
      await card.getByRole("button", { name: "仅允许一次" }).click();
      const allowedRun = await waitForNewRunTerminal(client, sessionId, allowBefore, 180_000);
      expect(allowedRun.status, allowedRun.error).toBe("completed");
      const createdTasks = (await listSchedules(client, sessionId)).schedules.filter((task: any) => task.title === createTitle);
      expect(createdTasks).toHaveLength(1);
      const task = createdTasks[0];
      scheduleId = String(task.id);
      expect(task.prompt).toBe(createPrompt);
      expect(task.timing).toMatchObject({ kind: "every", expression: "300", intervalSeconds: 300 });
      expect(task.target).toBe("this_session");
      records = await permissionRequests();
      expect(records.filter((request) => request.resource === resource)).toHaveLength(2);
      expect(records.filter((request) => request.resource === resource && request.state === "allowed")).toHaveLength(1);
      await expect(win.locator(".schedule-task-card").filter({ hasText: createTitle })).toHaveCount(1, { timeout: 45_000 });
      const anchorText = await win.locator(".schedule-create-card-row").filter({ hasText: createTitle }).evaluate((element) => {
        let previous = element.previousElementSibling;
        for (let depth = 0; previous && depth < 3; depth += 1) {
          if (previous.classList.contains("message") && previous.classList.contains("assistant")) return previous.textContent ?? "";
          previous = previous.previousElementSibling;
        }
        return "";
      });
      expect(anchorText.trim().length).toBeGreaterThan(0);
      const panel = await openSchedulePanelFromCard(win, createTitle);
      await expect(panel.locator("textarea")).toHaveValue(createPrompt);
      await expect(panel.getByLabel("执行位置")).toHaveValue("this_session");
      await closeAutomationPanel(win);

      // 3. Pause needs no card; resume/update each need a fresh one-time card.
      const beforePause = (await permissionRequests()).length;
      stub.queueToolCall("schedule_edit", { id: scheduleId, action: "pause" });
      let before = new Set((await readRuns(client, sessionId)).map((run) => run.id));
      await sendUiPrompt(client, "Pause the scheduled task.", { waitForRun: false, modelProfileId });
      const pauseRun = await waitForNewRunTerminal(client, sessionId, before, 180_000);
      expect(pauseRun.status, pauseRun.error).toBe("completed");
      await expect.poll(async () => (await readSchedule(client, sessionId, scheduleId!)).state, { timeout: 60_000 }).toBe("paused");
      await delay(1_000);
      expect((await permissionRequests()).length).toBe(beforePause);
      await expect(win.locator(".permission-card")).toHaveCount(0);

      stub.queueToolCall("schedule_edit", { id: scheduleId, action: "resume" });
      before = new Set((await readRuns(client, sessionId)).map((run) => run.id));
      await sendUiPrompt(client, "Resume the scheduled task.", { waitForRun: false, modelProfileId });
      card = win.locator(".permission-card").last();
      await expect(card).toBeVisible({ timeout: 120_000 });
      await card.getByRole("button", { name: "仅允许一次" }).click();
      expect((await waitForNewRunTerminal(client, sessionId, before, 180_000)).status).toBe("completed");
      await expect.poll(async () => (await readSchedule(client, sessionId, scheduleId!)).state, { timeout: 60_000 }).toBe("active");

      const renamedTitle = `工具改名-${suffix}`;
      stub.queueToolCall("schedule_edit", { id: scheduleId, action: "update", title: renamedTitle });
      before = new Set((await readRuns(client, sessionId)).map((run) => run.id));
      await sendUiPrompt(client, "Rename the scheduled task.", { waitForRun: false, modelProfileId });
      card = win.locator(".permission-card").last();
      await expect(card).toBeVisible({ timeout: 120_000 });
      await card.getByRole("button", { name: "仅允许一次" }).click();
      expect((await waitForNewRunTerminal(client, sessionId, before, 180_000)).status).toBe("completed");
      await expect.poll(async () => (await readSchedule(client, sessionId, scheduleId!)).title, { timeout: 60_000 }).toBe(renamedTitle);

      // 4. Restart: the persisted task, anchored card and panel survive.
      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(2_000);
      const persisted = await readSchedule(restarted, sessionId, scheduleId);
      expect(persisted.title).toBe(renamedTitle);
      expect(persisted.state).toBe("active");
      expect(persisted.prompt).toBe(createPrompt);
      await openM14Session(restarted, fixture);
      await expect(restarted.window.locator(".schedule-task-card").filter({ hasText: renamedTitle })).toHaveCount(1, { timeout: 45_000 });
      const restartedPanel = await openSchedulePanelFromCard(restarted.window, renamedTitle);
      await expect(restartedPanel.locator("textarea")).toHaveValue(createPrompt);
      await closeAutomationPanel(restarted.window);

      // Delete needs no card.
      const beforeDelete = (await readPermissionRequests(restarted, sessionId)).length;
      stub.queueToolCall("schedule_edit", { id: scheduleId, action: "delete" });
      before = new Set((await readRuns(restarted, sessionId)).map((run) => run.id));
      await sendUiPrompt(restarted, "Delete the scheduled task.", { waitForRun: false, modelProfileId });
      const deleteRun = await waitForNewRunTerminal(restarted, sessionId, before, 180_000);
      expect(deleteRun.status, deleteRun.error).toBe("completed");
      await expect.poll(async () => (await packagedApi(restarted!, schedulePath(sessionId, scheduleId!))).status).toBe(404);
      scheduleId = undefined;
      await delay(1_000);
      expect((await readPermissionRequests(restarted, sessionId)).length).toBe(beforeDelete);
      await restarted.window.reload({ waitUntil: "domcontentloaded" });
      await openM14Session(restarted, fixture, { reload: false });
      await expect(restarted.window.locator(".schedule-task-card").filter({ hasText: renamedTitle })).toContainText("已删除", { timeout: 45_000 });
      expect(stub.pendingToolCalls()).toBe(0);
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) {
        if (scheduleId) await deleteM14Schedule(client, fixture.sessionId, scheduleId);
        await deleteM14Project(restarted ?? client, fixture).catch(() => undefined);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort */ }
    }
  });


  /**
   * E2E-META
   * Purpose: Scripted model starts one real background Runner command; completion wakes once, UTF-8 data copies via the system clipboard and restart stays unique.
   * Steps:
   *   1. Queue a background run_shell call through the scripted model and verify one execution task appears in the menu/detail.
   *   2. Wait for natural Runner completion, verify UTF-8 output, invalid-character absence and exact full command copy to the Electron clipboard.
   *   3. Verify one completion notification, one automatic wake run, one wake reply and unchanged counts after a full client restart.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local scripted tool-calling loopback model (no E2E_LLM_* required).
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback scripted model, embedded stack and local Runner shell.
   * Credentials: Isolated dataDir token; scripted loopback model token.
   * CostSideEffects: Temporary dataDir/project/workspace removed; one short local background command.
   */
  test("E2E-M14-GAP-Z1: scripted model real background command wakes once and copies UTF-8 data", async ({}, info) => {
    test.setTimeout(1_800_000);
    const setup = await setupToolClient(info, "GAP-Z1");
    const { client, stub, replyText, wakeText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-GAP-Z1 会话 ${suffix}`, { approvalMode: "always_allow" });
      const sessionId = fixture.sessionId;
      await openM14Session(client, fixture);
      const seed = await sendUiPrompt(client, "Say hello before starting the background command.", { modelProfileId });
      expect((await waitForRunTerminal(client, sessionId, seed.runId!, 120_000)).status).toBe("completed");
      await waitForPersistedAssistant(client, sessionId, replyText, 60_000);
      await waitForRunnerShellReady(client);

      const outputMarker = `中文输出-${suffix}`;
      const chineseDir = `中文目录-${suffix}-${"长".repeat(12)}`;
      const command = `mkdir -p '${chineseDir}'; printf '${outputMarker}\\n' > '${chineseDir}/结果.txt'; sleep 8; cat '${chineseDir}/结果.txt'`;
      stub.queueToolCall("run_shell", { command, background: true });
      const before = new Set((await readRuns(client, sessionId)).map((run) => run.id));
      await sendUiPrompt(client, `Use run_shell to start this command in the background: ${command}`, { waitForRun: false, modelProfileId });
      const toolRun = await waitForNewRunTerminal(client, sessionId, before, 240_000);
      expect(toolRun.status, toolRun.error).toBe("completed");

      let task: any;
      await waitUntil(async () => {
        const listed = await listBackgroundTasks(client, sessionId);
        task = listed.tasks.find((entry) => entry.kind === "execution" && String(entry.command ?? entry.title).includes(outputMarker));
        return task;
      }, Boolean, 120_000, 1_000);
      expect(task, "the real background execution should appear in the task list").toBeDefined();
      expect(task.command).toBe(command);

      await openM14Session(client, fixture);
      await expect(win.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 30_000 });
      const popover = await openBackgroundPopover(win);
      const row = await expandBackgroundRow(popover, "execution", task.id);
      await expect(row.locator(".background-task-command")).toContainText(chineseDir);

      const completed = await waitForBackgroundTask(client, sessionId,
        (entry) => entry.kind === "execution" && entry.id === task.id, ["completed", "failed"], 180_000);
      expect(completed.status).toBe("completed");
      expect(completed.exitCode).toBe(0);
      expect(completed.output).toContain(outputMarker);
      expect(completed.output).not.toContain("\uFFFD");
      await expect(row.locator(".background-task-output")).toContainText(outputMarker, { timeout: 30_000 });
      const commandRow = expandBackgroundRow(popover, "execution", task.id);
      const expandedRow = await commandRow;
      await expandedRow.locator(".background-task-command-row .answer-tool").click();
      await expect.poll(() => readClipboard(client)).toBe(command);

      const notice = await waitForBackgroundNotice(client, sessionId, completed.id, 180_000);
      expect(notice.run.automaticWake).toBe(true);
      expect((notice.run.notificationDelivery?.notifications ?? []).filter((entry: any) => entry.sourceId === completed.id)).toHaveLength(1);
      await waitForPersistedAssistant(client, sessionId, wakeText, 90_000);
      await delay(3_000);
      const wakeRuns = (await readRuns(client, sessionId)).filter((run) => run.automaticWake === true);
      expect(wakeRuns).toHaveLength(1);
      const notices = (await notificationRows(dataDir, sessionId)).filter((entry) => entry.source === completed.id);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.read_at).not.toBeNull();
      const messages = (await readSessionDetail(client, sessionId)).messages ?? [];
      expect(messages.filter((message: any) => message.role === "assistant" && String(message.content ?? "").includes(wakeText))).toHaveLength(1);

      const wakeIds = wakeRuns.map((run) => run.id);
      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(4_000);
      const afterList = await listBackgroundTasks(restarted, sessionId);
      expect(afterList.tasks.find((entry) => entry.id === completed.id)?.status).toBe("completed");
      const afterWakes = (await readRuns(restarted, sessionId)).filter((run) => run.automaticWake === true);
      expect(afterWakes.map((run) => run.id)).toEqual(wakeIds);
      const afterNotices = (await notificationRows(dataDir, sessionId)).filter((entry) => entry.source === completed.id);
      expect(afterNotices).toHaveLength(1);
      expect(afterNotices[0]!.read_at).not.toBeNull();
      const afterMessages = (await readSessionDetail(restarted, sessionId)).messages ?? [];
      expect(afterMessages.filter((message: any) => message.role === "assistant" && String(message.content ?? "").includes(wakeText))).toHaveLength(1);
      await openM14Session(restarted, fixture);
      await expect(restarted.window.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 30_000 });
      expect(stub.pendingToolCalls()).toBe(0);
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) await deleteM14Project(restarted ?? client, fixture).catch(() => undefined);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort */ }
    }
  });


  /**
   * E2E-META
   * Purpose: Session Stop/Resume and archive/restore gate background notification wakes without losing the unread notice.
   * Steps:
   *   1. Stop the Session, insert a background notification and verify no automatic wake run or read ack appears.
   *   2. Send a normal user turn to Resume: the pending notice rides once in that run and is acknowledged without a second wake.
   *   3. Archive the Session with a pending notice, restore it (no auto-wake), then resume by a user turn and verify one delivery.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite notification fixtures.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/rows removed.
   */
  test("E2E-M14-GAP-T3: Session Stop/Resume and archive/restore gate background notification wakes", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupStubClient(info, "GAP-T3");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    try {
      await ensureHyperbot(client);
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-GAP-T3 会话 ${suffix}`);
      const sessionId = fixture.sessionId;
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);

      // 1. Stop owns the wake gate: a pending completion notice must not wake.
      const stopped = await packagedApi(client, `${sessionPath(sessionId)}/runs/current/cancel`, { method: "POST", data: {} });
      expect(stopped.status, stopped.text).toBe(200);
      const stoppedSource = `stopped-${suffix}`;
      expect((await insertBackgroundNotification(dataDir, sessionId, stoppedSource)).changes).toBe(1);
      await delay(4_000);
      expect((await readRuns(client, sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(0);
      let rows = (await notificationRows(dataDir, sessionId)).filter((row) => row.source === stoppedSource);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.read_at).toBeNull();

      // 2. A normal user turn resumes the gate and carries the retained notice once.
      const resumePrompt = "Continue after Stop.";
      const resumed = await sendUiPrompt(client, resumePrompt, { modelProfileId });
      const resumedRun = await waitForRunTerminal(client, sessionId, resumed.runId!, 120_000);
      expect(resumedRun.status, resumedRun.error).toBe("completed");
      expect((resumedRun.notificationDelivery?.notifications ?? []).filter((notice: any) => notice.sourceId === stoppedSource)).toHaveLength(1);
      await waitForPersistedAssistant(client, sessionId, replyText, 60_000);
      await delay(2_000);
      rows = (await notificationRows(dataDir, sessionId)).filter((row) => row.source === stoppedSource);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.read_at).not.toBeNull();
      expect((await readRuns(client, sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(0);

      // 3. Archive drops wakes; restore does not auto-resume; a user turn delivers once.
      const archived = await packagedApi(client, `${sessionPath(sessionId)}/archive`, { method: "POST" });
      expect(archived.status, archived.text).toBe(200);
      const archivedSource = `archived-${suffix}`;
      expect((await insertBackgroundNotification(dataDir, sessionId, archivedSource)).changes).toBe(1);
      await delay(4_000);
      expect((await readRuns(client, sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(0);
      rows = (await notificationRows(dataDir, sessionId)).filter((row) => row.source === archivedSource);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.read_at).toBeNull();
      const restored = await packagedApi(client, `${sessionPath(sessionId)}/restore`, { method: "POST" });
      expect(restored.status, restored.text).toBe(200);
      await delay(3_000);
      expect((await readRuns(client, sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(0);
      rows = (await notificationRows(dataDir, sessionId)).filter((row) => row.source === archivedSource);
      expect(rows[0]!.read_at).toBeNull();

      await openM14Session(client, fixture);
      const afterRestore = await sendUiPrompt(client, "Continue after restore.", { modelProfileId });
      const restoreRun = await waitForRunTerminal(client, sessionId, afterRestore.runId!, 120_000);
      expect(restoreRun.status, restoreRun.error).toBe("completed");
      expect((restoreRun.notificationDelivery?.notifications ?? []).filter((notice: any) => notice.sourceId === archivedSource)).toHaveLength(1);
      await delay(2_000);
      rows = (await notificationRows(dataDir, sessionId)).filter((row) => row.source === archivedSource);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.read_at).not.toBeNull();
      expect((await readRuns(client, sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(0);
      annotateBlocked(info, "sub-agent independent Stop/Resume gate is covered by agent-notifications/notification-dispatch unit tests; no packaged sub-agent entry is forced in this journey");
    } finally {
      if (fixture) await deleteM14Project(client, fixture);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort */ }
    }
  });

  /**
   * E2E-META
   * Purpose: Natural scheduler time progression without SQLite next_at fixtures for after-60s exhaustion and two consecutive Cron slots.
   * Steps:
   *   1. Create an after-60s task and a * * * * * Cron task; leave SQLite next_at untouched.
   *   2. Observe the one-shot deliver once and end, and Cron deliver across two consecutive minute boundaries with advancing nextAt.
   *   3. Verify no duplicate dueAt/run per slot and that trigger cards appear in the Session.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack; real wall-clock waiting for 60s slots.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules removed; waits about 2 minutes.
   */
  test("E2E-M14-GAP-Z4: natural after/Cron time progression delivers and ends without row fixtures", async ({}, info) => {
    test.setTimeout(1_500_000);
    const setup = await setupStubClient(info, "GAP-Z4");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    const scheduleIds: string[] = [];
    try {
      await ensureHyperbot(client);
      const win = client.window;
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-GAP-Z4 会话 ${suffix}`);
      const sessionId = fixture.sessionId;
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const createdAfter = await createScheduleApi(client, sessionId, {
        title: `自然一次-${suffix}`, prompt: `Reply with ${replyText}`, after_seconds: 60, target: "this_session",
      });
      expect(createdAfter.status, createdAfter.text).toBe(201);
      scheduleIds.push(createdAfter.body.id);
      const afterNext = createdAfter.body.nextAt;
      expect(Date.parse(afterNext)).toBeGreaterThan(Date.now());
      expect(Date.parse(afterNext)).toBeLessThanOrEqual(Date.now() + 75_000);
      const createdCron = await createScheduleApi(client, sessionId, {
        title: `自然Cron-${suffix}`, prompt: `Reply with ${replyText}`, cron: "* * * * *", timezone: "UTC", target: "this_session",
      });
      expect(createdCron.status, createdCron.text).toBe(201);
      scheduleIds.push(createdCron.body.id);
      const cronNext = createdCron.body.nextAt;
      expect(Date.parse(cronNext) % 60_000).toBe(0);
      expect(Date.parse(cronNext)).toBeGreaterThan(Date.now());

      // One-shot after 60s: naturally delivers once and ends.
      await waitUntil(async () => readHistory(client, sessionId, createdAfter.body.id),
        (history) => history.length >= 1, 100_000, 1_000);
      const afterHistory = await readHistory(client, sessionId, createdAfter.body.id);
      expect(afterHistory).toHaveLength(1);
      expect(afterHistory[0]).toMatchObject({ state: "delivered", dueAt: afterNext, target: "this_session" });
      await waitForRunTerminal(client, sessionId, afterHistory[0]!.runId, 90_000);
      const afterEnded = await readSchedule(client, sessionId, createdAfter.body.id);
      expect(afterEnded.state).toBe("ended");
      expect(afterEnded.nextAt).toBeUndefined();
      await delay(3_000);
      expect(await readHistory(client, sessionId, createdAfter.body.id)).toHaveLength(1);

      // Cron across two natural minute slots: one delivery per slot, nextAt advances.
      await waitUntil(async () => readHistory(client, sessionId, createdCron.body.id),
        (history) => history.length >= 2, 160_000, 1_000);
      const cronHistory = (await readHistory(client, sessionId, createdCron.body.id)).slice().reverse();
      expect(cronHistory.length).toBeGreaterThanOrEqual(2);
      const dueAts = cronHistory.map((row) => Date.parse(row.dueAt));
      expect(dueAts[0]).toBe(Date.parse(cronNext));
      expect(dueAts[1] - dueAts[0]).toBe(60_000);
      expect(new Set(dueAts).size, "each due slot is delivered once").toBe(dueAts.length);
      expect(cronHistory.every((row) => row.state === "delivered")).toBe(true);
      for (const row of cronHistory) {
        expect(row.runId).toBeTruthy();
        const terminal = await waitForRunTerminal(client, sessionId, row.runId, 90_000);
        expect(terminal.status, terminal.error).toBe("completed");
      }
      const cronTask = await readSchedule(client, sessionId, createdCron.body.id);
      expect(cronTask.state).toBe("active");
      expect(Date.parse(cronTask.nextAt)).toBeGreaterThan(dueAts[dueAts.length - 1]!);
      expect(Date.parse(cronTask.nextAt) % 60_000).toBe(0);
      const cronRuns = (await readRuns(client, sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === createdCron.body.id);
      expect(cronRuns).toHaveLength(cronHistory.length);

      await openM14Session(client, fixture);
      await expect(win.locator(`.schedule-trigger-card[aria-label="${createdAfter.body.title}"]`).first()).toBeVisible({ timeout: 45_000 });
      await expect(win.locator(`.schedule-trigger-card[aria-label="${createdCron.body.title}"]`).first()).toBeVisible({ timeout: 45_000 });
    } finally {
      if (fixture) {
        for (const id of scheduleIds) await deleteM14Schedule(client, fixture.sessionId, id);
        await deleteM14Project(client, fixture);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort */ }
    }
  });

  /**
   * E2E-META
   * Purpose: new_once target Session identity is persisted across a client restart and reused by later slots; deleting the task keeps the target Session.
   * Steps:
   *   1. Create a every-60s new_once task, deliver once to create T1, and verify SQLite/API target identity.
   *   2. Restart the client, trigger the next slot and verify the same T1 receives the run without creating T2.
   *   3. Delete the task and verify T1 and its messages survive while history cascades; a `new` task still creates a fresh target per slot.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local deterministic loopback stub only.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback embedded stack and isolated SQLite next_at fixtures.
   * Credentials: Isolated dataDir token; stub model token.
   * CostSideEffects: Temporary dataDir/project/schedules/targets removed.
   */
  test("E2E-M14-GAP-S2: new_once target identity persists across restart and is reused", async ({}, info) => {
    test.setTimeout(1_500_000);
    const setup = await setupStubClient(info, "GAP-S2");
    const { client, stub, replyText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    let restarted: Awaited<ReturnType<typeof relaunchM14Client>> | undefined;
    const scheduleIds: string[] = [];
    try {
      await ensureHyperbot(client);
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-GAP-S2 会话 ${suffix}`);
      const sessionId = fixture.sessionId;
      await seedAssistantTurn(client, fixture, modelProfileId, "Reply with READY.", replyText);
      const onceTitle = `重启复用-${suffix}`;
      const once = await createScheduleApi(client, sessionId, {
        title: onceTitle, prompt: `Reply with ${replyText}`, every_seconds: 60, target: "new_once",
      });
      expect(once.status, once.text).toBe(201);
      scheduleIds.push(once.body.id);
      const reserved = once.body.targetSessionId;
      expect(reserved).toBeTruthy();
      const firstDue = await moveNextAtDue(dataDir, once.body.id);
      const first = await waitForDelivery(client, sessionId, once.body.id, 1, 120_000);
      const firstRow = first.history.find((row) => row.dueAt === firstDue)!;
      expect(firstRow).toBeDefined();
      const targetId = firstRow.targetSessionId;
      expect(targetId).toBeTruthy();
      expect(targetId).not.toBe(reserved);
      expect(targetId).not.toBe(sessionId);
      expect((await waitForRunTerminal(client, targetId, firstRow.runId, 90_000)).status).toBe("completed");
      await waitForPersistedAssistant(client, targetId, replyText, 60_000);
      expect((await readSchedule(client, sessionId, once.body.id)).targetSessionId).toBe(targetId);
      let row = await scheduleRow(dataDir, once.body.id);
      expect(row.target_session).toBe(targetId);
      expect(Number(row.target_session_created)).toBe(1);

      restarted = await relaunchM14Client(setup, client);
      await ensureHyperbot(restarted);
      await delay(2_000);
      expect((await readSchedule(restarted, sessionId, once.body.id)).targetSessionId).toBe(targetId);
      row = await scheduleRow(dataDir, once.body.id);
      expect(row.target_session).toBe(targetId);
      expect(Number(row.target_session_created)).toBe(1);
      const secondDue = await moveNextAtDue(dataDir, once.body.id);
      const second = await waitForDelivery(restarted, sessionId, once.body.id, 2, 120_000);
      expect(second.history).toHaveLength(2);
      const secondRow = second.history.find((row) => row.dueAt === secondDue)!;
      expect(secondRow).toBeDefined();
      expect(secondRow.targetSessionId).toBe(targetId);
      expect((await waitForRunTerminal(restarted, targetId, secondRow.runId, 90_000)).status).toBe("completed");
      expect((await readRuns(restarted, targetId)).filter((run) => run.scheduleDelivery?.scheduleId === once.body.id)).toHaveLength(2);
      expect((await readRuns(restarted, sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === once.body.id)).toHaveLength(0);
      expect((await readSessionDetail(restarted, targetId)).title).toContain(onceTitle);

      // Deleting the task keeps T1 and its messages; its history cascades.
      const deleted = await packagedApi(restarted, schedulePath(sessionId, once.body.id), { method: "DELETE" });
      expect(deleted.status, deleted.text).toBe(200);
      scheduleIds.splice(scheduleIds.indexOf(once.body.id), 1);
      expect((await packagedApi(restarted, sessionPath(targetId))).status).toBe(200);
      expect((await readRuns(restarted, targetId)).length).toBeGreaterThanOrEqual(2);
      expect(await scheduleRow(dataDir, once.body.id)).toBeUndefined();
      expect(await deliveryRows(dataDir, once.body.id)).toHaveLength(0);

      // `new` creates a distinct target every slot, recorded in history.
      const fresh = await createScheduleApi(restarted, sessionId, {
        title: `每次新建-${suffix}`, prompt: `Reply with ${replyText}`, every_seconds: 60, target: "new",
      });
      expect(fresh.status, fresh.text).toBe(201);
      scheduleIds.push(fresh.body.id);
      const freshTargets: string[] = [];
      for (let index = 1; index <= 2; index += 1) {
        const due = await moveNextAtDue(dataDir, fresh.body.id);
        const delivered = await waitForDelivery(restarted, sessionId, fresh.body.id, index, 120_000);
        const latest = delivered.history.find((row) => row.dueAt === due)!;
        expect(latest).toBeDefined();
        expect(latest.state).toBe("delivered");
        expect(latest.targetSessionId).toBeTruthy();
        freshTargets.push(latest.targetSessionId!);
        expect((await waitForRunTerminal(restarted, latest.targetSessionId!, latest.runId, 90_000)).status).toBe("completed");
      }
      expect(new Set(freshTargets).size).toBe(2);
      expect(freshTargets.every((id) => id !== sessionId)).toBe(true);
      for (const target of freshTargets) {
        await deleteM14Session(restarted, target);
      }
    } finally {
      await restarted?.close().catch(() => undefined);
      if (restarted) await closeM14Client(restarted, portEpoch);
      if (fixture) {
        for (const id of scheduleIds) await deleteM14Schedule(restarted ?? client, fixture.sessionId, id);
        await deleteM14Project(restarted ?? client, fixture).catch(() => undefined);
      }
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort */ }
    }
  });


  /**
   * E2E-META
   * Purpose: Real background command stop racing its natural completion converges to one terminal state with matching notification/wake counts.
   * Steps:
   *   1. Start a real short background command through the scripted model and wait until the task is running.
   *   2. Wait near its natural finish, request a real stop and accept either the stop or completion winner.
   *   3. Verify the single terminal state, repeated stop refusal, and that completed yields exactly one notice/wake while stopped yields none.
   * Environment: Packaged Windows Electron + HyperBot with isolated userData/dataDir.
   * Type: mocked
   * LLM: Local scripted tool-calling loopback model.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: Loopback scripted model, embedded stack and local Runner shell.
   * Credentials: Isolated dataDir token; scripted loopback model token.
   * CostSideEffects: Temporary dataDir/project/workspace removed; one short local command.
   */
  test("E2E-M14-GAP-C5: real background stop and completion race yields one terminal outcome", async ({}, info) => {
    test.setTimeout(1_200_000);
    const setup = await setupToolClient(info, "GAP-C5");
    const { client, stub, replyText, wakeText, suffix, modelProfileId, workRoot, dataDir, portEpoch } = setup;
    let fixture: Awaited<ReturnType<typeof createM14ProjectSession>> | undefined;
    try {
      await ensureHyperbot(client);
      fixture = await createM14ProjectSession(client, modelProfileId, `M14-GAP-C5 会话 ${suffix}`, { approvalMode: "always_allow" });
      const sessionId = fixture.sessionId;
      await openM14Session(client, fixture);
      const seed = await sendUiPrompt(client, "Say hello before the stop race.", { modelProfileId });
      expect((await waitForRunTerminal(client, sessionId, seed.runId!, 120_000)).status).toBe("completed");
      await waitForPersistedAssistant(client, sessionId, replyText, 60_000);
      await waitForRunnerShellReady(client);

      const marker = `RACE-${suffix}`;
      const command = `sleep 5; printf '${marker}\n'`;
      stub.queueToolCall("run_shell", { command, background: true });
      const before = new Set((await readRuns(client, sessionId)).map((run) => run.id));
      await sendUiPrompt(client, `Start this command in the background: ${command}`, { waitForRun: false, modelProfileId });
      expect((await waitForNewRunTerminal(client, sessionId, before, 240_000)).status).toBe("completed");
      let task: any;
      await waitUntil(async () => {
        const listed = await listBackgroundTasks(client, sessionId);
        task = listed.tasks.find((entry) => entry.kind === "execution" && String(entry.command ?? entry.title).includes(marker));
        return task;
      }, (entry) => Boolean(entry && ["running", "completed"].includes(entry.status)), 60_000, 500);
      let stopResponse: { status: number; body: any; text: string } | undefined;
      if (task.status === "running") {
        const started = Date.parse(task.startedAt);
        const remaining = started + 4_700 - Date.now();
        if (remaining > 0) await delay(remaining);
        stopResponse = await stopBackgroundTaskApi(client, sessionId, "execution", task.id);
      }
      // One terminal state after the race settles.
      const finalTask = await waitForBackgroundTask(client, sessionId,
        (entry) => entry.kind === "execution" && entry.id === task.id, ["completed", "stopped", "failed"], 120_000);
      if (finalTask.status === "completed") {
        // Completion won the race: a late stop is refused or returns the completed task.
        expect(finalTask.actions).toEqual([]);
        expect([200, 409]).toContain(stopResponse?.status ?? 409);
      } else {
        expect(finalTask.status).toBe("stopped");
        expect(finalTask.actions).toEqual([]);
        expect(stopResponse?.status).toBe(200);
      }
      await delay(4_000);
      const finalList = await listBackgroundTasks(client, sessionId);
      const stable = finalList.tasks.find((entry) => entry.id === task.id);
      expect(stable?.status).toBe(finalTask.status);
      const secondStop = await stopBackgroundTaskApi(client, sessionId, "execution", task.id);
      expect(secondStop.status).toBe(409);

      if (finalTask.status === "completed") {
        await waitForBackgroundNotice(client, sessionId, task.id, 120_000);
        await delay(2_000);
        const notices = (await notificationRows(dataDir, sessionId)).filter((row) => row.source === task.id);
        expect(notices).toHaveLength(1);
        expect(notices[0]!.read_at).not.toBeNull();
        expect((await readRuns(client, sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(1);
        await waitForPersistedAssistant(client, sessionId, wakeText, 90_000);
      } else {
        expect(finalTask.status).toBe("stopped");
        const notices = (await notificationRows(dataDir, sessionId)).filter((row) => row.source === task.id);
        expect(notices.filter((row) => row.read_at === null)).toHaveLength(0);
        expect((await readRuns(client, sessionId)).filter((run) => run.automaticWake === true)).toHaveLength(0);
      }
      expect(stub.pendingToolCalls()).toBe(0);
    } finally {
      if (fixture) await deleteM14Project(client, fixture).catch(() => undefined);
      await closeM14Client(client, portEpoch);
      await stub.stop().catch(() => undefined);
      try { killProcessesUnder(workRoot); rmSync(workRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 }); } catch { /* best effort */ }
    }
  });

});
