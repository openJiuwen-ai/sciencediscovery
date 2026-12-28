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
 * Purpose: Exercise trajectory paging, special row kinds, live-to-final lifecycle and boundary inputs against the deterministic API fixture (E2E-M07-26, E2E-M07-27, E2E-M07-29, E2E-M07-30).
 * Steps:
 *   1. Open a 45-request main ledger with a 25-request sub-agent; page earlier requests from the timeline and the gap, then load the sub-agent's earlier page and verify no duplicates or gaps (E2E-M07-26).
 *   2. Open the empty, untimed, warning, MCP, client-origin, compacted/trimmed and update sessions and read their rows and inspector (E2E-M07-27).
 *   3. Run a live session: append on poll, update the selected row, stop on completion with a final read, manual refresh, view/session switches and a sub-agent retry (E2E-M07-29).
 *   4. Inspect a 20k-truncated raw detail, a 404 detail, a result fallback, an unreadable update predecessor, search misses/earlier hits and malformed rows (E2E-M07-30).
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only
 * OtherExternal: none
 * Credentials: fixture access token only
 * CostSideEffects: isolated browser state only
 */
import { expect, test, type Page } from "@playwright/test";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSessionWithTranscript,
  type JsonRecord,
  type MockOptions,
} from "./fixtures.js";

const TIME = (offsetSeconds: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, offsetSeconds)).toISOString();

function mainAgent(sessionId: string): string {
  return `main:${sessionId}`;
}

async function openBoard(page: Page, sessionTitle: string): Promise<void> {
  const head = page.locator(".task-head-title");
  if (!(await head.isVisible().catch(() => false)) || await head.textContent() !== sessionTitle) {
    await page.locator(".side-session-name", { hasText: sessionTitle }).click();
  }
  await expect(head).toHaveText(sessionTitle);
  const toggle = page.locator(".view-toggle");
  if (await toggle.getByRole("button", { name: "轨迹" }).getAttribute("aria-pressed") !== "true") {
    await toggle.getByRole("button", { name: "轨迹" }).click();
  }
  await expect(page.locator(".trajectory")).toBeVisible();
}

async function collectRequestLabels(page: Page, rowSelector: string): Promise<string[]> {
  const list = page.locator(".trajectory-list");
  const labels = new Set<string>();
  const add = async () => {
    for (const label of await list.locator(`${rowSelector} .trajectory-request-dot`).evaluateAll((nodes) => (
      nodes.map((node) => node.getAttribute("aria-label") ?? "")
    ))) {
      if (label !== "") labels.add(label);
    }
  };
  for (const step of [0, 0.25, 0.5, 0.75, 1]) {
    await list.evaluate((element, ratio) => {
      element.scrollTop = (element.scrollHeight - element.clientHeight) * ratio;
      element.dispatchEvent(new Event("scroll"));
    }, step);
    await page.waitForTimeout(150);
    await add();
  }
  return [...labels];
}

function requestRow(id: string, agentId: string, text: string, extra: JsonRecord = {}): JsonRecord {
  return {
    id,
    agentId,
    first: false,
    messageCount: 1,
    rows: [{ kind: "user", position: 0, text }],
    systemPrompt: `系统提示词 ${id}`,
    toolCount: 1,
    turn: 1,
    ...extra,
  };
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1280 });
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("E2E-M07-26 paging 45 requests and a 25-request sub-agent loads every page once without gaps or duplicates", async ({ page }) => {
  test.setTimeout(90_000);
  const SESSION = "session-page";
  const TITLE = "分页轨迹";
  const main = mainAgent(SESSION);
  const child = "subagent:child";
  const entries: JsonRecord[] = [];
  const requests: JsonRecord[] = [];
  const total = 45;
  const subTotal = 25;
  for (let index = 1; index <= total; index += 1) {
    const contextId = `context:r${index}`;
    entries.push({
      agentId: main, contextId, eventType: "context.captured", id: `entry-in-${index}`, kind: "input",
      label: "context.captured", timestamp: TIME(index * 2), turn: 1,
    });
    entries.push({
      agentId: main, contextId, eventType: "model.completed", id: `entry-ans-${index}`, kind: "output",
      label: "model.completed", preview: `回答 ${index}`, timestamp: TIME(index * 2 + 1), turn: 1,
    });
    requests.push(requestRow(contextId, main, `提示 ${index}`, { first: index === 1, turn: 1 }));
  }
  entries.push({
    agentId: main, callId: "call-task", contextId: `context:r${total}`, eventType: "tool.started",
    id: "entry-task", kind: "tool", label: "task", preview: 'task {"description":"核查"}',
    requestExecutionId: "run-1", runId: "run-1", timestamp: TIME(total * 2 + 2), turn: 1,
  });
  entries.push({
    agentId: main, callId: "call-task", contextId: `context:r${total}`, eventType: "tool.completed",
    id: "entry-task-result", kind: "tool", label: "task", resultPreview: "完成",
    requestExecutionId: "run-1", runId: "run-1", timestamp: TIME(total * 2 + 3), turn: 1,
  });
  for (let index = 1; index <= subTotal; index += 1) {
    const contextId = `context:sub${index}`;
    entries.push({
      agentId: child, contextId, eventType: "context.captured", id: `entry-sub-in-${index}`, kind: "input",
      label: "context.captured", timestamp: TIME(index + 200), turn: 1,
    });
    entries.push({
      agentId: child, contextId, eventType: "model.completed", id: `entry-sub-ans-${index}`, kind: "output",
      label: "model.completed", preview: `子回答 ${index}`, timestamp: TIME(index + 201), turn: 1,
    });
    requests.push(requestRow(contextId, child, `子提示 ${index}`, { first: index === 1, turn: 1 }));
  }
  const index = {
    agents: [
      { id: main, label: "Main Agent" },
      { id: child, label: "核查子任务", parentId: main, parentRunId: "run-1" },
    ],
    capturedAt: TIME(1000),
    entries,
    schemaVersion: 1,
    sessionId: SESSION,
    warnings: [],
  };
  const inputCalls: string[][] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === `/api/sessions/${SESSION}/trajectory/input-rows`) {
      const ids = url.searchParams.getAll("ids").flatMap((value) => value.split(",")).filter((value) => value !== "");
      inputCalls.push(ids);
    }
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await installMockApi(page, {
    sessions: [makeSessionWithTranscript({ id: SESSION, title: TITLE })],
    trajectoryFramesBySession: { [SESSION]: [index] },
    trajectoryRequestsBySession: { [SESSION]: requests },
  });
  await page.goto("/");
  await openBoard(page, TITLE);
  const board = page.locator(".trajectory");

  // Initial window: the newest 20 plus the first request as the header.
  await expect(board.locator(".trajectory-summary")).toHaveText(`1 轮 · ${total + 2} 条记录 · 2 个 Agent`);
  await expect(board.locator(".trajectory-gap")).toContainText(`还有 ${total - 20} 个更早的请求未加载`);
  expect(inputCalls).toHaveLength(1);
  expect(inputCalls[0]).toHaveLength(21);
  expect(new Set(inputCalls[0]).size).toBe(21);
  expect(inputCalls[0]).toContain("context:r1");
  expect(inputCalls[0]).toContain(`context:r${total}`);
  await expect(board).toContainText("回答 26");
  await expect(board).not.toContainText("回答 25");

  // The timeline's … loads the earlier page without repeating any id.
  const earlierButton = board.locator(".trajectory-timeline-earlier");
  await expect(earlierButton).toBeVisible();
  await earlierButton.click();
  await expect(board.locator(".trajectory-gap")).toContainText("还有 5 个更早的请求未加载");
  expect(inputCalls).toHaveLength(2);
  expect(inputCalls[1]).toHaveLength(20);
  expect(new Set(inputCalls[1]).size).toBe(20);
  expect(inputCalls[1]).toEqual(Array.from({ length: 20 }, (_, index) => `context:r${index + 6}`));

  // The gap button loads the last page and removes the gap and timeline control.
  await board.locator(".trajectory-gap button").click();
  await expect(board.locator(".trajectory-gap")).toHaveCount(0);
  await expect(board.locator(".trajectory-timeline-earlier")).toHaveCount(0);
  expect(inputCalls).toHaveLength(3);
  expect(inputCalls[2]).toEqual(["context:r1", "context:r2", "context:r3", "context:r4", "context:r5"]);
  for (const ids of inputCalls) {
    expect(ids.length).toBeLessThanOrEqual(40);
    expect(new Set(ids).size).toBe(ids.length);
  }
  const called = new Set(inputCalls.flat());
  expect(called.size).toBe(total);
  for (let index = 1; index <= total; index += 1) expect(called.has(`context:r${index}`)).toBe(true);

  // Every request dot is on the board exactly once and in order.
  const labels = await collectRequestLabels(page, ".trajectory-row:not(.trajectory-sub-row)");
  const expected = Array.from({ length: total }, (_, index) => `请求 ${index + 1}，查看本次调用的完整快照`);
  expect(labels).toEqual(expected);

  // Expand the sub-agent: its first page loads 20 + 1, the earlier control
  // loads the rest, and no main page is requested again.
  const callsBeforeSub = inputCalls.length;
  const list = board.locator(".trajectory-list");
  await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(board.locator(".trajectory-expand")).toBeVisible();
  await board.locator(".trajectory-expand").click();
  await expect(board.locator(".trajectory-subagent-title")).toContainText("核查子任务");
  await expect.poll(() => inputCalls.length).toBe(callsBeforeSub + 1);
  expect(inputCalls[callsBeforeSub]).toHaveLength(21);
  expect(new Set(inputCalls[callsBeforeSub]).size).toBe(21);
  expect(inputCalls[callsBeforeSub]).toContain("context:sub1");
  expect(inputCalls[callsBeforeSub]).toContain(`context:sub${subTotal}`);
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll"));
  });
  const subEarlier = board.locator(".trajectory-sub-row").filter({ hasText: "加载更早的记录" });
  await expect(subEarlier).toBeVisible();
  await subEarlier.getByRole("button", { name: "加载更早的记录" }).click();
  await expect(subEarlier).toHaveCount(0);
  expect(inputCalls).toHaveLength(callsBeforeSub + 2);
  expect(inputCalls[callsBeforeSub + 1]).toEqual([
    "context:sub2", "context:sub3", "context:sub4", "context:sub5",
  ]);
  expect(inputCalls.slice(callsBeforeSub).flat().every((id) => id.startsWith("context:sub"))).toBe(true);
  const subLabels = await collectRequestLabels(page, ".trajectory-sub-row");
  expect(subLabels).toEqual(Array.from({ length: subTotal }, (_, index) => `请求 ${index + 1}，查看本次调用的完整快照`));
  expect(pageErrors).toEqual([]);
});

test("E2E-M07-27 empty, untimed, warning, MCP, continuation, compacted/trimmed and update rows render their own contracts", async ({ page }) => {
  test.setTimeout(90_000);
  const EMPTY = "s-empty";
  const UNTIMED = "s-untimed";
  const WARN = "s-warn";
  const SPECIAL = "s-special";
  const mainOf = (sessionId: string) => mainAgent(sessionId);
  const emptyIndex = (sessionId: string) => ({
    agents: [{ id: mainOf(sessionId), label: "Main" }],
    capturedAt: TIME(10), entries: [], schemaVersion: 1, sessionId, warnings: [],
  });
  const untimedMain = mainOf(UNTIMED);
  const untimedIndex = {
    agents: [{ id: untimedMain, label: "Main" }],
    capturedAt: TIME(10),
    entries: [],
    schemaVersion: 1,
    sessionId: UNTIMED,
    untimedEntries: [
      {
        agentId: untimedMain, contextId: "context:ut", eventType: "context.captured", id: "ut-in",
        kind: "input", label: "context.captured", timestamp: null,
      },
      {
        agentId: untimedMain, contextId: "context:ut", eventType: "tool.started", id: "ut-tool",
        kind: "tool", label: "offline_tool", timestamp: null, preview: "offline_tool run",
      },
    ],
    warnings: [],
  };
  const warnMain = mainOf(WARN);
  const warnIndex = {
    agents: [{ id: warnMain, label: "Main" }],
    capturedAt: TIME(10),
    entries: [
      {
        agentId: warnMain, contextId: "context:w", eventType: "context.captured", id: "w-in",
        kind: "input", label: "context.captured", timestamp: TIME(1), turn: 1,
      },
      {
        agentId: warnMain, contextId: "context:w", eventType: "model.completed", id: "w-ans",
        kind: "output", label: "model.completed", preview: "带警告的回答", timestamp: TIME(2), turn: 1,
      },
    ],
    schemaVersion: 1,
    sessionId: WARN,
    warnings: ["轨迹记录达到事件预算，较早的事件已被省略。", "部分事件缺少序列号。"],
  };
  const specialMain = mainOf(SPECIAL);
  const mcpEntry = {
    agentId: specialMain, callId: "call-mcp", contextId: "context:one", eventType: "mcp.invocation",
    id: "m1", kind: "mcp", label: "web_search", preview: 'web_search {"q":"methane"}',
    resultPreview: "3 results", timestamp: TIME(5), turn: 1,
  };
  const assistantEntry = {
    agentId: specialMain, contextId: "context:one", eventType: "model.completed", id: "a1",
    kind: "output", label: "model.completed", preview: "主回答", timestamp: TIME(3), turn: 1,
    usage: { input: 10, output: 20, reasoning: 5 },
  };
  const specialIndex = {
    agents: [{ id: specialMain, label: "Main" }],
    capturedAt: TIME(10),
    entries: [
      {
        agentId: specialMain, contextId: "context:one", eventType: "context.captured", id: "in1",
        kind: "input", label: "context.captured", timestamp: TIME(0), turn: 1,
      },
      assistantEntry,
      mcpEntry,
      {
        agentId: specialMain, contextId: "context:one", eventType: "context.captured", id: "upd1",
        kind: "input", label: "context.captured", timestamp: TIME(8), turn: 1,
      },
    ],
    schemaVersion: 1,
    sessionId: SPECIAL,
    warnings: [],
  };
  const specialRequests = [{
    id: "context:one", agentId: specialMain, first: true, turn: 1, systemChanged: true, toolsChanged: true,
    previousEntryId: "prev-entry", entryId: "in1", messageCount: 5, toolCount: 2,
    systemPrompt: "新的系统提示词",
    rows: [
      { kind: "user", position: 0, text: "自动继续", clientOrigin: "auto_continue" },
      { kind: "user", position: 1, text: "普通问题" },
      { kind: "context", position: 2, source: "durable:plan", text: "计划上下文" },
      { kind: "compacted", messages: 12, pruned: 3, text: "被压缩的摘要" },
      { kind: "trimmed", messages: 2, pruned: 1 },
    ],
  }];
  const details: Record<string, unknown> = {
    "in1": {
      context: { input: { systemPrompt: "新的系统提示词", tools: [{ name: "run_shell" }] } },
      entry: specialIndex.entries[0],
      value: {},
    },
    "prev-entry": {
      context: { input: { systemPrompt: "旧的系统提示词", tools: [{ name: "old_tool" }] } },
      entry: { id: "prev-entry" },
      value: {},
    },
    "m1": {
      context: { input: {} },
      entry: mcpEntry,
      value: { trace: { args: { q: "methane" }, name: "web_search", output: "3 results" } },
    },
  };
  await installMockApi(page, {
    sessions: [
      makeSessionWithTranscript({ id: EMPTY, title: "空轨迹" }),
      makeSessionWithTranscript({ id: UNTIMED, title: "无时间轨迹" }),
      makeSessionWithTranscript({ id: WARN, title: "有警告轨迹" }),
      makeSessionWithTranscript({ id: SPECIAL, title: "特殊行轨迹" }),
    ],
    trajectoryDetailsBySession: { [SPECIAL]: details },
    trajectoryFramesBySession: {
      [EMPTY]: [emptyIndex(EMPTY)],
      [UNTIMED]: [untimedIndex],
      [WARN]: [warnIndex],
      [SPECIAL]: [specialIndex],
    },
    trajectoryRequestsBySession: {
      [UNTIMED]: [{
        id: "context:ut", agentId: untimedMain, first: true, messageCount: 1, systemPrompt: "无时间系统提示",
        rows: [{ kind: "user", position: 0, text: "无时间用户输入" }], toolCount: 1,
      }],
      [WARN]: [{
        id: "context:w", agentId: warnMain, first: true, turn: 1, messageCount: 1, systemPrompt: "警告系统提示",
        rows: [{ kind: "user", position: 0, text: "警告用户输入" }], toolCount: 1,
      }],
      [SPECIAL]: specialRequests,
    },
  });
  await page.goto("/");

  // Empty session.
  await openBoard(page, "空轨迹");
  let board = page.locator(".trajectory");
  await expect(board.locator(".trajectory-state")).toHaveText("这个会话还没有轨迹。运行一次任务后再来看。");
  await expect(board.locator(".trajectory-row")).toHaveCount(0);
  await expect(board.locator(".trajectory-timeline")).toHaveCount(0);

  // Untimed session: notice, 无时间记录 group, dash times, no timeline.
  await openBoard(page, "无时间轨迹");
  board = page.locator(".trajectory");
  await expect(board.locator(".trajectory-notice").filter({ hasText: "这些记录没有可靠时间，按记录顺序显示。" })).toBeVisible();
  await expect(board.locator(".trajectory-turn")).toHaveText(/无时间记录/u);
  await expect(board.locator(".trajectory-row[data-kind='user']")).toContainText("无时间用户输入");
  await expect(board.locator(".trajectory-row[data-kind='tool']")).toContainText("offline_tool");
  for (const cell of await board.locator(".trajectory-time").all()) await expect(cell).toHaveText("—");
  await expect(board.locator(".trajectory-timeline")).toHaveCount(0);

  // Warnings fold closed by default and list every notice when opened.
  await openBoard(page, "有警告轨迹");
  board = page.locator(".trajectory");
  const warnings = board.locator("details.trajectory-warnings");
  await expect(warnings.locator("summary")).toHaveText("记录完整性说明（2）");
  expect(await warnings.evaluate((element) => element.hasAttribute("open"))).toBe(false);
  await warnings.locator("summary").click();
  expect(await warnings.evaluate((element) => element.hasAttribute("open"))).toBe(true);
  await expect(warnings.locator("li")).toHaveText([
    "轨迹记录达到事件预算，较早的事件已被省略。",
    "部分事件缺少序列号。",
  ]);

  // Special rows: continuation vs user, context source, compacted, trimmed and update.
  await openBoard(page, "特殊行轨迹");
  board = page.locator(".trajectory");
  await expect(board.locator(".trajectory-summary")).toHaveText("1 轮 · 2 条记录 · 1 个 Agent");
  const userRows = board.locator(".trajectory-row[data-kind='user']");
  await expect(userRows.locator(".trajectory-kind")).toHaveText(["客户端自动续跑", "用户"]);
  await expect(userRows.nth(0)).toContainText("自动继续");
  await expect(userRows.nth(1)).toContainText("普通问题");
  const contextRow = board.locator(".trajectory-row[data-kind='context']").filter({ hasText: "持久状态" });
  await expect(contextRow).toContainText("持久状态 · plan");
  const compactedRow = board.locator(".trajectory-row[data-kind='compacted']");
  await expect(compactedRow).toContainText("上下文已压缩 · 合并 12 条消息 · 裁剪 3 条工具结果");
  await expect(compactedRow).toContainText("被压缩的摘要");
  const trimmedRow = board.locator(".trajectory-row[data-kind='trimmed']");
  await expect(trimmedRow).toContainText("较早的历史记录已变化 · 移出 2 条消息 · 裁剪 1 条工具结果");
  const updateRow = board.locator(".trajectory-row[data-kind='update']");
  await expect(updateRow.locator(".trajectory-kind")).toHaveText("更新");
  await expect(updateRow).toContainText("系统提示词已更新 · 工具定义已更新");
  await updateRow.click();
  const inspector = board.locator(".trajectory-inspector");
  await expect(inspector).toBeVisible();
  await inspector.getByRole("tab", { name: "更新" }).click();
  await expect(inspector).toContainText("更新前");
  await expect(inspector).toContainText("旧的系统提示词");
  await expect(inspector).toContainText("新的系统提示词");
  await expect(inspector).toContainText("− old_tool");
  await expect(inspector).toContainText("+ run_shell");

  // MCP rows are their own kind and open the recorded detail without fabricated content.
  const mcpRow = board.locator(".trajectory-row[data-kind='mcp']");
  await expect(mcpRow).toHaveCount(1);
  await expect(mcpRow.locator(".trajectory-kind")).toHaveText("MCP");
  await expect(mcpRow).toContainText('web_search {"q":"methane"} → 3 results');
  await mcpRow.click();
  await expect(inspector).toHaveAttribute("data-row-kind", "mcp");
  await expect(inspector.getByRole("tab")).toHaveText(["概述", "原始 JSON"]);
  await inspector.getByRole("tab", { name: "原始 JSON" }).click();
  await expect(inspector.locator(".trajectory-raw")).toContainText("web_search");
  await expect(inspector.locator(".trajectory-raw")).toContainText("3 results");

  // Folds: 轮次 hides the turn rows, searching overrides folds, 调用 is disabled without tool calls.
  const turns = board.getByRole("button", { name: "轮次", exact: true });
  await turns.click();
  await expect(board.locator(".trajectory-row[data-kind='user']")).toHaveCount(0);
  await expect(board.locator(".trajectory-turn")).toContainText("第 1 轮");
  await turns.click();
  await expect(board.locator(".trajectory-row[data-kind='user']")).toHaveCount(2);
  await expect(board.getByRole("button", { name: "调用", exact: true })).toBeDisabled();
});

test("E2E-M07-30 boundaries: 20k raw truncation, missing detail, result fallback, unreadable update predecessor, search and malformed rows", async ({ page }) => {
  test.setTimeout(90_000);
  const SESSION = "s-bound";
  const TITLE = "边界轨迹";
  const main = mainAgent(SESSION);
  const entries: JsonRecord[] = [
    {
      agentId: main, contextId: "context:r1", eventType: "context.captured", id: "entry-in-1",
      kind: "input", label: "context.captured", timestamp: TIME(0), turn: 1,
    },
  ];
  const extraEntries: JsonRecord[] = [
    {
      agentId: main, callId: "call-tool", contextId: "context:r6", eventType: "tool.started",
      id: "entry-tool-1", kind: "tool", label: "run_shell", preview: 'run_shell {"command":"echo ok"}',
      resultPreview: "预览结果文本", timestamp: TIME(1), turn: 1,
    },
    {
      agentId: main, callId: "call-tool", contextId: "context:r6", eventType: "tool.completed",
      id: "entry-result-missing", kind: "tool", label: "run_shell", resultPreview: "预览结果文本",
      timestamp: TIME(2), turn: 1,
    },
    {
      agentId: main, contextId: "context:r6", eventType: "model.completed", id: "entry-missing-detail",
      kind: "output", label: "model.completed", preview: "缺少详情的回答", timestamp: TIME(3), turn: 1,
    },
    {
      agentId: main, contextId: "context:r6", eventType: "tool.started", id: "entry-weird",
      kind: "tool", label: "", preview: "", timestamp: TIME(4), turn: 1,
    },
    {
      agentId: main, contextId: "context:r6", eventType: "tool.started", id: "entry-long",
      kind: "tool", label: "x".repeat(300), preview: `long-label-${"y".repeat(400)}`, timestamp: TIME(5), turn: 1,
    },
  ];
  const requests: JsonRecord[] = [
    {
      id: "context:r1", agentId: main, first: true, turn: 1,
      messageCount: 1, toolCount: 1, systemPrompt: "边界提示",
      rows: [{ kind: "user", position: 0, text: "边界问题" }],
    },
  ];
  for (let index = 2; index <= 25; index += 1) {
    entries.push({
      agentId: main, contextId: `context:r${index}`, eventType: "context.captured", id: `entry-in-${index}`,
      kind: "input", label: "context.captured", timestamp: TIME(index * 2), turn: 1,
    });
    entries.push({
      agentId: main, contextId: `context:r${index}`, eventType: "model.completed", id: `entry-ans-${index}`,
      kind: "output", label: "model.completed", preview: index === 2 ? "earlier-page-marker" : `回答 ${index}`,
      timestamp: TIME(index * 2 + 1), turn: 1,
    });
    requests.push(requestRow(`context:r${index}`, main, index === 2 ? "earlier-page-marker" : `问题 ${index}`, index === 6
      ? { entryId: "entry-in-6", previousEntryId: "missing-prev", systemChanged: true, toolsChanged: true, turn: 1 }
      : { turn: 1 }));
  }
  entries.push(...extraEntries);
  // One untimed malformed record still renders safely under the untimed group.
  const untimedEntry = {
    agentId: main, eventType: "tool.started", id: "entry-notime",
    kind: "tool", label: "no_time_tool", timestamp: null, turn: 1, preview: "no_time_tool run",
  };
  const index = {
    agents: [{ id: main, label: "Main" }],
    capturedAt: TIME(100),
    entries,
    schemaVersion: 1,
    sessionId: SESSION,
    untimedEntries: [untimedEntry],
    warnings: [],
  };
  const large = "A".repeat(30_000);
  const details: Record<string, unknown> = {
    "entry-in-1": {
      context: { input: { big: large, tools: [] } },
      entry: entries[0],
      value: {},
    },
    "entry-in-6": {
      context: { input: { systemPrompt: "边界提示", tools: [] } },
      entry: entries.find((entry) => entry.id === "entry-in-6"),
      value: {},
    },
    "entry-tool-1": {
      context: { input: { tools: [{ name: "run_shell" }] } },
      entry: entries[1],
      value: { trace: { args: { command: "echo ok" }, name: "run_shell" } },
    },
    "entry-in-2": {
      context: { input: { history: [] } },
      entry: entries.find((entry) => entry.id === "entry-in-2"),
      value: {},
    },
  };
  await installMockApi(page, {
    sessions: [makeSessionWithTranscript({ id: SESSION, title: TITLE })],
    trajectoryDetailsBySession: { [SESSION]: details },
    trajectoryFramesBySession: { [SESSION]: [index] },
    trajectoryRequestsBySession: { [SESSION]: requests },
  });
  await page.goto("/");
  await openBoard(page, TITLE);
  const board = page.locator(".trajectory");
  const inspector = board.locator(".trajectory-inspector");

  // Untimed notice is on screen before any paging.
  await expect(board.locator(".trajectory-notice").filter({ hasText: "这些记录没有可靠时间，按记录顺序显示。" })).toBeVisible();

  // Search: a hit in an unloaded earlier page, then loading it; after the
  // gap is filled a non-matching query shows the empty-search state.
  const search = board.getByRole("searchbox");
  await search.fill("earlier-page-marker");
  const gapButton = board.locator(".trajectory-gap button");
  await expect(gapButton).toBeVisible();
  await gapButton.click();
  await expect(board.locator(".trajectory-gap")).toHaveCount(0);
  await expect(board.locator(".trajectory-row[data-kind='assistant']").filter({ hasText: "earlier-page-marker" })).toHaveCount(1);
  await search.fill("完全没有匹配的词");
  await expect(board.locator(".trajectory-state")).toHaveText("没有匹配的记录。");
  await search.fill("");

  // The untimed malformed record renders at the end of the ledger with a dash.
  const list = board.locator(".trajectory-list");
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect(board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "no_time_tool" }).locator(".trajectory-time")).toHaveText("—");
  await expect(board.locator(".trajectory-row[data-kind='assistant']").filter({ hasText: "回答 25" })).toHaveCount(1);

  // Raw JSON over 20,000 characters is truncated with a control to show all.
  await list.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll"));
  });
  const requestDot = board.locator(".trajectory-request-dot").first();
  await requestDot.click();
  await inspector.getByRole("tab", { name: "原始 JSON" }).click();
  const raw = inspector.locator(".trajectory-raw");
  await expect(raw).toBeVisible();
  const rawText = await raw.textContent();
  expect(rawText!.length).toBeLessThan(21_000);
  expect(rawText!.endsWith("\n…")).toBe(true);
  const showAll = inspector.getByRole("button", { name: "显示全部" });
  await expect(showAll).toBeVisible();
  await showAll.click();
  await expect(inspector.getByRole("button", { name: "收起" })).toBeVisible();
  const fullText = await raw.textContent();
  expect(fullText!.length).toBeGreaterThan(25_000);
  expect(fullText!).not.toContain("\n…");
  await inspector.getByRole("button", { name: "收起" }).click();
  await expect(inspector.getByRole("button", { name: "显示全部" })).toBeVisible();
  expect((await raw.textContent())!.length).toBeLessThan(21_000);

  // A missing detail is a read failure, not "no record".
  await board.locator(".trajectory-row").filter({ hasText: "缺少详情的回答" }).click();
  await inspector.getByRole("tab", { name: "原始 JSON" }).click();
  await expect(inspector.locator(".trajectory-notice[role='alert']")).toContainText("读取记录详情失败：");
  await expect(inspector.locator(".trajectory-notice[role='alert']")).toContainText("Trajectory entry not found");
  await expect(inspector).not.toContainText("没有可显示的原始内容。");
  await page.keyboard.press("Escape");

  // The result detail 404 falls back to the row's own recorded resultPreview.
  await board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first().click();
  await inspector.getByRole("tab", { name: "结果" }).click();
  await expect(inspector.locator(".trajectory-raw")).toHaveText("预览结果文本");
  await expect(inspector).not.toContainText("读取记录详情失败");
  await page.keyboard.press("Escape");

  // An update row whose previous snapshot cannot be read says comparison is
  // unavailable rather than inventing a diff.
  await board.locator(".trajectory-row[data-kind='update']").click();
  await inspector.getByRole("tab", { name: "更新" }).click();
  await expect(inspector.locator(".trajectory-notice")).toContainText("上一条请求无法读取，不能做差异比较");
  await expect(inspector).not.toContainText("更新前");
  await page.keyboard.press("Escape");

  // Long label and empty-label rows render without crashing.
  await expect(board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "long-label-" })).toHaveCount(1);
  await expect(board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first()).toBeVisible();

});

test("E2E-M07-29 live trajectory: poll append, selected-row update, final read, refresh, view switch, session switch and sub-agent retry", async ({ page }) => {
  test.setTimeout(90_000);
  const SESSION = "s-live";
  const OTHER = "s-other";
  const TITLE = "实时轨迹";
  const OTHER_TITLE = "另一个会话";
  const main = mainAgent(SESSION);
  const otherMain = mainAgent(OTHER);
  const baseEntry = (id: string, offset: number, extra: JsonRecord = {}) => ({
    agentId: main, contextId: "context:one", eventType: "tool.started", id, kind: "tool", label: "live_tool",
    preview: "live_tool running", timestamp: TIME(offset), turn: 1, ...extra,
  });
  const frame1 = {
    agents: [{ id: main, label: "Main" }],
    capturedAt: TIME(10),
    entries: [
      { agentId: main, contextId: "context:one", eventType: "context.captured", id: "live-in", kind: "input", label: "context.captured", timestamp: TIME(0), turn: 1 },
      baseEntry("live-tool", 1, { status: "running" }),
    ],
    schemaVersion: 1,
    sessionId: SESSION,
    warnings: [],
  };
  const frame2 = {
    ...frame1,
    entries: [
      ...frame1.entries.map((entry) => entry.id === "live-tool"
        ? { ...entry, endTime: TIME(4), eventType: "tool.completed", resultPreview: "live result", status: "completed" }
        : entry),
      baseEntry("live-appended", 5, { preview: "live_tool appended" }),
    ],
  };
  const frame3 = {
    ...frame2,
    entries: [
      ...frame2.entries,
      { agentId: main, contextId: "context:one", eventType: "model.completed", id: "live-final", kind: "output", label: "model.completed", preview: "最终补读记录", timestamp: TIME(8), turn: 1 },
    ],
  };
  const frame4 = {
    ...frame3,
    entries: [
      ...frame3.entries,
      baseEntry("live-refresh", 9, { preview: "live_tool refreshed" }),
    ],
  };
  const otherFrame = {
    agents: [{ id: otherMain, label: "Main" }],
    capturedAt: TIME(20),
    entries: [
      { agentId: otherMain, contextId: "context:other", eventType: "context.captured", id: "other-in", kind: "input", label: "context.captured", timestamp: TIME(0), turn: 1 },
      { agentId: otherMain, contextId: "context:other", eventType: "model.completed", id: "other-ans", kind: "output", label: "model.completed", preview: "另一个会话的回答", timestamp: TIME(1), turn: 1 },
    ],
    schemaVersion: 1,
    sessionId: OTHER,
    warnings: [],
  };
  const requests: Record<string, JsonRecord[]> = {
    [SESSION]: [{
      id: "context:one", agentId: main, first: true, turn: 1, messageCount: 1, systemPrompt: "实时提示",
      rows: [{ kind: "user", position: 0, text: "实时问题" }], toolCount: 1,
    }],
    [OTHER]: [{
      id: "context:other", agentId: otherMain, first: true, turn: 1, messageCount: 1, systemPrompt: "其他提示",
      rows: [{ kind: "user", position: 0, text: "其他问题" }], toolCount: 1,
    }],
  };
  const frames = [frame1, frame2];
  const reads: number[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === `/api/sessions/${SESSION}/trajectory`) reads.push(Date.now());
  });
  const runEntry = {
    events: [] as JsonRecord[],
    run: {
      createdAt: TIME(0), id: "run-live", prompt: "实时任务", queueOrder: 0,
      sessionId: SESSION, status: "running",
    } as JsonRecord,
  };
  const mock = await installMockApi(page, {
    sessions: [
      makeSessionWithTranscript({ id: SESSION, title: TITLE }),
      makeSessionWithTranscript({ id: OTHER, title: OTHER_TITLE }),
    ],
    runsBySession: { [SESSION]: [runEntry] },
    hold: { method: "GET", path: /\/api\/sessions\/[^/]+\/runs\/[^/]+\/events$/u },
    trajectoryFramesBySession: { [SESSION]: frames, [OTHER]: [otherFrame] },
    trajectoryRequestsBySession: requests,
  });
  await page.goto("/");
  await openBoard(page, TITLE);
  const board = page.locator(".trajectory");
  await expect(board).toContainText("live_tool running");
  await expect(board).not.toContainText("live_tool appended");

  // Select the running row; the next poll replaces it in place with its completed
  // status and duration while the inspector stays open.
  await board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "live_tool running" }).click();
  const inspector = board.locator(".trajectory-inspector");
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("running");

  await expect.poll(() => reads.length, { timeout: 12_000 }).toBeGreaterThan(1);
  await expect(board).toContainText("live_tool appended");
  await expect(board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "live_tool appended" })).toHaveCount(1);
  await expect(inspector).toContainText("completed");
  await expect(inspector).toContainText("3.0 s");

  // Completion: the SSE stream closes the run, the board's final read lands
  // the last record once, and polling stops.
  frames.push(frame3);
  runEntry.events = [{
    run: { ...runEntry.run, status: "completed" },
    status: "completed",
    type: "run.status",
  }];
  runEntry.run = { ...runEntry.run, status: "completed" };
  mock.release();
  await expect(board).toContainText("最终补读记录", { timeout: 12_000 });
  await expect(board.locator(".trajectory-row").filter({ hasText: "最终补读记录" })).toHaveCount(1);
  await page.waitForTimeout(500);
  const settledReads = reads.length;
  await page.waitForTimeout(5_000);
  expect(reads.length).toBe(settledReads);

  // Manual refresh reads the new frame without duplicates.
  await board.getByRole("searchbox").fill("not-a-hit");
  await expect(board.locator(".trajectory-state")).toHaveText("没有匹配的记录。");
  await board.getByRole("searchbox").fill("");
  frames.push(frame4);
  await board.getByRole("button", { name: "刷新" }).click();
  await expect(board).toContainText("live_tool refreshed");
  await expect(board.locator(".trajectory-row").filter({ hasText: "live_tool refreshed" })).toHaveCount(1);

  // Switching views and Sessions resets the board and never leaks the other
  // Session's records.
  const toggle = page.locator(".view-toggle");
  await toggle.getByRole("button", { name: "对话" }).click();
  await expect(board).toHaveCount(0);
  await toggle.getByRole("button", { name: "轨迹" }).click();
  await expect(page.locator(".trajectory")).toContainText("live_tool refreshed");
  await openBoard(page, OTHER_TITLE);
  await expect(page.locator(".trajectory")).toContainText("另一个会话的回答");
  await expect(page.locator(".trajectory")).not.toContainText("live_tool");
  await openBoard(page, TITLE);
  await expect(page.locator(".trajectory")).toContainText("live_tool refreshed");
  await expect(page.locator(".trajectory")).not.toContainText("另一个会话的回答");

  // A sub-agent whose first input-rows read fails shows the error; collapsing
  // and expanding retries and renders its rows once.
  const subSession = "s-sub";
  const subMain = mainAgent(subSession);
  const subId = "subagent:sub";
  const subFrame = {
    agents: [
      { id: subMain, label: "Main" },
      { id: subId, label: "子任务", parentId: subMain, parentRunId: "run-sub" },
    ],
    capturedAt: TIME(30),
    entries: [
      { agentId: subMain, contextId: "context:main", eventType: "context.captured", id: "sub-main-in", kind: "input", label: "context.captured", timestamp: TIME(0), turn: 1 },
      {
        agentId: subMain, callId: "call-sub", contextId: "context:main", eventType: "tool.started", id: "sub-task",
        kind: "tool", label: "task", preview: 'task {"description":"子任务"}', requestExecutionId: "run-sub", runId: "run-sub",
        timestamp: TIME(1), turn: 1,
      },
      { agentId: subId, contextId: "context:sub", eventType: "context.captured", id: "sub-in", kind: "input", label: "context.captured", timestamp: TIME(2), turn: 1 },
      { agentId: subId, contextId: "context:sub", eventType: "model.completed", id: "sub-ans", kind: "output", label: "model.completed", preview: "子任务回答", timestamp: TIME(3), turn: 1 },
    ],
    schemaVersion: 1,
    sessionId: subSession,
    warnings: [],
  };
  // The sub-agent retry gets its own page and mock so its failure injection
  // cannot disturb the live Session's request accounting.
  const second = await page.context().newPage();
  await second.setViewportSize({ height: 900, width: 1280 });
  await second.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
  await installMockApi(second, {
    sessions: [makeSessionWithTranscript({ id: subSession, title: "子任务重试" })],
    trajectoryFramesBySession: { [subSession]: [subFrame] },
    trajectoryRequestsBySession: {
      [subSession]: [
        {
          id: "context:main", agentId: subMain, first: true, turn: 1, messageCount: 1, systemPrompt: "主提示",
          rows: [{ kind: "user", position: 0, text: "委派子任务" }], toolCount: 1,
        },
        {
          id: "context:sub", agentId: subId, first: true, turn: 1, messageCount: 1, systemPrompt: "子提示",
          rows: [{ kind: "user", position: 0, text: "子任务输入" }], toolCount: 1,
        },
      ],
    },
  });
  let subFail = true;
  await second.route(/\/api\/sessions\/[^/]+\/trajectory\/input-rows(?:\?|$)/u, async (route) => {
    const url = new URL(route.request().url());
    if (subFail && url.searchParams.getAll("ids").some((value) => value.includes("context:sub"))) {
      subFail = false;
      await route.fulfill({ contentType: "application/json", status: 500, body: JSON.stringify({ error: "subagent input failed" }) });
      return;
    }
    await route.fallback();
  });
  await second.goto("/");
  await openBoard(second, "子任务重试");
  const subBoard = second.locator(".trajectory");
  await subBoard.locator(".trajectory-expand").click();
  await expect(subBoard.locator(".trajectory-sub-row").filter({ hasText: "读取子 Agent 的轨迹失败" })).toBeVisible();
  await subBoard.locator(".trajectory-expand").click();
  await expect(subBoard.locator(".trajectory-sub-row").filter({ hasText: "读取子 Agent 的轨迹失败" })).toHaveCount(0);
  await subBoard.locator(".trajectory-expand").click();
  await expect(subBoard.locator(".trajectory-sub-row").filter({ hasText: "子任务回答" })).toHaveCount(1);
  await second.close();
});
