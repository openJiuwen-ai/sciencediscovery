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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { composeSystemPrompt } from "../agent-run/agent-runtime.js";
import type { AgentRuntimeOptions } from "../agent-run/agent-runtime.js";
import { environmentToolsAvailable } from "./index.js";

test("an external-only Runner still gives the Agent its environment tools", () => {
  assert.equal(environmentToolsAvailable({
    scientificEnvs: { available: false, external: { supported: true } },
  }), true);
});

test("a ready managed base keeps the environment tools", () => {
  assert.equal(environmentToolsAvailable({
    scientificEnvs: { available: true, external: { supported: false } },
  }), true);
});

test("a Runner with no usable environment route keeps them hidden", () => {
  assert.equal(environmentToolsAvailable({
    scientificEnvs: { available: false, external: { supported: false } },
  }), false);
  assert.equal(environmentToolsAvailable({}), false);
  assert.equal(environmentToolsAvailable(undefined), false);
});

test("the shared prompt composer gives a subagent the external-only branch", () => {
  const options = {
    environments: [{ id: "ext", kind: "external", language: "python", name: "ext" }],
    managedEnvironmentsAvailable: false,
  } as unknown as AgentRuntimeOptions;
  const prompt = composeSystemPrompt(options, new Set(["environment_list"]), []).systemPrompt;
  assert.match(prompt, /External scientific environments are available/u);
  // Same contract as the managed branch and as run_shell's parameter description.
  assert.match(prompt, /To run in one, pass run_shell an environment ID copied from that list/u);
  assert.match(prompt, /run_shell without environment_id uses an active external Session selection or global-default external environment on the local Runner, and otherwise uses the system Shell sandbox \(a Managed Session selection on the local Runner resolves to no environment id, i\.e\., the system Shell sandbox\)/u);
  assert.match(prompt, /on the local Runner, an active external Session selection, global-default external environment, or Managed Session selection suppresses an explicit environment_id/u);
  assert.doesNotMatch(prompt, /Select an [Ee]nvironment ID/u);
  assert.doesNotMatch(prompt, /Managed scientific environments can contain/u);
});

test("the shared prompt composer keeps the managed branch when the base is installed", () => {
  const options = {
    environments: [{ id: "task", kind: "task", language: "python", name: "task" }],
    managedEnvironmentsAvailable: true,
  } as unknown as AgentRuntimeOptions;
  const prompt = composeSystemPrompt(options, new Set(["environment_list"]), []).systemPrompt;
  assert.match(prompt, /Managed scientific environments can contain/u);
  assert.doesNotMatch(prompt, /External scientific environments are available/u);
});
