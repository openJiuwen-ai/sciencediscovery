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
 * Purpose: Verify the automation panel's create/edit/tabs/pause/resume/delete journey.
 * Steps:
 *   1. Open the rail Automation panel for a mocked session.
 *   2. Create a task through every repeat control and the stepper; inspect the created payload.
 *   3. Open the task, read history, close, pause/resume and two-press delete it.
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

test("automation panel creates, validates and manages a scheduled task", { tag: ["@ui-st", "@category:st", "@os:linux"] }, async ({ page }) => {
  let tasks: Task[] = [];
  const requests: Array<{ method: string; body?: Record<string, unknown> }> = [];
  let counter = 0;
  const session = makeSession({ title: "定时任务验收会话", messages: [
    { content: "管理定时任务", createdAt: CREATED_AT, id: "m1", role: "user" },
    { content: "好的。", createdAt: CREATED_AT, id: "m2", role: "assistant" },
  ] });
  await installMockApi(page, { sessions: [session] });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/sessions/*/idea-tree/graph*", (route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }));
  await page.route("**/api/sessions/*/schedules**", async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;
    const body = method === "GET" ? undefined : request.postDataJSON() as Record<string, unknown>;
    requests.push({ method, ...(body ? { body } : {}) });
    if (method === "GET" && path.includes("/history")) {
      await route.fulfill({ json: { deliveries: [] } });
      return;
    }
    if (method === "GET") {
      await route.fulfill({ json: { schedules: tasks, total: tasks.length } });
      return;
    }
    if (method === "POST") {
      const timing = body?.timing as { kind: string; seconds?: number; expression?: string; timezone?: string };
      const created: Task = {
        id: `task-${++counter}`, sessionId: session.id, agentId: "main", projectId: session.projectId,
        title: String(body?.title), prompt: String(body?.prompt), target: String(body?.target ?? "this_session"),
        timing: timing.kind === "every"
          ? { kind: "every", expression: String(timing.seconds), intervalSeconds: timing.seconds }
          : { kind: timing.kind, expression: String(timing.expression), timezone: timing.timezone },
        state: "active", createdAt: CREATED_AT, updatedAt: CREATED_AT, nextAt: new Date(Date.now() + 300_000).toISOString(),
      };
      tasks = [created, ...tasks];
      await route.fulfill({ status: 201, json: created });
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
  await page.locator(".rail-item", { hasText: "自动化" }).click();
  const panel = page.locator(".automation-panel");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".automation-hint")).toContainText("创建后");

  await panel.getByRole("button", { name: "新建定时任务" }).click();
  await expect(panel.locator(".automation-tabstrip")).toBeVisible();
  await panel.locator('input[placeholder*="每 5 分钟"]').fill("每 5 分钟检查部署");
  await panel.locator("textarea").fill("检查部署状态并汇报");
  const repeat = panel.getByLabel("重复", { exact: true });
  await expect(repeat.locator("option")).toHaveText(["每 N 分钟", "每小时", "每 N 天", "每天", "每周", "Cron 表达式"]);
  await expect(panel.locator(".automation-save")).toBeEnabled();
  await panel.locator(".automation-stepper button").nth(1).click();
  await panel.locator(".automation-stepper input").fill("3");
  await repeat.selectOption("everyHours");
  await expect(panel.locator(".automation-stepper")).toBeVisible();
  await repeat.selectOption("daily");
  await panel.getByLabel("时间", { exact: true }).fill("08:30");
  await repeat.selectOption("weekly");
  await expect(panel.getByLabel("星期", { exact: true })).toBeVisible();
  await panel.getByLabel("时间", { exact: true }).fill("09:00");
  await repeat.selectOption("cron");
  await panel.locator('.automation-setting-row input[placeholder*="*/5"]').fill("0 8 * * *");
  await panel.getByLabel("时区", { exact: true }).selectOption("Asia/Shanghai");
  await expect(panel.locator(".automation-timing-card")).toContainText("UTC+08:00");
  await panel.getByRole("button", { name: "创建任务" }).click();

  await expect(panel.locator(".automation-card")).toHaveCount(1);
  await expect(panel.locator(".automation-card")).toContainText("每 5 分钟检查部署");
  const post = requests.find((entry) => entry.method === "POST")!;
  expect(post.body).toMatchObject({ title: "每 5 分钟检查部署", prompt: "检查部署状态并汇报", target: "this_session", timing: { kind: "cron", expression: "0 8 * * *", timezone: "Asia/Shanghai" } });
  await page.screenshot({ path: "test-results/schedule-panel-list.png", fullPage: true });

  await panel.getByRole("button", { name: "编辑" }).click();
  await expect(panel.locator(".automation-detail-title")).toHaveText("每 5 分钟检查部署");
  await expect(panel.locator(".automation-detail-subtitle")).toContainText("下次运行");
  await panel.getByRole("tab", { name: "任务运行记录" }).click();
  await expect(panel.locator(".automation-history")).toContainText("还没有运行记录");
  await panel.getByRole("tab", { name: "规则" }).click();
  await expect(panel.locator(".automation-save")).toBeDisabled();
  await panel.locator(".automation-field input").first().fill("改名后的任务");
  await expect(panel.locator(".automation-save")).toBeEnabled();
  await page.screenshot({ path: "test-results/schedule-panel-editor.png", fullPage: true });
  await panel.getByRole("button", { name: "保存修改" }).click();
  await expect(panel.locator(".automation-card")).toContainText("改名后的任务");

  await panel.getByRole("button", { name: "暂停" }).click();
  await expect(panel.locator(".automation-state")).toHaveText("已暂停");
  await panel.getByRole("button", { name: "恢复" }).click();
  await expect(panel.locator(".automation-state")).toHaveText("启用中");
  const deleteButton = panel.locator(".automation-card-actions .is-danger");
  await deleteButton.click();
  await expect(deleteButton).toContainText("再按一次删除");
  await deleteButton.click();
  await expect(panel.locator(".automation-card")).toHaveCount(0);
  await expect(panel.locator(".automation-panel-body")).toContainText("创建后");
});
