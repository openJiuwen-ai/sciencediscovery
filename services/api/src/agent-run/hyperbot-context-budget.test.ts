// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConservativeTokenEstimator, estimateModelInputTokens } from "@sciencediscovery/context";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { measureModelInput } from "./capability-observations.js";
import { prepareHyperbotTools } from "./hyperbot-tools.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("Hyperbot fresh-session gateway context stays under the Phase 1 ratchet", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-hyperbot-context-budget-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const unused = async (): Promise<never> => { throw new Error("fixture callback unused"); };
  const refuse = (): never => { throw new Error("fixture callback unused"); };
  const arxiv = (toolId: string, description: string) => ({
    name: `mcp__arxiv__${toolId}`, displayName: "arXiv", description, sourceId: "arxiv", toolId,
    inputSchema: { type: "object", properties: { query: { type: "string" }, id: { type: "string" }, limit: { type: "integer" } }, required: [] },
    routing: { keywords: ["arxiv"], mode: "prefer" as const, priority: 90 }, execute: unused,
  });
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
  }, new AbortController().signal, () => {});

  try {
    const visible = tools.catalog.filter(tool => tool.discover !== true);
    const discover = new Map(tools.catalog.map(tool => [tool.name, tool.discover === true]));
    const metrics = measureModelInput(tools.systemPrompt, visible, tools.deferredNames(), 0, "budget-ratchet");
    assert.ok(metrics.systemPromptBytes <= 16_000,
      `systemPromptBytes ${metrics.systemPromptBytes} exceeds the 16,000 byte CI ceiling`);
    assert.ok(metrics.toolsSchemaBytes <= 18_000,
      `toolsSchemaBytes ${metrics.toolsSchemaBytes} exceeds the 18,000 byte CI ceiling`);
    assert.equal(metrics.visibleToolCount, visible.length);
    assert.ok(metrics.visibleToolCount <= 10,
      `eager tool count ${metrics.visibleToolCount} exceeds the Phase 1 ratchet of 10: ${visible.map(tool => tool.name).join(", ")}`);

    // Prompt-named eager tools and the minimal workspace file surface stay first-turn visible.
    for (const name of ["task", "run_shell", "read_tool_output", "list_files", "read_file", "write_file"]) {
      assert.equal(discover.get(name), false, `${name} stays first-turn eager`);
    }
    // Non-core connectors and heavyweight helpers move behind tool_search.
    for (const name of ["mcp__arxiv__search", "declare_artifact", "read_project_artifact", "update_plan"]) {
      assert.equal(discover.get(name), true, `${name} stays behind tool_search`);
    }
    assert.equal(tools.catalog.some(tool => tool.name === "read_tool_result"), false,
      "do not expose both read_tool_output and read_tool_result eagerly from the host catalog");

    const tokens = estimateModelInputTokens(new ConservativeTokenEstimator(), {
      history: [{ role: "user", content: "Hello!" } as never],
      systemPrompt: tools.systemPrompt,
      tools: visible as never,
    });
    assert.ok(tokens < 9_000, `fresh-session greeting input estimate ${tokens} tokens exceeds 9,000`);
  } finally {
    await tools.dispose();
  }
});
