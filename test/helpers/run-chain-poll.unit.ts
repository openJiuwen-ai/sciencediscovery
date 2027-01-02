// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import { RunChainTimeoutError, waitForRunChainSettled } from "./run-chain-poll.ts";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });

type Run = { id: string; queueOrder?: number; status: string };
const root = (status: string): Run => ({ id: "root", queueOrder: 1, status });

test("a settled chain returns the last Run of its chain without spending the budget", async () => {
  let time = 0;
  const result = await waitForRunChainSettled<Run>("root", {
    now: () => time,
    sleep: async () => { time += 250; },
    quietMs: 2,
    timeout: 1_000,
    read: async () => ({ runs: [root("completed")], activity: { executions: [], timers: [] } }),
  });
  assert.equal(result.run.id, "root");
  assert.deepEqual(result.runs.map(({ id }) => id), ["root"]);
});

test("a nearly spent case budget still gives every poll a full second, and exhaustion stays distinguishable", async () => {
  let time = 0;
  const timeout = 1_000;
  const requests: Array<{ remaining: number; timeoutMs: number }> = [];
  const readError = new Error("apiRequestContext.fetch: Timeout 24ms exceeded.");
  await assert.rejects(waitForRunChainSettled<Run>("root", {
    now: () => time,
    // One jump puts the second poll 48 ms before the deadline, like the 24 ms
    // of the reported run; a real sleep would only spend the test's own time.
    sleep: async () => { time += 952; },
    quietMs: 0,
    timeout,
    read: async (timeoutMs) => {
      requests.push({ remaining: timeout - time, timeoutMs });
      throw readError;
    },
  }), (error: unknown) => {
    assert.ok(error instanceof RunChainTimeoutError, "budget exhaustion is its own outcome, not the last read error");
    assert.match(error.message, /did not settle within 1000 ms; the last read failed: apiRequestContext\.fetch: Timeout 24ms exceeded\./);
    assert.equal(error.cause, readError, "the last read failure is kept as the cause for the report");
    return true;
  });
  assert.equal(requests.length, 2, "the case polled once before and once at the end of its budget");
  assert.equal(requests[1]?.remaining, 48, "the last poll really ran on a sub-second remainder");
  for (const { remaining, timeoutMs } of requests) {
    assert.ok(timeoutMs >= 1_000, `a poll with ${remaining} ms of budget left was given ${timeoutMs} ms`);
  }
});

test("a transient read failure is retried and does not end the chain", async () => {
  let time = 0;
  let reads = 0;
  const afterRead: number[] = [];
  const result = await waitForRunChainSettled<Run>("root", {
    now: () => time,
    sleep: async () => { time += 250; },
    quietMs: 0,
    timeout: 5_000,
    read: async () => {
      reads += 1;
      if (reads === 1) throw new Error("apiRequestContext.fetch: Timeout 5000ms exceeded.");
      return { runs: [root("completed")], activity: { executions: [], timers: [] } };
    },
    afterRead: async () => { afterRead.push(reads); },
  });
  assert.equal(result.run.id, "root");
  assert.equal(reads, 2, "the first read failed and the second one settled the chain");
  assert.deepEqual(afterRead, [2], "the journey action runs after the successful observation only");
});
