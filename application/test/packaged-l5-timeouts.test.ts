// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  cancelPendingExecutionBlocks,
  collectRunTimeoutDiagnosticsMessage,
  fetchRunEventTurnCount,
  formatPendingExecutionBlockFailure,
  formatRunTimeoutMessage,
  maxRunEventTurn,
  PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS,
  PACKAGED_L5_J5_READINESS_TIMEOUT_MS,
  PACKAGED_L5_J5_RUN_WAIT_MS,
  PACKAGED_L5_J5_TEST_TIMEOUT_MS,
  PACKAGED_L5_J5_TIMEOUT_MARGIN_MS,
  PACKAGED_L5_TIMEOUT_SCREENSHOT,
  pendingExecutionBlocks,
  readRunnerShellReadiness,
  waitForRunnerShellReadiness,
} from "../e2e/packaged-l5-timeouts.ts";
import { STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS } from "../../packages/schema/src/starter-bootstrap-timing.ts";

const specPath = resolve(dirname(fileURLToPath(import.meta.url)), "../e2e/packaged-l5-windows-test.spec.ts");
const specSource = readFileSync(specPath, "utf8");

test("J5 and SRBench packaged Windows L5 bounds cover startup, full bootstrap readiness window and run wait", () => {
  assert.equal(PACKAGED_L5_J5_RUN_WAIT_MS, 600_000);
  assert.equal(PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS, 240_000);
  assert.ok(
    PACKAGED_L5_J5_READINESS_TIMEOUT_MS >= STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS + 30_000,
    "readiness must cover the full starter bootstrap retry window with margin",
  );
  assert.ok(
    PACKAGED_L5_J5_READINESS_TIMEOUT_MS > 180_000,
    "readiness must outlast a single 180_000 ms starter bootstrap attempt",
  );
  assert.equal(
    PACKAGED_L5_J5_TEST_TIMEOUT_MS,
    PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS
      + PACKAGED_L5_J5_READINESS_TIMEOUT_MS
      + PACKAGED_L5_J5_RUN_WAIT_MS
      + PACKAGED_L5_J5_TIMEOUT_MARGIN_MS,
    "J5 test timeout must cover startup, readiness, run wait and diagnostics",
  );
  assert.ok(PACKAGED_L5_J5_TEST_TIMEOUT_MS > PACKAGED_L5_J5_RUN_WAIT_MS, "test timeout must leave margin above the run wait");
  assert.ok(
    PACKAGED_L5_CLIENT_STARTUP_TIMEOUT_MS + PACKAGED_L5_J5_READINESS_TIMEOUT_MS + PACKAGED_L5_J5_RUN_WAIT_MS
      <= PACKAGED_L5_J5_TEST_TIMEOUT_MS,
    "startup, readiness and run wait must fit inside the J5 test timeout",
  );

  assert.doesNotMatch(specSource, /\b240_000\b/u, "the old J5 run wait literal must not remain in the spec");
  assert.doesNotMatch(specSource, /\b360_000\b/u, "the old J5 test timeout literal must not remain in the spec");

  const j5Start = specSource.indexOf('test("J5-statistical-analysis-and-report"');
  const ideaStart = specSource.indexOf('test("idea-tree-water-treatment-catalyst-research"');
  assert.ok(j5Start > 0 && ideaStart > j5Start, "expected both packaged L5 test declarations");
  const srbenchStart = specSource.indexOf('test("evolve-srbench-symbolic-regression"');
  assert.ok(srbenchStart > ideaStart);
  assert.match(specSource, /async function requireManagedShell\([\s\S]*?await waitForRunnerShellReadiness\(/u);
  for (const journey of [specSource.slice(j5Start, ideaStart), specSource.slice(srbenchStart)]) {
    assert.match(journey, /test\.setTimeout\(PACKAGED_L5_J5_TEST_TIMEOUT_MS\);/u);
    assert.match(journey, /await requireManagedShell\([\s\S]*?await openNewDraftAndSubmit\(/u);
    assert.match(journey, /waitForSubmittedRunCompleted\([\s\S]*?PACKAGED_L5_J5_RUN_WAIT_MS,\s*info\)/u);
  }

  const ideaSource = specSource.slice(ideaStart, srbenchStart);
  assert.match(ideaSource, /test\.setTimeout\(7_200_000\);/u);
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
  assert.match(helperSource, /cancelPendingExecutionBlocks\(\{ sessionUrl: sessionUrl\.href, headers \}\)/u);
  assert.match(helperSource, /formatPendingExecutionBlockFailure\(pendingBlocks\)/u);
  assert.match(helperSource, /pendingAtTimeout[\s\S]*?pendingBlock: pendingAtTimeout\.blocks\[0\]/u);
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

test("readRunnerShellReadiness requires connected managed Shell readiness", () => {
  const readyProbe = {
    runnerId: "local",
    connected: true,
    capability: {
      ready: true,
      reason: "ready",
      readyFor: { python: true, shell: true },
      shell: { available: true, name: "bash", utilities: ["bash"] },
    },
  };
  const readySetup = { state: "ready", message: "Python base environment is ready", error: null };
  const ready = readRunnerShellReadiness(readyProbe, readySetup);
  assert.equal(ready.shellReady, true);
  assert.equal(ready.setupState, "ready");

  const deadShell = readRunnerShellReadiness({
    connected: true,
    capability: {
      ready: true,
      reason: "shell-unavailable",
      readyFor: { python: true, shell: false },
      shell: { available: false, name: "bash", utilities: [], unavailableReason: "Managed Bash is unavailable: missing m2-bash" },
    },
  }, { state: "ready", message: "Python base environment is ready" });
  assert.equal(deadShell.shellReady, false);
  assert.equal(deadShell.shellReason, "Managed Bash is unavailable: missing m2-bash");

  const disconnected = readRunnerShellReadiness({ connected: false, reason: "HTTP 503" }, undefined);
  assert.equal(disconnected.shellReady, false);
  assert.equal(disconnected.capabilityReason, "HTTP 503");
});

test("waitForRunnerShellReadiness polls until managed Shell is ready", async () => {
  let clock = 0;
  let attempts = 0;
  const calls: Array<{ method: string; url: string; authorization?: string }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    calls.push({ method: init?.method ?? "GET", url, ...(headers.authorization ? { authorization: headers.authorization } : {}) });
    if (url.endsWith("/api/environment-setup")) {
      return new Response(JSON.stringify({
        state: "installing",
        message: "Creating the managed Python base environment",
        error: null,
      }), { status: 200 });
    }
    if (url.endsWith("/api/runners/local/execution-capability")) {
      attempts += 1;
      const shellAvailable = attempts >= 2;
      return new Response(JSON.stringify({
        runnerId: "local",
        connected: true,
        capability: {
          ready: true,
          reason: shellAvailable ? "ready" : "shell-unavailable",
          readyFor: { python: true, shell: shellAvailable },
          shell: shellAvailable
            ? { available: true, name: "bash", utilities: ["bash"] }
            : { available: false, name: "bash", utilities: [], unavailableReason: "Managed Bash is unavailable: not configured" },
        },
      }), { status: 200 });
    }
    throw new Error(`unexpected URL ${url}`);
  }) as typeof fetch;

  const result = await waitForRunnerShellReadiness({
    apiOrigin: "http://127.0.0.1:43210/",
    fetchImpl: fakeFetch,
    headers: { authorization: "Bearer packaged-token" },
    now: () => clock,
    pollIntervalMs: 40,
    sleep: async (ms) => { clock += ms; },
    timeoutMs: 1_000,
  });

  assert.equal(result.shellReady, true);
  assert.equal(attempts, 2);
  assert.equal(clock, 40);
  assert.equal(calls.length, 4);
  assert.ok(calls.some(call => call.method === "GET" && call.url === "http://127.0.0.1:43210/api/environment-setup"));
  const capabilityCall = calls.find(call => call.url.endsWith("/api/runners/local/execution-capability"));
  assert.equal(capabilityCall?.method, "POST");
  assert.equal(capabilityCall?.authorization, "Bearer packaged-token");
});

test("waitForRunnerShellReadiness keeps polling installing setup with pending retries across the full bootstrap window", async () => {
  let clock = 0;
  const readyAt = 540_000;
  let setupPolls = 0;
  let capabilityPolls = 0;
  const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/environment-setup")) {
      setupPolls += 1;
      if (clock < readyAt) {
        return new Response(JSON.stringify({
          state: "installing",
          message: "Creating the managed Python base environment",
          error: null,
          components: {
            conda: { retry: { attempt: 1, maxAttempts: 3, lastError: "provisioning timed out" } },
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        state: "ready",
        message: "Python base environment is ready",
        error: null,
      }), { status: 200 });
    }
    if (url.endsWith("/api/runners/local/execution-capability")) {
      capabilityPolls += 1;
      const shellAvailable = clock >= readyAt;
      return new Response(JSON.stringify({
        runnerId: "local",
        connected: true,
        capability: {
          ready: true,
          reason: shellAvailable ? "ready" : "shell-unavailable",
          readyFor: { python: true, shell: shellAvailable },
          shell: shellAvailable
            ? { available: true, name: "bash", utilities: ["bash"] }
            : { available: false, name: "bash", utilities: [], unavailableReason: "Managed Bash is unavailable: not configured" },
        },
      }), { status: 200 });
    }
    throw new Error(`unexpected URL ${url}`);
  }) as typeof fetch;

  const result = await waitForRunnerShellReadiness({
    apiOrigin: "http://127.0.0.1:43210",
    fetchImpl: fakeFetch,
    headers: {},
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });

  assert.equal(result.shellReady, true);
  assert.equal(result.setupState, "ready");
  assert.equal(clock, readyAt);
  assert.ok(clock < PACKAGED_L5_J5_READINESS_TIMEOUT_MS);
  assert.equal(setupPolls, readyAt / 5_000 + 1);
  assert.equal(capabilityPolls, setupPolls);
  assert.ok(setupPolls > 180_000 / 5_000, "readiness must keep polling beyond one 180 s bootstrap attempt");
});

test("waitForRunnerShellReadiness times out with bounded capability and setup diagnostics", async () => {
  let clock = 0;
  let attempts = 0;
  const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/environment-setup")) {
      return new Response(JSON.stringify({
        state: "installing",
        message: "Creating the managed Python base environment",
        error: null,
        components: {
          conda: { retry: { attempt: 1, maxAttempts: 3, lastError: "provisioning timed out" } },
        },
      }), { status: 200 });
    }
    attempts += 1;
    return new Response(JSON.stringify({
      runnerId: "local",
      connected: true,
      capability: {
        ready: true,
        reason: "shell-unavailable",
        readyFor: { python: true, shell: false },
        shell: {
          available: false,
          name: "bash",
          utilities: [],
          unavailableReason: "Managed Bash is unavailable: missing m2-bash",
        },
      },
    }), { status: 200 });
  }) as typeof fetch;

  await assert.rejects(
    waitForRunnerShellReadiness({
      apiOrigin: "http://127.0.0.1:43210",
      fetchImpl: fakeFetch,
      headers: {},
      now: () => clock,
      pollIntervalMs: 40,
      sleep: async (ms) => { clock += ms; },
      timeoutMs: 100,
    }),
    (error: Error) => {
      assert.match(error.message, /Timed out after 100ms waiting for Runner local managed Shell readiness/u);
      assert.match(error.message, /attempt\(s\)/u);
      assert.match(error.message, /connected: true/u);
      assert.match(error.message, /shell ready: false/u);
      assert.match(error.message, /setup state: installing/u);
      assert.match(error.message, /Creating the managed Python base environment/u);
      assert.match(error.message, /Managed Bash is unavailable: missing m2-bash/u);
      assert.match(error.message, /setup retry: attempt 1\/3 failed: provisioning timed out/u);
      return true;
    },
  );
  assert.equal(attempts, 4);
  assert.equal(clock, 100);
});

test("waitForRunnerShellReadiness fails fast on terminal setup failure with diagnostics", async () => {
  let sleeps = 0;
  let calls = 0;
  const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
    calls += 1;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/environment-setup")) {
      return new Response(JSON.stringify({
        state: "failed",
        message: "Conda environment setup failed",
        error: "PackagesNotFoundError: missing starter package",
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      connected: true,
      capability: {
        ready: false,
        reason: "dependency-unavailable",
        readyFor: { python: false, shell: false },
        shell: { available: false, name: "bash", utilities: [], unavailableReason: "Managed Bash is unavailable: not configured" },
      },
    }), { status: 200 });
  }) as typeof fetch;

  await assert.rejects(
    waitForRunnerShellReadiness({
      apiOrigin: "http://127.0.0.1:43210",
      fetchImpl: fakeFetch,
      headers: {},
      sleep: async () => { sleeps += 1; },
      timeoutMs: 60_000,
    }),
    (error: Error) => {
      assert.match(error.message, /Runner local managed Shell readiness failed after 1 attempt\(s\)/u);
      assert.match(error.message, /setup state: failed/u);
      assert.match(error.message, /setup error: PackagesNotFoundError: missing starter package/u);
      assert.match(error.message, /Managed Bash is unavailable: not configured/u);
      return true;
    },
  );
  assert.equal(calls, 2);
  assert.equal(sleeps, 0);
});

test("waitForRunnerShellReadiness reports HTTP failures as bounded timeout diagnostics", async () => {
  let clock = 0;
  const fakeFetch = (async () => new Response("unavailable", { status: 503 })) as typeof fetch;
  await assert.rejects(
    waitForRunnerShellReadiness({
      apiOrigin: "http://127.0.0.1:43210",
      fetchImpl: fakeFetch,
      headers: {},
      now: () => clock,
      pollIntervalMs: 30,
      sleep: async (ms) => { clock += ms; },
      timeoutMs: 30,
    }),
    (error: Error) => {
      assert.match(error.message, /Timed out after 30ms waiting for Runner local managed Shell readiness after 2 attempt\(s\)/u);
      assert.match(error.message, /capability reason: HTTP 503/u);
      assert.match(error.message, /setup message: HTTP 503/u);
      return true;
    },
  );
});

test("pendingExecutionBlocks keeps well-formed blocks and ignores malformed entries", () => {
  assert.deepEqual(pendingExecutionBlocks([
    null,
    "x",
    { id: "" },
    { id: "block-1", operationId: "op-1", runnerId: "local", reason: "Shell unavailable", sessionId: "session-1" },
    { id: "block-2" },
  ]), [
    { id: "block-1", operationId: "op-1", runnerId: "local", reason: "Shell unavailable", sessionId: "session-1" },
    { id: "block-2" },
  ]);
  assert.deepEqual(pendingExecutionBlocks({ id: "block-1" }), []);
});

test("cancelPendingExecutionBlocks cancels a pending block and formats operationId diagnostics", async () => {
  const calls: Array<{ body?: string; headers?: Record<string, string>; method: string; url: string }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({
      url,
      method: init?.method ?? "GET",
      ...(init?.body ? { body: String(init.body) } : {}),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    if (url === "http://127.0.0.1:43210/api/sessions/session-1/execution-blocks") {
      return new Response(JSON.stringify([{
        id: "block-1",
        sessionId: "session-1",
        executionId: "run-1",
        runnerId: "local",
        reason: "managed Shell unavailable",
        operationId: "operation-42",
        summary: "run_shell",
      }]), { status: 200 });
    }
    if (url === "http://127.0.0.1:43210/api/sessions/session-1/execution-blocks/block-1") {
      return new Response(JSON.stringify({ resolved: true }), { status: 200 });
    }
    throw new Error(`unexpected URL ${url}`);
  }) as typeof fetch;

  const report = await cancelPendingExecutionBlocks({
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-1/",
    headers: { authorization: "Bearer packaged-token" },
    fetchImpl: fakeFetch,
  });

  assert.ok(report);
  assert.equal(report.blocks.length, 1);
  assert.deepEqual(report.cancellations, [{ blockId: "block-1", ok: true, status: 200 }]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.method, "GET");
  assert.equal(calls[1]!.method, "POST");
  assert.equal(calls[1]!.headers?.authorization, "Bearer packaged-token");
  assert.equal(calls[1]!.headers?.["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[1]!.body!), { action: "cancel" });

  const message = formatPendingExecutionBlockFailure(report);
  assert.match(message, /Run failed fast on a pending Runner execution/u);
  assert.match(message, /id: block-1/u);
  assert.match(message, /operationId: operation-42/u);
  assert.match(message, /runner: local/u);
  assert.match(message, /reason: managed Shell unavailable/u);
  assert.match(message, /block-1: cancelled \(HTTP 200\)/u);
});

test("cancelPendingExecutionBlocks cancels every pending block and records failures", async () => {
  let postAttempts = 0;
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/execution-blocks") && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify([
        { id: "block-1", operationId: "operation-1", runnerId: "local", reason: "Shell missing" },
        { id: "block-2", operationId: "operation-2", runnerId: "local", reason: "Sandbox missing" },
      ]), { status: 200 });
    }
    if (url.endsWith("/execution-blocks/block-1")) {
      postAttempts += 1;
      return new Response(JSON.stringify({ error: "already resolved" }), { status: 409 });
    }
    if (url.endsWith("/execution-blocks/block-2")) {
      postAttempts += 1;
      return new Response(JSON.stringify({ resolved: true }), { status: 200 });
    }
    throw new Error(`unexpected URL ${url}`);
  }) as typeof fetch;

  const report = await cancelPendingExecutionBlocks({
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-1",
    headers: {},
    fetchImpl: fakeFetch,
  });

  assert.ok(report);
  assert.equal(postAttempts, 2);
  assert.deepEqual(report.cancellations, [
    { blockId: "block-1", ok: false, error: "HTTP 409" },
    { blockId: "block-2", ok: true, status: 200 },
  ]);
  const message = formatPendingExecutionBlockFailure(report);
  assert.match(message, /operationId: operation-1/u);
  assert.match(message, /block-1: cancel failed \(HTTP 409\)/u);
  assert.match(message, /block-2: cancelled \(HTTP 200\)/u);
  assert.match(message, /pending blocks: 2/u);
});

test("cancelPendingExecutionBlocks ignores empty, failed or unreadable block polls", async () => {
  let posts = 0;
  const emptyFetch = (async () => new Response("[]", { status: 200 })) as typeof fetch;
  assert.equal(await cancelPendingExecutionBlocks({
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-1",
    headers: {},
    fetchImpl: emptyFetch,
  }), undefined);

  const failedFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST") posts += 1;
    return new Response("nope", { status: 500 });
  }) as typeof fetch;
  assert.equal(await cancelPendingExecutionBlocks({
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-1",
    headers: {},
    fetchImpl: failedFetch,
  }), undefined);

  const invalidJsonFetch = (async () => new Response("not-json", { status: 200 })) as typeof fetch;
  assert.equal(await cancelPendingExecutionBlocks({
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-1",
    headers: {},
    fetchImpl: invalidJsonFetch,
  }), undefined);

  const networkFetch = (async () => { throw new Error("network down"); }) as typeof fetch;
  assert.equal(await cancelPendingExecutionBlocks({
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-1",
    headers: {},
    fetchImpl: networkFetch,
  }), undefined);
  assert.equal(posts, 0);
});

test("formatRunTimeoutMessage includes pending block operationId diagnostics and last state", () => {
  assert.equal(
    formatRunTimeoutMessage(600_000, {
      lastState: "running",
      lastRunId: "run-8",
      turnCount: 8,
      pendingBlock: {
        id: "block-7",
        operationId: "operation-77",
        runnerId: "local",
        reason: "managed Shell unavailable",
      },
    }),
    "Timed out after 600000ms waiting for real run completion (last state: running, run: run-8, turn count: 8, pending block: id: block-7, operationId: operation-77, runner: local, reason: managed Shell unavailable)",
  );
});

test("collectRunTimeoutDiagnosticsMessage passes pending block diagnostics through", async () => {
  const message = await collectRunTimeoutDiagnosticsMessage({
    headers: {},
    lastState: "running",
    output: { outputPath: (name) => `/tmp/out/${name}` },
    pendingBlock: {
      id: "block-9",
      operationId: "operation-99",
      runnerId: "local",
      reason: "Sandbox unavailable",
    },
    screenshot: async () => undefined,
    sessionUrl: "http://127.0.0.1:43210/api/sessions/session-9",
    timeoutMs: PACKAGED_L5_J5_RUN_WAIT_MS,
  });
  assert.equal(
    message,
    `Timed out after 600000ms waiting for real run completion (last state: running, run: unknown, turn count: unknown, pending block: id: block-9, operationId: operation-99, runner: local, reason: Sandbox unavailable, screenshot: /tmp/out/${PACKAGED_L5_TIMEOUT_SCREENSHOT})`,
  );
});
