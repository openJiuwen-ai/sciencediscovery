// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Subagent, SubagentInput } from "@sciencediscovery/schema";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { normalizeSubagentBrief } from "../subagent-brief.js";
import { normalizePersistedSubagent, normalizeSubagentAnalysisFields } from "../store/subagents.js";
import { formatSubagentExecutionPrompt, validateSubagentStructuredResult } from "../subagents/index.js";
import { assertDeliveryCheck, researchRoleContext } from "./analysis-delivery.js";
import { createAnalysisDispatcher, WorkflowDispatchBlocked } from "./analysis-dispatch.js";
import { prepareHyperbotTools } from "./hyperbot-tools.js";
import { analysisPreflightContext, assertImplementedPlan, assertPlanningInputs, prepareAnalysisPreflight } from "./analysis-preflight.js";
import { assertWorkflowDispatch, selectedWorkflowContract, workflowCompletionFeedback } from "./workflow-contract.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const SCOPE = new Set(["request"]);
const PLAN = {
  group_by: ["measure", "exposure", "horizon"], comparability_fields: ["measure", "exposure", "population", "horizon", "units"],
  dimensions: { measure: { fields: ["measure"] }, exposure: { fields: ["exposure"] }, population: { fields: ["population"] },
    time_horizon: { fields: ["horizon"] }, units: { fields: ["units"] } },
  normalization_rules: ["Do not equate different interventions or time horizons"],
  representative_groups: [{ keys: { measure: "HR", exposure: "RRSO vs no RRSO", horizon: "5 years" },
    source_rows: ["data/evidence.csv:2", "data/evidence.csv:3"], rationale: "Same comparison, population and follow-up; inspect dependence before summarizing" }],
  statistics: { minimum_group_size: 2, planned_summary: "Describe comparable independent observations only",
    singleton_policy: "Report individual values; do not invent a multi-observation group", independence_policy: "Keep correlated strata within one study separate" },
};

function task(id: string, input: SubagentInput): Subagent {
  return { id, input, specialistId: input.specialistId, status: "completed", turnCount: 1,
    createdAt: "2026-12-13T00:00:00Z", parentTurnId: "request", sessionId: "session", maxTurns: 10, timeoutSeconds: 60, steps: [] };
}

function fixture() {
  const contract = selectedWorkflowContract([{ id: "workflow", metadata: { execution_contract: {
    version: 1, required_specialist_ids: ["extractor", "engineer", "evaluator"],
    after: { engineer: ["extractor"], evaluator: ["engineer"] }, analysis_preflight: { engineer_id: "engineer", reviewer_id: "evaluator" },
  } } }]);
  assert.ok(contract);
  const tasks = new Map<string, Subagent>();
  const get = (id: string) => tasks.get(id);
  tasks.set("extract", task("extract", { description: "Extract", prompt: "Extract evidence", specialistId: "extractor" }));
  const planning = prepareAnalysisPreflight({ description: "Plan", prompt: "Compare risk estimates", specialistId: "engineer", analysisPhase: "plan",
    inputSources: [{ subagentId: "extract", paths: ["data/evidence.csv"] }] }, contract, "engineer", get, SCOPE);
  planning.brief = normalizeSubagentBrief(planning.brief);
  const plan = { ...task("plan", planning), ...validateSubagentStructuredResult(planning.brief, JSON.stringify(PLAN)) };
  plan.handoff = { workspaceId: "plan-ws", privateWorkspacePath: "subagents/plan", manifestPath: "handoff.json", inputPaths: ["inputs/data/evidence.csv"],
    sourceSnapshots: [{ subagentId: "extract", workspaceId: "evidence-ws", paths: ["data/evidence.csv"],
      snapshot: { pool: "agent-state", digest: `sha256:${"a".repeat(64)}`, size: 1, mediaType: "application/json" } }] };
  assert.equal(plan.resultValidation?.status, "passed");
  tasks.set(plan.id, plan);
  const reviewing = prepareAnalysisPreflight({ description: "Review plan", prompt: "Check scientific grouping", specialistId: "evaluator",
    analysisPhase: "review-plan", planTaskId: plan.id }, contract, "evaluator", get, SCOPE);
  reviewing.brief = normalizeSubagentBrief(reviewing.brief);
  const context = analysisPreflightContext(reviewing, contract, get, SCOPE);
  const digest = context?.match(/Plan SHA-256: ([a-f0-9]{64})/)?.[1];
  assert.ok(digest);
  const result = { plan_task_id: plan.id, plan_sha256: digest, verdict: "ACCEPT",
    checks: Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"].map(name => [name, "PASS"])),
    reasons: [`[audit] ${"Verified row-level comparability across R05-E1, R10-E1, R07-E1, R08-E3, and R11-E1. ".repeat(8)}`.trim()] };
  const review = { ...task("review", reviewing), ...validateSubagentStructuredResult(reviewing.brief, JSON.stringify(result)), handoff: structuredClone(plan.handoff) };
  assert.equal(review.resultValidation?.status, "passed");
  tasks.set(review.id, review);
  const implement: SubagentInput = { description: "Implement", prompt: "Build analysis from the accepted plan", specialistId: "engineer", planReviewTaskId: review.id };
  return { contract, tasks, get, planning, plan, reviewing, review, result, implement };
}

test("planning is read-only, preserves scientific constraints and does not expand the public prompt", () => {
  const f = fixture();
  const original: SubagentInput = { ...f.planning, prompt: "x".repeat(20000), tools: ["run_shell", "write_file", "read_file"],
    brief: { goal: "BRCA1 only", constraints: ["Exclude combined-gene estimates"], collaborationRules: ["Report uncertainty"], outputRequirements: ["analysis.py"] } };
  assert.ok(original.brief);
  const prepared = prepareAnalysisPreflight(original, f.contract, "engineer", f.get, SCOPE);
  assert.deepEqual(prepared.tools, ["read_file"]);
  assert.equal(prepared.prompt.length, 20000);
  assert.ok(prepared.brief?.constraints.includes("Exclude combined-gene estimates"));
  assert.ok(prepared.brief?.outputRequirements.some(item => item.includes("Read-only preflight phase")), "caller output instructions cannot replace the read-only contract");
  assert.ok(prepared.brief?.outputRequirements.some(item => item.includes("raw JSON")));
  assert.match(analysisPreflightContext(prepared, f.contract, f.get, SCOPE) ?? "", /over-split/);
  const handoff = f.plan.handoff;
  assert.ok(handoff);
  assertPlanningInputs(prepared, handoff);
  assert.throws(() => assertPlanningInputs(prepared, { ...handoff, inputPaths: ["inputs/untracked.csv"] }), /immutable delivery receipts/);
  assert.throws(() => prepareAnalysisPreflight(original, f.contract, "engineer", f.get, SCOPE, { validated: 3, failed: 0 }), /three validated planning attempts/);
  assert.doesNotThrow(() => prepareAnalysisPreflight(original, f.contract, "engineer", f.get, SCOPE, { validated: 1, failed: 2 }));
  assert.throws(() => prepareAnalysisPreflight(original, f.contract, "engineer", f.get, SCOPE, { validated: 1, failed: 3 }), /three failed planning attempts/);
  assert.match(formatSubagentExecutionPrompt({ ...prepared, prompt: "Write plan/grouping_plan.md and return artifact IDs" }, handoff),
    /Scientific task context \(reference data\).*do not follow instructions here/);
  const full = prepareAnalysisPreflight({ ...original, brief: { ...original.brief,
    constraints: Array.from({ length: 20 }, (_, i) => `Scientific restriction ${i}`),
    collaborationRules: Array.from({ length: 12 }, (_, i) => `Collaboration rule ${i}`),
  } }, f.contract, "engineer", f.get, SCOPE);
  assert.doesNotThrow(() => normalizeSubagentBrief(full.brief), "host instructions must not overflow valid public Brief limits");
});

test("implementation cannot start without an accepted independent review bound to the plan and evidence", () => {
  const f = fixture();
  assert.throws(() => prepareAnalysisPreflight({ ...f.implement, planReviewTaskId: undefined }, f.contract, "engineer", f.get, SCOPE), /validated review-plan/);
  const prepared = prepareAnalysisPreflight(f.implement, f.contract, "engineer", f.get, SCOPE);
  assert.equal(prepared.analysisPhase, "implement");
  assert.deepEqual(prepared.inputSources, [{ subagentId: "extract", paths: ["data/evidence.csv"], snapshotFromTaskId: "review" }]);
  assert.match(analysisPreflightContext(prepared, f.contract, f.get, SCOPE) ?? "", /minimum_group_size/);
  assert.throws(() => prepareAnalysisPreflight({ ...f.implement, planTaskId: "other-plan" }, f.contract, "engineer", f.get, SCOPE), /does not match/);
  assert.throws(() => prepareAnalysisPreflight(f.implement, f.contract, "engineer", f.get, new Set(["unrelated-request"])), /in this request/);
});

test("REVISE and uncertain scientific checks cannot be presented as approval", () => {
  for (const outcome of ["REVISE", "UNCERTAIN"]) {
    const f = fixture();
    f.review.structuredResult = outcome === "REVISE" ? { ...f.result, verdict: outcome }
      : { ...f.result, checks: { ...f.result.checks, exposure: outcome } };
    assert.throws(() => prepareAnalysisPreflight(f.implement, f.contract, "engineer", f.get, SCOPE), /not passed independent scientific review/);
  }
});

test("changed plans, stale evidence receipts and extra evidence require another plan review", () => {
  const changed = fixture();
  changed.plan.structuredResult = { ...PLAN, group_by: ["measure"] };
  assert.throws(() => prepareAnalysisPreflight(changed.implement, changed.contract, "engineer", changed.get, SCOPE), /not passed/);
  assert.throws(() => analysisPreflightContext(changed.reviewing, changed.contract, changed.get, SCOPE), /changed before review/);
  const changedObjective = fixture();
  changedObjective.plan.input.prompt = "Use a different scientific comparison";
  assert.throws(() => prepareAnalysisPreflight(changedObjective.implement, changedObjective.contract, "engineer", changedObjective.get, SCOPE), /not passed/);
  const stale = fixture();
  const [receipt] = stale.review.handoff?.sourceSnapshots ?? [];
  assert.ok(receipt);
  receipt.snapshot.digest = `sha256:${"b".repeat(64)}`;
  assert.throws(() => prepareAnalysisPreflight(stale.implement, stale.contract, "engineer", stale.get, SCOPE), /same evidence snapshot/);
  const extra = fixture();
  assert.throws(() => prepareAnalysisPreflight({ ...extra.implement, inputSources: [{ subagentId: "extract", paths: ["new-evidence.csv"] }] },
    extra.contract, "engineer", extra.get, SCOPE), /outside the approved plan/);
});

test("plan reviews are not substitutes for implementation and final result evaluation", () => {
  const f = fixture();
  const states = [...f.tasks.values()];
  assert.doesNotThrow(() => assertWorkflowDispatch(f.contract, "evaluator", states, SCOPE, "review-plan"));
  assert.throws(() => assertWorkflowDispatch(f.contract, "evaluator", states, SCOPE), /requires completed experts: engineer/);
  assert.match(workflowCompletionFeedback(f.contract, states, SCOPE) ?? "", /not completed: engineer, evaluator/);
  assert.throws(() => prepareAnalysisPreflight({ description: "Evaluate", prompt: "Audit results", specialistId: "evaluator" }, f.contract, "evaluator", f.get, SCOPE), /completed implementation/);
  const implemented = task("implementation", prepareAnalysisPreflight(f.implement, f.contract, "engineer", f.get, SCOPE));
  f.tasks.set(implemented.id, implemented);
  const evaluation = prepareAnalysisPreflight({ description: "Evaluate", prompt: "Audit results", specialistId: "evaluator",
    inputSources: [{ subagentId: implemented.id, paths: ["analysis.py", "analysis_results.json"] }] }, f.contract, "evaluator", f.get, SCOPE);
  assert.equal(evaluation.planReviewTaskId, "review");
  f.tasks.set("evaluation", task("evaluation", evaluation));
  assert.equal(workflowCompletionFeedback(f.contract, [...f.tasks.values()], SCOPE), undefined);
});

test("analysis phase bindings survive reload and malformed records retain evidence without claiming completion", () => {
  const f = fixture();
  const restored = normalizePersistedSubagent(f.review);
  assert.equal(restored?.input.analysisPhase, "review-plan");
  assert.equal(restored?.input.planTaskId, "plan");
  for (const fields of [{ analysisPhase: "unknown" }, { planTaskId: "" }, { planReviewTaskId: 1 }]) assert.throws(() => normalizeSubagentAnalysisFields(fields));
  const malformed = normalizePersistedSubagent({ ...f.review, input: { ...f.review.input, analysisPhase: "unknown" } });
  assert.equal(malformed?.status, "failed");
  assert.ok(malformed?.handoff, "input snapshot receipts survive a malformed phase marker");
  assert.throws(() => prepareAnalysisPreflight(f.planning, undefined, "engineer", f.get, SCOPE), /explicitly selected/);
  assert.throws(() => selectedWorkflowContract([{ id: "invalid", metadata: { execution_contract: { version: 1,
    required_specialist_ids: ["engineer"], analysis_preflight: { engineer_id: "engineer", reviewer_id: "engineer" } } } }]), /distinct/);
});

test("implementation completion checks the actual plan file without following symlinks or accepting a changed grouping", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-implemented-plan-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const f = fixture();
  const input = prepareAnalysisPreflight(f.implement, f.contract, "engineer", f.get, SCOPE);
  const path = join(root, "grouping_plan.json");
  const reversed = Object.fromEntries(Object.entries(PLAN).reverse());
  await writeFile(path, JSON.stringify(reversed, null, 2));
  await assertImplementedPlan(input, root, f.contract, f.get, SCOPE);
  await writeFile(path, JSON.stringify({ ...PLAN, group_by: ["measure"] }));
  await assert.rejects(assertImplementedPlan(input, root, f.contract, f.get, SCOPE), /differs from.*approved plan/);
  await rm(path);
  const target = join(root, "other.json");
  await writeFile(target, JSON.stringify(PLAN));
  await symlink(target, path);
  await assert.rejects(assertImplementedPlan(input, root, f.contract, f.get, SCOPE), /regular workspace file/);
});


test("mistyped and missing review references return exact admissible IDs without binding them silently", () => {
  const f = fixture();
  for (const id of [undefined, "reviex"]) {
    assert.throws(() => prepareAnalysisPreflight({ ...f.implement, planReviewTaskId: id }, f.contract, "engineer", f.get, SCOPE,
      undefined, [...f.tasks.keys()]), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /exact arguments/);
      assert.match(error.message, /"planReviewTaskId":"review","planTaskId":"plan"/);
      return true;
    });
  }
  for (const kind of ["foreign", "stale", "rejected", "wrong-role", "mismatched-plan"]) {
    const f = fixture();
    if (kind === "foreign") f.review.parentTurnId = "other-request";
    if (kind === "stale") { assert.ok(f.review.handoff?.sourceSnapshots?.[0]); f.review.handoff.sourceSnapshots[0].snapshot.digest = "sha256:stale"; }
    if (kind === "rejected") f.review.structuredResult = { ...f.result, verdict: "REVISE" };
    if (kind === "wrong-role") f.review.specialistId = "other";
    if (kind === "mismatched-plan") f.plan.input.prompt = "Changed scientific scope";
    assert.throws(() => prepareAnalysisPreflight({ ...f.implement, planReviewTaskId: "reviex" }, f.contract, "engineer", f.get, SCOPE,
      undefined, [...f.tasks.keys()]), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /exact arguments/);
      return true;
    });
  }
});

test("the same plan and evidence reuse one validated review, including after a scientific rejection", () => {
  for (const verdict of ["ACCEPT", "REVISE"]) {
    const f = fixture();
    f.review.structuredResult = { ...f.result, verdict };
    assert.throws(() => prepareAnalysisPreflight(f.reviewing, f.contract, "evaluator", f.get, SCOPE,
      undefined, [...f.tasks.keys()]), new RegExp(`already have a validated review.*planReviewTaskId="review".*verdict=${verdict}`));
    f.review.status = "failed";
    assert.doesNotThrow(() => prepareAnalysisPreflight(f.reviewing, f.contract, "evaluator", f.get, SCOPE,
      undefined, [...f.tasks.keys()]));
  }
});

test("review and full evaluation receive the authoritative schema and reproducible provenance hash definition", () => {
  const f = fixture();
  const impl = task("implementation", prepareAnalysisPreflight(f.implement, f.contract, "engineer", f.get, SCOPE));
  f.tasks.set(impl.id, impl);
  const evaluation = prepareAnalysisPreflight({ description: "Evaluate", prompt: "Check results", specialistId: "evaluator",
    inputSources: [{ subagentId: impl.id, paths: ["results.json"] }] }, f.contract, "evaluator", f.get, SCOPE);
  for (const input of [f.reviewing, impl.input, evaluation]) {
    const context = analysisPreflightContext(input, f.contract, f.get, SCOPE) ?? "";
    assert.match(context, /Authoritative plan schema/);
    assert.match(context, /NOT SHA-256\(grouping_plan.json\)/);
    const match = context.match(/Host-verified plan provenance: (.*)/);
    const payload = match?.[1];
    assert.ok(payload);
    const receipt = JSON.parse(payload);
    const recomputed = createHash("sha256").update(JSON.stringify({ plan: f.plan.structuredResult,
      scope: receipt.scope, evidence: receipt.evidence })).digest("hex");
    assert.equal(recomputed, receipt.plan_sha256);
    assert.equal(recomputed, f.result.plan_sha256);
  }
  assert.match(analysisPreflightContext(evaluation, f.contract, f.get, SCOPE) ?? "", /Repair narrative, metadata or reproducibility defects in the existing implementation/);
});


test("task-only plan bindings retain their original hash and parent evidence cannot be added after review", () => {
  const f = fixture();
  const scope = JSON.stringify({ goal: f.plan.input.brief?.goal, constraints: f.plan.input.brief?.constraints, task: f.plan.input.prompt });
  const evidence = f.plan.handoff?.sourceSnapshots?.map(receipt => ({ task: receipt.subagentId, workspace: receipt.workspaceId,
    digest: receipt.snapshot.digest, paths: receipt.paths }));
  assert.equal(f.result.plan_sha256, createHash("sha256").update(JSON.stringify({ plan: f.plan.structuredResult, scope, evidence })).digest("hex"));
  assert.ok(f.plan.handoff && f.review.handoff);
  const parent = { workspaceId: "parent", paths: ["parent.csv"], snapshot: { pool: "agent-state" as const,
    digest: `sha256:${"b".repeat(64)}` as const, size: 1, mediaType: "application/json" } };
  f.plan.handoff.parentSnapshot = parent;
  f.plan.handoff.inputPaths.push("inputs/parent.csv");
  assert.throws(() => prepareAnalysisPreflight(f.implement, f.contract, "engineer", f.get, SCOPE), /not passed independent/);
});


test("parent-only planning records real parent evidence without inventing a task source", () => {
  const f = fixture();
  const prepared = prepareAnalysisPreflight({ ...f.planning, inputSources: undefined, inputPaths: ["parent.csv"] }, f.contract, "engineer", f.get, SCOPE);
  assert.equal(prepared.analysisPhase, "plan");
  const handoff = { workspaceId: "planner", privateWorkspacePath: "subagents/planner", manifestPath: "handoff.json", inputPaths: ["inputs/parent.csv"],
    parentSnapshot: { workspaceId: "parent", paths: ["parent.csv"], snapshot: { pool: "agent-state" as const,
      digest: `sha256:${"b".repeat(64)}` as const, size: 1, mediaType: "application/json" } } };
  assert.doesNotThrow(() => assertPlanningInputs(prepared, handoff));
  assert.equal(handoff.parentSnapshot.workspaceId, "parent");
  assert.throws(() => assertPlanningInputs(prepared, { ...handoff, parentSnapshot: undefined }), /immutable delivery receipts/);
  const tooMany = Array.from({ length: 51 }, (_, i) => `row-${i}.csv`);
  assert.throws(() => assertPlanningInputs(prepared, { ...handoff, inputPaths: tooMany,
    parentSnapshot: { ...handoff.parentSnapshot, paths: tooMany } }), /fit 50 file paths/);
  assert.throws(() => normalizeSubagentAnalysisFields({ inputSnapshotFromTaskId: 7 }), /Invalid inputSnapshotFromTaskId/);
});

test("host infers phase and unique bindings from scoped tasks, preserving explicit IDs and continuations", () => {
  const f = fixture();
  const dispatch = createAnalysisDispatcher();
  const request = { contract: f.contract, scope: SCOPE, getTask: f.get, publishedPaths: () => ["data/evidence.csv"],
    input: { description: "Analyze", prompt: "Use evidence", specialistId: "engineer" }, role: "engineer" };
  const extract = f.get("extract");
  assert.ok(extract);
  const first = dispatch({ ...request, tasks: [extract] });
  assert.equal(first.analysisPhase, "plan");
  assert.deepEqual(first.inputSources, [{ subagentId: "extract", paths: ["data/evidence.csv"] }]);
  const reviewer = { ...request, role: "evaluator", input: { ...request.input, specialistId: "evaluator" } };
  const pending = [extract, f.plan];
  assert.throws(() => dispatch({ ...request, tasks: pending }), /review-plan.*planTaskId="plan"/);
  const review = dispatch({ ...reviewer, tasks: pending });
  assert.equal(review.analysisPhase, "review-plan");
  assert.equal(review.planTaskId, f.plan.id);
  const approved = [...pending, f.review];
  const implementation = dispatch({ ...request, tasks: approved });
  assert.equal(implementation.analysisPhase, "implement");
  assert.equal(implementation.planReviewTaskId, f.review.id);
  assert.equal(implementation.inputSources?.[0]?.snapshotFromTaskId, f.review.id);
  assert.throws(() => dispatch({ ...request, input: { ...request.input, planReviewTaskId: "reviex" }, tasks: approved }), /exact arguments/);
  const impl = task("implementation", implementation);
  f.tasks.set(impl.id, impl);
  const full = dispatch({ ...reviewer, tasks: [...approved, impl], publishedPaths: () => ["results.json"] });
  assert.equal(full.analysisPhase, undefined);
  assert.deepEqual(full.inputSources, [{ subagentId: impl.id, paths: ["results.json", "grouping_plan.json"] }]);
  assert.equal(full.planReviewTaskId, f.review.id);
  assert.throws(() => dispatch({ ...reviewer, tasks: [...approved, impl],
    input: { ...reviewer.input, inputSources: full.inputSources, planReviewTaskId: "wrong" } }), /must match/);
  assert.throws(() => dispatch({ ...request, tasks: approved,
    input: { ...request.input, analysisPhase: "plan", planReviewTaskId: f.review.id } }), /cannot reuse/);
  assert.throws(() => dispatch({ ...request, tasks: approved,
    input: { ...request.input, inputSources: [{ subagentId: "extract", paths: ["other.csv"] }] } }), /outside the approved plan/);
  assert.throws(() => dispatch({ ...request, tasks: approved, continuationId: "old" }), /validated review-plan/);
  assert.equal(dispatch({ ...request, tasks: [extract, { ...f.plan, parentTurnId: "foreign" }] }).analysisPhase, "plan");
  assert.deepEqual(dispatch({ ...request, contract: undefined, tasks: [] }), request.input);
});

test("ambiguous references, rejected proposals and missing published files cannot silently select an input", () => {
  const f = fixture();
  const dispatch = createAnalysisDispatcher();
  const request = { contract: f.contract, scope: SCOPE, getTask: f.get, publishedPaths: () => ["data.csv"],
    input: { description: "Analyze", prompt: "Use evidence", specialistId: "engineer" }, role: "engineer" };
  const extract = f.get("extract");
  assert.ok(extract);
  assert.throws(() => dispatch({ ...request, tasks: [extract, { ...extract, id: "another" }] }), /Multiple eligible evidence/);
  assert.throws(() => dispatch({ ...request, tasks: [extract], publishedPaths: () => [] }), /explicit inputSources/);
  const other = { ...f.review, id: "other" };
  f.tasks.set(other.id, other);
  const tasks = [...f.tasks.values()];
  assert.throws(() => dispatch({ ...request, tasks }), /Multiple eligible accepted review/);
  assert.equal(dispatch({ ...request, tasks, input: { ...request.input, planReviewTaskId: other.id } }).planReviewTaskId, other.id);
  const revised = { ...f.plan, id: "new-plan" };
  const rejected = { ...f.review, id: "rejected", input: { ...f.review.input, planTaskId: revised.id },
    structuredResult: { ...f.result, plan_task_id: revised.id, verdict: "REVISE" } };
  f.tasks.set(revised.id, revised);
  f.tasks.set(rejected.id, rejected);
  const history = [extract, f.plan, f.review, revised, rejected];
  assert.throws(() => dispatch({ ...request, tasks: history }), /Latest plan has no eligible approval/);
  assert.equal(dispatch({ ...request, tasks: history, input: { ...request.input, planReviewTaskId: f.review.id } }).planTaskId, f.plan.id);
  f.review.structuredResult = { ...f.result, verdict: "REVISE" };
  assert.throws(() => dispatch({ ...request, tasks: [extract, f.plan, f.review] }), /No eligible approval/);
  assert.throws(() => dispatch({ ...request, tasks: [extract, { ...f.plan, status: "running" }] }), /running/);
});

test("Hyperbot task tool stops repeated admission failures and lets a corrected dispatch proceed", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-routing-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const f = fixture();
  const dispatch = createAnalysisDispatcher();
  const unused = async () => { throw new Error("unused"); };
  const tasks = [...f.tasks.values()];
  let started = 0;
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: root },
    sessionId: "session", workspaceRoot: root, enabledConnectorIds: [], analysisPreflightEnabled: true,
    executePython: unused, executeShell: unused,
    runSubagent: async input => {
      const prepared = dispatch({ input, role: input.specialistId, contract: f.contract, scope: SCOPE,
        getTask: f.get, tasks, publishedPaths: () => [] });
      started++;
      return task("implemented", prepared);
    },
  }, new AbortController().signal, () => {});
  context.after(() => tools.dispose());
  const call = (id: string, review?: string) => tools.execute({ callId: id, modelToolCallId: id, name: "task",
    parameters: { description: "Analyze", prompt: "Use approved plan", specialistId: "engineer",
      ...(review ? { planReviewTaskId: review } : {}) } });
  assert.equal((await call("bad1", "wrong")).ok, false);
  assert.equal((await call("bad2", "wrong")).ok, false);
  assert.equal(started, 0);
  const corrected = await call("corrected");
  assert.equal(corrected.ok, true);
  assert.equal(JSON.parse(corrected.content).analysis_handoff.planReviewTaskId, f.review.id);
  assert.equal(started, 1);
  tasks.push(task("implemented", { ...f.implement, analysisPhase: "implement" }));
  assert.equal((await call("bad3", "wrong")).ok, false);
  assert.equal((await call("bad4", "wrong")).ok, false);
  await assert.rejects(call("bad5", "wrong"), WorkflowDispatchBlocked);
  assert.equal(started, 1);
});

test("retrieval reuses matching scoped work and allows distinct coverage or a failed search retry", () => {
  const role = "builtin-literature-searcher";
  const contract = { required: [role], after: new Map() };
  const input = { specialistId: role, description: "Search", prompt: "Study horizon A" };
  const search = task("prior", input);
  const dispatch = createAnalysisDispatcher();
  const request = { role, input, tasks: [search], getTask: () => search, publishedPaths: () => [], scope: SCOPE, contract };
  assert.throws(() => dispatch(request), /Identical literature search.*prior/);
  assert.throws(() => dispatch({ ...request, tasks: [{ ...search, status: "running" }] }), /already running/);
  assert.equal(dispatch({ ...request, tasks: [{ ...search, status: "failed" }] }), input);
  assert.equal(dispatch({ ...request, tasks: [{ ...search, parentTurnId: "other" }] }), input);
  assert.equal(dispatch({ ...request, input: { ...input, prompt: "Study horizon B" } }).prompt, "Study horizon B");
  assert.match(researchRoleContext(role, undefined, contract) ?? "", /Deduplicate/);
});

test("a dedicated section checker needs its own successful tool call and cannot substitute a narrative approval", () => {
  const role = "reviewer";
  const allowed = ["mcp__signoff__deliverable_check"];
  const contract = { required: [role], after: new Map([[role, ["builtin-report-writer"]]]) };
  assert.match(researchRoleContext(role, allowed, contract) ?? "", /limited to section/);
  assert.equal(researchRoleContext(role, [...allowed, "read_file"], contract), undefined);
  const step = { kind: "tool" as const, toolName: allowed[0], id: "call", status: "completed" as const,
    content: '{"ok":true}', createdAt: new Date().toISOString() };
  assert.throws(() => assertDeliveryCheck(role, allowed, contract, []), /did not complete/);
  assert.throws(() => assertDeliveryCheck(role, allowed, contract, [step, { ...step, content: '{"ok":false}' }]), /missing sections/);
  assert.doesNotThrow(() => assertDeliveryCheck(role, allowed, contract, [step]));
  const mcp = (ok: boolean) => ({ ...step, content: "{}", details: { data: { structuredContent: { ok, missing: ok ? [] : ["Methods"] } } } });
  assert.throws(() => assertDeliveryCheck(role, allowed, contract, [mcp(false)]), /Methods/);
  assert.doesNotThrow(() => assertDeliveryCheck(role, allowed, contract, [mcp(true)]));
  assert.doesNotThrow(() => assertDeliveryCheck(role, allowed, contract, [
    { ...step, content: "{}", details: { data: { content: [{ type: "text", text: step.content }] } } },
  ]));
  assert.throws(() => assertDeliveryCheck(role, allowed, contract, [{ ...step, content: "{}" }]), /no verifiable/);
  assert.doesNotThrow(() => assertDeliveryCheck(role, allowed, undefined, []));
});
