// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { runnerProcess } from "../../../test/helpers/runner-process.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

const fixtureEnv = {
  SCIENCE_AGENT_LOG_LEVEL: "info", SCIENCE_AGENT_LOG_DIR: "", SCIENCE_AGENT_LOG_MAX_BYTES: "1048576",
  SCIENCE_AGENT_LOG_BACKUP_COUNT: "2",
};

type Runner = Awaited<ReturnType<typeof runnerProcess>>;

function launch(t: TestContext, env: NodeJS.ProcessEnv = {}, root?: string,
  prepare?: Parameters<typeof runnerProcess>[3]) {
  return runnerProcess(t, { sandboxProvider: "none" }, root, prepare, { ...fixtureEnv, ...env });
}

const logs = (runner: Runner) => join(runner.root, "logs", "runner.log");
const readLog = (path: string) => readFile(path, "utf8");

async function absentWorkspaceFile(runner: Runner, name: string, query: Record<string, string> = {}) {
  const params = new URLSearchParams({ workspace: "owned-calibration/run", path: name, ...query });
  const result = await runner.request(`/remote-workspace/file?${params}`);
  assert.equal(result.status, 400);
  const body = await result.json() as { error: string };
  assert.ok(body.error.includes(name), body.error);
}

test("the Runner startup and HTTP handler write to the selected log directory instead of the data directory", async t => {
  const directory = await mkdtemp(join(tmpdir(), "owned-runner-logs-"));
  t.after(async () => {
    for (const name of await readdir(directory)) await unlink(join(directory, name));
    await rmdir(directory);
  });
  const runner = await launch(t, { SCIENCE_AGENT_LOG_DIR: ` ${directory} ` });
  await absentWorkspaceFile(runner, "custom-location.txt");
  const log = await readLog(join(directory, "runner.log"));
  assert.match(log, /INFO \[runner\] event=service_started host=127\.0\.0\.1 port=\d+/);
  assert.match(log, /ERROR \[runner\] event=request_failed .*custom-location\.txt/);
  await assert.rejects(stat(logs(runner)), { code: "ENOENT" });
});

test("the normalized warning log threshold hides the actual Runner boot INFO while keeping request errors", async t => {
  const runner = await launch(t, { SCIENCE_AGENT_LOG_LEVEL: " WaRNing " });
  await absentWorkspaceFile(runner, "warning-threshold.txt");
  const log = await readLog(logs(runner));
  assert.match(log, /ERROR \[runner\] event=request_failed .*warning-threshold\.txt/);
  assert.doesNotMatch(log, /event=service_started| INFO \[runner\]/);
  assert.equal((await runner.request("/health")).status, 200);
});

test("invalid logging environment values fall back to a working Runner log without premature rotation", async t => {
  const runner = await launch(t, {
    SCIENCE_AGENT_LOG_LEVEL: "unsupported-level", SCIENCE_AGENT_LOG_MAX_BYTES: "-1", SCIENCE_AGENT_LOG_BACKUP_COUNT: "NaN",
  });
  await absentWorkspaceFile(runner, "fallback-a.txt");
  await absentWorkspaceFile(runner, "fallback-b.txt");
  const contents = await readLog(logs(runner));
  assert.match(contents, /INFO \[runner\] event=service_started/);
  assert.match(contents, /fallback-a\.txt/);
  assert.match(contents, /fallback-b\.txt/);
  assert.deepEqual(await readdir(join(runner.root, "logs")), ["runner.log"]);
});

test("a request error records a stable HTTP method and route while keeping unrelated query parameters out of the operations log", async t => {
  const runner = await launch(t);
  const sentinel = "owned-query-correlation-must-stay-local";
  await absentWorkspaceFile(runner, "failed-measurement.txt", { callerNote: sentinel });
  const records = (await readLog(logs(runner))).split("\n").filter(line => line.includes("event=request_failed"));
  assert.equal(records.length, 1);
  assert.match(records[0]!, /failed-measurement\.txt.* method=GET path=\/remote-workspace\/file$/);
  assert.doesNotMatch(records[0]!, /owned-query-correlation|callerNote/);
});

test("Runner log rotation keeps the newest two backups in order while ordinary HTTP requests keep working", async t => {
  const runner = await launch(t, { SCIENCE_AGENT_LOG_MAX_BYTES: "1" });
  for (const label of ["oldest", "third", "second", "newest"]) await absentWorkspaceFile(runner, `${label}-rotation.txt`);
  const path = logs(runner);
  assert.match(await readLog(path), /newest-rotation\.txt/);
  assert.match(await readLog(`${path}.1`), /second-rotation\.txt/);
  assert.match(await readLog(`${path}.2`), /third-rotation\.txt/);
  assert.deepEqual((await readdir(join(runner.root, "logs"))).sort(), ["runner.log", "runner.log.1", "runner.log.2"]);
  assert.equal((await runner.request("/health")).status, 200);
});

test("a file blocking the default Runner log directory allows service startup and logging resumes after it is removed", async t => {
  const runner = await launch(t, {}, undefined, async root => {
    await writeFile(join(root, "logs"), "owned blocking file");
    return {};
  });
  const blocked = join(runner.root, "logs");
  await absentWorkspaceFile(runner, "while-blocked.txt");
  assert.equal(await readLog(blocked), "owned blocking file");
  await unlink(blocked);
  await absentWorkspaceFile(runner, "after-unblocking.txt");
  const recovered = await readLog(logs(runner));
  assert.match(recovered, /after-unblocking\.txt/);
  assert.doesNotMatch(recovered, /while-blocked/);
});

test("a blocked rotation destination leaves HTTP responses intact and repair restores later log writes", async t => {
  const runner = await launch(t, { SCIENCE_AGENT_LOG_MAX_BYTES: "1", SCIENCE_AGENT_LOG_BACKUP_COUNT: "1" });
  const path = logs(runner);
  const backup = `${path}.1`;
  await unlink(backup);
  await mkdir(backup);
  await absentWorkspaceFile(runner, "rotation-blocked.txt");
  assert.ok((await stat(backup)).isDirectory());
  assert.doesNotMatch(await readLog(path), /rotation-blocked\.txt/);
  await rmdir(backup);
  await absentWorkspaceFile(runner, "rotation-recovered.txt");
  assert.match(await readLog(path), /rotation-recovered\.txt/);
  assert.ok((await stat(backup)).isFile());
});

test("a new Runner process appends startup and request records beside the prior process records", async t => {
  const first = await launch(t);
  await absentWorkspaceFile(first, "before-restart.txt");
  const initial = await readLog(logs(first));
  await first.stop();
  const second = await launch(t, {}, first.root);
  try {
    await absentWorkspaceFile(second, "after-restart.txt");
    const contents = await readLog(logs(second));
    assert.notEqual(first.child.pid, second.child.pid);
    assert.ok(contents.startsWith(initial));
    assert.match(contents, /after-restart\.txt/);
    assert.equal(contents.match(/event=service_started/g)?.length, 2);
  } finally {
    await second.stop();
  }
});
