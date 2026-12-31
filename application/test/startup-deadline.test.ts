// [3175] Pure deadline/generation regression tests for startup/recovery.
//
// The behavioural guarantee: a hung bootstrap promise fails at the deadline
// instead of leaving the loading page on "connecting", and late completion
// from the timed-out attempt is ignored so it cannot clobber a newer retry.
import test from "node:test";
import assert from "node:assert/strict";

import {
  AttemptGuard,
  DeadlineExceededError,
  StartupDeadline,
  withDeadline,
} from "../src/startup-deadline.ts";
import {
  acceptLoadingStage,
  createLoadingStageGate,
  lineToLoadingStage,
  resetLoadingStageGate,
} from "../src/loading-stage.ts";

test("[3175] a hung promise fails at the deadline", async () => {
  const started = Date.now();
  await assert.rejects(
    withDeadline("startup:bootstrapPackaged", 25, new Promise<never>(() => {})),
    (err: unknown) => {
      assert.ok(err instanceof DeadlineExceededError);
      assert.equal(err.label, "startup:bootstrapPackaged");
      assert.equal(err.timeoutMs, 25);
      assert.match(err.message, /startup:bootstrapPackaged timed out after 25ms/);
      return true;
    },
  );
  assert.ok(Date.now() - started >= 15, "the deadline must actually wait for the budget");
});

test("[3175] late completion after the deadline is ignored", async () => {
  let release!: (value: string) => void;
  const hung = new Promise<string>((resolve) => { release = resolve; });
  let continuationRan = false;
  const flow = withDeadline("startup:bootstrapPackaged", 20, hung).then((value) => {
    continuationRan = true;
    return value;
  });

  await assert.rejects(flow, DeadlineExceededError);
  release("late value");
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(continuationRan, false, "late completion must not continue the timed-out caller");
});

test("[3175] late rejection after the deadline is observed, not unhandled", async () => {
  let fail!: (err: Error) => void;
  const hung = new Promise<never>((_resolve, reject) => { fail = reject; });
  await assert.rejects(withDeadline("startup:bootstrapPackaged", 15, hung), DeadlineExceededError);
  fail(new Error("late failure"));
  await new Promise((resolve) => setTimeout(resolve, 15));
});

test("[3175] StartupDeadline shares one overall budget across awaits", async () => {
  let now = 1000;
  const deadline = new StartupDeadline("startup", 100, () => now);
  assert.equal(deadline.remainingMs(), 100);
  assert.equal(deadline.expired(), false);

  now = 1040;
  assert.equal(deadline.remainingMs(), 60);
  assert.equal(deadline.expired(), false);

  now = 1101;
  assert.equal(deadline.remainingMs(), 0);
  assert.equal(deadline.expired(), true);
  await assert.rejects(
    deadline.run("bootstrapPackaged", new Promise<never>(() => {})),
    DeadlineExceededError,
  );
});

test("[3175] AttemptGuard ignores late completion and never clears a retry", () => {
  const guard = new AttemptGuard();
  const first = guard.begin();
  assert.equal(guard.inFlight, true);
  assert.equal(guard.isCurrent(first), true);

  // Deadline retires the generation; in-flight stays set while the failure is
  // being surfaced, so a retry click cannot race the error paint.
  assert.equal(guard.expire(first), true);
  assert.equal(guard.isCurrent(first), false);
  assert.equal(guard.inFlight, true);
  assert.equal(guard.finish(first), true);
  assert.equal(guard.inFlight, false);

  const retry = guard.begin();
  // Late completion/failure of the old attempt must not touch the retry.
  assert.equal(guard.isCurrent(first), false);
  assert.equal(guard.finish(first), false);
  assert.equal(guard.expire(first), false);
  assert.equal(guard.inFlight, true);
  assert.equal(guard.isCurrent(retry), true);

  assert.equal(guard.finish(retry), true);
  assert.equal(guard.inFlight, false);
});

test("[3175] a timed-out bootstrap's late progress line cannot overwrite error/Retry", async () => {
  const gate = createLoadingStageGate();
  const pushed: string[] = [];
  const logs: string[] = [];
  const push = (stage: string, _text?: string): void => {
    if (acceptLoadingStage(gate, stage)) pushed.push(stage);
  };
  const forwardLine = (line: string): void => {
    const next = lineToLoadingStage(line);
    if (next) push(next.stage, next.text);
  };
  const guard = new AttemptGuard();
  const attempt = guard.begin();
  const deadline = new StartupDeadline("startup", 20);
  // Mirrors main.ts guardedStageLog: always log, only forward stages while
  // the attempt is current and its deadline has not expired.
  const guardedLog = (line: string): void => {
    logs.push(line);
    if (!guard.isCurrent(attempt) || deadline.expired()) return;
    forwardLine(line);
  };

  guardedLog("[sd-shell] first run: unpack 10% (1/10 files)");
  await assert.rejects(
    deadline.run("bootstrapPackaged", new Promise<never>(() => {})),
    DeadlineExceededError,
  );
  guard.expire(attempt);
  // surfaceStartupFailure resets the loading page gate, then pushes error.
  resetLoadingStageGate(gate);
  push("error", "启动失败：超时。可点「重试」重新启动。");

  const late = "[sd-shell] first run: unpack 80% (8/10 files)";
  guardedLog(late); // timed-out bootstrap keeps running and logging
  // Even a late line that bypasses the logger is rejected by the terminal gate.
  forwardLine(late);

  assert.deepEqual(pushed, ["unpack", "error"], "late progress must not replace error/Retry");
  assert.ok(logs.includes(late), "shell.log still receives the late bootstrap line");
  assert.equal(gate.errorShown, true);

  // A user retry loads a fresh loading page (showLoading resets the gate).
  resetLoadingStageGate(gate);
  push("connect");
  assert.deepEqual(pushed, ["unpack", "error", "connect"]);
});

test("[3175] slow is not terminal so background-watch updates still reach the page", () => {
  const gate = createLoadingStageGate();
  assert.equal(acceptLoadingStage(gate, "slow"), true);
  assert.equal(acceptLoadingStage(gate, "stack"), true);
  assert.equal(acceptLoadingStage(gate, "error"), true);
  assert.equal(acceptLoadingStage(gate, "adapter"), false, "error remains terminal");
});
