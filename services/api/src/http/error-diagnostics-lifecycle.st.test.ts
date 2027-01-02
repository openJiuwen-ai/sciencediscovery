// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { responseJson } from "../../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { appendFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createOperationalLogger } from "@sciencediscovery/operational-logging";
import type { DiagnosticSnapshot } from "@sciencediscovery/operational-logging/diagnostics";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { apiFixture } from "../http.fixture.js";
import { waitFor } from "../native-artifact.fixture.js";
import { agentArtifactFixture } from "../../../../test/helpers/agent-artifact-fixture.js";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;

async function snapshot(api: Api, query: Record<string, string>) {
  const response = await api.request("/api/error-diagnostics?" + new URLSearchParams(query));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  return await responseJson<DiagnosticSnapshot>(response);
}

async function runSnapshot(api: Api, runId: string, terminal: string) {
  return waitFor(() => snapshot(api, { runId }), value => value.logs.some(line => line.includes(`event=${terminal} `)));
}

async function runnerFixture(t: TestContext) {
  const api = await apiFixture(t);
  const directory = join(api.root, "logs");
  await mkdir(directory, { recursive: true });
  const runner = createOperationalLogger({ service: "runner", category: "runner", dataDir: api.root, env: {} });
  return { api, directory, runner };
}

test("two completed Native Agent runs in one session produce separate run diagnostics and shared session diagnostics", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  const first = await f.start("First independent observation.");
  assert.equal((await f.settle(first)).status, "completed");
  const second = await f.start("Second independent observation.");
  assert.equal((await f.settle(second)).status, "completed");
  const firstLogs = await runSnapshot(f.api, first.id, "run_completed");
  const secondLogs = await runSnapshot(f.api, second.id, "run_completed");
  assert.ok(firstLogs.logs.every(line => line.includes(`runId=${first.id}`) && !line.includes(second.id)));
  assert.ok(secondLogs.logs.every(line => line.includes(`runId=${second.id}`) && !line.includes(first.id)));
  const session = await snapshot(f.api, { sessionId: f.sessionId });
  assert.ok(session.logs.some(line => line.includes(first.id) && line.includes("event=run_completed")));
  assert.ok(session.logs.some(line => line.includes(second.id) && line.includes("event=run_completed")));
});

test("a model provider failure yields a correlated failed run record without the provider error body or prompt", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  f.control.fail = true;
  const prompt = "Owned unpublished model input.";
  const run = await f.start(prompt);
  assert.equal((await f.settle(run)).status, "failed");
  const diagnostic = await runSnapshot(f.api, run.id, "run_failed");
  const failure = diagnostic.logs.find(line => line.includes("event=run_failed"));
  assert.ok(failure);
  assert.ok(failure.includes(`sessionId=${f.sessionId}`));
  assert.match(failure, /durationMs=\d+/);
  assert.doesNotMatch(diagnostic.logs.join("\n"), /owned credential refusal|owned-native-token|Owned unpublished model input|errorMessage=/);
});

test("run diagnostics remain readable through the same HTTP entry after a clean Control API restart", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  const run = await f.start("Observation retained through restart.");
  assert.equal((await f.settle(run)).status, "completed");
  const before = await runSnapshot(f.api, run.id, "run_completed");
  await f.api.stop();
  await f.api.start();
  const after = await snapshot(f.api, { runId: run.id });
  assert.equal(after.logStatus, "available");
  assert.ok(before.logs.length >= 2);
  assert.deepEqual(after, before);
});

test("a rotated Runner log leaves the active lookup empty until the original correlation is observed again", async t => {
  const { api, runner } = await runnerFixture(t);
  const sessionId = "owned-rotation-session";
  runner.warn("before_rotation", { sessionId });
  assert.match((await snapshot(api, { sessionId })).logs[0] ?? "", /before_rotation/);
  await rename(runner.path, runner.path + ".1");
  assert.deepEqual(await snapshot(api, { sessionId }), { logs: [], logStatus: "unavailable" });
  runner.info("after_rotation", { sessionId });
  const current = await snapshot(api, { sessionId });
  assert.equal(current.logs.length, 1);
  assert.match(current.logs[0]!, /after_rotation/);
});

test("the newest five records are ordered across API, run, and Runner log files regardless of append order", async t => {
  const { api, directory } = await runnerFixture(t);
  const sessionId = "owned-multi-log-session";
  const lines = [1, 2, 3, 4, 5, 6].map(index =>
    `2026-01-02T00:00:0${index}.000Z INFO [api] event=observation_${index} sessionId=${sessionId}\n`);
  await appendFile(join(directory, "api.log"), lines[3]! + lines[0]!);
  await appendFile(join(directory, "run.log"), lines[5]! + lines[1]!);
  await appendFile(join(directory, "runner.log"), lines[4]! + lines[2]!);
  const diagnostic = await snapshot(api, { sessionId });
  assert.equal(diagnostic.logStatus, "available");
  assert.deepEqual(diagnostic.logs.map(line => /event=observation_(\d)/.exec(line)?.[1]), ["2", "3", "4", "5", "6"]);
});

test("an unrelated request ID does not borrow another run or session's records when combined in a diagnostic request", async t => {
  const { api, runner } = await runnerFixture(t);
  const fields = { requestId: "owned-request", runId: "owned-run", sessionId: "owned-session" };
  runner.warn("scoped_entry", fields);
  const available = await snapshot(api, fields);
  const unavailable = await snapshot(api, { ...fields, requestId: "another-owned-request" });
  assert.equal(available.logStatus, "available");
  assert.match(available.logs[0] ?? "", /event=scoped_entry/);
  assert.deepEqual(unavailable, { logs: [], logStatus: "unavailable" });
});

test("missing correlation does not export active logs and a known run correlation remains independently available", async t => {
  const { api, runner } = await runnerFixture(t);
  const runId = "owned-present-run";
  runner.info("observed_local_work", { runId });
  assert.deepEqual(await snapshot(api, {}), { logs: [], logStatus: "unavailable" });
  assert.deepEqual(await snapshot(api, { runId: "owned-missing-run" }), { logs: [], logStatus: "unavailable" });
  assert.match((await snapshot(api, { runId })).logs[0] ?? "", /observed_local_work/);
});

test("a malformed correlation in one field is rejected even when another provided ID has matching log data", async t => {
  const { api, runner } = await runnerFixture(t);
  const fields = { runId: "owned-correlated-run", sessionId: "owned-correlated-session" };
  runner.info("owned_entry", fields);
  const overlong = "a".repeat(97);
  const rejected = await api.request("/api/error-diagnostics?" + new URLSearchParams({ ...fields, requestId: overlong }));
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /Invalid diagnostic correlation id/);
  const current = await snapshot(api, fields);
  assert.equal(current.logs.length, 1);
  assert.match(current.logs[0]!, /owned_entry/);
});
