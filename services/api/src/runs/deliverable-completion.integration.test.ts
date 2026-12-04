// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { ProvenanceRecorder } from "@sciencediscovery/provenance";
import type { WorkspaceFileRevision } from "@sciencediscovery/schema";

import { SessionStore } from "../store.js";
import { evaluateDeliverableCompletion, type DeliverableRequirement } from "./deliverable-completion.js";

async function fixture() {
  const parent = resolve(process.cwd(), ".tmp/r");
  await mkdir(parent, { recursive: true });
  const dataDir = await mkdtemp(resolve(parent, "deliverable-identity-"));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const project = await store.createProject("Deliverable identity");
  const session = await store.createSession(project.id, "Report", {}, {}, { allowUnconfiguredModel: true });
  const root = store.workspacePath(session.id);
  await mkdir(root, { recursive: true });
  const recorder = new ProvenanceRecorder(dataDir, store);
  return {
    cleanup: async () => { await store.shellExecutions.close(); await rm(dataDir, { recursive: true, force: true }); },
    dataDir, project, recorder, root, session, store,
  };
}

function revisionsFor(store: SessionStore, sessionId: string, path: string): WorkspaceFileRevision[] {
  return store.listWorkspaceFileRevisions(sessionId).filter((revision) => revision.path === path);
}

test("a real recorder records an unchanged later-run declaration without rewriting run-1 provenance", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  await writeFile(resolve(f.root, "report.md"), "hello");
  const first = await f.recorder.declareWorkspaceArtifact({
    name: "report.md", path: "report.md", sessionId: f.session.id, sourcePath: "report.md",
    turnId: "run-1", workspaceRoot: f.root,
  });
  const run1 = revisionsFor(f.store, f.session.id, "report.md");
  assert.equal(run1.length, 1);
  assert.equal(run1[0]?.runId, "run-1");
  assert.deepEqual(run1[0]?.artifactVersionIds, [first.version.id]);
  const run1Snapshot = structuredClone(run1[0]);

  // Same bytes, same mtime: the Artifact version is a no-op, but the later run
  // must still own a declaration revision.
  const second = await f.recorder.declareWorkspaceArtifact({
    name: "report.md", path: "report.md", sessionId: f.session.id, sourcePath: "report.md",
    turnId: "run-2", workspaceRoot: f.root,
  });
  assert.equal(second.version.id, first.version.id, "artifact version deduplication is preserved");
  const revisions = revisionsFor(f.store, f.session.id, "report.md");
  assert.equal(revisions.length, 2);
  const run2 = revisions.find((revision) => revision.runId === "run-2");
  assert.ok(run2);
  assert.deepEqual(run2.artifactVersionIds, [first.version.id]);
  assert.equal(run2.parentRevisionId, run1Snapshot.id, "the declaration continues the file lineage");
  assert.deepEqual(revisions.find((revision) => revision.runId === "run-1"), run1Snapshot,
    "the earlier run's revision is immutable");

  const requirement = (runId: string): DeliverableRequirement[] => [{ path: "report.md", owners: [{ runId }] }];
  assert.equal(evaluateDeliverableCompletion(f.store, f.session.id, requirement("run-1")).complete, true);
  assert.equal(evaluateDeliverableCompletion(f.store, f.session.id, requirement("run-2")).complete, true);
  assert.equal(evaluateDeliverableCompletion(f.store, f.session.id, requirement("run-3")).complete, false);
});

test("the real recorder attributes a cross-session revision and a child declaration to their publishing runs", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  await writeFile(resolve(f.root, "report.md"), "hello");
  const first = await f.recorder.declareWorkspaceArtifact({
    name: "report.md", path: "report.md", sessionId: f.session.id, sourcePath: "report.md",
    turnId: "run-1", workspaceRoot: f.root,
  });
  const other = await f.store.createSession(f.project.id, "Revision", {}, {}, { allowUnconfiguredModel: true });
  const otherRoot = f.store.workspacePath(other.id);
  await mkdir(otherRoot, { recursive: true });
  await writeFile(resolve(otherRoot, "report.md"), "hello revised");
  const revised = await f.recorder.declareWorkspaceArtifact({
    artifactId: first.artifact.id, baseVersionId: first.version.id,
    name: "report.md", path: "report.md", sessionId: other.id, sourcePath: "report.md",
    turnId: "run-b", workspaceRoot: otherRoot,
  });
  assert.equal(revised.version.version, 2);
  assert.equal(revised.version.sessionId, other.id);
  assert.equal(evaluateDeliverableCompletion(f.store, other.id, [{ path: "report.md", owners: [{ runId: "run-b" }] }]).complete,
    true);

  const childId = "child-1";
  const childRoot = f.store.agentWorkspacePath(f.session.id, childId);
  await mkdir(resolve(childRoot, "out"), { recursive: true });
  await writeFile(resolve(childRoot, "out/findings.md"), "child output");
  await f.recorder.declareWorkspaceArtifact({
    name: "findings.md", parentSubagentId: childId, path: "out/findings.md",
    sessionId: f.session.id, sourcePath: `subagents/${childId}/out/findings.md`,
    turnId: childId, workspaceRoot: childRoot,
  });
  const childRevision = revisionsFor(f.store, f.session.id, `subagents/${childId}/out/findings.md`)[0];
  assert.equal(childRevision?.runId, childId);
  assert.equal(childRevision?.subagentId, childId);
  assert.equal(evaluateDeliverableCompletion(f.store, f.session.id, [{
    path: "out/findings.md", owners: [{ runId: childId, subagentId: childId }],
  }]).complete, true);
  assert.equal(evaluateDeliverableCompletion(f.store, f.session.id, [{
    path: "out/findings.md", owners: [{ runId: "child-2", subagentId: "child-2" }],
  }]).complete, false, "a sibling child cannot satisfy the requirement");
});

test("a stat recorded after CAS publication cannot make a non-empty published artifact look empty", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  await writeFile(resolve(f.root, "report.md"), "hello");
  const original = f.store.recordWorkspaceFileRevision.bind(f.store);
  // Simulate a file mutated after the CAS read: the workspace stat says empty,
  // while the published Artifact version still holds the declared bytes.
  f.store.recordWorkspaceFileRevision = async (sessionId, input) =>
    await original(sessionId, { ...input, size: 0 });
  let declared: Awaited<ReturnType<typeof f.recorder.declareWorkspaceArtifact>>;
  try {
    declared = await f.recorder.declareWorkspaceArtifact({
      name: "report.md", path: "report.md", sessionId: f.session.id, sourcePath: "report.md",
      turnId: "run-mutated", workspaceRoot: f.root,
    });
  } finally {
    f.store.recordWorkspaceFileRevision = original;
  }
  const revision = revisionsFor(f.store, f.session.id, "report.md")[0];
  assert.equal(revision?.size, 0);
  assert.deepEqual(revision?.artifactVersionIds, [declared.version.id]);
  assert.equal(declared.version.content.size, 5);
  assert.equal(evaluateDeliverableCompletion(f.store, f.session.id, [{
    path: "report.md", owners: [{ runId: "run-mutated" }],
  }]).complete, true, "the gate follows the published version bytes");
});

test("renaming an unchanged uploaded source cannot manufacture a produced artifact", async t => {
  const f = await fixture(); t.after(f.cleanup);
  await writeFile(resolve(f.root, "input.csv"), "value\n1\n");
  const source = await f.recorder.registerWorkspaceArtifact({ path: "input.csv", sessionId: f.session.id, workspaceRoot: f.root, origin: "user_upload" });
  await assert.rejects(f.recorder.declareWorkspaceArtifact({
    name: "renamed.csv", forceNewArtifact: true, path: "input.csv", sourcePath: "input.csv", sessionId: f.session.id,
    turnId: "run-1", workspaceRoot: f.root,
  }), /ARTIFACT_UPLOAD_REDECLARED/u);
  assert.equal(f.store.listArtifacts(f.session.id).length, 1);
  assert.equal(f.store.listArtifactVersions(f.session.id, source.artifact.id).length, 1);
  await writeFile(resolve(f.root, "input.csv"), "value\n2\n");
  const derived = await f.recorder.declareWorkspaceArtifact({
    name: "derived.csv", path: "input.csv", sourcePath: "input.csv", sessionId: f.session.id, turnId: "run-1", workspaceRoot: f.root,
  });
  assert.equal(derived.artifact.origin, "llm_declared");
});

test("artifact publication refuses a workspace symlink to a host file outside its root", async t => {
  const f = await fixture(); t.after(f.cleanup);
  const { symlink } = await import("node:fs/promises");
  const outside = resolve(f.dataDir, "host-only.csv");
  await writeFile(outside, "private\n");
  await symlink(outside, resolve(f.root, "outside.csv"));
  await assert.rejects(f.recorder.declareWorkspaceArtifact({ name: "outside.csv", path: "outside.csv", sourcePath: "outside.csv", sessionId: f.session.id, turnId: "run-escape", workspaceRoot: f.root }), /escapes the authorized workspace/u);
  assert.deepEqual(f.store.listArtifacts(f.session.id), []);
});
