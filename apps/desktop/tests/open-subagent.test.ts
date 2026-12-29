// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { Subagent, SubagentStep } from "../src/api/types.js";
import { openSubagentActivity, resolveOpenSubagent } from "../src/app/open-subagent.js";
import { mergedSubagentSteps } from "../src/run-stream/subagent.js";

function step(id: string, over: Partial<SubagentStep> = {}): SubagentStep {
  return {
    content: "",
    createdAt: "2026-12-29T10:00:00.000Z",
    id,
    kind: "assistant",
    status: "completed",
    ...over,
  };
}

function child(over: Partial<Subagent> = {}): Subagent {
  return {
    createdAt: "2026-12-29T09:59:00.000Z",
    id: "sa1",
    input: { description: "inspect the data", prompt: "inspect and report" },
    maxTurns: 20,
    parentTurnId: "turn-1",
    sessionId: "session-1",
    status: "running",
    steps: [],
    timeoutSeconds: 600,
    turnCount: 1,
    ...over,
  };
}

test("returning to a session uses the terminal catalog over a stale running replay snapshot", () => {
  // The run that delegated the child opened while it was still running, and
  // the cached replay still holds that snapshot when the session is revisited.
  const replaySnapshot = child({ status: "running", steps: [] });
  const catalog = child({
    status: "completed",
    stopReason: "completed",
    finishedAt: "2026-12-29T10:01:00.000Z",
    turnCount: 3,
    steps: [step("s1"), step("s2")],
  });

  const whileRunning = openSubagentActivity(
    resolveOpenSubagent({ catalog: undefined, last: undefined, openSubagentId: "sa1", snapshot: replaySnapshot }),
  );
  assert.deepEqual(whileRunning, { followRunId: "turn-1", pollCatalog: true });

  const resolved = resolveOpenSubagent({
    catalog,
    last: undefined,
    openSubagentId: "sa1",
    snapshot: replaySnapshot,
  });
  assert.equal(resolved?.status, "completed");
  assert.equal(resolved?.finishedAt, catalog.finishedAt);
  assert.equal(resolved?.stopReason, "completed");
  assert.deepEqual(openSubagentActivity(resolved), { followRunId: undefined, pollCatalog: false });

  const steps = mergedSubagentSteps(resolved!.steps, catalog.steps, [
    step("s2"),
    step("s3", { content: "followed reply" }),
  ]);
  assert.deepEqual(steps.map((entry) => entry.id), ["s1", "s2", "s3"], "step ids are not duplicated");
});

test("a terminal replay snapshot is not downgraded by a running catalog record", () => {
  const failedSnapshot = child({
    error: "failed on the original run",
    status: "failed",
    stopReason: "failed",
    steps: [step("s1", { status: "failed" })],
  });
  const runningCatalog = child({ status: "running", steps: [step("s1"), step("s2")] });
  const resolved = resolveOpenSubagent({
    catalog: runningCatalog,
    last: undefined,
    openSubagentId: "sa1",
    snapshot: failedSnapshot,
  });
  assert.equal(resolved?.status, "failed");
  assert.deepEqual(openSubagentActivity(resolved), { followRunId: undefined, pollCatalog: false });
});

test("every terminal catalog status overrides a stale running snapshot", () => {
  const replaySnapshot = child({ status: "running", steps: [] });
  for (const status of ["completed", "failed", "cancelled", "timed_out"] as const) {
    const resolved = resolveOpenSubagent({
      catalog: child({ status, stopReason: status === "timed_out" ? "timed_out" : status }),
      last: undefined,
      openSubagentId: "sa1",
      snapshot: replaySnapshot,
    });
    assert.equal(resolved?.status, status);
    assert.deepEqual(openSubagentActivity(resolved), { followRunId: undefined, pollCatalog: false });
  }
});

test("another child's catalog record or held copy is not used for the open child", () => {
  const snapshot = child({ status: "running", steps: [] });
  const foreignCatalog = child({ id: "other", status: "completed" });
  const foreignLast = child({ id: "other", status: "completed" });
  const resolved = resolveOpenSubagent({
    catalog: foreignCatalog,
    last: foreignLast,
    openSubagentId: "sa1",
    snapshot,
  });
  assert.equal(resolved?.id, "sa1");
  assert.equal(resolved?.status, "running");
  assert.deepEqual(openSubagentActivity(resolved), { followRunId: "turn-1", pollCatalog: true });
});
