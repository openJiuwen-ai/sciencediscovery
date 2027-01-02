// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { responseJson } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExecutionLogPage, ManagedExecution } from "@sciencediscovery/schema";
import type { TestContext } from "node:test";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { executionOwner, observe, runnerProcess } from "../../../test/helpers/runner-process.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:none", "sandbox:bubblewrap"],
});

type Runner = Awaited<ReturnType<typeof runnerProcess>>;
const owner = new URLSearchParams(executionOwner);

async function launch(t: TestContext, root?: string) {
  return runnerProcess(t, {}, root);
}

async function start(runner: Runner, id: string, command: string) {
  const response = await runner.submit(id, command);
  assert.equal(response.status, 202, await response.clone().text());
  return await responseJson<ManagedExecution>(response);
}

async function waitForMarker(runner: Runner, path: string, line: string) {
  return observe(
    () => readFile(resolve(runner.workspace, path), "utf8").catch(() => ""),
    value => value === line,
    `Runner writes the owned ${path} marker`,
  );
}

async function readLogs(runner: Runner, id: string, cursor = 0) {
  const query = new URLSearchParams({ ...executionOwner, cursor: String(cursor) });
  const response = await runner.request(`/shell-executions/${id}/logs?${query}`);
  assert.equal(response.status, 200, await response.clone().text());
  return await responseJson<ExecutionLogPage>(response);
}

test("a nonzero exit commits its output and version while a later recovery command has its own receipt", { timeout: 90_000 }, async t => {
  const runner = await launch(t);
  const accepted = await start(
    runner, "partial-result", "echo retained > partial.txt; echo 'owned error' >&2; exit 17",
  );
  const failed = await runner.terminal(accepted.id);
  assert.equal(failed.state, "completed");
  assert.equal(failed.outcome, "command-failed");
  assert.equal(failed.result?.exitCode, 17);
  assert.equal(failed.evidence?.terminationReason, "exited");
  assert.ok(failed.evidence?.workspaceVersionDigest);
  assert.ok(failed.evidence?.resultDigest);
  await runner.stop();
  const reopened = await launch(t, runner.root);
  assert.deepEqual(await reopened.get(accepted.id), failed);
  const logs = await readLogs(reopened, accepted.id);
  assert.equal(logs.chunks.filter(chunk => chunk.stream === "stderr").map(chunk => chunk.text).join(""), "owned error\n");
  const retry = await start(reopened, "retry-partial-result", "cat partial.txt");
  const completed = await reopened.terminal(retry.id);
  assert.equal(completed.state, "completed");
  assert.equal(completed.result?.stdout, "retained\n");
  assert.notEqual(completed.version?.digest, failed.version?.digest);
  assert.equal(completed.receipt?.runnerInstanceId, failed.receipt?.runnerInstanceId);
  assert.notEqual(completed.receipt?.runnerBootId, failed.receipt?.runnerBootId);
});

test("a conflicting command with the same live execution ID cannot mutate the accepted operation", { timeout: 90_000 }, async t => {
  const runner = await launch(t);
  const release = resolve(runner.workspace, "release");
  runner.beforeStop.push(() => writeFile(release, ""));
  const id = "owned-live-id";
  const command = "echo admitted > ready; while [ ! -e release ]; do sleep .05; done; echo original > result";
  const accepted = await start(runner, id, command);
  await waitForMarker(runner, "ready", "admitted\n");
  const refused = await runner.submit(id, "echo replacement > result");
  assert.equal(refused.status, 409, await refused.clone().text());
  const running = await runner.get(id);
  assert.equal(running.state, "running");
  assert.equal(running.receipt?.requestDigest, accepted.receipt?.requestDigest);
  await writeFile(release, "");
  const settled = await runner.terminal(id);
  assert.equal(settled.state, "completed");
  assert.equal(await readFile(resolve(runner.workspace, "result"), "utf8"), "original\n");
});

test("a second Runner process cannot acquire the active journal and can reopen it after clean shutdown", { timeout: 90_000 }, async t => {
  const active = await launch(t);
  const initial = await start(active, "original-owner", "echo original");
  const completed = await active.terminal(initial.id);
  assert.equal(completed.state, "completed");
  await assert.rejects(launch(t, active.root), /Another Runner already owns this execution ledger/);
  assert.deepEqual(await active.get(initial.id), completed);
  await active.stop();
  const successor = await launch(t, active.root);
  assert.deepEqual(await successor.get(initial.id), completed);
  const accepted = await start(successor, "successor-owner", "echo successor");
  const result = await successor.terminal(accepted.id);
  assert.equal(result.state, "completed");
  assert.equal(result.result?.stdout, "successor\n");
  assert.equal(result.receipt?.runnerInstanceId, completed.receipt?.runnerInstanceId);
  assert.notEqual(result.receipt?.runnerBootId, completed.receipt?.runnerBootId);
});

test("cancelling a running writer settles after termination and allows its queued workspace successor", { timeout: 90_000 }, async t => {
  const runner = await launch(t);
  const release = resolve(runner.workspace, "optional-release");
  runner.beforeStop.push(() => writeFile(release, ""));
  const first = await start(runner, "cancel-live", "echo initialized > partial; while [ ! -e optional-release ]; do sleep .05; done; echo invalid > ran-to-end");
  await waitForMarker(runner, "partial", "initialized\n");
  const later = await start(runner, "cancel-successor", "cat partial; test ! -e ran-to-end");
  assert.equal((await runner.get(later.id)).state, "queued");
  const cancel = await runner.request(`/shell-executions/${first.id}/cancel?${owner}`, "POST");
  assert.equal(cancel.status, 202, await cancel.clone().text());
  const interrupted = await runner.terminal(first.id);
  assert.equal(interrupted.state, "cancelled");
  assert.equal(interrupted.evidence?.processTerminated, true);
  assert.equal(interrupted.evidence?.terminationReason, "cancelled");
  assert.ok(interrupted.version?.digest);
  const successor = await runner.terminal(later.id);
  assert.equal(successor.state, "completed");
  assert.equal(successor.result?.stdout, "initialized\n");
});

test("two log readers keep independent cursors for the same live execution and see identical committed bytes", { timeout: 90_000 }, async t => {
  const runner = await launch(t);
  const id = "two-log-watchers";
  const release = resolve(runner.workspace, "release-logs");
  runner.beforeStop.push(() => writeFile(release, ""));
  await start(runner, id, "echo before; while [ ! -e release-logs ]; do sleep .05; done; echo after >&2");
  const first = await observe(() => readLogs(runner, id), page => page.chunks.length > 0, "first reader observes live output");
  assert.deepEqual(first.chunks.map(chunk => [chunk.stream, chunk.text]), [["stdout", "before\n"]]);
  assert.deepEqual((await readLogs(runner, id, first.nextCursor)).chunks, []);
  await writeFile(release, "");
  assert.equal((await runner.terminal(id)).state, "completed");
  const tail = await readLogs(runner, id, first.nextCursor);
  assert.deepEqual(tail.chunks.map(chunk => [chunk.stream, chunk.text]), [["stderr", "after\n"]]);
  const newReader = await readLogs(runner, id);
  assert.deepEqual(newReader.chunks, [...first.chunks, ...tail.chunks]);
  assert.equal(newReader.nextCursor, tail.nextCursor);
});
