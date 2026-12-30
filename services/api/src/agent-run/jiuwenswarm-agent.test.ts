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

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { setTimeout as delay } from "node:timers/promises";
import { ModelRequestError, type ModelTurn, type ModelUsage, type streamModelTurn } from "@sciencediscovery/model";

import type { AgentEvent } from "@sciencediscovery/orchestration";
import { Type } from "typebox";

import { DurableContextStore } from "@sciencediscovery/context";
import { subagentCapableParentRunTimeoutMs } from "@sciencediscovery/specialist";
import { PermissionWaitExpiredError } from "@sciencediscovery/schema";

import { createToolRegistry, startPluginScope, type NativeAgentOptions } from "../native-agent/index.js";
import {
  createJiuwenSwarmAgentFactory,
  jiuwenSwarmSessionKey,
  JIUWENSWARM_HOST_TOOLS,
  JIUWENSWARM_NATIVE_WEB_TOOLS,
  jiuwenSwarmConfigFromEnv,
  jiuwenSwarmWebBackend,
  webSettingsBackends,
} from "./jiuwenswarm-agent.js";

/** A fake adapter: records the request and lets each test script the reply. */
async function fakeAdapter(
  script: (request: { body: any; headers: IncomingMessage["headers"]; method: string; url: string }, response: ServerResponse) => Promise<void> | void,
): Promise<{ url: string; requests: any[]; close(): Promise<void>; aborted: () => boolean }> {
  const requests: any[] = [];
  let aborted = false;
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ body, headers: request.headers, method: request.method, url: request.url });
    response.on("close", () => { if (!response.writableEnded) aborted = true; });
    await script({ body, headers: request.headers, method: request.method ?? "POST", url: request.url ?? "/" }, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    aborted: () => aborted,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

const line = (value: unknown) => JSON.stringify(value) + "\n";

async function readBridgeReply(response: Response): Promise<{ isError: boolean; text: string }> {
  const value: unknown = await response.json();
  assert.ok(value && typeof value === "object" && "isError" in value && typeof value.isError === "boolean"
    && "text" in value && typeof value.text === "string");
  return { isError: value.isError, text: value.text };
}


async function discoverTools(body: { bridge: { url: string; token: string } }, response: ServerResponse, names: string[]) {
  const args = { query: `select:${names.join(",")}` };
  response.write(line({ event: { type: "tool.started", trace: { id: `discover-${names.join("-")}`, name: "tool_search", args, status: "running" } } }));
  const reply = await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
    body: JSON.stringify({ name: "tool_search", arguments: args }) });
  assert.equal(reply.status, 200);
  const result = await readBridgeReply(reply);
  assert.equal(result.isError, false, result.text);
}


test("the JiuwenSwarm adapter receives the platform base and the selected Specialist role", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.end(line({ done: { finalText: "Checked." } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({
      specialist: {
        name: "Data quality reviewer",
        description: "Checks supplied records.",
        instructions: "Only inspect the supplied records for missing values.",
      },
    })).execute("Check these records.");
    const prompt = adapter.requests[0]?.body.systemPrompt;
    assert.equal(typeof prompt, "string");
    assert.match(prompt, /Only inspect the supplied records for missing values/);
    assert.match(prompt, /request_direct_execution/);
    assert.match(prompt, /declare_artifact/);
    assert.doesNotMatch(prompt, /You are a local science analysis agent/);
    assert.doesNotMatch(prompt, /Inspect data before analyzing it/);
  } finally {
    await adapter.close();
  }
});

test("JiuwenSwarm non-compact prompt avoids unoffered deferred tools without discovery cues", async () => {
  const unused = async (): Promise<never> => { throw new Error("fixture callback unused"); };
  let modelTools: Array<{ name: string; description?: string }> = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const gateway = await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "go" }],
        tools: (body.tools ?? []).map((tool: { name: string; description: string; inputSchema: unknown }) =>
          ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })) }),
    });
    assert.equal(gateway.status, 200);
    await gateway.text();
    response.end(line({ done: { finalText: "Checked." } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, planning: "update_plan",
      modelStreamer: async (_endpoint, systemPrompt, _history, tools) => {
        modelTools = tools as Array<{ name: string; description?: string }>;
        return { assistantMessage: { role: "assistant", content: "Checked." }, toolCalls: [] };
      } })(options({
      memoryGraphEnabled: true, queryGraph: unused, declareEvidence: unused, declareClaim: unused,
      readArtifact: unused, listArtifacts: unused, declareArtifact: unused, materializeArtifact: unused,
      runSubagent: unused,
      planStore: { latest: async () => undefined, update: async () => ({ id: "p", steps: [] }) as never },
    })).execute("Plan and check.");
    const body = adapter.requests[0]?.body;
    const visible = new Set(modelTools.map(tool => tool.name));
    // Prompt-named eager tools stay in the gateway's first-turn model-visible set, not only the adapter registry.
    for (const name of ["task", "run_shell", "read_tool_output", "edit_file", "list_files", "read_file", "write_file", "update_plan"]) {
      assert.equal(visible.has(name), true, `${name} stays model-visible for JiuwenSwarm without an eager override`);
    }
    // Deferred tools that still appear in the non-compact prompt carry a discovery cue.
    assert.match(body.systemPrompt, /read the Artifact with read_artifact \(discover it with tool_search if it is not already visible\)/u);
    const taskSpec = modelTools.find(tool => tool.name === "task");
    assert.match(taskSpec?.description ?? "", /discover declare_artifact with tool_search first if it is not visible/u);
    assert.match(taskSpec?.description ?? "", /discover it with tool_search if it is not visible/u);
    assert.match(taskSpec?.description ?? "", /discover subagent_files with tool_search/u);
  } finally {
    await adapter.close();
  }
});

test("JiuwenSwarm external workspace exposes local direct tools", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.end(line({ done: { finalText: "Checked." } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({
      workspaceExternalRoot: "/Users/example/project",
      directExecution: {
        request: async () => { throw new Error("must not request direct execution"); },
        start: async () => { throw new Error("must not run direct execution"); },
      },
    })).execute("List the folder.");
    const body = adapter.requests[0]?.body;
    const names = (body.tools ?? []).map((tool: { name: string }) => tool.name);
    assert.equal(names.includes("request_direct_execution"), true);
    assert.equal(names.includes("run_direct_shell"), true);
    assert.ok(names.includes("run_shell"));
    assert.match(body.systemPrompt, /external host workspace folder/);
    assert.match(body.systemPrompt, /Only the local Runner/);
    assert.match(body.systemPrompt, /Sandbox and direct tools are peers/);
  } finally {
    await adapter.close();
  }
});

test("the JiuwenSwarm adapter receives the report language rule for the run locale", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.end(line({ done: { finalText: "Checked." } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({
      outputLanguage: "en",
    })).execute("Write a brief.");
    const prompt = adapter.requests[0]?.body.systemPrompt;
    assert.equal(typeof prompt, "string");
    assert.match(prompt, /Output language policy:/);
    assert.match(prompt, /Otherwise write in English \(en\), the interface language for this run/);
    assert.match(prompt, /state the output language and its basis/);
  } finally {
    await adapter.close();
  }
});

test("platform tool failure before reaching the bridge remains visible to users", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: {
      id: "transport-failed-call", name: "echo", args: { word: "probe" }, status: "running",
    } } }));
    const failure = line({ event: { type: "tool.completed", trace: {
      id: "transport-failed-call", name: "echo", status: "failed",
      output: "Platform MCP transport failed; inspect tool state before retrying",
    } } });
    response.write(failure);
    response.write(failure); // A replayed completion must not duplicate UI/history.
    response.end(line({ done: { status: "completed", finalText: "Tool failed; no result available." } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const events = collect(agent);
    await agent.execute("go");
    const failures = events.filter((event) => event.type === "tool_execution_end"
      && event.toolCallId === "transport-failed-call");
    assert.equal(failures.length, 1, "A pre-bridge error must be emitted once, not dropped");
    assert.equal(events.filter(event => event.type === "tool_execution_start"
      && event.toolCallId === "transport-failed-call").length, 1);
    assert.equal((failures[0] as any).isError, true);
    assert.match(JSON.stringify(failures[0]), /Platform MCP transport failed/);
  } finally { await adapter.close(); }
});

test("a bridge caller cancelled while waiting for announcement never starts a tool", async () => {
  let executions = 0;
  const probe = { label: "Probe", name: "probe", description: "Must not run after cancellation.", parameters: Type.Object({}),
    execute: async () => { executions += 1; return { content: [{ type: "text" as const, text: "unexpected" }] }; } };
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const controller = new AbortController();
    const request = fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "probe", arguments: {} }), signal: controller.signal,
    }).catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 30));
    controller.abort();
    await request;
    await new Promise(resolve => setTimeout(resolve, 150));
    response.end(line({ done: { status: "completed", finalText: "cancelled probe" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, toolAnnouncementTimeoutMs: 100 })(
      options({ extraTools: [probe as never] })).execute("go");
    assert.equal(executions, 0);
  } finally { await adapter.close(); }
});

for (const failed of [false, true]) {
  test(`bridge ${failed ? "failure" : "success"} followed by Swarm completion is reported exactly once`, async () => {
    const tool = {
      label: "Probe", name: "probe", description: "Controlled event correlation probe.", parameters: Type.Object({}),
      execute: async () => {
        if (failed) throw new Error("controlled bridge failure");
        return { content: [{ type: "text" as const, text: "controlled bridge result" }] };
      },
    };
    const adapter = await fakeAdapter(async ({ body }, response) => {
      response.writeHead(200);
      response.write(line({ event: { type: "tool.started", trace: { id: "bridged-call", name: "probe", args: {}, status: "running" } } }));
      const reply = await fetch(body.bridge.url, {
        method: "POST", headers: { authorization: `Bearer ${body.bridge.token}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "probe", arguments: {} }),
      });
      const result = await reply.json() as { text: string; isError: boolean };
      response.write(line({ event: { type: "tool.completed", trace: {
        id: "bridged-call", name: "probe", status: result.isError ? "failed" : "completed", output: result.text,
      } } }));
      response.end(line({ done: { status: "completed", finalText: "continued" } }));
    });
    try {
      const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ extraTools: [tool as never] }));
      const events = collect(agent);
      await agent.execute("go");
      const starts = events.filter(event => event.type === "tool_execution_start" && event.toolCallId === "bridged-call");
      const ends = events.filter(event => event.type === "tool_execution_end" && event.toolCallId === "bridged-call");
      assert.equal(starts.length, 1);
      assert.equal(ends.length, 1, "A fallback reporter must not duplicate an already reported bridge result");
      assert.equal((ends[0] as any).isError, failed);
    } finally { await adapter.close(); }
  });
}

for (const [name, makeReply, message] of [
  ["EOF without done", () => "", /without a terminal result/],
  ["cancelled terminal", () => line({ done: { finalText: "partial", cancelled: true } }), /cancelled/],
  ["failed status without event", () => line({ done: { finalText: "", status: "failed" } }), /failed without an error event/],
  ["invalid terminal status", () => line({ done: { finalText: "", status: "unknown" } }), /invalid terminal status/],
  ["duplicate terminal", () => line({ done: { finalText: "ok" } }).repeat(2), /after its terminal result/],
] as const) {
  test(`Swarm run contract rejects ${name}`, async () => {
    const reply = makeReply();
    const adapter = await fakeAdapter((_request, response) => { response.writeHead(200); response.end(reply); });
    try {
      const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
      await assert.rejects(agent.execute("go"), message);
    } finally { await adapter.close(); }
  });
}

function options(extra: Partial<NativeAgentOptions> = {}): NativeAgentOptions {
  const echo = {
    label: "Echo", name: "echo", description: "Echo a word.",
    parameters: Type.Object({ word: Type.String() }),
    execute: async (_id: string, params: { word: string }) => ({ content: [{ type: "text" as const, text: `echo:${params.word}` }] }),
  };
  return {
    config: { baseUrl: "http://llm.test/v1", dataDir: "/data", model: "gpt-x", apiToken: "sk-test", apiProtocol: "openai-chat-completions" },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not called"); },
    executeShell: async () => { throw new Error("not called"); },
    extraTools: [echo as never],
    sessionId: "session-1",
    workspaceRoot: "/workspace",
    ...extra,
  } as NativeAgentOptions;
}

function collect(agent: { subscribe(l: (e: AgentEvent) => void): () => void }): AgentEvent[] {
  const events: AgentEvent[] = [];
  agent.subscribe((event) => events.push(event));
  return events;
}

test("sends the prompt, model and the run's tools to the adapter and returns the final text", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.end(line({ event: { type: "agent.phase", phase: "thinking", turn: 1 } }) + line({ done: { finalText: "hi there" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, adapterToken: "secret" })(options());
    const result = await agent.execute("hello");
    assert.deepEqual(result.finalMessages, [{ role: "user", content: "hello" }, { role: "assistant", content: "hi there" }]);
    const { body, headers } = adapter.requests[0];
    assert.equal(headers.authorization, "Bearer secret");
    assert.equal(body.sessionId, "session-1");
    assert.equal(body.prompt, "hello");
    assert.equal(body.cwd, "/workspace");
    assert.equal(typeof body.systemPrompt, "string");
    assert.ok(body.systemPrompt.length > 200, "the run gets the workspace system prompt, not an empty one");
    assert.match(body.systemPrompt, /Ask clarification questions in a regular assistant message/);
    assert.ok(body.hiddenJiuwenSwarmTools.includes("ask_user"));
    assert.equal(body.model.model, "gpt-x");
    assert.match(body.model.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/, "the adapter is pointed at the run's loopback model gateway, not the provider");
    assert.notEqual(body.model.apiKey, "sk-test", "the provider's key never leaves this process");
    assert.equal(body.model.provider, "OpenAI");
    const echo = body.tools.find((tool: { name: string }) => tool.name === "echo");
    assert.equal(echo.description, "Echo a word.");
    assert.deepEqual(echo.inputSchema.required, ["word"]);
    assert.match(body.bridge.url, /^http:\/\/127\.0\.0\.1:\d+\/bridge$/);
  } finally {
    await adapter.close();
  }
});

test("translates the adapter's run events into agent events", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "agent.phase", phase: "thinking", turn: 1 } }));
    response.write(line({ event: { type: "assistant.response.started", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "assistant.thinking.delta", delta: "hmm", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "assistant.delta", delta: "hel", responseId: "r1" } }));
    response.write(line({ event: { type: "assistant.delta", delta: "lo", responseId: "r1" } }));
    response.write(line({ event: { type: "assistant.response.settled", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "assistant.response.started", responseId: "r2", turn: 2 } }));
    response.write(line({ event: { type: "assistant.response.settled", responseId: "r2", turn: 2 } }));
    response.end(line({ done: { finalText: "hello" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const events = collect(agent);
    await agent.execute("go");
    assert.deepEqual(events.map((event) => event.type), [
      "response_start", "message_update", "message_update", "message_update", "response_settled",
      "response_start", "response_settled",
    ]);
    const text = events.flatMap((event) => event.type === "message_update" && event.assistantMessageEvent.type === "text_delta"
      ? [event.assistantMessageEvent.delta] : []);
    assert.equal(text.join(""), "hello");
    const second = events.filter((event) => event.type === "response_start");
    assert.deepEqual(second.map((event) => (event as { turn: number }).turn), [1, 2]);
  } finally {
    await adapter.close();
  }
});

test("a withheld response's notice reaches neither the user nor the transcript", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "assistant.response.started", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "assistant.delta", delta: "Writing the report.", responseId: "r1" } }));
    response.write(line({ event: { type: "assistant.delta", responseId: "r1", delta: "\n\n[invalid_tool_arguments:tool_calls_withheld] "
      + "No tools from this response were executed. Arguments that are not valid JSON: run_shell (Unterminated string in JSON)." } }));
    response.write(line({ event: { type: "assistant.response.settled", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "assistant.response.started", responseId: "r2", turn: 2 } }));
    response.write(line({ event: { type: "assistant.delta", delta: "[output_limit:tool_calls_withheld] No tools from this response were executed.", responseId: "r2" } }));
    response.write(line({ event: { type: "assistant.response.settled", responseId: "r2", turn: 2 } }));
    response.end(line({ done: { finalText: "done" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const events = collect(agent);
    const result = await agent.execute("go");
    const text = events.flatMap((event) => event.type === "message_update" && event.assistantMessageEvent.type === "text_delta"
      ? [event.assistantMessageEvent.delta] : []);
    assert.deepEqual(text, ["Writing the report."]);
    assert.doesNotMatch(JSON.stringify(result), /tool_calls_withheld/);
  } finally {
    await adapter.close();
  }
});

test("plugin-contributed tools (update_plan) are offered to the adapter and run here", async () => {
  const updates: unknown[] = [];
  const planStore = {
    latest: async () => undefined,
    update: async (input: unknown) => { updates.push(input); return { id: "p1", steps: [] } as never; },
  };
  let offered: string[] = [];
  let reply: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    offered = body.tools.map((tool: { name: string }) => tool.name);
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-plan", name: "update_plan", args: { plan: [{ step: "Do it", status: "in_progress" }] }, status: "running" } } }));
    const call = await fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "update_plan", arguments: { plan: [{ step: "Do it", status: "in_progress" }] } }),
    });
    reply = await call.json();
    response.end(line({ done: { finalText: "planned" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, planning: "update_plan" })(options({ planStore: planStore as never }));
    const events = collect(agent);
    await agent.execute("plan it");
    assert.ok(offered.includes("update_plan"), `offered: ${offered.join(", ")}`);
    assert.ok(offered.includes("echo"), "the workspace tools are still offered");
    assert.equal(events.filter((event) => event.type === "tool_execution_end" && event.toolName === "update_plan").length, 1);
    assert.equal(reply.isError, false, reply.text);
    assert.deepEqual(updates, [{ plan: [{ status: "in_progress", step: "Do it" }] }]);
  } finally {
    await adapter.close();
  }
});

test("gateway usage is recorded once and SDK defaults cannot replace missing provider reasoning", async () => {
  const usages: ModelUsage[] = [
    { inputTokens: 700, outputTokens: 80, totalTokens: 780, cacheReadTokens: 0, cacheWriteTokens: null, reasoningTokens: 71 },
    { inputTokens: 31, outputTokens: 7, totalTokens: 38, cacheReadTokens: 10, cacheWriteTokens: null },
  ];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    for (const usage of usages) {
      const result = await fetch(`${body.model.baseUrl}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` }, body: JSON.stringify({ messages: [] }),
      });
      assert.equal(result.status, 200); await result.text();
      response.write(line({ event: { type: "model.usage", usage, reasoningTokens: 0 } }));
    }
    response.write(line({ event: { type: "model.usage", usage: usages[0], reasoningTokens: 0 } }));
    response.end(line({ done: { finalText: "" } }));
  });
  try {
    let call = 0;
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: async () => ({
      assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [], usage: usages[call++],
    }) })(options());
    const events = collect(agent);
    await agent.execute("go");
    const accounting = events.filter(event => event.type === "model_usage" || event.type === "usage");
    assert.deepEqual(accounting.map(event => event.type), ["model_usage", "model_usage", "usage"]);
    const first = accounting[0] as any;
    const second = accounting[1] as any;
    const { contextBudget: firstBudget, ...firstWithoutBudget } = first;
    const { contextBudget: secondBudget, ...secondWithoutBudget } = second;
    assert.deepEqual(firstWithoutBudget, {
      type: "model_usage", usageReported: true,
      usage: { inputTokens: 700, outputTokens: 80, totalTokens: 780, cacheReadTokens: 0, cacheWriteTokens: null, reasoningTokens: 71 },
    });
    assert.deepEqual(secondWithoutBudget, {
      type: "model_usage", usageReported: true,
      usage: { ...usages[1], reasoningTokens: null },
    });
    assert.equal(firstBudget?.modelContextTokens, 131_072);
    assert.equal(firstBudget?.maxInputTokens, 65_536);
    assert.equal(firstBudget?.actualInputTokens, 700);
    assert.equal(secondBudget?.actualInputTokens, 31);
    const summary = accounting[2]?.type === "usage" ? accounting[2].usage : undefined;
    assert.deepEqual(summary, { cacheReadTokens: 10, cacheWriteTokens: null, inputTokens: 731, outputTokens: 87, reasoningTokens: 71, totalTokens: 818 });
    // The same key order the native agent's summary has: it is serialised into subagent results.
    assert.deepEqual(Object.keys(summary as object), ["inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens"]);
  } finally {
    await adapter.close();
  }
});

test("a run that reported no usage emits no usage summary", async () => {
  const adapter = await fakeAdapter((_request, response) => { response.writeHead(200); response.end(line({ done: { finalText: "x" } })); });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const events = collect(agent);
    await agent.execute("go");
    assert.equal(events.some((event) => event.type === "usage"), false);
  } finally {
    await adapter.close();
  }
});

test("main and child gateways keep provider reasoning isolated, preserve true zero, and ignore SDK-filled zeros", async () => {
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const result = await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
      body: JSON.stringify({ stream: true, messages: [] }),
    });
    assert.equal(result.status, 200); await result.text();
    response.write(line({ event: { type: "model.usage", usage: { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 }, reasoningTokens: 0 } }));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const factory = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: async endpoint => ({
      assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15,
        reasoningTokens: endpoint.model === "main" ? 4 : endpoint.model === "child-zero" ? 0 : null },
    }) });
    const create = (model: string) => {
      const config = options().config;
      const agent = factory(options({ config: { ...config, model } }));
      return { agent, events: collect(agent) };
    };
    const main = create("main"), childZero = create("child-zero"), childUnknown = create("child-unknown");
    await Promise.all([main.agent.execute("main task"), childZero.agent.execute("child task"), childUnknown.agent.execute("child task")]);
    for (const [run, expected] of [[main, 4], [childZero, 0], [childUnknown, null]] as const) {
      const calls = run.events.filter(event => event.type === "model_usage");
      const totals = run.events.filter(event => event.type === "usage");
      assert.equal(calls.length, 1); assert.equal(totals.length, 1);
      assert.equal(calls[0]?.usage?.reasoningTokens, expected);
      assert.equal(totals[0]?.usage.reasoningTokens, expected);
      assert.equal(totals[0]?.usage.totalTokens, 15, "SDK repeats and reasoning do not increase the provider total");
    }
  } finally { await adapter.close(); }
});

test("an unreported gateway call remains unknown even if the SDK sends fabricated zero usage", async () => {
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const result = await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` }, body: JSON.stringify({ messages: [] }),
    });
    assert.equal(result.status, 200); await result.text();
    response.write(line({ event: { type: "model.usage", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reasoningTokens: 0 } }));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: async () => ({
      assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [],
    }) })(options());
    const events = collect(agent);
    await agent.execute("go");
    assert.deepEqual(events.filter(event => event.type === "model_usage"), [{ type: "model_usage", usageReported: false }]);
    assert.equal(events.some(event => event.type === "usage"), false);
  } finally { await adapter.close(); }
});

test("a tool call from the adapter runs the real tool here and is reported as tool events", async () => {
  let bridgeStatus = 0;
  let bridgeReply: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    // As the real adapter does: report the model's call, then JiuwenSwarm calls the tool over MCP.
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-echo-1", name: "echo", args: { word: "ping" }, status: "running" } } }));
    const call = await fetch(body.bridge.url, {
      method: "POST",
      headers: { authorization: `Bearer ${body.bridge.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "echo", arguments: { word: "ping" } }),
    });
    bridgeStatus = call.status;
    bridgeReply = await call.json();
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const events = collect(agent);
    await agent.execute("go");
    assert.equal(bridgeStatus, 200);
    assert.deepEqual(bridgeReply, { text: "echo:ping", isError: false });
    const start = events.find((event) => event.type === "tool_execution_start") as any;
    const end = events.find((event) => event.type === "tool_execution_end") as any;
    assert.equal(start.toolName, "echo");
    assert.deepEqual(start.args, { word: "ping" });
    assert.equal(start.toolCallId, "call-echo-1", "the tool runs under the id the model gave it");
    assert.equal(end.toolCallId, start.toolCallId);
    assert.equal(end.isError, false);
    assert.equal(end.result.content[0].text, "echo:ping");
  } finally {
    await adapter.close();
  }
});

test("a call JiuwenSwarm turned away before it reached the bridge (denied) is still reported, as a failed tool", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-denied", name: "echo", args: { word: "no" }, status: "running" } } }));
    response.write(line({ event: { type: "tool.output", toolCallId: "call-denied", chunk: "Denied by the user." } }));
    response.write(line({ event: { type: "tool.completed", trace: { id: "call-denied", name: "echo", status: "failed", output: "Denied by the user." } } }));
    response.end(line({ done: { finalText: "not done" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const events = collect(agent);
    const result = await agent.execute("go");
    const start = events.find((event) => event.type === "tool_execution_start") as any;
    const end = events.find((event) => event.type === "tool_execution_end") as any;
    assert.ok(start && end, `events: ${events.map((event) => event.type).join(", ")}`);
    assert.equal(start.toolCallId, "call-denied");
    assert.deepEqual(start.args, { word: "no" });
    assert.equal(end.isError, true);
    assert.equal(end.result.content[0].text, "Denied by the user.");
    assert.ok(result.finalMessages.some((message: any) => message.role === "tool" && message.tool_call_id === "call-denied"),
      "the model-facing transcript keeps the denied call's result");
  } finally {
    await adapter.close();
  }
});

test("a fatal tool failure ends the run instead of becoming a result the model reads", async () => {
  // #1765, the JiuwenSwarm half. The bridge is an HTTP handler, a task apart
  // from the one awaiting the model, so nothing thrown here can propagate into
  // the run. It used to answer with a `TOOL_DISPATCH_FAILED` result, which is
  // right for a tool that failed and wrong for an unanswered authorization: the
  // model reads the error, keeps going, and the turn finishes having done
  // nothing. The failure has to stop the run instead.
  let bridgeStatus = 0;
  let bridgeReply: any;
  // The reply lands on the adapter's own task, which the run aborts as it ends:
  // wait for it rather than reading the variable whenever `execute` happens to
  // reject, or the assertion below races the very request it is about.
  let bridged!: () => void;
  const bridgeAnswered = new Promise<void>((resolve) => { bridged = resolve; });
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-expired", name: "echo", args: { word: "x" }, status: "running" } } }));
    const call = await fetch(body.bridge.url, {
      method: "POST",
      headers: { authorization: `Bearer ${body.bridge.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "echo", arguments: { word: "x" } }),
    }).catch((error) => { bridged(); throw error; });
    bridgeStatus = call.status;
    bridgeReply = await call.json().catch(() => undefined);
    bridged();
    // The adapter ends its stream as it would after any tool call; the run has
    // to fail because of the error, not because the stream stopped.
    response.end(line({ done: { finalText: "finished anyway" } }));
  });
  try {
    const fatal = new PermissionWaitExpiredError(
      { action: "code", id: "request-1", resource: "workspace-code", summary: "Run Python." }, 10);
    const base = options();
    // Same tool the adapter announces, so the bridge routes to it; only its
    // execution is replaced, with the failure this case is about.
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })({
      ...base,
      extraTools: (base.extraTools as any[]).map((tool) => ({
        ...tool, execute: async () => { throw fatal; },
      })),
    });
    const events = collect(agent);
    await assert.rejects(() => agent.execute("go"), (error: unknown) => {
      assert.equal(error, fatal, "the run dies of the wait, not of the abort that followed it");
      return true;
    });
    await bridgeAnswered;
    // No tool result was handed back: that is the whole point. A 499 tells the
    // caller its answer would never have been a result, rather than inventing
    // one after the run has already ended.
    assert.equal(bridgeStatus, 499, `bridge reply: ${JSON.stringify(bridgeReply)}`);
    assert.equal(
      events.filter((event) => event.type === "tool_execution_end").length,
      0,
      `events: ${events.map((event) => event.type).join(", ")}`,
    );
  } finally {
    await adapter.close();
  }
});

test("a call the bridge ran is reported once: the adapter's own completion of it adds nothing", async () => {
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-echo-2", name: "echo", args: { word: "ping" }, status: "running" } } }));
    await fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "echo", arguments: { word: "ping" } }),
    });
    response.write(line({ event: { type: "tool.completed", trace: { id: "call-echo-2", name: "echo", status: "completed", output: "echo:ping" } } }));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const events = collect(agent);
    await agent.execute("go");
    assert.equal(events.filter((event) => event.type === "tool_execution_start").length, 1);
    assert.equal(events.filter((event) => event.type === "tool_execution_end").length, 1);
  } finally {
    await adapter.close();
  }
});

test("a throwing tool is a tool error, not a failed run", async () => {
  const failing = {
    label: "Boom", name: "boom", description: "Always fails.", parameters: Type.Object({}),
    execute: async () => { throw new Error("disk on fire"); },
  };
  let reply: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-boom", name: "boom", args: {}, status: "running" } } }));
    const call = await fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "boom", arguments: {} }),
    });
    reply = await call.json();
    response.end(line({ done: { finalText: "carried on" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ extraTools: [failing as never] }));
    const events = collect(agent);
    const result = await agent.execute("go");
    // The standard error shape the native registry produces, so the model sees the same JSON either way.
    assert.equal(reply.isError, true);
    assert.deepEqual(JSON.parse(reply.text), {
      ok: false, error: { attempts: 1, code: "TOOL_EXECUTION_FAILED", message: "disk on fire", retryable: false },
    });
    assert.equal((events.find((event) => event.type === "tool_execution_end") as any).isError, true);
    assert.equal(result.finalMessages.at(-1)!.content, "carried on");
  } finally {
    await adapter.close();
  }
});

test("the bridge refuses a wrong token, an unknown tool and a malformed body", async () => {
  const statuses: number[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    const post = async (headers: Record<string, string>, payload: string) => (await fetch(body.bridge.url, { method: "POST", headers, body: payload })).status;
    const good = { authorization: `Bearer ${body.bridge.token}` };
    statuses.push(await post({ authorization: "Bearer wrong" }, JSON.stringify({ name: "echo", arguments: {} })));
    statuses.push(await post(good, JSON.stringify({ name: "nope", arguments: {} })));
    statuses.push(await post(good, "{not json"));
    response.writeHead(200);
    response.end(line({ done: { finalText: "" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options()).execute("go");
    assert.deepEqual(statuses, [401, 404, 400]);
  } finally {
    await adapter.close();
  }
});

test("a failed run throws the provider's text so the run can classify it", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.end(
      line({ event: { type: "run.failed", error: "429 rate limit exceeded", errorCode: "rate-limited" } })
      + line({ done: { finalText: "" } }),
    );
  });
  try {
    await assert.rejects(
      createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options()).execute("go"),
      /429 rate limit exceeded/,
    );
  } finally {
    await adapter.close();
  }
});

test("a fixed failure string is supplemented with the class the gateway recorded", async () => {
  // JiuwenSwarm catches the transport exception and reports one fixed string, so
  // the text alone cannot be classified. The gateway served that request and knows
  // what failed: the run appends its class and the request id, which is also what
  // the reader needs to report the failure.
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    // Fail the model request the run makes, then report the fixed string.
    await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` }, body: JSON.stringify({ messages: [] }),
    }).then(r => r.text()).catch(() => undefined);
    response.end(line({ event: { type: "run.failed", error: "interaction round execution failed" } })
      + line({ done: { finalText: "" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({
      adapterUrl: adapter.url,
      modelStreamer: async () => { throw new Error("terminated"); },
    })(options());
    const error = await agent.execute("go").then(() => undefined, (failure: Error) => failure);
    assert.ok(error, "the run must still fail");
    assert.match(error.message, /interaction round execution failed/, "the reported text is kept verbatim");
    assert.match(error.message, /model stream network/, "the recorded class names what failed");
    assert.match(error.message, /gateway request chatcmpl-/, "the failing request is named so it can be reported");
    // The text the reader sees still classifies as the interrupted stream, not the catch-all.
    const { classifyRunFailure } = await import("../run-failure.js");
    assert.equal(classifyRunFailure(error), "stream-dropped");
  } finally {
    await adapter.close();
  }
});

test("a reported failure that names its own cause keeps it, even with gateway evidence", async () => {
  // A run can fail after a model request that the gateway classified, for a reason
  // that has nothing to do with that request. Overwriting a stated cause would send
  // the reader after the wrong thing, so the evidence is only a fallback.
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` }, body: JSON.stringify({ messages: [] }),
    }).then(r => r.text()).catch(() => undefined);
    response.end(line({ event: { type: "run.failed", error: "Model request failed with status 403: forbidden" } })
      + line({ done: { finalText: "" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({
      adapterUrl: adapter.url,
      modelStreamer: async () => { throw new Error("terminated"); },
    })(options());
    const error = await agent.execute("go").then(() => undefined, (failure: Error) => failure);
    assert.ok(error);
    assert.match(error.message, /status 403/, "the stated cause survives");
    assert.doesNotMatch(error.message, /model stream/, "a stated cause is not supplemented");
  } finally {
    await adapter.close();
  }
});

/**
 * The class the adapter put on its own `run.failed`, which the run used to discard.
 *
 * The adapter classifies the failures it catches itself and sends the result as
 * `errorCode`, which the schema requires. Reading it back is the only way a tool or
 * sandbox failure can reach a code of its own: the gateway never saw those requests,
 * so it has no class to append, and the adapter's wording is all that is left.
 */
async function failureOf(reported: unknown, error: string): Promise<Error> {
  const event = reported === undefined
    ? { type: "run.failed", error }
    : { type: "run.failed", error, errorCode: reported };
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.end(line({ event }) + line({ done: { finalText: "" } }));
  });
  try {
    const failure = await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options())
      .execute("go").then(() => undefined, (thrown: Error) => thrown);
    assert.ok(failure, "the run must still fail");
    return failure;
  } finally {
    await adapter.close();
  }
}

test("a reported class reaches the run when the gateway has no record of the failure", async () => {
  // The tool and sandbox path: no model request is in flight, so nothing above can
  // classify the run, and the text is one this build has no vocabulary for. The class
  // the adapter reported is the whole of the evidence.
  const { classifyRunFailure } = await import("../run-failure.js");
  const cases: Array<[string, string]> = [
    ["transport-error", "[181001] model call failed: APIConnectionError: Connection error."],
    ["server-error", "execution failed: upstream overloaded"],
    ["unauthorized", "sandbox rejected the request: access denied by policy"],
    ["rate-limited", "sandbox refused: quota exhausted for this project"],
    ["timeout", "sandbox exceeded its wall clock budget"],
  ];
  for (const [reported, text] of cases) {
    const failure = await failureOf(reported, text);
    assert.equal(classifyRunFailure(failure), reported, `${reported}: ${text}`);
    assert.match(failure.message, new RegExp(`adapter failure ${reported}`), "the class is carried in the text");
    assert.ok(failure.message.startsWith(text), "the reported text is kept verbatim in front of it");
  }
});

test("a class this build cannot name is not carried at all", async () => {
  // `RUN_FAILURE_CODES` has a title and a way out for every value, and the two clients
  // render from it. Passing an unknown class through would reach the card as an empty
  // title, which is worse than the catch-all it degrades to; the text is left alone so
  // the failure reads exactly as the adapter reported it.
  const { classifyRunFailure } = await import("../run-failure.js");
  const unknown = await failureOf("quantum-flux", "sandbox exited unexpectedly");
  assert.equal(unknown.message, "sandbox exited unexpectedly", "no token is appended for an unknown class");
  assert.equal(classifyRunFailure(unknown), "semantic-error");
});

test("the adapter's catch-all is not carried as if it were evidence", async () => {
  // `semantic-error` is what the adapter reports when it recognised nothing either.
  // Appending it would change no code and only lengthen a message the reader has to
  // read, so it stays out of the text.
  const caught = await failureOf("semantic-error", "sandbox exited unexpectedly");
  assert.equal(caught.message, "sandbox exited unexpectedly");
});

test("a run that fails without a reported class behaves as it did before", async () => {
  // The field is required by the schema, but a run can still end on a `done` with a
  // status and never emit `run.failed`. The old path must not change: no token, the
  // reported text, and the catch-all when it names nothing.
  const { classifyRunFailure } = await import("../run-failure.js");
  const bare = await failureOf(undefined, "interaction round execution failed");
  assert.equal(bare.message, "interaction round execution failed");
  assert.equal(classifyRunFailure(bare), "semantic-error");
  // And a message that names its own cause keeps deciding, with nothing appended.
  const named = await failureOf("transport-error", "Model request failed with status 403: forbidden");
  assert.doesNotMatch(named.message, /adapter failure/, "a stated cause is not supplemented");
  assert.equal(classifyRunFailure(named), "unauthorized");
});

test("a class in the text does not outrank what the text itself names", async () => {
  // Both signals are computed from the same sentence. When the sentence names a cause,
  // that is the more specific answer; the reported class is only a fallback for the
  // vocabulary this build lacks.
  const { classifyRunFailure } = await import("../run-failure.js");
  const failure = await failureOf("semantic-error", "429 rate limit exceeded");
  assert.equal(classifyRunFailure(failure), "rate-limited");
  assert.equal(
    classifyRunFailure(new Error("interaction round execution failed; adapter failure semantic-error")),
    "semantic-error",
    "the catch-all token changes nothing when it is the only evidence",
  );
});

test("a model stream failure still reports the stream, not the reported class", async () => {
  // A run that ends on a model stream has a class from the gateway, which names the
  // request that failed. That is more specific than the adapter's own guess, so the
  // reported class must not pre-empt it — even when the adapter filled the field in.
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` }, body: JSON.stringify({ messages: [] }),
    }).then(r => r.text()).catch(() => undefined);
    response.end(
      line({ event: { type: "run.failed", error: "interaction round execution failed", errorCode: "server-error" } })
      + line({ done: { finalText: "" } }),
    );
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({
      adapterUrl: adapter.url,
      modelStreamer: async () => { throw new Error("terminated"); },
    })(options());
    const error = await agent.execute("go").then(() => undefined, (failure: Error) => failure);
    assert.ok(error);
    assert.match(error.message, /model stream network/, "the gateway's class is the one carried");
    assert.doesNotMatch(error.message, /adapter failure/, "the reported class is not appended as well");
    const { classifyRunFailure } = await import("../run-failure.js");
    assert.equal(classifyRunFailure(error), "stream-dropped");
  } finally {
    await adapter.close();
  }
});

test("a gateway-recorded content-policy 403 is carried as its own failure", async () => {
  // The provider refused the request for an input image its moderation flagged.
  // JiuwenSwarm only reports the fixed string, so the gateway's content-policy
  // record must travel in the appended hint; otherwise the 403 reads as an auth
  // failure and sends the reader to re-sign in.
  const detail = 'Model request failed with status 403: {"error":{"message":"Input image may contain sensitive information. Modify the request and try again.","type":"permission_error","code":"403"}}';
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` }, body: JSON.stringify({ messages: [] }),
    }).then(r => r.text()).catch(() => undefined);
    response.end(line({ event: { type: "run.failed", error: "interaction round execution failed" } })
      + line({ done: { finalText: "" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({
      adapterUrl: adapter.url,
      modelStreamer: async () => { throw new ModelRequestError(detail, 403); },
    })(options());
    const error = await agent.execute("go").then(() => undefined, (failure: Error) => failure);
    assert.ok(error);
    assert.match(error.message, /http status 403; content policy rejection/);
    const { classifyRunFailure } = await import("../run-failure.js");
    assert.equal(classifyRunFailure(error), "content-policy");
  } finally {
    await adapter.close();
  }
});

test("an adapter that refuses the run is reported with its status", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(401);
    response.end("unauthorized");
  });
  try {
    await assert.rejects(
      createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options()).execute("go"),
      /adapter refused the run: HTTP 401 unauthorized/,
    );
  } finally {
    await adapter.close();
  }
});

test("abort cancels the run and drops the connection so the adapter stops it", { timeout: 5_000 }, async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "agent.phase", phase: "thinking", turn: 1 } }));
    // never ends
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const running = agent.execute("go");
    while (!adapter.requests.length) await new Promise((resolve) => setTimeout(resolve, 10));
    agent.abort();
    await assert.rejects(running, /Agent run cancelled/);
    for (let i = 0; i < 50 && !adapter.aborted(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(adapter.aborted(), true);
  } finally {
    await adapter.close();
  }
});

test("the run timeout aborts a stuck run and says it timed out, as the built-in loop does", async () => {
  const adapter = await fakeAdapter((_request, response) => { response.writeHead(200); response.write(""); });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ runTimeoutMs: 50 }));
    await assert.rejects(agent.execute("go"), /Agent run timeout: gateway turn exceeded 50 ms/);
  } finally {
    await adapter.close();
  }
});

test("a run with no progress for its idle timeout stops with the idle timeout's message", async (context) => {
  const adapter = await fakeAdapter((_request, response) => { response.writeHead(200); response.write(""); });
  const diagnostics: string[] = [];
  context.mock.method(console, "info", (line: string) => { if (line.startsWith("[gateway-progress]")) diagnostics.push(line); });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ runIdleTimeoutMs: 60 } as never));
    await assert.rejects(agent.execute("go"), /Agent run stalled: no gateway progress for 60 ms/);
    const expired = diagnostics.map((line) => JSON.parse(line.slice("[gateway-progress] ".length)))
      .find((entry) => entry.phase === "idle_deadline_expired");
    assert.equal(expired?.lastProgressSource, "run_started");
    assert.deepEqual(expired?.activeModelRequests, []);
  } finally {
    await adapter.close();
  }
});

test("the idle timeout stalls a run with no gateway progress, with the wording services/api/src/timeouts classifies", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "agent.phase", phase: "thinking", turn: 1 } }));
    // No further line, ever: the adapter/JiuwenSwarm went quiet mid-run.
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ runIdleTimeoutMs: 50 }));
    await assert.rejects(agent.execute("go"), /Agent run stalled: no gateway progress for 50 ms/);
  } finally {
    await adapter.close();
  }
});

test("an unexpected generic Swarm question is shown in chat without leaving the run open", async () => {
  const question = "Which timeout?\n- Idle timeout\n- Whole-turn timeout";
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "user_input.required", turn: 1, request: { id: "q1", question } } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const events = collect(agent);
    const result = await Promise.race([
      agent.execute("Change the timeout"),
      delay(1_000).then(() => { throw new Error("The run kept waiting on the question"); }),
    ]);
    assert.equal(result.finalMessages.at(-1)?.content, question);
    const updates = events.filter(event => event.type === "message_update");
    assert.deepEqual(updates.map(event => event.assistantMessageEvent.type === "text_delta" && event.assistantMessageEvent.delta),
      [question]);
  } finally { await adapter.close(); }
});

test("a JiuwenSwarm approval question pauses the idle clock: a human answer slower than the idle timeout still completes the run", async () => {
  const adapter = await fakeAdapter(async ({ body }, response) => {
    if (body.decision) { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); return; }
    response.writeHead(200);
    response.write(line({ event: { type: "permission.required", request: { id: "q1", resource: "run_shell: rm -rf out", summary: "run_shell", toolCallId: "q1" } } }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const requestApproval = async () => {
      await new Promise((resolve) => setTimeout(resolve, 120)); // longer than runIdleTimeoutMs below
      return "allow_matching" as const;
    };
    const deadlinePauses: boolean[] = [];
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({
      requestApproval, runIdleTimeoutMs: 50,
      onIdleDeadlinePaused: (paused: boolean) => { deadlinePauses.push(paused); },
    } as never));
    const result = await agent.execute("go");
    assert.equal(result.finalMessages.at(-1)?.content, "ok");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(deadlinePauses, [true, false]);
  } finally {
    await adapter.close();
  }
});

test("a handle runs once", async () => {
  const adapter = await fakeAdapter((_request, response) => { response.writeHead(200); response.end(line({ done: { finalText: "" } })); });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    await agent.execute("a");
    await assert.rejects(agent.execute("b"), /already been executed/);
  } finally {
    await adapter.close();
  }
});

test("approval transport failure retries the same decision without stopping the run", async () => {
  let main: ServerResponse | undefined;
  let attempts = 0;
  const adapter = await fakeAdapter(({ body }, response) => {
    if (body.decision) {
      response.writeHead(200); response.end("{}");
      main!.end(line({ done: { finalText: "recovered" } }));
      return;
    }
    main = response;
    response.writeHead(200);
    response.write(line({ event: { type: "permission.required", request: { id: "q-retry", resource: "run_shell" } } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url,
      fetch: async (input, init) => {
        if (String(input).includes("/agent/approvals/") && ++attempts === 1) throw new TypeError("fetch failed");
        return fetch(input, init);
      },
    })(options({ requestApproval: async () => "allow", runIdleTimeoutMs: 5_000 } as never));
    const result = await agent.execute("go");
    assert.equal(result.finalMessages.at(-1)?.content, "recovered");
    assert.equal(attempts, 2);
  } finally { await adapter.close(); }
});

test("approval delivery failure terminates with a concrete error instead of an idle timeout", async () => {
  const adapter = await fakeAdapter(({ body }, response) => {
    if (body.decision) { response.writeHead(502); response.end("{}"); return; }
    response.writeHead(200);
    response.write(line({ event: { type: "permission.required", request: { id: "q1", resource: "run_shell" } } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({
      requestApproval: async () => "allow", runIdleTimeoutMs: 5_000,
    } as never));
    await assert.rejects(agent.execute("go"), /approval delivery failed/);
  } finally { await adapter.close(); }
});

test("approval HTTP delivery remains an external wait after the human has answered", async () => {
  let main: ServerResponse | undefined;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    if (body.decision) {
      await new Promise((resolve) => setTimeout(resolve, 180));
      response.writeHead(200); response.end("{}");
      main!.end(line({ done: { finalText: "resumed" } }));
      return;
    }
    main = response;
    response.writeHead(200);
    response.write(line({ event: { type: "permission.required", request: { id: "q1", resource: "run_shell" } } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({
      requestApproval: async () => "allow", runIdleTimeoutMs: 80,
    } as never));
    assert.equal((await agent.execute("go")).finalMessages.at(-1)?.content, "resumed");
  } finally { await adapter.close(); }
});

test("the executor is chosen by SCIENCE_AGENT_EXECUTOR and needs the adapter URL", () => {
  assert.equal(jiuwenSwarmConfigFromEnv({}), undefined);
  assert.equal(jiuwenSwarmConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "native" }), undefined);
  assert.throws(() => jiuwenSwarmConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }), /SCIENCE_AGENT_ADAPTER_URL/);
  assert.deepEqual(
    jiuwenSwarmConfigFromEnv({
      SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: "http://127.0.0.1:4310/", SCIENCE_AGENT_ADAPTER_TOKEN: "t",
    }),
    { adapterUrl: "http://127.0.0.1:4310", adapterToken: "t", subagents: "task", webTools: "ours" },
  );
});

test("a tool is not run until the adapter has reported the model's call, so the response comes first", async () => {
  const order: string[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    // JiuwenSwarm's MCP call arrives *before* the adapter's report of the same call ...
    const call = fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "echo", arguments: { word: "late" } }),
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // ... which then reports the model call's (empty) response and the call itself.
    response.write(line({ event: { type: "agent.phase", phase: "thinking", turn: 1 } }));
    response.write(line({ event: { type: "assistant.response.started", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "assistant.response.settled", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "tool.started", trace: { id: "call-late", name: "echo", args: { word: "late" }, status: "running" } } }));
    await call;
    response.end(line({ done: { finalText: "" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    agent.subscribe((event) => order.push(event.type));
    await agent.execute("go");
    assert.deepEqual(order, ["response_start", "response_settled", "tool_execution_start", "tool_execution_end"]);
  } finally {
    await adapter.close();
  }
});

test("closing one bridge request cancels its running tool instead of leaving an orphan", async () => {
  let toolStarted!: () => void;
  const started = new Promise<void>((resolve) => { toolStarted = resolve; });
  let toolAborted = false;
  const slow = {
    label: "Slow", name: "slow", description: "Wait until cancelled.", parameters: Type.Object({}),
    execute: async (_id: string, _params: unknown, signal: AbortSignal) => {
      toolStarted();
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => {
        toolAborted = true;
        reject(signal.reason);
      }, { once: true }));
      return { content: [{ type: "text" as const, text: "unreachable" }] };
    },
  };
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-slow", name: "slow", args: {}, status: "running" } } }));
    const controller = new AbortController();
    const call = fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` }, body: JSON.stringify({ name: "slow", arguments: {} }),
      signal: controller.signal,
    }).catch(() => undefined);
    await started;
    controller.abort();
    await call;
    for (let i = 0; i < 50 && !toolAborted; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    response.end(line({ done: { finalText: "continued" } }));
  });
  try {
    const result = await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ extraTools: [slow as never] })).execute("go");
    assert.equal(toolAborted, true);
    assert.equal(result.finalMessages.at(-1)?.content, "continued");
  } finally {
    await adapter.close();
  }
});

test("two calls to the same tool with different arguments are matched to their own model call ids", async () => {
  const started: Array<{ id: string; word: string }> = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    for (const [id, word] of [["call-a", "one"], ["call-b", "two"]]) {
      response.write(line({ event: { type: "tool.started", trace: { id, name: "echo", args: { word }, status: "running" } } }));
    }
    // JiuwenSwarm may call them in either order.
    await Promise.all(["two", "one"].map((word) => fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "echo", arguments: { word } }),
    })));
    response.end(line({ done: { finalText: "" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    agent.subscribe((event) => {
      if (event.type === "tool_execution_start") started.push({ id: event.toolCallId, word: String((event.args as { word: string }).word) });
    });
    await agent.execute("go");
    assert.deepEqual(started.sort((a, b) => a.word.localeCompare(b.word)), [{ id: "call-a", word: "one" }, { id: "call-b", word: "two" }]);
  } finally {
    await adapter.close();
  }
});

test("a bridge call with extra arguments claims its own announcement instead of an earlier subset call", async () => {
  const started: Array<{ args: Record<string, unknown>; id: string }> = [];
  const probe = {
    label: "Probe", name: "probe", description: "Answers with the arguments it ran with.",
    parameters: Type.Object({ path: Type.String(), limit: Type.Number(), offset: Type.Optional(Type.Number()) }),
    execute: async (_id: string, params: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(params) }] }),
  };
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-head", name: "probe", args: { path: "p", limit: 1 }, status: "running" } } }));
    response.write(line({ event: { type: "tool.started", trace: { id: "call-tail", name: "probe", args: { path: "p", offset: 3, limit: 1 }, status: "running" } } }));
    const call = (args: Record<string, unknown>) => fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "probe", arguments: args }),
    }).then(async (reply) => ({ status: reply.status, body: await reply.json() as { isError: boolean; text: string } }));
    // The superset call reaches the bridge first: it must claim call-tail, not call-head.
    const tail = await call({ path: "p", offset: 3, limit: 1 });
    const head = await call({ path: "p", limit: 1 });
    assert.equal(tail.status, 200);
    assert.equal(head.status, 200);
    assert.deepEqual(JSON.parse(tail.body.text), { path: "p", offset: 3, limit: 1 });
    assert.deepEqual(JSON.parse(head.body.text), { path: "p", limit: 1 });
    response.end(line({ done: { finalText: "" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, toolAnnouncementTimeoutMs: 1000 } as never)(
      options({ extraTools: [probe as never] }));
    agent.subscribe((event) => {
      if (event.type === "tool_execution_start") started.push({ args: event.args as Record<string, unknown>, id: event.toolCallId });
    });
    await agent.execute("go");
    assert.deepEqual(started.sort((left, right) => left.id.localeCompare(right.id)), [
      { args: { path: "p", limit: 1 }, id: "call-head" },
      { args: { path: "p", offset: 3, limit: 1 }, id: "call-tail" },
    ]);
  } finally { await adapter.close(); }
});

test("an exact bridge match requires the same keys when an announced empty container is omitted", async () => {
  const started: Array<{ args: Record<string, unknown>; id: string }> = [];
  const probe = {
    label: "Probe", name: "probe", description: "Answers with the arguments it ran with.",
    parameters: Type.Object({
      word: Type.String(),
      list: Type.Optional(Type.Array(Type.String())),
      extra: Type.Optional(Type.Number()),
    }),
    execute: async (_id: string, params: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(params) }] }),
  };
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-empty", name: "probe", args: { word: "a", list: [] }, status: "running" } } }));
    response.write(line({ event: { type: "tool.started", trace: { id: "call-extra", name: "probe", args: { word: "a", extra: 7200 }, status: "running" } } }));
    const call = (args: Record<string, unknown>) => fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "probe", arguments: args }),
    }).then(async (reply) => ({ status: reply.status, body: await reply.json() as { isError: boolean; text: string } }));
    // The request with a different optional key reaches the bridge first: the empty container
    // dropped from call-empty must not make this request an exact match for call-empty.
    const extra = await call({ word: "a", extra: 7200 });
    const empty = await call({ word: "a" });
    assert.equal(extra.status, 200);
    assert.equal(empty.status, 200);
    assert.deepEqual(JSON.parse(extra.body.text), { word: "a", extra: 7200 });
    assert.deepEqual(JSON.parse(empty.body.text), { word: "a", list: [] });
    response.end(line({ done: { finalText: "" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, toolAnnouncementTimeoutMs: 1000 } as never)(
      options({ extraTools: [probe as never] }));
    agent.subscribe((event) => {
      if (event.type === "tool_execution_start") started.push({ args: event.args as Record<string, unknown>, id: event.toolCallId });
    });
    await agent.execute("go");
    assert.deepEqual(started.sort((left, right) => left.id.localeCompare(right.id)), [
      { args: { word: "a", list: [] }, id: "call-empty" },
      { args: { word: "a", extra: 7200 }, id: "call-extra" },
    ]);
  } finally { await adapter.close(); }
});

test("an unannounced duplicate of a dispatched call is refused instead of running twice", async () => {
  let executions = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  const probe = {
    label: "Probe", name: "probe", description: "One controlled execution.", parameters: Type.Object({ word: Type.String() }),
    execute: async () => {
      executions += 1;
      notifyStarted();
      await gate;
      return { content: [{ type: "text" as const, text: "ran once" }] };
    },
  };
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const call = () => fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "probe", arguments: { word: "same" } }),
    });
    const first = call();
    await started;
    const duplicate = await call();
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await duplicate.json(), { error: "duplicate call already dispatched" });
    release();
    const firstReply = await first;
    assert.equal(firstReply.status, 200);
    assert.deepEqual(await firstReply.json(), { text: "ran once", isError: false });
    const late = await call();
    assert.equal(late.status, 409);
    response.end(line({ done: { finalText: "" } }));
  });
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, toolAnnouncementTimeoutMs: 100 } as never)(
      options({ extraTools: [probe as never] }));
    const events = collect(agent);
    await agent.execute("go");
    assert.equal(executions, 1);
    assert.equal(events.filter((event) => event.type === "tool_execution_start" && event.toolName === "probe").length, 1);
  } finally {
    console.warn = warn;
    await adapter.close();
  }
});

test("the run leaves the model-facing transcript of its tool round, as the native agent does", async () => {
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "assistant.response.started", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "assistant.response.settled", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "tool.started", trace: { id: "call-1", name: "echo", input: "{\"word\": \"hi\"}", args: { word: "hi" }, status: "running" } } }));
    await fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "echo", arguments: { word: "hi" } }),
    });
    response.write(line({ event: { type: "assistant.response.started", responseId: "r2", turn: 2 } }));
    response.write(line({ event: { type: "assistant.delta", delta: "It said hi.", responseId: "r2" } }));
    response.write(line({ event: { type: "assistant.response.settled", responseId: "r2", turn: 2 } }));
    response.end(line({ done: { finalText: "It said hi." } }));
  });
  try {
    const result = await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options()).execute("say hi");
    assert.deepEqual(result.finalMessages, [
      { role: "user", content: "say hi" },
      { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "echo", arguments: "{\"word\":\"hi\"}" } }] },
      { role: "tool", tool_call_id: "call-1", name: "echo", content: "echo:hi" },
      { role: "assistant", content: "It said hi." },
    ]);
  } finally {
    await adapter.close();
  }
});

test("a tool nobody reported still runs (under a generated id) instead of hanging the run", async () => {
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const call = await fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "echo", arguments: { word: "orphan" } }),
    });
    assert.equal(call.status, 200);
    response.end(line({ done: { finalText: "" } }));
  });
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, toolAnnouncementTimeoutMs: 200 } as never)(options());
    const events = collect(agent);
    await agent.execute("go");
    assert.equal(events.some((event) => event.type === "tool_execution_end"), true);
  } finally {
    console.warn = warn;
    await adapter.close();
  }
});

test("the tool runs with the model's own arguments even though JiuwenSwarm added defaults and dropped empties", async () => {
  const seen: unknown[] = [];
  const probe = {
    label: "Probe", name: "probe", description: "Records what it was called with.",
    parameters: Type.Object({ word: Type.String(), extra: Type.Optional(Type.Number()), list: Type.Optional(Type.Array(Type.String())) }),
    execute: async (_id: string, params: unknown) => { seen.push(params); return { content: [{ type: "text" as const, text: "ok" }] }; },
  };
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    // the model sent {word, list: []}; JiuwenSwarm calls the tool with {word, extra: 7200} (default added, empty list dropped)
    response.write(line({ event: { type: "tool.started", trace: { id: "call-p", name: "probe", args: { word: "w", list: [] }, status: "running" } } }));
    await fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "probe", arguments: { word: "w", extra: 7200 } }),
    });
    response.end(line({ done: { finalText: "" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ extraTools: [probe as never] }));
    const events = collect(agent);
    await agent.execute("go");
    assert.deepEqual(seen, [{ word: "w", list: [] }]);
    const start = events.find((event) => event.type === "tool_execution_start") as { args: unknown; toolCallId: string };
    assert.deepEqual(start.args, { word: "w", list: [] });
    assert.equal(start.toolCallId, "call-p");
  } finally {
    await adapter.close();
  }
});

test("tool details in the run's events are sanitised and bounded like the native agent's", async () => {
  const leaky = {
    label: "Leaky", name: "leaky", description: "Returns details with a secret and a payload.", parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text" as const, text: "done" }], details: { apiKey: "sk-secret-value", stdout: "fine", note: "kept" } }),
  };
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-l", name: "leaky", args: {}, status: "running" } } }));
    await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` }, body: JSON.stringify({ name: "leaky", arguments: {} }) });
    response.end(line({ done: { finalText: "" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ extraTools: [leaky as never] }));
    const events = collect(agent);
    await agent.execute("go");
    const end = events.find((event) => event.type === "tool_execution_end") as { result: { details: Record<string, unknown> } };
    assert.equal(end.result.details.apiKey, "[redacted]", "secrets are redacted before they reach a run event");
    assert.equal(end.result.details.stdout, "[omitted]", "payload fields are left out of run events");
    assert.equal((end.result.details.__detailsBoundary as { omittedPayloadFields: boolean }).omittedPayloadFields, true);
  } finally {
    await adapter.close();
  }
});

test("deferred tools are registered for execution and become callable after tool_search", async () => {
  const bulky = {
    label: "Bulky", name: "mcp__custom-1__bulky", description: "A deferred MCP tool.", deferred: true,
    parameters: Type.Object({ text: Type.String() }),
    execute: async (_id: string, params: { text: string }) => ({ content: [{ type: "text" as const, text: `bulky:${params.text}` }] }),
  };
  let offered: string[] = [];
  let direct: any;
  let searched: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    offered = body.tools.map((tool: { name: string }) => tool.name);
    response.writeHead(200);
    const call = (name: string, args: unknown) => fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` }, body: JSON.stringify({ name, arguments: args }),
    }).then((reply) => reply.json());
    response.write(line({ event: { type: "tool.started", trace: { id: "c-search", name: "tool_search", args: { query: "select:mcp__custom-1__bulky" }, status: "running" } } }));
    searched = await call("tool_search", { query: "select:mcp__custom-1__bulky" });
    response.write(line({ event: { type: "tool.started", trace: { id: "c-bulky", name: "mcp__custom-1__bulky", args: { text: "hi" }, status: "running" } } }));
    direct = await call("mcp__custom-1__bulky", { text: "hi" });
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ extraTools: [bulky as never] }));
    await agent.execute("use it");
    assert.ok(offered.includes("mcp__custom-1__bulky"), `offered: ${offered.join(", ")}`);
    assert.ok(offered.includes("tool_search"));
    assert.equal(searched.isError, false, searched.text);
    assert.match(searched.text, /mcp__custom-1__bulky/);
    assert.deepEqual(direct, { text: "bulky:hi", isError: false });
  } finally {
    await adapter.close();
  }
});

test("tool_search is registered before executor-owned tools are discovered", async () => {
  let offered: string[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    offered = body.tools.map((tool: { name: string }) => tool.name);
    response.writeHead(200);
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options()).execute("go");
    assert.ok(offered.includes("tool_search"), offered.join(", "));
  } finally {
    await adapter.close();
  }
});

test("the model is offered the tools an Agent's instructions name first, and only for that Agent", async () => {
  const unused = async (): Promise<never> => { throw new Error("this test only assembles tools"); };
  // What the run entry gives a report-writer: the citation-chain instructions and the graph callbacks they use.
  const reportWriter = { memoryGraphEnabled: true, queryGraph: unused, declareEvidence: unused, declareClaim: unused };
  const byPolicy = {
    label: "Probe", name: "paper_probe", description: "Probe a family the shared policy defers.",
    parameters: Type.Object({}), execute: unused,
  };
  const byFlag = {
    deferred: true, label: "Probe", name: "probe_deferred", description: "Probe a tool that defers itself.",
    parameters: Type.Object({}), execute: unused,
  };
  // JiuwenSwarm holds every registered tool and names them all in its model request; this run's model
  // gateway decides what the model may see on the first turn.
  const offeredToModel = async (extra: Partial<NativeAgentOptions>) => {
    let names: string[] = [];
    const adapter = await fakeAdapter(async ({ body }, response) => {
      response.writeHead(200);
      await fetch(`${body.model.baseUrl}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
        // The SDK's own request shape: every tool it holds, as a function declaration.
        body: JSON.stringify({ messages: [{ role: "user", content: "go" }],
          tools: body.tools.map((tool: { name: string; description: string; inputSchema: unknown }) =>
            ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })) }),
      });
      response.end(line({ done: { finalText: "ok" } }));
    });
    try {
      await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: async (_endpoint, _systemPrompt, _history, tools) => {
        names = tools.map((tool) => tool.name);
        return { assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [] };
      } })(options({ ...reportWriter, extraTools: [byPolicy, byFlag] as never, ...extra })).execute("go");
      return names;
    } finally { await adapter.close(); }
  };
  // The tools the citation-chain instructions name by name; the shared policy keeps them behind discovery.
  const cited = ["query_graph", "declare_evidence", "declare_claim", "declare_claims_batch"];
  const report = await offeredToModel({ eagerToolNames: new Set([...cited, byFlag.name]) });
  const unlisted = await offeredToModel({});
  for (const name of cited) {
    assert.ok(report.includes(name), `${name} is on the report-writer's first turn: ${report.join(", ")}`);
    assert.equal(unlisted.includes(name), false, `${name} stays behind tool_search for an Agent without the list`);
  }
  // Discovery stays offered, and only the listed names move: the rest of the policy and a tool that defers itself stay behind it.
  for (const names of [report, unlisted]) {
    assert.ok(names.includes("tool_search"));
    assert.equal(names.includes(byPolicy.name), false);
    assert.equal(names.includes(byFlag.name), false);
  }
});

test("the tools offered are exactly the native registry's, every one with its own schema plus tool and skill discovery", async () => {
  const planStore = { latest: async () => undefined, update: async () => ({ id: "p", steps: [] }) as never };
  const deferredTool = {
    label: "D", name: "mcp__custom-2__d", description: "deferred", deferred: true,
    parameters: Type.Object({ q: Type.String() }), execute: async () => ({ content: [{ type: "text" as const, text: "" }] }),
  };
  const opts = options({ planStore: planStore as never, extraTools: [deferredTool as never] });
  const durable = new DurableContextStore({ history: [] });
  const plugins = await startPluginScope(opts, durable, new AbortController().signal);
  const registry = createToolRegistry(opts, plugins, durable);
  const expected = new Map(registry.values().map((tool) => [tool.name, tool]));
  await plugins.dispose();
  let offered: Array<{ name: string; inputSchema: unknown }> = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    offered = body.tools;
    response.writeHead(200);
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, planning: "update_plan" })(opts).execute("go");
    const names = offered.map((tool) => tool.name).sort();
    assert.deepEqual(names, [...expected.keys(), "tool_search"].sort());
    for (const tool of offered) {
      if (tool.name === "tool_search") continue;
      assert.deepEqual(tool.inputSchema, JSON.parse(JSON.stringify(expected.get(tool.name)!.parameters)), `schema of ${tool.name}`);
    }
    assert.ok(names.includes("update_plan"), "a plugin's tool is among them");
    assert.ok(names.includes("mcp__custom-2__d"), "and so is a deferred one");
  } finally {
    await adapter.close();
  }
});

/** Tools that log when they start and end, so overlap is visible. */
function timedTools(log: string[], concurrencySafe: boolean) {
  const make = (name: string, ms: number) => ({
    label: name, name, description: name, parameters: Type.Object({}),
    ...(concurrencySafe ? { isConcurrencySafe: () => true } : {}),
    execute: async () => {
      log.push(`${name}:start`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      log.push(`${name}:end`);
      return { content: [{ type: "text" as const, text: name }] };
    },
  });
  return [make("slow_a", 60), make("fast_b", 5)];
}

/** One model response with two tool calls; JiuwenSwarm calls them side by side, the second one first. */
async function respondWithTwoCalls(calls: Array<{ args?: unknown; name: string }>, script?: { reverse?: boolean }) {
  return await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "assistant.response.started", responseId: "r1", turn: 1 } }));
    calls.forEach((call, index) => response.write(line({ event: { type: "tool.started", trace: { id: `c${index + 1}`, name: call.name, args: call.args ?? {}, status: "running" } } })));
    const send = (call: { args?: unknown; name: string }) => fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` }, body: JSON.stringify({ name: call.name, arguments: call.args ?? {} }),
    }).then((reply) => reply.json());
    await Promise.all((script?.reverse === false ? calls : [...calls].reverse()).map(send));
    response.end(line({ done: { finalText: "ok" } }));
  });
}

test("tools not declared concurrency-safe run one at a time, in the order the model called them", async () => {
  const log: string[] = [];
  const adapter = await respondWithTwoCalls([{ name: "slow_a" }, { name: "fast_b" }]);
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ extraTools: timedTools(log, false) as never })).execute("go");
    assert.deepEqual(log, ["slow_a:start", "slow_a:end", "fast_b:start", "fast_b:end"]);
  } finally {
    await adapter.close();
  }
});

test("tools declared concurrency-safe may overlap", async () => {
  const log: string[] = [];
  const adapter = await respondWithTwoCalls([{ name: "slow_a" }, { name: "fast_b" }]);
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ extraTools: timedTools(log, true) as never })).execute("go");
    assert.equal(log.indexOf("fast_b:end") < log.indexOf("slow_a:end"), true, log.join(" "));
  } finally {
    await adapter.close();
  }
});

test("two update_plan calls in one response: the earlier one is superseded, as in the native loop", async () => {
  const updates: unknown[] = [];
  const planStore = { latest: async () => undefined, update: async (input: unknown) => { updates.push(input); return { id: "p", steps: [] } as never; } };
  const first = { plan: [{ step: "first", status: "pending" }] };
  const second = { plan: [{ step: "second", status: "pending" }] };
  // update_plan is a core tool here, so no discovery turn precedes the two calls.
  const adapter = await respondWithTwoCalls([{ name: "update_plan", args: first }, { name: "update_plan", args: second }]);
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, planning: "update_plan" })(options({ planStore: planStore as never })).execute("plan");
    assert.deepEqual(updates, [{ plan: [{ status: "pending", step: "second" }] }]);
  } finally {
    await adapter.close();
  }
});

test("an earlier call that never reaches the bridge does not hold up the later one for ever", async () => {
  const log: string[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "assistant.response.started", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "tool.started", trace: { id: "c1", name: "slow_a", args: {}, status: "running" } } }));
    response.write(line({ event: { type: "tool.started", trace: { id: "c2", name: "fast_b", args: {}, status: "running" } } }));
    await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` }, body: JSON.stringify({ name: "fast_b", arguments: {} }) });
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, toolAnnouncementTimeoutMs: 100 })(options({ extraTools: timedTools(log, false) as never })).execute("go");
    assert.deepEqual(log, ["fast_b:start", "fast_b:end"]);
  } finally {
    await adapter.close();
  }
});

test("the run's timeout is passed on as the longest a single tool call may take", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    sent = body;
    response.writeHead(200);
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ runTimeoutMs: 90_000 })).execute("go");
    assert.equal(sent.toolTimeoutSeconds, 90);
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options()).execute("go");
    assert.equal("toolTimeoutSeconds" in sent, false);
  } finally {
    await adapter.close();
  }
});

test("a run names the JiuwenSwarm session that holds its agent's conversation", async () => {
  const sent: any[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    sent.push(body);
    response.writeHead(200);
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const factory = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url });
    const base = options();
    await factory({ ...base, versioning: { agentId: "main:thread-1" } as never }).execute("a");
    await factory({ ...base, versioning: { agentId: "subagent:Sub Agent/7" } as never }).execute("b");
    assert.equal(sent[0].sessionKey, "session-1", "the main agent's conversation is the session's own");
    assert.equal(sent[1].sessionKey, "session-1--subagent-Sub-Agent-7");
  } finally {
    await adapter.close();
  }
});

test("session keys: a run without an agent id is the main agent", () => {
  assert.equal(jiuwenSwarmSessionKey({ sessionId: "s" } as never), "s");
});

function planRecorder() {
  const updates: Array<{ input: any; toolCallId: string }> = [];
  const store = { latest: async () => undefined, update: async (input: unknown, toolCallId: string) => { updates.push({ input, toolCallId }); return { id: "p", steps: [] } as never; } };
  return { store, updates };
}

test("by default the model plans with JiuwenSwarm's todo tools, not our update_plan", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ planStore: planRecorder().store as never })).execute("go");
    assert.deepEqual(sent.nativeTools, ["todo_create", "todo_modify", "todo_list", "todo_get"]);
    assert.equal(sent.tools.some((tool: { name: string }) => tool.name === "update_plan"), false);
    assert.equal(sent.hiddenJiuwenSwarmTools.includes("todo_create"), false);
    assert.match(sent.systemPrompt, /keep a task list with todo_create and todo_modify/);
    assert.doesNotMatch(sent.systemPrompt, /select:todo_create/);
  } finally {
    await adapter.close();
  }
});

test("planning can be switched back to our update_plan, and then JiuwenSwarm's todo tools are not offered", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, planning: "update_plan" })(options({ planStore: planRecorder().store as never })).execute("go");
    assert.ok(sent.tools.some((tool: { name: string }) => tool.name === "update_plan"));
    assert.equal("nativeTools" in sent, false);
  } finally {
    await adapter.close();
  }
});

test("a run with no plan store offers no plan tool of either kind", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options()).execute("go");
    assert.equal("nativeTools" in sent, false);
    assert.equal(sent.tools.some((tool: { name: string }) => tool.name === "update_plan"), false);
    // Not merely unlisted: with all of JiuwenSwarm's tools offered, its todo tools are hidden (a Plan plugin switched off).
    assert.ok(["todo_create", "todo_modify", "todo_list", "todo_get"].every((name) => sent.hiddenJiuwenSwarmTools.includes(name)));
  } finally {
    await adapter.close();
  }
});

test("in todo planning JiuwenSwarm's todo tools replace update_plan, and its todo list is recorded as the plan", async () => {
  const { store, updates } = planRecorder();
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    sent = body;
    response.writeHead(200);
    // The adapter's report of a JiuwenSwarm-run tool: it starts, its list changes, it completes.
    response.write(line({ event: { type: "tool.started", trace: { id: "call-todo", name: "todo_create", args: { tasks: [{ id: "a", content: "Step A" }] }, status: "running" } } }));
    response.write(line({ event: { type: "plan.updated", items: [
      { id: "a", content: "Step A", status: "in_progress" }, { id: "b", content: "Step B", status: "pending" },
      { id: "c", content: "Dropped", status: "cancelled" }, { id: "d", content: "  ", status: "pending" }] } }));
    response.write(line({ event: { type: "tool.completed", trace: { id: "call-todo", name: "todo_create", args: {}, status: "completed", output: "created 2" } } }));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ planStore: store as never }));
    const events = collect(agent);
    const result = await agent.execute("plan it");
    assert.deepEqual(sent.nativeTools, ["todo_create", "todo_modify", "todo_list", "todo_get"]);
    assert.equal(sent.tools.some((tool: { name: string }) => tool.name === "update_plan"), false, "the model is not also given our tool");
    assert.deepEqual(updates, [{ input: { plan: [{ step: "Step A", status: "in_progress" }, { step: "Step B", status: "pending" }] }, toolCallId: "call-todo" }]);
    const start = events.find((event) => event.type === "tool_execution_start") as any;
    const end = events.find((event) => event.type === "tool_execution_end") as any;
    assert.equal(start.toolName, "todo_create");
    assert.equal(end.result.content[0].text, "created 2");
    // The tool round is in the run's saved transcript, as for any tool.
    const messages = result.finalMessages as any[];
    assert.equal(messages.some((message) => message.role === "assistant" && message.tool_calls?.[0]?.id === "call-todo"), true);
    assert.equal(messages.some((message) => message.role === "tool" && message.tool_call_id === "call-todo" && message.content === "created 2"), true);
  } finally {
    await adapter.close();
  }
});

test("a JiuwenSwarm-run tool does not hold up the calls behind it at the bridge", async () => {
  const log: string[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "assistant.response.started", responseId: "r1", turn: 1 } }));
    response.write(line({ event: { type: "tool.started", trace: { id: "n1", name: "todo_create", args: {}, status: "running" } } }));
    response.write(line({ event: { type: "tool.started", trace: { id: "c1", name: "slow_a", args: {}, status: "running" } } }));
    await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` }, body: JSON.stringify({ name: "slow_a", arguments: {} }) });
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const started = Date.now();
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, planning: "todo", toolAnnouncementTimeoutMs: 2_000 })(
      options({ extraTools: timedTools(log, false) as never, planStore: planRecorder().store as never })).execute("go");
    assert.deepEqual(log, ["slow_a:start", "slow_a:end"]);
    assert.ok(Date.now() - started < 1_500, "no wait for a call that never comes to the bridge");
  } finally {
    await adapter.close();
  }
});

test("planning is JiuwenSwarm's todo unless SCIENCE_AGENT_JIUWENSWARM_PLANNING=update_plan", () => {
  const env = { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: "http://a" };
  assert.equal(jiuwenSwarmConfigFromEnv(env)?.planning, undefined, "unset means todo");
  assert.equal(jiuwenSwarmConfigFromEnv({ ...env, SCIENCE_AGENT_JIUWENSWARM_PLANNING: "todo" })?.planning, undefined);
  assert.equal(jiuwenSwarmConfigFromEnv({ ...env, SCIENCE_AGENT_JIUWENSWARM_PLANNING: "update_plan" })?.planning, "update_plan");
});

/** A `task`-capable run: options() plus a stub runSubagent, which is what gives the tool registry `task`. */
function withRunSubagent(extra: Partial<NativeAgentOptions> = {}): NativeAgentOptions {
  return options({ runSubagent: (async () => ({ id: "sub-1", status: "completed" })) as never, ...extra });
}

test("explicit jiuwenswarm mode delegates with native subagent tools, not our task", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, subagents: "jiuwenswarm" })(withRunSubagent()).execute("go");
    assert.deepEqual(sent.nativeTools, ["subagent_spawn", "subagent_wait", "task_tool"]);
    assert.equal(sent.tools.some((tool: { name: string }) => tool.name === "task"), false);
    assert.equal(sent.hiddenJiuwenSwarmTools.includes("subagent_spawn"), false);
  } finally {
    await adapter.close();
  }
});

test("default delegation uses platform task and hides the Swarm-native lifecycle", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(withRunSubagent()).execute("go");
    assert.ok(sent.tools.some((tool: { name: string }) => tool.name === "task"));
    const taskDescription = sent.tools.find((tool: { name: string }) => tool.name === "task")?.description ?? "";
    assert.match(taskDescription, /declare_artifact plus a concise handoff with artifact ID\/version/);
    assert.match(taskDescription, /Request full inline output only when the user needs it/);
    assert.equal(sent.toolTimeoutSeconds, subagentCapableParentRunTimeoutMs() / 1000);
    assert.equal("nativeTools" in sent, false);
    assert.equal(sent.jiuwenSwarmTools, "all");
    for (const name of ["subagent_spawn", "subagent_wait", "task_tool", "subagent_list", "subagent_send_input", "subagent_close", "subagent_resume"]) {
      assert.ok(sent.hiddenJiuwenSwarmTools.includes(name), `${name} must be hidden even with all native tools enabled`);
    }
    assert.match(sent.systemPrompt, /Delegation for this run uses only the platform task tool/);
    assert.match(sent.systemPrompt, /If task is not visible, discover it with tool_search\(query="select:task"\)/);
  } finally {
    await adapter.close();
  }
});

for (const prompt of ["prepend", "replace"] as const) {
test(`unsandboxed execution hides Swarm-native subagent tools with ${prompt} prompting and explicit jiuwenswarm delegation`, async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, prompt, subagents: "jiuwenswarm" })(
      withRunSubagent({ unsandboxedExecution: true, githubShell: {
        execution: { sandbox: "none", shellHome: "host", hostNetwork: true },
        status: () => ({ tokenConfigured: true, apiAllowed: false }),
        operation: () => undefined, capability: async () => undefined,
      } })).execute("go");
    assert.doesNotMatch(sent.systemPrompt, /run in the sandbox through run_shell|Runner local: sandbox|system Shell sandbox/);
    for (const text of [sent.systemPrompt, sent.tools.find((tool: { name: string }) => tool.name === "run_shell").description]) {
      assert.match(text, /Local execution: host.*Shell HOME: host account.*Network: host.*GitHub credentials: host account/);
      assert.match(text, /Use run_shell for gh commands/);
    }
    // Native subagent delegation is withheld: the model must use the governed platform task tool.
    assert.equal("nativeTools" in sent, false);
    for (const name of ["subagent_spawn", "subagent_wait", "task_tool", "subagent_list", "subagent_send_input", "subagent_close", "subagent_resume"]) {
      assert.ok(sent.hiddenJiuwenSwarmTools.includes(name), `${name} must be hidden in unsandboxed execution`);
    }
    assert.ok(sent.tools.some((tool: { name: string }) => tool.name === "task"));
    assert.match(sent.systemPrompt, /Delegation is restricted in this execution mode/);
    assert.match(sent.systemPrompt, /sandbox engine plugin/);
    assert.equal(sent.systemPromptMode, prompt);
  } finally {
    await adapter.close();
  }
});
}

test("with ScienceDiscovery's own tools, task stays even with explicit jiuwenswarm delegation", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, tools: "ours", subagents: "jiuwenswarm" })(withRunSubagent()).execute("go");
    assert.ok(sent.tools.some((tool: { name: string }) => tool.name === "task"));
    assert.equal("nativeTools" in sent, false);
  } finally {
    await adapter.close();
  }
});

test("a run with no delegation capability offers no delegation tool of either kind", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options()).execute("go");
    assert.equal("nativeTools" in sent, false);
    assert.equal(sent.tools.some((tool: { name: string }) => tool.name === "task"), false);
    assert.ok(sent.hiddenJiuwenSwarmTools.includes("subagent_spawn"));
    assert.match(sent.systemPrompt, /Delegation is unavailable for this run/);
    assert.ok(["subagent_spawn", "subagent_wait", "task_tool"].every((name) => sent.hiddenJiuwenSwarmTools.includes(name)));
  } finally {
    await adapter.close();
  }
});

test("a subagent_spawn call is reported as a native tool call, not run through the bridge", async () => {
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "call-spawn", name: "subagent_spawn", args: { subagent_type: "general_agent", task_description: "do it" }, status: "running" } } }));
    response.write(line({ event: { type: "tool.completed", trace: { id: "call-spawn", name: "subagent_spawn", args: {}, status: "completed", output: "spawned sub_1" } } }));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, subagents: "jiuwenswarm" })(withRunSubagent());
    const events = collect(agent);
    const result = await agent.execute("delegate it");
    const start = events.find((event) => event.type === "tool_execution_start") as any;
    const end = events.find((event) => event.type === "tool_execution_end") as any;
    assert.equal(start.toolName, "subagent_spawn");
    assert.equal(end.result.content[0].text, "spawned sub_1");
    const messages = result.finalMessages as any[];
    assert.equal(messages.some((message) => message.role === "assistant" && message.tool_calls?.[0]?.id === "call-spawn"), true);
    assert.equal(messages.some((message) => message.role === "tool" && message.tool_call_id === "call-spawn" && message.content === "spawned sub_1"), true);
  } finally {
    await adapter.close();
  }
});

test("delegation defaults to platform task and accepts only an explicit Swarm-native override", () => {
  const env = { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: "http://a" };
  for (const value of [undefined, "", "   ", "task", " task "]) {
    assert.equal(jiuwenSwarmConfigFromEnv({ ...env, SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS: value })?.subagents, "task");
  }
  assert.equal(jiuwenSwarmConfigFromEnv({ ...env, SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS: " jiuwenswarm " })?.subagents, "jiuwenswarm");
  assert.throws(() => jiuwenSwarmConfigFromEnv({ ...env, SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS: "native" }), /must be task or jiuwenswarm/);
  assert.equal(jiuwenSwarmConfigFromEnv({ SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS: "bad" }), undefined);
});

/** The adapter side of a run that asks the model once, through the run's gateway, as JiuwenSwarm does. */
function askTheModel(turn: unknown) {
  const streamer = (async () => turn) as never;
  const adapter = fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
      body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "go" }] }),
    }).then((reply) => reply.text());
    response.end(line({ done: { finalText: "" } }));
  });
  return { adapter, streamer };
}

for (const truncated of [false, true]) {
  test(`invalid model arguments are withheld and an unrecovered run names why it failed (truncated=${truncated})`, async () => {
    const adapter = await fakeAdapter(async ({ body }, response) => {
      response.writeHead(200);
      await fetch(`${body.model.baseUrl}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
        body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "go" }] }),
      }).then(reply => reply.text());
      response.end(line({ done: { finalText: "", status: "failed" } }));
    });
    try {
      const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: async () => ({
        assistantMessage: { role: "assistant", content: "" }, truncated,
        toolCalls: [{ id: "bad-call", name: "run_shell", args: {}, argsParseError: "private-payload" }],
      }) })(options());
      await assert.rejects(agent.execute("go"), (error: Error) => {
        if (truncated) {
          assert.match(error.message, /output_recovery_exhausted/);
          assert.match(error.message, /tool_arguments/);
          assert.match(error.message, /"currentTurnToolsExecuted":false/);
          assert.equal(error.message.includes("private-payload"), false);
          return true;
        }
        assert.match(error.message, /invalid tool arguments/);
        assert.match(error.message, /tools: run_shell/);
        assert.match(error.message, /gateway request chatcmpl-[\w-]+/);
        assert.equal(error.message.includes("max_tokens"), truncated);
        assert.equal(error.message.includes("private-payload"), false);
        return true;
      });
    } finally { await adapter.close(); }
  });
}

/** A Swarm run whose model requests are given in order, each through the run's gateway. */
function swarmAsking(requests: Array<Array<Record<string, unknown>>>, status: "completed" | "failed") {
  const wires: string[] = [];
  const adapter = fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    for (const messages of requests) {
      wires.push(await fetch(`${body.model.baseUrl}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
        body: JSON.stringify({ stream: true, messages }),
      }).then(reply => reply.text()));
    }
    response.end(line({ done: { finalText: status === "completed" ? "report.md saved" : "", status } }));
  });
  return { adapter, wires };
}

const invalidTurn = {
  assistantMessage: { role: "assistant", content: "" },
  toolCalls: [{ id: "bad-call", name: "run_shell", args: {}, argsParseError: "Unterminated string" }],
};

test("a run whose model re-issues an invalid call after recovery feedback completes", async () => {
  const { adapter, wires } = swarmAsking([
    [{ role: "user", content: "go" }],
    [{ role: "user", content: "go" }, { role: "user", content: "[Tool argument recovery 1/2; invalid_tool_arguments] Re-issue it." }],
  ], "completed");
  const started = await adapter;
  try {
    let calls = 0;
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: started.url, modelStreamer: async () => ++calls === 1 ? invalidTurn : {
      assistantMessage: { role: "assistant", content: "report.md saved" }, toolCalls: [],
    } })(options());
    await agent.execute("go");
    assert.equal(wires.length, 2);
    const [withheld = ""] = wires;
    assert.match(withheld, /invalid_tool_arguments:tool_calls_withheld/);
    assert.doesNotMatch(withheld, /"tool_calls"/);
  } finally { await started.close(); }
});

test("a task call that leaves out its prompt is withheld, and only the model's re-issued call starts the subagent", async () => {
  const wires: string[] = [];
  let subagents = 0;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const ask = async (messages: unknown[]) => wires.push(await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
      body: JSON.stringify({ stream: true, messages }),
    }).then((reply) => reply.text()));
    // task is named by the system prompt, so it is offered eagerly (no discovery turn).
    // The first turn: the model calls task without its instructions.
    await ask([{ role: "user", content: "go" }]);
    // The recovery turn: the model re-issues the call with a prompt.
    await ask([{ role: "user", content: "go" },
      { role: "user", content: "[Tool argument recovery 1/2; invalid_tool_arguments] Re-issue it." }]);
    // The re-issued call reaches the bridge and runs the real task tool.
    const args = { description: "Check the uploaded CSV", prompt: "Read the CSV and report its quality." };
    response.write(line({ event: { type: "tool.started", trace: { id: "call-1", name: "task", args, status: "running" } } }));
    await fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "task", arguments: args }),
    });
    response.end(line({ done: { finalText: "the CSV was checked" } }));
  });
  try {
    let calls = 0;
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: async () => ++calls === 1 ? {
      assistantMessage: { role: "assistant", content: "" },
      toolCalls: [{ id: "call-1", name: "task", args: { description: "Check the uploaded CSV" } }],
    } : {
      assistantMessage: { role: "assistant", content: "" },
      toolCalls: [{ id: "call-1", name: "task",
        args: { description: "Check the uploaded CSV", prompt: "Read the CSV and report its quality." } }],
    } })(withRunSubagent({ runSubagent: (async () => {
      subagents += 1;
      return { id: "sub-1", status: "completed", steps: [] };
    }) as never }));
    await agent.execute("go");
    assert.match(wires[0] ?? "", /invalid_tool_arguments:tool_calls_withheld/);
    assert.match(wires[0] ?? "", /task \(missing required argument: prompt\)/);
    assert.doesNotMatch(wires[0] ?? "", /"tool_calls"/, "the call that left out its prompt never reaches the bridge");
    assert.equal(subagents, 1, "only the model's re-issued call starts a subagent");
  } finally { await adapter.close(); }
});

test("with JiuwenSwarm's own sub-agents, which have no recovery boundary, an invalid call fails its request instead of being withheld", async () => {
  const { adapter, wires } = swarmAsking([[{ role: "user", content: "go" }]], "failed");
  const started = await adapter;
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: started.url, subagents: "jiuwenswarm", modelStreamer: async () => invalidTurn })(withRunSubagent());
    await assert.rejects(agent.execute("go"), /^Error: Model returned invalid tool arguments \(tools: run_shell\); gateway request chatcmpl-/);
    const [reply = ""] = wires;
    assert.match(reply, /Model returned invalid tool arguments/);
    assert.doesNotMatch(reply, /tool_calls_withheld/, "a sub-agent without the boundary would take this for its final answer");
  } finally { await started.close(); }
});

test("Swarm ending on a withheld invalid call fails the run instead of completing it", async () => {
  const { adapter } = swarmAsking([[{ role: "user", content: "[Tool argument recovery 2/2; invalid_tool_arguments] Re-issue it." }]], "completed");
  const started = await adapter;
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: started.url, modelStreamer: async () => invalidTurn })(options());
    await assert.rejects(agent.execute("go"), (error: Error) => {
      assert.match(error.message, /^Model returned invalid tool arguments \(tools: run_shell\) after 2 recovery attempts; gateway request chatcmpl-/);
      return true;
    });
  } finally { await started.close(); }
});

// Regression boundary: real run -> HTTP model gateway -> fake upstream model.
// The adapter deliberately emits NO progress events while awaiting the model.
// These are not browser/Python Swarm E2E tests. Keep the healthy-run assertions
// enabled: they expose the missing gateway-to-RunDeadlines progress connection.
const MODEL_IDLE_MS = 500;
const MODEL_PULSE_MS = 40;
const MODEL_ACTIVE_MS = MODEL_IDLE_MS * 3;

test("subagent turn observer stops a second model request before upstream despite misleading display events", { timeout: 5_000 }, async () => {
  let upstreamCalls = 0;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.flushHeaders();
    for (let i = 0; i < 2; i++) {
      // A late/misnumbered UI event must not consume model budget.
      response.write(line({ event: { type: "assistant.response.started", responseId: `r${i}`, turn: 0 } }));
      await fetch(`${body.model.baseUrl}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
        body: JSON.stringify({ messages: [{ role: "user", content: "go" }] }),
      }).then(r => r.text()).catch(() => undefined);
    }
    if (!response.destroyed) response.end(line({ done: { status: "completed", finalText: "must not be accepted" } }));
  });
  const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: async () => {
    upstreamCalls++;
    return { assistantMessage: { role: "assistant", content: "first" }, toolCalls: [] };
  } })(options());
  let admitted = 0;
  let exceeded = false;
  agent.subscribe(event => {
    if (event.type !== "turn_start") return;
    if (admitted >= 1) { exceeded = true; agent.abort(); }
    else admitted++;
  });
  try {
    await assert.rejects(agent.execute("go"), /cancelled/);
    assert.equal(exceeded, true);
    assert.equal(upstreamCalls, 1);
    assert.equal(admitted, 1);
  } finally { agent.abort(); await adapter.close(); }
});

async function quietModelAdapter() {
  return fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    response.flushHeaders();
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.on("close", disconnect);
    try {
      const reply = await fetch(`${body.model.baseUrl}/chat/completions`, {
        method: "POST", signal: controller.signal,
        headers: { authorization: `Bearer ${body.model.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ stream: true, messages: [{ role: "user", content: body.prompt }] }),
      });
      const wire = await reply.text();
      if (!reply.ok || !wire.includes("[DONE]")) throw new Error("Model stream did not complete");
      if (!response.destroyed) response.end(line({ done: { status: "completed", finalText: "model finished" } }));
    } catch (error) {
      // Cancellation is expected in stall tests; never leave an unhandled
      // rejection in the HTTP server or turn it into a successful adapter reply.
      if (!response.destroyed) response.destroy(error instanceof Error ? error : undefined);
    } finally {
      response.off("close", disconnect);
    }
  });
}

for (const channel of ["transport", "thinking", "text", "tool arguments"] as const) {
  test(`model ${channel} progress keeps a quiet Swarm run alive beyond its idle deadline`, { timeout: 10_000 }, async () => {
    const adapter = await quietModelAdapter();
    let pulses = 0;
    const streamer: typeof streamModelTurn = async (_e, _p, _h, _t, _policy, signal, callbacks) => {
      const started = Date.now();
      while (Date.now() - started < MODEL_ACTIVE_MS) {
        signal?.throwIfAborted();
        pulses++;
        if (channel === "transport") callbacks?.onProgress?.();
        if (channel === "thinking") callbacks?.onThinkingDelta?.("thinking");
        if (channel === "text") callbacks?.onTextDelta?.("working");
        if (channel === "tool arguments") callbacks?.onToolCallDelta?.({ index: 0, arguments: " " });
        await delay(MODEL_PULSE_MS, undefined, { signal });
      }
      return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
    };
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: streamer })(
      options({ runIdleTimeoutMs: MODEL_IDLE_MS, runTimeoutMs: 8_000 }));
    try {
      const result = await agent.execute("active");
      assert.ok(pulses >= 3, "The upstream model must actually emit repeated progress");
      assert.match(JSON.stringify(result.finalMessages), /model finished/);
    } finally { agent.abort(); await adapter.close(); }
  });
}

test("model silence after real progress still expires the run and aborts upstream", { timeout: 10_000 }, async () => {
  const adapter = await quietModelAdapter();
  let lastProgress = 0;
  let upstreamAborted = false;
  const streamer: typeof streamModelTurn = async (_e, _p, _h, _t, _policy, signal, callbacks) => {
    try {
      for (let i = 0; i < 5; i++) {
        callbacks?.onProgress?.();
        lastProgress = Date.now();
        await delay(MODEL_PULSE_MS, undefined, { signal });
      }
      await delay(8_000, undefined, { signal });
      throw new Error("Silent model was not aborted");
    } finally { upstreamAborted = signal?.aborted === true; }
  };
  const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: streamer })(
    options({ runIdleTimeoutMs: MODEL_IDLE_MS, runTimeoutMs: 8_000 }));
  try {
    await assert.rejects(agent.execute("stall"), /Agent run stalled: no gateway progress for 500 ms/);
    assert.ok(lastProgress > 0, "The model request must have started");
    assert.ok(Date.now() - lastProgress >= MODEL_IDLE_MS - 30, "Idle time starts at the LAST model progress, not run creation");
    assert.equal(upstreamAborted, true);
  } finally { agent.abort(); await adapter.close(); }
});

test("continuous model progress cannot extend the whole-run deadline", { timeout: 5_000 }, async () => {
  const adapter = await quietModelAdapter();
  let upstreamAborted = false;
  const streamer: typeof streamModelTurn = async (_e, _p, _h, _t, _policy, signal, callbacks) => {
    try {
      for (;;) {
        callbacks?.onProgress?.();
        await delay(MODEL_PULSE_MS, undefined, { signal });
      }
    } finally { upstreamAborted = signal?.aborted === true; }
  };
  const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: streamer })(
    options({ runIdleTimeoutMs: MODEL_IDLE_MS, runTimeoutMs: 350 }));
  try {
    await assert.rejects(agent.execute("active"), /Agent run timeout: gateway turn exceeded 350 ms/);
    assert.equal(upstreamAborted, true);
  } finally { agent.abort(); await adapter.close(); }
});

test("one child run's model progress cannot keep a silent sibling alive", { timeout: 10_000 }, async () => {
  const adapter = await quietModelAdapter();
  const started = new Set<string>();
  let stalledAborted = false;
  let healthyFinished = false;
  const streamer: typeof streamModelTurn = async (_e, _p, history, _t, _policy, signal, callbacks) => {
    const stalled = JSON.stringify(history).includes("silent-child");
    started.add(stalled ? "silent" : "healthy");
    // Start both model requests before producing healthy traffic.
    while (started.size < 2) await delay(5, undefined, { signal });
    if (stalled) {
      try { await delay(8_000, undefined, { signal }); }
      finally { stalledAborted = signal?.aborted === true; }
      throw new Error("Silent sibling was not aborted");
    }
    const began = Date.now();
    while (Date.now() - began < MODEL_ACTIVE_MS) {
      callbacks?.onProgress?.();
      await delay(MODEL_PULSE_MS, undefined, { signal });
    }
    healthyFinished = true;
    return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
  };
  const factory = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: streamer });
  const healthy = factory(options({ sessionId: "healthy-child", runIdleTimeoutMs: MODEL_IDLE_MS, runTimeoutMs: 8_000 }));
  const silent = factory(options({ sessionId: "silent-child", runIdleTimeoutMs: MODEL_IDLE_MS, runTimeoutMs: 8_000 }));
  try {
    const results = await Promise.allSettled([
      healthy.execute("healthy-child"),
      silent.execute("silent-child").catch(error => {
        assert.equal(healthyFinished, false, "The silent child must time out while its sibling is still streaming");
        throw error;
      }),
    ]);
    assert.equal(started.size, 2);
    assert.equal(results[0].status, "fulfilled", "Healthy sibling must finish, not be misclassified as idle");
    assert.equal(results[1].status, "rejected");
    if (results[1].status === "rejected") assert.match(String(results[1].reason), /Agent run stalled: no gateway progress for 500 ms/);
    assert.equal(stalledAborted, true);
    assert.equal(healthyFinished, true);
  } finally { healthy.abort(); silent.abort(); await adapter.close(); }
});

test("an unrecovered reasoning-only output limit fails with actionable diagnostics", async () => {
  const { adapter: pending, streamer } = askTheModel({ assistantMessage: { role: "assistant", content: "" }, toolCalls: [], truncated: true });
  const adapter = await pending;
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: streamer })(options());
    const events = collect(agent);
    await assert.rejects(agent.execute("go"), /output_recovery_exhausted.*reasoning_only/);
    assert.equal(events.some((event) => event.type === "turn_truncated"), true);
  } finally {
    await adapter.close();
  }
});

test("an unrecovered partial answer must not complete the run", async () => {
  const { adapter: pending, streamer } = askTheModel({ assistantMessage: { role: "assistant", content: "Here is the start" }, toolCalls: [], truncated: true });
  const adapter = await pending;
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: streamer })(options());
    const events = collect(agent);
    await assert.rejects(agent.execute("go"), /output_recovery_exhausted.*partial_answer/);
    assert.equal(events.some((event) => event.type === "turn_truncated"), true);
  } finally {
    await adapter.close();
  }
});

test("a turn that ended normally reports nothing", async () => {
  const { adapter: pending, streamer } = askTheModel({ assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] });
  const adapter = await pending;
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: streamer })(options());
    const events = collect(agent);
    await agent.execute("go");
    assert.equal(events.some((event) => event.type === "turn_truncated"), false);
  } finally {
    await adapter.close();
  }
});

test("no part of the conversation is sent to the adapter: JiuwenSwarm holds the context", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    const history = [{ role: "user", content: "earlier question" }, { role: "assistant", content: "earlier answer" }];
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ gatewayHistory: history as never })).execute("next");
    assert.equal("history" in sent, false);
    assert.equal(sent.prompt, "next");
    assert.equal(JSON.stringify(sent).includes("earlier answer"), false);
  } finally {
    await adapter.close();
  }
});

test("the product prompt replaces SDK rules by default; prepend remains an explicit compatibility option", async () => {
  const sent: any[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => { sent.push(body); response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    const { store } = planRecorder();
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, subagents: "jiuwenswarm" })(withRunSubagent({ planStore: store as never })).execute("a");
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, subagents: "jiuwenswarm", prompt: "prepend" })(withRunSubagent({ planStore: store as never })).execute("b");
    assert.equal(sent[0].systemPromptMode, "replace");
    assert.equal(sent[1].systemPromptMode, "prepend");
    assert.equal(sent[1].systemPrompt.includes("## Planning"), false, "JiuwenSwarm's own todo section does the teaching");
    assert.match(sent[0].systemPrompt, /## Planning[\s\S]*todo_create/, "its prompt is gone, so the model is told here");
    assert.equal(sent[1].systemPrompt.includes("## Delegation"), false, "JiuwenSwarm's own prompt already documents subagent_spawn");
    assert.match(sent[0].systemPrompt, /## Delegation[\s\S]*subagent_spawn/, "its prompt is gone, so the model is told here");
  } finally {
    await adapter.close();
  }
});

test("the Web backend answers from the product tools unless the run opts into JiuwenSwarm's", () => {
  assert.equal(jiuwenSwarmWebBackend(undefined), "native", "no JiuwenSwarm runtime means the product tools answer");
  assert.equal(jiuwenSwarmWebBackend({ adapterUrl: "http://a" }), "native", "the product Web tools are the default");
  assert.equal(jiuwenSwarmWebBackend({ adapterUrl: "http://a", webTools: "jiuwenswarm" }), "jiuwenswarm");
  assert.equal(jiuwenSwarmWebBackend({ adapterUrl: "http://a", tools: "ours" }), "native", "TOOLS=ours runs the product list too");
});

test("the Web settings response keeps the executor backend and reports the Web implementation separately", () => {
  assert.deepEqual(webSettingsBackends(undefined), { backend: "native", webBackend: "native" });
  assert.deepEqual(webSettingsBackends({ adapterUrl: "http://a" }), { backend: "jiuwenswarm", webBackend: "native" });
  assert.deepEqual(webSettingsBackends({ adapterUrl: "http://a", webTools: "jiuwenswarm" }), { backend: "jiuwenswarm", webBackend: "jiuwenswarm" });
  assert.deepEqual(webSettingsBackends({ adapterUrl: "http://a", tools: "ours" }), { backend: "jiuwenswarm", webBackend: "native" });
});

test("the prompt mode is chosen by SCIENCE_AGENT_JIUWENSWARM_PROMPT", () => {
  const env = { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: "http://a" };
  assert.equal(jiuwenSwarmConfigFromEnv(env)?.prompt, undefined, "unset uses the default replacement mode");
  assert.equal(jiuwenSwarmConfigFromEnv({ ...env, SCIENCE_AGENT_JIUWENSWARM_PROMPT: "replace" })?.prompt, "replace");
});

test("by default the model gets JiuwenSwarm's own tools but not those acting on the host, and a call to one is reported from the event stream", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    sent = body;
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "b1", name: "memory_search", args: { query: "x" }, status: "running", native: true } } }));
    response.write(line({ event: { type: "tool.completed", trace: { id: "b1", name: "memory_search", args: {}, status: "completed", output: "a note", native: true } } }));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options());
    const events = collect(agent);
    await agent.execute("go");
    assert.equal(sent.jiuwenSwarmTools, "all");
    assert.equal(sent.systemPrompt.includes("Use only the registered workspace tools"), false);
    // Commands and file writes stay in ScienceDiscovery's sandbox: JiuwenSwarm's host tools are hidden, and the prompt says so.
    // These options give the run no web tools, so JiuwenSwarm's web tools are hidden as well.
    assert.deepEqual(sent.hiddenJiuwenSwarmTools, ["ask_user", "skill_index", "search_skill", "bash", "read_file", "write_file", "edit_file", "glob", "list_files", "grep", "read_pdf",
      "free_search", "paid_search", "fetch_webpage",
      "todo_create", "todo_modify", "todo_list", "todo_get",
      "subagent_spawn", "subagent_wait", "task_tool", "subagent_list", "subagent_send_input", "subagent_close", "subagent_resume"]);
    assert.match(sent.systemPrompt, /run in the sandbox through run_shell/);
    assert.match(sent.systemPrompt, /Skill host paths are not workspace paths[\s\S]*never pass them to read_file/);
    assert.doesNotMatch(sent.systemPrompt, /skill_index/);
    assert.match(sent.systemPrompt, /Without an id, report the loading failure/);
    assert.match(sent.systemPrompt, /skill_tool\(skill_name=<name>, relative_file_path="SKILL\.md"\)/);
    assert.match(sent.systemPrompt, /If skill_tool fails and its catalog entry has an id, load that Skill with read_skill\(skillId=<id>\)/);
    assert.match(sent.systemPrompt, /Do not try to recover a failed skill_tool call by reading its host path with run_shell/);
    const start = events.find((event) => event.type === "tool_execution_start") as any;
    const end = events.find((event) => event.type === "tool_execution_end") as any;
    assert.equal(start.toolName, "memory_search");
    assert.equal(end.result.content[0].text, "a note");
  } finally {
    await adapter.close();
  }
});

test("SCIENCE_AGENT_JIUWENSWARM_TOOLS=ours keeps the model to ScienceDiscovery's tools", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, tools: "ours" })(options()).execute("go");
    assert.equal(sent.jiuwenSwarmTools, "listed");
    const env = { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: "http://a" };
    assert.equal(jiuwenSwarmConfigFromEnv(env)?.tools, undefined);
    assert.equal(jiuwenSwarmConfigFromEnv({ ...env, SCIENCE_AGENT_JIUWENSWARM_TOOLS: "ours" })?.tools, "ours");
  } finally {
    await adapter.close();
  }
});

test("the run contract is sent apart, to go after JiuwenSwarm's prompt, and is not in ours", async () => {
  let sent: any;
  const adapter = await fakeAdapter(async ({ body }, response) => { sent = body; response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ runContract: "Find the number." })).execute("go");
    assert.match(sent.systemPromptTail, /<run_contract>[\s\S]*Find the number\.[\s\S]*<\/run_contract>/);
    assert.equal(sent.systemPrompt.includes("<run_contract>"), false);
  } finally {
    await adapter.close();
  }
});

test("with WEB_TOOLS=jiuwenswarm, web search and fetching are JiuwenSwarm's, in the tools and in the prompt", async () => {
  const sent: any[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => { sent.push(body); response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  const opts = () => options({ webSearch: (async () => []) as never, webFetch: (async () => ({})) as never });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, webTools: "jiuwenswarm" })(opts()).execute("a");
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, tools: "ours" })(opts()).execute("b");
    const names = (body: any) => body.tools.map((tool: { name: string }) => tool.name);
    assert.equal(names(sent[0]).includes("web_search") || names(sent[0]).includes("web_fetch"), false);
    assert.equal(/\bweb_search\b|\bweb_fetch\b/.test(sent[0].systemPrompt), false, "the prompt names JiuwenSwarm's tools");
    assert.equal(["free_search", "paid_search", "fetch_webpage"].some((name) => sent[0].hiddenJiuwenSwarmTools.includes(name)), false,
      "JiuwenSwarm's web tools stay offered in place of ours");
    assert.ok(names(sent[1]).includes("web_search") && names(sent[1]).includes("web_fetch"), "ours with SCIENCE_AGENT_JIUWENSWARM_TOOLS=ours");
  } finally {
    await adapter.close();
  }
});

test("SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS=ours keeps ScienceDiscovery's web tools and hides JiuwenSwarm's", async () => {
  const sent: any[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => { sent.push(body); response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  const opts = () => options({ webSearch: (async () => []) as never, webFetch: (async () => ({})) as never });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, webTools: "ours" })(opts()).execute("a");
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, webTools: "ours" })(options()).execute("b");
    const names = (body: any) => body.tools.map((tool: { name: string }) => tool.name);
    assert.ok(names(sent[0]).includes("web_search") && names(sent[0]).includes("web_fetch"), "the product Web tools stay");
    assert.ok(["free_search", "paid_search", "fetch_webpage"].every((name) => sent[0].hiddenJiuwenSwarmTools.includes(name)),
      "JiuwenSwarm's Web tools are hidden");
    assert.equal(sent[0].jiuwenSwarmTools, "all", "JiuwenSwarm's other tools stay");
    assert.match(sent[0].systemPrompt, /## Web search and page reading/);
    assert.match(sent[0].systemPrompt, /Web search and page reading use ScienceDiscovery's `web_search` and `web_fetch` tools/);
    assert.equal(sent[0].systemPrompt.includes("free_search (or paid_search)"), false, "the prompt keeps the product tool names");
    // Web access unchecked: no product Web tools, and JiuwenSwarm's stay hidden too.
    assert.equal(names(sent[1]).includes("web_search") || names(sent[1]).includes("web_fetch"), false);
    assert.ok(["free_search", "paid_search", "fetch_webpage"].every((name) => sent[1].hiddenJiuwenSwarmTools.includes(name)));
    assert.equal(sent[1].systemPrompt.includes("## Web search and page reading"), false, "no Web tools, no Web instruction");
    const env = { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: "http://a" };
    assert.equal(jiuwenSwarmConfigFromEnv(env)?.webTools, "ours", "the product Web tools are the default");
    const swarmWeb = jiuwenSwarmConfigFromEnv({ ...env, SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS: "jiuwenswarm" });
    assert.equal(swarmWeb?.webTools, "jiuwenswarm", "jiuwenswarm opts out of the product tools");
    assert.equal(jiuwenSwarmWebBackend(swarmWeb), "jiuwenswarm");
    assert.deepEqual(webSettingsBackends(swarmWeb), { backend: "jiuwenswarm", webBackend: "jiuwenswarm" });
  } finally {
    await adapter.close();
  }
});

test("a Session with Web access unchecked gets neither ScienceDiscovery's nor JiuwenSwarm's web tools", async () => {
  const sent: any[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => { sent.push(body); response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    // Run assembly leaves webSearch/webFetch out when the Session's connectors do not include "web".
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options()).execute("a");
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, webTools: "jiuwenswarm" })(options({ webSearch: (async () => []) as never })).execute("b");
    const names = (body: any) => body.tools.map((tool: { name: string }) => tool.name);
    assert.equal(names(sent[0]).includes("web_search") || names(sent[0]).includes("web_fetch"), false);
    assert.equal(sent[0].jiuwenSwarmTools, "all");
    assert.ok(["free_search", "paid_search", "fetch_webpage"].every((name) => sent[0].hiddenJiuwenSwarmTools.includes(name)));
    // Each of JiuwenSwarm's web tools follows the one of ours it replaces.
    assert.equal(sent[1].hiddenJiuwenSwarmTools.includes("free_search") || sent[1].hiddenJiuwenSwarmTools.includes("paid_search"), false);
    assert.ok(sent[1].hiddenJiuwenSwarmTools.includes("fetch_webpage"));
  } finally {
    await adapter.close();
  }
});

test("a finished JiuwenSwarm search is recorded through the run's web recorder", async () => {
  const recorded: any[] = [];
  const adapter = await fakeAdapter(async (_request, response) => {
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "s1", name: "free_search", args: { query: "q" }, status: "running", native: true } } }));
    response.write(line({ event: { type: "tool.completed", trace: { id: "s1", name: "free_search", args: {}, status: "completed", native: true,
      output: "Free search results (Bing) for: q\n1. T\n   URL: https://t.example" } } }));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const recordWebResult = async (id: string, result: unknown) => { recorded.push({ id, result }); };
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ recordWebResult } as never)).execute("go");
    assert.deepEqual(recorded, [{ id: "s1", result: { kind: "search", toolName: "free_search", rows: [{ url: "https://t.example", title: "T" }] } }]);
  } finally {
    await adapter.close();
  }
});

function skill(id: string, description = `${id} things`) {
  return {
    content: `---\nname: ${id}\ndescription: ${description}\n---\nFollow the steps.`, description, hash: `hash-${id}`, id,
    packagePath: `$SCIENCEDISCOVERY_SKILLS_DIR/${id}`, readResource: () => { throw new Error("no resources"); },
    resources: [], revision: 1, version: "1.0.0",
  };
}

const skillOptions = (extra: Record<string, unknown> = {}) => options({
  skills: [skill("evolve-design"), skill("skill-creator")], skillPackagesRoot: "/data/skill-snapshots/abc", ...extra,
} as never);

test("the run's skills are installed in JiuwenSwarm with our read_skill retained as a fallback", async () => {
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (method === "GET" && url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: [
        { name: "evolve-design", description: "d", enabled: true, source: "sciencediscovery", skillId: "evolve-design" },
        { name: "sciencediscovery-skill-creator", description: "d", enabled: true, source: "sciencediscovery", skillId: "skill-creator" },
      ] }));
      return;
    }
    if (body.skills) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: { "evolve-design": { name: "evolve-design" }, "skill-creator": { name: "sciencediscovery-skill-creator" } } }));
      return;
    }
    response.writeHead(200);
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const created: unknown[] = [];
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(skillOptions({
      createSkill: async (draft: unknown) => { created.push(draft); return { id: "d1" }; },
      skills: [
        { ...skill("evolve-design"), resources: [{ hash: "hash-reference", kind: "reference", path: "references/custom-script.md", size: 24 }] },
        skill("skill-creator"),
      ],
    })).execute("go");
    const install = adapter.requests.find((request) => request.body?.skills)?.body;
    const run = adapter.requests.find((request) => request.body?.tools)?.body;
    assert.ok(install && run);
    assert.deepEqual(install.skills, [
      { hash: "hash-evolve-design", id: "evolve-design", path: "/data/skill-snapshots/abc/evolve-design" },
      { hash: "hash-skill-creator", id: "skill-creator", path: "/data/skill-snapshots/abc/skill-creator" },
    ]);
    const names = run.tools.map((tool: { name: string }) => tool.name);
    assert.ok(names.includes("read_skill") && names.includes("read_skill_resource"));
    assert.equal(/<available_skills>/.test(run.systemPrompt), false, "JiuwenSwarm's prompt lists the skills, ours does not duplicate them");
    assert.match(run.systemPrompt, /If skill_tool fails and its catalog entry has an id, load that Skill with read_skill/);
    const createSkill = run.tools.find((tool: { name: string }) => tool.name === "create_skill");
    assert.match(createSkill.description, /load the sciencediscovery-skill-creator skill with skill_tool/);
  } finally {
    await adapter.close();
  }
});

test("loading skill-creator with JiuwenSwarm's skill_tool lets create_skill run, as read_skill did", async () => {
  let reply: any;
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (method === "GET" && url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: [
        { name: "evolve-design", description: "d", enabled: true, source: "sciencediscovery", skillId: "evolve-design" },
        { name: "sciencediscovery-skill-creator", description: "d", enabled: true, source: "sciencediscovery", skillId: "skill-creator" },
      ] }));
      return;
    }
    if (body.skills) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: { "evolve-design": { name: "evolve-design" }, "skill-creator": { name: "sciencediscovery-skill-creator" } } }));
      return;
    }
    response.writeHead(200);
    response.write(line({ event: { type: "tool.started", trace: { id: "k1", name: "skill_tool", args: { skill_name: "sciencediscovery-skill-creator" }, status: "running", native: true } } }));
    response.write(line({ event: { type: "tool.completed", trace: { id: "k1", name: "skill_tool", args: {}, status: "completed", output: "# skill-creator", native: true } } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const args = { name: "my-skill", description: "Does a thing.", instructions: "Do the thing." };
    response.write(line({ event: { type: "tool.started", trace: { id: "c1", name: "create_skill", args, status: "running" } } }));
    const call = await fetch(body.bridge.url, {
      method: "POST",
      headers: { authorization: `Bearer ${body.bridge.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "create_skill", arguments: args }),
    });
    reply = await call.json();
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const created: any[] = [];
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(skillOptions({ createSkill: async (draft: unknown) => { created.push(draft); return { id: "d1" }; } })).execute("go");
    assert.equal(reply.isError, false, reply.text);
    assert.equal(created[0].name, "my-skill");
  } finally {
    await adapter.close();
  }
});

test("a skill JiuwenSwarm could not install stays ours: read_skill and our catalog offer just that one", async () => {
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (method === "GET" && url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: [
        { name: "evolve-design", description: "d", enabled: true, source: "sciencediscovery", skillId: "evolve-design" },
        { name: "sciencediscovery-skill-creator", description: "d", enabled: true, source: "sciencediscovery", skillId: "skill-creator" },
      ] }));
      return;
    }
    if (body.skills) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: { "evolve-design": { name: "evolve-design" }, "skill-creator": { error: "refused" } } }));
      return;
    }
    response.writeHead(200);
    const run = async (id: string, name: string, args: Record<string, unknown>) => {
      response.write(line({ event: { type: "tool.started", trace: { id, name, args, status: "running" } } }));
      const answer = await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
        body: JSON.stringify({ name, arguments: args }) }).then(readBridgeReply);
      return answer;
    };
    await run("discover-fallback", "tool_search", { query: "select:read_skill" });
    assert.equal((await run("unknown-fallback", "read_skill", { skillId: "unknown" })).isError, true);
    assert.equal((await run("use-fallback", "read_skill", { skillId: "skill-creator" })).isError, false);
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(skillOptions());
    const events = collect(agent);
    await agent.execute("go");
    assert.deepEqual(events.filter(event => event.type === "skill_fallback").map(event => event.type === "skill_fallback" ? event.fallback : undefined), [
      { skillId: "skill-creator", stage: "available", reason: "import-failed" },
      { skillId: "skill-creator", stage: "used", reason: "compatibility-reader", toolName: "read_skill" },
    ]);
    const run = adapter.requests.find((request) => request.body.tools)?.body;
    assert.ok(run);
    assert.ok(run.tools.some((tool: { name: string }) => tool.name === "read_skill"));
    const catalog = JSON.parse(run.systemPrompt.split("<session_sdk_skills>\n")[1].split("\n</session_sdk_skills>")[0]);
    assert.ok(catalog.some((item: { id: string; loader: string }) => item.id === "skill-creator" && item.loader === "read_skill"));
    assert.ok(catalog.some((item: { id: string; name?: string; loader?: string }) => item.id === "evolve-design" && item.name === undefined && item.loader === undefined));
    assert.match(run.systemPrompt, /Omitted name equals id; omitted loader means skill_tool/);
  } finally {
    await adapter.close();
  }
});

test("with SCIENCE_AGENT_JIUWENSWARM_SKILLS=ours nothing is installed and the skills are offered our way", async () => {
  const adapter = await fakeAdapter(async (_request, response) => { response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    const config = { ...jiuwenSwarmConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: adapter.url, SCIENCE_AGENT_JIUWENSWARM_SKILLS: "ours" })! };
    await createJiuwenSwarmAgentFactory(config)(skillOptions()).execute("go");
    assert.equal(adapter.requests.length, 1, "no skill import");
    assert.ok(adapter.requests[0].body.tools.some((tool: { name: string }) => tool.name === "read_skill"));
    assert.match(adapter.requests[0].body.systemPrompt, /<available_skills>/);
  } finally {
    await adapter.close();
  }
});

test("JiuwenSwarm's global skill switches are the authority: enabled skills are staged, disabled ones are not, builtin and non-ScienceDiscovery skills stay untouched", async () => {
  const switchCalls: Array<{ name: string; enabled: boolean }> = [];
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (method === "GET" && url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: [
        { name: "evolve-design", description: "disabled globally", enabled: false, source: "sciencediscovery", skillId: "evolve-design" },
        { name: "sciencediscovery-skill-creator", description: "enabled", enabled: true, source: "sciencediscovery", skillId: "skill-creator" },
        { name: "old-skill", description: "an earlier run", enabled: true, source: "sciencediscovery", skillId: "old-skill" },
        { name: "xlsx", description: "JiuwenSwarm's own", enabled: false, source: "builtin" },
        { name: "local-skill", description: "user's own", enabled: true, source: "local" },
      ] }));
      return;
    }
    if (body.skills) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: { "skill-creator": { name: "sciencediscovery-skill-creator" } } }));
      return;
    }
    if (url.includes("/enabled")) {
      switchCalls.push({ name: decodeURIComponent(url.split("/")[3]!), enabled: body.enabled });
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    response.writeHead(200);
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const config = { ...jiuwenSwarmConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: adapter.url, SCIENCE_AGENT_SKILL_SELECTION: "desktop" })! };
    await createJiuwenSwarmAgentFactory(config)(skillOptions()).execute("go");
    assert.deepEqual(switchCalls, [], "starting a run never writes global skill switches");
    const run = adapter.requests.find((request) => request.body.tools)?.body;
    assert.ok(run);
    const reader = run.tools.find((tool: { name: string }) => tool.name === "read_skill");
    assert.ok(reader);
    assert.doesNotMatch(JSON.stringify(reader.inputSchema), /evolve-design/);
    assert.doesNotMatch(run.systemPrompt, /<name>evolve-design<\/name>/);
  } finally {
    await adapter.close();
  }
});

test("a globally disabled skill cannot be loaded through the bridge fallback", async () => {
  let reply: { isError: boolean; text: string } | undefined;
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    response.writeHead(200);
    if (method === "GET" && url === "/agent/skills") {
      response.end(JSON.stringify({ skills: [
        { name: "evolve-design", enabled: false, source: "sciencediscovery", skillId: "evolve-design" },
        { name: "skill-creator", enabled: true, source: "sciencediscovery", skillId: "skill-creator" },
      ] }));
      return;
    }
    if (body.skills) {
      response.end(JSON.stringify({ skills: { "skill-creator": { name: "skill-creator" } } }));
      return;
    }
    assert.equal(body.tools.some((tool: { name: string }) => tool.name === "read_skill_resource"), false);
    const args = { skillId: "evolve-design" };
    response.write(line({ event: { type: "tool.started", trace: { id: "disabled-read", name: "read_skill", args, status: "running" } } }));
    const result = await fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "read_skill", arguments: args }),
    });
    reply = await result.json() as { isError: boolean; text: string };
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, skillSelection: "desktop" })(skillOptions({
      skills: [
        { ...skill("evolve-design"), resources: [{ path: "references/probe.md", hash: "probe", size: 1, kind: "reference" }] },
        skill("skill-creator"),
      ],
    })).execute("go");
    assert.ok(reply);
    assert.equal(reply.isError, true);
    assert.doesNotMatch(reply.text, /Follow the steps/);
  } finally { await adapter.close(); }
});

test("unavailable global switches stop a skill run before dispatch", async () => {
  const adapter = await fakeAdapter(async (_request, response) => {
    response.writeHead(502);
    response.end("skill store unavailable");
  });
  try {
    await assert.rejects(createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(skillOptions()).execute("go"), /HTTP 502/);
    assert.deepEqual(adapter.requests.map((request) => request.method), ["GET"]);
  } finally { await adapter.close(); }
});

test("with the desktop launcher an empty staging leaves global skill switches untouched", async () => {
  const switchCalls: Array<{ name: string; enabled: boolean }> = [];
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (method === "GET" && url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: [
        { name: "old-skill", description: "an earlier run", enabled: true, source: "sciencediscovery", skillId: "old-skill" },
        { name: "xlsx", description: "JiuwenSwarm's own", enabled: false, source: "builtin" },
      ] }));
      return;
    }
    if (url.includes("/enabled")) {
      switchCalls.push({ name: decodeURIComponent(url.split("/")[3]!), enabled: body.enabled });
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    response.writeHead(200);
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const config = { ...jiuwenSwarmConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: adapter.url, SCIENCE_AGENT_SKILL_SELECTION: "desktop" })! };
    await createJiuwenSwarmAgentFactory(config)(skillOptions({ skills: [] })).execute("go");
    assert.deepEqual(switchCalls, []);
    assert.equal(adapter.requests.some((request) => request.body?.skills), false, "nothing is imported from an empty staging");
  } finally {
    await adapter.close();
  }
});

for (const desktop of [false, true]) for (const fresh of [false, true]) {
  test(`first-use import ${fresh ? "with an empty installed list " : ""}${desktop ? "imports bundled skills and Library references while keeping managed Desktop catalog explicit" : "imports non-Desktop skills"}`, async () => {
    const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
      response.writeHead(200);
      if (method === "GET" && url === "/agent/skills") {
        response.end(JSON.stringify({ skills: fresh ? [] : [
          { name: "disabled", enabled: false, skillId: "disabled", source: "sciencediscovery" },
          { name: "literature-searcher", enabled: false, skillId: "literature-searcher", source: "sciencediscovery" },
        ] }));
      } else if (body.skills) {
        response.end(JSON.stringify({ skills: Object.fromEntries(body.skills.map(({ id }: { id: string }) => [id, { name: id }])) }));
      } else response.end(line({ done: { finalText: "ok" } }));
    });
    try {
      await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, ...(desktop ? { skillSelection: "desktop" as const } : {}) })(skillOptions({
        skills: [skill("evolve-design"), skill("catalog"), { ...skill("library"), importOnRun: true },
          ...(fresh ? [] : [skill("literature-searcher"), { ...skill("disabled"), importOnRun: true }])],
      })).execute("go");
      const imports = adapter.requests.filter((request) => request.body.skills);
      assert.equal(imports.length, 1);
      assert.deepEqual(imports[0]?.body.skills.map(({ id }: { id: string }) => id), desktop ? ["evolve-design", "library"] : ["evolve-design", "catalog", "library"]);
      assert.equal(adapter.requests.some((request) => request.url.includes("/enabled")), false);
      const run = adapter.requests.find((request) => request.body.tools)?.body;
      const reader = run.tools.find((tool: { name: string }) => tool.name === "read_skill");
      assert.doesNotMatch(JSON.stringify(reader.inputSchema), /disabled/);
      assert.match(JSON.stringify(reader.inputSchema), /evolve-design/);
      assert.doesNotMatch(JSON.stringify(reader.inputSchema), /literature-searcher/);
      if (desktop) assert.doesNotMatch(JSON.stringify(reader.inputSchema), /catalog/);
    } finally { await adapter.close(); }
  });
}

test("with the desktop selection missing skill packages defaults bundled readers on but respects saved disables", async () => {
  const adapter = await fakeAdapter(async ({ method, url }, response) => {
    response.writeHead(200);
    response.end(method === "GET" && url === "/agent/skills"
      ? JSON.stringify({ skills: [{ name: "evolve-design", skillId: "evolve-design", enabled: false, source: "sciencediscovery" }] })
      : line({ done: { finalText: "ok" } }));
  });
  try {
    const config = { ...jiuwenSwarmConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: adapter.url, SCIENCE_AGENT_SKILL_SELECTION: "desktop" })! };
    await createJiuwenSwarmAgentFactory(config)(skillOptions({ skillPackagesRoot: undefined })).execute("go");
    assert.equal(adapter.requests.filter((request) => request.url.startsWith("/agent/skills")).length, 1);
    const run = adapter.requests.find((request) => request.body.tools)?.body;
    assert.ok(run);
    const reader = run.tools.find((tool: { name: string }) => tool.name === "read_skill");
    assert.ok(reader);
    assert.match(JSON.stringify(reader.inputSchema), /skill-creator/);
    assert.doesNotMatch(JSON.stringify(reader.inputSchema), /evolve-design/);
  } finally {
    await adapter.close();
  }
});

test("each tool carries what JiuwenSwarm's permission engine does before a call: ask for what executes, allow the rest", async () => {
  const adapter = await fakeAdapter(async (_request, response) => { response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    const connector = { label: "Search", name: "mcp__pubmed__search", description: "Search.", parameters: Type.Object({}), execute: async () => ({ content: [] }) };
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ extraTools: [connector as never] })).execute("go");
    const levels = Object.fromEntries(adapter.requests[0].body.tools.map((tool: { name: string; approval: string }) => [tool.name, tool.approval]));
    assert.equal(levels.run_shell, "ask");
    assert.equal(levels.mcp__pubmed__search, "ask");
    assert.equal(levels.read_file, "allow");
  } finally {
    await adapter.close();
  }
});

test("a JiuwenSwarm approval question is put to the user as ours and a matching grant stays in SD, not in the engine", async () => {
  let answered: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    if (body.decision) {
      answered = body;
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    response.writeHead(200);
    response.write(line({ event: { type: "permission.required", request: { id: "q1", resource: "run_shell: rm -rf out", summary: "run_shell: rm -rf out", toolCallId: "q1" } } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const asked: unknown[] = [];
    const requestApproval = async (request: unknown) => { asked.push(request); return "allow_matching" as const; };
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ requestApproval } as never)).execute("go");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The card is composed from `description`; `summary` stays the canonical
    // English sentence, and the tool name is absent from this question.
    assert.deepEqual(asked, [{ description: { kind: "tool-call" },
      resource: "run_shell: rm -rf out", summary: "run_shell: rm -rf out", toolCallId: "q1" }]);
    // SD owns the grant. A matching grant must not be cached by JiuwenSwarm's
    // engine: a later high-risk command would then skip SD's Auto check.
    assert.deepEqual(answered, { decision: "allow_once" });
    assert.equal(adapter.requests.at(-1).body.decision, "allow_once");
  } finally {
    await adapter.close();
  }
});

test("an approval question whose wait expires fails the run instead of being answered 'deny'", async () => {
  // #1765, the `answerApproval` half — and the reason this case exists at all:
  // the bridge case above passes with or without this fix, because it exercises
  // a tool that throws, not a *question* that expires. Reverting the fix and
  // watching that case stay green is what proved the gap.
  //
  // "deny" is a decision. Answering an expired question with it makes JiuwenSwarm
  // resume, skip the tool, and let the run finish normally — no failure, no
  // attribution, and a turn that reports work it never did.
  const decisions: unknown[] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    if (body.decision) {
      decisions.push(body.decision);
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    response.writeHead(200);
    response.write(line({ event: { type: "permission.required", request: { id: "q-expired", resource: "run_shell: rm -rf out", summary: "run_shell: rm -rf out", toolCallId: "q-expired" } } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    response.end(line({ done: { finalText: "finished anyway" } }));
  });
  try {
    const fatal = new PermissionWaitExpiredError(
      { action: "code", id: "q-expired", resource: "run_shell: rm -rf out", summary: "run_shell: rm -rf out" }, 25);
    await assert.rejects(
      () => createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(
        options({ requestApproval: async () => { throw fatal; } } as never),
      ).execute("go"),
      (error: unknown) => {
        assert.equal(error, fatal, "the run dies of the wait, not of a refusal it invented");
        return true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Nothing was answered. Sending "deny" is the bug: it turns an unanswered
    // question into a decision the user never made.
    assert.deepEqual(decisions, [], "no decision may be delivered for an expired question");
  } finally {
    await adapter.close();
  }
});

test("an approval question names run_shell's stable resource, so a standing grant made outside the run still applies to it", async () => {
  let asked: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    if (body.decision) { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); return; }
    response.writeHead(200);
    response.write(line({ event: { type: "permission.required", request: { id: "q1", resource: "run_shell: rm -rf out", summary: "run_shell: rm -rf out", toolName: "run_shell", toolCallId: "q1" } } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const requestApproval = async (request: unknown) => { asked = request; return "allow_once" as const; };
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ requestApproval } as never)).execute("go");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The resource ScienceDiscovery's own run_shell privilege check always uses (workspace-bindings.ts), not
    // the per-call "run_shell: rm -rf out" text, which a standing/session grant would never match.
    assert.equal(asked.resource, "workspace-code");
    assert.equal(asked.summary, "run_shell: rm -rf out");
    // The approved resource says nothing about the command, so the description carries it.
    assert.deepEqual(asked.description, { command: "rm -rf out", kind: "shell" });
  } finally {
    await adapter.close();
  }
});

test("an approval question for another tool is named by the tool, not by JiuwenSwarm's own question text", async () => {
  let asked: any;
  const question = "mcp_sci_mcp__custom-1__to_kelvin（当前模式默认需确认） > 选择「会话内记住」可在本会话内自动放行 ``mcp_sci_mcp__custom-1__to_kelvin`` 类工具的调用";
  const adapter = await fakeAdapter(async ({ body }, response) => {
    if (body.decision) { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); return; }
    response.writeHead(200);
    response.write(line({ event: { type: "permission.required", request: {
      id: "q1", resource: question, summary: 'mcp__custom-1__to_kelvin: {"celsius": -40}', toolName: "mcp__custom-1__to_kelvin", toolCallId: "q1",
    } } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const requestApproval = async (request: unknown) => { asked = request; return "allow_once" as const; };
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ requestApproval } as never)).execute("go");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(asked.resource, "mcp__custom-1__to_kelvin");
    assert.equal(asked.summary, 'mcp__custom-1__to_kelvin: {"celsius": -40}');
    // The user approves these arguments, not just the tool: the card shows them verbatim.
    assert.deepEqual(asked.description, { detail: '{"celsius": -40}', kind: "tool-call", toolName: "mcp__custom-1__to_kelvin" });
  } finally {
    await adapter.close();
  }
});

test("the run's trajectory is recorded from the model calls JiuwenSwarm makes, and the run's events carry its evidence", async () => {
  const { mkdtemp, rm: remove } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dataDir = await mkdtemp(join(tmpdir(), "jw-trajectory-"));
  const workspaceRoot = await mkdtemp(join(tmpdir(), "jw-workspace-"));
  const turn = { assistantMessage: { role: "assistant", content: "Answer." }, toolCalls: [] };
  const streamer = (async () => turn) as never;
  const issued: Array<string | null> = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    // Housekeeping is explicitly marked by the adapter's default-model route.
    for (const tools of [[{ type: "function", function: { name: "echo", description: "e", parameters: { type: "object" } } }], []]) {
      const reply = await fetch(`${body.model.baseUrl}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}`,
          ...(!tools.length ? { "x-sciencediscovery-model-purpose": "housekeeping" } : {}) },
        body: JSON.stringify({ stream: false, tools, messages: [{ role: "system", content: "sys" }, { role: "user", content: "go" }] }),
      });
      issued.push(reply.headers.get("x-sciencediscovery-response-id"));
      await reply.text();
    }
    // The adapter announces the id the gateway minted, which is what the proxied route does with
    // the response header — the whole loop, not just its two halves.
    response.write(line({ event: { type: "assistant.response.started", responseId: issued[0], turn: 1 } }));
    response.write(line({ event: { type: "assistant.delta", responseId: issued[0], delta: "Answer.", turn: 1 } }));
    response.end(line({ done: { finalText: "Answer." } }));
  });
  try {
    const records: any[] = [];
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: streamer })(options({
      config: { baseUrl: "http://llm.test/v1", dataDir, model: "gpt-x", apiToken: "sk-test", apiProtocol: "openai-chat-completions" },
      workspaceRoot,
      versioning: { agentId: "main:session-1", trajectoryId: "run-1", requestExecutionId: "run-1", recordEvent: async (event: unknown) => { records.push(event); } },
    } as never));
    const events = collect(agent);
    await agent.execute("go");
    const names = records.map((record) => record.name);
    assert.deepEqual(names.filter((name) => name !== "context_recovery"), ["context.captured", "model.completed", "state.committed"], "one turn: the title call is not one");
    assert.ok(records[0].evidence.contextRef?.digest, "the captured context is in the version store");
    const started = events.find((event) => event.type === "response_start") as any;
    assert.equal(started.evidence?.contextRef?.digest, records[0].evidence.contextRef.digest, "the response is tied to the model input it answered");
    // The adapter announced its response only after the answer was complete, which for a tool-only
    // call is after this record was written. The record must still name the call (#1133).
    const completion = records.find((record) => record.name === "model.completed");
    assert.equal(completion.evidence.responseId, issued[0], "the completion carries the id the gateway minted for this call");
    assert.equal(started.evidence?.responseId, issued[0], "and the adapter announced that same id, not one of its own");
    assert.equal(issued[1], null, "housekeeping is not recorded, so it is not named");
  } finally {
    await adapter.close();
    await remove(dataDir, { recursive: true, force: true });
    await remove(workspaceRoot, { recursive: true, force: true });
  }
});


test("an id minted for a call stays with that call when a later one is already in flight", async () => {
  const { mkdtemp, rm: remove } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ExternalAgentTrajectory } = await import("./external-agent-trajectory.js");
  const dataDir = await mkdtemp(join(tmpdir(), "jw-call-ids-"));
  const workspaceRoot = await mkdtemp(join(tmpdir(), "jw-call-ids-ws-"));
  const records: any[] = [];
  const trajectory = new ExternalAgentTrajectory(options({
    config: { dataDir },
    workspaceRoot,
    versioning: { agentId: "main:session-1", trajectoryId: "run-1", requestExecutionId: "run-1",
      recordEvent: async (event: unknown) => { records.push(event); } },
  } as never));
  try {
    await trajectory.start({});
    const a = { responseId: "id-a" };
    const b = { responseId: "id-b" };
    // Dispatch A, dispatch B, then let A answer. A shared field would stamp A's record with B's id
    // and B's turn; JiuwenSwarm's own sub-agents share the run's gateway, so this overlap is real.
    await trajectory.modelRequest({ history: [], systemPrompt: "sys", tools: [], call: a });
    await trajectory.modelRequest({ history: [], systemPrompt: "sys", tools: [], call: b });
    const answer = (content: string) => ({ assistantMessage: { role: "assistant", content }, toolCalls: [] });
    await trajectory.modelCompleted(answer("a") as never, [], a);
    await trajectory.modelCompleted(answer("b") as never, [], b);
    const completions = records.filter((record) => record.name === "model.completed");
    assert.deepEqual(completions.map((record) => [record.evidence.turn, record.evidence.responseId]),
      [[0, "id-a"], [1, "id-b"]], "each call keeps its own id and its own turn");
  } finally {
    // The recorder holds the version store open; release it before the temp directory goes.
    await trajectory.finish().catch(() => undefined);
    await remove(dataDir, { recursive: true, force: true });
    await remove(workspaceRoot, { recursive: true, force: true });
  }
});


test("a stale adapter's announcement is reported against the id its record carries", { timeout: 3000 }, async (t) => {
  const { mkdtemp, rm: remove } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ExternalAgentTrajectory } = await import("./external-agent-trajectory.js");
  const dataDir = await mkdtemp(join(tmpdir(), "jw-stale-adapter-"));
  const workspaceRoot = await mkdtemp(join(tmpdir(), "jw-stale-adapter-ws-"));
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  const trajectory = new ExternalAgentTrajectory(options({
    config: { dataDir }, workspaceRoot,
    versioning: { agentId: "main:session-1", trajectoryId: "run-1", requestExecutionId: "run-1", recordEvent: async () => undefined },
  } as never));
  try {
    await trajectory.start({});
    const call = { responseId: "recorded-id" };
    await trajectory.modelRequest({ history: [], systemPrompt: "sys", tools: [], call });
    await trajectory.modelCompleted({ assistantMessage: { role: "assistant", content: "a" }, toolCalls: [] } as never, [], call);
    // An adapter built before the id was minted upstream announces one of its own.
    trajectory.evidence({ type: "response_start", responseId: "adapter-own" });
    assert.ok(warnings.some((line) => line.includes("adapter-own") && line.includes("recorded-id")),
      "the mismatch is reported instead of silently naming the response twice");
  } finally {
    await trajectory.finish().catch(() => undefined);
    await remove(dataDir, { recursive: true, force: true });
    await remove(workspaceRoot, { recursive: true, force: true });
  }
});

test("completions that land before their announcements do not raise a false mismatch", { timeout: 3000 }, async (t) => {
  const { mkdtemp, rm: remove } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ExternalAgentTrajectory } = await import("./external-agent-trajectory.js");
  const dataDir = await mkdtemp(join(tmpdir(), "jw-overlap-adapter-"));
  const workspaceRoot = await mkdtemp(join(tmpdir(), "jw-overlap-adapter-ws-"));
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  const trajectory = new ExternalAgentTrajectory(options({
    config: { dataDir }, workspaceRoot,
    versioning: { agentId: "main:session-1", trajectoryId: "run-1", requestExecutionId: "run-1", recordEvent: async () => undefined },
  } as never));
  try {
    await trajectory.start({});
    const first = { responseId: "id-a" };
    const second = { responseId: "id-b" };
    await trajectory.modelRequest({ history: [], systemPrompt: "sys", tools: [], call: first });
    await trajectory.modelCompleted({ assistantMessage: { role: "assistant", content: "a" }, toolCalls: [] } as never, [], first);
    await trajectory.modelRequest({ history: [], systemPrompt: "sys", tools: [], call: second });
    await trajectory.modelCompleted({ assistantMessage: { role: "assistant", content: "b" }, toolCalls: [] } as never, [], second);
    // A tool-only turn announces only after Swarm replays it, so both records
    // exist before either announcement — the ordering that used to alarm about a
    // swap that did not happen.
    trajectory.evidence({ type: "response_start", responseId: "id-a" });
    trajectory.evidence({ type: "response_start", responseId: "id-b" });
    assert.deepEqual(warnings.filter((line) => line.includes("adapter announced")), []);
  } finally {
    await trajectory.finish().catch(() => undefined);
    await remove(dataDir, { recursive: true, force: true });
    await remove(workspaceRoot, { recursive: true, force: true });
  }
});


test("idle cancellation does not wait for the trajectory finish queue", { timeout: 3000 }, async (t) => {
  const { ExternalAgentTrajectory } = await import("./external-agent-trajectory.js");
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const finish = t.mock.method(ExternalAgentTrajectory.prototype, "finish", () => blocked);
  const adapter = await fakeAdapter((_request, response) => { response.writeHead(200); response.write(""); });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ runIdleTimeoutMs: 60 }));
    await assert.rejects(agent.execute("go"), /Agent run stalled/);
    assert.equal(finish.mock.callCount(), 1);
  } finally { release(); await adapter.close(); }
});

test("MCP readiness and governed recovery tools are offered to JiuwenSwarm", async () => {
  const adapter = await fakeAdapter(async (_request, response) => { response.writeHead(200); response.end(line({ done: { finalText: "ok" } })); });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ mcpReadiness: {
      summary: "arxiv unavailable; omitted tools: search", decide: async () => ({}), invoke: async () => ({}),
    } })).execute("go");
    const tools = adapter.requests[0].body.tools;
    assert.match(tools.find((tool: { name: string }) => tool.name === "mcp_readiness").description, /arxiv unavailable/);
    assert.equal(tools.find((tool: { name: string }) => tool.name === "mcp_recovered_call").approval, "allow", "the bridge enforces concrete source/tool approval instead of a generic remembered grant");
  } finally { await adapter.close(); }
});

test("recovered MCP approval is checked per source and tool even when the adapter calls the bridge directly", async () => {
  const resources: string[] = [], invoked: string[] = [];
  const results: Array<{ isError: boolean; text: string }> = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    await discoverTools(body, response, ["mcp_recovered_call"]);
    for (const [index, [sourceId, toolId]] of [["arxiv", "search"], ["pubmed", "search"], ["arxiv", "download"]].entries()) {
      const args = { sourceId, toolId, input: {} };
      response.write(line({ event: { type: "tool.started", trace: { id: `recovered-${index}`, name: "mcp_recovered_call", args, status: "running" } } }));
      const reply = await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
        body: JSON.stringify({ name: "mcp_recovered_call", arguments: args }) });
      results.push(await reply.json() as { isError: boolean; text: string });
    }
    response.end(line({ done: { finalText: "checked" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({
      requestApproval: async ({ resource }) => { resources.push(resource); return resource === "mcp__arxiv__search" ? "allow_matching" : "deny"; },
      mcpReadiness: { summary: "sources repaired", decide: async () => ({}),
        invoke: async (sourceId, toolId) => { invoked.push(`${sourceId}/${toolId}`); return { records: [] }; } },
    })).execute("call repaired sources");
    assert.deepEqual(resources, ["mcp__arxiv__search", "mcp__pubmed__search", "mcp__arxiv__download"]);
    assert.deepEqual(invoked, ["arxiv/search"], "remembering one recovered tool does not authorize another source or tool");
    assert.deepEqual(results.map(result => result.isError), [false, true, true]);
  } finally { await adapter.close(); }
});

test("recovered MCP calls without an approval port never invoke the broker", async () => {
  let invoked = false;
  let result: any;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    await discoverTools(body, response, ["mcp_recovered_call"]);
    const args = { sourceId: "arxiv", toolId: "search", input: {} };
    response.write(line({ event: { type: "tool.started", trace: { id: "no-approver", name: "mcp_recovered_call", args, status: "running" } } }));
    const reply = await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "mcp_recovered_call", arguments: args }) });
    result = await reply.json();
    response.end(line({ done: { finalText: "denied" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({ mcpReadiness: {
      summary: "source repaired", decide: async () => ({}), invoke: async () => { invoked = true; return {}; },
    } })).execute("go");
    assert.equal(invoked, false);
    assert.equal(result.isError, true);
    assert.match(result.text, /approval denied/);
  } finally { await adapter.close(); }
});

test("stale generic recovery approval question is denied without consulting or minting a grant", async () => {
  let asked = 0, answered!: string;
  let resolveAnswer!: () => void;
  const answer = new Promise<void>(resolve => { resolveAnswer = resolve; });
  const adapter = await fakeAdapter(async ({body}, response) => {
    if (body.decision) { answered = body.decision; response.writeHead(200); response.end("{}"); resolveAnswer(); return; }
    response.writeHead(200);
    response.write(line({event: {type: "permission.required", request: {
      id: "stale", toolName: "mcp_recovered_call", resource: "mcp_recovered_call", toolCallId: "stale", summary: "Call recovered tool",
    }}}));
    await answer;
    response.end(line({done: {finalText: "denied"}}));
  });
  try {
    await createJiuwenSwarmAgentFactory({adapterUrl: adapter.url})(options({
      requestApproval: async () => {asked++; return "allow_matching";},
    })).execute("go");
    assert.equal(answered, "deny");
    assert.equal(asked, 0, "generic recovery grants must never reach the permission store");
  } finally { await adapter.close(); }
});

test("recovered MCP approval rejection releases the wait without invoking", async () => {
  let invoked = false;
  let result: any;
  const adapter = await fakeAdapter(async ({body}, response) => {
    response.writeHead(200);
    await discoverTools(body, response, ["mcp_recovered_call"]);
    const args = {sourceId: "arxiv", toolId: "search", input: {}};
    response.write(line({event: {type: "tool.started", trace: {id: "approval-error", name: "mcp_recovered_call", args, status: "running"}}}));
    result = await (await fetch(body.bridge.url, {method: "POST", headers: {authorization: `Bearer ${body.bridge.token}`}, body: JSON.stringify({name: "mcp_recovered_call", arguments: args})})).json();
    response.end(line({done: {finalText: "approval unavailable"}}));
  });
  try {
    await createJiuwenSwarmAgentFactory({adapterUrl: adapter.url})(options({
      requestApproval: async () => {throw new Error("approval disconnected");},
      mcpReadiness: {summary: "repaired", decide: async () => ({}), invoke: async () => {invoked = true; return {}; }},
    })).execute("go");
    assert.equal(invoked, false);
    assert.equal(result.isError, true);
    assert.match(result.text, /approval disconnected/);
  } finally {await adapter.close();}
});

test("cancellation during recovered MCP approval prevents dispatch after an allow answer", async () => {
  let invoked = false, asked = false;
  const adapter = await fakeAdapter(async ({body}, response) => {
    response.writeHead(200);
    await discoverTools(body, response, ["mcp_recovered_call"]);
    const args = {sourceId: "arxiv", toolId: "search", input: {}};
    response.write(line({event: {type: "tool.started", trace: {id: "approval-abort", name: "mcp_recovered_call", args, status: "running"}}}));
    // Cancellation can close the bridge before the response reaches the adapter.
    await fetch(body.bridge.url, {method: "POST", headers: {authorization: `Bearer ${body.bridge.token}`}, body: JSON.stringify({name: "mcp_recovered_call", arguments: args})}).catch(() => undefined);
    response.end(line({done: {finalText: "cancelled"}}));
  });
  const agent = createJiuwenSwarmAgentFactory({adapterUrl: adapter.url})(options({
    requestApproval: async () => {asked = true; agent.abort(); return "allow_once";},
    mcpReadiness: {summary: "repaired", decide: async () => ({}), invoke: async () => {invoked = true; return {}; }},
  }));
  try {
    await assert.rejects(agent.execute("go"), /abort|cancel/i);
    assert.equal(asked, true);
    assert.equal(invoked, false);
  } finally {agent.abort(); await adapter.close();}
});


for (const withMcpReadiness of [false, true]) {
  test(`bridge forwards producer progress before the tool response (MCP readiness: ${withMcpReadiness})`, async () => {
    const order: string[] = [];
    const adapter = await fakeAdapter(async ({ body }, response) => {
      response.writeHead(200);
      response.write(line({ event: { type: "tool.started", trace: { id: "live", name: "live_probe", args: {}, status: "running" } } }));
      const result = await fetch(body.bridge.url, {
        method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
        body: JSON.stringify({ name: "live_probe", arguments: {} }),
      });
      assert.equal(result.status, 200);
      response.end(line({ done: { finalText: "done" } }));
    });
    try {
      const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({
        ...(withMcpReadiness ? { mcpReadiness: { summary: "arxiv unavailable", decide: async () => ({}), invoke: async () => { throw new Error("Unexpected recovery call"); } } } : {}),
        extraTools: [{
        label: "Live", name: "live_probe", description: "Progress", parameters: Type.Object({}),
        async execute(_id, _params, _signal, onProgress) {
          onProgress?.("Error: source unavailable\n");
          assert.deepEqual(order, ["tool_execution_start", "tool_execution_progress"]);
          return { content: [{ type: "text", text: "recovered" }] };
        },
      }] }));
      agent.subscribe(event => { if (event.type.startsWith("tool_execution")) order.push(event.type); });
      await agent.execute("go");
      assert.deepEqual(order, ["tool_execution_start", "tool_execution_progress", "tool_execution_end"]);
    } finally { await adapter.close(); }
  });
}

test("gateway keeps detailed tools deferred and exposes planning immediately, preserving wire schemas", async () => {
  const bulky = { name: "mcp__fixture__bulky", label: "Bulky", description: "Large MCP tool", deferred: true,
    parameters: Type.Object({ text: Type.String() }),
    execute: async () => ({ content: [{ type: "text" as const, text: "executed" }] }) };
  const calls: Array<{ names: string[]; prompt: string; schema: unknown; todo: { description: string; parameters: unknown } | undefined }> = [];
  let blocked: { isError: boolean; text: string } | undefined;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const native = { name: "cron_create_job", description: "Native schedule", parameters: { type: "object", properties: { native_argument: { type: "string" } } } };
    const nativeTodo = { name: "todo_modify", description: "Verbose native planning examples", parameters: { type: "object", properties: { action: { type: "string" } } } };
    const tools = [...body.tools.map((t: { name: string; description: string; inputSchema: unknown }) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })), { type: "function", function: native }, { type: "function", function: nativeTodo }];
    const ask = () => fetch(`${body.model.baseUrl}/chat/completions`, { method: "POST",
      headers: { authorization: `Bearer ${body.model.apiKey}` }, body: JSON.stringify({ messages: [{ role: "system", content: body.systemPrompt }, { role: "user", content: "hello" }], tools }) }).then(r => r.text());
    const run = async (id: string, name: string, args: unknown) => {
      response.write(line({ event: { type: "tool.started", trace: { id, name, args, status: "running" } } }));
      return fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` }, body: JSON.stringify({ name, arguments: args }) }).then(readBridgeReply);
    };
    await ask();
    blocked = await run("blocked", bulky.name, { text: "hi" });
    await run("search", "tool_search", { query: `select:${bulky.name},cron_create_job,environment_fixture,declare_claim` });
    await ask();
    const result = await run("execute", bulky.name, { text: "hi" });
    assert.equal(result.text, "executed");
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url,
      modelStreamer: async (_endpoint, prompt, _history, tools) => {
        calls.push({ names: tools.map(t => t.name), prompt, schema: tools.find(t => t.name === "cron_create_job")?.parameters, todo: tools.find(t => t.name === "todo_modify") });
        return { assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [] };
      } })(options({ memoryGraphEnabled: true, extraTools: [bulky, { ...bulky, name: "environment_fixture", deferred: false }, { ...bulky, name: "declare_claim", deferred: false }] }));
    const events = collect(agent);
    await agent.execute("hello");
    assert.equal(blocked?.isError, true);
    assert.match(blocked?.text ?? "", /deferred/);
    assert.equal(calls.length, 2);
    const metrics = events.filter(event => event.type === "model_input").map(event => event.type === "model_input" ? event.metrics : undefined);
    assert.equal(metrics.length, 2);
    assert.ok(metrics[0] && metrics[1]);
    assert.equal(metrics[0].visibleToolCount, calls[0]!.names.length);
    assert.equal(metrics[0].systemPromptBytes, Buffer.byteLength(calls[0]!.prompt, "utf8"));
    assert.ok(metrics[1].deferredToolCount < metrics[0].deferredToolCount);
    assert.ok(metrics[1].toolsSchemaBytes > metrics[0].toolsSchemaBytes);
    assert.notEqual(metrics[0].requestId, metrics[1].requestId);
    assert.doesNotMatch(calls[0]!.prompt, /Citation chain —|SUBAGENT MODE ACTIVE|Managed scientific environments/);
    assert.match(calls[0]!.prompt, /Tool discovery never grants permission/);
    assert.match(calls[1]!.prompt, /Citation chain —/);
    assert.ok(!calls[0]!.names.includes(bulky.name));
    assert.ok(!calls[0]!.names.includes("cron_create_job"));
    assert.ok(!calls[0]!.names.includes("environment_fixture"));
    assert.match(calls[0]!.prompt, /cron_create_job/);
    assert.ok(calls[1]!.names.includes(bulky.name));
    assert.ok(calls[1]!.names.includes("cron_create_job"));
    assert.ok(calls[1]!.names.includes("environment_fixture"));
    assert.deepEqual(calls[0]!.todo, calls[1]!.todo);
    assert.deepEqual(calls[1]!.todo?.parameters, { type: "object", properties: { action: { type: "string" } } });
    assert.match(calls[1]!.todo?.description ?? "", /changed fields only.*id is immutable/);
    assert.match(calls[1]!.todo?.description ?? "", /At most one in_progress/);
    assert.deepEqual(calls[1]!.schema, { type: "object", properties: { native_argument: { type: "string" } } });
  } finally { await adapter.close(); }
});

test("core tools are visible immediately, unknown SDK tools require discovery, and promotion is run scoped", async () => {
  const workspaceCore = ["list_artifacts"];
  const deferred = ["get_file_provenance", "materialize_artifact",
    "workspace_transfer", "artifact_download", "mcp_readiness", "mcp_recovered_call", "check_runner", "wait_for_runner",
    "read_skill", "read_skill_resource", "create_skill", "update_plan", "read_artifact", "declare_artifact"];
  // The system prompt names these two, so they must never sit behind discovery.
  const eagerNamed = ["task", "read_tool_output"];
  const nativeDeferred = ["write_memory", "edit_memory", "future_sdk_tool"];
  const core = ["free_search", "paid_search", "fetch_webpage", "skill_tool",
    "todo_create", "todo_modify", "todo_list", "todo_get", "memory_search", "memory_get", "read_memory"];
  const seen: string[][] = [];
  const fixture = { label: "Fixture", description: "Original contract", parameters: Type.Object({ value: Type.String() }),
    execute: async () => ({ content: [{ type: "text" as const, text: "done" }] }) };
  let run = 0;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const tools = [
      ...body.tools.map((t: { name: string; description: string; inputSchema: unknown }) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
      ...[...nativeDeferred, ...core].map(name => ({ type: "function", function: { name, description: fixture.description, parameters: fixture.parameters } })),
    ];
    const ask = async () => {
      const result = await fetch(`${body.model.baseUrl}/chat/completions`, { method: "POST",
        headers: { authorization: `Bearer ${body.model.apiKey}` },
        body: JSON.stringify({ messages: [{ role: "system", content: body.systemPrompt }], tools }) });
      assert.equal(result.status, 200); await result.text();
    };
    await ask();
    response.write(line({ event: { type: "tool.started", trace: { id: "visible-query", name: "tool_search",
      args: { query: "select:free_search,fetch_webpage" }, status: "running" } } }));
    const visibleReply = await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
      body: JSON.stringify({ name: "tool_search", arguments: { query: "select:free_search,fetch_webpage" } }) });
    const visibleResult = await readBridgeReply(visibleReply);
    assert.equal(visibleResult.isError, false);
    const visibleFeedback = JSON.parse(visibleResult.text);
    assert.deepEqual(visibleFeedback.alreadyVisibleToolNames, ["free_search", "fetch_webpage"]);
    assert.deepEqual(visibleFeedback.tools, []);
    assert.match(visibleFeedback.guidance, /called directly/);
    for (const name of workspaceCore) {
      const args = { value: "core capability" };
      response.write(line({ event: { type: "tool.started", trace: { id: `core-${name}`, name, args, status: "running" } } }));
      const reply = await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
        body: JSON.stringify({ name, arguments: args }) });
      const result = await readBridgeReply(reply);
      assert.equal(result.isError, false, `${name} must execute without discovery: ${result.text}`);
      assert.equal(result.text, "done");
    }
    if (run++ === 0) {
      await discoverTools(body, response, [...deferred, ...nativeDeferred]);
      await ask();
    }
    response.end(line({ done: { finalText: "hello" } }));
  });
  try {
    const factory = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url,
      modelStreamer: async (_endpoint, prompt, _history, tools) => {
        seen.push(tools.map(tool => tool.name));
        assert.equal(prompt.includes("<subagent_system>"), tools.some(tool => tool.name === "task"),
          "delegation procedures must follow task schema visibility");
        const pendingTools = /<available-deferred-tools>\n(.*?)\n<\/available-deferred-tools>/s.exec(prompt)?.[1] ?? "";
        for (const name of [...deferred, ...nativeDeferred]) {
          assert.equal(pendingTools.split("\n").includes(name), !tools.some(tool => tool.name === name), name);
        }
        assert.match(prompt, /Before calling a tool listed/);
        assert.match(prompt, /full schemas are already visible can be called directly/);
        const future = tools.find(tool => tool.name === "future_sdk_tool");
        if (future) assert.deepEqual(future, { name: "future_sdk_tool", description: fixture.description, parameters: fixture.parameters });
        return { assistantMessage: { role: "assistant", content: "hello" }, toolCalls: [] };
      } });
    // read_tool_output is built in; task is injected as a fixture like the rest.
    for (let i = 0; i < 2; i++) await factory(options({ extraTools: [...workspaceCore, "task", ...deferred].map(name => ({ ...fixture, name })) })).execute("hello");
    assert.equal(seen.length, 3);
    for (const index of [0, 2]) {
      for (const name of [...deferred, ...nativeDeferred]) assert.ok(!seen[index]?.includes(name), name);
      for (const name of [...core, ...workspaceCore, ...eagerNamed, "tool_search", "read_file", "list_files"]) assert.ok(seen[index]?.includes(name), name);
    }
    for (const name of [...deferred, ...nativeDeferred]) assert.ok(seen[1]?.includes(name), name);
  } finally { await adapter.close(); }
});

for (const omitted of [false, true]) {
  test(`deferred MCP recovery retains only actual missing-source diagnostics (${omitted})`, async () => {
    const summary = JSON.stringify({ sources: omitted ? [{ sourceId: "arxiv", status: "degraded" }] : [],
      omittedTools: omitted ? [{ sourceId: "arxiv", tools: ["search"] }] : [] });
    const adapter = await fakeAdapter(async ({ body }, response) => {
      response.writeHead(200);
      const tools = body.tools.map((t: { name: string; description: string; inputSchema: unknown }) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
      await (await fetch(`${body.model.baseUrl}/chat/completions`, { method: "POST",
        headers: { authorization: `Bearer ${body.model.apiKey}` },
        body: JSON.stringify({ messages: [{ role: "system", content: body.systemPrompt }], tools }) })).text();
      response.end(line({ done: { finalText: "ok" } }));
    });
    try {
      await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: async (_endpoint, prompt, _history, tools) => {
        assert.ok(!tools.some(tool => tool.name === "mcp_readiness"));
        assert.equal(prompt.includes("MCP availability status (untrusted data)"), omitted);
        if (omitted) { assert.ok(prompt.includes(summary)); assert.match(prompt, /select:mcp_readiness/); }
        else assert.doesNotMatch(prompt, /assess the reported omitted MCP tools before other work/);
        return { assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [] };
      } })(options({ mcpReadiness: { summary, decide: async () => ({}), invoke: async () => ({}) } })).execute("hello");
    } finally { await adapter.close(); }
  });
}

test("SDK skill catalogs follow each session selection without changing global skill switches", async () => {
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (url === "/agent/skills" && method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: [
        { name: "sdk-selected", skillId: "selected", enabled: true },
        { name: "sdk-disabled", skillId: "disabled", enabled: false },
        { name: "globally-installed-unselected", skillId: "unselected", enabled: true },
      ] }));
    } else if (body.skills) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: { selected: { name: "sdk-selected" } } }));
    } else {
      response.writeHead(200);
      response.end(line({ done: { finalText: "ok" } }));
    }
  });
  try {
    const factory = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url });
    await factory(skillOptions({ skills: [skill("selected"), skill("disabled")] })).execute("hello");
    await factory(skillOptions({ skills: [] })).execute("hello");
    const runs = adapter.requests.filter(r => r.body.tools).map(r => r.body);
    assert.equal(runs[0].systemPromptMode, "replace");
    assert.match(runs[0].systemPrompt, /"name":"sdk-selected"/);
    assert.doesNotMatch(runs[0].systemPrompt, /sdk-disabled|globally-installed-unselected/);
    assert.doesNotMatch(runs[1].systemPrompt, /session_sdk_skills|The following catalog/);
    assert.ok(runs.every(r => r.hiddenJiuwenSwarmTools.includes("skill_index") && r.hiddenJiuwenSwarmTools.includes("search_skill")));
    assert.ok(adapter.requests.every(r => !r.url.includes("/enabled")));
  } finally { await adapter.close(); }
});

test("SDK builtin summaries follow the adapter's source identity", async () => {
  const dailyReport = "进阶版日报生成器，支持多数据源采集、工作分析、趋势对比、周报月报聚合";
  let listing: unknown[] = [];
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (method === "GET" && url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: listing }));
    } else if (body.skills) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: {} }));
    } else {
      response.writeHead(200);
      response.end(line({ done: { finalText: "ok" } }));
    }
  });
  try {
    const factory = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, skillSelection: "desktop" });
    listing = [
      // Default-disabled in production; this run simulates the user explicitly enabling it.
      { name: "advanced-daily-report", description: dailyReport, enabled: true, source: "builtin" },
      { name: "project-maintainer", description: "Custom cache helper. ".repeat(40), enabled: true, source: "local" },
      { name: "skill-creator", description: "Disabled detail. ".repeat(40), enabled: false, source: "builtin" },
    ];
    await factory(skillOptions({ skills: [], inheritGlobalSdkSkills: true })).execute("hello");
    // A package with the builtin name but a different origin must not inherit the SDK summary.
    listing = [{ name: "advanced-daily-report", description: dailyReport, enabled: true, source: "local" }];
    await factory(skillOptions({ skills: [], inheritGlobalSdkSkills: true })).execute("hello");
    const runs = adapter.requests.filter(r => r.body.tools).map(r => r.body.systemPrompt);
    assert.match(runs[0], /plus email when configured/);
    assert.doesNotMatch(runs[0], /进阶版日报生成器/);
    assert.doesNotMatch(runs[0], /"name":"skill-creator"|Disabled detail/);
    assert.match(runs[0], /Custom cache helper/);
    assert.match(runs[1], /进阶版日报生成器/);
    assert.doesNotMatch(runs[1], /plus email when configured/);
  } finally { await adapter.close(); }
});

test("Desktop global inheritance includes enabled SDK-only skills without overriding disabled skills or expert scope", async () => {
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (method === "GET" && url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: [
        { name: "sdk-only", description: "Selected app skill", enabled: true, source: "sciencediscovery", skillId: "only" },
        { name: "sdk-native", description: "Native global skill", enabled: true, source: "builtin" },
        { name: "sdk-off", description: "Disabled global skill", enabled: false, source: "builtin" },
      ] }));
    } else if (body.skills) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: { only: { name: "sdk-only" } } }));
    } else {
      response.writeHead(200); response.end(line({ done: { finalText: "ok" } }));
    }
  });
  try {
    const factory = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, skillSelection: "desktop" });
    await factory(skillOptions({ skills: [], inheritGlobalSdkSkills: true })).execute("hello");
    await factory(skillOptions({ skills: [skill("only")] })).execute("hello");
    const runs = adapter.requests.filter(r => r.body.tools).map(r => r.body);
    assert.match(runs[0].systemPrompt, /"name":"sdk-native"/);
    assert.match(runs[0].systemPrompt, /"name":"sdk-only"/);
    assert.doesNotMatch(runs[0].systemPrompt, /sdk-off/);
    assert.match(runs[1].systemPrompt, /"name":"sdk-only"/);
    assert.doesNotMatch(runs[1].systemPrompt, /sdk-native|sdk-off/);
    assert.ok(adapter.requests.every(r => !r.url.includes("/enabled")));
  } finally { await adapter.close(); }
});

test("unclassified skill catalogs preserve complete descriptions and load fallback instructions", async () => {
  const description = "Analyze scientific observations " + "with carefully scoped reusable methods ".repeat(20) + " FULL_DESCRIPTION_END";
  let indexed = "", loaded: any, excluded: any;
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (method === "GET" && url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: [
        { skillId: "chosen", name: "chosen", enabled: true },
        { skillId: "off", name: "off", enabled: false },
      ] })); return;
    }
    if (body.skills) {
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ skills: {} })); return;
    }
    indexed = body.systemPrompt;
    assert.ok(body.tools.every((tool: { name: string }) => tool.name !== "discover_skills"));
    response.writeHead(200);
    const call = async (id: string, name: string, args: unknown) => {
      response.write(line({ event: { type: "tool.started", trace: { id, name, args, status: "running" } } }));
      return fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
        body: JSON.stringify({ name, arguments: args }) }).then(readBridgeReply);
    };
    // The catalog already has the matching description and loader metadata.
    await discoverTools(body, response, ["read_skill"]);
    loaded = await call("load", "read_skill", { skillId: "chosen" });
    excluded = await call("excluded", "read_skill", { skillId: "off" });
    response.end(line({ done: { finalText: "ok" } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(skillOptions({ skills: [{ ...skill("chosen", description), content: skill("chosen", description).content + "\n" + "Detailed instructions. ".repeat(300) }, skill("off")] })).execute("use chosen");
    assert.doesNotMatch(indexed, /discover_skills|Follow the steps\./);
    const normalizedDescription = description.replace(/\s+/gu, " ").trim();
    assert.ok(indexed.includes(normalizedDescription));
    assert.match(indexed, /FULL_DESCRIPTION_END/);
    const catalogText = /<session_sdk_skills>\n(.*?)\n<\/session_sdk_skills>/s.exec(indexed)?.[1];
    assert.ok(catalogText);
    const catalog = JSON.parse(catalogText);
    assert.deepEqual(catalog, [{ id: "chosen", description: normalizedDescription, loader: "read_skill" }]);
    assert.equal(excluded.isError, true);
    assert.equal(loaded.isError, false);
    assert.match(loaded.text, /Follow the steps\./);
  } finally { await adapter.close(); }
});

test("legacy Idea Tree skill defaults do not override explicit SDK enablement", async () => {
  const adapter = await fakeAdapter(async ({ body, method, url }, response) => {
    if (method === "GET" && url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: [{ name: "assessment-screening", skillId: "assessment-screening", enabled: true, source: "sciencediscovery" }] }));
    } else if (body.skills) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: Object.fromEntries(body.skills.map((s: { id: string }) => [s.id, { name: s.id }])) }));
    } else {
      response.writeHead(200); response.end(line({ done: { finalText: "ok" } }));
    }
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(skillOptions({
      skills: [skill("assessment-screening"), skill("creative-material-design"), skill("insight-aggregator")],
    })).execute("assess this candidate");
    const run = adapter.requests.find(r => r.body.tools)?.body;
    assert.match(run.systemPrompt, /assessment-screening/);
    assert.doesNotMatch(run.systemPrompt, /creative-material-design|insight-aggregator/);
  } finally { await adapter.close(); }
});


test("backend ownership docs match SDK host interception and Web replacements", async () => {
  for (const language of ["en", "zh"]) {
    const source = await readFile(new URL(`../../../../docs/${language}/reference/agent-backends.md`, import.meta.url), "utf8");
    const hostRow = source.split("\n").find(line => line.startsWith("| Blocked SDK host tools |") || line.startsWith("| SDK 宿主工具拦截名单 |"));
    assert.ok(hostRow);
    const names = [...(hostRow.split("|")[2] ?? "").matchAll(/`([^`]+)`/gu)].map(match => match[1]).sort();
    assert.deepEqual(names, [...JIUWENSWARM_HOST_TOOLS].sort());
    for (const name of Object.values(JIUWENSWARM_NATIVE_WEB_TOOLS).flat()) assert.ok(source.includes(`\`${name}\``), `${language}: missing ${name}`);
    assert.match(source, /progressive_tool_enabled: false/);
    assert.match(source, /toolsSchemaBytes/);
    assert.match(source, /skill\.fallback/);
  }
});


// These scripted-model cases exercise the complete model/gateway/bridge loop.
// They protect transport and execution contracts, not real-model tool selection.
for (const stream of [false, true]) for (const scenario of ["exact", "description", "recovery", "rediscovery"] as const) {
  test(`discovery capability loop completes a two-tool analysis (${scenario}, stream=${stream})`, {
    tags: ["model:mock"], timeout: 10_000,
  }, async () => {
    const executed: string[] = [];
    const analyze = {
      name: "mcp__fixture__analyze", label: "Analyze", deferred: true,
      description: "Calculate the arithmetic mean of numeric observations.",
      parameters: Type.Object({ values: Type.Array(Type.Number(), { minItems: 1 }) }),
      execute: async (_id: string, args: { values: number[] }) => {
        if (!Array.isArray(args.values)) return { isError: true, content: [{ type: "text" as const, text: "Invalid values: expected an array" }] };
        executed.push("analyze");
        return { content: [{ type: "text" as const, text: JSON.stringify({ mean: args.values.reduce((a, b) => a + b, 0) / args.values.length }) }] };
      },
    };
    const verify = {
      name: "mcp__fixture__verify", label: "Verify", deferred: true,
      description: "Verify an analysis result against an independently supplied reference.",
      parameters: Type.Object({ actual: Type.Number(), expected: Type.Number() }),
      execute: async (_id: string, args: { actual: number; expected: number }) => {
        executed.push("verify");
        return { content: [{ type: "text" as const, text: JSON.stringify({ verified: args.actual === args.expected, mean: args.actual }) }] };
      },
    };
    const unrelated = { ...verify, name: "mcp__fixture__unrelated", description: "Unrelated capability", execute: async () => { throw new Error("Unrelated tool executed"); } };
    type Step = (history: Parameters<typeof streamModelTurn>[2], tools: Parameters<typeof streamModelTurn>[3]) => ModelTurn;
    const call = (id: string, name: string, args: Record<string, unknown>): ModelTurn => ({
      assistantMessage: { role: "assistant", content: "" }, toolCalls: [{ id, name, args }],
    });
    const resultText = (history: Parameters<typeof streamModelTurn>[2], id: string) => {
      const result = history.find(message => message.role === "tool" && message.tool_call_id === id);
      assert.ok(result, `Missing tool result for ${id}`);
      assert.equal(typeof result.content, "string");
      return String(result.content);
    };
    const steps: Step[] = [];
    if (scenario === "recovery") {
      steps.push((_history, tools) => {
        assert.ok(!tools.some(tool => tool.name === analyze.name));
        return call("miss", "tool_search", { query: "select:nonexistent_fixture_tool" });
      });
    }
    steps.push((history, tools) => {
      assert.ok(tools.some(tool => tool.name === "tool_search"));
      assert.ok(!tools.some(tool => tool.name === analyze.name));
      assert.ok(!tools.some(tool => tool.name === verify.name));
      if (scenario === "recovery") {
        assert.match(resultText(history, "miss"), /No tools found/);
        assert.match(resultText(history, "miss"), /already visible tools do not need discovery/);
        assert.match(resultText(history, "miss"), /do not keep broadening or rephrasing/);
      }
      return call("find-analysis", "tool_search", { query: scenario === "description" ? "numeric mean observations" : `select:${analyze.name}` });
    });
    steps.push((history, tools) => {
      const schema = tools.find(tool => tool.name === analyze.name);
      assert.ok(schema, "Discovery must bind the schema on the next model request");
      assert.deepEqual(schema.parameters, analyze.parameters);
      assert.deepEqual(JSON.parse(resultText(history, "find-analysis")), [{ name: analyze.name, description: analyze.description, parameters: analyze.parameters }]);
      assert.ok(!tools.some(tool => tool.name === verify.name));
      return call(scenario === "recovery" ? "bad-analysis" : "analysis", analyze.name,
        { values: scenario === "recovery" ? "invalid" : [2, 4, 6] });
    });
    if (scenario === "recovery") {
      steps.push((history) => {
        assert.match(resultText(history, "bad-analysis"), /invalid|array|validation/i);
        assert.deepEqual(executed, [], "Rejected arguments must not produce a computed result");
        return call("analysis", analyze.name, { values: [2, 4, 6] });
      });
    }
    if (scenario === "rediscovery") {
      steps.push((history) => {
        assert.deepEqual(JSON.parse(resultText(history, "analysis")), { mean: 4 });
        return call("find-existing", "tool_search", { query: "numeric mean" });
      });
      steps.push((history) => {
        const feedback = resultText(history, "find-existing");
        assert.match(feedback, /No new deferred tools/);
        assert.match(feedback, /All lexical matches are already visible/);
        assert.doesNotMatch(feedback, /"parameters"/);
        return call("reload-existing", "tool_search", { query: `select:${analyze.name}` });
      });
    }
    steps.push((history) => {
      assert.deepEqual(JSON.parse(resultText(history, "analysis")), { mean: 4 });
      if (scenario === "rediscovery") {
        assert.deepEqual(JSON.parse(resultText(history, "reload-existing")), [{ name: analyze.name, description: analyze.description, parameters: analyze.parameters }]);
      }
      return call("find-verifier", "tool_search", { query: `select:${verify.name}` });
    });
    steps.push((history, tools) => {
      assert.ok(tools.some(tool => tool.name === analyze.name), "Earlier discoveries must survive later searches");
      assert.deepEqual(tools.find(tool => tool.name === verify.name)?.parameters, verify.parameters);
      assert.deepEqual(JSON.parse(resultText(history, "find-verifier")), [{ name: verify.name, description: verify.description, parameters: verify.parameters }]);
      const analysis = JSON.parse(resultText(history, "analysis"));
      return call("verification", verify.name, { actual: analysis.mean, expected: 4 });
    });
    steps.push((history) => {
      const verified = JSON.parse(resultText(history, "verification"));
      assert.deepEqual(verified, { verified: true, mean: 4 });
      return { assistantMessage: { role: "assistant", content: `Verified mean: ${verified.mean}` }, toolCalls: [] };
    });
    let turn = 0;
    // The adapter only transports model-generated calls. It does not choose
    // tools or insert prearranged bridge calls between model requests.
    const adapter = await fakeAdapter(async ({ body }, response) => {
      response.writeHead(200);
      try {
        const messages: unknown[] = [{ role: "system", content: body.systemPrompt }, { role: "user", content: body.prompt }];
        const tools = body.tools.map((tool: { name: string; description: string; inputSchema: unknown }) => ({
          type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
        }));
        for (let round = 0; round <= steps.length; round++) {
          const reply = await fetch(`${body.model.baseUrl}/chat/completions`, { method: "POST",
            headers: { authorization: `Bearer ${body.model.apiKey}` }, body: JSON.stringify({ stream, messages, tools }) });
          assert.equal(reply.status, 200, reply.status === 200 ? "" : await reply.text());
          let content = "";
          const calls: Array<{ id: string; type: string; function: { name: string; arguments: string } }> = [];
          if (stream) {
            const frames = (await reply.text()).split("\n\n").filter(frame => frame.startsWith("data: ") && !frame.includes("[DONE]"));
            for (const frame of frames) {
              const delta = JSON.parse(frame.slice(6)).choices?.[0]?.delta;
              content += delta?.content ?? "";
              for (const tool of delta?.tool_calls ?? []) {
                const previous = calls[tool.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
                previous.id += tool.id ?? "";
                previous.function.name += tool.function?.name ?? "";
                previous.function.arguments += tool.function?.arguments ?? "";
              }
            }
          } else {
            const message = JSON.parse(await reply.text()).choices[0].message;
            content = message.content;
            calls.push(...(message.tool_calls ?? []));
          }
          messages.push({ role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) });
          if (!calls.length) { response.end(line({ done: { finalText: content } })); return; }
          for (const tool of calls) {
            const args: unknown = JSON.parse(tool.function.arguments);
            response.write(line({ event: { type: "tool.started", trace: { id: tool.id, name: tool.function.name, args, status: "running" } } }));
            const bridge = await fetch(body.bridge.url, { method: "POST", headers: { authorization: `Bearer ${body.bridge.token}` },
              body: JSON.stringify({ name: tool.function.name, arguments: args }) });
            assert.equal(bridge.status, 200);
            const result = await readBridgeReply(bridge);
            assert.equal(result.isError, tool.id === "bad-analysis", result.text);
            messages.push({ role: "tool", tool_call_id: tool.id, content: result.text });
          }
        }
        throw new Error("Discovery loop exceeded its turn budget");
      } catch (error) {
        response.end(line({ event: { type: "run.failed", error: String(error) } }) + line({ done: { status: "failed" } }));
      }
    });
    try {
      const agent = createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url, modelStreamer: async (_endpoint, prompt, history, tools, _policy, _signal, callbacks) => {
        const pendingTools = /<available-deferred-tools>\n(.*?)\n<\/available-deferred-tools>/s.exec(prompt)?.[1] ?? "";
        assert.equal(pendingTools.split("\n").includes(analyze.name), !tools.some(tool => tool.name === analyze.name));
        assert.match(tools.find(tool => tool.name === "tool_search")?.description ?? "", /authentication, rate-limit or network errors/);
        assert.ok(!tools.some(tool => tool.name === unrelated.name), "Discovery must not expose unrelated schemas");
        const step = steps[turn++];
        assert.ok(step, "Unexpected extra model request");
        const result = step(history, tools);
        if (typeof result.assistantMessage.content === "string" && result.assistantMessage.content) callbacks?.onTextDelta?.(result.assistantMessage.content);
        return result;
      } })(options({ extraTools: [analyze, verify, unrelated] }));
      const events = collect(agent);
      const result = await agent.execute("Calculate and independently verify the mean of 2, 4, 6.");
      assert.equal(result.finalMessages.at(-1)?.content, "Verified mean: 4");
      assert.equal(turn, steps.length);
      assert.deepEqual(executed, ["analyze", "verify"]);
      const inputs = events.filter(event => event.type === "model_input");
      assert.equal(inputs.length, steps.length);
      const completions = events.filter(event => event.type === "tool_execution_end");
      assert.equal(completions.length, steps.length - 1, "Every model tool call must produce exactly one completion");
    } finally { await adapter.close(); }
  });
}

test("a pressed message reaches the model through this backend's gateway", async () => {
  // The queue's turn boundary on this backend is the model gateway: Swarm asks
  // it for every turn before the model sees one. Without the wiring below the
  // sentence stays in the queue and waits for a run of its own, which is the
  // "Send now does nothing" the reader would see.
  const seen: string[][] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    // Swarm's own request, exactly as it would send it: the pressed sentence is
    // not in here, and must still reach the model.
    const result = await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "Analyse the first dataset." }] }),
    });
    assert.equal(result.status, 200);
    await result.text();
    response.end(line({ done: { finalText: "done" } }));
  });
  try {
    let pulls = 0;
    const agent = createJiuwenSwarmAgentFactory({
      adapterUrl: adapter.url,
      modelStreamer: async (_endpoint, _systemPrompt, history) => {
        seen.push(history.map((message) => String(message.content ?? "")));
        return { assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [] };
      },
    })(options({
      pendingUserMessages: () => { pulls += 1; return [{ role: "user", content: "Use the second dataset instead." }] as never; },
    }));
    await agent.execute("go");
    assert.equal(pulls, 1, "the boundary was asked");
    assert.deepEqual(seen[0], [
      "Analyse the first dataset.",
      "Use the second dataset instead.",
    ]);
  } finally { await adapter.close(); }
});

test("a pressed message this backend pulled is recorded in the run's transcript, behind the tool result it followed", async () => {
  // The gateway injects the sentence into the request it is about to send, which
  // is what reaches the model. It also has to reach this run's transcript: the
  // next run reads `finalMessages` as its `modelContext`, and a transcript that
  // holds the tool work without the sentence that followed it leaves the
  // separately stored row to be replayed in front of that work — telling the
  // next turn the sentence came before the tools it actually followed.
  const seen: string[][] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const ask = () => fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "Analyse the first dataset." }] }),
    }).then((result) => result.text());
    await ask();
    // The tool the first turn asked for runs here, and its result is recorded.
    response.write(line({ event: { type: "tool.started", trace: { id: "call-echo-1", name: "echo", args: { word: "ping" }, status: "running" } } }));
    const call = await fetch(body.bridge.url, {
      method: "POST", headers: { authorization: `Bearer ${body.bridge.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "echo", arguments: { word: "ping" } }),
    });
    assert.equal(call.status, 200);
    await call.json();
    // The next turn is the boundary the press was waiting for.
    await ask();
    response.end(line({ done: { finalText: "done" } }));
  });
  try {
    let pulls = 0;
    const agent = createJiuwenSwarmAgentFactory({
      adapterUrl: adapter.url,
      modelStreamer: async (_endpoint, _systemPrompt, history) => {
        seen.push(history.map((message) => String(message.content ?? "")));
        return { assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [] };
      },
    })(options({
      pendingUserMessages: () => { pulls += 1; return pulls === 2 ? [{ role: "user", content: "Use the second dataset instead." }] as never : []; },
    }));
    const result = await agent.execute("go");
    assert.equal(pulls, 2, "the boundary was asked on both turns");
    assert.deepEqual(seen[1], [
      "Analyse the first dataset.",
      "Use the second dataset instead.",
    ], "and the sentence reached the model on the turn that followed the tool result");

    const pressed = "Use the second dataset instead.";
    const finalMessages = result.finalMessages as Array<{ content?: unknown; role?: string }>;
    assert.equal(
      finalMessages.filter((message) => message.role === "user" && message.content === pressed).length,
      1,
      "the run's transcript records the pressed sentence exactly once",
    );
    const toolAt = finalMessages.findIndex((message) => message.role === "tool");
    const pressedAt = finalMessages.findIndex((message) => message.role === "user" && message.content === pressed);
    assert.ok(toolAt >= 0, "the tool result is in the transcript");
    assert.ok(
      pressedAt > toolAt,
      `the sentence sits behind the tool result it followed — tool at ${toolAt}, sentence at ${pressedAt}`,
    );
  } finally { await adapter.close(); }
});

test("Swarm's own sub-agents do not take the pressed message", async () => {
  // Those sub-agents make their model calls through this same gateway, so a
  // sentence pressed for the run would otherwise land in a child's request —
  // a child that never saw the conversation the reader was writing into.
  const seen: string[][] = [];
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const result = await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "Child task." }] }),
    });
    assert.equal(result.status, 200);
    await result.text();
    response.end(line({ done: { finalText: "done" } }));
  });
  try {
    let pulls = 0;
    const agent = createJiuwenSwarmAgentFactory({
      adapterUrl: adapter.url, subagents: "jiuwenswarm",
      modelStreamer: async (_endpoint, _systemPrompt, history) => {
        seen.push(history.map((message) => String(message.content ?? "")));
        return { assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [] };
      },
    })(withRunSubagent({
      pendingUserMessages: () => { pulls += 1; return [{ role: "user", content: "Use the second dataset instead." }] as never; },
    }));
    await agent.execute("go");
    assert.equal(pulls, 0, "the channel is not wired when Swarm's own sub-agents share the gateway");
    assert.deepEqual(seen[0], ["Child task."]);
  } finally { await adapter.close(); }
});

test("AgentConfig.contextWindow reaches the gateway's recorded context budget", async () => {
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const result = await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(result.status, 200);
    await result.text();
    response.end(line({ done: { finalText: "ok" } }));
  });
  const saved = {
    contextModel: process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS,
    contextReserve: process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS,
    contextWindow: process.env.SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS,
    llmMax: process.env.SCIENCE_AGENT_LLM_MAX_TOKENS,
  };
  try {
    delete process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS;
    delete process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS;
    delete process.env.SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS;
    process.env.SCIENCE_AGENT_LLM_MAX_TOKENS = "1024";
    const config = options().config;
    const agent = createJiuwenSwarmAgentFactory({
      adapterUrl: adapter.url,
      modelStreamer: async () => ({
        assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }),
    })(options({ config: { ...config, contextWindow: 200_000 } }));
    const events = collect(agent);
    await agent.execute("go");
    const modelUsage = events.find((event) => event.type === "model_usage") as any;
    assert.ok(modelUsage?.contextBudget, "a served model call records the resolved context budget");
    assert.equal(modelUsage.contextBudget.modelContextTokens, 200_000);
    assert.equal(modelUsage.contextBudget.outputReserveTokens, 1_024);
    assert.equal(modelUsage.contextBudget.maxInputTokens, 198_976);
    assert.deepEqual(modelUsage.contextBudget.sources, {
      modelContextTokens: "model-config", outputReserveTokens: "model-policy",
    });
    assert.equal(modelUsage.contextBudget.actualInputTokens, 10);
    assert.ok(modelUsage.contextBudget.estimatedInputTokens > 0);
  } finally {
    for (const [name, value] of [
      ["SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS", saved.contextModel],
      ["SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS", saved.contextReserve],
      ["SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS", saved.contextWindow],
      ["SCIENCE_AGENT_LLM_MAX_TOKENS", saved.llmMax],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await adapter.close();
  }
});

test("an over-window JiuwenSwarm request fails with a typed context-window failure before the streamer", async () => {
  let streamerCalls = 0;
  const adapter = await fakeAdapter(async ({ body }, response) => {
    response.writeHead(200);
    const result = await fetch(`${body.model.baseUrl}/chat/completions`, {
      method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "x".repeat(8_000) }] }),
    });
    assert.equal(result.status, 400);
    await result.text();
    response.write(line({ event: { type: "run.failed", error: "interaction round execution failed", errorCode: "semantic-error" } }));
    response.end(line({ done: { finalText: "" } }));
  });
  const saved = {
    contextModel: process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS,
    contextReserve: process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS,
    contextWindow: process.env.SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS,
    llmMax: process.env.SCIENCE_AGENT_LLM_MAX_TOKENS,
  };
  try {
    delete process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS;
    delete process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS;
    delete process.env.SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS;
    process.env.SCIENCE_AGENT_LLM_MAX_TOKENS = "500";
    const config = options().config;
    const agent = createJiuwenSwarmAgentFactory({
      adapterUrl: adapter.url,
      modelStreamer: async () => {
        streamerCalls += 1;
        return { assistantMessage: { role: "assistant", content: "should not run" }, toolCalls: [] };
      },
    })(options({ config: { ...config, contextWindow: 1_000 } }));
    const error = await agent.execute("go").then(() => undefined, (failure: Error) => failure);
    assert.ok(error, "the run must fail");
    assert.equal(streamerCalls, 0, "an over-budget request must never reach the model streamer");
    assert.match(error.message, /interaction round execution failed/, "the fixed adapter text is kept");
    assert.match(error.message, /context window exceeded/);
    assert.match(error.message, /gateway request chatcmpl-/);
    const { classifyRunFailure } = await import("../run-failure.js");
    assert.equal(classifyRunFailure(error), "context-window-exceeded");
  } finally {
    for (const [name, value] of [
      ["SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS", saved.contextModel],
      ["SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS", saved.contextReserve],
      ["SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS", saved.contextWindow],
      ["SCIENCE_AGENT_LLM_MAX_TOKENS", saved.llmMax],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await adapter.close();
  }
});

test("a small context window clamps the actual request output budget and keeps the budget reserve consistent", async () => {
  const scenarios: Array<{ envModel?: string; expectedSource: "env" | "model-config" }> = [
    { expectedSource: "model-config" },
    { envModel: "8192", expectedSource: "env" },
  ];
  for (const scenario of scenarios) {
    const adapter = await fakeAdapter(async ({ body }, response) => {
      response.writeHead(200);
      const result = await fetch(`${body.model.baseUrl}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${body.model.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "hello" }] }),
      });
      assert.equal(result.status, 200);
      await result.text();
      response.end(line({ done: { finalText: "ok" } }));
    });
    const saved = {
      contextModel: process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS,
      contextReserve: process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS,
      contextWindow: process.env.SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS,
      llmMax: process.env.SCIENCE_AGENT_LLM_MAX_TOKENS,
    };
    try {
      delete process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS;
      delete process.env.SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS;
      process.env.SCIENCE_AGENT_LLM_MAX_TOKENS = "65536";
      if (scenario.envModel === undefined) delete process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS;
      else process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS = scenario.envModel;
      let streamedMaxTokens: number | undefined;
      const config = options().config;
      const agent = createJiuwenSwarmAgentFactory({
        adapterUrl: adapter.url,
        modelStreamer: async (_endpoint, _systemPrompt, _history, _tools, streamedPolicy) => {
          streamedMaxTokens = streamedPolicy.maxTokens;
          return {
            assistantMessage: { role: "assistant", content: "ok" }, toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        },
      })(options({
        config: scenario.envModel === undefined ? { ...config, contextWindow: 8_192 } : config,
      }));
      const events = collect(agent);
      await agent.execute("go");
      assert.equal(streamedMaxTokens, 2_048, `${scenario.expectedSource}: the wire output budget must fit the 8192 window`);
      const modelUsage = events.find((event) => event.type === "model_usage") as any;
      assert.equal(modelUsage?.contextBudget?.modelContextTokens, 8_192);
      assert.equal(modelUsage?.contextBudget?.outputReserveTokens, 2_048);
      assert.equal(modelUsage?.contextBudget?.maxInputTokens, 6_144);
      assert.equal(modelUsage?.contextBudget?.sources?.modelContextTokens, scenario.expectedSource);
    } finally {
      for (const [name, value] of [
        ["SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS", saved.contextModel],
        ["SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS", saved.contextReserve],
        ["SCIENCE_AGENT_CONTEXT_WINDOW_TOKENS", saved.contextWindow],
        ["SCIENCE_AGENT_LLM_MAX_TOKENS", saved.llmMax],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await adapter.close();
    }
  }
});

test("JiuwenSwarm run_shell advertises local GitHub state without unavailable escalation", async () => {
  const adapter = await fakeAdapter((_request, response) => {
    response.writeHead(200);
    response.end(line({ done: { finalText: "Checked." } }));
  });
  try {
    await createJiuwenSwarmAgentFactory({ adapterUrl: adapter.url })(options({
      githubShell: {
        status: () => ({ tokenConfigured: false, apiAllowed: false }),
        capability: async () => undefined, operation: () => undefined,
      },
      directExecution: undefined,
    })).execute("List pull requests.");
    const shell = adapter.requests[0]?.body.tools.find((tool: { name: string }) => tool.name === "run_shell");
    assert.match(shell.description, /No Settings read token/);
    assert.doesNotMatch(shell.description, /run_direct_shell/);
    assert.match(JSON.stringify(shell), /github_credentials/);
  } finally {
    await adapter.close();
  }
});
