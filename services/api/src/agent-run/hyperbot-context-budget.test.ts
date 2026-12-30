// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConservativeTokenEstimator, DurableContextStore, estimateModelInputTokens } from "@sciencediscovery/context";
import { listSubagentPresets } from "@sciencediscovery/orchestration";
import { CITATION_CHAIN_TOOL_NAMES, createWorkspaceTools } from "@sciencediscovery/workspace";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { CONFIGURATION_CONNECTOR_DISCOVERY_INSTRUCTIONS } from "../configuration/connector-directory.js";
import { measureModelInput } from "./capability-observations.js";
import { prepareHyperbotTools } from "./hyperbot-tools.js";
import { buildTools, createToolRegistry } from "../native-agent/index.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const unused = async (): Promise<never> => { throw new Error("fixture callback unused"); };
const refuse = (): never => { throw new Error("fixture callback unused"); };

/** Representative production workflow instructions from runs/index.ts. */
const workflowInstructions = [
  CONFIGURATION_CONNECTOR_DISCOVERY_INSTRUCTIONS,
  "For a requested team workflow, select only its needed profiles with the first task.workflow dispatch; repeat the declaration in an initial parallel batch. Follow the package descriptions. Availability does not activate a workflow, and ordinary standalone tasks do not need a team. Stages persist across continuations.",
].join("\n\n");

/** Native tools Hyperbot supplies alongside the product host catalog. */
const nativeModelTools = [
  {
    name: "web_search",
    description: "Search the public web for current information and return snippets with URLs.",
    parameters: { type: "object", properties: { query: { type: "string" }, count: { type: "integer" } }, required: ["query"] },
  },
  {
    name: "fetch_webpage",
    description: "Fetch and read the text of a public web page; continue partial results with read_tool_result.",
    parameters: { type: "object", properties: { url: { type: "string" }, result_id: { type: "string" }, offset: { type: "integer" } }, required: ["url"] },
  },
  {
    name: "read_tool_result",
    description: "Read a retained tool result page using result_id and next_offset.",
    parameters: { type: "object", properties: { result_id: { type: "string" }, offset: { type: "integer" } }, required: ["result_id"] },
  },
  {
    name: "read_skill",
    description: "Load Skill instructions or an attached resource by name and optional path.",
    parameters: { type: "object", properties: { name: { type: "string" }, path: { type: "string" } }, required: ["name"] },
  },
  {
    name: "search_skills",
    description: "Search available Skills by name or description.",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
];

/** Every deferred product tool named in prompt or visible schemas must carry a discovery cue. */
function assertDeferredToolMentionsDiscoverable(text: string, deferredNames: ReadonlySet<string>, label: string): void {
  for (const name of deferredNames) {
    const pattern = new RegExp(`\\b${name}\\b`, "gu");
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0;
      const contextWindow = text.slice(Math.max(0, index - 180), Math.min(text.length, index + name.length + 180));
      assert.match(contextWindow, /tool_search/u,
        `${label} names deferred tool ${name} without a nearby tool_search discovery cue: ${contextWindow}`);
    }
  }
}

test("Hyperbot fresh-session gateway context stays under the Phase 1 ratchet", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-context-budget-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const arxiv = (toolId: string, description: string) => ({
    name: `mcp__arxiv__${toolId}`, displayName: "arXiv", description, sourceId: "arxiv", toolId, ptcEligible: true,
    inputSchema: { type: "object", properties: { query: { type: "string" }, id: { type: "string" }, limit: { type: "integer" } }, required: [] },
    routing: { keywords: ["arxiv"], mode: "prefer" as const, priority: 90 }, execute: unused,
  });
  const runContract = "Measure fresh-session budget only; keep the cached static prefix stable.";
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: root },
    sessionId: "fresh-budget", workspaceRoot: root,
    enabledConnectorIds: ["web"], webFetch: unused, webSearch: unused,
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
    environments: [{ id: "env1" } as never],
    environmentManagement: { create: unused, delete: unused, install: unused, list: unused, setup: unused, uninstall: unused },
    artifactDownload: unused, paperExtractPdf: unused,
    proposeSkillLibraryUpdate: unused, publishSkillLibraryUpdate: unused, createSkill: unused, runSubagent: unused,
    planStore: { latest: async () => undefined, update: unused },
    evolve: { createEvolveRun: unused, getEvolveBudget: unused, getEvolveRun: unused, stopEvolveRun: unused },
    skills: [{
      id: "labels", version: "2", revision: 2, description: "Convert labels", content: "Convert the supplied labels.",
      hash: "a".repeat(64), resources: [],
      readResource: () => { throw new Error("fixture resource unused"); },
    }],
    mcpTools: [arxiv("search", "Search arXiv papers."), arxiv("get_paper", "Get a paper."), arxiv("search_full_text", "Search full text.")],
    specialists: [
      { builtIn: true, id: "builtin-literature-searcher", name: "literature-searcher", description: "Searches academic sources across arXiv, PubMed, and CrossRef.", enabledSkillIds: ["literature-searcher"], connectorIds: ["arxiv", "pubmed"] },
      { builtIn: true, id: "builtin-evidence-extractor", name: "evidence-extractor", description: "Extracts structured evidence from source texts.", enabledSkillIds: ["evidence-extractor"], connectorIds: [] },
      { builtIn: true, id: "builtin-code-engineer", name: "code-engineer", description: "Writes and runs analysis code.", enabledSkillIds: ["code-engineer"], connectorIds: [] },
      { builtIn: true, id: "builtin-result-evaluator", name: "result-evaluator", description: "Independently evaluates results and checks grouping.", enabledSkillIds: ["result-evaluator"], connectorIds: [] },
      { builtIn: true, id: "builtin-report-writer", name: "report-writer", description: "Writes reports from verified upstream summaries.", enabledSkillIds: ["report-writer"], connectorIds: [] },
    ],
    workflowProfiles: [{
      skillId: "science-research-team",
      profiles: [
        { id: "knowledge", description: "Retrieve literature and extract evidence; omit if supplied data suffices." },
        { id: "data", description: "Analyze with code and independently evaluate results, without a grouping review." },
        { id: "comparative-data", description: "Compare or summarize estimates across exposure, population, metric, units or time; independently review grouping before coding." },
        { id: "report", description: "Write a report from active upstream stages only when requested." },
      ],
    }],
    memoryGraphEnabled: true,
    localRunnerAllowed: true,
    workflowInstructions,
    runContract,
  }, new AbortController().signal, () => {}, undefined, new Set(["web_search", "fetch_webpage"]));

  try {
    const visibleProduct = tools.catalog.filter(tool => tool.discover !== true);
    const discover = new Map(tools.catalog.map(tool => [tool.name, tool.discover === true]));
    const combinedVisible = [...visibleProduct, ...nativeModelTools];
    const metrics = measureModelInput(tools.systemPrompt, combinedVisible, tools.deferredNames(), 0, "budget-ratchet");
    assert.ok(metrics.systemPromptBytes <= 16_000,
      `systemPromptBytes ${metrics.systemPromptBytes} exceeds the 16,000 byte CI ceiling`);
    assert.ok(metrics.toolsSchemaBytes <= 18_000,
      `toolsSchemaBytes ${metrics.toolsSchemaBytes} exceeds the 18,000 byte CI ceiling`);
    assert.equal(metrics.visibleToolCount, combinedVisible.length);
    assert.ok(visibleProduct.length <= 10,
      `product eager tool count ${visibleProduct.length} exceeds the Phase 1 ratchet of 10: ${visibleProduct.map(tool => tool.name).join(", ")}`);
    assert.ok(metrics.visibleToolCount <= 15,
      `combined product+native tool count ${metrics.visibleToolCount} exceeds the fresh-session ratchet: ${combinedVisible.map(tool => tool.name).join(", ")}`);
    assert.equal(new Set(combinedVisible.map(tool => tool.name)).size, combinedVisible.length,
      "product catalog and native host tools must not expose duplicate tool names");

    // Prompt-named eager tools and the minimal workspace file surface stay first-turn visible.
    for (const name of ["task", "run_shell", "read_tool_output", "list_files", "read_file", "write_file", "edit_file"]) {
      assert.equal(discover.get(name), false, `${name} stays first-turn eager`);
    }
    assert.doesNotMatch(tools.systemPrompt, /discover the workspace editor with tool_search/u,
      "eager edit_file must not be described as a discovery step");
    assert.match(tools.catalog.find(tool => tool.name === "write_file")?.description ?? "",
      /use edit_file for targeted changes/u, "write_file points directly to the eager workspace editor");
    assert.ok(tools.systemPrompt.includes(CONFIGURATION_CONNECTOR_DISCOVERY_INSTRUCTIONS),
      "the fresh-session fixture includes production workflow instructions");
    // Non-core connectors and heavyweight helpers move behind tool_search.
    for (const name of ["mcp__arxiv__search", "declare_artifact", "read_project_artifact", "update_plan"]) {
      assert.equal(discover.get(name), true, `${name} stays behind tool_search`);
    }
    const runShell = tools.catalog.find(tool => tool.name === "run_shell");
    assert.ok(runShell);
    assert.ok("ptc_sources" in ((runShell.parameters as { properties?: Record<string, unknown> }).properties ?? {}),
      "fresh fixture includes the PTC-enabled run_shell schema");
    assert.match(runShell.description, /ptc_sources/u);
    const task = tools.catalog.find(tool => tool.name === "task");
    assert.ok(task, "task tool is offered in the fresh-session fixture");
    assert.doesNotMatch(task.description, /Available specialists:/u);
    const taskParameters = JSON.stringify(task.parameters);
    assert.ok(Buffer.byteLength(taskParameters, "utf8") <= 4_300,
      `task parameter schema ${Buffer.byteLength(taskParameters, "utf8")} bytes exceeds the reduced-catalog ceiling`);
    assert.match(taskParameters, /builtin-literature-searcher/u, "specialist ids remain selectable in the compact task schema");
    assert.match(taskParameters, /science-research-team/u, "workflow skill id remains selectable in the compact task schema");
    for (const description of [
      "Searches academic sources across arXiv, PubMed, and CrossRef.",
      "Retrieve literature and extract evidence; omit if supplied data suffices.",
    ]) assert.equal(taskParameters.includes(description), false, "catalog prose moves to list_specialists on demand");
    const listSpecialists = tools.catalog.find(tool => tool.name === "list_specialists");
    assert.ok(listSpecialists, "the on-demand catalog tool is registered when specialists or workflows exist");
    assert.equal(listSpecialists.discover, true, "list_specialists stays behind tool_search");
    assertDeferredToolMentionsDiscoverable(tools.systemPrompt, tools.deferredNames(), "system prompt");
    assertDeferredToolMentionsDiscoverable(JSON.stringify(visibleProduct), tools.deferredNames(), "visible product catalog");

    // The run contract stays in the per-turn tail and out of the cached static prefix.
    assert.doesNotMatch(tools.systemPrompt, /<run_contract>|Measure fresh-session budget/u);
    assert.match(tools.systemPromptTail ?? "", /<run_contract>[\s\S]*Measure fresh-session budget/u);
    const promptWithTail = `${tools.systemPrompt}\n\n${tools.systemPromptTail ?? ""}`;
    const tokens = estimateModelInputTokens(new ConservativeTokenEstimator(), {
      history: [{ role: "user", content: "Hello!" } as never],
      systemPrompt: promptWithTail,
      tools: combinedVisible as never,
    });
    assert.ok(tokens < 9_000, `fresh-session greeting input estimate ${tokens} tokens exceeds 9,000`);
  } finally {
    await tools.dispose();
  }
});

test("Hyperbot compact prompt keeps unavailable environments discoverable", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-no-env-budget-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: root },
    enabledConnectorIds: [], sessionId: "fresh-no-env", workspaceRoot: root,
    executeShell: unused, executePython: unused,
  }, new AbortController().signal, () => {});
  try {
    assert.doesNotMatch(tools.systemPrompt, /\benvironment_setup\b|\benvironment_list\b/u);
    assert.match(tools.systemPrompt, /No managed or external scientific environments are reported available/u);
    assert.match(tools.systemPrompt, /Discover environment setup or status tools with tool_search/u);
    assert.doesNotMatch(tools.systemPrompt, /Local managed environments are unavailable/u);
  } finally {
    await tools.dispose();
  }
});

test("Hyperbot compact report-writer stays inside the prompt and schema ratchet", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-report-budget-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: root },
    enabledConnectorIds: [], sessionId: "report-budget", workspaceRoot: root,
    executePython: unused, executeShell: unused,
    memoryGraphEnabled: true, queryGraph: unused, declareEvidence: unused, declareClaim: unused,
    readArtifact: unused, listArtifacts: unused, declareArtifact: unused,
    eagerToolNames: new Set(CITATION_CHAIN_TOOL_NAMES),
  }, new AbortController().signal, () => {});
  try {
    const visible = tools.catalog.filter(tool => tool.discover !== true);
    const combinedVisible = [...visible, ...nativeModelTools];
    const metrics = measureModelInput(tools.systemPrompt, combinedVisible, tools.deferredNames(), 0, "report-budget");
    assert.ok(metrics.systemPromptBytes <= 16_000,
      `report-writer systemPromptBytes ${metrics.systemPromptBytes} exceeds the 16,000 byte CI ceiling`);
    assert.ok(metrics.toolsSchemaBytes <= 18_000,
      `report-writer combined product+native toolsSchemaBytes ${metrics.toolsSchemaBytes} exceeds the 18,000 byte CI ceiling`);
    assert.doesNotMatch(tools.systemPrompt, /Citation chain —/u, "report-writer uses the compact citation cue");
    assert.match(tools.systemPrompt, /For sourced reports/u);
    assertDeferredToolMentionsDiscoverable(tools.systemPrompt, tools.deferredNames(), "report-writer prompt");
    assertDeferredToolMentionsDiscoverable(JSON.stringify(visible), tools.deferredNames(), "report-writer visible catalog");
    for (const name of CITATION_CHAIN_TOOL_NAMES) {
      assert.equal(tools.catalog.find(tool => tool.name === name)?.discover, undefined,
        `${name} remains on the report-writer's first turn`);
    }
    const baseTools = visible.filter(tool => !CITATION_CHAIN_TOOL_NAMES.includes(tool.name));
    assert.ok(baseTools.length <= 10,
      `report-writer non-citation eager tools ${baseTools.length} exceed the base ratchet of 10`);
  } finally {
    await tools.dispose();
  }
});

test("PTC schema eligibility follows mounted MCP tools through buildTools, registry and Hyperbot", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-ptc-budget-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const mcpTool = (ptcEligible: boolean) => ({
    name: "mcp__arxiv__search", displayName: "arXiv", description: "Search arXiv papers.",
    sourceId: "arxiv", toolId: "search", ptcEligible,
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    routing: { keywords: ["arxiv"], mode: "prefer" as const, priority: 90 }, execute: unused,
  });
  const baseOptions = {
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: root },
    sessionId: "ptc-budget", workspaceRoot: root,
    enabledConnectorIds: [], executePython: unused, executeShell: unused,
  };
  const shellSchema = (tool: ReturnType<typeof buildTools>[number]) =>
    (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
  const built = buildTools({ ...baseOptions, mcpTools: [mcpTool(true)] });
  const builtShell = built.find(tool => tool.name === "run_shell");
  assert.ok(builtShell);
  assert.ok("ptc_sources" in shellSchema(builtShell), "buildTools forwards PTC eligibility into run_shell");
  assert.match(builtShell.description, /ptc_sources/u);
  const plainBuilt = buildTools({ ...baseOptions, mcpTools: [mcpTool(false)] });
  const plainShell = plainBuilt.find(tool => tool.name === "run_shell");
  assert.ok(plainShell);
  assert.equal("ptc_sources" in shellSchema(plainShell), false, "ptc_sources stays absent without an eligible source");
  assert.doesNotMatch(plainShell.description, /ptc_sources/u);
  const restrictedBuilt = buildTools({ ...baseOptions, toolPolicy: { allowed: ["run_shell"] }, mcpTools: [mcpTool(true)] });
  const restrictedShell = restrictedBuilt.find(tool => tool.name === "run_shell");
  assert.ok(restrictedShell);
  assert.equal("ptc_sources" in shellSchema(restrictedShell), false,
    "an allowlist that excludes the mounted MCP tool removes PTC from run_shell");
  assert.doesNotMatch(restrictedShell.description, /ptc_sources/u);
  const directRestricted = createWorkspaceTools(root, {
    ...baseOptions, toolPolicy: { allowed: ["run_shell"] }, mcpTools: [mcpTool(true)],
  });
  const directRestrictedShell = directRestricted.find(tool => tool.name === "run_shell");
  assert.ok(directRestrictedShell);
  assert.equal("ptc_sources" in shellSchema(directRestrictedShell), false,
    "createWorkspaceTools applies toolPolicy to its mounted-MCP PTC fallback");
  assert.doesNotMatch(directRestrictedShell.description, /ptc_sources/u);
  const directDenied = createWorkspaceTools(root, {
    ...baseOptions, toolPolicy: { allowed: ["run_shell", "mcp__arxiv__search"], disallowed: ["mcp__arxiv__search"] },
    mcpTools: [mcpTool(true)],
  });
  const directDeniedShell = directDenied.find(tool => tool.name === "run_shell");
  assert.ok(directDeniedShell);
  assert.equal("ptc_sources" in shellSchema(directDeniedShell), false,
    "createWorkspaceTools applies a denylist to its mounted-MCP PTC fallback");
  const directAllowed = createWorkspaceTools(root, {
    ...baseOptions, toolPolicy: { allowed: ["run_shell", "mcp__arxiv__search"] }, mcpTools: [mcpTool(true)],
  });
  const directAllowedShell = directAllowed.find(tool => tool.name === "run_shell");
  assert.ok(directAllowedShell);
  assert.ok("ptc_sources" in shellSchema(directAllowedShell),
    "createWorkspaceTools keeps PTC when its allowlist includes the mounted MCP tool");
  const deniedBuilt = buildTools({
    ...baseOptions, toolPolicy: { allowed: ["run_shell", "mcp__arxiv__search"], disallowed: ["mcp__arxiv__search"] },
    mcpTools: [mcpTool(true)],
  });
  const deniedShell = deniedBuilt.find(tool => tool.name === "run_shell");
  assert.ok(deniedShell);
  assert.equal("ptc_sources" in shellSchema(deniedShell), false,
    "a denylist that excludes the mounted MCP tool removes PTC from run_shell");
  const allowedBuilt = buildTools({
    ...baseOptions, toolPolicy: { allowed: ["run_shell", "mcp__arxiv__search"] }, mcpTools: [mcpTool(true)],
  });
  const allowedShell = allowedBuilt.find(tool => tool.name === "run_shell");
  assert.ok(allowedShell);
  assert.ok("ptc_sources" in shellSchema(allowedShell), "an allowlist that includes the mounted MCP tool keeps PTC");

  const registry = createToolRegistry(
    { ...baseOptions, mcpTools: [mcpTool(true)] },
    { contributions: [], batchPolicies: [] } as never,
    new DurableContextStore(),
  );
  const registryShell = registry.catalogSpecs().find(tool => tool.name === "run_shell");
  assert.ok(registryShell);
  assert.ok("ptc_sources" in shellSchema(registryShell as never), "createToolRegistry carries PTC eligibility into run_shell");

  const hyperbot = await prepareHyperbotTools({ ...baseOptions, mcpTools: [mcpTool(true)] }, new AbortController().signal, () => {});
  try {
    const hyperbotShell = hyperbot.catalog.find(tool => tool.name === "run_shell");
    assert.ok(hyperbotShell);
    assert.ok("ptc_sources" in shellSchema(hyperbotShell as never), "Hyperbot gateway run_shell receives ptc_sources");
    assert.match(hyperbotShell.description, /ptc_sources/u);
    assert.match(hyperbot.catalog.find(tool => tool.name === "mcp__arxiv__search")?.description ?? "", /ptc_sources/u);
  } finally {
    await hyperbot.dispose();
  }
  const plainHyperbot = await prepareHyperbotTools({ ...baseOptions, mcpTools: [mcpTool(false)] }, new AbortController().signal, () => {});
  try {
    const hyperbotShell = plainHyperbot.catalog.find(tool => tool.name === "run_shell");
    assert.ok(hyperbotShell);
    assert.equal("ptc_sources" in shellSchema(hyperbotShell as never), false);
    assert.doesNotMatch(hyperbotShell.description, /ptc_sources/u);
    assert.doesNotMatch(plainHyperbot.catalog.find(tool => tool.name === "mcp__arxiv__search")?.description ?? "", /ptc_sources/u);
  } finally {
    await plainHyperbot.dispose();
  }
});

test("compact task catalog stays available with task through allowlists and empty specialist lists", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-specialist-policy-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const compactTools = (extra: Record<string, unknown> = {}) => createWorkspaceTools(root, {
    enabledConnectorIds: [], executePython: unused, executeShell: unused,
    runSubagent: unused as never, compactFixedPrompt: true,
    ...extra,
  });
  const plain = compactTools();
  assert.ok(plain.find(tool => tool.name === "task"));
  assert.equal(plain.find(tool => tool.name === "list_specialists")?.deferred, true,
    "compact task always has its on-demand catalog tool, even without specialists");
  assert.match(plain.find(tool => tool.name === "write_file")?.description ?? "", /use edit_file for targeted changes/u,
    "compact write_file points directly to the eager edit_file");
  const writeOnly = compactTools({ toolPolicy: { allowed: ["write_file"] } });
  const writeOnlyDescription = writeOnly.find(tool => tool.name === "write_file")?.description ?? "";
  assert.equal(writeOnly.some(tool => tool.name === "run_shell"), false);
  assert.doesNotMatch(writeOnlyDescription, /\brun_shell\b|\bedit_file\b/u,
    "write_file never points to run_shell or edit_file hidden by its allowlist");
  assert.match(writeOnlyDescription, /Rewrite the file with write_file for targeted changes/u,
    "write_file falls back to rewriting the file when run_shell and edit_file are hidden");
  const allowedTask = compactTools({ toolPolicy: { allowed: ["task"] } });
  assert.ok(allowedTask.find(tool => tool.name === "task"));
  assert.ok(allowedTask.find(tool => tool.name === "list_specialists"),
    "the catalog tool stays alongside task when an allowlist permits task");
  const deniedTask = compactTools({ toolPolicy: { allowed: ["run_shell"] } });
  assert.equal(deniedTask.some(tool => tool.name === "task"), false);
  assert.equal(deniedTask.some(tool => tool.name === "list_specialists"), false,
    "the catalog tool is not offered when task is filtered out");
  const deniedByList = compactTools({ toolPolicy: { disallowed: ["task", "propose_remote_job"] } });
  assert.equal(deniedByList.some(tool => tool.name === "task"), false);
  assert.equal(deniedByList.some(tool => tool.name === "list_specialists"), false,
    "a denylist that removes task also removes its catalog tool");
  const disallowedCatalog = compactTools({ toolPolicy: { disallowed: ["list_specialists"] } });
  assert.ok(disallowedCatalog.find(tool => tool.name === "task"));
  assert.equal(disallowedCatalog.some(tool => tool.name === "list_specialists"), false);
  assert.doesNotMatch(disallowedCatalog.find(tool => tool.name === "task")?.description ?? "", /list_specialists/u,
    "task drops the catalog hint when the catalog tool is explicitly disallowed");
});

test("compact Hyperbot subagent catalogs expose neither task nor list_specialists", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-subagent-catalog-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const specialists = [{
    builtIn: true, id: "builtin-literature-searcher", name: "literature-searcher",
    description: "Searches academic sources.", enabledSkillIds: [], connectorIds: [],
  }];
  const presets = listSubagentPresets();
  assert.ok(presets.length > 0, "the repository declares at least one subagent preset");
  for (const preset of presets) {
    const tools = await prepareHyperbotTools({
      config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: root },
      sessionId: `subagent-${preset.name}`, workspaceRoot: root,
      enabledConnectorIds: [], executePython: unused, executeShell: unused,
      runSubagent: unused as never, specialists, subagent: { name: preset.name, instructions: preset.systemPrompt },
      toolPolicy: { disallowed: [...preset.disallowedTools] },
    }, new AbortController().signal, () => {});
    try {
      assert.equal(tools.catalog.some(tool => tool.name === "task"), false,
        `${preset.name} subagent catalog must not expose task`);
      assert.equal(tools.catalog.some(tool => tool.name === "list_specialists"), false,
        `${preset.name} subagent catalog must not expose list_specialists`);
      assert.match(tools.systemPrompt, /Delegation is unavailable in this run\./u);
    } finally {
      await tools.dispose();
    }
  }
});

test("compact prompt omits run_shell cues when toolPolicy hides run_shell", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-no-shell-prompt-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const base = {
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: root },
    workspaceRoot: root, enabledConnectorIds: [], executePython: unused, executeShell: unused,
    toolPolicy: { allowed: ["write_file"] },
  };
  const withEnvironments = await prepareHyperbotTools({
    ...base, sessionId: "no-shell-envs", environmentManagement: {
      create: unused, delete: unused, install: unused, list: unused, setup: unused, uninstall: unused,
    }, environments: [{ id: "env1" } as never], workspaceExternalRoot: root,
    runSubagent: unused as never,
    specialists: [{ builtIn: true, id: "builtin-literature-searcher", name: "literature-searcher", description: "Searches sources.", enabledSkillIds: [], connectorIds: [] }],
    workflowProfiles: [{ skillId: "science-research-team", profiles: [{ id: "knowledge", description: "Retrieve literature." }] }],
  }, new AbortController().signal, () => {});
  try {
    assert.equal(withEnvironments.catalog.some(tool => tool.name === "run_shell"), false);
    assert.doesNotMatch(withEnvironments.systemPrompt, /\brun_shell\b/u,
      "compact prompt never names run_shell hidden by toolPolicy");
    for (const spec of withEnvironments.catalog.filter(tool => tool.discover !== true)) {
      assert.doesNotMatch(spec.description, /\brun_shell\b|\bedit_file\b/u,
        `visible tool ${spec.name} must not recommend a tool hidden by toolPolicy`);
    }
  } finally {
    await withEnvironments.dispose();
  }
  const withoutEnvironments = await prepareHyperbotTools({ ...base, sessionId: "no-shell-no-env" }, new AbortController().signal, () => {});
  try {
    assert.doesNotMatch(withoutEnvironments.systemPrompt, /\brun_shell\b/u,
      "the compact no-environment fallback omits run_shell when hidden");
    assert.match(withoutEnvironments.systemPrompt, /No managed or external scientific environments are reported available/u);
    assert.match(withoutEnvironments.systemPrompt, /Discover environment setup or status tools with tool_search/u);
  } finally {
    await withoutEnvironments.dispose();
  }
});
