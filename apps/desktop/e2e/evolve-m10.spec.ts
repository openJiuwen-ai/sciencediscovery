/**
 * E2E-META
 * Purpose: Exercise the M10 Program evolution normal-path, state-transition and boundary cases against the deterministic Desktop API fixture.
 * Steps:
 *   1. Drive the runtime readiness, command filling and custom-parameter boundaries through the user-facing create dialog.
 *   2. Drive checkpoint confirmation, auto-continue watermarks and malformed fences through the transcript.
 *   3. Assert the run cards, panels, candidate drawers and budget readings for every state and boundary fixture.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only where the journey requires them.
 * OtherExternal: none
 * Credentials: fixture token only
 * CostSideEffects: none
 *
 * Implemented dimensions (Stage 4 scope): 正 (normal path), 态 (state/lifecycle), 边 (invalid input/boundary).
 * Not implemented here (deferred to a follow-up pass): 并 (concurrency/idempotency), 故 (dependency failure/degrade),
 * 权 (security/permission/isolation), 存 (consistency/persistence).
 */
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

import { expect, test, type Page } from "@playwright/test";

import {
  CREATED_AT,
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSession,
  makeSessionWithTranscript,
  type EvolveFixture,
  type JsonRecord,
  type Mock,
  type RecordedCall,
} from "./fixtures.js";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

/** One live search that has produced one accepted candidate. */
function liveRun(over: { id?: string; statement?: string; createdAt?: string } = {}): EvolveFixture {
  return {
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.41, codeHash: "sha256:root", nodeIndex: 0, type: "seeded" },
      { ancestorVisits: [{ nodeIndex: 0, visits: 1 }], nodeIndex: 0, type: "selected" },
      {
        changeSummary: "缓存 fit 的结果",
        codeHash: "sha256:a",
        depth: 1,
        nodeIndex: 1,
        parentIndex: 0,
        score: 0.58,
        valid: true,
        type: "expanded",
      },
      { gateScore: 0.61, nodeIndex: 1, rolloutScore: 0.58, type: "evaluated" },
      { accepted: true, nodeIndex: 1, type: "merged" },
    ],
    run: {
      algorithm: "puct",
      candidates: 2,
      costCents: 12,
      createdAt: over.createdAt ?? CREATED_AT,
      goal: {
        algorithm: "puct",
        budget: {
          candidateTimeoutSeconds: 120,
          expansions: 20,
          maxCostCents: 200,
          maxSeconds: 900,
          maxTokens: 100_000,
          workers: 1,
        },
        scorecard: { hash: "sha256:card" },
        statement: over.statement ?? "让压缩比更高",
      },
      id: over.id ?? "evolve-1",
      lastSeq: 6,
      sessionId: "session-1",
      startedAt: CREATED_AT,
      status: "running",
      tokens: 5_000,
    },
  };
}

function finishedRun(over: { id?: string; statement?: string; createdAt?: string } = {}): EvolveFixture {
  const fixture = liveRun(over);
  return { ...fixture, run: { ...fixture.run, finishedAt: CREATED_AT, status: "succeeded" } };
}

function sessionWithSearch(title = "晶体结构分析") {
  return makeSession({
    messages: [
      { content: "让压缩比更高", createdAt: CREATED_AT, id: "message-user", role: "user" },
      {
        content: "评分装置能明确区分好坏候选，搜索已在后台启动。",
        createdAt: CREATED_AT,
        id: "message-assistant",
        role: "assistant",
      },
    ],
    title,
  });
}

function posts(mock: Mock): RecordedCall[] {
  return mock.calls.filter(
    (call) => call.method === "POST" && call.path === "/api/sessions/session-1/messages",
  );
}

function initPosts(mock: Mock): RecordedCall[] {
  return mock.calls.filter(
    (call) => call.method === "POST" && call.path === "/api/evolve/init",
  );
}

async function openEvolve(page: Page): Promise<void> {
  await expect(page.locator("main .message.assistant")).toContainText("晶格常数是 5.43 Å。");
  const composer = page.locator("main .composer:not(.is-landing)");
  const settings = composer.getByRole("button", { name: "会话设置", exact: true });
  await settings.click();
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  await composer.getByRole("button", { name: "程序演进实验", exact: true }).click();
}

async function startDesign(page: Page, options: { unisolated?: boolean } = {}): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await dialog.getByRole("button", { name: "填入输入框" }).click();
  if (options.unisolated) {
    await page.getByRole("alertdialog").getByRole("button", { name: "仍然继续" }).click();
  }
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "发送", exact: true }).click();
}

function checkpointAnswer(fields: Record<string, string | number>, body = "**度量：** 压缩比"): string {
  return [
    "评分卡已经定好，先停在这里。",
    "",
    "```evolve-checkpoint",
    ...Object.entries(fields).map(([key, value]) => `${key}: ${value}`),
    "---",
    body,
    "```",
  ].join("\n");
}

function sseRecords(events: readonly JsonRecord[], runId: string): string {
  return events
    .map((event, index) => ({
      createdAt: CREATED_AT,
      event,
      runId,
      sequence: index + 1,
    }))
    .map((record) => `id: ${record.sequence}\ndata: ${JSON.stringify(record)}\n\n`)
    .join("");
}

/** E2E-M10-01 (正): an uninstalled runtime blocks the design, prepares once
 *  through the details dialog, and returns a composer draft without sending. */
test("E2E-M10-01 a missing runtime blocks the design and installing it from the details restores the form", {
  annotation: [{ type: "case", description: "E2E-M10-01" }],
}, async ({ page }) => {
  const mock = await installMockApi(page, {
    evolveInit: { canInitialize: true, state: "ready" },
    evolveStatus: { canInitialize: true, state: "not_initialized" },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".evolve-create-runtime")).toContainText(
    "优化进程不可用，可能导致无法得到预期结果",
  );
  // Opening the dialog re-reads the status rather than trusting the boot read.
  await expect.poll(() => mock.calls.filter(
    (call) => call.method === "GET" && call.path === "/api/evolve/status",
  ).length).toBeGreaterThanOrEqual(2);

  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();

  await dialog.getByRole("button", { name: "查看详情" }).click();
  const details = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details).toBeVisible();
  await expect(details).toContainText("这台机器还没有安装演化运行时");
  for (const path of ["api.log", "evolve.log", ".sciencediscovery\\evolve", "shell.log"]) {
    await expect(details).toContainText(path);
  }
  const prepare = details.getByRole("button", { name: "准备运行时" });
  await expect(prepare).toBeEnabled();
  await prepare.click();

  await expect.poll(() => initPosts(mock).length).toBe(1);
  await expect(details).toBeHidden();
  await expect(dialog.locator(".evolve-create-runtime")).toHaveCount(0);
  await expect(dialog.getByRole("note")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeEnabled();

  await dialog.getByRole("button", { name: "填入输入框" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".composer-command")).toHaveText("/evolve-design --algorithm puct");
  await expect(page.locator("#composer-textarea")).toHaveValue("让压缩比更高");
  expect(posts(mock)).toHaveLength(0);
  expect(mock.calls.filter(
    (call) => call.method === "POST" && call.path.startsWith("/api/evolve/runs"),
  )).toHaveLength(0);
  expect(initPosts(mock)).toHaveLength(1);
});

/** E2E-M10-03 (态): installing → ready via polling, and not_initialized →
 *  delayed init keeps the form and never calls init without the user's click. */
test("E2E-M10-03 the installing state advances by polling and the delayed init shows a busy state", {
  annotation: [{ type: "case", description: "E2E-M10-03" }],
}, async ({ page }) => {
  let state: "ready" | "installing" | "not_initialized" = "installing";
  let initCalls = 0;
  let releaseInit: (() => void) | undefined;
  let statusReads = 0;
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.route("**/api/evolve/status", (route) => {
    statusReads += 1;
    return route.fulfill({
      body: JSON.stringify({ canInitialize: true, state }),
      contentType: "application/json",
      status: 200,
    });
  });
  await page.route("**/api/evolve/init", async (route) => {
    initCalls += 1;
    if (state === "not_initialized") {
      await new Promise<void>((resolve) => { releaseInit = resolve; });
    }
    state = "ready";
    return route.fulfill({
      body: JSON.stringify({ canInitialize: true, state: "ready" }),
      contentType: "application/json",
      status: 200,
    });
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog.locator(".evolve-create-runtime")).toContainText(
    "优化进程正在准备，完成后即可把设计填入输入框",
  );
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await dialog.getByRole("radio", { name: /OpenEvolve/ }).click();
  await page.mouse.move(0, 0);
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();

  await dialog.getByRole("button", { name: "查看详情" }).click();
  const details = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details).toContainText("演化运行时正在准备中");
  await expect(details.getByRole("button", { name: "正在准备…" })).toBeDisabled();
  expect(initCalls).toBe(0);

  // The poll interval is 4s: the next read flips the runtime to ready.
  state = "ready";
  await expect(details).toBeHidden({ timeout: 15_000 });
  await expect(dialog.locator(".evolve-create-runtime")).toHaveCount(0);
  // The form kept the task and algorithm chosen before the switch.
  await expect(dialog.getByLabel("任务描述")).toHaveValue("让压缩比更高");
  await expect(dialog.getByRole("radio", { name: /OpenEvolve/ })).toHaveAttribute("aria-checked", "true");
  const submit = dialog.getByRole("button", { name: "填入输入框" });
  await expect(submit).toBeEnabled();
  expect(initCalls).toBe(0);
  expect(posts(mock)).toHaveLength(0);

  // Second path: not_initialized, the user clicks prepare, and the request is
  // held long enough to show the busy state.
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  state = "not_initialized";
  statusReads = 0;
  await page.reload();
  await page.waitForLoadState("networkidle");
  await openEvolve(page);
  const dialog2 = page.getByRole("dialog", { name: "新建程序演进实验" });
  await dialog2.getByLabel("任务描述").fill("再试一次");
  await dialog2.getByRole("button", { name: "查看详情" }).click();
  const details2 = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details2).toBeVisible();
  expect(statusReads).toBeGreaterThan(0);
  await details2.getByRole("button", { name: "准备运行时" }).click();
  await expect.poll(() => initCalls).toBe(1);
  await expect(details2.getByRole("button", { name: "正在准备…" })).toBeDisabled();
  releaseInit?.();
  await expect(details2).toBeHidden({ timeout: 10_000 });
  await expect(dialog2.getByRole("button", { name: "填入输入框" })).toBeEnabled();
  expect(initCalls).toBe(1);
  expect(posts(mock)).toHaveLength(0);
});

/** E2E-M10-04 (边): a non-installable runtime, a long error and a missing
 *  error render distinctly, Escape closes only the details, and ready recovers. */
test("E2E-M10-04 an error runtime shows its full text, canInitialize false disables install and Escape keeps the form", {
  annotation: [{ type: "case", description: "E2E-M10-04" }],
}, async ({ page }) => {
  const longError = `Evolve service is unavailable: ${"超长原文\"引号\" ".repeat(230)}tail-marker`;
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const mock = await installMockApi(page, {
    evolveStatus: { canInitialize: false, error: longError, state: "error" },
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
  await dialog.getByLabel("上传 JSON").setInputFiles({
    name: "params.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"window":8,"capacity":32}'),
  });
  await dialog.getByRole("checkbox", { name: "参与搜索 window" }).check();
  await dialog.getByRole("button", { name: "查看详情" }).click();

  const details = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details).toBeVisible();
  await expect(details.locator(".evolve-runtime-report code")).toHaveText(longError);
  await expect(details).toContainText("当前部署没有开放自动安装，请联系管理员在服务端启用程序演进");
  await expect(details.getByRole("button", { name: "准备运行时" })).toBeDisabled();
  await expect(details.getByRole("button", { name: "关闭运行时设置" })).toBeVisible();
  await expect(details.getByRole("button", { name: "关闭", exact: true })).toBeVisible();
  expect(initPosts(mock)).toHaveLength(0);

  // Escape closes only the runtime details; the form keeps its choices.
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("任务描述")).toHaveValue("让压缩比更高");
  await expect(dialog.getByRole("switch", { name: "自定义演进参数" })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "参与搜索 window" })).toBeChecked();
  await expect(dialog.getByLabel("window", { exact: true })).toHaveValue("8");
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();

  // Variant: not_initialized with no error renders no empty status code row.
  mock.setEvolveStatus({ canInitialize: false, state: "not_initialized" });
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await openEvolve(page);
  const dialog2 = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog2.locator(".evolve-create-runtime")).toContainText("优化进程不可用");
  await dialog2.getByRole("button", { name: "查看详情" }).click();
  const details2 = page.getByRole("dialog", { name: "演化运行时不可用" });
  await expect(details2).toBeVisible();
  await expect(details2.locator(".evolve-runtime-report")).toHaveCount(0);
  await expect(details2).toContainText("这台机器还没有安装演化运行时");
  await expect(details2.getByRole("button", { name: "准备运行时" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await dialog2.getByRole("button", { name: "取消", exact: true }).click();

  // Variant: ready without a sandbox reports no risk banner and enables submit.
  mock.setEvolveStatus({ canInitialize: false, state: "ready" });
  await openEvolve(page);
  const dialog3 = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog3.locator(".evolve-create-runtime")).toHaveCount(0);
  await expect(dialog3.locator(".evolve-create-notice")).toHaveCount(0);
  await dialog3.getByLabel("任务描述").fill("恢复后可以提交");
  await expect(dialog3.getByRole("button", { name: "填入输入框" })).toBeEnabled();
  await dialog3.getByRole("button", { name: "取消", exact: true }).click();

  // Ready on a direct host keeps the red no-sandbox note.
  mock.setEvolveStatus({ canInitialize: false, sandbox: "direct", state: "ready" });
  await openEvolve(page);
  const dialog4 = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog4.locator(".evolve-create-runtime")).toHaveCount(0);
  await expect(dialog4.locator(".evolve-create-notice")).toContainText("没有沙箱的情况下运行候选代码");
  await dialog4.getByRole("button", { name: "取消", exact: true }).click();

  expect(initPosts(mock)).toHaveLength(0);
  expect(posts(mock)).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});

/** E2E-M10-12 (态): command prefill, dialog defaults on reopen, parameter
 *  retention across the panel switch, blocked running/search and terminal unlock. */
test("E2E-M10-12 the command prefills the dialog, reopening resets it and live searches block the start", async ({
  page,
}) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await expect(page.locator(".task-head-title")).toHaveText("晶体结构分析");

  await page.locator("#composer-textarea").fill(
    "/evolve-design --algorithm openevolve --no-confirm 提高压缩比",
  );
  await page.locator("#composer-textarea").press("Enter");
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("任务描述")).toHaveValue("提高压缩比");
  await expect(dialog.getByRole("radio", { name: /OpenEvolve/ })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByRole("switch", { name: /检查点需要人工确认/ })).not.toBeChecked();
  expect(posts(mock)).toHaveLength(0);

  // Change the dialog and exercise the parameter panel's hide/show retention.
  await dialog.getByRole("radio", { name: /PUCT/ }).click();
  // The algorithm chip raises its illustrated card while hovered or focused;
  // move the pointer away so the card does not cover the switch below it.
  await page.mouse.move(0, 0);
  await dialog.getByRole("switch", { name: /检查点需要人工确认/ }).check();
  await dialog.getByLabel("任务描述").fill("改过的目标");
  await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
  await dialog.getByLabel("上传 JSON").setInputFiles({
    name: "params.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"window":8,"capacity":32}'),
  });
  await dialog.getByRole("checkbox", { name: "参与搜索 window" }).check();
  await dialog.getByRole("switch", { name: "自定义演进参数" }).uncheck();
  await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
  await expect(dialog.getByLabel("window", { exact: true })).toHaveValue("8");
  await expect(dialog.getByRole("checkbox", { name: "参与搜索 window" })).toBeChecked();

  // Closing the dialog never posts a message and writes no evolve draft.
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(posts(mock)).toHaveLength(0);
  expect(mock.calls.some(
    (call) => call.method === "POST" && call.path.startsWith("/api/sessions/session-1/evolve/draft"),
  )).toBe(false);

  // Reopening from 会话设置 starts from the defaults again.
  await openEvolve(page);
  const reopened = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(reopened.getByRole("radio", { name: /PUCT/ })).toHaveAttribute("aria-checked", "true");
  await expect(reopened.getByRole("switch", { name: /检查点需要人工确认/ })).toBeChecked();
  await expect(reopened.getByLabel("任务描述")).toHaveValue("");
  await expect(reopened.getByRole("switch", { name: "自定义演进参数" })).not.toBeChecked();
  await reopened.locator(".modal-header .modal-close").click();
  await expect(reopened).toBeHidden();
  expect(posts(mock)).toHaveLength(0);
  // Escape is the third close path and likewise sends nothing.
  await openEvolve(page);
  const escaped = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(escaped).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(escaped).toBeHidden();
  expect(posts(mock)).toHaveLength(0);

  // A session with a live search blocks the form; after a terminal reload it
  // opens again with the reason gone.
  mock.setEvolveRuns("session-1", [liveRun()]);
  await page.reload();
  await page.waitForLoadState("networkidle");
  await openEvolve(page);
  const blocked = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(blocked.locator(".evolve-create-blocked")).toHaveText(
    "本会话已有正在运行的实验。请在对话中的卡片里打开它，或等它结束后再开始新的实验。",
  );
  await blocked.getByLabel("任务描述").fill("等它结束");
  await expect(blocked.getByRole("button", { name: "填入输入框" })).toBeDisabled();
  await blocked.getByRole("button", { name: "取消", exact: true }).click();

  mock.setEvolveRuns("session-1", [finishedRun()]);
  await page.reload();
  await page.waitForLoadState("networkidle");
  await openEvolve(page);
  const unlocked = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(unlocked.locator(".evolve-create-blocked")).toHaveCount(0);
  await unlocked.getByLabel("任务描述").fill("现在可以开始");
  await expect(unlocked.getByRole("button", { name: "填入输入框" })).toBeEnabled();
  await unlocked.getByRole("button", { name: "取消", exact: true }).click();

  // A turn in flight blocks with its own sentence.
  let releaseMessage: (() => void) | undefined;
  const heldMessage = new Promise<void>((resolve) => { releaseMessage = resolve; });
  let held = 0;
  await page.route("**/api/sessions/session-1/messages", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    held += 1;
    await heldMessage;
    return route.abort();
  });
  try {
    await page.locator("#composer-textarea").fill("普通消息先占用当前回合");
    await page.locator("#composer-textarea").press("Enter");
    await expect.poll(() => held).toBe(1);
    await expect(page.getByRole("button", { name: "会话设置", exact: true })).toBeVisible();
    const composer = page.locator("main .composer:not(.is-landing)");
    await composer.getByRole("button", { name: "会话设置", exact: true }).click();
    await composer.getByRole("button", { name: "程序演进实验", exact: true }).click();
    const runningDialog = page.getByRole("dialog", { name: "新建程序演进实验" });
    await expect(runningDialog.locator(".evolve-create-blocked")).toHaveText(
      "当前会话正在运行，等它结束后再开始新的实验。",
    );
    await runningDialog.getByLabel("任务描述").fill("运行中");
    await expect(runningDialog.getByRole("button", { name: "填入输入框" })).toBeDisabled();
    await runningDialog.getByRole("button", { name: "取消", exact: true }).click();
  } finally {
    releaseMessage?.();
  }
});

/** E2E-M10-13 (边): invalid uploads, empty/duplicate names, non-finite values,
 *  the 50 editable and 80-character field-name limits, the 100k baseline
 *  boundary, and a blank task. */
test("E2E-M10-13 the parameter panel rejects bad JSON and enforces the schema limits without starting a search", async ({
  page,
}) => {
  const mock = await installMockApi(page, { sessions: [makeSessionWithTranscript()] });
  await page.setViewportSize({ width: 1500, height: 950 });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await openEvolve(page);
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await dialog.getByLabel("任务描述").fill("让压缩比更高");
  await dialog.getByRole("switch", { name: "自定义演进参数" }).check();

  const upload = (content: string, name = "params.json") =>
    dialog.getByLabel("上传 JSON").setInputFiles({
      buffer: Buffer.from(content),
      mimeType: "application/json",
      name,
    });
  const submit = dialog.getByRole("button", { name: "填入输入框" });
  const alert = dialog.getByRole("alert");

  // Invalid files: syntax error, array, null and over the 400,000 byte cap.
  for (const content of ["{bad", "[1,2]", "null"]) {
    await upload(content);
    await expect(alert).toHaveText("无法导入。请选择包含 JSON 对象的文件。");
  }
  await dialog.getByLabel("上传 JSON").setInputFiles({
    buffer: Buffer.alloc(400_001, 0x61),
    mimeType: "application/json",
    name: "too-big.json",
  });
  await expect(alert).toHaveText("无法导入。请选择包含 JSON 对象的文件。");
  await expect(dialog.locator(".evolve-json-row")).toHaveCount(0);
  await expect(submit).toBeDisabled();

  // A valid object fills the rows and clears the error.
  await upload('{"a":1,"b":2}');
  await expect(dialog.locator(".evolve-json-row")).toHaveCount(2);
  await expect(dialog.getByLabel("a", { exact: true })).toHaveValue("1");
  await expect(dialog.getByLabel("b", { exact: true })).toHaveValue("2");
  await expect(alert).toHaveCount(0);

  // An added row starts empty and invalid until its name and value are set.
  await dialog.getByRole("button", { name: /添加参数/ }).click();
  await expect(dialog.locator(".evolve-json-row")).toHaveCount(3);
  await expect(alert).toHaveText("请检查参数名是否为空或重复，以及数值是否有效。");
  await expect(submit).toBeDisabled();
  const names = dialog.getByLabel("参数名");
  await names.last().fill("c");
  await expect(alert).toHaveCount(0);
  await dialog.getByLabel("c", { exact: true }).fill("3");
  await dialog.getByRole("checkbox", { name: "参与搜索 a" }).check();
  await expect(submit).toBeEnabled();

  // Duplicate name: rejected and reverted.
  await names.last().fill("a");
  await expect(alert).toHaveText("请检查参数名是否为空或重复，以及数值是否有效。");
  await expect(submit).toBeDisabled();
  await names.last().fill("c");
  await expect(alert).toHaveCount(0);
  await expect(submit).toBeEnabled();

  // Non-finite number: an empty numeric input is rejected, fixed recovers.
  const typeSelect = dialog.locator(".evolve-json-row").nth(0).getByLabel("值类型");
  await typeSelect.selectOption("number");
  await dialog.getByLabel("a", { exact: true }).fill("");
  await expect(alert).toHaveText("请检查参数名是否为空或重复，以及数值是否有效。");
  await expect(submit).toBeDisabled();
  await dialog.getByLabel("a", { exact: true }).fill("5");
  await expect(alert).toHaveCount(0);
  await expect(submit).toBeEnabled();

  // 50 editable fields: the 51st checkbox is disabled.
  const many = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`f${index}`, index]));
  await upload(JSON.stringify(many));
  await expect(dialog.locator(".evolve-json-row")).toHaveCount(51);
  for (let index = 0; index < 50; index += 1) {
    await dialog.getByRole("checkbox", { name: `参与搜索 f${index}`, exact: true }).check();
  }
  await expect(dialog.getByRole("status")).toHaveText("已参与搜索 50 项");
  await expect(dialog.getByRole("checkbox", { name: "参与搜索 f50", exact: true })).toBeDisabled();
  await expect(submit).toBeEnabled();

  // Field names are limited to 80 characters: 81 is rejected, 80 recovers.
  await upload('{"x":1}');
  await dialog.getByRole("checkbox", { name: "参与搜索 x", exact: true }).check();
  const name80 = "n".repeat(80);
  const name81 = "n".repeat(81);
  await dialog.getByLabel("参数名").fill(name81);
  await expect(alert).toHaveText("请检查参数名是否为空或重复，以及数值是否有效。");
  await expect(submit).toBeDisabled();
  await dialog.getByLabel("参数名").fill(name80);
  await expect(alert).toHaveCount(0);
  await expect(submit).toBeEnabled();

  // Baseline length boundary: 99,999 characters loads and stays editable;
  // 100,001 characters is rejected at the parse boundary. A rejected upload
  // leaves the previous legal selection usable, so the clean-dialog case below
  // also verifies that an invalid baseline alone leaves submit disabled.
  const validBlob = "x".repeat(99_988);
  const validBaseline = JSON.stringify({ blob: validBlob });
  expect(validBaseline.length).toBe(99_999);
  await upload(validBaseline);
  await expect(alert).toHaveCount(0);
  await expect(dialog.getByLabel("blob", { exact: true })).toBeVisible();
  await dialog.getByRole("checkbox", { name: "参与搜索 blob", exact: true }).check();
  await expect(submit).toBeEnabled();

  const invalidBaseline = JSON.stringify({ blob: "y".repeat(99_990) });
  expect(invalidBaseline.length).toBe(100_001);
  await upload(invalidBaseline);
  await expect(alert).toHaveText("无法导入。请选择包含 JSON 对象的文件。");
  await expect(dialog.locator(".evolve-json-row")).toHaveCount(1);
  await expect(dialog.getByLabel("blob", { exact: true })).toBeVisible();
  await expect(submit).toBeEnabled();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();

  // A fresh dialog with no legal baseline cannot submit after the over-limit file.
  await openEvolve(page);
  const fresh = page.getByRole("dialog", { name: "新建程序演进实验" });
  await fresh.getByLabel("任务描述").fill("边界检查");
  await fresh.getByRole("switch", { name: "自定义演进参数" }).check();
  await fresh.getByLabel("上传 JSON").setInputFiles({
    buffer: Buffer.from(invalidBaseline),
    mimeType: "application/json",
    name: "too-long.json",
  });
  await expect(fresh.getByRole("alert")).toHaveText("无法导入。请选择包含 JSON 对象的文件。");
  await expect(fresh.locator(".evolve-json-row")).toHaveCount(0);
  const freshSubmit = fresh.getByRole("button", { name: "填入输入框" });
  await expect(freshSubmit).toBeDisabled();

  // The 99,999-character baseline loads in the fresh dialog, and the blank-task
  // rule applies once a field is selected.
  await fresh.getByLabel("上传 JSON").setInputFiles({
    buffer: Buffer.from(validBaseline),
    mimeType: "application/json",
    name: "valid.json",
  });
  await fresh.getByRole("checkbox", { name: "参与搜索 blob", exact: true }).check();
  await expect(freshSubmit).toBeEnabled();
  await fresh.getByLabel("任务描述").fill("   ");
  await expect(freshSubmit).toBeDisabled();
  await fresh.getByLabel("任务描述").fill("有效任务");
  await expect(freshSubmit).toBeEnabled();

  expect(posts(mock)).toHaveLength(0);
  expect(mock.calls.some(
    (call) => call.method === "POST" && call.path.includes("/evolve/draft"),
  )).toBe(false);
  expect(mock.calls.some(
    (call) => call.method === "POST" && call.path.startsWith("/api/evolve/runs"),
  )).toBe(false);
  await fresh.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.locator(".composer-command")).toHaveCount(0);
  await expect(page.locator("#composer-textarea")).toHaveValue("");
});

/** E2E-M10-23 (态): auto-continue fires once per design step, refuses the same
 *  reworded step, lets a second design through, records a final step, and
 *  clears the stall notice once the search appears. */
test("E2E-M10-23 auto-continue is deduplicated per design step and the stall notice clears when the search appears", async ({
  page,
}) => {
  const autoCard = (title: string, body: string) =>
    checkpointAnswer({ pace: "auto", step: 1, title, total: 4 }, body);
  const mock = await installMockApi(page, {
    assistantAnswers: [
      // design 1: auto card at step 1 → auto-continue once
      autoCard("第一步", "第一版正文"),
      // auto-continue answer: reworded same step → refused, no second push
      autoCard("第一步（改写）", "第二版正文"),
      // design 2: auto card at step 1 → allowed once against the new design anchor
      autoCard("第二个设计", "新设计正文"),
      // answer to design 2 push: the final step is a record with no buttons
      checkpointAnswer({ pace: "confirm", step: 4, title: "最后一步", total: 4 }, "收尾"),
      // design 3 (auto): prose with no card → auto_resume once
      "这一轮没有写出检查点，也没有启动搜索。",
      // answer to auto_resume: same prose → stopped notice, no third push
      "仍然没有启动搜索。",
    ],
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  await page.locator("#composer-textarea").fill("/evolve-design --no-confirm 第一个设计");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);

  // The first auto card is carried once.
  await expect.poll(() => posts(mock).length).toBe(2);
  expect(posts(mock)[1]!.body ?? "").toContain("继续步骤 1/4。");
  const autoPayload = JSON.parse(posts(mock)[1]!.body ?? "{}") as { content?: string; clientOrigin?: string };
  expect(autoPayload.content).toContain("继续步骤 1/4。");
  expect(autoPayload.clientOrigin).toBe("auto_continue");

  // The reworded repeat is refused, and the card says why.
  await expect(page.locator(".evolve-checkpoint-stopped")).toHaveText("已停止自动续跑");
  await expect(page.locator(".evolve-checkpoint-stopped")).toHaveAttribute(
    "title",
    /这一步已经自动续跑过一次/,
  );
  await page.waitForTimeout(500);
  expect(posts(mock)).toHaveLength(2);

  // A second no-confirm design ends on step 1 again and is carried once.
  await page.locator("#composer-textarea").fill("/evolve-design --no-confirm 第二个设计");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);
  // The final step is drawn as a record: no buttons and no step push. A
  // completed auto-pace answer with no search yet is still an unattended stall,
  // so the client sends auto_resume once (not a `继续步骤` message).
  const finalCard = page.locator(".evolve-checkpoint").last();
  await expect(finalCard).toHaveAttribute("data-step", "4");
  await expect(finalCard).toHaveAttribute("data-pace", "confirm");
  await expect(finalCard).toContainText("步骤");
  await expect(finalCard.getByRole("button")).toHaveCount(0);
  await expect.poll(() => posts(mock).length).toBe(5);
  expect(posts(mock)[2]!.body ?? "").toContain("/evolve-design --algorithm puct --no-confirm 第二个设计");
  expect(posts(mock)[3]!.body ?? "").toContain("继续步骤 1/4。");
  expect(JSON.parse(posts(mock)[3]!.body ?? "{}").clientOrigin).toBe("auto_continue");
  const resumeBody = posts(mock)[4]!.body ?? "";
  expect(resumeBody).toContain(
    "继续完成余下的检查点，并直接调用 create_evolve_run 启动搜索；在搜索启动前不要停下。",
  );
  expect(JSON.parse(resumeBody).clientOrigin).toBe("auto_resume");
  expect(
    posts(mock).filter((call) => call.body?.includes("create_evolve_run") === true),
  ).toHaveLength(1);
  expect(
    posts(mock).filter((call) => call.body?.includes("继续步骤 1/4。") === true),
  ).toHaveLength(2);

  // The second cardless ending stops with the stalled notice and no extra push.
  const stall = page.locator('.evolve-stall[data-reason="stopped"]');
  await expect(stall).toBeVisible({ timeout: 15_000 });
  await expect(stall).toContainText("自动续跑停在这一步：同一步已经自动推过一次，客户端不会再次自动继续。");
  await page.waitForTimeout(500);
  expect(posts(mock)).toHaveLength(5);

  // When the search appears, the stalled notice goes away without a reload.
  const started = liveRun({ createdAt: "2026-10-01T09:00:00.000Z" });
  mock.setEvolveRuns("session-1", [started]);
  await expect(stall).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator('.evolve-stall[data-reason="stopped"]')).toHaveCount(0);
});

/** E2E-M10-24 (边): malformed checkpoint fences stay code, a step without
 *  total confirms with its step number, long/Unicode/HTML cards stay text,
 *  and nested or unclosed fences neither swallow prose nor loop. */
test("E2E-M10-24 malformed checkpoint fences do not become cards and special text stays safe", async ({
  page,
}) => {
  const longTitle = `${"超长标题😀".repeat(100)}尾`;
  const longBody = `正文${"🚀<b>x</b>".repeat(1000)}`;
  const bigAnswer = [
    "长内容检查点。",
    "",
    "```evolve-checkpoint",
    "pace: confirm",
    "step: 1",
    "total: 3",
    `title: ${longTitle}`,
    "---",
    `${longBody}<script>window.__xss=1</script><img src=x onerror="window.__xss=2">`,
    "```",
  ].join("\n");
  const nestedAnswer = [
    "嵌套卡片在后面。",
    "",
    "```evolve-checkpoint",
    "pace: confirm",
    "step: 3",
    "total: 4",
    "title: 嵌套",
    "---",
    "说明",
    "```text",
    "inner-code",
    "```",
    "```",
    "",
    "卡片后正文",
    "",
    "```evolve-checkpoint",
    "step: 9",
    "title: 未闭合",
    "---",
    "这段没有结尾围栏",
  ].join("\n");
  const malformed = [
    "下面是五个畸形检查点围栏，都应当保持为代码。",
    "",
    "```evolve-checkpoint",
    "pace: confirm",
    "title: 缺步号",
    "---",
    "正文",
    "```",
    "",
    "```evolve-checkpoint",
    "step: 0",
    "---",
    "步号为零",
    "```",
    "",
    "```evolve-checkpoint",
    "step: abc",
    "---",
    "步号非数字",
    "```",
    "",
    "```evolve-checkpoint",
    "step: 3",
    "total: 2",
    "---",
    "total 小于 step",
    "```",
    "",
    "```evolve-checkpoint",
    "step: 1",
    "---",
    "",
    "```",
  ].join("\n");
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const mock = await installMockApi(page, {
    assistantAnswers: [
      malformed,
      checkpointAnswer({ pace: "confirm", step: 2, title: "缺总数" }, "第二步正文"),
      bigAnswer,
      nestedAnswer,
      malformed,
      "自动设计完成。",
    ],
    sessions: [makeSessionWithTranscript()],
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  // Confirm pace design: malformed fences produce no card and no auto push.
  await page.locator("#composer-textarea").fill("/evolve-design 畸形检查点");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);
  await expect.poll(() => posts(mock).length).toBe(1);
  await expect(page.locator(".evolve-checkpoint")).toHaveCount(0);
  await expect(page.locator(".evolve-checkpoint-confirm")).toHaveCount(0);
  await expect(page.locator("main")).toContainText("下面是五个畸形检查点围栏");
  await expect(page.locator("main")).toContainText("缺步号");
  await expect(page.locator("main")).toContainText("步号为零");
  await expect(page.locator("main")).toContainText("total 小于 step");

  // Missing total: the header uses the step only and the reply omits /M.
  await page.locator("#composer-textarea").fill("写下一步检查点");
  await page.locator("#composer-textarea").press("Enter");
  await expect.poll(() => posts(mock).length).toBe(2);
  const cardNoTotal = page.locator(".evolve-checkpoint").last();
  await expect(cardNoTotal).toHaveAttribute("data-step", "2");
  await expect(cardNoTotal).toHaveAttribute("aria-label", "检查点 2");
  await expect(cardNoTotal.locator(".evolve-checkpoint-step")).toHaveText("检查点等待确认");
  await expect(cardNoTotal.locator(".evolve-checkpoint-count")).toHaveText("2");
  await cardNoTotal.getByRole("button", { name: "确认，继续" }).click();
  await expect.poll(() => posts(mock).length).toBe(3);
  expect(posts(mock)[2]!.body ?? "").toContain("确认检查点 2，继续。");
  expect(posts(mock)[2]!.body ?? "").not.toContain("确认检查点 2/");

  // Long Unicode + HTML: rendered as text, no script executes, one reply.
  await expect.poll(() => posts(mock).length).toBe(3);
  const bigCard = page.locator(".evolve-checkpoint").last();
  await expect(bigCard).toBeVisible();
  await expect(bigCard).toHaveAttribute("data-step", "1");
  await expect(bigCard).toContainText("超长标题😀");
  await expect(bigCard.locator("script")).toHaveCount(0);
  await expect(bigCard.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
  await bigCard.getByRole("button", { name: "确认，继续" }).click();
  await expect.poll(() => posts(mock).length).toBe(4);
  expect(posts(mock)[3]!.body ?? "").toContain("确认检查点 1/2，继续。");

  // Nested fence parses as a card and keeps following prose; the unclosed
  // fence at the end neither creates a card nor loses the prose.
  await expect.poll(() => page.locator(".evolve-checkpoint").count()).toBeGreaterThanOrEqual(3);
  const nestedCard = page.locator(".evolve-checkpoint").filter({ hasText: "嵌套" }).last();
  await expect(nestedCard).toHaveAttribute("data-step", "3");
  await expect(nestedCard).toContainText("inner-code");
  await expect(page.locator(".evolve-checkpoint").filter({ hasText: "未闭合" })).toHaveCount(0);
  await expect(page.locator("main")).toContainText("卡片后正文");

  // An auto-pace design with only malformed fences pushes auto_resume once.
  await page.locator("#composer-textarea").fill("/evolve-design --no-confirm 畸形自动设计");
  await page.locator("#composer-textarea").press("Enter");
  await startDesign(page);
  await expect.poll(() => posts(mock).length).toBe(6);
  const pushes = () => posts(mock).filter(
    (call) => call.body?.includes("create_evolve_run") === true,
  );
  expect(pushes()).toHaveLength(1);
  expect(pushes()[0]!.body ?? "").toContain(
    "继续完成余下的检查点，并直接调用 create_evolve_run 启动搜索；在搜索启动前不要停下。",
  );
  await page.waitForTimeout(500);
  expect(posts(mock)).toHaveLength(6);
  expect(pageErrors).toEqual([]);
});

/** E2E-M10-33 (态): live → stopping → terminal, no resurrection from a late
 *  event, run switching isolation, and terminal reload. */
test("E2E-M10-33 a live search stops into a terminal panel that late events cannot revive", async ({
  page,
}) => {
  const second = finishedRun({
    createdAt: "2026-10-01T08:30:00.000Z",
    id: "evolve-2",
    statement: "提高精度",
  });
  second.events = [
    { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
    { baselineScore: 0.3, codeHash: "sha256:root", nodeIndex: 0, type: "seeded" },
    { bestNodeIndex: 0, candidates: 1, status: "succeeded", type: "search_finished" },
  ];
  const stoppedEvents = [
    ...liveRun().events,
    {
      changeSummary: "停止前产出的候选",
      codeHash: "sha256:stop",
      depth: 1,
      nodeIndex: 2,
      parentIndex: 0,
      score: 0.6,
      valid: true,
      type: "expanded",
    },
    { bestNodeIndex: 2, candidates: 3, status: "stopped", stopReason: "user", type: "search_finished" },
    // A late event after the terminal record: the panel must not go back to
    // running and the node count must stay stable.
    {
      changeSummary: "迟到事件",
      codeHash: "sha256:late",
      depth: 1,
      nodeIndex: 3,
      parentIndex: 0,
      score: 0.7,
      valid: true,
      type: "expanded",
    },
  ];
  const stoppedRun = (): EvolveFixture => {
    const fixture = liveRun();
    return {
      events: stoppedEvents,
      run: {
        ...fixture.run,
        bestNodeIndex: 2,
        candidates: 4,
        finishedAt: CREATED_AT,
        status: "stopped",
        stopReason: "user",
      },
    };
  };
  let stopped = false;
  let releaseStop: (() => void) | undefined;
  const stoppedGate = new Promise<void>((resolve) => { releaseStop = resolve; });
  const mock = await installMockApi(page, {
    evolveRunsBySession: { "session-1": [liveRun(), second] },
    sessions: [sessionWithSearch()],
  });
  await page.route((url) => url.pathname === "/api/evolve/runs", async (route) => {
    const sessionId = new URL(route.request().url()).searchParams.get("sessionId");
    const runs = sessionId === "session-1"
      ? [stopped ? stoppedRun().run : liveRun().run, second.run]
      : [];
    return route.fulfill({
      body: JSON.stringify(runs),
      contentType: "application/json",
      status: 200,
    });
  });
  await page.route("**/api/evolve/runs/evolve-1/events?*", async (route) => {
    const events = stopped ? stoppedEvents : liveRun().events;
    return route.fulfill({
      body: sseRecords(events, "evolve-1"),
      contentType: "text/event-stream",
      status: 200,
    });
  });
  await page.route("**/api/evolve/runs/evolve-1/stop", async (route) => {
    await stoppedGate;
    stopped = true;
    mock.calls.push({
      body: route.request().postData() ?? undefined,
      method: "POST",
      path: "/api/evolve/runs/evolve-1/stop",
    });
    return route.fulfill({
      body: JSON.stringify({ runId: "evolve-1", stopping: true }),
      contentType: "application/json",
      status: 202,
    });
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();

  const liveCard = page.locator(".evolve-run-card").filter({ hasText: "让压缩比更高" });
  await expect(liveCard.locator(".evolve-run-state")).toHaveText("正在优化");
  await liveCard.locator(".evolve-run-open").click();
  await expect(page.locator("#evolve-panel-title")).toHaveText("让压缩比更高");
  await expect(page.locator(".evolve-node-row")).toHaveCount(2);
  await expect(page.locator(".evolve-task-stop")).toHaveText("停止");

  await page.locator(".evolve-task-stop").click();
  await expect(page.locator(".evolve-task-stop")).toHaveText("正在停止…");
  await expect(page.locator(".evolve-task-stop")).toBeDisabled();
  await expect(page.locator(".evolve-stop-bar")).toContainText("正在结束进行中的候选");
  releaseStop?.();

  await expect.poll(() => stopped).toBe(true);
  await expect(liveCard.locator(".evolve-run-state")).toHaveText("已停止");
  await expect(page.locator(".evolve-task-stop")).toHaveCount(0);
  await expect(page.locator(".evolve-stop-bar")).toHaveCount(0);
  // The candidates produced before the stop stay readable.
  await expect(page.locator(".evolve-node-row")).toHaveCount(2);
  await expect(page.locator(".evolve-overview-value").first()).toContainText("0.6100");

  // Switching to another run shows its own nodes and status, and switching back
  // replays the terminal log with the late event and keeps status stopped.
  const secondCard = page.locator(".evolve-run-card").filter({ hasText: "提高精度" });
  await secondCard.locator(".evolve-run-open").click();
  await expect(page.locator("#evolve-panel-title")).toHaveText("提高精度");
  await expect(page.locator(".evolve-node-row")).toHaveCount(1);
  await liveCard.locator(".evolve-run-open").click();
  await expect(page.locator("#evolve-panel-title")).toHaveText("让压缩比更高");
  await expect(page.locator(".evolve-node-row")).toHaveCount(4);
  await expect(page.locator(".evolve-task-stop")).toHaveCount(0);
  await expect(liveCard.locator(".evolve-run-state")).toHaveText("已停止");

  // A terminal session is no longer blocked in the create dialog.
  await page.locator(".composer:not(.is-landing)").getByRole("button", { name: "会话设置", exact: true }).click();
  await page.getByRole("button", { name: "程序演进实验", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新建程序演进实验" });
  await expect(dialog.locator(".evolve-create-blocked")).toHaveCount(0);
  await dialog.getByLabel("任务描述").fill("终态之后的新设计");
  await expect(dialog.getByRole("button", { name: "填入输入框" })).toBeEnabled();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();

  // Reload keeps the terminal state.
  await page.reload();
  await page.waitForLoadState("networkidle");
  await expect(liveCard.locator(".evolve-run-state")).toHaveText("已停止");
  await expect(liveCard.locator(".evolve-run-retry")).toHaveCount(0);
});

/** E2E-M10-34 (边): empty run, baseline-only run, all-failed run, placeholder
 *  scorecard, long Unicode goal and hostile HTML text, over-budget tokens and a
 *  non-finite score all render honestly. */
test("E2E-M10-34 boundary run shapes render empty, failed, placeholder, over-budget and hostile text safely", async ({
  page,
}) => {
  const emptyRun = (): EvolveFixture => ({
    events: [{ algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" }],
    run: {
      algorithm: "puct",
      candidates: 0,
      costCents: 0,
      createdAt: "2026-10-01T08:05:00.000Z",
      goal: {
        algorithm: "puct",
        budget: {
          candidateTimeoutSeconds: 60,
          expansions: 10,
          maxCostCents: 100,
          maxSeconds: 60,
          maxTokens: 1_000,
          workers: 1,
        },
        scorecard: { hash: "sha256:card" },
        statement: "空实验只有开始",
      },
      id: "evolve-empty",
      lastSeq: 1,
      sessionId: "session-1",
      status: "succeeded",
      tokens: 0,
    },
  });
  const baselineRun = (): EvolveFixture => ({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.41, codeHash: "sha256:root", nodeIndex: 0, type: "seeded" },
    ],
    run: {
      algorithm: "puct",
      candidates: 1,
      costCents: 0,
      createdAt: "2026-10-01T08:10:00.000Z",
      goal: {
        algorithm: "puct",
        budget: {
          candidateTimeoutSeconds: 60,
          expansions: 10,
          maxCostCents: 100,
          maxSeconds: 60,
          maxTokens: 1_000,
          workers: 1,
        },
        scorecard: { hash: "sha256:card" },
        statement: "基线实验只有起点",
      },
      id: "evolve-baseline",
      lastSeq: 2,
      sessionId: "session-1",
      status: "succeeded",
      tokens: 0,
    },
  });
  const failedOnlyRun = (): EvolveFixture => ({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      {
        changeSummary: "超过预算上限",
        codeHash: "sha256:bad1",
        depth: 1,
        nodeIndex: 1,
        parentIndex: null,
        score: null,
        valid: false,
        type: "expanded",
      },
      {
        accepted: false,
        category: "constraint-violated",
        nodeIndex: 1,
        reason: "累计成本超过约束 maxCostCents",
        rejectedBy: "cost_limit",
        type: "merged",
      },
      {
        changeSummary: "评估器崩溃",
        codeHash: "sha256:bad2",
        depth: 1,
        error: "Traceback: candidate crashed",
        nodeIndex: 2,
        parentIndex: null,
        score: null,
        valid: false,
        type: "expanded",
      },
      {
        accepted: false,
        category: "candidate-failed",
        nodeIndex: 2,
        reason: "candidate did not run",
        type: "merged",
      },
      { bestNodeIndex: null, candidates: 2, status: "succeeded", type: "search_finished" },
    ],
    run: {
      algorithm: "puct",
      candidates: 2,
      costCents: 0,
      createdAt: "2026-10-01T08:15:00.000Z",
      goal: {
        algorithm: "puct",
        budget: {
          candidateTimeoutSeconds: 60,
          expansions: 10,
          maxCostCents: 100,
          maxSeconds: 60,
          maxTokens: 1_000,
          workers: 1,
        },
        scorecard: { hash: "sha256:card" },
        statement: "全失败实验",
      },
      id: "evolve-failedonly",
      lastSeq: 6,
      sessionId: "session-1",
      status: "succeeded",
      tokens: 0,
    },
  });
  const placeholderRun = (): EvolveFixture => {
    const fixture = baselineRun();
    fixture.run = {
      ...fixture.run,
      createdAt: "2026-10-01T08:20:00.000Z",
      goal: { ...fixture.run.goal, scorecard: { hash: "sha256:placeholder" }, statement: "占位评分卡实验" },
      id: "evolve-placeholder",
    };
    return fixture;
  };
  const longGoal = `长目标实验：${"处理文本并保持无损😀\n".repeat(300)}结尾`;
  const hostile = '<script>window.__xss=1</script><img src=x onerror="window.__xss=2">';
  const longRun = (): EvolveFixture => ({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.41, codeHash: "sha256:root", nodeIndex: 0, type: "seeded" },
      {
        changeSummary: `改动说明 ${hostile}`,
        codeHash: "sha256:hostile",
        depth: 1,
        nodeIndex: 1,
        parentIndex: 0,
        score: 0.55,
        valid: true,
        type: "expanded",
      },
      { gateScore: 0.6, nodeIndex: 1, rolloutScore: 0.55, type: "evaluated" },
      {
        changeSummary: "非有限分数",
        codeHash: "sha256:nullscore",
        depth: 1,
        nodeIndex: 2,
        parentIndex: 0,
        score: null,
        valid: true,
        type: "expanded",
      },
      { cents: 50, tokens: 150, type: "cost" },
      { bestNodeIndex: 1, candidates: 4, status: "succeeded", type: "search_finished" },
    ],
    run: {
      algorithm: "puct",
      bestNodeIndex: 1,
      candidates: 4,
      costCents: 50,
      createdAt: "2026-10-01T08:25:00.000Z",
      goal: {
        algorithm: "puct",
        budget: {
          candidateTimeoutSeconds: 120,
          expansions: 20,
          maxCostCents: 100,
          maxSeconds: 60,
          maxTokens: 100,
          workers: 1,
        },
        scorecard: { hash: "sha256:card" },
        statement: longGoal,
      },
      id: "evolve-long",
      lastSeq: 7,
      sessionId: "session-1",
      status: "succeeded",
      tokens: 150,
    },
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await installMockApi(page, {
    evolveRunsBySession: {
      "session-1": [emptyRun(), baselineRun(), failedOnlyRun(), placeholderRun(), longRun()],
    },
    evolveSources: {
      "sha256:hostile": `def solve(x):\n    return "${hostile}"\n`,
      "sha256:root": "def solve(x):\n    return x\n",
    },
    sessions: [sessionWithSearch()],
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();

  // Five cards: expand the folded list once to reach every run.
  const more = page.locator(".evolve-runs-more");
  await expect(more).toBeVisible();
  await more.click();
  await expect(page.locator(".evolve-run-card")).toHaveCount(5);

  const openByTitle = async (title: string) => {
    const card = page.locator(".evolve-run-card").filter({ hasText: title });
    await card.locator(".evolve-run-open").click();
    await expect(page.locator("#evolve-panel-title")).toHaveText(/./);
  };

  // A: no candidates/baseline.
  await openByTitle("空实验只有开始");
  await expect(page.locator(".evolve-chart-empty")).toHaveText("还没有可以画出的得分。");
  await expect(page.locator(".evolve-node-list .evolve-tree-empty")).toHaveText("还没有节点。");
  await expect(page.locator(".evolve-overview-value").first()).toHaveText("—");
  await expect(page.locator(".evolve-overview-value").nth(1)).toHaveText("0/0");

  // B: baseline only, no invented expansion.
  await openByTitle("基线实验只有起点");
  await expect(page.locator(".evolve-overview-value").first()).toContainText("0.4100");
  await expect(page.locator(".evolve-node-row")).toHaveCount(1);
  await expect(page.locator(".evolve-budget-row").nth(2)).toContainText("0 / 10");

  // C: every candidate failed or violated a constraint; no zero score or
  // fake success is shown.
  await openByTitle("全失败实验");
  await expect(page.locator(".evolve-overview-value").first()).toHaveText("—");
  await expect(page.locator(".evolve-node-row")).toHaveCount(2);
  await expect(page.locator(".evolve-node-row").nth(0).locator(".evolve-node-score")).toHaveText("-");
  await expect(page.locator(".evolve-node-row").nth(0)).toHaveClass(/is-failed/);
  // The chart never fabricates a zero point for the unscored candidates.
  await expect(page.locator(".evolve-chart-dot.is-significant")).toHaveCount(0);
  await expect(page.locator(".evolve-chart-line")).toHaveCount(0);
  await page.locator(".evolve-node-row").nth(0).click();
  await expect(page.locator(".evolve-drawer-error h3")).toHaveText("触发否决项");
  await expect(page.locator(".evolve-drawer")).toContainText("累计成本超过约束 maxCostCents");
  await page.locator(".evolve-drawer-close").first().click();
  await page.locator(".evolve-node-row").nth(1).click();
  await expect(page.locator(".evolve-drawer-error h3")).toHaveText("评估失败");
  await expect(page.locator(".evolve-drawer")).toContainText("Traceback: candidate crashed");
  await page.locator(".evolve-drawer-close").first().click();

  // D: placeholder scorecard notice.
  await openByTitle("占位评分卡实验");
  await expect(page.locator(".evolve-notice.is-warn")).toHaveText(
    "这次实验的评分卡是占位符，不是为它设计的真实评分卡。",
  );

  // E: long goal, hostile HTML, over-budget tokens, non-finite score.
  await openByTitle("长目标实验");
  await expect(page.locator("#evolve-panel-title")).toHaveText(/…$/u);
  await page.locator(".evolve-task-goal summary").click();
  await expect(page.locator(".evolve-task-goal p")).toHaveText(longGoal);
  await expect(page.locator(".evolve-detail script")).toHaveCount(0);
  await expect(page.locator(".evolve-detail img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
  await expect(page.locator(".evolve-overview-value").first()).toContainText("0.6000");
  await expect(page.locator(".evolve-node-row")).toHaveCount(3);
  const budgetTokenRow = page.locator(".evolve-budget-row").nth(0);
  await expect(budgetTokenRow.locator(".evolve-budget-head .is-over")).toContainText("150 / 100");
  await expect(budgetTokenRow.locator("[role='progressbar']")).toHaveAttribute("aria-valuetext", "150 / 100");
  await expect(budgetTokenRow.locator(".evolve-budget-track")).toHaveClass(/is-over/);
  await expect(budgetTokenRow.locator(".evolve-budget-track")).toHaveAttribute("aria-valuenow", "100");
  // Node #2 has a null score and no gate score: it reads as a dash, not zero.
  await expect(page.locator(".evolve-node-row").filter({ hasText: "Node #2" }).locator(".evolve-node-score"))
    .toHaveText("—");
  // Hostile changeSummary and source stay literal text in the inspector.
  await page.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
  const drawer = page.locator(".evolve-drawer");
  await expect(drawer.locator(".evolve-drawer-note")).toContainText(hostile);
  await expect(drawer.locator("script")).toHaveCount(0);
  await expect(drawer.locator("img")).toHaveCount(0);
  await expect(drawer.locator(".evolve-diff")).toContainText(hostile);
  await drawer.getByRole("button", { name: "展开代码变更" }).click();
  const sheet = page.locator(".evolve-source-modal");
  await expect(sheet).toContainText(hostile);
  await expect(sheet.locator("script")).toHaveCount(0);
  await expect(sheet.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
  await page.keyboard.press("Escape");
  expect(pageErrors).toEqual([]);
});

/** E2E-M10-43 (态): every status renders its card, active runs sort first and
 *  fold after three, retry adds a live replacement, and a stale list response
 *  does not roll a terminal card back. */
test("E2E-M10-43 the six statuses map to cards, sorting and folding hold, and a stale list cannot revert a terminal run", async ({
  page,
}) => {
  const baseGoal = {
    algorithm: "puct",
    budget: {
      candidateTimeoutSeconds: 60,
      expansions: 10,
      maxCostCents: 100,
      maxSeconds: 60,
      maxTokens: 1_000,
      workers: 1,
    },
    scorecard: { hash: "sha256:card" },
  };
  const makeStateRun = (
    id: string,
    statement: string,
    status: string,
    createdAt: string,
    extra: { goal?: JsonRecord; run?: JsonRecord } = {},
  ): EvolveFixture => ({
    events: [
      { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
      { baselineScore: 0.41, codeHash: "sha256:root", nodeIndex: 0, type: "seeded" },
    ],
    run: {
      algorithm: "puct",
      candidates: 1,
      costCents: 0,
      createdAt,
      goal: { ...baseGoal, statement, ...(extra.goal ?? {}) },
      id,
      lastSeq: 2,
      sessionId: "session-1",
      status,
      tokens: 10,
      ...(status === "failed" ? { finishedAt: CREATED_AT } : {}),
      ...(extra.run ?? {}),
    },
  });
  const pending = makeStateRun("evolve-pending", "等待中的实验", "pending", "2026-10-01T08:50:00.000Z");
  const running = makeStateRun("evolve-running", "运行中的实验", "running", "2026-10-01T08:45:00.000Z", {
    goal: { checkpointMode: "auto" },
    run: { startedAt: "2026-10-01T08:45:00.000Z" },
  });
  const succeeded = makeStateRun("evolve-succeeded", "已完成的实验", "succeeded", "2026-10-01T08:40:00.000Z", {
    run: { finishedAt: CREATED_AT },
  });
  const stopped = makeStateRun("evolve-stopped", "已停止的实验", "stopped", "2026-10-01T08:35:00.000Z", {
    run: { finishedAt: CREATED_AT, stopReason: "user" },
  });
  const budget = makeStateRun("evolve-budget", "预算用尽的实验", "budget_exhausted", "2026-10-01T08:30:00.000Z", {
    run: { finishedAt: CREATED_AT },
  });
  const failures: Array<[string, string, JsonRecord | undefined, JsonRecord | undefined]> = [
    ["evolve-fail-restart", "服务重启失败", { code: "service_restart", message: "control plane restarted" }, undefined],
    ["evolve-fail-disconnect", "断连失败", { code: "sidecar_disconnected", message: "stream closed" }, undefined],
    ["evolve-fail-unavailable", "不可用失败", { code: "sidecar_unavailable", message: "HTTP 503" }, undefined],
    ["evolve-fail-search", "搜索失败", { code: "search_failed", message: "evaluator failed" }, undefined],
    ["evolve-fail-unknown", "未知失败", { code: "future_failure_code", message: "some future detail" }, undefined],
  ];
  const failedRuns = failures.map(([id, statement, failure, extra], index) => makeStateRun(
    id,
    statement,
    "failed",
    `2026-10-01T08:${24 - index}:00.000Z`,
    {
      run: {
        ...(failure ? { failure } : {}),
        ...(extra ?? {}),
        finishedAt: CREATED_AT,
      },
    },
  ));
  const retryReplacement = liveRun({
    createdAt: "2026-10-01T08:55:00.000Z",
    id: "evolve-retry-2",
    statement: "服务重启失败",
  });
  const mock = await installMockApi(page, {
    evolveRetryRun: retryReplacement,
    evolveRunsBySession: {
      "session-1": [pending, running, succeeded, stopped, budget, ...failedRuns],
    },
    sessions: [sessionWithSearch()],
  });
  let staleHeld: (() => void) | undefined;
  const staleGate = new Promise<void>((resolve) => { staleHeld = resolve; });
  let holdNextList = false;
  let heldStale = 0;
  await page.route((url) => url.pathname === "/api/evolve/runs", async (route) => {
    if (!holdNextList) return route.fallback();
    holdNextList = false;
    heldStale += 1;
    await staleGate;
    return route.fulfill({
      body: JSON.stringify([{ ...running.run, status: "running" }]),
      contentType: "application/json",
      status: 200,
    });
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();

  // Only three cards at first; expanded shows all ten.
  await expect(page.locator(".evolve-run-card")).toHaveCount(3);
  const more = page.locator(".evolve-runs-more");
  await expect(more).toHaveText("还有 7 个");
  await more.click();
  await expect(page.locator(".evolve-run-card")).toHaveCount(10);
  await expect(page.locator(".evolve-runs-more")).toHaveText("收起");
  await page.locator(".evolve-runs-more").click();
  await expect(page.locator(".evolve-run-card")).toHaveCount(3);
  await page.locator(".evolve-runs-more").click();
  await expect(page.locator(".evolve-run-card")).toHaveCount(10);

  // Active first (newest active first), then terminal newest first.
  const titles = await page.locator(".evolve-run-title").allInnerTexts();
  expect(titles.slice(0, 2)).toEqual(["等待中的实验", "运行中的实验"]);
  expect(titles[2]).toBe("已完成的实验");

  const cardFor = (title: string) => page.locator(".evolve-run-card").filter({ hasText: title });
  // Pending has no startedAt: the card says it is active and not started yet.
  await expect(cardFor("等待中的实验").locator(".evolve-run-open")).toHaveAttribute("title", /等待中/);
  await expect(cardFor("等待中的实验").locator(".evolve-run-elapsed")).toHaveText("尚未启动");
  await expect(cardFor("等待中的实验").locator(".evolve-run-state")).toHaveText("正在优化");
  await expect(cardFor("运行中的实验").locator(".evolve-run-elapsed")).toHaveText(/已耗时/);
  await expect(cardFor("运行中的实验").locator(".evolve-run-state")).toHaveText("正在优化");
  await expect(cardFor("已完成的实验").locator(".evolve-run-state")).toHaveText("已完成");
  await expect(cardFor("已停止的实验").locator(".evolve-run-state")).toHaveText("已停止");
  await expect(cardFor("预算用尽的实验").locator(".evolve-run-state")).toHaveText("预算用尽");
  await expect(cardFor("预算用尽的实验").locator(".evolve-run-retry")).toHaveCount(0);
  // The auto chip belongs only to the run whose goal asked for it.
  await expect(page.locator(".evolve-chip-auto")).toHaveCount(1);
  await expect(cardFor("运行中的实验").locator(".evolve-chip-auto")).toHaveCount(1);

  // Failure translations and retry only on failed cards.
  const failureLabels: Array<[string, string]> = [
    ["服务重启失败", "服务已重启，搜索被中断"],
    ["断连失败", "与搜索进程的连接中断"],
    ["不可用失败", "搜索进程暂时不可用"],
    ["搜索失败", "搜索或评估失败"],
    ["未知失败", "未记录失败原因"],
  ];
  for (const [title, label] of failureLabels) {
    const card = cardFor(title);
    await expect(card.locator(".evolve-run-state")).toHaveText("失败");
    await expect(card.locator(".evolve-run-reason")).toHaveText(label);
    await expect(card.locator(".evolve-run-retry")).toHaveText("重试");
  }
  // Stopped/budgeted/succeeded cards do not offer retry.
  for (const title of ["已完成的实验", "已停止的实验", "预算用尽的实验"]) {
    await expect(cardFor(title).locator(".evolve-run-retry")).toHaveCount(0);
  }

  // Retry creates a live replacement card next to the failed record.
  await cardFor("服务重启失败").locator(".evolve-run-retry").click();
  await expect.poll(() => mock.calls.some(
    (call) => call.method === "POST" && call.path === "/api/evolve/runs/evolve-fail-restart/retry",
  )).toBe(true);
  await expect(page.locator(".evolve-run-card")).toHaveCount(11);
  await expect(page.locator(".evolve-run-card").filter({ hasText: "正在优化" })).toHaveCount(3);
  const failedRestartCard = page.locator(".evolve-run-card.is-evolve-failed").filter({ hasText: "服务重启失败" });
  await expect(failedRestartCard.locator(".evolve-run-state")).toHaveText("失败");

  // A stale list response arriving after the stop must not roll the card back
  // to running. Open the live run, arm one stale response for the next poll,
  // stop it, then release the old answer.
  await page.route("**/api/evolve/runs/evolve-running/stop", async (route) => {
    // The stop refreshes the list; let the mock answer the terminal record
    // through the normal route below by switching the fixture list.
    mock.setEvolveRuns("session-1", [
      pending,
      { ...running, run: { ...running.run, finishedAt: CREATED_AT, status: "stopped" } },
      succeeded,
      stopped,
      budget,
      ...failedRuns,
      retryReplacement,
    ]);
    return route.fulfill({
      body: JSON.stringify({ runId: "evolve-running", stopping: true }),
      contentType: "application/json",
      status: 202,
    });
  });
  await cardFor("运行中的实验").locator(".evolve-run-open").click();
  await expect(page.locator(".evolve-task-stop")).toBeVisible();
  holdNextList = true;
  await expect.poll(() => heldStale, { timeout: 8_000 }).toBe(1);
  await page.locator(".evolve-task-stop").click();
  await expect(page.locator(".evolve-run-card").filter({ hasText: "运行中的实验" }).locator(".evolve-run-state"))
    .toHaveText("已停止", { timeout: 10_000 });
  staleHeld?.();
  await page.waitForTimeout(600);
  await expect(cardFor("运行中的实验").locator(".evolve-run-state")).toHaveText("已停止");
  await expect(page.locator(".evolve-task-stop")).toHaveCount(0);
});

/** E2E-M10-44 (边): 422 dropped-expansion notices with and without a best
 *  node, the dropped reasons list, a failed retry toast that recovers, an
 *  over-limit budget readout and constraint/failure candidate drawers. */
test("E2E-M10-44 dropped expansion notices, over-budget readout and failed retry recovery stay consistent", async ({
  page,
}) => {
  const noBest = liveRun({ id: "evolve-drop-nobest", statement: "无最佳分丢弃实验" });
  noBest.run = {
    ...noBest.run,
    bestNodeIndex: undefined,
    droppedExpansions: 3,
    failure: { code: "search_failed", message: "all expansions dropped" },
    finishedAt: CREATED_AT,
    status: "failed",
  };
  const withBest = liveRun({ id: "evolve-drop-best", statement: "有最佳分丢弃实验" });
  withBest.run = {
    ...withBest.run,
    bestNodeIndex: 1,
    droppedExpansions: 2,
    droppedReasons: ["provider 422: rate limited", "provider 422: context length"],
    failure: { code: "search_failed", message: "two expansions dropped" },
    finishedAt: CREATED_AT,
    status: "failed",
  };
  const overBudget = liveRun({ id: "evolve-over", statement: "预算超限实验" });
  overBudget.events = [
    ...overBudget.events,
    { cents: 20, tokens: 150, type: "cost" },
    { bestNodeIndex: 1, candidates: 2, status: "succeeded", type: "search_finished" },
  ];
  overBudget.run = {
    ...overBudget.run,
    finishedAt: CREATED_AT,
    goal: {
      ...overBudget.run.goal,
      budget: { ...overBudget.run.goal.budget, maxTokens: 100 },
    },
    status: "succeeded",
    tokens: 150,
  };
  const rejected = liveRun({ id: "evolve-rejected", statement: "候选否决实验" });
  rejected.events = [
    { algorithm: "puct", scorecardHash: "sha256:card", type: "search_started" },
    { baselineScore: 0.41, codeHash: "sha256:root", nodeIndex: 0, type: "seeded" },
    {
      changeSummary: "触发约束否决",
      codeHash: "sha256:violate",
      depth: 1,
      nodeIndex: 1,
      parentIndex: 0,
      score: null,
      valid: false,
      type: "expanded",
    },
    {
      accepted: false,
      category: "constraint-violated",
      nodeIndex: 1,
      reason: "输出超出长度限制",
      rejectedBy: "max_length",
      type: "merged",
    },
    {
      changeSummary: "评估器失败",
      codeHash: "sha256:crash",
      depth: 1,
      error: "Traceback: boom",
      nodeIndex: 2,
      parentIndex: 0,
      score: null,
      valid: false,
      type: "expanded",
    },
    {
      accepted: false,
      category: "candidate-failed",
      nodeIndex: 2,
      reason: "candidate crashed",
      type: "merged",
    },
    { bestNodeIndex: 0, candidates: 3, status: "succeeded", type: "search_finished" },
  ];
  rejected.run = { ...rejected.run, finishedAt: CREATED_AT, status: "succeeded" };
  const retryRun = liveRun({
    createdAt: "2026-10-01T08:55:00.000Z",
    id: "evolve-drop-nobest-retry",
    statement: "无最佳分丢弃实验",
  });
  let failRetry = true;
  let retryAttempts = 0;
  const mock = await installMockApi(page, {
    evolveRetryRun: retryRun,
    evolveRunsBySession: {
      "session-1": [noBest, withBest, overBudget, rejected],
    },
    sessions: [sessionWithSearch()],
  });
  await page.route("**/api/evolve/runs/evolve-drop-nobest/retry", async (route) => {
    retryAttempts += 1;
    if (failRetry) {
      return route.fulfill({
        body: JSON.stringify({ error: "temporarily refused" }),
        contentType: "application/json",
        status: 409,
      });
    }
    return route.fallback();
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await page.locator(".side-session-name", { hasText: "晶体结构分析" }).click();
  const more = page.locator(".evolve-runs-more");
  if (await more.count() > 0) await more.click();

  const cardFor = (title: string) => page.locator(".evolve-run-card").filter({ hasText: title });
  const failedCard = page.locator(".evolve-run-card.is-evolve-failed").filter({ hasText: "无最佳分丢弃实验" });
  // Notices differ by whether a best score exists.
  await expect(failedCard.locator(".evolve-run-notice")).toHaveText(
    "有 3 个扩展因服务端 422 丢弃。",
  );
  await expect(cardFor("有最佳分丢弃实验").locator(".evolve-run-notice")).toHaveText(
    "有 2 个扩展因服务端 422 丢弃，本次评分只基于更少的尝试。",
  );
  await cardFor("有最佳分丢弃实验").locator(".evolve-run-open").click();
  await expect(page.locator(".evolve-dropped-reasons li")).toHaveText([
    "provider 422: rate limited",
    "provider 422: context length",
  ]);

  // Over-budget tokens show their actual value next to the limit and is-over.
  await cardFor("预算超限实验").locator(".evolve-run-open").click();
  const overRow = page.locator(".evolve-budget-row").nth(0);
  await expect(overRow.locator(".evolve-budget-head .is-over")).toContainText("150 / 100");
  await expect(overRow.locator("[role='progressbar']")).toHaveAttribute("aria-valuetext", "150 / 100");
  await expect(overRow.locator("[role='progressbar']")).toHaveClass(/is-over/);

  // Constraint-violated and evaluation-failed candidates show their full text.
  await cardFor("候选否决实验").locator(".evolve-run-open").click();
  await page.locator(".evolve-node-row").filter({ hasText: "Node #1" }).click();
  await expect(page.locator(".evolve-drawer-error h3")).toHaveText("触发否决项");
  await expect(page.locator(".evolve-drawer")).toContainText("输出超出长度限制");
  await page.locator(".evolve-drawer-close").first().click();
  await page.locator(".evolve-node-row").filter({ hasText: "Node #2" }).click();
  await expect(page.locator(".evolve-drawer-error h3")).toHaveText("评估失败");
  await expect(page.locator(".evolve-drawer")).toContainText("Traceback: boom");
  await page.locator(".evolve-drawer-close").first().click();

  // Retry 409 shows the toast, releases the card, and the next retry works.
  const retryButton = failedCard.locator(".evolve-run-retry");
  await expect(retryButton).toBeEnabled();
  await retryButton.click();
  await expect.poll(() => retryAttempts).toBe(1);
  await expect(page.locator(".toast", { hasText: "重试失败，请稍后再试" })).toBeVisible();
  await expect(failedCard.locator(".evolve-run-state")).toHaveText("失败");
  await expect(failedCard.locator(".evolve-run-retry")).toBeEnabled();
  await expect(page.locator(".evolve-run-card")).toHaveCount(4);

  failRetry = false;
  await failedCard.locator(".evolve-run-retry").click();
  await expect.poll(() => retryAttempts).toBe(2);
  await expect(page.locator(".evolve-run-card")).toHaveCount(5);
  await expect(page.locator(".evolve-run-card").filter({ hasText: "正在优化" })).toHaveCount(1);
  await expect(failedCard.locator(".evolve-run-state")).toHaveText("失败");
  expect(pageErrors).toEqual([]);
});
