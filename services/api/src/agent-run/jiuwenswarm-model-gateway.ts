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

import { randomUUID } from "node:crypto";
import { filterTools, filterToolsKeepingTaskCatalog, stripVisionImageMarkers, visionImageDataUrl, visionImageMarkers, type ToolFilterPolicy } from "@sciencediscovery/workspace";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { recordingStage, waitForRecording } from "./recording-wait.js";
import { recordInvalidArguments } from "./model-argument-diagnostics.js";
import { sdPerfApi, sdPerfApiPromptSize } from "./sd-perf.js";
import { MAX_AUTH_RENEWALS, isInvalidTokenMessage, waitForRenewedToken } from "../auth-renewal.js";

import {
  ModelRequestError,
  EmptyModelTurnError,
  EmptyTurnRecoveryExhaustedError,
  EmptyTurnReplay,
  classifyModelWireError,
  isContentPolicyRejection,
  isEmptyTerminalTurn,
  isModelInputTooLargeError,
  modelEndpointIdentity,
  RetryBudget,
  streamModelTurn,
  type ModelClientPolicy,
  type ModelEndpoint,
  type ModelRequestPurpose,
  type ModelTurn,
  type ModelUsage,
  type ModelWireDiagnostics,
  type ModelWireErrorClass,
  type WireToolSpec,
} from "@sciencediscovery/model";
import {
  ConservativeTokenEstimator,
  estimateModelInputTokens,
  flattenHistoryUnits,
  historyUnits,
  type ContextBudgetSources,
  type HistoryUnit,
} from "@sciencediscovery/context";
import { missingRequiredArguments, retiredToolGuidance } from "@sciencediscovery/tools";
import { blockedWebContentReason } from "@sciencediscovery/data-source";
import type { DisabledMcpSource } from "@sciencediscovery/schema";

/**
 * The model, as JiuwenSwarm sees it: an OpenAI chat-completions endpoint on loopback.
 *
 * JiuwenSwarm only speaks OpenAI chat completions to a model, while a ScienceDiscovery model may be
 * Anthropic Messages or OpenAI Responses, with a provider variant (DeepSeek, Gemini, Kimi, Qwen ...),
 * thinking controls, a network proxy and a retry policy. Those already live in the native model
 * client, so a run's model requests are served by it: JiuwenSwarm's request comes in as chat
 * completions, goes out through `streamModelTurn` in the model's own protocol, and the answer (text,
 * thinking, tool calls, usage) goes back as chat completions.
 */
export interface ModelGateway {
  /** Base URL to give JiuwenSwarm, up to and including `/v1`. */
  url: string;
  token: string;
  /**
   * The assistant message the model client produced for a turn, in place of the plain chat-completions
   * copy JiuwenSwarm rebuilt from it. The native message keeps what the provider needs sent back
   * verbatim (Anthropic thinking blocks with their signatures, Responses reasoning items), which
   * a chat-completions message cannot carry. Other messages come back unchanged.
   */
  restore<T extends Record<string, unknown>>(message: T): T;
  /** The last model turn served, for what the run's end has to say about it. */
  lastTurn(): { text: string; toolCalls: number; truncated: boolean; recoveryAttempts?: number } | undefined;
  /** The last task turn whose tool calls were withheld because their arguments could not be used. */
  lastFailure(): { requestId: string; tools: string[]; recoveryAttempts?: number } | undefined;
  /**
   * The classification of the last task request whose model stream failed, with
   * the request id that failed. JiuwenSwarm replaces the exception it caught with
   * a fixed string, so this is the only evidence left of what actually broke: the
   * run's end can name the class instead of reporting an unattributed failure.
   *
   * Counts and classifications only — never prompts, answers, headers or
   * credentials — so it is safe to surface in the run's terminal error.
   */
  lastStreamFailure(): {
    requestId: string;
    classification: ModelWireErrorClass;
    httpStatus?: number;
    /** A 403 the provider refused for the request's content (e.g. a sensitive
     *  input image), not for its credential. Carried as a boolean so the run
     *  can classify it without copying the provider's prose into the record. */
    contentPolicy?: true;
    /** The request was rejected for exceeding the resolved model context window
     *  (locally before sending, or by the provider as an input-too-large 4xx). */
    contextWindowExceeded?: true;
  } | undefined;
  /** Payload-free metadata for active requests; never includes prompts or arguments. */
  diagnostics(): Array<{ id: string; purpose: "task" | "auxiliary"; phase: string; elapsedMs: number;
    upstreamChunks: number; downstreamChunks: number; upstreamIdleMs: number; downstreamIdleMs: number }>;
  close(): Promise<void>;
}

type Streamer = typeof streamModelTurn;
type HistoryMessage = Parameters<Streamer>[2][number];

interface ChatRequest {
  model?: string;
  messages?: Array<Record<string, unknown>>;
  stream?: boolean;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  thinking?: { type: string };
  // JiuwenSwarm sends these legacy OpenAI-compatible controls with its
  // tool-less image-modality probe. The ScienceDiscovery model configuration
  // remains authoritative, so the loopback gateway accepts but does not
  // forward them.
  enable_thinking?: boolean;
  reasoning?: boolean;
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  stream_options?: { include_usage?: boolean };
  n?: number;
  /** MiniMax's chat-completions thinking flag, which Swarm writes for a MiniMax model. */
  reasoning_split?: boolean;
  tools?: Array<{ function?: { description?: string; name?: string; parameters?: unknown } }>;
}

const readBody = async (request: IncomingMessage): Promise<ChatRequest> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as ChatRequest;
};

/** The text of a message's content, whether it is a string or a list of parts. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "object" && part !== null && (part as { type?: string }).type === "text"
    ? String((part as { text?: unknown }).text ?? "") : "")).join("");
}

/** True when a message carries anything but text (an image), which the native client cannot send. */
const hasNonText = (message: unknown) =>
  typeof message === "object" && message !== null
  && Array.isArray((message as { content?: unknown }).content)
  && (message as { content: unknown[] }).content.some((part) => (part as { type?: string } | null)?.type !== "text");

/**
 * A rejection the caller is meant to classify, rather than a transport failure.
 *
 * `openjiuwen`'s image-modality probe decides "this model has no image input"
 * by matching the exception against an allowlist of error codes and message
 * fragments (`openjiuwen/harness/image_modality_probe.py`). Matching text alone
 * makes the verdict depend on our wording, so the image rejection also carries
 * one of the codes that allowlist names: the probe then caches
 * `image_input=unsupported` even if the message is reworded later.
 */
class GatewayRejection extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = "GatewayRejection";
  }
}

/** The code `is_image_modality_rejection` recognizes for a non-text request. */
const UNSUPPORTED_IMAGE_INPUT = "unsupported_image_input";

/**
 * The resolved model context-window budget a gateway request must stay inside.
 * Supplied by the jiuwenswarm executor from `AgentConfig.contextWindow` via
 * `resolveContextBudget`; omitted by callers that enforce their own budget
 * (Hyperbot), so their wire behavior is unchanged.
 */
export interface ModelGatewayInputBudget {
  modelContextTokens: number;
  outputReserveTokens: number;
  windowTokens?: number;
  sources?: ContextBudgetSources;
}

/** The budget and estimate that a served gateway request was checked against. */
export interface ModelGatewayRequestBudget extends ModelGatewayInputBudget {
  maxInputTokens: number;
  estimatedInputTokens: number;
}

/** Local pre-flight rejection of a request that cannot fit the model's window. */
export class ContextWindowExceededError extends Error {
  readonly code = "context-window-exceeded";
  constructor(
    message: string,
    readonly estimatedInputTokens: number,
    readonly maxInputTokens: number,
  ) {
    super(message);
    this.name = "ContextWindowExceededError";
  }
}

const TOOL_TRUNCATION_MARKER = "\n[... tool result truncated to fit the model context window ...]\n";

/** Bound one oversized tool result while keeping its role and tool_call_id pairing. */
function clipToolMessage<TMessage extends HistoryMessage>(
  message: TMessage,
  maxTokens: number,
  estimator: ConservativeTokenEstimator<TMessage>,
): { clipped: boolean; message: TMessage } {
  if (message.role !== "tool" || typeof message.content !== "string") {
    return { clipped: false, message };
  }
  if (estimator.estimateMessage(message) <= maxTokens) {
    return { clipped: false, message };
  }
  const content = message.content;
  const baseOverhead = estimator.estimateMessage({ ...message, content: "" } as TMessage);
  if (baseOverhead >= maxTokens) {
    return { clipped: content.length > 0, message: { ...message, content: "" } as TMessage };
  }
  let low = 0;
  let high = content.length;
  let best = "";
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const head = Math.floor((mid * 2) / 3);
    const tail = mid - head;
    const candidate = `${content.slice(0, head)}${TOOL_TRUNCATION_MARKER}${
      tail > 0 ? content.slice(content.length - tail) : ""}`;
    const estimated = estimator.estimateMessage({ ...message, content: candidate } as TMessage);
    if (estimated <= maxTokens) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { clipped: true, message: { ...message, content: best } as TMessage };
}

function unitTokens<TMessage extends HistoryMessage>(
  unit: HistoryUnit<TMessage>,
  estimator: ConservativeTokenEstimator<TMessage>,
): number {
  return unit.messages.reduce((total, message) => total + estimator.estimateMessage(message), 0);
}

function rejectContextWindow(
  estimatedInputTokens: number,
  maxInputTokens: number,
  budget: ModelGatewayInputBudget,
): ContextWindowExceededError {
  const window = budget.windowTokens === undefined ? "" : `, window override ${budget.windowTokens}`;
  return new ContextWindowExceededError(
    `Context window exceeded: model input needs approximately ${estimatedInputTokens} tokens, over the resolved input budget of ${maxInputTokens} tokens `
      + `(context window ${budget.modelContextTokens}, output reserve ${budget.outputReserveTokens}${window}). `
      + "Shorten the conversation or use a model with a larger context window.",
    estimatedInputTokens,
    maxInputTokens,
  );
}

/**
 * Fit the final request payload inside the resolved input budget before any
 * transport call. Tool results are clipped first; then:
 *  - an auxiliary (compaction/housekeeping) request keeps its last instruction
 *    and the newest contiguous history units that fit, so compaction can always
 *    recover from an over-window conversation;
 *  - a task request drops the oldest complete history units that fit, preserving
 *    tool-call pairing, the latest task anchor and open units;
 *  - if the minimum still cannot fit, the request is rejected locally.
 */
function fitGatewayHistory<TMessage extends HistoryMessage>(
  input: {
    auxiliary: boolean;
    budget: ModelGatewayInputBudget;
    history: TMessage[];
    /** Message objects this gateway appended itself (steer, guidance, pending input). */
    injectedMessages: ReadonlySet<TMessage>;
    maxInputTokens: number;
    systemPrompt: string;
    tools: readonly WireToolSpec[];
  },
  estimator: ConservativeTokenEstimator<TMessage>,
): { clippedToolResults: number; droppedHistoryUnits: number; estimatedInputTokens: number; history: TMessage[] } {
  const { auxiliary, budget, injectedMessages, maxInputTokens, systemPrompt, tools } = input;
  const estimate = (messages: readonly TMessage[]) => estimateModelInputTokens(estimator, {
    history: messages,
    systemPrompt,
    tools,
  });
  const baseTokens = estimateModelInputTokens(estimator, { history: [], systemPrompt, tools });
  let estimated = estimate(input.history);
  if (estimated <= maxInputTokens && maxInputTokens > 0) {
    return { clippedToolResults: 0, droppedHistoryUnits: 0, estimatedInputTokens: estimated, history: input.history };
  }
  if (maxInputTokens <= 0) {
    throw rejectContextWindow(estimated, maxInputTokens, budget);
  }
  let history = input.history;
  let clippedToolResults = 0;
  const toolCap = Math.max(64, Math.min(4_000, Math.floor(maxInputTokens / 8)));
  history = history.map((message) => {
    if (message.role !== "tool") return message;
    const clipped = clipToolMessage(message, toolCap, estimator);
    if (clipped.clipped) clippedToolResults += 1;
    return clipped.message;
  });
  estimated = estimate(history);
  if (estimated <= maxInputTokens) {
    return { clippedToolResults, droppedHistoryUnits: 0, estimatedInputTokens: estimated, history };
  }

  if (auxiliary) {
    const last = history.at(-1);
    if (last === undefined) {
      throw rejectContextWindow(estimated, maxInputTokens, budget);
    }
    const minimum = baseTokens + estimator.estimateMessage(last);
    if (minimum > maxInputTokens) {
      throw rejectContextWindow(minimum, maxInputTokens, budget);
    }
    let remaining = maxInputTokens - minimum;
    const units = historyUnits(history.slice(0, -1));
    const selected: HistoryUnit<TMessage>[] = [];
    for (let index = units.length - 1; index >= 0; index -= 1) {
      const unit = units[index]!;
      const tokens = unitTokens(unit, estimator);
      if (tokens > remaining) break;
      selected.unshift(unit);
      remaining -= tokens;
    }
    const bounded = [...flattenHistoryUnits(selected), last];
    const boundedEstimate = estimate(bounded);
    if (boundedEstimate > maxInputTokens) {
      throw rejectContextWindow(boundedEstimate, maxInputTokens, budget);
    }
    return {
      clippedToolResults,
      droppedHistoryUnits: units.length - selected.length,
      estimatedInputTokens: boundedEstimate,
      history: bounded,
    };
  }

  // Evict complete tool-paired units, protecting the real task anchor separately
  // from gateway-appended tail messages (steer, guidance, pending input), plus
  // the newest step and any open unit. This keeps a single-user-turn long run
  // degradable by dropping its oldest complete tool exchanges.
  const units = historyUnits(history);
  const protectedUnits = new Set<HistoryUnit<TMessage>>();
  let latestRealUserUnit: HistoryUnit<TMessage> | undefined;
  let lastNonInjectedUnit: HistoryUnit<TMessage> | undefined;
  let offset = 0;
  for (const unit of units) {
    const originals = history.slice(offset, offset + unit.messages.length);
    offset += unit.messages.length;
    if (originals.some((message) => injectedMessages.has(message))) protectedUnits.add(unit);
    if (originals.some((message) => message.role === "user" && !injectedMessages.has(message))) {
      latestRealUserUnit = unit;
    }
    if (originals.some((message) => !injectedMessages.has(message))) lastNonInjectedUnit = unit;
    if (!unit.closed) protectedUnits.add(unit);
  }
  const newest = units.at(-1);
  if (newest) protectedUnits.add(newest);
  if (latestRealUserUnit) protectedUnits.add(latestRealUserUnit);
  if (lastNonInjectedUnit) protectedUnits.add(lastNonInjectedUnit);
  const remainingUnits = units.slice();
  const unitCosts = units.map((unit) => unitTokens(unit, estimator));
  let droppedHistoryUnits = 0;
  while (estimated > maxInputTokens) {
    const index = remainingUnits.findIndex((unit) => !protectedUnits.has(unit));
    if (index < 0) break;
    estimated -= unitCosts[index]!;
    remainingUnits.splice(index, 1);
    unitCosts.splice(index, 1);
    droppedHistoryUnits += 1;
  }
  if (estimated > maxInputTokens) {
    throw rejectContextWindow(estimated, maxInputTokens, budget);
  }
  history = flattenHistoryUnits(remainingUnits);
  const finalEstimate = estimate(history);
  if (finalEstimate > maxInputTokens) {
    throw rejectContextWindow(finalEstimate, maxInputTokens, budget);
  }
  return { clippedToolResults, droppedHistoryUnits, estimatedInputTokens: finalEstimate, history };
}

type ModelStreamRetryCallbacks = NonNullable<Parameters<Streamer>[6]>;

/** What identifies an assistant turn: the tool calls it made, or else its text. */
const turnKey = (message: Record<string, unknown>) => {
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls as Array<{ id?: unknown }> : [];
  return calls.length ? `calls:${calls.map((call) => String(call.id)).join(",")}` : `text:${textOf(message.content)}`;
};


async function attachRegisteredVisionImages(
  history: HistoryMessage[],
): Promise<{ history: HistoryMessage[]; injectedMessages: HistoryMessage[] }> {
  const attached: HistoryMessage[] = [];
  /**
   * The synthetic user turns carrying registered image parts are derived by
   * the gateway, not typed by the user. Marking them lets history eviction keep
   * them protected while still treating the original task anchor as the latest
   * real user turn.
   */
  const injectedMessages: HistoryMessage[] = [];
  // Images from a tool result must follow the whole tool-result block. A user
  // message between two tool results breaks providers that require every tool
  // result to stay next to the assistant tool call it answers.
  let pending: Array<Record<string, unknown>> = [];
  const flush = () => {
    if (pending.length > 1) {
      const message: HistoryMessage = { role: "user", content: pending };
      attached.push(message);
      injectedMessages.push(message);
    }
    pending = [];
  };
  for (const message of history) {
    if (message.role !== "tool") flush();
    const text = typeof message.content === "string" ? message.content : textOf(message.content);
    const tokens = visionImageMarkers(text);
    if (!tokens.length) {
      attached.push(message);
      continue;
    }
    const cleaned = stripVisionImageMarkers(text);
    attached.push({ ...message, content: cleaned || "Image attached for inspection." });
    if (!pending.length) pending.push({ type: "text", text: "The image from the previous tool result is attached here." });
    for (const token of tokens) {
      const url = await visionImageDataUrl(token);
      if (url) pending.push({ type: "image_url", image_url: { url, detail: "high" } });
    }
    if (message.role !== "tool") flush();
  }
  flush();
  return { history: attached, injectedMessages };
}

/** Optional model-wire rewrite of a tool result paired to its assistant call. */
export type ModelWireToolResultFeedback = (input: {
  toolCallId: string;
  toolName: string;
  content: string;
}) => string | undefined;

/** Rewrite the raw Swarm/Hyperbot rejection for a tool of a switched-off selected
 *  custom MCP server into actionable structured feedback on the model wire. */
export function disabledMcpToolResultFeedback(sources: readonly DisabledMcpSource[]): ModelWireToolResultFeedback {
  const prefixes = sources
    .filter(({ sourceId }) => sourceId.length > 0)
    .map((source) => ({
      ...source,
      prefix: `mcp__${source.sourceId.replace(/[^A-Za-z0-9_-]/g, "_")}__`,
    }))
    .sort((left, right) => right.prefix.length - left.prefix.length);
  return ({ toolName, content }) => {
    if (!prefixes.length || content.trim() !== `Ability not found in resource_mgr: ${toolName}`) return undefined;
    const matched = prefixes.find(({ prefix }) => toolName.startsWith(prefix) && toolName.length > prefix.length);
    if (!matched) return undefined;
    return JSON.stringify({ ok: false, error: {
      code: "MCP_SERVER_DISABLED",
      tool: toolName,
      server: matched.name,
      sourceId: matched.sourceId,
      retryable: false,
      dispatched: false,
      message: `MCP server "${matched.name}" is switched off in Settings › MCP, so ${toolName} did not run.`,
      guidance: "Turn that server's switch on in Settings › MCP (or choose an available tool), then retry. Do not claim this tool returned results.",
    } });
  };
}

export function toModelRequest(body: ChatRequest, restore: ModelGateway["restore"] = (message) => message, allowImages = false, toolResultFeedback?: ModelWireToolResultFeedback): { history: HistoryMessage[]; systemPrompt: string; tools: WireToolSpec[] } {
  const messages = body.messages ?? [];
  const nativeCalls = new Map<string, string>();
  const feedback = (message: Record<string, unknown>) => {
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const id = typeof call?.id === "string" ? call.id : undefined;
        const name = typeof call?.function?.name === "string" ? call.function.name : undefined;
        if (id && name) nativeCalls.set(id, name);
      }
    }
    if (message.role !== "tool" || typeof message.tool_call_id !== "string") return message;
    const callName = nativeCalls.get(message.tool_call_id);
    const content = textOf(message.content);
    if (callName === "fetch_webpage" && blockedWebContentReason(content) === "access_challenge") {
      return { ...message, content: JSON.stringify({ ok: false, error: {
        code: "WEB_FETCH_ACCESS_CHALLENGE", retryable: false,
        message: "The source returned an access-verification page, not article content. HTTP 200 does not indicate a successful content fetch.",
        guidance: "Do not cite this response as evidence or retry the same URL unchanged. Use another accessible source or report the source gap. Other URLs remain available.",
      } }) };
    }
    if (!callName || !toolResultFeedback) return message;
    const rewritten = toolResultFeedback({ toolCallId: message.tool_call_id, toolName: callName, content });
    return rewritten === undefined ? message : { ...message, content: rewritten };
  };
  const systemPrompt = messages.filter((message) => message.role === "system").map((message) => textOf(message.content)).join("\n\n");
  const history = messages.filter((message) => message.role !== "system").map(feedback).map((message) => restore({
    ...message,
    ...(Array.isArray(message.content) && !allowImages ? { content: textOf(message.content) } : {}),
  })) as HistoryMessage[];
  const tools = (body.tools ?? []).map((tool) => {
    if (!tool.function?.name) throw new Error("Gateway requires named function tools");
    return { name: tool.function.name, description: tool.function.description ?? "", parameters: tool.function.parameters ?? { type: "object" } };
  });
  return { history, systemPrompt, tools };
}

function usageOf(turn: ModelTurn) {
  const usage = turn.usage;
  if (!usage) return undefined;
  return {
    prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens, total_tokens: usage.totalTokens,
    ...(usage.cacheReadTokens ? { prompt_tokens_details: { cached_tokens: usage.cacheReadTokens } } : {}),
    ...(usage.reasoningTokens == null ? {} : { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }),
  };
}

/** Recording the trajectory must never fail the model call. */
const warnTrajectory = (error: unknown) => {
  console.warn(`[jiuwenswarm] could not record the model call in the trajectory: ${error instanceof Error ? error.message : String(error)}`);
};

// Markers that Swarm's output-recovery boundary (jiuwen_swarm patch 0007) reads in a withheld response's
// text. A finished response with unparseable tool arguments is withheld like a cut one, under its own
// marker, so the boundary asks the model to re-issue the call instead of the run ending.
const OUTPUT_LIMIT_MARKER = "[output_limit:tool_calls_withheld]";
const INVALID_ARGUMENTS_MARKER = "[invalid_tool_arguments:tool_calls_withheld]";
const NOT_EXECUTED = "No tools from this response were executed.";
const WITHHELD_TOOLS = `${OUTPUT_LIMIT_MARKER} ${NOT_EXECUTED}`;
const INVALID_TOOLS = `${INVALID_ARGUMENTS_MARKER} ${NOT_EXECUTED}`;
// The boundary's feedback is "[<kind> recovery N/MAX; ...]"; MAX_RECOVERIES in patch 0007 is 2.
const RECOVERY_PROMPT = /^\[(?:Output limit|Tool argument) recovery ([12])\/2;/;
/** How many times the boundary asks the model to re-issue a withheld response. */
const MAX_RECOVERY_ATTEMPTS = 2;
/**
 * A provider can close an otherwise healthy SSE response after emitting only
 * hidden reasoning.  Replay the complete model turn a small, fixed number of
 * times.  This is deliberately separate from the HTTP pre-stream retry
 * budget: a mid-stream replay is safe only before any text or tool call has
 * been exposed to Swarm, and must never turn a tool round into a duplicate.
 */
const MAX_STREAM_RETRIES = 4;
/**
 * A credits access token can expire while a run is in flight. Only the client
 * (browser/desktop) can renew it and write it back to the provider, so an
 * `invalid_token` 401 waits briefly for that write instead of failing the run;
 * one renewal per request is retried (see `auth-renewal.ts`).
 */
const isExpiredCredentialError = (error: unknown, classification: string) =>
  classification === "provider_http"
  && error instanceof ModelRequestError
  && error.statusCode === 401
  && isInvalidTokenMessage(error.message);
const finishReason = (turn: ModelTurn) => turn.truncated ? "length" : turn.toolCalls.length ? "tool_calls" : "stop";

/** Read reasoning text from the normalized protocol shapes the model client returns. */
function reasoningValueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(reasoningValueText).join("");
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  for (const key of ["text", "content", "reasoning", "reasoning_content", "thinking", "summary"]) {
    const text = reasoningValueText(record[key]);
    if (text) return text;
  }
  return "";
}

/** Reasoning the provider returned only in its completed turn, without streaming deltas. */
function completedTurnThinking(turn: ModelTurn): string {
  const message = turn.assistantMessage as Record<string, unknown>;
  const direct = [message.reasoning_content, message.reasoning, message.reasoning_details]
    .map(reasoningValueText).find(Boolean);
  if (direct) return direct;
  const anthropic = Array.isArray(message.anthropic_content) ? message.anthropic_content : [];
  const thinkingBlocks = anthropic.flatMap((block) => {
    if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "thinking") return [];
    const thinking = (block as { thinking?: unknown }).thinking;
    return typeof thinking === "string" ? [thinking] : [];
  }).join("");
  if (thinkingBlocks) return thinkingBlocks;
  const items = Array.isArray(message.response_items) ? message.response_items : [];
  return items.flatMap((item) => {
    if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "reasoning") return [];
    const reasoning = reasoningValueText((item as { summary?: unknown }).summary
      ?? (item as { content?: unknown }).content);
    return reasoning ? [reasoning] : [];
  }).join("");
}

/** Keep the complete reasoning text, extending a streamed prefix with the completed turn when needed. */
function completionThinking(streamed: string, turn: ModelTurn): string {
  const completed = completedTurnThinking(turn);
  if (!completed) return streamed;
  if (!streamed) return completed;
  if (completed.startsWith(streamed)) return completed;
  if (streamed.startsWith(completed)) return streamed;
  // The two shapes differ only in representation; the streamed text was already shown.
  return streamed;
}
/** Which recovery attempt a request is, from the feedback Swarm's recovery boundary appended last. */
const recoveryAttemptOf = (body: ChatRequest) => {
  const latest = body.messages?.at(-1);
  const match = latest?.role === "user" && typeof latest.content === "string" ? latest.content.match(RECOVERY_PROMPT) : null;
  return match ? Number(match[1]) : undefined;
};
/** A parser message without the input excerpt V8 quotes in some of them ("Unexpected token 'x', ..."). */
const parserMessage = (error = "") => error.replace(/, (?:\.\.\.)?"[\s\S]*"(?:\.\.\.)? is not valid JSON$/, " in JSON").slice(0, 200);
/** One call that cannot run, and what the model has to put right. */
interface WithheldCall {
  call: ModelTurn["toolCalls"][number];
  reason: string;
}
/** Tool names and the reason tell the model what to fix; the arguments are not repeated. */
const invalidNotice = (withheld: readonly WithheldCall[]) => `${INVALID_TOOLS} ${
  withheld.slice(0, 20).map((item) => `${item.call.name} (${item.reason})`).join("; ")}.`;

/**
 * Text Swarm streamed for display, without the withheld-response notice. The notice is meant for the
 * recovery boundary only; the gateway writes it as the response's last text delta, so it runs to the
 * end of that delta.
 */
export function withoutWithheldNotice(text: string): string {
  const at = Math.min(...[OUTPUT_LIMIT_MARKER, INVALID_ARGUMENTS_MARKER].map((marker) => text.indexOf(marker)).filter((index) => index >= 0));
  return Number.isFinite(at) ? text.slice(0, at).trimEnd() : text;
}
const toolCallsOf = (turn: ModelTurn) => turn.toolCalls.map((call, index) => ({
  index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) },
}));

/**
 * The identity of one model call, minted here before the request leaves and carried through to the
 * record that call produces. It is an object, not a value, so two calls in flight cannot be confused
 * whichever order they finish in (#1133).
 */
export interface ModelCallIdentity {
  responseId: string;
}

/**
 * Told about each task model call of the run (not Swarm housekeeping or compaction):
 * its exact input before it is made, the answer after. The run's trajectory is recorded from these.
 */
export interface ModelCallObserver {
  request(input: { history: HistoryMessage[]; systemPrompt: string; tools: WireToolSpec[]; call?: ModelCallIdentity }): Promise<void>;
  completed(turn: ModelTurn, history: HistoryMessage[], call?: ModelCallIdentity, thinking?: string): Promise<void>;
}

/** Header carrying the call's response id back to the adapter that proxies the request (#1133). */
export const MODEL_RESPONSE_ID_HEADER = "x-sciencediscovery-response-id";

/** Run control is independent of optional, best-effort trajectory logging. */
export interface ModelGatewayLifecycle {
  /** Execution ceiling, applied to native SDK tools as well as host tools. */
  toolPolicy?: ToolFilterPolicy;
  /** Compact task executors keep the deferred list_specialists catalog permitted
   *  alongside task even when an allowlist names task but not the catalog tool. */
  keepTaskCatalogWithTask?: boolean;
  progress(): void;
  onTextDelta?(delta: string): void;
  onThinkingDelta?(delta: string): void;
  /** Preserve a bounded, credential-redacted provider error when an external Worker only returns a generic failure code. */
  onFailure?(message: string): void;
  /** Previous conversation owned by the host, supplied separately from the active Worker conversation. */
  historyPrefix?: readonly HistoryMessage[];
  agentCoreCompaction?: boolean;
  /** Deterministic prompt cache key for this run's task requests. Enables provider KV caching unless SCIENCE_AGENT_PROMPT_CACHE disables it. */
  promptCacheKey?: string;
  /** Applied before recording and dispatch; executor registration remains unchanged. */
  exposeTools?(tools: WireToolSpec[], systemPrompt: string, history: readonly HistoryMessage[]): { tools: WireToolSpec[]; systemPrompt: string; systemVolatileSuffix?: string; deferredToolNames?: readonly string[] };
  /** Original provider usage, before Swarm can replace unreported fields with zero. Task calls only. */
  onUsage?(usage: ModelUsage | undefined, budget?: ModelGatewayRequestBudget): void;
  /** Synchronous admission, before sending a task model request upstream. */
  beforeTurn?(): void;
  /** Final visible task input for each gateway stream attempt (including retries). */
  onRequest?(input: { tools: WireToolSpec[]; systemPrompt: string; responseId?: string; deferredToolNames: readonly string[] }): void;
  /**
   * Messages the reader pressed ↑ on while this run was working, pulled at
   * each turn boundary — the same channel the native loop reads.
   *
   * This gateway is the backend's turn boundary: every task request Swarm
   * makes arrives here first, and this is where the next turn's input is
   * still ours to complete. Swarm keeps its own conversation history, so a
   * message that only went into one request would be gone by the next turn;
   * the gateway therefore carries what it injected and offers it again on
   * every later turn of the run.
   *
   * A caller that hands Swarm's own sub-agents this gateway must not supply
   * this: those sub-agents' requests arrive here too, and a message meant for
   * the run would be handed to a child that never saw the conversation.
   */
  pendingUserMessages?(): Array<Record<string, unknown>>;
  onToolBatch?(calls: readonly ModelTurn["toolCalls"][number][]): void;
  turnReviewFeedback?: string;
  /** Pull feedback completed after this Run started, at each main-model turn. */
  takeReviewFeedback?: () => string | undefined;
  /** Called only after the model returned the turn that carried the feedback. */
  reviewFeedbackDelivered?: (feedback: string) => void | Promise<void>;
  takeResearchGuidance?(): Promise<string | undefined>;
  /**
   * User messages steering the run while it is in flight. They are appended to
   * each non-auxiliary request, after the tool results the executor already
   * produced, so the next model call reads them without ending the run.
   */
  steerHistory?: () => readonly { id: string; content: string }[];
  /** The steer ids this request carried. Task requests only. */
  onSteerApplied?(ids: string[]): void;
  /**
   * The run waits on something outside it, so its deadlines stand still until
   * the returned release is called. Waiting for the client to renew an expired
   * credential is such a wait: a run whose turn budget is nearly spent must not
   * be ended by the time the machine needs to renew its token.
   */
  beginExternalWait?(): () => void;
  /**
   * Whether every task request comes from a Swarm instance with the output-recovery boundary
   * (default true). JiuwenSwarm's own sub-agents share this gateway without it and would take a
   * withheld response for a final answer, so with them unparseable arguments fail the request.
   */
  recoversWithheldCalls?: boolean;
  /**
   * When true, a truncated or malformed tool-argument turn is retried inside
   * this gateway request (up to MAX_RECOVERY_ATTEMPTS) before the client sees
   * a withheld finish or failure. Hyperbot has no Swarm output-recovery
   * boundary, so it uses this path instead of recoversWithheldCalls.
   */
  recoverTruncatedTurns?: boolean;
  /**
   * The tools whose call must carry every one of these arguments, by tool name.
   *
   * A call that leaves one out can never run, so it is withheld whole and the
   * model is asked to re-issue it, instead of the run showing a failed tool
   * card for a call that was never executable.
   */
  requiredArguments?: Readonly<Record<string, readonly string[]>>;
  /**
   * Optional model-wire rewrite of a tool result paired to an assistant call by
   * id. Only the model-facing copy changes; saved conversation/history stays raw.
   */
  toolResultFeedback?: ModelWireToolResultFeedback;
  /**
   * Emit the 7th perf metric (prompt-size sample, in chars) once per task
   * request at the point the final wire payload is assembled. Opt-in and off
   * by default: the gateway is shared with jiuwenswarm, whose log must stay
   * byte-for-byte unchanged — only the hyperbot backend sets this.
   */
  promptSizeInstrumentation?: boolean;
}

// The pinned Swarm forked compressor retains tool schemas for prefix caching.
// Tool presence cannot distinguish it from task reasoning. Fail closed (count
// the call) if a future compressor changes this explicitly recognised prompt.
export function isSwarmCompaction(body: ChatRequest): boolean {
  const last = body.messages?.at(-1);
  const content = last?.content;
  return last?.role === "user" && typeof content === "string"
    && content.startsWith("## NON-NEGOTIABLE OUTPUT RULES")
    && content.includes("Do NOT call any tools.")
    && content.includes("You are an Execution State Compression Assistant.")
    && content.includes("<coverage_check>") && content.includes("<state_snapshot>");
}

function promptCacheEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.SCIENCE_AGENT_PROMPT_CACHE?.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
}

export function prepareModelGateway(
  endpoint: ModelEndpoint,
  policy: ModelClientPolicy,
  signal: AbortSignal,
  streamer: Streamer = streamModelTurn,
  observer?: ModelCallObserver,
  lifecycle?: ModelGatewayLifecycle,
  token: string = randomUUID(),
  // Resolve the bearer credential for each provider request so rotation reaches in-flight runs.
  resolveToken?: () => string | undefined,
  allowImages = false,
  /** How long an expired-credential 401 may wait for the client's write.
   *  Zero for a custom key, which no client will rotate while the run waits. */
  renewalWaitMs?: number,
  /** Resolved context-window budget for this gateway's requests; omitted when
   *  the caller enforces its own budget (Hyperbot). */
  inputBudget?: ModelGatewayInputBudget,
) {
  const produced = new Map<string, Record<string, unknown>>();
  let last: ReturnType<ModelGateway["lastTurn"]>;
  let lastFailure: ReturnType<ModelGateway["lastFailure"]>;
  let lastStreamFailure: ReturnType<ModelGateway["lastStreamFailure"]>;
  const inputEstimator = new ConservativeTokenEstimator<HistoryMessage>();
  const active = new Map<string, () => ReturnType<ModelGateway["diagnostics"]>[number]>();
  /**
   * What this gateway has already put in front of the model for this run, and
   * where in Swarm's history each piece went.
   *
   * Swarm rebuilds every request from its own conversation, which never saw
   * these, so a message injected into one turn has to be offered again on every
   * later turn — otherwise the model answers it once and then carries on as
   * though nobody had said anything. The position is what makes the repeat
   * honest: the reader's sentence was typed before the turn that reads it, so it
   * stays where the history stood when it arrived rather than moving to the end
   * of whatever the model has produced since. Offering it at the end again would
   * read as a second request and be answered a second time.
   *
   * Swarm only ever appends to this conversation, so an index counted from the
   * start keeps pointing at the same place. A compaction that rewrites the
   * history shortens it; the index is then clamped, which puts the sentence at
   * the end of the compacted history rather than losing it.
   */
  const injected: Array<{ at: number; message: Record<string, unknown> }> = [];
  const remember = (turn: ModelTurn, body: ChatRequest) => {
    produced.set(turnKey(turn.assistantMessage), turn.assistantMessage);
    const recovery = recoveryAttemptOf(body);
    last = { text: textOf(turn.assistantMessage.content), toolCalls: turn.toolCalls.length,
      truncated: turn.truncated === true, ...(recovery ? { recoveryAttempts: recovery } : {}) };
    if (turn.truncated) console.warn(`[output-recovery] ${JSON.stringify({ event: "model.output_limit",
      kind: turn.toolCalls.length ? "tool_arguments" : last.text.trim() ? "partial_answer" : "reasoning_only",
      maxTokens: policy.maxTokens, recoveryAttempts: last.recoveryAttempts ?? 0,
      withheldToolCount: turn.toolCalls.length, usage: turn.usage })}`);
  };
  const restore: ModelGateway["restore"] = (message) => {
    const own = message.role === "assistant" ? produced.get(turnKey(message)) : undefined;
    return (own ?? message) as typeof message;
  };
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const fail = (status: number, message: string, code?: string) => {
      if (!response.headersSent) response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message, type: "model_gateway_error", ...(code ? { code } : {}) } }));
    };
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions") || request.headers.authorization !== `Bearer ${token}`) {
      fail(request.headers.authorization === `Bearer ${token}` ? 404 : 401, "unauthorized");
      return;
    }
    let body: ChatRequest;
    try {
      body = await readBody(request);
    } catch {
      fail(400, "invalid JSON");
      return;
    }
    let translated: ReturnType<typeof toModelRequest>;
    let requestPolicy = policy;
    // #3170: one resend allowance for this whole gateway request. The transport's
    // pre-stream retries, the empty-turn replay and the interrupted-stream replay
    // below all draw from it, so `modelRequestRetries: N` means at most N resends.
    const retryBudget = new RetryBudget(policy.maxRetries);
    // #3170: set when the interrupted-stream replay gives up on a failure it
    // would otherwise resend — because the turn already exposed text, or because
    // the replay's own ceiling was reached — without consulting the budget. The
    // budget may then still show room, so the failure mapping at the end of this
    // request needs this to answer 400 instead of a 5xx the Swarm client would
    // resend as a fresh request with a fresh budget.
    let replayDeclined = false;
    let requestEndpoint = endpoint;
    try {
      const unsupported = Object.keys(body).filter(k => !["model", "messages", "stream", "tools", "max_tokens", "max_completion_tokens", "temperature", "top_p", "thinking", "reasoning_split", "enable_thinking", "reasoning", "tool_choice", "parallel_tool_calls", "stream_options", "n"].includes(k));
      if (unsupported.length) throw new Error(`Unsupported gateway parameters: ${unsupported.join(", ")}`);
      if (!Array.isArray(body.messages) || body.messages.some((message) => typeof message !== "object" || message === null) || !Array.isArray(body.tools ?? [])) throw new Error("Invalid gateway messages or tools");
      if ((body.tool_choice !== undefined && body.tool_choice !== "auto") || body.parallel_tool_calls === false || (body.n !== undefined && body.n !== 1)) throw new Error("Gateway supports automatic parallel function calls and one completion only");
      if (body.stream_options && body.stream_options.include_usage !== true) throw new Error("Gateway supports include_usage=true only");
      // A request-level fault that this gateway can diagnose wins over the capability verdict,
      // so a malformed request keeps naming its real mismatch instead of being cached by the
      // probe as "this model has no image input". The probe's own body — an image part, the
      // text question and the object `reasoning: {"enabled": false}` from
      // `_THINKING_DISABLED_EXTRA_BODY` — passes every check above and reaches this one, which
      // in turn sits before the capability-control checks that refuse that object shape.
      if (!allowImages && body.messages.some(hasNonText)) throw new GatewayRejection("images are not supported by this gateway", UNSUPPORTED_IMAGE_INPUT);
      if ((body.enable_thinking !== undefined && typeof body.enable_thinking !== "boolean")
        || (body.reasoning !== undefined && typeof body.reasoning !== "boolean")) {
        throw new Error("Gateway capability controls must be boolean");
      }
      if ((body.enable_thinking !== undefined || body.reasoning !== undefined) && (body.tools?.length ?? 0) > 0) {
        throw new Error("Gateway capability controls are only supported for tool-less probes");
      }
      const budget = body.max_completion_tokens ?? body.max_tokens ?? policy.maxTokens;
      if (!Number.isInteger(budget) || budget <= 0 || budget > policy.maxTokens || (body.max_completion_tokens !== undefined && body.max_tokens !== undefined && body.max_tokens !== body.max_completion_tokens)) throw new Error("Requested token limit must be positive and within the configured gateway ceiling");
      if (body.temperature !== undefined && !Number.isFinite(body.temperature)) throw new Error("Invalid gateway temperature");
      if (body.top_p !== undefined && (!Number.isFinite(body.top_p) || body.top_p < 0 || body.top_p > 1)) throw new Error("top_p must be between zero and one");
      if (body.thinking && !["enabled", "disabled"].includes(body.thinking.type)) throw new Error("Unsupported gateway thinking control");
      requestPolicy = { ...policy, maxTokens: budget, ...(body.top_p === undefined ? {} : { topP: body.top_p }), ...(body.temperature === undefined ? {} : { temperature: body.temperature }), ...(body.thinking ? { thinking: body.thinking } : {}) };
      // Swarm writes a MiniMax model's thinking switch as `reasoning_split` on the chat-completions
      // request it sends this gateway. It is a transport flag, never a provider field: it only decides
      // the endpoint's thinking mode, and the model client sends the provider's own control for it.
      // The run's own mode (what the user chose at run start) always wins — Swarm sends the flag for
      // every MiniMax-M* model regardless of that choice, so trusting it would silently turn thinking
      // back on. Only an open mode (`auto`, or none) is the flag's to decide, which is all accepting
      // the field buys: `auto` sends no thinking field and falls back to the provider default.
      const thinkingMode = body.thinking ? body.thinking.type as "enabled" | "disabled"
        : endpoint.thinkingMode === undefined || endpoint.thinkingMode === "auto"
          ? (typeof body.reasoning_split === "boolean" ? (body.reasoning_split ? "enabled" : "disabled") : undefined)
          : undefined;
      // The access token can be rotated while the run is still going: read the
      // current one for every request instead of reusing the endpoint's
      // snapshot. A missing value keeps that snapshot (a local model has none).
      const currentToken = resolveToken?.();
      requestEndpoint = {
        ...endpoint,
        ...(currentToken ? { apiToken: currentToken } : {}),
        ...(thinkingMode ? { thinkingMode } : {}),
      };
      translated = toModelRequest(body, restore, allowImages, lifecycle?.toolResultFeedback);
    } catch (error) {
      fail(400, error instanceof Error ? error.message : "Invalid gateway request",
        error instanceof GatewayRejection ? error.code : undefined);
      return;
    }
    const { history: requestHistory } = translated;
    const vision = allowImages
      ? await attachRegisteredVisionImages(requestHistory)
      : { history: requestHistory, injectedMessages: [] as HistoryMessage[] };
    const visionHistory = vision.history;
    const filterGatewayTools = (tools: WireToolSpec[]) => lifecycle?.keepTaskCatalogWithTask === true
      ? filterToolsKeepingTaskCatalog(tools, { toolPolicy: lifecycle?.toolPolicy, compactFixedPrompt: true })
      : filterTools(tools, lifecycle?.toolPolicy);
    const permitted = (name: string) => lifecycle?.keepTaskCatalogWithTask === true && name === "list_specialists"
      ? filterToolsKeepingTaskCatalog([{ name: "task" }, { name }], {
        toolPolicy: lifecycle?.toolPolicy, compactFixedPrompt: true,
      }).some(tool => tool.name === name)
      : !lifecycle?.toolPolicy?.disallowed?.includes(name)
        && (lifecycle?.toolPolicy?.allowed == null || lifecycle.toolPolicy.allowed.includes(name));
    translated.tools = filterGatewayTools(translated.tools);
    const exposed = lifecycle?.exposeTools?.(translated.tools, translated.systemPrompt, requestHistory);
    const systemPrompt = exposed?.systemPrompt ?? translated.systemPrompt;
    const systemVolatileSuffix = exposed?.systemVolatileSuffix;
    const effectiveSystemPrompt = systemVolatileSuffix
      ? (systemPrompt ? `${systemPrompt}\n\n${systemVolatileSuffix}` : systemVolatileSuffix)
      : systemPrompt;
    const tools = filterGatewayTools(exposed?.tools ?? translated.tools);
    const history = lifecycle?.historyPrefix?.length ? [...lifecycle.historyPrefix, ...visionHistory] : visionHistory;
    // Task-history eviction must protect the real task anchor separately from
    // messages this gateway appended itself as trailing user instructions.
    const gatewayInjectedMessages = new Set<HistoryMessage>(vision.injectedMessages);
    const housekeeping = request.headers["x-sciencediscovery-model-purpose"] === "housekeeping";
    const auxiliary = housekeeping || isSwarmCompaction(body) ||
      (lifecycle?.agentCoreCompaction && request.headers["x-hyperbot-model-purpose"] === "context-compaction");
    const usePromptCache = !auxiliary && promptCacheEnabled()
      && Boolean(lifecycle?.promptCacheKey || systemVolatileSuffix);
    const turnSystemPrompt = usePromptCache ? systemPrompt : effectiveSystemPrompt;
    // #3170: the gateway already tells auxiliary traffic apart for prompt
    // caching and review feedback. Carry that verdict to the upstream wire so
    // an RL training gateway can exclude it too (`x-sd-request-purpose`).
    const requestPurpose: ModelRequestPurpose = auxiliary ? "compaction" : "main";
    const turnPolicy: ModelClientPolicy = usePromptCache
      ? {
        ...requestPolicy,
        requestPurpose,
        retryBudget,
        promptCache: {
          ...(lifecycle?.promptCacheKey ? { promptCacheKey: lifecycle.promptCacheKey } : {}),
          anthropicBreakpoints: true,
          ...(systemVolatileSuffix ? { systemVolatileSuffix } : {}),
        },
      }
      : { ...requestPolicy, requestPurpose, retryBudget };
    // The Adapter sends the original prompt to the SDK. Add feedback on the
    // model wire only, so a consumed diagnostic cannot reappear in saved history.
    const feedback = auxiliary ? undefined : [
      lifecycle?.turnReviewFeedback,
      lifecycle?.takeReviewFeedback?.(),
    ].filter((value): value is string => Boolean(value)).join("\n\n") || undefined;
    let reviewFeedbackApplied = false;
    if (feedback) {
      const index = history.findLastIndex(message => message.role === "user");
      if (index >= 0) {
        const message = history[index]!;
        const replacement = {
          ...message,
          content: Array.isArray(message.content)
            ? [...message.content, { type: "text", text: feedback }]
            : `${textOf(message.content)}\n\n${feedback}`,
        } as HistoryMessage;
        history[index] = replacement;
        if (gatewayInjectedMessages.delete(message)) gatewayInjectedMessages.add(replacement);
        reviewFeedbackApplied = true;
      }
    }
    const acknowledgeReviewFeedback = async (): Promise<void> => {
      if (!reviewFeedbackApplied || !feedback || auxiliary) return;
      try {
        await lifecycle?.reviewFeedbackDelivered?.(feedback);
      } catch (error) {
        console.warn(`[review-feedback] delivery acknowledgement failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    // Do not change the cached prefix, tool receipts, or Worker budget/finalization messages.
    if (!auxiliary && tools.length && history.at(-1)?.role === "tool" && lifecycle?.takeResearchGuidance) {
      const guidance = await lifecycle.takeResearchGuidance().catch(() => undefined);
      if (guidance) {
        const message: HistoryMessage = { role: "user", content: `Research workflow progress (host guidance): ${guidance}` };
        history.push(message);
        gatewayInjectedMessages.add(message);
      }
    }
    // Steer goes last, on the wire only: the external executor's own history
    // cannot be written, so every task request carries it again. Compaction and
    // housekeeping never see it.
    if (!auxiliary) {
      const steers = lifecycle?.steerHistory?.() ?? [];
      if (steers.length) {
        const messages: HistoryMessage[] = steers.map(({ content }) => ({ role: "user", content }));
        history.push(...messages);
        for (const message of messages) gatewayInjectedMessages.add(message);
        lifecycle?.onSteerApplied?.(steers.map(({ id }) => id));
      }
    }
    // The legacy default-model route selects the latest active endpoint, not
    // necessarily the owner of its housekeeping work. It cannot renew a run.
    // #3170: a run that disabled auxiliary calls gets none from this executor
    // either. Swarm housekeeping/compaction and Hyperbot context-compaction are
    // answered locally with an empty completion, so no upstream request is made.
    // This runs before the per-request controller and abort listener are set up,
    // so a suppressed request leaves nothing attached to the run's signal.
    if (auxiliary && policy.disableAuxiliaryCalls) {
      const id = `chatcmpl-${randomUUID()}`;
      console.info(`[model-gateway] auxiliary model request suppressed request=${id} kind=${housekeeping ? "housekeeping" : "compaction"}`);
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        response.end(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: endpoint.model, created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: endpoint.model,
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "" } }],
        }));
      }
      return;
    }
    const progress = () => { if (!housekeeping) lifecycle?.progress(); };
    const observed = auxiliary ? undefined : observer;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    response.on("close", () => { if (!response.writableEnded) controller.abort(); });
    const id = `chatcmpl-${randomUUID()}`;
    // The call's identity, minted by the side that writes the completion record — not by the
    // adapter, whose `assistant.response.started` can only be emitted once the answer has produced
    // something to show. A tool-only call reaches its record first, which is how #1133 lost 54 of
    // 303 ids. Housekeeping is not recorded, so it gets no identity.
    const call: ModelCallIdentity | undefined = auxiliary ? undefined : { responseId: randomUUID() };
    if (!auxiliary) { lastFailure = undefined; lastStreamFailure = undefined; }
    // One line per model request into the API log (and so the real-E2E
    // stack.log evidence). It is counts, timings and classifications only:
    // never prompts, answers, tool arguments, headers or credentials.
    let wireReported = false;
    let pendingWire: ModelWireDiagnostics | undefined;
    const purpose = auxiliary ? "auxiliary" : "task";
    const streamRetryErrors: ModelWireErrorClass[] = [];
    // The transport reports its wire record on the success path, but the turn it
    // returned can still fail here (empty terminal turn, unusable tool call). The
    // record is held until the outcome is known, so the one line a request writes
    // carries the classification of the error it ended with.
    const logWire = (wire: ModelWireDiagnostics) => { pendingWire = wire; };
    const reportWire = (errorClass?: ModelWireErrorClass) => {
      if (wireReported) return;
      const classification = pendingWire?.error?.classification ?? errorClass;
      if (!pendingWire && classification === undefined) return;
      wireReported = true;
      const retryErrors = [...(pendingWire?.retryErrors ?? []), ...streamRetryErrors];
      const record = {
        ...(pendingWire ?? { endpoint: modelEndpointIdentity(endpoint), model: endpoint.model }),
        gatewayRequestId: id,
        purpose,
        ...(retryErrors.length ? { retryErrors, retries: retryErrors.length } : {}),
        // The transport's own classified record already carries its status;
        // a local rejection only adds the class to the record it reported.
        ...(classification === undefined ? {} : { error: pendingWire?.error ?? { classification } }),
      };
      try { console.info(`[model-sse-summary] ${JSON.stringify(record)}`); } catch { /* logging must not change the request */ }
    };
    // A call whose arguments do not parse is never executed. Truncated turns have their own recovery;
    // a task turn is withheld whole for Swarm's recovery boundary. Housekeeping, and runs whose
    // requests may come from instances without that boundary, still fail the request.
    const missingArgumentsOf = (call: ModelTurn["toolCalls"][number]): string[] => {
      const required = lifecycle?.requiredArguments?.[call.name];
      return required?.length ? missingRequiredArguments(call.args, required) : [];
    };
    const invalidCalls = (turn: ModelTurn, gatewayRecoveryAttempts = 0): WithheldCall[] => {
      const unparseable: WithheldCall[] = turn.toolCalls.filter(call => call.argsParseError)
        .map((call) => ({ call, reason: parserMessage(call.argsParseError) }));
      if (turn.streamDiagnostics?.unparseableSsePayloads && !turn.toolCalls.some(call => call.argsParseError)) throw new Error("Model stream contained malformed event payloads");
      // A clean EOF can cut a tool argument before the finish event. Withhold
      // the entire turn and ask for a fresh call through the same bounded
      // recovery as invalid JSON. Never accept an unfinished answer or valid
      // call as complete, or recover a corrupt SSE stream through this path.
      if (turn.completionObserved === false && (!unparseable.length || turn.truncated || auxiliary
          || lifecycle?.recoversWithheldCalls === false || turn.streamDiagnostics?.unparseableSsePayloads)) {
        throw new Error("Model stream ended without a completion event");
      }
      if (turn.truncated) return [];
      // An alternate streamer reaches this gateway without the runtime client's
      // completion rule. A task turn that answers nothing and calls nothing
      // cannot advance the run, whatever finish reason the provider claimed.
      if (!auxiliary && isEmptyTerminalTurn(turn)) throw new EmptyModelTurnError(turn.wireDiagnostics);
      // Swarm correlates tool replies by call ID. Withhold a colliding batch
      // before dispatch so two side effects cannot share one model receipt.
      const seenIds = new Set<string>();
      const duplicateIds: WithheldCall[] = [];
      const retiredCalls: WithheldCall[] = [];
      for (const call of turn.toolCalls) {
        if (seenIds.has(call.id)) duplicateIds.push({ call, reason: "duplicate tool call ID" });
        seenIds.add(call.id);
        const guidance = retiredToolGuidance(call.name);
        if (typeof guidance === "string" && !tools.some(tool => tool.name === call.name)) {
          retiredCalls.push({ call, reason: guidance });
        }
      }
      const unsafe = [...unparseable, ...duplicateIds, ...retiredCalls];
      // A call that left out an argument the tool cannot run without can never
      // succeed as it stands. It is withheld like an unparseable one, so the
      // model re-issues it complete instead of the run showing a failed tool
      // card for a call that was never executable.
      const incomplete: WithheldCall[] = turn.toolCalls.filter(call => !call.argsParseError && missingArgumentsOf(call).length)
        .map((call) => ({ call, reason: `missing required argument: ${missingArgumentsOf(call).join(", ")}` }));
      if (!unsafe.length && !incomplete.length) return [];
      if (auxiliary) throw new Error("Model returned invalid tool arguments");
      const recovery = recoveryAttemptOf(body) ?? (gatewayRecoveryAttempts || undefined);
      // The last recovery attempt lets a call that only left out an argument
      // through: the tool answers it with its own invalid-arguments result, and
      // the run continues as it did before instead of ending on withheld calls.
      if (!unsafe.length && (recovery ?? 0) >= MAX_RECOVERY_ATTEMPTS) return [];
      if (lifecycle?.recoversWithheldCalls === false) {
        // Without the boundary there is no way to ask the model to re-issue the
        // call. Unparseable arguments fail the request; a call that only left
        // out an argument goes to the tool, which rejects it by itself.
        if (!unsafe.length) return [];
        lastFailure = { requestId: id, tools: unsafe.map(item => item.call.name).slice(0, 20),
          ...(recovery ? { recoveryAttempts: recovery } : {}) };
        throw new Error("Model returned invalid tool arguments");
      }
      const invalid = [...unsafe, ...incomplete];
      lastFailure = { requestId: id, tools: invalid.map(item => item.call.name).slice(0, 20),
        ...(recovery ? { recoveryAttempts: recovery } : {}) };
      return invalid;
    };
    // Reuses the output-limit finish so any Swarm boundary that already holds back a cut response
    // treats this one the same; the marker tells the recovery which feedback to give.
    const withheldNotice = (turn: ModelTurn, invalid: readonly WithheldCall[]) =>
      `${textOf(turn.assistantMessage.content) ? "\n\n" : ""}${invalidNotice(invalid)}`;
    const publishToolBatch = (turn: ModelTurn, invalid: readonly WithheldCall[]) => {
      if (!auxiliary && !turn.truncated && !invalid.length) {
        const rejected = turn.toolCalls.filter(call => !permitted(call.name));
        if (rejected.length) throw new Error(`Tools are outside the execution policy: ${rejected.map(call => call.name).join(", ")}`);
      }
      if (!auxiliary && !turn.truncated && !invalid.length && turn.toolCalls.length) lifecycle?.onToolBatch?.(turn.toolCalls);
    };
    const streamStarted = Date.now();
    let upstreamChunks = 0, downstreamChunks = 0, toolArgumentChars = 0;
    let lastUpstreamAt = streamStarted, lastDownstreamAt = streamStarted, lastLogAt = 0;
    let phase = "preparing";
    // [SD-PERF] pair-closing flags: each segment's done fires exactly once —
    // its success-phase site sets the flag, and the request-level catch only
    // closes pairs still open (a failed request must not read as a perf hang;
    // the pair closes with the real elapsed so the gate judges the timing the
    // failed attempt actually took). recording-done's enter rides record(),
    // not the request-open anchor (it is a phase-local pair): recordingEntered
    // tracks whether that enter exists at all, because closing a pair whose
    // enter was never written is the mirror image of the dangling-enter bug —
    // an orphan done the verdict layer reads as "enter not in log" hang.
    const pairDone = { dispatched: false, firstByte: false, recorded: false };
    let recordingEntered = false;
    // [SD-PERF] S5.4/5.6 enter anchor: the request-open moment. One pair per
    // task request; the done fires in its own phase below. The timeline
    // parser pairs them per segment, wall-clock arithmetic. S5.7 recording
    // is a phase-local pair (see record()) and has no request-open enter.
    if (!auxiliary) {
      sdPerfApi("model-dispatch", "enter", 0);
      sdPerfApi("first-byte", "enter", 0);
    }
    active.set(id, () => ({ id, purpose: auxiliary ? "auxiliary" : "task", phase,
      elapsedMs: Date.now() - streamStarted, upstreamChunks, downstreamChunks,
      upstreamIdleMs: Date.now() - lastUpstreamAt, downstreamIdleMs: Date.now() - lastDownstreamAt }));
    const upstream = () => { phase = "receiving"; progress(); upstreamChunks++; lastUpstreamAt = Date.now(); };
    const trace = (event: string, force = false) => {
      const now = Date.now();
      if (process.env.SCIENCE_AGENT_TRACE_MODEL_STREAM !== "1" || (!force && now - lastLogAt < 5_000)) return;
      lastLogAt = now;
      console.info(`[model-stream] ${JSON.stringify({ id, requestModel: body.model, phase: event,
        elapsedMs: now - streamStarted, upstreamChunks, downstreamChunks, toolArgumentChars,
        upstreamIdleMs: now - lastUpstreamAt, downstreamIdleMs: now - lastDownstreamAt })}`);
    };
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: endpoint.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
    const observe = async (stage: "input" | "completion", operation: () => Promise<void>) => {
      controller.signal.throwIfAborted();
      phase = `recording_${stage}`;
      const work = recordingStage(phase, { requestId: id }, operation, controller.signal).catch(warnTrajectory);
      await waitForRecording(work, controller.signal);
      controller.signal.throwIfAborted();
    };
    const prepare = async () => {
      // The identity goes with the input, so the trajectory binds it to the turn this call opens
      // rather than to a field a later call could overwrite.
      if (observed) await observe("input", () => observed.request({ history, systemPrompt: effectiveSystemPrompt, tools, ...(call ? { call } : {}) }));
      controller.signal.throwIfAborted();
      phase = "upstream_dispatched";
      trace("upstream_dispatched", true);
      // [SD-PERF] S5.4: first-turn dispatch. enter rode the request-open
      // (streamStarted) moment; this done closes the pair for the model's
      // first wire dispatch (prompt assembly + recording-input + dispatch).
      // Multi-turn runs emit one pair per request; the gate reads the FIRST.
      if (!auxiliary) { pairDone.dispatched = true; sdPerfApi("model-dispatch", "done", Date.now() - streamStarted); }
    };
    let requestBudget: ModelGatewayRequestBudget | undefined;
    const record = async (turn: ModelTurn) => {
      if (!auxiliary) lifecycle?.onUsage?.(turn.usage, requestBudget);
      // [SD-PERF] S5.7: recording wrap-up. enter/done bracket the recording
      // phase ITSELF (the completion-record write), not the whole turn —
      // the whole-turn wall clock is first-byte's job (S5.6), and this
      // segment must stay independent of model latency.
      const recordingStartedAt = Date.now();
      if (!auxiliary) { recordingEntered = true; sdPerfApi("recording-done", "enter", 0); }
      try {
        if (observed) await observe("completion", () => observed.completed(turn, history, call, completedThinking || undefined));
      } finally {
        if (!auxiliary) { pairDone.recorded = true; sdPerfApi("recording-done", "done", Date.now() - recordingStartedAt); }
      }
    };
    let completedThinking = "";
    const streamTurn = async (
      callbacks: ModelStreamRetryCallbacks,
      state: { text: boolean },
      turnHistory: typeof history = history,
    ): Promise<ModelTurn> => {
      // The bounded replay of an empty terminal turn is shared with the native
      // model client; the gateway only adds its own request log and its own
      // separate budget for interrupted streams below.
      // #3170: the replay draws from the same resend allowance as the transport
      // retries and the interrupted-stream replay, so the run's budget is one cap.
      const replay = new EmptyTurnReplay(controller.signal, {
        enabled: !auxiliary,
        budget: retryBudget,
        onRetry: ({ attempt, maxRetries, classification, delayMs }) => {
          streamRetryErrors.push(classification);
          console.warn(`[model-gateway] retrying an empty terminal model turn request=${id} classification=${classification} attempt=${attempt}/${maxRetries} delayMs=${delayMs}`);
        },
      });
      let authRenewals = 0;
      for (let attempt = 0; ; attempt += 1) {
        try {
          if (!auxiliary) lifecycle?.onRequest?.({ tools, systemPrompt: effectiveSystemPrompt, responseId: call?.responseId, deferredToolNames: exposed?.deferredToolNames ?? [] });
          let thinking = "";
          // #3170: every attempt of this gateway request — the HTTP-level resends inside
          // the model client and the mid-stream replays below — carries one stable
          // `x-request-id`, so a training gateway can recognise a resend of a turn
          // it already answered instead of producing a second answer.
          const turn = await streamer(requestEndpoint, turnSystemPrompt, turnHistory, tools, { ...turnPolicy, requestId: id }, controller.signal, replay.callbacksFor(attempt, {
            ...callbacks,
            onThinkingDelta: (delta) => {
              if (observed) thinking += delta;
              callbacks.onThinkingDelta?.(delta);
            },
          }));
          completedThinking = completionThinking(thinking, turn);
          return turn;
        } catch (error) {
          // A model stream can fail after sending hidden reasoning or partial
          // tool arguments. Tool calls are withheld until the stream reaches a
          // completion boundary below, so a turn with no visible text has not
          // committed a tool yet and can be replayed safely. Never replay a
          // turn that exposed text, and never retry auxiliary housekeeping.
          if (await replay.replay(error)) continue;
          const classification = classifyModelWireError(error);
          if (isExpiredCredentialError(error, classification) && !auxiliary && !state.text
            && authRenewals < MAX_AUTH_RENEWALS) {
            // Renewing is the client's work, not this run's: its deadlines
            // stand still while the request holds for the renewed token.
            const releaseWait = lifecycle?.beginExternalWait?.();
            let renewed: string | undefined;
            try {
              renewed = await waitForRenewedToken({
                rejected: requestEndpoint.apiToken,
                resolveToken,
                signal: controller.signal,
                ...(renewalWaitMs === undefined ? {} : { waitMs: renewalWaitMs }),
              });
            } finally {
              releaseWait?.();
            }
            if (renewed) {
              authRenewals += 1;
              streamRetryErrors.push(classification);
              requestEndpoint = { ...requestEndpoint, apiToken: renewed };
              console.warn(`[model-gateway] retrying with a renewed account token request=${id}`);
              continue;
            }
          }
          // #3170: the run's retry budget caps the mid-stream replays too. A replay
          // of an interrupted stream is another send of the same turn, so a rollout
          // that pinned `modelRequestRetries: 0` must not get one here either. The
          // replay spends from the same allowance the transport retries and the
          // empty-turn replay draw from, so the layers add up instead of multiplying.
          const streamRetryLimit = Math.min(MAX_STREAM_RETRIES, requestPolicy.maxRetries);
          if (auxiliary || !["network", "timeout"].includes(classification)) throw error;
          if (attempt >= streamRetryLimit || state.text) {
            // Giving up here is not the budget's verdict: a turn that already
            // exposed text cannot be replayed without answering twice, and the
            // ceiling above is the gateway's own bound, not the run's. Either
            // way no layer will resend this turn, so remember that for the
            // failure mapping — the budget itself may still show room.
            replayDeclined = true;
            throw error;
          }
          if (!retryBudget.take()) throw error;
          streamRetryErrors.push(classification);
          const delayMs = 250 * 2 ** attempt;
          console.warn(`[model-gateway] retrying an interrupted model stream request=${id} attempt=${attempt + 1}/${streamRetryLimit} delayMs=${delayMs}`);
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, delayMs);
            controller.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
          });
        }
      }
    };
    const bodyWithRecovery = (attempts: number, kind?: "output_limit" | "invalid_tool_arguments"): ChatRequest =>
      attempts
        ? {
          ...body,
          messages: [
            ...(body.messages ?? []),
            {
              role: "user",
              content: kind === "invalid_tool_arguments"
                ? `[Tool argument recovery ${attempts}/${MAX_RECOVERY_ATTEMPTS}; invalid_tool_arguments] Re-issue.`
                : `[Output limit recovery ${attempts}/${MAX_RECOVERY_ATTEMPTS}; tool_arguments] Re-issue.`,
            },
          ],
        }
        : body;
    const streamTurnWithRecovery = async (
      callbacks: ModelStreamRetryCallbacks,
      visible: { text: boolean },
    ): Promise<{ turn: ModelTurn; gatewayRecoveryAttempts: number; recoveryKind?: "output_limit" | "invalid_tool_arguments" }> => {
      let turn = await streamTurn(callbacks, visible);
      let turnHistory = history;
      let gatewayRecoveryAttempts = 0;
      let recoveryKind: "output_limit" | "invalid_tool_arguments" | undefined;
      while (
        lifecycle?.recoverTruncatedTurns
        && !auxiliary
        && turn.completionObserved !== false
        && !turn.streamDiagnostics?.unparseableSsePayloads
        && gatewayRecoveryAttempts < MAX_RECOVERY_ATTEMPTS
      ) {
        const unparseable = turn.toolCalls.filter((item) => item.argsParseError);
        const truncatedTools = turn.truncated === true && turn.toolCalls.length > 0;
        const invalidArgs = !turn.truncated && unparseable.length > 0;
        if (!truncatedTools && !invalidArgs) break;
        await recordInvalidArguments(turn, id);
        gatewayRecoveryAttempts += 1;
        recoveryKind = truncatedTools ? "output_limit" : "invalid_tool_arguments";
        const marker = truncatedTools ? WITHHELD_TOOLS : INVALID_TOOLS;
        const prompt = truncatedTools
          ? `[Output limit recovery ${gatewayRecoveryAttempts}/${MAX_RECOVERY_ATTEMPTS}; tool_arguments] Re-issue the complete tool call with shorter arguments. Do not repeat the truncated call.`
          : `[Tool argument recovery ${gatewayRecoveryAttempts}/${MAX_RECOVERY_ATTEMPTS}; invalid_tool_arguments] Re-issue the tool call with valid JSON arguments (${unparseable.map((item) => `${item.name}: ${parserMessage(item.argsParseError)}`).join("; ")}). Do not repeat the malformed call.`;
        console.warn(`[output-recovery] ${JSON.stringify({
          event: truncatedTools ? "model.output_limit" : "model.invalid_tool_arguments",
          kind: "tool_arguments",
          maxTokens: requestPolicy.maxTokens,
          recoveryAttempts: gatewayRecoveryAttempts,
          withheldToolCount: turn.toolCalls.length,
          usage: turn.usage,
          path: "gateway-internal",
        })}`);
        turnHistory = [
          ...turnHistory,
          { role: "assistant", content: `${textOf(turn.assistantMessage.content)}\n\n${marker}`.trim() },
          { role: "user", content: prompt },
        ];
        visible.text = false;
        turn = await streamTurn(callbacks, visible, turnHistory);
      }
      return { turn, gatewayRecoveryAttempts, recoveryKind };
    };
    try {
      controller.signal.throwIfAborted();
      if (!auxiliary) { last = undefined; lifecycle?.beforeTurn?.(); }
      // The boundary: Swarm has sent this turn's history and has not yet been
      // answered, so what the reader pressed ↑ on in the meantime belongs in
      // front of the model now — the same point at which the native loop pulls
      // `pendingUserMessages`, and the only place this backend can reach.
      //
      // The pull is drained, not sampled: two presses taken at one boundary
      // both belong to this turn, in the order the reader made them. Only task
      // calls take them: a housekeeping call or Swarm's history compaction
      // reads the conversation to summarise it, and a reader's sentence in
      // there would be summarised as though it had been part of the record.
      if (!auxiliary && lifecycle?.pendingUserMessages) {
        const arriving = lifecycle.pendingUserMessages();
        // Recorded at the length the history had when they arrived: that is
        // where the reader's sentence sits relative to everything the model
        // said before it — after the tool results that turn had just produced,
        // which is what "at the next turn boundary" means. An empty pull leaves
        // the list alone: the common case, and a request that has to be retried
        // must not be counted twice.
        for (const message of arriving) injected.push({ at: history.length, message });
      }
      // Every later turn is offered the same sentences again, each still at the
      // place it arrived. Swarm's history only grows, so the recorded position
      // keeps meaning the same thing; a compaction that shortens it clamps the
      // position to the end rather than dropping the sentence. `history` is this
      // request's own array, so rebuilding it in place cannot leak into another.
      if (injected.length) {
        const merged: HistoryMessage[] = [];
        let cursor = 0;
        for (const { at, message } of injected.toSorted((left, right) => left.at - right.at)) {
          const stop = Math.min(Math.max(at, cursor), history.length);
          const injectedMessage = message as HistoryMessage;
          merged.push(...history.slice(cursor, stop), injectedMessage);
          gatewayInjectedMessages.add(injectedMessage);
          cursor = stop;
        }
        merged.push(...history.slice(cursor));
        history.splice(0, history.length, ...merged);
      }
      // Admission listeners can abort the run when its turn budget is spent.
      signal.throwIfAborted();
      // Pre-flight input-token budget: estimate the FINAL payload after every
      // gateway rewrite above, then degrade or reject locally before any
      // streamer call. Rejection here is typed and never retried upstream.
      if (inputBudget) {
        const modelInputLimit = inputBudget.modelContextTokens - inputBudget.outputReserveTokens;
        const maxInputTokens = inputBudget.windowTokens === undefined
          ? modelInputLimit
          : Math.min(inputBudget.windowTokens, modelInputLimit);
        const fitted = fitGatewayHistory({
          auxiliary: Boolean(auxiliary),
          budget: inputBudget,
          history,
          injectedMessages: gatewayInjectedMessages,
          maxInputTokens,
          systemPrompt: effectiveSystemPrompt,
          tools,
        }, inputEstimator);
        if (fitted.history !== history) {
          history.splice(0, history.length, ...fitted.history);
        }
        if (fitted.clippedToolResults > 0 || fitted.droppedHistoryUnits > 0) {
          console.warn(`[model-gateway] context window budget applied request=${id} auxiliary=${Boolean(auxiliary)} `
            + `estimatedInputTokens=${fitted.estimatedInputTokens} maxInputTokens=${maxInputTokens} `
            + `clippedToolResults=${fitted.clippedToolResults} droppedHistoryUnits=${fitted.droppedHistoryUnits}`);
        }
        requestBudget = {
          modelContextTokens: inputBudget.modelContextTokens,
          outputReserveTokens: inputBudget.outputReserveTokens,
          ...(inputBudget.windowTokens === undefined ? {} : { windowTokens: inputBudget.windowTokens }),
          ...(inputBudget.sources === undefined ? {} : { sources: inputBudget.sources }),
          maxInputTokens,
          estimatedInputTokens: fitted.estimatedInputTokens,
        };
      }
      // [SD-PERF] 7th metric: prompt size (chars) of the final payload this
      // request sends to the model. Measured here, request-level, after every
      // rewrite (exposeTools, historyPrefix, review feedback, guidance, steer,
      // pending user messages) is applied and before any stream attempt — so
      // retries and recovery turns reuse this one sample instead of writing a
      // line each. Opt-in via the lifecycle flag: only the hyperbot backend
      // turns it on; jiuwenswarm's shared gateway log stays untouched.
      if (!auxiliary && lifecycle?.promptSizeInstrumentation) {
        const systemChars = effectiveSystemPrompt.length;
        const historyChars = JSON.stringify(history).length;
        const toolsChars = JSON.stringify(tools).length;
        sdPerfApiPromptSize({ chars: systemChars + historyChars + toolsChars, systemChars,
          historyChars, toolsChars, messages: history.length });
      }
      if (body.stream) {
        // Headers wait for the first byte of the answer so that a refused request is a real HTTP error.
        let started = false;
        const start = () => {
          if (started) return;
          started = true;
          response.writeHead(200, {
            "content-type": "text/event-stream", "cache-control": "no-cache",
            ...(call ? { [MODEL_RESPONSE_ID_HEADER]: call.responseId } : {}),
          });
          response.write(chunk({ role: "assistant" }));
          // [SD-PERF] S5.6: SSE first byte (TTFT proxy). Headers wait for
          // the first answer byte, so this line fires when the client can
          // first read — the wall-clock gap to the request-open enter is
          // the time-to-first-token figure the budget judges.
          if (!auxiliary) { pairDone.firstByte = true; sdPerfApi("first-byte", "done", Date.now() - streamStarted); }
        };
        const writeDelta = (delta: Record<string, unknown>) => {
          controller.signal.throwIfAborted();
          progress();
          start();
          response.write(chunk(delta));
          downstreamChunks++;
          lastDownstreamAt = Date.now();
          trace("forward");
        };
        trace("start", true);
        await prepare();
        controller.signal.throwIfAborted();
        const visible = { text: false };
        const streamCallbacks = {
          onProgress: () => { upstream(); trace("receive"); },
          onTextDelta: (delta: string) => {
            if (delta.length > 0) visible.text = true;
            if (!auxiliary && delta.length > 0) lifecycle?.onTextDelta?.(delta);
            writeDelta({ content: delta });
          },
          onThinkingDelta: (delta: string) => {
            if (!auxiliary && delta.length > 0) lifecycle?.onThinkingDelta?.(delta);
            writeDelta({ reasoning_content: delta });
          },
          onToolCallDelta: (delta: { index: number; id?: string; name?: string; arguments: string }) => {
            // Keep tool arguments behind the finish boundary: even valid JSON
            // can be semantically incomplete when the response hits its cap.
            controller.signal.throwIfAborted();
            toolArgumentChars += delta.arguments.length;
            // SSE comments are discarded by OpenAI SDKs and never reach Swarm's
            // decoded-chunk idle watchdog. An empty delta carries real upstream
            // progress without exposing partial arguments or adding model text.
            writeDelta({});
          },
          // A task turn that answers nothing and calls nothing cannot advance
          // the run, so the transport classifies its one record accordingly.
          rejectEmptyTerminalTurn: !auxiliary,
          onWireDiagnostics: logWire,
        };
        const { turn, gatewayRecoveryAttempts, recoveryKind } = await streamTurnWithRecovery(streamCallbacks, visible);
        controller.signal.throwIfAborted();
        await acknowledgeReviewFeedback();
        await recordInvalidArguments(turn, id);
        const invalid = invalidCalls(turn, gatewayRecoveryAttempts);
        publishToolBatch(turn, invalid);
        start();
        if (!auxiliary) remember(turn, bodyWithRecovery(gatewayRecoveryAttempts, recoveryKind));
        if (turn.truncated) {
          if (turn.toolCalls.length) writeDelta({ content: WITHHELD_TOOLS });
        } else if (invalid.length) {
          writeDelta({ content: withheldNotice(turn, invalid) });
        } else {
          for (const call of toolCallsOf(turn)) writeDelta({ tool_calls: [call] });
        }
        await record(turn);
        const usage = usageOf(turn);
        reportWire();
        response.write(chunk({}, invalid.length ? "length" : finishReason(turn), usage ? { usage } : {}));
        response.end("data: [DONE]\n\n");
        trace("complete", true);
        return;
      }
      await prepare();
      controller.signal.throwIfAborted();
      const visible = { text: false };
      const { turn, gatewayRecoveryAttempts, recoveryKind } = await streamTurnWithRecovery({
        onProgress: upstream,
        onTextDelta: (delta) => { if (delta.length > 0) visible.text = true; progress(); },
        onThinkingDelta: progress,
        onToolCallDelta: () => { progress(); },
        rejectEmptyTerminalTurn: !auxiliary,
        onWireDiagnostics: logWire,
      }, visible);
      controller.signal.throwIfAborted();
      await acknowledgeReviewFeedback();
      await recordInvalidArguments(turn, id);
      const invalid = invalidCalls(turn, gatewayRecoveryAttempts);
      publishToolBatch(turn, invalid);
      if (!auxiliary) remember(turn, bodyWithRecovery(gatewayRecoveryAttempts, recoveryKind));
      if (!auxiliary) {
        const content = textOf(turn.assistantMessage.content);
        if (content) lifecycle?.onTextDelta?.(content);
      }
      await record(turn);
      const content = typeof turn.assistantMessage.content === "string" ? turn.assistantMessage.content : textOf(turn.assistantMessage.content);
      const withheld = turn.truncated && turn.toolCalls.length ? WITHHELD_TOOLS : invalid.length ? withheldNotice(turn, invalid) : "";
      const usage = usageOf(turn);
      reportWire();
      response.writeHead(200, {
        "content-type": "application/json",
        ...(call ? { [MODEL_RESPONSE_ID_HEADER]: call.responseId } : {}),
      });
      response.end(JSON.stringify({
        id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: endpoint.model,
        choices: [{ index: 0, finish_reason: invalid.length ? "length" : finishReason(turn), message: { role: "assistant", content: content + withheld, ...(!turn.truncated && !invalid.length && turn.toolCalls.length ? { tool_calls: toolCallsOf(turn).map(({ index: _index, ...call }) => call) } : {}) } }],
        ...(usage ? { usage } : {}),
      }));
    } catch (error) {
      // [SD-PERF] close any pair this request still leaves open (see the
      // pairDone flags at the top): a failed request must not read as a perf
      // hang — the pair closes with the real elapsed so the gate judges the
      // timing the failed attempt actually took; the failure itself is
      // reported by the error path below, not by a dangling pair.
      if (!auxiliary) {
        const elapsed = Date.now() - streamStarted;
        if (!pairDone.dispatched) sdPerfApi("model-dispatch", "done", elapsed);
        if (!pairDone.firstByte) sdPerfApi("first-byte", "done", elapsed);
        // recording-done only closes when its enter exists (record() ran):
        // a request failing before the first turn has no recording phase, so
        // writing a done here would be an orphan the gate reads as a hang
        // — the exact shape this catch exists to prevent.
        if (recordingEntered && !pairDone.recorded) sdPerfApi("recording-done", "done", elapsed);
      }
      // The request ends here, so the one line it writes names this class even
      // when the transport already reported the wire on its success path.
      // The transport's own empty-terminal rejection (including one from an
      // alternate streamer) becomes the readable exhausted failure; the wire
      // classification stays whatever the original diagnostics recorded.
      const failure = error instanceof EmptyModelTurnError && !(error instanceof EmptyTurnRecoveryExhaustedError)
        ? new EmptyTurnRecoveryExhaustedError(error, 0) : error;
      const classification = classifyModelWireError(failure);
      reportWire(classification);
      // Keep the class for the run's end: JiuwenSwarm replaces this exception with
      // a fixed string, so without this the terminal error would carry no evidence
      // of what failed. Task requests only — a housekeeping failure is not the
      // reason this run stopped. A classified HTTP status travels with the class so
      // the reader can tell a rejected credential from an unavailable provider.
      const contextWindowExceeded = failure instanceof ContextWindowExceededError
        || isModelInputTooLargeError(failure);
      if (!auxiliary) {
        const contentPolicy = failure instanceof ModelRequestError
          && failure.statusCode === 403
          && isContentPolicyRejection(failure.message);
        lastStreamFailure = { requestId: id, classification,
          ...(failure instanceof ModelRequestError ? { httpStatus: failure.statusCode } : {}),
          ...(contentPolicy ? { contentPolicy: true as const } : {}),
          ...(contextWindowExceeded ? { contextWindowExceeded: true as const } : {}) };
      } else if (contextWindowExceeded) {
        // A compaction that cannot even fit its instruction must still surface
        // a typed cause if it ends the run, without letting ordinary
        // housekeeping failures replace the run's own model failure record.
        lastStreamFailure = { requestId: id, classification, contextWindowExceeded: true as const };
      }
      trace(controller.signal.aborted ? "cancelled" : "error", true);
      // #3170: when the run's resend allowance is spent and this failure is one
      // the transport would have retried — a connection error, a timeout, a
      // provider 5xx or 429 — the budget is exhausted. The gateway honours that,
      // but the Swarm side speaks OpenAI and retries 5xx answers on its own,
      // which would mint a fresh gateway request with a fresh budget and resend
      // the turn the run asked not to resend. A 4xx is the one status the client
      // will not retry, so report the exhausted budget as a non-retryable
      // request failure with an explicit code, whatever the wire failure was.
      // An empty-terminal-turn replay only runs when the gateway wanted to resend
      // the turn. Once it gives up — because the shared budget refused the replay,
      // or because the replay's own bound was reached first for a larger budget —
      // the turn is over for this run; a 5xx here would let the client restart it
      // with a fresh budget, so that exhaustion is non-retryable on its own. The
      // same holds for an interrupted stream the gateway declined to replay
      // because the turn had already exposed text, or because its own replay
      // ceiling was reached while the budget still had room.
      const emptyTurnExhausted = failure instanceof EmptyTurnRecoveryExhaustedError;
      const retryableFailure = ["network", "timeout"].includes(classifyModelWireError(failure))
        || (failure instanceof ModelRequestError && (failure.statusCode === 429 || failure.statusCode >= 500));
      const budgetExhausted = !auxiliary
        && !(failure instanceof ContextWindowExceededError)
        && (emptyTurnExhausted
          || (retryableFailure && (replayDeclined || retryBudget.refused || retryBudget.consumed >= retryBudget.maxRetries)));
      const status = failure instanceof ContextWindowExceededError ? 400
        : budgetExhausted ? 400
        : failure instanceof ModelRequestError && failure.statusCode >= 400 && failure.statusCode < 600 ? failure.statusCode : 502;
      const original = failure instanceof Error ? failure.message : String(failure);
      const message = [requestEndpoint.apiToken, endpoint.apiToken].reduce<string>(
        (text, token) => token ? text.split(token).join("[redacted]") : text, original,
      );
      if (!auxiliary && !controller.signal.aborted) lifecycle?.onFailure?.(message);
      const code = contextWindowExceeded ? "context-window-exceeded" : budgetExhausted ? "retry-budget-exhausted" : undefined;
      if (response.headersSent) {
        // Mid-stream: tell the client the way OpenAI does, then stop.
        response.write(`data: ${JSON.stringify({ error: { message, type: "model_gateway_error", ...(code ? { code } : {}) } })}\n\n`);
        response.end();
      } else {
        fail(status, message, code);
      }
    } finally {
      active.delete(id);
      signal.removeEventListener("abort", abort);
    }
  };
  return {
    handle,
    token,
    restore,
    lastTurn: () => last,
    lastFailure: () => lastFailure,
    lastStreamFailure: () => lastStreamFailure,
    diagnostics: () => [...active.values()].map(snapshot => snapshot()),
  };
}

export async function startModelGateway(
  endpoint: ModelEndpoint,
  policy: ModelClientPolicy,
  signal: AbortSignal,
  streamer: Streamer = streamModelTurn,
  observer?: ModelCallObserver,
  lifecycle?: ModelGatewayLifecycle,
  resolveToken?: () => string | undefined,
  renewalWaitMs?: number,
  inputBudget?: ModelGatewayInputBudget,
): Promise<ModelGateway> {
  const { handle, ...gateway } = prepareModelGateway(endpoint, policy, signal, streamer, observer, lifecycle,
    undefined, resolveToken, false, renewalWaitMs, inputBudget);
  const server: Server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const { port } = server.address() as AddressInfo;
  return {
    ...gateway,
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
