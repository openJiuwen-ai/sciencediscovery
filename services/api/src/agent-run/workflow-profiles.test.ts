// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SkillCatalog } from "@sciencediscovery/specialist";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { selectedWorkflowContract, workflowCompletionFeedback } from "./workflow-contract.js";
import {
  availableWorkflowProfiles,
  createWorkflowActivation,
  inspectWorkflowProfiles,
  resolveWorkflowProfiles,
  workflowProfileDiagnostics,
} from "./workflow-profiles.js";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const skillId = "science-research-team";
const role = (name: string) => `builtin-${name}`;
// Inline fixture: the engine tests do not depend on whether the bundled
// science-research-team package currently declares workflow profiles.
const metadata: Record<string, unknown> = {
  execution_profiles: {
    version: 1,
    profiles: {
      knowledge: { description: "Literature retrieval and structured evidence extraction.",
        execution_contract: { version: 1, required_specialist_ids: [role("literature-searcher"), role("evidence-extractor")],
          after: { [role("evidence-extractor")]: [role("literature-searcher")] } } },
      data: { description: "Code-based analysis with independent result evaluation.",
        execution_contract: { version: 1, required_specialist_ids: [role("code-engineer"), role("result-evaluator")],
          after: { [role("result-evaluator")]: [role("code-engineer")] } } },
      "comparative-data": { description: "Compare study estimates with independent grouping review.",
        execution_contract: { version: 1, required_specialist_ids: [role("evidence-extractor"), role("code-engineer"), role("result-evaluator")],
          after: { [role("result-evaluator")]: [role("code-engineer")] },
          analysis_preflight: { engineer_id: role("code-engineer"), reviewer_id: role("result-evaluator") } } },
      report: { description: "Write requested final reports from active upstream stages.",
        execution_contract: { version: 1, required_specialist_ids: [role("report-writer")] } },
    },
    after: { [role("code-engineer")]: [role("evidence-extractor")],
      [role("report-writer")]: [role("evidence-extractor"), role("result-evaluator")] },
  },
};
const skill = { id: skillId, hash: "frozen-package", metadata };
const available = availableWorkflowProfiles([skill], new Set([skillId]));
const request = (profiles: string[]) => ({ skillId, profiles });

test("production profiles require only active knowledge, analysis and reporting stages", () => {
  const knowledge = resolveWorkflowProfiles(available, request(["knowledge"])).contract;
  assert.deepEqual(knowledge.required, [role("literature-searcher"), role("evidence-extractor")]);
  assert.equal(knowledge.analysisPreflight, undefined);
  const data = resolveWorkflowProfiles(available, request(["data"])).contract;
  assert.deepEqual(data.required, [role("code-engineer"), role("result-evaluator")]);
  assert.deepEqual(data.after.get(role("code-engineer")), []);
  assert.equal(data.analysisPreflight, undefined, "ordinary computation does not acquire two extra preflight tasks");
  const report = resolveWorkflowProfiles(available, request(["report"])).contract;
  assert.deepEqual(report.required, [role("report-writer")]);
  assert.deepEqual(report.after.get(role("report-writer")), []);
  const knowledgeReport = resolveWorkflowProfiles(available, request(["knowledge", "report"])).contract;
  assert.deepEqual(knowledgeReport.after.get(role("report-writer")), [role("evidence-extractor")]);
  assert.equal(knowledgeReport.required.includes(role("code-engineer")), false);
});

test("comparative analysis uses the production preflight for supplied data and literature-fed reports", () => {
  const supplied = resolveWorkflowProfiles(available, request(["comparative-data"])).contract;
  assert.equal(supplied.required.includes(role("literature-searcher")), false);
  assert.deepEqual(supplied.after.get(role("code-engineer")), [role("evidence-extractor")]);
  assert.deepEqual(supplied.analysisPreflight, { engineerId: role("code-engineer"), reviewerId: role("result-evaluator") });
  const full = resolveWorkflowProfiles(available, request(["knowledge", "comparative-data", "report"])).contract;
  assert.equal(full.required.length, 5);
  assert.deepEqual(full.after.get(role("report-writer")), [role("evidence-extractor"), role("result-evaluator")]);
  assert.match(workflowCompletionFeedback(full, [], new Set(["run"])) ?? "", /not completed/);
});

test("global availability keeps ordinary tasks unchanged and isolates malformed unselected packages", async () => {
  const activation = createWorkflowActivation({ available, required: false, validate() {}, async persist() { assert.fail("ordinary tasks must not persist a workflow"); } });
  await activation.activate();
  assert.equal(activation.contract, undefined);
  assert.equal(activation.needsSelection, false);
  const invalid = { id: "broken", hash: "bad", metadata: { execution_profiles: { version: 7 } } };
  assert.deepEqual(availableWorkflowProfiles([invalid], new Set()), []);
  assert.throws(() => availableWorkflowProfiles([invalid], new Set([invalid.id])), /Invalid/);
});

test("explicit workflow selection requires stages and validates before persistence", async () => {
  let writes = 0;
  const activation = createWorkflowActivation({ available, required: true, validate(contract) {
    if (contract.required.includes(role("code-engineer"))) throw new Error("engineer is disabled");
  }, async persist() { writes++; } });
  assert.equal(activation.needsSelection, true);
  await assert.rejects(activation.activate(), /task.workflow/);
  await assert.rejects(activation.activate(request(["unknown"])), /Unknown/);
  await assert.rejects(activation.activate(request(["data"])), /disabled/);
  assert.equal(writes, 0);
  assert.equal(activation.contract, undefined);
  await activation.activate(request(["knowledge"]));
  assert.equal(activation.needsSelection, false);
  assert.equal(writes, 1);
});

test("parallel initial dispatches share one immutable declaration and cannot downgrade it", async () => {
  const writes: unknown[] = [];
  const activation = createWorkflowActivation({ available, required: true, validate() {}, async persist(selection) { writes.push(selection); } });
  await Promise.all([activation.activate(request(["knowledge", "report"])), activation.activate(request(["report", "knowledge"]))]);
  assert.equal(writes.length, 1);
  await assert.rejects(activation.activate(request(["report"])), /fixed for this request/);
  assert.equal(activation.contract?.required.length, 3);
});

test("continuations restore the pinned stages and compose custom signoff without copying scientific policy", async () => {
  const base = selectedWorkflowContract([{ id: "delivery", metadata: { execution_contract: {
    version: 1, required_specialist_ids: [role("report-writer"), "custom-signoff"], after: { "custom-signoff": [role("report-writer")] },
  } } }]);
  const resolved = resolveWorkflowProfiles(available, request(["knowledge", "comparative-data", "report"]), base);
  const restored = createWorkflowActivation({ available, base, retained: resolved.selection, required: true, validate() {},
    async persist() { assert.fail("restored declarations need no write"); } });
  await restored.activate();
  assert.equal(restored.contract?.required.length, 6);
  assert.deepEqual(restored.contract?.after.get("custom-signoff"), [role("report-writer")]);
  assert.ok(restored.contract?.analysisPreflight);
  assert.throws(() => createWorkflowActivation({ available: available.map(item => ({ ...item, skillHash: "changed" })), retained: resolved.selection,
    required: true, validate() {}, async persist() {} }), /package changed/);
});

test("failed persistence leaves no active contract and a bounded declaration can be retried", async () => {
  let writes = 0;
  const activation = createWorkflowActivation({ available, required: true, validate() {}, async persist() { if (++writes === 1) throw new Error("disk error"); } });
  await assert.rejects(activation.activate(request(["data"])), /disk error/);
  assert.equal(activation.contract, undefined);
  await activation.activate(request(["data"]));
  assert.equal(writes, 2);
  for (const input of [request([]), request(["unknown"]), { skillId: "not-enabled", profiles: ["data"] }]) {
    assert.throws(() => resolveWorkflowProfiles(available, input));
  }
});

test("diagnostics expose available, missing, silently skipped and requested workflows", () => {
  const ordinary = { id: "ordinary-skill", hash: "ordinary", metadata: {} };
  const broken = { id: "broken", hash: "bad", metadata: { execution_profiles: { version: 7 } } };
  const inspection = inspectWorkflowProfiles([skill, ordinary, broken], new Set());
  assert.deepEqual(inspection.available.map(item => item.skillId), [skillId]);
  assert.deepEqual(inspection.missingProfiles, ["ordinary-skill"]);
  assert.deepEqual(inspection.invalidProfiles, ["broken"]);
  assert.deepEqual(workflowProfileDiagnostics(inspection, [skillId, "library-skill", skillId]), {
    profilesAvailable: 4,
    workflowSkills: [{ skillId, profiles: ["knowledge", "data", "comparative-data", "report"] }],
    missingProfiles: ["ordinary-skill"],
    invalidProfiles: ["broken"],
    requestedSkillIds: ["library-skill", skillId],
  });
});

test("bundled science-research-team declares the production workflow profiles", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "workflow-profiles-bundled-"));
  context.after(async () => { await rm(dataDir, { force: true, recursive: true }); });
  const catalog = new SkillCatalog(dataDir, repositoryRoot);
  await catalog.load();
  const team = catalog.resolve(["science-research-team"])[0]!;
  const inspection = inspectWorkflowProfiles([team], new Set([skillId]));
  assert.deepEqual(inspection.missingProfiles, []);
  assert.deepEqual(inspection.invalidProfiles, []);
  assert.deepEqual(inspection.available.map(item => item.skillId), [skillId]);
  assert.deepEqual(inspection.available[0]!.profiles.map(profile => profile.id),
    ["knowledge", "data", "comparative-data", "report"]);
  assert.deepEqual(inspection.available[0]!.profiles.find(profile => profile.id === "comparative-data")?.contract.analysisPreflight,
    { engineerId: role("code-engineer"), reviewerId: role("result-evaluator") });
  const diagnostics = workflowProfileDiagnostics(inspection, ["science-research-team"]);
  assert.equal(diagnostics.profilesAvailable, 4);
  assert.deepEqual(diagnostics.requestedSkillIds, ["science-research-team"]);
});

test("custom workflows compose their own roles and reject conditional cycles before dispatch", () => {
  const custom = { id: "dataset-pipeline", hash: "custom-v1", metadata: { execution_profiles: { version: 1,
    profiles: {
      transform: { description: "Transform supplied data", execution_contract: { version: 1, required_specialist_ids: ["transformer"] } },
      validate: { description: "Validate output", execution_contract: { version: 1, required_specialist_ids: ["validator"] } },
    }, after: { validator: ["transformer"] },
  } } };
  const declared = availableWorkflowProfiles([custom], new Set([custom.id]));
  const resolved = resolveWorkflowProfiles(declared, { skillId: custom.id, profiles: ["validate", "transform"] });
  assert.deepEqual(resolved.contract.after.get("validator"), ["transformer"]);
  assert.equal(resolved.contract.analysisPreflight, undefined);
  const cycle = { ...custom, metadata: { execution_profiles: { ...custom.metadata.execution_profiles,
    after: { validator: ["transformer"], transformer: ["validator"] } } } };
  assert.throws(() => resolveWorkflowProfiles(availableWorkflowProfiles([cycle], new Set([cycle.id])),
    { skillId: cycle.id, profiles: ["transform", "validate"] }), /cycle/);
});
