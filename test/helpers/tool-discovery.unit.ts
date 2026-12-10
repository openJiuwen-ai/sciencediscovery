// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import { discoveryCall, scenarioMessages } from "./tool-discovery.mjs";
import { researchModel } from "./research-model.ts";
import { scriptedModel } from "./scripted-model.ts";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const tools = (...names: string[]) => names.map(name => ({ function: { name } }));
const messages = (name: string) => [
  { role: "system", content: `<available-deferred-tools>\n${name}\n</available-deferred-tools>` },
  { role: "user", content: "Run the owned fixture" },
];
async function toolReply(baseUrl: string, body: object) {
  const response = await fetch(`${baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  const wire = await response.text();
  const chunks = wire.split("\n\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  return { wire, usage: chunks.find(chunk => chunk.usage)?.usage, call: chunks.flatMap(chunk => chunk.choices[0]?.delta.tool_calls ?? [])[0] };
}

test("fixture discovery uses only advertised deferred tools and preserves request history", () => {
  const body = { messages: messages("mcp__owned__search"), tools: tools("tool_search", "run_shell") };
  const original = structuredClone(body);
  const discovery = discoveryCall(body, ["run_shell", "mcp__owned__search", "mcp__forbidden__search"]);
  assert.ok(discovery);
  assert.deepEqual(JSON.parse(discovery.function.arguments), { query: "select:mcp__owned__search" });
  assert.deepEqual(discoveryCall(body, ["mcp__owned__search"]), discovery, "provider retries replay the same call identity");
  assert.equal(discoveryCall(body, ["mcp__forbidden__search"]), undefined);
  assert.equal(discoveryCall({ ...body, tools: tools("run_shell") }, ["mcp__owned__search"]), undefined);
  assert.deepEqual(body, original);
});

test("Hyperbot-style discovery works without <available-deferred-tools>", () => {
  const body = {
    messages: [{ role: "system", content: "Use tool_search when you need a granted tool absent from the current tool list." },
      { role: "user", content: "Prepare the paper" }],
    tools: tools("tool_search", "run_shell"),
  };
  const discovery = discoveryCall(body, ["mcp__arxiv__prepare_paper_download", "run_shell"]);
  assert.ok(discovery);
  assert.deepEqual(JSON.parse(discovery.function.arguments), { query: "select:mcp__arxiv__prepare_paper_download" });
  assert.equal(discoveryCall({ ...body, tools: tools("run_shell") }, ["mcp__arxiv__prepare_paper_download"]), undefined);
});

test("failed discovery remains a fixture error rather than advancing to execution", () => {
  const body = { messages: messages("task"), tools: tools("tool_search") };
  const discovery = discoveryCall(body, ["task"]);
  assert.ok(discovery);
  const history = [...body.messages, { role: "assistant", tool_calls: [discovery] },
    { role: "tool", tool_call_id: discovery.id, content: "No schema returned" }];
  assert.throws(() => discoveryCall({ ...body, messages: history }, ["task"]), /still unavailable after discovery/);
  assert.deepEqual(scenarioMessages(history), body.messages);
});

test("Hyperbot read progress leaves the last scripted user turn and its tool reply intact", () => {
  const history = [...messages("read_file"), { role: "tool", content: "Permission denied", tool_call_id: "denied" }];
  const progress = { role: "user", content: "Hyperbot read progress: 2 consecutive read receipts added no new evidence (read_file). Stop repeating those lookups for the same fact." };
  assert.deepEqual(scenarioMessages([...history, progress]), history);
  const followup = { role: "user", content: "Hyperbot read progress: what did you find?" };
  assert.deepEqual(scenarioMessages([...history, progress, followup]), [...history, followup]);
});

test("research fixture discovers, executes and advances from scientific results only", async () => {
  const stub = await researchModel({ main: [
    { tools: [{ name: "mcp__owned__search", arguments: { query: "fixture" } }] },
    ({ results }) => { assert.deepEqual(results, ["SCIENTIFIC_RESULT"]); return { text: "Evidence checked" }; },
  ] });
  const history: object[] = messages("mcp__owned__search");
  try {
    const discovery = await toolReply(stub.baseUrl, { messages: history, tools: tools("tool_search") });
    assert.equal(discovery.call.function.name, "tool_search");
    history.push({ role: "assistant", tool_calls: [discovery.call] },
      { role: "tool", tool_call_id: discovery.call.id, content: "Discovered schema" });
    const execution = await toolReply(stub.baseUrl, { messages: history, tools: tools("tool_search", "mcp__owned__search") });
    assert.equal(execution.call.function.name, "mcp__owned__search");
    history.push({ role: "assistant", tool_calls: [execution.call] },
      { role: "tool", tool_call_id: execution.call.id, content: "SCIENTIFIC_RESULT" });
    assert.match((await toolReply(stub.baseUrl, { messages: history, tools: tools("mcp__owned__search") })).wire, /Evidence checked/);
    assert.deepEqual(stub.calls.map(call => call.step), [-1, 0, 1]);
    assert.deepEqual(stub.errors, []);
  } finally { await stub.stop(); }
});

test("journey fixture discovery leaves the task cursor and later tool results intact", async () => {
  const stub = await scriptedModel([{ tool: "task", arguments: { prompt: "Inspect" } }, { text: "Child checked" }],
    undefined, { captureContext: true });
  const history: object[] = messages("task");
  try {
    const discovery = await toolReply(stub.baseUrl, { messages: history, tools: tools("tool_search") });
    assert.equal(discovery.call.function.name, "tool_search");
    assert.deepEqual(discovery.usage, { completion_tokens: 8, prompt_tokens: 20, total_tokens: 28 },
      "discovery is a real model round and must retain fixture usage in the trajectory");
    history.push({ role: "assistant", tool_calls: [discovery.call] },
      { role: "tool", tool_call_id: discovery.call.id, content: "Discovered task" });
    const execution = await toolReply(stub.baseUrl, { messages: history, tools: tools("tool_search", "task") });
    assert.equal(execution.call.function.name, "task");
    history.push({ role: "assistant", tool_calls: [execution.call] },
      { role: "tool", tool_call_id: execution.call.id, content: "CHILD_RESULT" });
    assert.match((await toolReply(stub.baseUrl, { messages: history, tools: tools("task") })).wire, /Child checked/);
    assert.deepEqual(stub.calls.map(call => call.step), [-1, 0, 1]);
    assert.deepEqual(stub.calls.at(-1)?.toolResults, ["CHILD_RESULT"]);
  } finally { await stub.stop(); }
});

test("shell completion polling survives discovery of status and retained logs", async () => {
  const stub = await scriptedModel([
    { tool: "run_shell", arguments: { command: "echo fixture" } },
    { tool: "declare_artifact", arguments: { path: "report.md" } },
    { text: "Report checked" },
  ], undefined, { waitForShellCompletion: true });
  const history: object[] = messages("execution_status\nexecution_logs");
  const offered = ["tool_search", "run_shell", "declare_artifact"];
  const invoke = async (name: string, result: string) => {
    const response = await toolReply(stub.baseUrl, { messages: history, tools: tools(...offered) });
    assert.equal(response.call.function.name, name);
    history.push({ role: "assistant", tool_calls: [response.call] },
      { role: "tool", tool_call_id: response.call.id, content: result });
    return response.call;
  };
  try {
    await invoke("run_shell", '{"executionId":"owned-execution","state":"running"}');
    assert.match((await invoke("tool_search", "Status schema")).function.arguments, /execution_status/);
    offered.push("execution_status");
    await invoke("execution_status", '{"executionId":"owned-execution","state":"completed","exitCode":0}');
    assert.match((await invoke("tool_search", "Logs schema")).function.arguments, /execution_logs/);
    offered.push("execution_logs");
    await invoke("execution_logs", "stdout: fixture");
    await invoke("declare_artifact", "Artifact declared");
    assert.match((await toolReply(stub.baseUrl, { messages: history, tools: tools(...offered) })).wire, /Report checked/);
  } finally { await stub.stop(); }
});
