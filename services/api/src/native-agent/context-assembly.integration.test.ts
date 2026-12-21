// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";


import type { AgentEvent, AgentHistoryMessage } from "@sciencediscovery/orchestration";
import { ConservativeTokenEstimator } from "@sciencediscovery/context";
import type { ModelTurn, WireToolSpec } from "@sciencediscovery/model";

import {
  createNativeAgent,
  setModelTurnStreamerForTest,
  type ModelTurnStreamer,
  type NativeAgentOptions,
} from "./index.js";

interface CapturedInput {
  history: AgentHistoryMessage[];
  systemPrompt: string;
  tools: WireToolSpec[];
}

interface StructuredExample {
  constraints: string[];
  objective: string;
  outputRequirements: string[];
}

function planStore(_sessionId: string): NonNullable<NativeAgentOptions["planStore"]> {
  let current: import("@sciencediscovery/schema").PlanSnapshot | undefined;
  return {
    async latest() { return current && structuredClone(current); },
    async update(input, toolCallId) {
      current = {
        agentId: "main",
        ...(input.explanation ? { explanation: input.explanation } : {}),
        items: structuredClone(input.plan),
        toolCallId,
        turn: 1,
        updatedAt: "2026-08-25T00:00:00.000Z",
      };
      return structuredClone(current);
    },
  };
}

function workspace(root: string, sessionId: string): NativeAgentOptions {
  return {
    config: { baseUrl: "http://model.test", dataDir: root, model: "context-contract-stub" },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not called"); },
    executeShell: async () => { throw new Error("not called"); },
    sessionId,
    workspaceRoot: root,
  };
}

function textTurn(text: string): ModelTurn {
  return { assistantMessage: { role: "assistant", content: text }, toolCalls: [] };
}

function toolTurn(name: string, args: Record<string, unknown>): ModelTurn {
  return {
    assistantMessage: {
      role: "assistant",
      content: "",
      tool_calls: [{ id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    },
    toolCalls: [{ args, id: `call-${name}`, name }],
  };
}

function canonicalHistory(history: AgentHistoryMessage[]): AgentHistoryMessage[] {
  return history.filter((message) => {
    const additional = message.additional_kwargs;
    return !(typeof additional === "object" && additional !== null && !Array.isArray(additional)
      && ((additional as Record<string, unknown>).context_contributor_message === true
        || typeof (additional as Record<string, unknown>).context_attachment_id === "string"));
  });
}

async function runExample(input: {
  mode: "dynamic" | "legacy" | "shadow";
  options: NativeAgentOptions;
  prompt: string;
  turns: ModelTurn[];
}): Promise<CapturedInput[]> {
  const calls: CapturedInput[] = [];
  let turn = 0;
  const streamer: ModelTurnStreamer = async (_endpoint, systemPrompt, history, tools, _policy, _signal, callbacks) => {
    calls.push({ history: structuredClone(history), systemPrompt, tools: structuredClone(tools) });
    callbacks?.onProgress?.();
    const result = input.turns[turn++];
    if (!result) throw new Error("context integration script exhausted");
    return result;
  };
  const restore = setModelTurnStreamerForTest(streamer);
  try {
    const agent = createNativeAgent({
      ...input.options,
      contextAssemblyMode: input.mode,
    });
    await agent.execute(input.prompt);
    return calls;
  } finally {
    restore();
  }
}

async function traceRecords(traceRoot: string, sessionPrefix: string): Promise<Array<Record<string, unknown>>> {
  const directory = (await readdir(traceRoot)).find((name) => name.startsWith(`${sessionPrefix}_`));
  assert.ok(directory, `missing trace directory for ${sessionPrefix}`);
  const paths = (await readdir(resolve(traceRoot, directory))).filter((name) => name.endsWith(".json")).sort();
  return Promise.all(paths.map(async (name) => JSON.parse(
    await readFile(resolve(traceRoot, directory, name), "utf8"),
  ) as Record<string, unknown>));
}

async function exportExample(
  outputDirectory: string | undefined,
  name: string,
  mode: string,
  scope: string,
  structuredInput: StructuredExample,
  llmInput: CapturedInput,
): Promise<void> {
  if (!outputDirectory) return;
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(resolve(outputDirectory, `${name}.json`), `${JSON.stringify({
    generatedBy: "NativeAgent -> ContextAssembler -> ProviderModelClient recorder",
    llmInput,
    mode,
    scope,
    structuredInput,
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

test("real Node NativeAgent context contract covers modes, scopes, dynamic updates, trace phases, and examples", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "context-agent-integration-"));
  const traceRoot = resolve(root, "traces");
  const previousTrace = process.env.SCIENCE_AGENT_CONTEXT_TRACE;
  const previousTraceDirectory = process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR;
  const previousPromptBudget = process.env.SCIENCE_AGENT_CONTEXT_PROMPT_BUDGET_CHARS;
  process.env.SCIENCE_AGENT_CONTEXT_TRACE = "1";
  process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR = traceRoot;
  // Exercise the complete context contract with the product's default budget.
  // Budget rejection/truncation is covered by the context package's budget tests;
  // a tiny fixed ceiling here breaks when required safety instructions grow.
  delete process.env.SCIENCE_AGENT_CONTEXT_PROMPT_BUDGET_CHARS;
  try {
    const mainInput: StructuredExample = {
      constraints: ["Use selected literature skill", "Do not execute ungoverned tools"],
      objective: "Review current evidence about TP53 resistance mechanisms",
      outputRequirements: ["Cited summary", "State uncertainty"],
    };
    const mainOptions: NativeAgentOptions = {
      ...workspace(root, "main-example"),
      planStore: planStore("main-example"),
      runContract: JSON.stringify(mainInput),
      skills: [{
        content: "Search, screen, extract, and cite the selected literature before synthesis.",
        description: "Systematic literature review",
        hash: "a".repeat(64),
        id: "literature-review",
        packagePath: "/skills/literature-review",
        readResource: async () => { throw new Error("not called"); },
        resources: [],
        revision: 1,
        version: "1.0.0",
      }],
      mcpTools: [{
        description: "Search a governed biomedical index",
        displayName: "Biomedical search",
        execute: async () => ({ content: [], details: {}, mcpInvocationId: "not-called" }),
        inputSchema: { properties: { query: { type: "string" } }, required: ["query"], type: "object" },
        name: "mcp__biomed__search",
        routing: { keywords: [], mode: "off", priority: 0 },
        sourceId: "biomed",
        toolId: "search",
      }],
    };
    const mainCalls = await runExample({
      mode: "dynamic",
      options: mainOptions,
      prompt: "Execute the structured research contract.",
      turns: [
        toolTurn("read_skill", { skillId: "literature-review" }),
        toolTurn("update_plan", {
          explanation: "TP53 resistance evidence review",
          plan: ["search", "screen", "synthesize"].map((step) => ({ status: "pending", step })),
        }),
        toolTurn("tool_search", { query: "select:mcp__biomed__search" }),
        textTurn("Structured research context verified."),
      ],
    });
    assert.equal(mainCalls.length, 4);
    assert.doesNotMatch(mainCalls[0]!.systemPrompt, /<loaded_skill/u);
    assert.doesNotMatch(mainCalls[1]!.systemPrompt, /<loaded_skill/u);
    assert.doesNotMatch(mainCalls[1]!.systemPrompt, /Search, screen, extract/u);
    assert.match(String(mainCalls[1]!.history.at(-1)?.content), /active_skills/u);
    assert.match(String(mainCalls[1]!.history.at(-1)?.content), /instructionsVisibleInHistory":true/u);
    const thirdTurnContext = mainCalls[2]!.systemPrompt;
    assert.match(thirdTurnContext, /plan_state/u);
    assert.match(thirdTurnContext, /TP53 resistance evidence review/u);
    assert.equal(mainCalls[0]!.tools.some((tool) => tool.name === "mcp__biomed__search"), false);
    assert.equal(mainCalls[3]!.tools.some((tool) => tool.name === "mcp__biomed__search"), true);

    const comparisonLegacyCalls = await runExample({
      mode: "legacy",
      options: { ...mainOptions, planStore: planStore("main-example"), sessionId: "main-example-legacy" },
      prompt: "Execute the structured research contract.",
      turns: [
        toolTurn("read_skill", { skillId: "literature-review" }),
        toolTurn("update_plan", {
          explanation: "TP53 resistance evidence review",
          plan: ["search", "screen", "synthesize"].map((step) => ({ status: "pending", step })),
        }),
        toolTurn("tool_search", { query: "select:mcp__biomed__search" }),
        textTurn("Legacy comparison captured."),
      ],
    });
    assert.equal(comparisonLegacyCalls.length, mainCalls.length);
    for (const [turn, dynamicCall] of mainCalls.entries()) {
      assert.deepEqual(canonicalHistory(comparisonLegacyCalls[turn]!.history), canonicalHistory(dynamicCall.history));
      assert.deepEqual(comparisonLegacyCalls[turn]!.tools, dynamicCall.tools);
    }
    assert.doesNotMatch(comparisonLegacyCalls[1]!.history.map((item) => item.content).join("\n"), /active_skills/u);
    assert.match(mainCalls[1]!.history.map((item) => item.content).join("\n"), /active_skills/u);
    assert.doesNotMatch(comparisonLegacyCalls[2]!.systemPrompt, /plan_state/u);
    assert.match(mainCalls[2]!.systemPrompt, /plan_state/u);
    assert.equal(comparisonLegacyCalls[3]!.tools.some((tool) => tool.name === "mcp__biomed__search"), true);
    assert.equal(mainCalls[3]!.tools.some((tool) => tool.name === "mcp__biomed__search"), true);

    const subagentInput: StructuredExample = {
      constraints: ["Read-only analysis", "Return a bounded brief"],
      objective: "Compare two supplied assay methods",
      outputRequirements: ["Method comparison table", "Limitations"],
    };
    const subagentCalls = await runExample({
      mode: "shadow",
      options: {
        ...workspace(root, "subagent-example"),
        contextScope: "subagent",
        runContract: JSON.stringify(subagentInput),
        subagent: { instructions: "Perform one focused comparison.", name: "Method Specialist" },
        toolPolicy: { allowed: ["list_files", "read_file"], disallowed: [] },
      },
      prompt: "Complete the structured subagent brief.",
      turns: [textTurn("Subagent brief complete.")],
    });
    assert.match(subagentCalls[0]!.systemPrompt, /Method Specialist/u);

    const reviewerInput: StructuredExample = {
      constraints: ["Do not alter the artifact", "Report unsupported claims"],
      objective: "Review a locked report against its cited evidence",
      outputRequirements: ["JSON findings", "Explicit confidence"],
    };
    const reviewerCalls = await runExample({
      mode: "dynamic",
      options: {
        ...workspace(root, "reviewer-example"),
        contextScope: "reviewer",
        runContract: JSON.stringify(reviewerInput),
        subagent: { instructions: "Review one locked artifact read-only.", name: "Reviewer Specialist" },
        toolPolicy: { allowed: [], disallowed: [] },
      },
      prompt: "Execute the structured review contract.",
      turns: [textTurn("{\"findings\":[],\"confidence\":\"high\"}")],
    });
    assert.match(reviewerCalls[0]!.systemPrompt, /Reviewer Specialist/u);

    const legacyCalls = await runExample({
      mode: "legacy",
      options: { ...workspace(root, "legacy-example"), runContract: "Legacy compatibility check" },
      prompt: "Check legacy assembly.",
      turns: [textTurn("Legacy verified.")],
    });
    assert.match(legacyCalls[0]!.systemPrompt, /Legacy compatibility check/u);

    const mainTraces = await traceRecords(traceRoot, "main-example");
    assert.equal(mainTraces.length, 4);
    for (const record of mainTraces) {
      assert.equal(record.schemaVersion, 5);
      assert.ok(record.collection);
      assert.ok(record.admitted);
      assert.ok(record.renderedContext);
      assert.ok(record.llmInput);
      const collection = record.collection as { contributors?: Array<{ durationMs?: number; status?: string }> };
      assert.ok(collection.contributors?.every((item) => item.status === "contributed" && (item.durationMs ?? -1) >= 0));
    }
    assert.deepEqual(mainTraces[3]?.planProgress, {
      agentId: "main",
      anchorFound: true,
      currentModelTurn: 3,
      modelStepsSinceUpdate: 1,
      toolCallId: "call-update_plan",
      toolResultsSinceUpdate: 1,
      updatedAt: "2026-08-25T00:00:00.000Z",
    });
    assert.equal((await traceRecords(traceRoot, "subagent-example"))[0]?.selectedPath, "legacy");
    assert.equal((await traceRecords(traceRoot, "reviewer-example"))[0]?.selectedPath, "dynamic");
    assert.equal((await traceRecords(traceRoot, "legacy-example"))[0]?.selectedPath, "legacy");

    const exampleDirectory = process.env.SCIENCE_AGENT_CONTEXT_EXAMPLE_DIR?.trim();
    await exportExample(exampleDirectory, "main-literature-review", "dynamic", "main", mainInput, mainCalls[0]!);
    await exportExample(exampleDirectory, "main-literature-review-legacy", "legacy", "main", mainInput, comparisonLegacyCalls[0]!);
    for (const [turn, dynamicCall] of mainCalls.entries()) {
      await exportExample(exampleDirectory, `main-literature-review-dynamic-turn-${turn + 1}`, "dynamic", "main", mainInput, dynamicCall);
      await exportExample(exampleDirectory, `main-literature-review-legacy-turn-${turn + 1}`, "legacy", "main", mainInput, comparisonLegacyCalls[turn]!);
    }
    await exportExample(exampleDirectory, "subagent-method-comparison", "shadow", "subagent", subagentInput, subagentCalls[0]!);
    await exportExample(exampleDirectory, "reviewer-evidence-check", "dynamic", "reviewer", reviewerInput, reviewerCalls[0]!);
  } finally {
    if (previousTrace === undefined) delete process.env.SCIENCE_AGENT_CONTEXT_TRACE;
    else process.env.SCIENCE_AGENT_CONTEXT_TRACE = previousTrace;
    if (previousTraceDirectory === undefined) delete process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR;
    else process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR = previousTraceDirectory;
    if (previousPromptBudget === undefined) delete process.env.SCIENCE_AGENT_CONTEXT_PROMPT_BUDGET_CHARS;
    else process.env.SCIENCE_AGENT_CONTEXT_PROMPT_BUDGET_CHARS = previousPromptBudget;
  }
});

test("dynamic durable channels retain plan and skill activation after source results are compacted", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "context-agent-durable-"));
  const gatewayHistory: AgentHistoryMessage[] = [
    { role: "user", content: "Load the review workflow and plan the task." },
    {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "historical-skill",
        type: "function",
        function: { name: "read_skill", arguments: JSON.stringify({ skillId: "literature-review" }) },
      }, {
        id: "historical-plan",
        type: "function",
        function: {
          name: "update_plan",
          arguments: JSON.stringify({ explanation: "durable TP53 review", plan: [{ status: "pending", step: "search" }] }),
        },
      }],
    },
    {
      role: "tool",
      tool_call_id: "historical-skill",
      name: "read_skill",
      content: "Selected skill literature-review@1.0.0 (revision 1)\n\nFULL-SKILL-BODY",
    },
    {
      role: "tool",
      tool_call_id: "historical-plan",
      name: "update_plan",
      content: "{\"explanation\":\"durable TP53 review\",\"items\":[{\"status\":\"pending\",\"step\":\"search\"}]}",
    },
  ];
  for (let index = 0; index < 28; index += 1) {
    gatewayHistory.push({ role: "user", content: `filler request ${index}` });
    gatewayHistory.push({ role: "assistant", content: `filler response ${index}` });
  }

  const captured: CapturedInput[] = [];
  let summaryCalls = 0;
  const streamer: ModelTurnStreamer = async (_endpoint, systemPrompt, history, tools, _policy, _signal, callbacks) => {
    callbacks?.onProgress?.();
    if (systemPrompt.startsWith("You compact conversation history")) {
      summaryCalls += 1;
      return textTurn("Earlier workflow was prepared; continue with the current research request.");
    }
    captured.push({ history: structuredClone(history), systemPrompt, tools: structuredClone(tools) });
    return textTurn("Durable state verified.");
  };
  const restore = setModelTurnStreamerForTest(streamer);
  try {
    const durablePlanStore = planStore("durable-compaction-example");
    await durablePlanStore.update({
      explanation: "durable TP53 review",
      plan: [{ status: "pending", step: "search" }],
    }, "historical-plan");
    const agent = createNativeAgent({
      ...workspace(root, "durable-compaction-example"),
      contextAssemblyMode: "dynamic",
      gatewayHistory,
      planStore: durablePlanStore,
      skills: [{
        content: "FULL-SKILL-BODY",
        description: "Systematic literature review",
        hash: "b".repeat(64),
        id: "literature-review",
        packagePath: "/skills/literature-review",
        readResource: async () => { throw new Error("not called"); },
        resources: [],
        revision: 1,
        version: "1.0.0",
      }],
    });
    await agent.execute("Continue after compaction without forgetting the workflow.");
  } finally {
    restore();
  }
  assert.equal(summaryCalls, 1);
  assert.equal(captured.length, 1);
  const input = captured[0]!;
  const joined = input.history.map((message) => String(message.content ?? "")).join("\n");
  assert.doesNotMatch(joined, /FULL-SKILL-BODY/u, "compacted skill text must not be duplicated back into input");
  assert.match(joined, /channel="active_skills"/u);
  assert.match(joined, /literature-review/u);
  assert.match(joined, /instructionsVisibleInHistory":false/u);
  assert.match(input.systemPrompt, /plan_state/u);
  assert.match(input.systemPrompt, /durable TP53 review/u);
  assert.doesNotMatch(input.systemPrompt, /FULL-SKILL-BODY/u);
});

test("native agent persists the turn context budget and estimate deviation on model usage", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "context-agent-usage-budget-"));
  const traceRoot = resolve(root, "traces");
  const previousTrace = process.env.SCIENCE_AGENT_CONTEXT_TRACE;
  const previousTraceDirectory = process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR;
  process.env.SCIENCE_AGENT_CONTEXT_TRACE = "1";
  process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR = traceRoot;
  const restore = setModelTurnStreamerForTest(async (_endpoint, _systemPrompt, _history, _tools, _policy, _signal, callbacks) => {
    callbacks?.onProgress?.();
    return {
      ...textTurn("Budget evidence recorded."),
      usage: { inputTokens: 42_000, outputTokens: 120, totalTokens: 42_120, cacheReadTokens: null, cacheWriteTokens: null },
    };
  });
  const events: AgentEvent[] = [];
  try {
    const agent = createNativeAgent({
      ...workspace(root, "budget-example"),
      contextAssemblyMode: "dynamic",
    });
    agent.subscribe((event) => events.push(event));
    await agent.execute("Record the effective context budget for this turn.");
  } finally {
    restore();
    if (previousTrace === undefined) delete process.env.SCIENCE_AGENT_CONTEXT_TRACE;
    else process.env.SCIENCE_AGENT_CONTEXT_TRACE = previousTrace;
    if (previousTraceDirectory === undefined) delete process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR;
    else process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR = previousTraceDirectory;
  }

  const usageEvent = events.find((event) => event.type === "model_usage");
  assert.ok(usageEvent && usageEvent.type === "model_usage" && usageEvent.contextBudget);
  const budget = usageEvent.contextBudget;
  const records = await traceRecords(traceRoot, "budget-example");
  assert.equal(records.length, 1);
  const record = records[0]!;
  const recordedBudget = record.budget as Record<string, unknown>;
  const rendered = record.renderedContext as { statistics: { estimatedInputTokens: number } };
  assert.equal(recordedBudget.estimatedInputTokens, rendered.statistics.estimatedInputTokens);
  assert.equal(recordedBudget.maxInputTokens, budget.maxInputTokens);
  assert.deepEqual(recordedBudget.sources, budget.sources);
  assert.equal(budget.estimatedInputTokens, rendered.statistics.estimatedInputTokens);
  assert.equal(budget.actualInputTokens, 42_000);
  assert.equal(budget.deviationTokens, 42_000 - budget.estimatedInputTokens);
  assert.equal(budget.deviationRatio, 42_000 / budget.estimatedInputTokens);
  assert.equal(
    budget.maxInputTokens,
    Math.min(budget.windowTokens ?? Number.POSITIVE_INFINITY, budget.modelContextTokens - budget.outputReserveTokens),
  );
});

test("legacy and shadow context modes report the budget of the request actually sent", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "context-agent-used-budget-"));
  const traceRoot = resolve(root, "traces");
  const previousTrace = process.env.SCIENCE_AGENT_CONTEXT_TRACE;
  const previousTraceDirectory = process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR;
  process.env.SCIENCE_AGENT_CONTEXT_TRACE = "1";
  process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR = traceRoot;
  const estimator = new ConservativeTokenEstimator<AgentHistoryMessage>();
  const estimate = (input: CapturedInput): number => estimator.estimateSystemPrompt(input.systemPrompt)
    + estimator.estimateTools(input.tools)
    + input.history.reduce((total, message) => total + estimator.estimateMessage(message), 0);
  const run = async (mode: "legacy" | "shadow", sessionId: string) => {
    const calls: CapturedInput[] = [];
    const events: AgentEvent[] = [];
    const restore = setModelTurnStreamerForTest(async (_endpoint, systemPrompt, history, tools, _policy, _signal, callbacks) => {
      callbacks?.onProgress?.();
      calls.push({ history: structuredClone(history), systemPrompt, tools: structuredClone(tools) });
      return {
        ...textTurn("Budget evidence matched the sent request."),
        usage: { inputTokens: 42_000, outputTokens: 120, totalTokens: 42_120, cacheReadTokens: null, cacheWriteTokens: null },
      };
    });
    try {
      const agent = createNativeAgent({
        ...workspace(root, sessionId),
        contextAssemblyMode: mode,
        ...(mode === "shadow" ? {
          contextContributorFactories: [{
            id: "shadow.budget-probe",
            create: ({ scope }) => ({
              id: "shadow.budget-probe",
              scopes: [scope],
              async contribute() {
                return {
                  systemSections: [{
                    content: "shadow-mode-only dynamic context ".repeat(200),
                    id: "shadow.budget-probe",
                    slot: "working_context",
                  }],
                };
              },
            }),
          }],
        } : {}),
      });
      agent.subscribe((event) => events.push(event));
      await agent.execute("Report the budget of the request actually sent.");
    } finally {
      restore();
    }
    return { calls, events };
  };
  try {
    const legacy = await run("legacy", "legacy-budget-example");
    assert.equal(legacy.calls.length, 1);
    const legacyUsage = legacy.events.find((event) => event.type === "model_usage");
    assert.ok(legacyUsage && legacyUsage.type === "model_usage" && legacyUsage.contextBudget);
    const legacyEstimate = estimate(legacy.calls[0]!);
    const legacyRecord = (await traceRecords(traceRoot, "legacy-budget-example"))[0]!;
    const legacyTraceBudget = legacyRecord.budget as Record<string, unknown>;
    assert.equal(legacyTraceBudget.estimatedInputTokens, legacyEstimate);
    assert.equal(legacyUsage.contextBudget.estimatedInputTokens, legacyEstimate);
    assert.equal(legacyUsage.contextBudget.maxInputTokens, legacyTraceBudget.maxInputTokens);
    assert.equal(legacyUsage.contextBudget.actualInputTokens, 42_000);
    assert.equal(legacyUsage.contextBudget.deviationTokens, 42_000 - legacyEstimate);

    const shadow = await run("shadow", "shadow-budget-example");
    assert.equal(shadow.calls.length, 1);
    const shadowUsage = shadow.events.find((event) => event.type === "model_usage");
    assert.ok(shadowUsage && shadowUsage.type === "model_usage" && shadowUsage.contextBudget);
    const shadowRecord = (await traceRecords(traceRoot, "shadow-budget-example"))[0]!;
    assert.equal(shadowRecord.selectedPath, "legacy");
    const shadowEstimate = estimate(shadow.calls[0]!);
    const shadowTraceBudget = shadowRecord.budget as Record<string, unknown>;
    const shadowRendered = shadowRecord.renderedContext as { statistics: { estimatedInputTokens: number } };
    assert.ok(shadowRendered.statistics.estimatedInputTokens > shadowEstimate);
    assert.equal(shadowTraceBudget.estimatedInputTokens, shadowEstimate);
    assert.equal(shadowUsage.contextBudget.estimatedInputTokens, shadowEstimate);
    assert.equal(shadowUsage.contextBudget.deviationTokens, 42_000 - shadowEstimate);
  } finally {
    if (previousTrace === undefined) delete process.env.SCIENCE_AGENT_CONTEXT_TRACE;
    else process.env.SCIENCE_AGENT_CONTEXT_TRACE = previousTrace;
    if (previousTraceDirectory === undefined) delete process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR;
    else process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR = previousTraceDirectory;
  }
});

test("shadow context rejection keeps the attempt budget and reports the sent-request estimate separately", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "context-agent-shadow-rejection-"));
  const traceRoot = resolve(root, "traces");
  const envNames = [
    "SCIENCE_AGENT_CONTEXT_TRACE",
    "SCIENCE_AGENT_CONTEXT_TRACE_DIR",
    "SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS",
    "SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS",
  ] as const;
  const previous = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  process.env.SCIENCE_AGENT_CONTEXT_TRACE = "1";
  process.env.SCIENCE_AGENT_CONTEXT_TRACE_DIR = traceRoot;
  delete process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS;
  delete process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS;
  const estimator = new ConservativeTokenEstimator<AgentHistoryMessage>();
  const estimate = (input: CapturedInput): number => estimator.estimateSystemPrompt(input.systemPrompt)
    + estimator.estimateTools(input.tools)
    + input.history.reduce((total, message) => total + estimator.estimateMessage(message), 0);
  const runShadow = async (sessionId: string) => {
    const calls: CapturedInput[] = [];
    const events: AgentEvent[] = [];
    const restore = setModelTurnStreamerForTest(async (_endpoint, systemPrompt, history, tools, _policy, _signal, callbacks) => {
      callbacks?.onProgress?.();
      calls.push({ history: structuredClone(history), systemPrompt, tools: structuredClone(tools) });
      return {
        ...textTurn("Shadow rejection fell back to the legacy request."),
        usage: { inputTokens: 42_000, outputTokens: 120, totalTokens: 42_120, cacheReadTokens: null, cacheWriteTokens: null },
      };
    });
    try {
      const agent = createNativeAgent({
        ...workspace(root, sessionId),
        contextAssemblyMode: "shadow",
        contextContributorFactories: [{
          id: "shadow.budget-probe",
          create: ({ scope }) => ({
            id: "shadow.budget-probe",
            scopes: [scope],
            async contribute() {
              return {
                systemSections: [{
                  content: "shadow-mode-only dynamic context ".repeat(200),
                  id: "shadow.budget-probe",
                  slot: "working_context",
                }],
              };
            },
          }),
        }],
      });
      agent.subscribe((event) => events.push(event));
      await agent.execute("Reject the shadow candidate but send the legacy request.");
    } finally {
      restore();
    }
    return { calls, events };
  };
  try {
    const baseline = await runShadow("shadow-rejection-baseline");
    assert.equal(baseline.calls.length, 1);
    const baselineSentEstimate = estimate(baseline.calls[0]!);
    const baselineRecord = (await traceRecords(traceRoot, "shadow-rejection-baseline"))[0]!;
    const baselineRendered = baselineRecord.renderedContext as { statistics: { estimatedInputTokens: number } };
    const dynamicEstimate = baselineRendered.statistics.estimatedInputTokens;
    assert.ok(dynamicEstimate > baselineSentEstimate, "the shadow candidate must exceed the legacy request");

    const outputReserve = 1_000;
    const maxInputTokens = baselineSentEstimate + Math.floor((dynamicEstimate - baselineSentEstimate) / 2);
    process.env.SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS = String(maxInputTokens + outputReserve);
    process.env.SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS = String(outputReserve);

    const rejected = await runShadow("shadow-rejection-example");
    assert.equal(rejected.calls.length, 1, "shadow rejection must still send the legacy request once");
    const sentEstimate = estimate(rejected.calls[0]!);
    const usageEvent = rejected.events.find((event) => event.type === "model_usage");
    assert.ok(usageEvent && usageEvent.type === "model_usage" && usageEvent.contextBudget);
    const record = (await traceRecords(traceRoot, "shadow-rejection-example"))[0]!;
    assert.equal(record.selectedPath, "legacy");
    assert.equal(record.renderedContext, undefined);
    const error = record.error as string;
    const match = /needs approximately (\d+) tokens, exceeding the model-aware input budget (\d+)/u.exec(error);
    assert.ok(match, `unexpected shadow rejection error: ${error}`);
    const attemptEstimate = Number(match[1]);
    assert.equal(Number(match[2]), maxInputTokens);
    assert.ok(attemptEstimate > maxInputTokens);
    assert.ok(sentEstimate <= maxInputTokens);
    const attemptBudget = record.budget as Record<string, unknown>;
    assert.equal(attemptBudget.estimatedInputTokens, attemptEstimate);
    assert.equal(attemptBudget.maxInputTokens, maxInputTokens);
    const sentBudget = record.usedBudget as Record<string, unknown>;
    assert.ok(sentBudget, "the sent-request estimate should be preserved separately");
    assert.equal(sentBudget.estimatedInputTokens, sentEstimate);
    assert.equal(sentBudget.maxInputTokens, maxInputTokens);
    assert.equal(usageEvent.contextBudget.estimatedInputTokens, sentEstimate);
    assert.equal(usageEvent.contextBudget.maxInputTokens, maxInputTokens);
    assert.equal(usageEvent.contextBudget.deviationTokens, 42_000 - sentEstimate);
  } finally {
    for (const name of envNames) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});
