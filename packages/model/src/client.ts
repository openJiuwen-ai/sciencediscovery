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
 * Streaming chat-model clients for the Node-native agent loop.
 *
 * Explicit protocol families share one normalized result. Provider-specific
 * reasoning payloads stay on the wire-format history so later tool calls and
 * user turns can replay them without converting between incompatible shapes.
 */

import { createHash, randomUUID } from "node:crypto";
import { resolveRoute } from "@sciencediscovery/network";
import { Agent as UndiciAgent, EnvHttpProxyAgent, ProxyAgent, request, type Dispatcher } from "undici";

import type { RuntimeMessage as AgentHistoryMessage } from "@sciencediscovery/runtime-core";
import {
  constrainCatalogThinking,
  DEFAULT_MODEL_API_VARIANT,
  lookupModelCatalog,
  MODEL_API_VARIANTS,
  type ModelApiProtocol,
  type ModelApiVariant,
  type ModelThinkingEffort,
  type ModelThinkingMode,
  type ResolvedProxy,
} from "@sciencediscovery/schema";

import type { ModelUsage as AgentModelUsage } from "./types.js";
import { normalizeUsage } from "./usage.js";
export { normalizeUsage } from "./usage.js";

export interface ModelEndpoint {
  apiToken?: string;
  apiProtocol?: ModelApiProtocol;
  apiVariant?: ModelApiVariant;
  baseUrl: string;
  model: string;
  proxy?: ResolvedProxy;
  thinkingEffort?: ModelThinkingEffort;
  thinkingMode?: ModelThinkingMode;
}

export interface WireToolSpec {
  description: string;
  name: string;
  parameters: unknown;
}

export interface NormalizedToolCall {
  args: Record<string, unknown>;
  argsParseError?: string;
  id: string;
  name: string;
}

export interface ModelTurn {
  /** Wire-format assistant message appended verbatim to history. */
  assistantMessage: AgentHistoryMessage;
  toolCalls: NormalizedToolCall[];
  /** Request-local evidence of stream assembly anomalies; absent means unmeasured. */
  streamDiagnostics?: {
    protocol: ModelApiProtocol;
    unparseableSsePayloads: number;
    toolCallDeltasWithoutIndex?: number;
  };
  usage?: AgentModelUsage;
  /**
   * The turn hit `max_tokens` and was cut mid-sentence.
   *
   * Worth carrying because a reasoning model can spend the whole budget on
   * hidden thought and return no visible text and no tool call at all — which
   * otherwise surfaces as "the run completed without a text response", a
   * sentence that describes a truncation as a non-event and sends the reader
   * looking for a bug that is not there.
   */
  truncated?: boolean;
  /** Provider terminal evidence; false means a disconnected or malformed stream. */
  completionObserved?: boolean;
  /** Privacy-safe per-request wire evidence. Absent when the transport was not observed. */
  wireDiagnostics?: ModelWireDiagnostics;
}

/** How a model request failed, at the boundary where the failure was observed. */
export type ModelWireErrorClass =
  | "aborted"
  | "empty_completion"
  | "invalid_response"
  | "network"
  | "parse"
  | "provider_http"
  /**
   * The turn produced hidden reasoning and then nothing: no text and no tool
   * call. It is not the same failure as a relay that sent nothing at all, so the
   * classification itself names which shape happened. Both remain model
   * failures; the caller decides whether the shape is worth retrying.
   */
  | "reasoning_only"
  | "timeout"
  | "unknown";

/**
 * Per-request evidence of the wire, not of the research result.
 *
 * This record deliberately carries no prompt, response text, tool arguments,
 * headers or credentials. It is what lets a reader tell an upstream empty or
 * failed completion from a local SSE/assembly defect, and separate model/API
 * latency from agent work. Timings are wall-clock ISO strings plus millisecond
 * offsets within the turn, so a log line is self-contained and comparable
 * across machines.
 */
export interface ModelWireDiagnostics {
  requestId: string;
  /** Scheme and host only; never credentials, query strings or request paths. */
  endpoint: string;
  protocol: ModelApiProtocol;
  model: string;
  attempts: number;
  retries: number;
  /** Actual allowlisted wire controls per dispatch, after compatibility stripping. */
  wireRequests?: Array<{ parameters: Record<string, string | number | boolean>; removedFields: string[] }>;
  httpStatus?: number;
  /** Provider request ID from the response headers when it is present and safe. */
  upstreamRequestId?: string;
  startedAt: string;
  dispatchedAt?: string;
  headersAt?: string;
  firstByteAt?: string;
  firstRecordAt?: string;
  completedAt: string;
  elapsedMs: number;
  timeToHeadersMs?: number;
  timeToFirstByteMs?: number;
  timeToFirstRecordMs?: number;
  transportChunks: number;
  bytes: number;
  sseRecords: number;
  sseParseErrors: number;
  hasText: boolean;
  hasToolCalls: boolean;
  /**
   * The provider streamed reasoning text for this request. Without it a turn
   * that spent its whole budget thinking and a relay that sent an empty `stop`
   * look identical (`hasText: false, finishReason: "stop"`), and they are not
   * the same failure. Only a boolean: how much was thought is not needed to
   * attribute the request and the text itself is never recorded.
   */
  hasReasoning: boolean;
  finishReason?: string;
  truncated: boolean;
  /** Classification of each attempt that was retried before the final one. */
  retryErrors: ModelWireErrorClass[];
  /** The provider sent a terminal completion marker before a transport reset. */
  recoveredAfterCompletion?: boolean;
  error?: { classification: ModelWireErrorClass; httpStatus?: number };
}

/** A completed assistant turn with no visible answer and no tool call. */
export class EmptyModelTurnError extends Error {
  constructor(readonly diagnostics?: ModelWireDiagnostics) {
    super(`Model returned an empty terminal turn (no text and no tool call)${wireSummary(diagnostics)}`);
    this.name = "EmptyModelTurnError";
    // A caller that reports this failure (or a subclass such as the exhausted
    // replay failure) must still be able to read the wire record it came with,
    // including when the error was built from a turn instead of the transport.
    if (diagnostics) wireDiagnosticsByError.set(this, diagnostics);
  }
}

function wireSummary(diagnostics: ModelWireDiagnostics | undefined): string {
  if (!diagnostics) return "";
  const parts = [
    `requestId=${diagnostics.requestId}`,
    `endpoint=${diagnostics.endpoint}`,
    `model=${diagnostics.model.slice(0, 100)}`,
    `httpStatus=${diagnostics.httpStatus ?? "unknown"}`,
    ...(diagnostics.upstreamRequestId ? [`upstreamRequestId=${diagnostics.upstreamRequestId}`] : []),
    `sseRecords=${diagnostics.sseRecords}`,
    `sseParseErrors=${diagnostics.sseParseErrors}`,
    `finishReason=${diagnostics.finishReason ?? "unknown"}`,
    `hasReasoning=${diagnostics.hasReasoning}`,
    `retries=${diagnostics.retries}`,
  ];
  return ` [${parts.join(" ")}]`;
}

/** A non-truncated assistant turn that cannot advance the run. */
export function isEmptyTerminalTurn(turn: Pick<ModelTurn, "assistantMessage" | "toolCalls" | "truncated">): boolean {
  if (turn.truncated) return false;
  if (turn.toolCalls.length) return false;
  return !contentText(turn.assistantMessage.content).trim();
}

/**
 * Provider wording for a content-safety refusal (HTTP 403 from a model gateway
 * or upstream moderation). This is a `permission_error` on the wire, but it is
 * not a credential problem: the request was refused for what it contains, so
 * re-authenticating cannot clear it and the run's failure card must not send
 * the reader to the account page.
 */
const CONTENT_POLICY_MARKERS: readonly RegExp[] = [
  /\bsensitive information\b/i,
  /\bcontent[_ -]?(?:policy|filter|moderation)\b/i,
  /\b(?:moderation|safety)\s+(?:filter|check|review|policy)\b/i,
];

/**
 * Whether an error text describes a 403 content-safety refusal rather than a
 * rejected credential. The status is required so an ordinary `403 forbidden`
 * (or a tool message that happens to mention sensitive information) keeps its
 * existing classification.
 */
export function isContentPolicyRejection(message: string): boolean {
  return /\b403\b/u.test(message) && CONTENT_POLICY_MARKERS.some((pattern) => pattern.test(message));
}

const wireDiagnosticsByError = new WeakMap<object, ModelWireDiagnostics>();

/** Diagnostics for a model request that failed; absent when it never reached the wire. */
export function modelWireDiagnosticsOf(error: unknown): ModelWireDiagnostics | undefined {
  return typeof error === "object" && error !== null ? wireDiagnosticsByError.get(error) : undefined;
}

/** Classify a model failure for diagnostics and CI summaries. */
export function classifyModelWireError(error: unknown): ModelWireErrorClass {
  if (error instanceof EmptyModelTurnError) {
    // A record that already names the shape wins; otherwise the record's own
    // reasoning evidence decides, so the transport and the gateway fallback
    // never disagree about which empty shape failed.
    return error.diagnostics?.error?.classification
      ?? (error.diagnostics?.hasReasoning ? "reasoning_only" : "empty_completion");
  }
  if (error instanceof ModelRequestError) return "provider_http";
  // Undici commonly wraps a mid-stream socket reset as `TypeError("terminated")`
  // and puts the useful `UND_ERR_SOCKET`/`ECONNRESET` code on `cause`. Walk the
  // bounded cause chain so a response that already sent 2xx headers remains a
  // retryable transport failure instead of being mistaken for malformed JSON.
  const details: Array<{ code?: string; name?: string; message: string }> = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    const value = current as Record<string, unknown>;
    details.push({
      code: typeof value.code === "string" ? value.code : undefined,
      name: typeof value.name === "string" ? value.name : undefined,
      message: current instanceof Error ? current.message : String(current),
    });
    current = value.cause;
  }
  const code = details.map(detail => detail.code ?? "").join(" ");
  if (/TIMEOUT|TIMEDOUT/i.test(code)) return "timeout";
  // Mid-stream HTTP/2 resets from Node/undici (Release CI research-33/34:
  // `Stream closed with error code NGHTTP2_INTERNAL_ERROR` / `ERR_HTTP2_*`)
  // are the same class as UND_ERR_SOCKET / ECONNRESET: retryable transport.
  if (/(?:^|\s)UND_ERR_/.test(code)
    || /(?:^|\s)ERR_HTTP2_/.test(code)
    || /(?:^|\s)NGHTTP2_/.test(code)
    || /(?:^|\s)(?:ECONN|EHOST|ENET|EAI_|EPIPE)/.test(code)) return "network";
  const name = details.map(detail => detail.name ?? "").join(" ");
  const message = details.map(detail => detail.message).join(" ");
  if (name === "AbortError" || name === "TimeoutError" || /\baborted\b/i.test(message)) return "aborted";
  if (/timed? ?out/i.test(message)) return "timeout";
  if (/malformed|unparseable|JSON/i.test(message)) return "parse";
  if (/model endpoint is unavailable|fetch failed|socket|connection|terminated|NGHTTP2_|ERR_HTTP2_|Stream closed with error code/i.test(message)) return "network";
  if (/model stream|model returned|chat completion|completion omitted|changed an already streamed/i.test(message)) return "invalid_response";
  return "unknown";
}

export interface ModelStreamCallbacks {
  onProgress?: () => void;
  onTextDelta?: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
  /** Tool identity is sent once; arguments are append-only JSON fragments. */
  onToolCallDelta?: (delta: { index: number; id?: string; name?: string; arguments: string }) => void;
  /** Called once per request, including failures. Never receives payload text. */
  onWireDiagnostics?: (diagnostics: ModelWireDiagnostics) => void;
  /**
   * Treat a finished turn with no text and no tool call as a model failure for
   * this request. The one reported record then carries the classification of
   * the shape — `reasoning_only` or `empty_completion` — so a reader never sees
   * an unclassified success record for a request that failed.
   */
  rejectEmptyTerminalTurn?: boolean;
}

/** Adapt protocol-specific cumulative buffers without replaying arguments. */
function toolDeltaEmitter(callbacks: ModelStreamCallbacks) {
  const sent = new Map<number, { id: string; name: string; arguments: string }>();
  return (index: number, id: unknown, name: unknown, args: string) => {
    if (!callbacks.onToolCallDelta || typeof id !== "string" || !id || typeof name !== "string" || !name) return;
    const previous = sent.get(index);
    if (previous && (previous.id !== id || previous.name !== name || !args.startsWith(previous.arguments))) {
      throw new Error("Model changed an already streamed tool call");
    }
    const delta = args.slice(previous?.arguments.length ?? 0);
    if (!previous || delta) callbacks.onToolCallDelta({ index, ...(!previous ? { id, name } : {}), arguments: delta });
    sent.set(index, { id, name, arguments: args });
  };
}

export interface ModelPromptCacheOptions {
  /** Deterministic routing key for OpenAI Chat Completions and Responses prompt caching. */
  promptCacheKey?: string;
  /** Emit Anthropic ephemeral cache_control breakpoints on system, last tool, and latest cacheable message. */
  anthropicBreakpoints?: boolean;
  /** Optional volatile text placed after the Anthropic system cache breakpoint. */
  systemVolatileSuffix?: string;
}

/**
 * #3170: what a model request is for. Main-agent turns are `main`; a title
 * generation, a context-compaction summary and a connectivity probe are
 * auxiliary calls. An RL training gateway reads the purpose (request header
 * `x-sd-request-purpose`, and `metadata.sd_purpose` in an OpenAI-compatible
 * body) to exclude auxiliary calls from a rollout's reward assignment.
 */
export type ModelRequestPurpose = "main" | "compaction" | "title" | "probe";

/** Request header carrying {@link ModelRequestPurpose}; sent on every model request. */
export const MODEL_REQUEST_PURPOSE_HEADER = "x-sd-request-purpose";

/** Request header carrying {@link ModelClientPolicy.requestId}; sent when one is set. */
export const MODEL_REQUEST_ID_HEADER = "x-request-id";

/**
 * #3170: one resend allowance for one model turn, shared by every layer that
 * can resend it — the transport's own pre-stream retries here, the empty
 * terminal turn replay, and the gateway's interrupted-stream replay. A run that
 * pinned `modelRequestRetries: N` gets at most N resends (N + 1 upstream sends)
 * in total, no matter how many layers could retry on their own. Without this
 * the layers multiply: a transport budget of N inside a gateway loop of up to
 * four replays can send the same turn up to 25 times.
 */
export class RetryBudget {
  readonly maxRetries: number;
  #consumed = 0;
  #refused = false;

  constructor(maxRetries: number) {
    this.maxRetries = Math.max(0, Math.trunc(maxRetries));
  }

  /** Number of resends already spent. */
  get consumed(): number {
    return this.#consumed;
  }

  /** `true` once a layer asked for a resend and the run's budget refused it. */
  get refused(): boolean {
    return this.#refused;
  }

  /** Spend one resend; `false` (and latches {@link refused}) when the run's budget is already spent. */
  take(): boolean {
    if (this.#consumed >= this.maxRetries) {
      this.#refused = true;
      return false;
    }
    this.#consumed += 1;
    return true;
  }
}

export interface ModelClientPolicy {
  /** Optional transport injection; protocol assembly remains shared. */
  fetchImpl?: typeof fetch;
  /** Auxiliary completions may normalize a provider JSON response to a stream request. */
  acceptJsonResponse?: boolean;
  /** The caller's token budget depends on the explicit thinking control reaching the provider. */
  preserveThinkingControl?: boolean;
  maxRetries: number;
  /**
   * #3170: the turn-wide resend allowance. When set, the transport's pre-stream
   * retries draw from it instead of counting `maxRetries` on their own, so a
   * caller that also replays the stream shares the same cap.
   */
  retryBudget?: RetryBudget;
  maxTokens: number;
  requestTimeoutMs: number;
  /** Grace period (ms) after a terminal completion record before treating a silent SSE tail as ended; 0 disables it. */
  postCompletionIdleTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Optional wire limit for text/event-stream framing. JSON keeps maxResponseBytes. */
  maxEventStreamBytes?: number;
  temperature?: number;
  topP?: number;
  thinking?: { type: string };
  /** Opt-in provider KV prompt caching controls. Omitted by non-streaming helpers and probes. */
  promptCache?: ModelPromptCacheOptions;
  /**
   * #3170: stable identifier for this model request, sent as `x-request-id`.
   * One model turn gets one id, and every automatic resend of that turn
   * (connection error, 429, 5xx) carries the same id, so a training gateway
   * that already produced an answer can return it instead of generating a
   * second one. A new turn gets a new id. Absent on callers that do not
   * assign one; the wire is unchanged for them.
   */
  requestId?: string;
  /** #3170: what the request is for; defaults to `main` when absent. */
  requestPurpose?: ModelRequestPurpose;
  /**
   * #3170: the run asked for no auxiliary model calls. The executors that
   * translate auxiliary traffic (Swarm housekeeping / compaction, Hyperbot
   * context-compaction) answer it locally instead of spending an upstream
   * request; main turns are unaffected.
   */
  disableAuxiliaryCalls?: boolean;
  /**
   * #3170: keep `x-sd-request-purpose` but leave `metadata` out of an
   * OpenAI-compatible body. For a strict gateway that answers 400 to the
   * reserved-looking field, once its rejection names it.
   */
  omitPurposeMetadata?: boolean;
}

/** Internal response handoff to the auxiliary completion normalizer, not a retryable failure. */
export class ModelJsonResponse extends Error {
  constructor(readonly body: string) {
    super("Model returned a JSON response to a streaming request");
    this.name = "ModelJsonResponse";
  }
}

export class ModelRequestError extends Error {
  constructor(message: string, readonly statusCode: number, readonly responseDetail = "", readonly retryAfterMs?: number) {
    super(message);
    this.name = "ModelRequestError";
  }
}

const CONTEXT_OVERFLOW_MARKERS = [
  "context length",
  "context_length_exceeded",
  "maximum context",
  "max context",
  "input is too long",
  "input too long",
  "prompt is too long",
  "request too large",
  "too many input tokens",
  "too many tokens",
  "token limit",
] as const;

/** Normalize provider-specific 4xx prose without leaking it into Runtime Core. */
export function isModelInputTooLargeError(error: unknown): boolean {
  const status = error instanceof ModelRequestError ? error.statusCode : undefined;
  if (status !== undefined && ![400, 413, 422].includes(status)) return false;
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  return CONTEXT_OVERFLOW_MARKERS.some((marker) => message.includes(marker));
}

export const DEFAULT_MODEL_MAX_TOKENS = 65_536;

export function resolveModelClientPolicy(env: NodeJS.ProcessEnv = process.env): ModelClientPolicy {
  // Mirrors the reserved minimal LLM config surface: request timeout and retry
  // budget for outbound model calls.
  const timeoutRaw = env.SCIENCE_AGENT_LLM_TIMEOUT_SECONDS?.trim();
  const retriesRaw = env.SCIENCE_AGENT_LLM_MAX_RETRIES?.trim();
  const maxTokensRaw = env.SCIENCE_AGENT_LLM_MAX_TOKENS?.trim();
  const timeoutSeconds = timeoutRaw ? Number(timeoutRaw) : 600;
  const maxRetries = retriesRaw ? Number(retriesRaw) : 2;
  const maxTokens = maxTokensRaw ? Number(maxTokensRaw) : DEFAULT_MODEL_MAX_TOKENS;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error("SCIENCE_AGENT_LLM_TIMEOUT_SECONDS must be positive");
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error("SCIENCE_AGENT_LLM_MAX_RETRIES must be a non-negative integer");
  }
  // A reasoning model bills its hidden thought against this same budget, so the
  // default that is comfortable for a chat reply can be exhausted before the
  // first visible character. Raising it is the fix; leaving it unreachable was
  // the reason the symptom read as "the model returned nothing".
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new Error("SCIENCE_AGENT_LLM_MAX_TOKENS must be a positive integer");
  }
  return { maxRetries, maxTokens, requestTimeoutMs: timeoutSeconds * 1_000 };
}

/**
 * #3170: apply a run's explicit retry budget on top of the deployment policy.
 * `undefined` keeps the deployment default (`SCIENCE_AGENT_LLM_MAX_RETRIES`);
 * any other value replaces it so an RL rollout can pin `0` to fail fast instead
 * of silently re-sending a turn whose first answer the training gateway may
 * already have recorded.
 */
export function withRunModelRetries(policy: ModelClientPolicy, retries: number | undefined): ModelClientPolicy {
  return retries === undefined ? policy : { ...policy, maxRetries: retries };
}

/**
 * #3170: apply both fields of a run's `modelCallPolicy` on top of the deployment
 * policy. `undefined` fields keep the deployment default; the auxiliary-calls
 * flag reaches the executors that translate auxiliary traffic so a rollout which
 * asked for no title or compaction calls gets none from them either.
 */
export function withRunModelCallPolicy(
  policy: ModelClientPolicy,
  runPolicy: { disableAuxiliaryCalls?: boolean; modelRequestRetries?: number } | undefined,
): ModelClientPolicy {
  let next = withRunModelRetries(policy, runPolicy?.modelRequestRetries);
  if (runPolicy?.disableAuxiliaryCalls !== undefined) next = { ...next, disableAuxiliaryCalls: runPolicy.disableAuxiliaryCalls };
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Dispatcher honouring the profile's resolved proxy. "environment" keeps the
 *  process proxy environment; "direct" pins a plain agent; "url" pins one proxy.
 *  When the target is known, the profile's bypass rules — including the
 *  environment policy's NO_PROXY, loopback bypass, and ALL_PROXY fallback — are
 *  resolved against it, so a localhost or profile-bypassed endpoint is not sent
 *  through an outbound proxy.
 *
 *  Every dispatcher is HTTP/1.1-only. Node's bundled undici (and this
 *  workspace's undici 8) negotiates HTTP/2 by default; an idle HTTP/2 socket
 *  then emits an undici `UND_ERR_INFO` InformationalError that no handler owns
 *  and that terminates the API process. Pinning `allowH2: false` keeps model
 *  egress on HTTP/1.1, where idle timeouts are handled inside the request
 *  lifecycle instead (#2772). */
export function proxyDispatcher(proxy: ResolvedProxy | undefined, target?: string): Dispatcher {
  if (target) proxy = resolveRoute(target, proxy ?? { mode: "environment" });
  if (!proxy || proxy.mode === "environment") {
    return new EnvHttpProxyAgent({ allowH2: false });
  }
  if (proxy.mode === "url") {
    if (!proxy.url) throw new Error("Model proxy mode 'url' requires a proxy URL");
    return new ProxyAgent({ uri: proxy.url, allowH2: false });
  }
  return new UndiciAgent({ allowH2: false });
}

function numberField(value: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = value[key];
    if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return raw;
  }
  return undefined;
}

function parseToolCallArgs(rawArguments: string): { args: Record<string, unknown>; error?: string } {
  if (!rawArguments.trim()) return { args: {} };
  try {
    const parsed = JSON.parse(rawArguments) as unknown;
    if (isRecord(parsed)) return { args: parsed };
    return { args: {}, error: "tool arguments must be a JSON object" };
  } catch (error) {
    return { args: {}, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Scheme and host of an endpoint, never its credentials or query string. */
export function modelEndpointIdentity(endpoint: ModelEndpoint): string {
  try { return new URL(endpoint.baseUrl).origin; } catch { return "invalid"; }
}

const UPSTREAM_REQUEST_ID_HEADERS = ["x-request-id", "request-id", "openai-request-id", "x-oneapi-request-id", "x-amzn-requestid", "cf-ray"] as const;

function upstreamRequestIdOf(headers: Record<string, string | string[] | undefined>): string | undefined {
  for (const key of UPSTREAM_REQUEST_ID_HEADERS) {
    const raw = headers[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    // Provider IDs are opaque; retain only a bounded, log-safe token.
    if (typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value)) return value;
  }
  return undefined;
}

/**
 * Collects one request's wire evidence in memory. It never holds payload text:
 * only counts, timings, booleans and an already-bounded provider request ID.
 */
class ModelWireRecorder {
  readonly requestId = `model-${randomUUID()}`;
  private readonly startedMs = Date.now();
  private readonly endpoint: string;
  private readonly model: string;
  private dispatchedMs?: number;
  private headersMs?: number;
  private firstByteMs?: number;
  private firstRecordMs?: number;
  private attempts = 0;
  private readonly retryErrors: ModelWireErrorClass[] = [];
  private readonly wireRequests: NonNullable<ModelWireDiagnostics["wireRequests"]> = [];
  private readonly removedFields = new Set<string>();
  private httpStatus?: number;
  private upstreamRequestId?: string;
  private bytes = 0;
  private transportChunks = 0;
  private sseRecords = 0;
  private sseParseErrors = 0;
  private textSeen = false;
  private reasoningSeen = false;
  private toolSeen = false;
  private finish?: string;
  private truncated = false;
  private recoveredAfterCompletion = false;

  constructor(
    endpoint: ModelEndpoint,
    private readonly protocol: ModelApiProtocol,
  ) {
    this.endpoint = modelEndpointIdentity(endpoint);
    this.model = endpoint.model.slice(0, 200);
  }

  removed(fields: Iterable<string>): void {
    for (const field of fields) this.removedFields.add(field);
  }

  dispatch(body: string): void {
    // Never retain arbitrary payload values: provider compatibility errors can
    // echo prompts or credentials, and these diagnostics are persisted in CI.
    const wire = JSON.parse(body);
    const parameters: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries({
      max_tokens: wire.max_tokens,
      max_output_tokens: wire.max_output_tokens,
      "thinking.budget_tokens": wire.thinking?.budget_tokens,
    })) {
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) parameters[key] = value;
    }
    for (const [key, value] of Object.entries({
      "thinking.type": wire.thinking?.type,
      reasoning_effort: wire.reasoning_effort,
      "reasoning.effort": wire.reasoning?.effort,
      "output_config.effort": wire.output_config?.effort,
    })) {
      if (typeof value === "string" && ["enabled", "disabled", "adaptive", "none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value)) parameters[key] = value;
    }
    if (typeof wire.chat_template_kwargs?.enable_thinking === "boolean") {
      parameters["chat_template_kwargs.enable_thinking"] = wire.chat_template_kwargs.enable_thinking;
    }
    this.wireRequests.push({ parameters, removedFields: [...this.removedFields] });
    this.attempts += 1;
    this.dispatchedMs = Date.now();
  }

  headers(status: number, headers: Record<string, string | string[] | undefined>): void {
    this.headersMs = Date.now();
    this.httpStatus = status;
    this.upstreamRequestId = upstreamRequestIdOf(headers);
  }

  byte(size: number): void {
    if (this.firstByteMs === undefined) this.firstByteMs = Date.now();
    this.transportChunks += 1;
    this.bytes += size;
  }

  record(): void {
    if (this.firstRecordMs === undefined) this.firstRecordMs = Date.now();
    this.sseRecords += 1;
  }

  parseError(): void { this.sseParseErrors += 1; }

  text(delta: string): void { if (delta.trim()) this.textSeen = true; }

  reasoning(delta: string): void { if (delta.trim()) this.reasoningSeen = true; }

  tool(delta: { id?: string; name?: string }): void { if (delta.id || delta.name) this.toolSeen = true; }

  finishReason(reason: string): void {
    this.finish = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(reason) ? reason : "unknown";
  }

  markTruncated(): void { this.truncated = true; }

  markRecoveredAfterCompletion(): void { this.recoveredAfterCompletion = true; }

  final(parts: { hasText: boolean; hasToolCalls: boolean; truncated?: boolean; hasReasoning?: boolean }): void {
    this.textSeen ||= parts.hasText;
    this.toolSeen ||= parts.hasToolCalls;
    this.reasoningSeen ||= Boolean(parts.hasReasoning);
    this.truncated ||= Boolean(parts.truncated);
  }

  retry(errorClass: ModelWireErrorClass): void { this.retryErrors.push(errorClass); }

  /** Whether the provider streamed reasoning text for this request. */
  reasoningObserved(): boolean { return this.reasoningSeen; }

  report(errorClass?: ModelWireErrorClass): ModelWireDiagnostics {
    const completedMs = Date.now();
    const dispatched = this.dispatchedMs ?? this.startedMs;
    const iso = (ms: number) => new Date(ms).toISOString();
    return {
      requestId: this.requestId,
      endpoint: this.endpoint,
      protocol: this.protocol,
      model: this.model,
      attempts: Math.max(1, this.attempts),
      retries: this.retryErrors.length,
      wireRequests: this.wireRequests,
      ...(this.httpStatus === undefined ? {} : { httpStatus: this.httpStatus }),
      ...(this.upstreamRequestId === undefined ? {} : { upstreamRequestId: this.upstreamRequestId }),
      startedAt: iso(this.startedMs),
      ...(this.dispatchedMs === undefined ? {} : { dispatchedAt: iso(this.dispatchedMs) }),
      ...(this.headersMs === undefined ? {} : { headersAt: iso(this.headersMs) }),
      ...(this.firstByteMs === undefined ? {} : { firstByteAt: iso(this.firstByteMs) }),
      ...(this.firstRecordMs === undefined ? {} : { firstRecordAt: iso(this.firstRecordMs) }),
      completedAt: iso(completedMs),
      elapsedMs: completedMs - this.startedMs,
      ...(this.headersMs === undefined ? {} : { timeToHeadersMs: this.headersMs - dispatched }),
      ...(this.firstByteMs === undefined ? {} : { timeToFirstByteMs: this.firstByteMs - dispatched }),
      ...(this.firstRecordMs === undefined ? {} : { timeToFirstRecordMs: this.firstRecordMs - dispatched }),
      transportChunks: this.transportChunks,
      bytes: this.bytes,
      sseRecords: this.sseRecords,
      sseParseErrors: this.sseParseErrors,
      hasText: this.textSeen,
      hasToolCalls: this.toolSeen,
      hasReasoning: this.reasoningSeen,
      ...(this.finish === undefined ? {} : { finishReason: this.finish }),
      truncated: this.truncated,
      retryErrors: [...this.retryErrors],
      ...(this.recoveredAfterCompletion ? { recoveredAfterCompletion: true } : {}),
      ...(errorClass === undefined ? {} : {
        error: { classification: errorClass, ...(errorClass === "provider_http" && this.httpStatus !== undefined ? { httpStatus: this.httpStatus } : {}) },
      }),
    };
  }
}

const DEFAULT_POST_COMPLETION_IDLE_TIMEOUT_MS = 5_000;

interface SseRecoveryState {
  observed: boolean;
  reason: string | undefined;
  truncated: boolean;
  parseErrors: number;
}

interface SseGraceOptions {
  callerSignal: AbortSignal;
  timeoutMs: number;
  onTimeout: () => void;
}

function linkAbortSignal(signal: AbortSignal): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    controller,
    cleanup: () => signal.removeEventListener("abort", onAbort),
  };
}

function resolvePostCompletionIdleTimeoutMs(policy: ModelClientPolicy): number {
  const configured = policy.postCompletionIdleTimeoutMs;
  if (configured !== undefined) {
    return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_POST_COMPLETION_IDLE_TIMEOUT_MS;
  }
  return Number.isFinite(policy.requestTimeoutMs) && policy.requestTimeoutMs > 0
    ? Math.min(DEFAULT_POST_COMPLETION_IDLE_TIMEOUT_MS, policy.requestTimeoutMs)
    : DEFAULT_POST_COMPLETION_IDLE_TIMEOUT_MS;
}

function canStartPostCompletionGrace(state: SseRecoveryState): boolean {
  return state.observed
    && !state.truncated
    && state.parseErrors === 0
    && ["stop", "tool_calls", "function_call"].includes(state.reason ?? "");
}

async function* sseData(body: AsyncIterable<Uint8Array>, recorder: ModelWireRecorder, onProgress?: () => void): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    recorder.byte(chunk.byteLength);
    onProgress?.();
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") return;
        if (payload) { recorder.record(); yield payload; }
      }
      newline = buffer.indexOf("\n");
    }
  }
  const last = buffer.trim();
  if (last.startsWith("data:")) {
    const payload = last.slice(5).trim();
    if (payload && payload !== "[DONE]") { recorder.record(); yield payload; }
  }
}

/**
 * #1238: a gateway can reset or stall the connection after the provider declared
 * the turn complete and before it writes `[DONE]` or closes the socket. The
 * reader cannot know that on its own, so each protocol hands over its live
 * completion state: once a terminal record was seen, either a post-completion
 * transport error or a silent tail beyond the grace timeout returns the parsed
 * turn, while failures before completion still propagate.
 */
async function* sseDataWithRecovery(
  body: AsyncIterable<Uint8Array>,
  recorder: ModelWireRecorder,
  onProgress: (() => void) | undefined,
  completion: () => SseRecoveryState,
  onRecovered: () => void,
  grace?: SseGraceOptions,
): AsyncGenerator<string> {
  const iterator = sseData(body, recorder, onProgress)[Symbol.asyncIterator]();
  let timedOutAfterCompletion = false;
  let finished = false;
  try {
    for (;;) {
      const state = completion();
      const timeoutMs = grace && grace.timeoutMs > 0 && canStartPostCompletionGrace(state)
        ? grace.timeoutMs
        : 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pendingNext = iterator.next();
      let stepPromise = pendingNext;
      if (timeoutMs > 0) {
        pendingNext.catch(() => {});
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            if (grace?.callerSignal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            timedOutAfterCompletion = true;
            grace?.onTimeout();
            reject(new Error("Model stream timed out after completion"));
          }, timeoutMs);
        });
        stepPromise = Promise.race([pendingNext, timeoutPromise]);
      }
      let step: IteratorResult<string>;
      try {
        step = await stepPromise;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (step.done) {
        finished = true;
        return;
      }
      yield step.value;
    }
  } catch (error) {
    const state = completion();
    const effectiveError = timedOutAfterCompletion && !grace?.callerSignal.aborted
      ? new Error("Model stream timed out after completion")
      : error;
    if (!canRecoverAfterCompletion(effectiveError, state.reason, state.observed, state.truncated, state.parseErrors)) {
      throw error;
    }
    onRecovered();
    recorder.markRecoveredAfterCompletion();
  } finally {
    if (!finished) {
      if (timedOutAfterCompletion) {
        // The grace timer already aborted the underlying transport; do not
        // hang teardown if a custom async iterable ignores the abort signal.
        void Promise.resolve(iterator.return(undefined)).catch(() => {});
      } else {
        await iterator.return(undefined);
      }
    }
  }
}

interface RequestOptions {
  body: string;
  headers: Record<string, string>;
  policy: ModelClientPolicy;
  proxy?: ResolvedProxy;
  signal: AbortSignal;
  url: string;
}

/** POST with a bounded retry budget for pre-stream failures (connect errors,
 *  429, 5xx). Once the stream starts flowing, errors surface to the caller. */
async function requestWithRetry(options: RequestOptions, recorder: ModelWireRecorder): Promise<{ body: AsyncIterable<Uint8Array> }> {
  const dispatcher = proxyDispatcher(options.proxy, options.url);
  const budget = options.policy.retryBudget;
  // #3170: with a shared budget the transport's own bound and the budget must both allow a resend.
  const mayResend = (attempt: number) => attempt < options.policy.maxRetries && (budget === undefined || budget.consumed < budget.maxRetries);
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= options.policy.maxRetries; attempt += 1) {
    if (options.signal.aborted) { await dispatcher?.close(); throw new Error("aborted"); }
    // A gateway that replays the whole stream re-enters this loop with attempt 0; the budget
    // remembers what the previous round already spent and refuses the send here, not upstream.
    if (attempt > 0 && budget !== undefined && !budget.take()) {
      await dispatcher?.close();
      throw new Error(lastError ? `Model endpoint is unavailable: ${lastError.message}` : "Model retry budget exhausted");
    }
    let statusCode: number;
    let responseBody: AsyncIterable<Uint8Array> & { dump(): Promise<void> };
    let retryAfterMs: number | undefined;
    let contentType: string | undefined;
    try {
      recorder.dispatch(options.body);
      const init = {
        method: "POST",
        headers: options.headers,
        body: options.body,
        signal: options.signal,
        bodyTimeout: 0,
        headersTimeout: options.policy.requestTimeoutMs,
        dispatcher,
      } as const;
      let headers: Record<string, string | string[] | undefined>;
      if (options.policy.fetchImpl) {
        const response = await options.policy.fetchImpl(options.url, init);
        statusCode = response.status;
        headers = Object.fromEntries(response.headers);
        const stream = response.body;
        responseBody = Object.assign((async function* () {
          const reader = stream?.getReader();
          if (!reader) return;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) return;
              yield part.value;
            }
          } finally { await reader.cancel(); }
        })(), { dump: async () => {} });
      } else {
        const response = await request(options.url, init);
        statusCode = response.statusCode;
        responseBody = response.body;
        headers = response.headers as Record<string, string | string[] | undefined>;
      }
      contentType = String(headers["content-type"] ?? "");
      recorder.headers(statusCode, headers);
      retryAfterMs = parseRetryAfter(headers["retry-after"]);
    } catch (error) {
      if (options.signal.aborted) { await dispatcher?.close(); throw new Error("aborted"); }
      lastError = error instanceof Error ? error : new Error(String(error));
      if (mayResend(attempt)) {
        recorder.retry(classifyModelWireError(error));
        await backoff(attempt, undefined, options.signal);
        continue;
      }
      await dispatcher?.close();
      throw new Error(`Model endpoint is unavailable: ${lastError.message}`);
    }
    if (statusCode >= 200 && statusCode < 300) {
      const isEventStream = /^text\/event-stream(?:\s*;|$)/i.test(contentType);
      const cap = isEventStream ? options.policy.maxEventStreamBytes ?? options.policy.maxResponseBytes : options.policy.maxResponseBytes;
      const body = boundedModelBody(responseBody, dispatcher, cap);
      if (options.policy.acceptJsonResponse && /^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(contentType ?? "")) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of body) {
          recorder.byte(chunk.byteLength);
          chunks.push(chunk);
        }
        // Consume this same response under the stream's byte/cancellation limits.
        // Never issue a second request or reinterpret a partial SSE stream as JSON.
        throw new ModelJsonResponse(Buffer.concat(chunks).toString("utf8"));
      }
      return { body };
    }
    let detail = (await collectBounded(responseBody, 2_000)).trim();
    for (const [key, value] of Object.entries(options.headers)) {
      if (["authorization", "x-api-key"].includes(key.toLowerCase())) {
        const secret = value.replace(/^Bearer\s+/i, "");
        if (secret) detail = detail.split(secret).join("[redacted]");
      }
    }
    const failure = new ModelRequestError(
      `Model request failed with status ${statusCode}${detail ? `: ${detail}` : ""}`,
      statusCode,
      detail,
      retryAfterMs,
    );
    // Node timers overflow above this delay and fire almost immediately.
    if ((statusCode === 429 || statusCode >= 500) && mayResend(attempt)
      && (retryAfterMs === undefined || retryAfterMs <= 2_147_483_647)) {
      lastError = failure;
      recorder.retry("provider_http");
      try {
        await backoff(attempt, retryAfterMs, options.signal);
      } catch (error) {
        await dispatcher?.close();
        throw error;
      }
      continue;
    }
    await dispatcher?.close();
    throw failure;
  }
  throw lastError ?? new Error("Model request failed");
}

export class ModelResponseSizeError extends Error {
  constructor(limit: number) {
    super(`Model response exceeds the byte limit (${limit} bytes)`);
  }
}

async function* boundedModelBody(body: AsyncIterable<Uint8Array>, dispatcher?: Dispatcher, cap = 16 * 1024 * 1024) {
  let bytes = 0;
  try {
    for await (const chunk of body) {
      bytes += chunk.byteLength;
      if (bytes > cap) throw new ModelResponseSizeError(cap);
      yield chunk;
    }
  } finally {
    await dispatcher?.close();
  }
}

async function collectBounded(body: AsyncIterable<Uint8Array>, cap: number): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  try {
    for await (const chunk of body) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length >= cap) break;
    }
  } catch {
    // Best-effort error detail only.
  }
  return text.slice(0, cap);
}

export function parseRetryAfter(header: string | string[] | undefined, now = Date.now()): number | undefined {
  if (typeof header !== "string") return;
  const value = header.trim();
  if (/^[0-9]+$/.test(value)) {
    const milliseconds = Number(value) * 1_000;
    return Number.isSafeInteger(milliseconds) ? milliseconds : Number.MAX_SAFE_INTEGER;
  }
  // HTTP dates start with a weekday. Date.parse alone accepts bare numbers,
  // signed values and other strings that are invalid Retry-After durations.
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value)) return;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - now);
}

async function backoff(attempt: number, retryAfterMs: number | undefined, signal: AbortSignal): Promise<void> {
  const delay = retryAfterMs ?? Math.min(4_000, 500 * 2 ** attempt);
  if (signal.aborted) throw new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

export function endpointRoot(baseUrl: string): string {
  return trimBase(baseUrl).replace(/\/(?:chat\/completions|responses|messages)$/, "");
}

export function isAnthropicEndpoint(baseUrl: string): boolean {
  return baseUrl.includes("/api/plan");
}

function endpointProtocol(endpoint: ModelEndpoint): ModelApiProtocol {
  return endpoint.apiProtocol ?? (isAnthropicEndpoint(endpoint.baseUrl)
    ? "anthropic-messages"
    : "openai-chat-completions");
}

function endpointVariant(endpoint: ModelEndpoint): ModelApiVariant {
  const protocol = endpointProtocol(endpoint);
  const configured = endpoint.apiVariant ?? DEFAULT_MODEL_API_VARIANT[protocol];
  const catalogVariant = lookupModelCatalog(endpoint.model)?.apiVariant;
  return catalogVariant && MODEL_API_VARIANTS[protocol].includes(catalogVariant)
    ? catalogVariant
    : configured;
}

function thinkingMode(endpoint: ModelEndpoint): ModelThinkingMode {
  return constrainCatalogThinking(endpoint.model, endpoint.thinkingMode, endpoint.thinkingEffort).mode;
}

function thinkingEffort(endpoint: ModelEndpoint): ModelThinkingEffort {
  return constrainCatalogThinking(endpoint.model, endpoint.thinkingMode, endpoint.thinkingEffort).effort;
}

function chatUrl(baseUrl: string): string {
  return `${endpointRoot(baseUrl)}/chat/completions`;
}

function responsesUrl(baseUrl: string): string {
  return `${endpointRoot(baseUrl)}/responses`;
}

function anthropicUrl(baseUrl: string): string {
  const base = endpointRoot(baseUrl);
  return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (isRecord(content)) {
    if (typeof content.text === "string") return content.text;
    if (typeof content.content === "string") return content.content;
    return contentText(content.content);
  }
  if (!Array.isArray(content)) return "";
  return content.map((item) => {
    if (!isRecord(item)) return "";
    if (typeof item.text === "string") return item.text;
    if (typeof item.content === "string") return item.content;
    return "";
  }).join("");
}

function reasoningText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(reasoningText).join("");
  if (!isRecord(value)) return "";
  for (const key of ["text", "content", "reasoning", "reasoning_content"]) {
    const text = reasoningText(value[key]);
    if (text) return text;
  }
  return "";
}

function splitInlineThinking(value: string): { text: string; thinking: string } {
  const thoughts: string[] = [];
  const text = value.replace(/<think>([\s\S]*?)<\/think>/gi, (_match, thought: string) => {
    if (thought.trim()) thoughts.push(thought);
    return "";
  });
  return { text: text.trimStart(), thinking: thoughts.join("\n") };
}

function chatThinkingFields(endpoint: ModelEndpoint): Record<string, unknown> {
  const mode = thinkingMode(endpoint);
  if (mode === "auto") return {};
  const enabled = mode === "enabled";
  switch (endpointVariant(endpoint)) {
    case "deepseek":
      return {
        thinking: { type: mode },
        ...(enabled ? { reasoning_effort: thinkingEffort(endpoint) } : {}),
      };
    case "kimi-k3":
      // K3 is always reasoning. `auto` omits the field and lets the official
      // default (`max`) apply; enabled sends only its top-level effort field.
      return enabled ? { reasoning_effort: thinkingEffort(endpoint) } : {};
    case "qwen":
      return { chat_template_kwargs: { enable_thinking: enabled } };
    case "minimax":
      return { reasoning_split: enabled };
    case "gemini":
      return enabled
        ? { reasoning_effort: ["xhigh", "max"].includes(thinkingEffort(endpoint)) ? "high" : thinkingEffort(endpoint) }
        : { reasoning_effort: "none" };
    default:
      return {};
  }
}

const thinkingControlFields = ["thinking", "reasoning_effort", "reasoning_split", "chat_template_kwargs"];
/**
 * Sampling fields a provider may refuse outright.
 *
 * #1265: an OpenAI-compatible gateway answered `400 … temperature is deprecated
 * for this model`. That is a rejection of the parameter, not a complaint about
 * its value, so the rule the thinking controls already use applies unchanged:
 * strip exactly what the 400 names and retry once.
 */
const samplingFields = ["temperature", "top_p"];
const cacheControlFields = ["prompt_cache_key"];
/**
 * #3170: `metadata` is an OpenAI-reserved field, but a strict compatible
 * gateway may still refuse it. The purpose also travels on a request header,
 * so dropping the body copy on a 400 costs a gateway nothing.
 */
const traceFields = ["metadata"];
const ANTHROPIC_CACHE_CONTROL_MARKER = "cache_control";
const MAX_PROMPT_CACHE_KEY_LENGTH = 64;
const EPHEMERAL_CACHE_CONTROL = Object.freeze({ type: "ephemeral" as const });
/** Everything one 400 may make this sender drop and retry without. */
const strippableFields = [...thinkingControlFields, ...samplingFields, ...cacheControlFields, ...traceFields];
interface ThinkingControlRequest { body: string; headers: Record<string, string>; url: string }
/**
 * A 400 proves a control was *rejected* only when it says so next to the field
 * name. A bare mention is not proof: "thinking budget exceeds max_tokens"
 * complains about the value of a control the provider accepts, and a body echo
 * names every field sent without rejecting any. These phrases are the ones
 * providers use for an unknown/unsupported parameter; deliberately not a bare
 * "invalid", which is what a generic "invalid request" says.
 */
const rejectedControlWording = /unsupported|not supported|does not support|unknown (?:parameter|field|argument|property|key)|unrecogni[sz]ed (?:[a-z]+ ){0,3}(?:parameter|field|argument|property|key)|invalid (?:parameter|field|argument|property|key)|unexpected (?:parameter|field|argument|property|key)|not allowed|not permitted|no such (?:parameter|field|argument)|deprecated|no longer (?:supported|available|accepted|used)|(?:has|have) been removed/;
/**
 * A complaint about a control's *value* or the *state* it was sent in is not a
 * rejection of the parameter. OpenAI answers `param: "reasoning_effort"` with
 * `code: invalid_value` when only the value is unsupported, and a gateway says
 * "temperature is not supported when thinking is enabled" about `temperature`.
 * Stripping the control would silently change the requested mode, so clauses
 * carrying these words are dropped before any rejection wording is looked for.
 */
const valueComplaintWording = /invalid value|unsupported value|not a valid value|supported values are|invalid_value|out of range|must be one of|must be between|must be (?:less|greater) than|should be between|when [a-z_ ]{0,40}(?:is|are) (?:enabled|on|set)/;
/**
 * A provider saying its default is the *only* value it takes. Every value the
 * caller could have sent is refused, so dropping the field changes nothing that
 * was possible and is a rejection, not a value complaint — the OpenAI reasoning
 * models answer `Unsupported value: 'temperature' does not support 0.7 with this
 * model. Only the default (1) is supported.` A bare "does not support 0.7" is not
 * enough: another value might work there.
 */
const defaultOnlyWording = /only the default|default (?:value )?is the only|only its default/;
/** How close the rejection word must be to the field name to describe it. */
const rejectedControlWordingWindow = 80;
const rejectedFieldsByEndpoint = new Map<string, Set<string>>();

/** `detail` (lower-cased) without the clauses that complain about a value or a state. */
function withoutValueComplaints(detail: string): string {
  return detail
    .split(/[.;]\s*|\r?\n/)
    .filter((clause) => !valueComplaintWording.test(clause))
    .join(". ");
}

function rejectedFieldEndpointKey(endpoint: ModelEndpoint): string {
  return [endpointRoot(endpoint.baseUrl), endpoint.model, endpointProtocol(endpoint), endpointVariant(endpoint)].join("\0");
}

function withoutFields(request: ThinkingControlRequest, fields: readonly string[] = strippableFields) {
  let body: Record<string, unknown>;
  try { body = JSON.parse(request.body) as Record<string, unknown>; } catch { return undefined; }
  if (!fields.some((field) => field in body)) return undefined;
  for (const field of fields) delete body[field];
  return { ...request, body: JSON.stringify(body) };
}

/**
 * Whether `field` is the one a "default is the only value" 400 refuses.
 *
 * Not a distance test. A body echo names every field the request carried, and a
 * sentence may name another field as the way around the refusal — either would be
 * stripped by proximity, and the stripped set is remembered for the endpoint, so
 * an over-stripped `top_p` or `thinking` stays gone on every later turn.
 *
 * Two things count as evidence: the provider's own `param` pointer naming the
 * field, or the field being the subject of the claim in the provider's own
 * message — named before it, or introduced by it with "for"/"of".
 */
function fieldRefusedByDefaultOnly(lower: string, field: string): boolean {
  if (rejectsByParamPointer(lower, field)) return true;
  const message = errorMessageText(lower);
  const claimAt = message.search(defaultOnlyWording);
  if (claimAt < 0) return false;
  const fieldAt = message.indexOf(field);
  if (fieldAt < 0) return false;
  // Before the claim, the field is what the refusal is about.
  if (fieldAt < claimAt) return true;
  // After it, the field is only the subject when the claim introduces it —
  // "the default value for temperature is supported" — and not when the provider
  // is offering it instead, which is "Use top_p to vary the sampling".
  return /\b(?:for|of)\s+[\s"'[(]*$/u.test(message.slice(claimAt, fieldAt));
}

/** The provider's own message text, without any echoed request body. */
function errorMessageText(lower: string): string {
  const messages = [...lower.matchAll(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/gu)].map((match) => match[1] ?? "");
  return messages.length ? messages.join(" ") : lower;
}

/** The provider's `param` pointer naming `field`. */
function rejectsByParamPointer(lower: string, field: string): boolean {
  return new RegExp(`"param"\\s*:\\s*"[^"]*${field}`).test(lower);
}

/** Whether `detail` rejects `field`, not merely mentions it: either the
 *  provider's own `param` pointer names it, or a rejection phrase sits within a
 *  short window of the name. A value or state complaint proves neither, even
 *  when it points at the field. */
function detailRejectsField(lower: string, field: string): boolean {
  if (rejectsByParamPointer(lower, field) && !valueComplaintWording.test(lower)) return true;
  const claims = withoutValueComplaints(lower);
  for (let at = claims.indexOf(field); at !== -1; at = claims.indexOf(field, at + field.length)) {
    const window = claims.slice(
      Math.max(0, at - rejectedControlWordingWindow),
      at + field.length + rejectedControlWordingWindow,
    );
    if (rejectedControlWording.test(window)) return true;
  }
  return false;
}

/**
 * The fields `detail` rejects — thinking controls and sampling knobs alike — judged by
 * the rule the streamed sender
 * uses: the provider's own `param` pointer names the field, or a rejection
 * phrase sits next to it; a complaint about a field's value or the state it was
 * sent in proves nothing, and a body echo names every field without rejecting
 * any. The one exception is a provider that says its default is the only value
 * it takes — every value the caller could send is refused there, so the field is
 * stripped (see `fieldRefusedByDefaultOnly`).
 *
 * Exported for callers that own their own retry. The non-stream boundary in
 * `completion.ts` deliberately carries no fallback (see its doc comment), so a
 * caller such as the Settings connectivity probe strips exactly the controls a
 * 400 named and retries once itself — after intersecting with
 * {@link carriedRequestFields}, because a 400 can name a control the request
 * never carried.
 */
export function rejectedRequestFields(detail: string): Set<string> {
  const lower = detail.toLowerCase();
  // A body that complains about a value strips nothing, whatever else it says.
  // The per-field rules below are precise about a *rejection*, but a value
  // complaint arrives in too many shapes to be matched clause by clause — vLLM
  // answers `{"message":"temperature must be between 0 and 2","param":"temperature"}`
  // and Gemini `"Only the default (1) is supported."` with no `code` field at all.
  // Dropping the field there would run the turn at the provider's default
  // sampling, which is the silent behaviour change this rule exists to avoid, so
  // the conservative answer wins: keep the field and let the request fail.
  //
  // The exception is `defaultOnly`: a provider that says its default is the only
  // value it takes refuses every value the caller could send, so there is nothing
  // to keep — the field is stripped and the turn runs at that only possible value.
  const defaultOnly = defaultOnlyWording.test(lower);
  if (!defaultOnly && valueComplaintWording.test(lower)) return new Set();
  return new Set(strippableFields.filter((field) => detailRejectsField(lower, field)
    || (field === "chat_template_kwargs" && detailRejectsField(lower, "enable_thinking"))
    || (defaultOnly && fieldRefusedByDefaultOnly(lower, field))));
}

/**
 * The fields `body` — a serialized chat request — actually carries.
 *
 * Only useful together with {@link rejectedRequestFields}: a 400 names
 * what the endpoint refused, never what this request sent. Which controls a
 * variant injects cannot be answered from the endpoint either, because the mode
 * is resolved through the catalog first (`constrainCatalogThinking` may rewrite
 * `auto` to a model's declared default), so the serialized body is the only
 * trustworthy answer. A caller that strips a control it never sent reports a
 * recovery that did not happen and pays a second request to learn nothing.
 */
export function carriedRequestFields(body: string): Set<string> {
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { return new Set(); }
  return new Set(strippableFields.filter((field) => field in parsed));
}

function normalizePromptCacheKey(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_PROMPT_CACHE_KEY_LENGTH) return trimmed;
  return `sd-pc-${createHash("sha256").update(trimmed).digest("hex").slice(0, MAX_PROMPT_CACHE_KEY_LENGTH - 6)}`;
}

function joinedSystemPrompt(systemPrompt: string, cache: ModelPromptCacheOptions | undefined): string {
  const suffix = cache?.systemVolatileSuffix;
  if (!suffix) return systemPrompt;
  return systemPrompt ? `${systemPrompt}\n\n${suffix}` : suffix;
}

function isCacheableAnthropicBlock(block: AnthropicBlock): boolean {
  const type = block.type;
  if (typeof type !== "string" || !type || type === "thinking" || type === "redacted_thinking") return false;
  if (type === "text") return typeof block.text === "string" && block.text.length > 0;
  return true;
}

function withAnthropicHistoryBreakpoint(
  messages: Array<{ content: AnthropicBlock[]; role: "assistant" | "user" }>,
): Array<{ content: AnthropicBlock[]; role: "assistant" | "user" }> {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex]!;
    for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex -= 1) {
      const block = message.content[blockIndex]!;
      if (!isCacheableAnthropicBlock(block)) continue;
      const updatedMessages = messages.slice();
      const updatedContent = message.content.slice();
      updatedContent[blockIndex] = { ...block, cache_control: { ...EPHEMERAL_CACHE_CONTROL } };
      updatedMessages[messageIndex] = { ...message, content: updatedContent };
      return updatedMessages;
    }
  }
  return messages;
}

function anthropicSystemField(systemPrompt: string, cache: ModelPromptCacheOptions | undefined): string | AnthropicBlock[] {
  if (!cache?.anthropicBreakpoints) return joinedSystemPrompt(systemPrompt, cache);
  const blocks: AnthropicBlock[] = [];
  if (systemPrompt) {
    blocks.push({ type: "text", text: systemPrompt, cache_control: { ...EPHEMERAL_CACHE_CONTROL } });
  }
  if (cache.systemVolatileSuffix) {
    blocks.push({ type: "text", text: cache.systemVolatileSuffix });
  }
  return blocks.length ? blocks : "";
}

function stripCacheControlFromList(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  let removed = false;
  for (const item of items) {
    if (isRecord(item) && ANTHROPIC_CACHE_CONTROL_MARKER in item) {
      delete item[ANTHROPIC_CACHE_CONTROL_MARKER];
      removed = true;
    }
  }
  return removed;
}

function stripAnthropicCacheControl(request: ThinkingControlRequest): ThinkingControlRequest | undefined {
  let body: Record<string, unknown>;
  try { body = JSON.parse(request.body) as Record<string, unknown>; } catch { return undefined; }
  let removed = false;
  if (Array.isArray(body.system)) {
    const hadBreakpoint = stripCacheControlFromList(body.system);
    if (hadBreakpoint) removed = true;
    if (body.system.every((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")) {
      body.system = body.system.map((block) => (block as { text: string }).text).filter(Boolean).join("\n\n");
    }
  }
  if (stripCacheControlFromList(body.tools)) removed = true;
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (isRecord(message) && stripCacheControlFromList(message.content)) removed = true;
    }
  }
  return removed ? { ...request, body: JSON.stringify(body) } : undefined;
}

function retryWithoutAnthropicCacheControl(request: ThinkingControlRequest, error: unknown): ThinkingControlRequest | undefined {
  if (!(error instanceof ModelRequestError) || error.statusCode !== 400) return undefined;
  const lower = error.responseDetail.toLowerCase();
  if (!lower.includes(ANTHROPIC_CACHE_CONTROL_MARKER)) return undefined;
  if (valueComplaintWording.test(lower) || !detailRejectsField(lower, ANTHROPIC_CACHE_CONTROL_MARKER)) return undefined;
  return stripAnthropicCacheControl(request);
}

function rejectedCarriedFields(
  request: Pick<ThinkingControlRequest, "body">,
  detail: string,
  allowedFields: readonly string[] = strippableFields,
): Set<string> {
  const allowed = new Set(allowedFields);
  const carried = carriedRequestFields(request.body);
  return new Set([...rejectedRequestFields(detail)].filter((field) => allowed.has(field) && carried.has(field)));
}

function retryWithoutRejectedFields(
  request: ThinkingControlRequest,
  error: unknown,
  allowedFields: readonly string[] = strippableFields,
) {
  if (!(error instanceof ModelRequestError)) return undefined;
  return rejectedFieldsFallback(request, error.statusCode, error.responseDetail, allowedFields);
}

/** The stripped request for a 400 that rejected controls it carried, or
 *  `undefined` when the 400 does not prove a rejection (a failed status, a value
 *  complaint, a body echo). */
function rejectedFieldsFallback(
  request: ThinkingControlRequest,
  status: number | undefined,
  detail: string,
  allowedFields: readonly string[] = strippableFields,
) {
  if (status !== 400 || !/(thinking|reasoning|enable_thinking|chat_template_kwargs|temperature|top_p|prompt_cache_key|metadata)/i.test(detail)) return undefined;
  // Strip exactly what this 400 named: a control it did not complain about is
  // still wanted, and dropping all controls would silently disable a mode the
  // provider accepts.
  const fields = rejectedCarriedFields(request, detail, allowedFields);
  if (!fields.size) return undefined;
  const fallback = withoutFields(request, [...fields]);
  if (!fallback) return undefined;
  return { fallback, fields };
}

function withoutKnownRejectedFields(
  endpoint: ModelEndpoint,
  request: ThinkingControlRequest,
  preserveThinkingControl: boolean,
  allowedFields: readonly string[] = strippableFields,
): ThinkingControlRequest {
  const allowed = new Set(allowedFields);
  const known = rejectedFieldsByEndpoint.get(rejectedFieldEndpointKey(endpoint));
  const fields = [...(known ?? [])].filter(field => allowed.has(field) && (!preserveThinkingControl || !thinkingControlFields.includes(field)));
  return (fields.length ? withoutFields(request, fields) : undefined) ?? request;
}

async function sendWithRejectedFieldsFallback(
  endpoint: ModelEndpoint,
  original: ThinkingControlRequest,
  policy: ModelClientPolicy,
  signal: AbortSignal,
  recorder: ModelWireRecorder,
  preserveThinkingControl: boolean,
  allowedFields: readonly string[],
): Promise<Awaited<ReturnType<typeof requestWithRetry>>> {
  let request = withoutKnownRejectedFields(endpoint, original, preserveThinkingControl, allowedFields);
  const originalFields = JSON.parse(original.body) as Record<string, unknown>;
  const effectiveFields = JSON.parse(request.body) as Record<string, unknown>;
  recorder.removed(allowedFields.filter(field => field in originalFields && !(field in effectiveFields)));
  // A provider may report unknown fields one 400 at a time, so each 400 strips
  // only the fields it names and the request is reissued. The memory is written
  // once such a request actually succeeds: a fallback that itself fails (429,
  // 5xx, 401, timeout) has proved nothing and must not downgrade the endpoint.
  let streamed: Awaited<ReturnType<typeof requestWithRetry>> | undefined;
  let lastError: unknown;
  const rejectedHere = new Set<string>();
  for (let attempt = 0; attempt <= allowedFields.length; attempt += 1) {
    try {
      streamed = await requestWithRetry({ ...request, policy, proxy: endpoint.proxy, signal }, recorder);
      break;
    } catch (error) {
      lastError = error;
      const retry = retryWithoutRejectedFields(request, error, allowedFields);
      if (!retry || (preserveThinkingControl && [...retry.fields].some(field => thinkingControlFields.includes(field)))) throw error;
      for (const field of retry.fields) rejectedHere.add(field);
      recorder.removed(retry.fields);
      recorder.retry("provider_http");
      request = retry.fallback;
    }
  }
  if (!streamed) throw lastError;
  if (rejectedHere.size) rememberRejectedFields(endpoint, rejectedHere);
  return streamed;
}

function rememberRejectedFields(endpoint: ModelEndpoint, fields: Iterable<string>): void {
  const key = rejectedFieldEndpointKey(endpoint);
  rejectedFieldsByEndpoint.set(key, new Set([...(rejectedFieldsByEndpoint.get(key) ?? []), ...fields]));
}

interface OpenAiToolCallFragment {
  function?: { arguments?: string; name?: string };
  id?: string;
  index?: number;
  type?: string;
  [key: string]: unknown;
}

function chatHistory(history: AgentHistoryMessage[], variant: ModelApiVariant): AgentHistoryMessage[] {
  return history.map((message) => {
    const result: AgentHistoryMessage = {
      role: message.role,
      content: message.content ?? "",
    };
    if (typeof message.name === "string") result.name = message.name;
    if (typeof message.tool_call_id === "string") result.tool_call_id = message.tool_call_id;
    if (message.role === "assistant") {
      if ((variant === "deepseek" || variant === "kimi-k3")
        && typeof message.reasoning_content === "string" && message.reasoning_content) {
        result.reasoning_content = message.reasoning_content;
      }
      if (variant === "qwen" && message.reasoning !== undefined) result.reasoning = structuredClone(message.reasoning);
      if (Array.isArray(message.tool_calls)) {
        result.tool_calls = message.tool_calls.map((raw) => {
          if (!isRecord(raw)) return raw;
          const call: Record<string, unknown> = {
            id: raw.id,
            type: raw.type ?? "function",
            function: isRecord(raw.function) ? structuredClone(raw.function) : raw.function,
          };
          if (variant === "gemini") {
            if (raw.thought_signature !== undefined) call.thought_signature = raw.thought_signature;
            if (raw.thoughtSignature !== undefined) call.thoughtSignature = raw.thoughtSignature;
            // Current Gemini OpenAI-compat places the signature at
            // tool_calls[].extra_content.google.thought_signature and requires
            // it back verbatim in history, or multi-turn tool calls fail 400.
            if (raw.extra_content !== undefined) call.extra_content = structuredClone(raw.extra_content);
          }
          return call;
        });
      }
    }
    return result;
  });
}

/** Error payloads are provider-controlled and may echo authorization values. */
function streamErrorDetail(value: unknown, endpoint: ModelEndpoint): string {
  let detail = typeof value === "string" ? value : JSON.stringify(value) ?? "unknown";
  if (endpoint.apiToken) detail = detail.split(endpoint.apiToken).join("[redacted]");
  return detail.slice(0, 2_000);
}

function canRecoverAfterCompletion(
  error: unknown,
  completionReason: string | undefined,
  completionObserved: boolean,
  truncated: boolean,
  parseErrors: number,
): boolean {
  return canStartPostCompletionGrace({
    observed: completionObserved,
    reason: completionReason,
    truncated,
    parseErrors,
  }) && ["network", "timeout"].includes(classifyModelWireError(error));
}

async function streamOpenAiTurn(
  endpoint: ModelEndpoint,
  systemPrompt: string,
  history: AgentHistoryMessage[],
  tools: WireToolSpec[],
  policy: ModelClientPolicy,
  signal: AbortSignal,
  callbacks: ModelStreamCallbacks,
  recorder: ModelWireRecorder,
  grace?: SseGraceOptions,
): Promise<ModelTurn> {
  const variant = endpointVariant(endpoint);
  const preserveThinkingControl = policy.preserveThinkingControl === true;
  const original = createModelRequest(endpoint, systemPrompt, history, tools, policy, true);
  const { body } = await sendWithRejectedFieldsFallback(
    endpoint, original, policy, signal, recorder, preserveThinkingControl, strippableFields,
  );

  let text = "";
  let deepseekReasoning = "";
  let qwenReasoning: unknown;
  const minimaxReasoning: unknown[] = [];
  const fragments = new Map<number, OpenAiToolCallFragment>();
  const emitTool = toolDeltaEmitter(callbacks);
  let usage: AgentModelUsage | undefined;
  let truncated = false;
  let completionObserved = false;
  let completionReason: string | undefined;
  let recoveredAfterCompletion = false;
  const buffersInlineThinking = variant === "minimax" || variant === "ollama";

  const streamDiagnostics = { protocol: "openai-chat-completions" as const, unparseableSsePayloads: 0, toolCallDeltasWithoutIndex: 0 };
  for await (const payload of sseDataWithRecovery(body, recorder, callbacks.onProgress, () => ({
    observed: completionObserved,
    reason: completionReason,
    truncated,
    parseErrors: streamDiagnostics.unparseableSsePayloads,
  }), () => { recoveredAfterCompletion = true; }, grace)) {
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      streamDiagnostics.unparseableSsePayloads += 1;
      recorder.parseError();
      continue;
    }
    if (chunk.error) throw new Error(`Chat API error: ${streamErrorDetail(chunk.error, endpoint)}`);
    const chunkUsage = normalizeUsage(chunk.usage, "openai-chat-completions");
    if (chunkUsage) usage = chunkUsage;
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    if (choices.length && isRecord(choices[0]) && typeof choices[0].finish_reason === "string") {
      completionObserved = true;
      completionReason = choices[0].finish_reason;
      recorder.finishReason(completionReason);
    }
    // Read before the `delta` guard below: the chunk that carries
    // `finish_reason` is the closing one, and it has no delta.
    if (choices.length && isRecord(choices[0]) && choices[0].finish_reason === "length") {
      truncated = true;
      recorder.markTruncated();
    }
    const delta = choices.length && isRecord(choices[0]) && isRecord(choices[0].delta)
      ? choices[0].delta
      : undefined;
    if (!delta) continue;

    if ((variant === "deepseek" || variant === "kimi-k3") && typeof delta.reasoning_content === "string") {
      deepseekReasoning += delta.reasoning_content;
      callbacks.onThinkingDelta?.(delta.reasoning_content);
    } else if (variant === "qwen" && delta.reasoning !== undefined) {
      if (typeof delta.reasoning === "string") {
        qwenReasoning = `${typeof qwenReasoning === "string" ? qwenReasoning : ""}${delta.reasoning}`;
      } else {
        qwenReasoning = structuredClone(delta.reasoning);
      }
      const thought = reasoningText(delta.reasoning);
      if (thought) callbacks.onThinkingDelta?.(thought);
    } else if (variant === "minimax" && Array.isArray(delta.reasoning_details)) {
      minimaxReasoning.push(...structuredClone(delta.reasoning_details));
      const thought = reasoningText(delta.reasoning_details);
      if (thought) callbacks.onThinkingDelta?.(thought);
    } else if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      // A gateway that serves a reasoning model under the plain `openai`
      // dialect still streams the thought in `reasoning_content` — Volcengine
      // Ark, SiliconFlow and vLLM all do. Dropping it left the user watching an
      // idle screen for the whole reasoning phase while the text was on the
      // wire. Only display: the variants whose contract requires the thought to
      // come back in the next request echo it in `assistantMessage` below, and
      // an endpoint that never asked for it must not receive an unknown field.
      callbacks.onThinkingDelta?.(delta.reasoning_content);
    }

    if (typeof delta.content === "string" && delta.content) {
      text += delta.content;
      if (!buffersInlineThinking) callbacks.onTextDelta?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls) {
        if (!isRecord(raw)) continue;
        if (typeof raw.index !== "number") streamDiagnostics.toolCallDeltasWithoutIndex += 1;
        const index = typeof raw.index === "number" ? raw.index : fragments.size;
        const existing = fragments.get(index) ?? { function: { arguments: "", name: "" } };
        for (const [key, value] of Object.entries(raw)) {
          if (key === "index" || key === "function") continue;
          if (value !== undefined && value !== null) existing[key] = value;
        }
        if (isRecord(raw.function)) {
          const fn = existing.function ?? { arguments: "", name: "" };
          if (typeof raw.function.name === "string" && raw.function.name) fn.name = raw.function.name;
          if (typeof raw.function.arguments === "string") fn.arguments = (fn.arguments ?? "") + raw.function.arguments;
          existing.function = fn;
        }
        fragments.set(index, existing);
        emitTool(index, existing.id, existing.function?.name, existing.function?.arguments ?? "");
      }
    }
  }

  if (buffersInlineThinking) {
    const split = splitInlineThinking(text);
    text = split.text;
    if (split.thinking && !reasoningText(minimaxReasoning).includes(split.thinking)) {
      callbacks.onThinkingDelta?.(split.thinking);
    }
    if (text) callbacks.onTextDelta?.(text);
  }
  const orderedFragments = [...fragments.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value);
  if (orderedFragments.some(f => f.function?.name && !(typeof f.id === "string" && f.id))) throw new Error("Chat completion omitted a tool call ID");
  const wireToolCalls = orderedFragments.map((fragment) => ({
    ...fragment,
    id: typeof fragment.id === "string" && fragment.id ? fragment.id : `call_${randomUUID()}`,
    type: typeof fragment.type === "string" && fragment.type ? fragment.type : "function",
    function: { name: fragment.function?.name ?? "", arguments: fragment.function?.arguments ?? "" },
  }));
  const toolCalls = wireToolCalls.filter((call) => call.function.name).map((call): NormalizedToolCall => {
    const parsed = parseToolCallArgs(call.function.arguments);
    return { args: parsed.args, id: call.id, name: call.function.name, ...(parsed.error ? { argsParseError: parsed.error } : {}) };
  });
  if (recoveredAfterCompletion && (wireToolCalls.some((call) => !call.function.name) || toolCalls.some((call) => call.argsParseError))) {
    throw new Error("Model stream ended after completion with incomplete tool arguments");
  }
  const assistantMessage: AgentHistoryMessage = {
    role: "assistant",
    content: text,
    ...(wireToolCalls.length ? { tool_calls: wireToolCalls } : {}),
    ...((variant === "deepseek" || variant === "kimi-k3") && deepseekReasoning
      ? { reasoning_content: deepseekReasoning }
      : {}),
    ...(variant === "qwen" && qwenReasoning !== undefined ? { reasoning: qwenReasoning } : {}),
    ...(variant === "minimax" && minimaxReasoning.length ? { reasoning_details: minimaxReasoning } : {}),
  };
  recorder.final({
    hasText: Boolean(text.trim()),
    hasToolCalls: toolCalls.length > 0,
    truncated,
    hasReasoning: Boolean(deepseekReasoning.trim() || reasoningText(qwenReasoning) || reasoningText(minimaxReasoning)),
  });
  return { assistantMessage, toolCalls, streamDiagnostics, completionObserved, ...(usage ? { usage } : {}), ...(truncated ? { truncated } : {}) };
}

function imageParts(content: unknown, protocol: "responses" | "anthropic"): Record<string, unknown>[] {
  if (!Array.isArray(content)) return [{ type: protocol === "responses" ? "input_text" : "text", text: contentText(content) }];
  return content.map((part: unknown) => {
    if (!isRecord(part)) throw new Error("Unsupported model content part");
    if (part.type === "text" && typeof part.text === "string") return { type: protocol === "responses" ? "input_text" : "text", text: part.text };
    if (part.type !== "image_url" || !isRecord(part.image_url) || typeof part.image_url.url !== "string") throw new Error("Unsupported model content part");
    if (protocol === "responses") return { type: "input_image", image_url: part.image_url.url, detail: part.image_url.detail ?? "auto" };
    const match = part.image_url.url.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!match) throw new Error("Messages image input requires a base64 PNG, JPEG, GIF or WebP data URL");
    return { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } };
  });
}

function responsesInput(history: AgentHistoryMessage[]): unknown[] {
  const input: unknown[] = [];
  for (const message of history) {
    if (message.role === "assistant" && Array.isArray(message.response_items)) {
      input.push(...structuredClone(message.response_items));
      // Some compatible streams omit the text-item snapshot. Keep observed text
      // alongside native reasoning/tool state rather than dropping it on replay.
      const hasText = message.response_items.some(item => isRecord(item) && item.type === "message" && contentText(item.content));
      if (!hasText && contentText(message.content)) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: contentText(message.content) }] });
    } else if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: typeof message.tool_call_id === "string" ? message.tool_call_id : "",
        output: contentText(message.content),
      });
    } else if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      if (contentText(message.content)) input.push({ role: "assistant", content: [{ type: "output_text", text: contentText(message.content) }] });
      for (const call of message.tool_calls) {
        if (!isRecord(call) || !isRecord(call.function)) throw new Error("Invalid tool call history");
        input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
    } else if (message.role === "user" || message.role === "assistant") {
      input.push({
        type: "message",
        role: message.role,
        content: message.role === "user" ? imageParts(message.content, "responses") : [{ type: "output_text", text: contentText(message.content) }],
      });
    }
  }
  return input;
}

function responsesReasoning(endpoint: ModelEndpoint): Record<string, unknown> {
  const mode = thinkingMode(endpoint);
  if (mode === "auto") return {};
  if (mode === "disabled") return { reasoning: { effort: "none" } };
  return { reasoning: { effort: thinkingEffort(endpoint), summary: "auto" } };
}

async function streamResponsesTurn(
  endpoint: ModelEndpoint,
  systemPrompt: string,
  history: AgentHistoryMessage[],
  tools: WireToolSpec[],
  policy: ModelClientPolicy,
  signal: AbortSignal,
  callbacks: ModelStreamCallbacks,
  recorder: ModelWireRecorder,
  grace?: SseGraceOptions,
): Promise<ModelTurn> {
  const original = createModelRequest(endpoint, systemPrompt, history, tools, policy, true);
  const { body } = await sendWithRejectedFieldsFallback(
    endpoint, original, policy, signal, recorder, false, cacheControlFields,
  );

  let text = "";
  let usage: AgentModelUsage | undefined;
  let truncated = false;
  let completionObserved = false;
  const items = new Map<number, Record<string, unknown>>();
  const partialItems = new Map<number, Record<string, unknown>>();
  const emitTool = toolDeltaEmitter(callbacks);
  const streamDiagnostics = { protocol: "openai-responses" as const, unparseableSsePayloads: 0 };
  let recoveredAfterCompletion = false;
  for await (const payload of sseDataWithRecovery(body, recorder, callbacks.onProgress, () => ({
    observed: completionObserved,
    // Responses reports a completed/incomplete status instead of a finish reason.
    reason: truncated ? "length" : "stop",
    truncated,
    parseErrors: streamDiagnostics.unparseableSsePayloads,
  }), () => { recoveredAfterCompletion = true; }, grace)) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      streamDiagnostics.unparseableSsePayloads += 1;
      recorder.parseError();
      continue;
    }
    if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
      text += event.delta;
      callbacks.onTextDelta?.(event.delta);
    } else if ((event.type === "response.reasoning_text.delta" || event.type === "response.reasoning_summary_text.delta")
      && typeof event.delta === "string") {
      // Delta-only providers never send `output_item.done`, so the record has to
      // learn about the thinking here as well.
      recorder.reasoning(event.delta);
      callbacks.onThinkingDelta?.(event.delta);
    } else if (event.type === "response.output_item.added" && isRecord(event.item)) {
      const index = typeof event.output_index === "number" ? event.output_index : partialItems.size;
      partialItems.set(index, structuredClone(event.item));
      if (event.item.type === "function_call") emitTool(index, event.item.call_id, event.item.name,
        typeof event.item.arguments === "string" ? event.item.arguments : "");
    } else if (event.type === "response.function_call_arguments.delta" && typeof event.output_index === "number" && typeof event.delta === "string") {
      const item = partialItems.get(event.output_index);
      if (item) {
        item.arguments = `${typeof item.arguments === "string" ? item.arguments : ""}${event.delta}`;
        emitTool(event.output_index, item.call_id, item.name, item.arguments as string);
      }
    } else if (event.type === "response.output_item.done" && isRecord(event.item)) {
      const index = typeof event.output_index === "number" ? event.output_index : items.size;
      items.set(index, structuredClone(event.item));
      // A provider may complete a reasoning item without streaming its deltas;
      // the record still has to say the budget went to thinking.
      if (event.item.type === "reasoning") recorder.reasoning(reasoningText(event.item.summary ?? event.item.content));
      if (event.item.type === "function_call") emitTool(index, event.item.call_id, event.item.name,
        typeof event.item.arguments === "string" ? event.item.arguments : "{}");
    } else if ((event.type === "response.completed" || event.type === "response.incomplete") && isRecord(event.response)) {
      completionObserved = true;
      usage = normalizeUsage(event.response.usage, "openai-responses") ?? usage;
      truncated = event.type === "response.incomplete";
      // Responses reports a completed/incomplete status, not a finish reason.
      recorder.finishReason(truncated ? "length" : "stop");
      if (truncated) recorder.markTruncated();
    } else if (event.type === "error") {
      throw new Error(`Responses API error: ${streamErrorDetail(event.message ?? "unknown", endpoint)}`);
    } else if (event.type === "response.failed") {
      throw new Error(`Responses API failed${isRecord(event.response) && isRecord(event.response.error) && typeof event.response.error.message === "string" ? `: ${streamErrorDetail(event.response.error.message, endpoint)}` : ""}`);
    }
  }
  if (truncated) for (const [index, item] of partialItems) if (!items.has(index)) items.set(index, item);
  const responseItems = [...items.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
  if (!text) {
    text = responseItems.filter((item) => item.type === "message")
      .map((item) => contentText(item.content)).join("");
    if (text) callbacks.onTextDelta?.(text);
  }
  const functionCalls = responseItems.filter((item) => item.type === "function_call");
  if (functionCalls.some(c => typeof c.call_id !== "string" || !c.call_id)) throw new Error("Responses completion omitted a tool call ID");
  const wireToolCalls = functionCalls.map((item) => ({
    id: typeof item.call_id === "string" ? item.call_id : `call_${randomUUID()}`,
    type: "function",
    response_item_id: item.id,
    function: {
      name: typeof item.name === "string" ? item.name : "",
      arguments: typeof item.arguments === "string" ? item.arguments : "{}",
    },
  }));
  const toolCalls = wireToolCalls.filter((call) => call.function.name).map((call): NormalizedToolCall => {
    const parsed = parseToolCallArgs(call.function.arguments);
    return { args: parsed.args, id: call.id, name: call.function.name, ...(parsed.error ? { argsParseError: parsed.error } : {}) };
  });
  if (recoveredAfterCompletion && (wireToolCalls.some((call) => !call.function.name) || toolCalls.some((call) => call.argsParseError))) {
    throw new Error("Model stream ended after completion with incomplete tool arguments");
  }
  recorder.final({
    hasText: Boolean(text.trim()),
    hasToolCalls: toolCalls.length > 0,
    truncated,
    hasReasoning: responseItems.some((item) => item.type === "reasoning"
      && Boolean(reasoningText(item.summary ?? item.content).trim())),
  });
  return {
    assistantMessage: {
      role: "assistant",
      content: text,
      response_items: responseItems,
      ...(wireToolCalls.length ? { tool_calls: wireToolCalls } : {}),
    },
    toolCalls,
    streamDiagnostics,
    completionObserved,
    ...(usage ? { usage } : {}),
    ...(truncated ? { truncated } : {}),
  };
}

type AnthropicBlock = Record<string, unknown>;

/** Translate canonical history into Anthropic Messages while preserving raw
 * thinking/redacted-thinking blocks from earlier assistant turns verbatim. */
export function toAnthropicMessages(history: AgentHistoryMessage[]): Array<{ content: AnthropicBlock[]; role: "assistant" | "user" }> {
  const messages: Array<{ content: AnthropicBlock[]; role: "assistant" | "user" }> = [];
  const push = (role: "assistant" | "user", blocks: AnthropicBlock[]) => {
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const message of history) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      push("user", imageParts(message.content, "anthropic"));
    } else if (message.role === "assistant") {
      if (Array.isArray(message.anthropic_content)) {
        push("assistant", structuredClone(message.anthropic_content).filter(isRecord));
        continue;
      }
      const blocks: AnthropicBlock[] = [];
      const text = contentText(message.content);
      if (text) blocks.push({ type: "text", text });
      for (const raw of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        if (!isRecord(raw) || !isRecord(raw.function) || typeof raw.id !== "string" || !raw.id) throw new Error("Invalid tool call history");
        const parsed = parseToolCallArgs(typeof raw.function.arguments === "string" ? raw.function.arguments : "");
        if (parsed.error) throw new Error("Cannot replay malformed tool arguments");
        blocks.push({
          type: "tool_use",
          id: typeof raw.id === "string" ? raw.id : `call_${randomUUID()}`,
          name: typeof raw.function.name === "string" ? raw.function.name : "",
          input: parsed.args,
        });
      }
      if (blocks.length) push("assistant", blocks);
    } else if (message.role === "tool") {
      push("user", [{
        type: "tool_result",
        tool_use_id: typeof message.tool_call_id === "string" ? message.tool_call_id : "",
        content: contentText(message.content) || " ",
      }]);
    }
  }
  return messages;
}

function anthropicThinkingFields(endpoint: ModelEndpoint, maxTokens: number): Record<string, unknown> {
  const mode = thinkingMode(endpoint);
  if (mode === "auto") return {};
  if (mode === "disabled") return { thinking: { type: "disabled" } };
  if (endpointVariant(endpoint) === "anthropic-legacy") {
    if (maxTokens <= 1_024) {
      throw new Error("Anthropic legacy thinking requires max_tokens greater than 1024");
    }
    const requested = thinkingEffort(endpoint) === "max" ? 15_360 : 8_192;
    return { thinking: { type: "enabled", budget_tokens: Math.min(requested, maxTokens - 1) } };
  }
  return {
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: thinkingEffort(endpoint) },
  };
}

async function streamAnthropicTurn(
  endpoint: ModelEndpoint,
  systemPrompt: string,
  history: AgentHistoryMessage[],
  tools: WireToolSpec[],
  policy: ModelClientPolicy,
  signal: AbortSignal,
  callbacks: ModelStreamCallbacks,
  recorder: ModelWireRecorder,
  grace?: SseGraceOptions,
): Promise<ModelTurn> {
  const original = createModelRequest(endpoint, systemPrompt, history, tools, policy, true);
  const knownRejected = rejectedFieldsByEndpoint.get(rejectedFieldEndpointKey(endpoint))?.has(ANTHROPIC_CACHE_CONTROL_MARKER) ?? false;
  let request = knownRejected ? (stripAnthropicCacheControl(original) ?? original) : original;
  if (request !== original) recorder.removed([ANTHROPIC_CACHE_CONTROL_MARKER]);
  let streamed: Awaited<ReturnType<typeof requestWithRetry>>;
  let strippedOnRetry = false;
  try {
    streamed = await requestWithRetry({ ...request, policy, proxy: endpoint.proxy, signal }, recorder);
  } catch (error) {
    const fallback = retryWithoutAnthropicCacheControl(request, error);
    if (!fallback) throw error;
    strippedOnRetry = true;
    request = fallback;
    recorder.removed([ANTHROPIC_CACHE_CONTROL_MARKER]);
    recorder.retry("provider_http");
    streamed = await requestWithRetry({ ...request, policy, proxy: endpoint.proxy, signal }, recorder);
  }
  if (strippedOnRetry) rememberRejectedFields(endpoint, [ANTHROPIC_CACHE_CONTROL_MARKER]);
  const { body } = streamed;

  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let truncated = false;
  let completionObserved = false;
  let completionReason: string | undefined;
  let recoveredAfterCompletion = false;
  let cacheReadTokens: number | null = null;
  let cacheWriteTokens: number | null = null;
  const blocks = new Map<number, AnthropicBlock>();
  const toolJson = new Map<number, string>();
  const toolErrors = new Map<string, string>();
  const emitTool = toolDeltaEmitter(callbacks);
  const streamDiagnostics = { protocol: "anthropic-messages" as const, unparseableSsePayloads: 0 };
  for await (const payload of sseDataWithRecovery(body, recorder, callbacks.onProgress, () => ({
    observed: completionObserved,
    reason: completionReason,
    truncated,
    parseErrors: streamDiagnostics.unparseableSsePayloads,
  }), () => { recoveredAfterCompletion = true; }, grace)) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      streamDiagnostics.unparseableSsePayloads += 1;
      recorder.parseError();
      continue;
    }
    if (event.type === "error") throw new Error(`Messages API error: ${streamErrorDetail(event.error, endpoint)}`);
    if (event.type === "message_start" && isRecord(event.message) && isRecord(event.message.usage)) {
      inputTokens = numberField(event.message.usage, ["input_tokens"]);
      cacheReadTokens = numberField(event.message.usage, ["cache_read_input_tokens"]) ?? null;
      cacheWriteTokens = numberField(event.message.usage, ["cache_creation_input_tokens"]) ?? null;
    } else if (event.type === "content_block_start" && typeof event.index === "number" && isRecord(event.content_block)) {
      blocks.set(event.index, structuredClone(event.content_block));
      if (event.content_block.type === "text" && typeof event.content_block.text === "string" && event.content_block.text) callbacks.onTextDelta?.(event.content_block.text);
      if (event.content_block.type === "thinking" && typeof event.content_block.thinking === "string" && event.content_block.thinking) {
        recorder.reasoning(event.content_block.thinking);
        callbacks.onThinkingDelta?.(event.content_block.thinking);
      }
      if (event.content_block.type === "tool_use") {
        toolJson.set(event.index, "");
        emitTool(event.index, event.content_block.id, event.content_block.name, "");
      }
    } else if (event.type === "content_block_delta" && typeof event.index === "number" && isRecord(event.delta)) {
      const block = blocks.get(event.index);
      if (!block) continue;
      if (event.delta.type === "text_delta" && typeof event.delta.text === "string") {
        block.text = `${typeof block.text === "string" ? block.text : ""}${event.delta.text}`;
        callbacks.onTextDelta?.(event.delta.text);
      } else if (event.delta.type === "thinking_delta" && typeof event.delta.thinking === "string") {
        block.thinking = `${typeof block.thinking === "string" ? block.thinking : ""}${event.delta.thinking}`;
        recorder.reasoning(event.delta.thinking);
        callbacks.onThinkingDelta?.(event.delta.thinking);
      } else if (event.delta.type === "signature_delta" && typeof event.delta.signature === "string") {
        block.signature = `${typeof block.signature === "string" ? block.signature : ""}${event.delta.signature}`;
      } else if (event.delta.type === "input_json_delta" && typeof event.delta.partial_json === "string") {
        toolJson.set(event.index, `${toolJson.get(event.index) ?? ""}${event.delta.partial_json}`);
        emitTool(event.index, block.id, block.name, toolJson.get(event.index)!);
      }
    } else if (event.type === "content_block_stop" && typeof event.index === "number") {
      const block = blocks.get(event.index);
      const json = toolJson.get(event.index);
      if (block?.type === "tool_use" && json !== undefined) {
        const raw = json || JSON.stringify(isRecord(block.input) ? block.input : {});
        const parsed = parseToolCallArgs(raw);
        block.input = parsed.args;
        if (parsed.error) toolErrors.set(String(block.id), parsed.error);
        emitTool(event.index, block.id, block.name, raw);
      }
    } else if (event.type === "message_delta") {
      if (isRecord(event.usage)) {
        outputTokens = numberField(event.usage, ["output_tokens"]) ?? outputTokens;
      }
      if (isRecord(event.delta) && typeof event.delta.stop_reason === "string") {
        completionObserved = true;
        // The shared recovery guard compares canonical finish reasons, so the
        // Anthropic vocabulary is mapped before it is handed over.
        completionReason = event.delta.stop_reason === "tool_use"
          ? "tool_calls"
          : event.delta.stop_reason === "max_tokens" ? "length" : "stop";
        recorder.finishReason(event.delta.stop_reason);
      }
      // Anthropic's equivalent of `finish_reason: "length"`.
      if (isRecord(event.delta) && event.delta.stop_reason === "max_tokens") {
        truncated = true;
        recorder.markTruncated();
      }
    }
  }

  const anthropicContent = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
  const text = anthropicContent.filter((block) => block.type === "text").map((block) => contentText(block)).join("");
  const toolBlocks = anthropicContent.filter((block) => block.type === "tool_use");
  if (toolBlocks.some(b => typeof b.id !== "string" || !b.id)) throw new Error("Messages completion omitted a tool call ID");
  const wireToolCalls = toolBlocks.map((block) => ({
    id: typeof block.id === "string" ? block.id : `call_${randomUUID()}`,
    type: "function",
    function: {
      name: typeof block.name === "string" ? block.name : "",
      arguments: JSON.stringify(isRecord(block.input) ? block.input : {}),
    },
  }));
  const toolCalls = wireToolCalls.map((call): NormalizedToolCall => {
    const parsed = parseToolCallArgs(call.function.arguments);
    return { args: parsed.args, id: call.id, name: call.function.name, ...(toolErrors.get(call.id) || parsed.error ? { argsParseError: toolErrors.get(call.id) ?? parsed.error } : {}) };
  });
  if (recoveredAfterCompletion && (wireToolCalls.some((call) => !call.function.name) || toolCalls.some((call) => call.argsParseError))) {
    throw new Error("Model stream ended after completion with incomplete tool arguments");
  }
  recorder.final({
    hasText: Boolean(text.trim()),
    hasToolCalls: toolCalls.length > 0,
    truncated,
    hasReasoning: anthropicContent.some((block) => block.type === "thinking"
      && typeof block.thinking === "string" && Boolean(block.thinking.trim())),
  });
  return {
    assistantMessage: {
      role: "assistant",
      content: text,
      anthropic_content: anthropicContent,
      ...(wireToolCalls.length ? { tool_calls: wireToolCalls } : {}),
    },
    toolCalls,
    streamDiagnostics,
    completionObserved,
    ...(inputTokens !== undefined && outputTokens !== undefined && Number.isSafeInteger(inputTokens + outputTokens) ? { usage: { inputTokens, outputTokens, reasoningTokens: null, totalTokens: inputTokens + outputTokens, cacheReadTokens, cacheWriteTokens } } : {}),
    ...(truncated ? { truncated } : {}),
  };
}

/**
 * #3170: the headers that identify a model request. The purpose is always
 * sent (defaulting to `main`) so a gateway can filter on one header without
 * caring which protocol carried it; the request id is sent only when the
 * caller assigned one. An automatic resend reuses the same header object,
 * so the id survives a retry unchanged.
 */
export function modelTraceHeaders(policy: Pick<ModelClientPolicy, "requestId" | "requestPurpose">): Record<string, string> {
  const headers: Record<string, string> = { [MODEL_REQUEST_PURPOSE_HEADER]: policy.requestPurpose ?? "main" };
  if (policy.requestId) headers[MODEL_REQUEST_ID_HEADER] = policy.requestId;
  return headers;
}

/** The single protocol request boundary, used by streaming, auxiliary calls and probes. */
export function createModelRequest(
  endpoint: ModelEndpoint, systemPrompt: string, history: AgentHistoryMessage[],
  tools: WireToolSpec[], policy: ModelClientPolicy, stream: boolean,
): { url: string; headers: Record<string, string>; body: string } {
  if (policy.topP !== undefined && (!Number.isFinite(policy.topP) || policy.topP < 0 || policy.topP > 1)) throw new Error("top_p must be between zero and one");
  const variant = endpointVariant(endpoint);
  const promptCacheKey = normalizePromptCacheKey(policy.promptCache?.promptCacheKey);
  const anthropicBreakpoints = policy.promptCache?.anthropicBreakpoints === true;
  // #3170: the purpose and request id travel on every protocol. The headers
  // are the primary channel; OpenAI-compatible bodies also carry the purpose
  // in `metadata`, a field those APIs reserve for caller-defined key/value
  // pairs, so a gateway that reads only the body still sees it.
  const traceHeaders = modelTraceHeaders(policy);
  const openAiMetadata = policy.requestPurpose && policy.requestPurpose !== "main" && !policy.omitPurposeMetadata
    ? { metadata: { sd_purpose: policy.requestPurpose } }
    : {};
  switch (endpointProtocol(endpoint)) {
    case "openai-chat-completions": {
      const effectiveSystem = joinedSystemPrompt(systemPrompt, policy.promptCache);
      return {
        url: chatUrl(endpoint.baseUrl),
        headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.apiToken || "dummy"}`, ...traceHeaders },
        body: JSON.stringify({
          model: endpoint.model,
          ...(policy.temperature === undefined ? {} : { temperature: policy.temperature }),
          ...(policy.topP === undefined ? {} : { top_p: policy.topP }),
          ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
          ...openAiMetadata,
          messages: [...(effectiveSystem ? [{ role: "system", content: effectiveSystem }] : []), ...chatHistory(history, variant)],
          ...(tools.length ? { tools: tools.map((tool) => ({
            type: "function",
            function: { name: tool.name, description: tool.description, parameters: tool.parameters },
          })) } : {}),
          stream,
          ...(stream ? { stream_options: { include_usage: true } } : {}),
          max_tokens: policy.maxTokens,
          ...chatThinkingFields(endpoint),
          ...(policy.thinking ? { thinking: policy.thinking } : {}),
        }),
      };
    }
    case "openai-responses":
      return {
        url: responsesUrl(endpoint.baseUrl),
        headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.apiToken || "dummy"}`, ...traceHeaders },
        body: JSON.stringify({
          model: endpoint.model,
          ...(policy.temperature === undefined ? {} : { temperature: policy.temperature }),
          ...(policy.topP === undefined ? {} : { top_p: policy.topP }),
          ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
          ...openAiMetadata,
          instructions: joinedSystemPrompt(systemPrompt, policy.promptCache),
          input: responsesInput(history),
          ...(tools.length ? { tools: tools.map((tool) => ({
            type: "function", name: tool.name, description: tool.description, parameters: tool.parameters,
          })) } : {}),
          stream,
          store: false,
          include: ["reasoning.encrypted_content"],
          max_output_tokens: policy.maxTokens,
          ...responsesReasoning(endpoint),
        }),
      };
    case "anthropic-messages": {
      const anthropicMessages = toAnthropicMessages(history);
      return {
        url: anthropicUrl(endpoint.baseUrl),
        headers: { "content-type": "application/json", "x-api-key": endpoint.apiToken || "dummy", "anthropic-version": "2023-06-01", ...traceHeaders },
        body: JSON.stringify({
          model: endpoint.model,
          ...(policy.temperature === undefined ? {} : { temperature: policy.temperature }),
          ...(policy.topP === undefined ? {} : { top_p: policy.topP }),
          system: anthropicSystemField(systemPrompt, policy.promptCache),
          messages: anthropicBreakpoints ? withAnthropicHistoryBreakpoint(anthropicMessages) : anthropicMessages,
          ...(tools.length ? { tools: tools.map((tool, index) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters,
            ...(anthropicBreakpoints && index === tools.length - 1 ? { cache_control: { ...EPHEMERAL_CACHE_CONTROL } } : {}),
          })) } : {}),
          stream,
          max_tokens: policy.maxTokens,
          ...anthropicThinkingFields(endpoint, policy.maxTokens),
        }),
      };
    }
  }
}

/** Stream one model turn using the explicitly configured protocol family. */
export async function streamModelTurn(
  endpoint: ModelEndpoint,
  systemPrompt: string,
  history: AgentHistoryMessage[],
  tools: WireToolSpec[],
  policy: ModelClientPolicy,
  signal: AbortSignal,
  callbacks: ModelStreamCallbacks = {},
): Promise<ModelTurn> {
  const protocol = endpointProtocol(endpoint);
  const recorder = new ModelWireRecorder(endpoint, protocol);
  const observed: ModelStreamCallbacks = {
    ...callbacks,
    onTextDelta: (delta) => { recorder.text(delta); callbacks.onTextDelta?.(delta); },
    onThinkingDelta: (delta) => { recorder.reasoning(delta); callbacks.onThinkingDelta?.(delta); },
    onToolCallDelta: (delta) => { recorder.tool(delta); callbacks.onToolCallDelta?.(delta); },
  };
  const emit = (errorClass?: ModelWireErrorClass): ModelWireDiagnostics => {
    const diagnostics = recorder.report(errorClass);
    try { callbacks.onWireDiagnostics?.(diagnostics); } catch { /* diagnostics never change a model request */ }
    return diagnostics;
  };
  let turn: ModelTurn;
  const { controller, cleanup } = linkAbortSignal(signal);
  const grace: SseGraceOptions = {
    callerSignal: signal,
    timeoutMs: resolvePostCompletionIdleTimeoutMs(policy),
    onTimeout: () => controller.abort(),
  };
  try {
    switch (protocol) {
      case "anthropic-messages":
        turn = await streamAnthropicTurn(endpoint, systemPrompt, history, tools, policy, controller.signal, observed, recorder, grace);
        break;
      case "openai-responses":
        turn = await streamResponsesTurn(endpoint, systemPrompt, history, tools, policy, controller.signal, observed, recorder, grace);
        break;
      default:
        turn = await streamOpenAiTurn(endpoint, systemPrompt, history, tools, policy, controller.signal, observed, recorder, grace);
        break;
    }
  } catch (error) {
    const diagnostics = emit(error instanceof ModelJsonResponse ? undefined : classifyModelWireError(error));
    if (typeof error === "object" && error !== null) wireDiagnosticsByError.set(error, diagnostics);
    throw error;
  } finally {
    cleanup();
  }
  // The transport's own success path is not always a served request: a caller
  // that rejects an empty terminal turn reports the classification on this one
  // record instead of printing an unclassified success first and throwing after.
  // The shape decides the class: thought was streamed and no answer followed is
  // `reasoning_only`; nothing at all is `empty_completion`. The rejection below
  // is the same either way.
  const empty = callbacks.rejectEmptyTerminalTurn === true && isEmptyTerminalTurn(turn);
  const emptyClass: ModelWireErrorClass = recorder.reasoningObserved() ? "reasoning_only" : "empty_completion";
  const diagnostics = emit(empty ? emptyClass : undefined);
  turn.wireDiagnostics = diagnostics;
  if (empty) {
    const error = new EmptyModelTurnError(diagnostics);
    wireDiagnosticsByError.set(error, diagnostics);
    throw error;
  }
  return turn;
}
