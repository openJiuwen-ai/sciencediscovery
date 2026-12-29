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
 * Shared test harness for the M10 Windows installed-client + HyperBot cases.
 *
 * Everything here is test-side only: a scripted loopback model (text, checkpoint
 * fences, OpenAI tool calls, draft JSON and fault modes), isolated dataDir seed
 * helpers, UI helpers, a free port-epoch probe and Windows process helpers.
 * No product source is touched.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";

import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";

import { seedEvolveScenario } from "../../apps/desktop/e2e/evolve-history.fixture.ts";
import type { Product } from "../../apps/desktop/e2e/system-fixture.ts";
import { MAX_PORT_EPOCH, portsForEpoch } from "../src/ports.ts";
import {
  createPackagedTestDirectory,
  ensureModelSelectedInWindow,
  launchPackagedClient,
  openNewSessionThroughUi,
  resolvePackagedExecutable,
  skipBlocked,
  type PackagedClientHandle,
} from "./support.ts";

export { createPackagedTestDirectory, ensureModelSelectedInWindow, launchPackagedClient, openNewSessionThroughUi, resolvePackagedExecutable, skipBlocked };
export type { PackagedClientHandle };

export const tags = [
  "@category:e2e",
  "@tier:m10-evolve",
  "@os:windows",
  "@arch:amd64",
  "@model:mock",
  "@sandbox:none",
];

/** A schema-shaped empty scorecard for seeded terminal runs. The retry path
 *  reads `scorecard.criteria` to judge isolation, so a hash-only object would
 *  make the stored goal invalid. */
export const seededScorecard = {
  aggregate: "weighted_sum" as const,
  confirmedAt: "2026-12-27T00:00:00.000Z",
  confirmedBy: "m10-seed",
  constraints: [],
  criteria: [],
  derivedFrom: { draftRunId: "m10-draft", statement: "M10 seeded" },
  hash: "sha256:card",
  schemaVersion: 1 as const,
  solvedThreshold: 1,
};

export function requireInstalled(info: TestInfo): void {
  if (process.platform !== "win32") {
    skipBlocked(info, `requires Windows installed client (current: ${process.platform})`);
  }
  if (!resolvePackagedExecutable()) {
    skipBlocked(info, "packaged Electron executable not found; set SD_E2E_ELECTRON_EXE");
  }
}

export function requireSeedModules(info: TestInfo): void {
  const missing = ["services/api/dist/evolution/store.js", "services/api/dist/evolution/candidates.js", "services/api/dist/store.js"]
    .filter((path) => !existsSync(resolve(path)));
  if (missing.length) {
    skipBlocked(info, `isolated dataDir seed needs built modules: ${missing.join(", ")}`);
  }
}

export function requireWindowsProcessTools(info: TestInfo): void {
  if (process.platform !== "win32") {
    skipBlocked(info, `requires Windows process tooling (current: ${process.platform})`);
  }
}

export function annotateNote(info: TestInfo, description: string): void {
  info.annotations.push({ type: "NOTE", description });
}

export function annotateCase(info: TestInfo, id: string): void {
  info.annotations.push({ type: "case", description: id });
}

export interface StubMessage {
  content?: unknown;
  role?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    function?: { arguments?: string; name?: string };
    id?: string;
  }>;
}

export interface StubRequest {
  body: Record<string, any>;
  method: string;
  path: string;
}

export interface StubToolCall {
  arguments: Record<string, any>;
  id: string;
  name: string;
}

export type StubReply =
  | string
  | {
    abort?: boolean;
    /** Simulate an upstream status: 401/429/500 etc. */
    httpStatus?: number;
    /** Return HTTP 200 with a non-JSON text body. */
    nonJson?: boolean;
    /** Write SSE headers and partial content, then destroy the socket. */
    sseAbort?: boolean;
    content?: string;
    delayMs?: number;
    toolCall?: { arguments: Record<string, unknown> | string; id?: string; name: string };
    /** Provider-reported token usage for this reply; defaults to a small
     *  deterministic 18-token answer. Budget cases set it high enough to trip
     *  the run's token gate from a real sidecar cost event. */
    usage?: { completion_tokens?: number; prompt_tokens?: number; total_tokens?: number };
  };

export type StubResponder = (
  messages: StubMessage[],
  request: StubRequest,
  callIndex: number,
) => StubReply | Promise<StubReply>;

export interface ScriptedStub {
  apiToken: string;
  baseUrl: string;
  calls: () => number;
  model: string;
  requests: StubRequest[];
  setResponder: (responder: StubResponder) => void;
  stop: () => Promise<void>;
  toolCalls: (name?: string) => StubToolCall[];
}

/** Local OpenAI-compatible loopback provider. It supports streaming and plain
 *  completions, OpenAI `tool_calls`, draft JSON calls, and fault injection
 *  (HTTP status, non-JSON, connection abort and mid-stream abort). It never
 *  reaches the network and never logs its token. */
export async function startScriptedStub(
  reply: StubResponder,
  options: { apiToken?: string; model?: string } = {},
): Promise<ScriptedStub> {
  const model = options.model ?? "m10-stub-model";
  const apiToken = options.apiToken ?? "m10-stub-token";
  let responder = reply;
  let calls = 0;
  const requests: StubRequest[] = [];
  const toolCalls: StubToolCall[] = [];

  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && path.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: model, object: "model" }], object: "list" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, any> = {};
    try { body = raw ? JSON.parse(raw) as Record<string, any> : {}; } catch { body = {}; }
    const messages = Array.isArray(body.messages) ? body.messages as StubMessage[] : [];
    // Product background notifications wake the agent after an evolve run
    // settles. They are unrelated to the scripted design/search call counts
    // these cases assert, and the stub answers them without starting a run.
    const wakeNotice = lastUserText(messages).includes("[Execution notifications]");
    if (!wakeNotice) calls += 1;
    const callIndex = requests.length + 1;
    const record: StubRequest = { body, method: request.method ?? "POST", path };
    requests.push(record);
    let result: StubReply;
    try {
      result = await responder(messages, record, callIndex);
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
      return;
    }
    const normalized: {
      abort?: boolean;
      content?: string;
      delayMs?: number;
      httpStatus?: number;
      nonJson?: boolean;
      sseAbort?: boolean;
      toolCall?: { arguments: Record<string, unknown> | string; id?: string; name: string };
      usage?: { completion_tokens?: number; prompt_tokens?: number; total_tokens?: number };
    } = typeof result === "string" ? { content: result } : result;
    const usage = {
      completion_tokens: normalized.usage?.completion_tokens ?? 8,
      prompt_tokens: normalized.usage?.prompt_tokens ?? 10,
      total_tokens: normalized.usage?.total_tokens ?? 18,
    };
    if (normalized.abort) {
      request.socket.destroy();
      return;
    }
    if (normalized.delayMs && normalized.delayMs > 0) {
      await new Promise((done) => setTimeout(done, normalized.delayMs));
    }
    if (normalized.httpStatus !== undefined) {
      response.writeHead(normalized.httpStatus, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ message: { content: `stub status ${normalized.httpStatus}`, role: "assistant" }, finish_reason: "stop" }],
        error: { message: `stub status ${normalized.httpStatus}` },
        model: body.model || model,
      }));
      return;
    }
    if (normalized.nonJson) {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("not a json draft");
      return;
    }
    const activeModel = body.model || model;
    const stream = body.stream === true;
    if (stream) {
      response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
      if (normalized.sseAbort) {
        if (normalized.content) {
          response.write(`data: ${JSON.stringify({
            choices: [{ delta: { content: normalized.content, role: "assistant" }, finish_reason: null, index: 0 }],
            created: 1, id: `m10-${callIndex}`, model: activeModel, object: "chat.completion.chunk",
          })}\n\n`);
        }
        await new Promise((done) => setTimeout(done, 100));
        request.socket.destroy();
        return;
      }
      if (normalized.toolCall) {
        const id = normalized.toolCall.id ?? `m10-call-${callIndex}-${randomUUID().slice(0, 8)}`;
        const args = typeof normalized.toolCall.arguments === "string"
          ? normalized.toolCall.arguments
          : JSON.stringify(normalized.toolCall.arguments);
        toolCalls.push({
          arguments: (() => { try { return JSON.parse(args) as Record<string, any>; } catch { return {}; } })(),
          id,
          name: normalized.toolCall.name,
        });
        const call = {
          function: { arguments: args, name: normalized.toolCall.name },
          id,
          index: 0,
          type: "function",
        };
        response.write(`data: ${JSON.stringify({
          choices: [{ delta: { role: "assistant", tool_calls: [call] }, finish_reason: null, index: 0 }],
          created: 1, id: `m10-${callIndex}`, model: activeModel, object: "chat.completion.chunk",
        })}\n\n`);
        response.write(`data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }],
          created: 1, id: `m10-${callIndex}`, model: activeModel, object: "chat.completion.chunk",
          usage,
        })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      response.write(`data: ${JSON.stringify({
        choices: [{ delta: { content: normalized.content ?? "", role: "assistant" }, finish_reason: null, index: 0 }],
        created: 1, id: `m10-${callIndex}`, model: activeModel, object: "chat.completion.chunk",
      })}\n\n`);
      response.write(`data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
        created: 1, id: `m10-${callIndex}`, model: activeModel, object: "chat.completion.chunk",
        usage,
      })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    if (normalized.toolCall) {
      const id = normalized.toolCall.id ?? `m10-call-${callIndex}-${randomUUID().slice(0, 8)}`;
      const args = typeof normalized.toolCall.arguments === "string"
        ? normalized.toolCall.arguments
        : JSON.stringify(normalized.toolCall.arguments);
      toolCalls.push({
        arguments: (() => { try { return JSON.parse(args) as Record<string, any>; } catch { return {}; } })(),
        id,
        name: normalized.toolCall.name,
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            content: null,
            role: "assistant",
            tool_calls: [{ function: { arguments: args, name: normalized.toolCall.name }, id, type: "function" }],
          },
        }],
        created: 1,
        id: `m10-${callIndex}`,
        model: activeModel,
        object: "chat.completion",
        usage,
      }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: normalized.content ?? "", role: "assistant" } }],
      created: 1,
      id: `m10-${callIndex}`,
      model: activeModel,
      object: "chat.completion",
      usage,
    }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as AddressInfo).port;
  return {
    apiToken,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls: () => calls,
    model,
    requests,
    setResponder: (next) => { responder = next; },
    stop: () => new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    }),
    toolCalls: (name) => name === undefined ? toolCalls : toolCalls.filter((call) => call.name === name),
  };
}

/** The text of all messages in one request. */
export function messagesText(messages: readonly StubMessage[]): string {
  return messages.map((message) => {
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    return `${message.role ?? ""}:${content}`;
  }).join("\n");
}

export function lastUserText(messages: readonly StubMessage[]): string {
  const last = [...messages].reverse().find((message) => message.role === "user");
  if (!last) return "";
  return typeof last.content === "string" ? last.content : JSON.stringify(last.content ?? "");
}

/** True when the request is the desktop drafting a starting JSON (the API's
 *  direction-draft call uses a fixed system prompt and no tools). */
export function isDraftRequest(messages: readonly StubMessage[]): boolean {
  const first = messages.find((message) => message.role === "system");
  const content = typeof first?.content === "string" ? first.content : "";
  return content.includes("Draft a compact starting JSON");
}

/** Build a minimal valid custom_script evaluator that compares a candidate's
 *  value against the baseline. When `markerPath` is set it appends one line
 *  per scored shard and sleeps `sleepSeconds` for candidates that differ from
 *  the 0.4 baseline, so a live run stays active long enough to be stopped or
 *  interrupted without slowing the discrimination probe. */
export function liveEvaluatorSource(options: { markerPath?: string; sleepSeconds?: number } = {}): string {
  const marker = options.markerPath ? JSON.stringify(options.markerPath) : "None";
  const sleepSeconds = options.sleepSeconds ?? 0;
  return `import os, json, time, traceback
import evaluator_support
shards = [int(part) for part in os.environ['SCIENCE_AGENT_SHARDS'].split(',') if part != '']
scores, failures = [], []
marker = ${marker}
try:
    import candidate
except Exception:
    result = {'valid': False, 'metrics': {'score': 0}, 'error': traceback.format_exc()}
else:
    for shard in shards:
        try:
            value = float(evaluator_support.call_with_deadline(candidate.solve, int(shard), timeout=2.0))
            scores.append(value)
            if marker and abs(value - 0.4) > 1e-9:
                with open(marker, 'a', encoding='utf-8') as handle:
                    handle.write('shard %s value %s\\n' % (shard, value))
            if abs(value - 0.4) > 1e-9 and ${sleepSeconds} > 0:
                time.sleep(${sleepSeconds})
        except evaluator_support.DeadlineExceeded as error:
            failures.append('case %s: %s' % (shard, error))
        except Exception:
            failures.append('case %s: %s' % (shard, traceback.format_exc()))
    result = {'valid': True,
              'metrics': {'score': sum(scores) / len(scores) if scores else 0.0},
              'error': '; '.join(failures)}
with open(os.environ['SCIENCE_AGENT_RESULT'], 'w') as output:
    json.dump(result, output)
`;
}

export const LIVE_BASELINE_SOURCE = "def solve(case):\n    return 0.4\n";
export const LIVE_MUTATION_SOURCE = "def solve(case):\n    return 0.8\n";

/** A small, deterministic, harmless custom_script proposal for loopback live
 *  runs. The evaluator only computes a number (and optionally writes a marker
 *  under the isolated work root); no network, no user files. */
export function liveProposal(options: {
  markerPath?: string;
  sleepSeconds?: number;
  expansions?: number;
  statement?: string;
  algorithm?: "puct" | "openevolve";
  allowUnisolated?: boolean;
  checkpointMode?: "auto" | "confirm";
} = {}): Record<string, unknown> {
  return {
    algorithm: options.algorithm ?? "puct",
    ...(options.checkpointMode ? { checkpointMode: options.checkpointMode } : {}),
    ...(options.allowUnisolated === false ? {} : { allowUnisolated: true }),
    mode: "custom_script",
    statement: options.statement ?? "M10 安装版确定性演进",
    howScored: "确定性脚本对每个候选打 0-1 分",
    startingPointText: LIVE_BASELINE_SOURCE,
    evaluatorSource: liveEvaluatorSource({ markerPath: options.markerPath, sleepSeconds: options.sleepSeconds }),
    split: { gateShards: 8, rolloutShards: 4, testShards: 0, seed: 7, shardRows: 1, trainRows: null },
    expansions: options.expansions ?? 8,
    workers: 1,
  };
}

/** Scripted agent reply for a loopback model that should call
 *  `create_evolve_run` once and then end its turn. It also answers the tool
 *  discovery handshake when HyperBot hides the tool behind `tool_search`.
 *  Requests without tools (sidecar mutation calls) get the mutation program. */
export function liveAgentReply(
  body: Record<string, any>,
  options: {
    finalText?: string;
    mutationDelayMs?: number;
    mutationSource?: string;
    proposal: Record<string, unknown>;
  },
): StubReply | undefined {
  const messages = Array.isArray(body.messages) ? body.messages as StubMessage[] : [];
  if (isDraftRequest(messages)) return undefined;
  const last = lastUserText(messages);
  if (last.includes("[Execution notifications]")) return "收到。";
  const tools = Array.isArray(body.tools) ? body.tools as Array<{ function?: { name?: string } }> : [];
  if (tools.length === 0) {
    return { content: options.mutationSource ?? LIVE_MUTATION_SOURCE, delayMs: options.mutationDelayMs ?? 0 };
  }
  const offered = new Set(tools.map((tool) => tool.function?.name).filter(Boolean));
  const createCall = messages.some((message) => message.role === "assistant"
    && (message.tool_calls ?? []).some((call) => call.function?.name === "create_evolve_run"));
  if (createCall) {
    const createId = [...messages].reverse()
      .flatMap((message) => message.tool_calls ?? [])
      .find((call) => call.function?.name === "create_evolve_run")?.id;
    const result = messages.find((message) => message.role === "tool" && message.tool_call_id === createId);
    if (result) return options.finalText ?? "搜索已创建并开始运行。";
  }
  const designTurn = last.includes("/evolve-design") || messages.some((message) => message.role === "user"
    && typeof message.content === "string" && message.content.includes("/evolve-design"));
  if (!designTurn) return "收到。";
  if (!offered.has("create_evolve_run")) {
    if (!offered.has("tool_search")) return "工具 create_evolve_run 不可用。";
    const discoveryDone = messages.some((message) => message.tool_calls?.some((call) => call.id?.startsWith("fixture-discovery-")));
    if (!discoveryDone) {
      return { toolCall: { arguments: { query: "select:create_evolve_run" }, id: "fixture-discovery-m10", name: "tool_search" } };
    }
    return "工具 create_evolve_run 在发现后仍不可用。";
  }
  return { toolCall: { arguments: options.proposal, name: "create_evolve_run" } };
}

/** A responder suitable for most live sub-steps: draft calls get a fixed JSON
 *  baseline (if a draft is ever requested), main agent turns call
 *  create_evolve_run once, and sidecar mutation calls return the mutation
 *  program, optionally delayed. */
export function liveAgentResponder(options: {
  draft?: string;
  finalText?: string;
  mutationDelayMs?: number;
  mutationSource?: string;
  proposal: Record<string, unknown>;
}): StubResponder {
  return (messages, request) => {
    if (isDraftRequest(messages)) return options.draft ?? '{"baseline":{"x":1},"editable":["x"]}';
    return liveAgentReply(request.body, options) ?? "收到。";
  };
}

/** Wait until a run's event log reports its first expanded candidate. */
export async function waitForRunExpanded(
  client: PackagedClientHandle,
  runId: string,
  timeoutMs = 180_000,
): Promise<void> {
  await waitForEvents(client, runId, (events) => events.some((record) =>
    record.event?.type === "expanded" && typeof record.event?.codeHash === "string"), timeoutMs);
}

/** Wait until the latest chat turn of a Session reaches a terminal status. */
export async function waitForSessionTurnTerminal(
  client: PackagedClientHandle,
  sessionId: string,
  timeoutMs = 120_000,
): Promise<void> {
  await expect.poll(async () => {
    const runs = await listSessionRuns(client, sessionId);
    const latest = runs.at(-1);
    return Boolean(latest && ["completed", "failed", "cancelled", "interrupted"].includes(String(latest.status)));
  }, { timeout: timeoutMs, message: "the latest Session turn settles" }).toBe(true);
}

/** Wait until no Electron process for this isolated userDataDir remains. */
export async function waitForElectronUserDataProcessesGone(userDataDir: string, timeoutMs = 30_000): Promise<void> {
  if (process.platform !== "win32") return;
  const escaped = userDataDir.replace(/'/gu, "''");
  await waitUntil(() => queryWindowsProcesses(
    `$_.Name -eq 'ScienceDiscovery.exe' -and $_.CommandLine -and $_.CommandLine -like '*${escaped}*'`,
  ).length === 0, timeoutMs, 500);
}

/** Wait until `check` returns a truthy value. Returns the last truthy value
 *  or `undefined` on timeout; never throws. */
export async function waitUntil<T>(
  check: () => T | Promise<T>,
  timeoutMs: number,
  intervalMs = 400,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch {
      /* keep polling through transient windows */
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  return undefined;
}

export function checkpointAnswer(fields: Record<string, string | number>, body: string): string {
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

/** Expected +delta suffix for the overview best score: the last gain of the
 *  best-so-far staircase, as a percentage of the score it beat. */
export function expectedGainDelta(baseline: number, scores: Array<number | null | undefined>): string {
  let best = baseline;
  let previous = -Infinity;
  for (const score of scores) {
    if (typeof score !== "number" || !Number.isFinite(score) || score <= best) continue;
    previous = best;
    best = score;
  }
  if (!Number.isFinite(previous) || previous === 0) return "";
  const gain = ((best - previous) / Math.abs(previous)) * 100;
  if (Math.abs(gain) < 0.0005) return "";
  return `${gain > 0 ? "+" : ""}${gain.toFixed(3)}%`;
}

export function hashSource(source: string): string {
  return `sha256:${createHash("sha256").update(source).digest("hex")}`;
}

export interface RawApiResult {
  body: any;
  status: number;
  text: string;
}

export async function api(
  client: PackagedClientHandle,
  path: string,
  init: { body?: unknown; method?: string } = {},
): Promise<RawApiResult> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const response = await fetch(client.apiOrigin + path, {
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    headers: {
      authorization: `Bearer ${client.apiToken}`,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    method,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  return { body: parsed, status: response.status, text };
}

export async function apiOk(client: PackagedClientHandle, path: string, init: { body?: unknown; method?: string } = {}) {
  const result = await api(client, path, init);
  expect(result.status, `${init.method ?? (init.body === undefined ? "GET" : "POST")} ${path}: ${result.text}`).toBeLessThan(300);
  return result.body;
}

/** Direct request that can omit or vary the bearer token. Used for auth and
 *  boundary contract assertions without leaking the token into output. */
export async function rawApi(
  client: PackagedClientHandle,
  path: string,
  init: {
    body?: unknown;
    headers?: Record<string, string>;
    method?: string;
    token?: string | null;
  } = {},
): Promise<RawApiResult> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.token !== null) headers.authorization = `Bearer ${init.token ?? client.apiToken}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(client.apiOrigin + path, {
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    headers,
    method,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  return { body: parsed, status: response.status, text };
}

export async function waitForUrlAndLocale(client: PackagedClientHandle): Promise<Page> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 120_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  return win;
}

/** Register the loopback stub model through the API (no external provider) and
 *  reach the app shell. */
export async function ensureShell(client: PackagedClientHandle, stub: ScriptedStub): Promise<string> {
  const models = await apiOk(client, "/api/models") as Array<{ id: string; model?: string }>;
  let profile = models.find((entry) => entry.model === stub.model);
  if (!profile) {
    profile = await apiOk(client, "/api/models", {
      body: {
        apiProtocol: "openai-chat-completions",
        apiToken: stub.apiToken,
        apiVariant: "openai",
        baseUrl: stub.baseUrl,
        model: stub.model,
        name: "M10 loopback stub",
      },
      method: "POST",
    }) as { id: string };
  }
  const settings = await apiOk(client, "/api/settings") as { overrides?: Record<string, unknown> };
  await apiOk(client, "/api/settings", {
    body: { ...(settings.overrides ?? {}), modelId: profile.id },
    method: "PUT",
  });
  // Scripted M10 sessions assert exact model-call counts; the product's
  // default automatic reviewer would add its own model calls after a turn.
  await apiOk(client, "/api/reviewer-specialist/settings", {
    body: { enabled: false },
    method: "PUT",
  });
  const win = client.window;
  await win.reload({ waitUntil: "domcontentloaded" });
  await waitForShell(win);
  return profile.id;
}

/** Wait for the shell after a relaunch whose model profile already exists. */
export async function waitForShell(win: Page): Promise<void> {
  await win.waitForURL((url) => url.origin === new URL(url.origin).origin, { timeout: 120_000 });
  await win.locator(".app-shell").waitFor({ state: "visible", timeout: 90_000 });
  await win.getByText("科研会话", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
}

/** Wait for the shell and keep the zh-CN locale after a relaunch. */
export async function waitForRelaunchedShell(client: PackagedClientHandle): Promise<Page> {
  const win = client.window;
  await win.waitForURL((url) => url.origin === client.apiOrigin, { timeout: 120_000 });
  await win.evaluate(() => {
    localStorage.setItem("sciencediscovery-desktop:locale", "zh-CN");
    localStorage.setItem("sciencediscovery-desktop:guide", "1");
  });
  await win.reload({ waitUntil: "domcontentloaded" });
  await win.locator(".app-shell").waitFor({ state: "visible", timeout: 90_000 });
  await win.getByText("科研会话", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
  return win;
}

export async function openEvolveDialog(win: Page) {
  const settingsButton = win.locator("main .composer .composer-settings").first();
  await expect(settingsButton).toBeVisible({ timeout: 30_000 });
  await settingsButton.click();
  await expect(settingsButton).toHaveAttribute("aria-expanded", "true");
  await win.locator("main .composer .session-menu-row").filter({ hasText: "程序演进实验" }).click();
  return win.getByRole("dialog", { name: "新建程序演进实验" });
}

export async function closeClient(client: PackagedClientHandle | undefined, stub: ScriptedStub | undefined, workRoot: string) {
  const errors: unknown[] = [];
  try { await client?.close(); } catch (error) { errors.push(error); }
  try { await stub?.stop(); } catch (error) { errors.push(error); }
  try { rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(errors, "packaged M10 cleanup failed");
}

/** Like closeClient, but tolerates a client whose process was force-killed. */
export async function cleanupAfterForceKill(client: PackagedClientHandle | undefined, stub: ScriptedStub | undefined, workRoot: string) {
  try { await client?.close(); } catch { /* already gone */ }
  try { await stub?.stop(); } catch { /* ignore */ }
  try { rmSync(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* ignore */ }
}

/** Wait until the app shell lists a Session with the given title and open it. */
export async function openSeededSession(win: Page, title: string): Promise<void> {
  await expect(win.locator(".side-session-name").filter({ hasText: title })).toBeVisible({ timeout: 30_000 });
  await win.locator(".side-session-name").filter({ hasText: title }).click();
  await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", /.+/, { timeout: 20_000 });
}

/** Open an archived Session through 设置 › 会话管理. */
export async function openArchivedSession(win: Page, title: string): Promise<void> {
  const settings = win.getByRole("button", { name: "设置", exact: true });
  await settings.click();
  const dialog = win.getByRole("dialog", { name: "设置" });
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await dialog.locator("#settings-nav-option-session-management").click();
  const row = dialog.locator(".session-management-row").filter({ hasText: title });
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.getByRole("button", { name: "打开", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  await expect(win.locator("main[data-session-id]")).toHaveAttribute("data-session-id", /.+/, { timeout: 20_000 });
}

/** Fill the create dialog and place the command in the composer (optionally
 *  sending it). Handles the Windows direct allow alertdialog. */
export async function fillAndPlaceDesign(
  win: Page,
  options: {
    algorithm?: "puct" | "openevolve";
    confirm?: boolean;
    direction?: { baseline: string; name?: string; editable: string[] };
    submitAfter?: boolean;
    task: string;
    continueAlert?: boolean;
  },
): Promise<void> {
  const dialog = await openEvolveDialog(win);
  if (options.algorithm === "openevolve") {
    await dialog.getByRole("radio", { name: /OpenEvolve/ }).click();
    await win.mouse.move(0, 0);
  }
  if (options.confirm === false) {
    await dialog.getByRole("switch", { name: /检查点需要人工确认/ }).uncheck();
  }
  await dialog.getByLabel("任务描述").fill(options.task);
  if (options.direction) {
    await dialog.getByRole("switch", { name: "自定义演进参数" }).check();
    await dialog.getByLabel("上传 JSON").setInputFiles({
      buffer: Buffer.from(options.direction.baseline),
      mimeType: "application/json",
      name: options.direction.name ?? "params.json",
    });
    for (const field of options.direction.editable) {
      await dialog.getByRole("checkbox", { name: `参与搜索 ${field}` }).check();
    }
  }
  await dialog.getByRole("button", { name: "填入输入框" }).click();
  const alert = win.getByRole("alertdialog", { name: "允许无隔离运行候选代码？" });
  if (await alert.isVisible({ timeout: 5_000 }).catch(() => false)) {
    if (options.continueAlert === false) {
      await alert.getByRole("button", { name: "取消", exact: true }).click();
      return;
    }
    await alert.getByRole("button", { name: "仍然继续" }).click();
  }
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  if (options.submitAfter) {
    await win.getByRole("button", { name: "发送", exact: true }).click();
  }
}

/** Send a plain message through the composer (no evolve dialog). */
export async function sendComposerMessage(win: Page, text: string): Promise<void> {
  const textarea = win.locator("#composer-textarea");
  await expect(textarea).toBeVisible({ timeout: 20_000 });
  await textarea.fill(text);
  await win.getByRole("button", { name: "发送", exact: true }).click();
}

/** Double-click an element by dispatching two click events synchronously,
 *  which models the two-click burst before React can repaint an overlay. */
export async function doubleClick(locator: Locator): Promise<void> {
  await locator.evaluate((element) => {
    const target = element as HTMLElement;
    target.click();
    target.click();
  });
}

export interface RequestTracker {
  draftPosts: string[];
  initPosts: string[];
  messagePosts: string[];
  retryPosts: string[];
  statusRequests: string[];
  stopPosts: string[];
}

export function trackRequests(win: Page): RequestTracker {
  const tracker: RequestTracker = {
    draftPosts: [],
    initPosts: [],
    messagePosts: [],
    retryPosts: [],
    statusRequests: [],
    stopPosts: [],
  };
  win.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path === "/api/evolve/status") tracker.statusRequests.push(path);
    if (request.method() !== "POST") return;
    if (path === "/api/evolve/init") tracker.initPosts.push(path);
    if (/\/api\/sessions\/[^/]+\/messages$/.test(path)) tracker.messagePosts.push(request.postData() ?? "");
    if (/\/api\/sessions\/[^/]+\/evolve\/draft$/.test(path)) tracker.draftPosts.push(request.postData() ?? "");
    if (/\/api\/evolve\/runs\/[^/]+\/stop$/.test(path)) tracker.stopPosts.push(path);
    if (/\/api\/evolve\/runs\/[^/]+\/retry$/.test(path)) tracker.retryPosts.push(path);
  });
  return tracker;
}

/** Port-epoch selection: probe the 11..20 range (preferring 16 and 18) and
 *  return the first epoch whose full port set is free. Never changes the
 *  product's MAX_PORT_EPOCH. */
function portFree(port: number): Promise<boolean> {
  return new Promise<boolean>((done) => {
    const server = createNetServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

async function epochFree(epoch: number): Promise<boolean> {
  const ports = portsForEpoch(epoch);
  const checks = await Promise.all([
    portFree(ports.publicPort),
    portFree(ports.runnerPort),
    portFree(ports.legacyPort),
    portFree(ports.memoryGraphPort),
    portFree(ports.evolvePort),
  ]);
  return checks.every(Boolean);
}

export async function chooseFreeEpoch(): Promise<number> {
  const preferred = [16, 18, 11, 12, 13, 14, 15, 17, 19, 20];
  const candidates = preferred.filter((epoch) => epoch <= MAX_PORT_EPOCH);
  for (const epoch of candidates) {
    if (await epochFree(epoch)) return epoch;
  }
  throw new Error("No free packaged stack port epoch in 11..20; run with --workers=1 under the single-instance lock");
}

export async function waitForEpochFree(epoch: number, timeoutMs = 60_000): Promise<boolean> {
  return Boolean(await waitUntil(() => epochFree(epoch), timeoutMs, 500));
}

/** Wait until GET /api/evolve/status reports the requested state. */
export async function waitForEvolveState(
  client: PackagedClientHandle,
  state: string,
  timeoutMs = 120_000,
): Promise<RawApiResult> {
  const deadline = Date.now() + timeoutMs;
  let last: RawApiResult | undefined;
  while (Date.now() < deadline) {
    try {
      last = await api(client, "/api/evolve/status");
      if (last.status === 200 && last.body?.state === state) return last;
    } catch {
      /* the API may be restarting or the stack exited */
    }
    await new Promise((done) => setTimeout(done, 1_000));
  }
  throw new Error(`evolve status did not reach ${state}; last=${last ? `${last.status} ${last.text}` : "no response"}`);
}

/** Run a Node seed script against the isolated dataDir using the built
 *  SessionStore. Used for transcript messages, archived sessions and
 *  imported_snapshot read-only sessions that the public API refuses to write. */
async function runSessionStoreScript(body: string, payload: Record<string, unknown>): Promise<void> {
  const storeModule = pathToFileURL(resolve("services/api/dist/store.js")).href;
  const directory = mkdtempSync(join(tmpdir(), "sd-m10-session-seed-"));
  const payloadPath = join(directory, "payload.json");
  writeFileSync(payloadPath, JSON.stringify(payload), "utf8");
  const source = `import {SessionStore} from ${JSON.stringify(storeModule)};
import {readFile} from 'node:fs/promises';
const input = JSON.parse(await readFile(${JSON.stringify(payloadPath)}, 'utf8'));
const store = new SessionStore(input.data);
await store.load();
try {
${body}
} finally {
  await store.whenWritesSettle();
  store.close();
}`;
  try {
    await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", source], { timeout: 120_000 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Append transcript messages to an existing normal Session and optionally
 *  turn it into an archived or imported_snapshot read-only Session. Must run
 *  while the client is closed. */
export async function seedSessionData(
  dataDir: string,
  sessionId: string,
  options: {
    archive?: boolean;
    messages?: Array<{ content: string; role: "assistant" | "user" }>;
    researchSnapshot?: {
      operationId?: string;
      packageChecksum?: string;
      role?: "imported_snapshot" | "research_copy";
      state?: "importing" | "ready" | "failed";
    };
  },
): Promise<void> {
  const messages = options.messages ?? [];
  const snapshot = options.researchSnapshot;
  const now = new Date().toISOString();
  const body = `
const sessionId = input.sessionId;
${messages.length ? `for (const message of input.messages) {
  await store.appendMessage(sessionId, message.role, message.content);
}` : ""}
${snapshot ? `await store.setResearchSnapshots([{ sessionId, snapshot: {
  operationId: input.researchSnapshot.operationId ?? "m10-snapshot-op",
  packageChecksum: input.researchSnapshot.packageChecksum ?? "m10-snapshot-checksum",
  role: input.researchSnapshot.role ?? "imported_snapshot",
  state: input.researchSnapshot.state ?? "ready",
  sessionIds: [sessionId],
  createdAt: ${JSON.stringify(now)},
} }]);` : ""}
${options.archive ? "await store.archiveSession(sessionId);" : ""}
`;
  await runSessionStoreScript(body, {
    data: dataDir,
    messages,
    researchSnapshot: snapshot,
    sessionId,
  });
}

/** Seed a historical run into the isolated dataDir. */
export async function seedRun(
  dataDir: string,
  modelId: string,
  sessionId: string,
  projectId: string,
  options: Parameters<typeof seedEvolveScenario>[3],
) {
  return seedEvolveScenario({ data: dataDir, model: { id: modelId } } as unknown as Product, sessionId, projectId, options);
}

export function goalBaselineBudget(overrides: Record<string, unknown> = {}) {
  return {
    candidateTimeoutSeconds: 60,
    expansions: 10,
    maxCostCents: 100,
    maxSeconds: 900,
    maxTokens: 100_000,
    maxTokensPerCall: 32_768,
    workers: 1,
    ...overrides,
  };
}

/** Create a project (and first Session) through the installed API. */
export async function createProjectSession(
  client: PackagedClientHandle,
  name: string,
  sessionTitle?: string,
): Promise<{ firstSessionId: string; projectId: string; sessionId: string }> {
  const created = await apiOk(client, "/api/projects", { body: { name }, method: "POST" }) as {
    firstSession: { id: string };
    id?: string;
    project?: { id: string };
  };
  const projectId = created.project?.id ?? created.id!;
  const sessionId = created.firstSession.id;
  if (sessionTitle) {
    await apiOk(client, `/api/sessions/${sessionId}`, { body: { title: sessionTitle }, method: "PATCH" });
  }
  return { firstSessionId: sessionId, projectId, sessionId };
}

export async function createSessionInProject(
  client: PackagedClientHandle,
  projectId: string,
  title: string,
  options: { modelId?: string } = {},
): Promise<string> {
  const body: Record<string, unknown> = { title };
  if (options.modelId) body.modelId = options.modelId;
  const created = await apiOk(client, `/api/projects/${projectId}/sessions`, { body, method: "POST" }) as { id: string };
  return created.id;
}

/** Query Windows processes by PowerShell. Returns [] on other platforms. */
export function queryWindowsProcesses(filter: string): Array<{ CommandLine?: string; Name?: string; ParentProcessId?: number; ProcessId?: number }> {
  if (process.platform !== "win32") return [];
  const script = `$items = @(Get-CimInstance Win32_Process | Where-Object { ${filter} } | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine } })
ConvertTo-Json -InputObject $items -Compress -Depth 3`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error) throw new Error(`PowerShell process query failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`PowerShell process query failed (${result.status}): ${result.stderr}`);
  const text = result.stdout.trim();
  if (!text || text === "null") return [];
  const parsed = JSON.parse(text) as unknown;
  return Array.isArray(parsed) ? parsed as Array<{ CommandLine?: string; Name?: string; ParentProcessId?: number; ProcessId?: number }> : [parsed as { CommandLine?: string; Name?: string; ParentProcessId?: number; ProcessId?: number }];
}

export function evolveSidecarProcesses(epoch: number): Array<{ CommandLine?: string; Name?: string; ParentProcessId?: number; ProcessId?: number }> {
  requireWindowsProcessToolsForCall();
  const port = portsForEpoch(epoch).evolvePort;
  return queryWindowsProcesses(
    `$_.ProcessId -in @(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique) -and $_.CommandLine -and ($_.CommandLine -match 'sciencediscovery_evolve\\.server' -or ($_.Name -match '^sd-services(\\.exe)?$' -and $_.CommandLine -match '(?i)\\b(evolve|sciencediscovery_evolve)\\b'))`,
  );
}

/** Kill only the frozen Evolve sidecar process tree owned by the current test
 *  launch (the listener on this epoch's evolve port); the API/Runner/shell and
 *  any sidecar from another ScienceDiscovery instance are left alone. Returns
 *  the pids it matched (empty if none were found). */
export function killEvolveSidecar(epoch: number): { pids: number[]; processes: Array<{ Name?: string; ProcessId?: number }> } {
  requireWindowsProcessToolsForCall();
  const port = portsForEpoch(epoch).evolvePort;
  const script = `$listeners = @(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
$matches = @(Get-CimInstance Win32_Process | Where-Object { $listeners -contains $_.ProcessId -and $_.CommandLine -and ($_.CommandLine -match 'sciencediscovery_evolve\\.server' -or ($_.Name -match '^sd-services(\\.exe)?$' -and $_.CommandLine -match '(?i)\\b(evolve|sciencediscovery_evolve)\\b')) })
$items = @($matches | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine } })
foreach ($proc in $matches) { & taskkill.exe /PID $proc.ProcessId /T /F | Out-Null }
ConvertTo-Json -InputObject $items -Compress -Depth 3`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.error) throw new Error(`PowerShell kill failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`PowerShell kill failed (${result.status}): ${result.stderr}`);
  const text = result.stdout.trim();
  if (!text || text === "null") return { pids: [], processes: [] };
  const parsed = JSON.parse(text) as unknown;
  const processes = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ Name?: string; ProcessId?: number }>;
  return { pids: processes.map((entry) => Number(entry.ProcessId)).filter(Number.isFinite), processes };
}

function requireWindowsProcessToolsForCall(): void {
  if (process.platform !== "win32") throw new Error("Windows process tooling is required");
}

export function processAlive(pid: number): boolean {
  if (process.platform !== "win32") {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  const result = spawnSync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/NH"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  return result.stdout.includes(String(pid));
}

/** Force-kill an Electron client process tree (crash simulation). */
export function forceKillClient(client: PackagedClientHandle): number {
  const pid = client.app.process().pid;
  if (!pid) throw new Error("Electron process has no pid");
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 30_000, windowsHide: true });
  } else {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  return pid;
}

export function directChildProcesses(parentPid: number): Array<{ CommandLine?: string; Name?: string; ParentProcessId?: number; ProcessId?: number }> {
  return queryWindowsProcesses(`$_.ParentProcessId -eq ${Number(parentPid)}`);
}

export function scanSecrets(text: string, secrets: Array<string | undefined>): void {
  for (const secret of secrets) {
    if (!secret) continue;
    expect(text, "response or page must not contain credentials").not.toContain(secret);
  }
}

/** Read a file as UTF-8 with a concise error if it is missing. */
export async function readText(path: string): Promise<string> {
  return readFile(path, "utf8");
}

export function uniqueToken(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

/** A deterministic custom_script evaluator for a JSON-object candidate. It
 *  reads `window` (or the named field) from candidate.py and scores it as
 *  value / divisor. A candidate that is not a JSON object with that finite
 *  numeric field is marked invalid with a diagnosable sentence, never scored
 *  as zero. */
export function jsonEvaluatorSource(field: string, divisor: number): string {
  return `import json, os
shards = [int(part) for part in os.environ.get('SCIENCE_AGENT_SHARDS', '').split(',') if part != '']
candidate_path = os.environ.get('SCIENCE_AGENT_CANDIDATE', 'candidate.py')
try:
    with open(candidate_path, 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
except Exception:
    payload = None
value = payload.get(${JSON.stringify(field)}) if isinstance(payload, dict) else None
if not isinstance(value, (int, float)) or isinstance(value, bool) or not (-1.0e308 < float(value) < 1.0e308):
    result = {'valid': False, 'metrics': {'score': 0}, 'error': 'case 0: candidate is not a JSON object with a finite numeric ${field} field'}
else:
    result = {'valid': True, 'metrics': {'score': float(value) / ${divisor}}, 'error': ''}
with open(os.environ['SCIENCE_AGENT_RESULT'], 'w', encoding='utf-8') as output:
    json.dump(result, output)
`;
}

/** Build a small deterministic custom_script proposal for the loopback model.
 *  The proposal model is the scripted agent, not a candidate answer. */
export function loopbackProposal(options: {
  algorithm?: "openevolve" | "puct";
  allowUnisolated?: boolean;
  baselineText: string;
  checkpointMode?: "auto" | "confirm";
  editableFields?: string[];
  evaluatorSource: string;
  expansions?: number;
  split?: Record<string, unknown>;
  statement: string;
  workers?: number;
}): Record<string, unknown> {
  return {
    algorithm: options.algorithm ?? "puct",
    ...(options.allowUnisolated === false ? {} : { allowUnisolated: true }),
    ...(options.checkpointMode ? { checkpointMode: options.checkpointMode } : {}),
    mode: "custom_script",
    statement: options.statement,
    howScored: "确定性脚本对每个候选计算 0-1 分",
    startingPointText: options.baselineText,
    evaluatorSource: options.evaluatorSource,
    ...(options.editableFields?.length ? { editableFields: options.editableFields } : {}),
    split: options.split ?? { gateShards: 8, rolloutShards: 4, seed: 7, shardRows: 1, testShards: 0, trainRows: null },
    expansions: options.expansions ?? 4,
    workers: options.workers ?? 1,
  };
}

/** A Python program whose solve() returns a constant. The independent score
 *  of a candidate is that constant: the loopback evaluator scores the mean of
 *  the per-shard return values. */
export function constantCandidate(value: number, marker = "M10_LIVE"): string {
  return `def solve(case):\n    return ${value}  # ${marker}\n`;
}

export function candidateScore(source: string): number {
  const matches = [...source.matchAll(/return\s+(-?\d+(?:\.\d+)?)/gu)];
  const last = matches.at(-1);
  if (!last) throw new Error(`candidate source has no numeric return: ${source.slice(0, 200)}`);
  return Number(last[1]);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

export async function listEvolveRuns(client: PackagedClientHandle, sessionId: string): Promise<any[]> {
  return await apiOk(client, `/api/evolve/runs?sessionId=${encodeURIComponent(sessionId)}`) as any[];
}

export async function listSessionRuns(client: PackagedClientHandle, sessionId: string): Promise<any[]> {
  return await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId)}/runs`) as any[];
}

/** Poll until a predicate over the session's evolve run list is truthy. */
export async function waitForEvolveRuns(
  client: PackagedClientHandle,
  sessionId: string,
  predicate: (runs: any[]) => boolean,
  timeoutMs = 120_000,
): Promise<any[]> {
  const deadline = Date.now() + timeoutMs;
  let last: any[] = [];
  while (Date.now() < deadline) {
    try {
      last = await listEvolveRuns(client, sessionId);
      if (predicate(last)) return last;
    } catch {
      /* API may be between restarts */
    }
    await sleep(1_000);
  }
  throw new Error(`evolve run list predicate not met; last=${JSON.stringify(last).slice(0, 500)}`);
}

export async function waitForRunTerminal(
  client: PackagedClientHandle,
  sessionId: string,
  runId: string,
  timeoutMs = 240_000,
): Promise<any> {
  const runs = await waitForEvolveRuns(
    client,
    sessionId,
    (list) => {
      const found = list.find((run) => run.id === runId);
      return Boolean(found && !["pending", "running"].includes(found.status));
    },
    timeoutMs,
  );
  return runs.find((run) => run.id === runId);
}

export async function waitForEvents(
  client: PackagedClientHandle,
  runId: string,
  predicate: (events: any[]) => boolean,
  timeoutMs = 180_000,
): Promise<any[]> {
  const deadline = Date.now() + timeoutMs;
  let last: any[] = [];
  while (Date.now() < deadline) {
    try {
      last = await apiOk(client, `/api/evolve/runs/${encodeURIComponent(runId)}/events`) as any[];
      if (predicate(last)) return last;
    } catch {
      /* retry */
    }
    await sleep(1_000);
  }
  throw new Error(`evolve events predicate not met; last length=${last.length}`);
}

export async function readRunJson(dataDir: string, runId: string): Promise<any> {
  return JSON.parse(await readFile(join(dataDir, "evolution", "runs", runId, "run.json"), "utf8"));
}

export function candidateDiskFile(dataDir: string, runId: string, hash: string): string {
  return join(dataDir, "evolve-candidates", runId, `${hash.replace(/^sha256:/u, "")}.py`);
}

/** Render stored event records as the SSE frames the server replays. */
export function sseBody(records: ReadonlyArray<{ event: unknown; sequence: number }>): string {
  return records.map((record) => {
    const payload = { createdAt: new Date().toISOString(), event: record.event, sequence: record.sequence };
    return `id: ${record.sequence}\ndata: ${JSON.stringify(payload)}\n\n`;
  }).join("");
}

/** Ask the sidecar/orchestrator to stop a run when it is still active and wait
 *  for a terminal record. Safe to call from finally. */
export async function stopRunIfActive(
  client: PackagedClientHandle | undefined,
  sessionId: string | undefined,
  runId: string | undefined,
  timeoutMs = 120_000,
): Promise<void> {
  if (!client || !sessionId || !runId) return;
  try {
    const runs = await listEvolveRuns(client, sessionId);
    const run = runs.find((entry) => entry.id === runId);
    if (!run || ["pending", "running"].includes(run.status) === false) return;
    await api(client, `/api/evolve/runs/${encodeURIComponent(runId)}/stop`, { method: "POST" });
    await waitForRunTerminal(client, sessionId, runId, timeoutMs);
  } catch {
    /* cleanup best effort */
  }
}

export async function launchInstalledClient(options: {
  dataDir: string;
  startupTimeoutMs?: number;
  userDataDir: string;
}): Promise<{ client: PackagedClientHandle; epoch: number }> {
  const epoch = await chooseFreeEpoch();
  const client = await launchPackagedClient({
    skipWizard: true,
    portEpoch: epoch,
    userDataDir: options.userDataDir,
    dataDir: options.dataDir,
    startupTimeoutMs: options.startupTimeoutMs ?? 240_000,
  });
  return { client, epoch };
}

/** Create a Session through the installed UI and bind the test model profile. */
export async function createUiSession(
  win: Page,
  client: PackagedClientHandle,
  profileId: string,
  title: string,
): Promise<string> {
  await openNewSessionThroughUi(win);
  await ensureModelSelectedInWindow(win, profileId);
  const sessionId = await win.locator("main[data-session-id]").getAttribute("data-session-id");
  expect(sessionId, "a new Desktop Session has an id").toBeTruthy();
  await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId!)}`, {
    body: { title },
    method: "PATCH",
  });
  await expect.poll(async () => {
    const detail = await apiOk(client, `/api/sessions/${encodeURIComponent(sessionId!)}`) as { modelId?: string };
    return detail.modelId;
  }, { timeout: 30_000, message: "the selected model is bound to the new Session" }).toBe(profileId);
  // The shell keeps the new Session in its untitled sentinel until the first
  // message or a fresh listing names it; reload so the next 新建会话 does not
  // reuse this Session as an untouched draft and the title row is visible.
  await win.reload({ waitUntil: "domcontentloaded" });
  await waitForShell(win);
  await openSeededSession(win, title);
  return sessionId!;
}

export interface SeededClientContext {
  client: PackagedClientHandle;
  dataDir: string;
  epoch: number;
  profileId: string;
  projectId: string;
  sessionId: string;
  stub: ScriptedStub;
  userDataDir: string;
  win: Page;
  workRoot: string;
}

/** Launch, create one project/Session, close, seed the isolated dataDir, and
 *  relaunch on the same dirs. Cleanup always removes the workRoot. */
export async function withSeededClient(
  info: TestInfo,
  prefix: string,
  title: string,
  seed: (context: { dataDir: string; profileId: string; projectId: string; sessionId: string }) => Promise<void>,
  run: (context: SeededClientContext) => Promise<void>,
): Promise<void> {
  requireInstalled(info);
  requireSeedModules(info);
  const workRoot = createPackagedTestDirectory(prefix);
  const userDataDir = join(workRoot, "userData");
  const dataDir = join(workRoot, "data");
  mkdirSync(dataDir, { recursive: true });
  const stub = await startScriptedStub(() => "M10_SEED_STUB");
  let client: PackagedClientHandle | undefined;
  let epoch: number | undefined;
  try {
    const launched = await launchInstalledClient({ userDataDir, dataDir });
    client = launched.client;
    epoch = launched.epoch;
    await waitForUrlAndLocale(client);
    const profileId = await ensureShell(client, stub);
    const created = await createProjectSession(client, `M10 ${prefix}`, title);
    await client.close();
    client = undefined;
    await seed({ dataDir, profileId, projectId: created.projectId, sessionId: created.sessionId });
    client = await launchPackagedClient({
      skipWizard: true,
      portEpoch: epoch,
      userDataDir,
      dataDir,
      startupTimeoutMs: 240_000,
    });
    const win = client.window;
    await win.waitForURL((url) => url.origin === client!.apiOrigin, { timeout: 120_000 });
    await win.locator(".app-shell").waitFor({ state: "visible", timeout: 90_000 });
    await run({
      client,
      dataDir,
      epoch,
      profileId,
      projectId: created.projectId,
      sessionId: created.sessionId,
      stub,
      userDataDir,
      win,
      workRoot,
    });
  } finally {
    try {
      await closeClient(client, stub, workRoot);
    } catch {
      /* cleanup best effort after a failed assertion */
    }
    if (epoch !== undefined) await waitForEpochFree(epoch, 30_000).catch(() => undefined);
  }
}

/** Send a design through the installed create dialog (alert accepted by default). */
export async function sendDesignViaDialog(
  win: Page,
  options: {
    algorithm?: "openevolve" | "puct";
    baseline?: { editable: string[]; name?: string; text: string };
    confirm?: boolean;
    continueAlert?: boolean;
    submit?: boolean;
    task: string;
  },
): Promise<void> {
  await fillAndPlaceDesign(win, {
    algorithm: options.algorithm,
    confirm: options.confirm,
    direction: options.baseline
      ? { baseline: options.baseline.text, editable: options.baseline.editable, name: options.baseline.name }
      : undefined,
    submitAfter: options.submit ?? true,
    task: options.task,
    continueAlert: options.continueAlert,
  });
}

export interface ScriptedLiveOptions {
  draft?: string | StubReply | ((messages: StubMessage[]) => string | StubReply);
  finalText?: string;
  mutation: (call: number, messages: StubMessage[]) => string | StubReply;
  proposal: Record<string, unknown> | ((messages: StubMessage[], body: Record<string, any>) => Record<string, unknown>);
}

/** A scripted loopback model that answers drafts, drives one design turn into
 *  `create_evolve_run`, and cycles deterministic mutation answers. */
export function scriptedLiveStub(options: ScriptedLiveOptions): StubResponder {
  let mutationCalls = 0;
  return (messages, request) => {
    if (isDraftRequest(messages)) {
      const draft = options.draft ?? '{"baseline":{"window":8},"editable":["window"]}';
      return typeof draft === "function" ? draft(messages) : draft;
    }
    const body = request.body ?? {};
    const tools = Array.isArray(body.tools) ? body.tools : [];
    if (tools.length === 0) {
      mutationCalls += 1;
      return options.mutation(mutationCalls, messages);
    }
    const proposal = typeof options.proposal === "function"
      ? options.proposal(messages, body)
      : options.proposal;
    const reply = liveAgentReply(body, {
      finalText: options.finalText,
      mutationDelayMs: 0,
      mutationSource: LIVE_MUTATION_SOURCE,
      proposal,
    });
    return reply ?? "收到。";
  };
}

/** Wait for a live design turn to create its evolve run. The loopback model is
 *  test-owned, so a missing run is a failure rather than a passing subtrace. */
export async function waitForLiveRunOrBlock(
  client: PackagedClientHandle,
  sessionId: string,
  info: TestInfo,
  label: string,
  timeoutMs = 180_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let lastSessionStatus = "";
  while (Date.now() < deadline) {
    const runs = await listEvolveRuns(client, sessionId).catch(() => []);
    if (runs.length > 0) return runs[0];
    const sessionRuns = await listSessionRuns(client, sessionId).catch(() => []);
    const latest = sessionRuns.at(-1);
    if (latest) {
      lastSessionStatus = `${String(latest.status)}${latest.error ? `: ${String(latest.error).slice(0, 160)}` : ""}`;
      if (["completed", "failed", "cancelled", "interrupted"].includes(String(latest.status))) {
        const again = await listEvolveRuns(client, sessionId).catch(() => []);
        if (again.length > 0) return again[0];
        const reason = `${label}: loopback create_evolve_run created no run (design turn ${lastSessionStatus})`;
        info.annotations.push({ type: "FAILURE", description: reason });
        throw new Error(reason);
      }
    }
    await sleep(1_500);
  }
  const reason = `${label}: no evolve run appeared within ${timeoutMs}ms (last session run ${lastSessionStatus || "none"})`;
  info.annotations.push({ type: "FAILURE", description: reason });
  throw new Error(reason);
}

export function readCasText(dataDir: string, rawHash: string): string | undefined {
  const hash = rawHash.replace(/^sha256:/u, "");
  if (!/^[a-f0-9]{64}$/iu.test(hash)) return undefined;
  const candidates = [
    join(dataDir, "versioning", "agent-state", "blobs", "sha256", hash),
    join(dataDir, "versioning", "data", "blobs", "sha256", hash),
    join(dataDir, "cas", "sha256", hash.slice(0, 2), hash),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    if (createHash("sha256").update(text).digest("hex") === hash.toLowerCase()) return text;
  }
  return undefined;
}

export function countDistinctEvents(events: ReadonlyArray<{ event?: { type?: string; nodeIndex?: number }; sequence?: number }>): number {
  return new Set(events.map((record) => record.sequence)).size;
}

export { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync };
