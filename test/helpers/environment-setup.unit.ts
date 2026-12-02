// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { createTest } from "../support/tagged/compat.mjs";
import {
  DEFAULT_ENVIRONMENT_SETUP_TIMEOUT_MS,
  environmentSetupBlockedReason,
  J5_ENVIRONMENT_SETUP_TIMEOUT_MS,
  J5_RUN_TIMEOUT_MS,
  J5_TEST_TIMEOUT_MS,
  waitForEnvironmentSetup,
} from "./environment-setup.ts";
import {
  STARTER_BOOTSTRAP_ATTEMPTS,
  STARTER_BOOTSTRAP_COMMAND_TIMEOUT_MS,
  STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS,
} from "../../packages/schema/src/starter-bootstrap-timing.ts";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"],
});

const installing = { state: "installing", message: "Creating the managed Python base environment" };
const ready = { state: "ready", message: "Managed Python base is ready" };
const failed = { state: "failed", message: "Managed Python base installation failed" };

test("a ready Python base opens the gate without waiting", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const read = context.mock.fn(async () => ready);
  assert.deepEqual(await waitForEnvironmentSetup(read), ready);
  assert.equal(read.mock.callCount(), 1);
});

test("an installing Python base is polled every five seconds until ready", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const states = [installing, installing, ready];
  const read = context.mock.fn(async () => states.shift()!);
  const result = waitForEnvironmentSetup(read);
  await setImmediate();
  assert.equal(read.mock.callCount(), 1);
  context.mock.timers.tick(4_999);
  await setImmediate();
  assert.equal(read.mock.callCount(), 1);
  context.mock.timers.tick(1);
  await setImmediate();
  assert.equal(read.mock.callCount(), 2);
  context.mock.timers.tick(5_000);
  assert.deepEqual(await result, ready);
  assert.equal(read.mock.callCount(), 3);
});

test("a failed Python base stops immediately and preserves its diagnostic", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const read = context.mock.fn(async () => failed);
  assert.deepEqual(await waitForEnvironmentSetup(read), failed);
  context.mock.timers.tick(180_000);
  await setImmediate();
  assert.equal(read.mock.callCount(), 1);
});

test("an installation that fails while polling stops before another read", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const states = [installing, failed, ready];
  const read = context.mock.fn(async () => states.shift()!);
  const result = waitForEnvironmentSetup(read);
  await setImmediate();
  context.mock.timers.tick(5_000);
  assert.deepEqual(await result, failed);
  context.mock.timers.tick(180_000);
  await setImmediate();
  assert.equal(read.mock.callCount(), 2);
});

test("an installing Python base stops at the default 180 second deadline without returning ready", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const read = context.mock.fn(async () => installing);
  let settled = false;
  const result = waitForEnvironmentSetup(read).then((setup) => { settled = true; return setup; });
  await setImmediate();
  for (let seconds = 5; seconds < 180; seconds += 5) {
    context.mock.timers.tick(5_000);
    await setImmediate();
  }
  context.mock.timers.tick(4_999);
  await setImmediate();
  assert.equal(settled, false);
  assert.equal(read.mock.callCount(), 36);
  context.mock.timers.tick(1);
  assert.deepEqual(await result, installing);
  context.mock.timers.tick(5_000);
  await setImmediate();
  assert.equal(read.mock.callCount(), 36);
});

test("a GET completing after the deadline cannot return ready", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let finishRead!: (setup: typeof ready) => void;
  const pending = new Promise<typeof ready>((resolve) => { finishRead = resolve; });
  const states = [Promise.resolve(installing), pending];
  const read = context.mock.fn(async () => states.shift()!);
  const result = waitForEnvironmentSetup(read);
  await setImmediate();
  context.mock.timers.tick(5_000);
  await setImmediate();
  context.mock.timers.tick(175_000);
  assert.deepEqual(await result, installing);
  finishRead(ready);
  await setImmediate();
  assert.deepEqual(await result, installing);
  assert.equal(read.mock.callCount(), 2);
});

test("a first GET that never completes still stops at the deadline", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const read = context.mock.fn(() => new Promise<typeof ready>(() => {}));
  const result = waitForEnvironmentSetup(read);
  context.mock.timers.tick(180_000);
  const setup = await result;
  assert.equal(setup.state, "unknown");
  assert.match(setup.message, /No environment setup status received/);
  assert.equal(read.mock.callCount(), 1);
});

test("reader errors remain failures instead of being converted to readiness", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const error = new Error("environment setup request failed");
  const read = context.mock.fn(async () => { throw error; });
  await assert.rejects(waitForEnvironmentSetup(read), error);
  context.mock.timers.tick(180_000);
  await setImmediate();
  assert.equal(read.mock.callCount(), 1);
});

test("a disabled Python base fails its readiness precondition without polling", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const disabled = { state: "disabled", message: "Scientific environments are disabled" };
  const read = context.mock.fn(async () => disabled);
  assert.deepEqual(await waitForEnvironmentSetup(read), disabled);
  assert.equal(read.mock.callCount(), 1);
});

test("a hung GET fails after ten seconds even if the reader ignores its timeout", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let finishRead!: (setup: typeof ready) => void;
  const read = context.mock.fn((_timeoutMs: number) => new Promise<typeof ready>(resolve => { finishRead = resolve; }));
  let settled = false;
  const result = waitForEnvironmentSetup(read).finally(() => { settled = true; });
  const rejected = assert.rejects(result, /request did not complete within 10000 ms/);
  assert.equal(read.mock.calls[0]?.arguments[0], 10_000);
  context.mock.timers.tick(9_999);
  await setImmediate();
  assert.equal(settled, false);
  context.mock.timers.tick(1);
  await rejected;
  finishRead(ready);
  await setImmediate();
  assert.equal(read.mock.callCount(), 1);
});

test("the last GET receives only the remaining total readiness budget", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const budgets: number[] = [];
  const read = async (timeoutMs: number) => { budgets.push(timeoutMs); return installing; };
  const result = waitForEnvironmentSetup(read);
  await setImmediate();
  for (let seconds = 5; seconds <= 175; seconds += 5) {
    context.mock.timers.tick(5_000);
    await setImmediate();
  }
  assert.equal(budgets[0], 10_000);
  assert.equal(budgets.at(-1), 5_000);
  context.mock.timers.tick(5_000);
  assert.deepEqual(await result, installing);
  assert.equal(budgets.length, 36);
});

test("an extended readiness deadline lets a slow retried Python bootstrap become ready after 180 seconds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const read = context.mock.fn(async () => {
    calls += 1;
    return calls >= 41 ? ready : installing;
  });
  const result = waitForEnvironmentSetup(read, { timeoutMs: J5_ENVIRONMENT_SETUP_TIMEOUT_MS });
  await setImmediate();
  for (let seconds = 5; seconds <= 200; seconds += 5) {
    context.mock.timers.tick(5_000);
    await setImmediate();
  }
  assert.deepEqual(await result, ready);
  assert.equal(read.mock.callCount(), 41);
});

test("an explicit short readiness cutoff stops at that deadline instead of 180 seconds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const read = context.mock.fn(async () => installing);
  let settled = false;
  const result = waitForEnvironmentSetup(read, { timeoutMs: 25_000 }).then((setup) => {
    settled = true;
    return setup;
  });
  await setImmediate();
  for (let seconds = 5; seconds < 25; seconds += 5) {
    context.mock.timers.tick(5_000);
    await setImmediate();
  }
  context.mock.timers.tick(4_999);
  await setImmediate();
  assert.equal(settled, false);
  assert.equal(read.mock.callCount(), 5);
  context.mock.timers.tick(1);
  assert.deepEqual(await result, installing);
  context.mock.timers.tick(5_000);
  await setImmediate();
  assert.equal(read.mock.callCount(), 5);
});

test("an extended readiness deadline still stops while installing at the configured deadline", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const read = context.mock.fn(async () => installing);
  let settled = false;
  const result = waitForEnvironmentSetup(read, { timeoutMs: J5_ENVIRONMENT_SETUP_TIMEOUT_MS }).then((setup) => {
    settled = true;
    return setup;
  });
  await setImmediate();
  for (let seconds = 5; seconds < J5_ENVIRONMENT_SETUP_TIMEOUT_MS / 1_000; seconds += 5) {
    context.mock.timers.tick(5_000);
    await setImmediate();
  }
  context.mock.timers.tick(4_999);
  await setImmediate();
  assert.equal(settled, false);
  context.mock.timers.tick(1);
  assert.deepEqual(await result, installing);
  assert.equal(read.mock.callCount(), J5_ENVIRONMENT_SETUP_TIMEOUT_MS / 5_000);
});

test("J5 readiness and total timeouts cover the full three-attempt bootstrap window and run wait", () => {
  assert.equal(DEFAULT_ENVIRONMENT_SETUP_TIMEOUT_MS, 180_000);
  assert.equal(STARTER_BOOTSTRAP_ATTEMPTS, 3);
  assert.equal(STARTER_BOOTSTRAP_COMMAND_TIMEOUT_MS, 180_000);
  assert.ok(STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS > 3 * 180_000,
    "the derived bootstrap window includes all three attempts plus retry backoff");
  assert.ok(J5_ENVIRONMENT_SETUP_TIMEOUT_MS > DEFAULT_ENVIRONMENT_SETUP_TIMEOUT_MS);
  assert.ok(J5_ENVIRONMENT_SETUP_TIMEOUT_MS > STARTER_BOOTSTRAP_WORST_CASE_WINDOW_MS,
    "J5 must wait through the Runner's complete retry budget with margin");
  assert.ok(J5_TEST_TIMEOUT_MS >= J5_ENVIRONMENT_SETUP_TIMEOUT_MS + J5_RUN_TIMEOUT_MS,
    "J5's Playwright timeout must cover readiness plus the real run wait");

  const j5Spec = readFileSync(new URL("../../apps/desktop/e2e-real/journey-real-request.real.spec.ts", import.meta.url), "utf8");
  assert.match(j5Spec, /test\.setTimeout\(J5_TEST_TIMEOUT_MS\)/u);
  assert.match(j5Spec, /waitForEnvironmentSetup\([\s\S]*?\{ timeoutMs: J5_ENVIRONMENT_SETUP_TIMEOUT_MS \}/u,
    "J5 must pass its extended deadline to the readiness helper");
  assert.match(j5Spec, /waitForRunTerminal\([^\n]*J5_RUN_TIMEOUT_MS/u,
    "J5's run wait must use the budget its total timeout was derived from");
});

test("the BLOCKED formatter surfaces retry attempt progress and terminal error details", () => {
  const retrying = {
    state: "installing",
    message: "Creating the managed Python base environment",
    components: {
      conda: {
        retry: { attempt: 2, maxAttempts: 3, lastError: "Download error (7) Could not connect" },
      },
    },
  };
  const reason = environmentSetupBlockedReason(retrying);
  assert.match(reason, /BLOCKED: managed Python base is not ready/u);
  assert.match(reason, /installing/u);
  assert.match(reason, /attempt 2\/3 failed: Download error \(7\) Could not connect/u);

  const included = environmentSetupBlockedReason({
    ...retrying,
    message: "Creating the managed Python base environment (attempt 2/3 failed; retrying): Download error (7) Could not connect",
  });
  assert.equal(included.match(/attempt 2\/3/gu)?.length, 1,
    "a message that already names the attempt is not repeated");

  const failedReason = environmentSetupBlockedReason({
    state: "failed",
    message: "Conda environment setup failed",
    error: "PackagesNotFoundError",
  });
  assert.match(failedReason, /failed: Conda environment setup failed; error: PackagesNotFoundError/u);

  const oversizedReason = environmentSetupBlockedReason({
    state: "failed",
    message: "Conda environment setup failed",
    error: `PackagesNotFoundError ${"x".repeat(800)}`,
  });
  assert.match(oversizedReason, /PackagesNotFoundError/u);
  assert.match(oversizedReason, /…\)$/u);
  assert.ok(oversizedReason.length < 650, `oversized error must be bounded, got ${oversizedReason.length}`);
});
