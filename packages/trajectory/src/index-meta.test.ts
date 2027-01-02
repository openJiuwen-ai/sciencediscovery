// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { previewOf, previewText, resultPreviewOf, subagentUsageOf, usageOf } from "./index-meta.js";

test("usage is read from the recorder's field names and only when reported", () => {
  assert.deepEqual(usageOf({ usage: { inputTokens: 120, outputTokens: 30, reasoningTokens: null, cacheReadTokens: 80 } }),
    { input: 120, output: 30, cacheRead: 80 });
  assert.equal(usageOf({ usage: { inputTokens: 0, outputTokens: 0 } })?.input, 0, "a reported zero is a value");
  assert.equal(usageOf({ usage: { inputTokens: "120" } }), undefined, "a non-number is not a usage");
  assert.equal(usageOf({}), undefined);
  assert.equal(usageOf(undefined), undefined);
  assert.deepEqual(subagentUsageOf({ usage: { inputTokens: 5, outputTokens: 1 } }), { input: 5, output: 1 });
  assert.deepEqual(Object.keys(usageOf({ usage: { outputTokens: 2 } }) ?? {}), ["output"], "unreported fields are absent, not undefined");
});

test("a preview is the first non-empty line, shortened to its limit", () => {
  assert.equal(previewText("\n\n  first line  \nsecond", 300), "first line");
  assert.equal(previewText("x".repeat(400)).length, 300);
  assert.ok(previewText("x".repeat(400)).endsWith("…"));
  assert.equal(previewText("", 300), "");
});

test("a model reply previews its text; a stream packet is not promoted to a reply", () => {
  const reply = { result: { assistantMessage: { content: "The lattice is cubic." }, usage: { inputTokens: 9, outputTokens: 4 } } };
  assert.equal(previewOf("output", "model.completed", reply.result), "The lattice is cubic.");
  assert.equal(previewOf("output", "model_delta", { delta: "partial" }), undefined);
  assert.equal(previewOf("output", "model.completed", { result: { assistantMessage: { content: [] } } }), undefined);
});

test("a tool call previews its name and a short summary of its arguments", () => {
  assert.equal(previewOf("tool", "tool.started", { trace: { name: "run_shell", args: { command: "ls -la" } } }), 'run_shell {"command":"ls -la"}');
  assert.equal(previewOf("mcp", "mcp.invocation", { toolId: "search" }), "search");
});

test("thinking previews its joined packets", () => {
  assert.equal(previewOf("thinking", "assistant.thinking.delta", { packets: [{ event: { delta: "con" } }, { event: { delta: "sider" } }] }), "consider");
  assert.equal(previewOf("thinking", "assistant.thinking.delta", { delta: "direct" }), "direct");
});

test("an assistant message carried in anthropic blocks previews its text, then its thinking, then its tools", () => {
  const block = (parts: unknown[]) => ({ assistantMessage: { content: "", anthropic_content: parts } });
  assert.equal(previewOf("output", "model.completed", block([
    { type: "thinking", thinking: "plan" }, { type: "text", text: "Hello, World!" }, { type: "tool_use", name: "run_shell" },
  ])), "Hello, World!");
  assert.equal(previewOf("output", "model.completed", block([{ type: "thinking", thinking: "Simple task: create a file." }])),
    "Simple task: create a file.");
  assert.equal(previewOf("output", "model.completed", block([{ type: "tool_use", name: "run_shell" }, { type: "tool_use", name: "write" }])),
    "run_shell, write");
});

test("a completed tool previews its output, not only its name", () => {
  assert.equal(resultPreviewOf("tool.completed", { trace: { id: "c1", name: "run_shell", details: { stdout: "Hello\n---\n" } } }), "Hello");
  assert.equal(resultPreviewOf("tool_execution_end", { content: "done" }), "done");
  assert.equal(resultPreviewOf("tool.completed", { call: { id: "c1" }, result: { content: "a.txt" } }), "a.txt");
  assert.equal(resultPreviewOf("tool.started", { trace: { name: "run_shell" } }), undefined, "a call that has not finished has no result");
});
