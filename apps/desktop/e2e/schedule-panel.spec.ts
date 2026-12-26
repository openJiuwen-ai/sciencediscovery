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

import { expect, test } from "@playwright/test";
import { CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

type Task = {
  id: string; sessionId: string; agentId: string; projectId: string; title: string; prompt: string;
  timing: { kind: string; expression: string; timezone?: string; intervalSeconds?: number };
  target: string; state: string; createdAt: string; updatedAt: string; nextAt?: string;
};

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
