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
 * Stable failure classes for an agent run.
 *
 * Callers (UI, logs, retry policy) need a code they can branch on without
 * pattern-matching provider prose. The classification is derived from the
 * error, never a replacement for it: the original message — including the
 * provider's own response text — is preserved and surfaced alongside the code,
 * so a failing run stays diagnosable.
 */

import { isContentPolicyRejection, isModelInputTooLargeError } from "@sciencediscovery/model";
import { RUN_FAILURE_CODES, type RunFailureCode } from "@sciencediscovery/schema";
import { EVOLVE_NOT_READY_MESSAGE } from "./evolution/availability.js";

/** The gateway's own classification of a failed model stream, as it appears in a
 *  terminal error the run appended it to. Keep in step with
 *  `ModelWireErrorClass` in `@sciencediscovery/model`. */
const STREAM_CLASSES = [
  "aborted", "empty_completion", "invalid_response", "network", "parse", "provider_http", "reasoning_only", "timeout", "unknown",
] as const;

type StreamClass = (typeof STREAM_CLASSES)[number];

/**
 * The token the run appends to a `run.failed` carrying the adapter's own class.
 *
 * The executor recomputes the code from the error *text*, so a class only survives to
 * the card if it is written into that text. Kept as one pattern so reading the class and
 * lifting it back out of the prose cannot drift apart. Codes are kebab-case
 * (`rate-limited`) and one is upper snake (`SESSION_MODEL_UNAVAILABLE`), so the value
 * may contain hyphens and underscores; a narrower class would truncate `rate-limited`
 * to `rate` and silently drop evidence that did arrive.
 */
const REPORTED_FAILURE = /\s*;?\s*\badapter failure [A-Za-z][A-Za-z_-]*/u;

/**
 * What the gateway's class says about a run that ended on a fixed string.
 *
 * `network` and `timeout` mean the stream stopped before it could produce a turn,
 * so they map to one code that says exactly that and no more: the gateway's
 * `network` test also matches the word "connection" anywhere in an unrelated
 * error, so claiming the model service could not be reached would send the reader
 * to check a network that may be fine. `parse`, `invalid_response`,
 * `empty_completion` and `reasoning_only` mean a turn arrived that could not be
 * used. `provider_http` carries a status, which is a fact rather than an
 * inference, so it keeps the specific class the status names.
 *
 * `aborted` is deliberately absent: it is what the gateway's own abort listener
 * throws, so it means the reader stopped the run. Calling that a model stream
 * failure would tell someone who pressed Stop that their model broke, and offer
 * them a retry of the work they just cancelled. It falls through to the general
 * classification, where the cancellation the adapter reports is what decides.
 */
function codeForStreamFailure(classification: StreamClass, httpStatus?: number): RunFailureCode | undefined {
  switch (classification) {
    case "network":
    case "timeout":
      return "stream-dropped";
    case "parse":
    case "invalid_response":
    case "empty_completion":
    case "reasoning_only":
      return "stream-unreadable";
    case "provider_http":
      if (httpStatus === 401 || httpStatus === 403) return "unauthorized";
      if (httpStatus === 429) return "rate-limited";
      return "server-error";
    case "unknown":
      return "semantic-error";
    case "aborted":
      return undefined;
  }
}

/** Classify a run error into a stable code. The message is never consumed. */
export function classifyRunFailure(error: unknown): RunFailureCode {
  if (error instanceof Error && "code" in error && error.code === "SESSION_MODEL_UNAVAILABLE") {
    return "SESSION_MODEL_UNAVAILABLE";
  }
  // The selected model has no saved API key, so the run never reached the provider.
  // Matched by the typed code rather than the sentence, which is user-facing prose.
  if (error instanceof Error && "code" in error && error.code === "model-credential-missing") {
    return "model-credential-missing";
  }
  // Hyperbot is selected but has no usable connection settings. The factory sets
  // the code so the card can point at Settings › Hyperbot connection instead of
  // falling into the "unexpected run error" catch-all (#2173).
  if (error instanceof Error && "code" in error && error.code === "hyperbot-unconfigured") {
    return "hyperbot-unconfigured";
  }
  // The gateway refused the request locally before sending it (or another
  // executor reported the typed limit): the conversation is over the model's
  // context window, not an ordinary service failure.
  if (error instanceof Error && "code" in error && error.code === "context-window-exceeded") {
    return "context-window-exceeded";
  }
  // The Evolve runtime is not ready (or the queue refused dispatch for that
  // reason): callers may set the typed code, or pass the readiness message
  // through the generic failure path. Recognise both before the prose markers,
  // because the readiness sentence says "unavailable" but is not a transport
  // failure and must stay actionable as a retry after the runtime recovers.
  if (error instanceof Error && "code" in error
    && (error.code === "evolve-unavailable" || error.code === "EVOLVE_UNAVAILABLE")) {
    return "evolve-unavailable";
  }
  // Read from the message as written: a code is an identifier, and one of them
  // (`SESSION_MODEL_UNAVAILABLE`) is upper snake, so lowercasing before this would make
  // it unrecognisable. Everything below reads the lowered copy it always has.
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const reported = reportedFailureOf(raw);
  const message = raw.toLowerCase();
  if (message.includes(EVOLVE_NOT_READY_MESSAGE.toLowerCase())) return "evolve-unavailable";
  // The provider answered; the model's own tool call could not be read. Checked first: the tool
  // names this message lists are arbitrary and may contain words the classes below look for.
  if (message.includes("model returned invalid tool arguments")) return "invalid-tool-call";
  // The provider completed a turn with neither text nor a tool call. Both executors replay that
  // transient shape within the turn (the shared replay in `packages/model`); reaching the user
  // means those retries were exhausted, so it is a model-service failure rather than the generic
  // semantic-error catch-all.
  if (message.includes("empty terminal turn")) return "server-error";
  // A content-safety refusal arrives as HTTP 403, the same status a rejected
  // credential uses. The provider's content-policy wording is what separates
  // the two, so it is read before the generic 403 marker: a sensitive-image
  // rejection is not an authentication failure and must not send the reader to
  // re-sign in.
  if (isContentPolicyRejection(raw)) return "content-policy";
  // Provider context-window 400/413/422 rejections and the gateway's appended
  // evidence for them (or for its own pre-flight rejection) are a typed outcome
  // of their own, not a generic server error.
  if (isModelInputTooLargeError(error)
    || message.includes("context window exceeded")
    || message.includes("context-window-exceeded")) {
    return "context-window-exceeded";
  }
  // A fixed upstream string the run appended the gateway's classification to. Read before the
  // prose markers below: the appended class is a fact about the request that failed, while the
  // markers would read the surrounding sentence and land on the catch-all.
  const stream = streamFailureOf(message);
  if (stream) {
    // A class that names no failure of its own (`aborted` — the reader stopped the
    // run) falls through to the markers below instead of being turned into one.
    const code = codeForStreamFailure(stream.classification, stream.httpStatus);
    if (code !== undefined) return code;
  }
  // The adapter's class was read above, but it is decided last. It is taken out of the
  // text before the markers below read that text, because a code word is not prose:
  // `adapter failure timeout` would otherwise satisfy the "timeout" marker, and a
  // `transport-error` token the "transport" one, letting the token classify itself and
  // outrank the cause the message actually stated.
  const prose = reported === undefined ? message : message.replace(REPORTED_FAILURE, " ");
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  // The idle-stall wording ("Agent run stalled: no ... progress for N ms")
  // carries no "timeout" substring, so match the stall phrasing explicitly.
  if (["timed out", "timeout", "stalled", "no gateway progress"].some((marker) => prose.includes(marker))) {
    return "timeout";
  }
  if (/\b(?:401|403)\b/u.test(prose) || prose.includes("unauthor") || prose.includes("forbidden")) {
    return "unauthorized";
  }
  if (/\b429\b/u.test(prose) || prose.includes("rate limit") || prose.includes("too many requests")) {
    return "rate-limited";
  }
  if (/\b(?:500|502|503|504)\b/u.test(prose) || ["server error", "service unavailable"].some((marker) => prose.includes(marker))) {
    return "server-error";
  }
  if (["econnrefused", "econnreset", "enotfound", "socket hang up", "network", "transport", "is unavailable", "broken pipe"]
    .some((marker) => prose.includes(marker))) {
    return "transport-error";
  }
  // The weakest evidence, decided last: the adapter computes its class from the same
  // text this function reads, so anything the prose above names is the more specific
  // answer. What the class adds is the vocabulary this build lacks — `APIConnectionError`,
  // `ConnectError`, `overloaded` — which is exactly what a failing tool or sandbox step
  // reports. The run only appends it to a text that named no cause, so in practice the
  // markers above have already declined by the time it is read.
  return reported ?? "semantic-error";
}

/**
 * The gateway's classification, when the run appended it to a fixed upstream string.
 *
 * The shape is a stable token sequence rather than a sentence: `model stream <class>`
 * followed by `gateway request <id>` and, for a classified HTTP failure, `http status
 * <n>`. Only the listed classes are recognised, so a future class this build does not
 * know degrades to the catch-all instead of being read as something it is not.
 */
function streamFailureOf(message: string): { classification: StreamClass; httpStatus?: number } | undefined {
  const appended = /\bmodel stream ([a-z_]+); gateway request [\w-]+(?:; http status (\d{3}))?/u.exec(message);
  if (!appended) return undefined;
  const classification = (STREAM_CLASSES as readonly string[]).includes(appended[1] ?? "")
    ? appended[1] as StreamClass : undefined;
  if (classification === undefined) return undefined;
  const status = appended[2] === undefined ? undefined : Number(appended[2]);
  return { classification, ...(status === undefined || !Number.isFinite(status) ? {} : { httpStatus: status }) };
}

/**
 * The classification the adapter reported for this failure, carried as a token.
 *
 * The adapter classifies every `run.failed` it emits — the frames it reads off the
 * gateway and the transport exceptions it catches — and puts the result in the event's
 * `errorCode`, which the schema requires. The executor recomputes the code from the
 * error *text*, so a class only survives to the card if it is written into that text;
 * this reads it back. Only values this build knows are accepted: an adapter that starts
 * reporting something new degrades to the catch-all rather than reaching a card with no
 * wording for it.
 */
function reportedFailureOf(message: string): RunFailureCode | undefined {
  const reported = REPORTED_FAILURE.exec(message);
  if (!reported) return undefined;
  const code = reported[0].trim().replace(/^;\s*/u, "").slice("adapter failure ".length);
  return (RUN_FAILURE_CODES as readonly string[]).includes(code) ? code as RunFailureCode : undefined;
}

/** The original failure text, preserved verbatim for the user and the record. */
export function runFailureMessage(error: unknown): string {
  // Never stringify an Error: `String(new Error(""))` is the useless "Error".
  if (error instanceof Error) return error.message.trim() || "Agent run failed";
  const text = String(error ?? "").trim();
  return text || "Agent run failed";
}

/**
 * The run stopped because it reached the maximum number of model turns. The
 * optional Hyperbot executor reports this as prose today (`Agent exceeded
 * maxTurns=N`); there is no typed failure code for it in this baseline, so the
 * sentence is what identifies the class. A stable `max_turns` code is tracked
 * separately and will replace this match.
 */
export function isTurnLimitFailure(error: unknown): boolean {
  return runFailureMessage(error).toLowerCase().includes("agent exceeded maxturns=");
}

/**
 * The model was cut off by its output limit and no executor recovered it. Each
 * executor reports this as a failure with its own sentence (the native agent and
 * Swarm say "unrecovered output limit", Hyperbot says the model "reached its
 * output limit"), so the shared phrase is what identifies the class.
 */
export function isOutputTruncationFailure(error: unknown): boolean {
  return runFailureMessage(error).toLowerCase().includes("output limit");
}

/**
 * The `stopReason` for a `run.failed` event. Two failure classes name the kind
 * of end the run had rather than a defect: the agent ran out of turns
 * (`turn_limit`), or the model was cut off by its output limit
 * (`token_truncated`). Everything else is `failure`.
 */
export function stopReasonOfFailure(error: unknown): "failure" | "turn_limit" | "token_truncated" {
  if (isTurnLimitFailure(error)) return "turn_limit";
  if (isOutputTruncationFailure(error)) return "token_truncated";
  return "failure";
}
