// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import type { SessionDetail, SessionRun, SessionRunEvent, SessionUsageSummary } from "../../packages/schema/src/index.js";
import { createTest } from "../support/tagged/compat.mjs";
import { apiFixture, ownedHttp } from "../../services/api/src/http.fixture.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { agentApiFixture } from "../helpers/agent-api-fixture.js";

import { currentTest } from "../support/tagged/context.mjs";
import { verifySwarmRuntime } from "../support/tagged/swarm.mjs";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "status:external"],
});

type Protocol = "openai-responses" | "anthropic-messages";
type Reply = (response: ServerResponse) => void;
type WireObject = Record<string, unknown>;

function events(...records: WireObject[]): Reply {
  return response => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(records.map(record => `data: ${JSON.stringify(record)}\n\n`).join(""));
  };
}

const responseUsage = { type: "response.completed", response: { usage: { input_tokens: 31, output_tokens: 12, total_tokens: 43 } } };
const responseText = (delta: string) => events({ type: "response.output_text.delta", delta }, responseUsage);
const messageStart = { type: "message_start", message: { id: "owned-message", role: "assistant", usage: { input_tokens: 23 } } };
const messageEnd = { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } };
const messageText = (text: string) => events(messageStart, { type: "content_block_start", index: 0, content_block: { type: "text", text } },
  { type: "content_block_stop", index: 0 }, messageEnd, { type: "message_stop" });

async function read<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext, protocol: Protocol, ...initial: Reply[]) {
  const calls: Array<{ path: string; headers: IncomingHttpHeaders; body: WireObject }> = [];
  const pending = initial.slice();
  const model = await ownedHttp((request, response) => {
    const consume = async () => {
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      const body = JSON.parse(raw) as WireObject;
      if (body.stream !== true || request.headers["x-sciencediscovery-model-purpose"] === "housekeeping") {
        if (protocol === "openai-responses") return responseText("Owned auxiliary response.")(response);
        return messageText("Owned auxiliary response.")(response);
      }
      calls.push({ path: request.url ?? "", headers: request.headers, body });
      const reply = pending.shift();
      if (!reply) throw new Error("Unexpected owned provider dispatch");
      reply(response);
    };
    void consume().catch(error => response.destroy(error));
  });
  t.after(model.close);
  const selectedAgent = currentTest()?.entry.backend;
  if (!selectedAgent) await verifySwarmRuntime();
  const api = selectedAgent ? await agentApiFixture(t, { model: "owned-protocol-model", token: "owned-protocol-key" }) : await apiFixture(t);
  const provider = await read<{ id: string }>(await api.json("/api/models", {
    name: `Owned ${protocol} endpoint`, model: "owned-protocol-model", apiToken: "owned-protocol-key",
    baseUrl: `${model.url}/v1`, apiVariant: protocol === "anthropic-messages" ? "anthropic-legacy" : "responses", apiProtocol: protocol,
    proxyPolicy: "none",
  }, "POST"), 201);
  const project = await read<{ id: string; firstSession: { id: string } }>(await api.json("/api/projects", { name: "Provider wire experiment" }, "POST"), 201);
  const session = project.firstSession.id;
  const root = `/api/sessions/${session}`;
  await read(await api.json(root, { title: "Owned provider protocol", modelId: provider.id, enabledConnectorIds: [], enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH"));

  const run = async (content: string, target = session) => {
    const url = `/api/sessions/${target}/runs`;
    const queued = await read<SessionRun>(await api.json(url, { content }, "POST"), 201);
    return waitFor(async () => read<SessionRun>(await api.request(`${url}/${queued.id}`)),
      result => ["completed", "failed", "cancelled", "interrupted"].includes(result.status), 30_000);
  };
  const detail = async () => read<SessionDetail>(await api.request(root));
  const log = async (runId: string) => read<SessionRunEvent[]>(await api.request(`${root}/runs/${runId}/events`));
  const usage = async () => read<SessionUsageSummary>(await api.request(`${root}/usage`));
  const upload = async (name: string, text: string) => {
    const body = new FormData(); body.append("files", new Blob([text], { type: "text/plain" }), name);
    return read(await api.request(`${root}/workspace/upload`, { method: "POST", body }), 201);
  };
  return { api, calls, detail, log, pending, project, provider, run, session, upload, usage };
}

test("a Responses provider receives the SDK turn on its own endpoint and the result survives Control restart", { tags: ["agent:required"] }, async t => {
  const answer = "Calibrated output β = 11.";
  const f = await setup(t, "openai-responses", responseText(answer));
  const run = await f.run("State the calibrated output for this owned experiment.");
  assert.equal(run.status, "completed", run.error ?? "Responses run did not complete");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.path, "/v1/responses");
  assert.equal(f.calls[0]!.headers.authorization, "Bearer owned-protocol-key");
  assert.equal(f.calls[0]!.body.store, false);
  assert.match(JSON.stringify(f.calls[0]!.body.input), /calibrated output for this owned experiment/u);
  assert.equal((await f.detail()).messages.at(-1)?.content, answer);
  await f.api.stop(); await f.api.start();
  const terminal = (await f.log(run.id)).find(row => row.event.type === "run.completed");
  assert.ok(terminal?.event.type === "run.completed");
  assert.equal(terminal.event.message.content, answer);
});

test("a Responses provider snapshot without deltas becomes exactly one visible saved answer", { tags: ["agent:required"] }, async t => {
  const text = "Single snapshot for the prepared measurement.";
  const f = await setup(t, "openai-responses", events({ type: "response.output_item.done", output_index: 0,
    item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }, responseUsage));
  const run = await f.run("Read the owned final snapshot.");
  assert.equal(run.status, "completed");
  const records = await f.log(run.id);
  assert.equal(records.flatMap(row => row.event.type === "assistant.delta" ? [row.event.delta] : []).join(""), text);
  assert.equal((await f.detail()).messages.at(-1)?.content, text);
});

test("Responses keeps the provider call identifier on a round trip through a real workspace read", { tags: ["agent:required"] }, async t => {
  const marker = "Owned Responses workspace value 3.14";
  const call = { type: "function_call", id: "owned-provider-item", call_id: "owned-response-tool", name: "read_file", arguments: '{"path":"actual.txt"}' };
  const f = await setup(t, "openai-responses", events({ type: "response.output_item.done", output_index: 0, item: call }, responseUsage), responseText("Read confirmed."));
  await f.upload("actual.txt", marker);
  const run = await f.run("Read the owned exact workspace measurement.");
  assert.equal(run.status, "completed");
  const input = f.calls[1]!.body.input as Array<{ type: string; call_id?: string; output?: string }>;
  assert.ok(input.some(item => item.type === "function_call" && item.call_id === call.call_id), JSON.stringify(input));
  const result = input.find(item => item.type === "function_call_output" && item.call_id === call.call_id);
  assert.ok(result?.output);
  assert.match(await modelToolText(result.output), /Owned Responses workspace value 3\.14/u);
  assert.equal((await f.detail()).messages.at(-1)?.content, "Read confirmed.");
});

test("Responses encrypted reasoning stays bound to the same workspace-tool round trip", { tags: ["agent:required"] }, async t => {
  const reasoning = { type: "reasoning", id: "owned-reasoning-item", encrypted_content: "owned-opaque-reasoning" };
  const call = { type: "function_call", id: "provider-second-item", call_id: "owned-reasoned-tool", name: "list_files", arguments: '{}' };
  const f = await setup(t, "openai-responses", events({ type: "response.output_item.done", output_index: 0, item: reasoning },
    { type: "response.output_item.done", output_index: 1, item: call }, responseUsage), responseText("Reasoned listing complete."));
  await f.upload("only-in-this-workspace.txt", "Owned bytes.");
  const run = await f.run("Check the offered files while retaining the provider's reasoning item.");
  assert.equal(run.status, "completed");
  const input = f.calls[1]!.body.input as WireObject[];
  assert.deepEqual(input.find(item => item.type === "reasoning"), reasoning);
  assert.ok(input.some(item => item.type === "function_call_output" && String(item.output).includes("only-in-this-workspace.txt")));
  assert.doesNotMatch((await f.detail()).messages.at(-1)?.content ?? "", /owned-opaque-reasoning/u);
});

test("the Messages provider receives its protocol header and separate system instructions for a complete assay turn", { tags: ["agent:required"] }, async t => {
  const answer = "Observed the fixed value 42.0.";
  const f = await setup(t, "anthropic-messages", messageText(answer));
  const run = await f.run("Report the assay result from this isolated provider.");
  assert.equal(run.status, "completed");
  const request = f.calls[0]!;
  assert.equal(request.path, "/v1/messages");
  assert.equal(request.headers["x-api-key"], "owned-protocol-key");
  assert.equal(request.headers["anthropic-version"], "2023-06-01");
  assert.equal(request.headers.authorization, undefined);
  assert.ok(request.body.system);
  const messages = request.body.messages as Array<{ role: string }>;
  assert.ok(messages.some(message => message.role === "user"));
  assert.ok(messages.every(message => message.role !== "system"));
  assert.equal((await f.detail()).messages.at(-1)?.content, answer);
});

test("Messages tool_use receives a matching tool_result containing exact bytes from the workspace", { tags: ["agent:required"] }, async t => {
  const tool = { type: "tool_use", id: "owned-messages-tool", name: "read_file", input: { path: "values.txt" } };
  const f = await setup(t, "anthropic-messages", events(messageStart, { type: "content_block_start", index: 0, content_block: tool },
    { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }), messageText("Exact value retrieved."));
  await f.upload("values.txt", "Concentration β fixed at 5.5 mg");
  const run = await f.run("Read the concentration value through the tool wire.");
  assert.equal(run.status, "completed");
  const messages = f.calls[1]!.body.messages as Array<{ content: WireObject[] }>;
  const blocks = messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
  assert.deepEqual(blocks.find(block => block.type === "tool_use"), tool);
  const result = blocks.find(block => block.type === "tool_result" && block.tool_use_id === tool.id);
  assert.ok(result && typeof result.content === "string");
  assert.match(await modelToolText(result.content), /Concentration β fixed at 5\.5 mg/u);
});

test("Messages signed thinking is replayed verbatim ahead of the resulting workspace tool entry", { tags: ["agent:required"] }, async t => {
  const policy = { type: "thinking", thinking: "Read a local measurement before answering.", signature: "owned-provider-signature" };
  const tool = { type: "tool_use", id: "owned-signed-tool", name: "list_files", input: {} };
  const f = await setup(t, "anthropic-messages", events(messageStart,
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: policy.thinking } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: policy.signature } },
    { type: "content_block_stop", index: 0 }, { type: "content_block_start", index: 1, content_block: tool },
    { type: "content_block_stop", index: 1 }, { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }), messageText("The listing is available."));
  await f.upload("prepared-input.txt", "Input for the signed tool test.");
  const run = await f.run("Check the owned files with the signed message provider.");
  assert.equal(run.status, "completed");
  const messages = f.calls[1]!.body.messages as Array<{ role: string; content: WireObject[] }>;
  const recorded = messages.findLast(message => message.role === "assistant" && Array.isArray(message.content) && message.content.some(block => block.type === "tool_use"));
  assert.deepEqual(recorded?.content, [policy, tool]);
  assert.equal((await f.detail()).messages.at(-1)?.content, "The listing is available.");
});

test("Responses usage is attributed to its own run after the real SDK returns the visible answer", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, "openai-responses", responseText("Response usage measured."));
  const run = await f.run("Return the recorded Responses accounting result.");
  assert.equal(run.status, "completed");
  const record = (await f.usage()).byRun.find(row => row.key === run.id);
  assert.ok(record);
  assert.equal(record.totalTokens, 43);
  assert.equal(record.inputTokens, 31);
  assert.equal(record.outputTokens, 12);
});

test("Messages usage combines the prefix input count and terminal output count in a durable unique run", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, "anthropic-messages", messageText("Messages usage measured."));
  const run = await f.run("Return the recorded Messages accounting result.");
  assert.equal(run.status, "completed");
  await f.api.stop(); await f.api.start();
  const records = (await f.usage()).byRun.filter(row => row.key === run.id);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.inputTokens, 23);
  assert.equal(records[0]?.outputTokens, 9);
  assert.equal(records[0]?.totalTokens, 32);
});

test("Responses final snapshots do not duplicate text streamed in earlier deltas", { tags: ["agent:required"] }, async t => {
  const answer = "Reference λ stayed at 17.";
  const f = await setup(t, "openai-responses", events(
    { type: "response.output_text.delta", delta: "Reference λ " },
    { type: "response.output_text.delta", delta: "stayed at 17." },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant",
      content: [{ type: "output_text", text: answer }] } },
    responseUsage,
  ));
  const run = await f.run("Read the reported reference even when its last frame repeats the answer.");
  assert.equal(run.status, "completed");
  const records = await f.log(run.id);
  assert.equal(records.flatMap(row => row.event.type === "assistant.delta" ? [row.event.delta] : []).join(""), answer);
  assert.equal(records.filter(row => row.event.type === "run.completed").length, 1);
  assert.equal((await f.detail()).messages.at(-1)?.content, answer);
});

test("Responses out-of-order item completion pairs independent workspace reads with their original call IDs", { tags: ["agent:required"] }, async t => {
  const first = { type: "function_call", id: "owned-first-item", call_id: "owned-first-read", name: "read_file", arguments: '{"path":"first.txt"}' };
  const second = { type: "function_call", id: "owned-second-item", call_id: "owned-second-read", name: "read_file", arguments: '{"path":"second.txt"}' };
  const f = await setup(t, "openai-responses", events(
    { type: "response.output_item.done", output_index: 1, item: second },
    { type: "response.output_item.done", output_index: 0, item: first },
    responseUsage,
  ), responseText("Both references were read."));
  await f.upload("first.txt", "first reference: quartz 11");
  await f.upload("second.txt", "second reference: mica 12");
  const run = await f.run("Read the two independent references in one provider reply.");
  assert.equal(run.status, "completed");
  const replay = f.calls[1]?.body.input as WireObject[];
  assert.deepEqual(replay.filter(item => item.type === "function_call").map(item => item.call_id), [first.call_id, second.call_id]);
  const results = replay.filter(item => item.type === "function_call_output");
  assert.equal(results.length, 2);
  const one = results.find(item => item.call_id === first.call_id);
  const two = results.find(item => item.call_id === second.call_id);
  assert.ok(one && two);
  const quartz = await modelToolText(String(one.output));
  const mica = await modelToolText(String(two.output));
  assert.match(quartz, /first reference: quartz 11/u);
  assert.match(mica, /second reference: mica 12/u);
  assert.doesNotMatch(quartz, /mica/u);
  assert.doesNotMatch(mica, /quartz/u);
});

test("Messages assembles partial JSON from separate frames before dispatching the Unicode workspace read", { tags: ["agent:required"] }, async t => {
  const tool = { type: "tool_use", id: "owned-split-read", name: "read_file", input: {} };
  const file = "参考 β.txt";
  const f = await setup(t, "anthropic-messages", events(messageStart,
    { type: "content_block_start", index: 0, content_block: tool },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"pa' } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: 'th":"参考 ' } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: 'β.txt"}' } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
  ), messageText("Read the UTF-8 measurement."));
  await f.upload(file, "偏差为 ±0.13");
  const run = await f.run("Read the reference file whose arguments arrived in several pieces.");
  assert.equal(run.status, "completed");
  const messages = f.calls[1]?.body.messages as Array<{ content: WireObject[] }>;
  const blocks = messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
  assert.deepEqual(blocks.find(block => block.type === "tool_use"), { ...tool, input: { path: file } });
  const receipt = blocks.find(block => block.type === "tool_result" && block.tool_use_id === tool.id);
  assert.ok(receipt);
  assert.match(await modelToolText(String(receipt.content)), /偏差为 ±0\.13/u);
  const records = await f.log(run.id);
  assert.equal(records.filter(row => row.event.type === "tool.completed" && row.event.trace.name === "read_file").length, 1);
});

test("Messages cache reads and creation counts remain distinct in the persisted JiuwenSwarm usage record", { tags: ["agent:required"] }, async t => {
  const f = await setup(t, "anthropic-messages", events(
    { ...messageStart, message: { ...messageStart.message, usage: { input_tokens: 23, cache_read_input_tokens: 11, cache_creation_input_tokens: 7 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "Cache classes measured." } },
    { type: "content_block_stop", index: 0 }, messageEnd, { type: "message_stop" },
  ));
  const run = await f.run("Report usage with both cache classes present.");
  assert.equal(run.status, "completed");
  await f.api.stop();
  await f.api.start();
  const rows = (await f.usage()).byRun.filter(row => row.key === run.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.totalTokens, 32);
  assert.equal(rows[0]?.cacheReadTokens, 11);
  assert.equal(rows[0]?.cacheWriteTokens, 7);
});

test("Responses completion with no visible result is retried under one Swarm turn and publishes only the recovered answer", { tags: ["agent:required"] }, async t => {
  const answer = "The resubmitted calibration answer is complete.";
  const f = await setup(t, "openai-responses", events(responseUsage), responseText(answer));
  const run = await f.run("Finish a calibration whose first provider response has no answer.");
  assert.equal(run.status, "completed", run.error ?? "The answer did not recover");
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[0]?.body.input, f.calls[1]?.body.input);
  const detail = await f.detail();
  assert.equal(detail.messages.filter(message => message.role === "user").length, 1);
  assert.deepEqual(detail.messages.filter(message => message.role === "assistant").map(message => message.content), [answer]);
  assert.equal((await f.log(run.id)).filter(row => row.event.type === "run.completed").length, 1);
});

test("an Anthropic key refusal after Swarm admission records one failed run and allows a later reply in the same session", { tags: ["agent:required"] }, async t => {
  const denied: Reply = response => response.writeHead(401, { "content-type": "application/json" })
    .end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "Provider refused owned-protocol-key" } }));
  const answer = "The independent calibration was recorded.";
  const f = await setup(t, "anthropic-messages", denied, messageText(answer));
  const failed = await f.run("Attempt the first calibration with the provider temporarily refusing the key.");
  assert.equal(failed.status, "failed");
  assert.equal(f.calls.length, 1);
  assert.equal((await f.detail()).messages.filter(message => message.role === "assistant").length, 0);
  const history = await f.log(failed.id);
  assert.equal(history.filter(row => row.event.type === "run.failed").length, 1);
  assert.doesNotMatch(JSON.stringify(history), /owned-protocol-key/u);
  const recovered = await f.run("Record the independent calibration after provider access returns.");
  assert.equal(recovered.status, "completed", recovered.error ?? "The next turn did not recover");
  assert.notEqual(recovered.id, failed.id);
  assert.equal(f.calls.length, 2);
  assert.equal((await f.detail()).messages.at(-1)?.content, answer);
});

test("Responses recovery after a hidden transport interruption dispatches only the corrected workspace read", { tags: ["agent:required"] }, async t => {
  const interrupted: Reply = response => {
    response.writeHead(200, { "content-type": "text/event-stream", "content-length": "990000", connection: "close" });
    response.write(`data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"path":"first' })}\n\n`, () => response.end());
  };
  const call = { type: "function_call", id: "owned-after-retry", call_id: "owned-after-retry-call", name: "read_file", arguments: '{"path":"actual.txt"}' };
  const f = await setup(t, "openai-responses", interrupted, events({ type: "response.output_item.done", output_index: 0, item: call }, responseUsage), responseText("Only the corrected read was performed."));
  const marker = "The durable measurement after the interruption was 0.16.";
  await f.upload("actual.txt", marker);
  const run = await f.run("Read the calibration file after the interrupted provider frame.");
  assert.equal(run.status, "completed", run.error ?? "The workspace read did not recover");
  assert.equal(f.calls.length, 3);
  const journal = await f.log(run.id);
  assert.equal(journal.filter(row => row.event.type === "tool.completed" && row.event.trace?.name === "read_file").length, 1);
  const input = f.calls.at(-1)?.body.input as Array<{ type: string; call_id?: string; output?: string }>;
  const result = input.find(entry => entry.type === "function_call_output" && entry.call_id === call.call_id);
  assert.ok(result?.output);
  assert.match(await modelToolText(result.output), /measurement after the interruption was 0\.16/u);
});

test("a Responses upstream failure after emitting text becomes a failed Swarm run with no duplicate provider dispatch", { tags: ["agent:required"] }, async t => {
  const partial = "The provisional calibration should remain unconfirmed.";
  const f = await setup(t, "openai-responses", events({ type: "response.output_text.delta", delta: partial },
    { type: "response.failed", response: { error: { message: "Upstream abandoned the comparison after owned-protocol-key" } } }));
  const run = await f.run("Begin a calibration that the provider will abandon after its first textual observation.");
  assert.equal(run.status, "failed");
  assert.equal(f.calls.length, 1);
  const eventsLog = await f.log(run.id);
  assert.equal(eventsLog.filter(row => row.event.type === "run.completed").length, 0);
  assert.equal(eventsLog.filter(row => row.event.type === "run.failed").length, 1);
  assert.doesNotMatch(JSON.stringify(eventsLog), /owned-protocol-key/u);
  assert.ok((await f.detail()).messages.every(message => message.role !== "assistant" || message.content !== partial));
});

test("Responses per-event Unicode text and usage remain readable after the provider's TCP frames are split", { tags: ["agent:required"] }, async t => {
  const first = "测量 β ";
  const last = "was 0.414 🧪.";
  const fragmented: Reply = response => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    const toSse = (record: WireObject) => Buffer.from(`data: ${JSON.stringify(record)}\n\n`);
    const encoded = toSse({ type: "response.output_text.delta", delta: first });
    const split = encoded.indexOf(Buffer.from("测")) + 1;
    response.write(encoded.subarray(0, split));
    setTimeout(() => response.end(Buffer.concat([encoded.subarray(split), toSse({ type: "response.output_text.delta", delta: last }), toSse(responseUsage)])), 20);
  };
  const f = await setup(t, "openai-responses", fragmented);
  const run = await f.run("Return the measured value with the original Unicode symbols.");
  assert.equal(run.status, "completed", run.error ?? "The fragmented answer did not complete");
  assert.equal(f.calls.length, 1);
  assert.equal((await f.detail()).messages.at(-1)?.content, first + last);
  const eventsLog = await f.log(run.id);
  assert.equal(eventsLog.flatMap(row => row.event.type === "assistant.delta" ? [row.event.delta] : []).join(""), first + last);
  assert.ok(eventsLog.some(row => row.event.type === "run.completed"));
});

test("Messages redacted thinking round-trips in provider context while staying out of the readable transcript", { tags: ["swarm:required"] }, async t => {
  const opaque = { type: "redacted_thinking", data: "owned-private-opaque-record" };
  const tool = { type: "tool_use", id: "owned-redacted-tool", name: "list_files", input: {} };
  const f = await setup(t, "anthropic-messages", events(messageStart,
    { type: "content_block_start", index: 0, content_block: opaque }, { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: tool }, { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
  ), messageText("The reference directory is listed."));
  await f.upload("reference.txt", "The prepared reference");
  const run = await f.run("List the files while the provider uses an opaque thought block.");
  assert.equal(run.status, "completed");
  const messages = f.calls[1]?.body.messages as Array<{ role: string; content: WireObject[] }>;
  const prior = messages.findLast(message => message.role === "assistant" && Array.isArray(message.content)
    && message.content.some(block => block.type === "tool_use"));
  assert.deepEqual(prior?.content, [opaque, tool]);
  const transcript = (await f.detail()).messages;
  assert.equal(transcript.at(-1)?.content, "The reference directory is listed.");
  assert.match(JSON.stringify(transcript.at(-1)?.modelContext), /owned-private-opaque-record/u);
  assert.doesNotMatch(transcript.map(message => message.content).join("\n"), /owned-private-opaque-record/u);
});
