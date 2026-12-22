// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { builtinMcpSourcePlugins } from "../../packages/mcp-sources/src/plugin.js";
import type { SessionRunEvent } from "../../packages/schema/src/index.js";
import { nativeArtifactFixture } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

type ToolMessage = { role: string; tool_call_id?: string; content: string };
type Item = { capabilityId?: string; id?: string; name?: string; credential?: string };
type Result = {
  action?: string;
  available?: boolean;
  capabilityId?: string;
  current?: Record<string, unknown>;
  diagnosis?: { code: string; capabilityIds: string[] };
  error?: string;
  items?: Item[];
  nextCursor?: string;
  status?: string;
  total?: number;
  unsupportedReason?: string;
};

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const f = await nativeArtifactFixture(t, {}, undefined, {
    disabledConnectorPlugins: builtinMcpSourcePlugins.map(plugin => plugin.manifest.id),
  });
  const scope = "/api/sessions/" + f.sessionId;
  const cards = async () => (await json<{ items: unknown[] }>(await f.api.request(scope + "/configuration-requests"))).items;
  const settings = () => f.api.request(scope + "/settings").then(response => json<{ effective: { modelId: string }; overrides: Record<string, unknown> }>(response));
  const call = async (args: Record<string, unknown>): Promise<Result> => {
    const id = randomUUID();
    f.planned.push({ name: "configuration", arguments: args, id });
    const run = await f.settle(await f.start("Review only the requested calibration settings and report the available choice."));
    assert.equal(run.status, "completed", run.error ?? "The owned discovery request did not complete");
    const events = await json<SessionRunEvent[]>(await f.api.request(scope + "/runs/" + run.id + "/events"));
    assert.equal(events.filter(row => row.event.type === "tool.completed" && row.event.trace?.name === "configuration").length, 1);
    const messages = f.modelRequests.at(-1)?.messages as ToolMessage[];
    const records = messages.filter(row => row.role === "tool" && row.tool_call_id === id);
    assert.equal(records.length, 1);
    const text = await modelToolText(records[0]!.content);
    try {
      return JSON.parse(text) as Result;
    } catch (error) {
      throw new Error(`Expected JSON configuration receipt: ${text}`, { cause: error });
    }
  };
  const overview = (limit: number, cursor?: string) => call({ action: "search", query: "settings", limit, ...(cursor ? { cursor } : {}) });
  return { ...f, call, cards, overview, scope, settings };
}

test("Swarm receives a stable first and second page of the capability catalog without creating a configuration request", async t => {
  const f = await setup(t);
  const before = await f.settings();
  const first = await f.overview(3);
  assert.equal(first.items?.length, 3);
  assert.ok(first.nextCursor && (first.total ?? 0) > 6);
  const second = await f.overview(3, first.nextCursor);
  assert.equal(second.total, first.total);
  assert.equal(second.items?.length, 3);
  const joined = [...first.items!, ...second.items!].map(row => row.capabilityId);
  assert.equal(new Set(joined).size, 6);
  assert.deepEqual((await f.overview(6)).items?.map(row => row.capabilityId), joined);
  assert.deepEqual(await f.cards(), []);
  assert.deepEqual(await f.settings(), before);
});

test("Swarm can reuse a valid configuration cursor after the same cursor is rejected for a different query", async t => {
  const f = await setup(t);
  const first = await f.overview(1);
  assert.ok(first.nextCursor);
  const wrong = await f.call({ action: "search", query: "timeouts", cursor: first.nextCursor, limit: 1 });
  assert.equal(wrong.error, "INVALID_CONFIGURATION_INPUT");
  assert.equal(wrong.items, undefined);
  const continued = await f.overview(1, first.nextCursor);
  assert.equal(continued.items?.length, 1);
  assert.notEqual(continued.items?.[0]?.capabilityId, first.items?.[0]?.capabilityId);
  assert.deepEqual(await f.cards(), []);
});

test("an unknown structured diagnostic returns no configuration remedies to the Swarm model", async t => {
  const f = await setup(t);
  const result = await f.call({ action: "search", diagnosticCode: "OWNED_UNKNOWN_CALIBRATION_STATUS" });
  assert.equal(result.action, "search");
  assert.deepEqual(result.items, []);
  assert.equal(result.total, 0);
  assert.deepEqual(result.diagnosis?.capabilityIds, []);
  assert.equal(result.diagnosis?.code, "OWNED_UNKNOWN_CALIBRATION_STATUS");
  assert.deepEqual(await f.cards(), []);
});

test("Swarm can search for the model selection capability with a trimmed multilingual query", async t => {
  const f = await setup(t);
  const results = await f.call({ action: "search", query: "  模型 切换  ", limit: 10 });
  assert.equal(results.error, undefined);
  assert.ok(results.items?.some(item => item.capabilityId === "model.select"), JSON.stringify(results));
  assert.deepEqual(await f.cards(), []);
});

test("Swarm model description projects the selected API identity without its saved credential or a sibling profile", async t => {
  const f = await setup(t);
  const chosen = await json<{ id: string }>(await f.api.json("/api/models", {
    name: "Calibration identity A", model: "calibration-profile-a", baseUrl: f.modelUrl,
    apiProtocol: "openai-chat-completions", apiToken: "owned-never-in-discovery-a",
  }, "POST"), 201);
  const other = await json<{ id: string }>(await f.api.json("/api/models", {
    name: "Calibration identity B", model: "calibration-profile-b", baseUrl: f.modelUrl,
    apiProtocol: "openai-chat-completions", apiToken: "owned-never-in-discovery-b",
  }, "POST"), 201);
  const description = await f.call({ action: "describe", capabilityId: "model.api_identity", targetId: chosen.id });
  assert.equal(description.total, 1);
  assert.equal(description.items?.[0]?.id, chosen.id);
  assert.equal(description.current?.apiModel, "calibration-profile-a");
  assert.equal(description.current?.credential, "provided");
  assert.equal(description.current?.modelId, chosen.id);
  assert.ok(!JSON.stringify(description).includes(other.id));
  assert.doesNotMatch(JSON.stringify(description), /owned-never-in-discovery/u);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm description of a missing installed model returns a resource error without substituting a default", async t => {
  const f = await setup(t);
  assert.ok((await f.settings()).effective.modelId);
  const result = await f.call({ action: "describe", capabilityId: "model.api_identity", targetId: randomUUID() });
  assert.equal(result.error, "CONFIGURATION_RESOURCE_UNAVAILABLE");
  assert.equal(result.current, undefined);
  assert.equal(result.items, undefined);
  assert.deepEqual(await f.cards(), []);
});

test("the connector catalog identifies absence of ready resources without admitting a Swarm configuration card", async t => {
  const f = await setup(t);
  const result = await f.call({ action: "describe", capabilityId: "connector.enable" });
  assert.equal(result.available, false);
  assert.equal(result.unsupportedReason, "NO_READY_CONFIGURABLE_CONNECTOR");
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.current?.runtimeEnabled, { count: 0, ids: [], hasMore: false });
  assert.deepEqual(await f.cards(), []);
});

test("proposing the already effective model gives Swarm a terminal no-change receipt without a pending card", async t => {
  const f = await setup(t);
  const before = await f.settings();
  const modelId = before.effective.modelId;
  assert.ok(modelId);
  const result = await f.call({ action: "propose", capabilityId: "model.select", values: { modelId } });
  assert.equal(result.status, "already_effective");
  assert.equal(result.error, undefined);
  assert.deepEqual(await f.cards(), []);
  assert.deepEqual(await f.settings(), before);
});

test("Swarm settings discovery keeps session and project inheritance sources separate", async t => {
  const f = await setup(t);
  const before = await f.settings();
  const projectPath = "/api/projects/" + f.project.id + "/settings";
  await json(await f.api.json(projectPath, { semanticReviewEnabled: false }, "PUT"));
  await json(await f.api.json(f.scope + "/settings", { modelId: before.effective.modelId, enabledConnectorIds: [] }, "PUT"));
  const configured = await f.settings();
  const project = await json<{ overrides: Record<string, unknown> }>(await f.api.request(projectPath));
  assert.equal(configured.overrides.modelId, before.effective.modelId);
  assert.equal(project.overrides.semanticReviewEnabled, false);
  const result = await f.call({ action: "describe", capabilityId: "settings.inherit" });
  assert.deepEqual(result.current?.sessionExplicitFields, ["modelId", "enabledConnectorIds"]);
  assert.deepEqual((result.current?.projectExplicitFields as string[]).slice().sort(), Object.keys(project.overrides).sort());
  assert.deepEqual(await f.settings(), configured);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm describes the disabled local memory gate without claiming the backing service has been checked", async t => {
  const f = await setup(t);
  await json(await f.api.json("/api/memory/settings", { enabled: false }, "PUT"));
  const result = await f.call({ action: "describe", capabilityId: "memory.enable" });
  assert.deepEqual(result.current, { enabled: false, backend: "local", readinessVerified: false });
  assert.deepEqual(await f.cards(), []);
});

test("the Swarm timeout catalog reads a saved unlimited turn together with independent finite timeouts after restart", async t => {
  const f = await setup(t);
  const path = "/api/timeout-settings";
  const current = await json<Record<string, unknown>>(await f.api.request(path));
  const saved = await json<Record<string, unknown>>(await f.api.json(path, {
    ...current, gatewayTurnTimeoutMs: 0, gatewayIdleTimeoutMs: 55_000, runnerExecTimeoutMs: 85_000,
  }, "PUT"));
  await f.api.stop();
  await f.api.start();
  const result = await f.call({ action: "describe", capabilityId: "timeouts.configure" });
  assert.equal(saved.gatewayTurnTimeoutMs, 0);
  assert.equal(saved.gatewayIdleTimeoutMs, 55_000);
  assert.equal(saved.runnerExecTimeoutMs, 85_000);
  assert.deepEqual(result.current, saved);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm presents the independent workspace file, request and concurrency quota settings without starting an upload", async t => {
  const f = await setup(t);
  const path = "/api/quota-settings";
  const current = await json<Record<string, unknown>>(await f.api.request(path));
  const saved = await json<Record<string, unknown>>(await f.api.json(path, {
    ...current, uploadMaxFileBytes: 2048, uploadMaxRequestBytes: 19_000, maxConcurrentSubagents: 3,
  }, "PUT"));
  const result = await f.call({ action: "describe", capabilityId: "quotas.configure" });
  assert.equal(saved.uploadMaxFileBytes, 2048);
  assert.equal(saved.uploadMaxRequestBytes, 19_000);
  assert.equal(saved.maxConcurrentSubagents, 3);
  assert.deepEqual(result.current, saved);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm sees the saved Idea Tree selection and limits while the custom authoring prompt stays out of the settings catalog", async t => {
  const f = await setup(t);
  const values = {
    templateId: "scientific-hypothesis-general/v1",
    explorationIntensity: "deep",
    scoreDirection: "minimize",
    maxDepth: 7,
    maxNodes: 395,
  };
  const internalPrompt = "Internal calibration ranking criteria for the configured design step.";
  await json(await f.api.json("/api/settings/idea-tree", { ...values, designSystemPrompt: internalPrompt }, "PUT"));
  const result = await f.call({ action: "describe", capabilityId: "idea_tree.configure" });
  assert.deepEqual(result.current, values);
  assert.ok(!JSON.stringify(result).includes(internalPrompt));
  assert.deepEqual(await f.cards(), []);
});

test("the Swarm environment catalog reflects independently selected conda and pip presets without resolving an install", async t => {
  const f = await setup(t);
  const values = { condaSource: "ustc", pipSource: "huawei" };
  await json(await f.api.json("/api/environment-source-settings", values, "PUT"));
  const result = await f.call({ action: "describe", capabilityId: "environment.sources" });
  assert.deepEqual(result.current, values);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm distinguishes an explicitly empty session Runner allocation from the project's choices", async t => {
  const f = await setup(t);
  const initial = await f.call({ action: "describe", capabilityId: "runner.assign" });
  assert.equal(initial.current?.selectionMode, "inherit");
  await json(await f.api.json(f.scope, { runnerIds: [] }, "PATCH"));
  const result = await f.call({ action: "describe", capabilityId: "runner.assign" });
  assert.equal(result.current?.selectionMode, "selected");
  assert.deepEqual(result.current?.effectiveRunnerIds, { count: 0, ids: [], hasMore: false });
  assert.deepEqual(result.current?.projectRunnerIds, initial.current?.projectRunnerIds);
  assert.equal(result.current?.catalogIsLiveConnectivityCheck, false);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm describes a disabled MCP server by name and transport without projecting its private endpoint path", async t => {
  const f = await setup(t);
  const privatePath = "owned-calibration-endpoint-not-in-catalog";
  const server = await json<{ id: string }>(await f.api.json("/api/mcp/servers", {
    name: "Owned θ instrument", transport: "http", enabled: false,
    url: "http://127.0.0.1:1/" + privatePath, timeoutSeconds: 9,
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "mcp.metadata", targetId: server.id });
  assert.deepEqual(result.current, { serverId: server.id, name: "Owned θ instrument", transport: "http", enabled: false, noRefreshOrNetwork: true });
  assert.ok(!JSON.stringify(result).includes(privatePath));
  assert.deepEqual(await f.cards(), []);
});

test("the Swarm MCP timeout description exposes the selected server's saved seconds separately from its availability", async t => {
  const f = await setup(t);
  const target = await json<{ id: string }>(await f.api.json("/api/mcp/servers", {
    name: "Owned timeout instrument", enabled: false, url: "http://127.0.0.1:1/calibration", timeoutSeconds: 19,
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "mcp.timeout", targetId: target.id });
  assert.equal(result.current?.timeoutSeconds, 19);
  assert.equal(result.current?.serverId, target.id);
  assert.equal(result.current?.noRefreshOrNetwork, true);
  assert.equal(result.items?.length, 1);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm discovers the saved session Reviewer policy separately from the disabled deployment gate", async t => {
  const f = await setup(t);
  await json(await f.api.json("/api/reviewer-specialist/settings", { enabled: false }, "PUT"));
  await json(await f.api.json(f.scope + "/reviewer-specialist/settings", { level: "deep", automaticReviewEnabled: true }, "PUT"));
  const result = await f.call({ action: "describe", capabilityId: "review.configure" });
  assert.equal(result.current?.reviewerGloballyEnabled, false);
  assert.equal(result.current?.automaticReviewEnabled, true);
  assert.equal(result.current?.level, "deep");
  assert.deepEqual(await f.cards(), []);
});

test("Swarm provider discovery reports the selected connection and child count without printing the shared endpoint or key", async t => {
  const f = await setup(t);
  const marker = "owned-config-provider-endpoint";
  const provider = await json<{ id: string }>(await f.api.json("/api/providers", {
    name: "Owned calibration provider", baseUrl: "http://127.0.0.1:1/" + marker,
    apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-config-provider-secret",
  }, "POST"), 201);
  for (const name of ["control-sample", "verification-sample"]) {
    await json(await f.api.json("/api/providers/" + provider.id + "/models", {
      label: name, model: name, setGlobalDefault: false,
    }, "POST"), 201);
  }
  const result = await f.call({ action: "describe", capabilityId: "provider.connection", targetId: provider.id });
  assert.equal(result.current?.providerId, provider.id);
  assert.equal(result.current?.apiProtocol, "openai-chat-completions");
  assert.equal(result.current?.childModelCount, 2);
  assert.equal(result.current?.independentDestinationConfirmation, true);
  assert.doesNotMatch(JSON.stringify(result), /owned-config-provider-(endpoint|secret)/u);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm MCP environment discovery shows a limited set of variable names without disclosing values or launching stdio", async t => {
  const f = await setup(t);
  const variables = Object.fromEntries(Array.from({ length: 7 }, (_, index) => ["CALIBRATION_" + index, "owned-hidden-env-" + index]));
  const source = await json<{ id: string }>(await f.api.json("/api/mcp/servers", {
    name: "Owned local instrument", transport: "stdio", enabled: false,
    command: process.execPath, args: ["--version"], env: variables,
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "mcp.remove_env", targetId: source.id });
  assert.deepEqual(result.current?.variableNames, Object.keys(variables).slice(0, 5));
  assert.equal(result.current?.moreVariables, 2);
  assert.equal(result.current?.noValues, true);
  assert.equal(result.current?.noProcessOrNetwork, true);
  assert.doesNotMatch(JSON.stringify(result), /owned-hidden-env-/u);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm can inspect credential header names while their values and recipient path remain confined to the settings service", async t => {
  const f = await setup(t);
  const source = await json<{ id: string }>(await f.api.json("/api/mcp/servers", {
    name: "Owned measuring endpoint", transport: "http", enabled: false,
    url: "http://127.0.0.1:1/owned-hidden-recipient-path",
    headers: { Authorization: "Bearer owned-opaque-token", "X-Calibration": "owned-hidden-header" },
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "mcp.header_credential", targetId: source.id });
  assert.equal(result.current?.serverId, source.id);
  const names = result.current?.headerNames;
  assert.ok(Array.isArray(names));
  assert.ok(names.some(name => String(name).toLowerCase() === "authorization"));
  assert.equal(result.current?.independentRecipientConsent, true);
  assert.equal(result.current?.noProbe, true);
  assert.doesNotMatch(JSON.stringify(result), /owned-(opaque-token|hidden-recipient-path|hidden-header)/u);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm JSON preview settings report a project override and its inheritance by the current session", async t => {
  const f = await setup(t);
  const project = "/api/projects/" + f.project.id + "/settings";
  await json(await f.api.json(project, { plugins: { "artifact-json": { enabled: false } } }, "PUT"));
  const result = await f.call({ action: "describe", capabilityId: "plugin.json_viewer" });
  assert.equal(result.current?.installed, true);
  assert.deepEqual(result.current?.modes, { global: "inherit", project: "disabled", session: "inherit" });
  assert.deepEqual(result.current?.inherited, { global: true, project: true, session: false });
  assert.deepEqual(await f.cards(), []);
});

test("Swarm identifies the session's explicit empty connector selection independently of the project review override", async t => {
  const f = await setup(t);
  const project = `/api/projects/${f.project.id}/settings`;
  await json(await f.api.json(project, { semanticReviewEnabled: false }, "PUT"));
  await json(await f.api.json(f.scope + "/settings", { enabledConnectorIds: [] }, "PUT"));
  const result = await f.call({ action: "describe", capabilityId: "settings.inherit" });
  assert.ok((result.current?.sessionExplicitFields as string[]).includes("enabledConnectorIds"));
  assert.ok((result.current?.projectExplicitFields as string[]).includes("semanticReviewEnabled"));
  assert.ok(!(result.current?.sessionExplicitFields as string[]).includes("semanticReviewEnabled"));
  assert.deepEqual(await f.cards(), []);
});

test("the Swarm configuration catalog shows a named Skill Library even before its first version is published", async t => {
  const f = await setup(t);
  const library = await json<{ id: string }>(await f.api.json("/api/skill-libraries", {
    id: "unpublished-calibration", name: "Unpublished calibration procedures",
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "skill.select", targetId: library.id });
  assert.deepEqual(result.items, [{ id: library.id, kind: "library", name: "Unpublished calibration procedures", versionId: null, ready: false }]);
  assert.equal(result.total, 1);
  assert.deepEqual(await f.cards(), []);
});

test("the Swarm model can discover that its current profile offers no explicit thinking modes or effort levels", async t => {
  const f = await setup(t);
  const actual = await f.settings();
  await json(await f.api.json(`/api/models/${actual.effective.modelId}`, {
    name: "Calibrated standalone profile", model: "owned-native", baseUrl: f.modelUrl,
    apiProtocol: "openai-chat-completions", facts: { thinkingSupported: false },
  }, "PUT"));
  const result = await f.call({ action: "describe", capabilityId: "thinking.configure" });
  assert.equal(result.available, false);
  assert.equal(result.unsupportedReason, "MODEL_THINKING_UNSUPPORTED");
  assert.deepEqual(result.current?.supported, { modes: [], efforts: [] });
  assert.deepEqual(await f.cards(), []);
});

test("a display-proxy description projects the saved name and type without exposing the address or probing it", async t => {
  const f = await setup(t);
  const proxy = await json<{ id: string }>(await f.api.json("/api/proxy/servers", {
    name: "Instrument network relay", kind: "custom_url", url: "http://owned-ticket@127.0.0.1:1",
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "proxy.resources", targetId: proxy.id });
  assert.deepEqual(result.items, [{ id: proxy.id, kind: "custom_url", name: "Instrument network relay", hasUrl: true }]);
  assert.deepEqual(result.current, { supportedOperation: "rename", connectionVerified: false });
  assert.doesNotMatch(JSON.stringify(result), /owned-ticket|127\.0\.0\.1/u);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm sees an existing provider's explicit direct route and keeps its shared settings unchanged", async t => {
  const f = await setup(t);
  const provider = await json<{ id: string }>(await f.api.json("/api/providers", {
    name: "Direct calibration provider", apiProtocol: "openai-chat-completions", baseUrl: f.modelUrl,
    apiToken: "owned-direct-calibration-key", proxyPolicy: "none",
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "proxy.provider", targetId: provider.id });
  assert.deepEqual(result.items, [{ id: provider.id, name: "Direct calibration provider", proxyPolicy: "none", modelCount: 0, kind: "provider" }]);
  assert.doesNotMatch(JSON.stringify(result), /owned-direct-calibration-key/u);
  const saved = await json<{ providers: { id: string; proxyPolicy: string }[] }>(await f.api.request("/api/providers"));
  assert.equal(saved.providers.find(row => row.id === provider.id)?.proxyPolicy, "none");
  assert.deepEqual(await f.cards(), []);
});

test("Swarm describes the enabled Reviewer deployment gate independently of its current session preferences", async t => {
  const f = await setup(t);
  const gate = await json<Record<string, unknown>>(await f.api.json("/api/reviewer-specialist/settings", { enabled: true }, "PUT"));
  await json(await f.api.json(f.scope + "/reviewer-specialist/settings", { level: "deep", automaticReviewEnabled: false }, "PUT"));
  const result = await f.call({ action: "describe", capabilityId: "reviewer.enable" });
  assert.equal(gate.enabled, true);
  assert.deepEqual(result.current, gate);
  assert.deepEqual(await f.cards(), []);
});

test("Swarm deletion discovery reports the stored MCP transport and makes local cleanup distinct from remote revocation", async t => {
  const f = await setup(t);
  const created = await json<{ id: string }>(await f.api.json("/api/mcp/servers", {
    name: "Retired measurement service", transport: "sse", url: "http://127.0.0.1:1/calibration", enabled: false,
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "mcp.delete", targetId: created.id });
  assert.deepEqual(result.current, { serverId: created.id, name: "Retired measurement service", transport: "sse",
    deletesLocalCredentialsAndReferences: true, remoteRevocation: false, noAutomaticUndo: true });
  assert.ok((await json<{ id: string }[]>(await f.api.request("/api/mcp/servers"))).some(row => row.id === created.id));
  assert.deepEqual(await f.cards(), []);
});

test("Swarm header-removal discovery reports truncation and preserves the selected MCP server", async t => {
  const f = await setup(t);
  const headers = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`X-Lab-${index}`, `owned-calibration-value-${index}`]));
  const created = await json<{ id: string }>(await f.api.json("/api/mcp/servers", {
    name: "Instrument result service", transport: "http", url: "http://127.0.0.1:1/calibration", enabled: false, headers,
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "mcp.remove_header", targetId: created.id });
  assert.equal(result.current?.serverId, created.id);
  assert.deepEqual((result.current?.headerNames as string[]).map(name => name.toLowerCase()), Object.keys(headers).slice(0, 5).map(name => name.toLowerCase()));
  assert.equal(result.current?.moreHeaders, 1);
  assert.equal(result.current?.noRefreshOrNetwork, true);
  assert.doesNotMatch(JSON.stringify(result), /owned-calibration-value-/u);
  assert.deepEqual(await f.cards(), []);
});

test("a Swarm catalog inspection of a locally disabled stdio MCP server leaves re-enabling subject to a user decision", async t => {
  const f = await setup(t);
  const created = await json<{ id: string }>(await f.api.json("/api/mcp/servers", {
    name: "Offline instrument process", transport: "stdio", command: process.execPath, args: ["--version"], enabled: false,
  }, "POST"), 201);
  const result = await f.call({ action: "describe", capabilityId: "mcp.availability", targetId: created.id });
  assert.deepEqual(result.current, { serverId: created.id, name: "Offline instrument process", transport: "stdio", enabled: false,
    manualConfirmationRequired: true, noRefreshOrNetwork: true });
  assert.deepEqual(await f.cards(), []);
});

test("Swarm rejects a model-resource cursor when reused against the Skill Library resource inventory", async t => {
  const f = await setup(t);
  await json(await f.api.json("/api/models", {
    name: "Second calibration model", model: "calibration-second", baseUrl: f.modelUrl,
    apiProtocol: "openai-chat-completions", apiToken: "owned-second-calibration-model",
  }, "POST"), 201);
  const first = await f.call({ action: "describe", capabilityId: "model.select", limit: 1 });
  assert.ok(first.nextCursor);
  const wrong = await f.call({ action: "describe", capabilityId: "skill.select", cursor: first.nextCursor, limit: 1 });
  assert.equal(wrong.error, "INVALID_CONFIGURATION_INPUT");
  const next = await f.call({ action: "describe", capabilityId: "model.select", cursor: first.nextCursor, limit: 1 });
  assert.equal(next.total, first.total);
  assert.notEqual(next.items?.[0]?.id, first.items?.[0]?.id);
  assert.deepEqual(await f.cards(), []);
});
