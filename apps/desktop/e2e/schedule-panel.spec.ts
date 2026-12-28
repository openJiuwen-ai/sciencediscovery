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
 * Purpose: Verify a scheduled delivery turn card opens the right-side task detail directly.
 * Steps:
 *   1. Seed a session whose transcript contains a scheduled delivery turn, and a schedule task.
 *   2. Open the conversation: the scheduled-delivery card is present; an empty landing has none.
 *   3. Click the card: the right-side detail opens with no list; edit, history, pause/resume and delete work.
 * Environment: Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none. WebSearch: none. PaperSources: none. MCP: none.
 * OtherExternal: none. Credentials: fixture token only. CostSideEffects: local fixtures only.
 */

// M14 scope note (stage 4): this file implements 正/态/边 cases only. The following
// 并/故/权/存 cases are intentionally NOT implemented in this round:
//   并 (concurrency/idempotency): E2E-M14-12, 13, 30, 31, 32, 51, 52, 53, 67
//   故 (fault/fallback): E2E-M14-14, 15, 16, 33, 34, 35, 54, 55, 68
//   权 (permission/isolation): E2E-M14-17, 18, 36, 37, 38, 56, 57 (M14-04 权 exempt per map; E2E-M14-OPT-01 not included)
//   存 (persistence/consistency): E2E-M14-19, 20, 39, 40, 41, 58, 59, 60, 69, 70

import { randomUUID } from "node:crypto";

import { expect, test, type Locator, type Page } from "@playwright/test";
import { CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";
import {
  installScheduleMock,
  m14ScheduleSession,
  openSchedulePanel,
  scheduleTaskRecord,
  type ScheduleMock,
  type ScheduleTaskRecord,
} from "./m14-schedule-fixture.js";

type Task = {
  id: string; sessionId: string; agentId: string; projectId: string; title: string; prompt: string;
  timing: { kind: string; expression: string; timezone?: string; intervalSeconds?: number };
  target: string; state: string; createdAt: string; updatedAt: string; nextAt?: string;
};

const m14Suffix = (): string => randomUUID().slice(0, 8);

function titleInput(panel: Locator): Locator {
  return panel.locator('input[placeholder*="每 5 分钟"]');
}

function promptInput(panel: Locator): Locator {
  return panel.locator("textarea");
}

async function fillNewTask(
  panel: Locator,
  values: {
    title: string;
    prompt: string;
    target?: "this_session" | "new_once" | "new";
    repeat?: "everyMinutes" | "everyHours" | "everyDays" | "daily" | "weekly" | "cron";
    interval?: string;
    time?: string;
    weekday?: string;
    cron?: string;
    timezone?: string;
  },
): Promise<void> {
  await expect(panel.getByRole("button", { name: "创建任务", exact: true })).toBeDisabled();
  await titleInput(panel).fill(values.title);
  await promptInput(panel).fill(values.prompt);
  if (values.target !== undefined) {
    await panel.getByLabel("执行位置").selectOption(values.target);
  }
  if (values.repeat !== undefined) {
    await panel.getByLabel("重复", { exact: true }).selectOption(values.repeat);
  }
  if (values.interval !== undefined) {
    await panel.locator("#automation-repeat-interval").fill(values.interval);
  }
  if (values.time !== undefined) {
    await panel.getByLabel("时间", { exact: true }).fill(values.time);
  }
  if (values.weekday !== undefined) {
    await panel.getByLabel("星期", { exact: true }).selectOption(values.weekday);
  }
  if (values.cron !== undefined) {
    await panel.locator('input[placeholder*="*/5"]').fill(values.cron);
  }
  if (values.timezone !== undefined) {
    await panel.getByLabel("时区", { exact: true }).selectOption(values.timezone);
  }
}

async function closePanelTabs(page: Page): Promise<void> {
  const panel = page.locator(".automation-panel");
  for (let attempt = 0; attempt < 12 && await panel.count() > 0; attempt += 1) {
    const close = panel.locator(".automation-tab-close").last();
    if (await close.count() === 0) break;
    await close.click();
  }
  await expect(panel).toHaveCount(0);
}

async function setNumberInput(input: Locator, value: string): Promise<void> {
  try {
    await input.fill(value);
  } catch {
    await input.evaluate((element, next) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(element, next);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [TOKEN_STORAGE_KEY, TOKEN] as const);
  await page.addInitScript(() => localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN"));
  await page.setViewportSize({ width: 1440, height: 900 });
});

test("a scheduled delivery turn card opens the right-side detail directly", { tag: ["@ui-st", "@category:st", "@os:linux"] }, async ({ page }) => {
  const scheduledPrompt = "检查最新文献并推送";
  const session = makeSession({ title: "定时任务验收会话", messages: [
    { content: "管理定时任务", createdAt: CREATED_AT, id: "m1", role: "user" },
    { content: "好的。", createdAt: CREATED_AT, id: "m2", role: "assistant" },
    { content: "监控后台命令 sleep 300 的执行状态", createdAt: CREATED_AT, id: "m-schedule", role: "user" },
    { content: "已检查最新文献。", createdAt: CREATED_AT, id: "m3", role: "assistant" },
  ] });
  let tasks: Task[] = [{
    id: "task-1", sessionId: session.id, agentId: "main", projectId: session.projectId,
    title: "每天 8:30 检查最新文献并推送", prompt: scheduledPrompt,
    timing: { kind: "cron", expression: "30 8 * * *", timezone: "Asia/Shanghai" },
    target: "this_session", state: "active", createdAt: CREATED_AT, updatedAt: CREATED_AT,
    nextAt: new Date(Date.now() + 3_600_000).toISOString(),
  }];
  const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const run = {
    id: "run-schedule-1", sessionId: session.id, status: "completed", prompt: scheduledPrompt,
    queueOrder: 1, createdAt: CREATED_AT, userMessageId: "m-schedule",
    scheduleDelivery: { scheduleId: "task-1", scheduleTitle: "每天 8:30 检查最新文献并推送", dueAt: CREATED_AT },
    settingsSnapshot: {},
  };
  await installMockApi(page, { sessions: [session], runsBySession: { [session.id]: [{ run, events: [] }] } } as never);
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/sessions/*/idea-tree/graph*", (route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }));
  await page.route("**/api/sessions/*/schedules**", async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;
    const body = method === "GET" ? undefined : request.postDataJSON() as Record<string, unknown>;
    requests.push({ method, path, ...(body ? { body } : {}) });
    if (method === "GET" && path.includes("/history")) {
      await route.fulfill({ json: { deliveries: [{ id: "d1", scheduleId: "task-1", dueAt: CREATED_AT, deliveredAt: CREATED_AT, state: "delivered", target: "this_session", runId: "run-schedule-1" }] } });
      return;
    }
    if (method === "GET" && path.endsWith("/schedules")) {
      await route.fulfill({ json: { schedules: tasks, total: tasks.length } });
      return;
    }
    if (method === "GET") {
      const current = tasks.find((task) => task.id === decodeURIComponent(path.split("/").at(-1)!));
      await route.fulfill({ status: current ? 200 : 404, json: current ?? { error: "missing" } });
      return;
    }
    const id = decodeURIComponent(path.split("/").at(-1)!);
    if (method === "PATCH") {
      const current = tasks.find((task) => task.id === id)!;
      const updated: Task = body?.action === "pause" ? { ...current, state: "paused" }
        : body?.action === "resume" ? { ...current, state: "active" }
          : { ...current, title: String(body?.title ?? current.title), updatedAt: "2026-01-02T00:00:00.000Z" };
      tasks = tasks.map((task) => task.id === id ? updated : task);
      await route.fulfill({ json: updated });
      return;
    }
    if (method === "DELETE") {
      tasks = tasks.filter((task) => task.id !== id);
      await route.fulfill({ json: { deleted: true } });
      return;
    }
    await route.fulfill({ status: 404, json: { error: "not mocked" } });
  });

  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText("定时任务验收会话");
  await expect(page.locator(".rail-item", { hasText: "自动化" })).toHaveCount(0);
  // Two distinct cards: the created-task card and the scheduled-delivery turn card.
  const creation = page.locator(".schedule-task-card");
  await expect(creation).toHaveCount(1);
  await expect(creation).toContainText("每天 8:30 检查最新文献并推送");
  await expect(creation).toContainText("打开");
  const trigger = page.locator(".schedule-trigger-card");
  await expect(trigger).toHaveCount(1);
  await expect(trigger).toContainText("自动化任务");
  await expect(trigger).toContainText(/\d{2}:\d{2}/u);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("body")).not.toContainText("not mocked");
  await page.screenshot({ path: "test-results/schedule-trigger.png", fullPage: true });

  // The delivery card expands its notice body in place (even after the task is gone).
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const triggerBody = page.locator(".schedule-trigger-body");
  await expect(triggerBody).toContainText("这条通知触发了本轮回复。");
  await expect(triggerBody).toContainText("监控后台命令 sleep 300 的执行状态");
  await page.screenshot({ path: "test-results/schedule-trigger-open.png", fullPage: true });
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  // The created-task card opens the right-side detail directly.
  await creation.locator(".schedule-task-card-open").click();
  const panel = page.locator(".automation-panel");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".automation-card")).toHaveCount(0);
  await expect(panel.locator(".automation-detail-title")).toHaveText("每天 8:30 检查最新文献并推送");
  await expect(panel.locator(".automation-save")).toBeDisabled();
  await page.screenshot({ path: "test-results/schedule-detail.png", fullPage: true });

  await panel.getByRole("tab", { name: "任务运行记录" }).click();
  await expect(panel.locator(".automation-history")).toContainText("已投递");
  await panel.getByRole("tab", { name: "规则" }).click();
  await panel.locator(".automation-field input").first().fill("改名后的任务");
  await panel.getByRole("button", { name: "保存修改" }).click();
  await expect(panel.locator(".automation-detail-title")).toHaveText("改名后的任务");

  await panel.getByRole("button", { name: "更多操作" }).click();
  await panel.getByRole("menuitem", { name: "暂停" }).click();
  await panel.getByRole("button", { name: "更多操作" }).click();
  await panel.getByRole("menuitem", { name: "恢复" }).click();
  expect(requests.some((entry) => entry.method === "PATCH" && entry.body?.action === "pause")).toBe(true);
  expect(requests.some((entry) => entry.method === "PATCH" && entry.body?.action === "resume")).toBe(true);

  await panel.getByRole("button", { name: "更多操作" }).click();
  const menuDelete = panel.getByRole("menuitem", { name: /删除/ });
  await menuDelete.click();
  await expect(menuDelete).toContainText("再按一次删除");
  await menuDelete.click();
  await expect(panel).toHaveCount(0);
  expect(requests.some((entry) => entry.method === "DELETE")).toBe(true);
  await expect(creation).toContainText("已删除", { timeout: 8_000 });
  await expect(creation.locator("button")).toHaveCount(0);
});

test("an empty landing session shows no scheduled task card", { tag: ["@ui-st", "@category:st", "@os:linux"] }, async ({ page }) => {
  const session = makeSession({ title: "空会话" });
  await installMockApi(page, { sessions: [session] });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/sessions/*/idea-tree/graph*", (route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }));
  await page.route("**/api/sessions/*/schedules**", (route) => route.fulfill({ json: { schedules: [{ id: "task-1", sessionId: session.id, title: "不应出现的任务", prompt: "x", timing: { kind: "cron", expression: "0 8 * * *", timezone: "UTC" }, target: "this_session", state: "active", createdAt: CREATED_AT, updatedAt: CREATED_AT }], total: 1 } }));
  await page.goto("/");
  await expect(page.locator(".landing")).toBeVisible();
  await expect(page.locator(".schedule-trigger-card")).toHaveCount(0);
  await expect(page.locator(".schedule-task-card")).toHaveCount(0);
});

test("a scheduled delivery refreshes into an open conversation without reload", { tag: ["@ui-st", "@category:st", "@os:linux"] }, async ({ page }) => {
  const session = makeSession({ title: "实时刷新会话", messages: [
    { content: "管理定时任务", createdAt: CREATED_AT, id: "m1", role: "user" },
    { content: "好的。", createdAt: CREATED_AT, id: "m2", role: "assistant" },
  ] });
  let messages = [...session.messages!];
  let runs: unknown[] = [];
  await installMockApi(page, { sessions: [session] });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/sessions/*/idea-tree/graph*", (route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }));
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await route.fulfill({ json: { ...session, messages } });
  });
  await page.route(`**/api/sessions/${session.id}/runs`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await route.fulfill({ json: runs });
  });
  await page.route("**/api/sessions/*/schedules**", (route) => route.fulfill({ json: { schedules: [{
    id: "task-live", sessionId: session.id, agentId: "main", projectId: session.projectId,
    title: "实时监控任务", prompt: "检查状态",
    timing: { kind: "every", expression: "60", intervalSeconds: 60 },
    target: "this_session", state: "active", createdAt: CREATED_AT, updatedAt: CREATED_AT,
    nextAt: new Date(Date.now() + 60_000).toISOString(),
  }], total: 1 } }));
  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText("实时刷新会话");
  await expect(page.locator(".schedule-trigger-card")).toHaveCount(0);
  // A scheduled delivery lands on the server while the conversation stays open.
  messages = [...messages,
    { content: "检查后台命令状态", createdAt: CREATED_AT, id: "m-schedule", role: "user" },
    { content: "已检查。", createdAt: CREATED_AT, id: "m4", role: "assistant" },
  ];
  runs = [{
    id: "run-live-1", sessionId: session.id, status: "completed", prompt: "检查后台命令状态",
    queueOrder: 1, createdAt: CREATED_AT, userMessageId: "m-schedule",
    scheduleDelivery: { scheduleId: "task-live", scheduleTitle: "实时监控任务", dueAt: CREATED_AT },
    settingsSnapshot: {},
  }];
  await expect(page.locator(".schedule-trigger-card")).toHaveCount(1, { timeout: 8_000 });
  await expect(page.locator(".schedule-trigger-card")).toContainText("自动化任务");
  // The creation card stays anchored to the original assistant turn, above the new delivery.
  const creationStays = await page.evaluate(() => {
    const card = document.querySelector(".schedule-task-card");
    const trigger = document.querySelector(".schedule-trigger-card");
    return Boolean(card && trigger && (card.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING));
  });
  expect(creationStays).toBe(true);
});

test("a task created in the panel is reachable from the conversation after the panel closes", { tag: ["@ui-st", "@category:st", "@os:linux"] }, async ({ page }) => {
  const session = makeSession({ title: "面板创建任务", messages: [
    { content: "管理定时任务", createdAt: CREATED_AT, id: "m1", role: "user" },
    { content: "好的。", createdAt: CREATED_AT, id: "m2", role: "assistant" },
  ] });
  let tasks: Task[] = [];
  let counter = 0;
  await installMockApi(page, { sessions: [session] });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/sessions/*/idea-tree/graph*", (route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }));
  await page.route("**/api/sessions/*/schedules**", async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;
    const body = method === "GET" ? undefined : request.postDataJSON() as Record<string, unknown>;
    if (method === "GET" && path.includes("/history")) return route.fulfill({ json: { deliveries: [] } });
    if (method === "GET" && path.endsWith("/schedules")) return route.fulfill({ json: { schedules: tasks, total: tasks.length } });
    if (method === "GET") {
      const found = tasks.find((entry) => entry.id === decodeURIComponent(path.split("/").at(-1)!));
      return route.fulfill({ status: found ? 200 : 404, json: found ?? { error: "missing" } });
    }
    if (method === "POST") {
      const created: Task = {
        id: `created-${++counter}`, sessionId: session.id, agentId: "main", projectId: session.projectId,
        title: String(body?.title), prompt: String(body?.prompt), target: "this_session",
        timing: { kind: "every", expression: "60", intervalSeconds: 60 }, state: "active",
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        nextAt: new Date(Date.now() + 60_000).toISOString(),
      };
      tasks = [...tasks, created];
      return route.fulfill({ status: 201, json: created });
    }
    if (method === "PATCH") {
      const id = decodeURIComponent(path.split("/").at(-1)!);
      const current = tasks.find((task) => task.id === id)!;
      const updated = body?.action === "pause" ? { ...current, state: "paused" } : body?.action === "resume" ? { ...current, state: "active" } : current;
      tasks = tasks.map((task) => task.id === id ? updated : task);
      return route.fulfill({ json: updated });
    }
    if (method === "DELETE") {
      const id = decodeURIComponent(path.split("/").at(-1)!);
      tasks = tasks.filter((task) => task.id !== id);
      return route.fulfill({ json: { deleted: true } });
    }
    return route.fulfill({ status: 404, json: { error: "not mocked" } });
  });

  await page.goto("/");
  tasks = [{ id: "seed-task", sessionId: session.id, agentId: "main", projectId: session.projectId, title: "已有任务", prompt: "已有", target: "this_session", timing: { kind: "every", expression: "60", intervalSeconds: 60 }, state: "active", createdAt: CREATED_AT, updatedAt: CREATED_AT, nextAt: new Date(Date.now() + 60_000).toISOString() }];
  await expect(page.locator(".schedule-task-card")).toHaveCount(1, { timeout: 6_000 });
  await page.locator(".schedule-task-card-open").first().click();
  const panel = page.locator(".automation-panel");
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "新建定时任务" }).click();
  await panel.locator('input[placeholder*="每 5 分钟"]').fill("面板创建任务");
  await panel.locator("textarea").fill("检查状态");
  await panel.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(page.locator(".automation-window-tab")).toHaveCount(2);
  for (let index = 0; index < 3; index += 1) {
    const close = page.locator(".automation-tab-close").first();
    if (await close.count()) await close.click();
  }
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".schedule-task-card")).toHaveCount(2, { timeout: 8_000 });
  const created = page.locator(".schedule-task-card").filter({ hasText: "面板创建任务" });
  await expect(created).toHaveCount(1);
  await created.locator(".schedule-task-card-open").click();
  await expect(page.locator(".automation-detail-title")).toHaveText("面板创建任务");
});

test("H1 switching sessions closes the task detail instead of editing the old session's task", { tag: ["@ui-st", "@category:st", "@os:linux"] }, async ({ page }) => {
  const messages = (prefix: string) => [
    { content: "管理定时任务", createdAt: CREATED_AT, id: `${prefix}-m1`, role: "user" },
    { content: "好的。", createdAt: CREATED_AT, id: `${prefix}-m2`, role: "assistant" },
  ];
  const sessionA = makeSession({ id: "session-a", messages: messages("a"), title: "会话A" });
  const sessionB = makeSession({ id: "session-b", messages: messages("b"), title: "会话B" });
  const makeTask = (id: string, sessionId: string, title: string): Task => ({
    id, sessionId, agentId: "main", projectId: sessionA.projectId,
    title, prompt: `${title}的内容`,
    timing: { kind: "every", expression: "60", intervalSeconds: 60 },
    target: "this_session", state: "active", createdAt: CREATED_AT, updatedAt: CREATED_AT,
    nextAt: new Date(Date.now() + 60_000).toISOString(),
  });
  let tasks: Task[] = [
    makeTask("task-a", sessionA.id, "会话A的任务"),
    makeTask("task-b", sessionB.id, "会话B的任务"),
  ];
  const requests: Array<{ method: string; path: string; sessionId: string; body?: Record<string, unknown> }> = [];
  await installMockApi(page, { sessions: [sessionA, sessionB] });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/sessions/*/idea-tree/graph*", (route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }));
  await page.route("**/api/sessions/*/schedules**", async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;
    const segments = path.split("/");
    const sessionId = decodeURIComponent(segments[3]!);
    const id = segments[5] ? decodeURIComponent(segments[5]) : undefined;
    const body = method === "GET" ? undefined : request.postDataJSON() as Record<string, unknown>;
    requests.push({ method, path, sessionId, ...(body ? { body } : {}) });
    if (method === "GET" && segments[6] === "history") return route.fulfill({ json: { deliveries: [] } });
    if (method === "GET" && id === undefined) {
      const own = tasks.filter((task) => task.sessionId === sessionId);
      return route.fulfill({ json: { schedules: own, total: own.length } });
    }
    if (method === "GET") {
      const found = tasks.find((task) => task.id === id && task.sessionId === sessionId);
      return route.fulfill({ status: found ? 200 : 404, json: found ?? { error: "missing" } });
    }
    if (method === "PATCH") {
      const current = tasks.find((task) => task.id === id && task.sessionId === sessionId);
      if (!current) return route.fulfill({ status: 404, json: { error: "missing" } });
      if (typeof body?.expectedUpdatedAt === "string" && body.expectedUpdatedAt !== current.updatedAt) {
        return route.fulfill({ status: 409, json: { code: "SCHEDULE_CONFLICT", error: "conflict" } });
      }
      const updated: Task = {
        ...current,
        title: String(body?.title ?? current.title),
        updatedAt: new Date(Date.now() + 1_000).toISOString(),
      };
      tasks = tasks.map((task) => task.id === id ? updated : task);
      return route.fulfill({ json: updated });
    }
    if (method === "DELETE") {
      tasks = tasks.filter((task) => !(task.id === id && task.sessionId === sessionId));
      return route.fulfill({ json: { deleted: true } });
    }
    return route.fulfill({ status: 404, json: { error: "not mocked" } });
  });

  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText("会话A");
  const cardA = page.locator(".schedule-task-card").filter({ hasText: "会话A的任务" });
  await expect(cardA).toHaveCount(1);
  await cardA.locator(".schedule-task-card-open").click();
  const panel = page.locator(".automation-panel");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".automation-detail-title")).toHaveText("会话A的任务");
  await panel.locator(".automation-field input").first().fill("会话A未保存修改");

  // Switch to session B: the old session's task must not be shown or saved here.
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  await page.locator(".side-session").filter({ hasText: "会话B" }).click();
  await expect(page.locator(".task-head-title")).toHaveText("会话B");
  await expect(page.locator(".automation-panel")).toHaveCount(0);
  await expect(page.locator(".automation-detail-title")).toHaveCount(0);
  await expect(page.locator('input[placeholder*="每 5 分钟"]')).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("会话A未保存修改");

  // Session B's own card opens session B's task and saves against session B.
  const cardB = page.locator(".schedule-task-card").filter({ hasText: "会话B的任务" });
  await expect(cardB).toHaveCount(1, { timeout: 8_000 });
  await cardB.locator(".schedule-task-card-open").click();
  await expect(panel.locator(".automation-detail-title")).toHaveText("会话B的任务");
  await panel.locator(".automation-field input").first().fill("会话B修改");
  await panel.getByRole("button", { name: "保存修改" }).click();
  await expect(panel.locator(".automation-detail-title")).toHaveText("会话B修改");
  const patches = requests.filter((entry) => entry.method === "PATCH");
  expect(patches).toHaveLength(1);
  expect(patches[0]!.sessionId).toBe("session-b");
  expect(patches[0]!.path).toBe("/api/sessions/session-b/schedules/task-b");
  expect(patches[0]!.body?.expectedUpdatedAt).toBe(CREATED_AT);
  expect(requests.some((entry) => entry.method === "PATCH" && entry.sessionId === "session-a")).toBe(false);

  // Returning to session A does not resurrect the task detail that was open before.
  if (await showSidebar.isVisible()) await showSidebar.click();
  await page.locator(".side-session").filter({ hasText: "会话A" }).click();
  await expect(page.locator(".task-head-title")).toHaveText("会话A");
  await expect(page.locator(".automation-panel")).toHaveCount(0);
});

// ── M14 E2E：自动化任务创建、规则编辑与生命周期（正/态/边维度） ────────────────
const M14_TAGS = ["@ui-st", "@category:st", "@os:linux"] as const;

test("E2E-M14-01: 新建固定间隔任务后列表、会话卡与页面刷新回读一致", { tag: [...M14_TAGS] }, async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = m14Suffix();
  const title = `M14-01-${suffix}`;
  const prompt = `检查 M14-01 状态 ${suffix}`;
  let mock: ScheduleMock | undefined;
  try {
    mock = await installScheduleMock(page, {
      tasks: [{ id: "m14-entry", title: `入口任务-${suffix}` }],
    });
    await page.goto("/");
    await expect(page.locator(".rail-item", { hasText: "自动化" })).toHaveCount(0);
    const panel = await openSchedulePanel(page, `入口任务-${suffix}`);
    await panel.getByRole("button", { name: "新建定时任务" }).click();
    await fillNewTask(panel, { title, prompt, target: "this_session", repeat: "everyMinutes", interval: "1", timezone: "UTC" });
    await expect(panel.getByRole("button", { name: "创建任务", exact: true })).toBeEnabled();
    expect(mock.requests.filter((entry) => entry.method === "POST")).toHaveLength(0);

    await panel.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "POST").length).toBe(1);
    const post = mock.requests.find((entry) => entry.method === "POST")!;
    expect(post.pathname).toBe(`/api/sessions/${mock.session.id}/schedules`);
    expect(post.body).toEqual({ title, prompt, timing: { kind: "every", seconds: 60 }, target: "this_session" });
    await expect(panel.locator(".automation-detail-title")).toHaveText(title);
    expect(mock.tasks()).toHaveLength(2);

    await panel.getByRole("button", { name: "返回列表" }).click();
    const listCard = panel.locator(".automation-card").filter({ hasText: title });
    await expect(listCard).toHaveCount(1);
    await expect(listCard.locator(".automation-state")).toHaveText("启用中");
    await expect(listCard).toContainText("每 1 分钟");
    await expect(listCard).toContainText(/下次执行：/);

    // Leave the list through the task editor so the panel closes from its last tab.
    await listCard.getByRole("button", { name: "编辑", exact: true }).click();
    await closePanelTabs(page);
    const creation = page.locator(".schedule-task-card").filter({ hasText: title });
    await expect(creation).toHaveCount(1, { timeout: 8_000 });
    await expect(creation).toContainText("每 1 分钟");
    await expect(creation.locator(".schedule-task-card-open")).toHaveAttribute("aria-label", `打开「${title}」`);

    await page.reload({ waitUntil: "load" });
    await expect(page.locator(".task-head-title")).toBeVisible({ timeout: 60_000 });
    const reloadedCard = page.locator(".schedule-task-card").filter({ hasText: title });
    await expect(reloadedCard).toHaveCount(1, { timeout: 8_000 });
    await reloadedCard.locator(".schedule-task-card-open").click();
    const reopened = page.locator(".automation-panel");
    await expect(reopened.locator(".automation-detail-title")).toHaveText(title);
    await expect(titleInput(reopened)).toHaveValue(title);
    await expect(promptInput(reopened)).toHaveValue(prompt);
    await expect(reopened.getByLabel("重复", { exact: true })).toHaveValue("everyMinutes");
    await expect(reopened.locator("#automation-repeat-interval")).toHaveValue("1");
    expect(mock.tasks()).toHaveLength(2);
    expect(mock.tasks().filter((task) => task.title === title)).toHaveLength(1);
    expect(mock.requests.filter((entry) => entry.method === "POST")).toHaveLength(1);
    expect(mock.routeHits()).toBeGreaterThanOrEqual(1);
    await expect(page.locator("body")).not.toContainText("not mocked");
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test.describe("M14 固定时区下拉（当前时区不属于内置时区时共 7 项）", () => {
  test.use({ timezoneId: "Asia/Dubai" });

  test("E2E-M14-02: 五类重复规则与时区通过 UI 创建并回显", { tag: [...M14_TAGS] }, async ({ page }) => {
    test.setTimeout(90_000);
    const suffix = m14Suffix();
    const entryTitle = `入口任务-${suffix}`;
    let mock: ScheduleMock | undefined;
    try {
      mock = await installScheduleMock(page, { tasks: [{ id: "m14-entry", title: entryTitle }] });
      await page.goto("/");
      const panel = await openSchedulePanel(page, entryTitle);
      const variants: Array<{
        title: string;
        prompt: string;
        fill: Parameters<typeof fillNewTask>[1];
        expectedTiming: Record<string, unknown>;
        summary: string;
        reopen: { repeat: string; interval?: string; time?: string; weekday?: string; cron?: string; timezone?: string };
      }> = [
        {
          title: `每2小时-${suffix}`,
          prompt: `每2小时内容-${suffix}`,
          fill: { title: `每2小时-${suffix}`, prompt: `每2小时内容-${suffix}`, repeat: "everyHours", interval: "2", timezone: "UTC" },
          expectedTiming: { kind: "every", seconds: 7200 },
          summary: "每 2 小时",
          reopen: { repeat: "everyHours", interval: "2" },
        },
        {
          title: `每3天-${suffix}`,
          prompt: `每3天内容-${suffix}`,
          fill: { title: `每3天-${suffix}`, prompt: `每3天内容-${suffix}`, repeat: "everyDays", interval: "3", timezone: "Asia/Shanghai" },
          expectedTiming: { kind: "every", seconds: 259200 },
          summary: "每 3 天",
          reopen: { repeat: "everyDays", interval: "3" },
        },
        {
          title: `每天0830-${suffix}`,
          prompt: `每天内容-${suffix}`,
          fill: { title: `每天0830-${suffix}`, prompt: `每天内容-${suffix}`, repeat: "daily", time: "08:30", timezone: "Asia/Shanghai" },
          expectedTiming: { kind: "cron", expression: "30 8 * * *", timezone: "Asia/Shanghai" },
          summary: "Cron 30 8 * * * (Asia/Shanghai)",
          reopen: { repeat: "daily", time: "08:30", timezone: "Asia/Shanghai" },
        },
        {
          title: `每周一0830-${suffix}`,
          prompt: `每周内容-${suffix}`,
          fill: { title: `每周一0830-${suffix}`, prompt: `每周内容-${suffix}`, repeat: "weekly", weekday: "1", time: "08:30", timezone: "Europe/London" },
          expectedTiming: { kind: "cron", expression: "30 8 * * 1", timezone: "Europe/London" },
          summary: "Cron 30 8 * * 1 (Europe/London)",
          reopen: { repeat: "weekly", weekday: "1", time: "08:30", timezone: "Europe/London" },
        },
        {
          title: `Cron表达式-${suffix}`,
          prompt: `Cron内容-${suffix}`,
          fill: { title: `Cron表达式-${suffix}`, prompt: `Cron内容-${suffix}`, repeat: "cron", cron: "*/5 * * * *", timezone: "America/New_York" },
          expectedTiming: { kind: "cron", expression: "*/5 * * * *", timezone: "America/New_York" },
          summary: "Cron */5 * * * * (America/New_York)",
          reopen: { repeat: "cron", cron: "*/5 * * * *", timezone: "America/New_York" },
        },
      ];

      for (const [index, variant] of variants.entries()) {
        await panel.getByRole("button", { name: "新建定时任务" }).click();
        const timezone = panel.getByLabel("时区", { exact: true });
        const optionValues = await timezone.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
        expect(optionValues).toEqual(["Asia/Dubai", "Asia/Shanghai", "Etc/GMT-8", "UTC", "Asia/Tokyo", "Europe/London", "America/New_York"]);
        await fillNewTask(panel, variant.fill);
        await panel.getByRole("button", { name: "创建任务", exact: true }).click();
        await expect.poll(() => mock!.requests.filter((entry) => entry.method === "POST").length).toBe(index + 1);
        const post = mock.requests.filter((entry) => entry.method === "POST").at(-1)!;
        expect(post.body).toEqual({ title: variant.title, prompt: variant.prompt, timing: variant.expectedTiming, target: "this_session" });
        const created = mock.tasks().find((task) => task.title === variant.title)!;
        expect(created.nextAt).toBeTruthy();
        expect(Date.parse(created.nextAt!)).toBeGreaterThan(Date.now());

        await panel.getByRole("button", { name: "返回列表" }).click();
        const card = panel.locator(".automation-card").filter({ hasText: variant.title });
        await expect(card).toHaveCount(1);
        await expect(card).toContainText(variant.summary);
        await expect(card.locator(".automation-state")).toHaveText("启用中");
        await expect(card).toContainText(/下次执行：/);
      }

      for (const variant of variants) {
        const card = panel.locator(".automation-card").filter({ hasText: variant.title });
        await card.getByRole("button", { name: "编辑", exact: true }).click();
        await expect(panel.locator(".automation-detail-title")).toHaveText(variant.title);
        await expect(panel.locator(".automation-detail-subtitle")).toContainText("下次运行");
        await expect(panel.getByLabel("重复", { exact: true })).toHaveValue(variant.reopen.repeat);
        if (variant.reopen.interval !== undefined) {
          await expect(panel.locator("#automation-repeat-interval")).toHaveValue(variant.reopen.interval);
        }
        if (variant.reopen.time !== undefined) {
          await expect(panel.getByLabel("时间", { exact: true })).toHaveValue(variant.reopen.time);
        }
        if (variant.reopen.weekday !== undefined) {
          await expect(panel.getByLabel("星期", { exact: true })).toHaveValue(variant.reopen.weekday);
        }
        if (variant.reopen.cron !== undefined) {
          await expect(panel.locator('input[placeholder*="*/5"]')).toHaveValue(variant.reopen.cron);
        }
        if (variant.reopen.timezone !== undefined) {
          await expect(panel.getByLabel("时区", { exact: true })).toHaveValue(variant.reopen.timezone);
        }
        await panel.getByRole("button", { name: "返回列表" }).click();
      }

      expect(mock.requests.filter((entry) => entry.method === "POST")).toHaveLength(5);
      expect(mock.tasks()).toHaveLength(6);
      expect(new Set(mock.tasks().map((task) => task.id)).size).toBe(6);
      expect(mock.tasks().filter((task) => task.createdAt !== CREATED_AT)).toHaveLength(5);
      expect(mock.routeHits()).toBeGreaterThanOrEqual(1);
      await expect(page.locator("body")).not.toContainText("not mocked");
    } finally {
      await mock?.dispose();
    }
  });

  test("E2E-M14-09: 新建表单校验拦截非法输入且不发送写请求", { tag: [...M14_TAGS] }, async ({ page }) => {
    test.setTimeout(90_000);
    const suffix = m14Suffix();
    const entryTitle = `入口任务-${suffix}`;
    const title = `合法任务-${suffix}`;
    const prompt = `合法内容-${suffix}`;
    let mock: ScheduleMock | undefined;
    try {
      mock = await installScheduleMock(page, { tasks: [{ id: "m14-entry", title: entryTitle }] });
      await page.goto("/");
      const panel = await openSchedulePanel(page, entryTitle);
      // Remove the seed card from the list so the new task starts from an empty task list.
      await panel.getByRole("button", { name: "返回列表" }).click();
      const seedCard = panel.locator(".automation-card").filter({ hasText: entryTitle });
      await seedCard.getByRole("button", { name: "删除", exact: true }).click();
      await seedCard.getByRole("button", { name: `再按一次删除「${entryTitle}」` }).click();
      await expect(panel.locator(".automation-card")).toHaveCount(0);
      await expect(panel.locator(".automation-hint")).toContainText("创建后");
      await panel.getByRole("button", { name: "新建定时任务" }).click();
      await expect(panel.locator(".automation-window-tab")).toHaveCount(1);
      await expect(panel.locator(".automation-window-tab")).toContainText("新建定时任务");

      const create = panel.getByRole("button", { name: "创建任务", exact: true });
      const error = panel.locator(".automation-error[role=alert]");
      const posts = () => mock!.requests.filter((entry) => entry.method === "POST").length;
      const patches = () => mock!.requests.filter((entry) => entry.method === "PATCH").length;

      // ① empty title
      await promptInput(panel).fill(prompt);
      await create.click();
      await expect(error).toContainText("请填写任务名称");
      expect(posts()).toBe(0);
      // ② whitespace-only title
      await titleInput(panel).fill("   ");
      await create.click();
      await expect(error).toContainText("请填写任务名称");
      expect(posts()).toBe(0);
      // ③ empty prompt / whitespace-only prompt
      await titleInput(panel).fill(title);
      await promptInput(panel).fill("");
      await create.click();
      await expect(error).toContainText("请填写任务内容");
      await promptInput(panel).fill("   ");
      await create.click();
      await expect(error).toContainText("请填写任务内容");
      expect(posts()).toBe(0);
      // ④ interval 0, -1 and non-numeric
      await promptInput(panel).fill(prompt);
      await panel.getByLabel("重复", { exact: true }).selectOption("everyMinutes");
      const interval = panel.locator("#automation-repeat-interval");
      for (const invalid of ["0", "-1", "abc", ""]) {
        await setNumberInput(interval, invalid);
        await create.click();
        await expect(error).toContainText("请填写大于 0 的间隔");
        await expect(titleInput(panel)).toHaveValue(title);
        await expect(promptInput(panel)).toHaveValue(prompt);
        expect(posts()).toBe(0);
        expect(patches()).toBe(0);
      }
      // ⑤ empty cron expression
      await setNumberInput(interval, "1");
      await panel.getByLabel("重复", { exact: true }).selectOption("cron");
      await panel.locator('input[placeholder*="*/5"]').fill("");
      await create.click();
      await expect(error).toContainText("请填写 Cron 表达式");
      expect(posts()).toBe(0);
      // ⑥ invalid times for daily and weekly
      await panel.getByLabel("重复", { exact: true }).selectOption("daily");
      const time = panel.getByLabel("时间", { exact: true });
      for (const invalid of ["24:00", "12:60", "abc"]) {
        await time.fill(invalid);
        await create.click();
        await expect(error).toContainText("请填写有效时间（HH:MM）");
        expect(posts()).toBe(0);
      }
      await panel.getByLabel("重复", { exact: true }).selectOption("weekly");
      await time.fill("24:00");
      await create.click();
      await expect(error).toContainText("请填写有效时间（HH:MM）");
      expect(posts()).toBe(0);
      // ⑦ timezone options carry no empty value
      const timezoneOptions = await panel.getByLabel("时区", { exact: true }).locator("option")
        .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
      expect(timezoneOptions).toHaveLength(7);
      expect(timezoneOptions.every((value) => value.trim() !== "")).toBe(true);

      // Fixing the form saves exactly one task.
      await panel.getByLabel("重复", { exact: true }).selectOption("everyMinutes");
      await setNumberInput(interval, "1");
      await create.click();
      await expect.poll(() => mock!.requests.filter((entry) => entry.method === "POST").length).toBe(1);
      await expect(panel.locator(".automation-detail-title")).toHaveText(title);
      expect(mock.tasks()).toHaveLength(1);
      expect(mock.tasks()[0]!.title).toBe(title);
      expect(mock.tasks().some((task) => task.id === "m14-entry")).toBe(false);
      expect(mock.requests.filter((entry) => entry.method === "PATCH")).toHaveLength(0);
    } finally {
      await mock?.dispose();
    }
  });
});

test("E2E-M14-03: 三种执行位置创建与编辑保存只提交变化的字段", { tag: [...M14_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = m14Suffix();
  const sessionTitle = `会话A-${suffix}`;
  const entryTitle = `入口任务-${suffix}`;
  const session = m14ScheduleSession({ title: sessionTitle });
  let mock: ScheduleMock | undefined;
  try {
    mock = await installScheduleMock(page, { session, tasks: [{ id: "m14-entry", title: entryTitle }] });
    await page.goto("/");
    await expect(page.locator(".task-head-title")).toHaveText(sessionTitle);
    const panel = await openSchedulePanel(page, entryTitle);

    const title1 = `本会话任务-${suffix}`;
    await panel.getByRole("button", { name: "新建定时任务" }).click();
    await fillNewTask(panel, { title: title1, prompt: `提示-${suffix}`, target: "this_session", repeat: "everyMinutes", interval: "1" });
    await panel.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "POST").length).toBe(1);
    expect(mock.requests.filter((entry) => entry.method === "POST")[0]!.body).toMatchObject({ target: "this_session" });
    await expect(panel.locator(".automation-detail-title")).toHaveText(title1);
    const linkedRow = panel.locator(".automation-linked-row");
    await expect(linkedRow).toContainText("关联会话");
    await expect(linkedRow).toContainText(sessionTitle);
    await linkedRow.getByRole("button", { name: sessionTitle }).click();
    await expect(panel).toBeVisible();
    await expect(panel.locator(".automation-detail-title")).toHaveText(title1);

    const first = mock.tasks().find((task) => task.title === title1)!;
    const renamed1 = `本会话任务改名-${suffix}`;
    await titleInput(panel).fill(renamed1);
    await panel.getByRole("button", { name: "保存修改" }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(1);
    const renamePatch = mock.requests.filter((entry) => entry.method === "PATCH")[0]!;
    expect(renamePatch.body).toEqual({
      title: renamed1,
      prompt: `提示-${suffix}`,
      action: "update",
      expectedUpdatedAt: first.updatedAt,
    });
    expect(renamePatch.body).not.toHaveProperty("timing");
    expect(renamePatch.body).not.toHaveProperty("target");
    const afterRename = mock.tasks().find((task) => task.id === first.id)!;
    expect(Date.parse(afterRename.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
    expect(afterRename.timing).toEqual(first.timing);

    await panel.getByLabel("执行位置").selectOption("new");
    await panel.getByRole("button", { name: "保存修改" }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(2);
    const targetPatch = mock.requests.filter((entry) => entry.method === "PATCH")[1]!;
    expect(targetPatch.body).toEqual({
      title: renamed1,
      prompt: `提示-${suffix}`,
      target: "new",
      action: "update",
      expectedUpdatedAt: afterRename.updatedAt,
    });
    expect(targetPatch.body).not.toHaveProperty("timing");
    const afterTarget = mock.tasks().find((task) => task.id === first.id)!;
    expect(afterTarget.target).toBe("new");
    expect(Date.parse(afterTarget.updatedAt)).toBeGreaterThan(Date.parse(afterRename.updatedAt));
    await expect(panel.getByLabel("执行位置")).toHaveValue("new");
    await expect(panel.locator(".automation-linked-row")).toHaveCount(0);

    const title2 = `首次新建会话任务-${suffix}`;
    await panel.getByRole("button", { name: "新建定时任务" }).click();
    await fillNewTask(panel, { title: title2, prompt: `提示2-${suffix}`, target: "new_once" });
    await panel.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "POST").length).toBe(2);
    expect(mock.requests.filter((entry) => entry.method === "POST")[1]!.body).toMatchObject({ target: "new_once" });
    const created2 = mock.tasks().find((task) => task.title === title2)!;
    expect(created2.targetSessionId).toBeTruthy();
    await expect(panel.locator(".automation-detail-title")).toHaveText(title2);
    await expect(panel.locator(".automation-error")).toHaveCount(0);
    await expect(panel.locator(".automation-unavailable")).toHaveCount(0);
    await expect(panel.getByLabel("执行位置")).toHaveValue("new_once");

    const title3 = `每次新建会话任务-${suffix}`;
    await panel.getByRole("button", { name: "新建定时任务" }).click();
    await fillNewTask(panel, { title: title3, prompt: `提示3-${suffix}`, target: "new" });
    await panel.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "POST").length).toBe(3);
    expect(mock.requests.filter((entry) => entry.method === "POST")[2]!.body).toMatchObject({ target: "new" });
    await expect(panel.locator(".automation-detail-title")).toHaveText(title3);

    expect(mock.requests.filter((entry) => entry.method === "POST")).toHaveLength(3);
    expect(mock.requests.filter((entry) => entry.method === "PATCH")).toHaveLength(2);
    expect(mock.requests.filter((entry) => entry.method === "DELETE")).toHaveLength(0);
    expect(mock.tasks()).toHaveLength(4);
    expect(new Set(mock.tasks().map((task) => task.id)).size).toBe(4);
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-06: 编辑放弃、暂停恢复、二次删除取消与同名重建", { tag: [...M14_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = m14Suffix();
  const originalTitle = `生命周期任务-${suffix}`;
  let mock: ScheduleMock | undefined;
  try {
    mock = await installScheduleMock(page, {
      tasks: [{ id: "task-life", title: originalTitle, prompt: "原始内容" }],
    });
    await page.goto("/");
    let panel = await openSchedulePanel(page, originalTitle);

    // Discard keeps the stored record untouched and closes the last tab.
    await titleInput(panel).fill("未保存标题");
    await promptInput(panel).fill("未保存内容");
    await panel.getByRole("button", { name: "放弃" }).click();
    await expect(page.locator(".automation-panel")).toHaveCount(0);
    panel = await openSchedulePanel(page, originalTitle);
    await expect(titleInput(panel)).toHaveValue(originalTitle);
    await expect(promptInput(panel)).toHaveValue("原始内容");
    expect(mock.requests.filter((entry) => entry.method === "PATCH")).toHaveLength(0);

    const savedTitle = `已保存标题-${suffix}`;
    await titleInput(panel).fill(savedTitle);
    await promptInput(panel).fill("已保存内容");
    await panel.getByRole("button", { name: "保存修改" }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(1);
    const savePatch = mock.requests.filter((entry) => entry.method === "PATCH")[0]!;
    expect(savePatch.body).toEqual({
      title: savedTitle,
      prompt: "已保存内容",
      action: "update",
      expectedUpdatedAt: CREATED_AT,
    });
    await expect(panel.locator(".automation-detail-title")).toHaveText(savedTitle);
    const afterSave = mock.tasks().find((task) => task.id === "task-life")!;

    await panel.getByRole("button", { name: "更多操作" }).click();
    await panel.getByRole("menuitem", { name: "暂停", exact: true }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(2);
    const pausePatch = mock.requests.filter((entry) => entry.method === "PATCH")[1]!;
    expect(pausePatch.body).toEqual({ action: "pause", expectedUpdatedAt: afterSave.updatedAt });
    await expect(panel.locator(".automation-detail-subtitle")).toContainText("没有下次执行");
    const afterPause = mock.tasks().find((task) => task.id === "task-life")!;
    expect(afterPause.state).toBe("paused");
    expect(afterPause.nextAt).toBeUndefined();

    await panel.getByRole("button", { name: "返回列表" }).click();
    const card = () => panel.locator(".automation-card").filter({ hasText: savedTitle });
    await expect(card().locator(".automation-state")).toHaveText("已暂停");
    await expect(card()).toContainText("没有下次执行");
    await card().getByRole("button", { name: "恢复", exact: true }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(3);
    const resumePatch = mock.requests.filter((entry) => entry.method === "PATCH")[2]!;
    expect(resumePatch.body).toEqual({ action: "resume", expectedUpdatedAt: afterPause.updatedAt });
    await expect(card().locator(".automation-state")).toHaveText("启用中");
    await expect(card()).toContainText(/下次执行：/);
    const afterResume = mock.tasks().find((task) => task.id === "task-life")!;
    expect(afterResume.state).toBe("active");
    expect(Date.parse(afterResume.nextAt!)).toBeGreaterThan(Date.now());

    // First delete press arms; waiting past three seconds cancels it without a request.
    await card().getByRole("button", { name: "删除", exact: true }).click();
    await expect(card().getByRole("button", { name: `再按一次删除「${savedTitle}」` })).toBeVisible();
    await expect(card().getByRole("button", { name: "删除", exact: true })).toBeVisible({ timeout: 5_000 });
    expect(mock.requests.filter((entry) => entry.method === "DELETE")).toHaveLength(0);
    expect(mock.tasks()).toHaveLength(1);

    await card().getByRole("button", { name: "删除", exact: true }).click();
    await card().getByRole("button", { name: `再按一次删除「${savedTitle}」` }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "DELETE").length).toBe(1);
    const deleteRequest = mock.requests.filter((entry) => entry.method === "DELETE")[0]!;
    expect(deleteRequest.id).toBe("task-life");
    expect(new URLSearchParams(deleteRequest.query).get("expectedUpdatedAt")).toBe(afterResume.updatedAt);
    expect(mock.tasks()).toHaveLength(0);
    expect(mock.deliveries("task-life")).toHaveLength(0);
    await expect(card()).toHaveCount(0);
    await expect(panel.locator(".automation-hint")).toContainText("创建后");

    const deletedCard = page.locator(".schedule-task-card").filter({ hasText: savedTitle });
    await expect(deletedCard).toHaveCount(1, { timeout: 8_000 });
    await expect(deletedCard.locator(".schedule-task-card-open.is-deleted")).toContainText("已删除");
    await expect(deletedCard.locator("button")).toHaveCount(0);

    // Rebuild with the same title produces a new id, not the old record.
    await panel.getByRole("button", { name: "新建定时任务" }).click();
    await fillNewTask(panel, { title: savedTitle, prompt: "重建内容", repeat: "everyMinutes", interval: "1" });
    await panel.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "POST").length).toBe(1);
    const rebuilt = mock.tasks();
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt[0]!.id).not.toBe("task-life");
    expect(rebuilt[0]!.title).toBe(savedTitle);
    await expect(panel.locator(".automation-detail-title")).toHaveText(savedTitle);
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-07: 编辑模式不自动刷新，外部删除关闭过期标签", { tag: [...M14_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = m14Suffix();
  const titleA = `任务A-${suffix}`;
  const titleB = `任务B-${suffix}`;
  let mock: ScheduleMock | undefined;
  try {
    mock = await installScheduleMock(page, {
      tasks: [
        { id: "task-a", title: titleA, createdAt: "2026-10-01T08:00:00.000Z" },
        { id: "task-b", title: titleB, createdAt: "2026-10-01T08:01:00.000Z" },
      ],
    });
    await page.goto("/");
    let panel = await openSchedulePanel(page, titleA);
    await panel.getByRole("button", { name: "返回列表" }).click();
    await panel.locator(".automation-card").filter({ hasText: titleA }).getByRole("button", { name: "编辑", exact: true }).click();
    await panel.getByRole("button", { name: "返回列表" }).click();
    await panel.locator(".automation-card").filter({ hasText: titleB }).getByRole("button", { name: "编辑", exact: true }).click();
    await expect(panel.locator(".automation-window-tab")).toHaveCount(2);
    await expect(titleInput(panel)).toHaveValue(titleB);

    await titleInput(panel).fill(`B 未保存修改-${suffix}`);
    mock.updateTask("task-b", { title: `B 外部修改-${suffix}` });
    const listGets = () => mock!.requests.filter((entry) => entry.method === "GET" && entry.id === undefined && !entry.history).length;
    const beforeWait = listGets();
    await page.waitForTimeout(2_400);
    expect(listGets()).toBe(beforeWait);
    await expect(titleInput(panel)).toHaveValue(`B 未保存修改-${suffix}`);

    await panel.getByRole("button", { name: "刷新" }).click();
    await expect.poll(listGets).toBeGreaterThan(beforeWait);
    await expect(titleInput(panel)).toHaveValue(`B 未保存修改-${suffix}`);
    await panel.getByRole("button", { name: "刷新" }).click();
    await expect(panel.locator(".automation-window-tab")).toHaveCount(2);
    await panel.getByRole("button", { name: "返回列表" }).click();
    const cardB = panel.locator(".automation-card").filter({ hasText: `B 外部修改-${suffix}` });
    await expect(cardB).toHaveCount(1);
    await cardB.getByRole("button", { name: "编辑", exact: true }).click();
    await expect(titleInput(panel)).toHaveValue(`B 外部修改-${suffix}`);
    await expect(panel.locator(".automation-window-tab")).toHaveCount(2);

    // A is deleted externally; refresh closes its background tab and keeps B.
    mock.removeTask("task-a");
    await panel.getByRole("button", { name: "刷新" }).click();
    await expect(panel.locator(".automation-window-tab")).toHaveCount(1);
    await expect(panel.locator(".automation-window-tab")).toContainText(`B 外部修改-${suffix}`);
    await expect(panel.locator(".automation-window-tab")).not.toContainText(titleA);
    await expect(titleInput(panel)).toHaveValue(`B 外部修改-${suffix}`);
    await expect(panel.locator(".automation-detail-title")).toHaveText(`B 外部修改-${suffix}`);

    // Deleting the last open task externally closes the panel instead of editing stale data.
    mock.removeTask("task-b");
    await panel.getByRole("button", { name: "刷新" }).click();
    await expect(page.locator(".automation-panel")).toHaveCount(0);
    expect(mock.tasks()).toHaveLength(0);
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-08: 编辑 after/rrule 任务保留原 timing，并识别每天/每周规则", { tag: [...M14_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = m14Suffix();
  const afterTitle = `一次性任务-${suffix}`;
  const rruleTitle = `重复规则-${suffix}`;
  const dailyTitle = `每天任务-${suffix}`;
  const weeklyTitle = `每周任务-${suffix}`;
  const afterTiming = { kind: "after" as const, expression: "300" };
  const rruleExpression = "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY;COUNT=1";
  const rruleTiming = { kind: "rrule" as const, expression: rruleExpression };
  let mock: ScheduleMock | undefined;
  try {
    mock = await installScheduleMock(page, {
      tasks: [
        { id: "task-after", title: afterTitle, timing: afterTiming },
        { id: "task-rrule", title: rruleTitle, timing: rruleTiming },
        { id: "task-daily", title: dailyTitle, timing: { kind: "cron", expression: "30 8 * * *", timezone: "Asia/Shanghai" } },
        { id: "task-weekly", title: weeklyTitle, timing: { kind: "cron", expression: "30 8 * * 1", timezone: "UTC" } },
      ],
    });
    await page.goto("/");
    let panel = await openSchedulePanel(page, afterTitle);
    await expect(panel.getByLabel("重复", { exact: true })).toHaveValue("everyMinutes");
    await titleInput(panel).fill(`一次性已改名-${suffix}`);
    await panel.getByRole("button", { name: "保存修改" }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(1);
    const afterPatch = mock.requests.filter((entry) => entry.method === "PATCH")[0]!;
    expect(afterPatch.body).toMatchObject({ title: `一次性已改名-${suffix}`, action: "update" });
    expect(afterPatch.body).not.toHaveProperty("timing");
    expect(afterPatch.body).not.toHaveProperty("target");
    expect(mock.tasks().find((task) => task.id === "task-after")!.timing).toEqual(afterTiming);

    await panel.getByRole("button", { name: "返回列表" }).click();
    const afterCard = panel.locator(".automation-card").filter({ hasText: `一次性已改名-${suffix}` });
    await expect(afterCard).toContainText("后执行一次");

    await panel.locator(".automation-card").filter({ hasText: rruleTitle }).getByRole("button", { name: "编辑", exact: true }).click();
    await titleInput(panel).fill(`重复规则已改名-${suffix}`);
    await panel.getByRole("button", { name: "保存修改" }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(2);
    const rrulePatch = mock.requests.filter((entry) => entry.method === "PATCH")[1]!;
    expect(rrulePatch.body).toMatchObject({ title: `重复规则已改名-${suffix}`, action: "update" });
    expect(rrulePatch.body).not.toHaveProperty("timing");
    expect(mock.tasks().find((task) => task.id === "task-rrule")!.timing).toEqual(rruleTiming);
    await panel.getByRole("button", { name: "返回列表" }).click();
    const rruleCard = panel.locator(".automation-card").filter({ hasText: `重复规则已改名-${suffix}` });
    await expect(rruleCard).toContainText("RRULE ");
    await expect(rruleCard).toContainText("COUNT=1");

    await afterCard.getByRole("button", { name: "编辑", exact: true }).click();
    await panel.getByLabel("时区", { exact: true }).selectOption("Asia/Tokyo");
    await panel.getByRole("button", { name: "保存修改" }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(3);
    const timezonePatch = mock.requests.filter((entry) => entry.method === "PATCH")[2]!;
    expect(timezonePatch.body).not.toHaveProperty("timing");
    expect(mock.tasks().find((task) => task.id === "task-after")!.timing).toEqual(afterTiming);
    await panel.getByRole("button", { name: "返回列表" }).click();

    await panel.locator(".automation-card").filter({ hasText: dailyTitle }).getByRole("button", { name: "编辑", exact: true }).click();
    await expect(panel.getByLabel("重复", { exact: true })).toHaveValue("daily");
    await expect(panel.getByLabel("时间", { exact: true })).toHaveValue("08:30");
    await expect(panel.getByLabel("时区", { exact: true })).toHaveValue("Asia/Shanghai");
    await panel.getByRole("button", { name: "返回列表" }).click();

    await panel.locator(".automation-card").filter({ hasText: weeklyTitle }).getByRole("button", { name: "编辑", exact: true }).click();
    await expect(panel.getByLabel("重复", { exact: true })).toHaveValue("weekly");
    await expect(panel.getByLabel("星期", { exact: true })).toHaveValue("1");
    await expect(panel.getByLabel("时间", { exact: true })).toHaveValue("08:30");
    await expect(panel.getByLabel("时区", { exact: true })).toHaveValue("UTC");
    await panel.getByRole("button", { name: "返回列表" }).click();

    const finalTasks = mock.tasks();
    expect(finalTasks).toHaveLength(4);
    expect(finalTasks.find((task) => task.id === "task-after")!.timing).toEqual(afterTiming);
    expect(finalTasks.find((task) => task.id === "task-rrule")!.timing).toEqual(rruleTiming);
    expect(mock.requests.filter((entry) => entry.method === "PATCH")).toHaveLength(3);
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-10: 服务端 400/409/404 错误在面板展示且保留表单", { tag: [...M14_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = m14Suffix();
  const entryTitle = `入口任务-${suffix}`;
  const seeded: Array<Partial<ScheduleTaskRecord> & { id: string; title: string }> = [
    { id: "m14-entry", title: entryTitle },
    ...Array.from({ length: 9 }, (_, index) => ({ id: `quota-${index + 1}`, title: `配额任务${index + 1}-${suffix}` })),
  ];
  let mock: ScheduleMock | undefined;
  try {
    mock = await installScheduleMock(page, { tasks: seeded });
    await page.goto("/");
    const panel = await openSchedulePanel(page, entryTitle);
    const create = panel.getByRole("button", { name: "创建任务", exact: true });
    const error = panel.locator(".automation-error[role=alert]");
    const taskTitle = `新任务-${suffix}`;
    const taskPrompt = `新提示-${suffix}`;

    await panel.getByRole("button", { name: "新建定时任务" }).click();
    await titleInput(panel).fill(taskTitle);
    await promptInput(panel).fill(taskPrompt);
    await panel.getByLabel("重复", { exact: true }).selectOption("everyMinutes");
    await panel.locator("#automation-repeat-interval").fill("0.5");
    await create.click();
    await expect(error).toContainText("interval must be at least 60 seconds");
    await expect(titleInput(panel)).toHaveValue(taskTitle);
    await expect(promptInput(panel)).toHaveValue(taskPrompt);
    await expect(create).toBeEnabled();
    expect(mock.tasks()).toHaveLength(10);
    const posts = () => mock!.requests.filter((entry) => entry.method === "POST").length;
    expect(posts()).toBe(1);

    await panel.getByLabel("重复", { exact: true }).selectOption("cron");
    await panel.locator('input[placeholder*="*/5"]').fill("61 25 * * *");
    await create.click();
    await expect(error).toContainText("cron expression is invalid");
    await expect(titleInput(panel)).toHaveValue(taskTitle);
    expect(mock.tasks()).toHaveLength(10);
    expect(posts()).toBe(2);

    await panel.getByLabel("重复", { exact: true }).selectOption("everyMinutes");
    await panel.locator("#automation-repeat-interval").fill("1");
    await create.click();
    await expect(error).toContainText("At most 10 active scheduled tasks per Agent");
    await expect(titleInput(panel)).toHaveValue(taskTitle);
    await expect(create).toBeEnabled();
    expect(mock.tasks()).toHaveLength(10);
    expect(posts()).toBe(3);

    // Freeing one slot lets the same form save.
    mock.removeTask("m14-entry");
    await create.click();
    await expect.poll(posts).toBe(4);
    await expect(panel.locator(".automation-detail-title")).toHaveText(taskTitle);
    expect(mock.tasks()).toHaveLength(10);
    const created = mock.tasks().find((task) => task.title === taskTitle)!;
    expect(created.state).toBe("active");

    // 409 conflict on save keeps the draft and succeeds after refresh.
    await panel.getByRole("button", { name: "返回列表" }).click();
    const conflictTitle = `配额任务1-${suffix}`;
    await panel.locator(".automation-card").filter({ hasText: conflictTitle }).getByRole("button", { name: "编辑", exact: true }).click();
    await expect(panel.locator(".automation-detail-title")).toHaveText(conflictTitle);
    await titleInput(panel).fill(`我的修改-${suffix}`);
    mock.updateTask("quota-1", { title: `另一窗口修改-${suffix}` });
    await panel.getByRole("button", { name: "保存修改" }).click();
    await expect(error).toContainText("The scheduled task changed since it was read; reload it and retry");
    await expect(titleInput(panel)).toHaveValue(`我的修改-${suffix}`);
    expect(mock.tasks().find((task) => task.id === "quota-1")!.title).toBe(`另一窗口修改-${suffix}`);
    const patches = () => mock!.requests.filter((entry) => entry.method === "PATCH").length;
    expect(patches()).toBe(1);

    await panel.getByRole("button", { name: "刷新" }).click();
    await expect(error).toHaveCount(0);
    await expect(titleInput(panel)).toHaveValue(`我的修改-${suffix}`);
    const externalUpdatedAt = mock.tasks().find((task) => task.id === "quota-1")!.updatedAt;
    await panel.getByRole("button", { name: "保存修改" }).click();
    await expect.poll(patches).toBe(2);
    const conflictRetry = mock.requests.filter((entry) => entry.method === "PATCH")[1]!;
    expect(conflictRetry.body?.expectedUpdatedAt).toBe(externalUpdatedAt);
    await expect(panel.locator(".automation-detail-title")).toHaveText(`我的修改-${suffix}`);
    expect(mock.tasks().find((task) => task.id === "quota-1")!.title).toBe(`我的修改-${suffix}`);

    // 404 on pause/delete for a task removed underneath the panel.
    await panel.getByRole("button", { name: "返回列表" }).click();
    const goneTitle = `配额任务2-${suffix}`;
    await panel.locator(".automation-card").filter({ hasText: goneTitle }).getByRole("button", { name: "编辑", exact: true }).click();
    mock.removeTask("quota-2");
    await panel.getByRole("button", { name: "更多操作" }).click();
    await panel.getByRole("menuitem", { name: "暂停", exact: true }).click();
    await expect(panel.locator(".automation-error[role=alert]")).toContainText("Scheduled task not found for this Agent");
    expect(mock.tasks().some((task) => task.id === "quota-2")).toBe(false);

    await panel.getByRole("button", { name: "返回列表" }).click();
    const deleteTitle = `配额任务3-${suffix}`;
    const deleteCard = panel.locator(".automation-card").filter({ hasText: deleteTitle });
    await deleteCard.getByRole("button", { name: "删除", exact: true }).click();
    mock.removeTask("quota-3");
    await deleteCard.getByRole("button", { name: `再按一次删除「${deleteTitle}」` }).click();
    await expect(panel.locator(".automation-error[role=alert]")).toContainText("Scheduled task not found for this Agent");
    expect(mock.tasks().some((task) => task.id === "quota-3")).toBe(false);
    await expect(panel.locator(".automation-card").filter({ hasText: deleteTitle })).toHaveCount(0, { timeout: 6_000 });

    expect(mock.requests.some((entry) => entry.method === "GET")).toBe(true);
    expect(mock.requests.some((entry) => entry.method === "POST")).toBe(true);
    expect(mock.requests.some((entry) => entry.method === "PATCH")).toBe(true);
    expect(mock.requests.some((entry) => entry.method === "DELETE")).toBe(true);
    expect(mock.routeHits()).toBeGreaterThanOrEqual(4);
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-25: 暂停恢复幂等、ended 非法流转阻止与删除确认", { tag: [...M14_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = m14Suffix();
  const activeTitle = `启用任务-${suffix}`;
  const pausedTitle = `暂停任务-${suffix}`;
  const pausedTitle2 = `暂停任务二-${suffix}`;
  const endedTitle = `结束任务-${suffix}`;
  const historyAt = new Date(Date.parse(CREATED_AT) + 60_000).toISOString();
  let mock: ScheduleMock | undefined;
  try {
    mock = await installScheduleMock(page, {
      tasks: [
        { id: "task-active", title: activeTitle, state: "active", nextAt: new Date(Date.now() + 3_600_000).toISOString() },
        { id: "task-paused", title: pausedTitle, state: "paused", nextAt: undefined },
        { id: "task-paused-2", title: pausedTitle2, state: "paused", nextAt: undefined },
        {
          id: "task-ended",
          title: endedTitle,
          state: "ended",
          nextAt: undefined,
          lastDelivery: { at: historyAt, dueAt: CREATED_AT, state: "delivered", target: "this_session", runId: "run-ended" },
        },
      ],
      deliveries: {
        "task-ended": [{
          id: "delivery-ended", scheduleId: "task-ended", dueAt: CREATED_AT, deliveredAt: historyAt,
          state: "delivered", target: "this_session", runId: "run-ended",
        }],
      },
    });
    await page.goto("/");
    let panel = await openSchedulePanel(page, activeTitle);
    const activeUpdatedAt = mock.tasks().find((task) => task.id === "task-active")!.updatedAt;
    await panel.getByRole("button", { name: "更多操作" }).click();
    await panel.getByRole("menuitem", { name: "暂停", exact: true }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(1);
    const pauseRequest = mock.requests.filter((entry) => entry.method === "PATCH")[0]!;
    expect(pauseRequest.body).toEqual({ action: "pause", expectedUpdatedAt: activeUpdatedAt });
    await expect(panel.locator(".automation-detail-subtitle")).toContainText("没有下次执行");
    const pausedActive = mock.tasks().find((task) => task.id === "task-active")!;
    expect(pausedActive.state).toBe("paused");
    expect(pausedActive.nextAt).toBeUndefined();

    // Pausing an already-paused task is idempotent and leaves the row untouched.
    const idempotent = await page.evaluate(async ({ sessionId, id, expectedUpdatedAt }) => {
      const token = localStorage.getItem("sciencediscovery-token") ?? "";
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/schedules/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "pause", expectedUpdatedAt }),
      });
      return { status: response.status, body: await response.json() as { state?: string; updatedAt?: string } };
    }, { sessionId: mock.session.id, id: "task-active", expectedUpdatedAt: pausedActive.updatedAt });
    expect(idempotent.status).toBe(200);
    expect(idempotent.body.state).toBe("paused");
    expect(idempotent.body.updatedAt).toBe(pausedActive.updatedAt);
    expect(mock.tasks()).toHaveLength(4);

    await panel.getByRole("button", { name: "返回列表" }).click();
    const activeCard = () => panel.locator(".automation-card").filter({ hasText: activeTitle });
    await expect(activeCard().locator(".automation-state")).toHaveText("已暂停");
    await activeCard().getByRole("button", { name: "恢复", exact: true }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBeGreaterThanOrEqual(2);
    await expect(activeCard().locator(".automation-state")).toHaveText("启用中");
    await expect(activeCard()).toContainText(/下次执行：/);
    const resumed = mock.tasks().find((task) => task.id === "task-active")!;
    expect(resumed.state).toBe("active");
    expect(Date.parse(resumed.nextAt!)).toBeGreaterThan(Date.now());

    // The seeded paused task resumes from its detail menu without duplicating records.
    await panel.locator(".automation-card").filter({ hasText: pausedTitle }).getByRole("button", { name: "编辑", exact: true }).click();
    await panel.getByRole("button", { name: "更多操作" }).click();
    await panel.getByRole("menuitem", { name: "恢复", exact: true }).click();
    await expect.poll(() => mock!.tasks().find((task) => task.id === "task-paused")!.state).toBe("active");
    const resumedPaused = mock.tasks().find((task) => task.id === "task-paused")!;
    expect(Date.parse(resumedPaused.nextAt!)).toBeGreaterThan(Date.now());
    expect(mock.tasks()).toHaveLength(4);
    await panel.getByRole("button", { name: "返回列表" }).click();

    // Ended tasks show no pause/resume control; their detail menu only offers delete.
    const endedCard = panel.locator(".automation-card").filter({ hasText: endedTitle });
    await expect(endedCard.locator(".automation-state")).toHaveText("已结束");
    await expect(endedCard).toContainText("没有下次执行");
    await expect(endedCard.getByRole("button", { name: "暂停", exact: true })).toHaveCount(0);
    await expect(endedCard.getByRole("button", { name: "恢复", exact: true })).toHaveCount(0);
    await endedCard.getByRole("button", { name: "编辑", exact: true }).click();
    await panel.getByRole("button", { name: "更多操作" }).click();
    await expect(panel.getByRole("menuitem", { name: "暂停", exact: true })).toHaveCount(0);
    await expect(panel.getByRole("menuitem", { name: "恢复", exact: true })).toHaveCount(0);
    await expect(panel.getByRole("menuitem", { name: /删除/ })).toHaveCount(1);
    await panel.getByRole("button", { name: "更多操作" }).click();

    // A stale active/paused detail finds the ended refusal on the server and keeps the task.
    await panel.getByRole("button", { name: "返回列表" }).click();
    await panel.locator(".automation-card").filter({ hasText: activeTitle }).getByRole("button", { name: "编辑", exact: true }).click();
    const activeNow = mock.tasks().find((task) => task.id === "task-active")!;
    mock.setTasks(mock.tasks().map((task) => task.id === "task-active" ? { ...task, state: "ended", nextAt: undefined } : task));
    await panel.getByRole("button", { name: "更多操作" }).click();
    await panel.getByRole("menuitem", { name: "暂停", exact: true }).click();
    await expect(panel.locator(".automation-error[role=alert]")).toContainText("An ended scheduled task cannot be paused");
    expect(mock.tasks().find((task) => task.id === "task-active")!.updatedAt).toBe(activeNow.updatedAt);
    expect(mock.tasks().find((task) => task.id === "task-active")!.state).toBe("ended");

    await panel.getByRole("button", { name: "返回列表" }).click();
    await panel.locator(".automation-card").filter({ hasText: pausedTitle2 }).getByRole("button", { name: "编辑", exact: true }).click();
    const pausedNow = mock.tasks().find((task) => task.id === "task-paused-2")!;
    mock.setTasks(mock.tasks().map((task) => task.id === "task-paused-2" ? { ...task, state: "ended", nextAt: undefined } : task));
    await panel.getByRole("button", { name: "更多操作" }).click();
    await panel.getByRole("menuitem", { name: "恢复", exact: true }).click();
    await expect(panel.locator(".automation-error[role=alert]")).toContainText("The schedule rule is exhausted; edit the timing or create a new task");
    expect(mock.tasks().find((task) => task.id === "task-paused-2")!.updatedAt).toBe(pausedNow.updatedAt);
    expect(mock.tasks().find((task) => task.id === "task-paused-2")!.state).toBe("ended");

    // Deleting the ended task clears its history and closes its tab.
    await panel.getByRole("button", { name: "刷新" }).click();
    await expect(panel.getByRole("button", { name: "更多操作" })).toBeVisible();
    const tabsBeforeDelete = await panel.locator(".automation-window-tab").count();
    await panel.getByRole("button", { name: "更多操作" }).click();
    const menuDelete = panel.getByRole("menuitem", { name: /删除/ });
    await menuDelete.click();
    await expect(menuDelete).toContainText("再按一次删除");
    await menuDelete.click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "DELETE").length).toBe(1);
    const deleteRequest = mock.requests.find((entry) => entry.method === "DELETE")!;
    expect(deleteRequest.id).toBe("task-paused-2");
    expect(mock.deliveries("task-ended")).toHaveLength(1);
    await expect(panel.locator(".automation-window-tab")).toHaveCount(tabsBeforeDelete - 1);
    for (let attempt = 0; attempt < 8 && await page.locator(".automation-panel").count() > 0; attempt += 1) {
      const close = page.locator(".automation-panel .automation-tab-close").last();
      if (await close.count() === 0) break;
      await close.click();
    }
    await expect(page.locator(".automation-panel")).toHaveCount(0);
    await expect(page.locator(".schedule-task-card").filter({ hasText: pausedTitle2 })).toContainText("已删除", { timeout: 8_000 });
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-28: ended 任务展示、非法流转与重新编辑激活", { tag: [...M14_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = m14Suffix();
  const afterTitle = `一次性已结束-${suffix}`;
  const rruleTitle = `耗尽规则-${suffix}`;
  const activeTitle = `并行启用-${suffix}`;
  const deliveredAt = new Date(Date.parse(CREATED_AT) + 60_000).toISOString();
  const rruleExpression = "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY;COUNT=1";
  let mock: ScheduleMock | undefined;
  try {
    mock = await installScheduleMock(page, {
      tasks: [
        {
          id: "task-after-ended", title: afterTitle, timing: { kind: "after", expression: "300" },
          state: "ended", nextAt: undefined,
          lastDelivery: { at: deliveredAt, dueAt: CREATED_AT, state: "delivered", target: "this_session", runId: "run-after" },
        },
        {
          id: "task-rrule-ended", title: rruleTitle, timing: { kind: "rrule", expression: rruleExpression },
          state: "ended", nextAt: undefined,
          lastDelivery: { at: deliveredAt, dueAt: CREATED_AT, state: "delivered", target: "this_session", runId: "run-rrule" },
        },
        { id: "task-live", title: activeTitle, state: "active", nextAt: new Date(Date.now() + 3_600_000).toISOString() },
      ],
      deliveries: {
        "task-after-ended": [{
          id: "delivery-after", scheduleId: "task-after-ended", dueAt: CREATED_AT, deliveredAt,
          state: "delivered", target: "this_session", runId: "run-after",
        }],
        "task-rrule-ended": [{
          id: "delivery-rrule", scheduleId: "task-rrule-ended", dueAt: CREATED_AT, deliveredAt,
          state: "delivered", target: "this_session", runId: "run-rrule",
        }],
      },
    });
    await page.goto("/");
    let panel = await openSchedulePanel(page, afterTitle);
    await expect(panel.locator(".automation-detail-subtitle")).toContainText("没有下次执行");
    await panel.getByRole("button", { name: "更多操作" }).click();
    await expect(panel.getByRole("menuitem", { name: "暂停", exact: true })).toHaveCount(0);
    await expect(panel.getByRole("menuitem", { name: "恢复", exact: true })).toHaveCount(0);
    await expect(panel.getByRole("menuitem", { name: /删除/ })).toHaveCount(1);
    await panel.getByRole("button", { name: "更多操作" }).click();

    await panel.getByRole("tab", { name: "任务运行记录" }).click();
    await expect(panel.locator(".automation-history-row")).toHaveCount(1);
    await expect(panel.locator(".automation-history-row .is-delivered")).toHaveText("已投递");
    await expect(panel.locator(".automation-history-row")).toContainText("当前关联会话");
    const createdStamp = new Date(CREATED_AT).toLocaleString("zh-CN", {
      year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
    await expect(panel.locator(".automation-history-row")).toContainText(createdStamp);

    const invalid = await page.evaluate(async ({ sessionId, id }) => {
      const token = localStorage.getItem("sciencediscovery-token") ?? "";
      const request = async (action: string) => {
        const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/schedules/${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ action }),
        });
        return { status: response.status, body: await response.json() as { code?: string } };
      };
      return { pause: await request("pause"), resume: await request("resume") };
    }, { sessionId: mock.session.id, id: "task-after-ended" });
    expect(invalid.pause.status).toBe(409);
    expect(invalid.pause.body.code).toBe("SCHEDULE_INVALID_STATE");
    expect(invalid.resume.status).toBe(409);
    expect(invalid.resume.body.code).toBe("SCHEDULE_RULE_EXHAUSTED");
    const unchanged = mock.tasks().find((task) => task.id === "task-after-ended")!;
    expect(unchanged.state).toBe("ended");
    expect(unchanged.nextAt).toBeUndefined();

    // Editing the ended task's timing reactivates it and keeps the old history.
    await panel.getByRole("tab", { name: "规则" }).click();
    const endedUpdatedAt = unchanged.updatedAt;
    const patchesBefore = mock.requests.filter((entry) => entry.method === "PATCH").length;
    const deletesBefore = mock.requests.filter((entry) => entry.method === "DELETE").length;
    await panel.getByLabel("重复", { exact: true }).selectOption("everyMinutes");
    await panel.locator("#automation-repeat-interval").fill("2");
    await panel.getByRole("button", { name: "保存修改" }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "PATCH").length).toBe(patchesBefore + 1);
    const updatePatch = mock.requests.filter((entry) => entry.method === "PATCH")[patchesBefore]!;
    expect(updatePatch.body).toMatchObject({
      action: "update",
      timing: { kind: "every", seconds: 120 },
      expectedUpdatedAt: endedUpdatedAt,
    });
    await expect(panel.locator(".automation-detail-subtitle")).toContainText("下次运行");
    const reactivated = mock.tasks().find((task) => task.id === "task-after-ended")!;
    expect(reactivated.state).toBe("active");
    expect(Date.parse(reactivated.nextAt!)).toBeGreaterThan(Date.now());
    expect(mock.deliveries("task-after-ended")).toHaveLength(1);
    await panel.getByRole("tab", { name: "任务运行记录" }).click();
    await expect(panel.locator(".automation-history-row")).toHaveCount(1);

    await panel.getByRole("button", { name: "返回列表" }).click();
    const rruleCard = panel.locator(".automation-card").filter({ hasText: rruleTitle });
    await expect(rruleCard.locator(".automation-state")).toHaveText("已结束");
    await expect(rruleCard).toContainText("没有下次执行");
    await expect(rruleCard.getByRole("button", { name: "暂停", exact: true })).toHaveCount(0);
    await expect(rruleCard.getByRole("button", { name: "恢复", exact: true })).toHaveCount(0);
    await rruleCard.getByRole("button", { name: "删除", exact: true }).click();
    await rruleCard.getByRole("button", { name: `再按一次删除「${rruleTitle}」` }).click();
    await expect.poll(() => mock!.requests.filter((entry) => entry.method === "DELETE").length).toBe(deletesBefore + 1);
    expect(mock.requests.filter((entry) => entry.method === "DELETE").at(-1)!.id).toBe("task-rrule-ended");
    expect(mock.deliveries("task-rrule-ended")).toHaveLength(0);
    await expect(rruleCard).toHaveCount(0);
    const deletedCard = page.locator(".schedule-task-card").filter({ hasText: rruleTitle });
    await expect(deletedCard).toContainText("已删除", { timeout: 8_000 });
    await expect(deletedCard.locator("button")).toHaveCount(0);
    await page.waitForTimeout(2_200);
    expect(mock.tasks().some((task) => task.id === "task-rrule-ended")).toBe(false);
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});
