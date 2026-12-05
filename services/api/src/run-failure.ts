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

import type { RunFailureCode } from "@sciencediscovery/schema";

/** The gateway's own classification of a failed model stream, as it appears in a
 *  terminal error the run appended it to. Keep in step with
 *  `ModelWireErrorClass` in `@sciencediscovery/model`. */
const STREAM_CLASSES = [
  "aborted", "empty_completion", "invalid_response", "network", "parse", "provider_http", "reasoning_only", "timeout", "unknown",
] as const;

type StreamClass = (typeof STREAM_CLASSES)[number];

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
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  // The provider answered; the model's own tool call could not be read. Checked first: the tool
  // names this message lists are arbitrary and may contain words the classes below look for.
  if (message.includes("model returned invalid tool arguments")) return "invalid-tool-call";
  // The provider completed a turn with neither text nor a tool call. Both executors replay that
  // transient shape within the turn (the shared replay in `packages/model`); reaching the user
  // means those retries were exhausted, so it is a model-service failure rather than the generic
  // semantic-error catch-all.
  if (message.includes("empty terminal turn")) return "server-error";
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
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  // The idle-stall wording ("Agent run stalled: no ... progress for N ms")
  // carries no "timeout" substring, so match the stall phrasing explicitly.
  if (["timed out", "timeout", "stalled", "no gateway progress"].some((marker) => message.includes(marker))) {
    return "timeout";
  }
  if (/\b(?:401|403)\b/u.test(message) || message.includes("unauthor") || message.includes("forbidden")) {
    return "unauthorized";
  }
  if (/\b429\b/u.test(message) || message.includes("rate limit") || message.includes("too many requests")) {
    return "rate-limited";
  }
  if (/\b(?:500|502|503|504)\b/u.test(message) || ["server error", "service unavailable"].some((marker) => message.includes(marker))) {
    return "server-error";
  }
  if (["econnrefused", "econnreset", "enotfound", "socket hang up", "network", "transport", "is unavailable", "broken pipe"]
    .some((marker) => message.includes(marker))) {
    return "transport-error";
  }
  return "semantic-error";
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

/** The original failure text, preserved verbatim for the user and the record. */
export function runFailureMessage(error: unknown): string {
  // Never stringify an Error: `String(new Error(""))` is the useless "Error".
  if (error instanceof Error) return error.message.trim() || "Agent run failed";
  const text = String(error ?? "").trim();
  return text || "Agent run failed";
}
