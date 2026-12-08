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

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { expect, request, type Locator, type Page, type TestInfo } from "@playwright/test";

import { apiBaseUrl, authorizationHeader } from "../e2e-auth.js";
import { retryRead } from "./read-retry.ts";
import { deleteOwnedProject } from "./project-cleanup.ts";
import { RunPollRecovery } from "./run-poll-recovery.js";
import { RunChainSettler } from "./run-chain.ts";
import { stopAndVerifySession, type SessionActivity, type SessionShutdownResult } from "./session-shutdown.ts";
import type { ModelApiVariant, ModelThinkingEffort, ModelThinkingMode } from "@sciencediscovery/schema";

export interface JourneyModel {
  id: string;
  model: string;
  name: string;
}

export interface JourneyProject {
  id: string;
  name: string;
}

export interface JourneySession {
  id: string;
  modelId?: string;
  projectId: string;
  title: string;
}

export type JourneyRunStatus =
  | "blocked"
  | "cancelled"
  | "completed"
  | "failed"
  | "interrupted"
  | "queued"
  | "running";

export interface JourneyRun {
  automaticWake?: boolean;
  createdAt: string;
  error?: string;
  id: string;
  notificationDelivery?: { agentId: string };
  prompt: string;
  queueOrder?: number;
  sessionId: string;
  status: JourneyRunStatus;
}

export interface JourneyFixture {
  model?: JourneyModel;
  project: JourneyProject;
  session: JourneySession;
}

export interface ToolProcess {
  details: string;
  status: string;
  summary: string;
}

export interface ScriptedToolStep {
  text?: string;
  reasoning?: string;
  arguments: Record<string, unknown>;
  delayMs?: number;
  waitFor?: Promise<void>;
  tool: string;
}

export interface ScriptedTextStep {
  waitFor?: Promise<void>;
  reasoning?: string;
  delayMs?: number;
  text: string;
}

export type ScriptedModelStep = ScriptedTextStep | ScriptedToolStep;

export interface ScriptedModelCall {
  systemPrompt?: string;
  toolResults?: string[];
  offeredTools?: string[];
  arguments?: Record<string, unknown>;
  route: "main" | "subagent";
  step: number;
  tool?: string;
  turn: number;
}

export interface ScriptedModel {
  apiToken: string;
  baseUrl: string;
  calls: ScriptedModelCall[];
  model: string;
  stop: () => Promise<void>;
}

export interface JourneyEnvironment {
  currentRevisionId: string;
  id: string;
  kind: "starter" | "task";
  language: "python" | "r";
  name: string;
}

export interface JourneyEnvironmentRevision {
  environmentId: string;
  id: string;
  language: "python" | "r" | "shell";
  packages: string[];
}

const TERMINAL_RUN_STATUSES = new Set<JourneyRunStatus>([
  "cancelled",
  "completed",
  "failed",
  "interrupted",
]);

async function apiJson<T>(
  page: Pick<Page, "request">,
  path: string,
  options: { data?: unknown; method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT"; timeoutMs?: number } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const response = await page.request.fetch(`${apiBaseUrl()}${path}`, {
    ...(options.data === undefined ? {} : { data: options.data }),
    headers: authorizationHeader(),
    method,
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
  });
  if (!response.ok()) {
    throw Object.assign(new Error(`${method} ${path} -> ${response.status()}: ${await response.text()}`), {
      status: response.status(), requestId: response.headers()["x-sciencediscovery-request-id"],
    });
  }
  return response.json() as Promise<T>;
}

/** 等待保存后的后台 MCP 发现发布目标工具，避免把异步目录当作即时结果。 */
export async function waitForMcpTool(page: Pick<Page, "request">, serverId: string, toolName: string): Promise<{ id: string; mcpToolName: string }> {
  let tool: { id: string; mcpToolName: string } | undefined;
  await expect.poll(async () => {
    const tools = await apiJson<Array<{ id: string; mcpToolName: string }>>(page, `/api/mcp/sources/${serverId}/tools`);
    tool = tools.find((item) => item.mcpToolName === toolName);
    return tool !== undefined;
  }, { timeout: 120_000, intervals: [250, 500, 1_000], message: `MCP ${serverId} should discover ${toolName}` }).toBe(true);
  return tool!;
}

type ScriptedTurns = ScriptedModelStep[] | ScriptedModelStep[][];
type ChatMessage = {
  content?: unknown;
  role?: string;
};

const SUBAGENT_PRESET_MARKER = "Applied subagent preset general-purpose";

function scriptedTurn(steps: ScriptedTurns, turn: number): ScriptedModelStep[] {
  if (!Array.isArray(steps[0])) return steps as ScriptedModelStep[];
  const turns = steps as ScriptedModelStep[][];
  const selected = turns[turn];
  if (!selected) throw new Error(`No scripted model turn ${turn + 1}; received more user turns than expected`);
  return selected;
}

function completionChunk(id: string, model: string, delta: Record<string, unknown>, finishReason: string | null) {
  return {
    choices: [{ delta, finish_reason: finishReason, index: 0 }],
    created: 1,
    id,
    model,
    object: "chat.completion.chunk",
  };
}

/**
 * What the user said in a model request's user message. JiuwenSwarm, the agent backend, hands the model a user
 * message inside its own envelope (`你收到一条消息：{"source": ..., "content": "..."}`, or its English form); the
 * text is its `content`. Anything else is the message itself.
 */
function userText(content: unknown): unknown {
  if (typeof content !== "string") return content;
  const envelope = content.match(/^[^\n{]{0,40}[:：]\s*(\{[\s\S]*\})\s*$/);
  if (!envelope) return content;
  try {
    const parsed = JSON.parse(envelope[1]!) as { content?: unknown };
    return typeof parsed.content === "string" ? parsed.content : content;
  } catch {
    return content;
  }
}

/**
 * Start a deterministic OpenAI-compatible model for a complete user journey.
 * Each nested mainSteps array is one user turn. Within a turn, every tool
 * result advances to the next step. Subagent requests are routed only by the
 * product's general-purpose preset marker, keeping orchestration under test.
 * waitForShellCompletion opts dependent workflows into execution_status
 * polling and requires exit code zero before advancing past run_shell.
 * Leave it off for scripts that deliberately inspect errors or overlap work.
 */
export function scriptedModel(
  mainSteps: ScriptedTurns,
  subagentSteps?: ScriptedTurns,
  options: { captureContext?: boolean; waitForShellCompletion?: boolean; namingTitles?: string[]; identity?: { model: string; apiToken: string } } = {},
): Promise<ScriptedModel> {
  const calls: ScriptedModelCall[] = [];
  const model = options.identity?.model ?? "journey-scripted-model";
  const apiToken = options.identity?.apiToken ?? "journey-local-stub-token";
  let sequence = 0;
  let namingIndex = 0;
  let mainStepIndex = 0;
  let mainTurn = 0;
  let subagentStepIndex = 0;
  const lastAnswer: Partial<Record<"main" | "subagent", string>> = {};
  const waitingForShell: Partial<Record<"main" | "subagent", boolean>> = {};
  const server: Server = createServer((request, response) => {
    const bodyChunks: Buffer[] = [];
    request.on("data", (chunk) => bodyChunks.push(Buffer.from(chunk)));
    request.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as {
          messages?: ChatMessage[];
          model?: string;
          tools?: Array<{ function?: { name?: string } }>;
        };
        if (options.identity && (request.headers.authorization !== `Bearer ${apiToken}` || body.model !== model)) {
          response.writeHead(401).end();
          return;
        }
        const messages = body.messages ?? [];
        if (options.namingTitles && String(messages[0]?.content).includes("Create a concise title for the research session")) {
          const titles = options.namingTitles;
          const title = titles[Math.min(namingIndex++, titles.length - 1)] ?? "";
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: title } }],
            usage: { completion_tokens: 5, prompt_tokens: 10, total_tokens: 15 },
          }));
          return;
        }
        if (!body.tools?.length) {
          sequence += 1;
          const id = `chatcmpl-journey-${sequence}`;
          response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {
            content: "Journey session",
            role: "assistant",
          }, null))}\n\n`);
          response.write(`data: ${JSON.stringify({
            ...completionChunk(id, model, {}, "stop"),
            usage: { completion_tokens: 3, prompt_tokens: 10, total_tokens: 13 },
          })}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        const systemPrompt = String(messages.find((message) => message.role === "system")?.content ?? "");
        const isSubagent = systemPrompt.includes(SUBAGENT_PRESET_MARKER);
        const route = isSubagent ? "subagent" : "main";
        // Runtime observations are appended as data-only user messages. They
        // must not hide the actual user request or completion notification.
        const latestUser = userText([...messages].reverse().find((message) => message.role === "user"
          && !(typeof message.content === "string" && (message.content.startsWith("<runtime_context_data ")
            || message.content.startsWith("<system-reminder>"))))?.content);
        if (typeof latestUser === "string" && latestUser.startsWith("[Execution notifications]")) {
          // Completion is a notification turn, not the next scripted user task.
          // Acknowledge the prior answer without replaying commands or consuming
          // the next user turn's fixture (including a child's reset sequence).
          const answer = lastAnswer[route];
          if (!answer) throw new Error("Completion notification arrived before a scripted answer");
          const id = `chatcmpl-journey-notice-${++sequence}`;
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify(completionChunk(id, model, { content: answer, role: "assistant" }, null))}\n\n`);
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {}, "stop"))}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        const turn = isSubagent ? 0 : mainTurn;
        const scripts = isSubagent ? subagentSteps : mainSteps;
        if (!scripts) throw new Error("The product made an unexpected subagent model request");
        const steps = scriptedTurn(scripts, turn);
        const stepIndex = isSubagent ? subagentStepIndex : mainStepIndex;
        let step: ScriptedModelStep = steps[stepIndex]!;
        if (!step) throw new Error(`No ${route} scripted step ${stepIndex + 1} for turn ${turn + 1}`);
        let pollingShell = false;
        if (waitingForShell[route]) {
          // Swarm wraps tool JSON in a Python repr ({'result': '...'}).
          // Read only the execution's scalar fields, without evaluating that
          // wrapper or treating a foreground wait deadline as completion.
          const result = String([...messages].reverse().find(message => message.role === "tool")?.content ?? "");
          // Projected execution results expose `executionId`; retain `id` as
          // a fallback for older execution_status fixtures during upgrades.
          const executionId = result.match(/"(?:executionId|id)"\s*:\s*"([^"]+)"/)?.[1];
          const state = result.match(/"state"\s*:\s*"([^"]+)"/)?.[1];
          if (!executionId || !state) throw new Error("Scripted shell returned no execution id/state");
          if (state === "queued" || state === "running") {
            step = { tool: "execution_status", arguments: { execution_id: executionId, wait_ms: 30_000 } };
            pollingShell = true;
          } else {
            const exitCode = result.match(/"exitCode"\s*:\s*(-?\d+)/)?.[1];
            if (state !== "completed" || exitCode !== "0") {
              throw new Error(`Scripted shell did not succeed: state=${state}, exitCode=${exitCode ?? "missing"}`);
            }
            waitingForShell[route] = false;
            // execution_status intentionally projects only lifecycle facts.
            // Fetch retained output before the fixture advances so dependent
            // scripted steps observe the command's actual stdout/stderr. A
            // foreground run_shell result already carries those sections.
            if (!result.includes("stdout:")) {
              step = { tool: "execution_logs", arguments: { execution_id: executionId } };
              pollingShell = true;
            }
          }
        }

        sequence += 1;
        const id = `chatcmpl-journey-${sequence}`;
        calls.push({
          ...(options.captureContext ? {
            systemPrompt,
            toolResults: messages.filter((message) => message.role === "tool").map((message) =>
              typeof message.content === "string" ? message.content : JSON.stringify(message.content)),
          } : {}),
          offeredTools: body.tools?.map((tool) => tool.function?.name ?? ""),
          ...("tool" in step ? { arguments: step.arguments, tool: step.tool } : {}),
          route,
          step: stepIndex,
          turn,
        });
        response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
        if (step.reasoning) response.write(`data: ${JSON.stringify(completionChunk(id, model, {
          role: "assistant", reasoning_content: step.reasoning,
        }, null))}\n\n`);
        if (step.delayMs) await new Promise((resolveDelay) => setTimeout(resolveDelay, step.delayMs));
        if (step.waitFor) await step.waitFor;
        if ("tool" in step) {
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {
            ...(step.text ? { content: step.text } : {}),
            role: "assistant",
            tool_calls: [{
              function: { arguments: JSON.stringify(step.arguments), name: step.tool },
              id: `call-journey-${sequence}`,
              index: 0,
              type: "function",
            }],
          }, null))}\n\n`);
          response.write(`data: ${JSON.stringify({
            ...completionChunk(id, model, {}, "tool_calls"),
            usage: { completion_tokens: 8, prompt_tokens: 20, total_tokens: 28 },
          })}\n\n`);
        } else {
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {
            content: step.text,
            role: "assistant",
          }, null))}\n\n`);
          response.write(`data: ${JSON.stringify({
            ...completionChunk(id, model, {}, "stop"),
            usage: { completion_tokens: 8, prompt_tokens: 20, total_tokens: 28 },
          })}\n\n`);
        }
        response.end("data: [DONE]\n\n");
        if (pollingShell) return;
        if (options.waitForShellCompletion && "tool" in step && step.tool === "run_shell") {
          waitingForShell[route] = true;
        }
        if (!("tool" in step)) lastAnswer[route] = step.text;
        if (isSubagent) {
          if ("tool" in step) subagentStepIndex += 1;
          else subagentStepIndex = 0;
        } else if ("tool" in step) {
          mainStepIndex += 1;
        } else {
          mainStepIndex = 0;
          mainTurn += 1;
        }
      } catch (error) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        apiToken,
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        calls,
        model,
        stop: () => new Promise<void>((resolveStop) => {
          server.closeAllConnections?.();
          server.close(() => resolveStop());
        }),
      });
    });
    server.on("error", reject);
  });
}

/** Register either a spec-owned local stub or an explicitly gated real model. */
export function registerModel(
  page: Page,
  input: { apiToken: string; baseUrl: string; model: string; name: string; vision?: boolean; apiVariant?: ModelApiVariant;
    thinkingEffort?: ModelThinkingEffort; thinkingMode?: ModelThinkingMode },
): Promise<JourneyModel> {
  return apiJson(page, "/api/models", { data: { vision: false, ...input }, method: "POST" });
}

async function deleteJourneyModel(page: Pick<Page, "request">, model: JourneyModel): Promise<void> {
  const settings = await apiJson<{ overrides?: Record<string, unknown> }>(page, "/api/settings").catch(() => undefined);
  if (settings?.overrides) {
    const overrides = { ...settings.overrides };
    let changed = false;
    for (const key of ["modelId", "reviewModelId"]) {
      if (overrides[key] === model.id) {
        delete overrides[key];
        changed = true;
      }
    }
    if (changed) await apiJson(page, "/api/settings", { data: overrides, method: "PUT" });
  }
  await apiJson(page, `/api/models/${encodeURIComponent(model.id)}`, { method: "DELETE" });
}

/** Select a model for the user's Session without coupling tests to the settings dialog layout. */
export function selectModelForSession(page: Page, sessionId: string, modelId: string): Promise<JourneySession> {
  return apiJson(page, `/api/sessions/${encodeURIComponent(sessionId)}`, {
    data: { modelId },
    method: "PATCH",
  });
}

/**
 * Create the Project and its initial Session, then apply the user-visible
 * Session title/model/approval choices. Specs still navigate and interact
 * through the browser for the behavior they are validating.
 */
export async function createProjectAndSession(
  page: Page,
  input: {
    approvalMode?: "always_allow" | "ask_for_dangerous";
    model?: { apiToken: string; baseUrl: string; model: string; name: string; vision?: boolean; apiVariant?: ModelApiVariant;
      thinkingEffort?: ModelThinkingEffort; thinkingMode?: ModelThinkingMode };
    modelId?: string;
    projectName: string;
    sessionTitle: string;
    thinkingEffort?: ModelThinkingEffort;
    thinkingMode?: ModelThinkingMode;
  },
): Promise<JourneyFixture> {
  const model = input.model ? await registerModel(page, input.model) : undefined;
  let project: JourneyProject | undefined;
  try {
    const created = await apiJson<JourneyProject & { firstSession: JourneySession; project?: JourneyProject }>(
      page,
      "/api/projects",
      { data: { name: input.projectName }, method: "POST" },
    );
    project = created.project ?? created;
    let session = await apiJson<JourneySession>(page, `/api/sessions/${encodeURIComponent(created.firstSession.id)}`, {
      data: {
        ...(model?.id || input.modelId ? { modelId: model?.id ?? input.modelId } : {}),
        ...((input.thinkingEffort ?? input.model?.thinkingEffort) ? { thinkingEffort: input.thinkingEffort ?? input.model?.thinkingEffort } : {}),
        ...((input.thinkingMode ?? input.model?.thinkingMode) ? { thinkingMode: input.thinkingMode ?? input.model?.thinkingMode } : {}),
        title: input.sessionTitle,
      },
      method: "PATCH",
    });
    if (input.approvalMode) {
      session = await apiJson<JourneySession>(page, `/api/sessions/${encodeURIComponent(session.id)}`, {
        data: { approvalMode: input.approvalMode },
        method: "PATCH",
      });
    }
    return { ...(model ? { model } : {}), project, session };
  } catch (error) {
    if (project) {
      await apiJson(page, `/api/projects/${encodeURIComponent(project.id)}`, {
        data: { confirmationId: project.id },
        method: "DELETE",
      }).catch(() => undefined);
    }
    if (model) {
      await deleteJourneyModel(page, model).catch(() => undefined);
    }
    throw error;
  }
}

/** Navigate to a prepared Project/Session using the same controls a user sees. */
export async function openProjectSession(
  page: Page,
  fixture: Pick<JourneyFixture, "project" | "session">,
): Promise<void> {
  const currentSession = await apiJson<JourneySession>(
    page,
    `/api/sessions/${encodeURIComponent(fixture.session.id)}`,
  );
  await page.goto("/");
  await expect(page.getByText("ScienceDiscovery").first()).toBeVisible();
  await page.locator("#projects-panel-content button.nav-item").filter({ hasText: fixture.project.name }).click();
  await page.locator("#sessions-panel-content button.nav-item").filter({ hasText: currentSession.title }).click();
  await expect(page.getByRole("heading", { exact: true, name: currentSession.title })).toBeVisible();
}

/** Send one natural-language user request and return the persisted Run it creates. */
export async function sendUserMessage(page: Page, sessionId: string, prompt: string): Promise<JourneyRun> {
  const runsPath = `/api/sessions/${encodeURIComponent(sessionId)}/runs`;
  const readRuns = () => retryRead(`GET ${runsPath}`, timeoutMs =>
    apiJson<JourneyRun[]>(page, runsPath, { timeoutMs }));
  const before = new Set((await readRuns()).map((run) => run.id));
  const request = page.waitForRequest((candidate) =>
    candidate.method() === "POST" && /\/api\/sessions\/[^/]+\/messages$/.test(candidate.url()));
  await page.locator("form.composer").getByRole("textbox").fill(prompt);
  await page.getByRole("button", { name: /^(Run analysis|Add to queue|运行分析|加入队列)$/ }).click();
  await request;

  let created: JourneyRun | undefined;
  await expect.poll(async () => {
    created = (await readRuns())
      .find((run) => !before.has(run.id) && run.prompt === prompt);
    return created?.id;
  }, { message: "the submitted user message should create a persisted Run", timeout: 20_000 }).toBeTruthy();
  return created!;
}

/** Wait on persisted Run state so fast completions do not race a transient Stop button. */
export async function waitForRunTerminal(
  page: Page,
  sessionId: string,
  runId: string,
  timeout = 420_000,
): Promise<JourneyRun> {
  let current: JourneyRun | undefined;
  const recovery = new RunPollRecovery();
  await expect.poll(async () => {
    try {
      current = (await apiJson<JourneyRun[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`))
        .find((run) => run.id === runId);
      recovery.succeeded();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Only this read-only poll is retried. Never replay task creation or writes.
      const failures = recovery.failed(error);
      console.warn(`[run-poll] run=${runId} transient failure ${failures}/3: ${message}`);
      return "poll_unavailable";
    }
    return current?.status;
  }, { message: `Run ${runId} should reach a terminal state`, timeout }).toMatch(/^(cancelled|completed|failed|interrupted)$/);
  return current!;
}

/** The entire generation budget expired while the main-Agent Run chain was still active. */
export class RunChainTimeoutError extends Error {
  constructor(rootRunId: string, timeoutMs: number) {
    super(`Run chain rooted at ${rootRunId} did not settle within ${timeoutMs} ms`);
    this.name = "RunChainTimeoutError";
  }
}

/**
 * Follow one foreground Run through deferred shell work and automatic main-Agent wake Runs.
 * Wait until its Session Runs, main-Agent executions and timers have stayed quiet.
 */

/** Approve every pending permission with allow_matching (bench / E2E auto-consent). */
export async function approveAllPendingPermissions(page: Pick<Page, "request">, sessionId: string): Promise<number> {
  const pending = (await apiJson<Array<{ id: string; state: string }>>(
    page,
    `/api/permission-requests?sessionId=${encodeURIComponent(sessionId)}`,
  )).filter((request) => request.state === "pending");
  let approved = 0;
  for (const request of pending) {
    const response = await page.request.fetch(`${apiBaseUrl()}/api/permission-requests/${encodeURIComponent(request.id)}/decision`, {
      data: { decision: "allow_matching" },
      headers: { ...authorizationHeader(), "content-type": "application/json" },
      method: "POST",
    });
    // 409 PERMISSION_ALREADY_RESOLVED is a benign race with another waiter.
    if (response.ok() || response.status() === 409) {
      if (response.ok()) approved += 1;
      continue;
    }
    throw new Error(`permission decision ${request.id}: HTTP ${response.status()}: ${await response.text()}`);
  }
  return approved;
}

export async function waitForRunChainTerminal(
  page: Page,
  sessionId: string,
  rootRunId: string,
  options: { quietMs?: number; timeout?: number } = {},
): Promise<{ run: JourneyRun; runs: JourneyRun[] }> {
  const timeout = options.timeout ?? 420_000;
  const quietMs = options.quietMs ?? 3_000;
  const deadline = Date.now() + timeout;
  const settler = new RunChainSettler<JourneyRun>();
  const recovery = new RunPollRecovery();
  let lastReadError: unknown;
  const prefix = `/api/sessions/${encodeURIComponent(sessionId)}`;
  while (Date.now() < deadline) {
    try {
      const requestTimeout = Math.max(1, Math.min(30_000, deadline - Date.now()));
      const runs = await apiJson<JourneyRun[]>(page, `${prefix}/runs`, { timeoutMs: requestTimeout });
      const activity = await apiJson<{ executions?: Array<{ agentId?: string; id?: string; state?: string }>;
        timers?: Array<{ agentId?: string; id?: string; state?: string }> }>(
        page, `${prefix}/agent-activity`, { timeoutMs: requestTimeout },
      );
      recovery.succeeded();
      lastReadError = undefined;
      await approveAllPendingPermissions(page, sessionId);
      const settled = settler.observe(runs, activity.executions ?? [], rootRunId, Date.now(), quietMs, activity.timers ?? []);
      if (settled) return settled;
    } catch (error) {
      settler.resetQuiet();
      lastReadError = error;
      const failures = recovery.failed(error);
      console.warn(`[run-chain-poll] root=${rootRunId} transient failure ${failures}/3: ${error instanceof Error ? error.message : String(error)}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))));
  }
  if (lastReadError) throw lastReadError;
  throw new RunChainTimeoutError(rootRunId, timeout);
}

/** Stop wake admission first, then cancel and verify all work in this isolated E2E Session. */
export async function cancelActiveSessionRuns(page: Pick<Page, "request">, sessionId: string): Promise<SessionShutdownResult<JourneyRun>> {
  const prefix = `/api/sessions/${encodeURIComponent(sessionId)}`;
  const request = <T>(path: string, method: "GET" | "POST" = "GET", timeoutMs = 5_000) =>
    apiJson<T>(page, path, { method, timeoutMs: Math.min(5_000, timeoutMs) });
  return stopAndVerifySession<JourneyRun>({
    stop: async (timeoutMs) => { await request(`${prefix}/runs/current/cancel`, "POST", timeoutMs); },
    snapshot: async (timeoutMs) => {
      const [runs, activity] = await Promise.all([
        request<JourneyRun[]>(`${prefix}/runs`, "GET", timeoutMs), request<SessionActivity>(`${prefix}/agent-activity`, "GET", timeoutMs),
      ]);
      if (!Array.isArray(runs) || !Array.isArray(activity.agents) || !Array.isArray(activity.executions)
        || !Array.isArray(activity.timers) || !activity.agents.some((agent) => agent.agentId === "main")) {
        throw new Error("Session shutdown snapshot is incomplete");
      }
      return { runs, activity };
    },
    cancelRun: async (id, timeoutMs) => { await request(`${prefix}/runs/${encodeURIComponent(id)}/cancel`, "POST", timeoutMs); },
    cancelExecution: async (id, timeoutMs) => { await request(`${prefix}/agent-activity/executions/${encodeURIComponent(id)}/cancel`, "POST", timeoutMs); },
    cancelTimer: async (id, timeoutMs) => { await request(`${prefix}/agent-activity/timers/${encodeURIComponent(id)}/cancel`, "POST", timeoutMs); },
  });
}

/**
 * Resolve permission cards as they appear until the chosen Run finishes.
 * The returned Run lets each journey decide which terminal states satisfy its
 * own user goal instead of baking one assertion into the helper.
 */
export async function handlePermissionsUntilTerminal(
  page: Page,
  sessionId: string,
  runId: string,
  options: {
    decision?: "allow-matching" | "allow-once" | "deny";
    timeout?: number;
  } = {},
): Promise<{ decisions: number; run: JourneyRun }> {
  const decision = options.decision ?? "allow-matching";
  const labels = {
    "allow-matching": /^(Allow same type|Allow matching|允许同类操作|Allow these hosts for this run|本次运行允许这些主机)$/,
    "allow-once": /^(Allow once|Allow|仅允许一次)$/,
    deny: /^(Deny|拒绝)$/,
  } as const;
  const deadline = Date.now() + (options.timeout ?? 420_000);
  let decisions = 0;

  while (Date.now() < deadline) {
    const run = (await apiJson<JourneyRun[]>(page, `/api/sessions/${encodeURIComponent(sessionId)}/runs`))
      .find((candidate) => candidate.id === runId);
    if (!run) throw new Error(`Run ${runId} disappeared while waiting for permission`);
    if (TERMINAL_RUN_STATUSES.has(run.status)) return { decisions, run };

    const timelineCard = page.locator("article.permission-card.pending").first();
    const outerCard = page.locator("section[aria-label='Permission cards'] article.permission-card").first();
    const pendingCard = await timelineCard.isVisible().catch(() => false) ? timelineCard : outerCard;
    const disclosure = pendingCard.locator("button.permission-card-heading");
    if (await disclosure.isVisible().catch(() => false)
      && await disclosure.getAttribute("aria-expanded") === "false") {
      await disclosure.click();
    }
    const button = pendingCard.getByRole("button", { name: labels[decision] }).first();
    if (await button.isVisible().catch(() => false)) {
      await button.click();
      decisions += 1;
      continue;
    }
    await page.waitForTimeout(250);
  }
  throw new Error(`Run ${runId} did not finish within ${options.timeout ?? 420_000} ms`);
}

/** User-facing locators remain available so journey specs own their assertions. */
export function journeyViews(page: Page): {
  permissionCards: Locator;
  timelines: Locator;
  toolProcesses: Locator;
} {
  const timelines = page.getByRole("region", { name: "Agent activity" });
  return {
    permissionCards: page.locator("article.permission-card"),
    timelines,
    toolProcesses: timelines.locator("details.timeline-disclosure.tool"),
  };
}

/**
 * Expand the timeline's own grouping containers.
 *
 * A live run folds adjacent exploration steps into a collapsed
 * `<details class="timeline-exploration">`, so a nested tool card — and its
 * summary — does not exist visibly until that ancestor is open. Whether the
 * wrapper appears at all depends on the model's tool sequence, which a journey
 * does not pin; opening it first keeps reading the timeline independent of it.
 *
 * The region name is localized, so match both UI languages the journeys use.
 * The 30s cap on a card summary click is headroom for a loaded runner on a
 * local DOM toggle, not a measured latency.
 */
async function expandTimelineGroups(page: Page): Promise<void> {
  await page.getByRole("region", { name: /^(Agent activity|Agent 活动)$/ })
    .locator("details.timeline-exploration:not([open])")
    .evaluateAll((groups) => groups.forEach((group) => group.setAttribute("open", "")));
}

/** Read the currently rendered timeline and expandable tool process cards. */
export async function readRunActivity(page: Page, options: { expandTools?: boolean } = {}): Promise<{
  text: string[];
  tools: ToolProcess[];
}> {
  const views = journeyViews(page);
  await expect(views.timelines.first()).toBeVisible();
  if (options.expandTools) await expandTimelineGroups(page);
  const tools: ToolProcess[] = [];
  for (let index = 0; index < await views.toolProcesses.count(); index += 1) {
    const card = views.toolProcesses.nth(index);
    if (options.expandTools && await card.getAttribute("open") === null) await card.locator(":scope > summary").click({ timeout: 30_000 });
    tools.push({
      details: (await card.locator(".timeline-content").textContent())?.trim() ?? "",
      status: (await card.locator(".timeline-status").textContent())?.trim() ?? "",
      // Only the card's own summary: an expanded card can hold nested disclosures.
      summary: (await card.locator(":scope > summary").textContent())?.trim() ?? "",
    });
  }
  return { text: await views.timelines.allInnerTexts(), tools };
}

/** Locate a tool process by a marker in its rendered input/output, then expand it. */
export async function expandToolStep(page: Page, options: { contains: string | RegExp }): Promise<Locator> {
  await expandTimelineGroups(page);
  const cards = page.getByRole("region", { name: /^(Agent activity|Agent 活动)$/ })
    .locator("details.timeline-disclosure.tool")
    .filter({ hasText: options.contains });
  await expect(cards.first(), `a tool step should contain ${String(options.contains)}`).toBeVisible({ timeout: 60_000 });
  const card = cards.first();
  if (await card.getAttribute("open") === null) await card.locator(":scope > summary").click({ timeout: 30_000 });
  await expect(card.locator(".timeline-content")).toBeVisible();
  return card;
}

/**
 * Open the user-visible scientific environment page of the built-in Runner.
 *
 * Scientific environments belong to a machine, so settings reach them through
 * the Runner tree — pick the Runner, then its environment tab — instead of a
 * standalone group.
 */
export async function openEnvironmentPage(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: /^(System configuration|系统设置)/ }).click();
  const dialog = page.getByRole("dialog", { name: /^(System configuration|系统设置)$/ });
  // Narrow widths collapse the settings tree behind a directory button.
  const directory = dialog.getByRole("button", { name: /^(Settings directory|设置目录)/ });
  if (await directory.isVisible().catch(() => false)) await directory.click();
  await dialog.getByRole("navigation", { name: /^(Setting groups|设置分组)$/ })
    .getByRole("button", { name: /^(Local Runner|本地 Runner)$/ })
    .click();
  await dialog.getByRole("tab", { name: /^(Scientific environments|科学环境)$/ }).click();
  const manager = dialog.locator(".environment-manager");
  await expect(manager).toBeVisible();
  return manager;
}

/** Open one of the Runner environment page's disclosures, which start closed. */
export async function openEnvironmentDisclosure(manager: Locator, content: string): Promise<Locator> {
  const disclosure = manager.locator("details").filter({ has: manager.page().locator(content) });
  await expect(disclosure).toHaveCount(1);
  if (await disclosure.getAttribute("open") === null) await disclosure.locator(":scope > summary").click();
  return disclosure;
}

/** Reveal the workspace rail and open its files folder, both of which can start closed. */
async function openWorkspaceFiles(page: Page): Promise<void> {
  const showWorkspace = page.getByRole("button", { name: /^(Show workspace|显示工作区)$/ });
  if (await showWorkspace.isVisible().catch(() => false)) await showWorkspace.click();
  const files = page.locator('aside.workspace-panel [data-folder="files"]');
  if (await files.getAttribute("open") === null) await files.locator(":scope > summary").click();
}

/** Expand and return the Project-level artifact catalog in the workspace rail. */
export async function openArtifactPanel(page: Page): Promise<Locator> {
  await openWorkspaceFiles(page);
  const catalog = page.locator("aside.workspace-panel details.artifact-catalog-section");
  await expect(catalog).toBeVisible();
  if (await catalog.getAttribute("open") === null) await catalog.locator(":scope > summary").click();
  return catalog;
}

/**
 * Assert the workspace rail carries no artifact catalog at all.
 *
 * The catalog section is rendered only once the Session has at least one
 * declared Artifact, so "nothing delivered yet" is the section being absent
 * rather than a section reading zero. `openArtifactPanel` waits for it to be
 * visible and so cannot express this state.
 */
export async function expectNoArtifactCatalog(page: Page): Promise<void> {
  await openWorkspaceFiles(page);
  await expect(page.locator("aside.workspace-panel details.artifact-catalog-section")).toHaveCount(0);
}

/**
 * Expose the three user-visible workspace views without treating physical
 * files as declared Artifacts: catalog rows/count, @ suggestions, and the
 * opt-in workspace-file tree.
 */
export async function artifactTree(page: Page): Promise<{
  artifactCount: Locator;
  artifacts: Locator;
  catalog: Locator;
  mentionCandidates: (query?: string) => Promise<Locator>;
  openPhysicalFiles: () => Promise<Locator>;
  physicalFiles: Locator;
  sessionGroups: Locator;
}> {
  const catalog = await openArtifactPanel(page);
  const folders = catalog.locator("details.artifact-session-group, details.artifact-tree-directory");
  for (let index = 0; index < await folders.count(); index += 1) {
    const folder = folders.nth(index);
    if (await folder.getAttribute("open") === null) await folder.locator(":scope > summary").click();
  }
  const workspace = page.locator("aside.workspace-panel");
  const artifacts = catalog.locator("button.artifact-tree-file");
  const physicalFiles = workspace.locator("details.physical-files button.workspace-file-tree-leaf");
  return {
    artifactCount: catalog.locator("summary .fold-meta"),
    artifacts,
    catalog,
    mentionCandidates: async (query = "") => {
      const composer = page.locator("form.composer").getByRole("textbox");
      await composer.fill(`@${query}`);
      const menu = page.getByRole("listbox", { name: "@ context suggestions" });
      await expect(menu).toBeVisible();
      return menu.getByRole("option");
    },
    openPhysicalFiles: async () => {
      const tree = workspace.locator("details.physical-files");
      if (await tree.getAttribute("open") === null) await tree.locator(":scope > summary").click();
      const directories = tree.locator("details.artifact-tree-directory");
      for (let index = 0; index < await directories.count(); index += 1) {
        const directory = directories.nth(index);
        if (await directory.getAttribute("open") === null) await directory.locator(":scope > summary").click();
      }
      await expect(tree).toBeVisible();
      return tree;
    },
    physicalFiles,
    sessionGroups: catalog.locator("details.artifact-session-group"),
  };
}

/** Read the selectable environment ID and its audit revision after UI creation. */
export async function currentEnvironmentRevision(
  page: Page,
  name: string,
): Promise<{ environment: JourneyEnvironment; revision: JourneyEnvironmentRevision }> {
  const environments = await apiJson<JourneyEnvironment[]>(page, "/api/environments");
  const environment = environments.find((candidate) => candidate.name === name);
  if (!environment) throw new Error(`Environment ${name} was not found after UI creation`);
  const revisions = await apiJson<JourneyEnvironmentRevision[]>(page, "/api/environment-revisions");
  const revision = revisions.find((candidate) => candidate.id === environment.currentRevisionId);
  if (!revision) throw new Error(`Current revision ${environment.currentRevisionId} was not returned by the API`);
  return { environment, revision };
}

/** The executions a Session recorded, with the environment revision each one ran on. */
export function sessionExecutionRuns(page: Page, sessionId: string): Promise<Array<{
  environmentRevisionId: string | null;
  exitCode: number | null;
  status: string;
  tool: string;
}>> {
  return apiJson(page, `/api/sessions/${encodeURIComponent(sessionId)}/execution-runs`);
}

/** Query the setup state without triggering installation or other environment changes. */
export function environmentSetup(page: Page, timeoutMs = 10_000): Promise<{ message: string; state: string }> {
  return apiJson(page, "/api/environment-setup", { timeoutMs });
}

/** Records a first-run journey cannot tolerate, counted before anything is deleted. */
export interface FirstRunLeftovers {
  models: number;
  projects: number;
  providers: number;
}

/**
 * Set to `1` only by `.ci/run-e2e.sh`, for the throwaway stack it starts itself
 * on a run-scoped data directory. Nothing else grants it.
 */
export const STACK_RESET_VARIABLE = "E2E_ALLOW_STACK_RESET";

/** The port the guideline reserves for the human's own long-running instance. */
const TRIAL_INSTANCE_PORT = "4310";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Whether this run is allowed to delete records it did not create, and why not
 * when it is not.
 *
 * Deleting every Project and Provider is the right thing to do to a stack the
 * run owns and the wrong thing to do to anything else, and the suite cannot
 * tell the two apart by looking at them — a colleague's instance answers the
 * same API. So permission is granted, never inferred: the E2E layer sets
 * `E2E_ALLOW_STACK_RESET=1` for the stack it just started, and a suite that was
 * merely pointed at an address clears nothing. The loopback and trial-port
 * checks then catch an opt-in that was exported into the wrong shell.
 */
export function stackResetRefusal(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const base = apiBaseUrl(env);
  const target = new URL(base);
  if (env[STACK_RESET_VARIABLE] !== "1") {
    return `${STACK_RESET_VARIABLE} is not set, so this run may not delete records on ${base}`;
  }
  if (!LOOPBACK_HOSTS.has(target.hostname)) {
    return `${base} is not a loopback address, so this run may not delete records on it`;
  }
  if (target.port === TRIAL_INSTANCE_PORT) {
    return `${base} is the local trial instance, whose data belongs to its user`;
  }
  return undefined;
}

async function firstRunLeftovers(page: Pick<Page, "request">): Promise<FirstRunLeftovers> {
  const [projects, providers, models] = await Promise.all([
    apiJson<Array<{ id: string }>>(page, "/api/projects"),
    // The registry answers with the catalogue of presets alongside what is
    // actually configured; only the configured ones exist to delete.
    apiJson<{ providers: Array<{ id: string }> }>(page, "/api/providers").then((body) => body.providers),
    apiJson<Array<{ id: string }>>(page, "/api/models"),
  ]);
  return { models: models.length, projects: projects.length, providers: providers.length };
}

/**
 * Bring this stack to the first-run state a journey reads, or stop the journey
 * saying why it could not.
 *
 * A journey that asserts "create a project" / "no providers yet" cannot reach
 * that state on a stack that still holds records, and one predecessor that died
 * mid-run leaves enough behind to fail every later run for an unrelated reason.
 * Each journey already cleans up its own records in `finally`; this is the other
 * half — what a crashed predecessor could not clean up.
 *
 * It deletes nothing unless this run owns the stack (see `stackResetRefusal`).
 * On someone's own instance the journey is reported as BLOCKED instead, which
 * is the honest outcome: the state cannot be reached, and their data is not the
 * suite's to remove.
 */
export async function requireFirstRunState(
  page: Pick<Page, "request">,
  testInfo: TestInfo,
): Promise<FirstRunLeftovers> {
  const found = await firstRunLeftovers(page);
  const total = found.projects + found.providers + found.models;
  if (!total) return found;

  const refusal = stackResetRefusal();
  expect(refusal, `BLOCKED: this journey reads the first-run empty state, but the stack holds `
    + `${found.projects} project(s), ${found.providers} provider(s) and ${found.models} model profile(s) from an `
    + `earlier run. ${refusal}. Run the E2E layer (\`pnpm ci:e2e\`), which starts a throwaway stack and grants the `
    + `reset, or point E2E_BASE_URL at a stack you can afford to empty — the suite will not clear one it was only `
    + "pointed at.").toBeUndefined();

  // Sessions reference models, so Projects go first; a runtime default pointing
  // at a model would otherwise block that model's Provider from being deleted.
  const projects = await apiJson<Array<{ id: string }>>(page, "/api/projects");
  for (const project of projects) {
    await apiJson(page, `/api/projects/${encodeURIComponent(project.id)}`, {
      data: { confirmationId: project.id },
      method: "DELETE",
    });
  }
  const settings = await apiJson<{ overrides?: Record<string, unknown> }>(page, "/api/settings").catch(() => undefined);
  const overrides = { ...(settings?.overrides ?? {}) };
  const referenced = ["modelId", "reviewModelId"].filter((key) => overrides[key] !== undefined);
  if (referenced.length) {
    for (const key of referenced) delete overrides[key];
    await apiJson(page, "/api/settings", { data: overrides, method: "PUT" });
  }
  const { providers } = await apiJson<{ providers: Array<{ id: string }> }>(page, "/api/providers");
  for (const provider of providers) {
    await apiJson(page, `/api/providers/${encodeURIComponent(provider.id)}`, { method: "DELETE" });
  }
  // A Provider takes its own models with it; anything still listed was added
  // without one.
  const models = await apiJson<Array<{ id: string }>>(page, "/api/models");
  for (const model of models) {
    await apiJson(page, `/api/models/${encodeURIComponent(model.id)}`, { method: "DELETE" });
  }
  return found;
}

/** Best-effort cleanup for data created in an isolated E2E run. */
export async function cleanupJourney(page: Page, fixture: JourneyFixture): Promise<void> {
  // Failure teardown may already have closed the page's request context.
  const api = await request.newContext();
  try {
    const client = { request: api };
    // A blocked/repairing run still owns project resources. Stop and verify the
    // session first so project deletion cannot race the run scheduler and yield
    // a transient 409 during teardown.
    await cancelActiveSessionRuns(client, fixture.session.id).catch((error) => {
      console.warn(`[journey-cleanup] session shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    const path = `/api/projects/${encodeURIComponent(fixture.project.id)}`;
    await deleteOwnedProject({
      remove: () => apiJson(client, path, { data: { confirmationId: fixture.project.id }, method: "DELETE" }),
      exists: async () => {
        // The API exposes a Project list, not GET /api/projects/:id. A 404
        // from an unsupported route would not confirm that deletion succeeded.
        const projects = await apiJson<JourneyProject[]>(client, "/api/projects", { timeoutMs: 5_000 });
        if (!Array.isArray(projects) || projects.some(project => !project || typeof project.id !== "string")) {
          throw new Error("Cleanup could not read an authoritative Project list");
        }
        return projects.some(project => project.id === fixture.project.id);
      },
    });
    if (fixture.model) await deleteJourneyModel(client, fixture.model).catch(() => undefined);
  } finally { await api.dispose(); }
}

/**
 * Presses one of the desktop sidebar's row controls after pointing at its row.
 *
 * The column keeps a row's `+` and `⋯` out of sight until the pointer is on the
 * row or the row holds focus (`opacity: 0` with `pointer-events: none`).
 * Playwright settles where a click lands before it moves the mouse, so a bare
 * `.click()` on one of those controls is answered by the row underneath it and
 * the press never reaches the menu it opens. Pointing at the row is part of the
 * gesture here rather than a workaround: it is what a reader does before
 * pressing either control, and the row that reveals a control is the one that
 * holds it.
 *
 * The caller names the row, because more than one row can carry the same
 * control name — an isolated stack seeds its own demo Project and Session
 * beside the one a journey created.
 *
 * Only the desktop column has this reveal. The web app's `More actions for …`
 * controls are always-visible menu triggers, so journeys driving the web stack
 * keep clicking them directly.
 */
export async function revealSidebarControl(row: Locator, control: Locator): Promise<void> {
  await row.hover();
  await control.click();
}
