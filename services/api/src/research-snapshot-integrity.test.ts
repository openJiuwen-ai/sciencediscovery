// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ResearchPackageIds, remapRunEvent } from "./research-package-history.js";
import { remapPackageTrajectory, type PackageTrajectory } from "./research-package-trajectory.js";
import { verifyResearchCopy } from "./research-snapshot-integrity.js";
import { portableShellResult } from "./research-shell-result.js";
import type { ShellExecutionResult } from "@sciencediscovery/schema";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

for (const status of ["queued", "running", "blocked"] as const) test(`research copy normalizes an interrupted run from ${status} to cancelled`, () => {
  const ids = new ResearchPackageIds();
  const targetSession = ids.id("source");
  const sourceRun = {
    id: "run", prompt: "continue", status, queueOrder: 1,
    createdAt: "2026-11-24T00:00:00.000Z", startedAt: "2026-11-24T00:00:01.000Z",
    settingsSnapshot: { model: "test-model" }, references: [],
  };
  const targetRun = {
    ...remapRunEvent(sourceRun, ids), id: ids.id("run"), status: "cancelled",
    finishedAt: "2026-11-24T00:00:02.000Z",
  };
  const source = { sessions: [{ session: { id: "source" }, runs: [sourceRun] }] };
  const target = { sessions: [{ session: { id: targetSession }, runs: [targetRun] }] };
  const sessions = new Map([["source", targetSession]]);
  assert.doesNotThrow(() => verifyResearchCopy(source, target, ids, sessions, "project"));
});

test("research copy accepts a subagent step interrupted while running", () => {
  const ids = new ResearchPackageIds();
  const targetSession = ids.id("source");
  const sourceStep = { id: "step", kind: "tool", status: "running", content: "running tool" };
  const sourceSubagent = {
    id: "subagent", sessionId: "source", parentTurnId: "turn", status: "running",
    steps: [sourceStep],
  };
  const target = {
    sessions: [{ session: { id: targetSession }, subagents: [{
      ...remapRunEvent(sourceSubagent, ids), id: ids.id(sourceSubagent.id), sessionId: targetSession,
      parentTurnId: ids.id(sourceSubagent.parentTurnId), status: "cancelled",
      steps: [{ ...remapRunEvent(sourceStep, ids), id: ids.id(sourceStep.id), status: "failed" }],
    }] }],
  };
  const sessions = new Map([["source", targetSession]]);
  assert.doesNotThrow(() => verifyResearchCopy({ sessions: [{ session: { id: "source" }, subagents: [sourceSubagent] }] }, target, ids, sessions, "project"));
});

for (const state of ["completed", "failed", "cancelled"]) test(`research copy preserves ${state} shell evidence while excluding source-runner receipts`, () => {
  const ids = new ResearchPackageIds();
  const result = { executionId: "exec", environmentRevisionId: "env", language: "shell", stdout: "original output\n", stderr: "original error", exitCode: state === "completed" ? 0 : 1,
    workspaceSnapshot: { runnerId: "remote", objectId: "sha256:source", pool: "agent-state", size: 1, mediaType: "application/json" },
    workspaceVersion: { runnerId: "remote", objectId: "sha256:version", pool: "agent-state", size: 1, mediaType: "application/json" } } as unknown as ShellExecutionResult;
  const row = { id: "shell", sessionId: "source", turnId: "turn", state, result };
  const source = { sessions: [{ session: { id: "source" }, shellExecutions: [row] }] };
  const restored = { ...remapRunEvent(row, ids), id: ids.id(row.id), result: portableShellResult(remapRunEvent(result, ids)) };
  const target = { sessions: [{ session: { id: ids.id("source") }, shellExecutions: [restored] }] };
  const sessions = new Map([["source", ids.id("source")]]);
  assert.doesNotThrow(() => verifyResearchCopy(source, target, ids, sessions, "project"));
  assert.equal(restored.result.stdout, result.stdout);
  assert.equal(restored.result.environmentRevisionId, ids.id("env"));
  restored.result.stdout = "truncated";
  assert.throws(() => verifyResearchCopy(source, target, ids, sessions, "project"), /shellExecutions.result/);
});

test("empty restored stream containers are equivalent but observed events cannot disappear", () => {
  const ids = new ResearchPackageIds(), targetId = ids.id("source");
  const source = { sessions: [{ session: { id: "source" }, runEvents: [] as unknown[] }] };
  const target = { sessions: [{ session: { id: targetId }, runEvents: [{ runId: ids.id("run"), streams: [{ streamId: "main", events: [] }] }] }] };
  const sessions = new Map([["source", targetId]]);
  assert.doesNotThrow(() => verifyResearchCopy(source, target, ids, sessions, "p"));
  source.sessions[0]!.runEvents = [{ runId: "run", streams: [{ streamId: "main", events: [{ sequence: 1, createdAt: "2026-10-20", event: { type: "message", text: "must survive" } }] }] }];
  assert.throws(() => verifyResearchCopy(source, target, ids, sessions, "p"), /run event streams/);
});

for (const [sourceStatus, restoredStatus] of [["queued", "cancelled"], ["running", "cancelled"], ["failed", "failed"], ["completed", "completed"]] as const) test(`research copy integrity preserves reviewer task state ${sourceStatus}`, () => {
  const ids = new ResearchPackageIds();
  const targetSession = ids.id("source");
  const targetReview = ids.id("review");
  const targetTask = ids.id("task");
  const targetFeedback = ids.id("feedback");
  const source = { sessions: [{ session: { id: "source" }, validations: {
    artifactReviews: [{ id: "review" }], reviews: [],
    reviewerAuditTasks: [{ id: "task", status: sourceStatus, artifactVersionIds: [], reviewIds: ["review"] }],
    reviewFeedback: [{ id: "feedback", status: "ready", artifactVersionIds: [], reviewIds: ["review"] }],
  } }] };
  const target = { sessions: [{ session: { id: targetSession }, validations: {
    artifactReviews: [{ id: targetReview }], reviews: [],
    reviewerAuditTasks: [{ id: targetTask, status: restoredStatus, artifactVersionIds: [], reviewIds: [targetReview] }],
    reviewFeedback: [{ id: targetFeedback, status: "dismissed", artifactVersionIds: [], reviewIds: [targetReview] }],
  } }] };
  const sessions = new Map([["source", targetSession]]);
  assert.doesNotThrow(() => verifyResearchCopy(source, target, ids, sessions, "project"));
});

for (const [sourceStatus, restoredStatus] of [["ready", "dismissed"], ["dismissed", "dismissed"], ["consumed", "consumed"]] as const) test(`research copy integrity preserves review feedback state ${sourceStatus}`, () => {
  const ids = new ResearchPackageIds();
  const targetSession = ids.id("source");
  const targetFeedback = ids.id("feedback");
  const source = { sessions: [{ session: { id: "source" }, validations: {
    artifactReviews: [], reviews: [], reviewerAuditTasks: [],
    reviewFeedback: [{ id: "feedback", status: sourceStatus, artifactVersionIds: [], reviewIds: [] }],
  } }] };
  const target = { sessions: [{ session: { id: targetSession }, validations: {
    artifactReviews: [], reviews: [], reviewerAuditTasks: [],
    reviewFeedback: [{ id: targetFeedback, status: restoredStatus, artifactVersionIds: [], reviewIds: [] }],
  } }] };
  const sessions = new Map([["source", targetSession]]);
  assert.doesNotThrow(() => verifyResearchCopy(source, target, ids, sessions, "project"));
});

test("research copy integrity rejects a reviewer reference that was not restored", () => {
  const ids = new ResearchPackageIds();
  const targetSession = ids.id("source");
  const source = { sessions: [{ session: { id: "source" }, validations: {
    artifactReviews: [], reviews: [], reviewerAuditTasks: [{ id: "task", status: "failed", artifactVersionIds: [], reviewIds: ["missing-review"] }], reviewFeedback: [],
  } }] };
  const target = { sessions: [{ session: { id: targetSession }, validations: {
    artifactReviews: [], reviews: [], reviewerAuditTasks: [{ id: ids.id("task"), status: "failed", artifactVersionIds: [], reviewIds: [] }], reviewFeedback: [],
  } }] };
  const sessions = new Map([["source", targetSession]]);
  assert.throws(() => verifyResearchCopy(source, target, ids, sessions, "project"), /validation\.reviewerAuditTasks\.reviewIds\[missing-review\]/);
});

for (const settled of ["failed", "succeeded"] as const) test(`duplicate execution observations (unconfirmed → ${settled}) are matched by position, not by first ID`, () => {
  const ids = new ResearchPackageIds();
  const targetId = ids.id("source");
  const unconfirmed = { id: "exec", status: "unconfirmed", environmentRevisionId: "system-shell-bwrap-v1" };
  const settledRow = { id: "exec", status: settled, environmentRevisionId: null };
  const source = { sessions: [{ session: { id: "source" }, executionRuns: [unconfirmed, settledRow] }] };
  const restore = (row: Record<string, unknown>) => ({
    ...remapRunEvent(row, ids), id: ids.id(String(row.id)), environmentRevisionId: ids.optional(String(row.environmentRevisionId ?? "")) ?? null,
  });
  const target = { sessions: [{ session: { id: targetId }, executionRuns: [restore(unconfirmed), restore(settledRow)] }] };
  const sessions = new Map([["source", targetId]]);
  assert.doesNotThrow(() => verifyResearchCopy(source, target, ids, sessions, "project"));
});

test("duplicate execution observations still reject a changed settled observation", () => {
  const ids = new ResearchPackageIds();
  const targetId = ids.id("source");
  const unconfirmed = { id: "exec", status: "unconfirmed", environmentRevisionId: "system-shell-bwrap-v1" };
  const settledRow = { id: "exec", status: "failed", environmentRevisionId: null };
  const source = { sessions: [{ session: { id: "source" }, executionRuns: [unconfirmed, settledRow] }] };
  const restore = (row: Record<string, unknown>) => ({
    ...remapRunEvent(row, ids), id: ids.id(String(row.id)), environmentRevisionId: ids.optional(String(row.environmentRevisionId ?? "")) ?? null,
  });
  const target = { sessions: [{ session: { id: targetId }, executionRuns: [restore(unconfirmed), { ...restore(settledRow), status: "succeeded" }] }] };
  const sessions = new Map([["source", targetId]]);
  assert.throws(() => verifyResearchCopy(source, target, ids, sessions, "project"), /executionRuns\.status/);
});

test("duplicate execution observations still reject a missing settled observation", () => {
  const ids = new ResearchPackageIds();
  const targetId = ids.id("source");
  const unconfirmed = { id: "exec", status: "unconfirmed", environmentRevisionId: "system-shell-bwrap-v1" };
  const settledRow = { id: "exec", status: "failed", environmentRevisionId: null };
  const source = { sessions: [{ session: { id: "source" }, executionRuns: [unconfirmed, settledRow] }] };
  const restore = (row: Record<string, unknown>) => ({
    ...remapRunEvent(row, ids), id: ids.id(String(row.id)), environmentRevisionId: ids.optional(String(row.environmentRevisionId ?? "")) ?? null,
  });
  const target = { sessions: [{ session: { id: targetId }, executionRuns: [restore(unconfirmed)] }] };
  const sessions = new Map([["source", targetId]]);
  assert.throws(() => verifyResearchCopy(source, target, ids, sessions, "project"), /executionRuns count/);
});

// A trajectory's `warnings` are prose a view rebuild produces on the machine that
// reads it (missing CAS records, local event counts, reworded sentences), not a
// record identity. They must not decide whether a read-only snapshot can become a
// writable copy, while every identity member keeps its exact comparison (#1870).
function trajectoryFixture(sourceWarnings: string[], copyWarnings: string[] = sourceWarnings) {
  const ids = new ResearchPackageIds();
  const targetSession = ids.id("source");
  const agent = { id: "main:source", label: "Main" };
  const entry = { id: "entry", agentId: "main:source", kind: "state" as const, label: "capture", timestamp: null };
  const untimed = { id: "untimed", agentId: "main:source", kind: "state" as const, label: "untimed", timestamp: null };
  const trajectory: PackageTrajectory = {
    index: { schemaVersion: 1, sessionId: "source", capturedAt: "2026-12-04T00:00:00.000Z", agents: [agent],
      entries: [entry], untimedEntries: [untimed], historicalEntries: [untimed], warnings: sourceWarnings },
    details: [{ entry, value: { text: "observed" } }],
    runIds: ["run"],
  };
  const restored = remapPackageTrajectory(trajectory, targetSession, ids);
  const copy: PackageTrajectory = { ...restored, index: { ...restored.index, warnings: copyWarnings } };
  return {
    ids, sessions: new Map([["source", targetSession]]), copy,
    source: { sessions: [{ session: { id: "source" }, trajectory }] },
    target: { sessions: [{ session: { id: targetSession }, trajectory: copy }] },
  };
}

for (const [summary, sourceWarnings, copyWarnings] of [
  ["an added readability warning", [], ["Some committed records for Main are missing or invalid; this view is incomplete."]],
  ["an added model-context warning", [], ["No recorded model contexts are available for this Session."]],
  ["different warning text", ["Some event segments for Main cannot be read."], ["Some model attempts for Main cannot be read."]],
  ["different warning order", ["first", "second"], ["second", "first"]],
  ["a duplicate folded by the copy's Set", ["必要导出仅包含最近模型输入。", "必要导出仅包含最近模型输入。"], ["必要导出仅包含最近模型输入。"]],
  ["locally recomputed event-budget counts",
    ["Only the newest 120,000 recorded Run events are shown; 14 older events were left out to keep this view within its budget."],
    ["Only the newest 120,000 recorded Run events are shown; 9 older events were left out to keep this view within its budget."]],
] as const) test(`research copy accepts ${summary} in trajectory warnings`, () => {
  const fixture = trajectoryFixture([...sourceWarnings], [...copyWarnings]);
  assert.doesNotThrow(() => verifyResearchCopy(fixture.source, fixture.target, fixture.ids, fixture.sessions, "project"),
    "diagnostic prose must not fail a copy whose records match");
});

test("trajectory identity fields still fail the copy when the copy changes them", () => {
  const fixture = () => trajectoryFixture(["shared warning"]);
  const verify = (value: ReturnType<typeof fixture>) => verifyResearchCopy(value.source, value.target, value.ids, value.sessions, "project");
  let current = fixture();
  current.copy.index.entries[0]!.label = "changed";
  assert.throws(() => verify(current), /trajectory\.entries/);
  current = fixture();
  current.copy.details[0]!.value = { text: "changed" };
  assert.throws(() => verify(current), /trajectory details/);
  current = fixture();
  current.copy.index.agents[0]!.label = "changed";
  assert.throws(() => verify(current), /trajectory\.agents/);
  current = fixture();
  current.copy.index.untimedEntries![0]!.label = "changed";
  assert.throws(() => verify(current), /trajectory\.untimedEntries/);
  current = fixture();
  current.copy.runIds = ["other-run"];
  assert.throws(() => verify(current), /trajectory runs/);
});

test("an array mismatch names the difference count and one example record", () => {
  const fixture = trajectoryFixture(["shared warning"]);
  const expectedEntryId = fixture.copy.index.entries[0]!.id;
  fixture.copy.index.entries[0] = { ...fixture.copy.index.entries[0]!, id: fixture.ids.id("intruder") };
  assert.throws(() => verifyResearchCopy(fixture.source, fixture.target, fixture.ids, fixture.sessions, "project"),
    (error: Error) => error.message.startsWith("Research copy integrity mismatch: trajectory.entries")
      && error.message.includes(`1 missing, 1 unexpected; e.g. id "${expectedEntryId}"`));
  const extra = trajectoryFixture(["shared warning"]);
  extra.copy.index.entries.push({ ...extra.copy.index.entries[0]!, id: extra.ids.id("extra-entry") });
  assert.throws(() => verifyResearchCopy(extra.source, extra.target, extra.ids, extra.sessions, "project"),
    (error: Error) => error.message.includes("1 unexpected; e.g. id \"") && !error.message.includes("missing"));
});

test("a wake link is remapped while an evolve run's own resume link keeps its identity", () => {
  const ids = new ResearchPackageIds();
  const mapped = remapRunEvent({ id: "run", wakeAfterRunId: "interrupted-run",
    evolve: { id: "evolve", resumedFromRunId: "previous-evolve-run" } }, ids);
  assert.equal(mapped.wakeAfterRunId, ids.id("interrupted-run"));
  // EvolveRun.resumedFromRunId means an evolve run continuing another evolve
  // run; it is not a wake link and must not share its remapping.
  assert.equal(mapped.evolve.resumedFromRunId, "previous-evolve-run");
});
