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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { Agent, EnvHttpProxyAgent, ProxyAgent } from "undici";


import {
  constrainCatalogThinking,
  lookupModelCatalog,
  setModelCatalogSnapshot,
  type ResolvedProxy,
} from "@sciencediscovery/schema";

import { installTestModelCatalog } from "./models-dev.fixture.js";

import {
  classifyModelWireError,
  EmptyModelTurnError,
  isContentPolicyRejection,
  isModelInputTooLargeError,
  modelEndpointIdentity,
  modelWireDiagnosticsOf,
  ModelRequestError,
  normalizeUsage,
  parseRetryAfter,
  proxyDispatcher,
  resolveModelClientPolicy,
  streamModelTurn,
  withRunModelRetries,
  toAnthropicMessages,
  type ModelClientPolicy,
  type ModelStreamCallbacks,
  type ModelWireDiagnostics,
} from "./client.js";

for (const protocol of ["openai-chat-completions", "openai-responses", "anthropic-messages"] as const) {
  test(`${protocol} emits append-only tool arguments without duplicating terminal snapshots`, async () => {
    const frames = protocol === "openai-chat-completions" ? [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "write", arguments: '{"text":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"report"}' } }] } }] },
    ] : protocol === "openai-responses" ? [
      { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "item1", call_id: "c1", name: "write", arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"text":' },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: '"report"}' },
      { type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "item1", call_id: "c1", name: "write", arguments: '{"text":"report"}' } },
    ] : [
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "c1", name: "write", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"text":' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"report"}' } },
      { type: "content_block_stop", index: 1 },
    ];
    await withServer(async (request, response) => {
      await readBody(request);
      sse(response, frames);
    }, async (baseUrl) => {
      const deltas: Parameters<NonNullable<ModelStreamCallbacks["onToolCallDelta"]>>[0][] = [];
      const turn = await streamModelTurn({ apiProtocol: protocol, baseUrl, model: "stub" }, "s", [], [], policy,
        new AbortController().signal, { onToolCallDelta: (delta) => deltas.push(delta) });
      assert.equal(deltas.map((d) => d.arguments).join(""), '{"text":"report"}');
      assert.deepEqual(deltas.filter((d) => d.id).map((d) => d.id), ["c1"]);
      assert.deepEqual(deltas.filter((d) => d.name).map((d) => d.name), ["write"]);
      assert.deepEqual(turn.toolCalls[0]?.args, { text: "report" });
      assert.deepEqual(turn.streamDiagnostics, {
        protocol, unparseableSsePayloads: 0,
        ...(protocol === "openai-chat-completions" ? { toolCallDeltasWithoutIndex: 0 } : {}),
      });
    });
  });
}

for (const protocol of ["openai-chat-completions", "openai-responses", "anthropic-messages"] as const) {
  test(`${protocol} counts skipped payloads per request without changing argument handling`, async () => {
    let requests = 0;
    await withServer(async (request, response) => {
      await readBody(request);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (requests++ === 0) {
        response.write('data: {invalid JSON\n\n');
        if (protocol === "openai-chat-completions") {
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [
            { id: "bad", function: { name: "write", arguments: '{"text":' } },
            { function: { arguments: '"report"}' } },
          ] } }] })}\n\n`);
        }
      }
      response.end("data: [DONE]\n\n");
    }, async (baseUrl) => {
      const run = () => streamModelTurn({ apiProtocol: protocol, baseUrl, model: "stub" }, "s", [], [], policy,
        new AbortController().signal);
      const first = await run();
      assert.deepEqual(first.streamDiagnostics, {
        protocol, unparseableSsePayloads: 1,
        ...(protocol === "openai-chat-completions" ? { toolCallDeltasWithoutIndex: 2 } : {}),
      });
      if (protocol === "openai-chat-completions") {
        assert.ok(first.toolCalls[0]?.argsParseError);
        assert.equal(first.toolCalls.length, 1, "index-less fragments retain existing assembly behavior");
      }
      assert.deepEqual((await run()).streamDiagnostics, {
        protocol, unparseableSsePayloads: 0,
        ...(protocol === "openai-chat-completions" ? { toolCallDeltasWithoutIndex: 0 } : {}),
      });
    });
  });
}

test("provider context overflow is normalized without treating arbitrary token errors as recoverable", () => {
  assert.equal(isModelInputTooLargeError(new ModelRequestError(
    "Model request failed with status 400: maximum context length exceeded",
    400,
  )), true);
  assert.equal(isModelInputTooLargeError(new ModelRequestError("Model request failed with status 401: token invalid", 401)), false);
  assert.equal(isModelInputTooLargeError(new Error("network request failed")), false);
});

test("the recorded endpoint identity drops credentials, paths and query strings", () => {
  assert.equal(modelEndpointIdentity({ baseUrl: "https://user:secret@relay.example/v1/chat?api_key=secret-query", model: "alias" }), "https://relay.example");
  assert.equal(modelEndpointIdentity({ apiToken: "secret-token", baseUrl: "http://127.0.0.1:8080/v1", model: "alias" }), "http://127.0.0.1:8080");
  assert.equal(modelEndpointIdentity({ baseUrl: "not a url", model: "alias" }), "invalid");
});

test("model wire diagnostics record timing, framing and upstream identity without payloads", async () => {
  await withServer(async (request, response) => {
    await readBody(request);
    response.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "upstream-req-1" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello" } }] })}\n\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    response.write("data: {not json\n\n");
    response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  }, async (baseUrl) => {
    const seen: ModelWireDiagnostics[] = [];
    const turn = await streamModelTurn(
      { apiToken: "super-secret-token", baseUrl, model: "alias-1", proxy: { mode: "direct" } },
      "s", [{ role: "user", content: "private prompt" }], [], policy, AbortSignal.timeout(5_000),
      { onWireDiagnostics: (diagnostics) => seen.push(diagnostics) },
    );
    const diagnostics = turn.wireDiagnostics!;
    assert.equal(seen.length, 1, "one summary per request");
    assert.deepEqual(seen[0], diagnostics);
    assert.match(diagnostics.requestId, /^model-[0-9a-f-]{36}$/);
    assert.equal(diagnostics.endpoint, baseUrl);
    assert.equal(diagnostics.protocol, "openai-chat-completions");
    assert.equal(diagnostics.model, "alias-1");
    assert.equal(diagnostics.attempts, 1);
    assert.equal(diagnostics.retries, 0);
    assert.equal(diagnostics.httpStatus, 200);
    assert.equal(diagnostics.upstreamRequestId, "upstream-req-1");
    assert.equal(diagnostics.sseRecords, 3);
    assert.equal(diagnostics.sseParseErrors, 1);
    assert.equal(diagnostics.hasText, true);
    assert.equal(diagnostics.hasToolCalls, false);
    assert.equal(diagnostics.finishReason, "stop");
    assert.equal(diagnostics.truncated, false);
    assert.deepEqual(diagnostics.retryErrors, []);
    assert.ok(diagnostics.timeToHeadersMs! >= 0);
    assert.ok(diagnostics.timeToFirstByteMs! >= diagnostics.timeToHeadersMs!);
    assert.ok(diagnostics.timeToFirstRecordMs! >= diagnostics.timeToFirstByteMs!);
    assert.ok(diagnostics.elapsedMs >= diagnostics.timeToFirstRecordMs!);
    assert.ok(Date.parse(diagnostics.completedAt) >= Date.parse(diagnostics.startedAt));
    const serialized = JSON.stringify(diagnostics);
    for (const secret of ["super-secret-token", "private prompt", "hello"]) assert.ok(!serialized.includes(secret));
    assert.ok(!("prompt" in diagnostics) && !("response" in diagnostics) && !("headers" in diagnostics));
  });
});

test("model wire diagnostics classify retried attempts and preserve failed-request evidence", async () => {
  let attempts = 0;
  await withServer(async (request, response) => {
    await readBody(request);
    attempts += 1;
    if (attempts < 3) {
      response.writeHead(503, { "content-type": "application/json", "retry-after": "0" });
      response.end('{"error":{"message":"busy"}}');
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
  }, async (baseUrl) => {
    const turn = await streamModelTurn({ baseUrl, model: "alias-2", proxy: { mode: "direct" } }, "s", [], [],
      { ...policy, maxRetries: 2 }, AbortSignal.timeout(5_000));
    const diagnostics = turn.wireDiagnostics!;
    assert.equal(diagnostics.attempts, 3);
    assert.equal(diagnostics.retries, 2);
    assert.deepEqual(diagnostics.retryErrors, ["provider_http", "provider_http"]);
    assert.equal(diagnostics.httpStatus, 200);
    assert.equal(diagnostics.error, undefined);
  });
  await withServer(async (request, response) => {
    await readBody(request);
    response.writeHead(401, { "content-type": "application/json" });
    response.end('{"error":{"message":"invalid key super-secret-token"}}');
  }, async (baseUrl) => {
    const failure = await streamModelTurn({ apiToken: "super-secret-token", baseUrl, model: "alias-3", proxy: { mode: "direct" } },
      "s", [], [], { ...policy, maxRetries: 0 }, AbortSignal.timeout(5_000)).then(() => null, (error) => error);
    assert.ok(failure instanceof ModelRequestError);
    const diagnostics = modelWireDiagnosticsOf(failure)!;
    assert.equal(diagnostics.httpStatus, 401);
    assert.equal(diagnostics.attempts, 1);
    assert.deepEqual(diagnostics.error, { classification: "provider_http", httpStatus: 401 });
    assert.equal(diagnostics.hasText, false);
    assert.ok(!JSON.stringify(diagnostics).includes("super-secret-token"));
  });
});

test("a 429 carries the provider's retry delay on the thrown error", async () => {
  await withServer(async (request, response) => {
    await readBody(request);
    response.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
    response.end('{"error":{"message":"too many requests"}}');
  }, async (baseUrl) => {
    const failure = await streamModelTurn({ baseUrl, model: "alias-4", proxy: { mode: "direct" } },
      "s", [], [], { ...policy, maxRetries: 0 }, AbortSignal.timeout(5_000)).then(() => null, (error) => error);
    assert.ok(failure instanceof ModelRequestError);
    assert.equal(failure.statusCode, 429);
    // The sidecar owns the retry for this path, so the delay is carried on
    // the error instead of being spent here (issue #1232).
    assert.equal(failure.retryAfterMs, 2_000);
  });
});

test("a 429 with an HTTP date does not retry before the provider's deadline", async () => {
  let attempts = 0;
  let retryAt = 0;
  let retriedAt = 0;
  await withServer(async (request, response) => {
    await readBody(request);
    if (++attempts === 1) {
      retryAt = Math.floor(Date.now() / 1_000) * 1_000 + 2_000;
      response.writeHead(429, { "content-type": "application/json", "retry-after": new Date(retryAt).toUTCString() });
      response.end('{"error":{"message":"busy"}}');
      return;
    }
    retriedAt = Date.now();
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
  }, async (baseUrl) => {
    const turn = await streamModelTurn({ baseUrl, model: "alias-4", proxy: { mode: "direct" } }, "s", [], [],
      policy, AbortSignal.timeout(5_000));
    assert.equal(turn.wireDiagnostics?.attempts, 2);
    assert.ok(retriedAt >= retryAt, `retried at ${retriedAt} before ${retryAt}`);
  });
});

const policy: ModelClientPolicy = { maxRetries: 1, maxTokens: 1_024, requestTimeoutMs: 5_000 };

// A reasoning model can spend the whole budget thinking and answer nothing. The
// record must say so: hasText=false alone cannot tell it from a relay that sent
// an empty `stop`, and the two shapes are separate failures, so the
// classification itself names the shape that happened.
const EMPTY_TURN_CLASSIFICATION = { "reasoning-only": "reasoning_only", "nothing-at-all": "empty_completion" } as const;
for (const shape of ["reasoning-only", "nothing-at-all"] as const) test(`an empty terminal turn is classified ${EMPTY_TURN_CLASSIFICATION[shape]} for ${shape}`, async () => {
  const frames = shape === "reasoning-only"
    ? [{ choices: [{ delta: { reasoning_content: "weighed the evidence, wrote nothing" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] }]
    : [{ choices: [{ delta: {}, finish_reason: "stop" }] }];
  await withServer(async (request, response) => {
    await readBody(request);
    sse(response, frames);
  }, async (baseUrl) => {
    const seen: ModelWireDiagnostics[] = [];
    const failure = await streamModelTurn({ baseUrl, model: "alias-reasoning", proxy: { mode: "direct" } },
      "s", [{ role: "user", content: "synthetic" }], [], { ...policy, maxRetries: 0 }, AbortSignal.timeout(5_000),
      { onWireDiagnostics: (diagnostics) => seen.push(diagnostics), rejectEmptyTerminalTurn: true })
      .then(() => null, (error) => error);
    assert.ok(failure instanceof EmptyModelTurnError, "an empty terminal turn is still a failure");
    assert.equal(seen.length, 1, "one summary per request");
    const record = seen[0]!;
    assert.equal(record.hasText, false);
    assert.equal(record.hasToolCalls, false);
    assert.equal(record.finishReason, "stop");
    assert.equal(record.hasReasoning, shape === "reasoning-only");
    assert.deepEqual(record.error, { classification: EMPTY_TURN_CLASSIFICATION[shape] },
      "the one summary line names which empty shape failed");
    assert.equal(classifyModelWireError(failure), EMPTY_TURN_CLASSIFICATION[shape],
      "the thrown error and the reported record agree");
  });
});

// The shape above is the chat-completions dialect. The other two dialects carry
// thinking on their own event names, and a provider may stream only those: if the
// recorder never sees them, a thinking-only turn is reported as a genuinely empty
// relay answer — the exact confusion this classification exists to prevent.
test("an Anthropic thinking-only turn is classified reasoning_only, not an empty answer", async () => {
  await withServer(async (request, response) => {
    await readBody(request);
    sse(response, [
      { type: "message_start", message: { usage: { input_tokens: 9 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "weighed the evidence, wrote nothing" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", usage: { output_tokens: 12 }, delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ]);
  }, async (baseUrl) => {
    const seen: ModelWireDiagnostics[] = [];
    const failure = await streamModelTurn({ apiProtocol: "anthropic-messages", baseUrl, model: "claude-stub" },
      "s", [{ role: "user", content: "synthetic" }], [], { ...policy, maxRetries: 0 }, AbortSignal.timeout(5_000),
      { onWireDiagnostics: (diagnostics) => seen.push(diagnostics), rejectEmptyTerminalTurn: true })
      .then(() => null, (error) => error);
    assert.ok(failure instanceof EmptyModelTurnError, "an empty terminal turn is still a failure");
    assert.equal(seen.length, 1, "one summary per request");
    const record = seen[0]!;
    assert.equal(record.hasText, false);
    assert.equal(record.hasToolCalls, false);
    assert.equal(record.hasReasoning, true, "the recorder saw the thinking deltas");
    assert.deepEqual(record.error, { classification: "reasoning_only" });
    assert.equal(classifyModelWireError(failure), "reasoning_only");
  });
});

test("a Responses stream that only sends reasoning deltas is classified reasoning_only", async () => {
  await withServer(async (request, response) => {
    await readBody(request);
    sse(response, [
      { type: "response.reasoning_text.delta", delta: "weighed the evidence, wrote nothing" },
      { type: "response.completed", response: { usage: {} } },
    ]);
  }, async (baseUrl) => {
    const seen: ModelWireDiagnostics[] = [];
    const failure = await streamModelTurn({ apiProtocol: "openai-responses", baseUrl, model: "stub" },
      "s", [{ role: "user", content: "synthetic" }], [], { ...policy, maxRetries: 0 }, AbortSignal.timeout(5_000),
      { onWireDiagnostics: (diagnostics) => seen.push(diagnostics), rejectEmptyTerminalTurn: true })
      .then(() => null, (error) => error);
    assert.ok(failure instanceof EmptyModelTurnError, "a delta-only reasoning stream is still a failure");
    assert.equal(seen.length, 1, "one summary per request");
    const record = seen[0]!;
    assert.equal(record.hasText, false);
    assert.equal(record.hasToolCalls, false);
    assert.equal(record.hasReasoning, true, "reasoning deltas alone must count as thinking");
    assert.deepEqual(record.error, { classification: "reasoning_only" });
    assert.equal(classifyModelWireError(failure), "reasoning_only");
  });
});

test("an installed catalog narrows thinking and pricing exactly as the snapshot states", () => {
  installTestModelCatalog();
  assert.deepEqual(lookupModelCatalog("gpt-5.5", "openai")!.thinking!.efforts, ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(constrainCatalogThinking("gpt-5.5", "enabled", "max"), { effort: "xhigh", mode: "enabled" });

  const k3 = lookupModelCatalog("kimi-k3", "moonshot")!;
  assert.equal(k3.apiVariant, "kimi-k3");
  assert.deepEqual(constrainCatalogThinking("kimi-k3", "disabled"), { effort: "max", mode: "enabled" });
  assert.equal(lookupModelCatalog("claude-haiku-4-5-20251001", "anthropic")!.apiVariant, "anthropic-legacy");

  // A rehosted model keeps its facts and never inherits the vendor's price.
  assert.equal(lookupModelCatalog("deepseek-v4-pro", "deepseek")!.pricing!.input, 0.55);
  assert.equal(lookupModelCatalog("deepseek-v4-pro", "siliconflow")?.pricing, undefined);
});

test("an empty catalog leaves the protocol dialect in charge of thinking", () => {
  setModelCatalogSnapshot(undefined);
  // Nothing is narrowed and nothing is invented: the requested values survive
  // and no model claims a wire dialect the catalog did not supply.
  assert.deepEqual(constrainCatalogThinking("gpt-5.5", "enabled", "max"), { effort: "max", mode: "enabled" });
  assert.equal(lookupModelCatalog("claude-haiku-4-5-20251001", "anthropic"), undefined);
  installTestModelCatalog();
});

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function sse(response: ServerResponse, frames: unknown[]): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`);
  response.write("data: [DONE]\n\n");
  response.end();
}

async function withServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * A reasoning model reached through a gateway configured as the plain `openai`
 * dialect — Volcengine Ark serving DeepSeek is the case this came from. The
 * thought is on the wire in `reasoning_content`; before this it was dropped and
 * the user watched an idle screen for the whole reasoning phase. It is shown,
 * not replayed: an endpoint that never asked for the field must not get it back.
 */
test("a plain openai endpoint still shows reasoning_content without replaying it", async () => {
  await withServer(async (request, response) => {
    await readBody(request);
    sse(response, [
      { choices: [{ delta: { reasoning_content: "weighing " } }] },
      { choices: [{ delta: { reasoning_content: "the options" } }] },
      { choices: [{ delta: { content: "Done." } }] },
    ]);
  }, async (baseUrl) => {
    const thinkingDeltas: string[] = [];
    const turn = await streamModelTurn(
      {
        apiToken: "secret",
        apiProtocol: "openai-chat-completions",
        apiVariant: "openai",
        baseUrl,
        model: "stub",
      },
      "system prompt",
      [{ role: "user", content: "hi" }],
      [],
      policy,
      new AbortController().signal,
      { onThinkingDelta: (delta) => thinkingDeltas.push(delta) },
    );

    assert.deepEqual(thinkingDeltas, ["weighing ", "the options"]);
    assert.equal(turn.assistantMessage.content, "Done.");
    assert.equal(turn.assistantMessage.reasoning_content, undefined);
  });
});

test("openai stream assembles text, thinking, split tool calls, and usage", async () => {
  let requestPayload: Record<string, unknown> | undefined;
  let requestPath = "";
  await withServer(async (request, response) => {
    requestPath = request.url ?? "";
    requestPayload = JSON.parse(await readBody(request)) as Record<string, unknown>;
    sse(response, [
      { choices: [{ delta: { reasoning_content: "thinking…" } }] },
      { choices: [{ delta: { content: "Hello " } }] },
      { choices: [{ delta: { content: "world" } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":' }, thought_signature: "sig-9" }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"TP53"}' } }] } }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19, prompt_tokens_details: { cached_tokens: 4 } } },
    ]);
  }, async (baseUrl) => {
    const textDeltas: string[] = [];
    const thinkingDeltas: string[] = [];
    const turn = await streamModelTurn(
      {
        apiToken: "secret",
        apiProtocol: "openai-chat-completions",
        apiVariant: "deepseek",
        baseUrl,
        model: "stub",
      },
      "system prompt",
      [{ role: "user", content: "hi" }],
      [{ description: "Lookup", name: "lookup", parameters: { type: "object" } }],
      policy,
      new AbortController().signal,
      {
        onTextDelta: (delta) => textDeltas.push(delta),
        onThinkingDelta: (delta) => thinkingDeltas.push(delta),
      },
    );

    assert.deepEqual(textDeltas, ["Hello ", "world"]);
    assert.deepEqual(thinkingDeltas, ["thinking…"]);
    assert.equal(turn.assistantMessage.content, "Hello world");
    const calls = turn.assistantMessage.tool_calls as Array<Record<string, unknown>>;
    assert.equal((calls[0]!.function as Record<string, unknown>).arguments, '{"q":"TP53"}');
    assert.equal(calls[0]!.thought_signature, "sig-9");
    assert.deepEqual(turn.toolCalls[0]!.args, { q: "TP53" });
    assert.deepEqual(turn.usage, { inputTokens: 12, outputTokens: 7, reasoningTokens: null, totalTokens: 19, cacheReadTokens: 4, cacheWriteTokens: null });

    // Request carried system prompt, tools, streaming usage option, and auth.
    assert.match(requestPath, /\/chat\/completions$/);
    const messages = requestPayload!.messages as Array<Record<string, unknown>>;
    assert.equal(messages[0]!.role, "system");
    assert.equal((requestPayload!.stream_options as Record<string, unknown>).include_usage, true);
    assert.equal((requestPayload!.tools as unknown[]).length, 1);
    assert.equal(requestPayload!.thinking, undefined);
    assert.equal(requestPayload!.reasoning_effort, undefined);
  });
});

test("chat variants map thinking controls without cross-provider fields", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    requests.push(JSON.parse(await readBody(request)) as Record<string, unknown>);
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoints = [
      { apiVariant: "deepseek" as const, thinkingMode: "auto" as const },
      { apiVariant: "deepseek" as const, thinkingMode: "enabled" as const, thinkingEffort: "max" as const },
      { apiVariant: "deepseek" as const, thinkingMode: "disabled" as const },
      { apiVariant: "qwen" as const, thinkingMode: "enabled" as const },
      { apiVariant: "minimax" as const, thinkingMode: "disabled" as const },
      { apiVariant: "gemini" as const, thinkingMode: "enabled" as const },
      { apiVariant: "ollama" as const, thinkingMode: "enabled" as const },
    ];
    for (const endpoint of endpoints) {
      await streamModelTurn(
        { apiProtocol: "openai-chat-completions", baseUrl, model: "stub", ...endpoint },
        "s",
        [{ role: "user", content: "hi" }],
        [],
        policy,
        new AbortController().signal,
      );
    }
  });

  assert.equal(requests[0]!.thinking, undefined);
  assert.equal(requests[0]!.reasoning_effort, undefined);
  assert.deepEqual(requests[1]!.thinking, { type: "enabled" });
  assert.equal(requests[1]!.reasoning_effort, "max");
  assert.deepEqual(requests[2]!.thinking, { type: "disabled" });
  assert.equal(requests[2]!.reasoning_effort, undefined);
  assert.deepEqual(requests[3]!.chat_template_kwargs, { enable_thinking: true });
  assert.equal(requests[3]!.thinking, undefined);
  assert.equal(requests[3]!.reasoning_effort, undefined);
  assert.equal(requests[4]!.reasoning_split, false);
  assert.equal(requests[5]!.reasoning_effort, "high");
  assert.equal(requests[5]!.thinking, undefined);
  assert.equal(requests[6]!.thinking, undefined);
  assert.equal(requests[6]!.reasoning_effort, undefined);
  assert.equal(requests[6]!.chat_template_kwargs, undefined);
  assert.equal(requests[6]!.reasoning_split, undefined);
});

test("remembers rejected thinking controls for an OpenAI-compatible gateway", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if (body.thinking) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unknown parameter: thinking" } }));
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const turn = await streamModelTurn(
      { apiProtocol: "openai-chat-completions", apiVariant: "deepseek", baseUrl, model: "stub", thinkingMode: "enabled" },
      "s", [{ role: "user", content: "hi" }], [], policy, new AbortController().signal,
    );
    assert.equal(turn.assistantMessage.content, "ok");
    const next = await streamModelTurn(
      { apiProtocol: "openai-chat-completions", apiVariant: "deepseek", baseUrl, model: "stub", thinkingMode: "enabled" },
      "s", [{ role: "user", content: "again" }], [], policy, new AbortController().signal,
    );
    assert.equal(next.assistantMessage.content, "ok");
  });
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0]!.thinking, { type: "enabled" });
  assert.ok(requests[0]!.reasoning_effort);
  assert.equal(requests[1]!.thinking, undefined);
  assert.ok(requests[1]!.reasoning_effort, "only the rejected field is stripped from the retry");
  assert.equal(requests[2]!.thinking, undefined);
  assert.ok(requests[2]!.reasoning_effort, "and the accepted control is not remembered as rejected");
});

test("does not retry or suppress a control when the 400 complains about its value", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if (requests.length === 1) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "thinking budget exceeds max_tokens" } }));
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "deepseek" as const,
      baseUrl, model: "value-error", thinkingMode: "enabled" as const, thinkingEffort: "high" as const };
    const failure = await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [],
      { ...policy, maxRetries: 0 }, new AbortController().signal).then(() => null, (error) => error);
    assert.ok(failure instanceof ModelRequestError);
    assert.equal(failure.statusCode, 400);
    await streamModelTurn(endpoint, "s", [{ role: "user", content: "again" }], [], policy, new AbortController().signal);
  });
  assert.equal(requests.length, 2, "a value complaint is not retried");
  assert.deepEqual(requests[0]!.thinking, { type: "enabled" });
  assert.deepEqual(requests[1]!.thinking, { type: "enabled" }, "and it does not suppress the control later");
});

test("recognizes a rejection worded as an unrecognized request argument", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if (body.thinking) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: null, message: "Unrecognized request argument supplied: thinking",
        param: null, type: "invalid_request_error" } }));
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "deepseek" as const,
      baseUrl, model: "unrecognized-argument", thinkingMode: "enabled" as const, thinkingEffort: "high" as const };
    await streamModelTurn(endpoint, "s", [{ role: "user", content: "one" }], [], policy, new AbortController().signal);
    await streamModelTurn(endpoint, "s", [{ role: "user", content: "two" }], [], policy, new AbortController().signal);
  });
  assert.equal(requests.length, 3, "one rejected attempt, the stripped retry, then no 400");
  assert.equal(requests[1]!.thinking, undefined);
  assert.equal(requests[1]!.reasoning_effort, "high", "only the named control is stripped");
  assert.equal(requests[2]!.thinking, undefined, "and the rejection is remembered");
  assert.equal(requests[2]!.reasoning_effort, "high");
});

test("a value complaint that points at a control does not suppress it", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if (requests.length === 1) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: {
        code: "invalid_value",
        message: "Invalid value for 'reasoning_effort': 'minimal'. Supported values are: 'low', 'medium', and 'high'.",
        param: "reasoning_effort",
      } }));
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "deepseek" as const,
      baseUrl, model: "invalid-value", thinkingMode: "enabled" as const, thinkingEffort: "high" as const };
    const failure = await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [],
      { ...policy, maxRetries: 0 }, new AbortController().signal).then(() => null, (error) => error);
    assert.ok(failure instanceof ModelRequestError);
    assert.equal(failure.statusCode, 400);
    await streamModelTurn(endpoint, "s", [{ role: "user", content: "again" }], [], policy, new AbortController().signal);
  });
  assert.equal(requests.length, 2, "an invalid value is not a parameter rejection");
  assert.deepEqual(requests[1]!.thinking, { type: "enabled" }, "and it suppresses nothing");
  assert.equal(requests[1]!.reasoning_effort, "high");
});

test("a 400 about another parameter in the same sentence does not strip a control", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if (requests.length === 1) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "temperature is not supported when thinking is enabled" } }));
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "deepseek" as const,
      baseUrl, model: "state-complaint", thinkingMode: "enabled" as const, thinkingEffort: "high" as const };
    const failure = await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [],
      { ...policy, maxRetries: 0 }, new AbortController().signal).then(() => null, (error) => error);
    assert.ok(failure instanceof ModelRequestError);
    await streamModelTurn(endpoint, "s", [{ role: "user", content: "again" }], [], policy, new AbortController().signal);
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1]!.thinking, { type: "enabled" });
});

test("does not remember a rejection whose stripped retry fails", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if (requests.length === 1) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unknown parameter: thinking" } }));
      return;
    }
    if (requests.length === 2) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "bad key" } }));
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "deepseek" as const,
      baseUrl, model: "failed-fallback", thinkingMode: "enabled" as const, thinkingEffort: "high" as const };
    const failure = await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [],
      { ...policy, maxRetries: 0 }, new AbortController().signal).then(() => null, (error) => error);
    assert.ok(failure instanceof ModelRequestError);
    assert.equal(failure.statusCode, 401);
    await streamModelTurn(endpoint, "s", [{ role: "user", content: "again" }], [], policy, new AbortController().signal);
  });
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1]!.thinking, undefined);
  assert.deepEqual(requests[2]!.thinking, { type: "enabled" }, "the endpoint keeps its thinking mode");
  assert.equal(requests[2]!.reasoning_effort, "high");
});

test("accumulates fields a gateway rejects one 400 at a time", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if (body.thinking) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unknown parameter: thinking" } }));
      return;
    }
    if (body.reasoning_effort) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unknown parameter: reasoning_effort" } }));
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "deepseek" as const,
      baseUrl, model: "per-field", thinkingMode: "enabled" as const, thinkingEffort: "high" as const };
    for (const content of ["one", "two"]) {
      await streamModelTurn(endpoint, "s", [{ role: "user", content }], [], policy, new AbortController().signal);
    }
  });
  assert.equal(requests.length, 4, "two rejected attempts, then the clean turn, then no 400s");
  assert.deepEqual(requests[0]!.thinking, { type: "enabled" });
  assert.equal(requests[1]!.thinking, undefined);
  assert.equal(requests[1]!.reasoning_effort, "high");
  assert.equal(requests[2]!.thinking, undefined);
  assert.equal(requests[2]!.reasoning_effort, undefined);
  assert.equal(requests[3]!.thinking, undefined);
  assert.equal(requests[3]!.reasoning_effort, undefined);
});

test("recognizes a rejection the provider reports through its param pointer", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if (body.chat_template_kwargs) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "invalid request", param: "enable_thinking" } }));
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const turn = await streamModelTurn(
      { apiProtocol: "openai-chat-completions", apiVariant: "qwen", baseUrl, model: "param", thinkingMode: "enabled" },
      "s", [{ role: "user", content: "hi" }], [], policy, new AbortController().signal,
    );
    assert.equal(turn.assistantMessage.content, "ok");
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0]!.chat_template_kwargs, { enable_thinking: true });
  assert.equal(requests[1]!.chat_template_kwargs, undefined);
});

test("explicit protocol changes the endpoint even when the saved URL has an old suffix", async () => {
  const paths: string[] = [];
  await withServer(async (request, response) => {
    paths.push(request.url ?? "");
    await readBody(request);
    if (request.url?.endsWith("/responses")) {
      sse(response, [{ type: "response.output_text.delta", delta: "ok" }]);
    } else if (request.url?.endsWith("/messages")) {
      sse(response, [{ type: "message_start", message: { usage: { input_tokens: 1 } } }, { type: "message_delta", usage: { output_tokens: 1 } }]);
    } else {
      sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
    }
  }, async (baseUrl) => {
    const savedUrl = `${baseUrl}/v1/chat/completions`;
    for (const endpoint of [
      { apiProtocol: "openai-chat-completions" as const, apiVariant: "openai" as const },
      { apiProtocol: "openai-responses" as const, apiVariant: "responses" as const },
      { apiProtocol: "anthropic-messages" as const, apiVariant: "anthropic-adaptive" as const },
    ]) {
      await streamModelTurn(
        { ...endpoint, baseUrl: savedUrl, model: "stub" },
        "s",
        [{ role: "user", content: "hi" }],
        [],
        policy,
        new AbortController().signal,
      );
    }
  });
  assert.deepEqual(paths, ["/v1/chat/completions", "/v1/responses", "/v1/messages"]);
});

test("chat variants preserve only their required reasoning replay payload", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    requests.push(JSON.parse(await readBody(request)) as Record<string, unknown>);
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const history = [{
      role: "assistant",
      content: "",
      reasoning_content: "deep",
      reasoning: { text: "qwen" },
      reasoning_details: [{ text: "minimax" }],
      tool_calls: [{
        id: "call-1",
        type: "function",
        function: { name: "lookup", arguments: "{}" },
        thought_signature: "gemini-signature",
        extra_content: { google: { thought_signature: "sig-extra" } },
      }],
    }];
    for (const apiVariant of ["deepseek", "qwen", "minimax", "gemini", "openai"] as const) {
      await streamModelTurn(
        { apiProtocol: "openai-chat-completions", apiVariant, baseUrl, model: "stub" },
        "s",
        history,
        [],
        policy,
        new AbortController().signal,
      );
    }
  });

  const assistants = requests.map((payload) => (payload.messages as Array<Record<string, unknown>>)[1]!);
  assert.equal(assistants[0]!.reasoning_content, "deep");
  assert.equal(assistants[0]!.reasoning, undefined);
  assert.equal(assistants[0]!.reasoning_details, undefined);
  assert.deepEqual(assistants[1]!.reasoning, { text: "qwen" });
  assert.equal(assistants[1]!.reasoning_content, undefined);
  assert.equal(assistants[2]!.reasoning_details, undefined);
  const geminiCall = (assistants[3]!.tool_calls as Array<Record<string, unknown>>)[0]!;
  assert.equal(geminiCall.thought_signature, "gemini-signature");
  // Current Gemini OpenAI-compat nests the signature in extra_content and
  // requires it back verbatim.
  assert.deepEqual(geminiCall.extra_content, { google: { thought_signature: "sig-extra" } });
  const openAiCall = (assistants[4]!.tool_calls as Array<Record<string, unknown>>)[0]!;
  assert.equal(openAiCall.thought_signature, undefined);
  assert.equal(openAiCall.extra_content, undefined);
});

test("MiniMax extracts reasoning_details and inline think without replaying it", async () => {
  let requestPayload: Record<string, unknown> | undefined;
  const thinking: string[] = [];
  await withServer(async (request, response) => {
    requestPayload = JSON.parse(await readBody(request)) as Record<string, unknown>;
    sse(response, [
      { choices: [{ delta: { reasoning_details: [{ text: "structured" }] } }] },
      { choices: [{ delta: { content: "<think>inline</think>answer" } }] },
    ]);
  }, async (baseUrl) => {
    const turn = await streamModelTurn(
      { apiProtocol: "openai-chat-completions", apiVariant: "minimax", baseUrl, model: "stub", thinkingMode: "enabled" },
      "s",
      [{ role: "assistant", content: "old", reasoning_details: [{ text: "do not replay" }] }],
      [],
      policy,
      new AbortController().signal,
      { onThinkingDelta: (delta) => thinking.push(delta) },
    );
    assert.equal(turn.assistantMessage.content, "answer");
    assert.deepEqual(turn.assistantMessage.reasoning_details, [{ text: "structured" }]);
  });
  assert.deepEqual(thinking, ["structured", "inline"]);
  const assistant = (requestPayload!.messages as Array<Record<string, unknown>>)[1]!;
  assert.equal(assistant.reasoning_details, undefined);
  assert.equal(requestPayload!.reasoning_split, true);
});

test("pre-stream 500 is retried once before succeeding", async () => {
  let attempts = 0;
  await withServer((_request, response) => {
    attempts += 1;
    if (attempts === 1) {
      response.writeHead(500).end("boom");
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const turn = await streamModelTurn(
      { baseUrl, model: "stub" },
      "s",
      [{ role: "user", content: "hi" }],
      [],
      policy,
      new AbortController().signal,
    );
    assert.equal(turn.assistantMessage.content, "ok");
    assert.equal(attempts, 2);
  });
});

test("anthropic dialect translates history and assembles tool_use turns", async () => {
  let requestPayload: Record<string, unknown> | undefined;
  let requestPath = "";
  await withServer(async (request, response) => {
    requestPath = request.url ?? "";
    requestPayload = JSON.parse(await readBody(request)) as Record<string, unknown>;
    sse(response, [
      { type: "message_start", message: { usage: { input_tokens: 30, cache_read_input_tokens: 10 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Running " } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lookup" } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu-1", name: "lookup" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"q":"TP' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '53"}' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ]);
  }, async (baseUrl) => {
    const turn = await streamModelTurn(
      { apiToken: "key", baseUrl: `${baseUrl}/api/plan`, model: "claude-stub" },
      "system prompt",
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", name: "lookup", content: "result-1" },
      ],
      [{ description: "Lookup", name: "lookup", parameters: { type: "object" } }],
      policy,
      new AbortController().signal,
    );

    assert.match(requestPath, /\/api\/plan\/v1\/messages$/);
    assert.equal(turn.assistantMessage.content, "Running lookup");
    assert.deepEqual(turn.toolCalls[0]!.args, { q: "TP53" });
    assert.deepEqual(turn.usage, { inputTokens: 30, outputTokens: 9, reasoningTokens: null, totalTokens: 39, cacheReadTokens: 10, cacheWriteTokens: null });

    // History translation: assistant tool call → tool_use; tool result merged
    // into a user message with a tool_result block; tools use input_schema.
    const messages = requestPayload!.messages as Array<{ content: Array<Record<string, unknown>>; role: string }>;
    assert.equal(messages.length, 3);
    assert.equal(messages[1]!.content[0]!.type, "tool_use");
    assert.equal(messages[2]!.content[0]!.type, "tool_result");
    const tools = requestPayload!.tools as Array<Record<string, unknown>>;
    assert("input_schema" in tools[0]!);
    assert.equal(requestPayload!.thinking, undefined);
  });
});

test("Anthropic disabled mode sends only its own top-level thinking control", async () => {
  let requestPayload: Record<string, unknown> | undefined;
  await withServer(async (request, response) => {
    requestPayload = JSON.parse(await readBody(request)) as Record<string, unknown>;
    sse(response, [{ type: "message_start", message: { usage: { input_tokens: 1 } } }, { type: "message_delta", usage: { output_tokens: 1 } }]);
  }, async (baseUrl) => {
    await streamModelTurn(
      {
        apiProtocol: "anthropic-messages",
        apiVariant: "anthropic-adaptive",
        baseUrl,
        model: "claude",
        thinkingMode: "disabled",
      },
      "system",
      [{ role: "user", content: "hi" }],
      [],
      policy,
      new AbortController().signal,
    );
  });
  assert.deepEqual(requestPayload!.thinking, { type: "disabled" });
  assert.equal(requestPayload!.reasoning_effort, undefined);
  assert.equal(requestPayload!.reasoning, undefined);
});

test("Responses uses item protocol and replays reasoning plus function call IDs", async () => {
  const requests: Array<{ path: string; payload: Record<string, unknown> }> = [];
  let attempt = 0;
  await withServer(async (request, response) => {
    requests.push({
      path: request.url ?? "",
      payload: JSON.parse(await readBody(request)) as Record<string, unknown>,
    });
    attempt += 1;
    if (attempt === 1) {
      sse(response, [
        { type: "response.reasoning_summary_text.delta", delta: "summary" },
        { type: "response.output_item.done", output_index: 0, item: {
          id: "rs-1", type: "reasoning", encrypted_content: "opaque", summary: [{ type: "summary_text", text: "summary" }],
        } },
        { type: "response.output_item.done", output_index: 1, item: {
          id: "fc-1", type: "function_call", call_id: "call-1", name: "lookup", arguments: '{"q":"TP53"}',
        } },
        { type: "response.completed", response: { usage: { input_tokens: 8, output_tokens: 5, total_tokens: 13 } } },
      ]);
      return;
    }
    sse(response, [
      { type: "response.output_text.delta", delta: "done" },
      { type: "response.output_item.done", output_index: 0, item: {
        id: "msg-2", type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }],
      } },
    ]);
  }, async (baseUrl) => {
    const thinking: string[] = [];
    const first = await streamModelTurn(
      {
        apiProtocol: "openai-responses",
        apiVariant: "responses",
        baseUrl,
        model: "stub",
        thinkingMode: "enabled",
        thinkingEffort: "max",
      },
      "system",
      [{ role: "user", content: "find it" }],
      [{ description: "Lookup", name: "lookup", parameters: { type: "object" } }],
      policy,
      new AbortController().signal,
      { onThinkingDelta: (delta) => thinking.push(delta) },
    );
    assert.deepEqual(thinking, ["summary"]);
    assert.deepEqual(first.toolCalls[0], { args: { q: "TP53" }, id: "call-1", name: "lookup" });
    assert.equal((first.assistantMessage.response_items as unknown[]).length, 2);

    await streamModelTurn(
      { apiProtocol: "openai-responses", apiVariant: "responses", baseUrl, model: "stub", thinkingMode: "disabled" },
      "system",
      [
        { role: "user", content: "find it" },
        first.assistantMessage,
        { role: "tool", tool_call_id: "call-1", content: "result" },
      ],
      [],
      policy,
      new AbortController().signal,
    );
  });

  assert.match(requests[0]!.path, /\/responses$/);
  assert.equal(requests[0]!.payload.instructions, "system");
  assert.equal(requests[0]!.payload.messages, undefined);
  assert.deepEqual(requests[0]!.payload.reasoning, { effort: "max", summary: "auto" });
  assert.deepEqual(requests[0]!.payload.include, ["reasoning.encrypted_content"]);
  const replayInput = requests[1]!.payload.input as Array<Record<string, unknown>>;
  assert.equal(replayInput[1]!.id, "rs-1");
  assert.equal(replayInput[1]!.encrypted_content, "opaque");
  assert.equal(replayInput[2]!.id, "fc-1");
  assert.equal(replayInput[2]!.call_id, "call-1");
  assert.deepEqual(replayInput[3], { type: "function_call_output", call_id: "call-1", output: "result" });
  assert.deepEqual(requests[1]!.payload.reasoning, { effort: "none" });
});

test("Responses sends only the selected model's legal xhigh/max wire value", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    requests.push(JSON.parse(await readBody(request)) as Record<string, unknown>);
    sse(response, [{ type: "response.output_text.delta", delta: "ok" }]);
  }, async (baseUrl) => {
    for (const [model, thinkingEffort] of [
      ["gpt-5.5", "max"],
      ["gpt-5.4-mini", "xhigh"],
      ["gpt-5.6-sol", "max"],
    ] as const) {
      await streamModelTurn(
        {
          apiProtocol: "openai-responses",
          apiVariant: "responses",
          baseUrl,
          model,
          thinkingEffort,
          thinkingMode: "enabled",
        },
        "system",
        [{ role: "user", content: "hi" }],
        [],
        policy,
        new AbortController().signal,
      );
    }
  });
  assert.deepEqual(requests.map((payload) => payload.reasoning), [
    { effort: "xhigh", summary: "auto" },
    { effort: "xhigh", summary: "auto" },
    { effort: "max", summary: "auto" },
  ]);
});

test("Kimi K3 sends official reasoning_effort without a toggle and replays reasoning_content", async () => {
  const requests: Record<string, unknown>[] = [];
  let attempt = 0;
  await withServer(async (request, response) => {
    requests.push(JSON.parse(await readBody(request)) as Record<string, unknown>);
    attempt += 1;
    sse(response, attempt === 1
      ? [
        { choices: [{ delta: { reasoning_content: "think" } }] },
        { choices: [{ delta: { content: "answer" } }] },
      ]
      : [{ choices: [{ delta: { content: "done" } }] }]);
  }, async (baseUrl) => {
    const first = await streamModelTurn(
      {
        apiProtocol: "openai-chat-completions",
        apiVariant: "deepseek",
        baseUrl,
        model: "kimi-k3",
        thinkingEffort: "low",
        thinkingMode: "enabled",
      },
      "system",
      [{ role: "user", content: "hi" }],
      [],
      policy,
      new AbortController().signal,
    );
    assert.equal(first.assistantMessage.reasoning_content, "think");
    await streamModelTurn(
      {
        apiProtocol: "openai-chat-completions",
        apiVariant: "deepseek",
        baseUrl,
        model: "kimi-k3",
        thinkingMode: "disabled",
      },
      "system",
      [first.assistantMessage, { role: "user", content: "again" }],
      [],
      policy,
      new AbortController().signal,
    );
  });
  assert.equal(requests[0]!.reasoning_effort, "low");
  assert.equal(requests[0]!.thinking, undefined);
  assert.equal(requests[1]!.reasoning_effort, "max", "legacy disabled is narrowed to K3 always-reasoning default max");
  assert.equal(requests[1]!.thinking, undefined);
  const replay = requests[1]!.messages as Array<Record<string, unknown>>;
  assert.equal(replay[1]!.reasoning_content, "think");
});

test("Claude Haiku 4.5 overrides an adaptive profile with legal legacy thinking", async () => {
  let payload: Record<string, unknown> | undefined;
  await withServer(async (request, response) => {
    payload = JSON.parse(await readBody(request)) as Record<string, unknown>;
    sse(response, [
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "message_delta", usage: { output_tokens: 1 } },
    ]);
  }, async (baseUrl) => {
    await streamModelTurn(
      {
        apiProtocol: "anthropic-messages",
        apiVariant: "anthropic-adaptive",
        baseUrl,
        model: "claude-haiku-4-5",
        thinkingEffort: "high",
        thinkingMode: "enabled",
      },
      "system",
      [{ role: "user", content: "hi" }],
      [],
      { ...policy, maxTokens: 16_384 },
      new AbortController().signal,
    );
  });
  assert.deepEqual(payload!.thinking, { type: "enabled", budget_tokens: 8_192 });
  assert.equal(payload!.output_config, undefined);
});

test("Anthropic thinking blocks and signatures replay verbatim", async () => {
  const requests: Record<string, unknown>[] = [];
  let attempt = 0;
  await withServer(async (request, response) => {
    requests.push(JSON.parse(await readBody(request)) as Record<string, unknown>);
    attempt += 1;
    if (attempt === 1) {
      sse(response, [
        { type: "message_start", message: { usage: { input_tokens: 4 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "consider" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signed" } },
        { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque-redacted" } },
        { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu-1", name: "lookup", input: {} } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"q":"x"}' } },
        { type: "content_block_stop", index: 2 },
        { type: "message_delta", usage: { output_tokens: 7 } },
      ]);
      return;
    }
    sse(response, [{ type: "message_start", message: { usage: { input_tokens: 1 } } }, { type: "message_delta", usage: { output_tokens: 1 } }]);
  }, async (baseUrl) => {
    const thinking: string[] = [];
    const first = await streamModelTurn(
      {
        apiProtocol: "anthropic-messages",
        apiVariant: "anthropic-adaptive",
        baseUrl,
        model: "claude",
        thinkingMode: "enabled",
        thinkingEffort: "max",
      },
      "system",
      [{ role: "user", content: "hi" }],
      [{ description: "Lookup", name: "lookup", parameters: { type: "object" } }],
      policy,
      new AbortController().signal,
      { onThinkingDelta: (delta) => thinking.push(delta) },
    );
    assert.deepEqual(thinking, ["consider"]);
    const blocks = first.assistantMessage.anthropic_content as Array<Record<string, unknown>>;
    assert.deepEqual(blocks[0], { type: "thinking", thinking: "consider", signature: "signed" });
    assert.deepEqual(blocks[1], { type: "redacted_thinking", data: "opaque-redacted" });

    await streamModelTurn(
      {
        apiProtocol: "anthropic-messages",
        apiVariant: "anthropic-legacy",
        baseUrl,
        model: "claude",
        thinkingMode: "enabled",
        thinkingEffort: "high",
      },
      "system",
      [first.assistantMessage, { role: "tool", tool_call_id: "toolu-1", content: "result" }],
      [],
      { ...policy, maxTokens: 16_384 },
      new AbortController().signal,
    );
  });

  assert.deepEqual(requests[0]!.thinking, { type: "adaptive", display: "summarized" });
  assert.deepEqual(requests[0]!.output_config, { effort: "max" });
  const replay = requests[1]!.messages as Array<{ content: Array<Record<string, unknown>> }>;
  assert.deepEqual(replay[0]!.content[0], { type: "thinking", thinking: "consider", signature: "signed" });
  assert.deepEqual(replay[0]!.content[1], { type: "redacted_thinking", data: "opaque-redacted" });
  assert.deepEqual(requests[1]!.thinking, { type: "enabled", budget_tokens: 8_192 });
  assert.equal(requests[1]!.output_config, undefined);
});

test("toAnthropicMessages merges consecutive tool results into one user message", () => {
  const messages = toAnthropicMessages([
    { role: "assistant", content: "", tool_calls: [
      { id: "a", type: "function", function: { name: "x", arguments: "{}" } },
      { id: "b", type: "function", function: { name: "y", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "a", content: "ra" },
    { role: "tool", tool_call_id: "b", content: "rb" },
  ]);
  assert.equal(messages.length, 2);
  assert.equal(messages[1]!.content.length, 2);
  assert(messages[1]!.content.every((block) => block.type === "tool_result"));
});

test("usage normalization tolerates provider spellings", () => {
  assert.deepEqual(normalizeUsage({ input_tokens: 1, output_tokens: 2 }), {
    inputTokens: 1, outputTokens: 2, reasoningTokens: null, totalTokens: 3, cacheReadTokens: null, cacheWriteTokens: null,
  });
  assert.equal(normalizeUsage({ prompt_tokens: 1 }), undefined);
  assert.equal(normalizeUsage(null), undefined);
});

for (const protocol of ["openai-chat-completions", "openai-responses", "anthropic-messages"] as const) {
  test(`${protocol} counts the last cumulative usage once using its own fields`, async () => {
    const usage = { prompt_tokens: 30393, completion_tokens: 84, input_tokens: 8, output_tokens: 5, total_tokens: protocol === "openai-chat-completions" ? 30477 : 13 };
    const frames = protocol === "openai-chat-completions" ? [
      { choices: [], usage: { prompt_tokens: 30393, completion_tokens: 2, input_tokens: 0, output_tokens: 0, total_tokens: 30395 } },
      { choices: [], usage }, { choices: [], usage },
    ] : protocol === "openai-responses" ? [
      { type: "response.completed", response: { usage } },
      { type: "response.completed", response: { usage } },
    ] : [
      { type: "message_start", message: { usage } },
      { type: "message_delta", usage: { output_tokens: 2, completion_tokens: 84 } },
      { type: "message_delta", usage }, { type: "message_delta", usage },
    ];
    await withServer(async (request, response) => {
      await readBody(request);
      sse(response, frames);
    }, async (baseUrl) => {
      const turn = await streamModelTurn({ apiProtocol: protocol, baseUrl, model: "stub" }, "s", [], [], policy, new AbortController().signal);
      assert.equal(turn.usage?.inputTokens, protocol === "openai-chat-completions" ? 30393 : 8);
      assert.equal(turn.usage?.outputTokens, protocol === "openai-chat-completions" ? 84 : 5);
      assert.equal(turn.usage?.totalTokens, protocol === "openai-chat-completions" ? 30477 : 13);
    });
  });
}

test("model client policy env parsing validates values", () => {
  assert.equal(resolveModelClientPolicy({}).requestTimeoutMs, 600_000);
  assert.equal(resolveModelClientPolicy({ SCIENCE_AGENT_LLM_TIMEOUT_SECONDS: "30" }).requestTimeoutMs, 30_000);
  assert.throws(() => resolveModelClientPolicy({ SCIENCE_AGENT_LLM_TIMEOUT_SECONDS: "0" }));
  assert.throws(() => resolveModelClientPolicy({ SCIENCE_AGENT_LLM_MAX_RETRIES: "-1" }));
});

test("model proxy policy selects an HTTP/1.1 dispatching agent for every mode", () => {
  // Every mode now pins an HTTP/1.1-only dispatcher (#2772): leaving
  // "environment" on the process default would keep undici's HTTP/2 ALPN on,
  // and an idle HTTP/2 socket raises an unowned UND_ERR_INFO error. An
  // incomplete url policy still fails loudly.
  for (const policy of [undefined, { mode: "environment" } as ResolvedProxy, { mode: "direct" } as ResolvedProxy,
    { mode: "url", url: "http://pinned.test:3128" } as ResolvedProxy]) {
    const dispatcher = proxyDispatcher(policy);
    assert.notEqual(dispatcher, undefined);
    assert.equal(typeof dispatcher.close, "function");
  }
  assert.throws(() => proxyDispatcher({ mode: "url" } as ResolvedProxy), /requires a proxy URL/);
});

test("a known target applies environment bypass rules even when the endpoint omits its proxy policy", () => {
  // Loopback and profile noProxy targets must resolve to a direct Agent, not
  // an EnvHttpProxyAgent that only inspects NO_PROXY and ignores the target's
  // bypass rules. An unknown target keeps the environment dispatcher.
  const loopback = proxyDispatcher(undefined, "http://127.0.0.1:4310/v1");
  assert.ok(loopback instanceof Agent, `loopback target built ${loopback.constructor.name}`);
  assert.ok(!(loopback instanceof ProxyAgent));
  assert.ok(!(loopback instanceof EnvHttpProxyAgent));
  const bypassed = proxyDispatcher({ mode: "environment", noProxy: "bypass.invalid" } as ResolvedProxy, "http://bypass.invalid/v1");
  assert.ok(bypassed instanceof Agent, `noProxy target built ${bypassed.constructor.name}`);
  assert.ok(!(bypassed instanceof EnvHttpProxyAgent));
  assert.ok(proxyDispatcher(undefined) instanceof EnvHttpProxyAgent);
});


test("OpenAI usage aliases with zero placeholders do not erase reported token counts", () => {
  assert.deepEqual(normalizeUsage({ input_tokens: 0, output_tokens: 0, prompt_tokens: 15, completion_tokens: 64, total_tokens: 79 }),
    { inputTokens: 15, outputTokens: 64, reasoningTokens: null, totalTokens: 79, cacheReadTokens: null, cacheWriteTokens: null,
      aliasConflict: { prompt_tokens: 15, completion_tokens: 64, input_tokens: 0, output_tokens: 0 } });
});



test("HTTP/2 stream resets classify as network for model-stream retry", () => {
  // Release CI #6894 research-33/34: deepseek-flash SSE died with
  // NGHTTP2_INTERNAL_ERROR after httpStatus 200; classifyModelWireError used to
  // leave that as "unknown", so the gateway skipped its network replay path.
  const message = "Stream closed with error code NGHTTP2_INTERNAL_ERROR";
  assert.equal(classifyModelWireError(new Error(message)), "network");
  assert.equal(
    classifyModelWireError(Object.assign(new Error(message), { code: "ERR_HTTP2_STREAM_ERROR" })),
    "network",
  );
  assert.equal(
    classifyModelWireError(Object.assign(new Error("http2 reset"), { code: "NGHTTP2_REFUSED_STREAM" })),
    "network",
  );
  const wrapped = new TypeError("terminated");
  (wrapped as Error & { cause?: unknown }).cause = Object.assign(new Error(message), { code: "ERR_HTTP2_STREAM_ERROR" });
  assert.equal(classifyModelWireError(wrapped), "network");
  // Existing socket classes stay network; unrelated product errors stay unknown.
  assert.equal(classifyModelWireError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), "network");
  assert.equal(classifyModelWireError(new Error("assistant refused the tool")), "unknown");
});

test("a 403 content-policy refusal is recognized without relabelling ordinary 403s", () => {
  const sensitiveImage = 'Model request failed with status 403: {"error":{"message":"Input image may contain sensitive information. Modify the request and try again.","type":"permission_error","code":"403"}}';
  assert.equal(isContentPolicyRejection(sensitiveImage), true);
  assert.equal(isContentPolicyRejection("Model request failed with status 403: content_filter"), true);
  // An ordinary 403 is still an auth/forbidden failure; a moderation phrase
  // without a 403 status is not enough on its own.
  assert.equal(isContentPolicyRejection("Model request failed with status 403: forbidden"), false);
  assert.equal(isContentPolicyRejection("Model request failed with status 401: sensitive information"), false);
  assert.equal(isContentPolicyRejection("content policy violation"), false);
});

test("Retry-After accepts delay-seconds and HTTP dates without interpreting other numeric inputs as dates", () => {
  const now = Date.UTC(2026, 10, 25, 7, 35, 20, 500);
  assert.equal(parseRetryAfter("2", now), 2_000);
  assert.equal(parseRetryAfter("Wed, 25 Nov 2026 07:35:23 GMT", now), 2_500);
  assert.equal(parseRetryAfter("Wed, 25 Nov 2026 07:35:19 GMT", now), 0);
  for (const invalid of [undefined, ["1", "2"], "-1", "1.5", " ", "never"]) {
    assert.equal(parseRetryAfter(invalid, now), undefined);
  }
});

// #3170: every upstream request says what it is for, so a training gateway can
// tell the agent's own reasoning from title generation and compaction, and a
// resend carries the id of the turn it belongs to.
test("a model request carries its purpose and the turn's request id upstream", async () => {
  const seen: { headers: IncomingMessage["headers"]; body: Record<string, unknown> }[] = [];
  await withServer(async (request, response) => {
    seen.push({ headers: request.headers, body: JSON.parse(await readBody(request)) as Record<string, unknown> });
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "deepseek" as const,
      baseUrl, model: "stub", thinkingMode: "disabled" as const };
    await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [], policy, new AbortController().signal);
    await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [],
      { ...policy, requestPurpose: "title", requestId: "turn-1" }, new AbortController().signal);
    // The two purposes a rollout gateway must exclude besides titles: a history
    // compaction and a connectivity check.
    for (const requestPurpose of ["compaction", "probe"] as const) {
      await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [], { ...policy, requestPurpose }, new AbortController().signal);
    }
  });
  assert.equal(seen.length, 4);
  assert.equal(seen[0]!.headers["x-sd-request-purpose"], "main", "an untagged request is the agent's own turn");
  assert.equal(seen[0]!.headers["x-request-id"], undefined);
  assert.equal(seen[0]!.body.metadata, undefined, "a main turn adds nothing an OpenAI-compatible gateway might reject");
  assert.equal(seen[1]!.headers["x-sd-request-purpose"], "title");
  assert.equal(seen[1]!.headers["x-request-id"], "turn-1");
  assert.deepEqual(seen[1]!.body.metadata, { sd_purpose: "title" }, "the body echoes the purpose for gateways that drop headers");
  assert.equal(seen[2]!.headers["x-sd-request-purpose"], "compaction");
  assert.deepEqual(seen[2]!.body.metadata, { sd_purpose: "compaction" });
  assert.equal(seen[3]!.headers["x-sd-request-purpose"], "probe");
  assert.deepEqual(seen[3]!.body.metadata, { sd_purpose: "probe" });
});

test("a resend after a dropped connection reuses the turn's request id", async () => {
  const seen: { headers: IncomingMessage["headers"]; body: string }[] = [];
  await withServer(async (request, response) => {
    seen.push({ headers: request.headers, body: await readBody(request) });
    if (seen.length === 1) {
      // The training gateway recorded an answer; the client never saw it.
      request.socket.destroy();
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "deepseek" as const,
      baseUrl, model: "stub", thinkingMode: "disabled" as const };
    await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [],
      { ...policy, requestPurpose: "main", requestId: "turn-stable" }, new AbortController().signal);
  });
  assert.equal(seen.length, 2, "the policy allows one resend");
  assert.deepEqual(seen.map(item => item.headers["x-request-id"]), ["turn-stable", "turn-stable"],
    "a retry is the same turn, so the gateway can dedupe the second answer");
  assert.equal(seen[0]!.body, seen[1]!.body, "and the same bytes");
});

test("a strict gateway that rejects the purpose metadata still gets the answer", async () => {
  const seen: { headers: IncomingMessage["headers"]; body: Record<string, unknown> }[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    seen.push({ headers: request.headers, body });
    if (body.metadata) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unknown parameter: metadata" } }));
      return;
    }
    sse(response, [{ choices: [{ delta: { content: "ok" } }] }]);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "deepseek" as const,
      baseUrl, model: "stub", thinkingMode: "disabled" as const };
    const turn = await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [],
      { ...policy, requestPurpose: "title", requestId: "turn-2" }, new AbortController().signal);
    assert.equal(turn.assistantMessage.content, "ok");
  });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0]!.body.metadata, { sd_purpose: "title" });
  assert.equal(seen[1]!.body.metadata, undefined, "the rejected body field is stripped from the resend");
  assert.equal(seen[1]!.headers["x-sd-request-purpose"], "title", "while the header still names the purpose");
  assert.equal(seen[1]!.headers["x-request-id"], "turn-2", "and the resend is still the same turn");
});

test("withRunModelRetries keeps the deployment default unless a run pins a budget", () => {
  const deployment = { maxRetries: 2, maxTokens: 1_024, requestTimeoutMs: 5_000 };
  assert.equal(withRunModelRetries(deployment, undefined), deployment);
  assert.deepEqual(withRunModelRetries(deployment, 0), { ...deployment, maxRetries: 0 });
  assert.deepEqual(withRunModelRetries(deployment, 5), { ...deployment, maxRetries: 5 });
});
