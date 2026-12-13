// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { ValidationConvergenceGuard, validationFailure } from "./loop-guard.js";

const invalid = (field: string, constraint: string, received: unknown = 90_000) => ({
  ok: false,
  error: { attempts: 1, code: "INVALID_TOOL_ARGUMENTS", constraint, dispatched: false,
    field, message: `${field}=${String(received)} is outside ${constraint}`, phase: "validation", received, retryable: true },
});

test("the same violated contract is one failure even when the command text changes (#2468 A9-01)", () => {
  const first = validationFailure("run_shell", invalid("wait_ms", "0..30000"));
  const second = validationFailure("run_shell", { ...invalid("wait_ms", "0..30000"),
    error: { ...invalid("wait_ms", "0..30000").error, received: 60_000, message: "wait_ms=60000 is outside 0..30000" } });
  assert.ok(first);
  assert.equal(second?.key, first?.key, "a different script name or wait value does not make it a new error class");
});

test("a different constraint or field is a different failure (#2468 A9-01)", () => {
  const wait = validationFailure("run_shell", invalid("wait_ms", "0..30000"));
  const otherField = validationFailure("run_shell", invalid("command/scriptPath", "exactly one of command or scriptPath"));
  const otherTool = validationFailure("read_file", invalid("wait_ms", "0..30000"));
  assert.notEqual(otherField?.key, wait?.key);
  assert.notEqual(otherTool?.key, wait?.key);
});

test("a transient execution failure is not a validation failure and cannot converge (#2468 A9-01)", () => {
  const transient = validationFailure("run_shell", { error: { code: "TOOL_EXECUTION_FAILED", message: "fetch failed", retryable: true } });
  assert.equal(transient, undefined);
  const eof = validationFailure("fetch_webpage", { error: { code: "OBSERVATION_UNAVAILABLE", message: "EOF", retryable: true } });
  assert.equal(eof, undefined);
});

test("an unnormalized rejection is not counted: two unrelated malformed calls must not merge", () => {
  assert.equal(validationFailure("run_shell", { error: { code: "INVALID_TOOL_ARGUMENTS", message: "bad JSON" } }), undefined);
  assert.equal(validationFailure("run_shell", undefined), undefined);
});

test("the guard counts each normalized failure once per attempted call (#2468 A9-01)", () => {
  const guard = new ValidationConvergenceGuard();
  const failure = validationFailure("run_shell", invalid("wait_ms", "0..30000"));
  assert.equal(guard.observe(failure), 1);
  assert.equal(guard.observe(failure), 2);
  assert.equal(guard.observe(failure), 3);
  assert.equal(guard.count(failure), 3);
  assert.equal(guard.observe(undefined), 0, "a failure without a normalized key is never counted");
});
