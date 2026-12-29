// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * Purpose: Verify second-level sub-agents are listed, expandable, searchable and drawn on attributable timeline lanes in the trajectory board.
 * Steps:
 *   1. Open a mocked Session whose trajectory index has main -> child -> grandchild Agents and route its index, input rows and details.
 *   2. Expand the child and then its nested delegation row, checking nested rows, titles, usage cells and timeline lanes.
 *   3. Click the nested timeline block, zoom and drag-select, then collapse and search for a grandchild tool to reopen the nested chain.
 *   4. Reload the page, reopen both levels and verify lane labels, block counts and selection stay consistent.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none
 * Credentials: fixture access token only
 * CostSideEffects: isolated browser state only
 */

import { expect, test } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSessionWithTranscript } from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1280 });
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("second-level sub-agents expand, search and plot on attributable timeline lanes", async ({ page }) => {
  const session = makeSessionWithTranscript({ title: "嵌套轨迹" });
  const mainId = `main:${session.id}`, childId = "subagent:child", grandId = "subagent:grand";
  const time = (seconds: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, seconds)).toISOString();
  const entries = [
    { id: "entry-main-task", agentId: mainId, kind: "tool", eventType: "tool.started", label: "task",
      timestamp: time(1), turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1", callId: "task-1", preview: 'task {"description":"核查结构"}' },
    { id: "entry-main-task-result", agentId: mainId, kind: "tool", eventType: "tool.completed", label: "task",
      timestamp: time(9), turn: 1, contextId: "context:one", runId: "agent-run-1", requestExecutionId: "run-1", callId: "task-1", resultPreview: "核对完成" },
    { id: "entry-main-out", agentId: mainId, kind: "output", eventType: "model.completed", label: "model.completed",
      timestamp: time(10), turn: 1, contextId: "context:one", preview: "主回答 TL", usage: { input: 11, output: 7, reasoning: 2 } },
    { id: "entry-child-task", agentId: childId, kind: "tool", eventType: "tool.started", label: "task",
      timestamp: time(2), turn: 1, contextId: "context:sub", runId: "agent-run-2", requestExecutionId: "run-2", callId: "task-2", preview: 'task {"description":"二级子任务"}' },
    { id: "entry-child-task-result", agentId: childId, kind: "tool", eventType: "tool.completed", label: "task",
      timestamp: time(8), turn: 1, contextId: "context:sub", runId: "agent-run-2", requestExecutionId: "run-2", callId: "task-2", resultPreview: "二级完成" },
    { id: "entry-child-out", agentId: childId, kind: "output", eventType: "model.completed", label: "model.completed",
      timestamp: time(9), turn: 1, contextId: "context:sub", preview: "子回答 TL", usage: { input: 3, output: 2 } },
    { id: "entry-grand-out", agentId: grandId, kind: "output", eventType: "model.completed", label: "model.completed",
      timestamp: time(4), turn: 1, contextId: "context:grand", preview: "二级回答 TL", usage: { input: 4, output: 3 } },
    { id: "entry-grand-tool", agentId: grandId, kind: "tool", eventType: "tool.started", label: "grand_probe_tool",
      timestamp: time(5), turn: 1, contextId: "context:grand", callId: "grand-call", preview: 'grand_probe_tool {"x":1}' },
    { id: "entry-grand-tool-result", agentId: grandId, kind: "tool", eventType: "tool.completed", label: "grand_probe_tool",
      timestamp: time(6), turn: 1, contextId: "context:grand", callId: "grand-call", resultPreview: "grand result TL" },
  ];
  const index = {
    schemaVersion: 1, sessionId: session.id, capturedAt: "2026-12-04T10:05:00.000Z",
    agents: [
      { id: mainId, label: "Main Agent" },
      { id: childId, label: "核查结构", parentId: mainId, parentRunId: "run-1" },
      { id: grandId, label: "二级子任务", parentId: childId, parentRunId: "run-2", usage: { input: 9, output: 2 } },
    ],
    entries,
    warnings: ["时间线完整性提示 TL"],
  };
  const requests = [
    { id: "context:one", agentId: mainId, turn: 1, first: true, systemPrompt: "主 Agent 系统", toolCount: 1, messageCount: 1,
      rows: [{ kind: "user", text: "主问题 TL", position: 0 }] },
    { id: "context:sub", agentId: childId, turn: 1, first: true, systemPrompt: "子 Agent 系统", toolCount: 1, messageCount: 1,
      rows: [{ kind: "user", text: "子问题 TL", position: 0 }] },
    { id: "context:grand", agentId: grandId, turn: 1, first: true, systemPrompt: "二级系统", toolCount: 1, messageCount: 1,
      rows: [{ kind: "user", text: "二级问题 TL", position: 0 }] },
  ];
  const details = Object.fromEntries(entries.map((entry) => [entry.id, {
    entry,
    value: entry.id === "entry-grand-out"
      ? { assistantMessage: { content: "二级回答 TL" } }
      : entry.id === "entry-main-out"
        ? { assistantMessage: { content: "主回答 TL" } }
        : entry.id === "entry-child-task-result"
          ? { trace: { details: { summary: { status: "completed", finalText: "二级完成" } } } }
          : { trace: { args: { description: entry.id === "entry-child-task" ? "二级子任务" : "核查结构" } } },
    context: { input: { systemPrompt: "系统提示词", history: [], tools: [] }, blocks: [], assembly: {}, state: {} },
  }]));

  await installMockApi(page, { sessions: [session] });
  const base = `/api/sessions/${encodeURIComponent(session.id)}/trajectory`;
  await page.route((url) => url.pathname === base || url.pathname === `${base}/input-rows` || url.pathname === `${base}/detail`,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === base) {
        await route.fulfill({ contentType: "application/json", status: 200, body: JSON.stringify(index) });
        return;
      }
      if (url.pathname === `${base}/input-rows`) {
        const ids = new Set(url.searchParams.getAll("ids").flatMap((value) => value.split(",")));
        await route.fulfill({
          contentType: "application/json", status: 200,
          body: JSON.stringify({ schemaVersion: 1, sessionId: session.id, requests: requests.filter((request) => ids.has(request.id)) }),
        });
        return;
      }
      const id = url.searchParams.get("id") ?? "";
      await route.fulfill({
        contentType: "application/json", status: 200,
        body: JSON.stringify(details[id] ?? { entry: { id }, value: {}, context: { input: {} } }),
      });
    });

  await page.goto("/");
  await expect(page.locator("#composer-textarea")).toBeVisible();
  await expect(page.locator(".side-session-name", { hasText: "嵌套轨迹" })).toBeVisible();
  await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();

  const board = page.locator(".trajectory");
  await expect(board).toBeVisible();
  await expect(board).toContainText("主回答 TL");
  const timeline = board.locator(".trajectory-timeline");
  await expect(timeline.locator(".trajectory-timeline-label")).toHaveText(["主 Agent"]);
  await expect(board).not.toContainText("二级回答 TL");

  // Expand the direct child, then the nested Delegation row inside its ledger.
  await board.locator(".trajectory-expand").first().click();
  await expect(board).toContainText("子回答 TL");
  await expect(board.locator(".trajectory-subagent-title").first()).toContainText("核查结构");
  await expect(timeline.locator(".trajectory-timeline-label")).toHaveText(["主 Agent", "核查结构"]);
  const childDelegation = board.locator('.trajectory-sub-row[data-row-key="entry:entry-child-task"]');
  await expect(childDelegation).toHaveCount(1);
  await childDelegation.locator(".trajectory-expand").click();
  await expect(board).toContainText("二级回答 TL");
  await expect(board).toContainText("grand_probe_tool");
  await expect(board).toContainText("grand result TL");
  await expect(board.locator(".trajectory-subagent-title")).toHaveCount(2);
  await expect(board.locator(".trajectory-subagent-title").last()).toContainText("二级子任务");
  await expect(timeline.locator(".trajectory-timeline-label")).toHaveText(["主 Agent", "核查结构", "↳ 二级子任务"]);
  await expect(timeline.locator(".trajectory-timeline-label").last()).toHaveAttribute("title", "核查结构 / 二级子任务");

  const grandRow = board.locator('.trajectory-row[data-row-key="entry:entry-grand-out"]');
  await expect(grandRow).toHaveAttribute("data-depth", "2");
  await expect(grandRow).toHaveAttribute("data-subagent", grandId);
  await expect(grandRow.locator(".trajectory-tokens")).toHaveText(["4", "3", "—"]);
  const blockKeys = await timeline.locator(".trajectory-timeline-block").evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("data-row-key") ?? ""));
  expect(new Set(blockKeys).size).toBe(blockKeys.length);
  expect(blockKeys).toContain("entry:entry-grand-out");

  // The nested timeline block selects the same nested row and opens its inspector.
  const grandBlock = timeline.locator('.trajectory-timeline-block[data-row-key="entry:entry-grand-out"]');
  await grandBlock.click();
  await expect(grandRow).toHaveAttribute("data-selected", "true");
  const inspector = board.locator(".trajectory-inspector");
  await expect(inspector).toBeVisible();
  await expect(inspector).toHaveAttribute("data-row-kind", "assistant");
  await page.keyboard.press("Escape");
  await expect(inspector).toHaveCount(0);

  // Zoom, drag-select and clear keep the nested lane and focus marks usable.
  const lanes = timeline.locator(".trajectory-timeline-lanes");
  await lanes.hover();
  await page.mouse.wheel(0, -300);
  await expect(grandBlock).toBeVisible();
  const track = timeline.locator(".trajectory-timeline-track").last();
  const box = await track.boundingBox();
  expect(box).toBeTruthy();
  await page.mouse.move(box!.x + 4, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + Math.max(12, box!.width * 0.4), box!.y + box!.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(timeline.locator(".trajectory-timeline-selection").first()).toBeVisible();
  expect(await board.locator('.trajectory-row[data-timeline-focus="inside"]').count()).toBeGreaterThan(0);
  await lanes.click({ button: "right", position: { x: 20, y: 10 } });
  await expect(timeline.locator(".trajectory-timeline-selection")).toHaveCount(0);

  // Collapsing all sub-agents hides the chain; a nested search reopens it.
  await board.locator(".trajectory-button").filter({ hasText: /子调用|Subcalls/u }).click();
  await expect(board).not.toContainText("二级回答 TL");
  await expect(timeline.locator(".trajectory-timeline-label")).toHaveText(["主 Agent"]);
  const search = board.getByRole("searchbox");
  await search.fill("grand_probe_tool");
  await expect(board.locator('.trajectory-row[data-row-key="entry:entry-grand-tool"]')).toBeVisible();
  await expect(timeline.locator(".trajectory-timeline-label")).toHaveText(["主 Agent", "核查结构", "↳ 二级子任务"]);
  await expect(timeline.locator(".trajectory-timeline-label").last()).toHaveAttribute("title", "核查结构 / 二级子任务");
  await search.fill("");
  await expect(board).not.toContainText("grand_probe_tool");

  // Reopen both levels, reload and verify lanes, blocks and selection survive.
  await board.locator(".trajectory-expand").first().click();
  await board.locator('.trajectory-sub-row[data-row-key="entry:entry-child-task"] .trajectory-expand').click();
  await expect(board).toContainText("二级回答 TL");
  const lanesBefore = await timeline.locator(".trajectory-timeline-label").allTextContents();
  const blocksBefore = await timeline.locator(".trajectory-timeline-block").count();

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator(".app-shell")).toBeVisible();
  await expect(page.locator(".side-session-name", { hasText: "嵌套轨迹" })).toBeVisible();
  if (!(await board.isVisible())) {
    await expect(page.locator("#composer-textarea")).toBeVisible();
    await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
  }
  const reloaded = page.locator(".trajectory");
  await expect(reloaded).toBeVisible();
  await expect(reloaded).toContainText("主回答 TL");
  await reloaded.locator(".trajectory-expand").first().click();
  await reloaded.locator('.trajectory-sub-row[data-row-key="entry:entry-child-task"] .trajectory-expand').click();
  await expect(reloaded).toContainText("二级回答 TL");
  const reloadedTimeline = reloaded.locator(".trajectory-timeline");
  await expect(reloadedTimeline.locator(".trajectory-timeline-label")).toHaveText(lanesBefore);
  expect(await reloadedTimeline.locator(".trajectory-timeline-block").count()).toBe(blocksBefore);
  await reloadedTimeline.locator('.trajectory-timeline-block[data-row-key="entry:entry-grand-out"]').click();
  await expect(reloaded.locator('.trajectory-row[data-row-key="entry:entry-grand-out"]')).toHaveAttribute("data-selected", "true");
});
