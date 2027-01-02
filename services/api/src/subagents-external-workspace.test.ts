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
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { ProvenanceRecorder } from "@sciencediscovery/provenance";

import { SessionStore } from "./store.js";
import { createSubagentFilesTool, prepareSubagentHandoff, validateSubagentStructuredResult } from "./subagents/index.js";
import { normalizePersistedSubagent, normalizeSubagentInputSources } from "./store/subagents.js";
import { analysisPreflightContext, assertImplementedPlan, assertPlanningInputs, prepareAnalysisPreflight } from "./agent-run/analysis-preflight.js";
import { createAnalysisDispatcher } from "./agent-run/analysis-dispatch.js";
import { VersionStore } from "@sciencediscovery/cas";
import { finalizeStructuredResult } from "./agent-run/structured-finalization.js";
import { implementationFiles, manifestPaths, prepareAnalysisDelivery, sealAnalysisBundle } from "./agent-run/analysis-delivery.js";
import { workflowCompletionFeedback, type WorkflowContract } from "./agent-run/workflow-contract.js";
import type { SubagentInput } from "@sciencediscovery/schema";
import { prepareHyperbotTools } from "./agent-run/hyperbot-tools.js";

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
  const persisted = normalizePersistedSubagent(successor);
  assert.ok(persisted);
  assert.deepEqual(persisted.input.inputSources, input.inputSources);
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
  for (const path of input.inputSources.flatMap(source => source.paths)) {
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

test("a docs repair cannot start without a referenced pipeline entrypoint even without inputRequirements", async context => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  await mkdir(join(sourceRoot, "scripts"));
  await writeFile(join(sourceRoot, "scripts/run_all.sh"), "python3 analysis.py\n");
  const sourcePaths = ["summary.md", "analysis.py", "data.csv"];
  const input = { description: "Documentation-only repair", prompt: "Repair summary.md and rerun bash scripts/run_all.sh to confirm identical results.",
    inputSources: [{ subagentId: source.id, paths: sourcePaths }] };
  await assert.rejects(prepareSubagentHandoff(store, session.id, "incomplete-docs", input), /not selected for delivery: scripts\/run_all.sh/);
  await assert.rejects(access(store.agentWorkspacePath(session.id, "incomplete-docs")), { code: "ENOENT" },
    "fail before creating or transferring the child's workspace");
  const handoff = await prepareSubagentHandoff(store, session.id, "complete-docs", {
    ...input, inputSources: [{ subagentId: source.id, paths: [...sourcePaths, "scripts/"] }],
  });
  assert.ok(handoff.inputPaths.includes("inputs/scripts/run_all.sh"));
  assert.equal(await readFile(join(store.agentWorkspacePath(session.id, "complete-docs"), "scripts/run_all.sh"), "utf8"), "python3 analysis.py\n");
});

test("an explicit output path need not receive the old source file unless it is also a required input", async context => {
  const { store, session, source } = await retainedSource(context);
  const brief = { goal: "Write a new summary", constraints: ["Use data.csv"], collaborationRules: ["Return the summary"],
    outputRequirements: ["summary.md"] };
  const input = { description: "New summary", prompt: "Read data.csv and write summary.md.", brief,
    inputSources: [{ subagentId: source.id, paths: ["data.csv"] }] };
  const handoff = await prepareSubagentHandoff(store, session.id, "new-summary", input);
  assert.deepEqual(handoff.inputPaths, ["inputs/data.csv"]);
  await assert.rejects(access(join(store.agentWorkspacePath(session.id, "new-summary"), "summary.md")), { code: "ENOENT" });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "repair-summary", {
    ...input, brief: { ...brief, inputRequirements: ["summary.md"] },
  }), /Required subagent input.*summary.md/);
});

test("directory packages remain pinned to delivered versions and cannot widen an evaluator receipt", async context => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  await mkdir(join(sourceRoot, "scripts"));
  await writeFile(join(sourceRoot, "scripts/run_all.sh"), "verified version\n");
  await writeFile(join(sourceRoot, "scripts/private.py"), "not delivered\n");
  const reviewInput = { description: "Evaluate", prompt: "Evaluate delivered inputs",
    inputSources: [{ subagentId: source.id, paths: ["scripts/run_all.sh", "data.csv", "summary.md"] }] };
  const review = await store.createSubagent(session.id, "evaluate", reviewInput);
  const reviewHandoff = await prepareSubagentHandoff(store, session.id, review.id, reviewInput);
  await store.updateSubagent({ ...review, handoff: reviewHandoff, status: "completed", finishedAt: new Date().toISOString() });
  await writeFile(join(sourceRoot, "scripts/run_all.sh"), "later unchecked version\n");
  await writeFile(join(sourceRoot, "scripts/new.py"), "later addition\n");
  const handoff = await prepareSubagentHandoff(store, session.id, "pinned-package", {
    description: "Repair", prompt: "Reuse the verified package",
    inputSources: [{ subagentId: source.id, snapshotFromTaskId: review.id, paths: ["scripts/", "data.csv", "summary.md"] }],
  });
  const root = store.agentWorkspacePath(session.id, "pinned-package");
  assert.equal(await readFile(join(root, "scripts/run_all.sh"), "utf8"), "verified version\n");
  for (const path of ["scripts/private.py", "scripts/new.py"]) await assert.rejects(access(join(root, path)), { code: "ENOENT" });
  assert.deepEqual(handoff.sourceSnapshots?.[0]?.paths, ["scripts/run_all.sh", "data.csv", "summary.md"]);
  await assert.rejects(prepareSubagentHandoff(store, session.id, "outside-receipt", {
    description: "Repair", prompt: "Reuse package",
    inputSources: [{ subagentId: source.id, snapshotFromTaskId: review.id, paths: ["scripts/private.py"] }],
  }), /not delivered.*snapshot task/);
});

test("directory packages fail before transfer on overlapping versions or expanded file limits", async context => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  await mkdir(join(sourceRoot, "scripts"));
  await writeFile(join(sourceRoot, "scripts/run_all.sh"), "verified\n");
  const second = await store.createSubagent(session.id, "other", { description: "Other", prompt: "Other" });
  const secondHandoff = await prepareSubagentHandoff(store, session.id, second.id, second.input);
  await store.updateSubagent({ ...second, handoff: secondHandoff, status: "completed", finishedAt: new Date().toISOString() });
  const secondRoot = store.agentWorkspacePath(session.id, second.id);
  await mkdir(join(secondRoot, "scripts"));
  await writeFile(join(secondRoot, "scripts/run_all.sh"), "different version\n");
  await assert.rejects(prepareSubagentHandoff(store, session.id, "overlap-package", {
    description: "Repair", prompt: "Reuse package",
    inputSources: [{ subagentId: source.id, paths: ["scripts/"] }, { subagentId: second.id, paths: ["scripts/"] }],
  }), /overlap at scripts\/run_all.sh/);
  await Promise.all(Array.from({ length: 100 }, (_, i) => writeFile(join(sourceRoot, `scripts/part-${i}.py`), "pass\n")));
  await assert.rejects(prepareSubagentHandoff(store, session.id, "oversize-package", {
    description: "Repair", prompt: "Reuse package", inputSources: [{ subagentId: source.id, paths: ["scripts/"] }],
  }), /file limit/);
  for (const id of ["overlap-package", "oversize-package"]) {
    await assert.rejects(access(store.agentWorkspacePath(session.id, id)), { code: "ENOENT" });
  }
});
test("report inputs combine explicit parent knowledge with one pinned analysis revision", async (context) => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  await writeFile(join(store.workspacePath(session.id), "knowledge.md"), "Knowledge domain\n");
  const wait = store.transfers.wait.bind(store.transfers);
  let sourceChanged = false;
  context.mock.method(store.transfers, "wait", async (...args: Parameters<typeof wait>) => {
    const transfer = await wait(...args);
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

test("a parent handoff.json input is skipped instead of colliding with the child manifest", async (context) => {
  const { store, session } = await retainedSource(context);
  await writeFile(join(store.workspacePath(session.id), "handoff.json"), '{"parent":true}\n');
  await writeFile(join(store.workspacePath(session.id), "data.csv"), "value\n44\n");
  const handoff = await prepareSubagentHandoff(store, session.id, "reserved-parent-input", {
    description: "Evaluate", prompt: "Read data.csv", inputPaths: ["handoff.json", "data.csv"],
  });
  const root = store.agentWorkspacePath(session.id, "reserved-parent-input");
  assert.deepEqual(handoff.inputPaths, ["inputs/data.csv"]);
  assert.deepEqual(handoff.skippedInputPaths, [{ path: "handoff.json", reason: "reserved handoff path" }]);
  const manifest = JSON.parse(await readFile(join(root, "handoff.json"), "utf8"));
  assert.equal(manifest.subagentId, "reserved-parent-input");
  assert.equal(await readFile(join(root, "data.csv"), "utf8"), "value\n44\n");
});

test("a quantitative report cannot start with summaries alone when its original result table is required", async context => {
  const { store, session, source } = await retainedSource(context);
  await writeFile(join(store.workspacePath(session.id), "knowledge_summary.md"), "Prose summary\n");
  const brief = { goal: "Write a report from verified results", constraints: ["Do not invent numbers"],
    collaborationRules: ["Report missing inputs"], outputRequirements: ["report.md"],
    inputRequirements: ["knowledge_summary.md", "summary.md", "data.csv"] };
  const input = { description: "Report", prompt: "Use the summary and original table", brief,
    inputPaths: ["knowledge_summary.md"], inputSources: [{ subagentId: source.id, paths: ["summary.md"] }] };
  await assert.rejects(prepareSubagentHandoff(store, session.id, "missing-table-report", input), /Required subagent input.*data.csv/);
  const report = await store.createSubagent(session.id, "report", {
    ...input, inputSources: [{ subagentId: source.id, paths: ["summary.md", "data.csv"] }],
  });
  assert.deepEqual(normalizePersistedSubagent(report)?.input.brief?.inputRequirements, brief.inputRequirements);
  const handoff = await prepareSubagentHandoff(store, session.id, report.id, report.input);
  assert.equal(await readFile(join(store.agentWorkspacePath(session.id, report.id), "data.csv"), "utf8"), "value\n44\n");
  assert.ok(handoff.inputPaths.includes("inputs/data.csv"));
});

test("a required parent file cannot be silently skipped after a delivery failure", async context => {
  const { store, session } = await retainedSource(context);
  await writeFile(join(store.workspacePath(session.id), "required.csv"), "value\n44\n");
  const wait = store.transfers.wait.bind(store.transfers);
  context.mock.method(store.transfers, "wait", async (...args: Parameters<typeof wait>) => {
    await wait(...args);
    throw new Error("Fixture delivery receipt failed");
  });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "failed-required-input", {
    description: "Report", prompt: "Use the required original table", inputPaths: ["required.csv"],
    brief: { goal: "Report", constraints: ["Use the source"], collaborationRules: ["Return gaps"],
      outputRequirements: ["report.md"], inputRequirements: ["required.csv"] },
  }), /Required subagent input could not be delivered: required.csv/);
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
    [{ subagentId: "source", paths: ["a"], snapshotFromTaskId: " " }],
    [{ subagentId: "source", paths: ["a"], snapshotFromTaskId: 123 }],
    [{ subagentId: "source", paths: ["a"], checkpointId: " " }],
    [{ subagentId: "source", paths: ["a"], checkpointId: 123 }],
    [{ subagentId: "source", paths: ["a"], checkpointId: "saved", snapshotFromTaskId: "evaluator" }],
    [{ subagentId: "source", paths: ["a"] }, { subagentId: "source", paths: ["b"] }],
    [{ subagentId: "a", paths: Array.from({ length: 50 }, (_, i) => `a${i}`) }, { subagentId: "b", paths: ["b"] }]]) {
    assert.throws(() => normalizeSubagentInputSources(invalid));
  }
});

test("report handoffs reuse the evaluator's delivered source version after the engineer workspace changes", async context => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  const evaluation = await store.createSubagent(session.id, "evaluate", { description: "Evaluate", prompt: "Review the package",
    inputSources: [{ subagentId: source.id, paths: ["analysis.py", "data.csv", "summary.md"] }] });
  const handoff = await prepareSubagentHandoff(store, session.id, evaluation.id, evaluation.input);
  const closed = await store.updateSubagent({ ...evaluation, handoff, status: "completed" });
  const persisted = normalizePersistedSubagent(JSON.parse(JSON.stringify(closed)));
  assert.deepEqual(persisted?.handoff?.sourceSnapshots, handoff.sourceSnapshots);
  assert.ok(persisted);
  await store.updateSubagent(persisted);
  await writeFile(join(sourceRoot, "data.csv"), "changed after evaluation\n");
  await writeFile(join(sourceRoot, "summary.md"), "new, unevaluated summary\n");
  const report = await prepareSubagentHandoff(store, session.id, "pinned-report", {
    description: "Write report", prompt: "Use exactly the evaluated package",
    inputSources: [{ subagentId: source.id, snapshotFromTaskId: evaluation.id, paths: ["data.csv", "summary.md"] }],
  });
  const root = store.agentWorkspacePath(session.id, "pinned-report");
  assert.equal(await readFile(join(root, "data.csv"), "utf8"), "value\n44\n");
  assert.equal(await readFile(join(root, "summary.md"), "utf8"), "Verified data has 44 columns.\n");
  assert.equal(report.sourceSnapshots?.[0]?.snapshot.digest, handoff.sourceSnapshots?.[0]?.snapshot.digest);
  const manifest = JSON.parse(await readFile(join(root, "handoff.json"), "utf8"));
  assert.equal(manifest.sourceSnapshots[0].snapshotFromTaskId, evaluation.id);
  assert.equal(manifest.sourceSnapshots[0].snapshotId, handoff.sourceSnapshots?.[0]?.snapshot.digest);
});

test("snapshot reuse cannot widen a prior delivery or borrow a receipt from another Session", async context => {
  const { store, project, session, source } = await retainedSource(context);
  const evaluation = await store.createSubagent(session.id, "evaluate", { description: "Evaluate", prompt: "Inspect data",
    inputSources: [{ subagentId: source.id, paths: ["data.csv"] }] });
  const handoff = await prepareSubagentHandoff(store, session.id, evaluation.id, evaluation.input);
  const input = { description: "Report", prompt: "Use the evaluated files",
    inputSources: [{ subagentId: source.id, snapshotFromTaskId: evaluation.id, paths: ["summary.md"] }] };
  await store.updateSubagent({ ...evaluation, handoff, status: "running" });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "active-review", input), /finished task/);
  await store.updateSubagent({ ...evaluation, handoff, status: "completed" });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "wider", input), /not delivered/);
  await assert.rejects(prepareSubagentHandoff(store, session.id, "missing-receipt", {
    ...input, inputSources: [{ subagentId: source.id, snapshotFromTaskId: source.id, paths: ["data.csv"] }],
  }), /not delivered/);
  const other = await store.createSession(project.id, "Other", {}, {}, { allowUnconfiguredModel: true });
  const foreign = await store.createSubagent(other.id, "evaluate", { description: "Other", prompt: "Other" });
  await store.updateSubagent({ ...foreign, handoff, status: "completed" });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "foreign-receipt", {
    ...input, inputSources: [{ subagentId: source.id, snapshotFromTaskId: foreign.id, paths: ["data.csv"] }],
  }), /finished task/);
});

test("a retained task checkpoint survives overwritten success files and is discoverable without a final child message", async context => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  const settled = store.getSubagent(session.id, source.id);
  assert.ok(settled);
  await store.updateSubagent({ ...settled, status: "running" });
  await writeFile(join(sourceRoot, "run.log"), "execution succeeded\n");
  const childTool = createSubagentFilesTool(store, session.id, source.id);
  const saved = await childTool.execute("save", { operation: "checkpoint", paths: ["analysis.py", "data.csv", "summary.md", "run.log"] });
  const checkpoint = toolJson(saved);
  assert.equal(checkpoint.verified, false);
  await writeFile(join(sourceRoot, "analysis.py"), "broken script\n");
  await writeFile(join(sourceRoot, "run.log"), "later execution failed\n");
  await store.updateSubagent(settled);
  const inspect = await createSubagentFilesTool(store, session.id).execute("inspect", { operation: "inspect", subagent_id: source.id });
  const found = toolJson(inspect);
  assert.ok(found.files.some((file: { path: string }) => file.path === "analysis.py"));
  assert.equal(found.checkpoints[0].checkpoint_id, checkpoint.checkpoint_id);
  assert.equal(found.checkpoints[0].verified, false);
  const handoff = await prepareSubagentHandoff(store, session.id, "recover-checkpoint", {
    description: "Recover", prompt: "Verify and publish the saved success package",
    inputSources: [{ subagentId: source.id, checkpointId: found.checkpoints[0].checkpoint_id, paths: checkpoint.paths }],
  });
  const root = store.agentWorkspacePath(session.id, "recover-checkpoint");
  assert.equal(await readFile(join(root, "analysis.py"), "utf8"), "print('already executed')\n");
  assert.equal(await readFile(join(root, "run.log"), "utf8"), "execution succeeded\n");
  assert.equal(handoff.sourceSnapshots?.[0]?.snapshot.digest, checkpoint.snapshot_id);
  assert.equal(handoff.sourceSnapshots?.[0]?.checkpointId, checkpoint.checkpoint_id);
  assert.equal(await readFile(join(sourceRoot, "analysis.py"), "utf8"), "broken script\n", "recovery leaves the source unchanged");
});

test("task file checkpoints enforce owner, file selection and settled execution boundaries", async context => {
  const { store, project, session, source, sourceRoot } = await retainedSource(context);
  const leader = createSubagentFilesTool(store, session.id);
  await assert.rejects(leader.execute("save", { operation: "checkpoint", subagent_id: source.id, paths: ["data.csv"] }), /Only a child/);
  const settled = store.getSubagent(session.id, source.id);
  assert.ok(settled);
  await store.updateSubagent({ ...settled, status: "running" });
  const tool = createSubagentFilesTool(store, session.id, source.id);
  await assert.rejects(tool.execute("sibling", { operation: "checkpoint", subagent_id: "sibling", paths: ["data.csv"] }), /outside.*scope/);
  await assert.rejects(tool.execute("reserved", { operation: "checkpoint", paths: ["handoff.json"] }), /absent or reserved/);
  await assert.rejects(tool.execute("missing", { operation: "checkpoint", paths: ["absent.csv"] }), /absent or reserved/);
  await assert.rejects(leader.execute("active", { operation: "inspect", subagent_id: source.id }), /after.*finishes/);
  const saved = await tool.execute("save", { operation: "checkpoint", paths: ["data.csv"] });
  const checkpoint = toolJson(saved);
  await store.updateSubagent(settled);
  const input = { description: "Recover", prompt: "Recover", inputSources: [{ subagentId: source.id, checkpointId: checkpoint.checkpoint_id, paths: ["analysis.py"] }] };
  await assert.rejects(prepareSubagentHandoff(store, session.id, "wider-checkpoint", input), /outside this checkpoint/);
  await assert.rejects(prepareSubagentHandoff(store, session.id, "missing-checkpoint", {
    ...input, inputSources: [{ subagentId: source.id, checkpointId: "absent", paths: ["data.csv"] }],
  }), /checkpoint not found/);
  const other = await store.createSession(project.id, "Other", {}, {}, { allowUnconfiguredModel: true });
  await assert.rejects(createSubagentFilesTool(store, other.id).execute("foreign", { operation: "inspect", subagent_id: source.id }), /not found/);
  const mocked = context.mock.method(store.shellExecutions, "list", () => [{ id: "pending", sessionId: session.id,
    agentId: `subagent:${source.id}`, runnerId: "local", workspaceId: settled.handoff?.workspaceId ?? "unknown", turnId: "run",
    state: "unknown", queuedAt: new Date().toISOString(), accepted: true, provenance: "unconfirmed" }]);
  await assert.rejects(leader.execute("pending", { operation: "inspect", subagent_id: source.id }), /running or unconfirmed/);
  await store.updateSubagent({ ...settled, status: "running" });
  await assert.rejects(tool.execute("pending-save", { operation: "checkpoint", paths: ["data.csv"] }), /running or unconfirmed/);
  mocked.mock.restore();
  // Files are paged without requiring the failed child to have reported paths.
  await store.updateSubagent(settled);
  await Promise.all(Array.from({ length: 55 }, (_, index) => writeFile(join(sourceRoot, `result-${index}.txt`), "result")));
  const first = toolJson(await leader.execute("page", { operation: "inspect", subagent_id: source.id }));
  assert.equal(first.files.length, 50);
  assert.equal(first.next_offset, 50);
  const second = toolJson(await leader.execute("page", { operation: "inspect", subagent_id: source.id, offset: first.next_offset }));
  assert.equal(new Set([...first.files, ...second.files].map((file: { path: string }) => file.path)).size, first.total_files);
});

function toolJson(result: { content: Array<{ type: string; text?: string }> }) {
  const text = result.content.find(item => item.type === "text")?.text;
  assert.ok(typeof text === "string");
  return JSON.parse(text);
}

test("Hyperbot's host catalog discovers and executes the scoped task file recovery tool", async context => {
  const { store, session, source } = await retainedSource(context);
  const unused = async () => { throw new Error("execution unused"); };
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: store.dataDir },
    enabledConnectorIds: [], sessionId: session.id, workspaceRoot: store.workspacePath(session.id),
    executeShell: unused, executePython: unused, extraTools: [createSubagentFilesTool(store, session.id)],
  }, new AbortController().signal, () => {}, undefined, undefined, name => name === "subagent_files");
  try {
    assert.equal(tools.catalog.find(tool => tool.name === "subagent_files")?.discover, true);
    const result = await tools.execute({ callId: "inspect", modelToolCallId: "inspect", name: "subagent_files",
      parameters: { operation: "inspect", subagent_id: source.id } });
    assert.equal(result.ok, true);
    assert.match(result.content, /analysis\.py/);
    const denied = await tools.execute({ callId: "save", modelToolCallId: "save", name: "subagent_files",
      parameters: { operation: "checkpoint", subagent_id: source.id, paths: ["data.csv"] } });
    assert.equal(denied.ok, false, "the leader's bridge cannot create a child's checkpoint");
  } finally { await tools.dispose(); }
});


test("prose output requirements do not require or copy stale files with the same name", async context => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  await writeFile(join(sourceRoot, "evidence_brief.md"), "old report\n");
  await writeFile(join(store.workspacePath(session.id), "evidence_brief.md"), "parent old report\n");
  const input = { description: "Write report", prompt: "Read data.csv and write evidence_brief.md from the evaluated results.",
    inputSources: [{ subagentId: source.id, paths: ["data.csv"] }],
    brief: { goal: "Publish report", constraints: ["Use delivered results"], collaborationRules: ["Publish artifacts"],
      outputRequirements: ["Write `evidence_brief.md` and publish the completed report."] } };
  const handoff = await prepareSubagentHandoff(store, session.id, "new-report", input);
  assert.ok(handoff.inputPaths.includes("inputs/data.csv"));
  await assert.rejects(access(join(store.agentWorkspacePath(session.id, "new-report"), "evidence_brief.md")), { code: "ENOENT" });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "required-old-report", {
    ...input, brief: { ...input.brief, inputRequirements: ["evidence_brief.md"] },
  }), /not selected for delivery: evidence_brief.md/);
  const parentOnly = await prepareSubagentHandoff(store, session.id, "parent-new-report", { ...input, inputSources: undefined });
  assert.ok(!parentOnly.inputPaths.some(path => path.endsWith("evidence_brief.md")), "implicit input selection must not deliver the stale output");
});


test("legacy deliverable sections distinguish new reports from required input references", async context => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  await writeFile(join(sourceRoot, "evidence_brief.md"), "previous report");
  const input = { description: "Write report", prompt: "Use data.csv.\n\n## Deliverable\nOne file: `evidence_brief.md` in your workspace root.\n\n## Inputs\nRead data.csv.",
    inputSources: [{ subagentId: source.id, paths: ["data.csv"] }] };
  await prepareSubagentHandoff(store, session.id, "legacy-report", input);
  await assert.rejects(access(join(store.agentWorkspacePath(session.id, "legacy-report"), "evidence_brief.md")), { code: "ENOENT" });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "missing-input", { ...input,
    prompt: "Read evidence_brief.md and data.csv. Return findings.",
  }), /not selected for delivery: evidence_brief.md/);
  await assert.rejects(prepareSubagentHandoff(store, session.id, "output-cites-input", { ...input,
    prompt: "Read evidence_brief.md and data.csv. Return findings.",
    brief: { goal: "Report", constraints: [], collaborationRules: [],
      outputRequirements: ["new_report.md grounded in evidence_brief.md"] },
  }), /not selected for delivery: evidence_brief.md/);
});


test("mixed parent and task evidence remains pinned through planning, review and implementation", async context => {
  const { store, session, source, sourceRoot } = await retainedSource(context);
  const parentRoot = store.workspacePath(session.id);
  await writeFile(join(parentRoot, "parent.csv"), "value\n10\n");
  const retained = store.getSubagent(session.id, source.id);
  assert.ok(retained);
  await store.updateSubagent({ ...retained, status: "completed", turnCount: 1, specialistId: "builtin-evidence-extractor" });
  const scope = new Set(["run"]);
  const contract: WorkflowContract = { required: ["builtin-evidence-extractor", "builtin-code-engineer", "builtin-result-evaluator"],
    after: new Map([["builtin-code-engineer", ["builtin-evidence-extractor"]], ["builtin-result-evaluator", ["builtin-code-engineer"]]]),
    analysisPreflight: { engineerId: "builtin-code-engineer", reviewerId: "builtin-result-evaluator" } };
  const get = (id: string) => store.getSubagent(session.id, id);
  const chooseDispatch = createAnalysisDispatcher();
  const unused = async () => { throw new Error("unused"); };
  const tools = await prepareHyperbotTools({
    config: { baseUrl: "https://model.example/v1", model: "fixture", dataDir: store.dataDir },
    enabledConnectorIds: [], sessionId: session.id, workspaceRoot: parentRoot, analysisPreflightEnabled: true,
    executePython: unused, executeShell: unused,
    runSubagent: async input => {
      const tasks = store.listSubagentStates(session.id, scope);
      const routed = chooseDispatch({ input, role: input.specialistId, tasks,
        scope, contract, getTask: get, publishedPaths: () => [] });
      const prepared = await prepareAnalysisDelivery(store, session.id, routed, input.specialistId, contract, tasks);
      const task = await store.createSubagent(session.id, "run", prepared);
      const handoff = await prepareSubagentHandoff(store, session.id, task.id, prepared);
      assertPlanningInputs(prepared, handoff);
      return store.updateSubagent({ ...task, handoff });
    },
  }, new AbortController().signal, () => {});
  context.after(() => tools.dispose());
  async function dispatch(input: SubagentInput) {
    const result = await tools.execute({ name: "task", callId: input.description, modelToolCallId: input.description, parameters: { ...input } });
    assert.equal(result.ok, true, result.content.slice(0, 500));
    const child = get(JSON.parse(result.content).id);
    assert.ok(child);
    return child;
  }
  const plan = await dispatch({ description: "Plan", prompt: "Inspect parent.csv and data.csv", specialistId: "builtin-code-engineer",
    inputPaths: ["parent.csv"], inputSources: [{ subagentId: source.id, paths: ["data.csv"] }] });
  assert.deepEqual(plan.handoff?.parentSnapshot?.paths, ["parent.csv"]);
  assert.deepEqual(plan.handoff?.sourceSnapshots?.[0]?.paths, ["data.csv"]);
  const proposal = { group_by: ["metric"], comparability_fields: ["metric", "exposure", "population", "horizon", "units"],
    dimensions: Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units"].map(name => [name, { fields: [name] }])),
    normalization_rules: ["Preserve unlike exposures and horizons"], representative_groups: [{ keys: { metric: "HR" }, source_rows: ["parent.csv:2", "data.csv:2"], rationale: "Inspect row comparability" }],
    statistics: { minimum_group_size: 2, planned_summary: "Descriptive only", singleton_policy: "Report separately", independence_policy: "Count studies once" } };
  await store.updateSubagent({ ...plan, status: "completed", turnCount: 1,
    ...validateSubagentStructuredResult(plan.input.brief, JSON.stringify(proposal)) });
  await writeFile(join(parentRoot, "parent.csv"), "value\n999\n");
  await writeFile(join(sourceRoot, "data.csv"), "value\n999\n");
  const review = await dispatch({ description: "Review", prompt: "Check the same evidence", specialistId: "builtin-result-evaluator" });
  assert.equal(review.input.planTaskId, plan.id);
  const reviewRoot = store.agentWorkspacePath(session.id, review.id);
  assert.equal(await readFile(join(reviewRoot, "parent.csv"), "utf8"), "value\n10\n");
  assert.equal(await readFile(join(reviewRoot, "data.csv"), "utf8"), "value\n44\n");
  assert.equal(review.input.inputSnapshotFromTaskId, plan.id);
  assert.equal(review.handoff?.parentSnapshot?.snapshot.digest, plan.handoff?.parentSnapshot?.snapshot.digest);
  const digest = analysisPreflightContext(review.input, contract, get, scope)?.match(/Plan SHA-256: ([a-f0-9]{64})/)?.[1];
  assert.ok(digest);
  const verdict = { plan_task_id: plan.id, plan_sha256: digest, verdict: "ACCEPT",
    checks: Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"].map(name => [name, "PASS"])), reasons: ["Synthetic approval exercises the handoff contract only"] };
  const closed = await store.updateSubagent({ ...review, status: "completed", turnCount: 1,
    ...validateSubagentStructuredResult(review.input.brief, JSON.stringify(verdict)) });
  const restored = normalizePersistedSubagent(JSON.parse(JSON.stringify(closed)));
  assert.ok(restored);
  assert.equal(restored.input.inputSnapshotFromTaskId, plan.id);
  assert.deepEqual(restored.handoff?.parentSnapshot, closed.handoff?.parentSnapshot);
  await store.updateSubagent(restored);
  const reloaded = new SessionStore(store.dataDir);
  try {
    await reloaded.load();
    const loaded = reloaded.getSubagent(session.id, review.id);
    assert.equal(loaded?.input.inputSnapshotFromTaskId, plan.id);
    assert.deepEqual(loaded?.handoff?.parentSnapshot, closed.handoff?.parentSnapshot);
    const loadedPlan = reloaded.getSubagent(session.id, plan.id);
    assert.ok(loadedPlan);
    assertPlanningInputs(loadedPlan.input, loadedPlan.handoff);
  } finally { reloaded.close(); }
  const implementing: SubagentInput = { description: "Implement", prompt: "Use the approved evidence", specialistId: "builtin-code-engineer",
    analysisPhase: "implement", planReviewTaskId: review.id };
  assert.ok(restored.handoff?.parentSnapshot);
  await store.updateSubagent({ ...restored, handoff: { ...restored.handoff,
    parentSnapshot: { ...restored.handoff.parentSnapshot, snapshot: { ...restored.handoff.parentSnapshot.snapshot, digest: `sha256:${"c".repeat(64)}` } } } });
  assert.throws(() => prepareAnalysisPreflight(implementing, contract, implementing.specialistId, get, scope), /same evidence snapshot/);
  await store.updateSubagent(restored);
  assert.throws(() => prepareAnalysisPreflight({ ...implementing, inputPaths: ["unapproved.csv"] }, contract,
    implementing.specialistId, get, scope), /parent evidence outside the approved plan/);
  const implementation = await dispatch({ description: "Implement", prompt: "Use the approved evidence", specialistId: "builtin-code-engineer" });
  assert.equal(implementation.input.planReviewTaskId, review.id);
  const root = store.agentWorkspacePath(session.id, implementation.id);
  assert.equal(await readFile(join(root, "parent.csv"), "utf8"), "value\n10\n");
  assert.equal(await readFile(join(root, "data.csv"), "utf8"), "value\n44\n");
  assert.equal(implementation.input.inputSnapshotFromTaskId, review.id);
  await writeFile(join(root, "grouping_plan.json"), JSON.stringify(proposal));
  await assertImplementedPlan(implementation.input, root, contract, get, scope);
  const manifest = { code: ["analysis.py"], data: ["derived.csv"], results: ["results.csv"], summary: ["summary.md"] };
  const engineer = { description: "Repair", prompt: "Repair the summary", specialistId: "builtin-code-engineer" };
  const evaluator = { description: "Evaluate", prompt: "Inspect implementation", specialistId: "builtin-result-evaluator" };
  const writer = { description: "Write", prompt: "Use the accepted results", specialistId: "builtin-report-writer" };
  const states = () => store.listSubagentStates(session.id, scope);
  const feedback = () => workflowCompletionFeedback(contract, states(), scope);
  await writeFile(join(root, "analysis.py"), "print(44)");
  await writeFile(join(root, "derived.csv"), "value\n44");
  await writeFile(join(root, "results.csv"), "count\n44");
  await writeFile(join(root, "summary.md"), "45 columns");
  await assert.rejects(sealAnalysisBundle(store, implementation, { ...manifest, summary: ["absent.md"] }), /absent/);
  async function complete(task: typeof implementation) {
    const validation = validateSubagentStructuredResult(task.input.brief, JSON.stringify(manifest));
    assert.equal(validation.resultValidation?.status, "passed");
    const analysisBundle = await sealAnalysisBundle(store, task, validation.structuredResult);
    assert.ok(task.handoff);
    const saved = await store.updateSubagent({ ...task, ...validation, status: "completed", turnCount: 1,
      handoff: { ...task.handoff, analysisBundle } });
    assert.deepEqual(normalizePersistedSubagent(JSON.parse(JSON.stringify(saved)))?.handoff?.analysisBundle, analysisBundle);
    return analysisBundle;
  }
  const inventory = await implementationFiles(new VersionStore(store.dataDir), root);
  const finalize = (summary: string[], repair: (prompt: string) => string) => finalizeStructuredResult({
    input: implementation.input, implementationFiles: inventory, result: { finalMessages: [] },
    output: JSON.stringify({ ...manifest, summary }), enabled: true, signal: new AbortController().signal,
    remaining: () => ({ turns: 1, ms: 5000 }), onRepairFailure: message => assert.fail(message),
    repair: async ({ prompt }) => ({ result: { finalMessages: [] }, output: repair(prompt) }),
  });
  const note = "Group 1 n=2 validation passed";
  const mixed = await finalize(["summary.md", note], () => assert.fail("valid paths need no model retry"));
  assert.deepEqual(mixed.validation.structuredResult, { ...manifest, notes: [note] });
  for (const bad of [[note], ["summary.md", "missing file with spaces.md"]]) {
    const corrected = await finalize(bad, prompt => {
      assert.match(prompt, /Available files.*summary.md/);
      return JSON.stringify(manifest);
    });
    assert.deepEqual(corrected.validation.structuredResult, manifest);
  }
  const first = await complete(implementation);
  await writeFile(join(root, "results.csv"), "corrupted");
  const evaluation = await dispatch(evaluator);
  assert.equal(evaluation.input.planReviewTaskId, review.id);
  const evaluationRoot = store.agentWorkspacePath(session.id, evaluation.id);
  assert.equal(await readFile(join(evaluationRoot, "data.csv"), "utf8"), "value\n44\n");
  assert.equal(await readFile(join(evaluationRoot, "parent.csv"), "utf8"), "value\n10\n");
  assert.equal(evaluation.handoff?.sourceSnapshots?.[0]?.snapshot.digest, first.digest);
  assert.equal(await readFile(join(store.agentWorkspacePath(session.id, evaluation.id), "results.csv"), "utf8"), "count\n44");
  const decide = async (task: typeof evaluation, disposition: string) => store.updateSubagent({
    ...task, status: "completed", turnCount: 1, ...validateSubagentStructuredResult(task.input.brief,
      JSON.stringify({ disposition, findings: "Checked the column count" })) });
  await decide(evaluation, "REPAIR");
  await assert.rejects(prepareAnalysisDelivery(store, session.id, evaluation.input, evaluator.specialistId, contract, states()), /already has evaluation/);
  assert.match(feedback() ?? "", /builtin-result-evaluator/);
  await assert.rejects(prepareAnalysisDelivery(store, session.id, writer, writer.specialistId, contract, states()), /accepted evaluation/);
  const interrupted = await dispatch(engineer);
  const interruptedRoot = store.agentWorkspacePath(session.id, interrupted.id);
  assert.equal(await readFile(join(interruptedRoot, "results.csv"), "utf8"), "count\n44");
  await writeFile(join(interruptedRoot, "summary.md"), "44 columns");
  const saved = await createSubagentFilesTool(store, session.id, interrupted.id).execute("save", {
    operation: "checkpoint", paths: first.paths,
  });
  await writeFile(join(interruptedRoot, "summary.md"), "broken after checkpoint");
  await store.updateSubagent({ ...interrupted, status: "timed_out", turnCount: 1 });
  const live = await prepareAnalysisDelivery(store, session.id, { ...implementation.input, inputSources: [
    ...implementation.input.inputSources ?? [], { subagentId: interrupted.id, paths: ["analysis.py", "data.csv", "summary.md"] },
  ] }, engineer.specialistId, contract, states());
  assert.deepEqual(live.inputSources?.at(-1)?.paths, ["analysis.py", "summary.md", "grouping_plan.json"]);
  const automatic = await prepareAnalysisDelivery(store, session.id, implementation.input, engineer.specialistId, contract, states());
  assert.equal(automatic.inputSources?.at(-1)?.checkpointId, toolJson(saved).checkpoint_id);
  const repaired = await dispatch({ ...engineer, inputSources: [{ subagentId: interrupted.id,
    checkpointId: toolJson(saved).checkpoint_id, paths: [...first.paths, "parent.csv", "data.csv"] }] });
  const repairedRoot = store.agentWorkspacePath(session.id, repaired.id);
  assert.equal(await readFile(join(repairedRoot, "summary.md"), "utf8"), "44 columns");
  const second = await complete(repaired);
  assert.notEqual(first.digest, second.digest);
  assert.ok(feedback());
  const accepted = await dispatch({ ...evaluator, description: "Recheck" });
  await decide(accepted, "ACCEPT");
  assert.equal(feedback(), undefined);
  await assert.rejects(prepareAnalysisDelivery(store, session.id, { ...writer, inputPaths: ["old/summary.md"] },
    writer.specialistId, contract, states()), /duplicate analysis inputs/);
  await writeFile(join(repairedRoot, "summary.md"), "stale live summary");
  const report = await dispatch(writer);
  assert.equal(report.handoff?.sourceSnapshots?.[0]?.snapshot.digest, second.digest);
  assert.equal(await readFile(join(store.agentWorkspacePath(session.id, report.id), "summary.md"), "utf8"), "44 columns");
  await assert.rejects(prepareAnalysisDelivery(store, session.id, { ...writer, inputSources: [
    { subagentId: implementation.id, paths: ["summary.md"] }] }, writer.specialistId, contract, states()), /stale/);
  const newer = await dispatch({ ...engineer, description: "Further repair" });
  await complete(newer);
  assert.ok(feedback(), "an earlier ACCEPT cannot approve a new implementation");

});

test("parent snapshot reuse cannot widen a receipt, cross sessions or fall back to live files", async context => {
  const { store, project, session, source } = await retainedSource(context);
  await writeFile(join(store.workspacePath(session.id), "parent.csv"), "value\n10\n");
  await writeFile(join(store.workspacePath(session.id), "private.csv"), "not selected");
  const witness = await store.createSubagent(session.id, "run", { description: "Read", prompt: "Read parent.csv", inputPaths: ["parent.csv"] });
  const handoff = await prepareSubagentHandoff(store, session.id, witness.id, witness.input);
  const closed = await store.updateSubagent({ ...witness, handoff, status: "completed", turnCount: 1 });
  const input = { description: "Reuse", prompt: "Use frozen parent.csv", inputPaths: ["parent.csv"], inputSnapshotFromTaskId: witness.id };
  await assert.rejects(prepareSubagentHandoff(store, session.id, "wider-parent", { ...input, inputPaths: ["private.csv"] }), /cannot widen/);
  await assert.rejects(prepareSubagentHandoff(store, session.id, "missing-parent-receipt", { ...input, inputSnapshotFromTaskId: source.id }), /no delivery receipt/);
  await store.updateSubagent({ ...closed, status: "running" });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "running-parent", input), /finished task/);
  await store.updateSubagent(closed);
  const other = await store.createSession(project.id, "Other", {}, {}, { allowUnconfiguredModel: true });
  await assert.rejects(prepareSubagentHandoff(store, other.id, "foreign-parent", input), /finished task in this Session/);
  await store.updateSubagent({ ...closed, handoff: { ...handoff, parentSnapshot: handoff.parentSnapshot
    ? { ...handoff.parentSnapshot, workspaceId: "wrong-workspace" } : undefined } });
  await assert.rejects(prepareSubagentHandoff(store, session.id, "wrong-parent-workspace", input), /no delivery receipt/);
});

test("planning rejects missing parent evidence before creating a child workspace", async context => {
  const { store, session } = await retainedSource(context);
  await assert.rejects(prepareSubagentHandoff(store, session.id, "missing-parent-evidence", {
    description: "Plan", prompt: "Inspect absent.csv", analysisPhase: "plan", inputPaths: ["absent.csv"],
  }), /not selected for delivery: absent.csv/);
  await assert.rejects(access(store.agentWorkspacePath(session.id, "missing-parent-evidence")), { code: "ENOENT" });
});

test("manifestPaths keeps the package file when both x and inputs/x are listed", () => {
  const base = { code: ["analysis.py"], data: ["data.csv"], results: ["results.csv"], summary: ["summary.md"] };
  assert.deepEqual(manifestPaths({ ...base, supporting: ["inputs/data.csv", "notes.txt"] }),
    ["grouping_plan.json", "analysis.py", "data.csv", "results.csv", "summary.md", "notes.txt"]);
  assert.deepEqual(manifestPaths({ code: ["analysis.py"], data: ["derived.csv"], results: ["results.csv"], summary: ["summary.md"],
    supporting: ["inputs/data.csv"] }).at(-1), "inputs/data.csv");
});

test("evaluation and repair do not hand a sealed inputs/x file back alongside its pinned source", async context => {
  const { store, session, source } = await retainedSource(context);
  const parentRoot = store.workspacePath(session.id);
  await writeFile(join(parentRoot, "parent.csv"), "value\n10\n");
  const contract: WorkflowContract = {
    required: ["builtin-evidence-extractor", "builtin-code-engineer", "builtin-result-evaluator"],
    after: new Map([["builtin-code-engineer", ["builtin-evidence-extractor"]], ["builtin-result-evaluator", ["builtin-code-engineer"]]]),
    analysisPreflight: { engineerId: "builtin-code-engineer", reviewerId: "builtin-result-evaluator" },
  };
  const retained = store.getSubagent(session.id, source.id);
  assert.ok(retained);
  await store.updateSubagent({ ...retained, status: "completed", turnCount: 1, specialistId: "builtin-evidence-extractor" });
  const scope = new Set(["run"]);
  const chooseDispatch = createAnalysisDispatcher();
  const prepare = (input: SubagentInput) => {
    const tasks = store.listSubagentStates(session.id, scope);
    const routed = chooseDispatch({ input, role: input.specialistId, tasks, scope, contract, getTask: id => store.getSubagent(session.id, id), publishedPaths: () => [] });
    return prepareAnalysisDelivery(store, session.id, routed, input.specialistId, contract, tasks);
  };
  const planInput = await prepare({ description: "Plan", prompt: "Plan", specialistId: "builtin-code-engineer",
    inputPaths: ["parent.csv"], inputSources: [{ subagentId: source.id, paths: ["data.csv"] }] });
  const planTask = await store.createSubagent(session.id, "run", planInput);
  const planHandoff = await prepareSubagentHandoff(store, session.id, planTask.id, planInput);
  const proposal = { group_by: ["metric"], comparability_fields: ["metric"],
    dimensions: Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units"].map(name => [name, { fields: [name] }])),
    normalization_rules: ["None"], representative_groups: [{ keys: { metric: "HR" }, source_rows: ["data.csv:2"], rationale: "Check" }],
    statistics: { minimum_group_size: 2, planned_summary: "Descriptive", singleton_policy: "Report", independence_policy: "Once" } };
  await store.updateSubagent({ ...planTask, handoff: planHandoff, status: "completed", turnCount: 1,
    ...validateSubagentStructuredResult(planTask.input.brief, JSON.stringify(proposal)) });
  const reviewInput = await prepare({ description: "Review", prompt: "Review", specialistId: "builtin-result-evaluator" });
  const reviewTask = await store.createSubagent(session.id, "run", reviewInput);
  const reviewHandoff = await prepareSubagentHandoff(store, session.id, reviewTask.id, reviewInput);
  const digest = analysisPreflightContext(reviewInput, contract, id => store.getSubagent(session.id, id), scope)
    ?.match(/Plan SHA-256: ([a-f0-9]{64})/)?.[1];
  assert.ok(digest);
  const verdict = { plan_task_id: planTask.id, plan_sha256: digest, verdict: "ACCEPT",
    checks: Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"].map(name => [name, "PASS"])),
    reasons: ["Synthetic approval"] };
  await store.updateSubagent({ ...reviewTask, handoff: reviewHandoff, status: "completed", turnCount: 1,
    ...validateSubagentStructuredResult(reviewTask.input.brief, JSON.stringify(verdict)) });
  const implInput = await prepare({ description: "Implement", prompt: "Implement", specialistId: "builtin-code-engineer" });
  const implTask = await store.createSubagent(session.id, "run", implInput);
  const implHandoff = await prepareSubagentHandoff(store, session.id, implTask.id, implInput);
  const implWithHandoff = await store.updateSubagent({ ...implTask, handoff: implHandoff });
  const implRoot = store.agentWorkspacePath(session.id, implTask.id);
  await writeFile(join(implRoot, "grouping_plan.json"), JSON.stringify(proposal));
  await writeFile(join(implRoot, "analysis.py"), "print(1)");
  await writeFile(join(implRoot, "results.csv"), "count\n1\n");
  await writeFile(join(implRoot, "summary.md"), "ok");
  const bundle = await sealAnalysisBundle(store, implWithHandoff, {
    code: ["analysis.py"], data: ["inputs/data.csv"], results: ["results.csv"], summary: ["summary.md"], supporting: ["inputs/parent.csv"],
  });
  await store.updateSubagent({ ...implWithHandoff, handoff: { ...implHandoff, analysisBundle: bundle }, status: "completed", turnCount: 1 });

  // Selected paths under either x or inputs/x match the sealed bundle.
  const aliasEval = await prepareAnalysisDelivery(store, session.id, {
    description: "Evaluate with alias", prompt: "Evaluate", specialistId: "builtin-result-evaluator",
    planReviewTaskId: reviewTask.id,
    inputSources: [{ subagentId: implTask.id, checkpointId: bundle.checkpointId, paths: ["data.csv"] }],
  }, "builtin-result-evaluator", contract, store.listSubagentStates(session.id, scope));
  assert.deepEqual(aliasEval.inputSources?.map(item => item.subagentId), [implTask.id]);

  const evalPrepared = await prepare({ description: "Evaluate", prompt: "Evaluate", specialistId: "builtin-result-evaluator" });
  assert.equal(evalPrepared.inputPaths, undefined);
  assert.deepEqual(evalPrepared.inputSources?.map(item => item.subagentId), [implTask.id]);
  const evalTask = await store.createSubagent(session.id, "run", evalPrepared);
  const evalHandoff = await prepareSubagentHandoff(store, session.id, evalTask.id, evalPrepared);
  assert.equal(evalHandoff.sourceSnapshots?.[0]?.checkpointId, bundle.checkpointId);
  await store.updateSubagent({ ...evalTask, handoff: evalHandoff, status: "completed", turnCount: 1,
    ...validateSubagentStructuredResult(evalTask.input.brief, JSON.stringify({ disposition: "REPAIR", findings: "Fix summary" })) });

  const repairPrepared = await prepare({ description: "Repair", prompt: "Repair", specialistId: "builtin-code-engineer" });
  assert.deepEqual(repairPrepared.inputSources?.find(item => item.subagentId === implTask.id)?.paths, ["grouping_plan.json", "analysis.py", "results.csv", "summary.md"]);
  const repairTask = await store.createSubagent(session.id, "run", repairPrepared);
  await prepareSubagentHandoff(store, session.id, repairTask.id, repairPrepared);
});

test("explicit unsealed checkpoint repair strips inputs/x duplicates that match pinned x", async context => {
  const { store, session, source } = await retainedSource(context);
  const parentRoot = store.workspacePath(session.id);
  await writeFile(join(parentRoot, "parent.csv"), "value\n10\n");
  const contract: WorkflowContract = {
    required: ["builtin-evidence-extractor", "builtin-code-engineer", "builtin-result-evaluator"],
    after: new Map([["builtin-code-engineer", ["builtin-evidence-extractor"]], ["builtin-result-evaluator", ["builtin-code-engineer"]]]),
    analysisPreflight: { engineerId: "builtin-code-engineer", reviewerId: "builtin-result-evaluator" },
  };
  const retained = store.getSubagent(session.id, source.id);
  assert.ok(retained);
  await store.updateSubagent({ ...retained, status: "completed", turnCount: 1, specialistId: "builtin-evidence-extractor" });
  const scope = new Set(["run"]);
  const chooseDispatch = createAnalysisDispatcher();
  const prepare = (input: SubagentInput) => {
    const tasks = store.listSubagentStates(session.id, scope);
    const routed = chooseDispatch({ input, role: input.specialistId, tasks, scope, contract, getTask: id => store.getSubagent(session.id, id), publishedPaths: () => [] });
    return prepareAnalysisDelivery(store, session.id, routed, input.specialistId, contract, tasks);
  };
  const planInput = await prepare({ description: "Plan", prompt: "Plan", specialistId: "builtin-code-engineer",
    inputPaths: ["parent.csv"], inputSources: [{ subagentId: source.id, paths: ["data.csv"] }] });
  const planTask = await store.createSubagent(session.id, "run", planInput);
  const planHandoff = await prepareSubagentHandoff(store, session.id, planTask.id, planInput);
  const proposal = { group_by: ["metric"], comparability_fields: ["metric"],
    dimensions: Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units"].map(name => [name, { fields: [name] }])),
    normalization_rules: ["None"], representative_groups: [{ keys: { metric: "HR" }, source_rows: ["data.csv:2"], rationale: "Check" }],
    statistics: { minimum_group_size: 2, planned_summary: "Descriptive", singleton_policy: "Report", independence_policy: "Once" } };
  await store.updateSubagent({ ...planTask, handoff: planHandoff, status: "completed", turnCount: 1,
    ...validateSubagentStructuredResult(planTask.input.brief, JSON.stringify(proposal)) });
  const reviewInput = await prepare({ description: "Review", prompt: "Review", specialistId: "builtin-result-evaluator" });
  const reviewTask = await store.createSubagent(session.id, "run", reviewInput);
  const reviewHandoff = await prepareSubagentHandoff(store, session.id, reviewTask.id, reviewInput);
  const digest = analysisPreflightContext(reviewInput, contract, id => store.getSubagent(session.id, id), scope)
    ?.match(/Plan SHA-256: ([a-f0-9]{64})/)?.[1];
  assert.ok(digest);
  const verdict = { plan_task_id: planTask.id, plan_sha256: digest, verdict: "ACCEPT",
    checks: Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"].map(name => [name, "PASS"])),
    reasons: ["Synthetic approval"] };
  await store.updateSubagent({ ...reviewTask, handoff: reviewHandoff, status: "completed", turnCount: 1,
    ...validateSubagentStructuredResult(reviewTask.input.brief, JSON.stringify(verdict)) });
  const implInput = await prepare({ description: "Implement", prompt: "Implement", specialistId: "builtin-code-engineer" });
  const implTask = await store.createSubagent(session.id, "run", implInput);
  const implHandoff = await prepareSubagentHandoff(store, session.id, implTask.id, implInput);
  const implWithHandoff = await store.updateSubagent({ ...implTask, handoff: implHandoff });
  const implRoot = store.agentWorkspacePath(session.id, implTask.id);
  await writeFile(join(implRoot, "grouping_plan.json"), JSON.stringify(proposal));
  await writeFile(join(implRoot, "analysis.py"), "print(1)");
  const checkpoint = await createSubagentFilesTool(store, session.id, implTask.id).execute("save", {
    operation: "checkpoint", paths: ["analysis.py", "grouping_plan.json", "inputs/data.csv", "inputs/parent.csv"],
  });
  await store.updateSubagent({ ...implWithHandoff, status: "timed_out", turnCount: 1 });

  const repairPrepared = await prepare({
    description: "Repair", prompt: "Repair", specialistId: "builtin-code-engineer",
    inputSources: [{
      subagentId: implTask.id, checkpointId: toolJson(checkpoint).checkpoint_id,
      paths: ["analysis.py", "grouping_plan.json", "inputs/data.csv", "inputs/parent.csv"],
    }],
  });
  assert.deepEqual(repairPrepared.inputSources?.find(item => item.subagentId === implTask.id)?.paths, ["analysis.py", "grouping_plan.json"]);
  const repairTask = await store.createSubagent(session.id, "run", repairPrepared);
  await prepareSubagentHandoff(store, session.id, repairTask.id, repairPrepared);
});

test("evaluation receipt reconciliation matches x and inputs/x aliases in both directions and rejects other files", async context => {
  const { store, session } = await retainedSource(context);
  const contract: WorkflowContract = {
    required: ["builtin-evidence-extractor", "builtin-code-engineer", "builtin-result-evaluator"],
    after: new Map([["builtin-code-engineer", ["builtin-evidence-extractor"]], ["builtin-result-evaluator", ["builtin-code-engineer"]]]),
    analysisPreflight: { engineerId: "builtin-code-engineer", reviewerId: "builtin-result-evaluator" },
  };

  async function buildImplementedBranch(scopeName: string, evidencePath: string) {
    const source = await store.createSubagent(session.id, scopeName, { description: "Extract", prompt: "Produce evidence." });
    const sourceHandoff = await prepareSubagentHandoff(store, session.id, source.id, source.input);
    const sourceRoot = store.agentWorkspacePath(session.id, source.id);
    await writeFile(join(sourceRoot, "data.csv"), "value\n44\n");
    await mkdir(join(sourceRoot, "inputs"), { recursive: true });
    await writeFile(join(sourceRoot, "inputs/data.csv"), "value\n44\n");
    await store.updateSubagent({ ...source, handoff: sourceHandoff, status: "completed", turnCount: 1, specialistId: "builtin-evidence-extractor" });
    const scope = new Set([scopeName]);
    const chooseDispatch = createAnalysisDispatcher();
    const prepare = (input: SubagentInput) => {
      const tasks = store.listSubagentStates(session.id, scope);
      const routed = chooseDispatch({ input, role: input.specialistId, tasks, scope, contract, getTask: id => store.getSubagent(session.id, id), publishedPaths: () => [] });
      return prepareAnalysisDelivery(store, session.id, routed, input.specialistId, contract, tasks);
    };
    const planInput = await prepare({ description: "Plan", prompt: "Plan", specialistId: "builtin-code-engineer",
      inputSources: [{ subagentId: source.id, paths: [evidencePath] }] });
    const planTask = await store.createSubagent(session.id, scopeName, planInput);
    const planHandoff = await prepareSubagentHandoff(store, session.id, planTask.id, planInput);
    const proposal = { group_by: ["metric"], comparability_fields: ["metric"],
      dimensions: Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units"].map(name => [name, { fields: [name] }])),
      normalization_rules: ["None"], representative_groups: [{ keys: { metric: "HR" }, source_rows: ["data.csv:2"], rationale: "Check" }],
      statistics: { minimum_group_size: 2, planned_summary: "Descriptive", singleton_policy: "Report", independence_policy: "Once" } };
    await store.updateSubagent({ ...planTask, handoff: planHandoff, status: "completed", turnCount: 1,
      ...validateSubagentStructuredResult(planTask.input.brief, JSON.stringify(proposal)) });
    const reviewInput = await prepare({ description: "Review", prompt: "Review", specialistId: "builtin-result-evaluator" });
    const reviewTask = await store.createSubagent(session.id, scopeName, reviewInput);
    const reviewHandoff = await prepareSubagentHandoff(store, session.id, reviewTask.id, reviewInput);
    const digest = analysisPreflightContext(reviewInput, contract, id => store.getSubagent(session.id, id), scope)
      ?.match(/Plan SHA-256: ([a-f0-9]{64})/)?.[1];
    assert.ok(digest);
    const verdict = { plan_task_id: planTask.id, plan_sha256: digest, verdict: "ACCEPT",
      checks: Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"].map(name => [name, "PASS"])),
      reasons: ["Synthetic approval"] };
    await store.updateSubagent({ ...reviewTask, handoff: reviewHandoff, status: "completed", turnCount: 1,
      ...validateSubagentStructuredResult(reviewTask.input.brief, JSON.stringify(verdict)) });

    const implInput = await prepare({ description: "Implement", prompt: "Implement", specialistId: "builtin-code-engineer" });
    const implTask = await store.createSubagent(session.id, scopeName, implInput);
    const implHandoff = await prepareSubagentHandoff(store, session.id, implTask.id, implInput);
    const implWithHandoff = await store.updateSubagent({ ...implTask, handoff: implHandoff });
    const implRoot = store.agentWorkspacePath(session.id, implTask.id);
    await writeFile(join(implRoot, "grouping_plan.json"), JSON.stringify(proposal));
    await writeFile(join(implRoot, "analysis.py"), "print(1)");
    await writeFile(join(implRoot, "derived.csv"), "value\n44\n");
    await writeFile(join(implRoot, "results.csv"), "count\n1\n");
    await writeFile(join(implRoot, "summary.md"), "ok");
    const bundle = await sealAnalysisBundle(store, implWithHandoff, {
      code: ["analysis.py"], data: ["derived.csv"], results: ["results.csv"], summary: ["summary.md"],
    });
    await store.updateSubagent({ ...implWithHandoff, status: "completed", turnCount: 1,
      handoff: { ...implHandoff, analysisBundle: bundle } });
    return { sourceId: source.id, prepare, implSource: { subagentId: implTask.id, checkpointId: bundle.checkpointId, paths: bundle.paths } };
  }

  // Case 1: receipt recorded inputs/data.csv while evaluator explicitly selects data.csv.
  const prefixedReceipt = await buildImplementedBranch("run-prefixed", "inputs/data.csv");
  const evalPlain = await prefixedReceipt.prepare({ description: "Evaluate", prompt: "Evaluate", specialistId: "builtin-result-evaluator",
    inputSources: [prefixedReceipt.implSource, { subagentId: prefixedReceipt.sourceId, paths: ["data.csv"] }] });
  assert.deepEqual(evalPlain.inputSources?.find(item => item.subagentId === prefixedReceipt.sourceId)?.paths, ["inputs/data.csv"]);
  await prepareSubagentHandoff(store, session.id, "eval-plain-alias", evalPlain);

  // Case 2: receipt recorded data.csv while evaluator explicitly selects inputs/data.csv.
  const plainReceipt = await buildImplementedBranch("run-plain", "data.csv");
  const evalPrefixed = await plainReceipt.prepare({ description: "Evaluate", prompt: "Evaluate", specialistId: "builtin-result-evaluator",
    inputSources: [plainReceipt.implSource, { subagentId: plainReceipt.sourceId, paths: ["inputs/data.csv"] }] });
  assert.deepEqual(evalPrefixed.inputSources?.find(item => item.subagentId === plainReceipt.sourceId)?.paths, ["data.csv"]);
  await prepareSubagentHandoff(store, session.id, "eval-prefixed-alias", evalPrefixed);

  // A genuinely unapproved file must still be rejected.
  await assert.rejects(plainReceipt.prepare({ description: "Evaluate", prompt: "Evaluate", specialistId: "builtin-result-evaluator",
    inputSources: [plainReceipt.implSource, { subagentId: plainReceipt.sourceId, paths: ["other.csv"] }] }), /Evaluation evidence conflicts with the approved snapshot/);
});
