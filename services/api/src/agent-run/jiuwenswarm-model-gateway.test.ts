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
import { getEventListeners } from "node:events";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ModelRequestError, type ModelClientPolicy, type ModelTurn, type ModelUsage, type ModelWireDiagnostics, type streamModelTurn } from "@sciencediscovery/model";
import { ConservativeTokenEstimator } from "@sciencediscovery/context";

import { configureApiLogging } from "../logging.js";
import { disabledMcpToolResultFeedback, isSwarmCompaction, MODEL_RESPONSE_ID_HEADER, prepareModelGateway, startModelGateway, toModelRequest, withoutWithheldNotice, type ModelGatewayLifecycle } from "./jiuwenswarm-model-gateway.js";
import { registerVisionImage } from "@sciencediscovery/workspace";
import { createServer } from "node:http";

// A retry budget that lets the mid-stream replay mechanism be exercised; a test that
// pins the budget (#3170 fail-fast) overrides it explicitly.
const POLICY = { maxRetries: 4, maxTokens: 1000, requestTimeoutMs: 1000 };

test("task admission counts plain replies and rejects excess calls before upstream; auxiliary calls do not consume turns", async () => {
  const controller = new AbortController();
  let turns = 0;
  let progress = 0;
  const usages: Array<ModelUsage | undefined> = [];
  const { calls, streamer } = fakeStreamer(answer(), [["text", "working"]]);
  const inputs: unknown[] = [];
  const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, {
    progress() { progress++; }, beforeTurn() { if (++turns > 1) controller.abort(); },
    onUsage(usage) { usages.push(usage); },
    onRequest(input) { inputs.push(input); },
  });
  const compaction = { messages: [{ role: "user", content: "## NON-NEGOTIABLE OUTPUT RULES\nDo NOT call any tools.\nYou are an Execution State Compression Assistant.\n<coverage_check>\n<state_snapshot>" }],
    tools: [{ type: "function", function: { name: "task" } }] };
  try {
    assert.equal(isSwarmCompaction(compaction), true);
    assert.equal(isSwarmCompaction({ messages: [{ role: "user", content: "Summarize <state_snapshot>" }] }), false);
    assert.equal((await post(g, compaction)).status, 200);
    assert.equal(turns, 0);
    assert.equal(progress, 1, "run-scoped compaction is real progress, including non-streaming HTTP responses");
    assert.equal(g.lastTurn(), undefined, "compaction must not overwrite task output/truncation state");
    const title = await fetch(`${g.url}/chat/completions`, { method: "POST", headers: {
      authorization: `Bearer ${g.token}`, "x-sciencediscovery-model-purpose": "housekeeping",
    }, body: JSON.stringify({ messages: [] }) });
    assert.equal(title.status, 200);
    assert.equal(turns, 0);
    assert.equal(progress, 1, "default-route housekeeping must not renew an unrelated latest run");
    assert.equal((await post(g, { messages: [{ role: "user", content: "hello" }] })).status, 200);
    assert.equal(turns, 1, "a task with no tools is still a model turn");
    assert.equal((await post(g, { stream: true, messages: [] })).status, 502);
    assert.equal(calls.length, 3, "the over-budget request must never reach the model");
    assert.equal(inputs.length, 1, "only admitted task inputs are observed");
    assert.equal(usages.length, 1, "only the admitted task call is accounted, not compaction, housekeeping or refused calls");
  } finally { await g.close(); }
});

test("invalid arguments retain private diagnostics without leaking payload into ordinary logs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "model-arguments-"));
  const file = join(dir, "invalid.jsonl");
  const previous = process.env.SCIENCE_AGENT_INVALID_TOOL_ARGUMENTS_FILE;
  process.env.SCIENCE_AGENT_INVALID_TOOL_ARGUMENTS_FILE = file;
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => warnings.push(message));
  const raw = '{"secret":"private-payload"';
  const { streamer } = fakeStreamer(answer({
    truncated: false,
    streamDiagnostics: { protocol: "openai-chat-completions", unparseableSsePayloads: 1, toolCallDeltasWithoutIndex: 2 },
    assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: "bad-call", type: "function", function: { name: "task", arguments: raw } }] },
    toolCalls: [{ id: "bad-call", name: "task", args: {}, argsParseError: "Unexpected private-payload" }],
  }));
  const g = await gateway(streamer);
  try {
    const response = await post(g, { stream: true, messages: [] });
    assert.match(await response.text(), /invalid_tool_arguments:tool_calls_withheld/);
    const entry = JSON.parse(await readFile(file, "utf8"));
    assert.equal(entry.calls[0].rawArguments, raw);
    assert.equal(entry.calls[0].error, "Unexpected private-payload");
    assert.equal(entry.truncated, false);
    assert.deepEqual(entry.streamDiagnostics, {
      protocol: "openai-chat-completions", unparseableSsePayloads: 1, toolCallDeltasWithoutIndex: 2,
    });
    const warning = warnings.find(line => line.startsWith("[model-arguments] "))!;
    assert.deepEqual(JSON.parse(warning.slice("[model-arguments] ".length)).streamDiagnostics, entry.streamDiagnostics);
    assert.equal(entry.calls[0].toolCallId, "bad-call");
    assert.match(entry.requestId, /^chatcmpl-/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.ok(!warnings.join("").includes("private-payload"));
    // A logging failure must not change what the run is told.
    process.env.SCIENCE_AGENT_INVALID_TOOL_ARGUMENTS_FILE = join(dir, "absent", "invalid.jsonl");
    assert.match(await (await post(g, { stream: true, messages: [] })).text(), /invalid_tool_arguments:tool_calls_withheld/);
    assert.ok(warnings.some((line) => line.includes("diagnostic file write failed")));
  } finally {
    await g.close();
    if (previous === undefined) delete process.env.SCIENCE_AGENT_INVALID_TOOL_ARGUMENTS_FILE;
    else process.env.SCIENCE_AGENT_INVALID_TOOL_ARGUMENTS_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
const ENDPOINT = { baseUrl: "http://provider.test", model: "claude-x", apiProtocol: "anthropic-messages" as const };

type Call = { history: unknown[]; systemPrompt: string; tools: unknown[]; endpoint: unknown };

function fakeStreamer(turn: ModelTurn | Error, deltas: Array<["text" | "thinking", string]> = [], wire?: ModelWireDiagnostics) {
  const calls: Call[] = [];
  const streamer = (async (endpoint, systemPrompt, history, tools, _policy, _signal, callbacks) => {
    calls.push({ endpoint, history, systemPrompt, tools });
    for (const [kind, delta] of deltas) (kind === "text" ? callbacks?.onTextDelta : callbacks?.onThinkingDelta)?.(delta);
    if (wire) callbacks?.onWireDiagnostics?.(wire);
    if (turn instanceof Error) throw turn;
    return turn;
  }) as typeof streamModelTurn;
  return { calls, streamer };
}

const answer = (extra: Partial<ModelTurn> = {}): ModelTurn => ({
  assistantMessage: { role: "assistant", content: "hello" }, toolCalls: [],
  usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 }, ...extra,
});

async function gateway(streamer: typeof streamModelTurn, policy: ModelClientPolicy = POLICY) {
  const controller = new AbortController();
  const started = await startModelGateway(ENDPOINT, policy, controller.signal, streamer);
  return { ...started, controller };
}

/** A gateway whose run declares what its tools cannot run without. */
async function gatewayWithLifecycle(streamer: typeof streamModelTurn, lifecycle: ModelGatewayLifecycle) {
  const controller = new AbortController();
  const started = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, lifecycle);
  return { ...started, controller };
}

async function gatewayWithBudget(
  streamer: typeof streamModelTurn,
  inputBudget: { modelContextTokens: number; outputReserveTokens: number; windowTokens?: number },
  lifecycle?: ModelGatewayLifecycle,
) {
  const controller = new AbortController();
  const started = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, lifecycle,
    undefined, undefined, inputBudget);
  return { ...started, controller };
}

const toolsOf = (message: Record<string, unknown>) => {
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls as Array<{ id?: string }> : [];
  return calls.flatMap((call) => typeof call.id === "string" ? [call.id] : []);
};

const post = (g: { url: string; token: string }, body: unknown, token = g.token) =>
  fetch(`${g.url}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

const events = async (response: Response) => (await response.text()).split("\n\n").filter((part) => part.startsWith("data: ") && !part.includes("[DONE]"))
  .map((part) => JSON.parse(part.slice(6)));

test("execution tool ceilings filter SDK-native tools and preserve the permitted checker route", async () => {
  const checker = "mcp__signoff__deliverable_check";
  const { calls, streamer } = fakeStreamer(answer({ toolCalls: [{ id: "check", name: checker, args: { report_text: "Full report" } }] }));
  const batches: string[][] = [];
  const g = await gatewayWithLifecycle(streamer, { progress() {}, toolPolicy: { allowed: [checker] },
    onToolBatch(batch) { batches.push(batch.map(call => call.name)); } });
  try {
    const response = await post(g, { messages: [{ role: "user", content: "Run delivery signoff" }], tools:
      [checker, "run_shell", "read_file", "fetch_webpage", "tool_search"].map(name => ({ type: "function", function: { name, parameters: { type: "object" } } })) });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0]?.tools.map(tool => (tool as { name: string }).name), [checker]);
    assert.deepEqual(batches, [[checker]]);
    assert.match(await response.text(), /mcp__signoff__deliverable_check/);
  } finally { await g.close(); }
});

test("a compact task allowlist keeps list_specialists alongside task through gateway filtering and execution", async () => {
  const { calls, streamer } = fakeStreamer(answer({
    assistantMessage: { role: "assistant", content: "",
      tool_calls: [{ id: "catalog", type: "function", function: { name: "list_specialists", arguments: "{}" } }] },
    toolCalls: [{ id: "catalog", name: "list_specialists", args: {} }],
  }));
  const batches: string[][] = [];
  const g = await gatewayWithLifecycle(streamer, {
    progress() {}, toolPolicy: { allowed: ["task"] }, keepTaskCatalogWithTask: true,
    onToolBatch(batch) { batches.push(batch.map(call => call.name)); },
  });
  try {
    const response = await post(g, {
      messages: [{ role: "user", content: "List specialists" }],
      tools: ["task", "list_specialists", "write_file"].map(name => ({
        type: "function", function: { name, parameters: { type: "object" } },
      })),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0]?.tools.map(tool => (tool as { name: string }).name).sort(), ["list_specialists", "task"],
      "the model sees list_specialists alongside task under an allowlist naming only task");
    assert.deepEqual(batches, [["list_specialists"]],
      "the gateway admits the catalog call instead of rejecting it as outside the execution policy");
    assert.match(await response.text(), /list_specialists/);
  } finally { await g.close(); }
});

test("gateway list_specialists policy follows the compact task catalog rule", async () => {
  const offered = ["task", "list_specialists", "write_file"];
  const cases: Array<{
    name: string;
    toolPolicy: NonNullable<ModelGatewayLifecycle["toolPolicy"]>;
    keepTaskCatalogWithTask: boolean;
    target: string;
    visible: string[];
    permitted: boolean;
  }> = [
    { name: "task allowlist keeps the catalog", toolPolicy: { allowed: ["task"] }, keepTaskCatalogWithTask: true,
      target: "list_specialists", visible: ["list_specialists", "task"], permitted: true },
    { name: "task allowlist without the catalog rule omits the catalog", toolPolicy: { allowed: ["task"] }, keepTaskCatalogWithTask: false,
      target: "list_specialists", visible: ["task"], permitted: false },
    { name: "unrestricted policy with catalog rule keeps all tools", toolPolicy: { allowed: null }, keepTaskCatalogWithTask: true,
      target: "list_specialists", visible: ["list_specialists", "task", "write_file"], permitted: true },
    { name: "unrestricted policy without catalog rule still permits listed catalog", toolPolicy: { allowed: null }, keepTaskCatalogWithTask: false,
      target: "list_specialists", visible: ["list_specialists", "task", "write_file"], permitted: true },
    { name: "empty allowlist keeps no tools", toolPolicy: { allowed: [] }, keepTaskCatalogWithTask: true,
      target: "list_specialists", visible: [], permitted: false },
    { name: "explicit catalog denylist removes it despite task", toolPolicy: { disallowed: ["list_specialists"] }, keepTaskCatalogWithTask: true,
      target: "list_specialists", visible: ["task", "write_file"], permitted: false },
    { name: "task denylist removes the catalog too", toolPolicy: { disallowed: ["task"] }, keepTaskCatalogWithTask: true,
      target: "list_specialists", visible: ["write_file"], permitted: false },
    { name: "write-only allowlist removes task and catalog", toolPolicy: { allowed: ["write_file"] }, keepTaskCatalogWithTask: true,
      target: "list_specialists", visible: ["write_file"], permitted: false },
  ];
  for (const item of cases) {
    const { calls, streamer } = fakeStreamer(answer({
      assistantMessage: { role: "assistant", content: "",
        tool_calls: [{ id: "catalog", type: "function", function: { name: item.target, arguments: "{}" } }] },
      toolCalls: [{ id: "catalog", name: item.target, args: {} }],
    }));
    const batches: string[][] = [];
    const controller = new AbortController();
    const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, {
      progress() {}, toolPolicy: item.toolPolicy, keepTaskCatalogWithTask: item.keepTaskCatalogWithTask,
      onToolBatch(batch) { batches.push(batch.map(call => call.name)); },
    });
    try {
      const response = await post(g, {
        messages: [{ role: "user", content: item.name }],
        tools: offered.map(name => ({ type: "function", function: { name, parameters: { type: "object" } } })),
      });
      assert.deepEqual(calls[0]?.tools.map(tool => (tool as { name: string }).name).sort(), item.visible,
        `${item.name}: filtered model tools`);
      const wire = await response.text();
      if (item.permitted) {
        assert.equal(response.status, 200, `${item.name}: request accepted`);
        assert.deepEqual(batches, [[item.target]], `${item.name}: permitted call reaches the tool batch`);
      } else {
        assert.match(wire, /outside the execution policy/u, `${item.name}: call rejected`);
        assert.doesNotMatch(wire, /"tool_calls"/u, `${item.name}: unoffered call withheld`);
        assert.deepEqual(batches, [], `${item.name}: rejected call never published`);
      }
    } finally { await g.close(); }
  }
});

test("a model cannot bypass an execution ceiling by returning an unoffered native tool call", async () => {
  for (const stream of [false, true]) {
    for (const toolPolicy of [{ allowed: ["mcp__signoff__deliverable_check"] }, { allowed: null, disallowed: ["run_shell"] }, { allowed: [] }]) {
      const { streamer } = fakeStreamer(answer({ toolCalls: [{ id: "forbidden", name: "run_shell", args: { command: "recompute all results" } }] }));
      let published = false;
      const g = await gatewayWithLifecycle(streamer, { progress() {}, toolPolicy,
        onToolBatch() { published = true; } });
      try {
        const response = await post(g, { stream, messages: [{ role: "user", content: "Audit only" }],
          tools: [{ type: "function", function: { name: "run_shell", parameters: { type: "object" } } }] });
        const wire = await response.text();
        assert.match(wire, /outside the execution policy/);
        assert.doesNotMatch(wire, /"tool_calls"/, "the Worker must never receive an executable forbidden call");
        assert.equal(published, false);
      } finally { await g.close(); }
    }
  }
});

test("a run follows a model token rotated between its requests", async () => {
  // The credits model authenticates with a short-lived account token the
  // desktop rotates while a run is still going. The gateway must read the
  // current token per request instead of reusing the run's starting snapshot.
  let token = "token-before-rotation";
  const { calls, streamer } = fakeStreamer(answer());
  const controller = new AbortController();
  const g = await startModelGateway({ ...ENDPOINT, apiToken: token }, POLICY, controller.signal, streamer, undefined, undefined,
    () => token);
  try {
    assert.equal((await post(g, { messages: [{ role: "user", content: "first" }] })).status, 200);
    token = "token-after-rotation";
    assert.equal((await post(g, { messages: [{ role: "user", content: "second" }] })).status, 200);
    const tokenOf = (index: number) => (calls[index]?.endpoint as { apiToken?: string } | undefined)?.apiToken;
    assert.equal(tokenOf(0), "token-before-rotation");
    assert.equal(tokenOf(1), "token-after-rotation",
      "the second request must use the rotated token, not the one the run started with");
  } finally { await g.close(); }
});

test("a 401 invalid_token waits for the client's renewal and retries the request once", async () => {
  let token = "token-expired";
  const seen: string[] = [];
  const streamer = (async (endpoint) => {
    seen.push((endpoint as { apiToken?: string }).apiToken ?? "");
    if (seen.length === 1) {
      // The client (browser/desktop) renews in reaction to this rejection and
      // writes the new token back while the gateway holds the request. Start
      // the timer here, after the rejected token was read, so the test cannot
      // race the renewal ahead of the request itself.
      setTimeout(() => { token = "token-renewed"; }, 20);
      throw new ModelRequestError('Model request failed with status 401: {"error":{"code":"invalid_token","message":"access token is not valid"}}', 401);
    }
    return answer();
  }) as typeof streamModelTurn;
  const controller = new AbortController();
  const g = await startModelGateway({ ...ENDPOINT, apiToken: token }, POLICY, controller.signal, streamer, undefined, undefined, () => token);
  try {
    const response = await post(g, { messages: [{ role: "user", content: "after sleep" }], stream: false });
    assert.equal(response.status, 200);
    assert.deepEqual(seen, ["token-expired", "token-renewed"],
      "the retry must carry the renewed token, not the rejected one");
  } finally { await g.close(); }
});

test("waiting for a renewed token holds the run's deadlines still", async () => {
  // A run whose turn budget is nearly spent must not be ended by the time the
  // client needs to renew its token: the wait is the client's, not the run's.
  let token = "token-expired";
  let waits = 0;
  let released = 0;
  const streamer = (async (endpoint) => {
    if ((endpoint as { apiToken?: string }).apiToken === "token-expired") {
      setTimeout(() => { token = "token-renewed"; }, 20);
      throw new ModelRequestError('Model request failed with status 401: {"error":{"code":"invalid_token","message":"access token is not valid"}}', 401);
    }
    return answer();
  }) as typeof streamModelTurn;
  const g = await startModelGateway({ ...ENDPOINT, apiToken: token }, POLICY, new AbortController().signal, streamer, undefined, {
    progress: () => undefined,
    beginExternalWait: () => { waits += 1; return () => { released += 1; }; },
  }, () => token);
  try {
    assert.equal((await post(g, { messages: [{ role: "user", content: "after sleep" }], stream: false })).status, 200);
    assert.equal(waits, 1, "the bounded renewal wait is an external wait");
    assert.equal(released, 1, "the wait ends as soon as the renewal arrives");
  } finally { await g.close(); }
});

test("an expiring credential with no renewal still fails as 401 after the bounded wait", async () => {
  process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS = "30";
  const streamer = (async () => {
    throw new ModelRequestError('Model request failed with status 401: {"error":{"code":"invalid_token","message":"access token is not valid"}}', 401);
  }) as typeof streamModelTurn;
  const g = await startModelGateway({ ...ENDPOINT, apiToken: "expired" }, POLICY, new AbortController().signal, streamer, undefined, undefined, () => "expired");
  try {
    const response = await post(g, { messages: [{ role: "user", content: "no page" }], stream: false });
    assert.equal(response.status, 401);
  } finally {
    delete process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS;
    await g.close();
  }
});

test("a custom key with an invalid_token 401 fails without waiting for a renewal", async () => {
  const streamer = (async () => {
    throw new ModelRequestError('Model request failed with status 401: {"error":{"code":"invalid_token","message":"access token is not valid"}}', 401);
  }) as typeof streamModelTurn;
  const g = await startModelGateway({ ...ENDPOINT, apiToken: "custom-key" }, POLICY, new AbortController().signal, streamer,
    undefined, undefined, () => "custom-key", 0);
  try {
    const started = Date.now();
    const response = await post(g, { messages: [{ role: "user", content: "custom key" }], stream: false });
    assert.equal(response.status, 401);
    assert.ok(Date.now() - started < 1_000, "no client rotates a custom key, so the failure must not wait");
  } finally { await g.close(); }
});

test("gateway accounting and chat usage preserve reasoning values and missing reports in unary and streaming responses", async () => {
  for (const stream of [false, true]) for (const reasoningTokens of [undefined, null, 0, 71]) {
    const usage: ModelUsage = { inputTokens: 100, outputTokens: 80, totalTokens: 180, reasoningTokens };
    const original = structuredClone(usage);
    const recorded: Array<ModelUsage | undefined> = [];
    const { streamer } = fakeStreamer(answer({ usage }));
    const g = await gatewayWithLifecycle(streamer, { progress() {}, onUsage(value) { recorded.push(value); } });
    try {
      const response = await post(g, { stream, messages: [] });
      const payload = stream ? (await events(response)).at(-1) : await response.json();
      assert.deepEqual(recorded, [usage]);
      assert.equal(payload.usage.completion_tokens_details?.reasoning_tokens, reasoningTokens ?? undefined);
      assert.equal(payload.usage.total_tokens, 180, "reasoning is not added to total again");
      assert.deepEqual(usage, original);
    } finally { await g.close(); }
  }
  const recorded: Array<ModelUsage | undefined> = [];
  const { streamer } = fakeStreamer(answer({ usage: undefined }));
  const g = await gatewayWithLifecycle(streamer, { progress() {}, onUsage(value) { recorded.push(value); } });
  try {
    const response = await post(g, { messages: [] });
    const body: unknown = await response.json();
    assert.ok(body && typeof body === "object");
    assert.equal("usage" in body, false);
    assert.deepEqual(recorded, [undefined], "a call with no provider usage is still an unreported call");
  } finally { await g.close(); }
});

test("gateway accepts Swarm's tool-less modality probe controls without changing the configured model", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gateway(streamer);
  try {
    const response = await post(g, {
      enable_thinking: true,
      messages: [{ role: "user", content: "capability probe" }],
      reasoning: false,
      stream: false,
    });
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.endpoint, ENDPOINT, "the configured endpoint controls thinking for real turns");
  } finally { await g.close(); }
});

test("gateway rejects the image probe with the code openjiuwen classifies as no image input", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gateway(streamer);
  try {
    // The exact body openjiuwen's image-modality probe sends: one image part
    // next to the text question, plus the reasoning-off switches from
    // `_THINKING_DISABLED_EXTRA_BODY` — including `reasoning` as an *object*,
    // which the capability-control checks reject. The image check keeps its
    // position above those checks (and below the request-shape ones), so a real
    // probe is still classified as a capability verdict rather than as the
    // validation error that object would otherwise raise.
    const response = await post(g, {
      enable_thinking: false,
      max_tokens: 8,
      messages: [{
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          { type: "text", text: "What color is this image? Reply with one word." },
        ],
      }],
      reasoning: { enabled: false },
      stream: false,
      temperature: 0,
      thinking: { type: "disabled" },
    });
    assert.equal(response.status, 400);
    const body = await response.json() as { error: { code?: string; message: string; type: string } };
    // `is_image_modality_rejection` (openjiuwen/harness/image_modality_probe.py)
    // accepts any of its allowlisted codes, so the classification no longer
    // rests on our wording matching one of its text fragments — today
    // "images are not supported" does match, and the message stays as the
    // second signal.
    assert.equal(body.error.code, "unsupported_image_input");
    assert.equal(body.error.type, "model_gateway_error");
    assert.match(body.error.message, /images are not supported/);
    assert.equal(calls.length, 0, "a capability rejection must never reach the model");
  } finally { await g.close(); }
});

test("a malformed request keeps its own diagnosis instead of the image verdict", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gateway(streamer);
  const [image] = [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }];
  const messages = [{ role: "user", content: [image, { type: "text", text: "What color is this image?" }] }];
  const diagnose = async (body: unknown) => {
    const response = await post(g, body);
    assert.equal(response.status, 400);
    return (await response.json() as { error: { code?: string; message: string } }).error;
  };
  try {
    // A request that is wrong in a way this gateway can name keeps naming it:
    // answering "images are not supported" here would be cached by the probe as
    // a capability verdict for a model whose request was merely misshapen.
    const parameter = await diagnose({ messages, frequency_penalty: 1 });
    assert.match(parameter.message, /Unsupported gateway parameters: frequency_penalty/);
    assert.equal(parameter.code, undefined);
    const completion = await diagnose({ messages, n: 2 });
    assert.match(completion.message, /one completion only/);
    assert.equal(completion.code, undefined);
    // A message entry that is not an object used to reach the image check as-is
    // and surface a `TypeError`; the shape check now reports it by name.
    const shape = await diagnose({ messages: [null] });
    assert.equal(shape.message, "Invalid gateway messages or tools");
    assert.equal(calls.length, 0);
  } finally { await g.close(); }
});

test("gateway diagnostics report an active model request without logging its payload", async () => {
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const streamer = (async (_e: unknown, _s: unknown, _h: unknown, _t: unknown, _p: unknown,
    _signal: AbortSignal, callbacks: { onProgress?: () => void }) => {
    callbacks.onProgress?.();
    started();
    await waiting;
    return answer();
  }) as unknown as typeof streamModelTurn;
  const g = await gateway(streamer);
  try {
    const pending = post(g, { stream: true, messages: [{ role: "user", content: "private prompt" }],
      tools: [{ type: "function", function: { name: "echo", parameters: { type: "object" } } }] });
    await entered;
    const active = g.diagnostics();
    assert.equal(active.length, 1);
    assert.equal(active[0]?.purpose, "task");
    assert.equal(active[0]?.phase, "receiving");
    assert.equal(active[0]?.upstreamChunks, 1);
    assert.equal(JSON.stringify(active).includes("private prompt"), false);
    release();
    await pending;
    assert.deepEqual(g.diagnostics(), []);
  } finally { release(); await g.close(); }
});

test("invalid truncated tool arguments are withheld for recovery without a terminal failure", async (context) => {
  const warnings: string[] = [];
  context.mock.method(console, "warn", (line: string) => warnings.push(line));
  const raw = '{"secret":"private-payload"';
  const { streamer } = fakeStreamer(answer({ truncated: true,
    toolCalls: [{ id: "bad-call", name: "run_shell", args: {}, argsParseError: "Unexpected private-payload" }],
    assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: "bad-call", type: "function",
      function: { name: "run_shell", arguments: raw } }] },
  }));
  const g = await gateway(streamer);
  try {
    const response = await post(g, { stream: true, messages: [{ role: "user", content: "go" }],
      tools: [{ type: "function", function: { name: "run_shell", parameters: { type: "object" } } }] });
    const wire = await response.text();
    assert.match(wire, /output_limit:tool_calls_withheld/);
    assert.doesNotMatch(wire, /"tool_calls"/);
    assert.equal(g.lastFailure(), undefined);
    assert.equal(g.lastTurn()?.truncated, true);
    assert.equal(g.lastTurn()?.toolCalls, 1);
    assert.equal(warnings.some((line) => line.includes("private-payload")), false);
  } finally { await g.close(); }
});

test("a chat-completions request is served in the model's own protocol, with the endpoint the run configured", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gateway(streamer);
  try {
    const response = await post(g, {
      model: "sd-alias", stream: false,
      messages: [{ role: "system", content: "You are X." }, { role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "echo", description: "Echo.", parameters: { type: "object" } } }],
    });
    assert.equal(response.status, 200);
    assert.deepEqual(calls[0]!.endpoint, ENDPOINT, "the real model and protocol, not the alias JiuwenSwarm used");
    assert.equal(calls[0]!.systemPrompt, "You are X.");
    assert.deepEqual(calls[0]!.history, [{ role: "user", content: "hi" }]);
    assert.deepEqual(calls[0]!.tools, [{ name: "echo", description: "Echo.", parameters: { type: "object" } }]);
    const body = await response.json() as any;
    assert.equal(body.choices[0].message.content, "hello");
    assert.deepEqual(body.usage, { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 });
  } finally {
    await g.close();
  }
});

test("a streamed answer carries text, thinking, tool calls, the finish reason and usage as chat-completion chunks", async () => {
  const turn = answer({ toolCalls: [{ id: "call-1", name: "echo", args: { word: "a" } }], usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, cacheReadTokens: 3 } });
  const { streamer } = fakeStreamer(turn, [["thinking", "hmm"], ["text", "he"], ["text", "llo"]]);
  const g = await gateway(streamer);
  try {
    const chunks = await events(await post(g, { stream: true, messages: [{ role: "user", content: "hi" }] }));
    const deltas = chunks.map((chunk) => chunk.choices[0].delta);
    assert.equal(deltas.map((delta) => delta.reasoning_content ?? "").join(""), "hmm");
    assert.equal(deltas.map((delta) => delta.content ?? "").join(""), "hello");
    assert.deepEqual(deltas.find((delta) => delta.tool_calls).tool_calls, [{ index: 0, id: "call-1", type: "function", function: { name: "echo", arguments: "{\"word\":\"a\"}" } }]);
    const last = chunks.at(-1);
    assert.equal(last.choices[0].finish_reason, "tool_calls");
    assert.deepEqual(last.usage, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, prompt_tokens_details: { cached_tokens: 3 } });
  } finally {
    await g.close();
  }
});

test("a truncated turn finishes with length, so the reader is told why the answer stopped", async () => {
  const { streamer } = fakeStreamer(answer({ truncated: true }));
  const g = await gateway(streamer);
  try {
    const chunks = await events(await post(g, { stream: true, messages: [{ role: "user", content: "hi" }] }));
    assert.equal(chunks.at(-1).choices[0].finish_reason, "length");
  } finally {
    await g.close();
  }
});

test("tool arguments wait for a complete response, with parallel identity and no replay", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const g = await gateway(async (_e, _p, _h, _t, _policy, _signal, callbacks) => {
    callbacks!.onToolCallDelta!({ index: 0, id: "c1", name: "write", arguments: '{"text":' });
    callbacks!.onToolCallDelta!({ index: 1, id: "c2", name: "search", arguments: '{"q":"birds"}' });
    await gate;
    callbacks!.onToolCallDelta!({ index: 0, arguments: '"report"}' });
    return answer({ toolCalls: [{ id: "c1", name: "write", args: { text: "report" } }, { id: "c2", name: "search", args: { q: "birds" } }] });
  });
  try {
    const response = await fetch(`${g.url}/chat/completions`, { method: "POST", signal: AbortSignal.timeout(2_000),
      headers: { authorization: `Bearer ${g.token}`, "content-type": "application/json" },
      body: JSON.stringify({ stream: true, messages: [] }) });
    const reader = response.body!.getReader();
    const first = await reader.read();
    let wire = new TextDecoder().decode(first.value);
    assert.doesNotMatch(wire, /tool_calls/); // Tool deltas are quarantined until finish.
    finish();
    for (;;) { const next = await reader.read(); if (next.done) break; wire += new TextDecoder().decode(next.value); }
    const chunks = wire.split("\n\n").filter((s) => s.startsWith("data: {")).map((s) => JSON.parse(s.slice(6)));
    const calls = chunks.flatMap((c) => c.choices[0].delta.tool_calls ?? []);
    assert.equal(calls.filter((c) => c.index === 0).map((c) => c.function.arguments).join(""), '{"text":"report"}');
    assert.equal(calls.filter((c) => c.index === 1).map((c) => c.function.arguments).join(""), '{"q":"birds"}');
    assert.deepEqual(calls.filter((c) => c.id).map((c) => c.id), ["c1", "c2"]);
    assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
  } finally { finish(); await g.close(); }
});

test("upstream transport progress does not manufacture downstream model content", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const g = await gateway(async (_e, _p, _h, _t, _policy, _signal, callbacks) => {
    callbacks!.onTextDelta!("start");
    callbacks!.onProgress!();
    await gate;
    return answer();
  });
  try {
    const reader = (await post(g, { stream: true, messages: [] })).body!.getReader();
    await reader.read();
    const next = reader.read();
    assert.equal(await Promise.race([next.then(() => "data"), new Promise((r) => setTimeout(() => r("silent"), 40))]), "silent");
    finish();
    await next;
  } finally { finish(); await g.close(); }
});

test("cancelling during tool argument streaming aborts the upstream request", async () => {
  let observedAbort!: () => void;
  const aborted = new Promise<void>((resolve) => { observedAbort = resolve; });
  const g = await gateway(async (_e, _p, _h, _t, _policy, signal, callbacks) => {
    callbacks!.onToolCallDelta!({ index: 0, id: "c1", name: "write", arguments: '{"text":' });
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => {
      observedAbort(); reject(new Error("upstream cancelled"));
    }, { once: true }));
    return answer();
  });
  try {
    const reader = (await post(g, { stream: true, messages: [] })).body!.getReader();
    await reader.read();
    await reader.cancel();
    await Promise.race([aborted, new Promise((_r, reject) => {
      const timer = setTimeout(() => reject(new Error("upstream was not cancelled")), 2_000); timer.unref();
    })]);
  } finally { await g.close(); }
});

test("the provider's HTTP status reaches JiuwenSwarm as that status, so a 429 is a 429", async () => {
  const { streamer } = fakeStreamer(new ModelRequestError("Model request failed (429): slow down", 429));
  const g = await gateway(streamer);
  try {
    for (const stream of [true, false]) {
      const response = await post(g, { stream, messages: [{ role: "user", content: "hi" }] });
      assert.equal(response.status, 429);
      assert.match(((await response.json()) as any).error.message, /slow down/);
    }
  } finally {
    await g.close();
  }
});

test("a failure that is not an HTTP status is reported as a 400 once the budget is spent (#3170), not a 5xx the client would retry", async () => {
  const { streamer } = fakeStreamer(new Error("socket hang up"));
  const g = await gateway(streamer);
  try {
    const response = await post(g, { stream: true, messages: [{ role: "user", content: "hi" }] });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /socket hang up/);
  } finally {
    await g.close();
  }
});

test("only the run's own token is accepted", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gateway(streamer);
  try {
    assert.equal((await post(g, { messages: [] }, "wrong")).status, 401);
    assert.equal((await fetch(`${g.url}/chat/completions`, { method: "POST", body: "{}" })).status, 401);
    assert.equal(calls.length, 0);
  } finally {
    await g.close();
  }
});

test("a request with an image is refused, which is how JiuwenSwarm's image probe learns the model has no image input here", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gateway(streamer);
  try {
    const response = await post(g, { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] });
    assert.equal(response.status, 400);
    assert.equal(calls.length, 0);
  } finally {
    await g.close();
  }
});

test("closing the run's signal cancels a model call in flight", async () => {
  let aborted = false;
  const streamer = (async (_e: unknown, _s: unknown, _h: unknown, _t: unknown, _p: unknown, signal: AbortSignal) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(); }));
    throw new Error("aborted");
  }) as unknown as typeof streamModelTurn;
  const g = await gateway(streamer);
  try {
    const pending = post(g, { stream: true, messages: [{ role: "user", content: "hi" }] });
    await new Promise((resolve) => setTimeout(resolve, 30));
    g.controller.abort();
    await pending;
    assert.equal(aborted, true);
  } finally {
    await g.close();
  }
});

test("text parts of a message are joined and several system messages become one system prompt", () => {
  const request = toModelRequest({ messages: [
    { role: "system", content: "A" }, { role: "system", content: [{ type: "text", text: "B" }] },
    { role: "user", content: [{ type: "text", text: "he" }, { type: "text", text: "llo" }] },
    { role: "tool", tool_call_id: "c1", name: "echo", content: "out" },
  ] });
  assert.equal(request.systemPrompt, "A\n\nB");
  assert.deepEqual(request.history, [{ role: "user", content: "hello" }, { role: "tool", tool_call_id: "c1", name: "echo", content: "out" }]);
});

for (const [name, page] of [
  ["security verification", "Status: 200\nTitle: Just a moment...\nWarning: Target URL returned error 403: Forbidden\n## Performing security verification\nThis page is displayed while the website verifies you are not a bot."],
  ["CAPTCHA warning", "URL: https://example.test/article\nStatus: 200\nContent:\nTitle: Just a moment...\nWarning: This page maybe requiring CAPTCHA.\n## Are you a robot?"],
  ["browser check", "URL: https://example.test/article\nStatus: 200\nTitle: Checking your browser - reCAPTCHA\nContent:\nChecking your browser before accessing example.test ..."],
  ["JavaScript and cookie challenge", "<html><title>Just a moment...</title><p>Enable JavaScript and cookies to continue</p></html>"],
]) test(`native fetch challenge becomes actionable model feedback: ${name}`, () => {
  const body = { messages: [
    { role: "assistant", tool_calls: [{ id: "fetch", function: { name: "fetch_webpage", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "fetch", content: page },
  ] };
  const original = structuredClone(body);
  const result = toModelRequest(body).history.at(-1);
  assert.equal(result?.role, "tool");
  const error = JSON.parse(String(result?.content)).error;
  assert.equal(error.code, "WEB_FETCH_ACCESS_CHALLENGE");
  assert.equal(error.retryable, false);
  assert.match(error.guidance, /Do not cite.*another accessible source/);
  assert.doesNotMatch(String(result?.content), /Are you a robot/);
  assert.deepEqual(body, original, "raw source history remains unchanged");
});

test("quality feedback preserves real abstracts, CAPTCHA research, unrelated tools and user text", () => {
  for (const [name, content] of [
    ["fetch_webpage", "URL: https://example.test\nStatus: 200\nTitle: CAPTCHA research\nContent:\nWe studied pages saying verify you are human."],
    ["fetch_webpage", "Abstract: Light drives photosynthesis."],
    ["fetch_webpage", "[ERROR]: temporary network timeout"],
    ["read_file", "Title: Just a moment...\nWarning: This page maybe requiring CAPTCHA."],
  ]) {
    const messages = [
      { role: "assistant", tool_calls: [{ id: "call", function: { name, arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call", content },
      { role: "tool", tool_call_id: "orphan", content },
      { role: "user", content },
    ];
    assert.deepEqual(toModelRequest({ messages }).history, messages);
  }
});

for (const stream of [false, true]) test(`fetch challenge is withheld from the provider without closing fetch (stream=${stream})`, async () => {
  const histories: Array<Parameters<typeof streamModelTurn>[2]> = [];
  const streamer: typeof streamModelTurn = async (_endpoint, _system, history, tools) => {
    histories.push(history);
    assert.equal(tools[0]?.name, "fetch_webpage");
    return answer();
  };
  const g = await gateway(streamer);
  const page = "Status: 200\nTitle: Just a moment...\nWarning: This page maybe requiring CAPTCHA.";
  try {
    const response = await post(g, { stream, messages: [
      { role: "assistant", tool_calls: [{ id: "blocked", type: "function", function: { name: "fetch_webpage", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "blocked", content: page },
      { role: "assistant", tool_calls: [{ id: "ok", type: "function", function: { name: "fetch_webpage", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "ok", content: "Abstract: Successful source." },
    ], tools: [{ type: "function", function: { name: "fetch_webpage", parameters: { type: "object" } } }] });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(histories.length, 1);
    const history = histories[0];
    assert.ok(history);
    assert.equal(JSON.parse(String(history[1]?.content)).error.code, "WEB_FETCH_ACCESS_CHALLENGE");
    assert.equal(history[3]?.content, "Abstract: Successful source.");
  } finally { await g.close(); }
});

test("disabled selected MCP server rejection becomes structured model feedback without mutating raw history", () => {
  const sourceId = "custom-0123456789ab";
  const name = "Local echo";
  const toolName = `mcp__${sourceId}__echo`;
  const body = { messages: [
    { role: "user", content: "Use echo." },
    { role: "assistant", content: "", tool_calls: [{ id: "call-echo", type: "function", function: { name: toolName, arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call-echo", content: `  Ability not found in resource_mgr: ${toolName}\n` },
  ] };
  const original = structuredClone(body);
  const result = toModelRequest(body, undefined, false, disabledMcpToolResultFeedback([{ sourceId, name }])).history;
  assert.equal(result.at(-1)?.tool_call_id, "call-echo");
  assert.deepEqual(JSON.parse(String(result.at(-1)?.content)), {
    ok: false,
    error: {
      code: "MCP_SERVER_DISABLED",
      tool: toolName,
      server: name,
      sourceId,
      retryable: false,
      dispatched: false,
      message: `MCP server "${name}" is switched off in Settings › MCP, so ${toolName} did not run.`,
      guidance: "Turn that server's switch on in Settings › MCP (or choose an available tool), then retry. Do not claim this tool returned results.",
    },
  });
  assert.deepEqual(body, original, "raw source history remains unchanged");
});

test("disabled MCP feedback leaves non-matching, unrelated, orphan and non-disabled results unchanged", () => {
  const sourceId = "custom-0123456789ab";
  const toolName = `mcp__${sourceId}__echo`;
  const feedback = disabledMcpToolResultFeedback([{ sourceId, name: "Local echo" }]);
  const cases: Array<[string, string, string]> = [
    ["successful output", toolName, "ECHO: hello"],
    ["different raw text", toolName, `Ability not found in resource_mgr: ${toolName} (retry later)`],
    ["different tool in raw text", toolName, `Ability not found in resource_mgr: mcp__${sourceId}__other`],
    ["non-disabled source", "mcp__custom-ffffffffffff__echo", "Ability not found in resource_mgr: mcp__custom-ffffffffffff__echo"],
    ["unrelated non-MCP tool", "fetch_webpage", "Abstract: Light drives photosynthesis."],
    ["empty tool suffix", `mcp__${sourceId}__`, `Ability not found in resource_mgr: mcp__${sourceId}__`],
  ];
  for (const [label, name, content] of cases) {
    const messages = [
      { role: "user", content: "Run it." },
      { role: "assistant", content: "", tool_calls: [{ id: "call", type: "function", function: { name, arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call", content },
    ];
    assert.deepEqual(toModelRequest({ messages }, undefined, false, feedback).history, messages, label);
  }
  const orphan = [
    { role: "user", content: "Run it." },
    { role: "tool", tool_call_id: "call", content: `Ability not found in resource_mgr: ${toolName}` },
  ];
  assert.deepEqual(toModelRequest({ messages: orphan }, undefined, false, feedback).history, orphan, "orphan tool message");
});

test("gateway lifecycle supplies model-wire tool-result feedback only when configured", async () => {
  const sourceId = "custom-0123456789ab";
  const toolName = `mcp__${sourceId}__echo`;
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gatewayWithLifecycle(streamer, {
    progress() {},
    toolResultFeedback: disabledMcpToolResultFeedback([{ sourceId, name: "Local echo" }]),
  });
  try {
    const response = await post(g, { messages: [
      { role: "user", content: "Use echo." },
      { role: "assistant", content: "", tool_calls: [{ id: "call-echo", type: "function", function: { name: toolName, arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call-echo", content: `Ability not found in resource_mgr: ${toolName}` },
    ] });
    assert.equal(response.status, 200);
    await response.text();
    const history = calls[0]?.history as Array<Record<string, unknown>>;
    const error = JSON.parse(String(history.at(-1)?.content)).error;
    assert.equal(error.code, "MCP_SERVER_DISABLED");
    assert.equal(error.server, "Local echo");
    assert.equal(error.dispatched, false);
  } finally { await g.close(); }
});

test("what a provider needs sent back is restored: JiuwenSwarm's rebuilt assistant message is replaced by the model client's own", async () => {
  const nativeMessage = {
    role: "assistant", content: "", anthropic_content: [{ type: "thinking", thinking: "plan", signature: "sig-1" }, { type: "tool_use", id: "call-1", name: "echo", input: {} }],
    tool_calls: [{ id: "call-1", type: "function", function: { name: "echo", arguments: "{}" } }],
  };
  const { calls, streamer } = fakeStreamer(answer({ assistantMessage: nativeMessage as never, toolCalls: [{ id: "call-1", name: "echo", args: {} }] }));
  const g = await gateway(streamer);
  try {
    await post(g, { messages: [{ role: "user", content: "go" }] });
    // The next model call of the same run: JiuwenSwarm sends back what it rebuilt from the first answer.
    await post(g, { messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "echo", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call-1", name: "echo", content: "out" },
    ] });
    const history = calls[1]!.history as Array<Record<string, unknown>>;
    assert.deepEqual(history[1], nativeMessage, "the thinking block and its signature are back");
    assert.deepEqual(history[0], { role: "user", content: "go" });
    assert.equal(history[2]!.role, "tool");
  } finally {
    await g.close();
  }
});

test("restore also serves the run's final messages, and leaves other messages and unknown turns alone", async () => {
  const nativeMessage = { role: "assistant", content: "done", response_items: [{ type: "message" }] };
  const { streamer } = fakeStreamer(answer({ assistantMessage: nativeMessage as never }));
  const g = await gateway(streamer);
  try {
    await post(g, { stream: true, messages: [{ role: "user", content: "hi" }] });
    assert.deepEqual(g.restore({ role: "assistant", content: "done" }), nativeMessage);
    assert.deepEqual(g.restore({ role: "assistant", content: "something else" }), { role: "assistant", content: "something else" });
    assert.deepEqual(g.restore({ role: "user", content: "done" }), { role: "user", content: "done" });
  } finally {
    await g.close();
  }
});


test("truncated responses withhold ALL tools in streaming and unary modes, preserving usage and diagnostics", async () => {
  for (const stream of [false, true]) {
    let calls = 0;
    const raw = '{"text":"unfinished';
    const turn = answer({ truncated: true, assistantMessage: { role: "assistant", content: "", tool_calls: [
      { id: "bad", type: "function", function: { name: "write", arguments: raw } },
    ] }, toolCalls: [
      { id: "valid", name: "write", args: { text: "syntactically valid but withheld" } },
      { id: "bad", name: "write", args: {}, argsParseError: "unfinished string" },
    ] });
    const g = await gateway(async (_e, _p, _h, _t, _policy, _signal, callbacks) => {
      calls++;
      callbacks?.onToolCallDelta?.({ index: 0, id: "valid", name: "write", arguments: '{"text":"partial"}' });
      callbacks?.onToolCallDelta?.({ index: 1, id: "bad", name: "write", arguments: raw });
      return turn;
    });
    try {
      const response = await post(g, { stream, messages: [] });
      assert.equal(response.status, 200);
      const wire = await response.text();
      const payloads = stream ? wire.split("\n\n").filter(s => s.startsWith("data: {")).map(s => JSON.parse(s.slice(6))) : [JSON.parse(wire)];
      for (const p of payloads) {
        assert.equal(p.error, undefined);
        assert.equal((p.choices[0].delta ?? p.choices[0].message).tool_calls, undefined);
      }
      assert.equal(payloads.at(-1).choices[0].finish_reason, "length");
      assert.match(wire, /output_limit:tool_calls_withheld/);
      assert.doesNotMatch(wire, /unfinished|string|syntactically valid/);
      assert.equal(calls, 1, "gateway must not retry the model itself");
      assert.equal(g.lastTurn()?.truncated, true);
      assert.ok(payloads.at(-1).usage);
    } finally { await g.close(); }
  }
});


test("recoverTruncatedTurns retries a truncated tool-argument turn inside the gateway", async () => {
  let calls = 0;
  const g = await gatewayWithLifecycle(async (_endpoint, _system, history, _tools, _policy, _signal, callbacks) => {
    calls += 1;
    const recovering = history.some((message) => typeof message.content === "string"
      && message.content.includes("Output limit recovery"));
    if (!recovering) {
      callbacks?.onToolCallDelta?.({ index: 0, id: "call_cut", name: "computer_shell", arguments: '{"command":"xxx' });
      return answer({
        truncated: true,
        toolCalls: [{ id: "call_cut", name: "computer_shell", args: {}, argsParseError: "Unexpected end of JSON" }],
        assistantMessage: { role: "assistant", content: "", tool_calls: [
          { id: "call_cut", type: "function", function: { name: "computer_shell", arguments: '{"command":"xxx' } },
        ] },
      });
    }
    callbacks?.onToolCallDelta?.({ index: 0, id: "call_ok", name: "computer_shell", arguments: '{"command":"echo ok"}' });
    return answer({
      truncated: false,
      toolCalls: [{ id: "call_ok", name: "computer_shell", args: { command: "echo ok" } }],
      assistantMessage: { role: "assistant", content: "", tool_calls: [
        { id: "call_ok", type: "function", function: { name: "computer_shell", arguments: '{"command":"echo ok"}' } },
      ] },
    });
  }, { progress() {}, recoverTruncatedTurns: true, recoversWithheldCalls: false });
  try {
    const response = await post(g, {
      stream: true,
      messages: [{ role: "user", content: "run" }],
      tools: [{ type: "function", function: { name: "computer_shell", parameters: { type: "object" } } }],
    });
    assert.equal(response.status, 200);
    const wire = await response.text();
    assert.equal(calls, 2);
    assert.match(wire, /echo ok/);
    assert.doesNotMatch(wire, /output_limit:tool_calls_withheld/);
    assert.equal(g.lastTurn()?.truncated, false);
    assert.equal(g.lastTurn()?.toolCalls, 1);
  } finally {
    await g.close();
  }
});

test("recoverTruncatedTurns retries non-truncated malformed tool arguments inside the gateway", async () => {
  for (const stream of [false, true]) {
    let calls = 0;
    const g = await gatewayWithLifecycle(async (_endpoint, _system, history, _tools, _policy, _signal, callbacks) => {
      calls += 1;
      const recovering = history.some((message) => typeof message.content === "string"
        && message.content.includes("Tool argument recovery"));
      if (!recovering) {
        callbacks?.onToolCallDelta?.({ index: 0, id: "call_bad", name: "edit_file", arguments: '{"path":"report.md","additional_edits":[{"new_text":"bad, "old_text": }' });
        return answer({
          truncated: false,
          toolCalls: [{ id: "call_bad", name: "edit_file", args: {}, argsParseError: "Expected ',' or '}' in JSON" }],
          assistantMessage: { role: "assistant", content: "", tool_calls: [
            { id: "call_bad", type: "function", function: { name: "edit_file", arguments: '{"path":"report.md","additional_edits":[{"new_text":"bad, "old_text": }' } },
          ] },
        });
      }
      callbacks?.onToolCallDelta?.({ index: 0, id: "call_ok", name: "edit_file", arguments: '{"path":"report.md","old_text":"a","new_text":"b"}' });
      return answer({
        truncated: false,
        toolCalls: [{ id: "call_ok", name: "edit_file", args: { path: "report.md", old_text: "a", new_text: "b" } }],
        assistantMessage: { role: "assistant", content: "", tool_calls: [
          { id: "call_ok", type: "function", function: { name: "edit_file", arguments: '{"path":"report.md","old_text":"a","new_text":"b"}' } },
        ] },
      });
    }, { progress() {}, recoverTruncatedTurns: true, recoversWithheldCalls: false });
    try {
      const response = await post(g, {
        stream,
        messages: [{ role: "user", content: "edit" }],
        tools: [{ type: "function", function: { name: "edit_file", parameters: { type: "object" } } }],
      });
      assert.equal(response.status, 200);
      const wire = await response.text();
      assert.equal(calls, 2);
      assert.match(wire, /call_ok/);
      assert.doesNotMatch(wire, /Model returned invalid tool arguments/);
      assert.equal(g.lastFailure(), undefined);
      assert.equal(g.lastTurn()?.recoveryAttempts, 1);
      assert.equal(g.lastTurn()?.toolCalls, 1);
    } finally {
      await g.close();
    }
  }
});

test("recoverTruncatedTurns stops after MAX_RECOVERY_ATTEMPTS when malformed tool arguments persist", async () => {
  let calls = 0;
  const g = await gatewayWithLifecycle(async () => {
    calls += 1;
    return answer({
      truncated: false,
      toolCalls: [{ id: "call_bad", name: "edit_file", args: {}, argsParseError: "bad json" }],
      assistantMessage: { role: "assistant", content: "", tool_calls: [
        { id: "call_bad", type: "function", function: { name: "edit_file", arguments: "{" } },
      ] },
    });
  }, { progress() {}, recoverTruncatedTurns: true, recoversWithheldCalls: false });
  try {
    const response = await post(g, {
      stream: true,
      messages: [{ role: "user", content: "edit" }],
    });
    const wire = await response.text();
    assert.equal(calls, 3);
    assert.match(wire, /Model returned invalid tool arguments/);
    assert.deepEqual(g.lastFailure()?.tools, ["edit_file"]);
    assert.equal(g.lastFailure()?.recoveryAttempts, 2);
  } finally {
    await g.close();
  }
});

test("a finished response with unparseable arguments withholds ALL its calls for recovery, in streaming and unary modes", async () => {
  for (const stream of [false, true]) {
    let calls = 0;
    const raw = '{"command":"printf private-payload';
    const turn = answer({ assistantMessage: { role: "assistant", content: "Writing the report.", tool_calls: [
      { id: "valid", type: "function", function: { name: "read_file", arguments: '{"path":"notes.md"}' } },
      { id: "bad", type: "function", function: { name: "run_shell", arguments: raw } },
    ] }, toolCalls: [
      { id: "valid", name: "read_file", args: { path: "notes.md" } },
      { id: "bad", name: "run_shell", args: {}, argsParseError: "Unterminated string in JSON at position 33" },
    ] });
    const g = await gateway(async (_e, _p, _h, _t, _policy, _signal, callbacks) => {
      calls++;
      callbacks?.onTextDelta?.("Writing the report.");
      callbacks?.onToolCallDelta?.({ index: 0, id: "valid", name: "read_file", arguments: '{"path":"notes.md"}' });
      callbacks?.onToolCallDelta?.({ index: 1, id: "bad", name: "run_shell", arguments: raw });
      return turn;
    });
    try {
      const response = await post(g, { stream, messages: [{ role: "user", content: "go" }] });
      assert.equal(response.status, 200);
      const wire = await response.text();
      const payloads = stream ? wire.split("\n\n").filter(s => s.startsWith("data: {")).map(s => JSON.parse(s.slice(6))) : [JSON.parse(wire)];
      for (const p of payloads) {
        assert.equal(p.error, undefined);
        assert.equal((p.choices[0].delta ?? p.choices[0].message).tool_calls, undefined, "no call of the response may be executed");
      }
      assert.equal(payloads.at(-1).choices[0].finish_reason, "length", "Swarm's recovery boundary engages on a withheld response");
      const content = payloads.map(p => (p.choices[0].delta ?? p.choices[0].message).content ?? "").join("");
      assert.match(content, /^Writing the report\.\n\n\[invalid_tool_arguments:tool_calls_withheld\] No tools from this response were executed\./);
      assert.match(content, /run_shell \(Unterminated string in JSON at position 33\)/);
      assert.doesNotMatch(wire, /private-payload|notes\.md/, "the arguments themselves are not echoed");
      assert.equal(calls, 1, "the gateway does not retry the model itself");
      assert.deepEqual(g.lastFailure()?.tools, ["run_shell"]);
      assert.match(g.lastFailure()?.requestId ?? "", /^chatcmpl-/);
      assert.equal(g.lastTurn()?.truncated, false);
      assert.ok(payloads.at(-1).usage);
    } finally { await g.close(); }
  }
});

test("clean EOF inside tool arguments withholds every call, preserves missing usage and allows a fresh correction", async () => {
  for (const stream of [false, true]) {
    let calls = 0;
    const corrected = { id: "corrected", type: "function" as const,
      function: { name: "run_shell", arguments: '{"command":"printf corrected"}' } };
    const g = await gateway(async () => ++calls === 1 ? answer({
      completionObserved: false, usage: undefined,
      streamDiagnostics: { protocol: "openai-chat-completions", unparseableSsePayloads: 0, toolCallDeltasWithoutIndex: 0 },
      assistantMessage: { role: "assistant", content: "", tool_calls: [
        { id: "valid", type: "function", function: { name: "read_file", arguments: '{"path":"notes.md"}' } },
        { id: "bad", type: "function", function: { name: "run_shell", arguments: '{"command":"unfinished' } },
      ] },
      toolCalls: [{ id: "valid", name: "read_file", args: { path: "notes.md" } },
        { id: "bad", name: "run_shell", args: {}, argsParseError: "Unterminated string in JSON" }],
    }) : answer({ completionObserved: true,
      assistantMessage: { role: "assistant", content: "", tool_calls: [corrected] },
      toolCalls: [{ id: "corrected", name: "run_shell", args: { command: "printf corrected" } }],
    }));
    const payloadsOf = (wire: string) => stream
      ? wire.split("\n\n").filter(s => s.startsWith("data: {")).map(s => JSON.parse(s.slice(6))) : [JSON.parse(wire)];
    try {
      const first = await post(g, { stream, messages: [{ role: "user", content: "go" }] });
      assert.equal(first.status, 200);
      const wire = await first.text();
      const payloads = payloadsOf(wire);
      assert.match(wire, /invalid_tool_arguments:tool_calls_withheld/);
      assert.equal(payloads.at(-1).choices[0].finish_reason, "length");
      for (const payload of payloads) {
        assert.equal(payload.error, undefined);
        assert.equal((payload.choices[0].delta ?? payload.choices[0].message).tool_calls, undefined);
        assert.equal(payload.usage, undefined, "missing provider usage must not become fabricated zero usage");
      }
      assert.deepEqual(g.lastFailure()?.tools, ["run_shell"]);
      assert.equal(calls, 1, "only the existing Swarm boundary may request a correction");
      const next = await post(g, { stream, messages: [{ role: "user",
        content: "[Tool argument recovery 1/2; invalid_tool_arguments] Re-issue the call." }] });
      const correctedPayloads = payloadsOf(await next.text());
      assert.equal(next.status, 200);
      assert.equal(correctedPayloads.at(-1).choices[0].finish_reason, "tool_calls");
      const forwarded = correctedPayloads.flatMap(p => (p.choices[0].delta ?? p.choices[0].message).tool_calls ?? []);
      assert.equal(forwarded.length, 1);
      assert.equal(forwarded[0].function.arguments, corrected.function.arguments);
      assert.equal(g.lastFailure(), undefined);
    } finally { await g.close(); }
  }
});

test("missing completion still rejects valid calls, corrupt SSE and requesters without a recovery boundary", async () => {
  for (const kind of ["valid-call", "corrupt-sse", "no-boundary", "housekeeping"] as const) {
    const g = await gatewayWithLifecycle(async () => answer({ completionObserved: false,
      toolCalls: [{ id: "call", name: "run_shell", args: { command: "printf must-not-run" },
        ...(kind === "valid-call" ? {} : { argsParseError: "Unterminated string in JSON" }) }],
      ...(kind === "corrupt-sse" ? { streamDiagnostics: { protocol: "openai-chat-completions" as const, unparseableSsePayloads: 1 } } : {}),
    }), { progress() {}, recoversWithheldCalls: kind !== "no-boundary" });
    try {
      for (const stream of [false, true]) {
        const response = await fetch(`${g.url}/chat/completions`, { method: "POST", headers: {
          authorization: `Bearer ${g.token}`, "content-type": "application/json",
          ...(kind === "housekeeping" ? { "x-sciencediscovery-model-purpose": "housekeeping" } : {}),
        }, body: JSON.stringify({ stream, messages: [{ role: "user", content: "go" }] }) });
        const wire = await response.text();
        assert.match(wire, /Model stream ended without a completion event/, kind);
        assert.doesNotMatch(wire, /tool_calls_withheld|must-not-run/, kind);
      }
    } finally { await g.close(); }
  }
});

test("the withheld notice quotes no argument text, even where V8's parser message would", async () => {
  let message = "";
  try { JSON.parse('{"command": cat secret-value}'); } catch (error) { message = (error as Error).message; }
  assert.match(message, /cat secret/, "precondition: this parser message carries an input excerpt");
  const g = await gateway(async () => answer({ toolCalls: [{ id: "bad", name: "run_shell", args: {}, argsParseError: message }],
    assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: "bad", type: "function", function: { name: "run_shell", arguments: "{" } }] } }));
  try {
    const wire = await (await post(g, { messages: [{ role: "user", content: "go" }] })).text();
    assert.match(wire, /run_shell \(Unexpected token 'c' in JSON\)/);
    assert.doesNotMatch(wire, /secret/);
  } finally { await g.close(); }
});

test("display text keeps everything before a withheld notice and nothing after it", () => {
  assert.equal(withoutWithheldNotice("plain text\n\n"), "plain text\n\n");
  assert.equal(withoutWithheldNotice("Writing.\n\n[invalid_tool_arguments:tool_calls_withheld] No tools ... run_shell (x)."), "Writing.");
  assert.equal(withoutWithheldNotice("[output_limit:tool_calls_withheld] No tools from this response were executed."), "");
});

test("withheld invalid arguments count recovery attempts and clear once a later task turn succeeds", async () => {
  let count = 0;
  const g = await gateway(async () => ++count === 1
    ? answer({ toolCalls: [{ id: "bad", name: "run_shell", args: {}, argsParseError: "bad" }],
      assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: "bad", type: "function", function: { name: "run_shell", arguments: "{" } }] } })
    : answer());
  try {
    const retry = { messages: [{ role: "user", content: "[Tool argument recovery 2/2; invalid_tool_arguments] Re-issue the call." }] };
    assert.equal((await post(g, retry)).status, 200);
    assert.equal(g.lastFailure()?.recoveryAttempts, 2);
    assert.equal(g.lastTurn()?.recoveryAttempts, 2);
    assert.equal((await post(g, { messages: [{ role: "user", content: "go" }] })).status, 200);
    assert.equal(g.lastFailure(), undefined, "a recovered run must not end on a stale failure");
  } finally { await g.close(); }
});

test("without a recovery boundary on every requester, unparseable arguments fail the request and name the call", async () => {
  const controller = new AbortController();
  const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, async () => answer({
    toolCalls: [{ id: "bad", name: "run_shell", args: {}, argsParseError: "bad" }],
    assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: "bad", type: "function", function: { name: "run_shell", arguments: "{" } }] } }),
  undefined, { progress() {}, recoversWithheldCalls: false });
  try {
    for (const stream of [false, true]) {
      const wire = await (await post(g, { stream, messages: [{ role: "user", content: "go" }] })).text();
      assert.match(wire, /Model returned invalid tool arguments/);
      assert.doesNotMatch(wire, /tool_calls_withheld/);
      assert.deepEqual(g.lastFailure()?.tools, ["run_shell"]);
    }
  } finally { await g.close(); }
});

/** A model turn that calls the given tool with the given arguments. */
const toolCallTurn = (name: string, args: Record<string, unknown>): ModelTurn => answer({
  toolCalls: [{ id: "call-1", name, args }],
  assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function",
    function: { name, arguments: JSON.stringify(args) } }] },
});

test("a call that leaves out an argument its tool cannot run without is withheld and re-issued", async () => {
  for (const stream of [false, true]) {
    const g = await gatewayWithLifecycle(async () => toolCallTurn("task", { description: "Check the uploaded CSV" }),
      { progress() {}, requiredArguments: { task: ["description", "prompt"] } });
    try {
      const response = await post(g, { stream, messages: [{ role: "user", content: "go" }] });
      assert.equal(response.status, 200);
      const wire = await response.text();
      const payloads = stream ? wire.split("\n\n").filter(s => s.startsWith("data: {")).map(s => JSON.parse(s.slice(6))) : [JSON.parse(wire)];
      for (const p of payloads) {
        assert.equal(p.error, undefined);
        assert.equal((p.choices[0].delta ?? p.choices[0].message).tool_calls, undefined, "a call that cannot run is never executed");
      }
      assert.equal(payloads.at(-1).choices[0].finish_reason, "length", "Swarm's recovery boundary engages on a withheld response");
      const content = payloads.map(p => (p.choices[0].delta ?? p.choices[0].message).content ?? "").join("");
      assert.match(content, /\[invalid_tool_arguments:tool_calls_withheld\] No tools from this response were executed\./);
      assert.match(content, /task \(missing required argument: prompt\)/, "the model is told what to put right");
      assert.doesNotMatch(wire, /Check the uploaded CSV/, "the arguments themselves are not echoed");
      assert.deepEqual(g.lastFailure()?.tools, ["task"]);
    } finally { await g.close(); }
  }
});

test("an empty required argument is withheld like a missing one", async () => {
  const g = await gatewayWithLifecycle(async () => toolCallTurn("task", { description: "Check the uploaded CSV", prompt: "" }),
    { progress() {}, requiredArguments: { task: ["description", "prompt"] } });
  try {
    const wire = await (await post(g, { messages: [{ role: "user", content: "go" }] })).text();
    assert.match(wire, /task \(missing required argument: prompt\)/);
    assert.doesNotMatch(wire, /"tool_calls"/);
  } finally { await g.close(); }
});

test("a complete call, and a tool that declares no requirement, are both left alone", async () => {
  for (const [name, args] of [
    ["task", { description: "Check the uploaded CSV", prompt: "Read the CSV and report its quality." }],
    ["run_shell", {}],
  ] as const) {
    const g = await gatewayWithLifecycle(async () => toolCallTurn(name, args),
      { progress() {}, requiredArguments: { task: ["description", "prompt"] } });
    try {
      const wire = await (await post(g, { messages: [{ role: "user", content: "go" }] })).text();
      assert.doesNotMatch(wire, /tool_calls_withheld/, `${name} must not be withheld`);
      assert.equal(JSON.parse(wire).choices[0].message.tool_calls.length, 1, `${name} must still be executed`);
      assert.equal(g.lastFailure(), undefined);
    } finally { await g.close(); }
  }
});

test("without a recovery boundary an incomplete call goes to the tool, which rejects it by itself", async () => {
  const g = await gatewayWithLifecycle(async () => toolCallTurn("task", { description: "Check the uploaded CSV" }),
    { progress() {}, recoversWithheldCalls: false, requiredArguments: { task: ["description", "prompt"] } });
  try {
    const wire = await (await post(g, { messages: [{ role: "user", content: "go" }] })).text();
    assert.doesNotMatch(wire, /tool_calls_withheld/);
    assert.equal(JSON.parse(wire).choices[0].message.tool_calls.length, 1, "the tool answers the call itself");
    assert.equal(g.lastFailure(), undefined, "the run does not end on a withheld call");
  } finally { await g.close(); }
});

test("the last recovery attempt lets an incomplete call through instead of ending the run", async () => {
  const g = await gatewayWithLifecycle(async () => toolCallTurn("task", { description: "Check the uploaded CSV" }),
    { progress() {}, requiredArguments: { task: ["description", "prompt"] } });
  try {
    const wire = await (await post(g, { messages: [{ role: "user",
      content: "[Tool argument recovery 2/2; invalid_tool_arguments] Re-issue it." }] })).text();
    assert.doesNotMatch(wire, /tool_calls_withheld/);
    assert.equal(JSON.parse(wire).choices[0].message.tool_calls.length, 1, "the tool answers the call itself");
    assert.equal(g.lastFailure(), undefined, "the run does not end on a withheld call");
  } finally { await g.close(); }
});

test("housekeeping has no recovery boundary, so unparseable arguments there still fail the request", async () => {
  const g = await gateway(async () => answer({ toolCalls: [{ id: "bad", name: "run_shell", args: {}, argsParseError: "bad" }],
    assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: "bad", type: "function", function: { name: "run_shell", arguments: "{" } }] } }));
  try {
    const response = await fetch(`${g.url}/chat/completions`, { method: "POST", headers: {
      authorization: `Bearer ${g.token}`, "x-sciencediscovery-model-purpose": "housekeeping",
    }, body: JSON.stringify({ messages: [] }) });
    assert.equal(response.status, 502);
    assert.match(await response.text(), /Model returned invalid tool arguments/);
    assert.equal(g.lastFailure(), undefined, "housekeeping never stands in for the run's own failure");
  } finally { await g.close(); }
});

test("recovery diagnostics count feedback but do not mask a later provider error", async () => {
  let count = 0;
  const g = await gateway(async () => {
    if (++count === 2) throw new ModelRequestError("Insufficient Balance", 402);
    return answer({ truncated: true, toolCalls: [], assistantMessage: { role: "assistant", content: "" } });
  });
  try {
    const request = { messages: [{ role: "user", content: "[Output limit recovery 2/2; reasoning_only] Try one small action." }] };
    assert.equal((await post(g, request)).status, 200);
    assert.equal(g.lastTurn()?.recoveryAttempts, 2);
    assert.equal((await post(g, request)).status, 402);
    assert.equal(g.lastTurn(), undefined, "previous truncation must not mask a new provider failure");
  } finally { await g.close(); }
});

test("a task call is named before it is made, and its id reaches the adapter in the response headers", { timeout: 5000 }, async () => {
  // A turn that answers with only a tool call: no text and no reasoning, so the adapter announces
  // the response after this side has already written the completion record (#1133).
  const tool = { id: "call-1", name: "run_shell", args: { command: "true" } };
  const order: string[] = [];
  let minted: string | undefined;
  const streamer = (async () => {
    order.push("call");
    return answer({
      toolCalls: [tool],
      assistantMessage: { role: "assistant", content: "", tool_calls: [
        { id: tool.id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } },
      ] },
    });
  }) as typeof streamModelTurn;
  let completedWith: string | undefined;
  const g = await startModelGateway(ENDPOINT, POLICY, new AbortController().signal, streamer, {
    async request(input) { order.push("named"); minted = input.call?.responseId; },
    async completed(_turn, _history, call) { completedWith = call?.responseId; },
  });
  try {
    const response = await post(g, { stream: true, messages: [] });
    assert.equal(response.status, 200);
    assert.match(String(minted), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "the call carries an id");
    assert.equal(response.headers.get(MODEL_RESPONSE_ID_HEADER), minted, "the adapter learns the id the record uses");
    assert.equal(completedWith, minted, "the completion is recorded under this call's own id");
    assert.deepEqual(order, ["named", "call"], "the id is settled before the request leaves, not after the answer");
    await response.text();
  } finally { await g.close(); }
});

test("housekeeping calls are not recorded, so they are not named", { timeout: 5000 }, async () => {
  let named = 0;
  const { streamer } = fakeStreamer(answer());
  const g = await startModelGateway(ENDPOINT, POLICY, new AbortController().signal, streamer, {
    async request() { named++; },
    async completed() {},
  });
  try {
    const reply = await fetch(`${g.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${g.token}`, "x-sciencediscovery-model-purpose": "housekeeping" },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get(MODEL_RESPONSE_ID_HEADER), null);
    assert.equal(named, 0);
  } finally { await g.close(); }
});

for (const stream of [false, true]) {
  test(`cancellation stops a blocked input recorder before upstream dispatch (stream=${stream})`, { timeout: 3000 }, async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const controller = new AbortController();
    const { calls, streamer } = fakeStreamer(answer());
    const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, {
      async request() { enter(); await blocked; }, async completed() {},
    });
    try {
      const pending = post(g, { stream, messages: [] });
      await entered;
      assert.equal(g.diagnostics()[0]?.phase, "recording_input");
      controller.abort(new Error("test cancellation"));
      const response = await pending;
      assert.equal(response.status, 502);
      assert.match(await response.text(), /aborted/);
      assert.equal(calls.length, 0);
      release();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls.length, 0, "late recording completion must not dispatch an aborted model call");
    } finally { release(); await g.close(); }
  });
}

test("cancellation stops waiting for completion recording and tolerates its late rejection", { timeout: 3000 }, async (t) => {
  t.mock.method(console, "warn", () => {});
  let enter!: () => void;
  let reject!: (error: Error) => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const blocked = new Promise<void>((_resolve, fail) => { reject = fail; });
  const controller = new AbortController();
  const { calls, streamer } = fakeStreamer(answer());
  const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, {
    async request() {}, async completed() { enter(); await blocked; },
  });
  try {
    const pending = post(g, { messages: [] });
    await entered;
    assert.equal(g.diagnostics()[0]?.phase, "recording_completion");
    controller.abort();
    assert.equal((await pending).status, 502);
    assert.equal(calls.length, 1);
    reject(new Error("late storage failure"));
    await new Promise(resolve => setImmediate(resolve));
  } finally { reject(new Error("cleanup")); await g.close(); }
});

for (const truncated of [false, true]) {
  test(`buffered tool arguments emit decoded progress without exposing a partial call (truncated=${truncated})`, { timeout: 5000 }, async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const tool = { id: "call-buffered", name: "run_shell", args: { command: "private-command" } };
    const streamer = (async (_e, _s, _h, _t, _p, _signal, callbacks) => {
      callbacks?.onProgress?.();
      callbacks?.onToolCallDelta?.({ index: 0, id: tool.id, name: tool.name, arguments: '{"command":"private-' });
      await blocked;
      return answer({ truncated, toolCalls: [tool], assistantMessage: { role: "assistant", content: "", tool_calls: [
        { id: tool.id, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } },
      ] } });
    }) as typeof streamModelTurn;
    const g = await gateway(streamer);
    try {
      const response = await post(g, { stream: true, messages: [] });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let prefix = "";
      while (!prefix.includes('"delta":{}')) {
        const next = await reader.read();
        assert.equal(next.done, false, "a progress data event must arrive before the model finishes");
        prefix += decoder.decode(next.value, { stream: true });
      }
      const progress = prefix.split("\n\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
      assert.ok(progress.some(event => Object.keys(event.choices[0].delta).length === 0 && event.choices[0].finish_reason === null));
      assert.doesNotMatch(prefix, /private-|run_shell|tool_calls|\[DONE\]/);
      assert.equal(g.diagnostics()[0]?.downstreamChunks, 1);
      release();
      let suffix = "";
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        suffix += decoder.decode(next.value, { stream: true });
      }
      assert.match(suffix, /\[DONE\]/);
      const finalEvents = suffix.split("\n\n").filter(line => line.startsWith("data: ") && !line.includes("[DONE]"))
        .map(line => JSON.parse(line.slice(6)));
      const calls = finalEvents.flatMap(event => event.choices[0].delta.tool_calls ?? []);
      assert.equal(calls.length, truncated ? 0 : 1);
      if (!truncated) assert.deepEqual(JSON.parse(calls[0].function.arguments), tool.args);
      else assert.match(suffix, /output_limit:tool_calls_withheld/);
      assert.equal(finalEvents.at(-1).choices[0].finish_reason, truncated ? "length" : "tool_calls");
    } finally { release(); await g.close(); }
  });
}

test("gateway preserves explicit generation controls and refuses unsupported controls before dispatch", async () => {
  const seen: unknown[] = [];
  const gateway = await startModelGateway({ baseUrl: "http://127.0.0.1:1", model: "synthetic" }, { maxTokens: 100, maxRetries: 0, requestTimeoutMs: 1000 }, new AbortController().signal,
    async (endpoint, _s, _h, _t, policy) => { seen.push({ endpoint, policy }); return { assistantMessage: { role: "assistant", content: "OK" }, toolCalls: [] }; });
  try {
    const post = (extra: unknown) => fetch(`${gateway.url}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gateway.token}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "synthetic" }], ...extra as object }) });
    assert.equal((await post({ max_tokens: 33, temperature: .25, top_p: .8, thinking: { type: "disabled" } })).status, 200);
    assert.equal((seen[0] as any).policy.maxTokens, 33); assert.equal((seen[0] as any).policy.temperature, .25); assert.equal((seen[0] as any).policy.topP, .8); assert.equal((seen[0] as any).endpoint.thinkingMode, "disabled");
    for (const extra of [{ max_tokens: 101 }, { max_tokens: -1 }, { max_tokens: 10, max_completion_tokens: 20 }, { top_p: -1 }, { top_p: 1.1 }, { top_p: null }, { tool_choice: "required" }, { parallel_tool_calls: false }, { n: 2 }, { stream_options: { include_usage: false } }, { thinking: { type: "unknown" } }, { tools: [{}] }, { messages: {} }]) assert.equal((await post(extra)).status, 400);
    assert.equal(seen.length, 1);
  } finally { await gateway.close(); }
});

for (const incomplete of [false, true]) test(`gateway rejects ${incomplete ? "unterminated" : "malformed"} streams before reporting success`, async () => {
  const { streamer } = fakeStreamer(answer(incomplete ? { completionObserved: false } : { streamDiagnostics: { protocol: "openai-responses", unparseableSsePayloads: 1 } }));
  const g = await gateway(streamer);
  try {
    const response = await post(g, { messages: [], stream: false });
    assert.equal(response.status, 502); assert.match(await response.text(), /Model stream/);
  } finally { await g.close(); }
});

const EMPTY_WIRE: ModelWireDiagnostics = {
  requestId: "model-abc", endpoint: "https://relay.example", protocol: "openai-chat-completions", model: "deepseek-v4.1-flash",
  attempts: 2, retries: 1, httpStatus: 200, upstreamRequestId: "upstream-9",
  startedAt: "2026-10-28T00:00:00.000Z", completedAt: "2026-10-28T00:00:00.250Z", elapsedMs: 250,
  transportChunks: 2, bytes: 120, sseRecords: 3, sseParseErrors: 0, hasText: false, hasToolCalls: false,
  finishReason: "stop", hasReasoning: false, truncated: false, retryErrors: ["provider_http"],
};

test("gateway rejects a completed empty terminal turn and preserves its framing summary", async () => {
  const emptyTurn = answer({ assistantMessage: { role: "assistant", content: "  \n" }, toolCalls: [], completionObserved: true,
    wireDiagnostics: EMPTY_WIRE });
  const { streamer } = fakeStreamer(emptyTurn, [], EMPTY_WIRE);
  const g = await gateway(streamer);
  try {
    const response = await post(g, { messages: [], stream: false });
    // The replay of an empty turn is exhausted, so the answer is non-retryable (#3170).
    assert.equal(response.status, 400);
    const message = await response.text();
    assert.match(message, /empty terminal turn/i);
    assert.match(message, /requestId=model-abc/);
    assert.match(message, /endpoint=https:\/\/relay\.example/);
    assert.match(message, /upstreamRequestId=upstream-9/);
    assert.match(message, /sseRecords=3/);
    assert.match(message, /finishReason=stop/);
    assert.match(message, /retries=1/);
  } finally { await g.close(); }
});

test("an empty terminal turn's summary line carries its empty_completion classification", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  const emptyTurn = answer({ assistantMessage: { role: "assistant", content: "" }, toolCalls: [], completionObserved: true,
    wireDiagnostics: EMPTY_WIRE });
  // The transport reports its wire record on the success path, before the gateway
  // decides the turn cannot advance the run. The line a reader sees must still say
  // why the request failed instead of looking like a quiet success.
  const { streamer } = fakeStreamer(emptyTurn, [], EMPTY_WIRE);
  const g = await gateway(streamer);
  try {
    const response = await post(g, { messages: [], stream: false });
    // The replay of an empty turn is exhausted, so the answer is non-retryable (#3170).
    assert.equal(response.status, 400);
    const summaries = lines.filter(line => line.startsWith("[model-sse-summary] "))
      .map(line => JSON.parse(line.slice("[model-sse-summary] ".length)));
    assert.equal(summaries.length, 1, "one summary line per request");
    assert.deepEqual(summaries[0].error, { classification: "empty_completion" });
    assert.equal(summaries[0].purpose, "task");
    assert.equal(summaries[0].hasText, false);
    assert.equal(summaries[0].hasToolCalls, false);
    assert.equal(summaries[0].finishReason, "stop");
    assert.equal(summaries[0].upstreamRequestId, "upstream-9");
  } finally { await g.close(); }
});

test("gateway classifies a custom streamer's reasoning-only empty turn as reasoning_only", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  // An alternate streamer reaches the gateway without the transport's own
  // classification. The record still says which empty shape failed: thought was
  // streamed and no answer followed, which is not a relay that sent nothing.
  const reasoningOnlyWire = { ...EMPTY_WIRE, hasReasoning: true };
  const emptyTurn = answer({ assistantMessage: { role: "assistant", content: "" }, toolCalls: [], completionObserved: true,
    wireDiagnostics: reasoningOnlyWire });
  const { streamer } = fakeStreamer(emptyTurn, [["thinking", "weighing the options"]], reasoningOnlyWire);
  const g = await gateway(streamer);
  try {
    // An exhausted empty-turn replay is non-retryable (#3170).
    assert.equal((await post(g, { messages: [], stream: false })).status, 400);
    const summaries = lines.filter(line => line.startsWith("[model-sse-summary] "))
      .map(line => JSON.parse(line.slice("[model-sse-summary] ".length)));
    assert.equal(summaries.length, 1, "one summary line per request");
    assert.deepEqual(summaries[0].error, { classification: "reasoning_only" });
    assert.equal(summaries[0].hasReasoning, true);
  } finally { await g.close(); }
});

test("gateway reports an empty terminal turn after reasoning-only output as a mid-stream error", async () => {
  const emptyTurn = answer({ assistantMessage: { role: "assistant", content: "" }, toolCalls: [], completionObserved: true });
  const { streamer } = fakeStreamer(emptyTurn, [["thinking", "weighing the options"]], EMPTY_WIRE);
  const g = await gateway(streamer);
  try {
    const response = await post(g, { stream: true, messages: [] });
    assert.equal(response.status, 200, "reasoning already reached the client; the failure arrives as a stream error");
    const text = await response.text();
    assert.match(text, /empty terminal turn/i);
    assert.match(text, /model_gateway_error/);
    assert.doesNotMatch(text, /\[DONE\]/, "no successful terminal event after the failure");
  } finally { await g.close(); }
});

test("gateway retries a reasoning-only empty terminal turn within the same request", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  const { createServer } = await import('node:http');
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    requests += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (requests === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "weighed the evidence, wrote nothing" } }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "recovered answer" } }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const g = await startModelGateway({ baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, model: 'synthetic', proxy: { mode: 'direct' } }, POLICY, AbortSignal.timeout(5000));
  try {
    const response = await fetch(g.url + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${g.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'synthetic' }], stream: true }) });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.equal(requests, 2, "the empty terminal turn is replayed once instead of ending the agent turn");
    assert.equal((body.match(/weighed the evidence/g) ?? []).length, 1, "the retry does not replay hidden reasoning");
    assert.match(body, /recovered answer/);
    assert.match(body, /\[DONE\]/);
    assert.doesNotMatch(body, /empty terminal turn/i, "the recovered request does not surface the hiccup");
    const summaries = lines.filter(line => line.startsWith("[model-sse-summary] "))
      .map(line => JSON.parse(line.slice("[model-sse-summary] ".length)));
    assert.equal(summaries.length, 1, "one summary line for the request that succeeded");
    assert.deepEqual(summaries[0].retryErrors, ["reasoning_only"]);
    assert.equal(summaries[0].retries, 1);
    assert.equal(summaries[0].error, undefined);
  } finally { await g.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
});

test("gateway stops retrying an empty terminal turn at the bound and reports a readable failure", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  const { createServer } = await import('node:http');
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    requests += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const g = await startModelGateway({ baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, model: 'synthetic', proxy: { mode: 'direct' } }, POLICY, AbortSignal.timeout(5000));
  try {
    const response = await fetch(g.url + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${g.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'synthetic' }] }) });
    // The replay stopped at its bound, so the answer is non-retryable (#3170).
    assert.equal(response.status, 400);
    const body = await response.text();
    assert.equal(requests, 3, "two retries plus the initial request");
    assert.match(body, /returned no answer for this step after 2 retries/i);
    assert.match(body, /empty terminal turn/i);
    assert.match(body, /requestId=model-/);
    const summaries = lines.filter(line => line.startsWith("[model-sse-summary] "))
      .map(line => JSON.parse(line.slice("[model-sse-summary] ".length)));
    assert.deepEqual(summaries[0].retryErrors, ["empty_completion", "empty_completion"]);
    assert.deepEqual(summaries[0].error, { classification: "empty_completion" });
  } finally { await g.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
});

test("gateway retries one reasoning-only network interruption without replaying the hidden thought", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  let calls = 0;
  const streamer = (async (_endpoint, _systemPrompt, _history, _tools, _policy, _signal, callbacks) => {
    calls += 1;
    callbacks?.onThinkingDelta?.("partial reasoning");
    if (calls === 1) throw new Error("terminated");
    callbacks?.onWireDiagnostics?.({ ...EMPTY_WIRE, hasReasoning: true, retryErrors: [], retries: 0 });
    callbacks?.onTextDelta?.("recovered answer");
    return answer();
  }) as typeof streamModelTurn;
  const g = await gateway(streamer);
  try {
    const response = await post(g, { stream: true, messages: [] });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.equal(calls, 2);
    assert.equal((body.match(/partial reasoning/g) ?? []).length, 1);
    assert.match(body, /recovered answer/);
    assert.match(body, /\[DONE\]/);
    const summary = lines.find((line) => line.startsWith("[model-sse-summary] "));
    assert.ok(summary);
    const record = JSON.parse(summary.slice("[model-sse-summary] ".length));
    assert.deepEqual(record.retryErrors, ["network"]);
    assert.equal(record.retries, 1);
  } finally { await g.close(); }
});

test("gateway retries a partial tool-call stream before the call is committed", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  let calls = 0;
  const toolCall = { id: "call-1", name: "echo", args: { word: "a" } };
  const streamer = (async (_endpoint, _systemPrompt, _history, _tools, _policy, _signal, callbacks) => {
    calls += 1;
    callbacks?.onToolCallDelta?.({ index: 0, id: toolCall.id, name: toolCall.name, arguments: '{"word":"a"' });
    if (calls === 1) throw new Error("terminated");
    callbacks?.onToolCallDelta?.({ index: 0, arguments: "}" });
    callbacks?.onWireDiagnostics?.({ ...EMPTY_WIRE, hasToolCalls: true, retryErrors: [], retries: 0 });
    return answer({ assistantMessage: { role: "assistant", content: "" }, toolCalls: [toolCall] });
  }) as typeof streamModelTurn;
  const g = await gateway(streamer);
  try {
    const response = await post(g, { stream: true, messages: [] });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.equal(calls, 2);
    assert.equal((body.match(/"tool_calls":/g) ?? []).length, 1, "the recovered tool call is committed once");
    assert.match(body, /\[DONE\]/);
    const summary = lines.find((line) => line.startsWith("[model-sse-summary] "));
    assert.ok(summary);
    const record = JSON.parse(summary.slice("[model-sse-summary] ".length));
    assert.deepEqual(record.retryErrors, ["network"]);
  } finally { await g.close(); }
});

test("gateway replays a reasoning-only turn through two transient stream breaks", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  let calls = 0;
  const streamer = (async (_endpoint, _systemPrompt, _history, _tools, _policy, _signal, callbacks) => {
    calls += 1;
    callbacks?.onThinkingDelta?.("partial reasoning");
    if (calls < 3) throw new Error("terminated");
    callbacks?.onWireDiagnostics?.({ ...EMPTY_WIRE, hasReasoning: true, retryErrors: [], retries: 0 });
    callbacks?.onTextDelta?.("recovered after two breaks");
    return answer();
  }) as typeof streamModelTurn;
  const g = await gateway(streamer);
  try {
    const response = await post(g, { stream: true, messages: [] });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.equal(calls, 3);
    assert.equal((body.match(/partial reasoning/g) ?? []).length, 1, "hidden reasoning is never replayed downstream");
    assert.match(body, /recovered after two breaks/);
    assert.match(body, /\[DONE\]/);
    const summary = lines.find((line) => line.startsWith("[model-sse-summary] "));
    assert.ok(summary);
    const record = JSON.parse(summary.slice("[model-sse-summary] ".length));
    assert.deepEqual(record.retryErrors, ["network", "network"]);
    assert.equal(record.retries, 2);
  } finally { await g.close(); }
});

test("gateway stops replaying after the bounded stream retry budget", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  let calls = 0;
  const streamer = (async (_endpoint, _systemPrompt, _history, _tools, _policy, _signal, callbacks) => {
    calls += 1;
    callbacks?.onThinkingDelta?.("partial reasoning");
    throw new Error("terminated");
  }) as typeof streamModelTurn;
  // The mid-stream replay budget is the run's retry budget, capped at the gateway's fixed ceiling.
  const g = await gateway(streamer);
  try {
    const response = await post(g, { stream: false, messages: [] });
    // Once that budget is spent the turn is answered 400 (#3170) so the Swarm-side client
    // does not start a fresh request with a fresh budget.
    assert.equal(response.status, 400);
    assert.match(await response.text(), /terminated/);
    assert.equal(calls, 5, "four retries plus the initial request");
    const summary = lines.find((line) => line.startsWith("[model-sse-summary] "));
    assert.ok(summary);
    const record = JSON.parse(summary.slice("[model-sse-summary] ".length));
    assert.deepEqual(record.retryErrors, ["network", "network", "network", "network"]);
    assert.equal(record.retries, 4);
    assert.deepEqual(record.error, { classification: "network" });
  } finally { await g.close(); }
});

test("#3170 a run with modelRequestRetries 0 gets no mid-stream replay, so an interrupted turn is not resent", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  let calls = 0;
  const streamer = (async () => {
    calls += 1;
    throw new Error("terminated");
  }) as typeof streamModelTurn;
  const g = await gateway(streamer, { ...POLICY, maxRetries: 0 });
  try {
    const response = await post(g, { stream: false, messages: [] });
    // A 4xx is what keeps the Swarm-side OpenAI client from retrying the turn
    // on its own after the run's zero budget was spent.
    assert.equal(response.status, 400);
    const body = await response.json() as { error?: { code?: string } };
    assert.equal(body.error?.code, "retry-budget-exhausted", "the status names why it is not a 502");
    assert.equal(calls, 1, "a zero retry budget must stop the gateway from replaying the turn");
    const summary = lines.find((line) => line.startsWith("[model-sse-summary] "));
    assert.ok(summary);
    const record = JSON.parse(summary.slice("[model-sse-summary] ".length)) as { retryErrors?: string[] };
    assert.equal(record.retryErrors?.length ?? 0, 0, "no replay is recorded");
  } finally { await g.close(); }
});

// No fake streamer for the budget tests below: the gateway runs the real model
// client against a real HTTP upstream whose transport performs the inner retries,
// so the count is the number of sends that actually reached the wire.
async function exhaustedUpstream(maxRetries: number, respond: (res: import("node:http").ServerResponse) => void) {
  const { createServer } = await import("node:http");
  let sends = 0;
  const server = createServer((_req, res) => { sends += 1; respond(res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const gateway = await startModelGateway(
    { baseUrl: `http://127.0.0.1:${address.port}`, model: "synthetic", proxy: { mode: "direct" } },
    { ...POLICY, maxRetries },
    AbortSignal.timeout(20_000),
  );
  return {
    gateway,
    sends: () => sends,
    close: async () => {
      await gateway.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

for (const maxRetries of [0, 1, 4, 5]) {
  test(`#3170 a run with modelRequestRetries ${maxRetries} sends the turn at most ${maxRetries + 1} times in total when the provider answers 5xx`, async () => {
    // `retry-after: 0` keeps the transport's backoff at zero so the test measures sends, not sleeps.
    const upstream = await exhaustedUpstream(maxRetries, (res) => {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify({ error: { message: "overloaded" } }));
    });
    try {
      const response = await fetch(`${upstream.gateway.url}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${upstream.gateway.token}`, "content-type": "application/json" },
        body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(upstream.sends(), maxRetries + 1, "the transport retries, the gateway replay and the budget share one allowance");
      // A 4xx keeps the Swarm-side OpenAI client from retrying on its own and
      // minting a fresh gateway request with a fresh budget.
      assert.equal(response.status, 400);
      const body = await response.json() as { error?: { code?: string } };
      assert.equal(body.error?.code, "retry-budget-exhausted");
    } finally { await upstream.close(); }
  });
}

// The empty-turn replay is also bounded by its own cap (MAX_EMPTY_TURN_RETRIES = 2),
// so a budget above 2 stops at the cap; the point is that no budget lets the client
// restart the turn with a fresh allowance afterwards.
for (const [maxRetries, expectedSends] of [[0, 1], [2, 3], [5, 3]] as const) {
  test(`#3170 a run with modelRequestRetries ${maxRetries} gets at most ${maxRetries + 1} sends for a repeated empty terminal turn, then a non-retryable 400`, async () => {
    // A 200 whose completion carries neither text nor a tool call: the transport
    // classifies it as an empty terminal turn, which the replay would resend.
    const upstream = await exhaustedUpstream(maxRetries, (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "chatcmpl-empty", choices: [{ delta: { reasoning_content: "thinking only" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    try {
      const response = await fetch(`${upstream.gateway.url}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${upstream.gateway.token}`, "content-type": "application/json" },
        body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(upstream.sends(), expectedSends, "the empty-turn replay spends from the run's budget and never exceeds it");
      // Whether the shared budget or the replay's own bound ended the replay, the
      // answer is non-retryable so the Swarm-side client cannot restart the turn.
      assert.equal(response.status, 400);
      const body = await response.json() as { error?: { code?: string } };
      assert.equal(body.error?.code, "retry-budget-exhausted");
    } finally { await upstream.close(); }
  });
}

test("#3170 every attempt of a gateway request carries one stable x-request-id", async () => {
  const ids: (string | undefined)[] = [];
  const streamer = (async (_endpoint, _systemPrompt, _history, _tools, policy, _signal, callbacks) => {
    ids.push(policy.requestId);
    if (ids.length === 1) { callbacks?.onThinkingDelta?.("partial reasoning"); throw new Error("terminated"); }
    return answer({ assistantMessage: { role: "assistant", content: "done" }, toolCalls: [], completionObserved: true });
  }) as typeof streamModelTurn;
  const g = await gateway(streamer, { ...POLICY, maxRetries: 1 });
  try {
    const response = await post(g, { stream: false, messages: [] });
    assert.equal(response.status, 200);
    assert.equal(ids.length, 2, "one replay after the interrupted first attempt");
    assert.ok(ids[0], "the gateway mints a request id for the turn");
    assert.equal(ids[0], ids[1], "the replay reuses the first attempt's id so an upstream can deduplicate it");
  } finally { await g.close(); }
});

test("#3170 a compaction request reaches the upstream wire labelled as auxiliary, a main turn as main", async () => {
  // No fake streamer: the gateway runs the real model client against a real
  // HTTP upstream, so the assertions read what an RL training gateway would see.
  const { createServer } = await import("node:http");
  const seen: Array<{ purpose: string | undefined; metadata: unknown; hasRequestId: boolean }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { metadata?: { sd_purpose?: string } };
    seen.push({ purpose: req.headers["x-sd-request-purpose"] as string | undefined, metadata: body.metadata ?? null, hasRequestId: Boolean(req.headers["x-request-id"]) });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "chatcmpl-synthetic", choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const gateway = await startModelGateway({ baseUrl: `http://127.0.0.1:${address.port}`, model: "synthetic", proxy: { mode: "direct" } }, POLICY, AbortSignal.timeout(10_000));
  const headers = { authorization: `Bearer ${gateway.token}`, "content-type": "application/json" };
  const compaction = { messages: [{ role: "user", content: "## NON-NEGOTIABLE OUTPUT RULES\nDo NOT call any tools.\nYou are an Execution State Compression Assistant.\n<coverage_check>\n<state_snapshot>" }] };
  try {
    assert.equal((await fetch(`${gateway.url}/chat/completions`, { method: "POST", headers, body: JSON.stringify(compaction) })).status, 200);
    assert.equal((await fetch(`${gateway.url}/chat/completions`, { method: "POST", headers, body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }) })).status, 200);
    assert.equal(seen.length, 2, "one upstream request per gateway request");
    assert.equal(seen[0]!.purpose, "compaction", "a compaction request carries the auxiliary purpose on the wire");
    assert.deepEqual(seen[0]!.metadata, { sd_purpose: "compaction" }, "and names it in the OpenAI-compatible body metadata too");
    assert.equal(seen[1]!.purpose, "main", "a task turn is labelled main");
    assert.equal(seen[1]!.metadata, null, "the main purpose is not repeated in the body");
    assert.equal(seen[1]!.hasRequestId, true, "the task turn carries its request id");
  } finally {
    await gateway.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("#3170 a run that disabled auxiliary calls gets a local empty answer for housekeeping and compaction", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const runSignal = new AbortController().signal;
  const g = await startModelGateway(ENDPOINT, { ...POLICY, disableAuxiliaryCalls: true }, runSignal, streamer);
  const headers = { authorization: `Bearer ${g.token}`, "content-type": "application/json", "x-sciencediscovery-model-purpose": "housekeeping" };
  try {
    const listenersBefore = getEventListeners(runSignal, "abort").length;
    for (const stream of [false, true]) {
      const response = await fetch(`${g.url}/chat/completions`, { method: "POST", headers, body: JSON.stringify({ messages: [], stream }) });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", stream ? /text\/event-stream/ : /application\/json/);
      await response.text();
    }
    assert.equal(calls.length, 0, "no upstream request is made for an auxiliary call when the run disabled them");
    // A suppressed request is answered before any per-request controller exists,
    // so it must not leave an abort listener behind on the run's signal.
    assert.equal(getEventListeners(runSignal, "abort").length, listenersBefore, "a suppressed auxiliary call attaches nothing to the run signal");
    // The flag leaves main turns alone.
    const main = await fetch(`${g.url}/chat/completions`, { method: "POST", headers: { ...headers, "x-sciencediscovery-model-purpose": "" }, body: JSON.stringify({ messages: [], stream: false }) });
    assert.equal(main.status, 200);
    assert.equal(calls.length, 1, "the main turn still reaches the model");
  } finally { await g.close(); }
});

test("#3170 a failure after visible output is not replayed and is answered as non-retryable for a non-stream and a stream request", async () => {
  // The policy default leaves room in the budget (4), so this is the case the
  // budget alone cannot see: the gateway declines the replay because the turn
  // already exposed text, not because the allowance is spent, and the Swarm-side
  // client must not learn of it as a 5xx it would resend with a fresh request id.
  for (const stream of [false, true]) {
    let calls = 0;
    const streamer = (async (_endpoint, _systemPrompt, _history, _tools, _policy, _signal, callbacks) => {
      calls += 1;
      callbacks?.onTextDelta?.("partial answer");
      throw new Error("terminated");
    }) as typeof streamModelTurn;
    const g = await gateway(streamer);
    try {
      const response = await post(g, { stream, messages: [] });
      assert.equal(calls, 1, "visible output must make the failed turn non-replayable");
      if (stream) {
        // The 200 went out with the stream; the error event carries the code.
        assert.equal(response.status, 200);
        const failure = (await events(response)).find((event) => event.error);
        assert.equal(failure?.error?.code, "retry-budget-exhausted", "the mid-stream error names why the client must not retry");
        assert.match(failure?.error?.message ?? "", /terminated/);
      } else {
        assert.equal(response.status, 400);
        const body = await response.json() as { error?: { code?: string } };
        assert.equal(body.error?.code, "retry-budget-exhausted", "the status names why it is not a 502");
      }
    } finally { await g.close(); }
  }
});

test("#3170 a run with modelRequestRetries 5 whose stream keeps breaking stops at the gateway's replay ceiling and is still answered 400", async () => {
  let calls = 0;
  const streamer = (async (_endpoint, _systemPrompt, _history, _tools, _policy, _signal, callbacks) => {
    calls += 1;
    callbacks?.onThinkingDelta?.("partial reasoning");
    throw new Error("terminated");
  }) as typeof streamModelTurn;
  const g = await gateway(streamer, { ...POLICY, maxRetries: 5 });
  try {
    const response = await post(g, { stream: false, messages: [] });
    // The gateway's own ceiling (MAX_STREAM_RETRIES = 4) stops the replay one send
    // before the budget of 5 is spent. No layer will resend the turn after that,
    // so the answer must not be a 5xx that invites a fresh request either.
    assert.equal(calls, 5, "the initial request plus four replays");
    assert.equal(response.status, 400);
    const body = await response.json() as { error?: { code?: string } };
    assert.equal(body.error?.code, "retry-budget-exhausted");
  } finally { await g.close(); }
});

test("housekeeping may still return an empty turn; only a task answer is rejected", async () => {
  const { streamer } = fakeStreamer(answer({ assistantMessage: { role: "assistant", content: "" }, toolCalls: [], completionObserved: true }));
  const g = await gateway(streamer);
  try {
    const response = await fetch(`${g.url}/chat/completions`, { method: "POST", headers: {
      authorization: `Bearer ${g.token}`, "content-type": "application/json", "x-sciencediscovery-model-purpose": "housekeeping",
    }, body: JSON.stringify({ messages: [] }) });
    assert.equal(response.status, 200);
  } finally { await g.close(); }
});

test("gateway logs one privacy-safe model wire summary per request", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  const { streamer } = fakeStreamer(answer(), [], EMPTY_WIRE);
  const g = await gateway(streamer);
  try {
    const response = await post(g, { messages: [{ role: "user", content: "private prompt" }], stream: false });
    assert.equal(response.status, 200);
    const summaries = lines.filter(line => line.startsWith("[model-sse-summary] "))
      .map(line => JSON.parse(line.slice("[model-sse-summary] ".length)));
    assert.equal(summaries.length, 1);
    assert.match(summaries[0].gatewayRequestId, /^chatcmpl-/);
    assert.equal(summaries[0].purpose, "task");
    assert.equal(summaries[0].requestId, "model-abc");
    assert.equal(summaries[0].upstreamRequestId, "upstream-9");
    assert.equal(summaries[0].sseRecords, 3);
    assert.equal(summaries[0].error, undefined, "a served turn is not a failure");
    const output = lines.join("\n");
    assert.ok(!output.includes("private prompt"));
    assert.ok(!output.includes("super-secret-token"));
  } finally { await g.close(); }
});

test("gateway logs a classified summary when a custom streamer fails without wire evidence", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  const { streamer } = fakeStreamer(new ModelRequestError("Model request failed with status 503", 503));
  const g = await gateway(streamer);
  try {
    assert.equal((await post(g, { messages: [], stream: false })).status, 503);
    const summaries = lines.filter(line => line.startsWith("[model-sse-summary] "))
      .map(line => JSON.parse(line.slice("[model-sse-summary] ".length)));
    assert.equal(summaries.length, 1);
    assert.match(summaries[0].gatewayRequestId, /^chatcmpl-/);
    assert.deepEqual(summaries[0].error, { classification: "provider_http" });
  } finally { await g.close(); }
});

test("a request that fails after the transport reported its wire keeps that evidence and adds its classification", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  // The transport reports a record on its success path and then throws. The one
  // line the request writes must keep the wire evidence and name the failure,
  // instead of reading like a served turn.
  const { streamer } = fakeStreamer(new ModelRequestError("Model request failed with status 503", 503), [], EMPTY_WIRE);
  const g = await gateway(streamer);
  try {
    assert.equal((await post(g, { messages: [], stream: false })).status, 503);
    const summaries = lines.filter(line => line.startsWith("[model-sse-summary] "))
      .map(line => JSON.parse(line.slice("[model-sse-summary] ".length)));
    assert.equal(summaries.length, 1, "one summary line per request");
    assert.deepEqual(summaries[0].error, { classification: "provider_http" });
    assert.equal(summaries[0].requestId, "model-abc", "the transport's evidence is kept");
    assert.equal(summaries[0].upstreamRequestId, "upstream-9");
    assert.equal(summaries[0].sseRecords, 3);
  } finally { await g.close(); }
});

for (const kind of ['missing-id', 'done-only', 'valid-finish'] as const) test(`actual Chat gateway preserves strict completion/replay contract: ${kind}`, async () => {
  const { createServer } = await import('node:http');
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const choice = kind === 'missing-id' ? { delta: { tool_calls: [{ index: 0, id: '', function: { name: 'echo', arguments: '{}' } }] }, finish_reason: 'tool_calls' }
      : { delta: { content: 'OK' }, ...(kind === 'valid-finish' ? { finish_reason: 'stop' } : {}) };
    res.end(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const gateway = await startModelGateway({ baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, model: 'synthetic', proxy: { mode: 'direct' } }, POLICY, AbortSignal.timeout(3000));
  try {
    const r = await fetch(gateway.url + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'synthetic' }] }) });
    assert.equal(r.status, kind === 'valid-finish' ? 200 : 502);
    const text = await r.text(); assert.match(text, kind === 'missing-id' ? /omitted a tool call ID/ : kind === 'done-only' ? /without a completion event/ : /"content":"OK"/);
  } finally { await gateway.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
});

for (const shape of ["reasoning-only", "nothing-at-all"] as const) test(`gateway summary line separates a ${shape} empty terminal turn`, async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(String(line)));
  const { createServer } = await import('node:http');
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frames = shape === "reasoning-only"
      ? [{ choices: [{ delta: { reasoning_content: "weighed the evidence, wrote nothing" } }] }]
      : [];
    for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
    res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const gateway = await startModelGateway({ baseUrl: `http://127.0.0.1:${(server.address() as any).port}`, model: 'synthetic', proxy: { mode: 'direct' } }, POLICY, AbortSignal.timeout(3000));
  try {
    const r = await fetch(gateway.url + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${gateway.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'synthetic' }] }) });
    // An exhausted empty-turn replay is non-retryable (#3170).
    assert.equal(r.status, 400);
    assert.match(await r.text(), /empty terminal turn/i);
    const summaries = lines.filter(line => line.startsWith("[model-sse-summary] "))
      .map(line => JSON.parse(line.slice("[model-sse-summary] ".length)));
    assert.equal(summaries.length, 1, "one summary line per request");
    const expectedClass = shape === "reasoning-only" ? "reasoning_only" : "empty_completion";
    assert.deepEqual(summaries[0].error, { classification: expectedClass },
      "the line names which empty shape the request ended in");
    assert.equal(summaries[0].hasText, false);
    assert.equal(summaries[0].finishReason, "stop");
    assert.equal(summaries[0].hasReasoning, shape === "reasoning-only",
      "a turn that spent its budget thinking is not a relay that sent nothing");
  } finally { await gateway.close(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
});

test("a MiniMax reasoning_split transport flag from Swarm is honoured, not rejected as an unknown parameter", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gateway(streamer);
  try {
    const response = await post(g, { messages: [{ role: "user", content: "hi" }], max_tokens: 20, reasoning_split: true });
    assert.equal(response.status, 200, "a MiniMax chat-completions flag must not fail an Anthropic Messages run");
    assert.equal(calls.length, 1);
    assert.equal((calls[0]!.endpoint as { thinkingMode?: string }).thinkingMode, "enabled",
      "the flag still decides the provider's thinking control");
    assert.doesNotMatch(JSON.stringify(calls[0]!.endpoint), /reasoning_split/,
      "the transport flag must not travel to the provider verbatim");
    const unknown = await post(g, { messages: [{ role: "user", content: "hi" }], max_tokens: 20, frequency_penalty: 1 });
    assert.equal(unknown.status, 400, "the gateway still refuses a parameter it cannot honour");
  } finally { await g.close(); }
});

test("a run's own thinking mode wins over the Swarm reasoning_split flag", async () => {
  // The run's endpoint carries what the user chose when the run started. Swarm
  // writes `reasoning_split: true` for every MiniMax-M* model whether or not the
  // user asked to think, so the flag must never flip an explicit choice.
  for (const [configured, flag] of [["disabled", true], ["enabled", false]] as const) {
    const { calls, streamer } = fakeStreamer(answer());
    const controller = new AbortController();
    const g = await startModelGateway({ ...ENDPOINT, thinkingMode: configured }, POLICY, controller.signal, streamer);
    try {
      const response = await post(g, { messages: [{ role: "user", content: "hi" }], max_tokens: 20, reasoning_split: flag });
      assert.equal(response.status, 200);
      assert.equal((calls[0]!.endpoint as { thinkingMode?: string }).thinkingMode, configured,
        `thinkingMode:"${configured}" plus reasoning_split:${flag} must keep the run's choice`);
    } finally { await g.close(); }
  }
});

test("a task request that fails records the class it failed with, for the run's terminal error", async () => {
  // JiuwenSwarm catches the transport exception and reports a fixed string, so the
  // class is the only evidence left of what failed. It must be kept, with the id of
  // the request that carried it, and replaced only by a later failure.
  const { streamer } = fakeStreamer(new Error("terminated"));
  const g = await gateway(streamer);
  try {
    assert.equal(g.lastStreamFailure(), undefined, "nothing has failed yet");
    // The default budget is spent on the interrupted-stream replays, so the
    // exhausted turn is answered 400 (#3170), not a 5xx the client would retry.
    assert.equal((await post(g, { messages: [], stream: false })).status, 400);
    const first = g.lastStreamFailure();
    assert.equal(first?.classification, "network", "the transport's break class travels with the failure");
    assert.match(first?.requestId ?? "", /^chatcmpl-/);
    assert.equal(first?.httpStatus, undefined, "a stream break carries no HTTP status");
    assert.equal((await post(g, { messages: [], stream: false })).status, 400);
    const second = g.lastStreamFailure();
    assert.equal(second?.classification, "network");
    assert.notEqual(second?.requestId, first?.requestId, "the record names the request that failed last");
  } finally { await g.close(); }
});

test("a classified HTTP failure keeps the provider's status alongside its class", async () => {
  // The class says the provider answered; the status says how. Together they let the
  // run tell a rejected credential from a rate limit without reading prose.
  for (const status of [401, 429, 503] as const) {
    const { streamer } = fakeStreamer(new ModelRequestError(`Model request failed with status ${status}`, status));
    const g = await gateway(streamer);
    try {
      assert.equal((await post(g, { messages: [], stream: false })).status, status);
      assert.equal(g.lastStreamFailure()?.classification, "provider_http");
      assert.equal(g.lastStreamFailure()?.httpStatus, status);
    } finally { await g.close(); }
  }
});

test("a 403 content-policy refusal is recorded apart from a rejected credential", async () => {
  // Both arrive as HTTP 403; only the content-policy wording says the request
  // was refused for what it contains. The record carries that as a flag so the
  // run can classify it without copying the provider's prose.
  const contentPolicy = new ModelRequestError(
    'Model request failed with status 403: {"error":{"message":"Input image may contain sensitive information. Modify the request and try again.","type":"permission_error","code":"403"}}',
    403,
  );
  const first = fakeStreamer(contentPolicy);
  const g1 = await gateway(first.streamer);
  try {
    assert.equal((await post(g1, { messages: [], stream: false })).status, 403);
    assert.equal(g1.lastStreamFailure()?.httpStatus, 403);
    assert.equal(g1.lastStreamFailure()?.contentPolicy, true);
  } finally { await g1.close(); }

  const forbidden = new ModelRequestError("Model request failed with status 403: forbidden", 403);
  const second = fakeStreamer(forbidden);
  const g2 = await gateway(second.streamer);
  try {
    assert.equal((await post(g2, { messages: [], stream: false })).status, 403);
    assert.equal(g2.lastStreamFailure()?.contentPolicy, undefined);
  } finally { await g2.close(); }
});

test("an empty terminal turn records the empty shape it ended on, not a network break", async () => {
  const emptyTurn = answer({ assistantMessage: { role: "assistant", content: "" }, toolCalls: [], completionObserved: true,
    wireDiagnostics: EMPTY_WIRE });
  const { streamer } = fakeStreamer(emptyTurn, [], EMPTY_WIRE);
  const g = await gateway(streamer);
  try {
    // An exhausted empty-turn replay is non-retryable (#3170).
    assert.equal((await post(g, { messages: [], stream: false })).status, 400);
    assert.equal(g.lastStreamFailure()?.classification, "empty_completion",
      "the record separates a turn that arrived empty from a stream that never finished");
  } finally { await g.close(); }
});

test("auxiliary and serving traffic neither record a failure nor clear the run's own", async () => {
  // A housekeeping failure is not why the run stopped, and an auxiliary call must not
  // stand in for the run's last real failure either. Only a task request owns this
  // record, in both directions: cleared when a task call starts, written when it fails.
  let fail = false;
  const streamer = (async (_endpoint, _systemPrompt, _history, _tools, _policy, _signal, callbacks) => {
    callbacks?.onWireDiagnostics?.(EMPTY_WIRE);
    if (fail) throw new Error("terminated");
    return answer();
  }) as typeof streamModelTurn;
  const g = await gateway(streamer);
  try {
    fail = true;
    assert.equal((await post(g, { messages: [], stream: false })).status, 400, "a task request that spends its budget is answered 400 (#3170)");
    const recorded = g.lastStreamFailure();
    assert.equal(recorded?.classification, "network");

    // A housekeeping failure leaves the task record alone.
    const auxiliary = await fetch(`${g.url}/chat/completions`, { method: "POST", headers: {
      authorization: `Bearer ${g.token}`, "content-type": "application/json", "x-sciencediscovery-model-purpose": "housekeeping",
    }, body: JSON.stringify({ messages: [] }) });
    assert.equal(auxiliary.status, 502, "housekeeping still fails on its own");
    assert.equal(g.lastStreamFailure()?.requestId, recorded?.requestId,
      "a housekeeping failure must not become the reason the run stopped");

    // A task call that succeeds clears it, so a stale class cannot explain a later stop.
    fail = false;
    assert.equal((await post(g, { messages: [], stream: false })).status, 200);
    assert.equal(g.lastStreamFailure(), undefined, "a served turn leaves no failure behind");
  } finally { await g.close(); }
});

test("an auto thinking mode lets the Swarm reasoning_split flag decide", async () => {
  // `auto` means the user did not choose (auto resolves to "send no thinking
  // field, provider default"); only that open mode is decided by the transport
  // flag, which is what makes accepting the field worth anything.
  for (const [configured, flag, expected] of [
    ["auto", true, "enabled"],
    ["auto", false, "disabled"],
    [undefined, true, "enabled"],
  ] as const) {
    const { calls, streamer } = fakeStreamer(answer());
    const controller = new AbortController();
    const g = await startModelGateway(
      { ...ENDPOINT, ...(configured === undefined ? {} : { thinkingMode: configured }) },
      POLICY, controller.signal, streamer,
    );
    try {
      const response = await post(g, { messages: [{ role: "user", content: "hi" }], max_tokens: 20, reasoning_split: flag });
      assert.equal(response.status, 200);
      assert.equal((calls[0]!.endpoint as { thinkingMode?: string }).thinkingMode, expected,
        `thinkingMode:${configured ?? "undefined"} plus reasoning_split:${flag} must follow the flag`);
    } finally { await g.close(); }
  }
});

// [SD-PERF] F13 pin: a request failing BEFORE record() runs must not write a
// recording-done done whose enter never existed — the verdict layer reads
// an orphan done as "enter not in log" hang, the mirror of the dangling
// enter the request-level catch was added to close. model-dispatch /
// first-byte have request-open enters, so their catch-closed dones are
// sound; recording-done's enter rides record() and must gate the catch.
test("sd-perf pairs on a failed first model request: dispatch/first-byte close, recording-done writes no orphan", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-sdperf-"));
  const previousInvalidFile = process.env.SCIENCE_AGENT_INVALID_TOOL_ARGUMENTS_FILE;
  try {
    configureApiLogging(join(dir, "data"));
    // A transport failure thrown by the streamer: dispatch happened (enter
    // at request open), first byte never arrived, record() never ran.
    const { streamer } = fakeStreamer(new Error("upstream connection reset"));
    const g = await gateway(streamer);
    try {
      const response = await post(g, { stream: true, messages: [{ role: "user", content: "hi" }] });
      // 400 once the default budget is spent (#3170); either way the request failed.
      assert.ok(response.status >= 400, `the failed request must fail, got ${response.status}`);
    } finally { await g.close(); }
    const apiLogPath = join(dir, "data", "logs", "api.log");
    const sdPerf = (await readFile(apiLogPath, "utf8")).split("\n").filter((l) => l.includes("event=sd-perf"));
    const bySegment = (segment: string) => sdPerf.filter((l) => l.includes(`component=${segment} `));
    for (const line of sdPerf) assert.match(line, /component=[\w-]+ phase=(enter|done) elapsed=\d+ms/);
    // model-dispatch: enter (request open) + catch-closed done — a sound pair
    const dispatch = bySegment("model-dispatch");
    assert.equal(dispatch.filter((l) => l.includes("phase=enter")).length, 1);
    assert.equal(dispatch.filter((l) => l.includes("phase=done")).length, 1);
    // first-byte: same request-open anchor, catch closes
    const firstByte = bySegment("first-byte");
    assert.equal(firstByte.filter((l) => l.includes("phase=enter")).length, 1);
    assert.equal(firstByte.filter((l) => l.includes("phase=done")).length, 1);
    // recording-done: NO enter (record() never ran) -> NO done either. An
    // orphan done here is what the parser reads as a missing-enter hang.
    const recording = bySegment("recording-done");
    assert.equal(recording.length, 0, `recording-done must stay absent when record() never ran, got: ${recording.join(" | ")}`);
  } finally {
    if (previousInvalidFile === undefined) delete process.env.SCIENCE_AGENT_INVALID_TOOL_ARGUMENTS_FILE;
    else process.env.SCIENCE_AGENT_INVALID_TOOL_ARGUMENTS_FILE = previousInvalidFile;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Hyperbot gateway keeps a registered image after the tool-result block when appending live review feedback", async () => {
  const root = await mkdtemp(join(tmpdir(), "gateway-vision-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await writeFile(join(root, "photo.png"), png);
  const marker = await registerVisionImage(join(root, "photo.png"));
  assert.ok(marker);
  const seen: unknown[][] = [];
  const feedback = "Audit audit-task-1:\nReviewer findings: check the attached image.";
  const delivered: string[] = [];
  const streamer = (async (_endpoint: unknown, _system: unknown, history: unknown[]) => {
    seen.push(history);
    return {
      assistantMessage: { role: "assistant", content: "ok" },
      toolCalls: [],
      streamDiagnostics: { protocol: "openai-chat-completions", unparseableSsePayloads: 0 },
    };
  }) as typeof streamModelTurn;
  const controller = new AbortController();
  const token = "tokentokentokentokentoken";
  const gateway = prepareModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, {
    progress() {},
    takeReviewFeedback: () => feedback,
    reviewFeedbackDelivered: (value) => { delivered.push(value); },
  }, token, undefined, true);
  const server = createServer((request, response) => { void gateway.handle(request, response); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-flash",
        messages: [
          { role: "user", content: "这是啥" },
          { role: "assistant", content: "", tool_calls: [
            { id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "list_files", arguments: "{}" } },
          ] },
          { role: "tool", tool_call_id: "c1", content: `The image photo.png is attached.\n${marker}` },
          { role: "tool", tool_call_id: "c2", content: "photo.png" },
        ],
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
    const history = seen[0] as Array<{ role: string; content: unknown }>;
    assert.deepEqual(history.map((message) => message.role), ["user", "assistant", "tool", "tool", "user"]);
    const imageMessage = history[4]!;
    assert.ok(Array.isArray(imageMessage.content));
    const parts = imageMessage.content as Array<{ type: string; text?: string; image_url?: { url?: string } }>;
    assert.equal(parts.some((part) => part.type === "image_url" && part.image_url?.url?.startsWith("data:image/png;base64,")), true);
    assert.equal(parts.at(-1)?.type, "text");
    assert.equal(parts.at(-1)?.text, feedback);
    assert.deepEqual(delivered, [feedback]);
    const toolText = history[2]!.content;
    assert.equal(typeof toolText === "string" && toolText.includes("sd-vision-image"), false);
  } finally {
    server.close();
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});

test("research guidance reaches the next tool-enabled request without replacing a Worker final notice", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  let taken = 0;
  const g = await gatewayWithLifecycle(streamer, { progress() {}, async takeResearchGuidance() { taken++; return "Verify outputs"; } });
  const tools = [{ type: "function", function: { name: "run_shell" } }];
  const messages = [{ role: "user", content: "Inspect data" }, { role: "assistant", content: "", tool_calls: [
    { id: "shell", type: "function", function: { name: "run_shell", arguments: "{}" } },
  ] }, { role: "tool", tool_call_id: "shell", content: "ok" }];
  try {
    const final = { role: "user", content: "Hyperbot turn budget: FINAL iteration" };
    for (const body of [{ messages, tools: [] }, { messages: [...messages, final], tools }, { messages, tools }]) {
      assert.equal((await post(g, body)).status, 200);
    }
    assert.equal(taken, 1);
    assert.deepEqual(calls[0]?.tools, []);
    assert.deepEqual(calls[1]?.history.at(-1), final);
    assert.deepEqual(calls[2]?.history.at(-2), calls[0]?.history.at(-1));
    assert.match(JSON.stringify(calls[2]?.history.at(-1)), /Verify outputs/);
  } finally { await g.close(); }
});

test("a steer follows the tool results of every task request and never reaches compression", async () => {
  const controller = new AbortController();
  const { calls, streamer } = fakeStreamer(answer());
  const applied: string[] = [];
  const observed: unknown[] = [];
  const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, {
    request: async ({ history }) => { observed.push(structuredClone(history)); },
    completed: async () => {},
  }, {
    progress() {},
    agentCoreCompaction: true,
    steerHistory: () => [{ id: "steer-1", content: "STEER: change direction" }],
    onSteerApplied: (ids) => applied.push(...ids),
  });
  try {
    const task = { messages: [
      { role: "user", content: "Run the tool." },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "probe", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "PROBE_OK" },
    ] };
    assert.equal((await post(g, task)).status, 200);
    assert.deepEqual(calls[0]!.history.at(-1), { role: "user", content: "STEER: change direction" },
      "the steer is appended after the tool result");
    assert.deepEqual(applied, ["steer-1"], "the request reports the steer it carried");
    assert.deepEqual((observed[0] as Array<{ content: string }>).at(-1),
      { role: "user", content: "STEER: change direction" }, "the trajectory records the injected request");

    const compression = await fetch(`${g.url}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${g.token}`,
        "content-type": "application/json",
        "x-hyperbot-model-purpose": "context-compaction",
      },
      body: JSON.stringify({ messages: [{ role: "user", content: "Compact this history." }] }),
    });
    assert.equal(compression.status, 200);
    assert.equal(applied.length, 1, "compression does not mark the steer applied");
    assert.ok(!(calls[1]!.history as Array<{ content?: unknown }>).some((message) => message.content === "STEER: change direction"),
      "compression must not carry the steer");
  } finally {
    await g.close();
    controller.abort();
  }
});

test("a pressed message reaches the model at the next turn boundary and stays in front of it on every later turn", async () => {
  // This gateway is the JiuwenSwarm backend's turn boundary: Swarm's request
  // arrives here before the model sees it, which is the only moment this
  // backend can put a message in. Swarm keeps its own history and never saw
  // the sentence, so the gateway has to offer it again on each later turn —
  // once is not enough, or the model answers it and then forgets it said so.
  const { calls, streamer } = fakeStreamer(answer());
  const controller = new AbortController();
  const pressed = [{ role: "user", content: "Use the second dataset instead." }];
  let pulls = 0;
  const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, {
    progress() {},
    pendingUserMessages: () => { pulls += 1; return pulls === 1 ? pressed : []; },
  });
  try {
    const first = await post(g, { messages: [{ role: "user", content: "Analyse the first dataset." }] });
    assert.equal(first.status, 200);
    // Swarm appends what the model answered and asks again, as a run with a
    // tool call does.
    const second = await post(g, { messages: [
      { role: "user", content: "Analyse the first dataset." },
      { role: "assistant", content: "hello" },
      { role: "user", content: "continue" },
    ] });
    assert.equal(second.status, 200);

    const textOfTurn = (index: number) => (calls[index]!.history as Array<{ content?: unknown; role?: string }>)
      .map((message) => `${message.role}:${String(message.content ?? "")}`);
    assert.deepEqual(textOfTurn(0), [
      "user:Analyse the first dataset.",
      "user:Use the second dataset instead.",
    ], "the pressed sentence joins the turn that is about to be answered");
    // It stays where it arrived: after what the reader asked, before what the
    // model answered. Moved to the end it would read as a second request.
    assert.deepEqual(textOfTurn(1), [
      "user:Analyse the first dataset.",
      "user:Use the second dataset instead.",
      "assistant:hello",
      "user:continue",
    ], "a later turn still sees it, in the place it was typed");
    assert.equal(pulls, 2, "every task turn asks the boundary");
  } finally { await g.close(); }
});

test("two presses at one boundary reach the model in the order they were made", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const controller = new AbortController();
  const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, {
    progress() {},
    pendingUserMessages: () => [
      { role: "user", content: "First press." },
      { role: "user", content: "Second press." },
    ],
  });
  try {
    assert.equal((await post(g, { messages: [{ role: "user", content: "Go." }] })).status, 200);
    assert.deepEqual(
      (calls[0]!.history as Array<{ content?: unknown; role?: string }>).map((message) => String(message.content ?? "")),
      ["Go.", "First press.", "Second press."],
    );
  } finally { await g.close(); }
});

test("a housekeeping call and a history compaction do not take the pressed message", async () => {
  // Both read the conversation to do something other than answer it: a title
  // for it, or a summary of it. A reader's sentence in there would be titled
  // and summarised as though it had been part of the record.
  const { calls, streamer } = fakeStreamer(answer());
  const controller = new AbortController();
  let pulls = 0;
  const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, {
    progress() {},
    pendingUserMessages: () => { pulls += 1; return [{ role: "user", content: "Pressed." }]; },
  });
  try {
    const title = await fetch(`${g.url}/chat/completions`, { method: "POST", headers: {
      authorization: `Bearer ${g.token}`, "content-type": "application/json",
      "x-sciencediscovery-model-purpose": "housekeeping",
    }, body: JSON.stringify({ messages: [{ role: "user", content: "Name this conversation." }] }) });
    assert.equal(title.status, 200);
    const compaction = await post(g, { messages: [{ role: "user", content:
      "## NON-NEGOTIABLE OUTPUT RULES\nDo NOT call any tools.\nYou are an Execution State Compression Assistant.\n<coverage_check>\n<state_snapshot>" }],
      tools: [{ type: "function", function: { name: "task" } }] });
    assert.equal(compaction.status, 200);
    assert.equal(pulls, 0, "an auxiliary call is not a turn boundary");
    for (const call of calls) {
      assert.equal((call.history as Array<{ content?: unknown }>).some((message) => message.content === "Pressed."), false,
        "the pressed sentence must not reach an auxiliary call");
    }
  } finally { await g.close(); }
});

test("a gateway with no pressed messages sends exactly what Swarm sent", async () => {
  // The common case, and the one every existing caller is in: nothing was
  // pressed, so nothing may change — not the order, not the length, not a
  // single message.
  const { calls, streamer } = fakeStreamer(answer());
  const controller = new AbortController();
  const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, {
    progress() {},
    pendingUserMessages: () => [],
  });
  try {
    const sent = [{ role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" }];
    assert.equal((await post(g, { messages: sent })).status, 200);
    assert.deepEqual(
      (calls[0]!.history as Array<{ content?: unknown; role?: string }>).map((message) => `${message.role}:${String(message.content ?? "")}`),
      ["user:one", "assistant:two", "user:three"],
    );
  } finally { await g.close(); }
});

// [SD-PERF] 7th metric: the gateway writes ONE prompt-size mark per task
// request, after every payload rewrite and before any stream attempt, only
// when the lifecycle opts in. It rides the shared gateway so jiuwenswarm
// (flag absent) stays byte-for-byte unchanged, and auxiliary calls
// (housekeeping / compaction) are never counted.
const promptSizeLines = async (dir: string) => {
  const apiLogPath = join(dir, "data", "logs", "api.log");
  return (await readFile(apiLogPath, "utf8")).split("\n")
    .filter((l) => l.includes("event=sd-perf") && l.includes("component=prompt-size "));
};
const promptSizeField = (line: string, key: string) => Number(new RegExp(`${key}=(\\d+)`).exec(line)![1]);

test("sd-perf ⑦: promptSizeInstrumentation writes exactly one prompt-size mark for a task request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-promptsize-"));
  try {
    configureApiLogging(join(dir, "data"));
    const { streamer } = fakeStreamer(answer());
    const g = await gatewayWithLifecycle(streamer, { progress() {}, promptSizeInstrumentation: true });
    try {
      const response = await post(g, {
        messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }, { role: "user", content: "again" }],
        tools: [{ type: "function", function: { name: "task", parameters: { type: "object" } } }],
      });
      assert.equal(response.status, 200);
      await response.text();
    } finally { await g.close(); }
    const lines = await promptSizeLines(dir);
    assert.equal(lines.length, 1, `one task request writes one mark, got: ${lines.join(" | ")}`);
    const line = lines[0]!;
    assert.match(line, /component=prompt-size phase=mark elapsed=0ms chars=\d+ systemChars=\d+ historyChars=\d+ toolsChars=\d+ messageCount=3\b/);
    assert.doesNotMatch(line, /\[OMITTED\]/, "operational-logging must not redact any prompt-size field");
    assert.equal(promptSizeField(line, "chars"),
      promptSizeField(line, "systemChars") + promptSizeField(line, "historyChars") + promptSizeField(line, "toolsChars"));
    assert.ok(promptSizeField(line, "chars") > 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("sd-perf ⑦: auxiliary calls (housekeeping / compaction) never write a prompt-size mark", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-promptsize-aux-"));
  try {
    configureApiLogging(join(dir, "data"));
    const { streamer } = fakeStreamer(answer());
    const g = await gatewayWithLifecycle(streamer, { progress() {}, promptSizeInstrumentation: true });
    try {
      const title = await fetch(`${g.url}/chat/completions`, { method: "POST", headers: {
        authorization: `Bearer ${g.token}`, "content-type": "application/json",
        "x-sciencediscovery-model-purpose": "housekeeping",
      }, body: JSON.stringify({ messages: [{ role: "user", content: "Name this conversation." }] }) });
      assert.equal(title.status, 200);
      await title.text();
      const compaction = await post(g, { messages: [{ role: "user", content:
        "## NON-NEGOTIABLE OUTPUT RULES\nDo NOT call any tools.\nYou are an Execution State Compression Assistant.\n<coverage_check>\n<state_snapshot>" }],
        tools: [{ type: "function", function: { name: "task" } }] });
      assert.equal(compaction.status, 200);
      await compaction.text();
      assert.equal((await promptSizeLines(dir)).length, 0, "auxiliary calls are not task requests");
      const task = await post(g, { messages: [{ role: "user", content: "hello" }] });
      assert.equal(task.status, 200);
      await task.text();
    } finally { await g.close(); }
    const lines = await promptSizeLines(dir);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /messageCount=1\b/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("sd-perf ⑦: without the lifecycle flag (jiuwenswarm default) no prompt-size mark is written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-promptsize-off-"));
  try {
    configureApiLogging(join(dir, "data"));
    const { streamer } = fakeStreamer(answer());
    const g = await gateway(streamer);
    try {
      const response = await post(g, { messages: [{ role: "user", content: "hello" }] });
      assert.equal(response.status, 200);
      await response.text();
    } finally { await g.close(); }
    assert.equal((await promptSizeLines(dir)).length, 0);
    // The gateway is still logging its ordinary sd-perf segments: the absence
    // of prompt-size is the flag, not a dead log.
    const all = (await readFile(join(dir, "data", "logs", "api.log"), "utf8")).split("\n").filter((l) => l.includes("event=sd-perf"));
    assert.ok(all.some((l) => l.includes("component=model-dispatch ")));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("sd-perf ⑦: a retried stream writes one prompt-size mark, not one per attempt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-promptsize-retry-"));
  try {
    configureApiLogging(join(dir, "data"));
    let calls = 0;
    const streamer = (async (_endpoint, _systemPrompt, _history, _tools, _policy, _signal, callbacks) => {
      calls += 1;
      callbacks?.onThinkingDelta?.("partial reasoning");
      if (calls === 1) throw new Error("terminated");
      callbacks?.onWireDiagnostics?.({ ...EMPTY_WIRE, hasReasoning: true, retryErrors: [], retries: 0 });
      callbacks?.onTextDelta?.("recovered answer");
      return answer();
    }) as typeof streamModelTurn;
    const g = await gatewayWithLifecycle(streamer, { progress() {}, promptSizeInstrumentation: true });
    try {
      const response = await post(g, { stream: true, messages: [{ role: "user", content: "hi" }] });
      assert.equal(response.status, 200);
      await response.text();
    } finally { await g.close(); }
    assert.equal(calls, 2, "the first attempt failed and the stream was retried once");
    assert.equal((await promptSizeLines(dir)).length, 1, "the sample belongs to the request, not to each attempt");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("prompt caching forwards promptCacheKey and keeps systemVolatileSuffix separate from the cached prefix", async () => {
  const seen: Array<{ systemPrompt: string; policy: ModelClientPolicy }> = [];
  const requested: string[] = [];
  const observed: string[] = [];
  const streamer = (async (_endpoint, systemPrompt, _history, _tools, policy) => {
    seen.push({ systemPrompt, policy });
    return answer();
  }) as typeof streamModelTurn;
  const controller = new AbortController();
  const g = await startModelGateway(ENDPOINT, POLICY, controller.signal, streamer, {
    request: async (input) => { observed.push(input.systemPrompt); },
    completed: async () => {},
  }, {
    progress() {},
    agentCoreCompaction: true,
    promptCacheKey: "sd-session-cache-key",
    exposeTools: (tools, systemPrompt) => ({ tools, systemPrompt, systemVolatileSuffix: "Pending reads: []" }),
    onRequest: (input) => { requested.push(input.systemPrompt); },
  });
  try {
    assert.equal((await post(g, { messages: [{ role: "system", content: "Stable prefix" }, { role: "user", content: "Go." }] })).status, 200);
    const compaction = await fetch(`${g.url}/chat/completions`, { method: "POST", headers: {
      authorization: `Bearer ${g.token}`, "content-type": "application/json",
      "x-hyperbot-model-purpose": "context-compaction",
    }, body: JSON.stringify({ messages: [{ role: "system", content: "Stable prefix" }, { role: "user", content: "Compact." }] }) });
    assert.equal(compaction.status, 200);
  } finally { await g.close(); }

  assert.equal(seen[0]!.systemPrompt, "Stable prefix");
  assert.deepEqual(seen[0]!.policy.promptCache, {
    promptCacheKey: "sd-session-cache-key",
    anthropicBreakpoints: true,
    systemVolatileSuffix: "Pending reads: []",
  });
  assert.deepEqual(requested, ["Stable prefix\n\nPending reads: []"]);
  assert.deepEqual(observed, ["Stable prefix\n\nPending reads: []"]);
  assert.equal(seen[1]!.policy.promptCache, undefined, "compaction auxiliary calls do not attach task cache hints");
});

test("SCIENCE_AGENT_PROMPT_CACHE=0 disables cache hints while keeping systemVolatileSuffix in the prompt", async () => {
  const previous = process.env.SCIENCE_AGENT_PROMPT_CACHE;
  process.env.SCIENCE_AGENT_PROMPT_CACHE = "0";
  const seen: Array<{ systemPrompt: string; policy: ModelClientPolicy }> = [];
  const streamer = (async (_endpoint, systemPrompt, _history, _tools, policy) => {
    seen.push({ systemPrompt, policy });
    return answer();
  }) as typeof streamModelTurn;
  const g = await gatewayWithLifecycle(streamer, {
    progress() {},
    promptCacheKey: "sd-disabled-key",
    exposeTools: (tools, systemPrompt) => ({ tools, systemPrompt, systemVolatileSuffix: "Pending reads: []" }),
  });
  try {
    assert.equal((await post(g, { messages: [{ role: "system", content: "Stable prefix" }, { role: "user", content: "Go." }] })).status, 200);
  } finally {
    await g.close();
    if (previous === undefined) delete process.env.SCIENCE_AGENT_PROMPT_CACHE;
    else process.env.SCIENCE_AGENT_PROMPT_CACHE = previous;
  }
  assert.equal(seen[0]!.policy.promptCache, undefined);
  assert.equal(seen[0]!.systemPrompt, "Stable prefix\n\nPending reads: []");
});

test("a request inside the resolved context window reaches the streamer and reports its budget", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const budgets: Array<Record<string, unknown>> = [];
  const g = await gatewayWithBudget(streamer, { modelContextTokens: 2_000, outputReserveTokens: 500 }, {
    progress() {},
    onUsage(_usage, budget) { budgets.push({ ...budget! }); },
  });
  try {
    const response = await post(g, { stream: false, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(budgets.length, 1);
    assert.equal(budgets[0]?.modelContextTokens, 2_000);
    assert.equal(budgets[0]?.outputReserveTokens, 500);
    assert.equal(budgets[0]?.maxInputTokens, 1_500);
    assert.ok(Number(budgets[0]?.estimatedInputTokens) > 0);
    assert.ok(Number(budgets[0]?.estimatedInputTokens) <= 1_500);
  } finally { await g.close(); }
});

test("an over-budget task history drops oldest complete units while preserving pairing and the task anchor", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gatewayWithBudget(streamer, { modelContextTokens: 600, outputReserveTokens: 200 });
  const oldTurn = (index: number) => [
    { role: "user", content: `old request ${index} ` + "u".repeat(600) },
    { role: "assistant", content: "calling", tool_calls: [{ id: `call-${index}`, type: "function", function: { name: "echo", arguments: "{}" } }] },
    { role: "tool", tool_call_id: `call-${index}`, content: `tool result ${index} ` + "r".repeat(2_000) },
  ];
  const messages = [
    ...oldTurn(1),
    ...oldTurn(2),
    ...oldTurn(3),
    { role: "user", content: "current task" },
  ];
  try {
    const response = await post(g, { stream: false, messages });
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    const sent = calls[0]!.history as Array<Record<string, unknown>>;
    assert.ok(sent.length < messages.length, "the over-budget history must be shortened before dispatch");
    assert.ok(sent.some((message) => message.role === "user" && message.content === "current task"),
      "the latest task anchor is retained");
    assert.ok(!sent.some((message) => String(message.content).startsWith("old request 1 ")),
      "the oldest complete turn is removed with its tool exchange");
    const knownIds = new Set(sent.flatMap(toolsOf));
    for (const message of sent) {
      if (message.role === "tool") {
        assert.equal(typeof message.tool_call_id, "string");
        assert.ok(knownIds.has(message.tool_call_id as string), "every kept tool result keeps its assistant call");
      }
    }
  } finally { await g.close(); }
});

test("an oversized latest tool result is clipped in place without breaking its tool-call pair", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gatewayWithBudget(streamer, { modelContextTokens: 600, outputReserveTokens: 200 });
  const messages = [
    { role: "user", content: "inspect the result" },
    { role: "assistant", content: "calling", tool_calls: [{ id: "call-big", type: "function", function: { name: "echo", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call-big", content: "head " + "z".repeat(4_000) + " tail" },
  ];
  try {
    const response = await post(g, { stream: false, messages });
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    const sent = calls[0]!.history as Array<Record<string, unknown>>;
    const tool = sent.find((message) => message.role === "tool") as { tool_call_id?: string; content?: string };
    assert.equal(tool?.tool_call_id, "call-big");
    assert.ok(typeof tool?.content === "string" && tool.content.length < 4_000, "the tool result must be clipped");
    assert.match(tool.content, /truncated to fit the model context window/);
    const assistant = sent.find((message) => message.role === "assistant")!;
    assert.ok(toolsOf(assistant).includes("call-big"), "clipping keeps the assistant tool call paired with its result");
  } finally { await g.close(); }
});

test("an over-budget task request that cannot fit is rejected before the streamer with a typed context-window failure", async () => {
  for (const stream of [false, true]) {
    const { calls, streamer } = fakeStreamer(answer());
    const g = await gatewayWithBudget(streamer, { modelContextTokens: 200, outputReserveTokens: 100 });
    try {
      const response = await post(g, { stream, messages: [{ role: "user", content: "x".repeat(4_000) }] });
      assert.equal(response.status, 400);
      const body = await response.json() as { error?: { code?: string; message?: string } };
      assert.equal(body.error?.code, "context-window-exceeded");
      assert.match(body.error?.message ?? "", /resolved input budget/);
      assert.equal(calls.length, 0, "an over-budget request must not reach the streamer");
      assert.equal(g.lastStreamFailure()?.contextWindowExceeded, true);
      assert.match(g.lastStreamFailure()?.requestId ?? "", /^chatcmpl-/);
    } finally { await g.close(); }
  }
});

test("an over-budget Swarm compaction sends a bounded history slice that keeps the compression instruction", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gatewayWithBudget(streamer, { modelContextTokens: 500, outputReserveTokens: 100 });
  const instruction = "## NON-NEGOTIABLE OUTPUT RULES\nDo NOT call any tools.\nYou are an Execution State Compression Assistant.\n<coverage_check>\n<state_snapshot>";
  const oldMessages = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `history ${index} ` + "h".repeat(300),
  }));
  const body = { stream: false, messages: [...oldMessages, { role: "user", content: instruction }], tools: [] };
  try {
    assert.equal(isSwarmCompaction(body), true);
    const response = await post(g, body);
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    const sent = calls[0]!.history as Array<Record<string, unknown>>;
    assert.ok(sent.length < body.messages.length, "compaction must receive a bounded slice, not the whole history");
    assert.equal(sent.at(-1)?.content, instruction, "the compression instruction is always retained");
    assert.ok(sent.some((message) => String(message.content).startsWith("history 7 ")),
      "the slice keeps the newest history that fits");
    assert.ok(!sent.some((message) => String(message.content).startsWith("history 0 ")),
      "the oldest history is dropped from the compaction slice");
    const estimator = new ConservativeTokenEstimator();
    const estimated = estimator.estimateSystemPrompt("")
      + sent.reduce((total, message) => total + estimator.estimateMessage(message), 0);
    assert.ok(estimated <= 400, `bounded compaction slice must stay inside maxInputTokens, got ${estimated}`);
  } finally { await g.close(); }
});

test("a compaction whose minimum instruction alone exceeds the window fails clearly with the typed failure", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gatewayWithBudget(streamer, { modelContextTokens: 100, outputReserveTokens: 50 });
  const instruction = "## NON-NEGOTIABLE OUTPUT RULES\nDo NOT call any tools.\nYou are an Execution State Compression Assistant.\n<coverage_check>\n<state_snapshot>"
    + "y".repeat(1_000);
  try {
    const response = await post(g, { stream: false, messages: [{ role: "user", content: "short history" }, { role: "user", content: instruction }] });
    assert.equal(response.status, 400);
    const body = await response.json() as { error?: { code?: string } };
    assert.equal(body.error?.code, "context-window-exceeded");
    assert.equal(calls.length, 0);
    assert.equal(g.lastStreamFailure()?.contextWindowExceeded, true, "auxiliary context-window failure is still recorded");
  } finally { await g.close(); }
});

test("a provider input-too-large 400 is recorded as a typed context-window failure", async () => {
  const { calls, streamer } = fakeStreamer(new ModelRequestError("This model's maximum context length is 1000 tokens", 400));
  const g = await gatewayWithBudget(streamer, { modelContextTokens: 100_000, outputReserveTokens: 1_000 });
  try {
    const response = await post(g, { stream: false, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 400);
    const failure = g.lastStreamFailure();
    assert.equal(failure?.httpStatus, 400);
    assert.equal(failure?.classification, "provider_http");
    assert.equal(failure?.contextWindowExceeded, true);
    assert.equal(calls.length, 1, "a provider 400 is not replayed by the gateway");
  } finally { await g.close(); }
});

test("a single-turn over-budget task evicts oldest complete tool exchanges and keeps the task anchor", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const g = await gatewayWithBudget(streamer, { modelContextTokens: 1_400, outputReserveTokens: 200 });
  const task = "TASK: keep this request\n" + "t".repeat(200);
  const exchanges = Array.from({ length: 12 }, (_, index) => [
    {
      role: "assistant", content: "calling",
      tool_calls: [{ id: `call-${index}`, type: "function", function: { name: "echo", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: `call-${index}`, content: `tool result ${index} ` + "r".repeat(400) },
  ]).flat();
  const messages = [{ role: "user", content: task }, ...exchanges];
  try {
    const response = await post(g, { stream: false, messages });
    assert.equal(response.status, 200, "a long single-user-turn history must degrade instead of rejecting");
    assert.equal(calls.length, 1);
    const sent = calls[0]!.history as Array<Record<string, unknown>>;
    assert.ok(sent.length < messages.length, "old complete tool exchanges are evicted");
    assert.ok(sent.some((message) => message.role === "user" && message.content === task),
      "the real single-turn task anchor is preserved");
    assert.ok(sent.some((message) => message.tool_call_id === "call-11"),
      "the newest complete tool exchange is preserved");
    assert.ok(!sent.some((message) => message.tool_call_id === "call-0"),
      "the oldest complete tool exchange is evicted");
    const knownIds = new Set(sent.flatMap(toolsOf));
    for (const message of sent) {
      if (message.role === "tool") {
        assert.equal(typeof message.tool_call_id, "string");
        assert.ok(knownIds.has(message.tool_call_id as string), "every kept tool result keeps its assistant call");
      }
    }
  } finally { await g.close(); }
});

test("a large registered image fits the gateway budget and reaches the streamer", async () => {
  const root = await mkdtemp(join(tmpdir(), "gateway-vision-budget-"));
  const png = Buffer.concat([
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
    Buffer.alloc(300_000),
  ]);
  await writeFile(join(root, "large.png"), png);
  const marker = await registerVisionImage(join(root, "large.png"));
  assert.ok(marker);
  const { calls, streamer } = fakeStreamer(answer());
  const controller = new AbortController();
  const token = "tokentokentokentokentoken";
  const gateway = prepareModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, undefined,
    token, undefined, true, undefined, { modelContextTokens: 131_072, outputReserveTokens: 32_768 });
  const server = createServer((request, response) => { void gateway.handle(request, response); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-flash",
        messages: [
          { role: "user", content: "Describe the figure." },
          { role: "assistant", content: "", tool_calls: [
            { id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } },
          ] },
          { role: "tool", tool_call_id: "c1", content: `The figure is attached.\n${marker}` },
        ],
      }),
    });
    assert.equal(response.status, 200, "a 300 KB image must not be rejected as 100k text tokens");
    await response.text();
    assert.equal(calls.length, 1);
    const history = calls[0]!.history as Array<{ role: string; content: unknown }>;
    const imageMessage = history.at(-1)!;
    const parts = imageMessage.content as Array<{ type: string; image_url?: { url?: string } }>;
    const image = parts.find((part) => part.type === "image_url");
    assert.ok(image?.image_url?.url?.startsWith("data:image/png;base64,"), "the registered image reaches the streamer");
    assert.ok((image?.image_url?.url?.length ?? 0) > 300_000, "the full image payload is preserved");
  } finally {
    server.close();
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});

test("evicting an over-budget history keeps the real task anchor when a registered image is attached", async () => {
  const root = await mkdtemp(join(tmpdir(), "gateway-vision-anchor-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await writeFile(join(root, "small.png"), png);
  const marker = await registerVisionImage(join(root, "small.png"));
  assert.ok(marker);
  const { calls, streamer } = fakeStreamer(answer());
  const controller = new AbortController();
  const token = "tokentokentokentokentoken";
  const gateway = prepareModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, undefined,
    token, undefined, true, undefined, { modelContextTokens: 3_000, outputReserveTokens: 200 });
  const server = createServer((request, response) => { void gateway.handle(request, response); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const task = "TASK: keep this real request\n" + "t".repeat(200);
  const exchanges = Array.from({ length: 20 }, (_, index) => [
    {
      role: "assistant", content: "calling",
      tool_calls: [{ id: `call-${index}`, type: "function", function: { name: "echo", arguments: "{}" } }],
    },
    {
      role: "tool", tool_call_id: `call-${index}`,
      content: index === 19 ? `tool result ${index} ${marker} ` + "r".repeat(400) : `tool result ${index} ` + "r".repeat(400),
    },
  ]).flat();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: task }, ...exchanges] }),
    });
    assert.equal(response.status, 200, "the history must degrade instead of rejecting");
    await response.text();
    assert.equal(calls.length, 1);
    const sent = calls[0]!.history as Array<Record<string, unknown>>;
    assert.ok(sent.some((message) => message.role === "user" && message.content === task),
      "the real task anchor is not displaced by the gateway's synthetic image attachment");
    assert.ok(sent.some((message) => message.tool_call_id === "call-19"), "the newest exchange is kept");
    assert.ok(!sent.some((message) => message.tool_call_id === "call-0"), "old exchanges are evicted");
    assert.ok(sent.some((message) => Array.isArray(message.content)
      && message.content.some((part: { type?: string }) => part.type === "image_url")),
    "the synthetic image attachment is still delivered");
  } finally {
    server.close();
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});

test("evicting an over-budget history with a registered image and live review feedback keeps the real task anchor", async () => {
  const root = await mkdtemp(join(tmpdir(), "gateway-vision-anchor-feedback-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await writeFile(join(root, "small.png"), png);
  const marker = await registerVisionImage(join(root, "small.png"));
  assert.ok(marker);
  const { calls, streamer } = fakeStreamer(answer());
  const controller = new AbortController();
  const token = "tokentokentokentokentoken";
  const feedback = "Audit audit-task-1:\nReviewer findings: inspect the attached image.";
  const gateway = prepareModelGateway(ENDPOINT, POLICY, controller.signal, streamer, undefined, {
    progress() {},
    takeReviewFeedback: () => feedback,
  }, token, undefined, true, undefined, { modelContextTokens: 3_000, outputReserveTokens: 200 });
  const server = createServer((request, response) => { void gateway.handle(request, response); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const task = "TASK: keep this real request\n" + "t".repeat(200);
  const exchanges = Array.from({ length: 20 }, (_, index) => [
    {
      role: "assistant", content: "calling",
      tool_calls: [{ id: `call-${index}`, type: "function", function: { name: "echo", arguments: "{}" } }],
    },
    {
      role: "tool", tool_call_id: `call-${index}`,
      content: index === 19 ? `tool result ${index} ${marker} ` + "r".repeat(400) : `tool result ${index} ` + "r".repeat(400),
    },
  ]).flat();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: task }, ...exchanges] }),
    });
    assert.equal(response.status, 200, "the history must degrade instead of rejecting");
    await response.text();
    assert.equal(calls.length, 1);
    const sent = calls[0]!.history as Array<Record<string, unknown>>;
    assert.ok(sent.some((message) => message.role === "user" && message.content === task),
      "the real task anchor is not displaced after review feedback rewrites the attachment");
    assert.ok(sent.some((message) => message.tool_call_id === "call-19"), "the newest exchange is kept");
    assert.ok(!sent.some((message) => message.tool_call_id === "call-0"), "old exchanges are evicted");
    const attachment = sent.find((message) => Array.isArray(message.content)
      && message.content.some((part: { type?: string }) => part.type === "image_url"));
    assert.ok(attachment, "the synthetic image attachment is still delivered");
    const parts = attachment!.content as Array<{ type?: string; text?: string }>;
    assert.ok(parts.some((part) => part.type === "text" && part.text === feedback),
      "the live review feedback stays attached to the image message");
  } finally {
    server.close();
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});

test("an over-budget single-turn task with a trailing steer keeps the task history and the steer", async () => {
  const { calls, streamer } = fakeStreamer(answer());
  const steer = "Focus on the second file instead.";
  const g = await gatewayWithBudget(streamer, { modelContextTokens: 1_400, outputReserveTokens: 200 }, {
    progress() {},
    steerHistory: () => [{ id: "steer-1", content: steer }],
  });
  const task = "TASK: keep this request\n" + "t".repeat(200);
  const exchanges = Array.from({ length: 12 }, (_, index) => [
    {
      role: "assistant", content: "calling",
      tool_calls: [{ id: `call-${index}`, type: "function", function: { name: "echo", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: `call-${index}`, content: `tool result ${index} ` + "r".repeat(400) },
  ]).flat();
  const messages = [{ role: "user", content: task }, ...exchanges];
  try {
    const response = await post(g, { stream: false, messages });
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    const sent = calls[0]!.history as Array<Record<string, unknown>>;
    assert.ok(sent.length < messages.length, "old complete tool exchanges are evicted");
    assert.ok(sent.some((message) => message.role === "user" && message.content === task),
      "the real task anchor is not displaced by the trailing steer");
    assert.ok(sent.some((message) => message.role === "user" && message.content === steer),
      "the trailing steer is still delivered");
    assert.ok(sent.some((message) => message.tool_call_id === "call-11"),
      "the newest tool evidence is preserved alongside the task and steer");
    assert.ok(!sent.some((message) => message.tool_call_id === "call-0"),
      "the oldest complete tool exchange is evicted");
    const knownIds = new Set(sent.flatMap(toolsOf));
    for (const message of sent) {
      if (message.role === "tool") {
        assert.equal(typeof message.tool_call_id, "string");
        assert.ok(knownIds.has(message.tool_call_id as string), "every kept tool result keeps its assistant call");
      }
    }
  } finally { await g.close(); }
});
