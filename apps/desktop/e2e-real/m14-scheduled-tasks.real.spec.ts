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
 * Purpose: Verify M14 scheduled tasks on a real product stack: UI creation and
 *          real 60-second delivery (M14-04), new_once/new target sessions
 *          (M14-21/22), real pause/resume/delete timing (M14-26), API
 *          boundary validation and quota (M14-11), daily/weekly/Cron slot
 *          delivery with an isolated DB next_at fixture (M14-05/23), and DST
 *          /exhaustion/timezone boundaries (M14-29).
 * Steps:
 *   1. Gate the real stack and credentials, then create owned project/session
 *      fixtures with a unique suffix and delete them in finally.
 *   2. Drive the Desktop automation panel for UI creation, pause, resume and
 *      delete; verify real deliveries, run history, trigger cards and replies.
 *   3. Use the isolated SQLite catalog only inside the test fixture to move a
 *      computed next_at slot to "due now" where a daily/weekly/Cron slot must
 *      deliver without waiting for wall-clock time; still wait for real ticks.
 *   4. Verify boundary error codes, quota, atomic rejection of invalid input,
 *      and future-date RRULE DST math through the real HTTP API.
 * Environment: Isolated product stack selected by E2E_BASE_URL with real API,
 *              Runner, SQLite scheduler and the Desktop Vite entry on 4176.
 * Type: real
 * LLM: Real OpenAI-compatible endpoint (E2E_MODEL_ID or E2E_LLM_*); tests that
 *      need model turns skip BLOCKED when those credentials are absent.
 * WebSearch: none requested
 * PaperSources: none
 * MCP: none
 * OtherExternal: Configured model endpoint only; local API, Runner and the
 *               isolated SQLite catalog.
 * Credentials: E2E_API_TOKEN; E2E_MODEL_ID or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable short model turns and real 60-second scheduler
 *                  waits; temporary schedules, Sessions, Projects and owned
 *                  model profiles are removed in finally.
 */

// M14 scope note (stage 4): this file implements 正/态/边 cases only. The following
// 并/故/权/存 cases are intentionally NOT implemented in this round:
//   并 (concurrency/idempotency): E2E-M14-12, 13, 30, 31, 32, 51, 52, 53, 67
//   故 (fault/fallback): E2E-M14-14, 15, 16, 33, 34, 35, 54, 55, 68
//   权 (permission/isolation): E2E-M14-17, 18, 36, 37, 38, 56, 57 (M14-04 权 exempt per map; E2E-M14-OPT-01 not included)
//   存 (persistence/consistency): E2E-M14-19, 20, 39, 40, 41, 58, 59, 60, 69, 70
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { restartRealApi } from "../../../test/helpers/desktop-real-stack.ts";
import { cancelActiveSessionRuns } from "../../../test/helpers/journeys.ts";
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
  sendMessage,
  skipReal,
  waitForRun,
  type RealFixture,
  type RealRun,
} from "./support.js";

const M14_TAGS = [
  "@real",
  "@desktop-smoke",
  "@os:linux",
  "@arch:amd64",
  "@tier:l3",
  "@model:real",
] as const;
const M14_L4_TAGS = [...M14_TAGS.slice(0, 5), "@tier:l4", "@model:real"] as const;
const M14_EDGE_TAGS = [
  "@real",
  "@desktop-smoke",
  "@os:linux",
  "@arch:amd64",
  "@tier:l3",
  "@model:real",
] as const;
const TERMINAL_RUN = /^(cancelled|completed|failed|interrupted)$/;
const SCHEDULE_SECONDS = 60;

type ScheduleTarget = "this_session" | "new_once" | "new";
type ScheduleState = "active" | "paused" | "ended";

interface ScheduleTiming {
  kind: "after" | "every" | "cron" | "rrule";
  expression: string;
  timezone?: string;
  intervalSeconds?: number;
}

interface ScheduleDeliverySummary {
  at: string;
  dueAt: string;
  state: "delivered" | "failed";
  target?: ScheduleTarget;
  targetSessionId?: string;
  runId?: string;
  error?: string;
}

interface ScheduleTask {
  id: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string;
  prompt: string;
  timing: ScheduleTiming;
  target: ScheduleTarget;
  targetSessionId?: string;
  state: ScheduleState;
  createdAt: string;
  updatedAt: string;
  nextAt?: string;
  lastDelivery?: ScheduleDeliverySummary;
}

interface ScheduleDelivery {
  id: string;
  scheduleId: string;
  dueAt: string;
  deliveredAt: string;
  state: "delivered" | "failed";
  target: ScheduleTarget;
  targetSessionId?: string;
  runId?: string;
  error?: string;
}

interface ScheduleRun extends RealRun {
  userMessageId?: string;
  error?: string;
  scheduleDelivery?: { scheduleId: string; scheduleTitle: string; dueAt: string };
}

interface RawResponse {
  status: number;
  body: Record<string, unknown>;
  text: string;
}

function m14Token(): string {
  return process.env.E2E_API_TOKEN?.trim() ?? "";
}

async function rawApi(
  page: Page,
  path: string,
  init: { method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT"; data?: unknown } = {},
): Promise<RawResponse> {
  const method = init.method ?? "GET";
  const response = await page.request.fetch(`${API_ORIGIN}${path}`, {
    headers: { authorization: `Bearer ${m14Token()}`, connection: "close" },
    method,
    ...(init.data === undefined ? {} : { data: init.data as Record<string, unknown> }),
    timeout: 20_000,
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  if (text) {
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = {}; }
  }
  return { status: response.status(), body, text };
}

function schedulesPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/schedules`;
}

function schedulePath(sessionId: string, id: string): string {
  return `${schedulesPath(sessionId)}/${encodeURIComponent(id)}`;
}

function readSchedule(page: Page, sessionId: string, id: string): Promise<ScheduleTask> {
  return api<ScheduleTask>(page, schedulePath(sessionId, id));
}

function readHistory(page: Page, sessionId: string, id: string): Promise<{ deliveries: ScheduleDelivery[] }> {
  return api<{ deliveries: ScheduleDelivery[] }>(page, `${schedulePath(sessionId, id)}/history`);
}

function readRuns(page: Page, sessionId: string): Promise<ScheduleRun[]> {
  return api<ScheduleRun[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
}

async function waitForPersistedAssistant(
  page: Page,
  sessionId: string,
  marker: string,
  timeout = 90_000,
): Promise<void> {
  await expect.poll(async () => {
    const detail = await api<{ messages?: Array<{ role: string; content: string }> }>(
      page, `/api/sessions/${encodeURIComponent(sessionId)}`, { timeout: 15_000 },
    );
    return detail.messages?.some((message) => message.role === "assistant" && message.content.includes(marker)) ?? false;
  }, { message: `assistant reply should persist marker ${marker}`, timeout }).toBe(true);
}

/** One short real-model turn so the creation card has an anchored message. */
async function seedAnchoredTurn(page: Page, sessionId: string, label: string, fixture?: RealFixture): Promise<void> {
  const marker = `READY-${label}-${randomUUID().slice(0, 8)}`;
  if (fixture) await openSession(page, fixture);
  const run = await sendMessage(page, sessionId, `Reply with exactly ${marker} and nothing else.`);
  const terminal = await waitForRun(page, sessionId, run.id, 180_000);
  expect(terminal.status, (terminal as ScheduleRun).error).toBe("completed");
  await waitForPersistedAssistant(page, sessionId, marker);
  await expect(page.locator(".conversation .message.assistant").filter({ hasText: marker }).first()).toBeVisible({ timeout: 60_000 });
}

async function createPausedSeedTask(page: Page, sessionId: string, title: string): Promise<ScheduleTask> {
  const created = await api<ScheduleTask>(page, schedulesPath(sessionId), {
    data: { title, prompt: "seed", every_seconds: SCHEDULE_SECONDS, target: "this_session" },
    method: "POST",
  });
  const paused = await api<ScheduleTask>(page, schedulePath(sessionId, created.id), {
    data: { action: "pause", expectedUpdatedAt: created.updatedAt },
    method: "PATCH",
  });
  expect(paused.state).toBe("paused");
  return paused;
}

async function openSchedulePanelFromCard(page: Page, title: string): Promise<Locator> {
  const card = page.locator(".schedule-task-card").filter({ hasText: title });
  await expect(card).toHaveCount(1, { timeout: 45_000 });
  await card.locator(".schedule-task-card-open").click();
  const panel = page.locator(".automation-panel");
  await expect(panel).toBeVisible({ timeout: 20_000 });
  await expect(panel.locator(".automation-detail-title")).toHaveText(title, { timeout: 20_000 });
  return panel;
}

async function fillAndCreateTask(
  panel: Locator,
  values: {
    title: string;
    prompt: string;
    repeat?: "everyMinutes" | "everyHours" | "everyDays" | "daily" | "weekly" | "cron";
    interval?: string;
    time?: string;
    weekday?: string;
    cron?: string;
    timezone?: string;
    target?: "this_session" | "new_once" | "new";
  },
): Promise<void> {
  await panel.getByRole("button", { name: "新建定时任务" }).click();
  await panel.locator('input[placeholder*="每 5 分钟"]').fill(values.title);
  await panel.locator("textarea").fill(values.prompt);
  if (values.target !== undefined) await panel.getByLabel("执行位置").selectOption(values.target);
  if (values.repeat !== undefined) await panel.getByLabel("重复", { exact: true }).selectOption(values.repeat);
  if (values.interval !== undefined) await panel.locator("#automation-repeat-interval").fill(values.interval);
  if (values.time !== undefined) await panel.getByLabel("时间", { exact: true }).fill(values.time);
  if (values.weekday !== undefined) await panel.getByLabel("星期", { exact: true }).selectOption(values.weekday);
  if (values.cron !== undefined) await panel.locator('input[placeholder*="*/5"]').fill(values.cron);
  if (values.timezone !== undefined) await panel.getByLabel("时区", { exact: true }).selectOption(values.timezone);
  await panel.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(panel.locator(".automation-detail-title")).toHaveText(values.title, { timeout: 30_000 });
}

async function deleteScheduleBestEffort(page: Page, sessionId: string, scheduleId: string | undefined): Promise<void> {
  if (scheduleId === undefined) return;
  await rawApi(page, schedulePath(sessionId, scheduleId), { method: "DELETE" });
}

async function cancelActiveRunsBestEffort(page: Page, sessionId: string): Promise<void> {
  try {
    const runs = await readRuns(page, sessionId);
    if (!runs.some((run) => !TERMINAL_RUN.test(run.status))) return;
    await cancelActiveSessionRuns(page, sessionId);
  } catch { /* best effort */ }
}

async function deleteSessionBestEffort(page: Page, sessionId: string | undefined): Promise<void> {
  if (sessionId === undefined) return;
  await rawApi(page, `/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    data: { confirmationId: sessionId },
  });
}

async function deleteProjectBestEffort(page: Page, projectId: string | undefined): Promise<void> {
  if (projectId === undefined) return;
  await rawApi(page, `/api/projects/${encodeURIComponent(projectId)}`, {
    method: "DELETE",
    data: { confirmationId: projectId },
  });
}

function dataDir(): string | undefined {
  const configured = process.env.SCIENCE_DISCOVERY_DATA_DIR?.trim() || process.env.SCIENCE_AGENT_DATA_DIR?.trim();
  if (!configured) return undefined;
  return existsSync(join(configured, "catalog.sqlite")) ? configured : undefined;
}

async function openCatalogDb(): Promise<{ db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown; all: (...args: unknown[]) => unknown[]; get: (...args: unknown[]) => unknown }; close: () => void } } | undefined> {
  const dir = dataDir();
  if (!dir) return undefined;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "catalog.sqlite"));
  db.exec("PRAGMA busy_timeout = 5000");
  return { db };
}

async function requireCatalogDb(info: Parameters<typeof skipReal>[0]) {
  const catalog = await openCatalogDb();
  if (catalog === undefined) {
    skipReal(info, "BLOCKED", "requires isolated stack data dir with catalog.sqlite (SCIENCE_DISCOVERY_DATA_DIR) for the next_at fixture");
  }
  return catalog!;
}

function moveNextAtDue(db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } }, scheduleId: string): void {
  db.prepare("UPDATE schedules SET next_at = ? WHERE id = ?").run(Date.now() - 1, scheduleId);
}

/** Local wall-clock fields of an ISO instant in an IANA timezone. */
function zonedFields(iso: string, timezone: string): { hour: number; minute: number; weekday: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return { hour: Number(pick("hour")), minute: Number(pick("minute")), weekday: pick("weekday") };
}

/** Wait for one delivered run with a matching prompt marker and terminal status. */
async function waitForDeliveryRun(
  page: Page,
  sessionId: string,
  scheduleId: string,
  expectedDeliveries: number,
  timeout = 120_000,
): Promise<{ task: ScheduleTask; history: ScheduleDelivery[]; runs: ScheduleRun[] }> {
  let task: ScheduleTask | undefined;
  await expect.poll(async () => {
    task = await readSchedule(page, sessionId, scheduleId);
    const history = await readHistory(page, sessionId, scheduleId);
    return history.deliveries.length;
  }, { intervals: [1_000, 2_000], message: `schedule ${scheduleId} should have ${expectedDeliveries} delivery rows`, timeout })
    .toBeGreaterThanOrEqual(expectedDeliveries);
  const history = (await readHistory(page, sessionId, scheduleId)).deliveries;
  const runs = (await readRuns(page, sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === scheduleId);
  for (const run of runs) {
    if (!TERMINAL_RUN.test(run.status)) await waitForRun(page, sessionId, run.id, 180_000);
  }
  return {
    task: task!,
    history,
    runs: (await readRuns(page, sessionId)).filter((run) => run.scheduleDelivery?.scheduleId === scheduleId),
  };
}

function assistantReply(page: Page, marker: string): Locator {
  return page.locator(".message.assistant:not(.is-schedule-trigger):not(.is-notice)").filter({ hasText: marker }).first();
}

test.beforeEach(async ({ page }) => {
  await seedToken(page);
  await page.addInitScript(() => localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN"));
});

test("E2E-M14-04: 真实 UI 创建 every 60s 任务并在到期后投递、显示运行记录与触发卡", { tag: [...M14_TAGS] }, async ({ page }, info) => {
  test.setTimeout(480_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  let fixture: RealFixture | undefined;
  let scheduleId: string | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    const marker = `M14-04-${randomUUID().slice(0, 8)}`;
    const title = `M14-04 任务 ${marker}`;
    const prompt = `Reply with exactly ${marker} and nothing else.`;
    await seedAnchoredTurn(page, fixture.session.id, "M14-04", fixture);
    const seed = await createPausedSeedTask(page, fixture.session.id, `M14-04 入口 ${marker}`);
    const panel = await openSchedulePanelFromCard(page, seed.title);
    await fillAndCreateTask(panel, {
      title,
      prompt,
      repeat: "everyMinutes",
      interval: "1",
      timezone: "UTC",
      target: "this_session",
    });
    const tasks = await api<{ schedules: ScheduleTask[]; total: number }>(page, schedulesPath(fixture.session.id));
    const created = tasks.schedules.find((task) => task.title === title)!;
    scheduleId = created.id;
    expect(created.state).toBe("active");
    expect(created.timing).toMatchObject({ kind: "every", expression: "60", intervalSeconds: 60 });
    expect(created.nextAt).toBeTruthy();
    const originalNextAt = created.nextAt!;

    const delivered = await waitForDeliveryRun(page, fixture.session.id, created.id, 1, 140_000);
    expect(delivered.task.state).toBe("active");
    expect(Date.parse(delivered.task.nextAt!)).toBeGreaterThan(Date.parse(originalNextAt));
    expect(delivered.history).toHaveLength(1);
    expect(delivered.history[0]).toMatchObject({
      state: "delivered", target: "this_session", targetSessionId: fixture.session.id, dueAt: originalNextAt,
    });
    const runId = delivered.history[0]!.runId!;
    expect(runId).toBeTruthy();
    const run = delivered.runs.find((entry) => entry.id === runId)!;
    expect(run.prompt).toBe(prompt);
    expect(run.status, run.error).toBe("completed");
    await waitForPersistedAssistant(page, fixture.session.id, marker);
    await expect(assistantReply(page, marker)).toBeVisible({ timeout: 60_000 });

    await panel.getByRole("tab", { name: "任务运行记录" }).click();
    await expect(panel.locator(".automation-history")).toContainText("已投递");
    await expect(panel.locator(".automation-history-row")).toHaveCount(1);
    await page.reload();
    await openSession(page, fixture);
    const trigger = page.locator(".schedule-trigger-card").filter({ has: page.locator(`[aria-label="${title}"]`) });
    await expect(page.locator(".schedule-trigger-card").first()).toBeVisible({ timeout: 30_000 });
    const card = page.locator(`.schedule-trigger-card[aria-label="${title}"]`);
    await expect(card).toHaveCount(1, { timeout: 30_000 });
    await card.click();
    await expect(page.locator(".schedule-trigger-body")).toContainText("这条通知触发了本轮回复。");
    await expect(page.locator(".schedule-trigger-body")).toContainText(prompt);
    await expect(assistantReply(page, marker)).toBeVisible({ timeout: 60_000 });
    const reloadedPanel = await openSchedulePanelFromCard(page, title);
    await reloadedPanel.getByRole("tab", { name: "任务运行记录" }).click();
    await expect(reloadedPanel.locator(".automation-history-row")).toHaveCount(1);
    await expect(reloadedPanel.locator(".automation-history-row .is-delivered")).toHaveText("已投递");
    expect(trigger).toBeDefined();
  } finally {
    if (fixture) {
      await deleteScheduleBestEffort(page, fixture.session.id, scheduleId);
      await cancelActiveRunsBestEffort(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
  }
});

test("E2E-M14-21: new_once 首次投递新建目标会话、第二次复用同一会话", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(480_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  let fixture: RealFixture | undefined;
  let scheduleId: string | undefined;
  let targetSessionId: string | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    const marker = `M14-21-${randomUUID().slice(0, 8)}`;
    const title = `M14-21 任务 ${marker}`;
    const prompt = `Reply with exactly ${marker} and nothing else.`;
    const created = await api<ScheduleTask>(page, schedulesPath(fixture.session.id), {
      data: { title, prompt, every_seconds: SCHEDULE_SECONDS, target: "new_once" },
      method: "POST",
    });
    scheduleId = created.id;
    const reserved = created.targetSessionId;
    expect(reserved).toBeTruthy();
    expect(created.state).toBe("active");

    const first = await waitForDeliveryRun(page, fixture.session.id, created.id, 1, 140_000);
    expect(first.history[0]).toMatchObject({ state: "delivered", target: "new_once" });
    targetSessionId = first.history[0]!.targetSessionId!;
    expect(targetSessionId).toBeTruthy();
    expect(targetSessionId).not.toBe(reserved);
    expect(targetSessionId).not.toBe(fixture.session.id);
    const firstRunId = first.history[0]!.runId!;
    const firstRun = await waitForRun(page, targetSessionId, firstRunId, 180_000);
    expect(firstRun.status, (firstRun as ScheduleRun).error).toBe("completed");
    await waitForPersistedAssistant(page, targetSessionId, marker);
    const targetDetail = await api<{ id: string; title: string }>(page, `/api/sessions/${encodeURIComponent(targetSessionId)}`);
    expect(targetDetail.title).toContain(title);

    const second = await waitForDeliveryRun(page, fixture.session.id, created.id, 2, 150_000);
    expect(second.history).toHaveLength(2);
    expect(second.history.every((delivery) => delivery.state === "delivered" && delivery.target === "new_once")).toBe(true);
    expect(new Set(second.history.map((delivery) => delivery.targetSessionId)).size).toBe(1);
    expect(second.history.every((delivery) => delivery.targetSessionId === targetSessionId)).toBe(true);
    const runIds = second.history.map((delivery) => delivery.runId!);
    expect(new Set(runIds).size).toBe(2);
    for (const runId of runIds) {
      const terminal = await waitForRun(page, targetSessionId, runId, 180_000);
      expect(terminal.status, (terminal as ScheduleRun).error).toBe("completed");
    }
    const targetRuns = await readRuns(page, targetSessionId);
    expect(targetRuns.filter((run) => run.scheduleDelivery?.scheduleId === created.id).map((run) => run.id).sort()).toEqual([...runIds].sort());
    const creatorRuns = await readRuns(page, fixture.session.id);
    expect(creatorRuns.filter((run) => run.scheduleDelivery?.scheduleId === created.id)).toHaveLength(0);
    expect(second.task.state).toBe("active");
    expect(Date.parse(second.task.nextAt!)).toBeGreaterThan(Date.now());
  } finally {
    if (fixture) {
      await deleteScheduleBestEffort(page, fixture.session.id, scheduleId);
      await cancelActiveRunsBestEffort(page, fixture.session.id);
      if (targetSessionId) {
        await cancelActiveRunsBestEffort(page, targetSessionId);
        await deleteSessionBestEffort(page, targetSessionId);
      }
      await cleanupFixture(fixture);
    }
  }
});

test("E2E-M14-22: new 每次投递创建独立目标会话且各自只有一条计划运行", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(480_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  let fixture: RealFixture | undefined;
  let scheduleId: string | undefined;
  const targetSessionIds: string[] = [];
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    const marker = `M14-22-${randomUUID().slice(0, 8)}`;
    const title = `M14-22 任务 ${marker}`;
    const prompt = `Reply with exactly ${marker} and nothing else.`;
    const created = await api<ScheduleTask>(page, schedulesPath(fixture.session.id), {
      data: { title, prompt, every_seconds: SCHEDULE_SECONDS, target: "new" },
      method: "POST",
    });
    scheduleId = created.id;
    expect(created.state).toBe("active");
    expect(created.target).toBe("new");

    const delivered = await waitForDeliveryRun(page, fixture.session.id, created.id, 2, 160_000);
    const deliveries = delivered.history;
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((delivery) => delivery.state === "delivered" && delivery.target === "new")).toBe(true);
    const ids = deliveries.map((delivery) => delivery.targetSessionId!);
    expect(ids.every((id) => id && id !== fixture!.session.id)).toBe(true);
    expect(new Set(ids).size).toBe(2);
    targetSessionIds.push(...ids);

    for (const sessionId of ids) {
      const runs = await readRuns(page, sessionId);
      const scheduled = runs.filter((run) => run.scheduleDelivery?.scheduleId === created.id);
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]!.prompt).toBe(prompt);
      const terminal = await waitForRun(page, sessionId, scheduled[0]!.id, 180_000);
      expect(terminal.status, (terminal as ScheduleRun).error).toBe("completed");
      await waitForPersistedAssistant(page, sessionId, marker);
      const detail = await api<{ title: string }>(page, `/api/sessions/${encodeURIComponent(sessionId)}`);
      expect(detail.title).toContain(title);
    }
    expect(delivered.task.state).toBe("active");
    expect(Date.parse(delivered.task.nextAt!)).toBeGreaterThan(Date.now());
  } finally {
    if (fixture) {
      await deleteScheduleBestEffort(page, fixture.session.id, scheduleId);
      await cancelActiveRunsBestEffort(page, fixture.session.id);
      for (const sessionId of targetSessionIds) {
        await cancelActiveRunsBestEffort(page, sessionId);
        await deleteSessionBestEffort(page, sessionId);
      }
      await cleanupFixture(fixture);
    }
  }
});

test("E2E-M14-26: 真实暂停期间不投递、恢复取下一槽位、删除后不再投递", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(600_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  let fixture: RealFixture | undefined;
  let scheduleId: string | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    const marker = `M14-26-${randomUUID().slice(0, 8)}`;
    const title = `M14-26 任务 ${marker}`;
    const prompt = `Reply with exactly ${marker} and nothing else.`;
    await seedAnchoredTurn(page, fixture.session.id, "M14-26", fixture);
    const seed = await createPausedSeedTask(page, fixture.session.id, `M14-26 入口 ${marker}`);
    const panel = await openSchedulePanelFromCard(page, seed.title);
    await fillAndCreateTask(panel, { title, prompt, repeat: "everyMinutes", interval: "1", timezone: "UTC", target: "this_session" });
    const created = (await api<{ schedules: ScheduleTask[] }>(page, schedulesPath(fixture.session.id))).schedules.find((task) => task.title === title)!;
    scheduleId = created.id;
    expect(created.state).toBe("active");
    const pausedAt = Date.now();
    await panel.getByRole("button", { name: "返回列表" }).click();
    await panel.locator(".automation-card").filter({ hasText: title }).getByRole("button", { name: "暂停", exact: true }).click();
    await expect.poll(async () => (await readSchedule(page, fixture!.session.id, created.id)).state).toBe("paused");
    const paused = await readSchedule(page, fixture.session.id, created.id);
    expect(paused.nextAt).toBeUndefined();

    // Wait past two original slots: a paused task must not deliver or queue runs.
    await delay(125_000);
    const duringPause = await readSchedule(page, fixture.session.id, created.id);
    expect(duringPause.state).toBe("paused");
    expect(duringPause.nextAt).toBeUndefined();
    expect((await readHistory(page, fixture.session.id, created.id)).deliveries).toHaveLength(0);
    expect((await readRuns(page, fixture.session.id)).filter((run) => run.scheduleDelivery?.scheduleId === created.id)).toHaveLength(0);
    expect(Date.now() - pausedAt).toBeGreaterThan(120_000);

    await panel.locator(".automation-card").filter({ hasText: title }).getByRole("button", { name: "恢复", exact: true }).click();
    await expect.poll(async () => (await readSchedule(page, fixture!.session.id, created.id)).state).toBe("active");
    const resumed = await readSchedule(page, fixture.session.id, created.id);
    expect(Date.parse(resumed.nextAt!)).toBeGreaterThan(Date.now());
    const delivered = await waitForDeliveryRun(page, fixture.session.id, created.id, 1, 140_000);
    expect(delivered.history).toHaveLength(1);
    expect(delivered.history[0]!.state).toBe("delivered");
    const runId = delivered.history[0]!.runId!;
    const terminal = await waitForRun(page, fixture.session.id, runId, 180_000);
    expect(terminal.status, (terminal as ScheduleRun).error).toBe("completed");
    await waitForPersistedAssistant(page, fixture.session.id, marker);
    const nextAfterDelivery = delivered.task.nextAt!;
    expect(Date.parse(nextAfterDelivery)).toBeGreaterThan(Date.now());

    // Delete through the panel's detail menu before the next slot and wait past it.
    await panel.locator(".automation-card").filter({ hasText: title }).getByRole("button", { name: "编辑", exact: true }).click();
    await panel.getByRole("button", { name: "更多操作" }).click();
    const menuDelete = panel.getByRole("menuitem", { name: /删除/ });
    await menuDelete.click();
    await expect(menuDelete).toContainText("再按一次删除");
    await menuDelete.click();
    await expect.poll(async () => (await rawApi(page, schedulePath(fixture!.session.id, created.id))).status).toBe(404);
    scheduleId = undefined;
    const deleted = await rawApi(page, schedulePath(fixture.session.id, created.id));
    expect(deleted.body.code).toBe("SCHEDULE_NOT_FOUND");
    expect((await readRuns(page, fixture.session.id)).filter((run) => run.scheduleDelivery?.scheduleId === created.id)).toHaveLength(1);
    for (let attempt = 0; attempt < 8 && await page.locator(".automation-panel").count() > 0; attempt += 1) {
      const close = page.locator(".automation-panel .automation-tab-close").last();
      if (await close.count() === 0) break;
      await close.click();
    }
    await expect(page.locator(".automation-panel")).toHaveCount(0);
    await expect(page.locator(".schedule-task-card").filter({ hasText: title })).toContainText("已删除", { timeout: 15_000 });
    await expect(page.locator(".schedule-task-card").filter({ hasText: title }).locator("button")).toHaveCount(0);
    await delay(65_000);
  } finally {
    if (fixture) {
      await deleteScheduleBestEffort(page, fixture.session.id, scheduleId);
      await cancelActiveRunsBestEffort(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
  }
});

test("E2E-M14-11: 真实 API 的计划任务长度、间隔、规则、分页与配额边界", { tag: [...M14_EDGE_TAGS] }, async ({ page }, info) => {
  test.setTimeout(180_000);
  requireEnv(info, "E2E_API_TOKEN");
  await requireStack(info);
  const suffix = randomUUID().slice(0, 8);
  let projectId: string | undefined;
  let sessionId: string | undefined;
  const createdIds: string[] = [];
  try {
    const createdProject = await rawApi(page, "/api/projects", { method: "POST", data: { name: `M14-11 ${suffix}` } });
    expect(createdProject.status).toBe(201);
    const project = (createdProject.body.project as { id: string } | undefined) ?? createdProject.body as unknown as { id: string };
    const session = createdProject.body.firstSession as { id: string };
    projectId = project.id;
    sessionId = session.id;
    const base = schedulesPath(sessionId);
    const create = (data: Record<string, unknown>) => rawApi(page, base, { method: "POST", data });
    const remove = async (id: string, updatedAt: string) => {
      const response = await rawApi(page, `${base}/${encodeURIComponent(id)}?expectedUpdatedAt=${encodeURIComponent(updatedAt)}`, { method: "DELETE" });
      expect(response.status).toBe(200);
    };
    const totalNow = async () => {
      const list = await rawApi(page, `${base}?limit=100`);
      expect(list.status).toBe(200);
      return Number(list.body.total);
    };

    const initialTotal = await totalNow();
    expect(initialTotal).toBe(0);

    // Title: 120 succeeds, 121 rejects; whitespace collapses before measuring.
    const title120 = "T".repeat(120);
    const okTitle = await create({ title: title120, prompt: "p", every_seconds: 60, target: "this_session" });
    expect(okTitle.status).toBe(201);
    const okTitleTask = okTitle.body as unknown as ScheduleTask;
    createdIds.push(okTitleTask.id);
    expect(okTitleTask.title).toBe(title120);
    await remove(okTitleTask.id, okTitleTask.updatedAt);
    createdIds.pop();
    expect((await create({ title: "T".repeat(121), prompt: "p", every_seconds: 60 })).status).toBe(400);
    const blankTitle = await create({ title: "   ", prompt: "p", every_seconds: 60 });
    expect(blankTitle.status).toBe(400);
    expect(blankTitle.body.code).toBe("SCHEDULE_INVALID_INPUT");
    const collapsed = await create({ title: `a${" ".repeat(200)}b`, prompt: "p", every_seconds: 60 });
    expect(collapsed.status).toBe(201);
    const collapsedTask = collapsed.body as unknown as ScheduleTask;
    createdIds.push(collapsedTask.id);
    expect(collapsedTask.title).toBe("a b");
    await remove(collapsedTask.id, collapsedTask.updatedAt);
    createdIds.pop();
    expect(await totalNow()).toBe(0);

    // Prompt: 8000 succeeds, 8001 rejects, whitespace-only rejects.
    const prompt8000 = "P".repeat(8_000);
    const okPrompt = await create({ title: "prompt max", prompt: prompt8000, every_seconds: 60 });
    expect(okPrompt.status).toBe(201);
    const okPromptTask = okPrompt.body as unknown as ScheduleTask;
    createdIds.push(okPromptTask.id);
    expect(okPromptTask.prompt).toBe(prompt8000);
    await remove(okPromptTask.id, okPromptTask.updatedAt);
    createdIds.pop();
    const tooLongPrompt = await create({ title: "prompt too long", prompt: "P".repeat(8_001), every_seconds: 60 });
    expect(tooLongPrompt.status).toBe(400);
    expect(tooLongPrompt.body.code).toBe("SCHEDULE_INVALID_INPUT");
    const blankPrompt = await create({ title: "prompt blank", prompt: "   ", every_seconds: 60 });
    expect(blankPrompt.status).toBe(400);
    expect(blankPrompt.body.code).toBe("SCHEDULE_INVALID_INPUT");

    // Interval: 59 rejects, 60 succeeds; non-integer rejects.
    const tooShort = await create({ title: "short", prompt: "p", every_seconds: 59 });
    expect(tooShort.status).toBe(400);
    expect(tooShort.body.code).toBe("SCHEDULE_INTERVAL_TOO_SHORT");
    const afterShort = await create({ title: "after short", prompt: "p", after_seconds: 59 });
    expect(afterShort.status).toBe(400);
    expect(afterShort.body.code).toBe("SCHEDULE_INTERVAL_TOO_SHORT");
    const fractional = await create({ title: "fraction", prompt: "p", every_seconds: 60.5 });
    expect(fractional.status).toBe(400);
    expect(fractional.body.code).toBe("SCHEDULE_INVALID_TIMING");
    const okInterval = await create({ title: "interval 60", prompt: "p", every_seconds: 60 });
    expect(okInterval.status).toBe(201);
    const okIntervalTask = okInterval.body as unknown as ScheduleTask;
    createdIds.push(okIntervalTask.id);
    expect(okIntervalTask.timing).toMatchObject({ kind: "every", expression: "60", intervalSeconds: 60 });

    // History and list query boundaries.
    for (const limit of ["0", "51", "abc"]) {
      const response = await rawApi(page, `${base}/${okIntervalTask.id}/history?limit=${limit}`);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe("SCHEDULE_INVALID_INPUT");
    }
    expect((await rawApi(page, `${base}/${okIntervalTask.id}/history?limit=1`)).status).toBe(200);
    expect((await rawApi(page, `${base}/${okIntervalTask.id}/history?limit=50`)).status).toBe(200);
    for (const query of ["limit=0", "limit=101", "offset=-1", "limit=abc"]) {
      const response = await rawApi(page, `${base}?${query}`);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe("SCHEDULE_INVALID_INPUT");
    }
    expect((await rawApi(page, `${base}?limit=100&offset=0`)).status).toBe(200);
    expect((await rawApi(page, "/api/sessions/no-such-m14-session/schedules")).status).toBe(404);
    const missingTask = await rawApi(page, `${base}/missing-m14-task`);
    expect(missingTask.status).toBe(404);
    expect(missingTask.body.code).toBe("SCHEDULE_NOT_FOUND");
    await remove(okIntervalTask.id, okIntervalTask.updatedAt);
    createdIds.pop();

    // Cron and timezone validation; arbitrary IANA timezone accepted by API.
    const badCronCases: Array<Record<string, unknown>> = [
      { title: "six fields", prompt: "p", cron: "0 0 1 1 * *", timezone: "UTC" },
      { title: "out of range", prompt: "p", cron: "61 25 * * *", timezone: "UTC" },
      { title: "no timezone", prompt: "p", cron: "0 9 * * *" },
      { title: "empty timezone", prompt: "p", cron: "0 9 * * *", timezone: "" },
      { title: "unknown zone", prompt: "p", cron: "0 9 * * *", timezone: "Mars/Olympus" },
    ];
    for (const bad of badCronCases) {
      const response = await create(bad);
      expect(response.status, JSON.stringify(bad)).toBe(400);
      expect(response.body.code).toBe("SCHEDULE_INVALID_TIMING");
    }
    const badTarget = await create({ title: "bad target", prompt: "p", every_seconds: 60, target: "somewhere" });
    expect(badTarget.status).toBe(400);
    expect(badTarget.body.code).toBe("SCHEDULE_INVALID_TARGET");
    const noTiming = await create({ title: "no timing", prompt: "p" });
    expect(noTiming.status).toBe(400);
    expect(noTiming.body.code).toBe("SCHEDULE_INVALID_TIMING");
    const arbitraryZone = await create({ title: "kiritimati", prompt: "p", cron: "0 9 * * *", timezone: "Pacific/Kiritimati" });
    expect(arbitraryZone.status).toBe(201);
    const arbitraryTask = arbitraryZone.body as unknown as ScheduleTask;
    createdIds.push(arbitraryTask.id);
    expect(arbitraryTask.timing).toMatchObject({ kind: "cron", expression: "0 9 * * *", timezone: "Pacific/Kiritimati" });
    await remove(arbitraryTask.id, arbitraryTask.updatedAt);
    createdIds.pop();
    expect(await totalNow()).toBe(0);

    // Quota: ten active/paused fit; the eleventh is refused; pausing still counts; deleting frees one.
    const quotaIds: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const response = await create({ title: `quota ${index + 1}`, prompt: "p", every_seconds: 60 });
      expect(response.status, `quota create ${index + 1}`).toBe(201);
      const task = response.body as unknown as ScheduleTask;
      quotaIds.push(task.id);
      createdIds.push(task.id);
    }
    const eleventh = await create({ title: "quota 11", prompt: "p", every_seconds: 60 });
    expect(eleventh.status).toBe(409);
    expect(eleventh.body.code).toBe("SCHEDULE_QUOTA_EXCEEDED");
    const quotaTaskList = await rawApi(page, `${base}?limit=100`);
    expect(Number(quotaTaskList.body.total)).toBe(10);
    const firstTask = await rawApi(page, `${base}/${quotaIds[0]}`);
    const pausedFirst = await rawApi(page, `${base}/${quotaIds[0]}`, {
      method: "PATCH", data: { action: "pause", expectedUpdatedAt: (firstTask.body as { updatedAt: string }).updatedAt },
    });
    expect(pausedFirst.status).toBe(200);
    expect((await create({ title: "quota 11 paused", prompt: "p", every_seconds: 60 })).status).toBe(409);
    const deletedFirst = await rawApi(page, `${base}/${quotaIds[0]}?expectedUpdatedAt=${encodeURIComponent(String((pausedFirst.body as { updatedAt: string }).updatedAt))}`, { method: "DELETE" });
    expect(deletedFirst.status).toBe(200);
    createdIds.splice(createdIds.indexOf(quotaIds[0]!), 1);
    const afterFree = await create({ title: "quota 11 after free", prompt: "p", every_seconds: 60 });
    expect(afterFree.status).toBe(201);
    createdIds.push((afterFree.body as unknown as ScheduleTask).id);
    expect(await totalNow()).toBe(10);

    // Failed boundary requests never wrote rows: only the ten successful creates exist.
    expect(await totalNow()).toBe(10);
    const catalog = await openCatalogDb();
    if (catalog !== undefined) {
      try {
        const rows = catalog.db.prepare("SELECT COUNT(*) AS count FROM schedules WHERE session = ?").get(sessionId) as { count: number };
        expect(Number(rows.count)).toBe(10);
      } finally {
        catalog.db.close();
      }
    }
  } finally {
    if (page) {
      if (sessionId) {
        for (const id of createdIds) {
          await rawApi(page, schedulePath(sessionId, id), { method: "DELETE" }).catch(() => undefined);
        }
      }
      if (projectId) await deleteProjectBestEffort(page, projectId);
    }
  }
});

test("E2E-M14-05: 每天/每周/Cron 任务经隔离 DB next_at 夹具各投递一次且时区正确", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(600_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  const catalog = await requireCatalogDb(info);
  let fixture: RealFixture | undefined;
  const scheduleIds: string[] = [];
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    const marker = `M14-05-${randomUUID().slice(0, 8)}`;
    await seedAnchoredTurn(page, fixture.session.id, "M14-05", fixture);
    const seed = await createPausedSeedTask(page, fixture.session.id, `M14-05 入口 ${marker}`);
    const panel = await openSchedulePanelFromCard(page, seed.title);
    const variants = [
      { key: "daily", title: `M14-05 每天 ${marker}`, prompt: `Reply with exactly ${marker} daily.`, values: { repeat: "daily" as const, time: "08:30", timezone: "Asia/Shanghai" }, check: (task: ScheduleTask) => {
        expect(task.timing).toMatchObject({ kind: "cron", expression: "30 8 * * *", timezone: "Asia/Shanghai" });
        const fields = zonedFields(task.nextAt!, "Asia/Shanghai");
        expect(fields.hour).toBe(8);
        expect(fields.minute).toBe(30);
      } },
      { key: "weekly", title: `M14-05 每周 ${marker}`, prompt: `Reply with exactly ${marker} weekly.`, values: { repeat: "weekly" as const, weekday: "1", time: "08:30", timezone: "Europe/London" }, check: (task: ScheduleTask) => {
        expect(task.timing).toMatchObject({ kind: "cron", expression: "30 8 * * 1", timezone: "Europe/London" });
        const fields = zonedFields(task.nextAt!, "Europe/London");
        expect(fields.hour).toBe(8);
        expect(fields.minute).toBe(30);
        expect(fields.weekday).toBe("Mon");
      } },
      { key: "cron", title: `M14-05 Cron ${marker}`, prompt: `Reply with exactly ${marker} cron.`, values: { repeat: "cron" as const, cron: "*/5 * * * *", timezone: "America/New_York" }, check: (task: ScheduleTask) => {
        expect(task.timing).toMatchObject({ kind: "cron", expression: "*/5 * * * *", timezone: "America/New_York" });
        const fields = zonedFields(task.nextAt!, "America/New_York");
        expect(fields.minute % 5).toBe(0);
      } },
    ];
    const tasks: Array<{ id: string; title: string; prompt: string; check: (task: ScheduleTask) => void; nextAt: string }> = [];
    for (const variant of variants) {
      await fillAndCreateTask(panel, {
        title: variant.title,
        prompt: variant.prompt,
        ...variant.values,
        target: "this_session",
      });
      const list = await api<{ schedules: ScheduleTask[] }>(page, schedulesPath(fixture.session.id));
      const task = list.schedules.find((entry) => entry.title === variant.title)!;
      scheduleIds.push(task.id);
      expect(task.state).toBe("active");
      variant.check(task);
      tasks.push({ id: task.id, title: task.title, prompt: task.prompt, check: variant.check, nextAt: task.nextAt! });
    }
    await panel.getByRole("button", { name: "返回列表" }).click();

    // Advance each computed slot to due now through the isolated catalog, then wait for the real dispatcher tick.
    for (const task of tasks) {
      moveNextAtDue(catalog.db, task.id);
    }
    for (const task of tasks) {
      const delivered = await waitForDeliveryRun(page, fixture.session.id, task.id, 1, 140_000);
      expect(delivered.task.state).toBe("active");
      expect(delivered.history).toHaveLength(1);
      expect(delivered.history[0]).toMatchObject({ state: "delivered", target: "this_session", dueAt: task.nextAt });
      const run = delivered.runs.find((entry) => entry.id === delivered.history[0]!.runId);
      expect(run?.prompt).toBe(task.prompt);
      if (run) {
        const terminal = await waitForRun(page, fixture.session.id, run.id, 180_000);
        expect(terminal.status, (terminal as ScheduleRun).error).toBe("completed");
      }
      expect(Date.parse(delivered.task.nextAt!)).toBeGreaterThan(Date.parse(task.nextAt));
      task.check(delivered.task);
    }
    // No duplicate delivery or run appears for the moved slot.
    await delay(6_000);
    for (const task of tasks) {
      expect((await readHistory(page, fixture.session.id, task.id)).deliveries).toHaveLength(1);
      expect((await readRuns(page, fixture.session.id)).filter((run) => run.scheduleDelivery?.scheduleId === task.id)).toHaveLength(1);
    }
  } finally {
    if (fixture) {
      for (const id of scheduleIds) await deleteScheduleBestEffort(page, fixture.session.id, id);
      await cancelActiveRunsBestEffort(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
    catalog.db.close();
  }
});

test("E2E-M14-23: 每天/每周/Cron 投递记录、下次时间与重启后历史一致", { tag: [...M14_L4_TAGS] }, async ({ page }, info) => {
  test.setTimeout(600_000);
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  const catalog = await requireCatalogDb(info);
  let fixture: RealFixture | undefined;
  const scheduleIds: string[] = [];
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    const marker = `M14-23-${randomUUID().slice(0, 8)}`;
    const definitions = [
      { title: `M14-23 每天 ${marker}`, prompt: `Reply with exactly ${marker} daily.`, timing: { cron: "30 8 * * *", timezone: "Asia/Shanghai" } },
      { title: `M14-23 每周 ${marker}`, prompt: `Reply with exactly ${marker} weekly.`, timing: { cron: "30 8 * * 1", timezone: "UTC" } },
      { title: `M14-23 Cron ${marker}`, prompt: `Reply with exactly ${marker} cron.`, timing: { cron: "*/10 * * * *", timezone: "America/New_York" } },
    ];
    const created: Array<{ id: string; title: string; nextAt: string }> = [];
    for (const definition of definitions) {
      const task = await api<ScheduleTask>(page, schedulesPath(fixture.session.id), {
        data: { title: definition.title, prompt: definition.prompt, ...definition.timing, target: "this_session" },
        method: "POST",
      });
      scheduleIds.push(task.id);
      expect(task.state).toBe("active");
      expect(task.nextAt).toBeTruthy();
      created.push({ id: task.id, title: task.title, nextAt: task.nextAt! });
      moveNextAtDue(catalog.db, task.id);
    }
    for (const definition of created) {
      const delivered = await waitForDeliveryRun(page, fixture.session.id, definition.id, 1, 140_000);
      expect(delivered.history[0]).toMatchObject({ state: "delivered", dueAt: definition.nextAt });
      const deliveries = await readHistory(page, fixture.session.id, definition.id);
      expect(deliveries.deliveries).toHaveLength(1);
      const nextAt = delivered.task.nextAt!;
      expect(Date.parse(nextAt)).toBeGreaterThan(Date.now());
      if (definition.title.includes("每天")) {
        expect(zonedFields(nextAt, "Asia/Shanghai")).toMatchObject({ hour: 8, minute: 30 });
      } else if (definition.title.includes("每周")) {
        expect(zonedFields(nextAt, "UTC")).toMatchObject({ hour: 8, minute: 30, weekday: "Mon" });
      } else {
        expect(zonedFields(nextAt, "America/New_York").minute % 10).toBe(0);
      }
    }

    const before = await Promise.all(created.map(async (definition) => ({
      id: definition.id,
      task: await readSchedule(page, fixture!.session.id, definition.id),
      history: (await readHistory(page, fixture!.session.id, definition.id)).deliveries,
      runs: (await readRuns(page, fixture!.session.id)).filter((run) => run.scheduleDelivery?.scheduleId === definition.id),
    })));
    const restarted = await restartRealApi();
    expect(restarted.newPid).not.toBe(restarted.oldPid);
    await delay(6_000);
    for (const snapshot of before) {
      const task = await readSchedule(page, fixture.session.id, snapshot.id);
      const history = (await readHistory(page, fixture.session.id, snapshot.id)).deliveries;
      const runs = (await readRuns(page, fixture.session.id)).filter((run) => run.scheduleDelivery?.scheduleId === snapshot.id);
      expect(task.state).toBe(snapshot.task.state);
      expect(task.nextAt).toBe(snapshot.task.nextAt);
      expect(history).toEqual(snapshot.history);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.id).toBe(snapshot.runs[0]!.id);
    }
  } finally {
    if (fixture) {
      for (const id of scheduleIds) await deleteScheduleBestEffort(page, fixture.session.id, id);
      await cancelActiveRunsBestEffort(page, fixture.session.id);
      await cleanupFixture(fixture);
    }
    catalog.db.close();
  }
});

test("E2E-M14-29: DST 换算、规则耗尽、时区边界与归档自动暂停", { tag: [...M14_EDGE_TAGS] }, async ({ page }, info) => {
  test.setTimeout(180_000);
  requireEnv(info, "E2E_API_TOKEN");
  await requireStack(info);
  const suffix = randomUUID().slice(0, 8);
  let projectId: string | undefined;
  let sessionId: string | undefined;
  const createdIds: string[] = [];
  try {
    const createdProject = await rawApi(page, "/api/projects", { method: "POST", data: { name: `M14-29 ${suffix}` } });
    expect(createdProject.status).toBe(201);
    const project = (createdProject.body.project as { id: string } | undefined) ?? createdProject.body as unknown as { id: string };
    const session = createdProject.body.firstSession as { id: string };
    projectId = project.id;
    sessionId = session.id;
    const base = schedulesPath(sessionId);
    const create = (data: Record<string, unknown>) => rawApi(page, base, { method: "POST", data });

    // Spring-forward nonexistent 02:30 in New York is skipped; next daily occurrence is 03-15 02:30 EDT (06:30Z).
    const spring = await create({
      title: `DST 春季 ${suffix}`, prompt: "DST spring",
      rrule: "DTSTART;TZID=America/New_York:20270314T023000\nRRULE:FREQ=DAILY;COUNT=2",
    });
    expect(spring.status, spring.text).toBe(201);
    const springTask = spring.body as unknown as ScheduleTask;
    createdIds.push(springTask.id);
    expect(springTask.timing).toMatchObject({ kind: "rrule", timezone: "America/New_York" });
    expect(springTask.nextAt).toBe("2027-03-15T06:30:00.000Z");
    expect(springTask.state).toBe("active");

    // Fall-back overlap 01:30 twice resolves to the first (EDT, UTC-4) instant 05:30Z.
    const fall = await create({
      title: `DST 秋季 ${suffix}`, prompt: "DST fall",
      rrule: "DTSTART;TZID=America/New_York:20271107T013000\nRRULE:FREQ=DAILY;COUNT=2",
    });
    expect(fall.status, fall.text).toBe(201);
    const fallTask = fall.body as unknown as ScheduleTask;
    createdIds.push(fallTask.id);
    expect(fallTask.nextAt).toBe("2027-11-07T05:30:00.000Z");
    expect(fallTask.timing).toMatchObject({ kind: "rrule", timezone: "America/New_York" });

    // Exhausted rule has no future occurrence.
    const exhausted = await create({
      title: `耗尽 ${suffix}`, prompt: "past", rrule: "DTSTART:20200101T090000Z\nRRULE:FREQ=DAILY;COUNT=1",
    });
    expect(exhausted.status).toBe(409);
    expect(exhausted.body.code).toBe("SCHEDULE_RULE_EXHAUSTED");

    // Interval and cron boundaries reject without writing rows.
    const totalBefore = Number((await rawApi(page, `${base}?limit=100`)).body.total);
    const short = await create({ title: "59s", prompt: "p", every_seconds: 59 });
    expect(short.status).toBe(400);
    expect(short.body.code).toBe("SCHEDULE_INTERVAL_TOO_SHORT");
    const sixty = await create({ title: `60s ${suffix}`, prompt: "p", every_seconds: 60 });
    expect(sixty.status).toBe(201);
    const sixtyTask = sixty.body as unknown as ScheduleTask;
    createdIds.push(sixtyTask.id);
    for (const bad of [
      { cron: "0 0 1 1 * *", timezone: "UTC" },
      { cron: "61 25 * * *", timezone: "UTC" },
      { cron: "0 9 * * *", timezone: "Not/AZone" },
      { cron: "0 9 * * *" },
    ]) {
      const response = await create({ title: `bad ${suffix}`, prompt: "p", ...bad });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe("SCHEDULE_INVALID_TIMING");
    }
    const totalAfterBad = Number((await rawApi(page, `${base}?limit=100`)).body.total);
    expect(totalAfterBad).toBe(totalBefore + 1);

    // Cron timezone conversion uses the explicit IANA zone.
    const cron = await create({ title: `cron tz ${suffix}`, prompt: "p", cron: "30 2 * * *", timezone: "America/New_York" });
    expect(cron.status, cron.text).toBe(201);
    const cronTask = cron.body as unknown as ScheduleTask;
    createdIds.push(cronTask.id);
    expect(cronTask.timing).toMatchObject({ kind: "cron", expression: "30 2 * * *", timezone: "America/New_York" });
    expect(zonedFields(cronTask.nextAt!, "America/New_York")).toMatchObject({ hour: 2, minute: 30 });
    const totalWithCron = Number((await rawApi(page, `${base}?limit=100`)).body.total);
    expect(totalWithCron).toBe(totalAfterBad + 1);

    // Archiving pauses active tasks and restoring does not revive them.
    const archived = await rawApi(page, `/api/sessions/${encodeURIComponent(sessionId)}/archive`, { method: "POST" });
    expect(archived.status).toBe(200);
    for (const id of createdIds) {
      const task = await rawApi(page, `${base}/${id}`);
      expect(task.status).toBe(200);
      expect(task.body.state).toBe("paused");
      expect(task.body.nextAt).toBeUndefined();
    }
    const restored = await rawApi(page, `/api/sessions/${encodeURIComponent(sessionId)}/restore`, { method: "POST" });
    expect(restored.status).toBe(200);
    await delay(1_500);
    for (const id of createdIds) {
      const task = await rawApi(page, `${base}/${id}`);
      expect(task.body.state).toBe("paused");
      expect(task.body.nextAt).toBeUndefined();
      expect((await rawApi(page, `${base}/${id}/history`)).body.deliveries).toEqual([]);
    }
    const runs = await rawApi(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
    expect(Array.isArray(runs.body) ? runs.body : []).toHaveLength(0);
  } finally {
    if (sessionId) {
      await rawApi(page, `/api/sessions/${encodeURIComponent(sessionId)}/restore`, { method: "POST" }).catch(() => undefined);
      for (const id of createdIds) {
        await rawApi(page, schedulePath(sessionId, id), { method: "DELETE" }).catch(() => undefined);
      }
    }
    if (projectId) await deleteProjectBestEffort(page, projectId);
  }
});
