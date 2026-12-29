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
 * Purpose: Keep the deterministic quick-gate regression for the live trajectory lifecycle (poll append, selected-row update, final read, refresh, view/session switch and sub-agent retry) against the mocked API fixture (E2E-M07-29); Windows installed real journeys are the acceptance evidence.
 * Steps:
 *   1. Run a live session: append on poll, update the selected row, stop on completion with a final read, manual refresh, view/session switches and a sub-agent retry (E2E-M07-29).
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
