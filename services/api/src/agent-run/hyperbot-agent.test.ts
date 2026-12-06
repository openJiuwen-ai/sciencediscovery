// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMainAgentProfile, type AgentEvent } from "@sciencediscovery/orchestration";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { configuredAgentExecutor, createAgentRun } from "./create-agent-run.js";
import { createHyperbotAgentFactory, hyperbotConfigFromEnv } from "./hyperbot-agent.js";
import { handleHyperbotModelGateway } from "./hyperbot-model-gateway.js";
import { prepareHyperbotTools } from "./hyperbot-tools.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
const token = "science-hyperbot-fixture-token";

test("Hyperbot restores only owned, still active execution handles after compaction", async () => {
  const unused = async () => { throw new Error("unused"); };
  const job = { id: "shell:" + "1".repeat(64), state: "running" as const, accepted: true, agentId: "agent",
    sessionId: "current", queuedAt: new Date().toISOString(), runnerId: "local", turnId: "turn",
    workspaceId: "workspace", provenance: "committed" as const };
  let active = true;
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: tmpdir() },
    sessionId: "current", workspaceRoot: tmpdir(), enabledConnectorIds: [],
    executeShell: unused, executePython: unused,
    shellExecutions: { start: async () => job, wait: unused, get: unused, cancel: unused, logs: unused,
      list: opts => {
        assert.equal(opts?.markRead, false);
        return [{ ...job, state: active ? "running" : "completed" }, { ...job, id: "unrelated" }];
      } },
  }, "run", new AbortController().signal, () => {});
  try {
    const started = await tools.execute({ callId: "host", modelToolCallId: "model", name: "run_shell",
      parameters: { command: "echo private-argument", background: true } });
    assert.ok(started.ok);
    assert.equal(tools.taskHistory([{ role: "tool", tool_call_id: "model", content: started.content }]).length, 1);
    const restored = JSON.stringify(tools.taskHistory([]));
    assert.match(restored, /ref:111111111111/);
    assert.doesNotMatch(restored, /unrelated|private-argument/);
    active = false;
    assert.deepEqual(tools.taskHistory([]), []);
  } finally { await tools.dispose(); }
});

for (const expand of [false, true]) test(`Hyperbot reads mounted skill resources with result expansion ${expand}`, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-skill-read-"));
  const content = "A label field is UTF-8. ".repeat(450) + "End of format.";
  const resource = { path: "format.md", kind: "reference" as const, size: Buffer.byteLength(content), hash: "b".repeat(64) };
  const instructions = "Convert the supplied labels using format.md.";
  const unused = async () => { throw new Error("this skill only reads resources"); };
  try {
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: "labels", workspaceRoot: dataDir,
      executeShell: unused, executePython: unused,
      skills: [{
        id: "labels", version: "2", revision: 2, description: "Convert labels", content: instructions,
        hash: "a".repeat(64), resources: [resource], readResource: (path) => {
          assert.equal(path, resource.path);
          return { ...resource, content, revision: 2, skillId: "labels" };
        },
      }],
    }, "Convert labels", new AbortController().signal, () => {}, undefined, expand);
    try {
      assert.ok(!tools.catalog.some(tool => tool.name === "task"));
      assert.doesNotMatch(tools.systemPrompt, /load each .* before starting/i);
      assert.ok(!tools.systemPrompt.includes(instructions));
      const read = await tools.execute({ callId: "read1", modelToolCallId: "read1", name: "read_skill", parameters: { skillId: "labels" } });
      assert.equal(read.ok, true);
      assert.ok(read.content.includes(instructions));
      const file = await tools.execute({ callId: "read2", modelToolCallId: "read2", name: "read_skill_resource", parameters: { skillId: "labels", path: resource.path } });
      assert.equal(file.ok, true);
      assert.equal(file.content, content);
      const partial = { role: "tool", tool_call_id: "read2", content: JSON.stringify({
        status: "partial", result_id: "read2", text: content.slice(0, 3000), next_offset: 3000,
      }) };
      assert.equal(tools.taskHistory([partial])[0]?.content, expand ? content : partial.content);
      assert.equal(tools.taskHistory([{ ...partial, tool_call_id: "other" }])[0]?.content, partial.content);
      assert.equal(tools.taskHistory([{ ...partial, role: "user" }])[0]?.content, partial.content);
    } finally {
      await tools.dispose();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot orders dependent writes and recovers only missing artifact handles", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-delivery-"));
  const writes: string[] = [];
  const unused = async () => { throw new Error("unused"); };
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
    enabledConnectorIds: [], sessionId: "delivery", workspaceRoot: dataDir,
    executeShell: unused, executePython: unused,
    declareArtifact: async ({ path }) => {
      writes.push(path);
      return { artifact: { id: path, name: path }, version: { version: 1, id: "locked-" + path, content: "body" } } as never;
    },
  }, "Publish documents", new AbortController().signal, () => {});
  try {
    const calls = ["first", "second"].map(id => ({ id, name: "declare_artifact", args: { path: id + ".txt" } }));
    tools.beginBatch(calls);
    for (const call of calls) tools.observeTool("host-" + call.id, call.id, call.name, "pending");
    const results = await Promise.all(calls.slice().reverse().map(call => tools.execute({
      name: call.name, parameters: call.args, callId: "host-" + call.id, modelToolCallId: call.id,
    })));
    for (const result of results) assert.ok(result.ok, result.content);
    assert.deepEqual(writes, ["first.txt", "second.txt"]);
    const remaining = { role: "tool", tool_call_id: "second", content: "retained" };
    const history = tools.taskHistory([remaining]);
    assert.equal(history.length, 2);
    assert.match(String(history[0]?.content), /locked-first.txt/);
    assert.doesNotMatch(String(history[0]?.content), /locked-second|body/);
    assert.equal(history[1], remaining);
  } finally {
    await tools.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("projects a Hyperbot run into ScienceDiscovery and resumes the execution cursor after stream rotation", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-agent-test-"));
  const cursors: string[] = [];
  const observed: AgentEvent[] = [];
  let submitted: Record<string, unknown> | undefined;
  let state = "queued";
  const runView = () => ({ externalId: submitted?.externalId, run: { id: "host-run", state,
    output: state === "succeeded" ? "The experiment was recorded." : null } });
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.url === "/v1/host-executions") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      submitted = JSON.parse(Buffer.concat(chunks).toString());
      response.setHeader("content-type", "application/json");
      response.writeHead(202).end(JSON.stringify(runView()));
    } else if (request.url?.endsWith("/events")) {
      const cursor = request.headers["last-event-id"];
      if (typeof cursor === "string") cursors.push(cursor);
      const event = (id: number, entry: Record<string, unknown>) =>
        `id: ${id}\ndata: ${JSON.stringify({ id, runId: "host-run", attempt: 0, ...entry })}\n\n`;
      const modelCall = { type: "model.call_started", callId: "model-1", purpose: "agent", modelId: "fixture" };
      response.setHeader("content-type", "text/event-stream; charset=utf-8");
      if (cursor === "0") {
        state = "running";
        response.end(event(1, modelCall));
      } else {
        state = "succeeded";
        response.end(event(1, modelCall)
          + event(2, { type: "model.usage_reported", purpose: "agent", usage: { status: "known", inputTokens: 7, outputTokens: 4 } })
          + event(3, { type: "run.state_changed", state }));
      }
    } else {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(runView()));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const config = hyperbotConfigFromEnv({
      SCIENCE_AGENT_EXECUTOR: "hyperbot", SCIENCE_AGENT_HYPERBOT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      SCIENCE_AGENT_HYPERBOT_TOKEN: token, SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text", SCIENCE_AGENT_HYPERBOT_MODEL: "fixture",
    })!;
    const profile = createMainAgentProfile({
      connectorIds: [], gatewayThreadId: "session-1", runTimeoutMs: 4000, workspaceRoot: "/workspace",
    });
    const history = [{ role: "user", content: "Remember sample X." }, { role: "assistant", content: "Sample X stored." }];
    const handle = createAgentRun(profile, {
      createAgent: createHyperbotAgentFactory(config),
      observer: (event) => observed.push(event),
      workspace: {
        config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir },
        enabledConnectorIds: [], workspaceRoot: "/workspace",
        executePython: async () => { throw new Error("local tools were invoked"); },
        executeShell: async () => { throw new Error("local tools were invoked"); },
      },
    }, { agentRunId: "run-1", requestExecutionId: "execution-1", purpose: "initial",
      history, prompt: "Report the sample.", runContract: "Use the supplied sample name." });
    const result = await handle.execute();
    assert.deepEqual(cursors, ["0", "1"]);
    assert.equal(submitted?.modelRoute, "science-text");
    const context = submitted?.context as { history: unknown; protectedInstructions: string; revision: string };
    assert.match(context.revision, /^[a-f0-9]{64}$/);
    assert.match(context.protectedInstructions, /Use the supplied sample name/);
    assert.deepEqual(context.history, [{ id: "turn-1", input: history[0]!.content, output: history[1]!.content }]);
    assert.deepEqual(result.finalMessages, [...history,
      { role: "user", content: "Report the sample." }, { role: "assistant", content: "The experiment was recorded." }]);
    assert.deepEqual(observed.map(({ type }) => type),
      ["turn_start", "response_start", "model_usage", "message_update", "response_settled"]);
    assert.deepEqual(observed[2], { type: "model_usage", usageReported: true,
      usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 } });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot reports the final model output limit even when the worker only returns execution_failed", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-output-limit-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  const gatewayToken = "science-hyperbot-model-fixture-token";
  let base: URL;
  let externalId: string;
  let outputLimit = true;
  let recover = false;
  let terminal = false;
  const execution = () => ({ externalId, run: { id: "host-run", state: terminal ? "failed" : "queued",
    error: terminal ? "execution_failed" : undefined } });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (body.messages.some((message: { content?: unknown }) => message.content === "Housekeeping fixture")) {
          response.writeHead(400, { "content-type": "application/json" })
            .end(JSON.stringify({ error: { message: "unsupported housekeeping request" } }));
          return;
        }
        const end = outputLimit ? "length" : "stop";
        const answer = outputLimit ? { reasoning_content: "private reasoning" } : { content: "ok" };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const payload of [
          { choices: [{ delta: answer }] },
          { choices: [{ delta: {}, finish_reason: end }], usage: { prompt_tokens: 40, completion_tokens: 16_384, total_tokens: 16_424 } },
        ]) response.write(`data: ${JSON.stringify(payload)}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        externalId = body.externalId;
        const modelCall = async (housekeeping = false) => {
          const result = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
            method: "POST", headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json",
              ...(housekeeping ? { "x-sciencediscovery-model-purpose": "housekeeping" } : {}) },
            body: JSON.stringify({ model: "fixture",
              messages: [{ role: "user", content: housekeeping ? "Housekeeping fixture" : body.input }], stream: true }),
          });
          if (housekeeping) return assert.equal(result.status, 400);
          assert.equal(result.status, 200);
          assert.match(await result.text(), new RegExp(`"finish_reason":"${outputLimit ? "length" : "stop"}"`));
        };
        await modelCall();
        await modelCall(true);
        if (recover) { outputLimit = false; await modelCall(); }
        response.writeHead(202).end(JSON.stringify(execution()));
        return;
      }
      if (url.pathname.endsWith("/events")) {
        terminal = true;
        response.writeHead(200, { "content-type": "text/event-stream" }).end(
          'id: 1\ndata: {"id":1,"runId":"host-run","attempt":0,"type":"run.state_changed","state":"failed"}\n\n',
        );
        return;
      }
      response.writeHead(200).end(JSON.stringify(execution()));
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const unused = async () => { throw new Error("local tools were invoked"); };
  const factory = createHyperbotAgentFactory({ url: base, token, modelRoute: "science-text", mode: "gateway", gatewayToken });
  const run = (id: string) => factory({
    config: { baseUrl: new URL("/provider", base).href, model: "fixture", dataDir },
    enabledConnectorIds: [], sessionId: id, workspaceRoot,
    versioning: { agentId: "main", trajectoryId: id, requestExecutionId: id },
    executePython: unused, executeShell: unused,
  }).execute("Report the sample.");
  try {
    await assert.rejects(run("cut"), {
      message: "The model reached its output limit before completing the response (finish_reason=length, output_tokens=16384).",
    });
    recover = true;
    terminal = false;
    await assert.rejects(run("recovered"), { message: "Hyperbot execution ended with execution_failed" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Hyperbot is opt-in and protects the application token from cleartext non-loopback endpoints", () => {
  const env = { SCIENCE_AGENT_EXECUTOR: "hyperbot", SCIENCE_AGENT_HYPERBOT_URL: "http://127.0.0.1",
    SCIENCE_AGENT_HYPERBOT_TOKEN: token, SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text", SCIENCE_AGENT_HYPERBOT_MODEL: "fixture" };
  assert.ok(!hyperbotConfigFromEnv(env)?.expandToolResults);
  assert.equal(hyperbotConfigFromEnv({ ...env, SCIENCE_AGENT_HYPERBOT_EXPAND_TOOL_RESULTS: "1" })?.expandToolResults, true);
  assert.throws(() => hyperbotConfigFromEnv({ ...env, SCIENCE_AGENT_HYPERBOT_EXPAND_TOOL_RESULTS: "bad" }), /EXPAND_TOOL_RESULTS/);
  assert.equal(configuredAgentExecutor({}).name, "native");
  assert.equal(configuredAgentExecutor({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm", SCIENCE_AGENT_ADAPTER_URL: "http://127.0.0.1" }).name, "jiuwenswarm");
  assert.throws(() => configuredAgentExecutor({ SCIENCE_AGENT_EXECUTOR: "hyperbot-typo" }), /SCIENCE_AGENT_EXECUTOR/);
  assert.equal(hyperbotConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }), undefined);
  assert.throws(() => hyperbotConfigFromEnv({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }), /Hyperbot needs/);
  assert.throws(() => hyperbotConfigFromEnv({
    SCIENCE_AGENT_EXECUTOR: "hyperbot", SCIENCE_AGENT_HYPERBOT_URL: "http://host.example",
    SCIENCE_AGENT_HYPERBOT_TOKEN: token, SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE: "science-text", SCIENCE_AGENT_HYPERBOT_MODEL: "fixture",
  }), /HTTPS or loopback/);
});
