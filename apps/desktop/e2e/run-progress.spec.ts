/**
 * E2E-META
 * Purpose: A live agent turn names the server's real stage and shows the real idle budget instead of only an elapsed timer, so a slow turn and a hung one look different.
 * Steps:
 *   1. Open a Session whose deterministic API fixture answers every read.
 *   2. Send a message; the live SSE stub starts a run with the server's idle bound and no final answer yet.
 *   3. Advance the server's own model turns and plan, and watch the stage line change.
 *   4. Fast-forward the browser clock past the quiet threshold and then past the idle bound, and read the slow and overdue notices.
 *   5. Release the final answer and reach the completed transcript without a duplicate.
 * Environment: Isolated Desktop Vite app; deterministic in-memory API fixture; one run-local SSE stub on 127.0.0.1:4399 reached through the Vite proxy.
 * Type: mocked
 * LLM: none; turn/plan events are deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none; the only listener is the spec's local loopback stub.
 * Credentials: none
 * CostSideEffects: none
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

/**
 * The live run-progress journey (#1630).
 *
 * The mocked Desktop entry normally answers `POST /messages` with one complete
 * SSE body. A stage line and a stall notice only exist while the response is
 * still open, so this spec continues exactly that request to a loopback SSE
 * server the spec owns, via the Vite proxy configured in `playwright.config.ts`.
 * Every other `/api/**` call stays in the deterministic fixture.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { expect, test as base, type Page, type TestInfo } from "@playwright/test";
import { createJourneyReporter, type JourneyReporter } from "../../../test/helpers/journey-report.ts";
import { CREATED_AT, TOKEN_STORAGE_KEY, installMockApi, makeSession } from "./fixtures.js";

const STABLE_STREAM_PORT = 4399;
const IDLE_BUDGET_MS = 240_000;

interface LiveStream {
  end: () => void;
  send: (events: readonly unknown[], ageMs?: number) => void;
}

/** One SSE connection per Session id, so the locale and replay cases can run
 *  independently even when Playwright schedules them in one worker. */
const streams = new Map<string, LiveStream>();
let server: Server | undefined;

function sseFrame(event: unknown, sequence: number, ageMs?: number): string {
  const age = ageMs === undefined ? "" : `age: ${Math.max(0, Math.floor(ageMs))}\n`;
  return `id: ${sequence}\n${age}data: ${JSON.stringify(event)}\n\n`;
}

function startStreamStub(): Promise<void> {
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const message = /^\/api\/sessions\/([^/]+)\/messages$/.exec(request.url ?? "");
    const runEvents = /^\/api\/sessions\/([^/]+)\/runs\/[^/]+\/events(?:\?.*)?$/.exec(request.url ?? "");
    const rawSessionId = message?.[1] ?? runEvents?.[1];
    if (rawSessionId === undefined || request.method !== (message ? "POST" : "GET")) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "only live run streams are stubbed" }));
      return;
    }
    const sessionId = decodeURIComponent(rawSessionId);
    response.writeHead(200, {
      "cache-control": "no-cache",
      connection: "keep-alive",
      "content-type": "text/event-stream",
    });
    response.flushHeaders();
    let sequence = 0;
    let ended = false;
    const stream: LiveStream = {
      end: () => {
        if (ended) return;
        ended = true;
        streams.delete(sessionId);
        response.end();
      },
      send: (events, ageMs) => {
        if (ended) return;
        for (const event of events) response.write(sseFrame(event, ++sequence, ageMs));
      },
    };
    streams.set(sessionId, stream);
    // Do not end here: the run stays live until the spec releases its answer.
  });
  return new Promise((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(STABLE_STREAM_PORT, "127.0.0.1", resolve);
  });
}

/** The fold exposes the timestamp of the progress frame it last folded, so the
 *  spec can pause the fake clock exactly 45 s after it. `fastForward` leaves the
 *  clock running, which let a loaded host render 46 s against a 45 s assertion. */
async function progressAtOf(page: Page): Promise<number> {
  const fold = page.locator(".run-fold");
  await expect(fold).toHaveAttribute("data-progress-at", /^\d+$/u);
  return Number(await fold.getAttribute("data-progress-at"));
}

function liveStream(sessionId: string): LiveStream {
  const stream = streams.get(sessionId);
  if (!stream) throw new Error(`no live stream for ${sessionId}`);
  return stream;
}

/** The POST reaches the proxy and the stub asynchronously; wait for its
 *  connection rather than racing the click. The bound is generous: on a loaded
 *  host the request and the Vite proxy can take several seconds. */
async function waitForLiveStream(sessionId: string): Promise<LiveStream> {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    const stream = streams.get(sessionId);
    if (stream) return stream;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`the live stream for ${sessionId} never connected`);
}

const test = base.extend<{ journey: JourneyReporter }>({
  journey: async ({ page }, use, testInfo) => {
    const reporter = createJourneyReporter(page, testInfo);
    try {
      await use(reporter);
    } finally {
      await reporter.finalize();
    }
  },
});

// One loopback stub owns the run-local proxy port, so the two locale cases
// share a worker rather than racing to bind it.
test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  await startStreamStub();
});

test.afterAll(async () => {
  if (server === undefined) return;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server.closeAllConnections?.();
  server = undefined;
  streams.clear();
});

const RUN_STARTED_AT = "2026-11-30T13:00:00.000Z";

function runRecord(sessionId: string, prompt: string) {
  return {
    createdAt: RUN_STARTED_AT,
    id: `run-live-${sessionId}`,
    prompt,
    queueOrder: 1,
    sessionId,
    startedAt: RUN_STARTED_AT,
    status: "running",
  };
}

async function openSession(page: Page, title: string, waitForComposer = true): Promise<void> {
  await page.goto("/");
  const project = page.locator(".side-project-toggle").filter({ hasText: "默认项目" });
  await expect(project).toBeVisible();
  if (await project.getAttribute("aria-expanded") === "false") await project.click();
  const group = page.locator(".side-project").filter({ has: project }).locator("..");
  await group.locator(".side-session").filter({ hasText: title }).click();
  // A Session with a live run follows it instead of accepting a new message;
  // the replay cases wait for the stream itself, not for the composer.
  if (waitForComposer) await expect(page.locator("#composer-textarea")).toBeEnabled();
}

async function submit(page: Page, text: string): Promise<void> {
  await page.locator("#composer-textarea").fill(text);
  await page.getByRole("button", { name: /^(发送|Send)$/u }).click();
}

async function screenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.screenshot({ animations: "disabled", path: testInfo.outputPath(name) });
}

const CASES = [
  {
    locale: "zh-CN",
    stage: (turn: number, step: string) => `正在执行计划：${step} · 第 ${turn} 轮`,
    quiet: "已 45 秒没有新进展",
    remaining: "还剩 3 分 15 秒",
    overdue: "可能已停止这一轮",
    answer: "晶格常数是 5.43 Å。",
    title: "长回合进度",
  },
  {
    locale: "en",
    stage: (turn: number, step: string) => `Working on plan step: ${step} · Turn ${turn}`,
    quiet: "No progress for 45s",
    remaining: "3m 15s left",
    overdue: "the server may have stopped this turn",
    answer: "The lattice constant is 5.43 Å.",
    title: "Long turn progress",
  },
] as const;

for (const item of CASES) {
  test(`a live turn shows its stage and its real idle budget (${item.locale})`, { tag: "@ui-st" }, async ({ page, journey }, testInfo) => {
    const session = makeSession({ id: `session-progress-${item.locale}`, title: item.title });
    const prompt = "Analyze the crystal structure";
    const mock = await installMockApi(page, { sessions: [session] });
    await page.addInitScript(({ key, locale, token }) => {
      localStorage.setItem(key, token);
      localStorage.setItem("sciencediscovery-desktop:locale", locale);
    }, { key: TOKEN_STORAGE_KEY, locale: item.locale, token: randomUUID() });
    // Let the fixture answer every read, but keep the run's own response open
    // in the spec's loopback server so the transcript can be observed live.
    await page.route(`**/api/sessions/${session.id}/messages`, (route) => route.continue());
    // The Session footer reads this list on open; an empty answer is the
    // fixture's real state (no Idea Tree research exists), not an error notice.
    await page.route(`**/api/sessions/${session.id}/idea-tree/research`, (route) =>
      route.fulfill({ body: JSON.stringify({ items: [] }), contentType: "application/json", status: 200 }));
    await page.route(`**/api/sessions/${session.id}/idea-tree/graph`, (route) =>
      route.fulfill({
        body: JSON.stringify({ graph: null, hasIdeaTreeRun: false, treeIds: [] }),
        contentType: "application/json",
        status: 200,
      }));
    await page.clock.install({ time: new Date(RUN_STARTED_AT) });

    journey.scenario({
      goal: "长回合运行中，用户能看出 Agent 正在做什么、还有多少服务端预算，并在超过预算时看到“可能已停止”的明确提示。",
      preconditions: ["Desktop Vite 页面", "内存 API fixture 与规格自带的本地 SSE stub", "浏览器时钟由 Playwright 控制，不等待真实分钟"],
    });
    await page.setViewportSize({ width: 1440, height: 900 });

    let progressAt = 0;
    const run = runRecord(session.id, prompt);
    await journey.step("发送请求并进入运行中", "运行开始后，折叠行以服务端发布的第一轮作为阶段，而不是停在固定的“正在规划下一步”。", async () => {
      await openSession(page, item.title);
      await submit(page, prompt);
      const stream = await waitForLiveStream(session.id);
      stream.send([
        { run: { ...run, status: "running" }, type: "run.queued" },
        { idleTimeoutMs: IDLE_BUDGET_MS, model: { name: "Local mock" }, runId: run.id, settings: {}, type: "run.started" },
        { responseId: "response-live", turn: 1, type: "assistant.response.started" },
        { phase: "thinking", turn: 1, type: "agent.phase" },
      ]);
      await expect(page.locator(".run-fold .collapse-title")).toHaveText(item.locale === "zh-CN" ? "第 1 轮" : "Turn 1");
      await screenshot(page, testInfo, `01-live-turn-${item.locale}.png`);
    });

    await journey.step("阶段随服务端回合和计划前进", "第二个回合与计划的进行中步骤到达后，标题显示具体步骤和轮次。", async () => {
      liveStream(session.id).send([
        { phase: "thinking", turn: 2, type: "agent.phase" },
        { plan: {
          agentId: "main",
          items: [
            { status: "completed", step: "load the structure" },
            { status: "in_progress", step: "refine the lattice" },
          ],
          toolCallId: "plan-call-1",
          turn: 2,
          updatedAt: "2026-11-30T13:00:00.000Z",
        }, type: "plan.updated" },
      ]);
      await expect(page.locator(".run-fold .collapse-title")).toHaveText(item.stage(2, "refine the lattice"));
    });

    await journey.step("长时间没有进展时显示真实预算", "45 秒没有新进展后，状态行说明已静默时长、服务端空闲上限和剩余量，而非编造百分比。", async () => {
      // The plan event in the previous step stamped a newer progress time.
      progressAt = await progressAtOf(page);
      await page.clock.pauseAt(new Date(progressAt + 45_000));
      const note = page.locator(".run-progress-note");
      await expect(note).toHaveAttribute("role", "status");
      await expect(note).toContainText(item.quiet);
      await expect(note).toContainText(item.remaining);
      // Playwright disables animations for the screenshot, which needs a
      // running frame clock; resume only after the exact assertions.
      await page.clock.resume();
      await screenshot(page, testInfo, `02-slow-${item.locale}.png`);
    });

    await journey.step("超过服务端上限时明确提示可能已停止", "超过 240 秒空闲上限后，状态行改成“可能已停止”，且没有声称收到了超时通知。", async () => {
      // Jump the date past the bound; the running interval renders it. A 240 s
      // pauseAt would replay every one-second interval in between.
      await page.clock.setSystemTime(new Date(progressAt + 45_000 + IDLE_BUDGET_MS));
      const note = page.locator(".run-progress-note");
      await expect(note).toHaveAttribute("data-overdue", "true");
      await expect(note).toContainText(item.overdue);
      await screenshot(page, testInfo, `03-overdue-${item.locale}.png`);
    });

    await journey.step("最终回答到达且只出现一次", "释放最终回答并完成后，回答完整显示，运行状态回到可再次发送，状态行不再冒充实时进度。", async () => {
      const assistantMessage = {
        content: item.answer,
        createdAt: CREATED_AT,
        id: "message-live-answer",
        role: "assistant",
      };
      const stored = mock.state.sessions[0];
      if (!stored) throw new Error("Mock Session is missing");
      stored.messages = [
        { content: prompt, createdAt: CREATED_AT, id: "message-live-user", role: "user" },
        assistantMessage,
      ];
      const stream = liveStream(session.id);
      stream.send([
        { delta: item.answer, responseId: "response-live", turn: 2, type: "assistant.delta" },
        { files: [], message: assistantMessage, type: "run.completed" },
        { run: { ...run, status: "completed" }, status: "completed", type: "run.status" },
      ]);
      stream.end();
      await expect(page.locator(".message.assistant")).toContainText(item.answer);
      await expect(page.locator(".run-progress-note")).toHaveCount(0);
      await expect(page.locator("#composer-textarea")).toBeEnabled();
      expect(page.getByText(item.answer, { exact: true })).toHaveCount(1);
      await screenshot(page, testInfo, `04-completed-${item.locale}.png`);
    });
  });
}

test("reopening a run quiet past the idle bound shows overdue immediately", { tag: "@ui-st" }, async ({ page }, testInfo) => {
  const session = makeSession({ id: "session-progress-replay-old", title: "重新打开的静默运行" });
  const run = {
    ...runRecord(session.id, "Analyze the crystal structure"),
    createdAt: "2026-11-30T12:39:00.000Z",
    id: "run-replay-old",
    startedAt: "2026-11-30T12:39:00.000Z",
  };
  await installMockApi(page, { sessions: [session], runsBySession: { [session.id]: [{ events: [], run }] } });
  await page.addInitScript(({ key, token }) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, { key: TOKEN_STORAGE_KEY, token: randomUUID() });
  // Following an existing run, not sending a new one: let the stored-event
  // stream reach the spec's loopback stub, which writes the record age.
  await page.route(`**/api/sessions/${session.id}/runs/${run.id}/events*`, (route) => route.continue());
  await page.route(`**/api/sessions/${session.id}/idea-tree/research`, (route) =>
    route.fulfill({ body: JSON.stringify({ items: [] }), contentType: "application/json", status: 200 }));
  await page.route(`**/api/sessions/${session.id}/idea-tree/graph`, (route) =>
    route.fulfill({
      body: JSON.stringify({ graph: null, hasIdeaTreeRun: false, treeIds: [] }),
      contentType: "application/json",
      status: 200,
    }));
  await page.clock.install({ time: new Date(RUN_STARTED_AT) });
  await page.setViewportSize({ width: 1440, height: 900 });

  await openSession(page, session.title, false);
  const stream = await waitForLiveStream(session.id);
  // The last progress event is twenty minutes old even though the client has
  // only just replayed it. The note must use the record's age, not the replay.
  stream.send([
    { run: { ...run, status: "running" }, type: "run.queued" },
    { run: { ...run, status: "running" }, status: "running", type: "run.status" },
    { idleTimeoutMs: IDLE_BUDGET_MS, model: { name: "Local mock" }, runId: run.id, settings: {}, type: "run.started" },
    { responseId: "response-replay-old", turn: 1, type: "assistant.response.started" },
    { phase: "thinking", turn: 1, type: "agent.phase" },
  ], 20 * 60_000);

  const note = page.locator(".run-progress-note");
  await expect(note).toHaveAttribute("data-overdue", "true");
  await expect(note).toContainText("可能已停止这一轮");
  await expect(note).toContainText("尚未收到超时通知");
  await screenshot(page, testInfo, "05-reopen-old-overdue.png");
  stream.end();
});

test("reopening a run with recent progress shows no budget warning", { tag: "@ui-st" }, async ({ page }, testInfo) => {
  const session = makeSession({ id: "session-progress-replay-recent", title: "重新打开的近期运行" });
  const run = {
    ...runRecord(session.id, "Analyze the crystal structure"),
    createdAt: "2026-11-30T12:59:00.000Z",
    id: "run-replay-recent",
    startedAt: "2026-11-30T12:59:00.000Z",
  };
  await installMockApi(page, { sessions: [session], runsBySession: { [session.id]: [{ events: [], run }] } });
  await page.addInitScript(({ key, token }) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, { key: TOKEN_STORAGE_KEY, token: randomUUID() });
  await page.route(`**/api/sessions/${session.id}/runs/${run.id}/events*`, (route) => route.continue());
  await page.route(`**/api/sessions/${session.id}/idea-tree/research`, (route) =>
    route.fulfill({ body: JSON.stringify({ items: [] }), contentType: "application/json", status: 200 }));
  await page.route(`**/api/sessions/${session.id}/idea-tree/graph`, (route) =>
    route.fulfill({
      body: JSON.stringify({ graph: null, hasIdeaTreeRun: false, treeIds: [] }),
      contentType: "application/json",
      status: 200,
    }));
  await page.clock.install({ time: new Date(RUN_STARTED_AT) });
  await page.setViewportSize({ width: 1440, height: 900 });

  await openSession(page, session.title, false);
  const stream = await waitForLiveStream(session.id);
  stream.send([
    { run: { ...run, status: "running" }, type: "run.queued" },
    { run: { ...run, status: "running" }, status: "running", type: "run.status" },
    { idleTimeoutMs: IDLE_BUDGET_MS, model: { name: "Local mock" }, runId: run.id, settings: {}, type: "run.started" },
    { responseId: "response-replay-recent", turn: 1, type: "assistant.response.started" },
    { phase: "thinking", turn: 1, type: "agent.phase" },
  ], 5_000);

  await expect(page.locator(".run-fold .collapse-title")).toHaveText("第 1 轮");
  await expect(page.locator(".run-progress-note")).toHaveCount(0);
  await screenshot(page, testInfo, "06-reopen-recent-no-warning.png");
  stream.end();
});

test("reopening while a long-running subagent is still working shows no overdue note", { tag: "@ui-st" }, async ({ page }, testInfo) => {
  const session = makeSession({ id: "session-progress-replay-child", title: "重新打开的子代理运行" });
  const run = {
    ...runRecord(session.id, "Research the crystal structure"),
    createdAt: "2026-11-30T12:39:00.000Z",
    id: "run-replay-child",
    startedAt: "2026-11-30T12:39:00.000Z",
  };
  await installMockApi(page, { sessions: [session], runsBySession: { [session.id]: [{ events: [], run }] } });
  await page.addInitScript(({ key, token }) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, { key: TOKEN_STORAGE_KEY, token: randomUUID() });
  await page.route(`**/api/sessions/${session.id}/runs/${run.id}/events*`, (route) => route.continue());
  await page.route(`**/api/sessions/${session.id}/idea-tree/research`, (route) =>
    route.fulfill({ body: JSON.stringify({ items: [] }), contentType: "application/json", status: 200 }));
  await page.route(`**/api/sessions/${session.id}/idea-tree/graph`, (route) =>
    route.fulfill({
      body: JSON.stringify({ graph: null, hasIdeaTreeRun: false, treeIds: [] }),
      contentType: "application/json",
      status: 200,
    }));
  await page.clock.install({ time: new Date(RUN_STARTED_AT) });
  await page.setViewportSize({ width: 1440, height: 900 });

  await openSession(page, session.title, false);
  const stream = await waitForLiveStream(session.id);
  const subagent = {
    createdAt: "2026-11-30T12:39:00.000Z",
    id: "child-replay-1",
    input: { description: "read the literature", prompt: "Collect the relevant papers." },
    maxTurns: 12,
    parentTurnId: "turn-1",
    sessionId: session.id,
    status: "running",
    steps: [],
    timeoutSeconds: 600,
    turnCount: 1,
  };
  // The main stream only records the child start. Its later steps live on a
  // substream that a reopen does not replay; the parent deadline is paused for
  // it, so the parent-budget note must stay out of the way.
  stream.send([
    { run: { ...run, status: "running" }, type: "run.queued" },
    { run: { ...run, status: "running" }, status: "running", type: "run.status" },
    { idleTimeoutMs: IDLE_BUDGET_MS, model: { name: "Local mock" }, runId: run.id, settings: {}, type: "run.started" },
    { responseId: "response-replay-child", turn: 1, type: "assistant.response.started" },
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { subagent, type: "subagent.updated" },
  ], 20 * 60_000);

  await expect(page.locator(".run-fold .collapse-title")).toContainText("子代理正在处理：read the literature");
  await expect(page.locator(".run-progress-note")).toHaveCount(0);
  await screenshot(page, testInfo, "07-reopen-running-child-no-overdue.png");
  stream.end();
});

test("a replayed running tool waits for live progress before showing the budget", { tag: "@ui-st" }, async ({ page }, testInfo) => {
  const session = makeSession({ id: "session-progress-replay-tool", title: "重新打开的工具运行" });
  const run = {
    ...runRecord(session.id, "Run a long shell command"),
    createdAt: "2026-11-30T12:39:00.000Z",
    id: "run-replay-tool",
    startedAt: "2026-11-30T12:39:00.000Z",
  };
  await installMockApi(page, { sessions: [session], runsBySession: { [session.id]: [{ events: [], run }] } });
  await page.addInitScript(({ key, token }) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, { key: TOKEN_STORAGE_KEY, token: randomUUID() });
  await page.route(`**/api/sessions/${session.id}/runs/${run.id}/events*`, (route) => route.continue());
  await page.route(`**/api/sessions/${session.id}/idea-tree/research`, (route) =>
    route.fulfill({ body: JSON.stringify({ items: [] }), contentType: "application/json", status: 200 }));
  await page.route(`**/api/sessions/${session.id}/idea-tree/graph`, (route) =>
    route.fulfill({
      body: JSON.stringify({ graph: null, hasIdeaTreeRun: false, treeIds: [] }),
      contentType: "application/json",
      status: 200,
    }));
  await page.clock.install({ time: new Date(RUN_STARTED_AT) });
  await page.setViewportSize({ width: 1440, height: 900 });

  await openSession(page, session.title, false);
  const stream = await waitForLiveStream(session.id);
  const toolCallId = "tool-replay-1";
  // Replay carries only the tool start, whose age is far beyond the budget.
  stream.send([
    { run: { ...run, status: "running" }, type: "run.queued" },
    { run: { ...run, status: "running" }, status: "running", type: "run.status" },
    { idleTimeoutMs: IDLE_BUDGET_MS, model: { name: "Local mock" }, runId: run.id, settings: {}, type: "run.started" },
    { responseId: "response-replay-tool", turn: 1, type: "assistant.response.started" },
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { trace: { id: toolCallId, name: "run_shell", status: "running" }, type: "tool.started" },
  ], 20 * 60_000);

  await expect(page.locator(".run-fold > summary .collapse-title")).toContainText("正在运行 run_shell");
  await expect(page.locator(".run-progress-note")).toHaveCount(0);

  // The tool's substream is live even though the reopen could not replay it.
  // That live frame makes the parent clock trustworthy again.
  stream.send([{ chunk: "still working", toolCallId, type: "tool.output" }]);
  // Wait for the frame to be folded into the run before advancing the fake
  // clock: the note is measured from the fold's timestamp, so advancing twice
  // in one tick is a race the product does not have.
  await expect(page.locator(".run-fold")).toHaveAttribute("data-progress-live", "true");
  const progressAt = await progressAtOf(page);
  await page.clock.pauseAt(new Date(progressAt + 45_000));
  const note = page.locator(".run-progress-note");
  await expect(note).toContainText("已 45 秒没有新进展");
  await expect(note).not.toHaveAttribute("data-overdue", "true");
  await page.clock.resume();
  await screenshot(page, testInfo, "08-reopen-running-tool-live-progress.png");
  stream.end();
});


test("a server-paused idle deadline hides the budget note until the wait resumes", { tag: "@ui-st" }, async ({ page }, testInfo) => {
  // The server pauses its no-progress deadline for waits the transcript cannot
  // otherwise see (runner, MCP readiness, live configuration, token renewal).
  // Its run.idle_deadline frame keeps the note silent while paused, so a
  // healthy paused tool wait is never shown as overdue; resuming restores it.
  const session = makeSession({ id: "session-progress-paused-wait", title: "等待外部任务" });
  const prompt = "Run a long shell command";
  await installMockApi(page, { sessions: [session] });
  await page.addInitScript(({ key, token }) => {
    localStorage.setItem(key, token);
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
  }, { key: TOKEN_STORAGE_KEY, token: randomUUID() });
  await page.route(`**/api/sessions/${session.id}/messages`, (route) => route.continue());
  await page.route(`**/api/sessions/${session.id}/idea-tree/research`, (route) =>
    route.fulfill({ body: JSON.stringify({ items: [] }), contentType: "application/json", status: 200 }));
  await page.route(`**/api/sessions/${session.id}/idea-tree/graph`, (route) =>
    route.fulfill({
      body: JSON.stringify({ graph: null, hasIdeaTreeRun: false, treeIds: [] }),
      contentType: "application/json",
      status: 200,
    }));
  await page.clock.install({ time: new Date(RUN_STARTED_AT) });
  await page.setViewportSize({ width: 1440, height: 900 });

  await openSession(page, session.title);
  await submit(page, prompt);
  const stream = await waitForLiveStream(session.id);
  const run = runRecord(session.id, prompt);
  stream.send([
    { run: { ...run, status: "running" }, type: "run.queued" },
    { idleTimeoutMs: IDLE_BUDGET_MS, model: { name: "Local mock" }, runId: run.id, settings: {}, type: "run.started" },
    { responseId: "response-paused-wait", turn: 1, type: "assistant.response.started" },
    { phase: "thinking", turn: 1, type: "agent.phase" },
    { trace: { id: "tool-paused-1", name: "run_shell", status: "running" }, type: "tool.started" },
    { paused: true, type: "run.idle_deadline" },
  ]);
  await expect(page.locator(".run-fold > summary .collapse-title")).toContainText("正在运行 run_shell");
  const progressAt = await progressAtOf(page);
  await page.clock.pauseAt(new Date(progressAt + 45_000 + IDLE_BUDGET_MS));
  await expect(page.locator(".run-progress-note")).toHaveCount(0);
  await expect(page.locator(".run-fold > summary .collapse-title")).toContainText("正在运行 run_shell");
  await page.clock.resume();
  await screenshot(page, testInfo, "09-paused-deadline-suppressed.png");

  stream.send([{ paused: false, type: "run.idle_deadline" }]);
  await expect(page.locator(".run-fold")).toHaveAttribute("data-progress-at", /^\d+$/u);
  const resumedAt = await progressAtOf(page);
  await page.clock.pauseAt(new Date(resumedAt + 45_000));
  await expect(page.locator(".run-progress-note")).toContainText("已 45 秒没有新进展");
  await expect(page.locator(".run-progress-note")).not.toHaveAttribute("data-overdue", "true");
  await page.clock.resume();
  await screenshot(page, testInfo, "10-resumed-deadline-shows-slow.png");
  stream.end();
});
