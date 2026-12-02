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


import { BUNDLED_SKILL_IDS } from "./skills.js";
import { BUILTIN_SPECIALISTS, BUILTIN_SPECIALIST_IDS, validateBuiltinSpecialistSkills } from "./builtins.js";

test("literature Specialist instructions require governed MCP retrieval", () => {
  const literature = BUILTIN_SPECIALISTS.find(({ id }) => id === "builtin-literature-searcher");
  assert.ok(literature);
  assert.match(literature.instructions, /only the governed literature MCP tools/u);
  assert.match(literature.instructions, /Do not run retrieval scripts or call literature APIs directly/u);
  assert.doesNotMatch(literature.instructions, /Prefer available scripts and real API calls/u);
});

test("research roles follow the selected runtime's Skill-loading route", () => {
  for (const id of ["literature-searcher", "evidence-extractor", "code-engineer", "result-evaluator", "report-writer"]) {
    const role = BUILTIN_SPECIALISTS.find(role => role.id === `builtin-${id}`);
    assert.ok(role);
    assert.match(role.instructions, /Hyperbot requires native read_skill/);
    assert.match(role.instructions, /mounted-file reads only when the runtime explicitly supports/);
    assert.doesNotMatch(role.instructions, /instead of paging read_skill|fall back to read_skill only if unavailable/);
  }
});


test("all built-in specialist roles resolve their bundled methodology, including the stable screening alias", () => {
  assert.deepEqual(validateBuiltinSpecialistSkills(BUILTIN_SPECIALISTS, new Set(BUNDLED_SKILL_IDS)), []);
  const missing = new Set<string>(BUNDLED_SKILL_IDS);
  missing.delete("assessment-screening");
  assert.deepEqual(validateBuiltinSpecialistSkills(BUILTIN_SPECIALISTS, missing), ["builtin-assessment-screener: expected bundled skill assessment-screening"]);
  const drifted = BUILTIN_SPECIALISTS.map(item => ({ ...item, enabledSkillIds: ["unknown"] }));
  assert.equal(validateBuiltinSpecialistSkills(drifted, new Set(BUNDLED_SKILL_IDS)).length, BUILTIN_SPECIALISTS.length);
});

test("every built-in Specialist mounts bundled Skills only and has a unique id and name", () => {
  const bundled = new Set<string>(BUNDLED_SKILL_IDS);
  for (const specialist of BUILTIN_SPECIALISTS) {
    for (const id of specialist.enabledSkillIds) assert.ok(bundled.has(id), `${specialist.id} mounts ${id}, which is not bundled`);
  }
  assert.equal(new Set(BUILTIN_SPECIALIST_IDS).size, BUILTIN_SPECIALISTS.length);
  assert.equal(new Set(BUILTIN_SPECIALISTS.map(({ name }) => name)).size, BUILTIN_SPECIALISTS.length);
});

test("the mathematician mounts the two mathematics Skills and the Stevin connector, and nothing else", () => {
  const mathematician = BUILTIN_SPECIALISTS.find(({ id }) => id === "builtin-mathematician");
  assert.ok(mathematician);
  assert.equal(mathematician.name, "mathematician");
  assert.equal(mathematician.builtIn, true);
  assert.equal(mathematician.capabilityAccess, "all");
  assert.deepEqual([...mathematician.enabledSkillIds].sort(), ["derivation-planning", "stevin-mathematics"]);
  assert.deepEqual(mathematician.connectorIds, ["stevin"]);
  // What the instructions must hold: which Skill does what, that only Stevin's
  // record marks a row proved, that only the person signs, that Stevin's work
  // is paid by Stevin, and what to deliver without Stevin.
  assert.match(mathematician.instructions, /derivation-planning skill for the argument/u);
  assert.match(mathematician.instructions, /stevin-mathematics skill to conduct a Stevin page/u);
  assert.match(mathematician.instructions, /Hyperbot requires native read_skill/u);
  const withoutStevinSkill = new Set<string>(BUNDLED_SKILL_IDS);
  withoutStevinSkill.delete("stevin-mathematics");
  assert.deepEqual(validateBuiltinSpecialistSkills([mathematician], withoutStevinSkill),
    ["builtin-mathematician: expected bundled skills derivation-planning, stevin-mathematics"]);
  assert.deepEqual(validateBuiltinSpecialistSkills([{ ...mathematician, enabledSkillIds: ["derivation-planning"] }], new Set(BUNDLED_SKILL_IDS)).length, 1);
  assert.match(mathematician.instructions, /Nothing you write is a proof/u);
  assert.match(mathematician.instructions, /proved only when Stevin's record marks it proved/u);
  assert.match(mathematician.instructions, /never ask a tool to/u);
  assert.match(mathematician.instructions, /Stevin installation's own model key and daily limit/u);
  assert.match(mathematician.instructions, /Without the Stevin connector, deliver the labelled derivation and say that it is unchecked/u);
});
