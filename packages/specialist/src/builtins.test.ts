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
import { readFile } from "node:fs/promises";

import { BUNDLED_SKILL_IDS } from "./skills.js";
import { BUILTIN_SPECIALISTS, validateBuiltinSpecialistSkills } from "./builtins.js";

test("literature Specialist instructions require governed MCP retrieval", () => {
  const literature = BUILTIN_SPECIALISTS.find(({ id }) => id === "builtin-literature-searcher");
  assert.ok(literature);
  assert.match(literature.instructions, /only the governed literature MCP tools/u);
  assert.match(literature.instructions, /Never call literature APIs directly/u);
  assert.match(literature.instructions, /one simple query or identifier.*MCP tool directly/u);
  assert.match(literature.description, /related identifiers or queries together in one task/u);
  assert.match(literature.instructions, /multiple identifiers.*run_shell.*ptc_sources/u);
  assert.match(literature.instructions, /sd_tools\.batch_call/u);
  assert.match(literature.instructions, /native queries.*sd_tools\.batch_call.*detail="compact".*result\.data\.groups/u);
  assert.match(literature.instructions, /Never bypass denied access/u);
  assert.match(literature.instructions, /batch_call.*sourceId.*toolId.*get_paper.*arguments.*identifier/u);
  assert.doesNotMatch(literature.instructions, /Prefer available scripts and real API calls/u);
});

test("literature Skill keeps single lookups direct and batches governed retrieval", async () => {
  const skill = await readFile(new URL("../../../skills/literature-searcher/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /one identifier or a single bounded search.*MCP tool directly/u);
  assert.match(skill, /multiple identifiers.*run_shell.*ptc_sources/u);
  assert.match(skill, /sd_tools\.batch_call\(calls\)/u);
  assert.match(skill, /native `queries`.*sd_tools\.batch_call.*detail="compact".*result\.data\.groups.*partial_results/u);
  assert.match(skill, /Never bypass a permission denial/u);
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

test("code engineer enriches missing inputs in batches and keeps single lookups direct", async () => {
  const engineer = BUILTIN_SPECIALISTS.find(({ id }) => id === "builtin-code-engineer");
  assert.ok(engineer);
  const skill = await readFile(new URL("../../../skills/code-engineer/SKILL.md", import.meta.url), "utf8");
  for (const text of [engineer.instructions, skill]) {
    assert.match(text, /one (?:lookup|simple query or identifier).*directly/u);
    assert.match(text, /multiple identifiers.*run_shell.*ptc_sources/u);
    assert.match(text, /sd_tools\.batch_call/u);
    assert.match(text, /Never bypass/u);
  }
  assert.match(skill, /Keep self-contained calculations offline/u);
});
