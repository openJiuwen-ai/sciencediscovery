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
 * Installed-client M07-03 trajectory journeys on Windows + HyperBot
 * (`E2E-M07-WIN-11`..`WIN-15`, `E2E-M07-35`).
 *
 * Real model turns run against the local deterministic OpenAI-compatible stub
 * through the installed client; synthetic ledger shapes (paging, special rows,
 * sub-agent failures) are provided to the renderer through `page.route` so the
 * installed UI is exercised without inventing server data. API boundary,
 * budget, corruption and redaction checks use offline-seeded run-events files
 * under the isolated dataDir. No product source is modified.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

import {
  allTrajectoryEntries,
  apiExport,
  apiJson,
  apiResponse,
  assertNoSecretText,
  createStub,
  ensureSelectedModel,
  exportTrajectoryFrom,
  launchConfiguredClient,
  M07_WIN_EPOCHS,
  M07_WIN_TAGS,
  openLocaleWindow,
  openNewSession,
  openTrajectoryView,
  parseNdjson,
  relaunchClient,
  REPO_ROOT,
  runsOf,
  removeWorkRoot,
  requireInstalledWindows,
  runStoreScript,
  scanFilesForSecrets,
  scanLogDirsForSecrets,
  seedTrajectoryRun,
  seedTrajectoryStreams,
  selectSession,
  sendTurn,
  skipBlocked,
  trajectoryDetail,
  trajectoryEventLine,
  trajectoryIndex,
  waitForMemoryHealthy,
  waitForRunStatus,
  winWorkRoot,
} from "./packaged-m07-win.ts";
import { stubSaveDialog, type PackagedClientHandle } from "./support.ts";

const tags = [...M07_WIN_TAGS];
const TIME = (offsetSeconds: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, offsetSeconds)).toISOString();

function mainAgent(sessionId: string): string {
  return `main:${sessionId}`;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

interface SyntheticTrajectory {
  details?: Record<string, unknown>;
  index: Record<string, unknown>;
  requests: Record<string, unknown>[];
}

/** Route a Session's trajectory/detail/input-rows reads to a deterministic fixture. */
async function installSyntheticTrajectory(
  win: Page,
  sessionId: string,
  fixture: SyntheticTrajectory,
  overrides: {
    detail?: (id: string, route: Route) => Promise<boolean>;
    index?: (route: Route) => Promise<boolean>;
    inputRows?: (ids: string[], route: Route) => Promise<boolean>;
  } = {},
): Promise<{ inputCalls: string[][] }> {
  const inputCalls: string[][] = [];
  const encoded = encodeURIComponent(sessionId);
  const base = `/api/sessions/${encoded}/trajectory`;
  await win.route((url) => url.pathname === `${base}/input-rows`, async (route) => {
    const url = new URL(route.request().url());
    const ids = url.searchParams.getAll("ids").flatMap((value) => value.split(",")).filter((value) => value !== "");
    inputCalls.push(ids);
    if (overrides.inputRows && await overrides.inputRows(ids, route)) return;
    const requests = ids.map((id) => fixture.requests.find((request) => request.id === id) ?? { id, missing: true });
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ requests, schemaVersion: 1, sessionId }),
      status: 200,
    });
  });
  await win.route((url) => url.pathname === `${base}/detail`, async (route) => {
    const id = new URL(route.request().url()).searchParams.get("id") ?? "";
    if (overrides.detail && await overrides.detail(id, route)) return;
    const detail = fixture.details?.[id];
    if (detail === undefined) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ error: "Trajectory entry not found" }),
        status: 404,
      });
      return;
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(detail), status: 200 });
  });
  await win.route((url) => url.pathname === base, async (route) => {
    if (route.request().method() !== "GET") { await route.continue(); return; }
    if (overrides.index && await overrides.index(route)) return;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(fixture.index), status: 200 });
  });
  return { inputCalls };
}

function requestRow(id: string, agentId: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentId,
    first: false,
    id,
    messageCount: 1,
    rows: [{ kind: "user", position: 0, text }],
    systemPrompt: `系统提示词 ${id}`,
    toolCount: 1,
    turn: 1,
    ...extra,
  };
}

function pagingFixture(sessionId: string): SyntheticTrajectory {
  const main = mainAgent(sessionId);
  const child = "subagent:child";
  const entries: Record<string, unknown>[] = [];
  const requests: Record<string, unknown>[] = [];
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
  const details: Record<string, unknown> = {};
  for (let index = 1; index <= total; index += 1) {
    details[`entry-in-${index}`] = {
      context: { input: { history: [], systemPrompt: `系统提示词 context:r${index}`, tools: [] } },
      entry: entries[(index - 1) * 2],
      value: {},
    };
  }
  return {
    details,
    index: {
      agents: [
        { id: main, label: "Main Agent" },
        { id: child, label: "核查子任务", parentId: main, parentRunId: "run-1" },
      ],
      capturedAt: TIME(1000),
      entries,
      schemaVersion: 1,
      sessionId,
      warnings: [],
    },
    requests,
  };
}

function specialRowsFixture(sessionId: string): SyntheticTrajectory {
  const main = mainAgent(sessionId);
  const mcpEntry = {
    agentId: main, callId: "call-mcp", contextId: "context:one", eventType: "mcp.invocation",
    id: "m1", kind: "mcp", label: "web_search", preview: 'web_search {"q":"methane"}',
    resultPreview: "3 results", timestamp: TIME(5), turn: 1,
  };
  const assistantEntry = {
    agentId: main, contextId: "context:one", eventType: "model.completed", id: "a1",
    kind: "output", label: "model.completed", preview: "主回答", timestamp: TIME(3), turn: 1,
    usage: { input: 10, output: 20, reasoning: 5 },
  };
  const entries = [
    {
      agentId: main, contextId: "context:one", eventType: "context.captured", id: "in1",
      kind: "input", label: "context.captured", timestamp: TIME(0), turn: 1,
    },
    assistantEntry,
    mcpEntry,
    {
      agentId: main, contextId: "context:one", eventType: "context.captured", id: "upd1",
      kind: "input", label: "context.captured", timestamp: TIME(8), turn: 1,
    },
  ];
  const requests = [{
    entryId: "in1", first: true, id: "context:one", agentId: main, messageCount: 5, previousEntryId: "prev-entry",
    rows: [
      { kind: "user", position: 0, text: "自动继续", clientOrigin: "auto_continue" },
      { kind: "user", position: 1, text: "普通问题" },
      { kind: "context", position: 2, source: "durable:plan", text: "计划上下文" },
      { kind: "compacted", messages: 12, pruned: 3, text: "被压缩的摘要" },
      { kind: "trimmed", messages: 2, pruned: 1 },
    ],
    systemChanged: true, systemPrompt: "新的系统提示词", toolCount: 2, toolsChanged: true, turn: 1,
  }];
  const details = {
    "in1": {
      context: { input: { systemPrompt: "新的系统提示词", tools: [{ name: "run_shell" }] } },
      entry: entries[0],
      value: {},
    },
    "m1": {
      context: { input: {} },
      entry: mcpEntry,
      value: { trace: { args: { q: "methane" }, name: "web_search", output: "3 results" } },
    },
    "prev-entry": {
      context: { input: { systemPrompt: "旧的系统提示词", tools: [{ name: "old_tool" }] } },
      entry: { id: "prev-entry" },
      value: {},
    },
  };
  return {
    details,
    index: {
      agents: [{ id: main, label: "Main" }],
      capturedAt: TIME(10),
      entries,
      schemaVersion: 1,
      sessionId,
      warnings: [],
    },
    requests,
  };
}

function deferredGate(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A deterministic two-request ledger used by the concurrency/recovery cases. */
function raceFixture(
  sessionId: string,
  label: string,
  options: { child?: boolean; update?: boolean; untimed?: boolean } = {},
): SyntheticTrajectory {
  const main = mainAgent(sessionId);
  const child = "subagent:child";
  const entries: Record<string, unknown>[] = [
    { agentId: main, contextId: "context:r1", eventType: "context.captured", id: "entry-in-1", kind: "input", label: "context.captured", timestamp: TIME(0), turn: 1 },
    { agentId: main, callId: `call-${label}`, contextId: "context:r1", eventType: "model.completed", id: "entry-out-1", kind: "output", label: "model.completed", preview: `回答 ${label}`, timestamp: TIME(1), turn: 1, usage: { input: 11, output: 7, reasoning: 2 } },
    { agentId: main, callId: `call-${label}`, contextId: "context:r1", eventType: "tool.started", id: "entry-tool-1", kind: "tool", label: "run_shell", preview: `run_shell {"command":"echo ${label}"}`, requestExecutionId: "run-1", resultEntryId: "entry-result-1", resultPreview: `结果 ${label}`, runId: "run-1", timestamp: TIME(2), turn: 1 },
    { agentId: main, callId: `call-${label}`, contextId: "context:r1", eventType: "tool.completed", id: "entry-result-1", kind: "tool", label: "run_shell", requestExecutionId: "run-1", resultPreview: `结果 ${label}`, runId: "run-1", timestamp: TIME(3), turn: 1 },
    { agentId: main, contextId: "context:r2", eventType: "context.captured", id: "entry-in-2", kind: "input", label: "context.captured", timestamp: TIME(4), turn: 1 },
    { agentId: main, contextId: "context:r2", eventType: "model.completed", id: "entry-out-2", kind: "output", label: "model.completed", preview: `第二条 ${label}`, timestamp: TIME(5), turn: 1, usage: { input: 13, output: 5, reasoning: 1 } },
  ];
  const requests: Record<string, unknown>[] = [
    requestRow("context:r1", main, `问题 ${label}`, { entryId: "entry-in-1", first: true, turn: 1 }),
    requestRow("context:r2", main, `第二问 ${label}`, {
      entryId: "entry-in-2", turn: 1,
      ...(options.update ? { previousEntryId: "entry-prev", systemChanged: true, toolsChanged: true } : {}),
    }),
  ];
  const details: Record<string, unknown> = {
    "entry-in-1": { context: { input: { history: [], systemPrompt: `系统提示词 ${label}`, tools: [] } }, entry: entries[0], value: {} },
    "entry-in-2": { context: { input: { history: [], systemPrompt: `新系统提示词 ${label}`, tools: [{ name: "run_shell" }] } }, entry: entries[4], value: {} },
    "entry-out-1": { context: { input: { systemPrompt: `系统提示词 ${label}`, tools: [] } }, entry: entries[1], value: { assistantMessage: { role: "assistant", content: `回答 ${label}` }, usage: { input: 11, output: 7 } } },
    "entry-out-2": { context: { input: { systemPrompt: `系统提示词 ${label}`, tools: [] } }, entry: entries[5], value: { assistantMessage: { role: "assistant", content: `第二条 ${label}` }, usage: { input: 13, output: 5 } } },
    "entry-tool-1": { context: { input: { systemPrompt: `系统提示词 ${label}`, tools: [{ name: "run_shell" }] } }, entry: entries[2], value: { trace: { args: { command: `echo ${label}` }, name: "run_shell" } } },
    "entry-result-1": { context: { input: { systemPrompt: `系统提示词 ${label}`, tools: [{ name: "run_shell" }] } }, entry: entries[3], value: { result: `结果 ${label}` } },
    "entry-prev": { context: { input: { systemPrompt: `旧系统提示词 ${label}`, tools: [{ name: "old_tool" }] } }, entry: { id: "entry-prev" }, value: {} },
  };
  const agents: Array<Record<string, unknown>> = [{ id: main, label: "Main Agent" }];
  if (options.child) {
    agents.push({ id: child, label: "并发子任务", parentId: main, parentRunId: "run-1" });
    entries.push(
      { agentId: child, contextId: "context:sub1", eventType: "context.captured", id: "entry-sub-in", kind: "input", label: "context.captured", timestamp: TIME(6), turn: 1 },
      { agentId: child, contextId: "context:sub1", eventType: "model.completed", id: "entry-sub-out", kind: "output", label: "model.completed", preview: `子回答 ${label}`, timestamp: TIME(7), turn: 1, usage: { input: 3, output: 2 } },
    );
    requests.push(requestRow("context:sub1", child, `子问题 ${label}`, { first: true, turn: 1 }));
    details["entry-sub-in"] = { context: { input: { history: [], systemPrompt: "子 Agent 系统", tools: [] } }, entry: entries.at(-2), value: {} };
    details["entry-sub-out"] = { context: { input: { history: [], systemPrompt: "子 Agent 系统", tools: [] } }, entry: entries.at(-1), value: { assistantMessage: { content: `子回答 ${label}` } } };
  }
  const untimed: Record<string, unknown>[] = options.untimed
    ? [{ agentId: main, eventType: "model.completed", id: "entry-untimed", kind: "output", label: "model.completed", preview: `无时间记录 ${label}`, timestamp: null, turn: 1 }]
    : [];
  if (options.untimed) {
    details["entry-untimed"] = { context: { input: {} }, entry: untimed[0], value: { assistantMessage: { content: `无时间记录 ${label}` } } };
  }
  return {
    details,
    index: {
      agents,
      capturedAt: TIME(1000),
      entries,
      schemaVersion: 1,
      sessionId,
      untimedEntries: untimed,
      historicalEntries: untimed,
      warnings: [],
    },
    requests,
  };
}

async function collectRowSnapshot(page: Page): Promise<Array<{ key: string; kind: string; text: string }>> {
  const list = page.locator(".trajectory-list");
  const rows = new Map<string, { key: string; kind: string; text: string }>();
  for (const step of [0, 0.25, 0.5, 0.75, 1]) {
    await list.evaluate((element, ratio) => {
      const max = Math.max(0, element.scrollHeight - element.clientHeight);
      // 16px keeps the first rows mounted without crossing the <=8px
      // auto-load-earlier threshold and consuming the test's paging step.
      element.scrollTop = ratio === 0 ? Math.min(16, max) : max * ratio;
      element.dispatchEvent(new Event("scroll"));
    }, step);
    await page.waitForTimeout(120);
    for (const row of await list.locator(".trajectory-row[data-row-key]").evaluateAll((nodes) => (
      nodes.map((node) => ({
        key: node.getAttribute("data-row-key") ?? "",
        kind: node.getAttribute("data-kind") ?? "",
        text: (node as HTMLElement).innerText,
      }))
    ))) {
      if (row.key !== "") rows.set(row.key, row);
    }
  }
  await list.evaluate((element) => {
    element.scrollTop = Math.min(16, Math.max(0, element.scrollHeight - element.clientHeight));
    element.dispatchEvent(new Event("scroll"));
  });
  return [...rows.values()].sort((left, right) => left.key.localeCompare(right.key));
}

/** A virtualized ledger only mounts rows near the viewport: bring the tail into view. */
async function expectLedgerTail(board: Locator, text: string, timeout = 30_000): Promise<void> {
  const list = board.locator(".trajectory-list");
  await expect.poll(async () => {
    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      element.dispatchEvent(new Event("scroll"));
    });
    return await board.innerText();
  }, { timeout }).toContain(text);
  await list.evaluate((element) => {
    element.scrollTop = Math.min(16, Math.max(0, element.scrollHeight - element.clientHeight));
    element.dispatchEvent(new Event("scroll"));
  });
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
      const max = Math.max(0, element.scrollHeight - element.clientHeight);
      // 16px keeps the first rows mounted without crossing the <=8px
      // auto-load-earlier threshold and consuming the test's paging step.
      element.scrollTop = ratio === 0 ? Math.min(16, max) : max * ratio;
      element.dispatchEvent(new Event("scroll"));
    }, step);
    await page.waitForTimeout(150);
    await add();
  }
  // Leave the first rows mounted without crossing the auto-load-earlier
  // threshold, so collecting labels does not consume a paging step.
  await list.evaluate((element) => {
    element.scrollTop = Math.min(16, Math.max(0, element.scrollHeight - element.clientHeight));
    element.dispatchEvent(new Event("scroll"));
  });
  return [...labels];
}

test.describe("packaged-installed M07-03 trajectory (windows-amd64)", { tag: tags }, () => {
  /**
   * E2E-META
   * Purpose: Verify installed-client trajectory paging, gap loading, sub-agent earlier pages, search, folding and special row contracts against a real stub turn and injected ledger fixtures (E2E-M07-WIN-11).
   * Steps:
   *   1. Seed an isolated dataDir with base, paging, special and empty Sessions; launch the client, configure the stub model and complete one real UI turn.
   *   2. Open 轨迹 for the real turn and compare the summary, request dot, reply and inspector detail with the embedded API.
   *   3. Open the 45-request paging Session and verify initial/timeline/gap pages, request ordering, input-rows batch bounds, sub-agent earlier page, search and folding.
   *   4. Open the special Session and verify untimed, warning, MCP, continuation, compacted/trimmed and update row contracts; empty Session shows the empty copy.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: deterministic fixture rows only
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-11 installed trajectory paging, special rows and API alignment hold", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-11-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_WIN_11_REPLY" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{
        sessions: { base: string; empty: string; paging: string; special: string };
      }>(dataDir, `
        const project = await store.createProject("M07 WIN-11 trajectory");
        const base = (await store.createSession(project.id, "真实回合轨迹", {}, {}, { allowUnconfiguredModel: true })).id;
        const empty = (await store.createSession(project.id, "空轨迹会话", {}, {}, { allowUnconfiguredModel: true })).id;
        const paging = (await store.createSession(project.id, "分页轨迹", {}, {}, { allowUnconfiguredModel: true })).id;
        const special = (await store.createSession(project.id, "特殊行轨迹", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [empty, paging, special]) {
          await store.appendMessage(sid, "user", "轨迹检查");
          await store.appendMessage(sid, "assistant", "结果如下。");
        }
        return { sessions: { base, empty, paging, special } };
      `);
      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      await ensureSelectedModel(client, win, stub);
      await selectSession(win, "真实回合轨迹");
      await sendTurn(win, "M07 WIN-11 BASE PROMPT", "M07_WIN_11_REPLY");
      const baseRuns = await waitForRunStatus(client, seeded.sessions.base, "completed");
      expect(baseRuns.some((run) => run.status === "completed")).toBe(true);

      const baseIndex = await apiJson<{
        entries: Array<{ agentId: string; contextId?: string; eventType?: string; id: string; kind: string; timestamp: string | null }>;
        untimedEntries?: unknown[];
      }>(client, `/api/sessions/${seeded.sessions.base}/trajectory`);
      const visibleBase = [...baseIndex.entries].filter((entry) => (
        (entry.kind === "output" && entry.eventType === "model.completed") || entry.kind === "tool" || entry.kind === "mcp"
      )).length;
      await openTrajectoryView(win);
      const baseBoard = win.locator(".trajectory");
      await expect(baseBoard.locator(".trajectory-summary")).toHaveText(`1 轮 · ${visibleBase} 条记录 · 1 个 Agent`);
      await expect(baseBoard.locator(".trajectory-request-dot").first()).toHaveAttribute("aria-label", /请求 1/u);
      // The installed HyperBot renders its recorded request envelope and
      // system prompt; the user's raw prompt text is not part of that input.
      await expect(baseBoard).toContainText("Use the supplied conversation and request.");
      await expect(baseBoard).toContainText("【本次执行】");
      await expect(baseBoard).toContainText("M07_WIN_11_REPLY");
      const baseContextEntry = baseIndex.entries.find((entry) => entry.contextId !== undefined);
      if (baseContextEntry !== undefined) {
        const detail = await apiJson<{ context?: { input?: unknown }; value: unknown }>(
          client, `/api/sessions/${seeded.sessions.base}/trajectory/detail?id=${encodeURIComponent(baseContextEntry.id)}`,
        );
        await baseBoard.locator(".trajectory-request-dot").first().click();
        const inspector = baseBoard.locator(".trajectory-inspector");
        await expect(inspector).toBeVisible();
        await inspector.getByRole("tab", { name: "原始 JSON" }).click();
        const expected = JSON.stringify(detail.context?.input ?? detail.value, null, 2).slice(0, 60);
        if (expected !== "") await expect(inspector.locator(".trajectory-raw")).toContainText(expected.slice(0, 40));
        await win.keyboard.press("Escape");
      }

      // Empty Session message from the real API.
      await selectSession(win, "空轨迹会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory .trajectory-state")).toHaveText("这个会话还没有轨迹。运行一次任务后再来看。");
      await expect(win.locator(".trajectory-timeline")).toHaveCount(0);

      // Paging Session fixture and assertions.
      const paging = pagingFixture(seeded.sessions.paging);
      const { inputCalls } = await installSyntheticTrajectory(win, seeded.sessions.paging, paging);
      const pageErrors: string[] = [];
      win.on("pageerror", (error) => pageErrors.push(error.message));
      await selectSession(win, "分页轨迹");
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      await expect(board.locator(".trajectory-summary")).toHaveText("1 轮 · 47 条记录 · 2 个 Agent");
      const mainRequestIds = Array.from({ length: 45 }, (_, index) => `context:r${index + 1}`);
      const pinnedHeader = mainRequestIds[0]!;
      const latestTail = mainRequestIds.at(-1)!;
      // The initial/reload read fetches the first request only for the pinned
      // system prompt and keeps it out of the paged history until an earlier
      // page asks for it again.
      const pagedBatches = () => inputCalls.map((batch) => batch.filter((id) => !(
        id === pinnedHeader && batch.includes(latestTail) && batch.length > 1
      )));
      const loadedMainIds = () => new Set(pagedBatches().flat().filter((id) => id.startsWith("context:r")));
      const expectGap = async () => {
        const missing = mainRequestIds.filter((id) => !loadedMainIds().has(id)).length;
        if (missing === 0) await expect(board.locator(".trajectory-gap")).toHaveCount(0);
        else await expect(board.locator(".trajectory-gap")).toContainText(`还有 ${missing} 个更早的请求未加载`);
        return missing;
      };
      // S-01: no fixed 20/21-window constants; the gap is the unloaded count and
      // every request is read once in a bounded, duplicate-free batch.
      expect(inputCalls[0]!.length).toBeGreaterThan(0);
      expect(inputCalls[0]!.length).toBeLessThanOrEqual(40);
      expect(new Set(inputCalls[0]).size).toBe(inputCalls[0]!.length);
      await expectLedgerTail(board, "回答 45");
      let gapLeft = await expectGap();
      expect(gapLeft).toBeGreaterThan(0);

      const earlierButton = board.locator(".trajectory-timeline-earlier");
      if (await earlierButton.count() > 0) {
        await expect(earlierButton).toBeVisible();
        await earlierButton.click();
        await expect.poll(() => inputCalls.length).toBeGreaterThanOrEqual(2);
        await expectGap();
      }
      let guard = 0;
      while (await expectGap() > 0 && guard < 6) {
        guard += 1;
        const gapButton = board.locator(".trajectory-gap button");
        await expect(gapButton).toBeVisible();
        const before = inputCalls.length;
        await gapButton.click();
        await expect.poll(() => inputCalls.length).toBeGreaterThan(before);
      }
      gapLeft = await expectGap();
      expect(gapLeft).toBe(0);
      await expect(board.locator(".trajectory-timeline-earlier")).toHaveCount(0);
      for (const ids of inputCalls.filter((batch) => batch.some((id) => id.startsWith("context:r")))) {
        expect(ids.length).toBeLessThanOrEqual(40);
        expect(new Set(ids).size).toBe(ids.length);
      }
      const flattenedMain = pagedBatches().flat().filter((id) => id.startsWith("context:r"));
      expect(new Set(flattenedMain).size, "each request is read once across pages").toBe(flattenedMain.length);
      expect([...loadedMainIds()].sort()).toEqual([...mainRequestIds].sort());

      const labels = await collectRequestLabels(win, ".trajectory-row:not(.trajectory-sub-row)");
      expect(labels).toEqual(Array.from({ length: 45 }, (_, index) => `请求 ${index + 1}，查看本次调用的完整快照`));

      // Sub-agent earlier page: only its own ledger is read, once per request.
      const list = board.locator(".trajectory-list");
      await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      const callsBeforeSub = inputCalls.length;
      await expect(board.locator(".trajectory-expand")).toBeVisible();
      await board.locator(".trajectory-expand").click();
      await expect(board.locator(".trajectory-subagent-title")).toContainText("核查子任务");
      await expect.poll(() => inputCalls.length).toBeGreaterThanOrEqual(callsBeforeSub + 1);
      const subRequestIds = Array.from({ length: 25 }, (_, index) => `context:sub${index + 1}`);
      const loadedSubIds = () => new Set(inputCalls.slice(callsBeforeSub).flat().filter((id) => id.startsWith("context:sub")));
      expect([...loadedSubIds()].some((id) => subRequestIds.includes(id))).toBe(true);
      let subGuard = 0;
      while (subRequestIds.some((id) => !loadedSubIds().has(id)) && subGuard < 6) {
        subGuard += 1;
        await list.evaluate((element) => { element.scrollTop = element.scrollHeight; element.dispatchEvent(new Event("scroll")); });
        const subEarlier = board.locator(".trajectory-sub-row").filter({ hasText: "加载更早的记录" });
        if (await subEarlier.count() === 0) break;
        await expect(subEarlier).toBeVisible();
        const before = inputCalls.length;
        await subEarlier.getByRole("button", { name: "加载更早的记录" }).click();
        await expect.poll(() => inputCalls.length).toBeGreaterThan(before);
      }
      expect(subGuard).toBeLessThan(6);
      expect([...loadedSubIds()].sort()).toEqual([...subRequestIds].sort());
      const flattenedSub = inputCalls.slice(callsBeforeSub).flat().filter((id) => id.startsWith("context:sub"));
      expect(new Set(flattenedSub).size, "each sub-agent request is read once").toBe(flattenedSub.length);
      expect(inputCalls.slice(callsBeforeSub).flat().every((id) => id.startsWith("context:sub"))).toBe(true);
      const subLabels = await collectRequestLabels(win, ".trajectory-sub-row");
      expect(subLabels).toEqual(Array.from({ length: 25 }, (_, index) => `请求 ${index + 1}，查看本次调用的完整快照`));

      // Search hits loaded rows without losing paging state; folding works.
      const search = board.getByRole("searchbox");
      await search.fill("提示 30");
      await expect(board.locator(".trajectory-row").filter({ hasText: "提示 30" })).toHaveCount(1);
      await expect(board.locator(".trajectory-gap")).toHaveCount(0);
      await search.fill("");
      const turns = board.getByRole("button", { name: "轮次", exact: true });
      await turns.click();
      await expect(board.locator(".trajectory-row[data-kind='user']")).toHaveCount(0);
      await turns.click();
      await expect(board.locator(".trajectory-row[data-kind='user']").first()).toBeVisible();
      expect(pageErrors).toEqual([]);

      // Special rows Session.
      const special = specialRowsFixture(seeded.sessions.special);
      await installSyntheticTrajectory(win, seeded.sessions.special, special);
      await selectSession(win, "特殊行轨迹");
      await openTrajectoryView(win);
      const specialBoard = win.locator(".trajectory");
      await expect(specialBoard.locator(".trajectory-summary")).toHaveText("1 轮 · 2 条记录 · 1 个 Agent");
      const userRows = specialBoard.locator(".trajectory-row[data-kind='user']");
      await expect(userRows.locator(".trajectory-kind")).toHaveText(["客户端自动续跑", "用户"]);
      await expect(userRows.nth(0)).toContainText("自动继续");
      await expect(userRows.nth(1)).toContainText("普通问题");
      const contextRow = specialBoard.locator(".trajectory-row[data-kind='context']").filter({ hasText: "持久状态" });
      await expect(contextRow).toContainText("持久状态 · plan");
      const compactedRow = specialBoard.locator(".trajectory-row[data-kind='compacted']");
      await expect(compactedRow).toContainText("上下文已压缩 · 合并 12 条消息 · 裁剪 3 条工具结果");
      const trimmedRow = specialBoard.locator(".trajectory-row[data-kind='trimmed']");
      await expect(trimmedRow).toContainText("较早的历史记录已变化 · 移出 2 条消息 · 裁剪 1 条工具结果");
      const updateRow = specialBoard.locator(".trajectory-row[data-kind='update']");
      await expect(updateRow.locator(".trajectory-kind")).toHaveText("更新");
      await expect(updateRow).toContainText("系统提示词已更新 · 工具定义已更新");
      await updateRow.click();
      const inspector = specialBoard.locator(".trajectory-inspector");
      await inspector.getByRole("tab", { name: "更新" }).click();
      await expect(inspector).toContainText("更新前");
      await expect(inspector).toContainText("旧的系统提示词");
      await expect(inspector).toContainText("新的系统提示词");
      await expect(inspector).toContainText("− old_tool");
      await expect(inspector).toContainText("+ run_shell");
      const mcpRow = specialBoard.locator(".trajectory-row[data-kind='mcp']");
      await expect(mcpRow).toHaveCount(1);
      await expect(mcpRow.locator(".trajectory-kind")).toHaveText("MCP");
      await expect(mcpRow).toContainText('web_search {"q":"methane"} → 3 results');
      await mcpRow.click();
      await expect(inspector).toHaveAttribute("data-row-kind", "mcp");
      // S-02: the MCP row must be inspectable from the UI with the real tool
      // name, arguments and result/error aligned with the recorded detail —
      // not merely two tabs. Structured tabs are optional while Q5 is pending;
      // whichever surface offers the detail must show the exact recorded value.
      const mcpExpected = special.details?.["m1"] as {
        value: { trace: { args: Record<string, unknown>; name: string; output: string } };
      };
      const mcpTabs = await inspector.getByRole("tab").allTextContents();
      if (mcpTabs.some((label) => /参数|结果|错误|Schema/u.test(label))) {
        for (const tabName of ["参数", "结果"]) {
          if (!mcpTabs.includes(tabName)) continue;
          await inspector.getByRole("tab", { name: tabName }).click();
          if (tabName === "参数") {
            await expect(inspector).toContainText("methane");
            await expect(inspector).toContainText("q");
          } else {
            await expect(inspector).toContainText("3 results");
          }
        }
      } else {
        info.annotations.push({ type: "NOTE", description: "Q5/S-02: MCP inspector has no structured 参数/结果/错误/Schema tabs; verifying via overview + raw JSON" });
      }
      await expect(inspector.getByRole("tab", { name: "概述" })).toBeVisible();
      await inspector.getByRole("tab", { name: "原始 JSON" }).click();
      const mcpRaw = inspector.locator(".trajectory-raw");
      await expect(mcpRaw).toContainText(mcpExpected.value.trace.name);
      await expect(mcpRaw).toContainText('"q": "methane"');
      await expect(mcpRaw).toContainText(mcpExpected.value.trace.output);
      const mcpRawJson = JSON.parse((await mcpRaw.textContent()) ?? "{}") as { trace?: { args?: Record<string, unknown>; name?: string; output?: string } };
      expect(mcpRawJson.trace?.name).toBe(mcpExpected.value.trace.name);
      expect(mcpRawJson.trace?.args).toEqual(mcpExpected.value.trace.args);
      expect(mcpRawJson.trace?.output).toBe(mcpExpected.value.trace.output);
      await expect(inspector).not.toContainText("读取记录详情失败");
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client trajectory API bounds, event budget, corrupt stream tolerance, raw detail truncation from the product contract, detail/result/previous failures and search/earlier-page states (E2E-M07-WIN-12).
   * Steps:
   *   1. Seed paging/corrupt/budget/big-raw/bad-record Sessions and run-events offline; launch the client with SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS=1000 so the embedded API enforces the budget.
   *   2. Probe input-rows 400/400/200 dedupe, unknown Session/detail 404, no-store headers, budget warnings, export counts and corrupt stream tolerance through the API.
   *   3. Open the large raw detail in UI and verify truncation according to the product's own preview contract, show-all/collapse and equality with API detail; inject detail, result and previous failures and verify exact copy or preview fallback.
   *   4. Verify search miss/blank/too-long/same-earlier-page behavior and safe malformed row rendering; restore environment and check normal Session reads.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-12 installed trajectory boundaries trim budgets and surface failures honestly", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-12-");
    const epoch = M07_WIN_EPOCHS[1];
    const stub = await createStub({ replyText: "M07_WIN_12_OK" });
    let client: PackagedClientHandle | undefined;
    const previousBudget = process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS;
    try {
      const seeded = runStoreScript<{
        sessions: { bad: string; big: string; budget: string; corrupt: string; empty: string; normal: string };
      }>(dataDir, `
        const project = await store.createProject("M07 WIN-12 boundaries");
        const make = async (title) => (await store.createSession(project.id, title, {}, {}, { allowUnconfiguredModel: true })).id;
        const budget = await make("预算轨迹");
        const corrupt = await make("损坏流轨迹");
        const big = await make("大JSON轨迹");
        const bad = await make("坏记录轨迹");
        const empty = await make("空边界轨迹");
        const normal = await make("正常对照轨迹");
        for (const sid of [budget, corrupt, big, bad, empty, normal]) {
          await store.appendMessage(sid, "user", "查看轨迹");
          await store.appendMessage(sid, "assistant", "结果。");
        }
        return { sessions: { budget, corrupt, big, bad, empty, normal } };
      `);
      seedTrajectoryRun(dataDir, seeded.sessions.budget, "run-budget", Array.from({ length: 1005 }, (_, index) => ({
        createdAt: "2026-12-01T10:00:01.000Z",
        event: { delta: `chunk-${index + 1}`, type: "assistant.delta" },
        sequence: index + 1,
      })));
      seedTrajectoryRun(dataDir, seeded.sessions.corrupt, "run-corrupt", [
        JSON.stringify({ createdAt: "2026-12-01T10:00:01.000Z", event: { delta: "valid-line", type: "assistant.delta" }, sequence: 1 }),
        "{not valid json",
        JSON.stringify({ createdAt: "bad", event: { delta: "missing-time", type: "assistant.delta" }, sequence: 3 }),
      ]);
      seedTrajectoryRun(dataDir, seeded.sessions.big, "run-big", [{
        createdAt: "2026-12-01T10:00:01.000Z",
        event: {
          trace: { args: { command: "echo big", big: "A".repeat(30_000) }, id: "call-big", name: "run_shell" },
          type: "tool.started",
        },
      }]);
      seedTrajectoryRun(dataDir, seeded.sessions.bad, "run-bad", [
        JSON.stringify({
          createdAt: "2026-12-01T10:00:01.000Z",
          event: { trace: { args: { command: "echo weird" }, id: "call-weird", name: "" }, type: "tool.started" },
          sequence: 1,
        }),
        JSON.stringify({
          event: { label: "no-time", trace: { args: { command: "echo notime" }, id: "call-notime", name: "run_shell" }, type: "tool.started" },
          sequence: 2,
        }),
        JSON.stringify({
          createdAt: "2026-12-01T10:00:03.000Z",
          event: { trace: { args: { command: "x" }, id: "call-long", name: "x".repeat(300) }, type: "tool.started" },
          sequence: 3,
        }),
      ]);

      process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS = "1000";
      try {
        const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
        client = launched.client;
        if (previousBudget === undefined) delete process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS;
        else process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS = previousBudget;
        const win = launched.win;

        // API bounds, dedupe, 404s and no-store headers.
        const base = `/api/sessions/${seeded.sessions.normal}/trajectory`;
        const noIds = await apiResponse(client, `${base}/input-rows`);
        expect(noIds.status).toBe(400);
        expect(noIds.text).toMatch(/ids is required/u);
        expect(noIds.headers.get("cache-control")).toBe("no-store");
        const tooMany = await apiResponse(client, `${base}/input-rows?ids=${Array.from({ length: 41 }, (_, index) => `context:r${index + 1}`).join(",")}`);
        expect(tooMany.status).toBe(400);
        expect(tooMany.text).toMatch(/at most 40 ids per request/u);
        expect(tooMany.headers.get("cache-control")).toBe("no-store");
        const deduped = await apiResponse(client, `${base}/input-rows?ids=${Array.from({ length: 41 }, () => "context:same").join(",")}`);
        expect(deduped.status).toBe(200);
        expect(deduped.headers.get("cache-control")).toBe("no-store");
        const dedupedBody = deduped.json as { requests: Array<{ id: string; missing?: boolean }>; sessionId: string };
        expect(dedupedBody.sessionId).toBe(seeded.sessions.normal);
        expect(dedupedBody.requests).toHaveLength(1);
        expect(dedupedBody.requests[0]).toMatchObject({ id: "context:same", missing: true });
        const missingSession = await apiResponse(client, "/api/sessions/no-such-session/trajectory");
        expect(missingSession.status).toBe(404);
        expect(missingSession.text).toMatch(/Session not found/u);
        const unknownDetail = await apiResponse(client, `${base}/detail?id=never-recorded`);
        expect(unknownDetail.status).toBe(404);
        expect(unknownDetail.text).toMatch(/Trajectory entry not found/u);
        expect(unknownDetail.headers.get("cache-control")).toBe("no-store");

        // Budget trimming warning and export count agreement.
        const budgetIndex = await apiResponse(client, `/api/sessions/${seeded.sessions.budget}/trajectory`);
        expect(budgetIndex.status).toBe(200);
        expect(budgetIndex.headers.get("cache-control")).toBe("no-store");
        const budgetBody = budgetIndex.json as { entries: unknown[]; untimedEntries?: unknown[]; warnings: string[] };
        expect(budgetBody.warnings.some((warning) => warning.includes("Only the newest 1,000 recorded Run events are shown") && warning.includes("5 older events were left out"))).toBe(true);
        expect(budgetBody.entries.length + (budgetBody.untimedEntries?.length ?? 0)).toBeLessThanOrEqual(1000);
        const budgetExport = await apiResponse(client, `/api/sessions/${seeded.sessions.budget}/trajectory/export`);
        expect(budgetExport.status).toBe(200);
        const budgetNdjson = parseNdjson(budgetExport.bytes);
        expect(budgetNdjson.footer).toMatchObject({ entries: budgetNdjson.entries.length, type: "complete" });
        expect((budgetNdjson.header.warnings as string[] | undefined)?.some((warning) => warning.includes("1,000 recorded Run events"))).toBe(true);
        expect(budgetNdjson.footer.entries).toBe((budgetNdjson.header.entries as unknown[]).length + ((budgetNdjson.header.untimedEntries as unknown[] | undefined)?.length ?? 0));

        // Corrupt stream tolerance: no 500, no corrupt text, no fabricated entry.
        const corruptResponse = await apiResponse(client, `/api/sessions/${seeded.sessions.corrupt}/trajectory`);
        expect(corruptResponse.status).toBe(200);
        const corruptText = corruptResponse.text;
        expect(corruptText.includes("not valid json")).toBe(false);
        const corruptEntries = (corruptResponse.json as { entries: Array<{ label?: string; preview?: string }> }).entries;
        expect(corruptEntries.some((entry) => `${entry.label ?? ""} ${entry.preview ?? ""}`.includes("not valid json"))).toBe(false);

        // S-05: raw JSON truncation reads the product's own preview contract
        // instead of hardcoding 20,000, and the expanded text equals the API detail.
        const trajectorySource = readFileSync(join(REPO_ROOT, "apps/desktop/src/views/Trajectory.tsx"), "utf8");
        const previewContract = Number(/RAW_PREVIEW_CHARACTERS\s*=\s*([0-9_]+)/u.exec(trajectorySource)?.[1]?.replaceAll("_", ""));
        expect(previewContract, "the raw preview threshold must come from the product source").toBeGreaterThan(0);
        await selectSession(win, "大JSON轨迹");
        await openTrajectoryView(win);
        const bigBoard = win.locator(".trajectory");
        const bigRow = bigBoard.locator(".trajectory-row").first();
        await expect(bigRow).toBeVisible({ timeout: 30_000 });
        await bigRow.click();
        const inspector = bigBoard.locator(".trajectory-inspector");
        const bigIndex = await trajectoryIndex(client, seeded.sessions.big);
        const bigEntry = bigIndex.entries.find((entry) => entry.kind === "tool");
        expect(bigEntry, "the large event must be indexed").toBeDefined();
        const bigDetail = await trajectoryDetail(client, seeded.sessions.big, bigEntry!.id);
        const expectedFull = JSON.stringify(bigDetail.value, null, 2);
        expect(expectedFull.length).toBeGreaterThan(previewContract);
        await inspector.getByRole("tab", { name: "原始 JSON" }).click();
        const raw = inspector.locator(".trajectory-raw");
        const rawText = await raw.textContent();
        expect(rawText).toBe(`${expectedFull.slice(0, previewContract)}\n…`);
        await expect(inspector.getByRole("button", { name: "显示全部" })).toBeVisible();
        await inspector.getByRole("button", { name: "显示全部" }).click();
        await expect(inspector.getByRole("button", { name: "收起" })).toBeVisible();
        const fullText = await raw.textContent();
        expect(fullText).toBe(expectedFull);
        expect(fullText!).not.toContain("\n…");
        await inspector.getByRole("button", { name: "收起" }).click();
        await expect(inspector.getByRole("button", { name: "显示全部" })).toBeVisible();

        // Detail failure / result fallback / unreadable update predecessor and
        // search/earlier-page states through a synthetic boundary fixture.
        const synonymsSession = "session-m07-win12-bound";
        const main = mainAgent(synonymsSession);
        const entryTool = {
          agentId: main, callId: "call-tool", contextId: "context:r1", eventType: "tool.started",
          id: "entry-tool-1", kind: "tool", label: "run_shell", preview: 'run_shell {"command":"echo ok"}',
          resultEntryId: "entry-result-missing", resultPreview: "预览结果文本", timestamp: TIME(1), turn: 1,
        };
        const entries: Record<string, unknown>[] = [
          { agentId: main, contextId: "context:r1", eventType: "context.captured", id: "entry-in-1", kind: "input", label: "context.captured", timestamp: TIME(0), turn: 1 },
          entryTool,
          { agentId: main, callId: "call-tool", contextId: "context:r1", eventType: "tool.completed", id: "entry-result-missing", kind: "tool", label: "run_shell", resultPreview: "预览结果文本", timestamp: TIME(2), turn: 1 },
          { agentId: main, contextId: "context:r1", eventType: "model.completed", id: "entry-missing-detail", kind: "output", label: "model.completed", preview: "缺少详情的回答", timestamp: TIME(3), turn: 1 },
          { agentId: main, contextId: "context:r1", eventType: "tool.started", id: "entry-long", kind: "tool", label: "x".repeat(300), preview: `long-label-${"y".repeat(400)}`, timestamp: TIME(4), turn: 1 },
        ];
        const requests: Record<string, unknown>[] = [{
          agentId: main, entryId: "entry-in-1", first: true, id: "context:r1", messageCount: 1, toolCount: 1,
          previousEntryId: "missing-prev", systemPrompt: "边界提示",
          rows: [{ kind: "user", position: 0, text: "边界问题" }],
          systemChanged: true, toolsChanged: true, turn: 1,
        }];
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
          requests.push(requestRow(`context:r${index}`, main, index === 2 ? "earlier-page-marker" : `问题 ${index}`, { turn: 1 }));
        }
        const details: Record<string, unknown> = {
          "entry-in-1": { context: { input: { systemPrompt: "边界提示", tools: [] } }, entry: entries[0], value: {} },
          "entry-tool-1": { context: { input: { tools: [{ name: "run_shell" }] } }, entry: entryTool, value: { trace: { args: { command: "echo ok" }, name: "run_shell" } } },
        };
        const bound = {
          details,
          index: {
            agents: [{ id: main, label: "Main" }], capturedAt: TIME(100), entries, schemaVersion: 1,
            sessionId: synonymsSession, warnings: [],
          },
          requests,
        };
        // Feed the fixture from one of the seeded Sessions (the sidebar has no
        // row for the synthetic id); routes match the seeded id.
        const routeSession = seeded.sessions.bad;
        await win.route((url) => url.pathname === `/api/sessions/${routeSession}/trajectory`, async (route) => {
          await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ...bound.index, sessionId: routeSession }), status: 200 });
        });
        await win.route((url) => url.pathname === `/api/sessions/${routeSession}/trajectory/input-rows`, async (route) => {
          const ids = new URL(route.request().url()).searchParams.getAll("ids").flatMap((value) => value.split(",")).filter(Boolean);
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({ requests: ids.map((id) => bound.requests.find((request) => request.id === id) ?? { id, missing: true }), schemaVersion: 1, sessionId: routeSession }),
            status: 200,
          });
        });
        await win.route((url) => url.pathname === `/api/sessions/${routeSession}/trajectory/detail`, async (route) => {
          const id = new URL(route.request().url()).searchParams.get("id") ?? "";
          const detail = bound.details[id];
          if (detail === undefined) {
            await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "Trajectory entry not found" }), status: 404 });
            return;
          }
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(detail), status: 200 });
        });
        await selectSession(win, "坏记录轨迹");
        await openTrajectoryView(win);
        const boundBoard = win.locator(".trajectory");
        const boundInspector = boundBoard.locator(".trajectory-inspector");
        // Search hit in an unloaded earlier page: load it and see the hit once.
        const search = boundBoard.getByRole("searchbox");
        await search.fill("earlier-page-marker");
        const gapButton = boundBoard.locator(".trajectory-gap button");
        await expect(gapButton).toBeVisible();
        await gapButton.click();
        await expect(boundBoard.locator(".trajectory-gap")).toHaveCount(0);
        await expect(boundBoard.locator(".trajectory-row[data-kind='assistant']").filter({ hasText: "earlier-page-marker" })).toHaveCount(1);
        // Nonexistent / blank / very long searches.
        await search.fill("完全没有匹配的词");
        await expect(boundBoard.locator(".trajectory-state")).toHaveText("没有匹配的记录。");
        await search.fill("x".repeat(500));
        await expect(boundBoard.locator(".trajectory-state")).toHaveText("没有匹配的记录。");
        await search.fill("");
        await expect(boundBoard.locator(".trajectory-row").first()).toBeVisible();
        // Missing detail is a read failure, not an empty record.
        await boundBoard.locator(".trajectory-row").filter({ hasText: "缺少详情的回答" }).click();
        await boundInspector.getByRole("tab", { name: "原始 JSON" }).click();
        await expect(boundInspector.locator(".trajectory-notice[role='alert']")).toContainText("读取记录详情失败：");
        await expect(boundInspector.locator(".trajectory-notice[role='alert']")).toContainText("Trajectory entry not found");
        await expect(boundInspector).not.toContainText("没有可显示的原始内容。");
        await win.keyboard.press("Escape");
        // Result detail 404 falls back to resultPreview.
        await boundBoard.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first().click();
        await boundInspector.getByRole("tab", { name: "结果" }).click();
        await expect(boundInspector.locator(".trajectory-raw")).toHaveText("预览结果文本");
        await expect(boundInspector).not.toContainText("读取记录详情失败");
        await win.keyboard.press("Escape");
        // Update row with unreadable previous snapshot says comparison unavailable.
        await boundBoard.locator(".trajectory-row[data-kind='update']").click();
        await boundInspector.getByRole("tab", { name: "更新" }).click();
        await expect(boundInspector.locator(".trajectory-notice")).toContainText("上一条请求无法读取，不能做差异比较");
        await expect(boundInspector).not.toContainText("更新前");
        await win.keyboard.press("Escape");
        await expect(boundBoard.locator(".trajectory-row").filter({ hasText: "long-label-" })).toHaveCount(1);

        // Empty and normal Sessions at the end.
        await selectSession(win, "空边界轨迹");
        await openTrajectoryView(win);
        await expect(win.locator(".trajectory .trajectory-state")).toHaveText("这个会话还没有轨迹。运行一次任务后再来看。");
        await selectSession(win, "正常对照轨迹");
        await openTrajectoryView(win);
        const normalIndex = await apiResponse(client, `/api/sessions/${seeded.sessions.normal}/trajectory`);
        expect(normalIndex.status).toBe(200);
        expect((normalIndex.json as { entries: unknown[] }).entries).toEqual([]);
        await expect(win.locator(".trajectory .trajectory-state")).toHaveText("这个会话还没有轨迹。运行一次任务后再来看。");
      } finally {
        if (previousBudget === undefined) delete process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS;
        else process.env.SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS = previousBudget;
      }
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });
});

  /**
   * E2E-META
   * Purpose: Verify installed-client trajectory concurrency: overlapping poll/refresh responses, session switches under held reads, late detail/result/previous responses and repeated sub-agent expansion never overwrite the last selection, and live final rows match history after reload and cold restart (E2E-M07-WIN-13).
   * Steps:
   *   1. Seed real, sibling and running Sessions; complete one real stub turn and verify the live trajectory API/UI rows survive reload and cold restart unchanged.
   *   2. Start a held running turn and route its trajectory with a held stale index; refresh to the newer ledger, release the older response and verify the newer rows stay and nothing duplicates.
   *   3. Hold a sibling Session's index, switch to another Session and release; then hold detail, result-detail and previous-detail responses while selecting other rows and verify the inspector follows the last selection.
   *   4. Double-click the sub-agent expand control under a held child input-rows read and verify one child read and one expanded group.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-13 installed trajectory races keep the last selection and preserve history", { tag: tags }, async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-13-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_WIN_13_REPLY" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ sessions: { a: string; b: string; live: string } }>(dataDir, `
        const project = await store.createProject("M07 WIN-13 races");
        const make = async (title) => (await store.createSession(project.id, title, {}, {}, { allowUnconfiguredModel: true })).id;
        const a = await make("并发会话A");
        const b = await make("并发会话B");
        const live = await make("直播并发会话");
        for (const sid of [a, b, live]) {
          await store.appendMessage(sid, "user", "并发检查");
          await store.appendMessage(sid, "assistant", "并发结果。");
        }
        return { sessions: { a, b, live } };
      `);
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      await ensureSelectedModel(client, win, stub);
      const pageErrors: string[] = [];
      win.on("pageerror", (error) => pageErrors.push(error.message));

      // 1) Real live trajectory: final API entries and visible rows are the
      // same after a window reload and after a cold restart.
      await selectSession(win, "并发会话A");
      await sendTurn(win, "M07 WIN13 A PROMPT", "M07_WIN_13_REPLY");
      const aRuns = await waitForRunStatus(client, seeded.sessions.a, "completed");
      expect(aRuns.length).toBeGreaterThan(0);
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("M07_WIN_13_REPLY", { timeout: 60_000 });
      const liveEntries = allTrajectoryEntries(await trajectoryIndex(client, seeded.sessions.a));
      expect(liveEntries.length).toBeGreaterThan(0);
      const liveRows = await collectRowSnapshot(win);
      expect(liveRows.length).toBeGreaterThan(0);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await selectSession(win, "并发会话A");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("M07_WIN_13_REPLY", { timeout: 60_000 });
      expect(allTrajectoryEntries(await trajectoryIndex(client, seeded.sessions.a))).toEqual(liveEntries);
      expect(await collectRowSnapshot(win)).toEqual(liveRows);
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      win.on("pageerror", (error) => pageErrors.push(error.message));
      await selectSession(win, "并发会话A");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("M07_WIN_13_REPLY", { timeout: 60_000 });
      expect(allTrajectoryEntries(await trajectoryIndex(client, seeded.sessions.a))).toEqual(liveEntries);
      expect(await collectRowSnapshot(win)).toEqual(liveRows);

      // 2) Held running poll/index vs manual refresh: newest ledger wins.
      await selectSession(win, "直播并发会话");
      await ensureSelectedModel(client, win, stub);
      stub.setHold(true);
      const streamsBefore = stub.streamRequestCount();
      await sendTurn(win, "M07 WIN13 LIVE PROMPT");
      await stub.waitForStreamRequest(streamsBefore + 1);
      await waitForRunStatus(client, seeded.sessions.live, "running");
      const liveV1 = raceFixture(seeded.sessions.live, "V1");
      const liveV2 = raceFixture(seeded.sessions.live, "V2");
      const liveGate = deferredGate();
      let liveIndexCalls = 0;
      const liveBase = `/api/sessions/${seeded.sessions.live}/trajectory`;
      await win.route((url) => url.pathname === liveBase, async (route) => {
        liveIndexCalls += 1;
        if (liveIndexCalls === 1) {
          await liveGate.promise;
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(liveV1.index), status: 200 });
          return;
        }
        await route.fulfill({ contentType: "application/json", body: JSON.stringify(liveV2.index), status: 200 });
      });
      await win.route((url) => url.pathname === `${liveBase}/input-rows`, async (route) => {
        const ids = new URL(route.request().url()).searchParams.getAll("ids").flatMap((value) => value.split(",")).filter(Boolean);
        const pool = [...liveV1.requests, ...liveV2.requests];
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ requests: ids.map((id) => pool.find((request) => request.id === id) ?? { id, missing: true }), schemaVersion: 1, sessionId: seeded.sessions.live }),
          status: 200,
        });
      });
      await win.route((url) => url.pathname === `${liveBase}/detail`, async (route) => {
        const id = new URL(route.request().url()).searchParams.get("id") ?? "";
        const detail = liveV1.details?.[id] ?? liveV2.details?.[id];
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify(detail ?? { error: "Trajectory entry not found" }),
          status: detail === undefined ? 404 : 200,
        });
      });
      // Opening the trajectory issues the held first index request.
      await win.locator(".view-toggle").getByRole("button", { name: "轨迹", exact: true }).click();
      await expect(win.locator(".trajectory")).toBeVisible({ timeout: 30_000 });
      await win.waitForTimeout(50);
      await win.locator(".trajectory-toolbar").getByRole("button", { name: "刷新", exact: true }).click();
      await expect(win.locator(".trajectory")).toContainText("回答 V2", { timeout: 30_000 });
      liveGate.resolve();
      await win.waitForTimeout(250);
      expect.soft(win.locator(".trajectory"), "S-04: a late stale index response must not overwrite the newer ledger").toContainText("回答 V2");
      expect.soft(win.locator(".trajectory")).not.toContainText("回答 V1");
      expect(liveIndexCalls).toBeGreaterThanOrEqual(2);
      stub.release();
      await waitForRunStatus(client, seeded.sessions.live, "completed");
      await win.unroute((url) => url.pathname === liveBase).catch(() => undefined);

      // 3) Sibling Session switch under a held index response.
      const fixtureB = raceFixture(seeded.sessions.b, "B", { child: true, update: true });
      const bGate = deferredGate();
      const childGate = deferredGate();
      let bIndexHeld = true;
      let childHeld = false;
      let childRequests = 0;
      let holdDetailId: string | undefined;
      const detailGates = new Map<string, ReturnType<typeof deferredGate>>();
      const services = await installSyntheticTrajectory(win, seeded.sessions.b, fixtureB, {
        index: async (route) => {
          if (bIndexHeld) {
            bIndexHeld = false;
            await bGate.promise;
          }
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(fixtureB.index), status: 200 });
          return true;
        },
        inputRows: async (ids, route) => {
          const isChild = ids.some((id) => id.startsWith("context:sub"));
          if (isChild) {
            childRequests += 1;
            if (!childHeld) {
              childHeld = true;
              await childGate.promise;
            }
            await route.fulfill({
              contentType: "application/json",
              body: JSON.stringify({ requests: ids.map((id) => fixtureB.requests.find((request) => request.id === id) ?? { id, missing: true }), schemaVersion: 1, sessionId: seeded.sessions.b }),
              status: 200,
            });
            return true;
          }
          return false;
        },
        detail: async (id, route) => {
          const gate = detailGates.get(id);
          if (gate !== undefined) {
            gate.resolve();
            await (detailGates.get(`${id}:release`) ?? deferredGate()).promise;
          }
          const detail = fixtureB.details?.[id];
          if (detail === undefined) return false;
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(detail), status: 200 }).catch(() => undefined);
          return true;
        },
      });
      void services;
      await selectSession(win, "并发会话B");
      await win.locator(".view-toggle").getByRole("button", { name: "轨迹", exact: true }).click();
      await expect(win.locator(".trajectory")).toBeVisible({ timeout: 30_000 });
      await win.waitForTimeout(100);
      await selectSession(win, "并发会话A");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("M07_WIN_13_REPLY");
      bGate.resolve();
      await win.waitForTimeout(250);
      await expect(win.locator(".trajectory")).toContainText("M07_WIN_13_REPLY");
      await expect(win.locator(".trajectory")).not.toContainText("回答 B");

      // 4) Selected-row detail, result detail, previous detail and sub-agent
      // single-flight on Session B.
      await selectSession(win, "并发会话B");
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      const inspector = board.locator(".trajectory-inspector");
      await expect(board).toContainText("回答 B", { timeout: 30_000 });
      const holdDetail = (id: string) => {
        detailGates.set(id, deferredGate());
        detailGates.set(`${id}:release`, deferredGate());
        holdDetailId = id;
      };
      const releaseDetail = async (id: string) => {
        detailGates.get(`${id}:release`)?.resolve();
        detailGates.delete(id);
        detailGates.delete(`${id}:release`);
        if (holdDetailId === id) holdDetailId = undefined;
        await win.waitForTimeout(150);
      };
      // Row 1 detail held; click row 2; release: inspector shows row 2.
      const row1 = board.locator(".trajectory-row[data-kind='assistant']").filter({ hasText: "回答 B" }).first();
      const row2 = board.locator(".trajectory-row[data-kind='assistant']").filter({ hasText: "第二条 B" }).first();
      await expect(row1).toBeVisible();
      await expect(row2).toBeVisible();
      holdDetail("entry-out-1");
      await row1.click();
      await detailGates.get("entry-out-1")!.promise;
      await row2.click();
      await inspector.getByRole("tab", { name: "原始 JSON" }).click();
      await expect(inspector.locator(".trajectory-raw")).toContainText("第二条 B");
      await releaseDetail("entry-out-1");
      await expect(inspector.locator(".trajectory-raw")).toContainText("第二条 B");
      await expect(inspector.locator(".trajectory-raw")).not.toContainText("回答 B");
      await win.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);

      // Result detail held while another row is selected.
      const toolRow = board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first();
      holdDetail("entry-result-1");
      await toolRow.click();
      await inspector.getByRole("tab", { name: "结果" }).click();
      await detailGates.get("entry-result-1")!.promise;
      await row2.click();
      await releaseDetail("entry-result-1");
      await expect(inspector).not.toContainText("结果 B");
      await win.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);

      // Previous detail held while the update row is deselected.
      const updateRow = board.locator(".trajectory-row[data-kind='update']");
      if (await updateRow.count() > 0) {
        holdDetail("entry-prev");
        await updateRow.first().click();
        await detailGates.get("entry-prev")!.promise;
        await row2.click();
        await releaseDetail("entry-prev");
        await expect(inspector).not.toContainText("旧系统提示词 B");
        await win.keyboard.press("Escape");
        await expect(inspector).toHaveCount(0);
      } else {
        info.annotations.push({ type: "NOTE", description: "WIN-13: fixture produced no update row for the previous-detail race" });
      }

      // Sub-agent expand double click under a held child input-rows read.
      await board.locator(".trajectory-list").evaluate((element) => { element.scrollTop = element.scrollHeight; });
      const expand = board.locator(".trajectory-expand").first();
      await expect(expand).toBeVisible({ timeout: 30_000 });
      await expand.dispatchEvent("click");
      await expand.dispatchEvent("click");
      // Re-open while the first child read is still held: the single-flight
      // guard must reuse that read instead of issuing a second one.
      await expand.dispatchEvent("click");
      await expect.poll(() => childRequests).toBeGreaterThanOrEqual(1);
      childGate.resolve();
      await expect(board.locator(".trajectory-subagent-title")).toHaveCount(1);
      await expect(board.locator(".trajectory-subagent-title")).toContainText("并发子任务");
      await expect(board.locator(".trajectory-sub-row").filter({ hasText: "子回答 B" })).toHaveCount(1);
      expect(childRequests, "one child page read for repeated expand clicks").toBe(1);
      expect(pageErrors).toEqual([]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client trajectory failure recovery: index retry, input-rows refresh failure keeping rows, load-earlier failure retaining rows and retrying without duplicates, detail/result/previous failure copy and fallback, sub-agent failure and retry, and poll recovery after temporary aborts (E2E-M07-WIN-14).
   * Steps:
   *   1. Seed a failure Session with two requests, a tool result, an update predecessor and a child Agent; seed a paging Session; launch the client.
   *   2. Inject an initial index 500 then retry, an input-rows 500 followed by success, detail 404, result fallback to resultPreview and unreadable previous snapshot; verify exact copy, retained rows and retry without duplicates.
   *   3. Inject a load-earlier 500 then retry on the paging Session and a first child input-rows failure then collapse/expand retry.
   *   4. Start a held running turn whose first index reads fail and verify the poll recovers to the same final rows once the response succeeds.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-14 installed trajectory failures recover without fabricating rows", { tag: tags }, async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-14-");
    const epoch = M07_WIN_EPOCHS[1];
    const stub = await createStub({ replyText: "M07_WIN_14_REPLY" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ sessions: { fail: string; paging: string; live: string } }>(dataDir, `
        const project = await store.createProject("M07 WIN-14 failures");
        const make = async (title) => (await store.createSession(project.id, title, {}, {}, { allowUnconfiguredModel: true })).id;
        const fail = await make("故障恢复会话");
        const paging = await make("分页错误会话");
        const live = await make("断网恢复会话");
        for (const sid of [fail, paging, live]) {
          await store.appendMessage(sid, "user", "恢复检查");
          await store.appendMessage(sid, "assistant", "恢复结果。");
        }
        return { sessions: { fail, paging, live } };
      `);
      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      await ensureSelectedModel(client, win, stub);
      const pageErrors: string[] = [];
      win.on("pageerror", (error) => pageErrors.push(error.message));
      const fixtureFail = raceFixture(seeded.sessions.fail, "F", { child: true, update: true });
      const fixturePaging = pagingFixture(seeded.sessions.paging);
      const fixtureLive = raceFixture(seeded.sessions.live, "LIVE");
      let failIndex = true;
      let indexCalls = 0;
      let failInputOnce = true;
      let inputCalls = 0;
      let childFailOnce = true;
      const detail404 = new Set(["entry-out-2", "entry-result-1", "entry-prev"]);
      await installSyntheticTrajectory(win, seeded.sessions.fail, fixtureFail, {
        index: async (route) => {
          indexCalls += 1;
          if (failIndex) {
            failIndex = false;
            await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "index-failure" }), status: 500 });
            return true;
          }
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(fixtureFail.index), status: 200 });
          return true;
        },
        inputRows: async (ids, route) => {
          const isChild = ids.some((id) => id.startsWith("context:sub"));
          if (isChild) {
            if (childFailOnce) {
              childFailOnce = false;
              await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "child-input-failure" }), status: 500 });
              return true;
            }
            return false;
          }
          inputCalls += 1;
          if (failInputOnce && inputCalls >= 2) {
            failInputOnce = false;
            await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "input-rows-failure" }), status: 500 });
            return true;
          }
          return false;
        },
        detail: async (id, route) => {
          if (!detail404.has(id)) return false;
          const missing = id === "entry-result-1" || id === "entry-prev";
          if (id === "entry-out-2") {
            await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "Trajectory entry not found" }), status: 404 });
            return true;
          }
          if (missing) {
            await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "Trajectory entry not found" }), status: 404 });
            return true;
          }
          return false;
        },
      });
      let pagingInputCalls = 0;
      let failPagingOnce = true;
      await installSyntheticTrajectory(win, seeded.sessions.paging, fixturePaging, {
        inputRows: async (ids, route) => {
          pagingInputCalls += 1;
          if (ids.length > 0 && pagingInputCalls >= 2 && failPagingOnce) {
            failPagingOnce = false;
            await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "load-earlier-failure" }), status: 500 });
            return true;
          }
          return false;
        },
      });
      let liveIndexCalls = 0;
      await installSyntheticTrajectory(win, seeded.sessions.live, fixtureLive, {
        index: async (route) => {
          liveIndexCalls += 1;
          if (liveIndexCalls <= 2) {
            await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "live-read-failed" }), status: 503 });
            return true;
          }
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(fixtureLive.index), status: 200 });
          return true;
        },
      });

      // 1) Index 500 then retry recovers the complete ledger.
      await selectSession(win, "故障恢复会话");
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      await expect(board.locator(".trajectory-state[role='alert']")).toContainText("读取轨迹失败：");
      await expect(board.locator(".trajectory-state[role='alert']")).toContainText("index-failure");
      await board.locator(".trajectory-state").getByRole("button", { name: "重试" }).click();
      await expect(board).toContainText("回答 F", { timeout: 30_000 });
      await expect(board).toContainText("第二条 F");
      expect(indexCalls).toBeGreaterThanOrEqual(2);

      // 2) Refresh input-rows failure keeps existing rows and clears after retry.
      const rowsBeforeRefresh = await board.locator(".trajectory-row[data-row-key]").count();
      await board.getByRole("button", { name: "刷新", exact: true }).click();
      const notice = board.locator(".trajectory-notice[role='alert']");
      await expect(notice).toContainText("读取新增内容失败：");
      await expect(notice).toContainText("input-rows-failure");
      await expect(board).toContainText("第二条 F");
      expect(await board.locator(".trajectory-row[data-row-key]").count()).toBeGreaterThanOrEqual(rowsBeforeRefresh);
      await board.getByRole("button", { name: "刷新", exact: true }).click();
      await expect(board).toContainText("回答 F");
      await expect(board.locator(".trajectory-notice[role='alert']")).toHaveCount(0);
      const snapshotAfterRecovery = await collectRowSnapshot(win);
      await board.getByRole("button", { name: "刷新", exact: true }).click();
      await expect(board).toContainText("回答 F");
      expect(await collectRowSnapshot(win)).toEqual(snapshotAfterRecovery);

      // Detail 404 is a read failure, not an empty record.
      const row2 = board.locator(".trajectory-row[data-kind='assistant']").filter({ hasText: "第二条 F" }).first();
      await row2.click();
      const inspector = board.locator(".trajectory-inspector");
      await inspector.getByRole("tab", { name: "原始 JSON" }).click();
      await expect(inspector.locator(".trajectory-notice[role='alert']")).toContainText("读取记录详情失败：");
      await expect(inspector.locator(".trajectory-notice[role='alert']")).toContainText("Trajectory entry not found");
      await expect(inspector).not.toContainText("没有可显示的原始内容。");
      await win.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);

      // Result detail 404 falls back to the recorded resultPreview.
      const toolRow = board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first();
      await toolRow.click();
      await inspector.getByRole("tab", { name: "结果" }).click();
      await expect(inspector.locator(".trajectory-raw")).toHaveText("结果 F");
      await expect(inspector).not.toContainText("读取记录详情失败");
      await win.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);

      // Unreadable previous snapshot: comparison unavailable, no false diff.
      const updateRow = board.locator(".trajectory-row[data-kind='update']");
      await expect(updateRow).toHaveCount(1);
      await updateRow.click();
      await inspector.getByRole("tab", { name: "更新" }).click();
      await expect(inspector.locator(".trajectory-notice")).toContainText("上一条请求无法读取，不能做差异比较");
      await expect(inspector).not.toContainText("更新前");
      await win.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);

      // Sub-agent failure then collapse/expand retry succeeds without duplicates.
      await board.locator(".trajectory-list").evaluate((element) => { element.scrollTop = element.scrollHeight; });
      const expand = board.locator(".trajectory-expand").first();
      await expect(expand).toBeVisible({ timeout: 30_000 });
      await expand.click();
      await expect(board.locator(".trajectory-sub-row").filter({ hasText: "读取子 Agent 的轨迹失败" })).toBeVisible({ timeout: 30_000 });
      await expand.click();
      await expand.click();
      await expect(board.locator(".trajectory-subagent-title")).toContainText("并发子任务", { timeout: 30_000 });
      await expect(board.locator(".trajectory-sub-row").filter({ hasText: "子回答 F" })).toHaveCount(1);

      // 3) Load-earlier failure on a large ledger keeps rows and retries cleanly.
      await selectSession(win, "分页错误会话");
      await openTrajectoryView(win);
      const pagingBoard = win.locator(".trajectory");
      await expectLedgerTail(pagingBoard, "回答 45", 30_000);
      const beforeLabels = await collectRequestLabels(win, ".trajectory-row:not(.trajectory-sub-row)");
      const earlier = pagingBoard.locator(".trajectory-timeline-earlier");
      await expect(earlier).toBeVisible();
      await earlier.click();
      await expect(pagingBoard.locator(".trajectory-notice[role='alert']")).toContainText("读取新增内容失败：");
      await expect(pagingBoard.locator(".trajectory-notice[role='alert']")).toContainText("load-earlier-failure");
      await expectLedgerTail(pagingBoard, "回答 45");
      expect(await collectRequestLabels(win, ".trajectory-row:not(.trajectory-sub-row)")).toEqual(beforeLabels);
      await earlier.click();
      await expect.poll(async () => (await collectRequestLabels(win, ".trajectory-row:not(.trajectory-sub-row)")).length)
        .toBeGreaterThan(beforeLabels.length);
      expect.soft(await pagingBoard.locator(".trajectory-notice[role='alert']").count(), "a successful retry should clear the input-rows error").toBe(0);
      const afterLabels = await collectRequestLabels(win, ".trajectory-row:not(.trajectory-sub-row)");
      expect(new Set(afterLabels).size).toBe(afterLabels.length);
      expect(afterLabels.length).toBeGreaterThan(beforeLabels.length);

      // 4) Running reads fail twice then the poll recovers to the same ledger.
      await selectSession(win, "断网恢复会话");
      await ensureSelectedModel(client, win, stub);
      stub.setHold(true);
      const streamsBefore = stub.streamRequestCount();
      await sendTurn(win, "M07 WIN14 LIVE PROMPT");
      await stub.waitForStreamRequest(streamsBefore + 1);
      await waitForRunStatus(client, seeded.sessions.live, "running");
      await openTrajectoryView(win);
      const liveBoard = win.locator(".trajectory");
      await expect(liveBoard.locator(".trajectory-state[role='alert']")).toContainText("读取轨迹失败：", { timeout: 4_000 });
      await expect.soft(liveBoard, "polling should recover the ledger after the temporary read failures").toContainText("回答 LIVE", { timeout: 15_000 });
      expect.soft(await liveBoard.locator(".trajectory-state[role='alert']").count(), "recovered polling should clear the load error").toBe(0);
      expect(liveIndexCalls).toBeGreaterThanOrEqual(3);
      stub.release();
      await waitForRunStatus(client, seeded.sessions.live, "completed");
      await expect.soft(liveBoard).toContainText("回答 LIVE");
      expect(pageErrors).toEqual([]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client trajectory authorization and redaction: unauthenticated 401s, sibling Session isolation, export headers/no-store, recursive redaction across every NDJSON field and UI/DOM/log secret leakage checks (E2E-M07-WIN-15).
   * Steps:
   *   1. Seed sibling Sessions S1 and S2 with offline Run streams: S1 holds nested fake credentials under tool args, results, context and raw payloads; S2 has an unrelated marker.
   *   2. Probe index/detail/input-rows/export without or with a wrong Bearer token, verify S2 cannot read S1 entries and its export never names S1.
   *   3. Read S1 export headers and NDJSON, scan every field recursively for unredacted sensitive keys and plaintext fake values, and check exact counts.
   *   4. Open S1 in the UI, inspect the tool row/args/result/raw JSON, search for plaintext values, scan DOM and logs for credentials without printing them.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-WIN-15 installed trajectory permissions isolate sessions and redact every field", { tag: tags }, async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-win-15-");
    const epoch = M07_WIN_EPOCHS[2];
    const stub = await createStub({ replyText: "M07_WIN_15_OK", apiToken: "m07-win15-stub-secret" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ projectId: string; session1: string; session2: string }>(dataDir, `
        const project = await store.createProject("M07 WIN-15 permissions");
        const s1 = (await store.createSession(project.id, "权限轨迹会话S1", {}, {}, { allowUnconfiguredModel: true })).id;
        const s2 = (await store.createSession(project.id, "权限轨迹会话S2", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [s1, s2]) {
          await store.appendMessage(sid, "user", "权限检查");
          await store.appendMessage(sid, "assistant", "权限结果。");
        }
        return { projectId: project.id, session1: s1, session2: s2 };
      `);
      const main1 = `main:${seeded.session1}`;
      const main2 = `main:${seeded.session2}`;
      const authoring = (agentId: string, runId: string, agentRunId: string, requestExecutionId: string, recordedAt: string) => ({
        agentId, agentRunId, recordedAt, requestExecutionId, turn: 1,
      });
      await seedTrajectoryStreams(dataDir, seeded.session1, "run-s1", {
        main: [
          trajectoryEventLine(1, TIME(1), {
            type: "tool.started",
            evidence: authoring(main1, "run-s1", "agent-run-s1", "run-s1", TIME(1)),
            trace: {
              id: "call-secret", name: "run_shell",
              args: {
                "api_key": "FAKE-API-KEY-1", "apiKey": "FAKE-API-KEY-2", "api_token": "FAKE-API-TOKEN-2",
                "apiToken": "FAKE-API-TOKEN-1", "access_token": "FAKE-ACCESS-1", "refresh_token": "FAKE-REFRESH-1",
                "authorization": "Bearer fake-auth-456", "password": "FAKE-PASSWORD-1", "secret": "FAKE-SECRET-1",
                "clientSecret": "FAKE-CLIENT-1", "cookie": "FAKE-COOKIE-1", "set-cookie": "FAKE-SETCOOKIE-1",
                "nested": { "API_KEY": "FAKE-NESTED-1", "list": [{ "accessToken": "FAKE-LIST-1" }] },
              },
            },
          }),
          trajectoryEventLine(2, TIME(2), {
            type: "tool.completed",
            evidence: authoring(main1, "run-s1", "agent-run-s1", "run-s1", TIME(2)),
            trace: {
              id: "call-secret", name: "run_shell", status: "completed",
              details: { stdout: "FAKE-RESULT-1 api_key=FAKE-RESULT-KEY" },
            },
          }),
          trajectoryEventLine(3, TIME(3), {
            type: "context.captured",
            evidence: authoring(main1, "run-s1", "agent-run-s1", "run-s1", TIME(3)),
            captured: { api_key: "FAKE-CONTEXT-1", authorization: "Bearer FAKE-CONTEXT-AUTH", raw: { password: "FAKE-RAW-1" } },
          }),
          trajectoryEventLine(4, TIME(4), {
            type: "model.completed",
            evidence: authoring(main1, "run-s1", "agent-run-s1", "run-s1", TIME(4)),
            assistantMessage: { role: "assistant", content: "完成" },
          }),
        ],
      });
      await seedTrajectoryStreams(dataDir, seeded.session2, "run-s2", {
        main: [
          trajectoryEventLine(1, TIME(1), {
            type: "tool.started",
            evidence: authoring(main2, "run-s2", "agent-run-s2", "run-s2", TIME(1)),
            trace: { id: "call-s2", name: "run_shell", args: { command: "echo S2-ONLY-MARK" } },
          }),
        ],
      });
      const fakeValues = [
        "FAKE-API-KEY-1", "FAKE-API-KEY-2", "FAKE-API-TOKEN-1", "FAKE-API-TOKEN-2", "FAKE-ACCESS-1",
        "FAKE-REFRESH-1", "fake-auth-456", "FAKE-PASSWORD-1", "FAKE-SECRET-1", "FAKE-CLIENT-1",
        "FAKE-COOKIE-1", "FAKE-SETCOOKIE-1", "FAKE-NESTED-1", "FAKE-LIST-1", "FAKE-RESULT-1",
        "FAKE-RESULT-KEY", "FAKE-CONTEXT-1", "FAKE-CONTEXT-AUTH", "FAKE-RAW-1", "accessToken",
      ];

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      const win = launched.win;
      const s1Base = `/api/sessions/${seeded.session1}/trajectory`;
      const s2Base = `/api/sessions/${seeded.session2}/trajectory`;
      const s1Index = await trajectoryIndex(client, seeded.session1);
      const s1Entries = allTrajectoryEntries(s1Index);
      expect(s1Entries.length).toBeGreaterThan(0);
      const s1Ids = s1Entries.map((entry) => entry.id);

      // 1) Authentication: no or wrong Bearer -> 401 on every trajectory route.
      for (const path of [s1Base, `${s1Base}/detail?id=${encodeURIComponent(s1Ids[0]!)}`, `${s1Base}/input-rows?ids=x`, `${s1Base}/export`]) {
        for (const token of [null, "wrong-token"]) {
          const response = await apiResponse(client, path, { token });
          expect(response.status, `${path} token=${String(token)}`).toBe(401);
          expect(response.text).not.toContain(client.apiToken);
          expect(response.text).not.toContain("FAKE-");
        }
      }

      // 2) Sibling isolation: S2 cannot read S1 entries or export them.
      const crossDetail = await apiResponse(client, `${s2Base}/detail?id=${encodeURIComponent(s1Ids[0]!)}`);
      expect(crossDetail.status).toBe(404);
      expect(crossDetail.text).not.toContain("FAKE-");
      const s2Export = await apiResponse(client, `${s2Base}/export`);
      expect(s2Export.status).toBe(200);
      expect(s2Export.text).toContain("S2-ONLY-MARK");
      expect(s2Export.text).not.toContain("FAKE-");
      expect(s2Export.text).not.toContain(seeded.session1);
      expect(s1Ids.some((id) => s2Export.text.includes(id))).toBe(false);
      const s2Index = await trajectoryIndex(client, seeded.session2);
      expect(allTrajectoryEntries(s2Index).every((entry) => entry.agentId === main2)).toBe(true);

      // 3) Export headers, counts and recursive field scan.
      const exportResponse = await apiResponse(client, `${s1Base}/export`);
      expect(exportResponse.status).toBe(200);
      expect(exportResponse.headers.get("content-type")).toBe("application/x-ndjson");
      expect(exportResponse.headers.get("content-disposition")).toBe("attachment; filename=trajectory.ndjson");
      expect(exportResponse.headers.get("cache-control")).toBe("no-store");
      const parsed = parseNdjson(exportResponse.bytes);
      expect(parsed.header.type).toBe("trajectory");
      expect(parsed.header.sessionId).toBe(seeded.session1);
      expect(parsed.footer).toMatchObject({ type: "complete", entries: parsed.entries.length });
      expect(parsed.entries.length).toBe(s1Entries.length);
      const sensitiveKey = /^(api[_-]?key|api[_-]?token|apikey|apitoken|access[_-]?token|refresh[_-]?token|authorization|password|secret|client[_-]?secret|cookie|set-cookie)$/iu;
      const violations: string[] = [];
      let redactedCount = 0;
      const scan = (value: unknown, path: string): void => {
        if (Array.isArray(value)) { value.forEach((item, index) => scan(item, `${path}[${index}]`)); return; }
        if (value === null || typeof value !== "object") return;
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          const childPath = `${path}.${key}`;
          if (sensitiveKey.test(key)) {
            if (child === "[REDACTED]") redactedCount += 1;
            else if (child !== null && child !== undefined && child !== "") violations.push(`${childPath}=${JSON.stringify(child)}`);
          }
          scan(child, childPath);
        }
      };
      for (const line of [parsed.header, ...parsed.entries, parsed.footer]) scan(line, "$");
      expect.soft(violations, "S-13: every sensitive key in the export must be redacted").toEqual([]);
      expect.soft(redactedCount, "the export should contain redacted credentials").toBeGreaterThan(0);
      const exportText = exportResponse.text;
      for (const fake of fakeValues.filter((value) => value !== "accessToken")) {
        expect.soft(exportText.includes(fake), `plaintext fake credential ${fake} leaked into the export`).toBe(false);
      }
      assertNoSecretText([exportText, JSON.stringify(s1Index)], [client.apiToken, stub.apiToken, "sciencediscovery-memory-graph-local"]);

      // 4) UI inspection and search must not reveal plaintext secrets.
      await selectSession(win, "权限轨迹会话S1");
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      await expect(board).toContainText("run_shell", { timeout: 30_000 });
      const toolRow = board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first();
      await toolRow.click();
      const inspector = board.locator(".trajectory-inspector");
      await expect(inspector).toBeVisible();
      if (await inspector.getByRole("tab", { name: "参数" }).count() > 0) {
        await inspector.getByRole("tab", { name: "参数" }).click();
        await expect(inspector).not.toContainText("FAKE-");
      }
      await inspector.getByRole("tab", { name: "结果" }).click();
      await expect(inspector).not.toContainText("FAKE-RESULT");
      await inspector.getByRole("tab", { name: "原始 JSON" }).click();
      const raw = inspector.locator(".trajectory-raw");
      await expect(raw).toContainText("[REDACTED]");
      expect.soft(await raw.innerText(), "S-13: raw detail must not show fake plaintext").not.toContain("FAKE-");
      await win.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);
      const domText = await win.locator("body").innerText();
      for (const fake of fakeValues.filter((value) => value !== "accessToken")) {
        expect.soft(domText.includes(fake), `plaintext fake credential ${fake} leaked into the UI`).toBe(false);
      }
      const search = board.getByRole("searchbox");
      await search.fill("FAKE-API-KEY-1");
      expect.soft(await board.locator(".trajectory-row").count(), "S-13: searching a secret plaintext must not match a row").toBe(0);
      await search.fill("");
      await expect(board).toContainText("run_shell");

      // Logs under userData/dataDir log folders must not carry the fakes or tokens.
      const logHits = scanLogDirsForSecrets(
        [join(dataDir, "logs"), join(userDataDir, "logs"), userDataDir],
        [client.apiToken, stub.apiToken, "sciencediscovery-memory-graph-local", "FAKE-API-KEY-1", "FAKE-RESULT-1"],
      );
      expect(logHits, `credential found in log files: ${logHits.join(", ")}`).toEqual([]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client trajectory persistence: live completion matches cold-restart history, archived Sessions remain viewable and exportable through the API while refusing new Runs, export counts agree with the index, and no credential leaks (E2E-M07-35).
   * Steps:
   *   1. Seed a Session; launch the installed client with the stub model, send one turn, open the trajectory and record API entries, UI rows and exported NDJSON counts for the live final state.
   *   2. Reload the window and cold-restart the client; verify the same entries and UI rows return and a fresh export carries the same entry set/counts.
   *   3. Archive the Session through the API; verify the sidebar hides it, a new Run is refused with 409, and the API export still returns the same entries; check the read-only UI entry and record whether it offers export (Q6).
   *   4. Scan exports/DOM/logs for credentials and verify counts (header entries+untimed = entry lines = complete.entries).
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and stub token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-35 installed trajectory survives restart and archive stays read-only and exportable", { tag: tags }, async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(540_000);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-35-");
    const epoch = M07_WIN_EPOCHS[3];
    const stub = await createStub({ replyText: "M07_35_REPLY", apiToken: "m07-35-stub-secret" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 35 archive trajectory");
        const sid = (await store.createSession(project.id, "归档轨迹会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "初始消息");
        await store.appendMessage(sid, "assistant", "初始回复。");
        return { sessionId: sid };
      `);
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      await ensureSelectedModel(client, win, stub);
      await selectSession(win, "归档轨迹会话");
      await sendTurn(win, "M07 35 PROMPT", "M07_35_REPLY");
      await waitForRunStatus(client, seeded.sessionId, "completed");
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      await expect(board).toContainText("M07_35_REPLY", { timeout: 60_000 });
      const indexBefore = await trajectoryIndex(client, seeded.sessionId);
      const entriesBefore = allTrajectoryEntries(indexBefore);
      expect(entriesBefore.length).toBeGreaterThan(0);
      const rowsBefore = await collectRowSnapshot(win);
      expect(rowsBefore.length).toBeGreaterThan(0);
      const exportBefore = await apiExport(client, seeded.sessionId);
      const parsedBefore = parseNdjson(exportBefore);
      expect(parsedBefore.header.sessionId).toBe(seeded.sessionId);
      expect(parsedBefore.entries.length).toBe(entriesBefore.length);
      expect(parsedBefore.footer.entries).toBe(entriesBefore.length);
      expect(parsedBefore.entries.map((line) => (line.entry as { id: string }).id))
        .toEqual(entriesBefore.map((entry) => entry.id));
      expect(new Set(entriesBefore.map((entry) => entry.id)).size).toBe(entriesBefore.length);
      const appendOnlyIds = entriesBefore.map((entry) => entry.id);

      // Reload: same final state.
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await selectSession(win, "归档轨迹会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("M07_35_REPLY", { timeout: 60_000 });
      expect(allTrajectoryEntries(await trajectoryIndex(client, seeded.sessionId))).toEqual(entriesBefore);
      expect(await collectRowSnapshot(win)).toEqual(rowsBefore);

      // Cold restart: same entries and rows, fresh export carries the same entry set.
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      await selectSession(win, "归档轨迹会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("M07_35_REPLY", { timeout: 60_000 });
      expect(allTrajectoryEntries(await trajectoryIndex(client, seeded.sessionId))).toEqual(entriesBefore);
      expect(await collectRowSnapshot(win)).toEqual(rowsBefore);
      const exportAfterRestart = await apiExport(client, seeded.sessionId);
      const parsedRestart = parseNdjson(exportAfterRestart);
      expect(parsedRestart.entries.map((line) => (line.entry as { id: string }).id)).toEqual(appendOnlyIds);
      expect(parsedRestart.footer.entries).toBe(entriesBefore.length);
      expect(parsedRestart.header.entries).toEqual(parsedBefore.header.entries);

      // Archive: new Runs are refused, export stays identical, sidebar hides it.
      const archived = await apiResponse(client, `/api/sessions/${seeded.sessionId}/archive`, { method: "POST", body: {} });
      expect(archived.status, archived.text).toBe(200);
      const refusal = await apiResponse(client, `/api/sessions/${seeded.sessionId}/messages`, {
        method: "POST", body: { content: "M07 35 archived new run" },
      });
      expect.soft(refusal.status, "an archived Session must refuse new Runs").toBe(409);
      const runsAfterArchive = await runsOf(client, seeded.sessionId);
      expect(runsAfterArchive.length).toBe(1);
      const exportArchived = await apiExport(client, seeded.sessionId);
      const parsedArchived = parseNdjson(exportArchived);
      expect(parsedArchived.entries.map((line) => (line.entry as { id: string }).id)).toEqual(appendOnlyIds);
      expect(parsedArchived.footer.entries).toBe(entriesBefore.length);
      expect(allTrajectoryEntries(await trajectoryIndex(client, seeded.sessionId))).toEqual(entriesBefore);

      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await expect(win.locator(".side-session-name", { hasText: "归档轨迹会话" })).toHaveCount(0);
      // Read-only UI via 会话管理: opened archived Sessions cannot start a Run;
      // export entry is checked per Q6 (not silently assumed absent).
      await win.getByRole("button", { name: "设置", exact: true }).click();
      const settings = win.getByRole("dialog", { name: "设置" });
      await settings.getByRole("button", { name: "会话管理" }).click();
      const management = settings.locator(".session-management, .settings-panel").first();
      const archivedManagementRow = settings.locator(".session-management-row").filter({ hasText: "归档轨迹会话" }).first();
      await expect(archivedManagementRow).toBeVisible({ timeout: 30_000 });
      await archivedManagementRow.getByRole("button", { name: "打开", exact: true }).click();
      await expect(win.locator(".task-head-title")).toHaveText("归档轨迹会话", { timeout: 30_000 });
      const composer = win.locator("#composer-textarea");
      const composerUsable = await composer.isVisible().catch(() => false) && await composer.isEnabled().catch(() => false);
      expect.soft(composerUsable, "an archived Session must not offer a usable composer").toBe(false);
      const archivedRow = win.locator(".side-row.side-sub").filter({ hasText: "归档轨迹会话" });
      const exportControl = (await archivedRow.count()) > 0
        ? archivedRow.getByRole("button", { name: "会话菜单", exact: true })
        : win.getByRole("button", { name: "会话菜单", exact: true });
      if (await exportControl.count() > 0 && await exportControl.first().isVisible().catch(() => false)) {
        await stubSaveDialog(client.app, join(exportDir, "archived-trajectory.ndjson"));
        await exportControl.first().click();
        const menuExport = win.getByRole("menuitem", { name: "导出", exact: true });
        if (await menuExport.count() > 0) {
          await menuExport.hover();
          await win.getByRole("menuitem", { name: "导出轨迹" }).click();
          const toast = win.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" });
          await expect(toast).toBeVisible({ timeout: 60_000 });
          const exported = parseNdjson(readFileSync(join(exportDir, "archived-trajectory.ndjson")));
          expect(exported.entries.map((line) => (line.entry as { id: string }).id)).toEqual(appendOnlyIds);
        } else {
          info.annotations.push({ type: "NOTE", description: "Q6: archived read-only UI has a session menu but no 导出轨迹 entry" });
        }
      } else {
        info.annotations.push({ type: "NOTE", description: "Q6: archived read-only UI exposes no export entry; export verified through the embedded API" });
        expect(parsedArchived.entries.map((line) => (line.entry as { id: string }).id)).toEqual(appendOnlyIds);
      }
      assertNoSecretText(
        [exportBefore.toString("utf8"), exportArchived.toString("utf8"), await win.locator("body").innerText()],
        [client.apiToken, stub.apiToken, "sciencediscovery-memory-graph-local"],
      );
      const logHits = scanLogDirsForSecrets(
        [join(dataDir, "logs"), join(userDataDir, "logs")],
        [client.apiToken, stub.apiToken],
      );
      expect(logHits, `credential found in log files: ${logHits.join(", ")}`).toEqual([]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client multi-Run and nested sub-agent attribution: every request, tool call/result and reply belongs to its own Run/Agent, identical tool names and prompts do not absorb entries across Runs, nesting keeps parent relationships, sibling Sessions never mix, and reload/cold restart keep the same ledger (E2E-M07-REQ-08).
   * Steps:
   *   1. Seed one Session with two Runs and a child Agent, offline Run streams for main and child containing context, model replies and same-named tool calls in each Run; seed a sibling Session with its own Run.
   *   2. Launch the client and read the trajectory index/detail API: assert every entry's Run/Agent attribution, callId pairing, parent Agent link, no cross-Run absorption and no sibling entries (no `.some` leniency).
   *   3. Open the trajectory UI: check both Runs' replies/tools, expand the child Agent and inspect its tool/reply and details; compare tool detail fields with the API.
   *   4. Reload the window and cold-restart the client, verifying the same entries, order and UI markers; record BLOCKED if the build cannot surface tool rows.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-08 installed multi-Run and sub-agent trajectory entries keep exact attribution", { tag: tags }, async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-08-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_REQ_08_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ sessionId: string; siblingId: string; childId: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-08 attribution");
        const sid = (await store.createSession(project.id, "多运行归属会话", {}, {}, { allowUnconfiguredModel: true })).id;
        const sibling = (await store.createSession(project.id, "兄弟对照会话", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const id of [sid, sibling]) {
          await store.appendMessage(id, "user", "查看归属");
          await store.appendMessage(id, "assistant", "归属结果。");
        }
        const child = await store.createSubagent(sid, "run-1", { description: "嵌套核查子 Agent", prompt: "核查归属", subagentType: "general-purpose" });
        return { sessionId: sid, siblingId: sibling, childId: child.id };
      `);
      const main = `main:${seeded.sessionId}`;
      const child = `subagent:${seeded.childId}`;
      const siblingMain = `main:${seeded.siblingId}`;
      const evid = (agentId: string, agentRunId: string, runId: string, time: string) => ({
        agentId, agentRunId, recordedAt: time, requestExecutionId: runId, turn: 1,
      });
      await seedTrajectoryStreams(dataDir, seeded.sessionId, "run-1", {
        main: [
          trajectoryEventLine(1, TIME(1), { type: "context.captured", evidence: evid(main, "agent-run-1", "run-1", TIME(1)) }),
          trajectoryEventLine(2, TIME(2), {
            type: "model.completed", evidence: evid(main, "agent-run-1", "run-1", TIME(2)),
            assistantMessage: { role: "assistant", content: "RUN1-REPLY" },
          }),
          trajectoryEventLine(3, TIME(3), {
            type: "tool.started", evidence: evid(main, "agent-run-1", "run-1", TIME(3)),
            trace: { id: "call-same", name: "run_shell", args: { command: "echo run1" } },
          }),
          trajectoryEventLine(4, TIME(4), {
            type: "tool.completed", evidence: evid(main, "agent-run-1", "run-1", TIME(4)),
            trace: { id: "call-same", name: "run_shell", status: "completed", details: { stdout: "run1-out" } },
          }),
        ],
        [`subagent-${seeded.childId}`]: [
          trajectoryEventLine(1, TIME(5), { type: "context.captured", evidence: evid(child, "agent-run-child", "run-1", TIME(5)) }),
          trajectoryEventLine(2, TIME(6), {
            type: "tool.started", evidence: evid(child, "agent-run-child", "run-1", TIME(6)),
            trace: { id: "child-call", name: "run_shell", args: { command: "echo child" } },
          }),
          trajectoryEventLine(3, TIME(7), {
            type: "tool.completed", evidence: evid(child, "agent-run-child", "run-1", TIME(7)),
            trace: { id: "child-call", name: "run_shell", status: "completed", details: { stdout: "child-out" } },
          }),
          trajectoryEventLine(4, TIME(8), {
            type: "model.completed", evidence: evid(child, "agent-run-child", "run-1", TIME(8)),
            assistantMessage: { role: "assistant", content: "CHILD-REPLY" },
          }),
        ],
      }, { queueOrder: 1, prompt: "RUN1-PROMPT" });
      await seedTrajectoryStreams(dataDir, seeded.sessionId, "run-2", {
        main: [
          trajectoryEventLine(1, TIME(10), { type: "context.captured", evidence: evid(main, "agent-run-2", "run-2", TIME(10)) }),
          trajectoryEventLine(2, TIME(11), {
            type: "model.completed", evidence: evid(main, "agent-run-2", "run-2", TIME(11)),
            assistantMessage: { role: "assistant", content: "RUN2-REPLY" },
          }),
          trajectoryEventLine(3, TIME(12), {
            type: "tool.started", evidence: evid(main, "agent-run-2", "run-2", TIME(12)),
            trace: { id: "call-2", name: "run_shell", args: { command: "echo run2" } },
          }),
          trajectoryEventLine(4, TIME(13), {
            type: "tool.completed", evidence: evid(main, "agent-run-2", "run-2", TIME(13)),
            trace: { id: "call-2", name: "run_shell", status: "completed", details: { stdout: "run2-out" } },
          }),
        ],
      }, { queueOrder: 2, prompt: "RUN2-PROMPT" });
      await seedTrajectoryStreams(dataDir, seeded.siblingId, "run-sibling", {
        main: [
          trajectoryEventLine(1, TIME(1), { type: "context.captured", evidence: evid(siblingMain, "agent-run-sib", "run-sibling", TIME(1)) }),
          trajectoryEventLine(2, TIME(2), {
            type: "model.completed", evidence: evid(siblingMain, "agent-run-sib", "run-sibling", TIME(2)),
            assistantMessage: { role: "assistant", content: "SIBLING-ONLY" },
          }),
        ],
      });

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      const index = await trajectoryIndex(client, seeded.sessionId);
      const entries = allTrajectoryEntries(index);
      // S-03: every entry belongs to one of this Session's Runs/Agents; no
      // sibling entries and no duplicate identities (no `.some` leniency).
      const foreignAgents = entries.filter((entry) => entry.agentId !== main && entry.agentId !== child);
      expect(foreignAgents).toEqual([]);
      const foreignRuns = entries.filter((entry) => entry.requestExecutionId !== undefined
        && entry.requestExecutionId !== "run-1" && entry.requestExecutionId !== "run-2");
      expect(foreignRuns).toEqual([]);
      const run1 = entries.filter((entry) => entry.requestExecutionId === "run-1");
      const run2 = entries.filter((entry) => entry.requestExecutionId === "run-2");
      expect(run1.length).toBeGreaterThan(0);
      expect(run2.length).toBeGreaterThan(0);
      // The child Agent's creation also records a non-event system step with
      // no requestExecutionId; every Run event itself must carry its Run id.
      const unattributed = entries.filter((entry) => entry.requestExecutionId === undefined);
      expect(unattributed.every((entry) => entry.eventType === "subagent.step"),
        `unexpected entries without a Run id: ${JSON.stringify(unattributed)}`).toBe(true);
      expect(entries.filter((entry) => entry.requestExecutionId !== undefined).length).toBe(run1.length + run2.length);
      const ids = entries.map((entry) => entry.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(entries.some((entry) => JSON.stringify(entry).includes("SIBLING-ONLY"))).toBe(false);
      const toolEntries = entries.filter((entry) => entry.kind === "tool");
      if (toolEntries.length === 0) skipBlocked(info, "this build does not surface tool rows in the installed trajectory index");
      expect(toolEntries.length).toBeGreaterThanOrEqual(4);
      const run1Tool = toolEntries.filter((entry) => entry.requestExecutionId === "run-1" && entry.agentId === main);
      const run2Tool = toolEntries.filter((entry) => entry.requestExecutionId === "run-2" && entry.agentId === main);
      const childTools = toolEntries.filter((entry) => entry.agentId === child);
      expect(run1Tool.map((entry) => entry.callId)).toContain("call-same");
      expect(run2Tool.map((entry) => entry.callId)).toContain("call-2");
      expect(run2Tool.map((entry) => entry.callId)).not.toContain("call-same");
      expect(childTools.map((entry) => entry.callId)).toContain("child-call");
      const childAgent = index.agents.find((agent) => agent.id === child);
      expect(childAgent?.parentId, "Q15: child Agent must keep its parent Agent link").toBe(main);
      expect(childAgent?.parentRunId, "Q15: child Agent must keep its parent Run link").toBe("run-1");
      const mainReplies = entries.filter((entry) => entry.kind === "output");
      expect(mainReplies.filter((entry) => entry.requestExecutionId === "run-1").length).toBeGreaterThan(0);
      expect(mainReplies.filter((entry) => entry.requestExecutionId === "run-2").length).toBeGreaterThan(0);
      // Tool call and result pair by callId inside their Run/Agent only.
      for (const [scopeRun, scopeAgent, callId, expectedText] of [
        ["run-1", main, "call-same", "run1-out"],
        ["run-2", main, "call-2", "run2-out"],
        ["run-1", child, "child-call", "child-out"],
      ] as const) {
        const paired = entries.filter((entry) => entry.kind === "tool" && entry.requestExecutionId === scopeRun
          && entry.agentId === scopeAgent && entry.callId === callId);
        expect(paired.length, `call ${callId} should have call/result entries`).toBeGreaterThanOrEqual(1);
        const detailTexts: string[] = [];
        for (const entry of paired) {
          const detail = await trajectoryDetail(client, seeded.sessionId, entry.id);
          detailTexts.push(JSON.stringify(detail.value));
        }
        expect(detailTexts.join("\\n")).toContain(expectedText);
      }

      await selectSession(win, "多运行归属会话");
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      await expect(board).toContainText("RUN1-REPLY", { timeout: 30_000 });
      await expect(board).toContainText("RUN2-REPLY");
      await expect(board).toContainText('run_shell {"command":"echo run1"}');
      await expect(board).toContainText('run_shell {"command":"echo run2"}');
      await expect(board).not.toContainText("SIBLING-ONLY");
      await expect(board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "run_shell" }).first()).toBeVisible();
      const toolRow = board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "echo run1" }).first();
      await toolRow.click();
      const inspector = board.locator(".trajectory-inspector");
      await inspector.getByRole("tab", { name: "参数" }).click();
      await expect(inspector).toContainText("echo run1");
      await inspector.getByRole("tab", { name: "结果" }).click();
      await expect(inspector).toContainText("run1-out");
      await win.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);

      // Child Agent expands its own ledger and reply/tool.
      await board.locator(".trajectory-list").evaluate((element) => { element.scrollTop = element.scrollHeight; });
      const expand = board.locator(".trajectory-expand").first();
      await expect(expand).toBeVisible({ timeout: 30_000 });
      await expand.click();
      await expect(board.locator(".trajectory-subagent-title")).toContainText("嵌套核查子 Agent");
      await expect(board).toContainText("CHILD-REPLY");
      await expect(board).toContainText('run_shell {"command":"echo child"}');
      await expect(board.locator(".trajectory-sub-row").filter({ hasText: "child-out" })).toHaveCount(1);
      const childRow = board.locator(".trajectory-sub-row[data-kind='tool']").filter({ hasText: "echo child" }).first();
      await childRow.click();
      await expect(inspector).toBeVisible();
      await inspector.getByRole("tab", { name: "原始 JSON" }).click();
      await expect(inspector.locator(".trajectory-raw")).toContainText("echo child");
      await win.keyboard.press("Escape");

      // Reload and cold restart keep exact attribution and order.
      const apiSnapshot = JSON.stringify(entries);
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await selectSession(win, "多运行归属会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("RUN1-REPLY", { timeout: 60_000 });
      expect(JSON.stringify(allTrajectoryEntries(await trajectoryIndex(client, seeded.sessionId)))).toBe(apiSnapshot);
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      await selectSession(win, "多运行归属会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("RUN2-REPLY", { timeout: 60_000 });
      expect(JSON.stringify(allTrajectoryEntries(await trajectoryIndex(client, seeded.sessionId)))).toBe(apiSnapshot);
      await expect(win.locator(".trajectory").locator(".trajectory-row").filter({ hasText: "RUN1-REPLY" })).toHaveCount(1);
      // Sibling Session places none of these entries in its own trajectory.
      const siblingIndex = await trajectoryIndex(client, seeded.siblingId);
      expect(allTrajectoryEntries(siblingIndex).every((entry) => entry.agentId === siblingMain)).toBe(true);
      expect(JSON.stringify(siblingIndex).includes("RUN1-REPLY")).toBe(false);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify viewing, searching, refreshing, exporting, restarting and appending a new Run to an installed-client trajectory never re-executes old tools or rewrites old entries, workspace side-effect files or artifact versions, and new exports append without changing older files (E2E-M07-REQ-09).
   * Steps:
   *   1. Seed a Session with one completed Run stream, a workspace side-effect marker and an artifact version; record marker mtime/bytes, artifact versions, the Run list and the trajectory entry snapshot.
   *   2. Launch the client, open the trajectory, search, inspect rows/raw JSON, refresh, switch to a sibling Session and back, export to a file and monitor all write-like session requests; verify no re-execution and unchanged data.
   *   3. Cold-restart the client and re-check the same trajectory and side effects.
   *   4. Append a new real stub turn to the same Session, verify old entries stay a prefix of the new history, the old export file is byte-identical, a new export contains the addition, and the marker/artifact versions stay unchanged.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir and stub-run workspace removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-09 installed trajectory viewing and export stay read-only across restart and a new Run", { tag: tags }, async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir, exportDir } = winWorkRoot("m07-req-09-");
    const epoch = M07_WIN_EPOCHS[1];
    const stub = await createStub({ replyText: "M07_REQ_09_REPLY" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ projectId: string; sessionId: string; siblingId: string; artifactId: string; versionId: string; markerPath: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-09 readonly");
        const sid = (await store.createSession(project.id, "只读轨迹会话", {}, {}, { allowUnconfiguredModel: true })).id;
        const sibling = (await store.createSession(project.id, "只读兄弟会话", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const id of [sid, sibling]) {
          await store.appendMessage(id, "user", "只读检查");
          await store.appendMessage(id, "assistant", "只读结果。");
        }
        const artifact = await store.createArtifactVersion({
          content: await cas.put("artifact,value\\n1,immutable\\n"), kind: "dataset", logicalName: "immutable.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sid, turnId: "turn-ro",
        });
        const markerPath = join(store.workspacePath(sid), "side-effect.txt");
        mkdirSync(dirname(markerPath), { recursive: true });
        writeFileSync(markerPath, "M07-REQ09-SIDE-EFFECT-MARKER", "utf8");
        return { projectId: project.id, sessionId: sid, siblingId: sibling, artifactId: artifact.artifact.id,
          versionId: artifact.version.id, markerPath };
      `);
      const main = `main:${seeded.sessionId}`;
      const evidence = { agentId: main, agentRunId: "agent-run-ro", recordedAt: TIME(1), requestExecutionId: "run-ro", turn: 1 };
      await seedTrajectoryStreams(dataDir, seeded.sessionId, "run-ro", {
        main: [
          trajectoryEventLine(1, TIME(1), { type: "context.captured", evidence }),
          trajectoryEventLine(2, TIME(2), {
            type: "tool.started", evidence: { ...evidence, recordedAt: TIME(2) },
            trace: { id: "call-ro", name: "run_shell", args: { command: "echo READONLY-TOOL" } },
          }),
          trajectoryEventLine(3, TIME(3), {
            type: "tool.completed", evidence: { ...evidence, recordedAt: TIME(3) },
            trace: { id: "call-ro", name: "run_shell", status: "completed", details: { stdout: "READONLY-TOOL-OUT" } },
          }),
          trajectoryEventLine(4, TIME(4), {
            type: "model.completed", evidence: { ...evidence, recordedAt: TIME(4) },
            assistantMessage: { role: "assistant", content: "READONLY-REPLY" },
          }),
        ],
      }, { status: "completed" });

      const markerBefore = { bytes: readFileSync(seeded.markerPath), mtimeMs: statSync(seeded.markerPath).mtimeMs };
      const launch = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launch.client;
      let win = launch.win;
      await ensureSelectedModel(client, win, stub);
      const indexBefore = allTrajectoryEntries(await trajectoryIndex(client, seeded.sessionId));
      expect(indexBefore.length).toBeGreaterThan(0);
      const runsBefore = await runsOf(client, seeded.sessionId);
      expect(runsBefore.length).toBe(1);
      const versionsBefore = await apiJson<Array<{ content: { hash: string }; id: string }>>(
        client, `/api/sessions/${seeded.sessionId}/artifacts/${seeded.artifactId}/versions`,
      );
      const versionsBeforeHash = versionsBefore[0]!.content.hash;
      expect(versionsBefore.map((version) => version.id)).toEqual([seeded.versionId]);
      const contentBefore = await apiResponse(client, `/api/sessions/${seeded.sessionId}/artifact-versions/${seeded.versionId}/content`);
      expect(contentBefore.text).toBe("artifact,value\n1,immutable\n");
      const eventsDir = join(dataDir, "run-events", seeded.sessionId, "run-ro", "main.jsonl");
      const eventsMtime = statSync(eventsDir).mtimeMs;

      const mutatingRequests: Array<{ method: string; path: string }> = [];
      win.on("request", (request) => {
        const method = request.method();
        const path = new URL(request.url()).pathname;
        if (["POST", "PUT", "PATCH", "DELETE"].includes(method)
          && /^\/api\/sessions\/[^/]+\/(messages|runs|workspace|artifacts|artifact-versions)/u.test(path)) {
          mutatingRequests.push({ method, path });
        }
      });

      // Read-only UI operations: search, row/raw inspection, refresh, sibling switch, export.
      await selectSession(win, "只读轨迹会话");
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      await expect(board).toContainText("READONLY-REPLY", { timeout: 30_000 });
      await board.getByRole("searchbox").fill("READONLY-TOOL");
      // The tool call and its completion fold into one row keyed by callId.
      await expect(board.locator(".trajectory-row").filter({ hasText: "READONLY-TOOL" })).toHaveCount(1);
      await board.getByRole("searchbox").fill("");
      const toolRow = board.locator(".trajectory-row[data-kind='tool']").filter({ hasText: "READONLY-TOOL" }).first();
      await toolRow.click();
      const inspector = board.locator(".trajectory-inspector");
      await inspector.getByRole("tab", { name: "原始 JSON" }).click();
      await expect(inspector.locator(".trajectory-raw")).toContainText("READONLY-TOOL");
      await win.keyboard.press("Escape");
      await board.getByRole("button", { name: "刷新", exact: true }).click();
      await expect(board).toContainText("READONLY-REPLY");
      await selectSession(win, "只读兄弟会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("这个会话还没有轨迹。");
      await selectSession(win, "只读轨迹会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("READONLY-REPLY");
      const exportPath = join(exportDir, "readonly-export.ndjson");
      await stubSaveDialog(client.app, exportPath);
      await exportTrajectoryFrom(win, "只读轨迹会话");
      await expect(win.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" })).toBeVisible({ timeout: 60_000 });
      const exportedBytes = readFileSync(exportPath);
      const exportedParsed = parseNdjson(exportedBytes);
      expect(exportedParsed.entries.length).toBe(indexBefore.length);
      expect(mutatingRequests, "viewing/searching/exporting must not submit any write request").toEqual([]);
      expect(readFileSync(seeded.markerPath).equals(markerBefore.bytes)).toBe(true);
      expect(statSync(seeded.markerPath).mtimeMs).toBe(markerBefore.mtimeMs);
      expect(statSync(eventsDir).mtimeMs).toBe(eventsMtime);
      expect((await runsOf(client, seeded.sessionId)).length).toBe(1);
      expect(allTrajectoryEntries(await trajectoryIndex(client, seeded.sessionId))).toEqual(indexBefore);
      const versionsAfter = await apiJson<Array<{ id: string }>>(
        client, `/api/sessions/${seeded.sessionId}/artifacts/${seeded.artifactId}/versions`,
      );
      expect(versionsAfter.map((version) => version.id)).toEqual([seeded.versionId]);
      const contentAfter = await apiResponse(client, `/api/sessions/${seeded.sessionId}/artifact-versions/${seeded.versionId}/content`);
      expect(contentAfter.text).toBe(contentBefore.text);

      // Cold restart: still read-only, same state and side effects.
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      await ensureSelectedModel(client, win, stub);
      await selectSession(win, "只读轨迹会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("READONLY-REPLY", { timeout: 60_000 });
      expect(allTrajectoryEntries(await trajectoryIndex(client, seeded.sessionId))).toEqual(indexBefore);
      expect((await runsOf(client, seeded.sessionId)).length).toBe(1);
      expect(readFileSync(seeded.markerPath).equals(markerBefore.bytes)).toBe(true);
      expect(statSync(seeded.markerPath).mtimeMs).toBe(markerBefore.mtimeMs);

      // S-15: append a new real Run; old entries stay an unchanged prefix,
      // the old export file and old artifact version stay byte-identical.
      await win.keyboard.press("Escape");
      const conversation = win.locator(".view-toggle").getByRole("button", { name: "对话", exact: true });
      if (await conversation.count() > 0) await conversation.click();
      const composer = win.locator("#composer-textarea");
      await expect(composer).toBeEnabled({ timeout: 30_000 });
      await composer.fill("M07 REQ09 APPEND PROMPT");
      const responsePromise = win.waitForResponse((response) => response.request().method() === "POST"
        && /\/api\/sessions\/[^/]+\/messages$/u.test(new URL(response.url()).pathname), { timeout: 60_000 });
      await composer.press("Enter");
      const messageResponse = await responsePromise;
      expect(messageResponse.status()).toBe(200);
      await expect(win.getByText("M07_REQ_09_REPLY", { exact: true }).first()).toBeVisible({ timeout: 90_000 });
      await expect.poll(async () => (await runsOf(client!, seeded.sessionId)).map((run) => run.status))
        .toEqual(["completed", "completed"]);
      const runsAfter = await runsOf(client, seeded.sessionId);
      expect(runsAfter.length).toBe(2);
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("M07_REQ_09_REPLY", { timeout: 60_000 });
      const indexAfter = allTrajectoryEntries(await trajectoryIndex(client, seeded.sessionId));
      expect(indexAfter.length).toBeGreaterThan(indexBefore.length);
      expect(indexAfter.slice(0, indexBefore.length)).toEqual(indexBefore);
      expect(readFileSync(exportPath).equals(exportedBytes), "the old export file must stay unchanged").toBe(true);
      const secondExportPath = join(exportDir, "readonly-export-appended.ndjson");
      await stubSaveDialog(client.app, secondExportPath);
      await exportTrajectoryFrom(win, "只读轨迹会话");
      await expect(win.locator(".toast.toast-info").filter({ hasText: "已导出轨迹：" }).last()).toBeVisible({ timeout: 60_000 });
      const secondExport = parseNdjson(readFileSync(secondExportPath));
      expect(secondExport.entries.length).toBe(indexAfter.length);
      expect(secondExport.entries.map((line) => (line.entry as { id: string }).id))
        .toEqual(indexAfter.map((entry) => entry.id));
      expect(readFileSync(seeded.markerPath).equals(markerBefore.bytes)).toBe(true);
      expect(statSync(seeded.markerPath).mtimeMs).toBe(markerBefore.mtimeMs);
      const versionsFinal = await apiJson<Array<{ id: string; content: { hash: string } }>>(
        client, `/api/sessions/${seeded.sessionId}/artifacts/${seeded.artifactId}/versions`,
      );
      expect(versionsFinal.map((version) => version.id)).toEqual([seeded.versionId]);
      expect(versionsFinal[0]!.content.hash).toBe(versionsBeforeHash);
      const contentFinal = await apiResponse(client, `/api/sessions/${seeded.sessionId}/artifact-versions/${seeded.versionId}/content`);
      expect(contentFinal.text).toBe("artifact,value\n1,immutable\n");
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client live trajectory reconnect/replay and concurrent load-earlier/refresh: duplicate or reordered frames never duplicate rows, gap counts follow unloaded requests, each request is read once in order, child paging stays independent, and the settled ledger survives refresh and cold restart (E2E-M07-REQ-10).
   * Steps:
   *   1. Seed a Session with a held real stub turn, route its trajectory to a 45-request paging fixture with a child Agent, and open the live board.
   *   2. Verify the gap equals the unloaded requests, load an earlier page and trigger a manual refresh concurrently, then load remaining pages and verify every request is read once in order and no row duplicates.
   *   3. Replay a duplicate/reordered index during refresh and then restore; inject two failed index reads followed by success; verify no duplicate rows, retained rows and recovery without permanent loading.
   *   4. Expand the child Agent and load its earlier page independently; release the turn, cold-restart with the same routes and verify the settled ledger matches.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-10 installed trajectory reconnect replay and paging refresh stay deduplicated", { tag: tags }, async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-10-");
    const epoch = M07_WIN_EPOCHS[2];
    const stub = await createStub({ replyText: "M07_REQ_10_REPLY" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-10 reconnect");
        const sid = (await store.createSession(project.id, "重连分页会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "重连检查");
        await store.appendMessage(sid, "assistant", "重连结果。");
        return { sessionId: sid };
      `);
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      await ensureSelectedModel(client, win, stub);
      await selectSession(win, "重连分页会话");
      stub.setHold(true);
      const streamsBefore = stub.streamRequestCount();
      await sendTurn(win, "M07 REQ10 LIVE PROMPT");
      await stub.waitForStreamRequest(streamsBefore + 1);
      await waitForRunStatus(client, seeded.sessionId, "running");

      const fixture = pagingFixture(seeded.sessionId);
      let replayIndex: Record<string, unknown> | undefined;
      let failIndices = 0;
      let indexMode: "normal" | "fail" | "replay" = "normal";
      let indexCalls = 0;
      const mainRequestIds = Array.from({ length: 45 }, (_, index) => `context:r${index + 1}`);
      const pinnedHeader = mainRequestIds[0]!;
      const latestTail = mainRequestIds.at(-1)!;
      const batches: string[][] = [];
      const installRoutes = async (page: Page) => {
        await installSyntheticTrajectory(page, seeded.sessionId, fixture, {
          index: async (route) => {
            indexCalls += 1;
            if (indexMode === "fail" && failIndices > 0) {
              failIndices -= 1;
              await route.fulfill({ contentType: "application/json", body: JSON.stringify({ error: "trajectory-reconnect-lost" }), status: 503 });
              return true;
            }
            if (indexMode === "replay" && replayIndex !== undefined) {
              await route.fulfill({ contentType: "application/json", body: JSON.stringify(replayIndex), status: 200 });
              return true;
            }
            await route.fulfill({ contentType: "application/json", body: JSON.stringify(fixture.index), status: 200 });
            return true;
          },
          inputRows: async (ids, route) => {
            batches.push(ids);
            const requests = ids.map((id) => fixture.requests.find((request) => request.id === id) ?? { id, missing: true });
            await route.fulfill({
              contentType: "application/json",
              body: JSON.stringify({ requests, schemaVersion: 1, sessionId: seeded.sessionId }),
              status: 200,
            });
            return true;
          },
        });
      };
      await installRoutes(win);
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      await expectLedgerTail(board, "回答 45", 30_000);
      // The first request fetched with a reload page only feeds the pinned
      // system prompt, not the paged history; exclude that header-only read.
      const pagedBatches = () => batches.map((batch) => batch.filter((id) => !(
        id === pinnedHeader && batch.includes(latestTail) && batch.length > 1
      )));
      const loadedMain = () => new Set(pagedBatches().flat().filter((id) => id.startsWith("context:r")));
      const gapText = async () => {
        const missing = mainRequestIds.filter((id) => !loadedMain().has(id)).length;
        if (missing === 0) await expect(board.locator(".trajectory-gap")).toHaveCount(0);
        else await expect(board.locator(".trajectory-gap")).toContainText(`还有 ${missing} 个更早的请求未加载`);
        return missing;
      };
      let gap = await gapText();
      expect(gap).toBeGreaterThan(0);

      // Concurrent earlier-page load and manual refresh.
      const earlier = board.locator(".trajectory-timeline-earlier");
      await expect(earlier).toBeVisible();
      await Promise.all([
        earlier.click(),
        board.getByRole("button", { name: "刷新", exact: true }).click(),
      ]);
      await win.waitForTimeout(400);
      gap = await gapText();
      let guard = 0;
      while (gap > 0 && guard < 6) {
        guard += 1;
        const before = batches.length;
        if (await board.locator(".trajectory-gap button").count() > 0) await board.locator(".trajectory-gap button").click();
        else if (await board.locator(".trajectory-timeline-earlier").count() > 0) await board.locator(".trajectory-timeline-earlier").click();
        else break;
        await expect.poll(() => batches.length).toBeGreaterThan(before);
        gap = await gapText();
      }
      expect(gap).toBe(0);
      for (const batch of batches) {
        expect(batch.length).toBeLessThanOrEqual(40);
        expect(new Set(batch).size).toBe(batch.length);
      }
      const allMainBatches = pagedBatches().flat().filter((id) => id.startsWith("context:r"));
      expect(new Set(allMainBatches).size).toBe(allMainBatches.length);
      expect([...loadedMain()].sort()).toEqual([...mainRequestIds].sort());
      const labels = await collectRequestLabels(win, ".trajectory-row:not(.trajectory-sub-row)");
      expect(labels).toEqual(Array.from({ length: 45 }, (_, index) => `请求 ${index + 1}，查看本次调用的完整快照`));

      // Replay duplicate/reordered frames: rows stay unique after a refresh.
      const entries = fixture.index.entries as unknown[];
      replayIndex = {
        ...fixture.index,
        entries: [...entries.slice().reverse(), ...entries.map((entry) => ({ ...(entry as Record<string, unknown>) }))],
      };
      indexMode = "replay";
      await board.getByRole("button", { name: "刷新", exact: true }).click();
      await win.waitForTimeout(400);
      const replayKeys = await board.locator(".trajectory-row[data-row-key]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-row-key")));
      expect.soft(new Set(replayKeys).size, "replayed duplicate frames must not create duplicate rows").toBe(replayKeys.length);
      indexMode = "normal";
      replayIndex = undefined;
      await board.getByRole("button", { name: "刷新", exact: true }).click();
      await expectLedgerTail(board, "回答 45");
      for (let step = 0; step < 6 && await gapText() > 0; step += 1) {
        const before = batches.length;
        await board.locator(".trajectory-gap button").click();
        await expect.poll(() => batches.length).toBeGreaterThan(before);
      }
      expect(await gapText()).toBe(0);

      // Two failed index reads then success: existing rows stay and recover.
      indexMode = "fail";
      failIndices = 2;
      await board.getByRole("button", { name: "刷新", exact: true }).click();
      await expect(board.locator(".trajectory-state[role='alert']")).toContainText("trajectory-reconnect-lost", { timeout: 30_000 });
      await board.getByRole("button", { name: "刷新", exact: true }).click();
      await expect(board.locator(".trajectory-state[role='alert']")).toContainText("trajectory-reconnect-lost");
      indexMode = "normal";
      await board.locator(".trajectory-state").getByRole("button", { name: "重试" }).click();
      await expectLedgerTail(board, "回答 45", 30_000);
      await expect(board.locator(".trajectory-state[role='alert']")).toHaveCount(0);
      for (let step = 0; step < 6 && await gapText() > 0; step += 1) {
        const before = batches.length;
        await board.locator(".trajectory-gap button").click();
        await expect.poll(() => batches.length).toBeGreaterThan(before);
      }
      expect(await gapText()).toBe(0);

      // Child Agent paging stays independent from the main ledger.
      const list = board.locator(".trajectory-list");
      await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      const callsBeforeChild = batches.length;
      const expand = board.locator(".trajectory-expand").first();
      await expect(expand).toBeVisible({ timeout: 30_000 });
      await expand.click();
      await expect(board.locator(".trajectory-subagent-title")).toContainText("核查子任务");
      await expect.poll(() => batches.length).toBeGreaterThanOrEqual(callsBeforeChild + 1);
      let subGuard = 0;
      while (subGuard < 6) {
        const childLoaded = new Set(batches.slice(callsBeforeChild).flat().filter((id) => id.startsWith("context:sub")));
        if (childLoaded.size >= 25) break;
        subGuard += 1;
        await list.evaluate((element) => { element.scrollTop = element.scrollHeight; element.dispatchEvent(new Event("scroll")); });
        const subEarlier = board.locator(".trajectory-sub-row").filter({ hasText: "加载更早的记录" });
        if (await subEarlier.count() === 0) break;
        const before = batches.length;
        await subEarlier.getByRole("button", { name: "加载更早的记录" }).click();
        await expect.poll(() => batches.length).toBeGreaterThan(before);
      }
      const childBatches = batches.slice(callsBeforeChild);
      expect(childBatches.flat().every((id) => id.startsWith("context:sub"))).toBe(true);
      const childIds = childBatches.flat();
      expect(new Set(childIds).size).toBe(childIds.length);
      expect(new Set(childIds).size).toBe(25);
      expect(await gapText()).toBe(0);

      // Settle the real turn, then cold-restart with the same routes and
      // verify the same ledger renders.
      stub.release();
      await waitForRunStatus(client, seeded.sessionId, "completed");
      const labelsBeforeRestart = await collectRequestLabels(win, ".trajectory-row:not(.trajectory-sub-row)");
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      batches.length = 0;
      indexCalls = 0;
      indexMode = "normal";
      await installRoutes(win);
      await selectSession(win, "重连分页会话");
      await openTrajectoryView(win);
      const restartedBoard = win.locator(".trajectory");
      await expectLedgerTail(restartedBoard, "回答 45", 30_000);
      expect(await collectRequestLabels(win, ".trajectory-row:not(.trajectory-sub-row)")).toEqual(labelsBeforeRestart);
      expect(indexCalls).toBeGreaterThanOrEqual(1);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

  /**
   * E2E-META
   * Purpose: Verify installed-client trajectory timeline consistency: lanes and blocks match the ledger, selection/zoom/inspector stay aligned, untimed records stay out of the timeline, sub-agent lanes relate to their parent Run, nested Agents are surfaced, and the timeline survives reload and cold restart (E2E-M07-REQ-11).
   * Steps:
   *   1. Seed a Session and route a multi-Run fixture with a child and second-level Agent, tool/result pairs, dense timestamps, an untimed entry and a warning; open the trajectory.
   *   2. Check summary/warnings/untimed notice, compare timeline lane labels and every block key with ledger rows, click a block and verify the matching inspector row, zoom with the wheel and drag-select/clear and verify focus marks.
   *   3. Expand the child Agent and verify its lane/blocks appear and relate to the parent Run; check whether the second-level Agent is surfaced.
   *   4. Search/select/clear, reload the page and cold-restart with the same routes, verifying lane/block counts and ledger rows remain consistent.
   * Environment: Installed NSIS client + HyperBot; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-11 installed timeline matches the ledger across lanes, selection, zoom and restart", { tag: tags }, async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-11-");
    const epoch = M07_WIN_EPOCHS[3];
    const stub = await createStub({ replyText: "M07_REQ_11_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{ sessionId: string }>(dataDir, `
        const project = await store.createProject("M07 REQ-11 timeline");
        const sid = (await store.createSession(project.id, "时间线会话", {}, {}, { allowUnconfiguredModel: true })).id;
        await store.appendMessage(sid, "user", "查看时间线");
        await store.appendMessage(sid, "assistant", "时间线结果。");
        return { sessionId: sid };
      `);
      const fixture = raceFixture(seeded.sessionId, "TL", { child: true, untimed: true });
      const main = mainAgent(seeded.sessionId);
      const childId = "subagent:child";
      const grandId = "subagent:grand";
      const indexEntries = fixture.index.entries as Record<string, unknown>[];
      const indexAgents = fixture.index.agents as Record<string, unknown>[];
      indexAgents.push({ id: grandId, label: "二级子任务", parentId: childId, parentRunId: "run-1" });
      const grandIn = { agentId: grandId, contextId: "context:grand1", eventType: "context.captured", id: "entry-grand-in", kind: "input", label: "context.captured", timestamp: TIME(8), turn: 1 };
      const grandOut = { agentId: grandId, contextId: "context:grand1", eventType: "model.completed", id: "entry-grand-out", kind: "output", label: "model.completed", preview: "二级回答 TL", timestamp: TIME(9), turn: 1, usage: { input: 4, output: 3 } };
      indexEntries.push(grandIn, grandOut);
      fixture.details = {
        ...(fixture.details ?? {}),
        "entry-grand-in": { context: { input: { history: [], systemPrompt: "二级系统", tools: [] } }, entry: grandIn, value: {} },
        "entry-grand-out": { context: { input: { history: [], systemPrompt: "二级系统", tools: [] } }, entry: grandOut, value: { assistantMessage: { content: "二级回答 TL" } } },
      };
      fixture.requests.push(requestRow("context:grand1", grandId, "二级问题 TL", { first: true, turn: 1 }));
      fixture.index = { ...fixture.index, agents: indexAgents, entries: indexEntries, warnings: ["时间线完整性提示 TL"] };
      const install = async (page: Page) => {
        await installSyntheticTrajectory(page, seeded.sessionId, fixture);
      };
      let launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      let win = launched.win;
      const pageErrors: string[] = [];
      win.on("pageerror", (error) => pageErrors.push(error.message));
      await install(win);
      await selectSession(win, "时间线会话");
      await openTrajectoryView(win);
      const board = win.locator(".trajectory");
      await expect(board).toContainText("回答 TL", { timeout: 30_000 });
      // Warnings and untimed notice are shown; untimed entry is listed in the
      // ledger but never placed on the timeline.
      await expect(board.locator(".trajectory-warnings")).toContainText(/记录完整性说明|时间线完整性提示 TL/u);
      await expect(board.locator(".trajectory-notice").filter({ hasText: "这些记录没有可靠时间" })).toBeVisible();
      await expect(board).toContainText("无时间记录 TL");
      const timeline = board.locator(".trajectory-timeline");
      await expect(timeline).toBeVisible();
      const laneLabels = await timeline.locator(".trajectory-timeline-label").allTextContents();
      expect(laneLabels).toContain("主 Agent");
      const initialBlocks = await timeline.locator(".trajectory-timeline-block").evaluateAll((nodes) => (
        nodes.map((node) => node.getAttribute("data-row-key") ?? "")
      ));
      expect(initialBlocks.length).toBeGreaterThan(0);
      expect(initialBlocks).not.toContain("entry-untimed");
      const ledgerRows = await collectRowSnapshot(win);
      const ledgerKeys = new Set(ledgerRows.map((row) => row.key));
      const requestKeys = await board.locator(".trajectory-request-dot").evaluateAll((nodes) => (
        nodes.map((node) => node.getAttribute("aria-label") ?? "")
      ));
      expect(requestKeys.length).toBeGreaterThan(0);
      for (const key of initialBlocks) {
        expect.soft(ledgerKeys.has(key) || /request/u.test(key), `timeline block ${key} should correspond to a ledger row`).toBe(true);
      }
      expect(new Set(initialBlocks).size).toBe(initialBlocks.length);

      // Click a timeline block: the same row becomes selected and the inspector opens.
      const firstBlock = timeline.locator(".trajectory-timeline-block").first();
      const blockKey = await firstBlock.getAttribute("data-row-key");
      await firstBlock.click();
      const inspector = board.locator(".trajectory-inspector");
      await expect(inspector).toBeVisible();
      await expect(board.locator(`.trajectory-row[data-row-key="${blockKey}"]`).first()).toHaveAttribute("data-selected", "true");
      await win.keyboard.press("Escape");
      await expect(inspector).toHaveCount(0);

      // Zoom via wheel and drag-select then clear with right click.
      const lanes = timeline.locator(".trajectory-timeline-lanes");
      await lanes.hover();
      await win.mouse.wheel(0, -300);
      await expect(timeline.locator(".trajectory-timeline-block").first()).toBeVisible();
      const trackBox = await timeline.locator(".trajectory-timeline-track").first().boundingBox();
      expect(trackBox).toBeTruthy();
      await win.mouse.move(trackBox!.x + 12, trackBox!.y + trackBox!.height / 2);
      await win.mouse.down();
      await win.mouse.move(trackBox!.x + Math.min(trackBox!.width - 4, 220), trackBox!.y + trackBox!.height / 2, { steps: 5 });
      await win.mouse.up();
      await expect(timeline.locator(".trajectory-timeline-selection").first()).toBeVisible();
      const focused = await board.locator(".trajectory-row[data-timeline-focus='inside']").count();
      expect(focused).toBeGreaterThan(0);
      await lanes.click({ button: "right", position: { x: 20, y: 10 } });
      await expect(timeline.locator(".trajectory-timeline-selection")).toHaveCount(0);

      // Expand the child Agent: its lane and blocks appear; check second-level surfacing.
      await board.locator(".trajectory-list").evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await board.locator(".trajectory-expand").first().click();
      await expect(timeline.locator(".trajectory-timeline-label")).toContainText(["主 Agent", "并发子任务"]);
      await expect(board).toContainText("子回答 TL");
      const expandedLabels = await timeline.locator(".trajectory-timeline-label").allTextContents();
      const grandSurfaced = expandedLabels.includes("二级子任务") || (await board.innerText()).includes("二级子任务") || (await board.innerText()).includes("二级回答 TL");
      expect.soft(grandSurfaced, "Q15: the second-level sub-agent should be surfaced under its parent").toBe(true);
      if (!grandSurfaced) {
        info.annotations.push({ type: "NOTE", description: "Q15/REQ-11: second-level Agent entries are not surfaced in the installed trajectory UI" });
      }

      // Search/select/clear keeps the ledger/timeline usable.
      const search = board.getByRole("searchbox");
      await search.fill("回答 TL");
      await expect(board.locator(".trajectory-row").filter({ hasText: "回答 TL" }).first()).toBeVisible();
      await search.fill("");
      await expect(board).toContainText("回答 TL");

      // Reload and cold restart keep the same timeline lane/block structure.
      const laneCountBefore = await timeline.locator(".trajectory-timeline-label").count();
      const blockCountBefore = await timeline.locator(".trajectory-timeline-block").count();
      await win.reload({ waitUntil: "domcontentloaded" });
      await expect(win.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await install(win);
      await selectSession(win, "时间线会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("回答 TL", { timeout: 30_000 });
      await win.locator(".trajectory .trajectory-expand").first().click();
      await expect(win.locator(".trajectory-timeline-label")).toContainText(["主 Agent", "并发子任务"]);
      expect(await win.locator(".trajectory-timeline-label").count()).toBe(laneCountBefore);
      expect(await win.locator(".trajectory-timeline-block").count()).toBe(blockCountBefore);
      const beforeRestart = client;
      await beforeRestart.close();
      client = undefined;
      client = await relaunchClient(beforeRestart, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      win.on("pageerror", (error) => pageErrors.push(error.message));
      await install(win);
      await selectSession(win, "时间线会话");
      await openTrajectoryView(win);
      await expect(win.locator(".trajectory")).toContainText("回答 TL", { timeout: 30_000 });
      await win.locator(".trajectory .trajectory-expand").first().click();
      await expect(win.locator(".trajectory-timeline-label")).toContainText(["主 Agent", "并发子任务"]);
      expect(await win.locator(".trajectory-timeline-block").count()).toBe(blockCountBefore);
      expect(pageErrors).toEqual([]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });

// __M07_WIN_TRAJECTORY_MORE__
