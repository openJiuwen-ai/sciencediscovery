// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { compactNativeTool } from "./jiuwenswarm-tool-descriptions.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (typeof value !== "object" || value === null) return value;
  const retained: Array<[string, unknown]> = [];
  for (const [key, child] of Object.entries(value)) {
    if (key === "description" && typeof child === "string") continue;
    retained.push([key, withoutDescriptions(child)]);
  }
  return Object.fromEntries(retained);
}

test("native compaction preserves all schema constraints and source metadata", () => {
  const item = {
    type: "object", additionalProperties: false, required: ["id", "content", "description", "activeForm"],
    properties: {
      id: { type: "string", minLength: 1, description: "Verbose semantic ID instructions" },
      content: { type: "string", maxLength: 500, description: "Task summary" },
      description: { type: "string", description: "Detailed task content" },
      activeForm: { type: "string", description: "Present-progressive form of content" },
      selected_model_id: { type: "string", description: "Verbose available model instructions" },
      status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
    },
  };
  for (const name of ["todo_create", "todo_modify"]) {
    const tool = { name, description: "Original SDK description", parameters: {
      type: "object", additionalProperties: false, required: name === "todo_create" ? ["tasks"] : ["action"],
      properties: {
        call_goal: { type: "string", description: "Lengthy display instructions".repeat(30) },
        tasks: { type: "array", minItems: 1, maxItems: 20, description: "Lengthy task fields".repeat(30), items: item },
        action: { type: "string", enum: ["update", "delete", "cancel", "append", "insert_after", "insert_before"] },
        todos: { type: "array", description: "Lengthy update instructions".repeat(30), items: item },
        todo_data: { type: "object", required: ["target_id", "items"], properties: {
          target_id: { type: "string" }, items: { type: "array", items: item },
        } },
        future_field: { type: "integer", minimum: 0, maximum: 3, description: "Keep unknown SDK metadata" },
      },
    } };
    const original = structuredClone(tool);
    const compact = compactNativeTool(tool);
    assert.deepEqual(withoutDescriptions(compact.parameters), withoutDescriptions(tool.parameters));
    assert.deepEqual(tool, original);
    assert.ok(JSON.stringify(compact.parameters).length < JSON.stringify(tool.parameters).length);
    assert.match(compact.description, /At most one in_progress|at most one in_progress/);
    assert.match(JSON.stringify(compact.parameters), /Brief Chinese call objective for UI display only/);
    assert.match(JSON.stringify(compact.parameters), /Present-progressive form of content/);
    assert.match(JSON.stringify(compact.parameters), /Keep unknown SDK metadata/);
  }
});

test("goal summaries keep required fields and unrelated tools or malformed schemas intact", () => {
  const parameters = { type: "object", required: ["call_goal", "query"], properties: {
    call_goal: { type: "string", description: "Long UI instructions" }, query: { type: "string", minLength: 1 },
  } };
  const tool = { name: "memory_search", description: "Search memory", parameters };
  assert.deepEqual(withoutDescriptions(compactNativeTool(tool).parameters), withoutDescriptions(parameters));
  assert.equal(compactNativeTool(tool).description, tool.description);
  const unrelated = { ...tool, name: "mcp__fixture__search" };
  assert.equal(compactNativeTool(unrelated), unrelated);
  for (const value of [null, [], "invalid", { properties: null }, { properties: { call_goal: { description: 123 } } }]) {
    assert.equal(compactNativeTool({ ...tool, parameters: value }).parameters, value);
  }
  const missing = { type: "object" };
  assert.equal(compactNativeTool({ ...tool, parameters: missing }).parameters, missing);
});
