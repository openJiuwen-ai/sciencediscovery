// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { builtinMcpSourcePlugins } from "../../packages/mcp-sources/src/plugin.js";
import type { CustomMcpServerDetails, McpInvocation, McpSourceManifest, SessionRun } from "../../packages/schema/src/index.js";
import { discoverOwnedModelTool, ownedHttp } from "../../services/api/src/http.fixture.js";
import { cleanupTempDir } from "../../services/api/src/testing/temp-dir.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { currentTest } from "../support/tagged/context.mjs";
import { agentApiFixture } from "../helpers/agent-api-fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "agent:required", "status:external", "fixture:sdk"],
});

const path = "/api/mcp/servers";
const toolName = "read_measurement";
const schema = { type: "object", properties: { sample: { type: "string", minLength: 1 } }, required: ["sample"], additionalProperties: false };
type Call = { endpoint: string; identity?: string; mcpSession?: string; sample: string };
type Message = { role: string; content: string; tool_call_id?: string };
type Plan = {
  id: string;
  steps: Array<{ sample: unknown; name: string }>;
  dispatched: number;
  discoveryProbe?: { name: string };
  offered: string[][];
  messages: Message[][];
};

async function read<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

function sse(response: ServerResponse, modelCallId: string, tool?: { id: string; name: string; args: Record<string, unknown> }) {
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: tool.id, type: "function", function: {
    name: tool.name, arguments: JSON.stringify(tool.args),
  } }] } : { role: "assistant", content: "The instrument lookup finished." };
  const frames = [{ delta, finish_reason: null }, { delta: {}, finish_reason: tool ? "tool_calls" : "stop" }];
  response.setHeader("content-type", "text/event-stream");
  response.end(frames.map(choice => `data: ${JSON.stringify({ id: modelCallId, choices: [{ index: 0, ...choice }] })}\n\n`).join("") + "data: [DONE]\n\n");
}

async function setup(t: TestContext, toolReply?: Record<string, unknown>) {
  const location = await mkdtemp(resolve(tmpdir(), "owned-sdk-mcp-config-"));
  const config = resolve(location, "config.json");
  await writeFile(config, '{"mcpServers":{}}');
  const prior = process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH;
  process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH = config;
  t.after(async () => {
    try {
      if (prior === undefined) delete process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH;
      else process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH = prior;
    } finally {
      await cleanupTempDir(location, { label: "swarm-mcp-wire dataDir" });
    }
  });

  const calls: Call[] = [];
  const instruments = await ownedHttp(async (request, response) => {
    if (request.method === "DELETE") { response.writeHead(200).end(); return; }
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    const rpc = await read<{ id?: number; method: string; params?: { protocolVersion?: string; name?: string; arguments?: { sample: string } } }>(request);
    if (rpc.id === undefined) { response.writeHead(202).end(); return; }
    const endpoint = request.url ?? "/";
    let mcpSession = request.headers["mcp-session-id"] as string | undefined;
    let result: unknown;
    if (rpc.method === "initialize") {
      mcpSession = `owned-instrument-${randomUUID()}`;
      result = { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "owned-instrument", version: "1.0" } };
    } else if (rpc.method === "tools/list") {
      result = { tools: [{ name: toolName, description: "Read an owned measurement by sample name", inputSchema: schema }] };
    } else if (rpc.method === "tools/call" && rpc.params?.name === toolName) {
      const sample = rpc.params.arguments?.sample ?? "";
      calls.push({ endpoint, sample, mcpSession, identity: request.headers["x-owned-instrument"] as string | undefined });
      if (sample === "lost-reply") { response.destroy(); return; }
      const refused = sample === "absent-sample";
      result = { isError: refused, content: [{ type: "text", text: refused ? "The owned instrument has no such measurement." : `${endpoint} reading for ${sample}` }],
        structuredContent: { sample, instrument: endpoint, reading: 7.25 } };
      if (toolReply) result = toolReply;
    } else { response.writeHead(400).end(); return; }
    response.writeHead(200, { "content-type": "application/json", ...(mcpSession ? { "mcp-session-id": mcpSession } : {}) });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  t.after(instruments.close);

  const plans = new Map<string, Plan>();
  const discoveryAttempts = new WeakSet<object>();
  const provider = await ownedHttp(async (request, response) => {
    const body = await read<{ stream: boolean; messages: Message[]; tools?: Array<{ function: { name: string } }> }>(request);
    if (!body.stream) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"title":"Owned instrument"}' }, finish_reason: "stop" }] }));
      return;
    }
    const user = body.messages?.findLast(message => message.role === "user")?.content;
    const plan = [...plans.values()].find(candidate => typeof user === "string" && user.includes(candidate.id));
    if (!plan) { sse(response, "housekeeping"); return; }
    const offered = body.tools?.map(item => item.function.name) ?? [];
    plan.messages.push(body.messages);
    plan.offered.push(offered);
    const step = plan.steps[plan.dispatched];
    const target = step ?? plan.discoveryProbe;
    const discovery = target && discoverOwnedModelTool(body, target, discoveryAttempts);
    if (discovery) {
      sse(response, plan.id, { id: `${plan.id}-discovery-${plan.dispatched}`, name: discovery.name, args: discovery.arguments });
      return;
    }
    if (step && offered.includes(step.name)) {
      sse(response, plan.id, { id: `${plan.id}-${plan.dispatched++}`, name: step.name, args: { sample: step.sample } });
      return;
    }
    sse(response, plan.id);
  });
  t.after(provider.close);

  const api = await agentApiFixture(t, { model: "owned-instrument-model", token: "owned-instrument-fixture" }, {}, {
    mcpTransport: undefined, disabledConnectorPlugins: builtinMcpSourcePlugins.map(plugin => plugin.manifest.id),
  });
  const model = await json<{ id: string }>(await api.json("/api/models", { name: "Owned instrument model", model: "owned-instrument-model",
    apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-instrument-fixture", baseUrl: `${provider.url}/v1` }, "POST"), 201);
  const project = await json<{ id: string }>(await api.json("/api/projects", { name: "Owned instrument collaboration" }, "POST"), 201);
  const instrumentTools = new Map<string, string>();
  const instrumentTool = (id: string) => {
    const name = instrumentTools.get(id);
    assert.ok(name, `The fixture did not discover the instrument tool for ${id}`);
    return name;
  };
  const discover = async (id: string) => {
    const details = await json<CustomMcpServerDetails>(await api.json(`${path}/${id}/test`, {}, "POST"));
    assert.equal(details.status, "ready", JSON.stringify(details));
    assert.deepEqual(details.tools.map(tool => tool.name), [toolName]);
    const { manifest } = await json<{ manifest: McpSourceManifest }>(await api.request(`/api/mcp/sources/${encodeURIComponent(id)}`));
    const registered = Object.values(manifest.tools).find(tool => tool.mcpToolName === toolName);
    assert.ok(registered, "The active source catalog did not register the discovered instrument");
    instrumentTools.set(id, `mcp__${manifest.id}__${registered.id}`);
    return details;
  };
  const save = async (endpoint: string, identity: string) => {
    const details = await json<CustomMcpServerDetails>(await api.json(path, { name: `Owned ${identity}`, url: `${instruments.url}${endpoint}`,
      enabled: true, headers: { "X-Owned-Instrument": identity }, timeoutSeconds: 4 }, "POST"), 201);
    return discover(details.id);
  };
  const session = async (enabledConnectorIds: string[]) => {
    const details = await json<{ id: string }>(await api.json(`/api/projects/${project.id}/sessions`, {
      title: "Owned instrument use", modelId: model.id, approvalMode: "always_allow" }, "POST"), 201);
    await json(await api.json(`/api/sessions/${details.id}/settings`, { enabledConnectorIds, semanticReviewEnabled: false }));
    return details.id;
  };
  const run = async (id: string, steps: Array<{ server: string; sample: unknown }> = [], probeServer?: string) => {
    const plan: Plan = { id: `owned-task-${randomUUID()}`,
      steps: steps.map(({ server, sample }) => ({ sample, name: instrumentTool(server) })),
      ...(probeServer ? { discoveryProbe: { name: instrumentTool(probeServer) } } : {}),
      dispatched: 0, offered: [], messages: [] };
    plans.set(plan.id, plan);
    const root = `/api/sessions/${id}/runs`;
    const queued = await json<SessionRun>(await api.json(root, { content: `Measure the owned sample ${plan.id}.` }, "POST"), 201);
    const result = await waitFor(async () => json<SessionRun>(await api.request(`${root}/${queued.id}`)),
      item => !["queued", "running", "blocked"].includes(item.status), 30_000);
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.ok(plan.messages.length, "The owned provider did not receive the SDK run");
    const contents = await Promise.all(steps.map(async (_, index) => {
      const receipt = plan.messages.at(-1)?.find(message => message.role === "tool" && message.tool_call_id === `${plan.id}-${index}`);
      assert.ok(receipt, JSON.stringify(plan.offered));
      return modelToolText(receipt.content);
    }));
    return { result, contents, offered: [...new Set(plan.offered.flat())] };
  };
  const audit = async (id: string) => json<McpInvocation[]>(await api.request(`/api/sessions/${id}/mcp/invocations`));
  return { api, calls, instruments, discover, save, session, run, audit };
}

async function projectResult(t: TestContext, reply: Record<string, unknown>) {
  const f = await setup(t, reply);
  const server = await f.save("/projection", "calibration-projection");
  const session = await f.session([server.id]);
  const run = await f.run(session, [{ server: server.id, sample: "owned projection sample" }]);
  assert.equal(f.calls.length, 1);
  const rows = await f.audit(session);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.status, "succeeded");
  assert.ok(rows[0]?.normalizedResult);
  const content = run.contents[0]!;
  return {
    view: JSON.parse(content) as {
      data?: { structuredContent?: Record<string, unknown>; content?: unknown[] };
      truncated?: boolean;
      preview?: string;
      _retainedOutput?: { instruction?: string };
    },
    content,
    normalizedBytes: rows[0].normalizedResult.size,
  };
}

test("Swarm receives a resource link with its media type alongside the original MCP text block", async t => {
  const uri = "urn:owned-calibration:verified-trace";
  const result = await projectResult(t, { content: [
    { type: "text", text: "The verification trace is available as a separate resource." },
    { type: "resource_link", uri, name: "Verified trace", mimeType: "text/csv" },
  ] });
  assert.deepEqual(result.view.data?.content, [
    { type: "text", text: "The verification trace is available as a separate resource." },
    { type: "resource", uri, mimeType: "text/csv" },
  ]);
  assert.equal(result.view._retainedOutput, undefined);
});

test("Swarm preserves an embedded MCP resource as typed JSON instead of converting it to plain result text", async t => {
  const resource = { uri: "urn:owned-calibration:embedded", mimeType: "text/plain", text: "Verified measurement 0.35" };
  const result = await projectResult(t, { content: [{ type: "resource", resource }] });
  assert.deepEqual(result.view.data?.content, [{ type: "json", value: { type: "resource", resource } }]);
  assert.equal(result.view._retainedOutput, undefined);
});

test("the Swarm model receives an explicit omission count when MCP returns more structured observations than fit in one array", async t => {
  const points = Array.from({ length: 28 }, (_, index) => "Observation " + (index + 1));
  const result = await projectResult(t, { content: [{ type: "text", text: "Observed sample series" }], structuredContent: { points } });
  assert.deepEqual(result.view.data?.structuredContent?.points, [
    ...points.slice(0, 25), { omittedItems: 3, truncated: true },
  ]);
  assert.doesNotMatch(JSON.stringify(result.view.data), /Observation 26/u);
});

test("an MCP structured field larger than the scalar budget ends on a Unicode boundary in the next Swarm input", async t => {
  const memo = "Calibration α " + "🔬".repeat(1800);
  const result = await projectResult(t, { content: [{ type: "text", text: "Calibration remark attached" }], structuredContent: { memo } });
  const field = result.view.data?.structuredContent?.memo as { text: string; truncated: boolean };
  assert.equal(field.truncated, true);
  assert.ok(field.text.startsWith("Calibration α "));
  assert.match(field.text, /🔬\.\.\.$/u);
  assert.ok(!field.text.includes("\uFFFD"));
  assert.ok(Buffer.byteLength(field.text, "utf8") <= 4096);
});

test("a wide MCP object marks omitted fields while Swarm keeps the earlier named observations addressable", async t => {
  const observations = Object.fromEntries(Array.from({ length: 53 }, (_, index) => ["reading_" + (index + 1), index / 100]));
  const result = await projectResult(t, { content: [{ type: "text", text: "Named calibration observations" }], structuredContent: observations });
  const projected = result.view.data?.structuredContent;
  assert.equal(projected?.reading_1, 0);
  assert.equal(projected?.reading_50, 0.49);
  assert.equal(projected?.reading_51, undefined);
  assert.deepEqual(projected?._projection, { omittedFields: 3, truncated: true });
});

test("Swarm keeps shallow MCP observations when deep structured context crosses the projection depth limit", async t => {
  const structuredContent = {
    phase: "complete",
    station: { sample: { calibration: { reference: { value: "Unprojected reference detail" } } } },
  };
  const result = await projectResult(t, { content: [{ type: "text", text: "Completed station reading" }], structuredContent });
  assert.deepEqual(result.view.data?.structuredContent, {
    phase: "complete",
    station: { sample: { calibration: { reference: { truncated: true, reason: "maximum depth reached" } } } },
  });
  assert.doesNotMatch(result.content, /Unprojected reference detail/u);
});

test("an MCP result over the total model-view budget retains the invocation while returning a bounded Swarm preview", async t => {
  const segments = Object.fromEntries(Array.from({ length: 15 }, (_, index) => ["part_" + index, String(index).padStart(2, "0").repeat(1950)]));
  const result = await projectResult(t, { content: [{ type: "text", text: "Long spectral observations" }], structuredContent: segments });
  const parsed = JSON.parse(result.content) as { status?: string; text?: string; result_id?: string; next_offset?: number };
  if (currentTest()?.entry.backend === "hyperbot" && parsed.status === "partial") {
    assert.ok(parsed.result_id);
    assert.match(parsed.text ?? "", /Long spectral observations/u);
    assert.ok((parsed.next_offset ?? 0) > 0);
  } else {
    assert.equal(result.view.truncated, true);
    assert.equal(typeof result.view.preview, "string");
  }
  assert.ok(result.normalizedBytes > 48 * 1024);
  assert.ok(Buffer.byteLength(result.content, "utf8") <= 48 * 1024);
});

test("a provider response above the MCP retention budget reports the recovery limit to the Swarm model and preserves its audit", async t => {
  const notes = "calibration observation notes ".repeat(80_000);
  const result = await projectResult(t, { content: [{ type: "text", text: notes }] });
  assert.ok(result.normalizedBytes > 2 * 1024 * 1024);
  assert.match(result.view._retainedOutput?.instruction ?? "", /larger than the 2 MiB retention budget/u);
  assert.ok(Buffer.byteLength(result.content, "utf8") <= 48 * 1024);
});

test("an MCP response beyond the upstream byte limit records a failed audit and sends a bounded diagnostic to Swarm", async t => {
  const text = "Calibration reading ".repeat(270_000);
  const f = await setup(t, { content: [{ type: "text", text }] });
  const server = await f.save("/oversized", "oversized-instrument");
  const session = await f.session([server.id]);
  const run = await f.run(session, [{ server: server.id, sample: "oversized owned reading" }]);
  assert.equal(f.calls.length, 1);
  assert.match(run.contents[0]!, /RESPONSE_TOO_LARGE|limit is 5000000/u);
  assert.doesNotMatch(run.contents[0]!, /Calibration reading Calibration reading/u);
  const rows = await f.audit(session);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.status, "failed");
  assert.equal(rows[0]?.error?.code, "RESPONSE_TOO_LARGE");
  assert.equal(rows[0]?.normalizedResult, undefined);
});

test("an owned MCP measurement reaches the real Swarm model with its structured data and an audit tied to the run", async t => {
  const f = await setup(t);
  const server = await f.save("/balance", "balance-alpha");
  const session = await f.session([server.id]);
  const run = await f.run(session, [{ server: server.id, sample: "体积 β" }]);
  assert.match(run.contents[0]!, /体积 β/u);
  assert.match(run.contents[0]!, /7\.25/u);
  assert.deepEqual(f.calls.map(call => [call.endpoint, call.sample, call.identity]), [["/balance", "体积 β", "balance-alpha"]]);
  assert.match(f.calls[0]?.mcpSession ?? "", /^owned-instrument-/);
  const rows = await f.audit(session);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.status, "succeeded");
  assert.equal(rows[0]?.turnId, run.result.id);
  assert.ok(rows[0]?.rawResponse && rows[0]?.normalizedResult);
});

test("two owned MCP sources with the same tool name dispatch to their separate authorized instruments from Swarm", async t => {
  const f = await setup(t);
  const left = await f.save("/left", "left-instrument");
  const right = await f.save("/right", "right-instrument");
  const session = await f.session([left.id, right.id]);
  const run = await f.run(session, [{ server: right.id, sample: "right sample" }, { server: left.id, sample: "left sample" }]);
  assert.deepEqual(f.calls.map(call => [call.endpoint, call.sample, call.identity]), [
    ["/right", "right sample", "right-instrument"], ["/left", "left sample", "left-instrument"],
  ]);
  assert.match(run.contents[0]!, /\/right reading for right sample/);
  assert.match(run.contents[1]!, /\/left reading for left sample/);
  assert.equal((await f.audit(session)).length, 2);
});

test("a configured but unselected MCP instrument is omitted from the sibling Swarm model catalog", async t => {
  const f = await setup(t);
  const server = await f.save("/selected", "selected-only");
  const sibling = await f.session([]);
  const owner = await f.session([server.id]);
  const unselected = await f.run(sibling, [], server.id);
  assert.ok(!unselected.offered.some(name => name.includes(toolName)));
  assert.deepEqual(await f.audit(sibling), []);
  assert.equal(f.calls.length, 0);
  const selected = await f.run(owner, [{ server: server.id, sample: "owner lookup" }]);
  assert.ok(selected.offered.some(name => name.includes(toolName)));
  assert.deepEqual(f.calls.map(call => call.sample), ["owner lookup"]);
});

test("a semantic MCP refusal reaches the Swarm model and persists only the failed invocation", async t => {
  const f = await setup(t);
  const server = await f.save("/denial", "instrument-failure");
  const session = await f.session([server.id]);
  const run = await f.run(session, [{ server: server.id, sample: "absent-sample" }]);
  assert.match(run.contents[0]!, /no such measurement/i);
  const before = await f.audit(session);
  assert.equal(before.length, 1);
  assert.equal(before[0]?.status, "failed");
  await f.api.stop();
  await f.api.start();
  assert.deepEqual(await f.audit(session), before);
  assert.deepEqual(f.calls.map(call => call.sample), ["absent-sample"]);
});

test("losing one MCP reply leaves a failed Swarm tool receipt and a new lookup reaches the instrument only once", async t => {
  const f = await setup(t);
  const server = await f.save("/recover", "instrument-recovery");
  const session = await f.session([server.id]);
  await f.run(session, [{ server: server.id, sample: "lost-reply" }]);
  const failed = await f.audit(session);
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.status, "failed");
  const recovered = await f.run(session, [{ server: server.id, sample: "accepted-next" }]);
  assert.match(recovered.contents[0]!, /accepted-next/);
  assert.deepEqual(f.calls.map(call => call.sample), ["lost-reply", "accepted-next"]);
  assert.deepEqual((await f.audit(session)).map(item => item.status).sort(), ["failed", "succeeded"]);
});

test("the next Swarm task honors the updated MCP endpoint and credential binding without dispatching to the previous instrument", async t => {
  const f = await setup(t);
  const server = await f.save("/old-instrument", "revision-one");
  const session = await f.session([server.id]);
  await f.run(session, [{ server: server.id, sample: "old calibration" }]);
  const update = await f.api.json(`${path}/${server.id}`, {
    ...server, url: `${f.instruments.url}/new-instrument`, headers: { "X-Owned-Instrument": "revision-two" },
  });
  assert.equal(update.status, 200, await update.clone().text());
  await f.discover(server.id);
  const result = await f.run(session, [{ server: server.id, sample: "updated calibration" }]);
  assert.match(result.contents[0]!, /\/new-instrument reading/u);
  assert.deepEqual(f.calls.map(call => [call.endpoint, call.identity]), [
    ["/old-instrument", "revision-one"], ["/new-instrument", "revision-two"],
  ]);
});

test("a non-string sample from the Swarm model is rejected before the MCP request and a corrected sample reaches the instrument", async t => {
  const f = await setup(t);
  const server = await f.save("/typed-input", "input-schema");
  const session = await f.session([server.id]);
  const invalid = await f.run(session, [{ server: server.id, sample: 17 }]);
  assert.match(invalid.contents[0]!, /string|invalid (arguments|parameters)|arguments invalid/i);
  assert.equal(f.calls.length, 0);
  const corrected = await f.run(session, [{ server: server.id, sample: "sample-17" }]);
  assert.match(corrected.contents[0]!, /sample-17/);
  assert.deepEqual(f.calls.map(call => call.sample), ["sample-17"]);
});

test("disabling a previously used MCP instrument removes its actual Swarm tool until the owner enables it again", async t => {
  const f = await setup(t);
  const server = await f.save("/switchable", "switchable-instrument");
  const session = await f.session([server.id]);
  const first = await f.run(session, [{ server: server.id, sample: "enabled first" }]);
  assert.ok(first.offered.some(name => name.includes(toolName)));
  await json(await f.api.json(`${path}/${server.id}`, { ...server, enabled: false }));
  const whileDisabled = await f.run(session, [], server.id);
  assert.ok(!whileDisabled.offered.some(name => name.includes(toolName)));
  assert.equal(f.calls.length, 1);
  await json(await f.api.json(`${path}/${server.id}`, { ...server, enabled: true }));
  await f.discover(server.id);
  await json(await f.api.json(`/api/sessions/${session}/settings`, { enabledConnectorIds: [server.id], semanticReviewEnabled: false }));
  await f.run(session, [{ server: server.id, sample: "enabled again" }]);
  assert.deepEqual(f.calls.map(call => call.sample), ["enabled first", "enabled again"]);
});

test("two Swarm sessions using the same MCP source keep invocation receipts scoped to the session that ran them", async t => {
  const f = await setup(t);
  const server = await f.save("/shared-source", "source-shared-across-sessions");
  const first = await f.session([server.id]);
  const second = await f.session([server.id]);
  const left = await f.run(first, [{ server: server.id, sample: "left session" }]);
  const right = await f.run(second, [{ server: server.id, sample: "right session" }]);
  const [leftAudit] = await f.audit(first);
  const [rightAudit] = await f.audit(second);
  assert.equal(leftAudit?.turnId, left.result.id);
  assert.equal(rightAudit?.turnId, right.result.id);
  assert.notEqual(leftAudit?.id, rightAudit?.id);
  const foreign = await f.api.request(`/api/sessions/${second}/mcp/invocations/${leftAudit!.id}`);
  assert.equal(foreign.status, 404);
  const own = await json<McpInvocation>(await f.api.request(`/api/sessions/${second}/mcp/invocations/${rightAudit!.id}`));
  assert.equal(own.sessionId, second);
  assert.deepEqual(f.calls.map(call => call.sample), ["left session", "right session"]);
});
