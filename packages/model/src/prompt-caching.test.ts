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
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import type { RuntimeMessage } from "@sciencediscovery/runtime-core";

import {
  carriedRequestFields,
  createModelRequest,
  rejectedRequestFields,
  streamModelTurn,
  type ModelClientPolicy,
  type WireToolSpec,
} from "./client.js";

const basePolicy: ModelClientPolicy = { maxRetries: 0, maxTokens: 1_024, requestTimeoutMs: 5_000 };
const tools: WireToolSpec[] = [
  { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
  { name: "run_shell", description: "Run shell command", parameters: { type: "object", properties: { cmd: { type: "string" } } } },
];

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function withServer(
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((request, response) => { void handler(request, response); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP server address");
  try {
    await run(`http://127.0.0.1:${address.port}/v1`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("createModelRequest omits caching fields when promptCache is not configured", () => {
  const history: RuntimeMessage[] = [{ role: "user", content: "hi" }];
  const chat = JSON.parse(createModelRequest(
    { apiProtocol: "openai-chat-completions", baseUrl: "http://fixture.test/v1", model: "gpt-test" },
    "system", history, tools, basePolicy, true,
  ).body) as Record<string, unknown>;
  assert.equal("prompt_cache_key" in chat, false);

  const responses = JSON.parse(createModelRequest(
    { apiProtocol: "openai-responses", baseUrl: "http://fixture.test/v1", model: "gpt-test" },
    "system", history, tools, basePolicy, true,
  ).body) as Record<string, unknown>;
  assert.equal("prompt_cache_key" in responses, false);

  const anthropic = JSON.parse(createModelRequest(
    { apiProtocol: "anthropic-messages", baseUrl: "http://fixture.test/v1", model: "claude-test" },
    "system", history, tools, basePolicy, true,
  ).body) as { system: unknown; tools: Array<Record<string, unknown>>; messages: Array<{ content: Array<Record<string, unknown>> }> };
  assert.equal(anthropic.system, "system");
  assert.equal(anthropic.tools.some((tool) => "cache_control" in tool), false);
  assert.equal(anthropic.messages.flatMap((m) => m.content).some((block) => "cache_control" in block), false);
});

test("OpenAI dialects emit deterministic prompt_cache_key and join systemVolatileSuffix", () => {
  const policy: ModelClientPolicy = {
    ...basePolicy,
    promptCache: { promptCacheKey: "session-cache-1", systemVolatileSuffix: "pending reads: []" },
  };
  const chat = JSON.parse(createModelRequest(
    { apiProtocol: "openai-chat-completions", baseUrl: "http://fixture.test/v1", model: "gpt-test" },
    "stable system", [{ role: "user", content: "hi" }], tools, policy, true,
  ).body) as { prompt_cache_key?: string; messages: Array<{ role: string; content: string }> };
  assert.equal(chat.prompt_cache_key, "session-cache-1");
  assert.equal(chat.messages[0]?.content, "stable system\n\npending reads: []");

  const longKey = "x".repeat(120);
  const responsesA = JSON.parse(createModelRequest(
    { apiProtocol: "openai-responses", baseUrl: "http://fixture.test/v1", model: "gpt-test" },
    "stable system", [{ role: "user", content: "hi" }], tools,
    { ...basePolicy, promptCache: { promptCacheKey: `${longKey}-a`, systemVolatileSuffix: "pending" } }, true,
  ).body) as { prompt_cache_key?: string; instructions?: string };
  const responsesB = JSON.parse(createModelRequest(
    { apiProtocol: "openai-responses", baseUrl: "http://fixture.test/v1", model: "gpt-test" },
    "stable system", [{ role: "user", content: "hi" }], tools,
    { ...basePolicy, promptCache: { promptCacheKey: `${longKey}-b` } }, true,
  ).body) as { prompt_cache_key?: string };
  assert.ok(responsesA.prompt_cache_key && responsesA.prompt_cache_key.length <= 64);
  assert.ok(responsesB.prompt_cache_key && responsesB.prompt_cache_key.length <= 64);
  assert.notEqual(responsesA.prompt_cache_key, responsesB.prompt_cache_key);
  assert.equal(responsesA.instructions, "stable system\n\npending");
  assert.equal(carriedRequestFields(JSON.stringify(responsesA)).has("prompt_cache_key"), true);

  const blank = JSON.parse(createModelRequest(
    { apiProtocol: "openai-chat-completions", baseUrl: "http://fixture.test/v1", model: "gpt-test" },
    "stable system", [{ role: "user", content: "hi" }], [],
    { ...basePolicy, promptCache: { promptCacheKey: "   " } }, true,
  ).body) as Record<string, unknown>;
  assert.equal("prompt_cache_key" in blank, false);
});

test("Anthropic places ephemeral cache_control on static system, last tool, and latest cacheable block without mutating history", () => {
  const history: RuntimeMessage[] = [
    { role: "user", content: "First question" },
    {
      role: "assistant",
      content: "answer",
      anthropic_content: [
        { type: "text", text: "answer" },
        { type: "thinking", thinking: "secret thought", signature: "sig" },
      ],
    },
  ];
  const snapshot = structuredClone(history);
  const policy: ModelClientPolicy = {
    ...basePolicy,
    promptCache: { anthropicBreakpoints: true, systemVolatileSuffix: "pending reads" },
  };
  const body = JSON.parse(createModelRequest(
    { apiProtocol: "anthropic-messages", baseUrl: "http://fixture.test/v1", model: "claude-test" },
    "frozen prefix", history, tools, policy, true,
  ).body) as {
    system: Array<Record<string, unknown>>;
    tools: Array<Record<string, unknown>>;
    messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
  };

  assert.deepEqual(history, snapshot, "caller history must not be mutated");
  assert.deepEqual(body.system, [
    { type: "text", text: "frozen prefix", cache_control: { type: "ephemeral" } },
    { type: "text", text: "pending reads" },
  ]);
  assert.equal("cache_control" in body.tools[0]!, false);
  assert.deepEqual(body.tools[1]!.cache_control, { type: "ephemeral" });
  const assistantBlocks = body.messages[1]!.content;
  assert.deepEqual(assistantBlocks[0]!.cache_control, { type: "ephemeral" }, "skips trailing thinking block");
  assert.equal("cache_control" in assistantBlocks[1]!, false, "never puts cache_control on thinking blocks");
  const totalBreakpoints = [
    ...body.system,
    ...body.tools,
    ...body.messages.flatMap((m) => m.content),
  ].filter((item) => "cache_control" in item).length;
  assert.equal(totalBreakpoints, 3);
});

test("streamOpenAiTurn strips rejected prompt_cache_key once and remembers it for the endpoint", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if ("prompt_cache_key" in body) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({
        error: { message: "Unknown parameter: 'prompt_cache_key'.", param: "prompt_cache_key", type: "invalid_request_error" },
      }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-chat-completions" as const, apiVariant: "openai" as const, baseUrl, model: "cache-strip-chat" };
    const policy: ModelClientPolicy = { ...basePolicy, promptCache: { promptCacheKey: "k-1" } };
    assert.equal(rejectedRequestFields("Unknown parameter: 'prompt_cache_key'").has("prompt_cache_key"), true);
    const first = await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [], policy, new AbortController().signal);
    assert.equal(first.assistantMessage.content, "ok");
    const second = await streamModelTurn(endpoint, "s", [{ role: "user", content: "again" }], [], policy, new AbortController().signal);
    assert.equal(second.assistantMessage.content, "ok");
  });
  assert.equal(requests.length, 3);
  assert.equal(requests[0]!.prompt_cache_key, "k-1");
  assert.equal("prompt_cache_key" in requests[1]!, false);
  assert.equal("prompt_cache_key" in requests[2]!, false);
});

test("streamResponsesTurn strips rejected prompt_cache_key once and remembers it for the endpoint", async () => {
  const requests: Record<string, unknown>[] = [];
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    if ("prompt_cache_key" in body) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unsupported parameter: prompt_cache_key", param: "prompt_cache_key" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n`);
    response.end(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}\n\n`);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "openai-responses" as const, baseUrl, model: "cache-strip-responses" };
    const policy: ModelClientPolicy = { ...basePolicy, promptCache: { promptCacheKey: "k-resp" } };
    const first = await streamModelTurn(endpoint, "s", [{ role: "user", content: "hi" }], [], policy, new AbortController().signal);
    assert.equal(first.assistantMessage.content, "ok");
    const second = await streamModelTurn(endpoint, "s", [{ role: "user", content: "again" }], [], policy, new AbortController().signal);
    assert.equal(second.assistantMessage.content, "ok");
  });
  assert.equal(requests.length, 3);
  assert.equal(requests[0]!.prompt_cache_key, "k-resp");
  assert.equal("prompt_cache_key" in requests[1]!, false);
  assert.equal("prompt_cache_key" in requests[2]!, false);
});

test("streamAnthropicTurn strips rejected cache_control once, remembers success, and does not remember failed fallback", async () => {
  const requests: Array<Record<string, unknown>> = [];
  let failFallback = true;
  await withServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    requests.push(body);
    const hasCache = JSON.stringify(body).includes('"cache_control"');
    if (hasCache) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Extra inputs are not permitted: cache_control" } }));
      return;
    }
    if (failFallback) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "upstream boom" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`);
    response.write(`data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
    response.write(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`);
    response.write(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`);
    response.end(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
  }, async (baseUrl) => {
    const endpoint = { apiProtocol: "anthropic-messages" as const, baseUrl, model: "cache-strip-anthropic" };
    const policy: ModelClientPolicy = {
      ...basePolicy,
      promptCache: { anthropicBreakpoints: true, systemVolatileSuffix: "tail" },
    };
    await assert.rejects(
      streamModelTurn(endpoint, "frozen", [{ role: "user", content: "hi" }], tools, policy, new AbortController().signal),
      /500/,
    );
    failFallback = false;
    const recovered = await streamModelTurn(endpoint, "frozen", [{ role: "user", content: "hi" }], tools, policy, new AbortController().signal);
    assert.equal(recovered.assistantMessage.content, "ok");
    const remembered = await streamModelTurn(endpoint, "frozen", [{ role: "user", content: "again" }], tools, policy, new AbortController().signal);
    assert.equal(remembered.assistantMessage.content, "ok");
  });
  assert.equal(requests.length, 5);
  assert.equal(JSON.stringify(requests[0]).includes('"cache_control"'), true);
  assert.equal(JSON.stringify(requests[1]).includes('"cache_control"'), false);
  assert.equal(requests[1]!.system, "frozen\n\ntail");
  assert.equal(JSON.stringify(requests[2]).includes('"cache_control"'), true, "failed fallback must not remember rejection");
  assert.equal(JSON.stringify(requests[3]).includes('"cache_control"'), false);
  assert.equal(JSON.stringify(requests[4]).includes('"cache_control"'), false, "successful fallback is remembered");
});
