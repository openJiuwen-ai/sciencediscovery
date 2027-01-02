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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { ProvenanceRecorder } from "@sciencediscovery/provenance";

import { SessionStore, SessionStoreHttpError } from "../store.js";
import { listWorkspaceFiles, publishWorkspaceArtifact } from "./index.js";

/**
 * A Session with a workspace, one cancelled run the reader could be looking at,
 * and a recorder that can write the provenance an earlier writer left behind.
 */
async function fixture(context: { after: (fn: () => unknown) => void }, label: string) {
  const dataDir = resolve(process.cwd(), ".tmp", `${label}-${Date.now()}-${process.pid}`);
  await mkdir(dataDir, { recursive: true });
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const store = new SessionStore(dataDir);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({
    apiToken: "token",
    baseUrl: "https://models.example.test/v1",
    model: "model",
    name: "Model",
  });
  const project = await store.createProject("Publish attribution");
  const session = await store.createSession(project.id, "Publish attribution", { modelId: model.id });
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  const recorder = new ProvenanceRecorder(dataDir, store);
  const run = await store.createSessionRun({
    prompt: "Write the report",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.updateSessionRunStatus(session.id, run.id, "cancelled", {
    finishedAt: new Date().toISOString(),
  });
  return { dataDir, recorder, run, session, store, workspaceRoot };
}

async function anotherCancelledRun(store: SessionStore, sessionId: string): Promise<string> {
  const run = await store.createSessionRun({
    prompt: "An earlier run in the same Session",
    sessionId,
    settingsSnapshot: store.resolveRuntimeSettings(sessionId).effective,
  });
  await store.updateSessionRunStatus(sessionId, run.id, "cancelled", {
    finishedAt: new Date().toISOString(),
  });
  return run.id;
}

test("a file keeps the run that recorded it as its producer, not the caller's run", async (context) => {
  // The notice lists the whole workspace, so it can contain a file an earlier
  // run wrote. Publishing it from a cancelled run's notice must not relabel it
  // as that run's output; `turnId` is the recorded producer.
  const { recorder, run, session, store, workspaceRoot } = await fixture(context, "publish-attribution");
  const writer = await anotherCancelledRun(store, session.id);
  const content = "# Report\n";
  const target = resolve(workspaceRoot, "report.md");
  await writeFile(target, content, "utf8");
  // The runner records a written file without declaring an Artifact; only the
  // revision carries the producing run. The recorded mtime is the file's own,
  // because publish reconciles the stat before choosing the producer.
  await store.recordWorkspaceFileRevision(session.id, {
    mode: "write",
    modifiedAt: (await stat(target)).mtime.toISOString(),
    origin: "tool",
    path: "report.md",
    runId: writer,
    size: Buffer.byteLength(content),
  });

  const published = await publishWorkspaceArtifact(store, recorder, {
    path: "report.md",
    runId: run.id,
    sessionId: session.id,
  });
  assert.equal(published.version.turnId, writer, "the version names the run that wrote the file");
  // The reader acted from this run's notice, but the file was another run's
  // output: the artifact records both facts instead of crediting the model.
  assert.equal(published.artifact.origin, "llm_declared",
    "the reviewer-candidate audit keeps reading the declared origin");
  assert.equal(published.artifact.originMeta?.publishedBy, "reader");
  assert.equal(published.artifact.originMeta?.publishedByRunId, run.id);
  assert.equal(published.artifact.originMeta?.declaredPath, "report.md");

  const outputs = store.listSessionArtifactOutputs(session.id);
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0]?.version.id, published.version.id);
  assert.equal(outputs[0]?.version.turnId, writer);
  assert.equal(outputs.some((output) => output.version.turnId === run.id), false,
    "the cancelling run never owns a version it did not write");
});

test("a model declaration carries no reader marker", async (context) => {
  // The marker must only appear where a person acted. A `declare_artifact`
  // call goes through the same recorder method, so pin its originMeta as the
  // declared path alone.
  const { recorder, run, session, workspaceRoot } = await fixture(context, "publish-model-declaration");
  await writeFile(resolve(workspaceRoot, "model.md"), "# Model\n", "utf8");
  const { artifact, version } = await recorder.declareWorkspaceArtifact({
    name: "model.md",
    path: "model.md",
    sessionId: session.id,
    sourcePath: "model.md",
    turnId: run.id,
    workspaceRoot,
  });
  assert.equal(version.turnId, run.id);
  assert.equal(artifact.origin, "llm_declared");
  assert.deepEqual(artifact.originMeta, { declaredPath: "model.md" },
    "a model declaration is not marked as reader-published");
});

test("a reader publish that appends to an existing Artifact keeps its originMeta", async (context) => {
  // The reader marker is artifact-level and written only when the publish
  // creates the Artifact. A model-declared file already has one, so appending
  // a version from the notice keeps `{declaredPath}` and records no reader
  // marker there; a per-version marker would need a schema field and is out of
  // scope. The version's turnId is still the recorded producer.
  const { recorder, run, session, store, workspaceRoot } = await fixture(context, "publish-existing-artifact");
  const writer = await anotherCancelledRun(store, session.id);
  const target = resolve(workspaceRoot, "report.md");
  await writeFile(target, "# Report\n", "utf8");
  const declared = await recorder.declareWorkspaceArtifact({
    name: "report.md",
    path: "report.md",
    sessionId: session.id,
    sourcePath: "report.md",
    turnId: writer,
    workspaceRoot,
  });
  assert.deepEqual(declared.artifact.originMeta, { declaredPath: "report.md" });

  // #1660: a publish of the unchanged bytes is a no-op now that the guard runs
  // against the name-resolved Artifact, so it returns the declared version and
  // records nothing.
  const republished = await publishWorkspaceArtifact(store, recorder, {
    path: "report.md",
    runId: run.id,
    sessionId: session.id,
  });
  assert.equal(republished.version.id, declared.version.id, "unchanged bytes are not a second version");
  assert.equal(store.getArtifact(session.id, declared.artifact.id)?.currentVersion, 1);

  // The append this test is about needs changed bytes: the writer's revision
  // still names the producer, so the new version is attributed to it.
  const revised = "# Report\n\nRevised.\n";
  await writeFile(target, revised, "utf8");
  await store.recordWorkspaceFileRevision(session.id, {
    mode: "write",
    modifiedAt: (await stat(target)).mtime.toISOString(),
    origin: "tool",
    path: "report.md",
    runId: writer,
    size: Buffer.byteLength(revised),
  });

  const published = await publishWorkspaceArtifact(store, recorder, {
    path: "report.md",
    runId: run.id,
    sessionId: session.id,
  });
  assert.equal(published.artifact.id, declared.artifact.id, "the publish appends to the existing Artifact");
  assert.equal(published.version.version, 2);
  assert.equal(published.version.turnId, writer, "the version keeps the recorded producer");
  assert.equal(published.version.baseVersionId, declared.version.id, "the appended version records its parent (#1660)");
  assert.deepEqual(published.artifact.originMeta, { declaredPath: "report.md" },
    "an existing Artifact keeps its metadata: the reader marker is only set on creation");
});

test("an imported file is refused rather than stamped with a run", async (context) => {
  // Uploads are already registered when they arrive. Stamping the cancelled
  // run on one would put an uploaded dataset into that turn's artifact strip.
  const { recorder, run, session, store, workspaceRoot } = await fixture(context, "publish-import");
  await writeFile(resolve(workspaceRoot, "experiment.csv"), "value\n1\n", "utf8");
  await recorder.registerWorkspaceArtifact({
    origin: "user_upload",
    originMeta: { uploadedFilename: "experiment.csv" },
    path: "experiment.csv",
    sessionId: session.id,
    workspaceRoot,
  });

  await assert.rejects(
    publishWorkspaceArtifact(store, recorder, { path: "experiment.csv", runId: run.id, sessionId: session.id }),
    (error: unknown) => {
      assert.ok(error instanceof SessionStoreHttpError);
      assert.equal(error.statusCode, 409);
      assert.equal(error.code, "WORKSPACE_FILE_NOT_RUN_OUTPUT");
      return true;
    },
  );
  assert.deepEqual(store.listSessionArtifactOutputs(session.id), [],
    "the refusal leaves 产物 untouched");
});

test("a file the scan saw with no execution attribution falls back to the caller's run", async (context) => {
  // The aborted-write case the notice exists for: the command was killed
  // before it recorded its output, so the scan is the only witness and the
  // cancelled run is the best attribution available.
  const { recorder, run, session, store, workspaceRoot } = await fixture(context, "publish-aborted-write");
  await writeFile(resolve(workspaceRoot, "analysis.py"), "print('hi')\n", "utf8");
  await listWorkspaceFiles(store, session.id, true);
  assert.equal(store.getWorkspaceFileProvenance(session.id, "analysis.py")?.currentRevision.origin, "unknown");

  const { version } = await publishWorkspaceArtifact(store, recorder, {
    path: "analysis.py",
    runId: run.id,
    sessionId: session.id,
  });
  assert.equal(version.turnId, run.id);
  assert.deepEqual(store.listSessionArtifactOutputs(session.id).map((output) => output.version.turnId), [run.id]);
});

test("a producer that is not a Session run falls back to the caller's run, as documented", async (context) => {
  // Paper analysis records its own job id, and system deliveries record no run.
  // Neither names a Session run, so the documented fallback applies: the reader
  // is publishing from that turn's notice and the version needs a turn to be
  // listed. The rule is stated in docs/en|zh reference/execution-workspaces.md.
  const { recorder, run, session, store, workspaceRoot } = await fixture(context, "publish-non-session-producer");
  const paperPath = resolve(workspaceRoot, "paper-vision.png");
  const paperBytes = Buffer.from("png");
  await writeFile(paperPath, paperBytes);
  await store.recordWorkspaceFileRevision(session.id, {
    mode: "write",
    modifiedAt: (await stat(paperPath)).mtime.toISOString(),
    origin: "system",
    path: "paper-vision.png",
    runId: "paper-vision-run-id",
    size: paperBytes.byteLength,
  });

  const paper = await publishWorkspaceArtifact(store, recorder, {
    path: "paper-vision.png",
    runId: run.id,
    sessionId: session.id,
  });
  assert.equal(paper.version.turnId, run.id, "a non-Session producer id is not a turn, so the caller's run is used");

  const transferPath = resolve(workspaceRoot, "transferred.csv");
  const transferBytes = Buffer.from("value\n1\n");
  await writeFile(transferPath, transferBytes);
  await store.recordWorkspaceFileRevision(session.id, {
    mode: "write",
    modifiedAt: (await stat(transferPath)).mtime.toISOString(),
    origin: "system",
    path: "transferred.csv",
    size: transferBytes.byteLength,
  });
  const transferred = await publishWorkspaceArtifact(store, recorder, {
    path: "transferred.csv",
    runId: run.id,
    sessionId: session.id,
  });
  assert.equal(transferred.version.turnId, run.id, "an unattributed system delivery uses the caller's run");
});

test("changed bytes do not inherit the previous producer", async (context) => {
  // The revision names the run that wrote the previous bytes. Reconciling the
  // stat first demotes the changed file to `unknown`, so the old run is not
  // credited with content it never produced.
  const { recorder, run, session, store, workspaceRoot } = await fixture(context, "publish-changed-bytes");
  const writer = await anotherCancelledRun(store, session.id);
  const target = resolve(workspaceRoot, "report.md");
  await writeFile(target, "# First draft\n", "utf8");
  await store.recordWorkspaceFileRevision(session.id, {
    mode: "write",
    modifiedAt: (await stat(target)).mtime.toISOString(),
    origin: "tool",
    path: "report.md",
    runId: writer,
    size: Buffer.byteLength("# First draft\n"),
  });

  await writeFile(target, "# Rewritten after the run\n", "utf8");
  const later = new Date(Date.now() + 5_000);
  await utimes(target, later, later);
  const { version } = await publishWorkspaceArtifact(store, recorder, {
    path: "report.md",
    runId: run.id,
    sessionId: session.id,
  });
  assert.equal(version.turnId, run.id);
  assert.equal(store.getWorkspaceFileProvenance(session.id, "report.md")?.currentRevision.origin, "unknown",
    "the changed bytes are a new unattributed revision");
});

test("a child execution's file falls back to the run whose notice lists it", async (context) => {
  // A subagent writes under its own execution id, which is not a Session run.
  // The parent run is the turn the reader is acting from, so it carries the
  // version; refusing here would hide a legitimate delivery.
  const { recorder, run, session, store, workspaceRoot } = await fixture(context, "publish-subagent-file");
  const content = "# Child\n";
  const target = resolve(workspaceRoot, "child-summary.md");
  await writeFile(target, content, "utf8");
  await store.recordWorkspaceFileRevision(session.id, {
    mode: "write",
    modifiedAt: (await stat(target)).mtime.toISOString(),
    origin: "subagent",
    path: "child-summary.md",
    runId: "child-execution",
    size: Buffer.byteLength(content),
  });

  const { version } = await publishWorkspaceArtifact(store, recorder, {
    path: "child-summary.md",
    runId: run.id,
    sessionId: session.id,
  });
  assert.equal(version.turnId, run.id);
});
