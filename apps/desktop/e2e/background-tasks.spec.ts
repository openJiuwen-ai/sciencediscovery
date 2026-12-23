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
 * Purpose: Verify the desktop background-task entry, popover, stop failure, completion notice and sidebar state.
 * Steps:
 *   1. Seed one session with active/ended background tasks and a background wake notice.
 *   2. Open the header entry, check grouping/fold/clear, long-command overflow and sidebar state.
 *   3. Press stop twice and show the server's failure on the row.
 *   4. Render the localized completion notice without leaking model instructions.
 * Environment: Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none. WebSearch: none. PaperSources: none. MCP: none.
 * OtherExternal: none. Credentials: fixture token only. CostSideEffects: local fixtures only.
 */

import { expect, test } from "@playwright/test";

import { CREATED_AT, TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

const LONG_COMMAND = "python -c \"import time; print('background task output with a deliberately long command that overflows the row'); time.sleep(300)\"";

function tasks() {
  const now = new Date().toISOString();
  const base = { startedAt: now, summary: "state running", actions: ["stop"], detailRef: { kind: "execution", id: "shell:run-1" } };
  return [
    { ...base, id: "shell:run-1", kind: "execution", title: LONG_COMMAND, command: LONG_COMMAND, shell: "bash", status: "running" },
    { ...base, id: "evolve:run-2", kind: "evolve", title: "提升催化剂稳定性", status: "running", actions: ["stop"], detailRef: { kind: "evolve", id: "run-2" } },
    { ...base, id: "shell:done-1", kind: "execution", title: "sleep 2", command: "sleep 2", shell: "shell", status: "completed", exitCode: 3, output: "hello-bg", actions: [], detailRef: { kind: "execution", id: "shell:done-1" } },
    { ...base, id: "idea:done-2", kind: "idea", title: "生成假设研究", status: "completed", actions: [], detailRef: { kind: "idea", id: "done-2" } },
    { ...base, id: "shell:done-3", kind: "execution", title: "echo three", command: "echo three", shell: "shell", status: "completed", exitCode: 0, actions: [], detailRef: { kind: "execution", id: "shell:done-3" } },
    { ...base, id: "shell:done-4", kind: "execution", title: "echo four", command: "echo four", shell: "shell", status: "completed", exitCode: 0, actions: [], detailRef: { kind: "execution", id: "shell:done-4" } },
    { ...base, id: "shell:done-5", kind: "execution", title: "echo five", command: "echo five", shell: "shell", status: "completed", exitCode: 0, actions: [], detailRef: { kind: "execution", id: "shell:done-5" } },
    { ...base, id: "shell:done-6", kind: "execution", title: "echo six", command: "echo six", shell: "shell", status: "completed", exitCode: 0, actions: [], detailRef: { kind: "execution", id: "shell:done-6" } },
    { ...base, id: "shell:done-7", kind: "execution", title: "echo seven", command: "echo seven", shell: "shell", status: "completed", exitCode: 0, actions: [], detailRef: { kind: "execution", id: "shell:done-7" } },
  ];
}

async function install(page: import("@playwright/test").Page, locale: "zh-CN" | "en") {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript((value) => localStorage.setItem("sciencediscovery-desktop:locale", value), locale);
  const session = makeSession({
    background: { active: 2, blocked: 0, paused: 0 } as never,
    messages: [
      { content: "查看后台任务", createdAt: CREATED_AT, id: "m1", role: "user" },
      { content: "好的。", createdAt: CREATED_AT, id: "m2", role: "assistant" },
      {
        content: "",
        createdAt: CREATED_AT,
        id: "wake-1",
        kind: "wake_notice",
        role: "user",
        runtimeNotice: {
          backgrounds: 1,
          executions: 0,
          prompt: "MODEL-ONLY-PROMPT",
          records: [{ agentId: "main", kind: "background", message: "Background task Idea Tree research i1 finished with status completed. Read it with get_idea_research and report to the user.", sourceId: "i1" }],
          timers: 0,
        },
      },
    ],
    title: "后台任务验收会话",
  } as never);
  await installMockApi(page, { sessions: [session] });
  await page.route("**/api/sessions/*/idea-tree/research", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/sessions/*/idea-tree/graph*", (route) => route.fulfill({ json: { graph: null, hasIdeaTreeRun: false, treeIds: [] } }));
  await page.route("**/api/sessions/**/background-tasks**", async (route) => {
    const request = route.request();
    if (request.method() === "POST" && request.url().includes("/actions/stop")) {
      await route.fulfill({ body: JSON.stringify({ error: "Runner refused to stop the task" }), contentType: "application/json", status: 409 });
      return;
    }
    const list = tasks();
    await route.fulfill({ body: JSON.stringify({ counts: { active: 2, blocked: 0, completed: 7, paused: 0 }, tasks: list }), contentType: "application/json", status: 200 });
  });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [TOKEN_STORAGE_KEY, TOKEN] as const);
});

test("header entry, popover grouping/fold/clear, long command, sidebar state, stop failure and completion notice", { tag: ["@ui-st", "@category:st", "@os:linux"] }, async ({ page }) => {
  await install(page, "zh-CN");
  await page.goto("/");
  await expect(page.locator(".task-head-title")).toHaveText("后台任务验收会话");
  // Sidebar shows the active background state for the session.
  await expect(page.locator(".side-bg-status.is-running")).toBeVisible();
  const entry = page.locator(".background-tasks-entry");
  await expect(entry).toContainText("9 个后台任务");
  await entry.click();
  const popover = page.locator(".background-tasks-popover");
  await expect(popover).toBeVisible();
  await expect(popover).toContainText("进行中 · 2");
  await expect(popover).toContainText("已结束 · 7");
  // Ended group is folded while active rows exist; open it and check the 5-row fold.
  await expect(popover).not.toContainText("echo seven");
  await popover.locator(".background-tasks-group-toggle").click();
  await expect(popover).toContainText("echo five");
  await expect(page.locator("body")).not.toContainText("not mocked");
  await page.screenshot({ path: "test-results/background-tasks-zh-CN.png", fullPage: true });
  await expect(popover).not.toContainText("echo seven");
  await expect(popover).toContainText("显示其余 2 个");
  await popover.getByRole("button", { name: /显示其余 2 个/ }).click();
  await expect(popover).toContainText("echo seven");
  // Long command overflows and marquee marks it as overflowing.
  await expect(popover.locator(".background-task-title.is-overflowing")).toHaveCount(1);
  // Expand an ended row: command, copy, exit code and output.
  await popover.locator(".background-task-expand").nth(2).click();
  await expect(popover).toContainText("$ sleep 2");
  await expect(popover).toContainText("exit code: 3");
  await expect(popover).toContainText("hello-bg");
  // Two-press stop; the server refusal shows on the row.
  const stop = popover.locator(".background-task-stop").first();
  await stop.click();
  await expect(stop).toHaveText("确认停止");
  await stop.click();
  await expect(popover.locator(".background-task-error")).toContainText("Runner refused to stop the task");
  // Clear ended hides them locally and leaves active rows.
  await popover.locator(".background-tasks-clear").click();
  await expect(popover).not.toContainText("已结束 · 7");
  await expect(popover).toContainText("进行中 · 2");
  // Completion notice is localized and does not expose model instructions.
  const notice = page.locator(".is-background-notice");
  await expect(notice).toContainText("后台任务通知");
  await expect(notice).toContainText("后台任务已完成");
  await expect(notice).not.toContainText("get_idea_research");
  await expect(notice).not.toContainText("report to the user");
  await expect(page.locator("body")).not.toContainText("MODEL-ONLY-PROMPT");
});

test("English locale renders the background task entry and notice", { tag: ["@ui-st", "@category:st", "@os:linux"] }, async ({ page }) => {
  await install(page, "en");
  await page.goto("/");
  await expect(page.locator(".background-tasks-entry")).toContainText("9 background tasks");
  await page.locator(".background-tasks-entry").click();
  const popover = page.locator(".background-tasks-popover");
  await expect(popover).toContainText("Active · 2");
  await popover.locator(".background-tasks-group-toggle").click();
  await expect(popover).toContainText("echo five");
  await expect(page.locator(".is-background-notice")).toContainText("Background task notice");
  await expect(page.locator(".is-background-notice")).toContainText("A background task finished");
  await expect(page.locator(".is-background-notice")).not.toContainText("get_idea_research");
  await expect(page.locator("body")).not.toContainText("not mocked");
  await page.screenshot({ path: "test-results/background-tasks-en.png", fullPage: true });
});
