// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  collectRunTimeoutDiagnosticsMessage,
  fetchRunEventTurnCount,
  formatRunTimeoutMessage,
  maxRunEventTurn,
  PACKAGED_L5_J5_RUN_WAIT_MS,
  PACKAGED_L5_J5_TEST_TIMEOUT_MS,
  PACKAGED_L5_TIMEOUT_SCREENSHOT,
} from "../e2e/packaged-l5-timeouts.ts";

const specPath = resolve(dirname(fileURLToPath(import.meta.url)), "../e2e/packaged-l5-windows-test.spec.ts");
const specSource = readFileSync(specPath, "utf8");

test("J5 packaged Windows L5 bounds are 600_000 ms wait and 900_000 ms enclosing timeout", () => {
  assert.equal(PACKAGED_L5_J5_RUN_WAIT_MS, 600_000);
  assert.equal(PACKAGED_L5_J5_TEST_TIMEOUT_MS, 900_000);
  assert.ok(PACKAGED_L5_J5_RUN_WAIT_MS > 240_000, "J5 wait must exceed the old 240_000 ms bound");
  assert.ok(PACKAGED_L5_J5_TEST_TIMEOUT_MS > 360_000, "J5 test timeout must exceed the old 360_000 ms bound");
  assert.ok(PACKAGED_L5_J5_TEST_TIMEOUT_MS > PACKAGED_L5_J5_RUN_WAIT_MS, "test timeout must leave margin above the run wait");

  assert.doesNotMatch(specSource, /\b240_000\b/u, "the old J5 run wait literal must not remain in the spec");
  assert.doesNotMatch(specSource, /\b360_000\b/u, "the old J5 test timeout literal must not remain in the spec");

  const j5Start = specSource.indexOf('test("J5-statistical-analysis-and-report"');
  const ideaStart = specSource.indexOf('test("idea-tree-water-treatment-catalyst-research"');
  assert.ok(j5Start > 0 && ideaStart > j5Start, "expected both packaged L5 test declarations");
  const j5Source = specSource.slice(j5Start, ideaStart);
  assert.match(j5Source, /test\.setTimeout\(PACKAGED_L5_J5_TEST_TIMEOUT_MS\);/u);
  assert.match(j5Source, /waitForSubmittedRunCompleted\([\s\S]*?PACKAGED_L5_J5_RUN_WAIT_MS,\s*info\)/u);

  const ideaSource = specSource.slice(ideaStart);
  assert.match(ideaSource, /test\.setTimeout\(900_000\);/u);
  assert.match(ideaSource, /waitForSubmittedRunCompleted\([\s\S]*?600_000,\s*info\)/u);
});

test("wait helper collects timeout diagnostics and throws the formatted timeout", () => {
  const helperStart = specSource.indexOf("async function waitForSubmittedRunCompleted(");
  const helperEnd = specSource.indexOf('test.describe("packaged-electron-l5', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart, "expected waitForSubmittedRunCompleted before the test suite");
  const helperSource = specSource.slice(helperStart, helperEnd);

  assert.match(helperSource, /lastRunId = run\.id;/u);
  assert.match(
    helperSource,
    /collectRunTimeoutDiagnosticsMessage\(\{[\s\S]*lastState,[\s\S]*output: info,[\s\S]*screenshot:[\s\S]*win\.screenshot\(\{ path \}\)[\s\S]*sessionUrl:/u,
  );
  assert.match(helperSource, /throw new Error\(timeoutMessage\);/u);
});

test("maxRunEventTurn extracts the highest numeric event or evidence turn", () => {
  assert.equal(maxRunEventTurn([
    { event: { type: "run.started" } },
    { event: { type: "model.usage", turn: 2, evidence: { turn: 2 } } },
    { event: { type: "assistant.response.started", turn: 5, evidence: { turn: 4 } } },
    { event: { type: "agent.phase", turn: "9", evidence: { turn: 11 } } },
    { event: { type: "assistant.response.settled", turn: -3, evidence: { turn: Number.NaN } } },
  ]), 11);
  assert.equal(maxRunEventTurn([{ event: { evidence: { turn: 7 } } }]), 7);
  assert.equal(maxRunEventTurn([{ event: { turn: 6 } }]), 6);
  assert.equal(maxRunEventTurn([]), null);
  assert.equal(maxRunEventTurn({ event: { turn: 5 } }), null);
  assert.equal(maxRunEventTurn([{ event: { turn: "5" } }, null, "x"]), null);
});

test("fetchRunEventTurnCount requests run events with headers and degrades to null", async () => {
  const calls: Array<{ headers: Record<string, string>; url: string }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ headers: Object.fromEntries(new Headers(init?.headers).entries()), url });
    return new Response(JSON.stringify([
      { event: { turn: 3 } },
      { event: { evidence: { turn: 8 } } },
    ]), { status: 200 });
  }) as typeof fetch;

  const turnCount = await fetchRunEventTurnCount(
    "http://127.0.0.1:43210/api/sessions/session-1/",
    { authorization: "Bearer packaged-token" },
    "run-1",
    fakeFetch,
  );

  assert.equal(turnCount, 8);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://127.0.0.1:43210/api/sessions/session-1/runs/run-1/events");
  assert.equal(calls[0]!.headers.authorization, "Bearer packaged-token");

  let called = false;
  const skipped = await fetchRunEventTurnCount(
    "http://127.0.0.1:43210/api/sessions/session-1",
    {},
    undefined,
    (async () => { called = true; return new Response("[]"); }) as typeof fetch,
  );
  assert.equal(skipped, null);
  assert.equal(called, false);

  const nonOk = await fetchRunEventTurnCount(
    "http://127.0.0.1:43210/api/sessions/session-1",
    {},
    "run-1",
    (async () => new Response("bad", { status: 500 })) as typeof fetch,
  );
  assert.equal(nonOk, null);

  const rejected = await fetchRunEventTurnCount(
    "http://127.0.0.1:43210/api/sessions/session-1",
    {},
    "run-1",
    (async () => { throw new Error("network down"); }) as typeof fetch,
  );
  assert.equal(rejected, null);

  const invalidJson = await fetchRunEventTurnCount(
    "http://127.0.0.1:43210/api/sessions/session-1",
    {},
    "run-1",
    (async () => new Response("not-json", { status: 200 })) as typeof fetch,
  );
  assert.equal(invalidJson, null);
});

test("fetchRunEventTurnCount bounds a hanging response body via the same abort signal", async () => {
  let signalSeen: AbortSignal | undefined;
  const hangingBodyFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    signalSeen = init?.signal ?? undefined;
    const response = new Response("[]", { status: 200 });
    response.json = () => new Promise<never>(() => {});
    return response;
  }) as typeof fetch;

  const started = Date.now();
  const result = await fetchRunEventTurnCount(
    "http://127.0.0.1:43210/api/sessions/session-1",
    {},
    "run-body-hang",
    hangingBodyFetch,
    25,
  );
  const elapsed = Date.now() - started;

  assert.equal(result, null);
  assert.ok(elapsed < 1_000, `body read timeout should return promptly, took ${elapsed}ms`);
  assert.equal(signalSeen?.aborted, true);
});

test("collectRunTimeoutDiagnosticsMessage aborts a hanging events fetch and still captures the screenshot", async () => {
  let signalSeen: AbortSignal | undefined;
  let abortedSeen = false;
  const hangingFetch = ((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    signalSeen = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      signalSeen?.addEventListener("abort", () => {
        abortedSeen = true;
        reject(new Error("aborted"));
      }, { once: true });
    });
  }) as typeof fetch;
  const screenshots: string[] = [];

  const started = Date.now();
  const message = await collectRunTimeoutDiagnosticsMessage({
    eventTimeoutMs: 30,
    fetchImpl: hangingFetch,
    headers: {},
    lastRunId: "run-hang",
    lastState: "running",
    output: { outputPath: (name) => `/tmp/out/${name}` },
    screenshot: async (path) => { screenshots.push(path); },
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-hang",
    timeoutMs: PACKAGED_L5_J5_RUN_WAIT_MS,
  });
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1_500, `timeout diagnostics should return promptly after abort, took ${elapsed}ms`);
  assert.equal(signalSeen?.aborted, true);
  assert.equal(abortedSeen, true);
  assert.deepEqual(screenshots, [`/tmp/out/${PACKAGED_L5_TIMEOUT_SCREENSHOT}`]);
  assert.equal(
    message,
    `Timed out after 600000ms waiting for real run completion (last state: running, run: run-hang, turn count: unknown, screenshot: /tmp/out/${PACKAGED_L5_TIMEOUT_SCREENSHOT})`,
  );
});

test("collectRunTimeoutDiagnosticsMessage captures state, turn count and screenshot before returning", async () => {
  const steps: string[] = [];
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    steps.push(`fetch:${headers.authorization}`);
    return new Response(JSON.stringify([{ event: { evidence: { turn: 12 } } }]), { status: 200 });
  }) as typeof fetch;

  const message = await collectRunTimeoutDiagnosticsMessage({
    fetchImpl: fakeFetch,
    headers: { authorization: "Bearer packaged-token" },
    lastRunId: "run-7",
    lastState: "running",
    output: { outputPath: (name) => `/tmp/out/${name}` },
    screenshot: async (path) => { steps.push(`screenshot:${path}`); },
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-7",
    timeoutMs: PACKAGED_L5_J5_RUN_WAIT_MS,
  });

  assert.deepEqual(steps, [
    "fetch:Bearer packaged-token",
    `screenshot:/tmp/out/${PACKAGED_L5_TIMEOUT_SCREENSHOT}`,
  ]);
  assert.equal(
    message,
    `Timed out after 600000ms waiting for real run completion (last state: running, run: run-7, turn count: 12, screenshot: /tmp/out/${PACKAGED_L5_TIMEOUT_SCREENSHOT})`,
  );
});

test("collectRunTimeoutDiagnosticsMessage never throws when events or screenshot fail", async () => {
  const failed = await collectRunTimeoutDiagnosticsMessage({
    fetchImpl: (async () => { throw new Error("events unavailable"); }) as typeof fetch,
    headers: {},
    lastRunId: "run-9",
    lastState: "running",
    output: { outputPath: (name) => `/tmp/out/${name}` },
    screenshot: async () => { throw new Error("screenshot exploded"); },
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-9",
    timeoutMs: 240_000,
  });
  assert.equal(
    failed,
    `Timed out after 240000ms waiting for real run completion (last state: running, run: run-9, turn count: unknown, screenshot: /tmp/out/${PACKAGED_L5_TIMEOUT_SCREENSHOT} (capture failed: screenshot exploded))`,
  );

  const noRun = await collectRunTimeoutDiagnosticsMessage({
    headers: {},
    lastState: "waiting for session/run",
    output: { outputPath: () => { throw new Error("output path unavailable"); } },
    screenshot: async () => undefined,
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-10",
    timeoutMs: 600_000,
  });
  assert.equal(
    noRun,
    "Timed out after 600000ms waiting for real run completion (last state: waiting for session/run, run: unknown, turn count: unknown, screenshot failed: output path unavailable)",
  );
});

test("formatRunTimeoutMessage omits screenshot details when none were captured", () => {
  assert.equal(
    formatRunTimeoutMessage(600_000, { lastState: "running", lastRunId: "run-1", turnCount: null }),
    "Timed out after 600000ms waiting for real run completion (last state: running, run: run-1, turn count: unknown)",
  );
});
