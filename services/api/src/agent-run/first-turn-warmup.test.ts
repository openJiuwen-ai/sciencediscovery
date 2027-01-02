// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { warmUpFirstTurn } from "./first-turn-warmup.js";

/** A JiuwenSwarm adapter that answers each catalog request with the next status in
 *  `statuses`, keeping the last one for the requests after them. */
function adapter(statuses: number[]) {
  const calls: Array<{ authorization: string | null; method: string | undefined; url: string }> = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    calls.push({ authorization: new Headers(init?.headers).get("authorization"), method: init?.method, url: String(input) });
    const status = statuses[Math.min(calls.length, statuses.length) - 1] ?? 500;
    return new Response(status === 200 ? JSON.stringify({ skills: [] }) : JSON.stringify({ error: "starting" }), { status });
  }) as typeof globalThis.fetch;
  return { calls, jiuwenSwarm: { adapterUrl: "http://adapter.test", adapterToken: "secret", fetch } };
}

test("without a JiuwenSwarm adapter the warm-up still completes", async () => {
  await warmUpFirstTurn();
});

test("the skill catalog is read through the adapter once it answers, and then no more", async () => {
  const { calls, jiuwenSwarm } = adapter([503, 503, 200]);
  await warmUpFirstTurn({ jiuwenSwarm, attempts: 5, retryDelayMs: 1 });
  assert.deepEqual(calls, [1, 2, 3].map(() => ({ authorization: "Bearer secret", method: "GET", url: "http://adapter.test/agent/skills" })),
    "retried while the adapter refuses, then read once");
});

test("an adapter that never answers is given up after the bounded tries, and the warm-up still completes", async () => {
  const { calls, jiuwenSwarm } = adapter([503]);
  await warmUpFirstTurn({ jiuwenSwarm, attempts: 3, retryDelayMs: 1 });
  assert.equal(calls.length, 3, "no further tries once the bound is reached");
});

test("closing the service stops waiting for an adapter that has not answered", { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const { calls, jiuwenSwarm } = adapter([503]);
  const warmed = warmUpFirstTurn({ jiuwenSwarm, attempts: 5, retryDelayMs: 60_000, signal: controller.signal });
  for (let waited = 0; calls.length === 0 && waited < 1000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls.length, 1);
  controller.abort();
  await warmed;
  assert.equal(calls.length, 1, "the closed service does not read the catalog again");
});
