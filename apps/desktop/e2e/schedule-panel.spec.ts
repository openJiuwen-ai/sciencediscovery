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
 * Purpose: Verify the conversation task card opens the right-side detail and the detail controls work.
 * Steps:
 *   1. Seed one scheduled task and open its card in the conversation flow.
 *   2. Click the card: the right-side editor opens directly with no list.
 *   3. Edit, switch tabs, pause/resume and two-press delete; the panel closes and the card disappears.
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

test("the conversation task card opens the right-side detail directly", { tag: ["@ui-st", "@category:st", "@os:linux"] }, async ({ page }) => {
  const session = makeSession({ title: "定时任务验收会话", messages: [
    { content: "管理定时任务", createdAt: CREATED_AT, id: "m1", role: "user" },
    { content: "好的。", createdAt: CREATED_AT, id: "m2", role: "assistant" },
  ] });
  let tasks: Task[] = [{
    id: "task-1", sessionId: session.id, agentId: "main", projectId: session.projectId,
    title: "每天 8:30 检查最新文献并推送", prompt: "检查最新文献并推送",
    timing: { kind: "cron", expression: "30 8 * * *", timezone: "Asia/Shanghai" },
    target: "this_session", state: "active", createdAt: CREATED_AT, updatedAt: CREATED_AT,
    nextAt: new Date(Date.now() + 3_600_000).toISOString(),
  }];
  const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  await installMockApi(page, { sessions: [session] });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/sessions/*/idea-tree/graph*", (route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }));
  await page.route("**/api/sessions/*/schedules**", async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;
    const body = method === "GET" ? undefined : request.postDataJSON() as Record<string, unknown>;
    requests.push({ method, path, ...(body ? { body } : {}) });
    if (method === "GET" && path.includes("/history")) {
      await route.fulfill({ json: { deliveries: [{ id: "d1", scheduleId: "task-1", dueAt: CREATED_AT, deliveredAt: CREATED_AT, state: "delivered", target: "this_session" }] } });
      return;
    }
    if (method === "GET") {
      await route.fulfill({ json: { schedules: tasks, total: tasks.length } });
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
  // DSH flow: no rail entry; the task card is in the conversation.
  await expect(page.locator(".rail-item", { hasText: "自动化" })).toHaveCount(0);
  const card = page.locator(".schedule-task-card");
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("每天 8:30 检查最新文献并推送");
  await expect(card).toContainText("打开");
  await page.screenshot({ path: "test-results/schedule-card.png", fullPage: true });

  await card.locator(".schedule-task-card-open").click();
  const panel = page.locator(".automation-panel");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".automation-card")).toHaveCount(0);
  await expect(panel.locator(".automation-detail-title")).toHaveText("每天 8:30 检查最新文献并推送");
  await expect(panel.locator(".automation-detail-subtitle")).toContainText("下次运行");
  await expect(panel.locator(".automation-save")).toBeDisabled();
  await page.screenshot({ path: "test-results/schedule-detail.png", fullPage: true });

  await panel.getByRole("tab", { name: "任务运行记录" }).click();
  await expect(panel.locator(".automation-history")).toContainText("已投递");
  await panel.getByRole("tab", { name: "规则" }).click();
  await panel.locator(".automation-field input").first().fill("改名后的任务");
  await expect(panel.locator(".automation-save")).toBeEnabled();
  await panel.getByRole("button", { name: "保存修改" }).click();
  await expect(panel.locator(".automation-detail-title")).toHaveText("改名后的任务");
  expect(requests.some((entry) => entry.method === "PATCH" && entry.body?.action === "update" && entry.body?.title === "改名后的任务")).toBe(true);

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
  await expect(page.locator(".schedule-task-card")).toHaveCount(0, { timeout: 6_000 });
  expect(requests.some((entry) => entry.method === "DELETE")).toBe(true);
});
