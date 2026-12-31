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

import { HyperbotClient, HyperbotHttpError } from "@hyperbot/sdk";
import type { HostExecutionRequest } from "@hyperbot/contracts";
import type { ExternalWebResult } from "@sciencediscovery/data-source";
import { resolveContextBudget } from "@sciencediscovery/context";
import { resolveModelClientPolicy } from "@sciencediscovery/model";
import type { AgentEvent, AgentHistoryMessage } from "@sciencediscovery/orchestration";
import { isFatalToolError, lookupModelCatalog } from "@sciencediscovery/schema";
import type { ExternalPermissionWait } from "@sciencediscovery/schema";

import { formatRunContract, modelEndpointFor, type NativeAgentHandle, type NativeAgentOptions } from "../native-agent/index.js";
import { measureModelInput } from "./capability-observations.js";
import { ExternalAgentTrajectory } from "./external-agent-trajectory.js";
import { registerHyperbotModelGateway } from "./hyperbot-model-gateway.js";
import { disabledMcpToolResultFeedback } from "./jiuwenswarm-model-gateway.js";
import { trackHyperbotRun } from "./hyperbot-run-recovery.js";
import { prepareHyperbotTools } from "./hyperbot-tools.js";
import { waitForRecording } from "./recording-wait.js";
import { RunDeadlines } from "./run-deadlines.js";
import { sdPerfApi, sdPerfApiMark } from "./sd-perf.js";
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
/** How often a paused execution is first re-read while its host tools are pending. */
const hostWaitPollMs = 500;
/** The longest a pending host tool goes without an execution read. */
const maxHostWaitPollMs = 5_000;
/** How often a waiting Bot action is re-read while its card is open. */
const actionPausePollMs = 1_000;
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

const OFFLOAD_FOOTER_RE = /\n\[Hyperbot offloaded the remainder of this read-only[\s\S]*$/u;
const NON_RECORDABLE_FETCH_STATUS_RE = /^\{\s*"status"\s*:\s*"(?:unavailable|error|failed|invalid_url|invalid_request|retrieval_budget_exhausted)"/u;

/** The page body inside one Hyperbot page receipt, read raw, wrapped, or offloaded. */
function pageReceiptText(output: string): string | undefined {
  let value: unknown;
  try { value = JSON.parse(output); } catch { value = undefined; }
  if (value && typeof value === "object") {
    const receipt = value as { status?: unknown; text?: unknown; preview?: unknown; untrustedPage?: unknown };
    if (receipt.status === "offloaded" && typeof receipt.preview === "string" && receipt.preview.trim()) {
      return pageReceiptText(receipt.preview);
    }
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
  // Hyperbot's window-pressure stub can prune the middle and append an offload
  // footer to an oversized read-only `fetch_webpage` reply, making it non-JSON.
  const stripped = output.replace(OFFLOAD_FOOTER_RE, "");
  if (stripped === output) return undefined;
  const trimmed = stripped.trimStart();
  if (!trimmed.startsWith("{") || NON_RECORDABLE_FETCH_STATUS_RE.test(trimmed)) return undefined;
  const direct = truncatedJsonString(stripped, "untrustedPage", "text");
  if (direct) return direct;
  const wrapped = truncatedJsonString(stripped, "status", "text");
  return wrapped && !NON_RECORDABLE_FETCH_STATUS_RE.test(wrapped.trimStart())
    ? truncatedJsonString(wrapped, "untrustedPage", "text")
    : undefined;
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
    const client = new HyperbotClient(config.url.href, config.token, { fetch: fetcher, requestTimeoutMs: 3_000 });
    const tools = await client.listBotTools(config.botId);
    if (!Array.isArray(tools)) {
      console.warn(`[hyperbot-agent] could not read the Bot's native web tools (botId=${config.botId}): invalid response`);
      return new Set();
    }
    return new Set(tools.flatMap(tool => {
      const row = object(tool);
      return row?.enabled === true && typeof row.name === "string" ? [row.name] : [];
    }));
  } catch (error) {
    // Falling back to the product web tools is correct, but a silent empty set
    // would hide a rejected token or an unreachable Hyperbot service.
    console.warn(`[hyperbot-agent] could not read the Bot's native web tools (botId=${config.botId}): ${error instanceof Error ? error.message : "unknown error"}`);
    return new Set();
  }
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

/** Read message text without rejecting non-text parts while locating a turn boundary. */
function historyContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (!part || typeof part !== "object") return "";
    const record = part as JsonObject;
    return record.type === "text" && typeof record.text === "string" ? record.text : "";
  }).join("\n");
}

const hyperbotDispatchHeader = /^【本次执行】/u;
const hyperbotRunContractOpen = "<run_contract>";
const hyperbotRunContractMarker = "Runtime-preserved request/task contract";

/** Hyperbot wraps submitted input in internal user messages; they are not conversation history. */
function isHyperbotInternalWrapper(message: AgentHistoryMessage): boolean {
  if (message.role !== "user") return false;
  const text = historyContentText(message.content).trimStart();
  return hyperbotDispatchHeader.test(text)
    || text.startsWith(hyperbotRunContractOpen)
    || (text.includes(hyperbotRunContractOpen) && text.includes(hyperbotRunContractMarker));
}

function sameHistoryMessage(left: AgentHistoryMessage, right: AgentHistoryMessage): boolean {
  const signature = (message: AgentHistoryMessage) => {
    const record = message as Record<string, unknown>;
    return JSON.stringify({
      role: record.role ?? null,
      content: record.content ?? null,
      ...(record.tool_call_id === undefined ? {} : { tool_call_id: record.tool_call_id }),
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(record.tool_calls === undefined ? {} : { tool_calls: record.tool_calls }),
    });
  };
  return signature(left) === signature(right);
}

/**
 * Locate the first message of this run's turn inside the Hyperbot model request.
 *
 * Hyperbot replays the prior history prefix and then appends the current turn's
 * internal dispatch/run-contract wrappers. Repeating the same user text makes a
 * raw-text search match an older turn, so anchor on the prior-history prefix
 * first and only fall back to wrapper or last raw-text positions when the host
 * reformatted the replay.
 */
function currentTurnBoundary(
  history: readonly AgentHistoryMessage[],
  priorHistory: readonly AgentHistoryMessage[],
  text: string,
  submittedInput: string,
): number {
  if (!priorHistory.length) return 0;
  if (history.length >= priorHistory.length
    && priorHistory.every((message, index) => sameHistoryMessage(history[index]!, message))) {
    return priorHistory.length;
  }
  // The host receives hosted turns, not the original tool transcript, so it
  // may replay each prior turn as a flattened user/assistant pair.
  const flattened = hostedHistory(readHistory([...priorHistory])).flatMap((turn) => [
    { role: "user", content: turn.input } as AgentHistoryMessage,
    { role: "assistant", content: turn.output } as AgentHistoryMessage,
  ]);
  if (flattened.length && history.length >= flattened.length
    && flattened.every((message, index) => sameHistoryMessage(history[index]!, message))) {
    return flattened.length;
  }
  let wrapperIndex = -1;
  for (let index = 0; index < history.length; index += 1) {
    if (isHyperbotInternalWrapper(history[index]!)) wrapperIndex = index;
  }
  if (wrapperIndex >= 0) {
    while (wrapperIndex > 0 && isHyperbotInternalWrapper(history[wrapperIndex - 1]!)) wrapperIndex -= 1;
    return wrapperIndex;
  }
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]!;
    if (message.role !== "user") continue;
    const content = historyContentText(message.content);
    if (content === text || content === submittedInput
      || content.trim() === text.trim() || content.trim() === submittedInput.trim()) return index;
  }
  return -1;
}

/** Return only the current turn's non-wrapper transcript after its user boundary. */
function currentTurnTranscript(
  history: readonly AgentHistoryMessage[],
  boundary: number,
  text: string,
  submittedInput: string,
): AgentHistoryMessage[] {
  const transcript = history.slice(boundary).filter((message) => !isHyperbotInternalWrapper(message));
  while (transcript.length) {
    const first = transcript[0]!;
    if (first.role !== "user") break;
    const content = historyContentText(first.content);
    if (content === text || content === submittedInput
      || content.trim() === text.trim() || content.trim() === submittedInput.trim()) {
      transcript.shift();
      continue;
    }
    break;
  }
  return transcript;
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
      || (error instanceof HyperbotHttpError && error.code !== "invalid_response" && transientStatuses.has(error.status));
    const now = performance.now();
    this.failedSince ??= now;
    if (!transient || now - this.failedSince >= reconnectWindowMs) throw error;
    await delay(this.delayMs, undefined, { signal: this.signal });
    this.delayMs = Math.min(this.delayMs * 2, 1_000);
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
  /** The pause Hyperbot ends this action at, when it states one. */
  expiresAt?: string;
};

function decodeAction(value: unknown): HyperbotAction {
  const row = object(value);
  if (typeof row.id !== "string" || !reference.test(row.id)
    || typeof row.kind !== "string" || typeof row.toolName !== "string" || typeof row.status !== "string") {
    throw new Error("Invalid Hyperbot action");
  }
  const expiresAt = typeof row.expiresAt === "string" && Number.isFinite(Date.parse(row.expiresAt)) ? row.expiresAt : undefined;
  return { id: row.id, kind: row.kind, toolName: row.toolName, status: row.status, parameters: object(row.parameters ?? {}),
    ...(expiresAt ? { expiresAt } : {}) };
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
  private readonly client: HyperbotClient;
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
  /** The pauses this agent opened, so only its own waits are closed here. */
  private readonly approvalWaits = new Map<string, ExternalPermissionWait>();

  constructor(private readonly config: HyperbotAgentConfig, private readonly options: NativeAgentOptions) {
    this.client = new HyperbotClient(config.url.href, config.token, { requestTimeoutMs });
    // Main runs omit maxModelTurns; do not invent a 128 default. Honor an
    // explicit budget when present, still clamped by the Hyperbot safety backstop.
    this.enforcedMaxModelTurns = config.unlimitedModelTurns || options.maxModelTurns === undefined
      ? undefined
      : Math.min(options.maxModelTurns, 1024);
    this.deadlines = new RunDeadlines(
      options.runTimeoutMs ?? 0,
      options.runIdleTimeoutMs ?? 0,
      () => this.abort(),
      (paused) => options.onIdleDeadlinePaused?.(paused),
    );
    if (config.mode === "gateway") this.trajectory = new ExternalAgentTrajectory(options, "hyperbot");
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  beginExternalWait(): () => void { return this.deadlines.beginWait(); }

  /**
   * Publish the Hyperbot pause a ScienceDiscovery approval answers (#2516).
   *
   * `expiresAt` bounds the card and the wait that follows it; `checkClosed`
   * re-reads Hyperbot at the decision boundary, so a decision that raced the
   * pause's end cannot execute the tool. The record is registered before the
   * card is asked for and withdrawn when the host tool settles.
   */
  private openApprovalWait(
    callId: string,
    expiresAt: string | undefined,
    checkClosed?: () => Promise<string | undefined>,
  ): ExternalPermissionWait {
    const entry: ExternalPermissionWait = {
      ...(expiresAt && Number.isFinite(Date.parse(expiresAt)) ? { expiresAt } : {}),
      ...(checkClosed ? { checkClosed } : {}),
    };
    this.approvalWaits.set(callId, entry);
    this.options.externalApprovalWaits?.set(callId, entry);
    return entry;
  }

  private closeApprovalWait(callId: string): void {
    this.approvalWaits.delete(callId);
    this.options.externalApprovalWaits?.delete(callId);
  }

  /** Hyperbot ended its paused run: every card waiting on it must expire. */
  private closeApprovalWaits(reason: string): void {
    for (const entry of this.approvalWaits.values()) entry.closedReason ??= reason;
  }

  /**
   * Hyperbot's expire sweep can lag the pause timestamps it issued, so a pause
   * whose own deadline has passed is closed even when a read still reports it
   * (#2516 review).
   */
  private pauseExpired(entry: ExternalPermissionWait): string | undefined {
    const expiresAt = entry.expiresAt ? Date.parse(entry.expiresAt) : Number.NaN;
    return Number.isFinite(expiresAt) && expiresAt <= Date.now() ? "action_expired" : undefined;
  }

  /** Mark every card whose executor pause is past its own deadline. */
  private closeExpiredApprovalWaits(): void {
    for (const entry of this.approvalWaits.values()) entry.closedReason ??= this.pauseExpired(entry);
  }

  /**
   * Why the host execution has already closed paused tool waits, if it has.
   *
   * The run state is authoritative. When the execution still reports waits, at
   * least one watched call must be among them; an older host that reports none
   * leaves the question open rather than claiming a closure it never stated.
   */
  private hostWaitClosure(view: JsonObject, externalId: string, callIds: ReadonlySet<string>): string | undefined {
    const execution = decodeExecution(view, externalId);
    if (terminalStates.has(execution.state)) {
      return execution.error === "action_expired" ? "action_expired" : "host_tool_wait_closed";
    }
    if (!callIds.size) return undefined;
    const reported = [view.wait, ...(Array.isArray(view.waits) ? view.waits : [])]
      .filter((wait): wait is JsonObject => Boolean(wait && typeof wait === "object"));
    if (!reported.length) return undefined;
    const open = new Set(reported.flatMap((wait) => typeof wait.callId === "string" ? [wait.callId] : []));
    return [...callIds].some((callId) => open.has(callId)) ? undefined : "host_tool_wait_closed";
  }

  /**
   * Wait for pending host tools while watching the execution itself.
   *
   * A host tool can be parked on an approval after Hyperbot already expired or
   * cancelled the paused run, and the event stream can end before this side saw
   * a terminal state. Re-read the execution so the wait is closed instead of
   * blocking the run here until someone answers the card (#2516).
   */
  private async awaitHostTools(
    externalId: string, activeTools: Set<Promise<void>>, activeCalls: ReadonlySet<string>, signal: AbortSignal,
  ): Promise<void> {
    const all = Promise.all(activeTools);
    let settled = false;
    all.then(() => { settled = true; }, () => { settled = true; });
    // A 60-minute pause must not cost one GET every 500 ms: back off to one read
    // every five seconds, which still bounds how late a close is noticed.
    let pollMs = hostWaitPollMs;
    while (!settled) {
      await delay(pollMs, undefined, { signal });
      if (settled) break;
      pollMs = Math.min(pollMs * 2, maxHostWaitPollMs);
      this.closeExpiredApprovalWaits();
      const view = await this.client.getHostExecution(externalId, signal).then(object).catch(() => undefined);
      const closed = view ? this.hostWaitClosure(view, externalId, activeCalls) : undefined;
      if (closed) this.closeApprovalWaits(closed);
    }
    await all;
  }

  /**
   * Keep watching a Bot action while its card waits. The action inbox is
   * Hyperbot's own state for the pause, so a pause it expires or cancels closes
   * the card even before the `expiresAt` deadline would (#2516).
   */
  private async watchActionPause(
    entry: ExternalPermissionWait, check: () => Promise<string | undefined>, stop: AbortSignal,
  ): Promise<void> {
    for (;;) {
      await delay(actionPausePollMs, undefined, { signal: stop }).catch(() => undefined);
      if (stop.aborted) return;
      const closed = await check().catch(() => undefined);
      if (closed) {
        entry.closedReason ??= closed;
        return;
      }
    }
  }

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
    // [SD-PERF] api agent-build enter: first-chat S5.3 (web tool probe,
    // plugin scope, tool registry, prompt assembly, trajectory start, model
    // gateway registration, run ownership tracking). Closed right before
    // submitting the host execution, or in finally when setup throws so
    // no dangling enter survives as a judged hang.
    const sdPerfBuildStarted = Date.now();
    sdPerfApi("agent-build", "enter", 0);
    // [SD-PERF] Hyperbot 路由模式：fixed 不走 SD 网关，模型段（model-dispatch /
    // first-byte / recording-done）不会出现；发一条 mark 让判定层把这些段标
    // skipped 而不是 hang（D1 G4）。gateway 模式不发。
    if (this.config.mode === "fixed") sdPerfApiMark("hyperbot-fixed-route", 0);
    let agentBuildClosed = false;
    const closeAgentBuild = (): void => {
      if (agentBuildClosed) return;
      agentBuildClosed = true;
      sdPerfApi("agent-build", "done", Date.now() - sdPerfBuildStarted);
    };
    try {
      const signal = this.controller.signal;
      signal.throwIfAborted();
      if (this.config.mode === "fixed" && this.options.config.model !== this.config.model) {
        throw new Error("Select the ScienceDiscovery model configured for the Hyperbot fixed route");
      }
      if (this.config.mode === "fixed" && this.options.config.apiProtocol && this.options.config.apiProtocol !== "openai-chat-completions") {
        throw new Error("A Hyperbot fixed route requires an OpenAI Chat Completions model");
      }
      const identities = this.options.versioning;
      if (this.config.mode === "fixed" && this.options.toolPolicy?.allowed != null) {
        throw new Error("Hyperbot tool allowlists require its model gateway; the fixed route cannot enforce native tool restrictions");
      }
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
      try { return await this.executeRun(text, identities, tools, closeAgentBuild); }
      finally {
        try {
          if (this.trajectory) {
            const draining = this.trajectory.finish().catch(() => console.warn("[hyperbot-agent] could not commit the trajectory"));
            await waitForRecording(draining, signal).catch(() => undefined);
          }
        } finally { await tools?.dispose(); }
      }
    } finally {
      closeAgentBuild();
    }
  }

  private async executeRun(text: string, identities: NonNullable<NativeAgentOptions["versioning"]>, tools?: ToolScope, onBuildDone?: () => void) {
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
      if (typeof name !== "string" || typeof callId !== "string" || typeof status !== "string") return;
      // A Deny of a *catalog* tool is decided by the Worker before the bridge,
      // so this is the only place its disposition can be recorded (#2468 F1).
      if (status === "denied") {
        tools?.recordNativeCall({ callId, status, tool: name });
        const denied = typeof modelToolCallId === "string" ? nativeCalls.get(modelToolCallId) : undefined;
        if (denied && typeof denied.args === "object" && denied.args !== null) {
          tools?.recordNativeRejection({ name, parameters: denied.args as Record<string, unknown> });
        }
      }
      if (hostedTools.has(name)) return;
      const terminal = ["complete", "failed", "denied", "unknown"].includes(status);
      if (status !== "executing" && !terminal || projectedTools.get(callId) === "terminal") return;
      const call = typeof modelToolCallId === "string" ? nativeCalls.get(modelToolCallId) : undefined;
      if (!projectedTools.has(callId)) {
        this.emit({ type: "tool_execution_start", toolCallId: callId, toolName: name, args: call?.args ?? {} });
        projectedTools.set(callId, "running");
      }
      if (terminal) {
        projectedTools.set(callId, "terminal");
        // Hyperbot runs some tools itself, so this is the only place their
        // disposition can be recorded (#2468 F1).
        tools?.recordNativeCall({ callId, tool: name, status });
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
    const configuredWindow = this.options.config.contextWindow
      ?? lookupModelCatalog(this.options.config.model)?.contextWindow
      ?? 131_072;
    // Resolve the effective window first (env override > run facts > default)
    // so an environment-shrunk window gets a quarter-window output reserve and
    // the wire output ceiling, host window, budget and revision all derive from
    // the same resolved values.
    let outputReserveTokens = modelPolicy.maxTokens;
    if (this.config.mode === "gateway") {
      const windowProbe = resolveContextBudget(process.env, {
        modelContextTokens: configuredWindow,
        outputReserveTokens: 1,
      });
      const effectiveWindow = windowProbe.modelContextTokens!;
      outputReserveTokens = windowProbe.sources?.outputReserveTokens === "env"
        ? windowProbe.outputReserveTokens!
        : Math.min(modelPolicy.maxTokens, Math.max(1, Math.floor(effectiveWindow / 4)));
    }
    // Hyperbot's host trims to `windowTokens`, but that is not a token-budget
    // gate: a request assembled around a large tool result can still exceed
    // the serving window. Apply the same shared pre-flight budget as Swarm.
    const resolvedBudget = this.config.mode === "gateway"
      ? resolveContextBudget(process.env, {
        modelContextTokens: configuredWindow,
        outputReserveTokens,
      })
      : undefined;
    if (this.config.mode === "gateway" && resolvedBudget !== undefined) {
      modelPolicy.maxTokens = Math.min(modelPolicy.maxTokens, resolvedBudget.outputReserveTokens!);
    }
    const windowTokens = this.config.mode === "gateway" && resolvedBudget !== undefined
      ? Math.max(1, resolvedBudget.modelContextTokens! - resolvedBudget.outputReserveTokens!)
      : undefined;
    const inputBudget = resolvedBudget === undefined
      ? undefined
      : {
        modelContextTokens: resolvedBudget.modelContextTokens!,
        outputReserveTokens: resolvedBudget.outputReserveTokens!,
        ...(resolvedBudget.windowTokens === undefined ? {} : { windowTokens: resolvedBudget.windowTokens }),
        ...(resolvedBudget.sources === undefined ? {} : { sources: resolvedBudget.sources }),
      };
    // Keep protectedInstructions free of the per-turn run contract so the system/tools
    // prefix stays cacheable across user messages (same idea as JiuwenSwarm systemPromptTail).
    const protectedInstructions = tools?.systemPrompt ?? (this.options.workflowInstructions ?? "");
    const contractTail = this.options.runContract ? formatRunContract(this.options.runContract) : undefined;
    const systemPromptTail = tools?.systemPromptTail ?? contractTail;
    // Hyperbot carries both in the same user message. A fresh child receives
    // its brief as the run contract; a continuation also needs its new input.
    // The lead's first turn is the user's request as both its text and the run contract.
    const duplicatesContract = text === this.options.runContract
      && (this.options.contextScope === "subagent" || systemPromptTail === contractTail);
    const submittedInput = systemPromptTail
      ? (duplicatesContract ? systemPromptTail : `${text}\n\n${systemPromptTail}`)
      : text;
    if (!text.trim() || submittedInput.length > 64_000 || protectedInstructions.length > 96_000
      || history.some(({ input, output }) => input.length > 64_000 || output.length > 64_000)) {
      throw new Error("This run exceeds Hyperbot's text or history limits");
    }
    const externalId = `sd-${sha256([this.options.sessionId, identities.trajectoryId, identities.requestExecutionId])}`;
    const revision = sha256([history, protectedInstructions, windowTokens]);
    // Preserve image support for legacy callers without a profile capability.
    const acceptsImages = this.options.config.vision !== false;
    const input: HostExecutionRequest = {
      version: 1, externalId, input: submittedInput, modelRoute: this.config.modelRoute,
      ...(this.config.mode === "gateway" && { model: { id: this.options.config.model, acceptsImages } }),
      ...(tools && { toolCatalog: this.config.toolCatalog }),
      context: { revision, history, ...(protectedInstructions && { protectedInstructions }), ...(windowTokens && { windowTokens }) },
      ...(this.enforcedMaxModelTurns !== undefined ? { budget: { maxModelCalls: this.enforcedMaxModelTurns } } : {}),
      toolResultLimits: { inlineLimit: 24_576, hostInlineLimit: 57_344, skillInlineLimit: 57_344, pageSize: 12_000 },
    };
    const execution = JSON.stringify(input);
    if (Buffer.byteLength(execution) > (windowTokens ? 2 * 1024 * 1024 : 192 * 1024)) throw new Error("This run exceeds Hyperbot's context size limit");
    const submission = tools ? { ...input, tools: tools.catalog } : input;
    if (tools && Buffer.byteLength(JSON.stringify(submission)) > 2 * 1024 * 1024) throw new Error("This run exceeds Hyperbot's submission size limit");
    this.deadlines.start();
    let unregisterGateway: (() => void) | undefined;
    let modelGatewayFailure: string | undefined;
    let taskModelTurns = 0;
    let streamedResponseId: string | undefined;
    let streamedText = "";
    let streamedThinking = "";
    let streamedThinkingResponseId: string | undefined;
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
        // and malformed tool-arg turns are retried inside the gateway via recoverTruncatedTurns.
        const promptCacheKey = `sd-${sha256([this.options.sessionId, identities.agentId, endpoint.model]).slice(0, 61)}`;
        unregisterGateway = registerHyperbotModelGateway(externalId, this.config.gatewayToken, endpoint, modelPolicy,
          signal, acceptsImages, { progress: () => this.deadlines.progress(), agentCoreCompaction: true, recoversWithheldCalls: false,
            promptCacheKey,
            toolPolicy: this.options.toolPolicy,
            keepTaskCatalogWithTask: true,
            recoverTruncatedTurns: true,
            // [SD-PERF] 7th metric — the shared gateway emits the prompt-size
            // sample only for this (hyperbot) backend.
            promptSizeInstrumentation: true,
            takeResearchGuidance: this.options.takeResearchGuidance,
            ...(this.options.disabledMcpSources?.length
              ? { toolResultFeedback: disabledMcpToolResultFeedback(this.options.disabledMcpSources) }
              : {}),
            exposeTools: (visible, systemPrompt, history) => {
              // Consume the current replies before choosing this request's tool
              // set, so a final page immediately reopens normal execution.
              for (const message of history) {
                if (message.role !== "tool" || typeof message.tool_call_id !== "string" || typeof message.content !== "string") continue;
                const call = nativeCalls.get(message.tool_call_id);
                if (call) tools?.nativeSkillReads.observe(message.tool_call_id, call.name, call.args, message.content, call.completion?.status);
              }
              const continuation = tools?.nativeSkillReads.continuation();
              if (!continuation) return { tools: visible, systemPrompt };
              return { tools: visible.filter(tool => tools?.nativeSkillReads.allows(tool.name)),
                systemPrompt, systemVolatileSuffix: continuation };
            },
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
              if (!this.response) return;
              streamedThinkingResponseId = this.response.id;
              streamedThinking += delta;
              this.emit({ type: "message_update", assistantMessageEvent: {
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
            ...(this.options.takeReviewFeedback
              ? { takeReviewFeedback: this.options.takeReviewFeedback } : {}),
            ...(this.options.reviewFeedbackDelivered
              ? { reviewFeedbackDelivered: this.options.reviewFeedbackDelivered } : {}),
            // Hyperbot's own history cannot be written, so each task request
            // re-attaches every steer the user sent during this run.
            steerHistory: () => (this.options.steer?.all() ?? []).map((entry) => ({
              id: entry.message.id, content: entry.promptContent ?? entry.message.content,
            })),
            onSteerApplied: (ids) => this.options.steer?.applied(ids),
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
                  streamedThinking = "";
                  streamedThinkingResponseId = request.call.responseId;
                }
              }
            },
            completed: async (turn, history, call, thinking) => {
              if (!turn.truncated) {
                for (const tool of turn.toolCalls) {
                  if (!hostedTools.has(tool.name)) nativeCalls.set(tool.id, { args: tool.args, name: tool.name });
                  tools?.nativeSkillReads.start(tool.id, tool.name, tool.args);
                }
              }
              // A length finish is a valid provider response. Hyperbot may fail the
              // execution after reading it, without a gateway exception to report.
              if (turn.truncated) {
                const output = turn.usage ? `, output_tokens=${turn.usage.outputTokens}` : "";
                modelGatewayFailure = `The model reached its output limit before completing the response (finish_reason=length${output}).`;
              }
              if (thinking && call) {
                const alreadyStreamed = streamedThinkingResponseId === call.responseId ? streamedThinking : "";
                const missing = thinking.startsWith(alreadyStreamed)
                  ? thinking.slice(alreadyStreamed.length)
                  : alreadyStreamed ? "" : thinking;
                if (missing) this.emit({ type: "message_update",
                  assistantMessageEvent: { type: "thinking_delta", responseId: call.responseId, delta: missing } });
              }
              const boundary = currentTurnBoundary(history, priorHistory, text, submittedInput);
              if (!turn.truncated && !turn.toolCalls.length && boundary >= 0) {
                this.lastModelMessages = [
                  ...priorHistory,
                  { role: "user", content: text },
                  ...currentTurnTranscript(history, boundary, text, submittedInput),
                  turn.assistantMessage,
                ];
              }
              await trajectory.modelCompleted(turn, history, call);
            },
          }, this.options.resolveModelToken, inputBudget);
      }
      // Let the submission settle before cancellation. The external ID is available
      // even when a transport error hides an accepted receipt.
      releaseOwnership = await trackHyperbotRun(this.options.config.dataDir, this.config, externalId);
      this.submitted = { externalId };
      onBuildDone?.();
      // [SD-PERF] 提交 host execution 的往返：agent-build 关闭后 → 提交返回。
      // 与 agent-build 不重叠，落在 idle:build->first-byte 这段匿名 gap 里（G3）。
      const sdPerfSubmitStarted = Date.now();
      sdPerfApi("hyperbot-submit", "enter", 0);
      let submitted: ReturnType<typeof decodeExecution>;
      try {
        submitted = await this.retryIdempotent(signal, async () =>
          decodeExecution(await this.client.submitHostExecution(submission), externalId));
      } finally {
        sdPerfApi("hyperbot-submit", "done", Date.now() - sdPerfSubmitStarted);
      }
      // [SD-PERF] 提交返回到首个模型请求到达网关之间（gateway 模式才有模型段；
      // fixed 模式由 hyperbot-fixed-route 豁免）。这一段在解析器里定义成
      // hyperbot-submit-done → model-dispatch-enter 的 pair，不另打 enter。
      // 提交 done 已在前一行 finally 中写出。
      this.submitted.attempt = submitted.attempt;
      if (submitted.attempt !== 0) throw new Error("Hyperbot execution was replaced by a newer attempt");
      signal.throwIfAborted();
      this.deadlines.progress();
      let cursor = 0;
      const activeTools = new Set<Promise<void>>();
      /** The host-tool call ids those promises are still waiting on. */
      const activeCalls = new Set<string>();
      const reconnect = new HyperbotReconnect(signal);
      let settled = submitted;
      let sawTerminal = terminalStates.has(submitted.state);
      for (;;) {
        try {
          for await (const event of this.client.hostExecutionEvents(externalId, cursor, signal)) {
            const attempt = event.attempt;
            if (event.runId !== submitted.id || typeof event.id !== "number" || !Number.isSafeInteger(event.id)
              || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0 || attempt > submitted.attempt) {
              throw new Error("Invalid Hyperbot execution event");
            }
            if (event.id <= cursor) continue;
            if (attempt < submitted.attempt) { cursor = event.id; continue; }
            this.deadlines.progress();
            if (event.type === "run.state_changed" && typeof event.state === "string" && terminalStates.has(event.state)) {
              sawTerminal = true;
              // The pause ended with the run. Retire the cards that were waiting
              // on it now, instead of leaving them pending until someone answers
              // a question the host has already withdrawn (#2516).
              this.closeApprovalWaits(event.error === "action_expired" ? "action_expired" : "host_tool_wait_closed");
            }
            if (event.type === "tool.waiting") {
              const wait = object(event.wait);
              if (!tools || wait.requiresClaim !== true || typeof wait.callId !== "string" || !reference.test(wait.callId)) {
                throw new Error("Hyperbot paused for a capability outside the ScienceDiscovery execution catalog");
              }
              // Keep consuming the ordered event stream while one host tool is
              // waiting for user approval. A Worker can emit sibling waits in
              // the same turn; serially awaiting here hides every later card.
              const expiresAt = typeof wait.expiresAt === "string" ? wait.expiresAt : undefined;
              const callId = wait.callId;
              const running = this.runTool(externalId, callId, tools, expiresAt).catch((error: unknown) => {
                toolFailure ??= error;
                this.controller.abort();
              });
              activeTools.add(running);
              activeCalls.add(callId);
              void running.finally(() => { activeTools.delete(running); activeCalls.delete(callId); });
            } else if (event.type === "tool.state_changed") {
              if (!tools) throw new Error("Enable the ScienceDiscovery Hyperbot tool catalog to handle host tool requests");
              publishNativeTool(event);
            } else {
              this.projectEvent(event);
            }
            cursor = event.id;
            reconnect.reset();
          }
          if (activeTools.size) await this.awaitHostTools(externalId, activeTools, activeCalls, signal);
          if (toolFailure !== undefined) throw toolFailure;
          settled = decodeExecution(await this.client.getHostExecution(externalId, signal), externalId);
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

  private async runTool(externalId: string, callId: string, tools: ToolScope, expiresAt?: string): Promise<void> {
    const signal = this.controller.signal;
    const endWait = this.deadlines.beginWait();
    // Registered before the tool can ask for approval, so the card and its wait
    // learn Hyperbot's own expiry and its closure (#2516).
    const approval = this.openApprovalWait(callId, expiresAt, async () => {
      const view = object(await this.client.getHostExecution(externalId, signal));
      return this.hostWaitClosure(view, externalId, new Set([callId]));
    });
    try {
      let result = this.receipts.get(callId);
      if (!result) {
        const invocation = await this.retryIdempotent(signal, async () =>
          object(await this.client.claimHostTool(externalId, callId, this.claimant, signal)));
        if (invocation.callId !== callId || typeof invocation.name !== "string" || typeof invocation.modelToolCallId !== "string") {
          throw new Error("Invalid claimed Hyperbot tool invocation");
        }
        // The pause can end while the card is open, and a late decision must not
        // run the tool or send a receipt for a wait that is gone (#2516). The
        // clock is part of that read: Hyperbot's expire sweep lags its own
        // timestamps, so a passed deadline is closed even if the host still says
        // the wait is open.
        const closed = approval.closedReason
          ?? await approval.checkClosed?.().catch(() => undefined)
          ?? this.pauseExpired(approval);
        if (closed) {
          this.closeApprovalWaits(closed);
          throw new Error(`Hyperbot closed this host tool wait (${closed}); ${invocation.name} was not executed.`);
        }
        try {
          result = await tools.execute({ callId, name: invocation.name, modelToolCallId: invocation.modelToolCallId,
            parameters: object(invocation.parameters) });
        } catch (error) {
          // An approval wait that ended as expired is fatal: turning it into a
          // tool result would let the model carry on as if it had run, and would
          // send Hyperbot a receipt for a closed wait (#2516). One rethrow only;
          // main added the same guard independently.
          if (isFatalToolError(error)) throw error;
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
      const receipt = { ...result, claimant: this.claimant };
      await this.retryIdempotent(signal, () => this.client.resolveHostTool(externalId, callId, receipt, signal));
      this.receipts.delete(callId);
    } finally { endWait(); this.closeApprovalWait(callId); }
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
    const owner = new HyperbotClient(this.config.url.href, ownerToken, { requestTimeoutMs });
    const listed = await owner.listActions(runId, signal);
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
          // Hyperbot ends this pause on its own schedule, sooner than an unlimited
          // SD wait would run out. Bound the card by it, watch the inbox while it
          // waits, and re-read the action at the decision boundary (#2516).
          const actionClosed = async () => {
            const current = (await owner.listActions(runId, signal)).map(decodeAction)
              .find((candidate) => candidate.id === action.id);
            if (!current) return "action_expired";
            return current.status === "expired" ? "action_expired" : undefined;
          };
          const approval = this.openApprovalWait(action.id, action.expiresAt, actionClosed);
          const stopWatching = new AbortController();
          const watching = this.watchActionPause(approval, actionClosed, stopWatching.signal);
          try {
            const decision = await ask({
              description: { kind: "tool-call", toolName: action.toolName, ...(text ? { detail: text } : {}) },
              resource: `hyperbot:${action.toolName}`,
              summary,
              toolCallId: action.id,
            }, signal);
            const closed = approval.closedReason
              ?? await approval.checkClosed?.().catch(() => undefined)
              ?? this.pauseExpired(approval);
            if (closed) {
              throw new Error(`Hyperbot closed this approval pause (${closed}) before the decision; ${action.toolName} was not resolved.`);
            }
            const resolution = decision === "deny" ? "deny" : "approve";
            await owner.resolveAction(action.id, { decision: resolution }, signal);
          } finally {
            stopWatching.abort();
            await watching;
            this.closeApprovalWait(action.id);
          }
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
          const result = decodeExecution(await this.client.cancelHostExecution(externalId, attempt ?? 0, signal), externalId);
          return terminalStates.has(result.state);
        } catch (error) {
          if (error instanceof HyperbotHttpError && error.status === 409 && error.code === "run_attempt_changed") return true;
          await reconnect.wait(error);
        }
      }
    } catch { return false; }
  }
}
