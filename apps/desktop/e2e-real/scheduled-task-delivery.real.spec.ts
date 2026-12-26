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
 * Purpose: Real scheduled-task deliveries against a live API, SQLite scheduler,
 *          Runner and model: a due delivery creates one queue Run, completes a
 *          model turn and appears in Desktop; missing or archived targets
 *          auto-pause and the paused state and failure reason are visible.
 * Steps:
 *   1. Gate real credentials and stack health, then create an owned real-model
 *      Project and Session for each case and clean them up in finally.
 *   2. R5: create an after-60-second schedule, wait for the real due delivery,
 *      verify one queued scheduled Run completes with a model reply and the
 *      Desktop shows the delivery card and assistant reply, then restart the
 *      API and verify no duplicate delivery or Run.
 *   3. R6: create an every-60-second new_once schedule, wait for its first
 *      delivery and target-Session Run, delete the target Session, wait for the
 *      next due slot to fail and auto-pause, and verify Desktop shows paused
 *      state and the failed reason in the task list and run history.
 *   4. R7: create an every-60-second linked schedule, archive its Session to
 *      auto-pause, restore the Session without reviving the task, and verify
 *      the Desktop task panel shows the paused state.
 * Environment: Isolated product stack selected by E2E_BASE_URL with real API,
 *              SQLite, Runner and scheduler, plus the desktop Vite entry on 4176.
 * Type: real
 * LLM: Real OpenAI-compatible endpoint; short marker replies only, no stub or judge.
 * WebSearch: none requested.
 * PaperSources: none.
 * MCP: none.
 * OtherExternal: Configured model endpoint only; local API, Runner and sandbox.
 * Credentials: E2E_API_TOKEN; E2E_MODEL_ID, or E2E_LLM_BASE_URL/E2E_LLM_MODEL/E2E_LLM_TOKEN.
 * CostSideEffects: Billable short model turns and real 60-second scheduler waits;
 *                  temporary schedules, Sessions, Projects and owned model
 *                  profiles are removed in finally.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { restartRealApi } from "../../../test/helpers/desktop-real-stack.ts";
import { cancelActiveSessionRuns } from "../../../test/helpers/journeys.ts";
import {
  api,
  cleanupFixture,
  createFixture,
  openSession,
  requireEnv,
  requireModelSource,
  requireStack,
  seedToken,
  sendMessage,
  waitForRun,
  type RealFixture,
  type RealRun,
} from "./support.js";

const REAL_TAGS_BASE = [
  "@real",
  "@category:e2e",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:real",
] as const;
const L3_TAGS = [...REAL_TAGS_BASE, "@tier:l3", "@sandbox:bubblewrap"];
const L4_TAGS = [...REAL_TAGS_BASE, "@tier:l4", "@sandbox:bubblewrap"];

const TERMINAL_RUN = /^(cancelled|completed|failed|interrupted)$/;
const SCHEDULE_SECONDS = 60;

type ScheduleState = "active" | "paused" | "ended";
type ScheduleTarget = "this_session" | "new_once" | "new";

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
  scheduleDelivery?: {
    scheduleId: string;
    scheduleTitle: string;
    dueAt: string;
  };
}

interface SessionDetail {
  id: string;
  title?: string;
  archivedAt?: string;
  messages?: Array<{ role: string; content: string }>;
}

function schedulesPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/schedules`;
}

function schedulePath(sessionId: string, scheduleId: string): string {
  return `${schedulesPath(sessionId)}/${encodeURIComponent(scheduleId)}`;
}

function readSchedule(page: Page, sessionId: string, scheduleId: string): Promise<ScheduleTask> {
  return api<ScheduleTask>(page, schedulePath(sessionId, scheduleId));
}

function readHistory(page: Page, sessionId: string, scheduleId: string): Promise<{ deliveries: ScheduleDelivery[] }> {
  return api<{ deliveries: ScheduleDelivery[] }>(page, `${schedulePath(sessionId, scheduleId)}/history`);
}

function readRuns(page: Page, sessionId: string): Promise<ScheduleRun[]> {
  return api<ScheduleRun[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`);
}

function assistantReply(page: Page, marker: string): Locator {
  // The delivery trigger card also carries `message assistant`; the real reply
  // is the non-notice assistant row.
  return page.locator(".message.assistant:not(.is-schedule-trigger)").filter({ hasText: marker }).first();
}

async function waitForPersistedAssistant(
  page: Page,
  sessionId: string,
  marker: string,
  timeout = 60_000,
): Promise<void> {
  await expect.poll(async () => {
    const detail = await api<SessionDetail>(page, `/api/sessions/${encodeURIComponent(sessionId)}`);
    return detail.messages?.some((message) => message.role === "assistant" && message.content.includes(marker)) ?? false;
  }, { message: `the assistant reply should persist marker ${marker}`, timeout }).toBe(true);
}

/** Create a short real-model turn so the schedule creation card has a message to anchor to. */
async function seedAnchoredTurn(page: Page, fixture: RealFixture, label: string): Promise<void> {
  const readyMarker = `READY-${label}-${randomUUID().slice(0, 8)}`;
  const run = await sendMessage(page, fixture.session.id, `Reply with exactly ${readyMarker} and nothing else.`);
  const terminal = await waitForRun(page, fixture.session.id, run.id, 180_000);
  expect(terminal.status, terminal.status === "failed" ? (terminal as ScheduleRun).error : undefined).toBe("completed");
  await waitForPersistedAssistant(page, fixture.session.id, readyMarker);
  await expect(assistantReply(page, readyMarker)).toBeVisible({ timeout: 60_000 });
}

async function openSchedulePanel(page: Page, title: string): Promise<Locator> {
  const card = page.locator(".schedule-task-card").filter({ hasText: title });
  await expect(card).toHaveCount(1, { timeout: 45_000 });
  await card.locator(".schedule-task-card-open").click();
  const panel = page.locator(".automation-panel");
  await expect(panel).toBeVisible({ timeout: 20_000 });
  await expect(panel.locator(".automation-detail-title")).toHaveText(title, { timeout: 20_000 });
  return panel;
}

async function expectPausedDetail(panel: Locator): Promise<void> {
  await expect(panel.locator(".automation-detail-subtitle")).toContainText(/没有下次执行|No next run/);
  const more = panel.getByRole("button", { name: /更多操作|More actions/ });
  await expect(more).toBeVisible();
  await more.click();
  await expect(panel.getByRole("menuitem", { name: /^(恢复|Resume)$/ })).toBeVisible();
  await expect(panel.getByRole("menuitem", { name: /^(暂停|Pause)$/ })).toHaveCount(0);
  // Close the menu again so the following controls are not covered.
  await more.click();
}

async function expectPausedListCard(panel: Locator, title: string): Promise<Locator> {
  await panel.getByRole("button", { name: /返回列表|Back to list/ }).click();
  const card = panel.locator(".automation-card").filter({ hasText: title });
  await expect(card).toHaveCount(1, { timeout: 20_000 });
  await expect(card).toHaveClass(/\bis-paused\b/);
  await expect(card.locator(".automation-state")).toHaveText(/^(已暂停|Paused)$/);
  return card;
}

async function cancelActiveRunsBestEffort(page: Page, sessionId: string): Promise<void> {
  try {
    const runs = await readRuns(page, sessionId);
    if (!runs.some((run) => !TERMINAL_RUN.test(run.status))) return;
    await cancelActiveSessionRuns(page, sessionId);
  } catch { /* best effort during teardown */ }
}

async function deleteScheduleBestEffort(page: Page, sessionId: string, scheduleId: string | undefined): Promise<void> {
  if (scheduleId === undefined) return;
  await api(page, schedulePath(sessionId, scheduleId), { method: "DELETE" }).catch(() => undefined);
}

async function deleteSessionBestEffort(page: Page, sessionId: string | undefined): Promise<void> {
  if (sessionId === undefined) return;
  await api(page, `/api/sessions/${encodeURIComponent(sessionId)}`, {
    data: { confirmationId: sessionId },
    method: "DELETE",
  }).catch(() => undefined);
}

test.beforeEach(async ({ page }, info) => {
  requireEnv(info, "E2E_API_TOKEN");
  requireModelSource(info);
  await requireStack(info);
  await seedToken(page);
});

test("R5: a real scheduled task delivers once and completes a model turn", { tag: L3_TAGS }, async ({ page }) => {
  test.setTimeout(480_000);
  let fixture: RealFixture | undefined;
  let scheduleId: string | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    const marker = `SCHED-R5-${randomUUID().slice(0, 8)}`;
    const title = `R5 到期投递 ${marker}`;
    const prompt = `Reply with exactly ${marker} and nothing else.`;
    await openSession(page, fixture);

    const created = await api<ScheduleTask>(page, schedulesPath(fixture.session.id), {
      data: { title, prompt, after_seconds: SCHEDULE_SECONDS, target: "this_session" },
      method: "POST",
    });
    scheduleId = created.id;
    expect(created.state).toBe("active");
    expect(created.target).toBe("this_session");
    expect(created.timing).toMatchObject({ kind: "after", expression: String(SCHEDULE_SECONDS) });
    expect(created.nextAt).toBeTruthy();
    const dueAt = created.nextAt!;
    expect(Date.parse(dueAt)).toBeGreaterThan(Date.now());

    let delivered: ScheduleTask | undefined;
    await expect.poll(async () => {
      delivered = await readSchedule(page, fixture!.session.id, created.id);
      return delivered.lastDelivery?.state;
    }, {
      intervals: [1_000, 2_000],
      message: "the schedule should deliver once after its real 60-second due time",
      timeout: 120_000,
    }).toBe("delivered");

    expect(delivered!.state).toBe("ended");
    expect(delivered!.nextAt).toBeUndefined();
    expect(delivered!.lastDelivery).toMatchObject({
      state: "delivered",
      target: "this_session",
      targetSessionId: fixture.session.id,
      dueAt,
    });
    const runId = delivered!.lastDelivery!.runId!;
    expect(runId).toBeTruthy();

    const history = await readHistory(page, fixture.session.id, created.id);
    expect(history.deliveries).toHaveLength(1);
    expect(history.deliveries[0]).toMatchObject({
      state: "delivered",
      target: "this_session",
      targetSessionId: fixture.session.id,
      runId,
      dueAt,
    });

    const terminal = await waitForRun(page, fixture.session.id, runId, 180_000);
    expect(terminal.status, (terminal as ScheduleRun).error).toBe("completed");
    await waitForPersistedAssistant(page, fixture.session.id, marker);

    const runs = await readRuns(page, fixture.session.id);
    const scheduledRuns = runs.filter((run) => run.scheduleDelivery?.scheduleId === created.id);
    expect(scheduledRuns).toHaveLength(1);
    expect(scheduledRuns[0]).toMatchObject({
      id: runId,
      prompt,
      status: "completed",
      scheduleDelivery: { scheduleId: created.id, scheduleTitle: title, dueAt },
    });
    expect(scheduledRuns[0]!.userMessageId).toBeTruthy();

    await openSession(page, fixture);
    const trigger = page.locator(".schedule-trigger-card");
    await expect(trigger).toHaveCount(1, { timeout: 30_000 });
    await expect(trigger).toHaveAttribute("aria-label", title);
    await trigger.click();
    await expect(page.locator(".schedule-trigger-body")).toContainText(prompt);
    await expect(assistantReply(page, marker)).toBeVisible({ timeout: 60_000 });

    // Restart the isolated real stack and let the dispatcher tick several times:
    // a one-shot schedule already delivered must not be delivered again.
    await restartRealApi();
    await delay(5_000);

    const afterRestart = await readSchedule(page, fixture.session.id, created.id);
    expect(afterRestart.state).toBe("ended");
    expect(afterRestart.nextAt).toBeUndefined();
    expect(afterRestart.lastDelivery).toMatchObject({ state: "delivered", runId, dueAt });
    const historyAfterRestart = await readHistory(page, fixture.session.id, created.id);
    expect(historyAfterRestart.deliveries).toHaveLength(1);
    expect(historyAfterRestart.deliveries[0]).toMatchObject({ runId, dueAt, state: "delivered" });
    const runsAfterRestart = await readRuns(page, fixture.session.id);
    expect(runsAfterRestart.filter((run) => run.scheduleDelivery?.scheduleId === created.id)).toHaveLength(1);

    await openSession(page, fixture);
    await expect(page.locator(".schedule-trigger-card")).toHaveCount(1, { timeout: 30_000 });
    await expect(assistantReply(page, marker)).toBeVisible({ timeout: 60_000 });
  } finally {
    try {
      if (fixture) {
        await deleteScheduleBestEffort(page, fixture.session.id, scheduleId);
        await cancelActiveRunsBestEffort(page, fixture.session.id);
      }
    } finally {
      await cleanupFixture(fixture);
    }
  }
});

test("R6: a failed scheduled target auto-pauses and stays visible in the task panel", { tag: L4_TAGS }, async ({ page }) => {
  test.setTimeout(420_000);
  let fixture: RealFixture | undefined;
  let scheduleId: string | undefined;
  let targetSessionId: string | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    await openSession(page, fixture);
    await seedAnchoredTurn(page, fixture, "R6");

    const marker = `SCHED-R6-${randomUUID().slice(0, 8)}`;
    const title = `R6 失败目标 ${marker}`;
    const prompt = `Reply with exactly ${marker} and nothing else.`;
    const created = await api<ScheduleTask>(page, schedulesPath(fixture.session.id), {
      data: { title, prompt, every_seconds: SCHEDULE_SECONDS, target: "new_once" },
      method: "POST",
    });
    scheduleId = created.id;
    expect(created.state).toBe("active");
    expect(created.target).toBe("new_once");
    expect(created.timing).toMatchObject({ kind: "every", intervalSeconds: SCHEDULE_SECONDS });
    const reservedSessionId = created.targetSessionId;
    expect(reservedSessionId).toBeTruthy();
    // Open the detail from the creation card while the task is still active;
    // after the failed delivery the editor's refresh control reloads both the
    // task state and its run history.
    const panel = await openSchedulePanel(page, title);

    let afterFirst: ScheduleTask | undefined;
    await expect.poll(async () => {
      afterFirst = await readSchedule(page, fixture!.session.id, created.id);
      return afterFirst.lastDelivery?.state;
    }, {
      intervals: [1_000, 2_000],
      message: "the new_once schedule should create its target Session on the first due delivery",
      timeout: 120_000,
    }).toBe("delivered");

    expect(afterFirst!.state).toBe("active");
    expect(afterFirst!.nextAt).toBeTruthy();
    const nextDueAt = afterFirst!.nextAt!;
    expect(afterFirst!.lastDelivery).toMatchObject({ state: "delivered", target: "new_once" });
    targetSessionId = afterFirst!.lastDelivery!.targetSessionId;
    expect(targetSessionId).toBeTruthy();
    expect(targetSessionId).not.toBe(reservedSessionId);
    expect(afterFirst!.targetSessionId).toBe(targetSessionId);
    const firstRunId = afterFirst!.lastDelivery!.runId!;
    expect(firstRunId).toBeTruthy();

    const firstRun = await waitForRun(page, targetSessionId!, firstRunId, 180_000);
    expect(firstRun.status, (firstRun as ScheduleRun).error).toBe("completed");
    await waitForPersistedAssistant(page, targetSessionId!, marker);
    // Let any queued target work settle before deleting the Session.
    await expect.poll(async () => {
      const runs = await readRuns(page, targetSessionId!);
      return runs.every((run) => TERMINAL_RUN.test(run.status));
    }, { intervals: [500, 1_000], message: "the target Session should be idle before deletion", timeout: 120_000 }).toBe(true);

    const targetSession = await api<SessionDetail>(page, `/api/sessions/${encodeURIComponent(targetSessionId!)}`);
    expect(targetSession.id).toBe(targetSessionId);
    const deleted = await api<{ deleted: string }>(page, `/api/sessions/${encodeURIComponent(targetSessionId!)}`, {
      data: { confirmationId: targetSessionId },
      method: "DELETE",
    });
    expect(deleted.deleted).toBe(targetSessionId);

    let failed: ScheduleTask | undefined;
    await expect.poll(async () => {
      failed = await readSchedule(page, fixture!.session.id, created.id);
      return failed.state === "paused" && failed.lastDelivery?.state === "failed"
        ? "paused-failed"
        : `${failed.state}:${failed.lastDelivery?.state ?? "none"}`;
    }, {
      intervals: [1_000, 2_000],
      message: "the next due delivery to the deleted target should fail and auto-pause the schedule",
      timeout: 150_000,
    }).toBe("paused-failed");

    expect(failed!.state).toBe("paused");
    expect(failed!.nextAt).toBeUndefined();
    expect(failed!.lastDelivery).toMatchObject({ state: "failed", target: "new_once" });
    const failureError = failed!.lastDelivery!.error ?? "";
    expect(failureError).toMatch(/target_session_missing|target.*(?:missing|not found|deleted)/i);
    expect(failed!.lastDelivery!.dueAt).toBe(nextDueAt);

    const history = await readHistory(page, fixture.session.id, created.id);
    const failedDeliveries = history.deliveries.filter((entry) => entry.state === "failed");
    expect(failedDeliveries).toHaveLength(1);
    expect(failedDeliveries[0]).toMatchObject({ target: "new_once", dueAt: nextDueAt });
    expect(failedDeliveries[0]!.error ?? "").toMatch(/target_session_missing|target.*(?:missing|not found|deleted)/i);
    expect(history.deliveries.some((entry) => entry.state === "delivered" && entry.runId === firstRunId)).toBe(true);

    await panel.getByRole("button", { name: /^(刷新|Refresh)$/ }).click();
    await expectPausedDetail(panel);
    await panel.getByRole("tab", { name: /任务运行记录|Run history/ }).click();
    const deliveries = panel.locator(".automation-history");
    await expect.poll(async () => deliveries.locator(".automation-history-row").count(), {
      message: "the run history should list the delivered and failed attempts",
      timeout: 30_000,
    }).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => deliveries.locator(".is-delivered").count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => deliveries.locator(".is-failed").count(), { timeout: 30_000 }).toBe(1);
    await expect(deliveries.locator(".is-failed")).toHaveText(/投递失败|Failed/);
    await expect(deliveries.locator(".automation-delivery-error")).toHaveCount(1);
    await expect(deliveries.locator(".automation-delivery-error")).toContainText(/target_session_missing/i);

    const listCard = await expectPausedListCard(panel, title);
    await expect(listCard).toContainText(/上次投递失败|Last delivery failed/);
    await expect(listCard).toContainText(/target_session_missing/i);

    const finalTask = await readSchedule(page, fixture.session.id, created.id);
    expect(finalTask.state).toBe("paused");
    expect(finalTask.nextAt).toBeUndefined();
  } finally {
    try {
      if (fixture) {
        await deleteScheduleBestEffort(page, fixture.session.id, scheduleId);
        if (targetSessionId !== undefined) {
          await cancelActiveRunsBestEffort(page, targetSessionId);
          await deleteSessionBestEffort(page, targetSessionId);
        }
        await cancelActiveRunsBestEffort(page, fixture.session.id);
      }
    } finally {
      await cleanupFixture(fixture);
    }
  }
});

test("R7: an archived scheduled target auto-pauses and stays visible in the task panel", { tag: L4_TAGS }, async ({ page }) => {
  test.setTimeout(300_000);
  let fixture: RealFixture | undefined;
  let scheduleId: string | undefined;
  try {
    fixture = await createFixture(page, { approvalMode: "always_allow" });
    await openSession(page, fixture);
    await seedAnchoredTurn(page, fixture, "R7");

    const marker = `SCHED-R7-${randomUUID().slice(0, 8)}`;
    const title = `R7 归档目标 ${marker}`;
    const prompt = `Reply with exactly ${marker} and nothing else.`;
    const created = await api<ScheduleTask>(page, schedulesPath(fixture.session.id), {
      data: { title, prompt, every_seconds: SCHEDULE_SECONDS, target: "this_session" },
      method: "POST",
    });
    scheduleId = created.id;
    expect(created.state).toBe("active");
    expect(created.target).toBe("this_session");
    expect(created.nextAt).toBeTruthy();

    const archived = await api<SessionDetail>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}/archive`, {
      method: "POST",
    });
    expect(archived.archivedAt).toBeTruthy();

    let paused = await readSchedule(page, fixture.session.id, created.id);
    expect(paused.state).toBe("paused");
    expect(paused.nextAt).toBeUndefined();
    expect(paused.lastDelivery).toBeUndefined();

    const restored = await api<SessionDetail>(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}/restore`, {
      method: "POST",
    });
    expect(restored.archivedAt).toBeUndefined();
    await delay(1_500);
    paused = await readSchedule(page, fixture.session.id, created.id);
    expect(paused.state).toBe("paused");
    expect(paused.nextAt).toBeUndefined();
    expect(paused.lastDelivery).toBeUndefined();
    const runs = await readRuns(page, fixture.session.id);
    expect(runs.filter((run) => run.scheduleDelivery?.scheduleId === created.id)).toHaveLength(0);
    const history = await readHistory(page, fixture.session.id, created.id);
    expect(history.deliveries).toHaveLength(0);

    await openSession(page, fixture);
    const panel = await openSchedulePanel(page, title);
    await expectPausedDetail(panel);
    const listCard = await expectPausedListCard(panel, title);
    await expect(listCard).toContainText(/尚未运行|Never ran/);

    const finalTask = await readSchedule(page, fixture.session.id, created.id);
    expect(finalTask.state).toBe("paused");
    expect(finalTask.nextAt).toBeUndefined();
  } finally {
    try {
      if (fixture) {
        await api(page, `/api/sessions/${encodeURIComponent(fixture.session.id)}/restore`, { method: "POST" }).catch(() => undefined);
        await deleteScheduleBestEffort(page, fixture.session.id, scheduleId);
        await cancelActiveRunsBestEffort(page, fixture.session.id);
      }
    } finally {
      await cleanupFixture(fixture);
    }
  }
});
