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
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DurableContextStore } from "@sciencediscovery/context";
import { isDeferredToolName } from "@sciencediscovery/tools";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { capabilityObservationEvent } from "./capability-observations.js";
import { createHyperbotAgentFactory } from "./hyperbot-agent.js";
import { handleHyperbotModelGateway } from "./hyperbot-model-gateway.js";
import { prepareHyperbotTools } from "./hyperbot-tools.js";
import { createToolRegistry, startPluginScope, type NativeAgentOptions } from "../native-agent/index.js";
import { SessionStore } from "../store.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
const token = "science-hyperbot-fixture-token";

const unused = async (): Promise<never> => { throw new Error("this fixture only assembles tools"); };
const refuse = (): never => { throw new Error("this fixture only assembles tools"); };
const resource = { path: "format.md", kind: "reference" as const, size: 1, hash: "b".repeat(64) };
const labelSkill: NonNullable<NativeAgentOptions["skills"]>[number] = {
  id: "labels", version: "2", revision: 2, description: "Convert labels", content: "Convert the supplied labels.",
  hash: "a".repeat(64), resources: [resource],
  readResource: () => ({ ...resource, content: "format", revision: 2, skillId: "labels" }),
};
const creatorSkill: NonNullable<NativeAgentOptions["skills"]>[number] = {
  id: "skill-creator", version: "1", revision: 1, description: "Create skills", content: "Draft a skill.",
  hash: "c".repeat(64), resources: [], readResource: refuse,
};

/** Every gate the workspace tools and runtime plugins read, so one registry holds the whole product catalog.
 *  `web` off mirrors a Session whose connector list omits Web access. */
function fullOptions(workspaceRoot: string, web = true): NativeAgentOptions {
  return {
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: workspaceRoot },
    sessionId: "tool-docs", workspaceRoot,
    ...(web ? { enabledConnectorIds: ["web" as const], webFetch: unused, webSearch: unused } : { enabledConnectorIds: [] }),
    executePython: unused, executeShell: unused, readArtifact: unused,
    getFileProvenance: unused, listArtifacts: unused, declareArtifact: unused, materializeArtifact: unused,
    workspaceTransfers: { workspaces: () => [], start: unused, list: () => [], get: refuse, cancel: unused },
    remoteRunners: [{ runnerId: "remote", hostAlias: "host", list: unused, sync: unused }],
    npuBroker: { cancel: unused, get: unused, listWorkloads: unused, logs: unused, result: unused, submit: unused },
    queryGraph: unused, declareEvidence: unused, declareClaim: unused, reviewCheckpoint: unused,
    mcpReadiness: { summary: "", decide: unused, invoke: unused },
    sandboxNetwork: { request: unused }, directoryAccess: { request: unused }, directExecution: { request: unused, start: unused },
    runnerReadiness: { check: unused, wait: unused },
    timers: { create: unused, list: () => [], cancel: refuse },
    schedules: { create: unused, edit: unused, list: () => ({ schedules: [], total: 0 }), view: refuse },
    shellExecutions: { start: unused, wait: unused, list: () => [], get: unused, logs: unused, cancel: unused },
    environments: [],
    environmentManagement: { create: unused, delete: unused, install: unused, list: unused, setup: unused, uninstall: unused },
    artifactDownload: unused, paperExtractPdf: unused,
    proposeSkillLibraryUpdate: unused, publishSkillLibraryUpdate: unused, createSkill: unused, runSubagent: unused,
    planStore: { latest: async () => undefined, update: unused },
    evolve: { createEvolveRun: unused, getEvolveBudget: unused, getEvolveRun: unused, stopEvolveRun: unused },
    skills: [labelSkill, creatorSkill],
  };
}

/** The names the native executor would bind: the full allowed catalog, plus what a model request would carry. */
async function nativeNames(options: NativeAgentOptions, signal: AbortSignal) {
  const durable = new DurableContextStore({ history: options.gatewayHistory });
  const plugins = await startPluginScope(options, durable, signal);
  try {
    const registry = createToolRegistry(options, plugins, durable, { deferTool: isDeferredToolName });
    return { catalog: registry.catalogSpecs().map(spec => spec.name), visible: registry.visibleSpecs().map(spec => spec.name) };
  } finally {
    await plugins.dispose();
  }
}

async function hostCatalog(options: NativeAgentOptions, signal: AbortSignal, grants: readonly string[]) {
  const tools = await prepareHyperbotTools(options, signal, () => {}, undefined, new Set(grants));
  try {
    return { names: tools.catalog.map(spec => spec.name), prompt: tools.systemPrompt };
  } finally {
    await tools.dispose();
  }
}

/** Label -> tool names of the `### Hyperbot` ownership table in agent-backends.md. */
function hyperbotOwnershipRows(source: string): Map<string, string[]> {
  const lines = source.split("\n");
  const heading = lines.indexOf("### Hyperbot");
  assert.ok(heading >= 0, "agent-backends.md has a Hyperbot ownership section");
  const header = lines.findIndex((line, index) => index > heading && line.startsWith("|"));
  const rows = new Map<string, string[]>();
  for (let index = header + 2; index < lines.length && lines[index]?.startsWith("|"); index += 1) {
    const cells = (lines[index] ?? "").split("|").slice(1, -1).map(cell => cell.trim());
    rows.set(cells[0] ?? "", [...(cells[1] ?? "").matchAll(/`([^`]+)`/gu)].map(match => match[1] ?? ""));
  }
  return rows;
}

const OWNERSHIP_ROWS = {
  en: { web: "Web", planning: "Planning", delegation: "Delegation", visibility: "Visibility",
    catalog: "Product tools dropped or renamed in the host catalog" },
  zh: { web: "网页", planning: "计划", delegation: "委派", visibility: "工具可见性",
    catalog: "主机目录去掉或改名的产品工具" },
} as const;

/** The product web tools each Bot grant leaves in the host catalog. */
const GRANT_MATRIX = [
  { grants: [], web: ["web_fetch", "web_search"] },
  { grants: ["web_search"], web: ["web_fetch"] },
  { grants: ["fetch_webpage"], web: ["web_search"] },
  { grants: ["web_search", "fetch_webpage"], web: [] },
] as const;
const productWebTools = (names: readonly string[]) => names.filter(name => name === "web_search" || name === "web_fetch").sort();

test("Hyperbot ownership docs match the product tools each Bot grant submits", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-ownership-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const options = fullOptions(root);
  const signal = new AbortController().signal;
  const native = await nativeNames(options, signal);
  // list_specialists is a compact-Hyperbot task surface tool; it is still a product tool, not a renamed native one.
  const product = new Set([...native.catalog, "list_specialists"]);
  const catalogs: Awaited<ReturnType<typeof hostCatalog>>[] = [];
  for (const { grants, web } of GRANT_MATRIX) {
    const catalog = await hostCatalog(options, signal, grants);
    catalogs.push(catalog);
    // Each native grant replaces exactly its product counterpart; the rest stay.
    assert.deepEqual(productWebTools(catalog.names), [...web], `grants [${grants.join(", ")}]`);
    assert.ok(catalog.names.includes("update_plan"));
    assert.ok(catalog.names.includes("task"));
    assert.match(catalog.prompt, /Use the platform task tool to delegate/);
    assert.match(catalog.prompt, /Hyperbot's tool_search/);
    if (grants.length === 2) {
      assert.match(catalog.prompt, /Use Hyperbot's web_search/);
      assert.match(catalog.prompt, /Use fetch_webpage for public page text/);
    }
  }
  // Product web tools need session Web access: no Bot grant brings them back.
  for (const grants of [[], ["web_search", "fetch_webpage"]]) {
    assert.deepEqual(productWebTools((await hostCatalog(fullOptions(root, false), signal, grants)).names), [],
      "no product web tool without session Web access");
  }
  const submitted = new Set(catalogs.flatMap(catalog => catalog.names));
  const dropped = native.catalog.filter(name => !submitted.has(name));
  const conditional = native.catalog.filter(name => submitted.has(name) && !catalogs.every(catalog => catalog.names.includes(name)));
  const renamed = [...submitted].filter(name => !product.has(name));
  assert.ok(native.visible.includes("tool_search") && !submitted.has("tool_search"), "SD's tool_search stays out of the host catalog");
  // One class at a time, so a tool that moves between classes fails here instead of hiding in a union.
  assert.deepEqual(dropped.sort(), ["read_artifact", "read_skill", "read_skill_resource"]);
  assert.deepEqual(conditional.sort(), ["web_fetch", "web_search"]);
  assert.deepEqual(renamed, ["read_project_artifact"]);
  const documented = [...dropped, ...conditional, ...renamed, "tool_search"].sort();

  for (const language of ["en", "zh"] as const) {
    const source = await readFile(new URL(`../../../../docs/${language}/reference/agent-backends.md`, import.meta.url), "utf8");
    const rows = hyperbotOwnershipRows(source);
    const labels = OWNERSHIP_ROWS[language];
    assert.deepEqual([...(rows.get(labels.web) ?? [])].sort(), ["fetch_webpage", "web_search"], `${language}: web row`);
    assert.deepEqual(rows.get(labels.planning), ["update_plan"], `${language}: planning row`);
    const delegation = rows.get(labels.delegation) ?? [];
    assert.ok(delegation.includes("task"), `${language}: delegation row keeps the product task tool`);
    assert.deepEqual(delegation.filter(name => name !== "task" && product.has(name)), [], `${language}: delegation row claims no other product tool`);
    assert.deepEqual(rows.get(labels.visibility), ["tool_search"], `${language}: visibility row`);
    assert.deepEqual([...(rows.get(labels.catalog) ?? [])].sort(), documented, `${language}: host catalog row`);
  }
});

test("the builtin tool reference names only tools the product registry can produce", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-tool-reference-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const native = await nativeNames(fullOptions(root), new AbortController().signal);
  const host = await hostCatalog(fullOptions(root), new AbortController().signal, []);
  const produced = new Set([...native.catalog, ...native.visible, ...host.names]);
  const documented: Record<string, string[]> = {};
  for (const language of ["en", "zh"]) {
    const source = await readFile(new URL(`../../../../docs/${language}/reference/builtin-tools.md`, import.meta.url), "utf8");
    const names = new Set<string>();
    for (const line of source.split("\n")) {
      if (!line.startsWith("|")) continue;
      for (const match of (line.split("|")[1] ?? "").matchAll(/`([^`]+)`/gu)) names.add(match[1] ?? "");
    }
    documented[language] = [...names].sort();
    for (const name of names) {
      assert.ok(produced.has(name), `${language}: ${name} is documented but the registry cannot produce it`);
    }
  }
  assert.deepEqual(documented.zh, documented.en, "both languages list the same tools");
});

test("a gateway run's model input metrics can be read back from its persisted run events", async context => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-hyperbot-run-metrics-"));
  const workspaceRoot = join(dataDir, "workspace");
  await mkdir(workspaceRoot);
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new SessionStore(dataDir);
  await store.load();
  const project = await store.createProject("Metrics");
  const session = await store.createSession(project.id, "Metrics", {}, {}, { allowUnconfiguredModel: true });
  const run = await store.createSessionRun({
    sessionId: session.id, prompt: "Measure", settingsSnapshot: store.getSessionSettings(session.id).effective,
  });
  const gatewayToken = "science-hyperbot-model-fixture-token";
  let base: URL;
  let externalId = "";
  let state = "queued";
  let sent: { tools: Array<{ name: string; description: string; parameters: unknown }>; systemPrompt: string } | undefined;
  const execution = () => ({
    externalId, run: { id: "host-run", state, output: state === "succeeded" ? "Measured." : null },
  });
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", base);
      if (await handleHyperbotModelGateway(request, response, url)) return;
      if (url.pathname === "/provider/chat/completions") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Measured." } }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else if (url.pathname === "/v1/host-executions") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const submission = JSON.parse(Buffer.concat(chunks).toString());
        ({ externalId } = submission);
        // Stand in for Hyperbot: one model request that offers the whole submitted catalog.
        sent = {
          systemPrompt: submission.context.protectedInstructions,
          tools: submission.tools.map((tool: { name: string; description: string; parameters: unknown }) => ({
            name: tool.name, description: tool.description, parameters: tool.parameters,
          })),
        };
        const modelRequest = await fetch(new URL(`/internal/hyperbot-model/${externalId}/v1/chat/completions`, base), {
          method: "POST",
          headers: { authorization: `Bearer ${gatewayToken}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "fixture",
            messages: [{ role: "system", content: sent.systemPrompt }, { role: "user", content: submission.input }],
            tools: sent.tools.map(tool => ({ type: "function", function: tool })),
            stream: true,
          }),
          signal: AbortSignal.timeout(6000),
        });
        assert.equal(modelRequest.status, 200);
        await modelRequest.text();
        state = "succeeded";
        response.writeHead(202).end(JSON.stringify(execution()));
      } else if (url.pathname.endsWith("/events")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`id: 1\ndata: ${JSON.stringify({ id: 1, runId: "host-run", attempt: 0, type: "run.state_changed", state })}\n\n`);
      } else {
        response.end(JSON.stringify(execution()));
      }
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  try {
    const handle = createHyperbotAgentFactory({
      url: base, token, modelRoute: "science-gateway", mode: "gateway", gatewayToken,
      toolCatalog: { id: "science-tools", version: "1" },
    })({
      config: { baseUrl: new URL("provider", base).href, model: "fixture", dataDir },
      enabledConnectorIds: [], sessionId: session.id, workspaceRoot, runTimeoutMs: 8000,
      versioning: { agentId: "main", trajectoryId: "trajectory", requestExecutionId: "execution" },
      executePython: unused, executeShell: unused, skills: [labelSkill],
    });
    const pending: Array<Promise<unknown>> = [];
    handle.subscribe(event => {
      const observation = capabilityObservationEvent(event, "main");
      if (observation) pending.push(store.appendSessionRunEvent(session.id, run.id, observation));
    });
    await handle.execute("Measure the run.");
    await Promise.all(pending);

    assert.ok(sent, "the run submitted a host catalog and one model request");
    const reloaded = new SessionStore(dataDir);
    await reloaded.load();
    const records = await reloaded.listSessionRunEvents(session.id, run.id);
    const inputs = records.flatMap(record => record.event.type === "model.input" ? [record.event] : []);
    assert.equal(inputs.length, 1, "one model request, one persisted measurement");
    const [input] = inputs;
    assert.equal(input?.agentId, "main");
    assert.equal(input?.metrics.selectedSkillCount, 1);
    assert.equal(input?.metrics.visibleToolCount, sent.tools.length);
    assert.equal(input?.metrics.deferredToolCount, 0, "this request offered the whole catalog");
    assert.equal(input?.metrics.systemPromptBytes, Buffer.byteLength(sent.systemPrompt, "utf8"));
    assert.equal(input?.metrics.toolsSchemaBytes, Buffer.byteLength(JSON.stringify(sent.tools), "utf8"));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("live catalog keeps only core and prompt-named tools eager, and Hyperbot omits search hints for mounted MCP tools", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-tool-visibility-audit-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const options: NativeAgentOptions = {
    ...fullOptions(root),
    mcpTools: [{
      name: "mcp__pubmed__search", displayName: "PubMed", sourceId: "pubmed", toolId: "search",
      description: "Search biomedical literature.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      routing: { keywords: ["PubMed"], mode: "prefer", priority: 90 },
      execute: unused,
    }],
  };
  const signal = new AbortController().signal;
  const native = await nativeNames(options, signal);
  const allowedEager = new Set([
    "declare_artifact", "edit_file", "list_artifacts", "list_files",
    "read_artifact", "read_file", "read_tool_output", "run_shell",
    "task", "tool_search", "update_plan", "web_fetch", "web_search", "write_file",
  ]);
  const unexpectedEager = native.visible.filter(name => !allowedEager.has(name)).sort();
  assert.deepEqual(unexpectedEager, [], `unexpected eager non-core tools: ${unexpectedEager.join(", ")}`);
  assert.ok(native.catalog.includes("request_directory_access"), "request_directory_access is registered in full catalog");
  assert.equal(native.visible.includes("request_directory_access"), false, "request_directory_access stays deferred");
  assert.equal(native.catalog.includes("idea_tree_finalize"), false, "legacy idea_tree_finalize is absent from live chat catalog");

  const host = await hostCatalog(options, signal, []);
  assert.match(host.prompt, /Preferred operation for .*: pubmed\.search \(direct tool: mcp__pubmed__search via tool_search\)\./u);
  assert.doesNotMatch(host.prompt, /use `tool_search` to fetch `mcp__pubmed__search`/);
  assert.doesNotMatch(host.prompt, /prefer that MCP tool/);
});

test("Hyperbot run_shell advertises local GitHub credential and network state", async t => {
  const root = await mkdtemp(join(tmpdir(), "github-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prepared = await prepareHyperbotTools({
    ...fullOptions(root), githubShell: {
      status: () => ({ tokenConfigured: true, apiAllowed: false }),
      capability: unused, operation: refuse,
    },
  }, new AbortController().signal, () => {});
  try {
    const shell = prepared.catalog.find(tool => tool.name === "run_shell");
    assert.match(shell?.description ?? "", /Settings read token configured, API network restricted/);
    assert.match(JSON.stringify(shell?.parameters), /github_credentials/);
  } finally {
    await prepared.dispose();
  }
});
