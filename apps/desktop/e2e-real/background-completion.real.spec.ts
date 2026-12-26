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
 * Purpose: A real background shell task started by the real model completes
 *          and wakes its Session exactly once, both while idle and while the
 *          Session is busy, and survives an API restart without a duplicate
 *          wake or a duplicate desktop display.
 * Steps:
 *   1. Gate real credentials and stack health, then create a temporary
 *      Project/Session on the real model behind a metered pass-through.
 *   2. (R1) Ask the real model to start a background run_shell command, wait
 *      for the task to be running, then release it and verify the completion
 *      notice produces exactly one idle automatic wake and assistant reply.
 *   3. (R1) Restart the API on the same data directory and verify the persisted
 *      notice, task, reply and single wake remain with no duplicate run.
 *   4. (R2) Start a second background command, submit a long foreground turn,
 *      release the command while that turn runs, and verify no concurrent wake
 *      starts while busy.
 *   5. (R2) Let the busy turn finish, verify the notice is delivered afterward
 *      by exactly one automatic wake, and check the desktop shows the completed
 *      task and reply once.
 * Environment: Isolated product stack selected by E2E_BASE_URL with production
 *              API/Runner processes, SQLite catalog, bubblewrap sandbox and the
 *              Desktop Vite entry on 4176.
 * Type: real
 * LLM: Real OpenAI-compatible endpoint behind a metered pass-through; no
 *      scripted model, tool-choice override, stub or judge.
 * WebSearch: none requested
 * PaperSources: none
 * MCP: none; only the product's workspace/shell tools are exercised.
 * OtherExternal: Configured model endpoint only; local API, Runner, sandbox and
 *               browser.
 * Credentials: E2E_API_TOKEN, E2E_LLM_BASE_URL, E2E_LLM_MODEL, E2E_LLM_TOKEN.
 * CostSideEffects: Billable model calls with no suite request/token cap;
 *                  temporary Project, Session and owned model removed in
 *                  finally. R1 restarts the isolated stack on the same data dir.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { expect, type Page } from "@playwright/test";

import { authorizationHeader } from "../../../test/e2e-auth.ts";
import { restartRealApi } from "../../../test/helpers/desktop-real-stack.ts";
import { writeCaseMetrics } from "../../../test/helpers/case-measurements.ts";
import {
  cleanupJourney,
  createProjectAndSession,
  waitForRunTerminal,
  withRunFailureContext,
  type JourneyFixture,
} from "../../../test/helpers/journeys.ts";
import { realApiProxy } from "../../../test/helpers/real-api-proxy.mjs";
import {
  API_ORIGIN,
  api,
  openProjectSession,
  requireRealEnv,
  requireRealStack,
  sendUserMessage,
  test,
} from "./benchmark-support.ts";

const TAGS = [
  "@real",
  "@category:e2e",
  "@os:linux",
  "@arch:amd64",
  "@arch:arm64",
  "@model:real",
  "@tier:l3",
  "@sandbox:bubblewrap",
] as const;

const TIMEOUTS = {
  background: 60_000,
  busyStart: 60_000,
  run: 180_000,
  ui: 30_000,
  wake: 180_000,
} as const;

interface SessionRunView {
  id: string;
  status: string;
  error?: string;
  prompt?: string;
  createdAt?: string;
  finishedAt?: string;
  automaticWake?: boolean;
  assistantMessageId?: string;
  notificationDelivery?: {
    agentId: string;
    notifications: Array<{ id: string; kind: string; sourceId: string; message: string }>;
  };
}

interface SessionMessageView {
  id: string;
  role: string;
  kind?: string;
  content: string;
  runtimeNotice?: {
    executions?: number;
    backgrounds?: number;
    prompt?: string;
    records?: Array<{ kind: string; sourceId: string }>;
  };
}

interface SessionDetailView {
  id: string;
  title: string;
  messages: SessionMessageView[];
}

interface BackgroundTaskView {
  id: string;
  kind: string;
  status: string;
  command?: string;
  title: string;
  exitCode?: number;
  output?: string;
}

interface BackgroundTaskListView {
  counts: { active: number; blocked: number; paused: number; completed: number };
  tasks: BackgroundTaskView[];
}

interface AgentActivityView {
  executions: Array<{
    id: string;
    state: string;
    background?: boolean;
    provenance?: string;
    command?: string;
  }>;
}

interface ToolCallView {
  name: string;
  arguments: Record<string, unknown>;
}

type Proxy = Awaited<ReturnType<typeof realApiProxy>>;

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function sessionPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

function backgroundFixture(): { signal: string; result: string; command: string } {
  const token = randomUUID().replaceAll("-", "").slice(0, 10);
  const signal = `bg-release-${token}.txt`;
  const result = `bg-result-${token}.txt`;
  // Waiting for an uploaded marker file makes the completion instant and
  // deterministic relative to the test, instead of racing a fixed sleep.
  return { signal, result, command: `until test -f ${signal}; do sleep 0.2; done; echo ${token} > ${result}; echo ${token}` };
}

function backgroundPrompt(command: string): string {
  return [
    `Use the run_shell tool exactly once to start this command in the background: ${command}`,
    `Pass these exact tool arguments: {"command": ${JSON.stringify(command)}, "background": true}.`,
    "Do not change the command, run it in the foreground, wait for it, or call execution_status or any other tool after that call.",
    "The command waits for a file before finishing. After run_shell accepts the background command, reply with one short sentence that it started and end your turn.",
  ].join("\n");
}

async function prepareMinimalProject(page: Page, fixture: JourneyFixture): Promise<void> {
  const plugins = `/api/projects/${encodeURIComponent(fixture.project.id)}/plugins`;
  const baseline = await api<{ revision: number; settings: { overrides: Record<string, unknown> } }>(page, plugins);
  await api(page, `${plugins}/bridge`, {
    method: "POST",
    data: {
      apiVersion: 1,
      pluginId: "host.settings",
      scope: { projectId: fixture.project.id },
      kind: "command",
      method: "replace",
      input: {
        expectedRevision: baseline.revision,
        overrides: {
          ...baseline.settings.overrides,
          plugins: Object.fromEntries(["skill", "plan", "scheduler"].map((name) => [name, { enabled: false }])),
        },
      },
    },
  });
  await api(page, sessionPath(fixture.session.id), {
    method: "PATCH",
    data: {
      skillSelectionMode: "selected",
      enabledSkillIds: [],
      enabledSkillLibraries: [],
      enabledConnectorIds: [],
      specialistId: null,
    },
  });
}

async function uploadWorkspaceFile(page: Page, sessionId: string, name: string, content: string): Promise<void> {
  const response = await page.request.post(
    `${API_ORIGIN}${sessionPath(sessionId)}/workspace/upload?conflict=overwrite`,
    {
      headers: { ...authorizationHeader(), connection: "close" },
      multipart: { files: { name, mimeType: "text/plain", buffer: Buffer.from(content) } },
    },
  );
  const body = await response.text();
  expect(response.status(), `upload ${name} returned HTTP ${response.status()}: ${body}`).toBe(201);
  const parsed = JSON.parse(body) as { errors?: unknown[]; uploaded?: Array<{ path: string }> };
  expect(parsed.errors ?? []).toEqual([]);
  expect(parsed.uploaded?.some((item) => item.path === name)).toBe(true);
}

async function readWorkspaceFile(page: Page, sessionId: string, name: string): Promise<string> {
  const response = await page.request.get(
    `${API_ORIGIN}${sessionPath(sessionId)}/file?path=${encodeURIComponent(name)}`,
    { headers: { ...authorizationHeader(), connection: "close" } },
  );
  expect(response.ok(), `read ${name} returned HTTP ${response.status()}`).toBe(true);
  return response.text();
}

function listRuns(page: Page, sessionId: string): Promise<SessionRunView[]> {
  return api<SessionRunView[]>(page, `${sessionPath(sessionId)}/runs`, { timeout: 15_000 });
}

async function runById(page: Page, sessionId: string, runId: string): Promise<SessionRunView | undefined> {
  return (await listRuns(page, sessionId)).find((run) => run.id === runId);
}

function readSessionDetail(page: Page, sessionId: string): Promise<SessionDetailView> {
  return api<SessionDetailView>(page, sessionPath(sessionId), { timeout: 15_000 });
}

function listBackgroundTasks(page: Page, sessionId: string): Promise<BackgroundTaskListView> {
  return api<BackgroundTaskListView>(page, `${sessionPath(sessionId)}/background-tasks`, { timeout: 10_000 });
}

async function waitForBackgroundTask(
  page: Page,
  sessionId: string,
  token: string,
  expected: "running" | "completed",
): Promise<BackgroundTaskView> {
  let task: BackgroundTaskView | undefined;
  await expect.poll(async () => {
    const list = await listBackgroundTasks(page, sessionId);
    task = list.tasks.find((candidate) => candidate.kind === "execution"
      && (candidate.command ?? candidate.title).includes(token));
    if (expected === "completed" && task && ["failed", "stopped", "interrupted"].includes(task.status)) {
      throw new Error(`Background shell task ${task.id} ended ${task.status} instead of completing`);
    }
    return task?.status;
  }, {
    intervals: [250, 500, 1_000],
    message: `background shell task containing ${token} should reach ${expected}`,
    timeout: TIMEOUTS.background,
  }).toBe(expected);
  return task!;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    }).join("\n");
  }
  return "";
}

function toolCalls(requests: unknown[]): ToolCallView[] {
  const calls: ToolCallView[] = [];
  for (const raw of requests) {
    const request = raw as { messages?: Array<{ tool_calls?: Array<{ function?: { name?: unknown; arguments?: unknown } }> }> };
    for (const message of request.messages ?? []) {
      for (const call of message.tool_calls ?? []) {
        const name = typeof call.function?.name === "string" ? call.function.name : "";
        let args: Record<string, unknown> = {};
        if (typeof call.function?.arguments === "string") {
          try {
            const parsed: unknown = JSON.parse(call.function.arguments);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
          } catch { /* malformed arguments are still recorded by name */ }
        }
        calls.push({ name, arguments: args });
      }
    }
  }
  return calls;
}

function shellCallsFor(requests: unknown[], token: string): ToolCallView[] {
  return toolCalls(requests).filter((call) => call.name === "run_shell"
    && typeof call.arguments.command === "string" && call.arguments.command.includes(token));
}

function modelRequestsWithText(requests: unknown[], text: string): boolean {
  return requests.some((raw) => {
    const request = raw as { messages?: Array<{ content?: unknown }> };
    return (request.messages ?? []).some((message) => messageText(message.content).includes(text));
  });
}

async function waitForSingleWake(
  page: Page,
  sessionId: string,
  taskId: string,
): Promise<SessionRunView> {
  let runs: SessionRunView[] = [];
  await expect.poll(async () => {
    runs = await listRuns(page, sessionId);
    const wakes = runs.filter((run) => run.automaticWake === true);
    if (wakes.length > 1) return `multiple:${wakes.length}`;
    const wake = wakes[0];
    if (wake === undefined) return "none";
    if (["failed", "cancelled", "interrupted"].includes(wake.status)) {
      throw new Error(`Automatic wake run ${wake.id} ended ${wake.status}: ${wake.error ?? "no error recorded"}`);
    }
    return wake.status === "completed" ? "completed" : wake.status;
  }, {
    intervals: [500, 1_000, 2_000],
    message: `exactly one automatic wake run should complete for execution ${taskId}`,
    timeout: TIMEOUTS.wake,
  }).toBe("completed");

  const wakes = runs.filter((run) => run.automaticWake === true);
  expect(wakes).toHaveLength(1);
  const wake = wakes[0]!;
  expect(wake.status, wake.error).toBe("completed");
  const notices = wake.notificationDelivery?.notifications ?? [];
  const matching = notices.filter((notice) => notice.sourceId === taskId);
  expect(matching).toHaveLength(1);
  // A background shell completion is recorded as an execution notice (the
  // `background` kind belongs to evolve/Idea Tree tasks), delivered by this
  // wake run with its execution id in the model-facing prompt.
  expect(matching[0]!.kind).toBe("execution");
  expect(matching[0]!.message).toContain("completed");
  expect(wake.prompt ?? "").toMatch(/^\[Execution notifications\]/);
  expect(wake.prompt ?? "").toContain(taskId);
  expect(wake.assistantMessageId).toBeTruthy();
  return wake;
}

function assertWakeTranscript(detail: SessionDetailView, wake: SessionRunView, taskId: string): void {
  const notices = detail.messages.filter((message) => message.kind === "wake_notice");
  expect(notices).toHaveLength(1);
  const notice = notices[0]!;
  expect(notice.role).toBe("user");
  expect(notice.content).toBe("");
  expect(notice.runtimeNotice?.prompt ?? "").toMatch(/^\[Execution notifications\]/);
  expect(notice.runtimeNotice?.prompt ?? "").toContain(taskId);
  expect(notice.runtimeNotice?.executions ?? 0).toBeGreaterThanOrEqual(1);
  expect(notice.runtimeNotice?.records ?? []).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "execution", sourceId: taskId }),
  ]));
  expect(detail.messages.some((message) => message.role !== "assistant" && message.kind !== "wake_notice"
    && message.content.includes("[Execution notifications]"))).toBe(false);
  const noticeIndex = detail.messages.indexOf(notice);
  const assistant = detail.messages.find((message) => message.id === wake.assistantMessageId);
  expect(assistant, `wake run ${wake.id} should persist its assistant message`).toBeDefined();
  expect(assistant!.role).toBe("assistant");
  expect(assistant!.content.trim().length).toBeGreaterThan(0);
  expect(detail.messages.indexOf(assistant!)).toBeGreaterThan(noticeIndex);
}

async function expectDesktopCompletion(
  page: Page,
  fixture: JourneyFixture,
  token: string,
  detail: SessionDetailView,
): Promise<void> {
  await openProjectSession(page, fixture);
  const assistantRows = page.locator(".message.assistant:not(.is-notice)");
  const expectedAssistants = detail.messages.filter((message) => message.role === "assistant").length;
  await expect(assistantRows).toHaveCount(expectedAssistants, { timeout: TIMEOUTS.ui });
  await expect(assistantRows.last()).toHaveText(/\S/, { timeout: TIMEOUTS.ui });
  // The model-facing notice prompt must never be shown as a user message.
  await expect(page.locator("body")).not.toContainText("[Execution notifications]");

  const entry = page.locator(".background-tasks-entry");
  await expect(entry).toBeVisible({ timeout: TIMEOUTS.ui });
  await entry.click();
  const popover = page.locator(".background-tasks-popover");
  await expect(popover).toBeVisible();
  const rows = popover.locator('.background-task-row[data-task-key^="execution:"]');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveClass(/is-completed/);
  await expect(rows.first()).toContainText("exit code: 0");
  await rows.first().locator(".background-task-expand").click();
  await expect(rows.first().locator(".background-task-output")).toContainText(token);
}

async function observeAfterRestart(
  page: Page,
  sessionId: string,
  expected: { runIds: string[]; wakeRunId: string; messageCount: number; taskId: string },
): Promise<void> {
  const deadline = Date.now() + 5_000;
  do {
    const runs = await listRuns(page, sessionId);
    expect(runs.map((run) => run.id).sort()).toEqual([...expected.runIds].sort());
    const wakes = runs.filter((run) => run.automaticWake === true);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.id).toBe(expected.wakeRunId);
    expect(wakes[0]!.status).toBe("completed");
    const detail = await readSessionDetail(page, sessionId);
    expect(detail.messages).toHaveLength(expected.messageCount);
    expect(detail.messages.filter((message) => message.kind === "wake_notice")).toHaveLength(1);
    const tasks = await listBackgroundTasks(page, sessionId);
    expect(tasks.tasks.filter((task) => task.id === expected.taskId)).toHaveLength(1);
    expect(tasks.tasks.find((task) => task.id === expected.taskId)?.status).toBe("completed");
    await sleep(500);
  } while (Date.now() < deadline);
}

async function cancelCurrentRun(page: Page, sessionId: string): Promise<void> {
  await page.request.post(`${API_ORIGIN}${sessionPath(sessionId)}/runs/current/cancel`, {
    headers: { ...authorizationHeader(), connection: "close" },
    data: {},
  }).catch(() => undefined);
}

test("R1: a real background shell completion wakes an idle session once and survives an API restart", { tag: [...TAGS] }, async ({ page, journey }, info) => {
  test.setTimeout(480_000);
  journey.scenario({
    goal: "A real background shell task finishes while the session is idle, wakes the Agent once, appears on the desktop, and stays recovered without another wake after the API restarts.",
    preconditions: ["Real OpenAI-compatible model", "Isolated API/Runner/task stack", "Desktop browser entry", "Isolated stack can be restarted on the same data directory"],
  });
  const real = requireRealEnv(info, "E2E_API_TOKEN", "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
  await requireRealStack(info);

  const token = randomUUID().replaceAll("-", "").slice(0, 10);
  const { signal, result, command } = backgroundFixture();
  const ledger = info.outputPath("background-completion-r1-usage.json");
  let proxy: Proxy | undefined;
  let fixture: JourneyFixture | undefined;

  try {
    proxy = await realApiProxy({ baseUrl: real.E2E_LLM_BASE_URL, token: real.E2E_LLM_TOKEN, ledger });
    await journey.step("Prepare a real-model Session", "The temporary Session uses the real model through the metered pass-through and the desktop opens it", async () => {
      fixture = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        projectName: `Background R1 ${token}`,
        sessionTitle: `Background R1 ${token}`,
        model: {
          apiToken: proxy!.token,
          baseUrl: proxy!.baseUrl,
          model: real.E2E_LLM_MODEL!,
          name: `Background R1 ${token}`,
          apiVariant: "openai",
        },
      });
      await prepareMinimalProject(page, fixture);
      await openProjectSession(page, fixture);
    });
    const sessionId = fixture!.session.id;
    let task: BackgroundTaskView | undefined;

    await journey.step("Start a real background shell task", "The model calls run_shell with background=true; the task stays running and no automatic wake exists yet", async () => {
      const run = await sendUserMessage(page, sessionId, backgroundPrompt(command));
      const terminal = await waitForRunTerminal(page, sessionId, run.id, TIMEOUTS.run);
      expect(terminal.status, terminal.error).toBe("completed");
      const calls = shellCallsFor(proxy!.requests, token);
      expect(calls.some((call) => call.arguments.background === true), "the real model should invoke run_shell with background=true").toBe(true);
      task = await waitForBackgroundTask(page, sessionId, token, "running");
      expect(task.command ?? task.title).toContain(token);
      expect((await listRuns(page, sessionId)).filter((entry) => entry.automaticWake)).toHaveLength(0);
    });

    await journey.step("Release the task and observe one idle wake", "The completion notice wakes the idle Session exactly once, the model reads it, and the reply is persisted without replaying the command", async () => {
      await uploadWorkspaceFile(page, sessionId, signal, "release\n");
      task = await waitForBackgroundTask(page, sessionId, token, "completed");
      expect(task.exitCode).toBe(0);
      expect(await readWorkspaceFile(page, sessionId, result)).toBe(`${token}\n`);
      const wake = await waitForSingleWake(page, sessionId, task.id);
      const detail = await readSessionDetail(page, sessionId);
      assertWakeTranscript(detail, wake, task.id);
      expect((await listRuns(page, sessionId)).filter((entry) => entry.automaticWake)).toHaveLength(1);
      expect(modelRequestsWithText(proxy!.requests, "[Execution notifications]")).toBe(true);
      expect(modelRequestsWithText(proxy!.requests, task.id)).toBe(true);
      const activity = await api<AgentActivityView>(page, `${sessionPath(sessionId)}/agent-activity`);
      const execution = activity.executions.find((entry) => entry.id === task!.id);
      expect(execution).toMatchObject({ state: "completed", background: true, provenance: "committed" });
      expect(activity.executions.filter((entry) => entry.background === true)).toHaveLength(1);
    });

    await journey.step("Show the completed task and reply on the desktop", "The transcript shows the wake reply and the background-task popover shows one completed execution with its output", async () => {
      await expectDesktopCompletion(page, fixture!, token, await readSessionDetail(page, sessionId));
      expect(await readWorkspaceFile(page, sessionId, result)).toBe(`${token}\n`);
    });

    await journey.step("Restart the API and verify recovery without duplicates", "The restart keeps the same Session, task, notice and single wake; reloading the desktop still shows the reply and completed task once", async () => {
      const beforeRuns = await listRuns(page, sessionId);
      const beforeDetail = await readSessionDetail(page, sessionId);
      const wake = beforeRuns.find((run) => run.automaticWake === true)!;
      const restart = await restartRealApi({ timeoutMs: 120_000 });
      expect(restart.newPid).toBeGreaterThan(0);
      expect(restart.newPid).not.toBe(restart.oldPid);
      await observeAfterRestart(page, sessionId, {
        messageCount: beforeDetail.messages.length,
        runIds: beforeRuns.map((run) => run.id),
        taskId: task!.id,
        wakeRunId: wake.id,
      });
      const afterDetail = await readSessionDetail(page, sessionId);
      assertWakeTranscript(afterDetail, wake, task!.id);
      expect(await readWorkspaceFile(page, sessionId, result)).toBe(`${token}\n`);
      await expectDesktopCompletion(page, fixture!, token, afterDetail);
    });
  } finally {
    try {
      if (fixture !== undefined) {
        await cancelCurrentRun(page, fixture.session.id);
        await writeCaseMetrics(page.request, info, fixture.session.id);
        await cleanupJourney(page, fixture);
      }
    } finally {
      await proxy?.stop();
      try {
        await info.attach("real-api-ledger", { body: readFileSync(ledger), contentType: "application/json" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
});

test("R2: a real background shell completion while the session is busy waits for one next wake", { tag: [...TAGS] }, async ({ page, journey }, info) => {
  test.setTimeout(480_000);
  journey.scenario({
    goal: "A real background shell task finishes while another turn is running; no second wake starts concurrently, the notice is delivered after the busy turn exactly once, and the desktop shows the result once.",
    preconditions: ["Real OpenAI-compatible model", "Isolated API/Runner/task stack", "Desktop browser entry"],
  });
  const real = requireRealEnv(info, "E2E_API_TOKEN", "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN");
  await requireRealStack(info);

  const token = randomUUID().replaceAll("-", "").slice(0, 10);
  const { signal, result, command } = backgroundFixture();
  const ledger = info.outputPath("background-completion-r2-usage.json");
  let proxy: Proxy | undefined;
  let fixture: JourneyFixture | undefined;

  try {
    proxy = await realApiProxy({ baseUrl: real.E2E_LLM_BASE_URL, token: real.E2E_LLM_TOKEN, ledger });
    await journey.step("Prepare a real-model Session and start a background task", "The temporary Session uses the real model and a background shell task is running before the busy turn starts", async () => {
      fixture = await createProjectAndSession(page, {
        approvalMode: "always_allow",
        projectName: `Background R2 ${token}`,
        sessionTitle: `Background R2 ${token}`,
        model: {
          apiToken: proxy!.token,
          baseUrl: proxy!.baseUrl,
          model: real.E2E_LLM_MODEL!,
          name: `Background R2 ${token}`,
          apiVariant: "openai",
        },
      });
      await prepareMinimalProject(page, fixture);
      await openProjectSession(page, fixture);
      const sessionId = fixture.session.id;
      const run = await sendUserMessage(page, sessionId, backgroundPrompt(command));
      const terminal = await waitForRunTerminal(page, sessionId, run.id, TIMEOUTS.run);
      expect(terminal.status, terminal.error).toBe("completed");
      const calls = shellCallsFor(proxy!.requests, token);
      expect(calls.some((call) => call.arguments.background === true), "the real model should invoke run_shell with background=true").toBe(true);
      const task = await waitForBackgroundTask(page, sessionId, token, "running");
      expect(task.command ?? task.title).toContain(token);
      expect((await listRuns(page, sessionId)).filter((entry) => entry.automaticWake)).toHaveLength(0);
    });
    const sessionId = fixture!.session.id;
    let task: BackgroundTaskView | undefined;
    let busyRunId: string | undefined;

    await journey.step("Run a busy turn while the background task completes", "The background task finishes during the busy turn and no automatic wake starts while that turn is still running", async () => {
      const busyStart = proxy!.requests.length;
      const busyPrompt = "Write the integers from 1 to 500, one per line, without commentary. Do not use tools, files or web search.";
      const busyRun = await sendUserMessage(page, sessionId, busyPrompt);
      busyRunId = busyRun.id;
      await withRunFailureContext(page, busyRun, async () => {
        await expect.poll(async () => (await runById(page, sessionId, busyRun.id))?.status, {
          message: "the busy turn should start running",
          timeout: TIMEOUTS.busyStart,
        }).toBe("running");
        await expect.poll(() => proxy!.requests.slice(busyStart).some((raw: unknown) => {
          const request = raw as { tools?: unknown[]; stream?: unknown; contentDeltas?: unknown };
          return Array.isArray(request.tools) && request.tools.length > 0
            && request.stream === true && typeof request.contentDeltas === "number" && request.contentDeltas > 0;
        }), {
          message: "the real model should be streaming the busy turn",
          timeout: TIMEOUTS.busyStart,
        }).toBe(true);
      });
      await uploadWorkspaceFile(page, sessionId, signal, "release\n");
      task = await waitForBackgroundTask(page, sessionId, token, "completed");
      expect(task.exitCode).toBe(0);
      expect(await readWorkspaceFile(page, sessionId, result)).toBe(`${token}\n`);
      const duringBusy = await listRuns(page, sessionId);
      expect(duringBusy.find((entry) => entry.id === busyRun.id)?.status).toBe("running");
      expect(duringBusy.filter((entry) => entry.automaticWake === true)).toHaveLength(0);
    });

    await journey.step("Finish the busy turn and receive one next wake", "After the busy turn completes, the retained notice produces exactly one automatic wake after it and no duplicate turn", async () => {
      const busyTerminal = await waitForRunTerminal(page, sessionId, busyRunId!, TIMEOUTS.run);
      expect(busyTerminal.status, busyTerminal.error).toBe("completed");
      const busyDetail = await runById(page, sessionId, busyRunId!);
      expect(busyDetail?.assistantMessageId).toBeTruthy();
      const wake = await waitForSingleWake(page, sessionId, task!.id);
      const runs = await listRuns(page, sessionId);
      expect(runs.filter((entry) => entry.automaticWake === true)).toHaveLength(1);
      expect(Date.parse(wake.createdAt ?? "")).toBeGreaterThanOrEqual(
        Date.parse(busyDetail?.finishedAt ?? busyDetail?.createdAt ?? ""),
      );
      const detail = await readSessionDetail(page, sessionId);
      assertWakeTranscript(detail, wake, task!.id);
      const busyAssistant = detail.messages.find((message) => message.id === busyDetail!.assistantMessageId);
      expect(busyAssistant?.role).toBe("assistant");
      const notice = detail.messages.find((message) => message.kind === "wake_notice")!;
      expect(detail.messages.indexOf(notice)).toBeGreaterThan(detail.messages.indexOf(busyAssistant!));
      const activity = await api<AgentActivityView>(page, `${sessionPath(sessionId)}/agent-activity`);
      expect(activity.executions.filter((entry) => entry.background === true)).toHaveLength(1);
    });

    await journey.step("Show the busy-turn result and completion once on the desktop", "The desktop transcript shows the busy reply and one wake reply, and the background-task popover lists one completed task", async () => {
      const detail = await readSessionDetail(page, sessionId);
      expect(detail.messages.filter((message) => message.kind === "wake_notice")).toHaveLength(1);
      await expectDesktopCompletion(page, fixture!, token, detail);
      expect((await listRuns(page, sessionId)).filter((entry) => entry.automaticWake === true)).toHaveLength(1);
    });
  } finally {
    try {
      if (fixture !== undefined) {
        await cancelCurrentRun(page, fixture.session.id);
        await writeCaseMetrics(page.request, info, fixture.session.id);
        await cleanupJourney(page, fixture);
      }
    } finally {
      await proxy?.stop();
      try {
        await info.attach("real-api-ledger", { body: readFileSync(ledger), contentType: "application/json" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
});
