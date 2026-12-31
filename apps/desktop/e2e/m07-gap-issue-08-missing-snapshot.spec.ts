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
 * Purpose: Strict gap candidate (G-M07-08): a request whose input snapshot is missing must be surfaced in the trajectory UI and must not leave load-earlier stuck on the same ids without progress.
 * Steps:
 *   1. Open a 25-request trajectory where request 10 answers missing:true from input-rows.
 *   2. Assert the missing snapshot is disclosed in the board or inspector.
 *   3. Load the earlier page and assert the earlier-page control no longer loops on empty/repeated requests.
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

import { expect, test, type Page } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, makeSessionWithTranscript, type JsonRecord } from "./fixtures.js";

const SESSION = "s-gap08-missing";
const TITLE = "缺失快照分页";
const TIME = (offsetSeconds: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, offsetSeconds)).toISOString();

function pagingIndex(): JsonRecord {
  const main = `main:${SESSION}`;
  const entries: JsonRecord[] = [];
  const requests: JsonRecord[] = [];
  for (let index = 1; index <= 25; index += 1) {
    const contextId = `context:r${index}`;
    entries.push(
      { agentId: main, contextId, eventType: "context.captured", id: `in-${index}`, kind: "input", label: "context.captured", timestamp: TIME(index * 2), turn: 1 },
      { agentId: main, contextId, eventType: "model.completed", id: `out-${index}`, kind: "output", label: "model.completed", preview: `回答 ${index}`, timestamp: TIME(index * 2 + 1), turn: 1 },
    );
    requests.push(index === 10
      ? { agentId: main, id: contextId, missing: true }
      : {
        agentId: main, first: index === 1, id: contextId, messageCount: 1,
        rows: [{ kind: "user", position: 0, text: `问题 ${index}` }],
        systemPrompt: `系统提示词 ${index}`, toolCount: 1, turn: 1,
      });
  }
  return {
    index: {
      agents: [{ id: main, label: "Main" }],
      capturedAt: TIME(100),
      entries,
      schemaVersion: 1,
      sessionId: SESSION,
      warnings: [],
    },
    requests,
  };
}

async function openBoard(page: Page): Promise<ReturnType<Page["locator"]>> {
  await page.setViewportSize({ height: 900, width: 1280 });
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [TOKEN_STORAGE_KEY, TOKEN] as const);
  const fixture = pagingIndex();
  await installMockApi(page, {
    sessions: [makeSessionWithTranscript({ id: SESSION, title: TITLE })],
    trajectoryFramesBySession: { [SESSION]: [fixture.index] },
    trajectoryRequestsBySession: { [SESSION]: fixture.requests as JsonRecord[] },
  });
  await page.goto("/");
  await expect(page.locator("#composer-textarea")).toBeVisible();
  await page.locator(".view-toggle").getByRole("button", { name: "轨迹" }).click();
  const board = page.locator(".trajectory");
  await expect(board).toBeVisible();
  await expect(board).toContainText("问题 6");
  return board;
}

test("G-M07-08 a missing request snapshot is disclosed instead of silently dropped", async ({ page }) => {
  test.setTimeout(60_000);
  const board = await openBoard(page);
  await expect(board).toContainText(/快照缺失|快照不可用|无法读取该请求|读取快照失败/u);
});

test("G-M07-08 load earlier reaches the end instead of looping on a missing snapshot", async ({ page }) => {
  test.setTimeout(60_000);
  const board = await openBoard(page);
  const gap = board.locator(".trajectory-gap");
  await expect(gap).toBeVisible();
  await gap.getByRole("button", { name: "加载更早的记录" }).click();
  await expect(gap).toHaveCount(0, { timeout: 10_000 });
  await expect(board.locator(".trajectory-timeline-earlier")).toHaveCount(0);
});
