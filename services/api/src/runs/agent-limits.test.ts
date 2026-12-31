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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import {
  applyRunAgentLimits,
  normalizeAgentLimits,
  unsupportedAgentLimits,
  SUBAGENT_TOOL_NAMES,
} from "./agent-limits.js";

describe("normalizeAgentLimits (#3168)", () => {
  test("absent means no limits", () => {
    assert.equal(normalizeAgentLimits(undefined), undefined);
    assert.equal(normalizeAgentLimits(null), undefined);
    assert.equal(normalizeAgentLimits({}), undefined);
  });

  test("rejects a non-object and unknown keys", () => {
    assert.throws(() => normalizeAgentLimits([]), /agentLimits must be an object/);
    assert.throws(() => normalizeAgentLimits({ bogus: 1 }), /agentLimits.bogus is not supported/);
  });

  test("maxModelTurns must be an integer in 1..128", () => {
    assert.equal(normalizeAgentLimits({ maxModelTurns: 2 })?.maxModelTurns, 2);
    assert.throws(() => normalizeAgentLimits({ maxModelTurns: 0 }), /between 1 and 128/);
    assert.throws(() => normalizeAgentLimits({ maxModelTurns: 129 }), /between 1 and 128/);
    assert.throws(() => normalizeAgentLimits({ maxModelTurns: 1.5 }), /between 1 and 128/);
    assert.throws(() => normalizeAgentLimits({ maxModelTurns: "2" }), /between 1 and 128/);
  });

  test("allowedToolNames trims, dedupes, and accepts an empty list (no tools)", () => {
    assert.deepEqual(normalizeAgentLimits({ allowedToolNames: ["web_search", " web_search ", "read_file"] })?.allowedToolNames, [
      "web_search",
      "read_file",
    ]);
    assert.deepEqual(normalizeAgentLimits({ allowedToolNames: [] })?.allowedToolNames, []);
    assert.throws(() => normalizeAgentLimits({ allowedToolNames: "web_search" }), /must be an array/);
    assert.throws(() => normalizeAgentLimits({ allowedToolNames: [""] }), /non-empty tool names/);
  });

  test("disable flags must be booleans", () => {
    const limits = normalizeAgentLimits({ disableSubagents: true, disableHumanInput: true });
    assert.equal(limits?.disableSubagents, true);
    assert.equal(limits?.disableHumanInput, true);
    assert.throws(() => normalizeAgentLimits({ disableSubagents: "yes" }), /must be a boolean/);
  });
});

describe("applyRunAgentLimits (#3168)", () => {
  test("no-op when the run has no limits", () => {
    const profile = { budget: {}, toolPolicy: { deniedToolNames: [] } };
    applyRunAgentLimits(profile, undefined);
    assert.deepEqual(profile, { budget: {}, toolPolicy: { deniedToolNames: [] } });
  });

  test("sets the turn bound, the allowlist and the subagent denials", () => {
    const profile: { budget: { maxModelTurns?: number }; toolPolicy: { allowedToolNames?: string[]; deniedToolNames: string[] } } = {
      budget: {},
      toolPolicy: { deniedToolNames: [] },
    };
    applyRunAgentLimits(profile, {
      maxModelTurns: 2,
      allowedToolNames: ["web_search"],
      disableSubagents: true,
      disableHumanInput: true,
    });
    assert.equal(profile.budget.maxModelTurns, 2);
    assert.deepEqual(profile.toolPolicy.allowedToolNames, ["web_search"]);
    for (const name of SUBAGENT_TOOL_NAMES) assert.ok(profile.toolPolicy.deniedToolNames.includes(name));
  });

  test("the run's own allowlist replaces the specialist set", () => {
    const profile = { budget: {}, toolPolicy: { allowedToolNames: ["old"], deniedToolNames: [] } };
    applyRunAgentLimits(profile, { allowedToolNames: ["web_search"] });
    assert.deepEqual(profile.toolPolicy.allowedToolNames, ["web_search"]);
  });
});

describe("unsupportedAgentLimits (#3168)", () => {
  test("absence is always supported", () => {
    assert.equal(unsupportedAgentLimits("jiuwenswarm", undefined), undefined);
    assert.equal(unsupportedAgentLimits("native", {}), undefined);
  });

  test("JiuwenSwarm cannot honor a turn cap", () => {
    assert.match(unsupportedAgentLimits("jiuwenswarm", { maxModelTurns: 2 }) ?? "", /not supported by the JiuwenSwarm executor/);
  });

  test("Hyperbot fixed route cannot honor an allowlist", () => {
    assert.match(
      unsupportedAgentLimits("hyperbot", { allowedToolNames: ["web_search"] }, { hyperbotFixed: true }) ?? "",
      /Hyperbot fixed route/,
    );
  });

  test("the supported executor/limit combinations pass", () => {
    assert.equal(unsupportedAgentLimits("native", { maxModelTurns: 2, allowedToolNames: ["web_search"], disableSubagents: true, disableHumanInput: true }), undefined);
    assert.equal(unsupportedAgentLimits("hyperbot", { allowedToolNames: ["web_search"] }, { hyperbotFixed: false }), undefined);
    assert.equal(unsupportedAgentLimits("hyperbot", { maxModelTurns: 2 }, { hyperbotFixed: true }), undefined);
  });
});
