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

import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type { ExternalWebResult } from "@sciencediscovery/data-source";
import { resolveModelClientPolicy } from "@sciencediscovery/model";
import type { AgentEvent, AgentHistoryMessage } from "@sciencediscovery/orchestration";
import { lookupModelCatalog } from "@sciencediscovery/schema";

import { formatRunContract, modelEndpointFor, type NativeAgentHandle, type NativeAgentOptions } from "../native-agent/index.js";
import { measureModelInput } from "./capability-observations.js";
import { ExternalAgentTrajectory } from "./external-agent-trajectory.js";
import { registerHyperbotModelGateway } from "./hyperbot-model-gateway.js";
import { trackHyperbotRun } from "./hyperbot-run-recovery.js";
import { prepareHyperbotTools } from "./hyperbot-tools.js";
import { waitForRecording } from "./recording-wait.js";
import { RunDeadlines } from "./run-deadlines.js";
import { UsageReporter } from "./usage-reporter.js";

type JsonObject = Record<string, unknown>;
type HistoryTurn = { id: string; input: string; output: string };
type ToolScope = Awaited<ReturnType<typeof prepareHyperbotTools>>;
type NativeToolCompletion = { callId: string; name: string; status: string };
type NativeToolCall = { name?: string; args: JsonObject; output?: string; completion?: NativeToolCompletion; recorded?: boolean };
const terminalStates = new Set(["succeeded", "failed", "interrupted", "cancelled"]);
const runStates = new Set(["queued", "running", "waiting_user", "waiting_child", "waiting_computer", ...terminalStates]);
const transientStatuses = new Set([408, 429, 502, 503, 504]);
const requestTimeoutMs = 10_000;
const reconnectWindowMs = 25_000;
const reference = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Hyperbot write/user-input tools SD can surface through its permission cards. */
const bridgedApprovalTools = new Set(["propose_bot_memory", "revise_bot_memory"]);
const bridgedClarificationTools = new Set(["ask_user"]);
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Read one JSON string field from a possibly truncated JSON fragment. */
function truncatedJsonString(fragment: string, container: string, field: string): string | undefined {
  const at = fragment.indexOf(`"${container}"`);
  if (at < 0) return undefined;
  const start = fragment.indexOf(`"${field}":"`, at);
  if (start < 0) return undefined;
  let index = start + `"${field}":"`.length;
  let text = "";
  while (index < fragment.length) {
    const char = fragment[index]!;
    if (char === '"') break;
    if (char !== "\\") { text += char; index += 1; continue; }
    const escaped = fragment[index + 1];
    if (escaped === undefined) break;
    const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
    if (escaped in simple) { text += simple[escaped]; index += 2; continue; }
    if (escaped === "u") {
      const hex = fragment.slice(index + 2, index + 6);
      if (/^[0-9a-f]{4}$/iu.test(hex)) { text += String.fromCharCode(Number.parseInt(hex, 16)); index += 6; continue; }
    }
    text += escaped; index += 2;
  }
  return text.trim() ? text : undefined;
}

/** The page body inside one Hyperbot page receipt, read raw or truncated. */
function pageReceiptText(output: string): string | undefined {
  let value: unknown;
  try { value = JSON.parse(output); } catch { return undefined; }
  if (!value || typeof value !== "object") return undefined;
  const receipt = value as { status?: unknown; text?: unknown; untrustedPage?: unknown };
  const page = receipt.untrustedPage;
  if (page && typeof page === "object") {
    const text = (page as { text?: unknown }).text;
    return typeof text === "string" && text.trim() ? text : undefined;
  }
  // Hyperbot wraps a reply longer than 3000 characters in
  // `{status:"partial", result_id, text:<receipt>, next_offset}`. `text` may be
  // cut before the receipt's JSON closes, so read the page field tolerantly.
  if (typeof receipt.text !== "string" || !receipt.text.trim()) return undefined;
  if (receipt.status === "error" || receipt.status === "failed") return undefined;
  let inner: unknown;
  try { inner = JSON.parse(receipt.text); } catch { inner = undefined; }
  if (inner && typeof inner === "object") {
    const body = ((inner as { untrustedPage?: unknown }).untrustedPage as { text?: unknown } | undefined)?.text;
    if (typeof body === "string" && body.trim()) return body;
  }
  return truncatedJsonString(receipt.text, "untrustedPage", "text");
}

/**
 * Extract the page body from Hyperbot's native `fetch_webpage` reply.
 *
 * Hyperbot records nothing in ScienceDiscovery's memory graph on its own, but
 * `declare_evidence` only accepts a WebPage whose body the graph already holds.
 * Reuse the reply the model actually read, so both sides describe the same page.
 * Batch `urls` replies keep their bodies in a task artifact and are skipped.
 */
export function hyperbotFetchResult(
  name: string | undefined, args: JsonObject, output: string,
): ExternalWebResult | undefined {
  if (name !== "fetch_webpage") return undefined;
  const requestedUrl = typeof args.url === "string" ? args.url : undefined;
  if (!requestedUrl) return undefined;
  const content = pageReceiptText(output);
  return content ? { kind: "fetch", toolName: "fetch_webpage", url: requestedUrl, content } : undefined;
}

export type HyperbotAgentConfig = {
  url: URL;
  token: string;
  /** Human principal token for GET/POST /v1/actions (memory / ask_user approvals). */
  ownerToken?: string;
  modelRoute: string;
  botId?: string;
  unlimitedModelTurns?: boolean;
  toolCatalog?: { id: string; version: string };
} & ({ mode: "fixed"; model: string } | { mode: "gateway"; gatewayToken: string });

export function hyperbotConfigFromEnv(env: NodeJS.ProcessEnv = process.env): HyperbotAgentConfig | undefined {
  if (env.SCIENCE_AGENT_EXECUTOR?.trim() !== "hyperbot") return undefined;
  const configuredUrl = env.SCIENCE_AGENT_HYPERBOT_URL?.trim();
  const token = env.SCIENCE_AGENT_HYPERBOT_TOKEN?.trim();
  const ownerToken = env.SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN?.trim();
  const modelRoute = env.SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE?.trim();
  const botId = env.SCIENCE_AGENT_HYPERBOT_BOT_ID?.trim();
  const model = env.SCIENCE_AGENT_HYPERBOT_MODEL?.trim();
  const gatewayToken = env.SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN?.trim();
  const toolCatalogId = env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG?.trim();
  const catalogVersion = env.SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION?.trim() || "1";
  const unlimitedModelTurns = env.SCIENCE_AGENT_HYPERBOT_UNLIMITED_MODEL_TURNS?.trim() || "0";
  if (!["0", "1"].includes(unlimitedModelTurns)) throw new Error("SCIENCE_AGENT_HYPERBOT_UNLIMITED_MODEL_TURNS must be 0 or 1");
  // Missing connection settings mean "selected but not configured" (Windows and
  // Linux Hyperbot packages connect to an external headless service the user
  // still has to point at). That must not stop the API from starting: the
  // workbench, health and AGENT-READY stay reachable, and only creating a run
  // fails (see configuredAgentExecutor). Malformed values below still throw.
  if (!configuredUrl || !token || !modelRoute || (!model && !gatewayToken)) return undefined;
  const url = new URL(configuredUrl);
  const localHttp = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((!localHttp && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw new Error("SCIENCE_AGENT_HYPERBOT_URL must be an HTTPS or loopback HTTP URL without credentials");
  }
  if (!reference.test(modelRoute) || !/^[\x21-\x7e]{24,}$/.test(token)
    || (gatewayToken && (!/^[\x21-\x7e]{24,}$/.test(gatewayToken) || gatewayToken === token))
    || (ownerToken && (!/^[\x21-\x7e]{24,}$/.test(ownerToken) || ownerToken === token || ownerToken === gatewayToken))) {
    throw new Error("Invalid Hyperbot model route or application token");
  }
  url.pathname = url.pathname.replace(/\/*$/, "/");
  if (toolCatalogId && (!reference.test(toolCatalogId) || !reference.test(catalogVersion))) {
    throw new Error("Invalid Hyperbot tool catalog reference");
  }
  if (botId && !reference.test(botId)) throw new Error("Invalid Hyperbot bot ID");
  const shared = { url, token, modelRoute, ...(ownerToken && { ownerToken }), ...(botId && { botId }), ...(unlimitedModelTurns === "1" && { unlimitedModelTurns: true }), ...(toolCatalogId && { toolCatalog: { id: toolCatalogId, version: catalogVersion } }) };
  return gatewayToken ? { ...shared, mode: "gateway", gatewayToken } : { ...shared, mode: "fixed", model: model! };
}

/** Discover native capabilities already granted to this application's Bot. */
async function hyperbotWebTools(config: HyperbotAgentConfig, fetcher: typeof fetch = fetch): Promise<Set<string>> {
  if (!config.botId) return new Set();
  try {
    const response = await fetcher(new URL(`v1/bots/${encodeURIComponent(config.botId)}/tools`, config.url), {
      headers: { authorization: `Bearer ${config.token}` }, signal: AbortSignal.timeout(3_000), redirect: "error",
    });
    if (!response.ok) return new Set();
    const tools: unknown = await response.json();
    if (!Array.isArray(tools)) return new Set();
    return new Set(tools.flatMap(tool => {
      const row = object(tool);
      return row?.enabled === true && typeof row.name === "string" ? [row.name] : [];
    }));
  } catch { return new Set(); }
}

export async function hyperbotWebSearchAvailable(config: HyperbotAgentConfig, fetcher: typeof fetch = fetch): Promise<boolean> {
  return (await hyperbotWebTools(config, fetcher)).has("web_search");
}

export function createHyperbotAgentFactory(config: HyperbotAgentConfig) {
  return (options: NativeAgentOptions): NativeAgentHandle => new HyperbotAgent(config, options);
}

function object(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Hyperbot response");
  return value as JsonObject;
}

function historyText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    const record = object(part);
    if (record.type === "text" && typeof record.text === "string") return record.text;
    throw new Error("Hyperbot currently supports text-only conversation history in ScienceDiscovery");
  }).join("\n").trim();
}

function readHistory(history: readonly AgentHistoryMessage[]): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  let input = "";
  let outputs: string[] = [];
  const finish = () => {
    if (input) turns.push({ id: `turn-${turns.length + 1}`, input, output: outputs.join("\n") || "No assistant response was recorded." });
    outputs = [];
  };
  for (const message of history) {
    if (message.role === "user") {
      const text = historyText(message.content);
      if (!text) continue;
      finish();
      input = text;
    } else if (input && (message.role === "assistant" || message.role === "tool")) {
      const text = historyText(message.content);
      if (text) outputs.push(message.role === "tool" ? `[Prior tool result]\n${text}` : text);
    }
  }
  finish();
  return turns;
}

/** Bound the hosted snapshot to the transport. Agent Core budgets what reaches the model. */
function hostedHistory(history: HistoryTurn[]): HistoryTurn[] {
  let remaining = 1024 * 1024;
  const turns: HistoryTurn[] = [];
  for (const turn of history.slice(-256).reverse()) {
    const entry = { id: turn.id, input: turn.input.slice(0, 12_000).toWellFormed(),
      output: turn.output.slice(0, 64_000).toWellFormed() };
    remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (remaining < 0) break;
    turns.push(entry);
  }
  return turns.reverse();
}

class HyperbotHttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`Hyperbot request failed (${status}, ${code})`);
  }
}

/** A bounded reconnect window, independent of the model and tool deadlines. */
class HyperbotReconnect {
  private failedSince?: number;
  private delayMs = 120;

  constructor(private readonly signal: AbortSignal) {}

  reset(): void {
    this.failedSince = undefined;
    this.delayMs = 120;
  }

  async wait(error: unknown): Promise<void> {
    this.signal.throwIfAborted();
    const transient = error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")
      || (error instanceof HyperbotHttpError && transientStatuses.has(error.status));
    const now = performance.now();
    this.failedSince ??= now;
    if (!transient || now - this.failedSince >= reconnectWindowMs) throw error;
    await delay(this.delayMs, undefined, { signal: this.signal });
    this.delayMs = Math.min(this.delayMs * 2, 1_000);
  }
}

async function* readEvents(response: Response): AsyncGenerator<JsonObject> {
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    throw new Error("Invalid Hyperbot event stream");
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffered += value;
      for (let boundary = /\r?\n\r?\n/.exec(buffered); boundary; boundary = /\r?\n\r?\n/.exec(buffered)) {
        const frame = buffered.slice(0, boundary.index);
        buffered = buffered.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        if (data) yield object(JSON.parse(data));
      }
      if (buffered.length > 64 * 1024) throw new Error("Invalid Hyperbot event frame");
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function unsupportedPauseMessage(state: string): string {
  if (state === "waiting_computer") {
    return "Hyperbot paused for desktop computer use (waiting_computer), which ScienceDiscovery disables. Enable desktop-cua in Hyperbot or continue without computer tools.";
  }
  if (state === "waiting_child") {
    return "Hyperbot paused for a child bot handoff (waiting_child), which ScienceDiscovery disables. Disable bot-handoff waits or continue without handoff tools.";
  }
  return `Hyperbot paused in ${state}, which ScienceDiscovery cannot bridge`;
}

type HyperbotAction = {
  id: string;
  kind: string;
  toolName: string;
  status: string;
  parameters: JsonObject;
};

function decodeAction(value: unknown): HyperbotAction {
  const row = object(value);
  if (typeof row.id !== "string" || !reference.test(row.id)
    || typeof row.kind !== "string" || typeof row.toolName !== "string" || typeof row.status !== "string") {
    throw new Error("Invalid Hyperbot action");
  }
  return { id: row.id, kind: row.kind, toolName: row.toolName, status: row.status, parameters: object(row.parameters ?? {}) };
}

function decodeExecution(value: unknown, externalId: string): { id: string; state: string; attempt: number; output: string | null; error?: string } {
  const view = object(value);
  const run = object(view.run);
  const attempt = run.attempt ?? 0;
  if (view.externalId !== externalId || typeof run.id !== "string" || typeof run.state !== "string"
    || !runStates.has(run.state) || (run.output != null && typeof run.output !== "string")
    || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0) {
    throw new Error("Invalid Hyperbot execution response");
  }
  return { id: run.id, state: run.state, attempt, output: typeof run.output === "string" ? run.output : null,
    ...(typeof run.error === "string" && reference.test(run.error) ? { error: run.error } : {}) };
}

class HyperbotAgent implements NativeAgentHandle {
  private readonly controller = new AbortController();
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly deadlines: RunDeadlines;
  readonly enforcedMaxModelTurns: number | undefined;
  private started = false;
  private response?: { id: string; turn: number };
  private lastWorkerCall?: string;
  private lastModelMessages?: AgentHistoryMessage[];
  private readonly trajectory?: ExternalAgentTrajectory;
  private cancelRequest?: Promise<boolean>;
  private submitted?: { externalId: string; attempt?: number };
  private readonly claimant = randomUUID();
  private readonly receipts = new Map<string, { ok: boolean; content: string }>();
  /** Every tool name a model request offered this run (gateway mode only). */
  private readonly modelVisibleTools = new Set<string>();
  private readonly usage = new UsageReporter((event) => this.emit(event));

  constructor(private readonly config: HyperbotAgentConfig, private readonly options: NativeAgentOptions) {
    // Main runs omit maxModelTurns; do not invent a 128 default. Honor an
    // explicit budget when present, still clamped by the Hyperbot safety backstop.
    this.enforcedMaxModelTurns = config.unlimitedModelTurns || options.maxModelTurns === undefined
      ? undefined
      : Math.min(options.maxModelTurns, 1024);
    this.deadlines = new RunDeadlines(options.runTimeoutMs ?? 0, options.runIdleTimeoutMs ?? 0, () => this.abort());
    if (config.mode === "gateway") this.trajectory = new ExternalAgentTrajectory(options, "hyperbot");
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  beginExternalWait(): () => void { return this.deadlines.beginWait(); }

  abort(): void {
    this.controller.abort();
  }

  async prompt(text: string): Promise<void> { await this.execute(text); }

  private emit(event: AgentEvent): void {
    const evidence = this.trajectory?.evidence(event);
    for (const listener of this.listeners) listener(evidence ? { ...event, evidence } : event);
  }

  private settleResponse(): void {
    if (!this.response) return;
    this.emit({ type: "response_settled", responseId: this.response.id, turn: this.response.turn });
  }

  private beginResponse(id: string): void {
    this.response = { id, turn: (this.response?.turn ?? 0) + 1 };
    this.emit({ type: "turn_start" });
    this.emit({ type: "response_start", responseId: id, turn: this.response.turn });
  }

  async execute(text: string): ReturnType<NativeAgentHandle["execute"]> {
    if (this.started) throw new Error("Agent handle has already been executed");
    this.started = true;
    const signal = this.controller.signal;
    signal.throwIfAborted();
    if (this.config.mode === "fixed" && this.options.config.model !== this.config.model) {
      throw new Error("Select the ScienceDiscovery model configured for the Hyperbot fixed route");
    }
    if (this.config.mode === "fixed" && this.options.config.apiProtocol && this.options.config.apiProtocol !== "openai-chat-completions") {
      throw new Error("A Hyperbot fixed route requires an OpenAI Chat Completions model");
    }
    const identities = this.options.versioning;
    if (!identities) throw new Error("Hyperbot requires a ScienceDiscovery request and trajectory ID");
    if (this.enforcedMaxModelTurns !== undefined && (!Number.isSafeInteger(this.enforcedMaxModelTurns) || this.enforcedMaxModelTurns < 0)) throw new Error("Invalid Hyperbot model budget");
    const nativeWebTools = this.config.toolCatalog && (this.options.webFetch || this.options.webSearch)
      ? await hyperbotWebTools(this.config)
      : undefined;
    const tools = this.config.toolCatalog ? await prepareHyperbotTools(
      this.options, signal, (event) => this.emit(event), this.trajectory, nativeWebTools,
      // Only the gateway sees each model request. A fixed route trusts Hyperbot's own rail.
      this.config.mode === "gateway" ? (name: string) => this.modelVisibleTools.has(name) : undefined,
    ) : undefined;
    try { return await this.executeRun(text, identities, tools); }
    finally {
      try {
        if (this.trajectory) {
          const draining = this.trajectory.finish().catch(() => console.warn("[hyperbot-agent] could not commit the trajectory"));
          await waitForRecording(draining, signal).catch(() => undefined);
        }
      } finally { await tools?.dispose(); }
    }
  }

  private async executeRun(text: string, identities: NonNullable<NativeAgentOptions["versioning"]>, tools?: ToolScope) {
    const signal = this.controller.signal;
    const hostedTools = new Set(tools?.catalog.map(tool => tool.name));
    const nativeCalls = new Map<string, NativeToolCall>();
    const projectedTools = new Map<string, "running" | "terminal">();
    const finishNativeTool = ({ callId, name, status }: NativeToolCompletion, output?: string) => {
      this.emit({ type: "tool_execution_end", toolCallId: callId, toolName: name, isError: status !== "complete",
        result: { content: output ? [{ type: "text", text: output }] : [], details: { hyperbotStatus: status } } });
    };
    const publishNativeTool = (event: JsonObject) => {
      const { name, callId, modelToolCallId, status } = event;
      if (typeof name !== "string" || typeof callId !== "string" || typeof status !== "string" || hostedTools.has(name)) return;
      const terminal = ["complete", "failed", "denied", "unknown"].includes(status);
      if (status !== "executing" && !terminal || projectedTools.get(callId) === "terminal") return;
      const call = typeof modelToolCallId === "string" ? nativeCalls.get(modelToolCallId) : undefined;
      // Hyperbot loads Skills natively, so this call never reaches the SD
      // registry. Record it so create_skill's "read skill-creator first" guard
      // sees the same load on this backend.
      if (name === "read_skill" && typeof call?.args.name === "string" && call.args.name) {
        tools?.markNativeSkillLoaded(call.args.name);
      }
      if (!projectedTools.has(callId)) {
        this.emit({ type: "tool_execution_start", toolCallId: callId, toolName: name, args: call?.args ?? {} });
        projectedTools.set(callId, "running");
      }
      if (terminal) {
        projectedTools.set(callId, "terminal");
        const completion = { callId, name, status };
        // Hyperbot's SSE carries status only. The Worker sends the actual tool
        // reply in its next model request, which can arrive before or after SSE.
        if (call && call.output === undefined) {
          call.completion = completion;
        } else {
          finishNativeTool(completion, call?.output);
          if (typeof modelToolCallId === "string") nativeCalls.delete(modelToolCallId);
        }
      }
    };
    const priorHistory = this.options.gatewayHistory ?? [];
    const replay = readHistory(priorHistory);
    const history = this.config.mode === "gateway" ? hostedHistory(replay) : replay;
    const modelPolicy = resolveModelClientPolicy();
    // Prefer the run's resolved facts, then the installed catalog (so a
    // packaged build that finally ships models-dev.json still wins even if a
    // caller forgot to copy contextWindow onto AgentConfig), and only then the
    // historical 131072 hard fallback that produced nativeWindowTokens=114688.
    const contextWindow = this.options.config.contextWindow
      ?? lookupModelCatalog(this.options.config.model)?.contextWindow
      ?? 131_072;
    if (this.config.mode === "gateway") {
      modelPolicy.maxTokens = Math.min(modelPolicy.maxTokens, Math.max(1, Math.floor(contextWindow / 4)));
    }
    const windowTokens = this.config.mode === "gateway" ? Math.max(1, contextWindow - modelPolicy.maxTokens) : undefined;
    // Keep protectedInstructions free of the per-turn run contract so the system/tools
    // prefix stays cacheable across user messages (same idea as JiuwenSwarm systemPromptTail).
    const protectedInstructions = tools?.systemPrompt ?? (this.options.workflowInstructions ?? "");
    const systemPromptTail = tools?.systemPromptTail
      ?? (this.options.runContract ? formatRunContract(this.options.runContract) : undefined);
    // Hyperbot carries both in the same user message. A fresh child receives
    // its brief as the run contract; a continuation also needs its new input.
    const duplicatesContract = this.options.contextScope === "subagent" && text === this.options.runContract;
    const submittedInput = systemPromptTail
      ? (duplicatesContract ? systemPromptTail : `${text}\n\n${systemPromptTail}`)
      : text;
    if (!text.trim() || submittedInput.length > 64_000 || protectedInstructions.length > 96_000
      || history.some(({ input, output }) => input.length > 64_000 || output.length > 64_000)) {
      throw new Error("This run exceeds Hyperbot's text or history limits");
    }
    const externalId = `sd-${sha256([this.options.sessionId, identities.trajectoryId, identities.requestExecutionId])}`;
    const revision = sha256([history, protectedInstructions, windowTokens]);
    const input = {
      version: 1, externalId, input: submittedInput, modelRoute: this.config.modelRoute,
      ...(this.config.mode === "gateway" && { model: { id: this.options.config.model, acceptsImages: true } }),
      ...(tools && { toolCatalog: this.config.toolCatalog }),
      context: { revision, history, ...(protectedInstructions && { protectedInstructions }), ...(windowTokens && { windowTokens }) },
      ...(this.enforcedMaxModelTurns !== undefined ? { budget: { maxModelCalls: this.enforcedMaxModelTurns } } : {}),
    };
    const execution = JSON.stringify(input);
    if (Buffer.byteLength(execution) > (windowTokens ? 2 * 1024 * 1024 : 192 * 1024)) throw new Error("This run exceeds Hyperbot's context size limit");
    const body = tools ? JSON.stringify({ ...input, tools: tools.catalog }) : execution;
    if (tools && Buffer.byteLength(body) > 2 * 1024 * 1024) throw new Error("This run exceeds Hyperbot's submission size limit");
    this.deadlines.start();
    let unregisterGateway: (() => void) | undefined;
    let modelGatewayFailure: string | undefined;
    let taskModelTurns = 0;
    let streamedResponseId: string | undefined;
    let streamedText = "";
    let releaseOwnership: Awaited<ReturnType<typeof trackHyperbotRun>> | undefined;
    let terminal = false;
    let toolFailure: unknown;
    try {
      if (this.config.mode === "gateway") {
        const endpoint = modelEndpointFor(this.options);
        const trajectory = this.trajectory!;
        await trajectory.start({ executor: "hyperbot", model: { model: endpoint.model, apiProtocol: endpoint.apiProtocol,
          apiVariant: endpoint.apiVariant }, tools: tools?.catalog ?? [] })
          .catch(() => console.warn("[hyperbot-agent] could not initialize the trajectory"));
        // Hyperbot has no Swarm output-recovery boundary, so recoversWithheldCalls
        // stays false (a soft withhold would be taken as a final answer). Truncated
        // tool-arg turns are retried inside the gateway via recoverTruncatedTurns.
        unregisterGateway = registerHyperbotModelGateway(externalId, this.config.gatewayToken, endpoint, modelPolicy,
          signal, { progress: () => this.deadlines.progress(), agentCoreCompaction: true, recoversWithheldCalls: false,
            recoverTruncatedTurns: true,
            beforeTurn: () => {
              taskModelTurns += 1;
              modelGatewayFailure = undefined;
            },
            onTextDelta: (delta) => {
              if (!this.response) return;
              streamedResponseId = this.response.id;
              streamedText += delta;
              this.emit({ type: "message_update", assistantMessageEvent: {
                type: "text_delta", responseId: this.response.id, delta,
              } });
            },
            onThinkingDelta: (delta) => {
              if (this.response) this.emit({ type: "message_update", assistantMessageEvent: {
                type: "thinking_delta", responseId: this.response.id, delta,
              } });
            },
            onFailure: (message) => { modelGatewayFailure = message; },
            // Counts describe the final visible tools[] and system prompt of this
            // gateway attempt; the deferred and already-disclosed sets come from
            // the run's catalog because this path has no exposeTools bridge.
            onRequest: ({ tools: visible, systemPrompt, responseId }) => this.emit({
              type: "model_input",
              metrics: measureModelInput(systemPrompt, visible, tools?.deferredNames() ?? new Set<string>(),
                tools?.skillCount ?? 0, responseId, tools?.disclosedNames() ?? new Set<string>()),
            }),
            onUsage: (usage) => this.usage.record(usage),
          }, {
            request: async (request) => {
              // Remember what the model was offered: a deferred tool may run only after that.
              for (const tool of request.tools) this.modelVisibleTools.add(tool.name);
              for (const message of request.history) {
                if (message.role !== "tool" || typeof message.tool_call_id !== "string" || typeof message.content !== "string") continue;
                const call = nativeCalls.get(message.tool_call_id);
                if (!call || call.output !== undefined) continue;
                call.output = message.content;
                // Hyperbot owns the fetch, so mirror the page body into the
                // memory graph the citation chain reads. Record once, as soon as
                // the Worker's reply reaches the next model request.
                if (!call.recorded) {
                  call.recorded = true;
                  const record = this.options.recordWebResult;
                  const result = hyperbotFetchResult(call.name, call.args, call.output);
                  if (record && result) void record(message.tool_call_id, result).catch(() => undefined);
                }
                // The Worker reports a native read_skill result in the next model
                // request. Record the load here even when the SSE stream carried
                // no state event for it.
                if (call.name === "read_skill" && typeof call.args.name === "string" && call.args.name) {
                  tools?.markNativeSkillLoaded(call.args.name);
                }
                if (call.completion) {
                  finishNativeTool(call.completion, call.output);
                  nativeCalls.delete(message.tool_call_id);
                }
              }
              this.settleResponse();
              this.lastModelMessages = undefined;
              try { await trajectory.modelRequest(request); }
              finally {
                if (request.call && !signal.aborted) {
                  this.beginResponse(request.call.responseId);
                  streamedResponseId = request.call.responseId;
                  streamedText = "";
                }
              }
            },
            completed: async (turn, history, call, thinking) => {
              if (!turn.truncated) {
                for (const tool of turn.toolCalls) {
                  if (!hostedTools.has(tool.name)) nativeCalls.set(tool.id, { args: tool.args, name: tool.name });
                }
              }
              // A length finish is a valid provider response. Hyperbot may fail the
              // execution after reading it, without a gateway exception to report.
              if (turn.truncated) {
                const output = turn.usage ? `, output_tokens=${turn.usage.outputTokens}` : "";
                modelGatewayFailure = `The model reached its output limit before completing the response (finish_reason=length${output}).`;
              }
              if (thinking && call) this.emit({ type: "message_update",
                assistantMessageEvent: { type: "thinking_delta", responseId: call.responseId, delta: thinking } });
              const current = history.findLastIndex((message) => message.role === "user" && message.content === text);
              if (!turn.truncated && !turn.toolCalls.length && current >= 0) {
                this.lastModelMessages = [...priorHistory, ...history.slice(current), turn.assistantMessage];
              }
              await trajectory.modelCompleted(turn, history, call);
            },
          }, this.options.resolveModelToken);
      }
      // Let the submission settle before cancellation. The external ID is available
      // even when a transport error hides an accepted receipt.
      releaseOwnership = await trackHyperbotRun(this.options.config.dataDir, this.config, externalId);
      this.submitted = { externalId };
      const base = `v1/host-executions/${externalId}`;
      const submitted = await this.submit(externalId, body, signal);
      this.submitted.attempt = submitted.attempt;
      if (submitted.attempt !== 0) throw new Error("Hyperbot execution was replaced by a newer attempt");
      signal.throwIfAborted();
      this.deadlines.progress();
      let cursor = 0;
      const activeTools = new Set<Promise<void>>();
      const reconnect = new HyperbotReconnect(signal);
      let settled = submitted;
      let sawTerminal = terminalStates.has(submitted.state);
      for (;;) {
        try {
          for await (const event of readEvents(await this.request(`${base}/events`, { signal,
            headers: { accept: "text/event-stream", "last-event-id": String(cursor) } }, true))) {
            const attempt = event.attempt;
            if (event.runId !== submitted.id || typeof event.id !== "number" || !Number.isSafeInteger(event.id)
              || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0 || attempt > submitted.attempt) {
              throw new Error("Invalid Hyperbot execution event");
            }
            if (event.id <= cursor) continue;
            if (attempt < submitted.attempt) { cursor = event.id; continue; }
            this.deadlines.progress();
            if (event.type === "run.state_changed" && typeof event.state === "string") sawTerminal ||= terminalStates.has(event.state);
            if (event.type === "tool.waiting") {
              const wait = object(event.wait);
              if (!tools || wait.requiresClaim !== true || typeof wait.callId !== "string" || !reference.test(wait.callId)) {
                throw new Error("Hyperbot paused for a capability outside the ScienceDiscovery execution catalog");
              }
              // Keep consuming the ordered event stream while one host tool is
              // waiting for user approval. A Worker can emit sibling waits in
              // the same turn; serially awaiting here hides every later card.
              const running = this.runTool(base, wait.callId, tools).catch((error: unknown) => {
                toolFailure ??= error;
                this.controller.abort();
              });
              activeTools.add(running);
              void running.finally(() => activeTools.delete(running));
            } else if (event.type === "tool.state_changed") {
              if (!tools) throw new Error("Enable the ScienceDiscovery Hyperbot tool catalog to handle host tool requests");
              publishNativeTool(event);
            } else {
              this.projectEvent(event);
            }
            cursor = event.id;
            reconnect.reset();
          }
          if (activeTools.size) await Promise.all(activeTools);
          if (toolFailure !== undefined) throw toolFailure;
          settled = decodeExecution(await (await this.request(base, { signal })).json(), externalId);
          reconnect.reset();
        } catch (error) {
          await reconnect.wait(error);
          continue;
        }
        if (settled.id !== submitted.id || settled.attempt !== submitted.attempt) throw new Error("Hyperbot returned a different execution attempt");
        if (sawTerminal && terminalStates.has(settled.state)) { terminal = true; break; }
        if (settled.state === "waiting_user") {
          await this.bridgeWaitingUser(settled.id, signal);
          continue;
        }
        if (settled.state === "waiting_child" || settled.state === "waiting_computer") {
          throw new Error(unsupportedPauseMessage(settled.state));
        }
        await delay(120, undefined, { signal });
      }
      if (settled.state !== "succeeded" || !settled.output) {
        if (!modelGatewayFailure && this.enforcedMaxModelTurns !== undefined && taskModelTurns >= this.enforcedMaxModelTurns) {
          throw new Error(`Agent exceeded maxTurns=${this.enforcedMaxModelTurns}`);
        }
        throw new Error(modelGatewayFailure ?? `Hyperbot execution ended with ${settled.error ?? settled.state}`);
      }
      // Gateway-internal recovery may still leave a truncated final turn. Do not
      // treat Hyperbot "succeeded" as delivered research when the last model
      // response hit the output limit without executable tool calls.
      if (modelGatewayFailure) throw new Error(modelGatewayFailure);
      if (!this.response && this.lastWorkerCall) this.beginResponse(this.lastWorkerCall);
      if (!this.response) throw new Error("Hyperbot completed without a matching model invocation");
      const finalDelta = this.response.id === streamedResponseId && settled.output.startsWith(streamedText)
        ? settled.output.slice(streamedText.length) : settled.output;
      if (finalDelta) this.emit({ type: "message_update", assistantMessageEvent: {
        type: "text_delta", responseId: this.response.id, delta: finalDelta,
      } });
      if (this.lastModelMessages) return { finalMessages: this.lastModelMessages };
      return { finalMessages: [
        ...(this.options.gatewayHistory ?? []), { role: "user", content: text },
        ...(tools?.transcript ?? []), { role: "assistant", content: settled.output },
      ] };
    } catch (error) {
      if (!terminal) terminal = await this.cancel() ?? false;
      throw this.deadlines.expired ? this.deadlines.error() : toolFailure ?? error;
    } finally {
      unregisterGateway?.();
      this.deadlines.stop();
      // Cancellation or failure can prevent the next model request entirely.
      for (const { completion, output } of nativeCalls.values()) {
        if (completion) finishNativeTool(completion, output);
      }
      // Host stores subagent.usage / card tokens from the whole-loop `usage` event.
      this.usage.finish();
      this.settleResponse();
      await releaseOwnership?.(terminal).catch(() => console.warn("[hyperbot-agent] could not retire execution recovery marker"));
    }
  }

  private async retryIdempotent<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const reconnect = new HyperbotReconnect(signal);
    for (;;) {
      signal.throwIfAborted();
      try {
        return await operation();
      } catch (error) { await reconnect.wait(error); }
    }
  }

  private submit(externalId: string, body: string, signal: AbortSignal) {
    return this.retryIdempotent(signal, async () => {
      // Keep the bytes and idempotency key stable after an ambiguous acknowledgement.
      const response = await this.request("v1/host-executions", { method: "POST", body });
      return decodeExecution(await response.json(), externalId);
    });
  }

  private async runTool(base: string, callId: string, tools: ToolScope): Promise<void> {
    const url = `${base}/tools/${callId}`;
    const signal = this.controller.signal;
    const endWait = this.deadlines.beginWait();
    try {
      let result = this.receipts.get(callId);
      if (!result) {
        const claim = JSON.stringify({ claimant: this.claimant });
        const invocation = await this.retryIdempotent(signal, async () => {
          const response = await this.request(`${url}/claim`, { method: "POST", signal, body: claim });
          return object(await response.json());
        });
        if (invocation.callId !== callId || typeof invocation.name !== "string" || typeof invocation.modelToolCallId !== "string") {
          throw new Error("Invalid claimed Hyperbot tool invocation");
        }
        try {
          result = await tools.execute({ callId, name: invocation.name, modelToolCallId: invocation.modelToolCallId,
            parameters: object(invocation.parameters) });
        } catch {
          signal.throwIfAborted();
          result = { ok: false, content: "ScienceDiscovery tool execution could not be confirmed. Inspect its state before attempting it again." };
        }
        if (Buffer.byteLength(result.content) > 128_000) {
          result = { ok: result.ok, content: "The result exceeds Hyperbot's result limit. Inspect the retained ScienceDiscovery tool output." };
        }
        this.receipts.set(callId, result);
      }
      // Hyperbot acknowledges the same claimant and result again after a
      // lost response. Retry only the receipt, outside the tool execution.
      const receipt = JSON.stringify({ ...result, claimant: this.claimant });
      await this.retryIdempotent(signal, async () => {
        const response = await this.request(`${url}/resolve`, { method: "POST", signal, body: receipt });
        await response.body?.cancel();
      });
      this.receipts.delete(callId);
    } finally { endWait(); }
  }

  private projectEvent(event: JsonObject): void {
    if (event.purpose !== "agent") return;
    if (event.type === "model.call_started" && typeof event.callId === "string") {
      if (event.modelId !== this.options.config.model) throw new Error("Hyperbot reported a model outside the configured ScienceDiscovery route");
      this.lastWorkerCall = event.callId;
      if (this.config.mode === "fixed") {
        this.settleResponse();
        this.beginResponse(event.callId);
      }
    } else if (event.type === "model.usage_reported" && this.config.mode === "fixed") {
      const usage = object(event.usage);
      if (usage.status === "known" && typeof usage.inputTokens === "number" && typeof usage.outputTokens === "number"
        && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0
        && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0) {
        const cacheRead = usage.cacheReadTokens ?? usage.cache_read_tokens ?? usage.cached_tokens;
        const cacheWrite = usage.cacheWriteTokens ?? usage.cache_write_tokens;
        this.usage.record({
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.inputTokens + usage.outputTokens,
          ...(typeof cacheRead === "number" && Number.isSafeInteger(cacheRead) && cacheRead >= 0 ? { cacheReadTokens: cacheRead } : {}),
          ...(typeof cacheWrite === "number" && Number.isSafeInteger(cacheWrite) && cacheWrite >= 0 ? { cacheWriteTokens: cacheWrite } : {}),
        });
      }
    }
  }

  /** Bridge Hyperbot waiting_user approvals (memory / ask_user) through SD permission cards. */
  private async bridgeWaitingUser(runId: string, signal: AbortSignal): Promise<void> {
    const ownerToken = this.config.ownerToken;
    if (!ownerToken) {
      throw new Error("Hyperbot is waiting for owner approval, but SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN is not configured");
    }
    const ask = this.options.requestApproval;
    if (!ask) {
      throw new Error("Hyperbot is waiting for owner approval, but ScienceDiscovery has no approval bridge for this run");
    }
    const response = await this.request(`v1/actions?runId=${encodeURIComponent(runId)}`, { signal }, false, ownerToken);
    const listed = await response.json();
    if (!Array.isArray(listed)) throw new Error("Invalid Hyperbot action list");
    const pending = listed.map(decodeAction).filter((action) => action.status === "pending");
    if (!pending.length) {
      // The projection can lag the action inbox by a tick; wait briefly then retry the outer loop.
      await delay(120, undefined, { signal });
      return;
    }
    const endWait = this.deadlines.beginWait();
    try {
      for (const action of pending) {
        signal.throwIfAborted();
        if (action.kind === "approval" && bridgedApprovalTools.has(action.toolName)) {
          const text = typeof action.parameters.text === "string" ? action.parameters.text : undefined;
          const summary = action.toolName === "revise_bot_memory"
            ? "Approve revising Hyperbot Bot memory"
            : "Approve saving Hyperbot Bot memory";
          const decision = await ask({
            description: { kind: "tool-call", toolName: action.toolName, ...(text ? { detail: text } : {}) },
            resource: `hyperbot:${action.toolName}`,
            summary,
            toolCallId: action.id,
          }, signal);
          const resolution = decision === "deny" ? "deny" : "approve";
          const resolved = await this.request(`v1/actions/${encodeURIComponent(action.id)}/resolve`, {
            method: "POST", signal, body: JSON.stringify({ decision: resolution }),
          }, false, ownerToken);
          await resolved.body?.cancel();
          continue;
        }
        if (action.kind === "clarification" && bridgedClarificationTools.has(action.toolName)) {
          const question = typeof action.parameters.question === "string" ? action.parameters.question : "Hyperbot asked a question";
          throw new Error(
            `Hyperbot asked the user a question via ask_user ("${question.slice(0, 200)}"). `
            + "ScienceDiscovery cannot collect a free-text answer on this card yet — reply in chat instead, or disable ask_user on the Bot.",
          );
        }
        throw new Error(
          `Hyperbot paused for ${action.toolName} (${action.kind}), which ScienceDiscovery cannot bridge`,
        );
      }
    } finally {
      endWait();
    }
  }

  private async request(path: string, init: RequestInit, stream = false, bearer = this.config.token): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${bearer}`);
    if (init.body) headers.set("content-type", "application/json");
    const timeout = new AbortController();
    const timer = stream ? setTimeout(() => timeout.abort(new DOMException("Hyperbot connection timed out", "TimeoutError")), requestTimeoutMs) : undefined;
    timer?.unref();
    const deadline = stream ? timeout.signal : AbortSignal.timeout(requestTimeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    try {
      const response = await fetch(new URL(path, this.config.url), { ...init, signal, headers, redirect: "error" });
      if (!response.ok) {
        const payload = await response.json().catch(() => undefined) as { error?: unknown } | undefined;
        const code = typeof payload?.error === "string" && reference.test(payload.error) ? payload.error : "request_failed";
        throw new HyperbotHttpError(response.status, code);
      }
      return response;
    } finally { clearTimeout(timer); }
  }

  private cancel(): Promise<boolean> | undefined {
    if (!this.submitted) return undefined;
    if (this.submitted.attempt && this.submitted.attempt > 0) return Promise.resolve(true);
    return this.cancelRequest ??= this.cancelSubmitted(this.submitted);
  }

  private async cancelSubmitted({ externalId, attempt }: { externalId: string; attempt?: number }): Promise<boolean> {
    const signal = AbortSignal.timeout(5_000);
    const reconnect = new HyperbotReconnect(signal);
    try {
      for (;;) {
        try {
          const response = await this.request(`v1/host-executions/${externalId}/cancel`, {
            method: "POST", body: JSON.stringify({ expectedAttempt: attempt ?? 0 }), signal,
          });
          const result = decodeExecution(await response.json(), externalId);
          return terminalStates.has(result.state);
        } catch (error) {
          if (error instanceof HyperbotHttpError && error.status === 409 && error.code === "run_attempt_changed") return true;
          await reconnect.wait(error);
        }
      }
    } catch { return false; }
  }
}
