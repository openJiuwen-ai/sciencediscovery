// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { observe, runnerProcess } from "../../../test/helpers/runner-process.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });

test("R2C-RUN-012 real checkpoint changed after continuation queues is rejected on dequeue before sandbox launch", { timeout: 90_000 }, async t => {
  const runner = await runnerProcess(t);
  await copyFile(new URL("../workloads/recovery-fixture.py", import.meta.url), resolve(runner.workspace, "recovery-fixture.py"));
  await writeFile(resolve(runner.workspace, "input.json"), "[3,5,7,11]\n");
  await writeFile(resolve(runner.workspace, "config.json"), '{"multiplier":2}\n');
  assert.equal((await runner.submit("failed-parent", "python3 recovery-fixture.py initial", { recoveryMetadataPath: "recovery.json" })).status, 202);
  const parent = await runner.terminal("failed-parent");
  assert.equal(parent.state, "completed", JSON.stringify(parent)); assert.equal(parent.outcome, "command-failed"); assert.equal(parent.result?.exitCode, 7);
  assert.equal(parent.recovery?.capability, "supported"); assert.ok(parent.recovery.manifestRef);
  const parentEvidence = JSON.stringify(parent), before = await readFile(resolve(runner.workspace, "executed-units.jsonl"), "utf8");
  assert.equal((await runner.submit("queue-owner", "echo entered > hold-entered; while [ ! -e release ]; do sleep .05; done")).status, 202);
  await observe(() => readFile(resolve(runner.workspace, "hold-entered"), "utf8").catch(() => ""), text => text === "entered\n", "actual sandbox owner holds queue");
  const continuation = { recoveryMetadataPath: "recovery.json", recoveryContext: { parentExecutionId: parent.id,
    recoveryPointId: "continue-units", manifestDigest: parent.recovery.manifestRef.objectId, attemptToken: "queued-continuation" } };
  assert.equal((await runner.submit("queued-continuation", "python3 recovery-fixture.py resume", continuation)).status, 202);
  assert.equal((await runner.get("queued-continuation")).state, "queued");
  await writeFile(resolve(runner.workspace, "checkpoint.json"), '{"tamperedAfterQueue":true}\n');
  await writeFile(resolve(runner.workspace, "release"), "");
  assert.equal((await runner.terminal("queue-owner")).state, "completed");
  const rejected = await runner.terminal("queued-continuation");
  assert.equal(rejected.state, "failed"); assert.equal(rejected.startedAt, undefined);
  assert.match(rejected.error ?? "", /RECOVERY_.*(?:CHANGED|CHECKPOINT)/u);
  assert.equal(rejected.result, undefined);
  assert.equal(await readFile(resolve(runner.workspace, "executed-units.jsonl"), "utf8"), before);
  assert.equal(JSON.stringify(await runner.get("failed-parent")), parentEvidence);
});
