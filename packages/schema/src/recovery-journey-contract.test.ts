// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { executionOutcome, type ExecutionOutcome, type ManagedExecution } from "./execution.js";

interface RecoveryJourneyContract {
  originalWorkload: { state: ManagedExecution["state"]; outcome: ExecutionOutcome; exitCode: number };
  rejectedBeforeLaunch: { state: ManagedExecution["state"] };
}

const contract = JSON.parse(readFileSync(
  new URL("../../../test/fixtures/recovery-runner-contract.json", import.meta.url), "utf8",
)) as RecoveryJourneyContract;

/*
 * `test/recovery-runner-journey.mjs` only runs in the daily nightly, so a stale
 * expectation there surfaces a day after a contract change. This guard runs in
 * the UT layer on every pull request: it pins the values the driver expects and
 * checks them against the product's own `executionOutcome()` rule (#2058).
 */
test("the recovery Runner journey pins the #2058 lifecycle and outcome contract", () => {
  assert.deepEqual(contract.originalWorkload, { state: "completed", outcome: "command-failed", exitCode: 7 });
  assert.equal(
    executionOutcome(contract.originalWorkload.state, { exitCode: contract.originalWorkload.exitCode }),
    contract.originalWorkload.outcome,
    "a command that ran and exited 7 must derive the command-failed outcome",
  );
  assert.deepEqual(contract.rejectedBeforeLaunch, { state: "failed" });
  assert.equal(
    executionOutcome(contract.rejectedBeforeLaunch.state, undefined),
    "infrastructure-failed",
    "a record that never launched a process and has no result is the execution failure",
  );
});

test("the daily recovery Runner driver reads its expectations from the shared fixture", () => {
  const driver = readFileSync(new URL("../../../test/recovery-runner-journey.mjs", import.meta.url), "utf8");
  assert.match(driver, /fixtures\/recovery-runner-contract\.json/u);
  assert.match(driver, /contract\.originalWorkload\.outcome/u);
  assert.match(driver, /contract\.rejectedBeforeLaunch\.state/u);
});
