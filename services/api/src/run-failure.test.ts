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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";


import { classifyRunFailure, isOutputTruncationFailure, isTurnLimitFailure, runFailureMessage, stopReasonOfFailure } from "./run-failure.js";
import { ApiStatusError } from "./http/api-status-error.js";

test("run failures classify into stable codes", () => {
  const cases: Array<[Error, string]> = [
    [new Error("Agent run timeout: gateway turn exceeded 1000 ms"), "timeout"],
    [new Error("Agent run stalled: no gateway progress for 240000 ms"), "timeout"],
    [new Error("Model request failed with status 401: invalid api key"), "unauthorized"],
    [new Error("Model request failed with status 403: forbidden"), "unauthorized"],
    [new Error("Model request failed with status 429: rate limit reached"), "rate-limited"],
    [new Error("Model request failed with status 503: service unavailable"), "server-error"],
    [new Error("Model endpoint is unavailable: connect ECONNREFUSED 127.0.0.1:9099"), "transport-error"],
    [new Error("assistant produced an unusable payload"), "semantic-error"],
    [new Error("Model returned invalid tool arguments (tools: run_shell) after 2 recovery attempts; gateway request chatcmpl-2c3cbc55-d420-4a0e-ab0f-f460883c3061"), "invalid-tool-call"],
    // A tool name is arbitrary; "transport" here must not make this a transport error.
    [new Error("Model returned invalid tool arguments (tools: mcp__lab__transport_status); gateway request chatcmpl-7c1e5d0a"), "invalid-tool-call"],
    // An empty terminal turn is retried in the gateway; reaching the user means the bounded
    // retries were exhausted, which is a model-service failure rather than semantic-error.
    [new Error("The model returned no answer for this step after 2 retries (empty terminal turn: no text and no tool call). Please retry the run; if it keeps happening, switch models or reduce the context size. Model returned an empty terminal turn (no text and no tool call)"), "server-error"],
  ];
  for (const [error, expected] of cases) {
    assert.equal(classifyRunFailure(error), expected, error.message);
  }
});

test("classification never discards the provider's own text", () => {
  // The old gateway replaced provider detail with a fixed sentence, which made
  // a failing endpoint undiagnosable. The code is additive: the original text
  // must survive verbatim so the user can see what actually came back.
  const detail = 'Model request failed with status 401: {"error":{"message":"key rejected by org-42"}}';
  const error = new Error(detail);
  assert.equal(classifyRunFailure(error), "unauthorized");
  assert.equal(runFailureMessage(error), detail);
});

test("a content-safety 403 is not mistaken for a rejected credential", () => {
  // The upstream gateway answers a request containing an image its moderation
  // flags as possibly sensitive with HTTP 403 / permission_error. It shares the
  // status with an auth rejection, so the content-policy wording decides; the
  // original text must still survive for the technical details.
  const detail = 'Model request failed with status 403: {"error":{"message":"litellm.APIError: APIError: OpenAIException - Input image may contain sensitive information. Modify the request and try again.\\n\\nLiteLLM: model group \'example-model\' failed with the error above. No fallback was attempted.","type":"permission_error","param":null,"code":"403"}}';
  const error = new Error(detail);
  assert.equal(classifyRunFailure(error), "content-policy");
  assert.equal(runFailureMessage(error), detail);

  // A plain 403 and a 401 still mean the credential was refused.
  assert.equal(classifyRunFailure(new Error("Model request failed with status 403: forbidden")), "unauthorized");
  assert.equal(classifyRunFailure(new Error("Model request failed with status 401: invalid_token")), "unauthorized");
  // A content-filter code with no 403 status is not silently relabelled.
  assert.equal(classifyRunFailure(new Error("Model request failed with status 400: content_filter")), "semantic-error");
});

test("a stream 403 the gateway recorded as content policy keeps that cause", () => {
  // JiuwenSwarm replaces the provider exception with a fixed string, so the
  // gateway's record is the only place the content-policy refusal survives.
  // The appended hint must outrank the generic 403 -> unauthorized mapping.
  const error = appended(
    FIXED_STRINGS[0],
    "model stream provider_http; gateway request chatcmpl-8a1f; http status 403; content policy rejection",
  );
  assert.equal(classifyRunFailure(error), "content-policy");
  assert.equal(
    classifyRunFailure(appended(FIXED_STRINGS[0], "model stream provider_http; gateway request chatcmpl-8a1f; http status 403")),
    "unauthorized",
    "a bare 403 without the content-policy record remains an auth failure",
  );
});

test("a model without a saved API key has its own failure class", () => {
  // The run never reaches the provider, so the generic semantic-error class
  // cannot explain the cause or the way out (Settings › Models).
  const error = new ApiStatusError(400, "The selected model does not have a saved API token", "model-credential-missing");
  assert.equal(classifyRunFailure(error), "model-credential-missing");
  assert.equal(runFailureMessage(error), "The selected model does not have a saved API token");
});

test("the credential class comes from the typed code, not the sentence", () => {
  assert.equal(
    classifyRunFailure(new Error("The selected model does not have a saved API token")),
    "semantic-error",
  );
  assert.equal(
    classifyRunFailure(new ApiStatusError(400, "The model rejected the request", "model-credential-missing")),
    "model-credential-missing",
  );
});

test("non-Error failures still yield a message and a code", () => {
  assert.equal(runFailureMessage("boom"), "boom");
  assert.equal(runFailureMessage(undefined), "Agent run failed");
  assert.equal(runFailureMessage(new Error("")), "Agent run failed");
  assert.equal(classifyRunFailure(undefined), "semantic-error");
});

test("token estimates containing status-code digits are not misclassified", () => {
  assert.equal(
    classifyRunFailure(new Error("Required model input needs approximately 140366 tokens")),
    "semantic-error",
  );
});

/**
 * The two fixed strings JiuwenSwarm's own and the adapter's executors report when a
 * model round dies. Neither names a cause, which is why the run appends the
 * gateway's classification to it.
 */
const FIXED_STRINGS = [
  "interaction round execution failed",
  "model client closed",
] as const;

/** A terminal error shaped the way `JiuwenSwarmAgent.stream` builds one. */
const appended = (fixed: string, wire: string) => new Error(`${fixed}: ${wire}`);

test("every model wire class that ends a run maps to a code of its own", () => {
  // Both executors replace the model exception with one of the fixed strings, so
  // the appended class is all that is left of the cause. Each class must reach a
  // code; landing on the catch-all would send the reader back to a blank card.
  // `aborted` is the exception and is asserted separately: it is the reader
  // stopping the run, so it must not become a failure code at all.
  const cases: Array<[string, string]> = [
    ["empty_completion", "stream-unreadable"],
    ["invalid_response", "stream-unreadable"],
    ["network", "stream-dropped"],
    ["parse", "stream-unreadable"],
    ["provider_http", "server-error"],
    ["reasoning_only", "stream-unreadable"],
    ["timeout", "stream-dropped"],
    ["unknown", "semantic-error"],
  ];
  for (const fixed of FIXED_STRINGS) {
    for (const [classification, expected] of cases) {
      const error = appended(fixed, `model stream ${classification}; gateway request chatcmpl-8a1f`);
      assert.equal(classifyRunFailure(error), expected, `${fixed} / ${classification}`);
    }
  }
});

test("a run the reader stopped is not reported as a model stream failure", () => {
  // `aborted` is what the gateway's own abort listener throws when the run's
  // signal fires, so it means Stop was pressed. Reporting it as a stream failure
  // would tell someone who cancelled that their model broke and offer a retry of
  // the work they just cancelled. It must not produce either stream code, and the
  // wording that reaches them must not advise a retry.
  for (const fixed of FIXED_STRINGS) {
    const error = appended(fixed, "model stream aborted; gateway request chatcmpl-9b2e");
    const code = classifyRunFailure(error);
    assert.notEqual(code, "stream-dropped", `${fixed}: a cancellation is not a dropped stream`);
    assert.notEqual(code, "stream-unreadable", `${fixed}: a cancellation is not an unreadable stream`);
  }
  // With nothing else to go on it stays the catch-all rather than inventing a fault.
  assert.equal(classifyRunFailure(appended(FIXED_STRINGS[0], "model stream aborted; gateway request chatcmpl-9b2e")), "semantic-error");
});

test("a cancellation the adapter reports outranks the gateway's abort class", () => {
  // The adapter names the cancellation in its own words when the reader stops a
  // run. That text must decide the code, not the `aborted` class that the aborted
  // model request happened to leave behind.
  const cancelled = new Error("Swarm run was cancelled: model stream aborted; gateway request chatcmpl-7c1d");
  assert.notEqual(classifyRunFailure(cancelled), "stream-dropped");
  assert.notEqual(classifyRunFailure(cancelled), "stream-unreadable");
});

test("a classified HTTP status keeps the specific code the status names", () => {
  // `provider_http` is the one class that carries a fact rather than an inference:
  // the provider answered with this status. A rejected credential and a rate limit
  // have their own way out, so they must not collapse into a generic server error.
  const cases: Array<[number | undefined, string]> = [
    [401, "unauthorized"],
    [403, "unauthorized"],
    [429, "rate-limited"],
    [500, "server-error"],
    [503, "server-error"],
    [undefined, "server-error"],
  ];
  for (const [status, expected] of cases) {
    const tail = status === undefined ? "" : `; http status ${status}`;
    const error = appended(FIXED_STRINGS[0], `model stream provider_http; gateway request chatcmpl-2c3cbc55${tail}`);
    assert.equal(classifyRunFailure(error), expected, `provider_http ${status ?? "without a status"}`);
  }
});

test("an appended class alone does not overwrite the text the user reads", () => {
  // The code is additive. The fixed string and the evidence behind it both stay in
  // the diagnostic, because the reader needs the request id to report the failure.
  const detail = `${FIXED_STRINGS[0]}: model stream network; gateway request chatcmpl-4d5e6f7a`;
  const error = new Error(detail);
  assert.equal(classifyRunFailure(error), "stream-dropped");
  assert.equal(runFailureMessage(error), detail);
});

test("evidence this build cannot read falls back instead of guessing", () => {
  // A future gateway class is not evidence, and neither is a bare class word: the
  // reader is told the run failed without a cause rather than given one this build
  // cannot name. The full token sequence is what makes the class trustworthy.
  for (const message of [
    "interaction round execution failed",
    "model client closed",
    "interaction round execution failed: model stream quantum_flux; gateway request chatcmpl-1",
  ]) {
    assert.equal(classifyRunFailure(new Error(message)), "semantic-error", message);
  }
  // Without the request id the sequence is not the shape the run writes, so the
  // class is not read at all and the surrounding prose decides, as it always has.
  // The run never writes a class without an id, so this is the prose path only.
  assert.equal(
    classifyRunFailure(new Error("interaction round execution failed: model stream network; gateway request ")),
    "transport-error",
  );
});

test("the two fixed strings are the only ones the run has to supplement", () => {
  // The run appends the gateway's class only when the reported text lands on the
  // catch-all, so a failure that already names a cause keeps its own advice. This
  // pins the premise of that gate: the fixed strings say nothing, and a message
  // with a real cause does not read as the catch-all.
  for (const fixed of FIXED_STRINGS) {
    assert.equal(classifyRunFailure(new Error(fixed)), "semantic-error", fixed);
  }
  const selfExplaining = [
    "Model request failed with status 401: invalid api key",
    "Agent run timeout: gateway turn exceeded 1000 ms",
    "Model request failed with status 429: rate limit reached",
    "The model returned no answer for this step after 2 retries (empty terminal turn: no text and no tool call).",
    "Model returned invalid tool arguments (tools: run_shell) after 2 recovery attempts",
  ];
  for (const message of selfExplaining) {
    assert.notEqual(classifyRunFailure(new Error(message)), "semantic-error", message);
  }
});

test("the class the adapter reported decides a failure the text cannot name", () => {
  // The adapter classifies the failures it catches itself and sends the class on the
  // `run.failed` event. The run appends it as a token because this function recomputes
  // the code from the text. These are the cases the gateway never sees — a tool call,
  // a sandbox step, an adapter-side transport fault — so this token is all there is.
  const cases: Array<[string, string]> = [
    ["unauthorized", "sandbox rejected the request: HTTP 401 Unauthorized"],
    ["rate-limited", "429 too many requests"],
    ["timeout", "request timed out after 300s"],
    ["transport-error", "[181001] model call failed: APIConnectionError: Connection error."],
    ["server-error", "execution failed: upstream overloaded"],
  ];
  for (const [code, text] of cases) {
    assert.equal(classifyRunFailure(new Error(`${text}; adapter failure ${code}`)), code, text);
  }
});

test("a class this build has no wording for is not read at all", () => {
  // `RUN_FAILURE_CODES` carries a title and a way out for every value, and both clients
  // render from that dictionary. An adapter that starts reporting something new must
  // degrade to the catch-all rather than reach a card it has no words for.
  assert.equal(
    classifyRunFailure(new Error("sandbox exited unexpectedly; adapter failure quantum-flux")),
    "semantic-error",
  );
  // The token is kebab-case (`rate-limited`) and one code is upper snake, so a pattern
  // that stopped at a hyphen or an underscore would silently drop real evidence.
  assert.equal(classifyRunFailure(new Error("boom; adapter failure rate-limited")), "rate-limited");
  assert.equal(
    classifyRunFailure(new Error("boom; adapter failure SESSION_MODEL_UNAVAILABLE")),
    "SESSION_MODEL_UNAVAILABLE",
  );
});

test("the Evolve readiness refusal classifies as evolve-unavailable, not a generic failure", () => {
  assert.equal(
    classifyRunFailure(new Error("Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.")),
    "evolve-unavailable",
  );
  const typed = Object.assign(new Error("Evolve runtime is not ready"), { code: "evolve-unavailable" });
  assert.equal(classifyRunFailure(typed), "evolve-unavailable");
});

test("what the text names outranks the class the adapter reported", () => {
  // Both signals are computed from the same sentence. A cause the text itself names is
  // the more specific answer, so the reported class is read last and only as a fallback.
  assert.equal(
    classifyRunFailure(new Error("429 rate limit exceeded; adapter failure semantic-error")),
    "rate-limited",
  );
  assert.equal(
    classifyRunFailure(new Error("Model request failed with status 403: forbidden; adapter failure timeout")),
    "unauthorized",
  );
  // And the catch-all token, on its own, changes nothing.
  assert.equal(
    classifyRunFailure(new Error("interaction round execution failed; adapter failure semantic-error")),
    "semantic-error",
  );
});

test("a gateway record outranks the class the adapter reported", () => {
  // A run that ended on a model stream has a class naming the request that failed, which
  // is more specific than the adapter's own guess about the whole run.
  assert.equal(
    classifyRunFailure(new Error(
      "interaction round execution failed: model stream network; gateway request chatcmpl-1; adapter failure server-error",
    )),
    "stream-dropped",
  );
});

test("context-window overflows classify as their own typed failure", () => {
  const typed = Object.assign(new Error("Model input exceeds the resolved context window"), { code: "context-window-exceeded" });
  assert.equal(classifyRunFailure(typed), "context-window-exceeded");
  assert.equal(
    classifyRunFailure(new Error("Model request failed with status 400: This model's maximum context length is 1000 tokens")),
    "context-window-exceeded",
  );
  assert.equal(
    classifyRunFailure(new Error("interaction round execution failed: model stream unknown; gateway request chatcmpl-1; context window exceeded")),
    "context-window-exceeded",
  );
  assert.equal(
    classifyRunFailure(new Error("interaction round execution failed: model stream provider_http; gateway request chatcmpl-1; http status 400; context window exceeded")),
    "context-window-exceeded",
  );
  assert.equal(
    classifyRunFailure(new Error("interaction round execution failed; adapter failure context-window-exceeded")),
    "context-window-exceeded",
  );
});

test("a run that ran out of model turns is told apart from a broken run", () => {
  assert.equal(isTurnLimitFailure(new Error("Agent exceeded maxTurns=24")), true);
  assert.equal(stopReasonOfFailure(new Error("Agent exceeded maxTurns=24")), "turn_limit");
  assert.equal(stopReasonOfFailure(new Error("Model request failed with status 500")), "failure");
  assert.equal(stopReasonOfFailure(undefined), "failure");
});

test("a reply the output limit cut off is told apart from a broken run, on every executor's wording", () => {
  // Each executor reports an unrecovered truncation with its own sentence.
  assert.equal(stopReasonOfFailure(new Error("Native agent ended with an unrecovered output limit: the model was cut off by max_tokens")), "token_truncated");
  assert.equal(stopReasonOfFailure(new Error("Swarm ended with an unrecovered output limit")), "token_truncated");
  assert.equal(stopReasonOfFailure(new Error("The model reached its output limit before completing the response (finish_reason=length).")), "token_truncated");
  assert.equal(isOutputTruncationFailure(new Error("Swarm ended with an unrecovered output limit")), true);
  // The turn limit is read first: its sentence is a limit of a different kind.
  assert.equal(stopReasonOfFailure(new Error("Agent exceeded maxTurns=24")), "turn_limit");
  assert.equal(stopReasonOfFailure(new Error("Model request failed with status 500")), "failure");
});
