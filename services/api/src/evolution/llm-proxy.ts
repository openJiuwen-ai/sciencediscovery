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
 * The search's model calls, proxied so the sidecar never holds a provider key.
 *
 * The sidecar runs model-written code. Handing it a provider key would mean a
 * candidate that escapes its sandbox — or a bug in the sidecar itself — could
 * spend the user's account. Instead it is handed a **run-scoped token** that
 * this proxy issues when the search starts and revokes when it ends:
 *
 * * it authenticates exactly one endpoint, the completions one, and nothing
 *   else in the API;
 * * it dies with the run, so a leaked token has the lifetime of the search
 *   rather than of the account;
 * * every call through it is attributed to that run, which is what makes the
 *   spend visible in model-usage instead of appearing from nowhere.
 *
 * The provider key is read here, per request, and never leaves this process.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  completeChatRequest, InvalidModelResponseError, ModelStreamTruncatedError, type ChatCompletionRequest, type ModelWireDiagnostics,
} from "@sciencediscovery/model";

import { resolveProxyForUrl } from "@sciencediscovery/data-source";

import {
  MODEL_THINKING_EFFORTS, roleThinking,
  type ModelInvocationKind, type ModelInvocationUsage, type ModelThinkingEffort, type ModelThinkingMode,
} from "@sciencediscovery/schema";

import { isInvalidTokenMessage, waitForRenewedToken } from "../auth-renewal.js";
import { readJson } from "../http/body.js";
import { sendError, sendJson } from "../http/response.js";
import { apiLog } from "../logging.js";
import { parseProviderUsage } from "../provider-usage.js";
import type { SessionStore } from "../store.js";

/** What a run token is allowed to do, and for whom. */
interface RunGrant {
  modelId: string;
  runId: string;
  sessionId: string;
  token: string;
  controller: AbortController;
  thinking?: { thinkingMode?: ModelThinkingMode; thinkingEffort?: ModelThinkingEffort };
  /** What the spend is recorded as; a search's grant leaves it out and is "evolve". */
  invocationKind?: ModelInvocationKind;
  /** The request body's ceiling; a search's grant leaves it out and keeps the API's default. */
  maxBodyBytes?: number;
  /** The calls belong to no run: their spend is recorded without a `runId`. */
  standalone?: true;
}

/** What a grant other than a search's says about itself. */
export interface RunGrantOptions {
  invocationKind?: ModelInvocationKind;
  maxBodyBytes?: number;
  /**
   * The id the grant is issued under is not a run's. The usage ledger groups
   * every record that has a `runId` into a run, so a caller that only needs an
   * id to key its token by (one reading of a sketch) says so here, and its
   * spend is listed with the other standalone invocations.
   */
  standalone?: boolean;
}

/**
 * Run-scoped tokens, in memory only.
 *
 * Not persisted on purpose: a token that outlives the process would outlive the
 * run it belongs to, and the whole point is that it does not. A control-plane
 * restart therefore invalidates every outstanding token, which is the same
 * thing that happens to the runs themselves.
 */
export class RunTokenRegistry {
  /**
   * Grants per run, not one grant per run.
   *
   * A search can need two models: the one that rewrites the candidate and, for
   * a judged scorecard, the one that grades it. They must stay separate — the
   * proxy pins the model to the token precisely so a caller cannot pick what it
   * is billed for — so each gets its own token, and both die with the run.
   */
  private readonly grants = new Map<string, RunGrant[]>();

  issue(runId: string, sessionId: string, modelId: string, thinking?: RunGrant["thinking"], options: RunGrantOptions = {}): string {
    const token = randomBytes(32).toString("base64url");
    const existing = this.grants.get(runId) ?? [];
    existing.push({
      modelId, runId, sessionId, token, controller: new AbortController(),
      ...(thinking ? { thinking: { ...thinking } } : {}),
      ...(options.invocationKind ? { invocationKind: options.invocationKind } : {}),
      ...(options.maxBodyBytes ? { maxBodyBytes: options.maxBodyBytes } : {}),
      ...(options.standalone ? { standalone: true as const } : {}),
    });
    this.grants.set(runId, existing);
    return token;
  }

  revoke(runId: string): void {
    for (const grant of this.grants.get(runId) ?? []) grant.controller.abort();
    // Every token for the run, so a judge token cannot outlive the search it
    // was issued for any more than a mutation token can.
    this.grants.delete(runId);
  }

  /** Constant-time compare: the token is a bearer secret, and a timing oracle
   *  on it is a real (if slow) way to guess one. Every grant for the run is
   *  compared, so which model a token buys is decided by the token, not by
   *  anything the caller says. */
  resolve(runId: string, presented: string | undefined): RunGrant | undefined {
    if (!presented) return undefined;
    const actual = Buffer.from(presented);
    for (const grant of this.grants.get(runId) ?? []) {
      const expected = Buffer.from(grant.token);
      if (expected.length !== actual.length) continue;
      if (timingSafeEqual(expected, actual)) return grant;
    }
    return undefined;
  }

  /** Runs with at least one live token. */
  get size(): number {
    return this.grants.size;
  }
}

export interface EvolveCompletionDeps {
  fetchImpl?: typeof fetch;
  onUsage?: (usage: ModelInvocationUsage) => void;
  store: SessionStore;
  tokens: RunTokenRegistry;
}

const CALL_CEILING_MS = 20 * 60_000;
// Long reasoning turns carry a JSON envelope and provider metadata for each
// streamed delta. The assembled completion retains its existing 4 MiB limit.
const MAX_EVENT_STREAM_BYTES = 64 * 1024 * 1024;
const inFlight = new Set<number>();

export async function handleEvolveCompletion(
  request: IncomingMessage,
  response: ServerResponse,
  runId: string,
  deps: EvolveCompletionDeps,
): Promise<void> {
  const presented = (request.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const grant = deps.tokens.resolve(runId, presented || undefined);
  if (!grant) {
    // Deliberately the same answer for "no such run", "wrong token" and "the
    // run already finished": each of those is a caller who should not be here,
    // and telling them apart is free reconnaissance.
    apiLog.warn("evolve_llm_denied", { runId });
    return sendError(response, 401, "Unauthorized");
  }

  const model = deps.store.getModel(grant.modelId);
  const storedToken = model ? deps.store.getModelApiToken(model.id) : undefined;
  if (!model || !storedToken) {
    return sendError(response, 503, "The model this run was created with has no API token");
  }
  // The token the provider was last asked with: a renewed one replaces it, so
  // what is redacted from a log line is the token that call carried.
  let apiToken: string = storedToken;

  const { reasoning_effort: requestedEffort, ...body } = await readJson<ChatCompletionRequest & { reasoning_effort?: unknown }>(request, grant.maxBodyBytes);
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return sendError(response, 400, "messages is required");
  }
  if (requestedEffort !== undefined && !MODEL_THINKING_EFFORTS.includes(requestedEffort as ModelThinkingEffort)) {
    return sendError(response, 400, "reasoning_effort must be low, medium, high, xhigh, or max");
  }
  // An Idea Tree stage with its own effort asks for it per call. It is narrowed
  // to a stop this model accepts, and a model with no effort control keeps its
  // profile's thinking, the same as a call that asks for nothing.
  const stageThinking = requestedEffort === undefined
    ? undefined
    : roleThinking(model, deps.store.listProviders(), requestedEffort as ModelThinkingEffort);

  const startedAt = new Date().toISOString();

  let upstream: Response;
  let wire: ModelWireDiagnostics | undefined;
  const wireLogFields = () => ({
    wireStatus: wire?.httpStatus,
    wireError: wire?.error?.classification,
    wireAttempts: wire?.attempts,
    wireFinishReason: wire?.finishReason,
    hasReasoning: wire?.hasReasoning,
    upstreamRequestId: wire?.upstreamRequestId?.split(apiToken).join("[redacted]"),
  });
  // Timed, and logged at both ends, because a search that produces nothing
  // looks identical from outside whether the provider is slow, the proxy is
  // queueing, or the reply came back empty — and those need opposite fixes.
  // Without this the only instrument was a stack sampler on the sidecar.
  const began = Date.now();
  apiLog.info("evolve_llm_call_started", {
    ceiling: body.max_tokens, inFlight: inFlight.size, runId,
    thinking: stageThinking?.thinkingEffort ?? body.thinking?.type ?? "default",
  });
  inFlight.add(began);
  try {
    const controller = new AbortController();
    response.on("close", () => { if (!response.writableEnded) controller.abort(); });
    const signal = AbortSignal.any([controller.signal, grant.controller.signal, AbortSignal.timeout(CALL_CEILING_MS)]);
    const call = (token: string) => completeChatRequest({ ...model, ...grant.thinking, ...stageThinking, apiToken: token, proxy: resolveProxyForUrl(deps.store.resolveProxy(model.proxyPolicy), model.baseUrl) }, body,
      signal, deps.fetchImpl, undefined, true, MAX_EVENT_STREAM_BYTES, {
        // The evolve goal reserved a smaller completion budget on the strength
        // of this explicit setting. A compatibility retry must keep it.
        preserveThinkingControl: body.thinking?.type === "disabled" && body.max_tokens !== undefined,
        onWireDiagnostics: (diagnostics) => {
          wire = diagnostics;
          apiLog.info("evolve_llm_wire", { runId, ...wireLogFields(), wireRequests: diagnostics.wireRequests });
        },
      });
    upstream = await call(apiToken);
    if (upstream.status === 401) {
      // A credits token is renewed by the client and written back to the
      // provider. A call that raced the renewal waits for that write and is
      // sent once more, under the same abort and ceiling as the first. A 401
      // for any other reason (a rejected custom key) is forwarded unchanged.
      const rejected = await upstream.text();
      const renewed = isInvalidTokenMessage(rejected)
        ? await waitForRenewedToken({
          rejected: apiToken,
          resolveToken: () => deps.store.getModelApiToken(model.id),
          signal,
          // A custom key has no client renewal to wait for.
          ...(deps.store.isManagedCreditsModel(model.id) ? {} : { waitMs: 0 }),
        })
        : undefined;
      if (renewed) {
        apiLog.info("evolve_llm_token_renewed", { runId });
        apiToken = renewed;
        upstream = await call(renewed);
      } else {
        // The body was read to look for the reason; the caller gets it back.
        const retryAfter = upstream.headers.get("retry-after");
        upstream = new Response(rejected, { status: 401, ...(retryAfter ? { headers: { "retry-after": retryAfter } } : {}) });
      }
    }
  } catch (error) {
    inFlight.delete(began);
    const invalidResponse = error instanceof InvalidModelResponseError;
    // A 422 covers both the retriable truncation and deterministic rejections
    // (malformed JSON, invalid envelope, the byte limit). The sidecar owns the
    // retry decision, so the class travels with the status: structural 422s stay
    // single-shot, the truncated stream is the only one that may be re-sent
    // (#1669 review F5, option A).
    const truncatedStream = error instanceof ModelStreamTruncatedError;
    apiLog.warn(invalidResponse ? "evolve_llm_invalid_response" : "evolve_llm_unreachable", {
      ...wireLogFields(),
      elapsedMs: Date.now() - began,
      reason: error instanceof Error ? error.message.split(apiToken).join("[redacted]") : "Unknown model failure", runId,
    });
    return sendError(
      response, invalidResponse ? 422 : 502,
      error instanceof Error ? error.message.split(apiToken).join("[redacted]") : "The model provider could not be reached",
      truncatedStream ? "model_stream_truncated" : invalidResponse ? "model_response_invalid" : undefined,
    );
  }
  inFlight.delete(began);

  const rawPayload = await upstream.text();
  let payload: Record<string, unknown>;
  try {
    const decoded: unknown = JSON.parse(rawPayload);
    payload = decoded !== null && typeof decoded === "object" && !Array.isArray(decoded)
      ? decoded as Record<string, unknown> : { error: rawPayload.slice(0, 2000) };
  } catch {
    payload = { error: rawPayload.slice(0, 2000) };
  }
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const content = (choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content;
  const spend = parseProviderUsage(payload.usage, "openai-chat-completions");
  apiLog.info("evolve_llm_call_finished", {
    // Named "count", not "tokens": the operational logger redacts any field
    // whose name looks like a credential, and it redacted these — which left
    // the log unable to answer the one question it was added for. These are
    // counts of output, not secrets.
    ...wireLogFields(),
    completionCount: spend.outputTokens ?? -1,
    reasoningCount: spend.reasoningTokens ?? -1,
    contentChars: typeof content === "string" ? content.length : -1,
    elapsedMs: Date.now() - began,
    // The pair that separates "the model thought and said nothing" from "the
    // provider returned nothing at all": the first reports a completion count
    // with no content, the second reports neither. Only one is worth paying
    // for again, and they are indistinguishable from the sidecar.
    promptCount: spend.inputTokens ?? -1,
    runId,
    status: upstream.status,
  });
  if (!upstream.ok) {
    // The provider's own message is forwarded because the sidecar surfaces it
    // as the reason an expansion failed, and "something went wrong" would make
    // a bad key indistinguishable from a bad prompt. The provider's retry
    // delay is forwarded with it, so the sidecar can honor it instead of
    // guessing a backoff (issue #1232).
    const retryAfter = upstream.headers.get("retry-after");
    return sendJson(response, upstream.status, payload, retryAfter ? { "retry-after": retryAfter } : {});
  }

  // The call already happened and was already paid for. A bookkeeping failure
  // — an unknown session, a full disk — must not turn it into a failed
  // expansion: that would spend the user's money and then throw the answer
  // away, and the search would read as a model that returns nothing. Logged
  // loudly, because unrecorded spend is a real problem; just not this
  // request's problem.
  try {
    const usage = await recordUsage(deps, grant, model, payload, startedAt);
    deps.onUsage?.(usage);
  } catch (error) {
    apiLog.warn("evolve_llm_usage_unrecorded", {
      reason: error instanceof Error ? error.message : String(error),
      runId,
      sessionId: grant.sessionId,
    });
  }
  sendJson(response, 200, payload);
}

async function recordUsage(
  deps: EvolveCompletionDeps,
  grant: RunGrant,
  model: { id: string; model: string; name: string },
  payload: Record<string, unknown>,
  startedAt: string,
): Promise<ModelInvocationUsage> {
  const reported = parseProviderUsage(payload.usage, "openai-chat-completions");
  const record: ModelInvocationUsage = {
    attemptIndex: 0,
    cacheReadTokens: reported.cacheReadTokens,
    cacheWriteTokens: reported.cacheWriteTokens,
    costUsd: null,
    finishedAt: new Date().toISOString(),
    id: randomBytes(16).toString("hex"),
    inputTokens: reported.inputTokens,
    // One identity per proxied completion. `(invocationId, attemptIndex)` is the
    // attempt axis of a single logical call, not the identity of a run: with a
    // run-scoped id at a constant `attemptIndex`, the ledger's idempotency key
    // made calls 2..N look like replays of call 1 and dropped them in silence —
    // one row per run, 0.8% of the run's tokens recorded (#1132). The run stays
    // addressable through `runId` below (a standalone grant has none), and
    // `direction-draft.ts` already keys its own evolve usage per call.
    invocationId: `${grant.invocationKind ?? "evolve"}:${grant.runId}:${randomUUID()}`,
    // Its own kind: a search's spend is not a chat turn, and the usage page has
    // to be able to say "this month went on evolution" rather than burying it.
    invocationKind: grant.invocationKind ?? "evolve",
    model: model.model,
    modelProfileId: model.id,
    modelProfileName: model.name,
    outputTokens: reported.outputTokens,
    ...(grant.standalone ? {} : { runId: grant.runId }),
    sessionId: grant.sessionId,
    startedAt,
    totalTokens: reported.totalTokens,
    // A provider that reports nothing is recorded as such rather than as zero:
    // "we do not know" and "it was free" are different facts.
    usageStatus: reported.usageStatus,
  };
  await deps.store.appendModelInvocationUsage(record);
  return record;
}
