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
  backgroundTaskRecord,
  installBackgroundMock,
  installClipboardRecorder,
  m14BackgroundSession,
  readClipboardWrites,
  type BackgroundMock,
  type BackgroundTaskRecord,
} from "./m14-background-fixture.js";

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

// ── M14 E2E：后台任务菜单聚合、状态迁移、边界与复制清理（正/态/边维度） ────────
const M14_BG_TAGS = ["@ui-st", "@category:st", "@os:linux"] as const;
const M14_BG_SUFFIX = (): string => randomUUID().slice(0, 8);

function m14Stamp(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", {
    year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function backgroundRow(popover: Locator, key: string): Locator {
  return popover.locator(`.background-task-row[data-task-key="${key}"]`);
}

async function openBackgroundMenu(page: Page): Promise<Locator> {
  const entry = page.locator(".background-tasks-entry");
  await expect(entry).toBeVisible({ timeout: 15_000 });
  if (await entry.getAttribute("aria-expanded") !== "true") await entry.click();
  const popover = page.locator(".background-tasks-popover");
  await expect(popover).toBeVisible();
  return popover;
}


async function reloadWithFreshBackgroundUi(page: Page, sessionId: string): Promise<void> {
  await page.evaluate((id) => localStorage.removeItem(`background-tasks:${id}`), sessionId).catch(() => undefined);
  await page.reload({ waitUntil: "load" });
  await expect(page.locator(".task-head-title")).toBeVisible({ timeout: 60_000 });
}

async function expandBackgroundRow(popover: Locator, key: string): Promise<Locator> {
  const row = backgroundRow(popover, key);
  await expect(row).toBeVisible();
  await row.locator(".background-task-expand").click();
  return row;
}

test("E2E-M14-42: 后台任务入口按会话聚合三类任务、左栏状态与本地化通知", { tag: [...M14_BG_TAGS] }, async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = M14_BG_SUFFIX();
  const longCommand = `python -c "import time; print('${suffix}'); time.sleep(300)"`;
  const session = m14BackgroundSession({
    background: { active: 2, blocked: 0, paused: 0 } as never,
    messages: [
      { content: "查看后台任务", createdAt: CREATED_AT, id: "m14-bg-user", role: "user" },
      { content: "好的。", createdAt: CREATED_AT, id: "m14-bg-assistant", role: "assistant" },
      {
        content: "", createdAt: CREATED_AT, id: "m14-wake", kind: "wake_notice", role: "user",
        runtimeNotice: {
          backgrounds: 1, executions: 0, prompt: "MODEL-ONLY-PROMPT", timers: 0,
          records: [{ agentId: "main", kind: "background", message: "Background task Idea Tree research i1 finished with status completed. Read it with get_idea_research and report to the user.", sourceId: "i1" }],
        },
      },
    ],
  });
  const tasks: BackgroundTaskRecord[] = [
    backgroundTaskRecord({
      id: "exec-1", kind: "execution", title: longCommand, command: longCommand, shell: "bash",
      status: "running", summary: "state running · outcome running",
    }),
    backgroundTaskRecord({
      id: "evolve-1", kind: "evolve", title: `提升催化剂稳定性-${suffix}`, status: "running",
      summary: "generation 3 · tokens 1200 · best score 0.91", elapsedMs: 5_000,
    }),
    backgroundTaskRecord({
      id: "idea-1", kind: "idea", title: `生成假设研究-${suffix}`, status: "completed",
      summary: "phase ideate · tokens 3000", elapsedMs: 65_000,
      finishedAt: "2026-10-01T08:01:05.000Z",
      progress: { current: 2, total: 4, percent: 50 },
    }),
    backgroundTaskRecord({
      id: "unknown-1", kind: "mystery", title: `未知类型任务-${suffix}`, status: "running",
    }),
  ];
  let mock: BackgroundMock | undefined;
  try {
    mock = await installBackgroundMock(page, { session, tasks });
    await page.goto("/");
    await expect(page.locator(".task-head-title")).toHaveText(session.title);
    await expect(page.locator(".side-bg-status.is-running")).toBeVisible();
    const entry = page.locator(".background-tasks-entry");
    await expect(entry).toContainText("3 个后台任务");
    await expect(entry).not.toContainText("0 个后台任务");
    const popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("进行中 · 2");
    await expect(popover).toContainText("已结束 · 1");
    await expect(popover).not.toContainText(`未知类型任务-${suffix}`);
    await expect(popover).not.toContainText(`生成假设研究-${suffix}`);
    expect(mock.requests.every((request) => request.pathname === `/api/sessions/${session.id}/background-tasks`)).toBe(true);
    expect(mock.routeHits()).toBeGreaterThanOrEqual(1);

    await popover.locator(".background-tasks-group-toggle").click();
    await expect(popover).toContainText(`生成假设研究-${suffix}`);
    const execRow = await expandBackgroundRow(popover, "execution:exec-1");
    await expect(execRow).toContainText(`$ ${longCommand}`);
    await expect(execRow.locator(".background-task-detail-value")).toContainText("state running · outcome running");
    const evolveRow = await expandBackgroundRow(popover, "evolve:evolve-1");
    await expect(evolveRow).toContainText(`提升催化剂稳定性-${suffix}`);
    await expect(evolveRow).toContainText("generation 3 · tokens 1200 · best score 0.91");
    await expect(evolveRow.locator(".background-task-detail-meta")).toContainText("5 秒");
    await expect(evolveRow.locator(".background-task-detail-meta")).toContainText(m14Stamp(CREATED_AT));
    const ideaRow = await expandBackgroundRow(popover, "idea:idea-1");
    await expect(ideaRow).toContainText(`生成假设研究-${suffix}`);
    await expect(ideaRow).toContainText("2 / 4 · 50%");
    await expect(ideaRow.locator(".background-task-detail-meta")).toContainText("1 分 05 秒");
    await expect(ideaRow).toContainText("phase ideate · tokens 3000");

    const notice = page.locator(".is-background-notice");
    await expect(notice).toContainText("后台任务通知");
    await expect(notice).toContainText("后台任务已完成");
    await expect(notice).not.toContainText("get_idea_research");
    await expect(notice).not.toContainText("report to the user");
    await expect(page.locator("body")).not.toContainText("MODEL-ONLY-PROMPT");
    await expect(page.locator("body")).not.toContainText("not mocked");

    await page.evaluate(() => localStorage.setItem("sciencediscovery-desktop:locale", "en"));
    await page.reload({ waitUntil: "load" });
    await expect(page.locator(".task-head-title")).toBeVisible({ timeout: 60_000 });
    await expect(page.locator(".background-tasks-entry")).toContainText("3 background tasks", { timeout: 15_000 });
    const englishPopover = await openBackgroundMenu(page);
    await expect(englishPopover).toContainText("Active · 2");
    await expect(englishPopover).toContainText("Ended · 1");
    await expect(page.locator(".is-background-notice")).toContainText("Background task notice");
    await expect(page.locator(".is-background-notice")).toContainText("A background task finished");
    await expect(page.locator(".is-background-notice")).not.toContainText("get_idea_research");
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-46: 两击停止、3 秒自动取消、pending 与拒绝不改写状态", { tag: [...M14_BG_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = M14_BG_SUFFIX();
  const session = m14BackgroundSession({ background: { active: 3, blocked: 0, paused: 0 } as never });
  const tasks: BackgroundTaskRecord[] = [
    backgroundTaskRecord({ id: "exec-run", kind: "execution", title: `长命令-${suffix}`, command: `sleep 300-${suffix}`, shell: "bash", status: "running" }),
    backgroundTaskRecord({ id: "evolve-run", kind: "evolve", title: `进化运行-${suffix}`, status: "running" }),
    backgroundTaskRecord({ id: "idea-run", kind: "idea", title: `研究运行-${suffix}`, status: "running" }),
    backgroundTaskRecord({ id: "exec-done", kind: "execution", title: `已完成-${suffix}`, command: `echo ${suffix}`, status: "completed", exitCode: 0 }),
    backgroundTaskRecord({ id: "evolve-done", kind: "evolve", title: `已停止-${suffix}`, status: "stopped" }),
  ];
  let mock: BackgroundMock | undefined;
  try {
    mock = await installBackgroundMock(page, { session, tasks });
    mock.stopDelayMs = 1_500;
    await page.goto("/");
    const popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("进行中 · 3");
    await expect(popover).toContainText("已结束 · 2");
    const stopPosts = () => mock!.requests.filter((request) => request.method === "POST" && request.action === "stop");
    const execRow = backgroundRow(popover, "execution:exec-run");
    const stop = execRow.locator(".background-task-stop");
    await stop.click();
    await expect(stop).toHaveText("确认停止");
    expect(stopPosts()).toHaveLength(0);
    await expect(stop).toHaveText("停止", { timeout: 5_000 });
    expect(stopPosts()).toHaveLength(0);
    await expect(execRow).toHaveClass(/is-running/);

    await stop.click();
    await expect(stop).toHaveText("确认停止");
    await stop.click();
    await expect(stop).toHaveText("正在停止…");
    await expect(stop).toBeDisabled();
    await expect.poll(() => stopPosts().length).toBe(1);
    expect(stopPosts()[0]).toMatchObject({ sessionId: session.id, kind: "execution", id: "exec-run", action: "stop" });
    await expect(popover).toContainText("进行中 · 2");
    await expect(popover).toContainText("已结束 · 3");
    const getReadsBefore = mock.requests.filter((request) => request.method === "GET").length;
    mock.stopDelayMs = 0;

    // Expand the ended group to inspect the stopped row.
    const endedSection = popover.locator(".background-tasks-group").filter({ hasText: /已结束/ });
    if (await endedSection.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
      await endedSection.locator(".background-tasks-group-toggle").click();
    }
    const stoppedRow = backgroundRow(popover, "execution:exec-run");
    await expect(stoppedRow).toHaveClass(/is-stopped/);
    expect(mock.requests.filter((request) => request.method === "GET").length).toBeGreaterThanOrEqual(getReadsBefore);
    await expect(stoppedRow).toContainText("已停止");
    await expect(stoppedRow.locator(".background-task-stop")).toHaveCount(0);

    // A 409 refusal shows the server reason on the row and keeps it active.
    mock.stopHandler = () => ({ status: 409, body: { error: "Action is not available for evolve evolve-run (status: stopped)" } });
    const evolveRow = backgroundRow(popover, "evolve:evolve-run");
    await evolveRow.locator(".background-task-stop").click();
    await evolveRow.locator(".background-task-stop").click();
    await expect(evolveRow.locator(".background-task-error")).toContainText("Action is not available for evolve evolve-run (status: stopped)");
    await expect(evolveRow).toHaveClass(/is-running/);
    await expect(evolveRow.locator(".background-task-stop")).toBeEnabled();
    await expect(evolveRow.locator(".background-task-stop")).toHaveText("停止");
    expect(mock.tasks().find((task) => task.id === "evolve-run")!.status).toBe("running");

    // A 404 refusal shows its own message too.
    mock.stopHandler = () => ({ status: 404, body: { error: "Background task not found: idea idea-run" } });
    const ideaRow = backgroundRow(popover, "idea:idea-run");
    await ideaRow.locator(".background-task-stop").click();
    await ideaRow.locator(".background-task-stop").click();
    await expect(ideaRow.locator(".background-task-error")).toContainText("Background task not found: idea idea-run");
    await expect(ideaRow).toHaveClass(/is-running/);
    mock.stopHandler = undefined;

    // Retrying after the refusal clears the error and moves the row to ended.
    const ideaStop = ideaRow.locator(".background-task-stop");
    await ideaStop.click();
    await ideaStop.click();
    await expect(backgroundRow(popover, "idea:idea-run")).toHaveClass(/is-stopped/);
    await expect(backgroundRow(popover, "idea:idea-run").locator(".background-task-error")).toHaveCount(0);
    await expect(popover).toContainText("进行中 · 1");
    await expect(popover).toContainText("已结束 · 4");

    // Clearing ended rows keeps the remaining active row and does not call the backend.
    const postsBeforeClear = mock.requests.filter((request) => request.method === "POST").length;
    await popover.locator(".background-tasks-clear").click();
    await expect(popover).not.toContainText(/已结束/);
    await expect(popover).toContainText("进行中 · 1");
    await expect(backgroundRow(popover, "evolve:evolve-run")).toBeVisible();
    await expect(backgroundRow(popover, "evolve:evolve-run").locator(".background-task-stop")).toBeVisible();
    expect(mock.requests.filter((request) => request.method === "POST").length).toBe(postsBeforeClear);
    await expect(page.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 15_000 });
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-49: 畸形与边界负载按源码归一化且空任务不显示入口", { tag: [...M14_BG_TAGS] }, async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = M14_BG_SUFFIX();
  const session = m14BackgroundSession();
  let mock: BackgroundMock | undefined;
  try {
    mock = await installBackgroundMock(page, { session, tasks: [] });
    // 0 tasks: the header entry disappears instead of showing a zero state.
    await page.goto("/");
    await expect(page.locator(".task-head-title")).toHaveText(session.title);
    await expect(page.locator(".background-tasks-entry")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("0 个后台任务");
    await expect(page.locator("body")).not.toContainText("暂无后台任务");

    // 6 active rows do not fold; 7 fold to five with "显示其余 2 个 / 收起".
    const activeTasks = (count: number) => Array.from({ length: count }, (_, index) => backgroundTaskRecord({
      id: `act-${index + 1}`, kind: "execution", title: `运行任务-${index + 1}-${suffix}`,
      command: `sleep ${index + 1}-${suffix}`, status: "running", actions: ["stop"],
    }));
    mock.setTasks(activeTasks(6));
    await reloadWithFreshBackgroundUi(page, session.id);
    await expect(page.locator(".background-tasks-entry")).toContainText("6 个后台任务", { timeout: 15_000 });
    let popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("进行中 · 6");
    await expect(popover.locator(".background-task-row")).toHaveCount(6);
    await expect(popover.locator(".background-tasks-more")).toHaveCount(0);
    await page.locator(".background-tasks-entry").click();

    mock.setTasks(activeTasks(7));
    await reloadWithFreshBackgroundUi(page, session.id);
    await expect(page.locator(".background-tasks-entry")).toContainText("7 个后台任务", { timeout: 15_000 });
    popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("进行中 · 7");
    await expect(popover.locator(".background-task-row")).toHaveCount(5);
    const moreLive = popover.locator(".background-tasks-more");
    await expect(moreLive).toHaveText("显示其余 2 个");
    await moreLive.click();
    await expect(popover.locator(".background-task-row")).toHaveCount(7);
    await expect(popover.locator(".background-tasks-more")).toHaveText("收起");
    await popover.locator(".background-tasks-more").click();
    await expect(popover.locator(".background-task-row")).toHaveCount(5);

    // Ended rows fold at the same threshold and 20 terminal rows stay consistent.
    const endedTasks = (count: number) => Array.from({ length: count }, (_, index) => backgroundTaskRecord({
      id: `end-${index + 1}`, kind: "evolve", title: `结束任务-${index + 1}-${suffix}`,
      status: "completed", actions: [], summary: "generation 1",
    }));
    mock.setTasks(endedTasks(7));
    await reloadWithFreshBackgroundUi(page, session.id);
    await expect(page.locator(".background-tasks-entry")).toContainText("7 个后台任务", { timeout: 15_000 });
    popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("已结束 · 7");
    await expect(popover.locator(".background-task-row")).toHaveCount(5);
    await expect(popover.locator(".background-tasks-more")).toHaveText("显示其余 2 个");
    await popover.locator(".background-tasks-more").click();
    await expect(popover.locator(".background-task-row")).toHaveCount(7);
    await expect(popover.locator(".background-tasks-more")).toHaveText("收起");
    await page.locator(".background-tasks-entry").click();

    mock.setTasks(endedTasks(20));
    await reloadWithFreshBackgroundUi(page, session.id);
    await expect(page.locator(".background-tasks-entry")).toContainText("20 个后台任务", { timeout: 15_000 });
    popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("已结束 · 20");
    await expect(popover.locator(".background-tasks-more")).toHaveText("显示其余 15 个");
    await popover.locator(".background-tasks-more").click();
    await expect(popover.locator(".background-task-row")).toHaveCount(20);
    await page.locator(".background-tasks-entry").click();

    // Sparse, aliased, malformed and unknown items from the boundary payload.
    const startedAt = "2026-10-01T08:00:00.000Z";
    const longCommand = `echo ${"x".repeat(300)}`;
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
      { id: "pct-over", kind: "idea", title: `进度超限-${suffix}`, status: "running", progress: { percent: 150 }, startedAt, actions: ["stop"] },
      { id: "pct-neg", kind: "idea", title: `进度负值-${suffix}`, status: "running", progress: { percent: -5 }, startedAt, actions: ["stop"] },
      { id: "count-mid", kind: "idea", title: `计数进度-${suffix}`, status: "paused", progress: { current: 3, total: 10 }, startedAt, actions: ["stop"] },
      { id: "count-over", kind: "idea", title: `计数超限-${suffix}`, status: "running", progress: { current: 12, total: 10 }, startedAt, actions: ["stop"] },
      { id: "no-total", kind: "idea", title: `缺总数-${suffix}`, status: "running", progress: { current: 2 }, startedAt, actions: ["stop"] },
      { id: "exit-zero", kind: "execution", title: `零退出-${suffix}`, status: "completed", exitCode: 0, actions: [], startedAt, finishedAt: startedAt },
      { id: "exit-nonzero", kind: "execution", title: `非零退出-${suffix}`, status: "completed", exitCode: 3, actions: [], startedAt, finishedAt: startedAt },
      { id: "exit-missing", kind: "execution", title: `缺退出码-${suffix}`, status: "completed", actions: [], startedAt, finishedAt: startedAt },
      { id: "long-cmd", kind: "execution", title: longCommand, command: longCommand, shell: "bash", status: "running", actions: ["stop"], startedAt },
      { id: "no-actions", kind: "evolve", title: `无动作-${suffix}`, status: "running", startedAt },
      { id: "weird-actions", kind: "evolve", title: `非数组动作-${suffix}`, status: "running", actions: "stop", startedAt },
      { id: "mixed-actions", kind: "evolve", title: `混合动作-${suffix}`, status: "running", actions: ["pause", "stop", "unknown"], startedAt },
    ];
    mock.setTasks(malformed as unknown as BackgroundTaskRecord[]);
    await reloadWithFreshBackgroundUi(page, session.id);
    // 21 payload entries minus the unknown kind = 20 visible rows.
    await expect(page.locator(".background-tasks-entry")).toContainText("20 个后台任务", { timeout: 15_000 });
    popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("进行中 · 13");
    await expect(popover).toContainText("已结束 · 7");
    await expect(popover).not.toContainText(`未知类型-${suffix}`);
    const activeSection = popover.locator(".background-tasks-group").filter({ hasText: /进行中/ });
    await activeSection.locator(".background-tasks-more").click();
    const endedSection = popover.locator(".background-tasks-group").filter({ hasText: /已结束/ });
    await endedSection.locator(".background-tasks-group-toggle").click();
    if (await endedSection.locator(".background-tasks-more").count()) {
      await endedSection.locator(".background-tasks-more").click();
    }
    await expect(popover.locator(".background-task-row")).toHaveCount(20);

    // Sparse rows render a safe title/summary without crashing.
    const sparseExec = await expandBackgroundRow(popover, "execution:sparse-1");
    await expect(sparseExec.locator(".background-task-title")).toContainText("sparse-1");
    await expect(sparseExec).toContainText("运行中");
    const sparseEvolve = backgroundRow(popover, "evolve:sparse-2");
    await expect(sparseEvolve).toHaveClass(/is-running/);
    await expect(sparseEvolve.locator(".background-task-title")).toContainText("sparse-2");

    // Status aliases map to the normalized status classes.
    await expect(backgroundRow(popover, "evolve:alias-succeeded")).toHaveClass(/is-completed/);
    await expect(backgroundRow(popover, "evolve:alias-cancelled")).toHaveClass(/is-stopped/);
    await expect(backgroundRow(popover, "evolve:alias-timedout")).toHaveClass(/is-failed/);
    await expect(backgroundRow(popover, "evolve:alias-pausing")).toHaveClass(/is-running/);
    await expect(backgroundRow(popover, "evolve:unknown-status")).toHaveClass(/is-running/);

    // Invalid timestamps do not leak NaN.
    const badTimeRow = backgroundRow(popover, "evolve:bad-time");
    await expect(badTimeRow).toContainText(`非法时间-${suffix}`);
    await expect(page.locator("body")).not.toContainText("NaN");

    // Progress clamps to 0..100 and needs both current and total.
    const pctOver = await expandBackgroundRow(popover, "idea:pct-over");
    await expect(pctOver.locator(".background-task-progress-text")).toHaveText("100%");
    const pctNeg = await expandBackgroundRow(popover, "idea:pct-neg");
    await expect(pctNeg.locator(".background-task-progress-text")).toHaveText("0%");
    const countMid = await expandBackgroundRow(popover, "idea:count-mid");
    await expect(countMid.locator(".background-task-progress-text")).toHaveText("3 / 10 · 30%");
    const countOver = await expandBackgroundRow(popover, "idea:count-over");
    await expect(countOver.locator(".background-task-progress-text")).toHaveText("12 / 10 · 100%");
    const noTotal = await expandBackgroundRow(popover, "idea:no-total");
    await expect(noTotal.locator(".background-task-progress")).toHaveCount(0);

    // Exit codes: zero, non-zero warning and absent.
    const exitZero = backgroundRow(popover, "execution:exit-zero");
    await expect(exitZero).toContainText("exit code: 0");
    await expect(exitZero.locator(".background-task-status-mark.is-warning")).toHaveCount(0);
    const exitNonZero = backgroundRow(popover, "execution:exit-nonzero");
    await expect(exitNonZero).toContainText("exit code: 3");
    await expect(exitNonZero.locator(".background-task-status-mark.is-warning")).toHaveCount(1);
    await expect(backgroundRow(popover, "execution:exit-missing").locator(".background-task-exit")).toHaveCount(0);

    // Long command keeps its full text in the attribute and expanded details.
    const longRow = backgroundRow(popover, "execution:long-cmd");
    await expect(longRow.locator(".background-task-title")).toHaveAttribute("title", longCommand);
    const expandedLong = await expandBackgroundRow(popover, "execution:long-cmd");
    await expect(expandedLong.locator(".background-task-command")).toContainText(longCommand);

    // Only active rows whose actions array contains stop offer a stop button.
    await expect(backgroundRow(popover, "evolve:no-actions").locator(".background-task-stop")).toHaveCount(0);
    await expect(backgroundRow(popover, "evolve:weird-actions").locator(".background-task-stop")).toHaveCount(0);
    await expect(backgroundRow(popover, "evolve:mixed-actions").locator(".background-task-stop")).toHaveCount(1);
    await expect(backgroundRow(popover, "execution:exit-nonzero").locator(".background-task-stop")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("not mocked");
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-61: 后台任务展开三类详情、复制文本不串任务且清空仅本地生效", { tag: [...M14_BG_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = M14_BG_SUFFIX();
  await installClipboardRecorder(page);
  const startedAt = "2026-10-01T08:00:00.000Z";
  const finishedAt = "2026-10-01T08:00:12.000Z";
  const command = `sleep 2 && echo done-${suffix}`;
  const evolveTitle = `提升催化剂-${suffix}`;
  const evolveTarget = `进化目标-${suffix}`;
  const ideaTitle = `生成假设-${suffix}`;
  const ideaTarget = `研究目标-${suffix}`;
  const session = m14BackgroundSession({ background: { active: 1, blocked: 0, paused: 0 } as never });
  const tasks: BackgroundTaskRecord[] = [
    backgroundTaskRecord({
      id: "idea-active", kind: "idea", title: ideaTitle, status: "running",
      summary: "phase ideate · tokens 3000", startedAt, elapsedMs: 5_000,
      progress: { current: 1, total: 4, percent: 25 },
      target: { kind: "idea", id: "research-1", title: ideaTarget },
    }),
    backgroundTaskRecord({
      id: "exec-done", kind: "execution", title: command, command, shell: "shell", status: "completed",
      exitCode: 3, output: "hello-bg-output", startedAt, finishedAt, elapsedMs: 12_000,
      summary: "state completed · outcome command-failed · exit 3",
    }),
    backgroundTaskRecord({
      id: "evolve-done", kind: "evolve", title: evolveTitle, status: "completed",
      summary: "generation 5 · tokens 1200 · best score 0.91", startedAt, finishedAt, elapsedMs: 65_000,
      target: { kind: "evolve", id: "evolve-1", title: evolveTarget },
    }),
  ];
  let mock: BackgroundMock | undefined;
  try {
    mock = await installBackgroundMock(page, { session, tasks });
    await page.goto("/");
    await expect(page.locator(".background-tasks-entry")).toContainText("3 个后台任务", { timeout: 15_000 });
    const popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("进行中 · 1");
    await expect(popover).toContainText("已结束 · 2");
    await popover.locator(".background-tasks-group-toggle").click();
    await expect(popover).toContainText(evolveTitle);

    // Execution row: expanded command/output/exit code and command-only copy.
    const execExpanded = await expandBackgroundRow(popover, "execution:exec-done");
    await expect(execExpanded).toContainText(`$ ${command}`);
    await expect(execExpanded.locator(".background-task-output")).toHaveText("hello-bg-output");
    await expect(execExpanded).toContainText("exit code: 3");
    const commandCopy = execExpanded.locator(".background-task-command-row .answer-tool");
    await expect(commandCopy).toHaveAttribute("aria-label", "复制详情");
    await commandCopy.click();
    await expect(commandCopy).toHaveText("✓");
    let writes = await readClipboardWrites(page);
    expect(writes.at(-1)).toBe(command);
    expect(writes.at(-1)).not.toContain("任务 ID");
    expect(writes.at(-1)).not.toContain("状态:");
    await expect(commandCopy).not.toHaveText("✓", { timeout: 3_000 });

    // Evolve row: title/summary/progress/time and the multi-line details copy.
    const evolveExpanded = await expandBackgroundRow(popover, "evolve:evolve-done");
    await expect(evolveExpanded).toContainText(`generation 5 · tokens 1200 · best score 0.91`);
    await expect(evolveExpanded).toContainText("1 分 05 秒");
    await expect(evolveExpanded).toContainText(m14Stamp(startedAt));
    const evolveCopy = evolveExpanded.locator(".background-task-detail-actions .answer-tool");
    await evolveCopy.click();
    await expect(evolveCopy).toHaveText("✓");
    writes = await readClipboardWrites(page);
    expect(writes.at(-1)).toBe([
      `evolve 搜索 · ${evolveTitle}`,
      "状态: 已完成",
      `开始时间: ${m14Stamp(startedAt)}`,
      `结束时间: ${m14Stamp(finishedAt)}`,
      "已用时间: 1 分 05 秒",
      `关联目标: ${evolveTarget}`,
      "摘要: generation 5 · tokens 1200 · best score 0.91",
      "任务 ID: evolve-done",
    ].join("\n"));
    await expect(evolveCopy).not.toHaveText("✓", { timeout: 3_000 });

    // Idea row: details copy is scoped to this task only.
    const ideaExpanded = await expandBackgroundRow(popover, "idea:idea-active");
    await expect(ideaExpanded).toContainText("phase ideate · tokens 3000");
    await expect(ideaExpanded).toContainText("1 / 4 · 25%");
    const ideaCopy = ideaExpanded.locator(".background-task-detail-actions .answer-tool");
    await ideaCopy.click();
    await expect(ideaCopy).toHaveText("✓");
    writes = await readClipboardWrites(page);
    expect(writes.at(-1)).toBe([
      `Idea Tree 研究 · ${ideaTitle}`,
      "状态: 运行中",
      `开始时间: ${m14Stamp(startedAt)}`,
      "已用时间: 5 秒",
      `关联目标: ${ideaTarget}`,
      "摘要: phase ideate · tokens 3000",
      "进度: 1 / 4 · 25%",
      "任务 ID: idea-active",
    ].join("\n"));
    expect(writes.at(-1)).not.toContain(evolveTitle);
    expect(writes.at(-1)).not.toContain(evolveTarget);
    expect(writes.at(-1)).not.toContain("evolve-done");

    // Clearing ended rows only hides them locally; no stop/POST request is sent.
    const postsBefore = mock.requests.filter((request) => request.method === "POST").length;
    await popover.locator(".background-tasks-clear").click();
    await expect(popover).not.toContainText(/已结束/);
    await expect(backgroundRow(popover, "execution:exec-done")).toHaveCount(0);
    await expect(backgroundRow(popover, "evolve:evolve-done")).toHaveCount(0);
    await expect(backgroundRow(popover, "idea:idea-active")).toBeVisible();
    await expect(backgroundRow(popover, "idea:idea-active").locator(".background-task-stop")).toBeVisible();
    await expect(page.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 15_000 });
    expect(mock.requests.filter((request) => request.method === "POST").length).toBe(postsBefore);
    expect(mock.requests.filter((request) => request.method === "POST" && request.action === "stop")).toHaveLength(0);
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-63: 进行中到已结束实时迁移、清空不停止活动任务与入口恢复", { tag: [...M14_BG_TAGS] }, async ({ page }) => {
  test.setTimeout(90_000);
  const suffix = M14_BG_SUFFIX();
  const session = m14BackgroundSession({ background: { active: 2, blocked: 0, paused: 0 } as never });
  const tasks: BackgroundTaskRecord[] = [
    backgroundTaskRecord({ id: "x1", kind: "execution", title: `运行命令-${suffix}`, command: `sleep 60-${suffix}`, status: "running" }),
    backgroundTaskRecord({ id: "x2", kind: "evolve", title: `运行进化-${suffix}`, status: "running" }),
    backgroundTaskRecord({ id: "old-1", kind: "evolve", title: `旧结束一-${suffix}`, status: "completed" }),
    backgroundTaskRecord({ id: "old-2", kind: "evolve", title: `旧结束二-${suffix}`, status: "completed" }),
    backgroundTaskRecord({ id: "old-3", kind: "evolve", title: `旧结束三-${suffix}`, status: "completed" }),
  ];
  let mock: BackgroundMock | undefined;
  try {
    mock = await installBackgroundMock(page, { session, tasks });
    await page.goto("/");
    await expect(page.locator(".side-bg-status.is-running")).toBeVisible();
    let popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("进行中 · 2");
    await expect(popover).toContainText("已结束 · 3");

    await popover.locator(".background-tasks-clear").click();
    await expect(popover).not.toContainText(/已结束/);
    await expect(popover).toContainText("进行中 · 2");
    await expect(page.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 15_000 });

    // x1 completes during a poll: it moves into ended without stopping active x2.
    mock.updateTask("execution:x1", {
      status: "completed", actions: [], exitCode: 0, summary: "state completed · outcome succeeded · exit 0",
      finishedAt: new Date().toISOString(),
    });
    mock.updateSessionBackground({ active: 1, blocked: 0, paused: 0 });
    await expect(popover).toContainText("进行中 · 1", { timeout: 6_000 });
    await expect(popover).toContainText("已结束 · 1");
    await expect(backgroundRow(popover, "evolve:x2").locator(".background-task-stop")).toBeVisible();
    const endedSection = popover.locator(".background-tasks-group").filter({ hasText: /已结束/ });
    if (await endedSection.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
      await endedSection.locator(".background-tasks-group-toggle").click();
    }
    await expect(backgroundRow(popover, "execution:x1")).toHaveClass(/is-completed/);
    await expect(backgroundRow(popover, "execution:x1").locator(".background-task-stop")).toHaveCount(0);
    await expect(page.locator(".side-bg-status.is-running")).toBeVisible();

    // The last active row completes: ended group shows both, sidebar clears.
    mock.updateTask("evolve:x2", { status: "completed", actions: [], summary: "succeeded", finishedAt: new Date().toISOString() });
    mock.updateSessionBackground({ active: 0, blocked: 0, paused: 0 });
    await expect(popover).toContainText("已结束 · 2", { timeout: 6_000 });
    await expect(popover).not.toContainText(/进行中/);
    await expect(popover.locator(".background-task-row")).toHaveCount(2);
    await expect(page.locator(".side-bg-status")).toHaveCount(0, { timeout: 6_000 });
    await expect(page.locator(".background-tasks-entry")).toContainText("2 个后台任务", { timeout: 15_000 });

    // Clearing all ended rows removes the entry and closes the popover.
    await popover.locator(".background-tasks-clear").click();
    await expect(page.locator(".background-tasks-entry")).toHaveCount(0);
    await expect(page.locator(".background-tasks-popover")).toHaveCount(0);

    // A new active task makes the entry reappear; stop still works and moves it to ended.
    const activePosts = () => mock!.requests.filter((request) => request.method === "POST" && request.action === "stop").length;
    mock.addTask(backgroundTaskRecord({
      id: "idea-new", kind: "idea", title: `新研究-${suffix}`, status: "running",
      summary: "phase ideate", actions: ["stop"],
    }));
    mock.updateSessionBackground({ active: 1, blocked: 0, paused: 0 });
    await expect(page.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 6_000 });
    await expect(page.locator(".side-bg-status.is-running")).toBeVisible({ timeout: 6_000 });
    popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("进行中 · 1");
    const newRow = backgroundRow(popover, "idea:idea-new");
    const newStop = newRow.locator(".background-task-stop");
    await newStop.click();
    await newStop.click();
    await expect.poll(activePosts).toBe(1);
    await expect(backgroundRow(popover, "idea:idea-new")).toHaveClass(/is-stopped/);
    await expect(backgroundRow(popover, "idea:idea-new").locator(".background-task-stop")).toHaveCount(0);
    await expect(popover).toContainText("已结束 · 1");
    await expect(page.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 15_000 });
    await expect(page.locator(".side-bg-status")).toHaveCount(0, { timeout: 6_000 });
    expect(mock.requests.filter((request) => request.method === "GET").length).toBeGreaterThanOrEqual(3);
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});

test("E2E-M14-65: 后台任务展示边界、进度夹取、超长命令复制与终态上限", { tag: [...M14_BG_TAGS] }, async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = M14_BG_SUFFIX();
  await installClipboardRecorder(page);
  const session = m14BackgroundSession();
  const startedAt = "2026-10-01T08:00:00.000Z";
  const longCommand = `echo ${"y".repeat(320)}`;
  let mock: BackgroundMock | undefined;
  try {
    mock = await installBackgroundMock(page, { session, tasks: [] });
    await page.goto("/");
    await expect(page.locator(".task-head-title")).toHaveText(session.title);

    // Six active rows do not fold; seven fold.
    const makeActive = (count: number) => Array.from({ length: count }, (_, index) => backgroundTaskRecord({
      id: `fold-${index + 1}`, kind: "evolve", title: `折叠任务-${index + 1}-${suffix}`, status: "running",
      startedAt, actions: ["stop"],
    }));
    mock.setTasks(makeActive(6));
    await reloadWithFreshBackgroundUi(page, session.id);
    let popover = await openBackgroundMenu(page);
    await expect(popover.locator(".background-task-row")).toHaveCount(6);
    await expect(popover.locator(".background-tasks-more")).toHaveCount(0);
    await page.locator(".background-tasks-entry").click();

    mock.setTasks(makeActive(7));
    await reloadWithFreshBackgroundUi(page, session.id);
    popover = await openBackgroundMenu(page);
    await expect(popover.locator(".background-task-row")).toHaveCount(5);
    await expect(popover.locator(".background-tasks-more")).toHaveText("显示其余 2 个");
    await popover.locator(".background-tasks-more").click();
    await expect(popover.locator(".background-task-row")).toHaveCount(7);
    await expect(popover.locator(".background-tasks-more")).toHaveText("收起");
    await page.locator(".background-tasks-entry").click();

    // Prepared boundary rows for display rules.
    const boundary: BackgroundTaskRecord[] = [
      backgroundTaskRecord({
        id: "pct-high", kind: "idea", title: `进度高-${suffix}`, status: "running", startedAt,
        progress: { percent: 150 }, actions: ["stop"],
      }),
      backgroundTaskRecord({
        id: "pct-low", kind: "idea", title: `进度低-${suffix}`, status: "running", startedAt,
        progress: { percent: -5 }, actions: ["stop"],
      }),
      backgroundTaskRecord({
        id: "pct-count", kind: "idea", title: `进度计数-${suffix}`, status: "running", startedAt,
        progress: { current: 3, total: 10 }, actions: ["stop"],
      }),
      backgroundTaskRecord({
        id: "pct-over", kind: "idea", title: `进度超总数-${suffix}`, status: "running", startedAt,
        progress: { current: 10, total: 5 }, actions: ["stop"],
      }),
      backgroundTaskRecord({
        id: "bad-time", kind: "evolve", title: `非法时间-${suffix}`, status: "completed",
        startedAt: "invalid", finishedAt: "invalid", elapsedMs: Number.NaN, actions: [],
      }),
      backgroundTaskRecord({
        id: "exit-0", kind: "execution", title: `退出零-${suffix}`, status: "completed", exitCode: 0,
        startedAt, finishedAt: startedAt, actions: [],
      }),
      backgroundTaskRecord({
        id: "exit-2", kind: "execution", title: `退出非零-${suffix}`, status: "completed", exitCode: 2,
        startedAt, finishedAt: startedAt, actions: [],
      }),
      backgroundTaskRecord({
        id: "exit-none", kind: "execution", title: `退出缺失-${suffix}`, status: "completed",
        startedAt, finishedAt: startedAt, actions: [],
      }),
      backgroundTaskRecord({
        id: "long-cmd", kind: "execution", title: longCommand, command: longCommand, shell: "bash",
        status: "running", startedAt, actions: ["stop"],
      }),
      backgroundTaskRecord({
        id: "no-action", kind: "evolve", title: `无停止动作-${suffix}`, status: "running", startedAt, actions: [],
      }),
      backgroundTaskRecord({
        id: "unknown-action", kind: "evolve", title: `未知动作-${suffix}`, status: "running", startedAt, actions: ["cancel", "unknown"],
      }),
      { ...backgroundTaskRecord({ id: "bad-kind", kind: "mystery", title: `未知类型-${suffix}`, status: "running", startedAt }), detailRef: { kind: "mystery", id: "bad-kind" } },
    ];
    mock.setTasks(boundary);
    await reloadWithFreshBackgroundUi(page, session.id);
    await expect(page.locator(".background-tasks-entry")).toContainText("11 个后台任务", { timeout: 15_000 });
    popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("进行中 · 7");
    await expect(popover).toContainText("已结束 · 4");
    await expect(popover).not.toContainText(`未知类型-${suffix}`);
    const activeSection = popover.locator(".background-tasks-group").filter({ hasText: /进行中/ });
    await activeSection.locator(".background-tasks-more").click();
    const endedSection = popover.locator(".background-tasks-group").filter({ hasText: /已结束/ });
    if (await endedSection.locator(".background-tasks-group-toggle").getAttribute("aria-expanded") === "false") {
      await endedSection.locator(".background-tasks-group-toggle").click();
    }

    // Progress values are clamped to 0..100.
    const high = await expandBackgroundRow(popover, "idea:pct-high");
    await expect(high.locator(".background-task-progress-text")).toHaveText("100%");
    const low = await expandBackgroundRow(popover, "idea:pct-low");
    await expect(low.locator(".background-task-progress-text")).toHaveText("0%");
    const count = await expandBackgroundRow(popover, "idea:pct-count");
    await expect(count.locator(".background-task-progress-text")).toHaveText("3 / 10 · 30%");
    const over = await expandBackgroundRow(popover, "idea:pct-over");
    await expect(over.locator(".background-task-progress-text")).toHaveText("10 / 5 · 100%");

    // Invalid times and NaN duration fall back to the missing marker, never NaN.
    const badTime = await expandBackgroundRow(popover, "evolve:bad-time");
    await expect(badTime).not.toContainText("NaN");
    await expect(badTime).not.toContainText("Invalid Date");
    await expect(page.locator("body")).not.toContainText("NaN");

    // Exit code zero/absent have no warning; non-zero gets the warning mark.
    const exitZero = backgroundRow(popover, "execution:exit-0");
    await expect(exitZero).toContainText("exit code: 0");
    await expect(exitZero.locator(".background-task-status-mark.is-warning")).toHaveCount(0);
    const exitNonZero = backgroundRow(popover, "execution:exit-2");
    await expect(exitNonZero).toContainText("exit code: 2");
    await expect(exitNonZero.locator(".background-task-status-mark.is-warning")).toHaveCount(1);
    await expect(backgroundRow(popover, "execution:exit-none").locator(".background-task-exit")).toHaveCount(0);

    // Long command overflows with the full text kept and copied verbatim.
    const longRow = backgroundRow(popover, "execution:long-cmd");
    await expect(longRow.locator(".background-task-title.is-overflowing")).toHaveCount(1);
    await expect(longRow.locator(".background-task-title")).toHaveAttribute("title", longCommand);
    const expandedLong = await expandBackgroundRow(popover, "execution:long-cmd");
    await expect(expandedLong.locator(".background-task-command")).toContainText(longCommand);
    const copy = expandedLong.locator(".background-task-command-row .answer-tool");
    await copy.click();
    await expect(copy).toHaveText("✓");
    expect((await readClipboardWrites(page)).at(-1)).toBe(longCommand);

    // Actions boundary: unknown/absent/non-array actions never draw a stop button.
    await expect(backgroundRow(popover, "evolve:no-action").locator(".background-task-stop")).toHaveCount(0);
    await expect(backgroundRow(popover, "evolve:unknown-action").locator(".background-task-stop")).toHaveCount(0);
    await expect(backgroundRow(popover, "execution:exit-2").locator(".background-task-stop")).toHaveCount(0);
    await expect(backgroundRow(popover, "idea:pct-high").locator(".background-task-stop")).toHaveCount(1);
    await page.locator(".background-tasks-entry").click();

    // Terminal 20-row cap shown by the API renders consistently.
    const twenty = Array.from({ length: 20 }, (_, index) => backgroundTaskRecord({
      id: `term-${index + 1}`, kind: "evolve", title: `终态任务-${index + 1}-${suffix}`, status: "completed",
      startedAt, actions: [],
    }));
    mock.setTasks(twenty);
    await reloadWithFreshBackgroundUi(page, session.id);
    await expect(page.locator(".background-tasks-entry")).toContainText("20 个后台任务", { timeout: 15_000 });
    popover = await openBackgroundMenu(page);
    await expect(popover).toContainText("已结束 · 20");
    await expect(popover.locator(".background-tasks-more")).toHaveText("显示其余 15 个");
    await popover.locator(".background-tasks-more").click();
    await expect(popover.locator(".background-task-row")).toHaveCount(20);
    await page.locator(".background-tasks-entry").click();

    // A malformed list body with sparse entries renders only valid rows.
    mock.listHandler = () => ({
      status: 200,
      body: {
        counts: { active: 1, blocked: 0, paused: 0, completed: 1 },
        tasks: [
          null,
          42,
          { id: "", kind: "execution", title: "缺少 ID", status: "running", actions: ["stop"] },
          backgroundTaskRecord({ id: "valid", kind: "evolve", title: `合法任务-${suffix}`, status: "running", actions: ["stop"] }),
        ],
      },
    });
    await reloadWithFreshBackgroundUi(page, session.id);
    await expect(page.locator(".background-tasks-entry")).toContainText("1 个后台任务", { timeout: 15_000 });
    popover = await openBackgroundMenu(page);
    await expect(popover).toContainText(`合法任务-${suffix}`);
    await expect(popover.locator(".background-task-row")).toHaveCount(1);
    await expect(page.locator("body")).not.toContainText("缺少 ID");
    await expect(page.locator("body")).not.toContainText("not mocked");
    mock.listHandler = undefined;
    expect(mock!.routeHits()).toBeGreaterThanOrEqual(1);
  } finally {
    await mock?.dispose();
  }
});
