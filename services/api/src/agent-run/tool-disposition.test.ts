// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { ToolDispositionLedger, classifyNativeDisposition, classifyToolDisposition } from "./tool-disposition.js";

/** The controlled A10-01 run: 2 discoveries, 3 validation rejections, 1 human
 *  denial, 4 dispatches. */
function controlledRun(): ToolDispositionLedger {
  const ledger = new ToolDispositionLedger();
  const add = (index: number, tool: string, isError: boolean, details: unknown) =>
    ledger.record(classifyToolDisposition({ callId: `call-${index}`, tool, isError, details }));

  add(1, "tool_search", false, { query: "shell", tools: ["run_shell"] });
  add(2, "tool_search", false, { query: "file", tools: ["read_file"] });
  add(3, "run_shell", true, { error: { code: "INVALID_TOOL_ARGUMENTS", phase: "validation",
    dispatched: false, field: "wait_ms", constraint: "0..30000", message: "wait_ms=90000 is outside 0..30000" } });
  add(4, "run_shell", true, { error: { code: "INVALID_TOOL_ARGUMENTS", phase: "validation",
    dispatched: false, field: "wait_ms", constraint: "0..30000", message: "wait_ms=60000 is outside 0..30000" } });
  add(5, "run_shell", true, { error: { code: "INVALID_TOOL_ARGUMENTS", phase: "validation",
    dispatched: false, field: "command/scriptPath", message: "exactly one of command or scriptPath" } });
  add(6, "run_shell", true, { error: { code: "PERMISSION_DENIED", phase: "permission",
    dispatched: false, retryable: false, message: "The user denied this command" } });
  for (const index of [7, 8, 9, 10]) {
    add(index, "run_shell", false, { executionId: `execution-${index}`, state: "completed" });
  }
  return ledger;
}

test("ten proposed calls yield ten unique dispositions in the expected 2/3/1/4 split (#2468 A10-01)", () => {
  const ledger = controlledRun();
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.length, 10);
  assert.equal(new Set(snapshot.map((entry) => entry.callId)).size, 10, "one record per proposed call");
  assert.deepEqual(ledger.counts(), {
    discovered: 2, validation_rejected: 3, permission_rejected: 1, dispatched: 4, outcome_unknown: 0,
  });
});

test("a rejection records no execution identity: nothing invents a Runner record (#2468 A10-01)", () => {
  const ledger = controlledRun();
  const rejected = ledger.snapshot().filter((entry) => entry.disposition === "validation_rejected"
    || entry.disposition === "permission_rejected");
  assert.equal(rejected.length, 4);
  for (const entry of rejected) {
    assert.equal(entry.disposition === "dispatched", false);
    assert.doesNotMatch(JSON.stringify(entry), /execution-/u, "a rejected call carries no execution ID");
    assert.ok((entry.reason ?? "").length > 0, "the rejection keeps why it was refused");
    assert.ok((entry.reason ?? "").length <= 160, "the reason is bounded");
  }
});

test("re-observing one call does not add a second disposition (#2468 A10-01)", () => {
  const ledger = controlledRun();
  const first = ledger.snapshot();
  for (const entry of first) ledger.record({ ...entry, disposition: "dispatched" });
  assert.deepEqual(ledger.snapshot(), first, "the first classification of a call ID wins");
  assert.equal(ledger.counts().dispatched, 4);
});

test("an unknown outcome is its own disposition, not a dispatch success (#2468 A10-01)", () => {
  const record = classifyToolDisposition({ callId: "u1", tool: "run_shell", isError: true,
    details: { error: { code: "PROCESS_STATE_UNVERIFIABLE", message: "Runner cannot verify the process state" } } });
  assert.equal(record.disposition, "outcome_unknown");
});

test("a denial that arrives as a bare tool failure is still a permission rejection (#2468 A10-01)", () => {
  const record = classifyToolDisposition({ callId: "d1", tool: "run_shell", isError: true,
    details: { error: { code: "TOOL_EXECUTION_FAILED", message: "Permission denied by user" } } });
  assert.equal(record.disposition, "permission_rejected");
});

test("a command's non-zero exit is a dispatched result, not a rejection (#2468 A10-01)", () => {
  const record = classifyToolDisposition({ callId: "x1", tool: "run_shell", isError: true,
    details: { executionId: "execution-x", exitCode: 17, error: { code: "TOOL_EXECUTION_FAILED", message: "exit 17" } } });
  assert.equal(record.disposition, "dispatched");
});

test("a dispatched permission-flavoured failure stays dispatched; a capability refusal is pre-dispatch (#2468 F2)", () => {
  const mcp = classifyToolDisposition({ callId: "m1", tool: "mcp__srv__get_file", isError: true,
    details: { error: { code: "MCP_TOOL_ERROR", message: "403 Forbidden" } } });
  assert.equal(mcp.disposition, "dispatched", "an MCP 403 was invoked: it is a dispatch failure");

  const eacces = classifyToolDisposition({ callId: "f1", tool: "read_file", isError: true,
    details: { error: { code: "TOOL_EXECUTION_FAILED", message: "EACCES: permission denied" } } });
  assert.equal(eacces.disposition, "dispatched");

  const unavailable = classifyToolDisposition({ callId: "t1", tool: "task", isError: true,
    details: { error: { code: "TOOL_UNAVAILABLE", message: "not available under the current run capability policy", retryable: true } } });
  assert.equal(unavailable.disposition, "validation_rejected", "nothing ran: the policy refused it before dispatch");

  const legacyDenial = classifyToolDisposition({ callId: "d2", tool: "run_shell", isError: true,
    details: { error: { code: "TOOL_EXECUTION_FAILED", message: "Permission denied by user" } } });
  assert.equal(legacyDenial.disposition, "permission_rejected");
});

test("Worker-native calls get their own dispositions, including the denial and tool_search (#2468 F1)", () => {
  const discoveries = [
    classifyNativeDisposition({ callId: "n1", tool: "tool_search", status: "complete" }),
    classifyNativeDisposition({ callId: "n2", tool: "tool_search", status: "complete" }),
  ];
  assert.deepEqual(discoveries.map((entry) => entry.disposition), ["discovered", "discovered"]);
  assert.equal(classifyNativeDisposition({ callId: "n3", tool: "run_shell", status: "denied" }).disposition, "permission_rejected");
  assert.equal(classifyNativeDisposition({ callId: "n4", tool: "read_skill", status: "failed" }).disposition, "dispatched");
  assert.equal(classifyNativeDisposition({ callId: "n5", tool: "read_skill", status: "unknown" }).disposition, "outcome_unknown");
});

test("a successful execution_status view of an unknown row is a dispatch, not an unknown outcome (#2468 F9)", () => {
  const record = classifyToolDisposition({ callId: "s1", tool: "execution_status", isError: false,
    details: { executionId: "execution-1", state: "unknown", provenance: "unconfirmed" } });
  assert.equal(record.disposition, "dispatched", "the status read itself ran");
});

test("a primitive details payload is classified instead of throwing (#2468 F11)", () => {
  // `details` is `unknown` at the boundary; `in` throws on a primitive, which
  // used to fail the call instead of classifying it.
  for (const details of ["boom", 42, true]) {
    const record = classifyToolDisposition({ callId: "p1", tool: "run_shell", isError: true, details });
    assert.equal(record.disposition, "dispatched",
      "a primitive payload carries no admission evidence, and must not fail the classifier");
  }
});

test("AUTHORIZATION_REVOKED on an execution that ran is not an admission refusal (#2468 F12)", () => {
  // `failUnreadableResult` settles an *accepted* execution with this code; the
  // call was dispatched, so it must not be reported as a refused admission.
  const record = classifyToolDisposition({ callId: "r1", tool: "execution_status", isError: true,
    details: { executionId: "execution-9", state: "failed",
      error: { code: "AUTHORIZATION_REVOKED", message: "the result could not be read" } } });
  assert.notEqual(record.disposition, "permission_rejected",
    "an accepted execution whose result cannot be read was dispatched, not refused admission");
});
