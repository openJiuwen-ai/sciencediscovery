// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { boundPort, requireValue } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { createServer } from "node:http";
import type { ApiError, ExecutionLogPage, ManagedExecution, RemoteWorkspaceSnapshot, RunnerHealth, RunnerExecutionCapability, ShellExecutionResult } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { executionOwner, observe, runnerProcess, runnerToken, systemEpoch } from "../../../test/helpers/runner-process.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "model:mock"] });

test("a busy Runner exports the committed tree while a managed task has only partially rewritten live files", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  const workspace = "managed-snapshot/owned-workspace";
  const location = new URLSearchParams({ workspace, path: "artifact.txt" });
  const root = resolve(runner.root, "remote-workspaces", workspace);
  const put = await fetch(`${runner.origin}/remote-workspace/file?${location}`, {
    method: "PUT", headers: { authorization: `Bearer ${runnerToken}` }, body: "baseline\n", signal: AbortSignal.timeout(15_000),
  });
  assert.equal(put.status, 201, await put.text());
  const readSnapshot = async () => {
    const response = await runner.request("/remote-workspace/snapshots", "POST", { workspace });
    assert.equal(response.status, 201, await response.clone().text());
    return await response.json() as RemoteWorkspaceSnapshot;
  };
  const read = async (id: string) => {
    const response = await runner.request(`/remote-workspace/snapshots/${id}/file?${location}`);
    assert.equal(response.status, 200);
    return response.text();
  };
  const baseline = await readSnapshot();
  const command = "echo partial > artifact.txt; while [ ! -e release ]; do sleep .05; done; echo complete > artifact.txt";
  assert.equal((await runner.submit("snapshot-writer", command, { workspaceRoot: undefined, runnerWorkspaceKey: workspace })).status, 202);
  runner.beforeStop.push(() => writeFile(resolve(root, "release"), "").catch(() => undefined));
  await observe(() => readFile(resolve(root, "artifact.txt"), "utf8"), text => text === "partial\n", "writer reaches its hold");

  const during = await readSnapshot();
  assert.deepEqual(during.files, baseline.files);
  assert.equal(await read(during.id), "baseline\n");
  await writeFile(resolve(root, "release"), "");
  assert.equal((await runner.terminal("snapshot-writer")).state, "completed");
  assert.equal(await read((await readSnapshot()).id), "complete\n");
  assert.equal(await read(during.id), "baseline\n");
});

test("managed HTTP executions enforce the stricter timeout from deployment and each request", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t, { execTimeoutMs: 3_000 });
  const commands = [{ id: "short-request", limit: 1000, applied: 1000 }, { id: "short-deployment", limit: 10_000, applied: 3000 }];
  await Promise.all(commands.map(async ({ id, limit, applied }) => {
    const workspaceRoot = resolve(runner.root, "projects", "timeout-cases", "sessions", id, "workspace");
    await mkdir(workspaceRoot, { recursive: true });
    const response = await runner.submit(id, "echo started > admitted; sleep 12; echo invalid > after-timeout", {
      workspaceRoot, executionTimeoutMs: limit,
    });
    assert.equal(response.status, 202, await response.text());
    const final = await runner.terminal(id);
    assert.equal(final.state, "failed", JSON.stringify(final));
    assert.match(final.error ?? "", new RegExp(`timed out after ${applied} ms`));
    assert.equal(await readFile(resolve(workspaceRoot, "admitted"), "utf8"), "started\n");
    await assert.rejects(stat(resolve(workspaceRoot, "after-timeout")), { code: "ENOENT" });
  }));
});

test("a managed task can wait longer than its own execution timeout before admission", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  assert.equal((await runner.submit("queue-holder", "echo ready > held; while [ ! -e release ]; do sleep .05; done")).status, 202);
  runner.beforeStop.push(() => writeFile(resolve(runner.workspace, "release"), "").catch(() => undefined));
  await observe(() => readFile(resolve(runner.workspace, "held"), "utf8").catch(() => ""), value => value === "ready\n", "holder starts");
  const executionTimeoutMs = 1_000;
  assert.equal((await runner.submit("short-admission", "echo ran > short-result", { executionTimeoutMs })).status, 202);
  const queued = await runner.get("short-admission");
  assert.equal(queued.state, "queued");
  await observe(async () => ({ elapsed: Date.now() - Date.parse(queued.queuedAt), state: (await runner.get(queued.id)).state }),
    value => value.elapsed > executionTimeoutMs && value.state === "queued", "queued timeout has not started");
  await writeFile(resolve(runner.workspace, "release"), "");
  assert.equal((await runner.terminal("queue-holder")).state, "completed");
  const result = await runner.terminal(queued.id);
  assert.equal(result.state, "completed", JSON.stringify(result));
  assert.ok(Date.parse(requireValue(result.startedAt, "result.startedAt")) - Date.parse(queued.queuedAt) > executionTimeoutMs);
  assert.equal(await readFile(resolve(runner.workspace, "short-result"), "utf8"), "ran\n");
});

test("other agents and sessions cannot read logs or cancel a running HTTP execution", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  const code = "echo owner-only; echo ready > owner-ready; while [ ! -e release ]; do sleep .05; done; echo completed";
  assert.equal((await runner.submit("owned-execution", code)).status, 202);
  runner.beforeStop.push(() => writeFile(resolve(runner.workspace, "release"), "").catch(() => undefined));
  await observe(() => readFile(resolve(runner.workspace, "owner-ready"), "utf8").catch(() => ""), value => value === "ready\n", "owner is running");
  for (const outsider of [{ ...executionOwner, agentId: "other-agent" }, { ...executionOwner, sessionId: "other-session" }]) {
    const query = new URLSearchParams(outsider);
    for (const [path, method] of [["", "GET"], ["/logs", "GET"], ["/cancel", "POST"]]) {
      const response = await runner.request(`/shell-executions/owned-execution${path}?${query}`, method);
      assert.equal(response.status, 404, await response.clone().text());
      const error = await response.json() as ApiError;
      assert.equal(error.code, "EXECUTION_NOT_FOUND");
    }
  }
  assert.equal((await runner.get("owned-execution")).state, "running");
  await writeFile(resolve(runner.workspace, "release"), "");
  const result = await runner.terminal("owned-execution");
  assert.equal(result.state, "completed");
  assert.equal(result.result?.stdout, "owner-only\ncompleted\n");
});

test("replay and cancellation of a completed execution after restart preserve its original receipt and side effects", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  const code = "echo only-once >> irreversible.txt; cat irreversible.txt";
  assert.equal((await runner.submit("done-before-restart", code)).status, 202);
  const original = await runner.terminal("done-before-restart");
  assert.equal(original.state, "completed");
  assert.ok(original.version?.digest);
  await runner.stop();

  const reopened = await runnerProcess(t, {}, runner.root);
  const replay = await reopened.submit("done-before-restart", code, { permissionEpoch: runner.permissionEpoch });
  assert.equal(replay.status, 200, await replay.clone().text());
  assert.deepEqual((await replay.json() as ManagedExecution).receipt, original.receipt);
  const cancelled = await reopened.request(`/shell-executions/done-before-restart/cancel?${new URLSearchParams(executionOwner)}`, "POST", {});
  assert.equal(cancelled.status, 202);
  assert.deepEqual(await cancelled.json(), original);
  assert.equal(await readFile(resolve(reopened.workspace, "irreversible.txt"), "utf8"), "only-once\n");
});

test("changing a verified upload's executable mode is reflected in both real sandbox behavior and subsequent snapshots", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  const workspace = "execute-bit/owned-workspace";
  const contents = "#!/bin/sh\necho executable-result\n";
  const location = new URLSearchParams({ workspace, path: "run.sh", conflict: "overwrite" });
  const publish = (mode: number) => fetch(`${runner.origin}/remote-workspace/transfer-file?${location}`, {
    method: "PUT", headers: {
      authorization: `Bearer ${runnerToken}`, "x-workspace-size": String(Buffer.byteLength(contents)),
      "x-workspace-sha256": createHash("sha256").update(contents).digest("hex"), "x-workspace-executable": String(mode),
    }, body: contents, signal: AbortSignal.timeout(15_000),
  });
  const exportFile = async () => {
    const response = await runner.request("/remote-workspace/snapshots", "POST", { workspace, paths: ["run.sh"] });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json() as RemoteWorkspaceSnapshot).files[0]!;
  };
  const run = async (id: string, command: string) => {
    const receipt = await runner.submit(id, command, { workspaceRoot: undefined, runnerWorkspaceKey: workspace });
    assert.equal(receipt.status, 202, await receipt.text());
    return await runner.terminal(id);
  };
  assert.equal((await publish(0o100)).status, 201);
  const executable = await exportFile();
  assert.equal(executable.executable, 0o100);
  const first = await run("run-executable-file", "./run.sh");
  assert.equal(first.state, "completed");
  assert.equal(first.result?.stdout, "executable-result\n");
  assert.equal((await publish(0)).status, 201);
  const plain = await exportFile();
  assert.deepEqual(plain, { ...executable, executable: 0 });
  const check = await run("mode-after-overwrite", "if test -x run.sh; then echo executable; else echo data-only; fi");
  assert.equal(check.state, "completed");
  assert.equal(check.result?.stdout, "data-only\n");
});

test("Runner pagination preserves multiple live stdout and stderr chunks across restart without replaying cursors", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  const markers = Array.from({ length: 8 }, (_, index) => ({
    text: `marker-${index}\n`, stream: index % 2 ? "stderr" : "stdout", ack: `ack-${index}`,
  }));
  const command = markers.map(({ text, stream, ack }) =>
    `echo ${text.trim()} ${stream === "stderr" ? ">&2" : ""}; while [ ! -e ${ack} ]; do sleep .05; done`).join("; ");
  const receipt = await runner.submit("bounded-cursor", command);
  assert.equal(receipt.status, 202, await receipt.text());
  runner.beforeStop.push(async () => {
    await Promise.all(markers.map(({ ack }) => writeFile(resolve(runner.workspace, ack), "").catch(() => undefined)));
  });
  const read = async (current: typeof runner, cursor: number) => {
    const query = new URLSearchParams({ ...executionOwner, cursor: String(cursor) });
    const page = await current.request(`/shell-executions/bounded-cursor/logs?${query}`);
    assert.equal(page.status, 200);
    return await page.json() as ExecutionLogPage;
  };
  let cursor = 0;
  for (const marker of markers) {
    const page = await observe(() => read(runner, cursor), value => value.chunks.some(chunk => chunk.text === marker.text), "live unique log chunk arrives");
    assert.deepEqual(page.chunks.map(({ stream, text }) => ({ stream, text })), [{ stream: marker.stream, text: marker.text }]);
    assert.ok(page.nextCursor > cursor);
    cursor = page.nextCursor;
    await writeFile(resolve(runner.workspace, marker.ack), "");
  }
  assert.equal((await runner.terminal("bounded-cursor")).state, "completed");
  const first = await read(runner, 0);
  assert.equal(first.truncated, true);
  assert.equal(first.chunks.length, 4);
  await runner.stop();
  const reopened = await runnerProcess(t, {}, runner.root);
  assert.deepEqual(await read(reopened, 0), first);
  const second = await read(reopened, first.nextCursor);
  assert.equal(second.truncated, false);
  assert.deepEqual([...first.chunks, ...second.chunks].map(({ stream, text }) => ({ stream, text })), markers.map(({ stream, text }) => ({ stream, text })));
  assert.deepEqual(await read(reopened, second.nextCursor), { chunks: [], nextCursor: second.nextCursor, retentionTruncated: false, truncated: false });
});

test("R2C-RUN-001 identical concurrent HTTP submissions execute one process and one workspace commit", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  const code = "printf 'one\\n' >> exactly-once.txt; sleep .2; cat exactly-once.txt";
  const responses = await Promise.all(Array.from({ length: 6 }, () => runner.submit("identical", code)));
  assert.equal(responses.filter(response => response.status === 202).length, 1);
  for (const response of responses) assert.ok([200, 202].includes(response.status), await response.text());
  const final = await runner.terminal("identical");
  assert.equal(final.state, "completed", JSON.stringify(final));
  assert.equal(final.result?.exitCode, 0);
  assert.equal(final.result?.stdout, "one\n");
  assert.ok(final.version?.digest);
  assert.equal(await readFile(resolve(runner.workspace, "exactly-once.txt"), "utf8"), "one\n");
  const replay = await runner.submit("identical", code);
  assert.equal(replay.status, 200);
  assert.deepEqual((await replay.json() as ManagedExecution).version, final.version);
  assert.equal(await readFile(resolve(runner.workspace, "exactly-once.txt"), "utf8"), "one\n");
});

test("R2C-RUN-002 queued HTTP cancellation never starts the command and releases the later writer", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  assert.equal((await runner.submit("owner", "echo started > ready; while [ ! -e release ]; do sleep .05; done")).status, 202);
  await observe(() => runner.get("owner"), value => value.state === "running", "first writer running");
  assert.equal((await runner.submit("never", "echo wrong > forbidden.txt")).status, 202);
  assert.equal((await runner.get("never")).state, "queued");
  const owner = new URLSearchParams(executionOwner);
  assert.equal((await runner.request(`/shell-executions/never/cancel?${owner}`, "POST", {})).status, 202);
  const cancelled = await runner.terminal("never");
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.startedAt, undefined);
  assert.equal(cancelled.evidence?.terminationReason, "not_started");
  assert.equal((await runner.submit("after", "echo allowed > after.txt")).status, 202);
  await writeFile(resolve(runner.workspace, "release"), "");
  assert.equal((await runner.terminal("owner")).state, "completed");
  assert.equal((await runner.terminal("after")).state, "completed");
  await assert.rejects(stat(resolve(runner.workspace, "forbidden.txt")), { code: "ENOENT" });
  assert.equal(await readFile(resolve(runner.workspace, "after.txt"), "utf8"), "allowed\n");
});

test("R2C-RUN-004 SIGKILL of a real sandbox writer restores unknown and fences its workspace without replay", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  assert.equal((await runner.submit("crashed-writer", "echo entered >> history; sleep 60; echo late >> history")).status, 202);
  await observe(async () => readFile(resolve(runner.workspace, "history"), "utf8").catch(() => ""), value => value === "entered\n", "actual sandbox writer entered");
  await runner.stop("SIGKILL");
  const restarted = await runnerProcess(t, {}, runner.root);
  const unknown = await restarted.get("crashed-writer");
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.finishedAt, undefined);
  assert.equal(unknown.version, undefined);
  const replay = await restarted.submit("crashed-writer", "echo entered >> history; sleep 60; echo late >> history", { permissionEpoch: runner.permissionEpoch });
  assert.ok([200, 202].includes(replay.status));
  const denied = await restarted.submit("new-writer", "echo forbidden > forbidden");
  assert.equal(denied.status, 409, await denied.text());
  const other = resolve(runner.root, "projects", "other", "sessions", "safe", "workspace");
  await mkdir(other, { recursive: true });
  assert.equal((await restarted.submit("safe-writer", "echo safe > result", { workspaceRoot: other })).status, 202);
  assert.equal((await restarted.terminal("safe-writer")).state, "completed");
  assert.equal(await readFile(resolve(runner.workspace, "history"), "utf8"), "entered\n");
  await assert.rejects(stat(resolve(runner.workspace, "forbidden")), { code: "ENOENT" });
});

test("R2C-RUN-006 noisy Unicode child completes while retained HTTP logs remain bounded and survive restart", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  const code = "python3 -c \"import sys; print('训练🙂'*10000); print('错误🙂'*10000,file=sys.stderr)\"; echo finished > finished";
  assert.equal((await runner.submit("unicode", code, { maxOutputBytes: 8193 })).status, 202);
  const final = await runner.terminal("unicode");
  assert.equal(final.state, "completed", JSON.stringify(final));
  assert.equal(final.logTruncated, true);
  assert.equal(await readFile(resolve(runner.workspace, "finished"), "utf8"), "finished\n");
  const owner = new URLSearchParams(executionOwner);
  const page = await (await runner.request(`/shell-executions/unicode/logs?${owner}&after=0&limit=1`)).json() as ExecutionLogPage;
  assert.ok(page.chunks.length > 0);
  const logs = await (await runner.request(`/shell-executions/unicode/logs?${owner}`)).json() as ExecutionLogPage;
  const text = logs.chunks.map(chunk => chunk.text).join("");
  assert.ok(Buffer.byteLength(text) <= 8193);
  assert.ok(!text.includes("\uFFFD"));
  await runner.stop();
  const restarted = await runnerProcess(t, {}, runner.root);
  const retained = await (await restarted.request(`/shell-executions/unicode/logs?${owner}`)).json() as ExecutionLogPage;
  assert.deepEqual(retained.chunks, logs.chunks);
  assert.equal((await restarted.get("unicode")).state, "completed");
});

test("R2C-RUN-005 actual CAS filesystem commit failure records failed and poisons only its affected workspace", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  assert.equal((await runner.submit("storage-failure", "echo started > entered; while [ ! -e release ]; do sleep .05; done; echo changed > artifact")).status, 202);
  await observe(() => readFile(resolve(runner.workspace, "entered"), "utf8").catch(() => ""), value => value === "started\n", "sandbox writer reached hold");
  const blobs = resolve(runner.root, "versioning", "data", "blobs", "sha256"), saved = `${blobs}.owned-backup`;
  await rename(blobs, saved);
  try {
    // A real invalid filesystem component, after command admission and before CAS publication.
    await writeFile(blobs, "owned CAS storage fault");
    await writeFile(resolve(runner.workspace, "release"), "");
    const final = await runner.terminal("storage-failure");
    assert.equal(final.result?.exitCode, 0, JSON.stringify(final));
    assert.equal(final.state, "failed");
    assert.match(final.error ?? "", /workspace version commit failed/iu);
    assert.equal(final.version, undefined);
    assert.equal(final.evidence?.workspaceVersionDigest, undefined);
    assert.equal(await readFile(resolve(runner.workspace, "artifact"), "utf8"), "changed\n");
  } finally { await rm(blobs, { force: true }); await rename(saved, blobs); }
  const refused = await runner.submit("poisoned-next", "echo forbidden > forbidden");
  assert.equal(refused.status, 409, await refused.text());
  await assert.rejects(stat(resolve(runner.workspace, "forbidden")), { code: "ENOENT" });
  const other = resolve(runner.root, "projects", "other-storage", "sessions", "safe", "workspace");
  await mkdir(other, { recursive: true });
  assert.equal((await runner.submit("storage-safe", "echo safe > result", { workspaceRoot: other })).status, 202);
  assert.equal((await runner.terminal("storage-safe")).state, "completed");
});

test("R2C-RUN-007 repaired real bwrap path refreshes readiness and executes in the same Runner instance", { timeout: 90_000 }, async t => {
  const temporary = await runnerProcess(t);
  await temporary.stop();
  const binary = resolve(temporary.root, "repaired-bwrap");
  const runner = await runnerProcess(t, { bwrapPath: binary }, temporary.root);
  const before = await (await runner.request("/health")).json() as RunnerHealth;
  assert.ok(before.execution);
  assert.equal(before.execution.ready, false);
  assert.equal(before.execution.reason, "dependency-unavailable");
  const rejected = await runner.request("/execute-shell", "POST", { ...executionOwner, executionId: "before-repair", code: "echo bad > forbidden", workspaceRoot: runner.workspace, permissionEpoch: systemEpoch() });
  assert.equal(rejected.status, 503);
  // Repair the configured path while retaining the installed binary's security profile.
  await symlink("/usr/bin/bwrap", binary);
  const refreshed = await (await runner.request("/execution-capability", "POST", {})).json() as RunnerExecutionCapability;
  assert.equal(refreshed.ready, true, JSON.stringify(refreshed));
  assert.equal(refreshed.instanceId, before.execution.instanceId);
  assert.equal((await runner.submit("repaired", "echo isolated > repaired")).status, 202);
  assert.equal((await runner.terminal("repaired")).state, "completed");
  assert.equal(await readFile(resolve(runner.workspace, "repaired"), "utf8"), "isolated\n");
  await assert.rejects(stat(resolve(runner.workspace, "forbidden")), { code: "ENOENT" });
});

test("R2C-RUN-008 inconsistent epoch snapshot degrades actual execution to no network with zero target connections", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  let targetConnections = 0;
  const target = createServer((_request, response) => { targetConnections++; response.end("must not be reachable"); });
  await new Promise<void>(done => target.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => target.close(() => done())));
  const port = boundPort(target);
  const response = await runner.request("/execute-shell", "POST", { ...executionOwner, executionId: "mismatch", workspaceRoot: runner.workspace,
    code: `echo attempted > attempted; curl --max-time 1 http://127.0.0.1:${port}/`, permissionEpoch: systemEpoch({ networkPolicy: "none", networkAccess: { mode: "open", allowPrivateNetwork: true, allowedDomains: [], egressProxyPolicy: "none", revision: "inconsistent-open" } }) });
  assert.equal(response.status, 200);
  const result = await response.json() as ShellExecutionResult;
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.sandbox, "bubblewrap");
  assert.equal(result.networkPolicy, "none");
  assert.equal(result.networkAccessRevision, "none");
  assert.equal(await readFile(resolve(runner.workspace, "attempted"), "utf8"), "attempted\n");
  assert.equal(targetConnections, 0);
});
