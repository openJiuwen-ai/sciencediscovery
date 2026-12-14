// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { SessionStore } from "../store.js";
import { analysisPlanAttempts, assertWorkflowDispatch, selectedWorkflowContract, workflowCompletionFeedback, workflowRunIds } from "./workflow-contract.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const declaration = { version: 1, required_specialist_ids: ["extractor", "engineer", "reviewer"],
  after: { engineer: ["extractor"], reviewer: ["engineer"] } };
const selection = (execution_contract: unknown) => [{ id: "workflow", metadata: { execution_contract } }];
const task = (id: string, specialistId: string, status: "completed" | "failed" | "running" = "completed", parentTurnId = "current") => ({
  id, specialistId, input: { specialistId }, status, turnCount: 1, parentTurnId,
});

test("only explicit selected metadata activates workflow requirements, with acyclic merged prerequisites", () => {
  assert.equal(selectedWorkflowContract([{ id: "ordinary", metadata: { instructions: "require every expert" } }]), undefined);
  assert.equal(selectedWorkflowContract(selection(declaration), new Set()), undefined, "global catalog availability does not activate a workflow");
  assert.equal(selectedWorkflowContract(selection({ invalid: true }), new Set()), undefined, "unselected metadata cannot block an unrelated run");
  const contract = selectedWorkflowContract(selection(declaration));
  assert.ok(contract);
  assert.deepEqual(contract.required, ["extractor", "engineer", "reviewer"]);
  assert.deepEqual(contract.after.get("engineer"), ["extractor"]);
  for (const raw of [null, [], { version: 2 }, { ...declaration, typo: true },
    { ...declaration, required_specialist_ids: [] }, { ...declaration, required_specialist_ids: [1] },
    { ...declaration, after: { engineer: ["unknown"] } }, { ...declaration, after: { engineer: ["engineer"] } }]) {
    assert.throws(() => selectedWorkflowContract(selection(raw)));
  }
  assert.throws(() => selectedWorkflowContract([
    { id: "a", metadata: { execution_contract: { version: 1, required_specialist_ids: ["a", "b"], after: { a: ["b"] } } } },
    { id: "b", metadata: { execution_contract: { version: 1, required_specialist_ids: ["a", "b"], after: { b: ["a"] } } } },
  ]), /cycle/);
});

test("workflow admission refuses premature engineering and ignores failed or unrelated prior tasks", () => {
  const contract = selectedWorkflowContract(selection(declaration));
  const scope = new Set(["current"]);
  for (const tasks of [[], [task("failed", "extractor", "failed")], [task("busy", "extractor", "running")],
    [task("old", "extractor", "completed", "previous-question")], [{ ...task("empty", "extractor"), turnCount: 0 }],
    [{ ...task("invalid", "extractor"), resultValidation: { status: "failed" as const } }]]) {
    assert.throws(() => assertWorkflowDispatch(contract, "engineer", tasks, scope), /requires completed experts: extractor/);
  }
  assert.doesNotThrow(() => assertWorkflowDispatch(contract, "engineer", [task("valid", "extractor")], scope));
  assert.throws(() => assertWorkflowDispatch(contract, undefined, [task("valid", "extractor")], scope),
    /declared specialistId.*engineer, reviewer/);
  assert.throws(() => assertWorkflowDispatch(contract, "unrelated-expert", [task("valid", "extractor")], scope), /General or unrelated/);
  assert.throws(() => assertWorkflowDispatch(contract, undefined, [task("valid", "extractor"), task("done", "engineer")], scope), /incomplete: reviewer/);
  assert.doesNotThrow(() => assertWorkflowDispatch(contract, undefined, [task("a", "extractor"), task("b", "engineer"), task("c", "reviewer")], scope));
  assert.doesNotThrow(() => assertWorkflowDispatch(undefined, "engineer", [], scope));
});

test("leaf-only workflows cannot be bypassed with general or unrelated specialists", () => {
  const contract = selectedWorkflowContract(selection({ version: 1, required_specialist_ids: ["reviewer"] }));
  for (const role of [undefined, "another-reviewer"]) {
    assert.throws(() => assertWorkflowDispatch(contract, role, [], new Set(["current"])), /incomplete: reviewer/);
  }
  assert.doesNotThrow(() => assertWorkflowDispatch(contract, "reviewer", [], new Set(["current"])));
});

test("plan format failures have a separate bounded retry allowance from scientific revisions", () => {
  const contract = selectedWorkflowContract(selection({ ...declaration, analysis_preflight: { engineer_id: "engineer", reviewer_id: "reviewer" } }));
  assert.ok(contract);
  const plan = (id: string, valid: boolean) => ({ ...task(id, "engineer", valid ? "completed" : "failed"),
    input: { specialistId: "engineer", analysisPhase: "plan" as const }, resultValidation: { status: valid ? "passed" as const : "failed" as const } });
  const plans = [plan("bad-json", false), plan("extra-key", false), plan("accepted-shape", true)];
  assert.deepEqual(analysisPlanAttempts(contract, plans, new Set(["current"])), { validated: 1, failed: 2 });
  assert.deepEqual(analysisPlanAttempts(contract, plans, new Set(["current"]), "bad-json"), { validated: 1, failed: 1 });
  assert.deepEqual(analysisPlanAttempts(contract, plans, new Set(["another-request"])), { validated: 0, failed: 0 });
});

test("completion feedback requests only missing contributions and carries retained task identities", () => {
  const contract = selectedWorkflowContract(selection(declaration));
  assert.ok(contract);
  const tasks = [task("extract-complete", "extractor"), task("repair-me", "engineer", "failed")];
  const feedback = workflowCompletionFeedback(contract, tasks, new Set(["current"]));
  assert.match(feedback ?? "", /not completed: engineer, reviewer/);
  assert.match(feedback ?? "", /repair-me/);
  assert.match(feedback ?? "", /retained task files/);
  assert.match(feedback ?? "", /instead of creating a duplicate/);
  assert.equal(workflowCompletionFeedback(contract, [task("a", "extractor"), task("b", "engineer"), task("c", "reviewer")], new Set(["current"])), undefined);
});

test("workflow lineage inherits automatic wakes and configuration continuations but not older user questions", () => {
  const runs = [{ id: "older-user-question" }, { id: "original" },
    { id: "configuration", configurationContinuation: { requestId: "request", sourceRunId: "original", connectorName: "papers" } },
    { id: "wake", automaticWake: true, wakeAfterRunId: "configuration" }];
  const scope = workflowRunIds(runs, "wake");
  assert.deepEqual([...scope], ["wake", "configuration", "original"]);
  const contract = selectedWorkflowContract(selection(declaration));
  assert.doesNotThrow(() => assertWorkflowDispatch(contract, "engineer", [task("retained", "extractor", "completed", "original")], scope));
  assert.throws(() => workflowRunIds([{ id: "bad", automaticWake: true, wakeAfterRunId: "absent" }], "bad"), /unavailable/);
  assert.throws(() => workflowRunIds([{ id: "bad", automaticWake: true, wakeAfterRunId: "bad" }], "bad"), /cycle/);
});

test("workflow lifecycle projection excludes trajectories and cannot mutate retained task inputs", async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-workflow-states-"));
  const store = new SessionStore(root);
  context.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await store.load();
  const project = await store.createProject("Workflow");
  const session = await store.createSession(project.id, "Current", {}, {}, { allowUnconfiguredModel: true });
  const input = { description: "Extract", prompt: "Large prompt must not be copied", specialistId: "builtin-evidence-extractor" };
  const child = await store.createSubagent(session.id, "current", input);
  await store.updateSubagent({ ...child, status: "completed", turnCount: 1,
    steps: [{ id: "large", kind: "assistant", content: "large trajectory", createdAt: new Date().toISOString() }] });
  await store.createSubagent(session.id, "unrelated", input);
  const states = store.listSubagentStates(session.id, new Set(["current"]));
  assert.equal(states.length, 1);
  const [state] = states;
  assert.ok(state);
  assert.equal("steps" in state, false);
  assert.equal("prompt" in state.input, false);
  state.input.specialistId = "changed";
  assert.equal(store.getSubagent(session.id, child.id)?.input.specialistId, "builtin-evidence-extractor");
});

test("a revised report requires a new downstream check", () => {
  const writer = "builtin-report-writer";
  const contract = { required: [writer, "checker"], after: new Map([["checker", [writer]]]) };
  const tasks = [task("draft", writer), task("first", "checker"), task("revised", writer)];
  const scope = new Set(["current"]);
  assert.match(workflowCompletionFeedback(contract, tasks, scope) ?? "", /not completed: checker/);
  assert.equal(workflowCompletionFeedback(contract, [...tasks, task("second", "checker")], scope), undefined);
});
