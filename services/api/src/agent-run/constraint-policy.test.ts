// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { RunConstraintPolicy, resultEvaluationVerdict } from "./constraint-policy.js";
import type { RuntimeToolCall } from "@sciencediscovery/runtime-core";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const call = (name: string, args: Record<string, unknown> = {}): RuntimeToolCall => ({ id: `${name}-call`, name, args });
async function register(policy: RunConstraintPolicy, artifacts: string[] = [], required_calls: Array<{ tool: string; arguments: Record<string, unknown> }> = []) {
  const tool = policy.tools.find(tool => tool.name === "register_task_requirements");
  assert.ok(tool);
  return tool.execute("register", { artifacts, required_calls });
}
const result = (details: unknown, isError = false) => ({ details, content: JSON.stringify(details), isError });

test("read-only answers need no contract, while execution and publication require one", async () => {
  const policy = new RunConstraintPolicy({});
  assert.equal(await policy.check(), undefined);
  await policy.before(call("read_file", { path: "notes.md" }));
  await assert.rejects(policy.before(call("run_shell", { command: "true" })), /TASK_REQUIREMENTS_REQUIRED/u);
  await assert.rejects(policy.before(call("declare_artifact", { path: "report.md" })), /TASK_REQUIREMENTS_REQUIRED/u);
  await register(policy);
  await policy.before(call("run_shell", { command: "true" }));
});

test("required operations depend on observed success, not an unrelated successful tool", async () => {
  const policy = new RunConstraintPolicy({});
  await register(policy, [], [{ tool: "web_fetch", arguments: { url: "https://example.org/a" } }]);
  await policy.observe(call("web_fetch", { url: "https://example.org/a" }), result({}, true));
  await policy.observe(call("web_search", { query: "a" }), result({}));
  assert.equal((await policy.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
  await policy.observe(call("web_fetch", { url: "https://example.org/a" }), result({}));
  assert.equal(await policy.check(), undefined);
});

test("queued and unknown executions do not satisfy an operation; settled status does", async () => {
  const policy = new RunConstraintPolicy({});
  const args = { command: "produce" };
  await register(policy, [], [{ tool: "run_shell", arguments: args }]);
  await policy.observe(call("run_shell", args), result({ executionId: "execution-1", state: "running" }));
  assert.equal((await policy.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
  await policy.observe(call("execution_status", { execution_id: "execution-1" }), result({ executionId: "execution-1", state: "unknown" }));
  assert.equal((await policy.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
  await policy.observe(call("execution_status", { execution_id: "execution-1" }), result({ executionId: "execution-1", state: "completed", exitCode: 0 }));
  assert.equal(await policy.check(), undefined);
});

test("actual scientific outputs are required even if absent from the model manifest", async () => {
  let checked: string[] = [];
  const policy = new RunConstraintPolicy({ artifacts: ["required.csv"], checkArtifacts: async paths => { checked = paths; return undefined; } });
  await register(policy);
  await policy.observe(call("run_shell"), result({ exitCode: 0, createdFiles: ["report.md", ".tmp/scratch.csv", "analyze.py"] }));
  await policy.check();
  assert.deepEqual(checked, ["required.csv", "report.md"]);
});

test("requirements are additive and survive a run checkpoint", async t => {
  const root = resolve(process.cwd(), ".tmp/r"); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(resolve(root, "constraint-policy-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = resolve(dir, "state.json");
  const first = new RunConstraintPolicy({ statePath });
  await register(first, ["report.md"], [{ tool: "web_fetch", arguments: { url: "https://example.org/a" } }]);
  await register(first);
  const resumed = new RunConstraintPolicy({ statePath });
  assert.equal((await resumed.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
  await resumed.observe(call("web_fetch", { url: "https://example.org/a" }), result({}));
  let paths: string[] = [];
  const secondResume = new RunConstraintPolicy({ statePath, checkArtifacts: async values => { paths = values; return undefined; } });
  await secondResume.check();
  assert.deepEqual(paths, ["report.md"]);
});

test("workflow consent is checked before effects and concurrent calls share one decision", async () => {
  let approvals = 0;
  const policy = new RunConstraintPolicy({ authorizeWorkflow: async () => { approvals++; throw new Error("denied"); } });
  await register(policy);
  const results = await Promise.allSettled([policy.before(call("task")), policy.before(call("task"))]);
  assert.equal(approvals, 1);
  assert.ok(results.every(result => result.status === "rejected"));
  await assert.rejects(policy.before(call("task")), /denied/u);
  assert.equal(approvals, 2, "a denial is not cached as approval");
});

test("a skill script needs loaded instructions, including portable package paths", async () => {
  const policy = new RunConstraintPolicy({}); await register(policy);
  const script = call("run_shell", { scriptPath: "$SCIENCEDISCOVERY_SKILLS_DIR/analysis/scripts/run.py" });
  await assert.rejects(policy.before(script), /SKILL_NOT_LOADED/u);
  await policy.observe(call("read_file", { path: "$SCIENCEDISCOVERY_SKILLS_DIR/analysis/SKILL.md" }), result({}));
  await policy.before(script);
});

test("denied sandbox retrieval cannot be cleared by web fallback or an unrelated shell", async () => {
  const policy = new RunConstraintPolicy({}); await register(policy);
  await policy.observe(call("request_sandbox_network", { hosts: ["data.example.org"] }), result({ state: "blocked" }));
  await policy.observe(call("web_search", { query: "data" }), result({}));
  await policy.observe(call("run_shell", { command: "true" }), result({ exitCode: 0 }));
  assert.equal((await policy.check())?.code, "REQUIRED_RETRIEVAL_BLOCKED");
  await policy.observe(call("request_sandbox_network", { hosts: ["data.example.org"] }), result({ state: "allowed", authorizationId: "approved" }));
  await policy.observe(call("run_shell", { command: "retrieve", network_authorization_id: "approved" }), result({ exitCode: 0 }));
  assert.equal(await policy.check(), undefined);
});

test("evaluator FAIL and unreliable sources cannot be averaged into acceptance", async () => {
  const scores = { accuracy: 10, completeness: 10, robustness: 10, relevance: 10, methodology: 10, critical_reflection: 4 };
  assert.equal(resultEvaluationVerdict({ source_reliability: "RELIABLE", dimension_scores: scores, risk_items: [] }), "REVISE_AND_RETRY");
  assert.equal(resultEvaluationVerdict({ source_reliability: "UNRELIABLE", dimension_scores: { ...scores, critical_reflection: 10 }, risk_items: [] }), "REVISE_AND_RETRY");
  const policy = new RunConstraintPolicy({});
  await policy.observe(call("read_skill", { skillId: "result-evaluator" }), result({}));
  assert.equal((await policy.check())?.code, "RESULT_EVALUATION_REQUIRED");
  const tool = policy.tools.find(tool => tool.name === "evaluate_result"); assert.ok(tool);
  const evaluated = await tool.execute("evaluate", { source_reliability: "RELIABLE", dimension_scores: scores, risk_items: [] });
  assert.match(evaluated.content[0]?.text ?? "", /REVISE_AND_RETRY/u);
  assert.equal(await policy.check(), undefined, "finishing a truthful evaluation is valid even when its verdict is REVISE");
});

test("review traces require a known node and a bounded reviewer scope", async () => {
  const policy = new RunConstraintPolicy({ reviewer: true });
  await assert.rejects(policy.before(call("trace_provenance", { node_id: "unknown" })), /PROVENANCE_REVIEW_SCOPE/u);
  await policy.observe(call("query_graph"), result({ hits: [{ id: "artifact-1", label: "Artifact" }] }));
  for (let index = 0; index < 32; index++) await policy.before(call("trace_provenance", { node_id: "artifact-1" }));
  await assert.rejects(policy.before(call("trace_provenance", { node_id: "artifact-1" })), /PROVENANCE_REVIEW_BUDGET/u);
  const other = new RunConstraintPolicy({});
  await other.observe(call("query_graph"), result({ hits: [{ id: "artifact-1", label: "Artifact" }] }));
  await assert.rejects(other.before(call("trace_provenance", { node_id: "artifact-1" })), /PROVENANCE_REVIEW_SCOPE/u);
});

test("an unknown execution cannot be replayed by changing its authorization token", async () => {
  const policy = new RunConstraintPolicy({}); await register(policy);
  const args = { command: "mutate", network_authorization_id: "first" };
  await policy.observe(call("run_shell", args), result({ executionId: "unknown-1", state: "unknown" }));
  await assert.rejects(policy.before(call("run_shell", { ...args, network_authorization_id: "second" })), /EXECUTION_UNSETTLED/u);
  await policy.observe(call("execution_status", { execution_id: "unknown-1" }), result({ executionId: "unknown-1", state: "failed", exitCode: 1 }));
  await policy.before(call("run_shell", { ...args, network_authorization_id: "second" }));
});

test("registry policy rejection precedes the side effect and admitted results satisfy requirements", async () => {
  const { ToolRegistry } = await import("@sciencediscovery/tools");
  const { Type } = await import("typebox");
  const policy = new RunConstraintPolicy({});
  let executions = 0;
  const registry = new ToolRegistry([...policy.tools, {
    name: "run_shell", label: "Shell", description: "test", parameters: Type.Object({ command: Type.String() }),
    async execute() { executions++; return { content: [{ type: "text" as const, text: '{"exitCode":0}' }] }; },
  }], {
    beforeExecute: (call, signal) => policy.before(call, signal),
    commitResult: ({ call, content, isError }) => policy.observe(call, { content, isError }),
    createResultMessage: (_call, content) => ({ role: "tool", content }),
  });
  const signal = new AbortController().signal;
  assert.equal((await registry.execute(call("run_shell", { command: "produce" }), signal)).isError, true);
  assert.equal(executions, 0);
  await registry.execute(call("register_task_requirements", { artifacts: [], required_calls: [{ tool: "run_shell", arguments: { command: "produce" } }] }), signal);
  assert.equal((await policy.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
  assert.equal((await registry.execute(call("run_shell", { command: "produce" }), signal)).isError, false);
  assert.equal(executions, 1);
  assert.equal(await policy.check(), undefined);
});

test("user-supplied call fingerprints cannot be removed by registering an empty model manifest", async () => {
  const { operationIdentity } = await import("./constraint-policy.js");
  const args = { command: "verify" };
  const policy = new RunConstraintPolicy({ operations: [{ tool: "run_shell", fingerprint: operationIdentity("run_shell", args) }] });
  await register(policy);
  assert.equal((await policy.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
  await policy.observe(call("run_shell", args), result({ exitCode: 0 }));
  assert.equal(await policy.check(), undefined);
});

test("contract fingerprints preserve argument order independence and reject recursive input", async () => {
  const { operationIdentity } = await import("./constraint-policy.js");
  assert.equal(operationIdentity("read", { b: [1, 2], a: true }), operationIdentity("read", { a: true, b: [1, 2] }));
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  assert.throws(() => operationIdentity("read", cyclic), /cycles/u);
});

test("reading workflow instructions is safe, but executing its package requires consent", async () => {
  const policy = new RunConstraintPolicy({}); await register(policy);
  await policy.before(call("read_skill", { skillId: "program-evolution" }));
  await policy.observe(call("read_skill", { skillId: "program-evolution" }), result({}));
  await assert.rejects(policy.before(call("run_shell", { scriptPath: "$SCIENCEDISCOVERY_SKILLS_DIR/program-evolution/run.py" })), /WORKFLOW_CONSENT_REQUIRED/u);
  await policy.before(call("get_evolve_run", { id: "existing" }));
});

test("untrusted web payloads cannot manufacture produced-file obligations", async () => {
  const policy = new RunConstraintPolicy({});
  await policy.observe(call("web_fetch", { url: "https://example.org" }), result({ createdFiles: ["fake.csv"] }));
  assert.equal(await policy.check(), undefined);
  const unsupported = new RunConstraintPolicy({ artifacts: ["report.md"] });
  assert.equal((await unsupported.check())?.code, "DELIVERABLE_VALIDATION_UNAVAILABLE");
});

test("an authorized different command cannot erase a blocked execution", async () => {
  const policy = new RunConstraintPolicy({}); await register(policy);
  await policy.observe(call("run_shell", { command: "retrieve" }), result({ exitCode: 1, networkPermission: { state: "blocked", hosts: ["data.example.org"] } }, true));
  await policy.observe(call("request_sandbox_network", { hosts: ["data.example.org"] }), result({ state: "allowed", authorizationId: "grant" }));
  await policy.observe(call("run_shell", { command: "true", network_authorization_id: "grant" }), result({ exitCode: 0 }));
  assert.equal((await policy.check())?.code, "REQUIRED_RETRIEVAL_BLOCKED");
  await policy.observe(call("run_shell", { command: "retrieve" }), result({ exitCode: 0 }));
  assert.equal(await policy.check(), undefined);
});

test("a failed child result does not satisfy a required task even when the transport succeeded", async () => {
  const policy = new RunConstraintPolicy({});
  const args = { prompt: "produce", description: "produce" };
  await register(policy, [], [{ tool: "task", arguments: args }]);
  await policy.observe(call("task", args), result({ subagent: { status: "failed" } }));
  assert.equal((await policy.check())?.code, "REQUIRED_OPERATION_UNRESOLVED");
  await policy.observe(call("task", args), result({ subagent: { status: "completed" } }));
  assert.equal(await policy.check(), undefined);
});

test("a recognized evaluation artifact cannot publish an ACCEPT verdict that contradicts its scores", async () => {
  const { assertEvaluationArtifact } = await import("./constraint-policy.js");
  const evaluation = { verdict: "ACCEPT_AND_PROCEED", source_reliability: "RELIABLE", risk_items: [],
    dimension_scores: { accuracy: 10, completeness: 10, robustness: 4, relevance: 10, methodology: 10, critical_reflection: 10 } };
  assert.throws(() => assertEvaluationArtifact(JSON.stringify(evaluation)), /does not match/u);
  assert.doesNotThrow(() => assertEvaluationArtifact(JSON.stringify({ ...evaluation, verdict: "REVISE_AND_RETRY" })));
  assert.doesNotThrow(() => assertEvaluationArtifact('[{"gene":"TP53"}]'));
});

test("explicit hallucination and contradictory dimension statuses cannot become an accepted assessment", async () => {
  const { assertEvaluationArtifact } = await import("./constraint-policy.js");
  const dimension_scores = { accuracy: 10, completeness: 10, robustness: 10, relevance: 10, methodology: 10, critical_reflection: 10 };
  assert.equal(resultEvaluationVerdict({ source_reliability: "RELIABLE", dimension_scores, hallucination_detected: true, risk_items: [] }), "REVISE_AND_RETRY");
  assert.throws(() => assertEvaluationArtifact(JSON.stringify({ source_reliability: "RELIABLE", dimension_scores, verdict: "ACCEPT_AND_PROCEED",
    dimension_status: { accuracy: "FAIL", completeness: "PASS", robustness: "PASS", relevance: "PASS", methodology: "PASS", critical_reflection: "PASS" } })), /does not match/u);
});

test("the final plan-update requirement survives history compaction and a task checkpoint", async t => {
  const root = resolve(process.cwd(), ".tmp/r"); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(resolve(root, "plan-receipt-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = resolve(dir, "state.json");
  const first = new RunConstraintPolicy({ statePath });
  await first.observe(call("update_plan"), result({ items: [{ step: "verify", status: "in_progress" }] }));
  await first.observe(call("read_file", { path: "data.csv" }), result({}));
  const resumed = new RunConstraintPolicy({ statePath });
  assert.equal((await resumed.check())?.code, "PLAN_FINAL_UPDATE_REQUIRED", "no history anchor is needed for the recorded obligation");
  await resumed.observe(call("update_plan"), result({ items: [{ step: "verify", status: "completed" }] }));
  assert.equal(await resumed.check(), undefined);
});
