// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  ModelRequestError, modelWireDiagnosticsOf, streamModelTurn,
  type ModelClientPolicy, type ModelEndpoint, type ModelStreamCallbacks,
} from "./client.js";
import { ProviderModelClient } from "./runtime-client.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "arch:amd64", "arch:arm64", "model:mock"],
});
const policy: ModelClientPolicy = { maxRetries: 0, maxTokens: 100, requestTimeoutMs: 2_000 };
const user = { role: "user" as const, content: "Owned protocol fixture." };
const measurement = "Calibration α complete.";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rJ0AAAAASUVORK5CYII=";
type History = Parameters<typeof streamModelTurn>[2];
type Reply = (res: ServerResponse) => void | Promise<void>;

function packet(value: unknown, separator = "\n") {
  return "data: " + JSON.stringify(value) + separator + separator;
}

function stream(...events: unknown[]): Reply {
  return res => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map(event => packet(event)).join(""));
  };
}

function chat(content: string, reason = "stop") {
  return { choices: [{ delta: { content }, finish_reason: reason }] };
}

function output(delta: string) {
  return { type: "response.output_text.delta", delta };
}

const responseComplete = { type: "response.completed", response: { usage: { input_tokens: 3, output_tokens: 2 } } };
const messagesComplete = { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } };

async function provider(context: TestContext, ...replies: Reply[]) {
  const calls: Array<{ method: string | undefined; path: string | undefined; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = [];
  const server = createServer((req, res) => {
    const consume = async () => {
      const bytes: Uint8Array[] = [];
      for await (const chunk of req) bytes.push(chunk);
      const reply = replies[calls.length];
      calls.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(bytes).toString("utf8")) });
      if (!reply) throw new Error("Unexpected extra provider invocation");
      await reply(res);
    };
    void consume().catch(error => {
      if (res.headersSent) res.destroy(error);
      else res.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const endpoint = (apiProtocol: ModelEndpoint["apiProtocol"] = "openai-chat-completions"): ModelEndpoint => ({
    baseUrl: origin + "/v1", proxy: { mode: "direct" }, model: "owned-wire-model", apiToken: "owned-wire-secret", apiProtocol,
  });
  return { calls, origin, endpoint };
}

function invoke(
  endpoint: ModelEndpoint,
  history: History = [user],
  options: ModelClientPolicy = policy,
  callbacks: ModelStreamCallbacks = {},
  signal = AbortSignal.timeout(6_000),
) {
  return streamModelTurn(endpoint, "Owned system prompt.", history, [], options, signal, callbacks);
}

test("CRLF records and a split UTF-8 character preserve one Responses delta through the actual socket", async context => {
  const sse = Buffer.from(packet(output(measurement), "\r\n") + packet(responseComplete, "\r\n"));
  const split = sse.indexOf(Buffer.from("α")) + 1;
  const upstream = await provider(context, async res => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse.subarray(0, split));
    await delay(20);
    res.end(sse.subarray(split));
  });
  const text: string[] = [];
  const turn = await invoke(upstream.endpoint("openai-responses"), [user], policy, { onTextDelta: delta => text.push(delta) });
  assert.equal(turn.assistantMessage.content, measurement);
  assert.deepEqual(text, [measurement]);
  assert.equal(turn.wireDiagnostics?.sseRecords, 2);
  assert.equal(turn.wireDiagnostics?.sseParseErrors, 0);
  assert.equal(upstream.calls[0]?.path, "/v1/responses");
});

test("Responses snapshot-only text reaches both the completed turn and observer exactly once", async context => {
  const snapshot = { type: "message", role: "assistant", content: [{ type: "output_text", text: measurement }] };
  const upstream = await provider(context, stream({ type: "response.output_item.done", output_index: 0, item: snapshot }, responseComplete));
  const deltas: string[] = [];
  const turn = await invoke(upstream.endpoint("openai-responses"), [user], policy, { onTextDelta: value => deltas.push(value) });
  assert.equal(turn.assistantMessage.content, measurement);
  assert.deepEqual(deltas, [measurement]);
  assert.deepEqual(turn.assistantMessage.response_items, [snapshot]);
});

test("Responses replays observed text when the previous provider stream supplied only reasoning item snapshots", async context => {
  const reasoning = { type: "reasoning", id: "rs-owned", encrypted_content: "owned-ciphertext" };
  const upstream = await provider(context, stream(output(measurement),
    { type: "response.output_item.done", output_index: 0, item: reasoning }, responseComplete),
  stream(output("Follow-up answer."), responseComplete));
  const endpoint = upstream.endpoint("openai-responses");
  const first = await invoke(endpoint);
  const second = await invoke(endpoint, [user, first.assistantMessage, { role: "user", content: "Check again." }]);
  assert.equal(second.assistantMessage.content, "Follow-up answer.");
  assert.deepEqual(upstream.calls[1]?.body.input, [
    { type: "message", role: "user", content: [{ type: "input_text", text: user.content }] },
    reasoning,
    { type: "message", role: "assistant", content: [{ type: "output_text", text: measurement }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Check again." }] },
  ]);
});

test("Responses uses each tool call ID for results even when output items finish out of order", async context => {
  const firstCall = { type: "function_call", id: "provider-item-1", call_id: "lookup-1", name: "lookup", arguments: '{"row":1}' };
  const secondCall = { type: "function_call", id: "provider-item-2", call_id: "lookup-2", name: "lookup", arguments: '{"row":2}' };
  const upstream = await provider(context, stream(
    { type: "response.output_item.done", output_index: 2, item: secondCall },
    { type: "response.output_item.done", output_index: 1, item: firstCall },
    responseComplete,
  ), stream(output("Both results received."), responseComplete));
  const endpoint = upstream.endpoint("openai-responses");
  const first = await invoke(endpoint);
  assert.deepEqual(first.toolCalls.map(({ id, args }) => ({ id, args })), [
    { id: "lookup-1", args: { row: 1 } }, { id: "lookup-2", args: { row: 2 } },
  ]);
  const next = await invoke(endpoint, [user, first.assistantMessage,
    { role: "tool", tool_call_id: "lookup-2", content: "second-result" },
    { role: "tool", tool_call_id: "lookup-1", content: "first-result" },
  ]);
  assert.equal(next.assistantMessage.content, "Both results received.");
  assert.deepEqual((upstream.calls[1]?.body.input as unknown[]).slice(1), [
    firstCall, secondCall,
    { type: "function_call_output", call_id: "lookup-2", output: "second-result" },
    { type: "function_call_output", call_id: "lookup-1", output: "first-result" },
  ]);
});

test("Responses incomplete status preserves partial text and output usage for runtime truncation", async context => {
  const upstream = await provider(context, stream(output("Partial measurement"),
    { type: "response.incomplete", response: { usage: { input_tokens: 4, output_tokens: 7 } } }));
  const client = new ProviderModelClient(upstream.endpoint("openai-responses"), policy);
  const turn = await client.invoke({ history: [user], tools: [], systemPrompt: "" }, AbortSignal.timeout(5_000), {
    onTextDelta: () => {}, onThinkingDelta: () => {}, onProgress: () => {},
  });
  assert.equal(turn.assistantMessage.content, "Partial measurement");
  assert.equal(turn.truncated, true);
  assert.equal(turn.usage?.outputTokens, 7);
  assert.equal(upstream.calls.length, 1);
});

test("Messages accepts a complete tool input object in its initial block and replays it with its result", async context => {
  const tool = { type: "tool_use", id: "tool-owned", name: "lookup", input: { row: 11 } };
  const upstream = await provider(context, stream(
    { type: "content_block_start", index: 0, content_block: tool },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
  ), stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: measurement } }, messagesComplete));
  const endpoint = upstream.endpoint("anthropic-messages");
  const first = await invoke(endpoint);
  assert.deepEqual(first.toolCalls, [{ id: "tool-owned", name: "lookup", args: { row: 11 } }]);
  const result = await invoke(endpoint, [user, first.assistantMessage, { role: "tool", tool_call_id: "tool-owned", content: "value-11" }]);
  assert.equal(result.assistantMessage.content, measurement);
  assert.deepEqual((upstream.calls[1]?.body.messages as unknown[]).slice(1), [
    { role: "assistant", content: [tool] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-owned", content: "value-11" }] },
  ]);
});

test("Messages sends image bytes as a typed base64 block with its provider-specific headers", async context => {
  const upstream = await provider(context, stream({ type: "content_block_start", index: 0,
    content_block: { type: "text", text: "Included image." } }, messagesComplete));
  const turn = await invoke(upstream.endpoint("anthropic-messages"), [{ role: "user", content: [
    { type: "text", text: "Read the owned figure." },
    { type: "image_url", image_url: { url: "data:image/png;base64," + png } },
  ] }]);
  assert.equal(turn.assistantMessage.content, "Included image.");
  const call = upstream.calls[0]!;
  assert.equal(call.path, "/v1/messages");
  assert.equal(call.headers["x-api-key"], "owned-wire-secret");
  assert.equal(call.headers["anthropic-version"], "2023-06-01");
  assert.equal(call.headers.authorization, undefined);
  assert.deepEqual(call.body.messages, [{ role: "user", content: [
    { type: "text", text: "Read the owned figure." },
    { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
  ] }]);
});

test("Messages rejects an unsupported remote image before dispatch and accepts corrected text afterward", async context => {
  const upstream = await provider(context, stream({ type: "content_block_start", index: 0,
    content_block: { type: "text", text: measurement } }, messagesComplete));
  const endpoint = upstream.endpoint("anthropic-messages");
  await assert.rejects(invoke(endpoint, [{ role: "user", content: [
    { type: "image_url", image_url: { url: "https://images.example.test/owned.png" } },
  ] }]), /Messages image input requires a base64/);
  assert.equal(upstream.calls.length, 0);
  assert.equal((await invoke(endpoint)).assistantMessage.content, measurement);
  assert.equal(upstream.calls.length, 1);
});

test("Responses forwards image detail and opts out of provider persistence in the HTTP request", async context => {
  const upstream = await provider(context, stream(output("Image reference received."), responseComplete));
  const image_url = { url: "data:image/png;base64," + png, detail: "high" as const };
  const turn = await invoke(upstream.endpoint("openai-responses"), [{ role: "user", content: [
    { type: "image_url", image_url }, { type: "text", text: "Summarize the axes." },
  ] }]);
  assert.equal(turn.assistantMessage.content, "Image reference received.");
  const request = upstream.calls[0]!.body;
  assert.equal(request.store, false);
  assert.deepEqual(request.include, ["reasoning.encrypted_content"]);
  assert.deepEqual(request.input, [{ type: "message", role: "user", content: [
    { type: "input_image", image_url: image_url.url, detail: "high" }, { type: "input_text", text: "Summarize the axes." },
  ] }]);
});

test("an oversized provider response stops before delivering text and a later request may still succeed", async context => {
  const upstream = await provider(context, stream(chat("α".repeat(600))), stream(chat(measurement)));
  const endpoint = upstream.endpoint();
  const deltas: string[] = [];
  await assert.rejects(invoke(endpoint, [user], { ...policy, maxResponseBytes: 1000 }, {
    onTextDelta: value => deltas.push(value),
  }), /Model response exceeds the byte limit/);
  assert.deepEqual(deltas, []);
  assert.equal((await invoke(endpoint)).assistantMessage.content, measurement);
  assert.equal(upstream.calls.length, 2);
});

test("aborting after the first visible delta closes the real stream without retrying the turn", async context => {
  const disconnected = Promise.withResolvers<void>();
  const control = new AbortController();
  const upstream = await provider(context, res => {
    res.on("close", disconnected.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(packet({ choices: [{ delta: { content: "Visible prefix" } }] }));
  });
  const deltas: string[] = [];
  await assert.rejects(invoke(upstream.endpoint(), [user], { ...policy, maxRetries: 2 }, {
    onTextDelta: value => { deltas.push(value); control.abort(); },
  }, control.signal), /abort/i);
  await Promise.race([disconnected.promise, delay(2000, undefined, { ref: false }).then(() => assert.fail("upstream socket did not close"))]);
  assert.deepEqual(deltas, ["Visible prefix"]);
  assert.equal(upstream.calls.length, 1);
});

test("a provider retry delay beyond the timer range returns the original rate limit without looping", async context => {
  const upstream = await provider(context, res => {
    res.writeHead(429, { "retry-after": "3000000", "x-request-id": "owned-throttled" }).end("quota");
  });
  await assert.rejects(invoke(upstream.endpoint(), [user], { ...policy, maxRetries: 2 }), error => {
    assert.ok(error instanceof ModelRequestError);
    assert.equal(error.statusCode, 429);
    assert.equal(error.retryAfterMs, 3_000_000_000);
    assert.equal(modelWireDiagnosticsOf(error)?.attempts, 1);
    return true;
  });
  assert.equal(upstream.calls.length, 1);
});

test("Responses terminal failure scrubs echoed credentials and does not replay a failed stream", async context => {
  const upstream = await provider(context, stream({
    type: "response.failed", response: { error: { message: "Refused synthetic token owned-wire-secret" } },
  }), stream(output(measurement), responseComplete));
  const endpoint = upstream.endpoint("openai-responses");
  await assert.rejects(invoke(endpoint, [user], { ...policy, maxRetries: 2 }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Responses API failed.*\[redacted\]/);
    assert.doesNotMatch(error.message, /owned-wire-secret/);
    return true;
  });
  assert.equal(upstream.calls.length, 1);
  assert.equal((await invoke(endpoint)).assistantMessage.content, measurement);
});

test("real empty-turn replay publishes only the first reasoning and the recovered visible answer", async context => {
  const reasoning = (content: string, finish_reason?: string) => ({ choices: [{ delta: { reasoning_content: content }, finish_reason }] });
  const upstream = await provider(context, stream(reasoning("First owned thought", "stop")),
    stream(reasoning("Replay thought"), chat(measurement)));
  const visible: string[] = [], thoughts: string[] = [];
  // #3170: the empty-turn replay is a resend of the turn and draws from the same
  // allowance as the transport retries, so a deployment budget of 0 would not
  // replay at all; one resend is what this scenario needs.
  const client = new ProviderModelClient(upstream.endpoint(), { ...policy, maxRetries: 1 });
  const result = await client.invoke({ history: [user], tools: [], systemPrompt: "Owned system prompt." }, AbortSignal.timeout(5000), {
    onTextDelta: value => visible.push(value), onThinkingDelta: value => thoughts.push(value), onProgress: () => {},
  });
  assert.equal(result.assistantMessage.content, measurement);
  assert.deepEqual(visible, [measurement]);
  assert.deepEqual(thoughts, ["First owned thought"]);
  assert.equal(upstream.calls.length, 2);
  assert.deepEqual(upstream.calls[0]?.body, upstream.calls[1]?.body);
});
