// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { ExecutionLogPage, ExecutionRecovery, RecoveryContext, SessionRun, SessionRunEvent, WorkspaceFileProvenance } from "../../packages/schema/src/index.js";
import { registerSharedRunnerCleanup, runnerProcess, runnerToken } from "../helpers/runner-process.js";
import { createTest } from "../support/tagged/compat.mjs";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { swarmArtifactFixture, verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

type ShellCall = { name?: string; args: Record<string, unknown> };
type ModelMessage = { role: string; tool_call_id?: string; content: string };

async function setup(t: TestContext) {
  const root = await mkdtemp(resolve(tmpdir(), "sd-runner-system-"));
  const runnerCleanup: Array<() => Promise<unknown>> = [];
  const apiCleanup: Array<() => Promise<unknown>> = [];
  // Both services use this root. Keep their hooks under one owner so the
  // API finishes writing before the Runner stops and the root is removed.
  registerSharedRunnerCleanup(t, { root, apiCleanup, runnerCleanup });
  const runner = await runnerProcess({ after: cleanup => { runnerCleanup.push(cleanup); } },
    { sandboxProvider: "bubblewrap" }, root, undefined, { SD_ST_RECORD_HTTP: "1" }, { requireGracefulShutdown: true });
  const f = await swarmArtifactFixture({ after: cleanup => { apiCleanup.push(cleanup); } },
    { dataDir: root, runnerUrl: runner.origin, runnerToken });
  const health = await runner.request("/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { sandbox: string }).sandbox, "bubblewrap");
  const path = `/api/sessions/${f.sessionId}`;
  const title = await f.api.json(path, { title: "Owned Runner calibration" }, "PATCH");
  assert.equal(title.status, 200, await title.clone().text());
  const approval = await f.api.json(path, { approvalMode: "always_allow" }, "PATCH");
  assert.equal(approval.status, 200, await approval.clone().text());
  const receipt = async (id: string, session = f.sessionId) => {
    const response = await f.api.request(`/api/sessions/${session}/runs/${id}/events`);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<SessionRunEvent[]>;
  };
  // A monotonic counter, not `f.modelRequests.length`: a deferred tool now costs
  // one extra `tool_search` turn, so request counts no longer make a stable id
  // base. The counter keeps every tool-call id unique and deterministic.
  let serial = 0;
  const commandFor = async (session: string, prompt: string, ...steps: ShellCall[]) => {
    const base = ++serial;
    const tools = steps.map(({ name, args }, index) => ({ name: name ?? "run_shell", arguments: args, id: `owned-shell-${base}-${index}` }));
    f.planned.push(...tools);
    const runs = `/api/sessions/${session}/runs`;
    const response = await f.api.json(runs, { content: prompt }, "POST");
    assert.equal(response.status, 201, await response.clone().text());
    const run = await response.json() as SessionRun;
    const final = await waitFor(async () => {
      const status = await f.api.request(`${runs}/${run.id}`);
      assert.equal(status.status, 200);
      return status.json() as Promise<SessionRun>;
    }, result => !["queued", "running", "blocked"].includes(result.status));
    assert.equal(final.status, "completed", JSON.stringify(final));
    assert.equal(f.planned.length, 0);
    const provider = f.modelRequests.at(-1)?.messages as ModelMessage[];
    const results = await Promise.all(tools.map(async ({ id }) => {
      const message = provider.findLast(row => row.role === "tool" && row.tool_call_id === id);
      assert.ok(message, `Missing model receipt ${id}`);
      return modelToolText(message.content);
    }));
    return { run: final, results, events: await receipt(run.id, session) };
  };
  const submissions = () => runner.output().split("\n").filter(line => line.trim() === "OBSERVED_ROUTE=/shell-executions").length;
  const download = async (name: string) => {
    const response = await f.api.request(`${path}/file?${new URLSearchParams({ path: name })}`);
    assert.equal(response.status, 200, await response.clone().text());
    return response.text();
  };
  return { ...f, runner, commandFor, command: (prompt: string, ...steps: ShellCall[]) => commandFor(f.sessionId, prompt, ...steps),
    submissions, download, receipt };
}

function shellResult(output: string | undefined) {
  assert.ok(output);
  return JSON.parse(output.split("\n")[0]!) as { state: string; outcome?: string; executionId: string; exitCode?: number; recovery?: ExecutionRecovery };
}

function logPage(output: string | undefined) {
  assert.ok(output);
  return JSON.parse(output) as ExecutionLogPage;
}

function fileReceipt(output: string | undefined) {
  assert.ok(output);
  return JSON.parse(output) as WorkspaceFileProvenance;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function startRecoverableMeasurement(t: TestContext) {
  const f = await setup(t);
  const program = await readFile(new URL("../../services/runner/workloads/recovery-fixture.py", import.meta.url), "utf8");
  await f.upload("recovery-fixture.py", program);
  await f.upload("input.json", "[3,5,7,11]\n");
  await f.upload("config.json", '{"multiplier":2}\n');
  const initial = await f.command("Run the deterministic measurement that fails after two recorded units.", {
    args: { command: "python3 recovery-fixture.py initial", recovery_metadata_path: "recovery.json" },
  });
  const failed = shellResult(initial.results[0]);
  assert.equal(failed.state, "completed");
  assert.equal(failed.outcome, "command-failed");
  assert.equal(failed.exitCode, 7);
  assert.ok(failed.recovery, initial.results[0] ?? "Missing recovery receipt");
  assert.equal(failed.recovery.capability, "supported");
  const manifest = failed.recovery.manifest;
  const reference = failed.recovery.manifestRef;
  assert.ok(manifest && reference);
  const context: RecoveryContext = {
    parentExecutionId: failed.executionId,
    recoveryPointId: "continue-units",
    manifestDigest: reference.objectId,
    attemptToken: "owned-measurement-continuation",
  };
  const resume = (prompt: string, recovery = context, command = "python3 recovery-fixture.py resume") => f.command(prompt, {
    args: { command, recovery_context: recovery, recovery_metadata_path: "recovery.json" },
  });
  return { ...f, failed, manifest, context, resume };
}

test("an Agent shell call sends one actual Runner execution and receives separated stdout and stderr", async t => {
  const f = await setup(t);
  const result = await f.command("Read the diagnostic channels of a sandboxed calibration command.",
    { args: { command: "printf 'sample-out\\n'; printf 'sample-err\\n' >&2" } });
  assert.equal(f.submissions(), 1);
  assert.equal(shellResult(result.results[0]).state, "completed");
  assert.equal(shellResult(result.results[0]).exitCode, 0);
  assert.match(result.results[0]!, /stdout:\s+sample-out[\s\S]*stderr:\s+sample-err/u);
  assert.equal(result.events.filter(row => row.event.type === "tool.completed" && row.event.trace?.name === "run_shell").length, 1);
});

test("an Agent observes a real nonzero shell exit and the same Session can execute a corrected command", async t => {
  const f = await setup(t);
  const record = await f.command("Capture the failed calibration command.", { args: { command: "printf 'invalid sample\\n' >&2; exit 23" } });
  const rejected = shellResult(record.results[0]);
  assert.equal(rejected.state, "completed");
  assert.equal(rejected.outcome, "command-failed");
  assert.equal(rejected.exitCode, 23);
  assert.match(record.results[0]!, /invalid sample/u);
  const corrected = await f.command("Calculate the corrected sample.", { args: { command: "printf 'corrected sample\\n'" } });
  assert.equal(shellResult(corrected.results[0]).state, "completed");
  assert.notEqual(shellResult(corrected.results[0]).executionId, rejected.executionId);
  assert.equal(f.submissions(), 2);
});

test("a Runner receives the requested relative working directory and its written file survives Control restart", async t => {
  const f = await setup(t);
  const first = await f.command("Create a subdirectory for the instrument sample.", { args: { command: "mkdir -p measurements" } });
  assert.equal(shellResult(first.results[0]).state, "completed");
  const second = await f.command("Write the exact calibration bytes within the selected directory.",
    { args: { cwd: "measurements", command: "printf 'complete calibration\\n' > verified.txt" } });
  assert.equal(shellResult(second.results[0]).state, "completed");
  assert.equal(await f.download("measurements/verified.txt"), "complete calibration\n");
  await f.api.stop(); await f.api.start();
  assert.equal(await f.download("measurements/verified.txt"), "complete calibration\n");
  assert.equal((await f.receipt(second.run.id)).filter(row => row.event.type === "run.completed").length, 1);
});

test("uploaded script parameters keep spaces, quotes and empty values as separate words through the actual Runner", async t => {
  const f = await setup(t);
  const script = await f.upload("measurement.sh", `printf '(%s)\n' "$@"\n`);
  const result = await f.command("Run the uploaded argument capture in the workspace.",
    { args: { scriptPath: script, arguments: ["first sample", "two's value", "", "measurement 0"] } });
  assert.equal(shellResult(result.results[0]).state, "completed");
  assert.match(result.results[0]!, /\(first sample\)\n\(two's value\)\n\(\)\n\(measurement 0\)/u);
  assert.equal(f.submissions(), 1);
});

test("a Python scriptPath is rejected before Runner dispatch and the same script runs through an explicit Python command", async t => {
  const f = await setup(t);
  const script = await f.upload("gc_calc.py", "s = 'GGCCAT'\nprint(len(s), s.upper())\n");
  const rejected = await f.command("Run the uploaded Python script by path.",
    { args: { scriptPath: script } });
  assert.match(rejected.results[0]!, /INVALID_TOOL_ARGUMENTS/u);
  assert.match(rejected.results[0]!, /gc_calc\.py/u);
  assert.match(rejected.results[0]!, /Python script/u);
  assert.match(rejected.results[0]!, /scriptPath only accepts Bash scripts/u);
  assert.match(rejected.results[0]!, /No command was dispatched/u);
  assert.match(rejected.results[0]!, /command=\\?"python /u);
  assert.equal(f.submissions(), 0);
  const executed = await f.command("Run the same Python script with an explicit interpreter.",
    { args: { command: `python3 ${script}` } });
  assert.equal(shellResult(executed.results[0]).state, "completed");
  assert.equal(shellResult(executed.results[0]).exitCode, 0);
  assert.match(executed.results[0]!, /stdout:\s+6 GGCCAT/u);
  assert.equal(f.submissions(), 1);
});

test("a model call containing both command forms is rejected before Runner dispatch and a corrected call can run", async t => {
  const f = await setup(t);
  const script = await f.upload("owned.sh", "printf 'script-only\\n'\n");
  const first = await f.command("Check the ambiguous shell action.", { args: { scriptPath: script, command: "printf 'other argument'" } });
  assert.match(first.results[0]!, /exactly one of command or scriptPath/u);
  assert.equal(f.submissions(), 0);
  const second = await f.command("Keep the script form and drop the competing command.", { args: { scriptPath: script } });
  assert.match(second.results[0]!, /script-only/u);
  assert.equal(shellResult(second.results[0]).state, "completed");
  assert.equal(f.submissions(), 1);
});

test("an independent shell starts without process variables exported by a prior execution in the same turn", async t => {
  const f = await setup(t);
  const result = await f.command("Measure whether a variable is confined to one shell.",
    { args: { command: "export OWNED_MEASUREMENT=alpha; printf '%s\\n' \"$OWNED_MEASUREMENT\"" } },
    { args: { command: "printf '%s\\n' \"${OWNED_MEASUREMENT:-independent}\"" } });
  assert.match(result.results[0]!, /stdout:\s+alpha/u);
  assert.match(result.results[1]!, /stdout:\s+independent/u);
  assert.notEqual(shellResult(result.results[0]).executionId, shellResult(result.results[1]).executionId);
  assert.equal(f.submissions(), 2);
});

test("a background Runner command keeps working after its Agent response and commits one result file", async t => {
  const f = await setup(t);
  const started = await f.command("Start the background sample without waiting for completion.",
    { args: { background: true, command: "sleep 2; printf 'one background line\\n' >> sample.txt" } });
  const execution = shellResult(started.results[0]);
  assert.ok(["queued", "running"].includes(execution.state), JSON.stringify(execution));
  const file = `/api/sessions/${f.sessionId}/file?path=sample.txt`;
  const result = await waitFor(async () => {
    const response = await f.api.request(file);
    assert.ok([200, 404].includes(response.status));
    return response.ok ? response.text() : undefined;
  }, text => text === "one background line\n");
  assert.equal(result, "one background line\n");
  assert.equal(f.submissions(), 1);
});

test("an Agent can inspect the durable execution list after Control restarts without submitting another shell", async t => {
  const f = await setup(t);
  const completed = await f.command("Finish the first calibration command.", { args: { command: "printf 'calibration accepted\n'" } });
  const failed = await f.command("Record the second command as rejected.", { args: { command: "exit 12" } });
  await f.api.stop();
  await f.api.start();
  const listing = await f.command("List the execution receipts after reopening the study.", { name: "execution_status", args: {} });
  assert.ok(listing.results[0]);
  const { executions } = JSON.parse(listing.results[0]) as { executions: Array<{ executionId: string; state: string; outcome?: string; exitCode?: number }> };
  assert.equal(executions.length, 2);
  assert.deepEqual(new Map(executions.map(item => [item.executionId, { state: item.state, outcome: item.outcome }])), new Map([
    [shellResult(completed.results[0]).executionId, { state: "completed", outcome: "succeeded" }],
    [shellResult(failed.results[0]).executionId, { state: "completed", outcome: "command-failed" }],
  ]));
  assert.ok(executions.every(item => item.exitCode === undefined));
  const inspection = await f.command("Read the failed receipt's result payload.", {
    name: "execution_status", args: { execution_id: shellResult(failed.results[0]).executionId },
  });
  assert.equal(shellResult(inspection.results[0]).exitCode, 12);
  assert.equal(shellResult(inspection.results[0]).outcome, "command-failed");
  assert.equal(f.submissions(), 2);
});

test("retained logs read by the Agent preserve UTF-8 and leave a replay cursor with no duplicate chunks", async t => {
  const f = await setup(t);
  const started = await f.command("Write a UTF-8 observation and a separate diagnostic.", {
    args: { command: "printf '谱线 λ=6\n'; printf '标定 ✓\n' >&2" },
  });
  const executionId = shellResult(started.results[0]).executionId;
  const first = await f.command("Read the original execution logs.", { name: "execution_logs", args: { execution_id: executionId } });
  const page = logPage(first.results[0]);
  assert.equal(page.chunks.filter(row => row.stream === "stdout").map(row => row.text).join(""), "谱线 λ=6\n");
  assert.equal(page.chunks.filter(row => row.stream === "stderr").map(row => row.text).join(""), "标定 ✓\n");
  assert.ok(page.nextCursor > 0);
  const next = await f.command("Continue from the retained log cursor.",
    { name: "execution_logs", args: { execution_id: executionId, cursor: page.nextCursor } });
  assert.deepEqual(logPage(next.results[0]).chunks, []);
  assert.equal(logPage(next.results[0]).nextCursor, page.nextCursor);
  assert.equal(f.submissions(), 1);
});

test("requesting a status wait without an execution identifier returns a correction and starts no Runner work", async t => {
  const f = await setup(t);
  const invalid = await f.command("Check the meaning of waiting without selecting a receipt.",
    { name: "execution_status", args: { wait_ms: 20 } });
  assert.match(invalid.results[0]!, /wait_ms requires execution_id/u);
  const corrected = await f.command("List existing receipts without waiting.", { name: "execution_status", args: {} });
  assert.deepEqual(JSON.parse(corrected.results[0]!), { executions: [] });
  assert.equal(f.submissions(), 0);
});

test("the Agent can cancel a running execution and reuse the workspace only after the cancelled receipt", async t => {
  const f = await setup(t);
  const started = await f.command("Begin the long sample and return its receipt.", {
    args: { background: true, command: "printf 'sampling started\n'; sleep 25; printf 'too late\n' > late.txt" },
  });
  const executionId = shellResult(started.results[0]).executionId;
  const before = await f.command("Observe the long sample with a short status wait.",
    { name: "execution_status", args: { execution_id: executionId, wait_ms: 50 } });
  assert.ok(["queued", "running"].includes(shellResult(before.results[0]).state));
  assert.doesNotMatch(before.results[0]!, /sampling started/u);
  await f.command("Cancel the long sample by its original receipt.", { name: "execution_cancel", args: { execution_id: executionId } });
  const stopped = await f.command("Observe the terminal outcome of the cancelled command.",
    { name: "execution_status", args: { execution_id: executionId, wait_ms: 5_000 } });
  assert.equal(shellResult(stopped.results[0]).state, "cancelled");
  const newWork = await f.command("Commit a fresh reading after the cancelled run.",
    { args: { command: "printf 'fresh result\n' > fresh.txt" } });
  assert.equal(shellResult(newWork.results[0]).state, "completed");
  assert.equal(await f.download("fresh.txt"), "fresh result\n");
  assert.equal((await f.api.request(`/api/sessions/${f.sessionId}/file?path=late.txt`)).status, 404);
  assert.equal(f.submissions(), 2);
});

test("cancelling a finished execution returns its original success after a Control restart without sending a Runner cancellation", async t => {
  const f = await setup(t);
  const finished = await f.command("Finalize and save the measurement.", { args: { command: "printf 'final result\n' > reading.txt" } });
  const { executionId } = shellResult(finished.results[0]);
  await f.api.stop();
  await f.api.start();
  const later = await f.command("Inspect the outcome of a late cancellation.", { name: "execution_cancel", args: { execution_id: executionId } });
  assert.equal(shellResult(later.results[0]).state, "completed");
  assert.equal(shellResult(later.results[0]).executionId, executionId);
  assert.doesNotMatch(f.runner.output(), /OBSERVED_ROUTE=.*\/cancel/u);
  assert.equal(await f.download("reading.txt"), "final result\n");
  assert.equal(f.submissions(), 1);
});

test("a sibling Session's execution list stays empty while the owning Session retains its completed receipt", async t => {
  const f = await setup(t);
  const job = await f.command("Produce an execution for the first session.", { args: { command: "printf 'first sample\n'" } });
  const executionId = shellResult(job.results[0]).executionId;
  const response = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Parallel measurement session" }, "POST");
  assert.equal(response.status, 201, await response.clone().text());
  const sibling = await response.json() as { id: string };
  const empty = await f.commandFor(sibling.id, "List this independent session's execution receipts.", {
    name: "execution_status", args: {},
  });
  assert.deepEqual(JSON.parse(empty.results[0]!), { executions: [] });
  const owned = await f.command("Inspect the first session's completed receipt.", {
    name: "execution_status", args: { execution_id: executionId },
  });
  assert.equal(shellResult(owned.results[0]).state, "completed");
  assert.equal(shellResult(owned.results[0]).executionId, executionId);
  assert.equal(f.submissions(), 1);
});

test("a Runner overwrite preserves the uploaded revision and records its own execution and exact bytes after Control restart", async t => {
  const f = await setup(t);
  const original = "uploaded calibration";
  const replacement = "computed calibration λ";
  const path = await f.upload("calibration.txt", original);
  const produced = await f.command("Update the calibration file from an owned calculation.", {
    args: { command: "printf '%s' 'computed calibration λ' > calibration.txt" },
  });
  const execution = shellResult(produced.results[0]);
  assert.equal(execution.state, "completed");
  await f.api.stop();
  await f.api.start();
  const retraced = await f.command("Read the workspace provenance for the updated calibration.", {
    name: "get_file_provenance", args: { path },
  });
  const observed = fileReceipt(retraced.results[0]);
  assert.equal(observed.file.path, path);
  assert.equal(observed.currentRevision.origin, "tool");
  assert.equal(observed.currentRevision.toolName, "run_shell");
  assert.equal(observed.currentRevision.runId, produced.run.id);
  assert.equal(observed.currentRevision.executionRunId, execution.executionId);
  assert.deepEqual(observed.revisions.map(revision => [revision.origin, revision.contentHash]), [
    ["upload", digest(original)], ["tool", digest(replacement)],
  ]);
  assert.equal(await f.download(path), replacement);
});

test("an external workspace edit is returned to the Agent as unknown origin while the earlier upload stays on the same file record", async t => {
  const f = await setup(t);
  const original = "recorded";
  const replacement = "prepared outside the desktop and Runner";
  const path = await f.upload("externally-edited.txt", original);
  const initial = await f.command("Read the registered upload before any edit.", {
    name: "get_file_provenance", args: { path },
  });
  const before = fileReceipt(initial.results[0]);
  assert.equal(before.currentRevision.origin, "upload");
  await writeFile(resolve(f.runner.root, "projects", f.project.id, "sessions", f.sessionId, "workspace", path), replacement, "utf-8");
  const result = await f.command("Reconcile the file changed by a separate editor.", {
    name: "get_file_provenance", args: { path },
  });
  const after = fileReceipt(result.results[0]);
  assert.equal(after.file.id, before.file.id);
  assert.equal(after.currentRevision.origin, "unknown");
  assert.equal(after.currentRevision.executionRunId, undefined);
  assert.ok(after.revisions.some(revision => revision.id === before.currentRevision.id && revision.contentHash === digest(original)));
  assert.equal(await f.download(path), replacement);
  assert.equal(f.submissions(), 0);
});

test("the model can reconcile a missing provenance request and distinguish a real empty uploaded file", async t => {
  const f = await setup(t);
  const missing = await f.command("Read the provenance of a measurement that has not been written.", {
    name: "get_file_provenance", args: { path: "absent-record.txt" },
  });
  assert.match(missing.results[0]!, /Workspace file not found/u);
  const path = await f.upload("empty-record.txt", "");
  const found = await f.command("Read the known provenance of a present zero-byte file.", {
    name: "get_file_provenance", args: { path },
  });
  const receipt = fileReceipt(found.results[0]);
  assert.equal(receipt.file.path, path);
  assert.equal(receipt.currentRevision.contentHash, digest(""));
  assert.equal(receipt.currentRevision.size, 0);
  assert.equal(receipt.currentRevision.origin, "upload");
  assert.equal(await f.download(path), "");
  assert.equal(f.submissions(), 0);
});

test("Agent provenance links the exact published Artifact version to the generated file and its original Runner execution", async t => {
  const f = await setup(t);
  const path = "processed-calibration.md";
  const body = "# Calculated calibration points";
  const bundle = await f.command("Generate the calibrated report and publish that result.", {
    args: { command: "printf '%s' '# Calculated calibration points' > processed-calibration.md" },
  }, {
    name: "declare_artifact", args: { path, name: "owned-published-calibration.md" },
  });
  const generated = shellResult(bundle.results[0]);
  assert.equal(generated.state, "completed");
  const artifact = (await (await f.api.request(`/api/sessions/${f.sessionId}/artifacts`)).json() as Array<{ id: string; name: string }>)
    .find(row => row.name === "owned-published-calibration.md");
  assert.ok(artifact);
  const recorded = await f.command("Trace the published report back to the real execution.", { name: "get_file_provenance", args: { path } });
  const detail = fileReceipt(recorded.results[0]);
  assert.equal(detail.currentRevision.executionRunId, generated.executionId);
  assert.equal(detail.currentRevision.contentHash, digest(body));
  assert.deepEqual(detail.artifacts.map(row => [row.artifactId, row.name, row.version]), [[artifact.id, artifact.name, 1]]);
  assert.equal(detail.artifacts[0]?.versionId, detail.currentRevision.artifactVersionIds[0]);
  assert.equal(await f.download(path), body);
});

test("Swarm observes the immutable Runner checkpoint and keeps the partial unit outside the required continuation inputs", async t => {
  const f = await startRecoverableMeasurement(t);
  assert.equal(f.manifest.execution.executionId, f.failed.executionId);
  assert.equal(f.manifest.execution.processTerminated, true);
  assert.deepEqual(f.manifest.workUnits.map(row => row.state), ["completed", "completed", "failed", "not_started"]);
  const point = f.manifest.continuation.points.find(row => row.id === f.context.recoveryPointId);
  assert.deepEqual(point?.requiredObjectIds, ["checkpoint"]);
  assert.equal(f.manifest.objects.find(row => row.id === "checkpoint")?.integrity, "verified");
  assert.equal(f.manifest.objects.find(row => row.id === "partial-unit")?.integrity, "unverified");
  assert.equal(f.submissions(), 1);
});

test("a repeated Swarm recovery attempt after a completed resume returns the original execution without running the units again", async t => {
  const f = await startRecoverableMeasurement(t);
  const first = shellResult((await f.resume("Perform the first approved continuation of the calibration.")).results[0]);
  assert.equal(first.state, "completed");
  const before = await f.download("executed-units.jsonl");
  await f.api.stop();
  await f.api.start();
  const replayed = shellResult((await f.resume("Recover the result of the same continuation request.")).results[0]);
  assert.equal(replayed.executionId, first.executionId);
  assert.equal(replayed.state, "completed");
  assert.equal(await f.download("executed-units.jsonl"), before);
  assert.equal(f.submissions(), 2);
});

test("Swarm receives a conflict when a settled continuation token is reused with a different command", async t => {
  const f = await startRecoverableMeasurement(t);
  const normal = shellResult((await f.resume("Complete the pending calibration units once.")).results[0]);
  assert.equal(normal.state, "completed");
  const changed = await f.resume("Check whether the settled token accepts a changed request.", f.context, "python3 recovery-fixture.py clean");
  assert.match(changed.results[0]!, /RECOVERY_ATTEMPT_CONFLICT/u);
  assert.equal(f.submissions(), 2);
  assert.deepEqual((await f.download("executed-units.jsonl")).trim().split("\n").map(line => JSON.parse(line)),
    ["prepare", "unit-1", "unit-2", "unit-3", "unit-4"]);
});

test("a changed checkpoint blocks a Swarm continuation before executing the remaining measurement units", async t => {
  const f = await startRecoverableMeasurement(t);
  const before = await f.download("executed-units.jsonl");
  const checkpoint = await f.download("checkpoint.json");
  const changed = checkpoint.replace('"completed":[0,1]', '"completed":[0,2]');
  assert.notEqual(changed, checkpoint);
  assert.equal(Buffer.byteLength(changed), Buffer.byteLength(checkpoint));
  const form = new FormData();
  form.append("files", new Blob([changed], { type: "application/json" }), "checkpoint.json");
  const upload = await f.api.request(`/api/sessions/${f.sessionId}/workspace/upload?conflict=overwrite`, { method: "POST", body: form });
  assert.equal(upload.status, 201, await upload.clone().text());
  assert.equal(await f.download("checkpoint.json"), changed);
  const rejected = await f.resume("Inspect the real Runner outcome after the checkpoint was replaced.");
  assert.match(rejected.results[0]!, /RECOVERY_[A-Z_]*(CHECKPOINT|CHANGED|INVALID)[A-Z_]*/u);
  assert.equal(await f.download("executed-units.jsonl"), before);
  const untouched = await f.api.request(`/api/sessions/${f.sessionId}/file?path=result.json`);
  assert.equal(untouched.status, 404);
});

test("a Swarm continuation carrying a different manifest digest is refused before a second Runner submission", async t => {
  const f = await startRecoverableMeasurement(t);
  const different: RecoveryContext = { ...f.context, manifestDigest: `sha256:${"a".repeat(64)}` };
  const rejected = await f.resume("Check the unrecognized digest on a calibration continuation.", different);
  assert.match(rejected.results[0]!, /ORIGINAL_NOT_RECOVERABLE/u);
  assert.equal(f.submissions(), 1);
  const original = await f.command("Read the unchanged confirmed failure after refusing the different digest.", {
    name: "execution_status", args: { execution_id: f.failed.executionId },
  });
  assert.equal(shellResult(original.results[0]).recovery?.manifestRef?.objectId, f.context.manifestDigest);
});
