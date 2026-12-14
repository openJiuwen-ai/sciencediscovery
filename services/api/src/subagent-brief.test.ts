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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { assertSubagentDispatchContract, assertSubagentRequiredInputs, formatSubagentExecutionPrompt, validateSubagentStructuredResult } from "./subagents/index.js";
import { normalizeSubagentBrief, validateSubagentOutputValue } from "./subagent-brief.js";

test("Brief v1 normalization enforces field limits and server-owned version", () => {
  const brief = normalizeSubagentBrief({
    collaborationRules: [" Work independently "],
    constraints: ["Use only selected inputs"],
    goal: "Summarize the evidence",
    outputRequirements: ["Return JSON"],
    version: 1001,
  }, { version: 1 });

  assert.equal(brief?.version, 1);
  assert.equal(brief?.goal, "Summarize the evidence");
  assert.throws(() => normalizeSubagentBrief({
    collaborationRules: ["x"],
    constraints: ["x".repeat(1_001)],
    goal: "x",
    outputRequirements: ["x"],
  }), /at most 1000 characters/);
  assert.throws(() => normalizeSubagentBrief({
    collaborationRules: ["x"],
    constraints: ["x"],
    goal: "x".repeat(2_001),
    outputRequirements: ["x"],
  }), /at most 2000 characters/);
});

test("required input paths survive normalization and reject malformed paths", () => {
  const base = { collaborationRules: ["Return gaps"], constraints: ["Use provided files"], goal: "Report",
    outputRequirements: ["report.md"] };
  const brief = normalizeSubagentBrief({ ...base, inputRequirements: ["./tables/source rows.csv", "/workspace/results.json", "results.json"] });
  assert.deepEqual(brief?.inputRequirements, ["tables/source rows.csv", "results.json"]);
  for (const paths of [[], [1], ["../secret"], ["/secret"], ["a/../b"], ["x\u0000y"], ["C:\\data.csv"], ["a//b"], Array(51).fill("a")]) {
    assert.throws(() => normalizeSubagentBrief({ ...base, inputRequirements: paths }));
  }
  assert.ok(brief);
  const input = { description: "Report", prompt: "Read the tables", brief };
  assert.doesNotThrow(() => assertSubagentRequiredInputs(input, ["inputs/tables/source rows.csv", "inputs/results.json"]));
  assert.throws(() => assertSubagentRequiredInputs(input, ["inputs/results.json"]), /source rows.csv/,
    "a resumed task cannot silently add a file that was never delivered");
});

test("Brief outputJsonSchema uses JSON Schema 2020-12 validation instead of a hand-rolled subset", () => {
  const schema = {
    additionalProperties: false,
    properties: {
      code: { const: "ok" },
      score: { minimum: 10, type: "number" },
    },
    required: ["score", "code"],
    type: "object",
  };

  assert.deepEqual(validateSubagentOutputValue({ code: "ok", score: 12 }, schema), []);
  assert.match(validateSubagentOutputValue({ code: "nope", score: 1 }, schema).join("\n"), /must be equal to constant|must be >= 10/);
  assert.throws(() => normalizeSubagentBrief({
    collaborationRules: ["x"],
    constraints: ["x"],
    goal: "x",
    outputJsonSchema: {
      properties: { score: { typoKeyword: true, type: "number" } },
      type: "object",
    },
    outputRequirements: ["x"],
  }), /invalid/);
});

test("server-generated JSON schemas may reuse definitions without treating shared objects as cycles", () => {
  const definition = { type: "string" };
  const brief = { collaborationRules: ["Return JSON"], constraints: ["Use the schema"], goal: "Validate plan", outputRequirements: ["JSON"],
    outputJsonSchema: { type: "object", properties: { a: definition, b: definition } } };
  assert.doesNotThrow(() => normalizeSubagentBrief(brief));
  const cyclic: Record<string, unknown> = { type: "object" };
  cyclic.properties = { self: cyclic };
  assert.throws(() => normalizeSubagentBrief({ ...brief, outputJsonSchema: cyclic }), /serializable JSON/);
});

test("dispatch rejects an empty JSON placeholder before a prose report can run", () => {
  const input = { description: "Write report", prompt: "Publish report.md and return its artifact ID.", brief: {
    goal: "Write report", constraints: ["Use verified results"], outputRequirements: ["report.md"],
    collaborationRules: ["Return the published artifact ID"], outputJsonSchema: {},
  } };
  assert.throws(() => assertSubagentDispatchContract(input), /Omit outputJsonSchema.*prose\/artifact/);
  assert.doesNotThrow(() => assertSubagentDispatchContract({ ...input, brief: { ...input.brief, outputJsonSchema: undefined } }));
  assert.doesNotThrow(() => assertSubagentDispatchContract({ ...input, brief: { ...input.brief, outputJsonSchema: { type: "object" } } }));
  assert.equal(validateSubagentStructuredResult({ ...input.brief, outputJsonSchema: { type: "object" } }, "Published report").resultValidation?.status, "failed",
    "a real JSON contract must still fail on prose, even when an artifact was published");
});

test("delegated prompt preserves execution details and gives the brief acceptance precedence", () => {
  const brief = {
    goal: "Analyze the delivered CSV",
    constraints: ["Use only delivered inputs"],
    outputRequirements: ["output/summary.json"],
    collaborationRules: ["Work independently"],
    outputJsonSchema: {
      type: "object", properties: { rows: { type: "integer" } }, required: ["rows"],
    },
    version: 2,
  };
  const prompt = formatSubagentExecutionPrompt({
    description: "CSV analysis", prompt: "Read data/table.csv and count its rows.", brief,
    inputSources: [{ subagentId: "previous", paths: ["data/table.csv"] }],
  }, { inputPaths: ["data/table.csv"], manifestPath: "handoff.json", privateWorkspacePath: "subagents/child", workspaceId: "child" });
  assert.match(prompt, /brief defines acceptance criteria and takes precedence over conflicting task instructions/);
  assert.match(prompt, /Brief version: 2/);
  assert.match(prompt, /Read data\/table.csv and count its rows/);
  assert.match(prompt, /Output requirements:\n1. output\/summary.json/);
  assert.match(prompt, /Input snapshots visible inside your workspace:\ndata\/table.csv/);
  assert.match(prompt, /parent Workspace is not mounted or readable/);
  assert.match(prompt, /not automatically verified/);
  assert.match(prompt, /single JSON object that satisfies this JSON Schema/);
  assert.match(prompt, /no markdown code fences/);
  assert.equal(validateSubagentStructuredResult(brief, '{"rows":3}').resultValidation?.status, "passed");
  assert.equal(validateSubagentStructuredResult(brief, "```json\n{\"rows\":3}\n```").resultValidation?.status, "passed");
  assert.equal(validateSubagentStructuredResult(brief, 'Here is prose\n{"rows":3}').resultValidation?.status, "failed");
  const invalid = validateSubagentStructuredResult(brief, '{"rows":"three"}');
  assert.equal(invalid.resultValidation?.status, "failed");
  assert.equal(invalid.structuredResult, undefined);
  assert.equal(invalid.rawStructuredResult, '{"rows":"three"}');
  const minimal = formatSubagentExecutionPrompt({ description: "Inspect", prompt: "Report findings." }, {
    inputPaths: [], manifestPath: "handoff.json", privateWorkspacePath: "subagents/child",
  });
  assert.match(minimal, /Report findings/);
  assert.doesNotMatch(minimal, /Brief version|takes precedence/);
});
