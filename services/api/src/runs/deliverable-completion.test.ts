// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { Subagent, WorkspaceFileRevision } from "@sciencediscovery/schema";

import {
  childDeliverableRequirements,
  evaluateDeliverableCompletion,
  runDeliverableRequirements,
  type DeliverableRequirement,
} from "./deliverable-completion.js";

function revision(overrides: Partial<WorkspaceFileRevision> & Pick<WorkspaceFileRevision, "path" | "runId">): WorkspaceFileRevision {
  return {
    artifactVersionIds: ["version-1"],
    createdAt: "2026-12-04T00:00:00.000Z",
    fileId: "file-1",
    id: "revision-1",
    modifiedAt: "2026-12-04T00:00:00.000Z",
    origin: "agent",
    projectId: "project-1",
    sessionId: "session-1",
    size: 12,
    ...overrides,
  } as WorkspaceFileRevision;
}

const store = (
  revisions: WorkspaceFileRevision[],
  versions: Record<string, { content: { size: number } }> = {},
) => ({
  getArtifactVersion: (_sessionId: string, versionId: string) => versions[versionId],
  listWorkspaceFileRevisions: () => revisions,
});

function child(id: string, outputRequirements: string[], status: Subagent["status"] = "completed"): Subagent {
  return {
    createdAt: "2026-12-04T00:00:00.000Z",
    id,
    input: { brief: { collaborationRules: [], constraints: [], goal: "Produce the file", outputRequirements },
      description: "Produce", prompt: "Produce the file" },
    maxTurns: 10,
    parentTurnId: "run-1",
    sessionId: "session-1",
    status,
    steps: [],
  } as unknown as Subagent;
}

test("a child declaration at its own prefixed path satisfies the child requirement", () => {
  const requirement: DeliverableRequirement = { path: "output/predictions.npy",
    owners: [{ runId: "child-a", subagentId: "child-a" }] };
  const completion = evaluateDeliverableCompletion(store([
    revision({ path: "subagents/child-a/output/predictions.npy", runId: "child-a", subagentId: "child-a" }),
  ]), "session-1", [requirement]);
  assert.equal(completion.complete, true);
  assert.deepEqual(completion.required, [{ path: "output/predictions.npy", state: "present" }]);
});

test("stale same-path and sibling same-name declarations do not satisfy a child requirement", () => {
  const requirement: DeliverableRequirement = { path: "output/predictions.npy",
    owners: [{ runId: "child-a", subagentId: "child-a" }] };
  const stale = evaluateDeliverableCompletion(store([
    revision({ path: "subagents/child-a/output/predictions.npy", runId: "old-run", subagentId: "child-a" }),
  ]), "session-1", [requirement]);
  assert.equal(stale.required[0]?.state, "missing");
  const sibling = evaluateDeliverableCompletion(store([
    revision({ path: "subagents/child-b/output/predictions.npy", runId: "child-b", subagentId: "child-b" }),
  ]), "session-1", [requirement]);
  assert.equal(sibling.required[0]?.state, "missing");
});

test("a child-only requirement rejects a parent transfer, while parent aggregation accepts it", () => {
  const revisionSet = [revision({ path: "output/predictions.npy", runId: "run-1" })];
  const childOnly: DeliverableRequirement = { path: "output/predictions.npy",
    owners: [{ runId: "child-a", subagentId: "child-a" }] };
  assert.equal(evaluateDeliverableCompletion(store(revisionSet), "session-1", [childOnly]).required[0]?.state, "missing");
  const withTransfer: DeliverableRequirement = { path: "output/predictions.npy",
    owners: [{ runId: "child-a", subagentId: "child-a" }, { runId: "run-1" }] };
  assert.equal(evaluateDeliverableCompletion(store(revisionSet), "session-1", [withTransfer]).required[0]?.state, "present");
});

test("a current-run declaration matches even when the artifact itself was created in another session", () => {
  // `evaluateDeliverableCompletion` receives only revision identity; the parent
  // artifact's createdInSessionId is deliberately not part of the match.
  const completion = evaluateDeliverableCompletion(store([
    revision({ path: "shared/report.md", runId: "run-1" }),
  ]), "session-1", [{ path: "shared/report.md", owners: [{ runId: "run-1" }] }]);
  assert.equal(completion.complete, true);
});

test("a no-op re-declaration of an existing artifact is still this run's declaration", () => {
  const completion = evaluateDeliverableCompletion(store([
    // The store returns the existing newest version for unchanged bytes; the
    // workspace revision still records this run's declaration event.
    revision({ artifactVersionIds: ["older-version"], path: "output/predictions.npy", runId: "run-1" }),
  ]), "session-1", [{ path: "output/predictions.npy", owners: [{ runId: "run-1" }] }]);
  assert.equal(completion.complete, true);
});

test("only the latest declaration decides empty versus present, and a plain write is not a declaration", () => {
  const requirement: DeliverableRequirement = { path: "output/predictions.npy", owners: [{ runId: "run-1" }] };
  const latestEmpty = evaluateDeliverableCompletion(store([
    revision({ path: "output/predictions.npy", runId: "run-1", size: 12, createdAt: "2026-12-04T00:00:00.000Z" }),
    revision({ id: "revision-2", path: "output/predictions.npy", runId: "run-1", size: 0, createdAt: "2026-12-04T00:01:00.000Z" }),
  ]), "session-1", [requirement]);
  assert.equal(latestEmpty.required[0]?.state, "empty");
  const writeOnly = evaluateDeliverableCompletion(store([
    revision({ path: "output/predictions.npy", runId: "run-1", artifactVersionIds: [] }),
  ]), "session-1", [requirement]);
  assert.equal(writeOnly.required[0]?.state, "missing");
  const uploadOnly = evaluateDeliverableCompletion(store([
    { ...revision({ path: "output/predictions.npy", runId: "unused" }), runId: undefined } as unknown as WorkspaceFileRevision,
  ]), "session-1", [requirement]);
  assert.equal(uploadOnly.required[0]?.state, "missing", "an old upload has no publishing run identity");
});

test("the published artifact bytes, not a post-publication workspace stat, decide empty/present", () => {
  const requirement: DeliverableRequirement = { path: "output/predictions.npy", owners: [{ runId: "run-1" }] };
  // CAS read happened before the file was emptied; the stat recorded 0 bytes.
  const present = evaluateDeliverableCompletion(store([
    revision({ path: "output/predictions.npy", runId: "run-1", size: 0 }),
  ], { "version-1": { content: { size: 12 } } }), "session-1", [requirement]);
  assert.equal(present.required[0]?.state, "present");
  // The reverse must also follow the published bytes.
  const empty = evaluateDeliverableCompletion(store([
    revision({ path: "output/predictions.npy", runId: "run-1", size: 12 }),
  ], { "version-1": { content: { size: 0 } } }), "session-1", [requirement]);
  assert.equal(empty.required[0]?.state, "empty");
});

test("run requirements drop abandoned children and add the parent transfer owner", () => {
  const subagents = [
    child("child-a", ["output/a.npy"], "completed"),
    child("child-b", ["output/b.npy"], "cancelled"),
    child("child-c", ["output/c.npy"], "failed"),
    child("child-d", ["output/d.npy"], "timed_out"),
    child("child-e", ["Return a summary"], "completed"),
    { ...child("child-f", ["output/f.npy"], "running"), parentTurnId: "run-2" },
  ] as Subagent[];
  const requirements = runDeliverableRequirements(subagents, "run-1");
  assert.deepEqual(requirements.map((entry) => entry.path), ["output/a.npy"]);
  assert.deepEqual(requirements[0]?.owners, [
    { runId: "child-a", subagentId: "child-a" },
    { runId: "run-1" },
  ]);
  assert.deepEqual(childDeliverableRequirements(subagents[1]!, "run-1", false), [],
    "a cancelled child no longer owns a requirement");
  assert.deepEqual(runDeliverableRequirements([child("child-g", ["Return a summary"], "completed")], "run-1"), [],
    "a replaced Brief's path is not read: only its current outputRequirements exist");
  assert.deepEqual(runDeliverableRequirements([], "run-1"), [], "no Brief means no gate");
});
