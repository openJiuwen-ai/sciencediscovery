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
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { ProvenanceRecorder } from "@sciencediscovery/provenance";

import { SessionStore } from "./store.js";
import { prepareSubagentHandoff } from "./subagents/index.js";
import { normalizePersistedSubagent, normalizeSubagentInputSources } from "./store/subagents.js";

async function fixture(context: TestContext): Promise<{ store: SessionStore; outside: string }> {
  const dataDir = await mkdtemp(join(tmpdir(), "subagent-external-"));
  const outside = await mkdtemp(join(tmpdir(), "subagent-external-root-"));
  const store = new SessionStore(dataDir);
  await store.load();
  context.after(async () => {
    await store.whenDeletionsSettle();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  return { outside, store };
}

test("a subagent handoff from an external workspace is refused instead of starting empty", async (context) => {
  const { outside, store } = await fixture(context);
  const project = await store.createProject("External", {}, undefined, undefined, undefined, outside);
  const session = await store.createSession(project.id, "One", {}, {}, { allowUnconfiguredModel: true });

  await assert.rejects(
    prepareSubagentHandoff(store, session.id, "child"),
    /Subagent handoff is not available.*local folder.*not versioned/i,
  );
});

async function retainedSource(context: TestContext) {
  const { store } = await fixture(context);
  const project = await store.createProject("Retained analysis");
  const session = await store.createSession(project.id, "Research", {}, {}, { allowUnconfiguredModel: true });
  await mkdir(store.workspacePath(session.id), { recursive: true });
  const source = await store.createSubagent(session.id, "run", { description: "Analyze", prompt: "Produce analysis files." });
  const handoff = await prepareSubagentHandoff(store, session.id, source.id, source.input);
  await store.updateSubagent({ ...source, handoff, status: "failed", error: "Turn budget exhausted", finishedAt: new Date().toISOString() });
  const sourceRoot = store.agentWorkspacePath(session.id, source.id);
  await writeFile(join(sourceRoot, "analysis.py"), "print('already executed')\n");
  await writeFile(join(sourceRoot, "data.csv"), "value\n44\n");
  await writeFile(join(sourceRoot, "summary.md"), "Verified data has 44 columns.\n");
  return { store, project, session, source, sourceRoot };
}

test("a successor recovers undeclared files from a finished task without implicitly copying stale parent inputs", async (context) => {
  const { store, session, source } = await retainedSource(context);
  await writeFile(join(store.workspacePath(session.id), "summary.md"), "OLD: 45 columns\n");
  const input = { description: "Repair and publish", prompt: "Read analysis.py, data.csv and summary.md; verify and publish existing results.",
    inputSources: [{ subagentId: source.id, paths: ["analysis.py", "data.csv", "summary.md"] }] };
  const successor = await store.createSubagent(session.id, "next-run", input);
  assert.deepEqual(normalizePersistedSubagent(successor).input.inputSources, input.inputSources);
  const handoff = await prepareSubagentHandoff(store, session.id, successor.id, input);
  assert.equal(handoff.skippedInputPaths, undefined);
  const root = store.agentWorkspacePath(session.id, successor.id);
  assert.equal(await readFile(join(root, "analysis.py"), "utf8"), "print('already executed')\n");
  assert.equal(await readFile(join(root, "summary.md"), "utf8"), "Verified data has 44 columns.\n");
  assert.equal(await readFile(join(root, "inputs/summary.md"), "utf8"), "Verified data has 44 columns.\n");
  const manifest = JSON.parse(await readFile(join(root, "handoff.json"), "utf8"));
  assert.deepEqual(manifest.parentInputPaths, []);
  assert.equal(manifest.sourceSnapshots.length, 1);
  const snapshotId = manifest.sourceSnapshots[0].snapshotId;
  assert.match(snapshotId, /^sha256:[a-f0-9]{64}$/);
  for (const path of input.inputSources[0].paths) {
    const revision = store.getWorkspaceFileProvenance(session.id, `subagents/${successor.id}/${path}`)?.currentRevision;
    assert.equal(revision?.originMeta?.sourceSnapshotId, snapshotId);
    assert.equal(revision?.originMeta?.sourceSubagentId, source.id);
  }
  const run = await store.createSessionRun({ sessionId: session.id, prompt: "Publish recovered code",
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective });
  const recorder = new ProvenanceRecorder(store.dataDir, store);
  const declared = await recorder.declareWorkspaceArtifact({ sessionId: session.id, turnId: run.id,
    workspaceRoot: root, sourcePath: `subagents/${successor.id}/analysis.py`, path: "analysis.py", name: "analysis.py",
    parentSubagentId: successor.id });
  assert.equal((await recorder.cas.read(declared.version.content.hash)).toString(), "print('already executed')\n");
  assert.equal(store.getSubagent(session.id, source.id)?.status, "failed", "copying files does not certify the failed task");
});

test("report inputs combine explicit parent knowledge with one pinned analysis revision", async (context) => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  await writeFile(join(store.workspacePath(session.id), "knowledge.md"), "Knowledge domain\n");
  const wait = store.transfers.wait.bind(store.transfers);
  let sourceChanged = false;
  context.mock.method(store.transfers, "wait", async (id, owner) => {
    const transfer = await wait(id, owner);
    if (!sourceChanged && transfer.sourceWorkspaceId === store.workspaceIdentity(session.id, `subagent:${source.id}`).id) {
      sourceChanged = true;
      // Change the source between copying the data and summary. Both must still
      // come from the one captured tree, rather than mixing two revisions.
      await writeFile(join(sourceRoot, "data.csv"), "later revision\n");
      await writeFile(join(sourceRoot, "summary.md"), "later summary\n");
    }
    return transfer;
  });
  const handoff = await prepareSubagentHandoff(store, session.id, "report", {
    description: "Write report", prompt: "Use the accepted analysis package and knowledge.md.",
    inputPaths: ["knowledge.md"], inputSources: [{ subagentId: source.id, paths: ["data.csv", "summary.md"] }],
  });
  assert.equal(sourceChanged, true);
  const root = store.agentWorkspacePath(session.id, "report");
  assert.equal(await readFile(join(root, "knowledge.md"), "utf8"), "Knowledge domain\n");
  assert.equal(await readFile(join(root, "data.csv"), "utf8"), "value\n44\n");
  assert.equal(await readFile(join(root, "summary.md"), "utf8"), "Verified data has 44 columns.\n");
  assert.deepEqual(handoff.inputPaths, ["inputs/knowledge.md", "inputs/data.csv", "inputs/summary.md"]);
});

test("explicit source handoffs reject missing, conflicting, foreign and unsettled inputs", async (context) => {
  const { store, project, session, source } = await retainedSource(context);
  const input = { description: "Recover", prompt: "Recover files", inputSources: [{ subagentId: source.id, paths: ["missing.py"] }] };
  await assert.rejects(prepareSubagentHandoff(store, session.id, "missing", input), /Required input source file is absent/);
  await assert.rejects(prepareSubagentHandoff(store, session.id, "reserved", {
    ...input, inputSources: [{ subagentId: source.id, paths: ["handoff.json"] }],
  }), /reserved/);
  await writeFile(join(store.workspacePath(session.id), "summary.md"), "old summary");
  await assert.rejects(prepareSubagentHandoff(store, session.id, "conflict", {
    ...input, inputPaths: ["summary.md"], inputSources: [{ subagentId: source.id, paths: ["summary.md"] }],
  }), /overlap/);
  const other = await store.createSession(project.id, "Other", {}, {}, { allowUnconfiguredModel: true });
  await mkdir(store.workspacePath(other.id), { recursive: true });
  await assert.rejects(prepareSubagentHandoff(store, other.id, "foreign", input), /existing independent subagent in this Session/);
  const settled = store.getSubagent(session.id, source.id);
  assert.ok(settled);
  await store.updateSubagent({ ...settled, status: "running" });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "running", input), /running or unconfirmed work/);
  await store.updateSubagent(settled);
  context.mock.method(store.shellExecutions, "list", () => [{ id: "unknown-command", sessionId: session.id, agentId: `subagent:${source.id}`,
    runnerId: "local", workspaceId: settled.handoff?.workspaceId ?? "unknown", turnId: "run", state: "unknown",
    queuedAt: new Date().toISOString(), accepted: true, provenance: "unconfirmed" }]);
  await assert.rejects(prepareSubagentHandoff(store, session.id, "unconfirmed", input), /running or unconfirmed work/);
});

test("subagent input sources reject malformed requests and preserve legacy inputs", () => {
  assert.equal(normalizeSubagentInputSources(undefined), undefined);
  for (const invalid of ["bad", [{}], [{ subagentId: "source", paths: [] }],
    [{ subagentId: "source", paths: ["a"] }, { subagentId: "source", paths: ["b"] }],
    [{ subagentId: "a", paths: Array.from({ length: 50 }, (_, i) => `a${i}`) }, { subagentId: "b", paths: ["b"] }]]) {
    assert.throws(() => normalizeSubagentInputSources(invalid));
  }
});
