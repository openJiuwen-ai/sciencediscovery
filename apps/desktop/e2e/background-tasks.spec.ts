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
    await expect(sparseEvolve).toHaveClass(/is-queued/);
    await expect(sparseEvolve).toContainText("排队中");
    await expect(sparseEvolve.locator(".background-task-elapsed")).toHaveCount(0);
    await expect(sparseEvolve.locator(".background-task-stop")).toHaveCount(1);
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
