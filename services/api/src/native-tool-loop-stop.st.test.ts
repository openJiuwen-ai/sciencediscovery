// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { SessionRunEvent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { nativeArtifactFixture } from "./native-artifact.fixture.js";

const { before, after, test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

let previousExecutor: string | undefined;
before(() => {
  previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = "native";
});
after(() => {
  if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
  else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
});

test("repeated-file guidance stops the Native AgentLoop at TOOL_LOOP_DETECTED without another model turn", async t => {
  const f = await nativeArtifactFixture(t);
  const path = await f.upload("loop-input.txt", "Header\nSecond reading\nTail");
  const start = f.modelRequests.length;
  const repeats = Array.from({ length: 20 }, (_, index) => ({
    name: "read_file", arguments: { path, limit: 1 }, id: `reading-${index + 1}`,
  }));
  f.planned.push([...repeats, {
    name: "read_file", arguments: { path, offset: 3, limit: 1 }, id: "different-page",
  }]);
  const admitted = await f.start("Review the prepared files in this order.");
  const settled = await f.settle(admitted, 30_000);
  assert.equal(settled.status, "failed");
  assert.match(settled.error ?? "", /TOOL_LOOP_DETECTED/u);
  assert.equal(f.modelRequests.length - start, 1, "no further model turn follows the stopped tool loop");
  const runEvents = await f.api.request(`/api/sessions/${f.sessionId}/runs/${admitted.id}/events`);
  assert.equal(runEvents.status, 200);
  const events = await runEvents.json() as SessionRunEvent[];
  const completed = events.flatMap(({ event }) => event.type === "tool.completed" ? [event.trace] : []);
  assert.equal(completed.length, 21, "every call in the admitted batch still settles");
  const warningCounts = completed
    .map(trace => (trace.details as { warning?: { code?: string; count?: number } } | undefined)?.warning)
    .filter(warning => warning?.code === "REPEATED_TOOL_CALL")
    .map(warning => warning!.count!)
    .sort((left, right) => left - right);
  assert.deepEqual(warningCounts, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  const stopAttempts = completed.flatMap(trace => {
    const details = trace.details as { error?: { code?: string; attempts?: number } } | undefined;
    return details?.error?.code === "TOOL_LOOP_DETECTED" ? [details.error.attempts] : [];
  });
  assert.deepEqual(stopAttempts, [20]);
  assert.equal(completed.find(trace => trace.id === "different-page")?.status, "completed");
});
