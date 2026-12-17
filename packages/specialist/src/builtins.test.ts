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
import { BUILTIN_SPECIALISTS, BUILTIN_SPECIALIST_SKILL_SETS, validateBuiltinSpecialistSkills } from "./builtins.js";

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

test("the Mathematician mounts its two-Skill set, and a role outside the set map still mounts exactly one", () => {
  // The role deliberately does not mirror a single role Skill, so the set map
  // is the only place its expectation can come from.
  assert.deepEqual(BUILTIN_SPECIALIST_SKILL_SETS, { mathematician: ["derivation-planning", "stevin-mathematics"] });
  const mathematician = BUILTIN_SPECIALISTS.find(({ id }) => id === "builtin-mathematician");
  assert.ok(mathematician);
  assert.deepEqual(mathematician.enabledSkillIds, ["derivation-planning", "stevin-mathematics"]);
  assert.deepEqual(mathematician.connectorIds, ["stevin"]);
  assert.deepEqual(validateBuiltinSpecialistSkills([mathematician], new Set(BUNDLED_SKILL_IDS)), []);

  // One missing Skill of the set is a mapping error, not a pass.
  const missingOne = new Set(BUNDLED_SKILL_IDS.filter(id => id !== "stevin-mathematics"));
  assert.deepEqual(validateBuiltinSpecialistSkills([mathematician], missingOne),
    ["builtin-mathematician: expected bundled skills derivation-planning, stevin-mathematics"]);

  // An unlisted two-Skill built-in is still rejected: the set map is an explicit
  // registry, not a rule that any two Skills satisfy.
  const unlisted = { ...mathematician, id: "builtin-two-skill-role", name: "two-skill-role" };
  assert.deepEqual(validateBuiltinSpecialistSkills([unlisted], new Set(BUNDLED_SKILL_IDS)),
    ["builtin-two-skill-role: expected bundled skill two-skill-role"]);

  // The one-Skill roles are unchanged by the set map: two Skills still fail.
  const reportWriter = BUILTIN_SPECIALISTS.find(({ id }) => id === "builtin-report-writer");
  assert.ok(reportWriter);
  const widened = { ...reportWriter, enabledSkillIds: ["report-writer", "derivation-planning"] };
  assert.deepEqual(validateBuiltinSpecialistSkills([widened], new Set(BUNDLED_SKILL_IDS)),
    ["builtin-report-writer: expected bundled skill report-writer"]);
});

test("the Mathematician's instructions keep the four Stevin boundary rules", () => {
  const mathematician = BUILTIN_SPECIALISTS.find(({ id }) => id === "builtin-mathematician");
  assert.ok(mathematician);
  // Nothing it writes is a proof; only Stevin's record marks a row proved.
  assert.match(mathematician.instructions, /Nothing you write is a proof/u);
  assert.match(mathematician.instructions, /proved only when Stevin's record says the Lean kernel accepted/u);
  // The person signs on Stevin's page; the specialist never signs or asks a tool to.
  assert.match(mathematician.instructions, /person signs each Lean statement on Stevin's own page/u);
  assert.match(mathematician.instructions, /You never sign, and you never ask a tool to sign on their behalf/u);
  // Stevin spends its own model key, so only requested work is started.
  assert.match(mathematician.instructions, /Stevin installation's own model key/u);
  assert.match(mathematician.instructions, /start only what was asked/u);
  // Without the source: the labelled derivation, marked unchecked, no tools called.
  assert.match(mathematician.instructions, /When the stevin source is not mounted, or MCP is off, call none of its tools/u);
  assert.match(mathematician.instructions, /say plainly that it is unchecked/u);
  // It loads each of its Skills through the runtime's own route, like the other roles.
  assert.match(mathematician.instructions, /Hyperbot requires native read_skill/u);
  assert.match(mathematician.instructions, /Load derivation-planning through the runtime's supported Skill loader/u);
  assert.match(mathematician.instructions, /Load stevin-mathematics through the runtime's supported Skill loader/u);
});
