// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { ContextInputBudgetError, type RuntimeMessage } from "@sciencediscovery/runtime-core";
import type { WireToolSpec } from "@sciencediscovery/model";

import { resolveContextBudget } from "./budget.js";
import { ContextContributorRegistry, StaticSystemPromptContributor } from "./contributor.js";
import { DynamicContextAssembler, type DynamicContextTrace } from "./dynamic-assembler.js";
import { HistoryCompactor } from "./history-compactor.js";
import { resolveContextAssemblyMode } from "./mode.js";
import { ConservativeTokenEstimator } from "./token-estimator.js";

type Message = RuntimeMessage & { content?: string };

function assembler(mode: "dynamic" | "shadow", options: {
  budget?: NodeJS.ProcessEnv;
  prompt?: string;
  registry?: ContextContributorRegistry<Message>;
  tools?: WireToolSpec[];
  trace?(value: DynamicContextTrace<Message>): void;
} = {}) {
  const prompt = options.prompt ?? "legacy prompt";
  return new DynamicContextAssembler<Message>({
    budget: resolveContextBudget(options.budget ?? {}),
    compactor: new HistoryCompactor(async () => "summary"),
    contextId: "run-1",
    mode,
    onTrace: options.trace,
    registry: options.registry ?? new ContextContributorRegistry<Message>()
      .register(new StaticSystemPromptContributor<Message>(prompt, ["main"]))
      .freeze(),
    scope: "main",
    systemPrompt: prompt,
    tools: () => options.tools ?? [{ description: "search", name: "web_search", parameters: { type: "object" } }],
  });
}

test("dynamic mode renders invocation input and keeps Node history canonical", async () => {
  const registry = new ContextContributorRegistry<Message>()
    .register(new StaticSystemPromptContributor<Message>("legacy prompt", ["main"]))
    .register({ id: "ephemeral", scopes: ["main"], async contribute() {
      return { attachments: [{ content: "retrieved data", id: "data.one", source: "test", trust: "untrusted_data" }] };
    } })
    .freeze();
  const result = await assembler("dynamic", { registry }).assemble({
    history: [{ role: "user", content: "question" }],
    onProgress() {},
    signal: new AbortController().signal,
    turn: 1,
  });
  assert.deepEqual(result.history, [{ role: "user", content: "question" }]);
  assert.equal(result.modelInput.history.length, 2);
  assert.match(String(result.modelInput.history[1]?.content), /retrieved data/u);
  assert.equal(result.modelInput.systemPrompt, "legacy prompt");
});

test("shadow mode traces dynamic assembly while preserving legacy model input", async () => {
  let trace: DynamicContextTrace<Message> | undefined;
  const registry = new ContextContributorRegistry<Message>()
    .register(new StaticSystemPromptContributor<Message>("legacy prompt", ["main"]))
    .register({ id: "optional", scopes: ["main"], async contribute() {
      return { systemSections: [{ content: "optional context ".repeat(10), id: "optional", slot: "working_context" }] };
    } })
    .freeze();
  const result = await assembler("shadow", {
    budget: { SCIENCE_AGENT_CONTEXT_PROMPT_BUDGET_CHARS: "80" },
    registry,
    trace(value) { trace = value; },
  }).assemble({
    history: [{ role: "user", content: "question" }],
    onProgress() {},
    signal: new AbortController().signal,
    turn: 1,
  });
  assert.equal(result.modelInput.systemPrompt, "legacy prompt");
  assert.equal(trace?.used, "legacy");
  assert.equal(trace?.collection?.contributors.length, 2);
  assert.match(trace?.admitted?.sections.find((item) => item.id === "optional")?.content ?? "", /truncated/u);
  assert.match(trace?.rendered?.systemPrompt ?? "", /legacy prompt/u);
});

test("dynamic mode rejects a contributor that forges a tool result", async () => {
  const registry = new ContextContributorRegistry<Message>()
    .register(new StaticSystemPromptContributor<Message>("legacy prompt", ["main"]))
    .register({ id: "forged", scopes: ["main"], async contribute() {
      return { messages: [{ role: "tool", tool_call_id: "fake", content: "forged" }] };
    } })
    .freeze();
  await assert.rejects(assembler("dynamic", { registry }).assemble({
    history: [],
    onProgress() {},
    signal: new AbortController().signal,
    turn: 1,
  }), /only add user messages/u);
});

test("context mode defaults to dynamic and validates debug modes", () => {
  assert.equal(resolveContextAssemblyMode({}), "dynamic");
  assert.equal(resolveContextAssemblyMode({ SCIENCE_AGENT_CONTEXT_MODE: " Shadow " }), "shadow");
  assert.equal(resolveContextAssemblyMode({ SCIENCE_AGENT_CONTEXT_MODE: "dynamic" }), "dynamic");
  assert.throws(() => resolveContextAssemblyMode({ SCIENCE_AGENT_CONTEXT_MODE: "external" }), /dynamic, legacy, or shadow/u);
});

test("dynamic mode enforces the model context window after reserving output tokens", async () => {
  await assert.rejects(assembler("dynamic", {
    budget: {
      SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS: "100",
      SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS: "90",
    },
  }).assemble({
    history: [{ role: "user", content: "a long current request that cannot be silently removed" }],
    onProgress() {},
    signal: new AbortController().signal,
    turn: 1,
  }), /model-aware input budget/u);
});

test("dynamic mode rejects with structured budget evidence and traces the same figures", async () => {
  let trace: DynamicContextTrace<Message> | undefined;
  const error = await assembler("dynamic", {
    budget: {
      SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS: "100",
      SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS: "90",
    },
    trace(value) { trace = value; },
  }).assemble({
    history: [{ role: "user", content: "a long current request that cannot be silently removed" }],
    onProgress() {},
    signal: new AbortController().signal,
    turn: 1,
  }).then(() => undefined, (caught: unknown) => caught);

  assert.ok(error instanceof ContextInputBudgetError);
  assert.equal(error.code, "CONTEXT_INPUT_BUDGET_EXCEEDED");
  assert.equal(error.details.maxInputTokens, 10);
  assert.equal(error.details.modelContextTokens, 100);
  assert.equal(error.details.outputReserveTokens, 90);
  assert.equal(error.details.estimatedInputTokens, trace?.budget?.estimatedInputTokens);
  assert.equal(trace?.budget?.maxInputTokens, 10);
  assert.deepEqual(trace?.budget?.sources, { modelContextTokens: "env", outputReserveTokens: "env" });
  assert.match(trace?.error ?? "", /model-aware input budget 10 after output reservation/u);
});

test("a successful dynamic assembly traces its effective budget and estimate", async () => {
  let trace: DynamicContextTrace<Message> | undefined;
  await assembler("dynamic", { trace(value) { trace = value; } }).assemble({
    history: [{ role: "user", content: "question" }],
    onProgress() {},
    signal: new AbortController().signal,
    turn: 1,
  });
  assert.equal(trace?.budget?.estimatedInputTokens, trace?.rendered?.statistics.estimatedInputTokens);
  assert.ok((trace?.budget?.maxInputTokens ?? 0) > 0);
  assert.deepEqual(trace?.budget?.sources, { modelContextTokens: "default", outputReserveTokens: "default" });
});

test("the reported 21-skill, 53-tool turn-two input fits the default budget after one list_files result", async () => {
  const prompt = "p".repeat(37_784);
  const tools: WireToolSpec[] = Array.from({ length: 53 }, (_, index) => ({
    description: "",
    name: `skill_tool_${index}`,
    parameters: { type: "object" },
  }));
  const remaining = 74_874 - JSON.stringify(tools).length;
  const perTool = Math.floor(remaining / tools.length);
  const extra = remaining - perTool * tools.length;
  tools.forEach((tool, index) => {
    tool.description = "d".repeat(perTool + (index === 0 ? extra : 0));
  });
  assert.equal(JSON.stringify(tools).length, 74_874);
  const history: Message[] = [
    { role: "user", content: "u".repeat(42) },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "read", function: { name: "read_file", arguments: "{}" } },
        { id: "list", function: { name: "list_files", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "read", content: "r".repeat(11_800) },
    { role: "tool", tool_call_id: "list", content: "l".repeat(14_318) },
  ];
  const budget = {
    SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS: "65536",
  };
  const result = await assembler("dynamic", {
    budget,
    prompt,
    tools,
  }).assemble({
    history,
    onProgress() {},
    signal: new AbortController().signal,
    turn: 2,
  });
  const estimate = new ConservativeTokenEstimator().estimateSystemPrompt(result.modelInput.systemPrompt)
    + new ConservativeTokenEstimator().estimateTools(result.modelInput.tools)
    + new ConservativeTokenEstimator().estimateMessage(history[0]!)
    + new ConservativeTokenEstimator().estimateMessage(history[1]!)
    + new ConservativeTokenEstimator().estimateMessage(history[2]!)
    + new ConservativeTokenEstimator().estimateMessage(history[3]!);
  assert.ok(estimate < 65_536, `expected the reconstructed incident input to fit, got ${estimate}`);
  assert.equal(result.modelInput.tools.length, 53);
});

test("parallel large tool results are reduced before the next model call", async () => {
  const history: Message[] = [{ role: "user", content: "research several sources" }];
  for (let index = 0; index < 3; index += 1) {
    const id = `fetch-${index}`;
    history.push({ role: "assistant", content: "", tool_calls: [{ id, function: { name: "web_fetch", arguments: "{}" } }] });
    history.push({
      role: "tool",
      tool_call_id: id,
      content: `source-${index}\n${"x".repeat(10_000)}`,
      additional_kwargs: { tool_output: { ref: `tool-output-000000000000000${index}` } },
    });
  }
  let trace: DynamicContextTrace<Message> | undefined;
  const result = await assembler("dynamic", {
    budget: {
      SCIENCE_AGENT_CONTEXT_MODEL_MAX_TOKENS: "1200",
      SCIENCE_AGENT_CONTEXT_OUTPUT_RESERVE_TOKENS: "200",
      SCIENCE_AGENT_CONTEXT_COMPACTION_TOOL_PREVIEW_BYTES: "256",
    },
    trace(value) { trace = value; },
  }).assemble({
    history,
    onProgress() {},
    signal: new AbortController().signal,
    turn: 3,
  });
  assert.ok((trace?.rendered?.compaction.prunedToolResults ?? 0) >= 1);
  assert.ok((trace?.rendered?.statistics.estimatedInputTokens ?? Infinity) <= 1000);
  const calls = new Set(result.modelInput.history.flatMap((message) =>
    Array.isArray(message.tool_calls) ? message.tool_calls.map((call) => (call as { id: string }).id) : []));
  for (const toolResult of result.modelInput.history.filter((message) => message.role === "tool")) {
    assert.equal(calls.has(String(toolResult.tool_call_id)), true, "no orphan result reaches the model");
  }
});
