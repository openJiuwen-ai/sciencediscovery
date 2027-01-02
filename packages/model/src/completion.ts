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

import type { RuntimeMessage } from "@sciencediscovery/runtime-core";
import { classifyModelWireError, createModelRequest, normalizeUsage, proxyDispatcher, resolveModelClientPolicy, streamModelTurn, modelWireDiagnosticsOf, ModelResponseSizeError, ModelRequestError, ModelJsonResponse, type ModelEndpoint, type ModelStreamCallbacks, type ModelRequestPurpose } from "./client.js";
import { request } from "undici";
import { Readable } from "node:stream";

export interface ChatCompletionRequest {
  messages: RuntimeMessage[];
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  thinking?: { type: string };
  tools?: Array<{ type: string; function: { name: string; description?: string; parameters?: unknown } }>;
  stream?: boolean;
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** A provider answered, but its body cannot satisfy the selected protocol. */
export class InvalidModelResponseError extends Error {
  override name = "InvalidModelResponseError";
}

/**
 * The reply was cut off mid-stream: the provider stopped before sending its
 * completion marker. It is an invalid response, but unlike a malformed envelope
 * the same request may well work on a second try — the same goal produced valid
 * candidates before and after it (#1669). Callers that own retries key on this
 * type instead of on the status code, which also carries deterministic
 * rejections that must never be re-sent.
 */
export class ModelStreamTruncatedError extends InvalidModelResponseError {
  override name = "ModelStreamTruncatedError";
}

/**
 * Non-streaming compatibility at the existing model boundary.
 *
 * The boundary stays dumb on purpose, and that is the rule every caller
 * follows: a rejected thinking control is recovered by the caller, not here.
 * This function sends what it was asked to send, returns the provider's status
 * and body, and lets the caller decide what a 400 means. Two reasons:
 *
 * - a retry in here answers the 400 before the caller sees it, which silently
 *   changes what a caller's own recovery is allowed to do. `session-naming.ts`
 *   is the standing example: it retries a rejected `thinking` control *and*
 *   raises `max_tokens` 64 → 16 384 on the same 400, because the retry is also
 *   the path for gateways that ignore the control and truncate the title. A
 *   transport-level retry would consume the 400 and never bump the budget.
 * - the callers that want the recovery need different things from it
 *   (`model-connectivity.ts` strips the control to answer "is this endpoint
 *   usable at all", session naming needs the budget bump, the papers and
 *   evolution proxies keep the provider's error).
 *
 * A caller that wants the shared classification logic without the policy uses
 * {@link rejectedRequestFields} from `client.ts`: it names exactly the
 * controls a 400 proves were rejected, so the caller can strip them and retry
 * once. No protocol probing or fallback happens in this function.
 */
export async function completeChatRequest(
  endpoint: ModelEndpoint, body: ChatCompletionRequest, signal: AbortSignal,
  fetchImpl?: typeof fetch,
  maxResponseBytes = 4 * 1024 * 1024,
  streamUpstream = false,
  maxEventStreamBytes = maxResponseBytes,
  streamControls?: Pick<ModelStreamCallbacks, "onWireDiagnostics"> & {
    preserveThinkingControl?: boolean;
    /** #3170: what this completion is for; `title` for session naming, `probe` for a connectivity check. */
    requestPurpose?: ModelRequestPurpose;
    /** #3170: send the purpose header only, without `metadata` in an OpenAI-compatible body (strict-gateway fallback). */
    omitPurposeMetadata?: boolean;
  },
): Promise<Response> {
  const unsupported = Object.keys(body).filter(k => !["messages", "model", "max_tokens", "temperature", "top_p", "thinking", "tools", "stream"].includes(k));
  if (unsupported.length) throw new Error(`Unsupported model parameters: ${unsupported.join(", ")}`);
  if (body.stream) throw new Error("Use the shared model gateway for streaming Chat requests");
  if (!Array.isArray(body.messages) || body.messages.some(m => !["user", "assistant", "system", "tool"].includes(m.role ?? ""))) throw new Error("Invalid model message history");
  if (body.thinking && !["enabled", "disabled"].includes(body.thinking.type)) throw new Error("Unsupported thinking control");
  if (body.max_tokens !== undefined && (!Number.isInteger(body.max_tokens) || body.max_tokens <= 0)) throw new Error("max_tokens must be a positive integer");
  const selected = { ...endpoint, ...(body.thinking ? { thinkingMode: body.thinking.type as "enabled" | "disabled" } : {}) };
  const systemPrompt = body.messages.filter(m => m.role === "system").map(m => String(m.content ?? "")).join("\n\n");
  const tools = (body.tools ?? []).map(t => {
    if (t.type !== "function" || !t.function?.name) throw new Error("Unsupported model tool");
    return { name: t.function.name, description: t.function.description ?? "", parameters: t.function.parameters ?? { type: "object" } };
  });
  if (streamUpstream) {
    // Aggregate the shared protocol client's stream into the sidecar's existing
    // completion contract. No retries here: the sidecar owns the stop/budget gate.
    try {
      const turn = await streamModelTurn(selected, systemPrompt, body.messages.filter(m => m.role !== "system"), tools, {
        maxTokens: body.max_tokens ?? resolveModelClientPolicy().maxTokens,
        maxRetries: 0, requestTimeoutMs: 20 * 60_000, maxResponseBytes, maxEventStreamBytes, fetchImpl, acceptJsonResponse: true,
        temperature: body.temperature, topP: body.top_p, thinking: body.thinking,
        preserveThinkingControl: streamControls?.preserveThinkingControl,
        ...(streamControls?.requestPurpose ? { requestPurpose: streamControls.requestPurpose } : {}),
        ...(streamControls?.omitPurposeMetadata ? { omitPurposeMetadata: true } : {}),
      }, signal, { onWireDiagnostics: streamControls?.onWireDiagnostics });
      if (!turn.completionObserved) throw new ModelStreamTruncatedError("Model stream ended without a completion marker");
      const usage = turn.usage;
      const completion = JSON.stringify({ choices: [{ message: turn.assistantMessage,
        finish_reason: turn.truncated ? "length" : turn.toolCalls.length ? "tool_calls" : "stop" }],
        ...(usage ? { usage: { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens,
          total_tokens: usage.totalTokens, cache_read_input_tokens: usage.cacheReadTokens,
          ...(usage.reasoningTokens == null ? {} : { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }),
          cache_creation_input_tokens: usage.cacheWriteTokens } } : {}) });
      if (maxEventStreamBytes > maxResponseBytes && Buffer.byteLength(completion) > maxResponseBytes) {
        throw new InvalidModelResponseError(`Model completion exceeds the byte limit (${maxResponseBytes} bytes)`);
      }
      return new Response(completion, { headers: { "content-type": "application/json" } });
    } catch (error) {
      if (error instanceof ModelJsonResponse) return normalizeCompletionResponse(endpoint, error.body);
      if (!(error instanceof ModelRequestError)) {
        const diagnostics = modelWireDiagnosticsOf(error);
        const status = diagnostics?.httpStatus;
        if (!signal.aborted && status !== undefined && status >= 200 && status < 300) {
          // Once headers have been accepted, a socket/timeout failure must stay
          // retriable. A clean stream that omits its completion marker becomes a
          // ModelStreamTruncatedError, which extends InvalidModelResponseError so
          // callers branching on the parent keep working; only transport failures
          // are converted to the sidecar's retryable 502 here.
          const classification = diagnostics?.error?.classification ?? classifyModelWireError(error);
          if (classification === "network" || classification === "timeout") {
            const detail = error instanceof Error ? error.message : String(error);
            throw new ModelRequestError(`Model stream failed after response headers: ${detail}`, 502, detail);
          }
          if (error instanceof ModelResponseSizeError) {
            throw new InvalidModelResponseError(error.message);
          }
          throw new ModelStreamTruncatedError(`Model stream did not produce a valid completed response (${classification}, ${diagnostics?.bytes} bytes, ${diagnostics?.sseParseErrors} parse errors)`);
        }
        throw error;
      }
      return new Response(error.responseDetail || error.message, {
        status: error.statusCode,
        // The sidecar owns the retry decision for this path, so the provider's
        // delay reaches it as a header instead of being spent here.
        headers: { "content-type": "application/json", ...(error.retryAfterMs !== undefined ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) } : {}) },
      });
    }
  }
  const probe = createModelRequest(selected, systemPrompt, body.messages.filter(m => m.role !== "system"), tools,
    { maxTokens: body.max_tokens ?? resolveModelClientPolicy().maxTokens, maxRetries: 0, requestTimeoutMs: 90_000, temperature: body.temperature, topP: body.top_p, thinking: body.thinking,
      ...(streamControls?.requestPurpose ? { requestPurpose: streamControls.requestPurpose } : {}),
      ...(streamControls?.omitPurposeMetadata ? { omitPurposeMetadata: true } : {}) }, false);
  const dispatcher = proxyDispatcher(endpoint.proxy, probe.url);
  try {
    let response: Response;
    if (fetchImpl) response = await fetchImpl(probe.url, { method: "POST", headers: probe.headers, body: probe.body, signal,
      ...(dispatcher ? { dispatcher } : {}) } as RequestInit);
    else {
      const incoming = await request(probe.url, { method: "POST", headers: probe.headers, body: probe.body, signal,
        bodyTimeout: 0, headersTimeout: 20 * 60_000, ...(dispatcher ? { dispatcher } : {}) });
      response = new Response([204, 205, 304].includes(incoming.statusCode) ? null : Readable.toWeb(incoming.body) as ReadableStream<Uint8Array>, { status: incoming.statusCode });
    }
    // Read errors as well as successes under the same hard byte and time limits.
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxResponseBytes) throw new InvalidModelResponseError("Model response exceeds the byte limit");
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    const raw = Buffer.concat(chunks).toString("utf8");
    const redacted = endpoint.apiToken ? raw.split(endpoint.apiToken).join("[redacted]") : raw;
    if (!response.ok) {
      // Forward the provider's retry delay when the upstream response carries
      // it, so the sidecar can honor it; the undici-built response carries no
      // upstream headers, so nothing is forwarded on that sub-path.
      const retryAfter = response.headers.get("retry-after");
      return new Response(redacted, { status: response.status, headers: { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) } });
    }
    return normalizeCompletionResponse(endpoint, raw);
  } finally { await dispatcher?.close(); }
}

/** One strict normalizer for both unary and JSON responses to streamed requests. */
function normalizeCompletionResponse(endpoint: ModelEndpoint, raw: string): Response {
  const redacted = endpoint.apiToken ? raw.split(endpoint.apiToken).join("[redacted]") : raw;
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { throw new InvalidModelResponseError("Model returned malformed JSON"); }
  if (!record(payload)) throw new InvalidModelResponseError("Invalid model completion response");
  const protocol = endpoint.apiProtocol ?? (endpoint.baseUrl.includes("/api/plan") ? "anthropic-messages" : "openai-chat-completions");
  if (protocol === "openai-chat-completions") {
    const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
    if (!record(choice) || !record(choice.message)) throw new InvalidModelResponseError("Invalid Chat completion response");
    const calls = choice.message.tool_calls;
    const validCalls = Array.isArray(calls) && calls.length > 0 && calls.every(c => record(c) && typeof c.id === "string" && Boolean(c.id) && record(c.function) && typeof c.function.name === "string" && Boolean(c.function.name) && typeof c.function.arguments === "string");
    const emptyTruncation = choice.message.content === null && choice.finish_reason === "length";
    if (!(typeof choice.message.content === "string" || typeof choice.message.reasoning_content === "string" || validCalls || emptyTruncation)) throw new InvalidModelResponseError("Invalid Chat completion response");
    return new Response(raw, { headers: { "content-type": "application/json" } });
  }
  let message: Record<string, unknown>;
  let finish: string | undefined;
  if (protocol === "anthropic-messages") {
    if (payload.type !== "message" || !Array.isArray(payload.content)) throw new InvalidModelResponseError("Invalid Messages completion response");
    if (!payload.content.every(record)) throw new InvalidModelResponseError("Invalid Messages content blocks");
    const blocks = payload.content.filter(record);
    for (const block of blocks) {
      const valid = block.type === "text" ? typeof block.text === "string"
        : block.type === "thinking" ? typeof block.thinking === "string" && typeof block.signature === "string"
        : block.type === "redacted_thinking" ? typeof block.data === "string"
        : block.type === "tool_use" && typeof block.id === "string" && Boolean(block.id) && typeof block.name === "string" && Boolean(block.name) && record(block.input);
      if (!valid) throw new InvalidModelResponseError("Unsupported or malformed Messages content block");
    }
    const calls = blocks.filter(b => b.type === "tool_use").map(b => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input) } }));
    message = { role: "assistant", content: blocks.filter(b => b.type === "text").map(b => b.text).join(""), anthropic_content: blocks,
      ...(calls.length ? { tool_calls: calls } : {}) };
    finish = payload.stop_reason === "max_tokens" ? "length" : calls.length ? "tool_calls" : typeof payload.stop_reason === "string" ? "stop" : undefined;
  } else {
    if (payload.object !== "response" || !Array.isArray(payload.output)) throw new InvalidModelResponseError("Invalid Responses completion response");
    if (payload.status === "failed" || payload.error) {
      // Explicit native provider errors are distinct from malformed envelopes.
      // Only recognized server errors enter the existing bounded 5xx retry.
      const error = record(payload.error) ? payload.error : {};
      const code = typeof error.code === "string" ? error.code : error.type;
      const status = code === "server_error" ? 502 : code === "rate_limit_exceeded" ? 429
        : code === "invalid_api_key" ? 401 : code === "invalid_request_error" ? 400 : 422;
      return new Response(redacted, { status, headers: { "content-type": "application/json" } });
    }
    if (!payload.output.every(record)) throw new InvalidModelResponseError("Invalid Responses output items");
    const items = payload.output.filter(record);
    for (const item of items) {
      const valid = item.type === "message" ? Array.isArray(item.content) && item.content.every(p => record(p) && p.type === "output_text" && typeof p.text === "string")
        : item.type === "reasoning" ? typeof item.id === "string" && Array.isArray(item.summary) && item.summary.every(p => record(p) && p.type === "summary_text" && typeof p.text === "string")
        : item.type === "function_call" && typeof item.call_id === "string" && Boolean(item.call_id) && typeof item.name === "string" && Boolean(item.name) && typeof item.arguments === "string";
      if (!valid) throw new InvalidModelResponseError("Unsupported or malformed Responses output item");
    }
    const calls = items.filter(i => i.type === "function_call").map(i => ({ id: i.call_id, type: "function", function: { name: i.name, arguments: i.arguments } }));
    message = { role: "assistant", content: items.filter(i => i.type === "message").flatMap(i => Array.isArray(i.content) ? i.content.filter(record) : []).filter(p => p.type === "output_text").map(p => p.text).join(""), response_items: items,
      ...(calls.length ? { tool_calls: calls } : {}) };
    finish = payload.status === "incomplete" ? "length" : calls.length ? "tool_calls" : payload.status === "completed" ? "stop" : undefined;
  }
  const usage = normalizeUsage(payload.usage, protocol);
  return Response.json({ choices: [{ message, finish_reason: finish }], ...(usage ? { usage: { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens, total_tokens: usage.totalTokens,
    cache_read_input_tokens: usage.cacheReadTokens, cache_creation_input_tokens: usage.cacheWriteTokens } } : {}) });
}
