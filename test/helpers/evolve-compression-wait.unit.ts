// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import { EVOLVE_CONTINUATION_QUIET_MS, EvolveCompressionWait, type EvolveWaitRun } from "./evolve-compression-wait.ts";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });

const run = (id: string, status: string, queueOrder: number, extra: Partial<EvolveWaitRun> = {}): EvolveWaitRun => ({
  id, status, queueOrder, createdAt: `2026-12-20T00:00:${String(queueOrder).padStart(2, "0")}.000Z`, ...extra,
});

test("a newer auto-continue run is adopted and never raced with a manual send", () => {
  const wait = new EvolveCompressionWait("root");
  const root = run("root", "completed", 1);
  const auto = run("auto", "running", 2, { clientOrigin: "auto_continue" });

  assert.equal(wait.observe([root], [], 0).action, "wait");
  // The old spec called send() here as soon as it saw its own Run complete.
  const adopted = wait.observe([root, auto], [], EVOLVE_CONTINUATION_QUIET_MS + 1_000);
  assert.equal(adopted.action, "wait");
  assert.equal(adopted.runId, "auto");
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.run?.id, "auto");

  // An active auto-continue Run still blocks the manual send after any idle time.
  const stillRunning = wait.observe([root, auto], [], EVOLVE_CONTINUATION_QUIET_MS * 3);
  assert.equal(stillRunning.action, "wait");
  assert.equal(stillRunning.runId, "auto");

  const completedAuto = run("auto", "completed", 2, { clientOrigin: "auto_continue" });
  assert.equal(wait.observe([root, completedAuto], [], 70_000).action, "wait");
  assert.equal(wait.observe([root, completedAuto], [], 70_000 + EVOLVE_CONTINUATION_QUIET_MS - 1).action, "wait");
  const sent = wait.observe([root, completedAuto], [], 70_000 + EVOLVE_CONTINUATION_QUIET_MS);
  assert.equal(sent.action, "send");
  assert.equal(sent.runId, "auto");
});

test("no manual send happens while any run is queued, running or blocked", () => {
  for (const status of ["queued", "running", "blocked"]) {
    const wait = new EvolveCompressionWait("root");
    const root = run("root", "completed", 1);
    const other = run("other", status, 2);
    assert.equal(wait.observe([root], [], 0).action, "wait");
    const active = wait.observe([root, other], [], EVOLVE_CONTINUATION_QUIET_MS * 2);
    assert.equal(active.action, "wait", status);
    assert.equal(active.runId, "other");
    assert.equal(wait.observe([root, other], [], EVOLVE_CONTINUATION_QUIET_MS * 3).action, "wait", status);
  }
});

test("a new completed run during the quiet window restarts the 20 second wait", () => {
  const wait = new EvolveCompressionWait("root");
  const root = run("root", "completed", 1);
  const newer = run("auto", "completed", 2, { clientOrigin: "auto_continue" });

  assert.equal(EVOLVE_CONTINUATION_QUIET_MS, 20_000);
  assert.equal(wait.observe([root], [], 0).action, "wait");
  assert.equal(wait.observe([root], [], EVOLVE_CONTINUATION_QUIET_MS - 1).action, "wait");
  const adopted = wait.observe([root, newer], [], 10_000);
  assert.equal(adopted.action, "wait");
  assert.equal(adopted.runId, "auto");
  assert.equal(adopted.adopted, true);

  // The old completion at t=0 no longer counts once a newer run appeared at t=10s.
  assert.equal(wait.observe([root, newer], [], 29_999).action, "wait");
  assert.equal(wait.observe([root, newer], [], 30_000).action, "send");
});

test("a terminal search completes the case without sending a continuation", () => {
  const wait = new EvolveCompressionWait("root");
  const root = run("root", "completed", 1);
  assert.equal(wait.observe([root], [{ status: "running" }], 0).action, "wait");
  assert.equal(wait.observe([root], [{ status: "running" }], EVOLVE_CONTINUATION_QUIET_MS * 4).action, "wait");
  const complete = wait.observe([root], [{ status: "succeeded" }, { status: "budget_exhausted" }], 90_000);
  assert.equal(complete.action, "complete");
  assert.equal(complete.runId, "root");
});

test("the newest run's failed or cancelled status errors instead of waiting", () => {
  for (const status of ["failed", "cancelled"]) {
    const wait = new EvolveCompressionWait("root");
    const failed = run("auto", status, 2, { clientOrigin: "auto_continue", error: "provider unavailable" });
    const decision = wait.observe([run("root", "completed", 1), failed], [], EVOLVE_CONTINUATION_QUIET_MS);
    assert.equal(decision.action, "failed");
    assert.equal(decision.runId, "auto");
    assert.match(decision.action === "failed" ? decision.error : "", new RegExp(`Main run ${status}`));
    assert.match(decision.action === "failed" ? decision.error : "", /provider unavailable/);
  }

  const wait = new EvolveCompressionWait("root");
  const olderFailure = run("older", "failed", 1);
  const newerAuto = run("auto", "running", 2, { clientOrigin: "auto_continue" });
  const decision = wait.observe([olderFailure, newerAuto], [], 0);
  assert.equal(decision.action, "wait");
  assert.equal(decision.runId, "auto");
});

test("the newest run is selected by queue order even when the list is not sorted", () => {
  const wait = new EvolveCompressionWait("root");
  const root = run("root", "completed", 1);
  const auto = run("auto", "running", 2, { clientOrigin: "auto_continue" });
  const decision = wait.observe([auto, root], [], 0);
  assert.equal(decision.action, "wait");
  assert.equal(decision.runId, "auto");
  assert.equal(decision.adopted, true);
});
