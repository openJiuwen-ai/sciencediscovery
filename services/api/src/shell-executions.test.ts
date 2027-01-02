// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import { RefStore, VersionStore } from "@sciencediscovery/cas";
import { RunnerClient } from "@sciencediscovery/executor";
import { createWorkspaceTools } from "@sciencediscovery/workspace";
import type { AgentShellExecution, ManagedExecution, ShellExecutionRequest, ShellExecutionResult } from "@sciencediscovery/schema";
import { AgentNotifications } from "./agent-notifications.js";
import { NotificationDispatcher } from "./notification-dispatch.js";
import { collectForegroundExecutionDelivery } from "./runs/subagent-foreground-executions.js";
import { ShellExecutions } from "./shell-executions.js";
import type { SessionStore } from "./store.js";
import { ResearchPackageIds, remapRunEvent } from "./research-package-history.js";
import { verifyResearchCopy } from "./research-snapshot-integrity.js";

const owner = { sessionId: "session", agentId: "main" };
const identity = { runnerId: "remote", workspaceId: "workspace", turnId: "original-turn" };
const request = (id: string) => ({ executionId: id } as ShellExecutionRequest);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "api-executions-"));
  const db = new DatabaseSync(":memory:");
  context.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const versions = new VersionStore(root);
  const notices = new AgentNotifications(db, () => false);
  const service = new ShellExecutions(db, versions, notices, 1);
  const ref = await versions.put("agent-state", "committed");
  const result = { exitCode: 0, stdout: "done", stderr: "", workspaceSnapshot: ref } as ShellExecutionResult;
  return { db, versions, notices, service, ref, result };
}

test("historical shell restore round-trips output evidence and passes research copy verification", async (context) => {
  const f = await fixture(context);
  const source: AgentShellExecution = { id: "shell-source", sessionId: "session-source", agentId: "main",
    runnerId: "remote", workspaceId: "workspace-source", turnId: "turn-source", state: "completed",
    queuedAt: "2026-10-20T10:00:00.000Z", finishedAt: "2026-10-20T10:01:00.000Z", accepted: true, provenance: "committed",
    result: { ...f.result, workspaceVersion: f.ref } };
  const ids = new ResearchPackageIds();
  const targetId = ids.id(source.sessionId);
  const mapped = { ...remapRunEvent(source, ids), id: ids.id(source.id) };
  await f.service.restoreHistorical(mapped);
  const restored = await f.service.get(mapped.id, { sessionId: targetId, agentId: "main" });
  assert.equal(restored.result?.stdout, "done");
  assert.equal(restored.result?.workspaceSnapshot, undefined);
  assert.equal(restored.result?.workspaceVersion, undefined);
  const records = (id: string, execution: AgentShellExecution) => ({ sessions: [{ session: { id }, shellExecutions: [execution] }] });
  assert.doesNotThrow(() => verifyResearchCopy(records(source.sessionId, source), records(targetId, restored), ids, new Map([[source.sessionId, targetId]]), "project"));
  assert.deepEqual(f.notices.unread({ sessionId: targetId, agentId: "main" }), [], "restoring evidence does not execute or notify");
});

test("historical shell executions are never reconciled after restoration", async (context) => {
  const f = await fixture(context);
  const source: AgentShellExecution = { ...owner, ...identity, id: "historical", state: "unknown",
    queuedAt: "2026-10-20T10:00:00.000Z", accepted: true, provenance: "unconfirmed" };
  await f.service.restoreHistorical(source);
  const restarted = new ShellExecutions(f.db, f.versions, f.notices);
  context.after(() => restarted.close());
  let calls = 0;
  const handlers = { runner: () => { calls++; throw new Error("historical execution must not contact Runner"); },
    finalize: async (_context: unknown, result: ShellExecutionResult) => result };
  restarted.configureRecovery(handlers);
  await restarted.reconcilePending(undefined, true);
  const record = await restarted.reconcile(source.id, owner, handlers);
  assert.equal(record.state, "cancelled");
  assert.equal(calls, 0);
  assert.equal("historical" in record, false);
});

test("workspace execution_status wait budgets reach the real waiting service", async (context) => {
  const f = await fixture(context);
  const execution: AgentShellExecution = { ...owner, ...identity, id: "completed", state: "completed",
    queuedAt: "2026-10-20T10:00:00.000Z", finishedAt: "2026-10-20T10:01:00.000Z",
    accepted: true, provenance: "committed", result: f.result };
  await f.service.restoreHistorical(execution);
  const unused = async (): Promise<never> => { throw new Error("No process should be started or cancelled"); };
  const tools = createWorkspaceTools(f.versions.dataDir, {
    enabledConnectorIds: [], executePython: unused,
    shellExecutions: {
      start: unused,
      wait: (id, ms, signal) => f.service.wait(id, owner, ms, signal),
      list: () => f.service.list(owner),
      get: (id) => f.service.get(id, owner),
      logs: unused, cancel: unused,
    },
  });
  const status = tools.find((tool) => tool.name === "execution_status");
  assert.ok(status);
  for (const parameters of [{ execution_id: execution.id }, { execution_id: execution.id, wait_ms: 300_000 }]) {
    const result = await status.execute("status", parameters, AbortSignal.timeout(1000));
    assert.notEqual(result.isError, true);
    assert.match(JSON.stringify(result.content), /completed/);
  }
  for (const ms of [-1, 0.5, NaN, Infinity, 300_001]) {
    await assert.rejects(f.service.wait(execution.id, owner, ms), /wait_ms must be between 0 and 300000/);
  }
});

test("accepted background work outlives waiting and publishes a notice only after provenance", async (context) => {
  const f = await fixture(context);
  const finish = deferred<void>(); const observed = deferred<void>(); const publish = deferred<void>();
  let id = ""; let submitted = 0; let cancelled = 0; let logs = 0;
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => { submitted++; id = r.executionId; return { ...owner, id, state: "running", queuedAt: "now" }; },
    getShellExecution: async () => { await finish.promise; return { ...owner, id, state: "completed", queuedAt: "now", result: f.result, version: f.ref }; },
    shellExecutionLogs: async () => { logs++; return { chunks: [{ cursor: 1, stream: "stdout", text: "progress" }], nextCursor: 1 }; },
    cancelShellExecution: async () => { cancelled++; },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, async (executionId, dispatch) => {
    const result = await dispatch(request(executionId));
    observed.resolve(); await publish.promise; return result;
  });
  assert.equal(job.accepted, true); assert.equal(submitted, 1);
  assert.equal((await f.service.wait(job.id, owner, 2)).state, "running");
  for (const ms of [60_000, 120_000, 300_000]) {
    const stoppedWait = new AbortController();
    const waiting = f.service.wait(job.id, owner, ms, stoppedWait.signal);
    stoppedWait.abort();
    assert.equal((await waiting).state, "running", "aborting a long wait leaves the execution running");
  }
  assert.equal(cancelled, 0);
  assert.equal((await f.service.logs(job.id, owner, () => runner)).chunks[0]!.text, "progress");
  assert.equal(logs, 1);
  await assert.rejects(f.service.get(job.id, { ...owner, agentId: "other" }), /not found/);
  await assert.rejects(f.service.cancel(job.id, { ...owner, agentId: "other" }, () => runner), /not found/);
  finish.resolve(); await observed.promise;
  assert.equal((await f.service.get(job.id, owner)).state, "running");
  assert.deepEqual(f.notices.unread(owner), []);
  const completionDeadline = AbortSignal.timeout(1000);
  const longWait = f.service.wait(job.id, owner, 300_000, completionDeadline);
  publish.resolve();
  const result = await longWait;
  assert.equal(completionDeadline.aborted, false, "completion releases the long wait before its deadline");
  assert.equal(result.state, "completed"); assert.equal(result.provenance, "committed");
  assert.equal(result.result?.stdout, "done");
  assert.deepEqual(result.result?.workspaceVersion, {
    runnerId: identity.runnerId, pool: f.ref.pool, objectId: f.ref.digest, size: f.ref.size, mediaType: f.ref.mediaType,
  }, "the rooted envelope receipt is scoped to its Runner even without a result field");
  assert.equal(result.turnId, "original-turn");
  assert.equal(f.notices.unread(owner).length, 1);
  assert.ok(f.service.snapshot(owner.sessionId)[0]!.resultRef);
  assert.equal("result" in f.service.snapshot(owner.sessionId)[0]!, false, "result/log bytes live in State Pool, not catalog JSON");
});

test("a child confirms timed-out foreground waits before completion and only background work wakes it", async (context) => {
  const f = await fixture(context);
  const childOwner = { ...owner, agentId: "subagent:child" };
  const startExecution = async (background: boolean) => {
    const finish = deferred<void>();
    let id = "";
    const runner = {
      startShellExecution: async (input: ShellExecutionRequest) => {
        id = input.executionId;
        return { ...childOwner, id, state: "running", queuedAt: "now" };
      },
      getShellExecution: async () => {
        await finish.promise;
        return { ...childOwner, id, state: "completed", queuedAt: "now", result: f.result, version: f.ref };
      },
    } as unknown as RunnerClient;
    const job = await f.service.start(childOwner, { ...identity, background }, () => runner,
      (executionId, dispatch) => dispatch(request(executionId)));
    return { job, finish };
  };
  const early = await startExecution(false);
  const late = await startExecution(false);
  const background = await startExecution(true);
  const child = { id: "child", contextRef: {}, status: "running" };
  const parent = { status: "running" };
  const store = {
    notifications: f.notices, shellExecutions: f.service,
    getSession: () => ({}), listSubagents: () => [child], listSessionRuns: async () => [parent],
  } as unknown as SessionStore;
  const wakeSources: string[][] = [];
  const dispatcher = new NotificationDispatcher(store, async (batch) => {
    wakeSources.push(batch.notifications.map((notice) => notice.sourceId));
    assert.equal(f.notices.acknowledge(batch), true);
    return { status: "queued" } as Awaited<ReturnType<SessionStore["createSessionRun"]>>;
  }, () => {});
  try {
    assert.equal((await f.service.wait(early.job.id, childOwner, 1)).state, "running");
    early.finish.resolve();
    await f.service.wait(early.job.id, childOwner, 1000);
    assert.deepEqual(f.notices.unread(childOwner).map((notice) => notice.sourceId), [early.job.id]);

    const pending = collectForegroundExecutionDelivery(store, childOwner, AbortSignal.timeout(3000));
    late.finish.resolve();
    const { delivery } = await pending;
    assert.ok(delivery);
    assert.deepEqual(delivery.notifications.map((notice) => notice.sourceId), [early.job.id, late.job.id]);
    assert.equal(f.service.find(background.job.id, childOwner).state, "running");
    assert.equal(f.notices.acknowledge(delivery), true);
    child.status = "completed";
    parent.status = "completed";
    await dispatcher.tick();
    assert.deepEqual(wakeSources, []);

    background.finish.resolve();
    assert.equal((await f.service.wait(background.job.id, childOwner, 1000)).state, "completed");
    await dispatcher.tick();
    await dispatcher.tick();
    assert.deepEqual(wakeSources, [[background.job.id]]);
  } finally {
    for (const execution of [early, late, background]) execution.finish.resolve();
    await Promise.all([early, late, background].map(({ job }) => f.service.wait(job.id, childOwner, 1000)));
  }
});

test("four consecutive Runner status transport failures do not turn accepted work unknown or replay it", async (context) => {
  const f = await fixture(context);
  let id = ""; let submitted = 0; let observations = 0;
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => {
      submitted++; id = r.executionId;
      return { ...owner, id, state: "running", queuedAt: "now" };
    },
    getShellExecution: async () => {
      observations++;
      if (observations <= 4) { throw new TypeError("fetch failed"); }
      return { ...owner, id, state: "completed", queuedAt: "now", result: f.result, version: f.ref };
    },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (executionId, dispatch) => dispatch(request(executionId)));
  const result = await f.service.wait(job.id, owner, 3_000);
  assert.equal(result.state, "completed");
  assert.equal(result.provenance, "committed");
  assert.equal(result.result?.stdout, "done");
  assert.equal(submitted, 1);
  assert.equal(observations, 5);
});

test("a Runner accepted request whose pre-admission failure is deterministic settles failed, not unknown", async (context) => {
  // The Runner accepted the managed request and refused it before launching a
  // process: a terminal `failed` record with `not_started` evidence and no
  // result or workspace version. The API must settle that as committed,
  // because a 503 for the same condition would be indistinguishable from a
  // lost submission and would block the workspace.
  const f = await fixture(context); let submitted = 0;
  const failed = (id: string): ManagedExecution => ({ ...owner, id, state: "failed",
    queuedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z",
    error: "Managed Bash is unavailable: ENOENT", receipt: receipt(),
    evidence: { runnerInstanceId: "original-ledger", runnerBootId: "boot-one", revision: 1,
      processTerminated: true, terminationReason: "not_started" } });
  const runner = {
    startShellExecution: async (input: ShellExecutionRequest) => { submitted++; return failed(input.executionId); },
    getShellExecution: async () => { throw new Error("a terminal submit response must not be observed again"); },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
  const record = await f.service.wait(job.id, owner, 1_000);
  assert.equal(record.state, "failed");
  assert.equal(record.provenance, "committed", "a pre-admission failure is recorded, not left unconfirmed");
  assert.equal(record.error, "Managed Bash is unavailable: ENOENT");
  assert.equal(record.result, undefined, "no execution result is fabricated");
  assert.equal(record.evidence?.terminationReason, "not_started");
  assert.equal(record.startedAt, undefined, "the API must not file a start time for a process that never ran");
  assert.equal(record.observation?.status, "fresh");
  assert.equal(submitted, 1);
  assert.equal(f.notices.unread(owner).length, 1);
});

test("a true submit-outcome-unknown still stays unconfirmed and blocks the workspace", async (context) => {
  // Network failure on the submit call proves nothing about whether the
  // Runner ran the command, so it must not reuse the deterministic-failure
  // path added for a Runner's own pre-admission rejection.
  const f = await fixture(context); let submissions = 0;
  const runner = {
    startShellExecution: async () => { submissions++; throw new TypeError("fetch failed"); },
    getShellExecution: async () => { throw Object.assign(new Error("not found"), { statusCode: 404 }); },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)), recoveryContext);
  const record = await f.service.wait(job.id, owner, 1_000);
  assert.equal(record.state, "unknown");
  assert.equal(record.provenance, "unconfirmed");
  assert.equal(record.observation?.lastError?.code, "SUBMIT_OUTCOME_UNKNOWN");
  // The same workspace stays blocked; the unknown work is never resubmitted.
  await assert.rejects(f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)), recoveryContext),
    { code: "ORIGINAL_EXECUTION_UNCONFIRMED" });
  assert.equal(submissions, 1);
});

test("an accepted execution the Runner refuses to hand over before any result settles failed, not unknown", async (context) => {
  // #998: the 4th #978 reproduction is accepted=true, where the Runner answers
  // the hand-over read with 401 "Execution not found for this Agent" before any
  // result reaches the API. Nothing there is retryable and there is no result to
  // wait for: leaving it unknown kept the tool call silent and the run in
  // "running" until the idle watchdog.
  for (const status of [401, 403, 404] as const) {
    const f = await fixture(context);
    let id = "";
    const runner = {
      startShellExecution: async (r: ShellExecutionRequest) => {
        id = r.executionId;
        return { ...owner, id, state: "running", queuedAt: "now" };
      },
      // The Runner never hands the finished execution over: the follow poll
      // answers 401/403/404 and no result is captured.
      getShellExecution: async () => {
        throw Object.assign(new Error("Execution not found for this Agent"), { statusCode: status });
      },
    } as unknown as RunnerClient;
    const job = await f.service.start(owner, identity, () => runner, (executionId, dispatch) => dispatch(request(executionId)));
    const record = await f.service.wait(job.id, owner, 1_000);
    assert.equal(record.accepted, true, `${status}: the Runner had accepted the command`);
    assert.equal(record.state, "failed", `${status}: it must reach a terminal state`);
    assert.equal(record.provenance, "committed", `${status}: the outcome is recorded, not left unconfirmed`);
    assert.equal(record.finalization, "committed", `${status}: finalization is not left pending`);
    assert.equal(record.finishedAt !== undefined, true, `${status}: a terminal record`);
    assert.match(record.error ?? "", /would not return its result/, `${status}: the error says the result was unreadable`);
    assert.match(record.error ?? "", /inspect the workspace/, `${status}: the error says what to do instead of retrying`);
    assert.equal(record.observation?.lastError?.retryable, false, `${status}: not retried`);
    assert.equal(f.notices.unread(owner).length, 1, `${status}: the failure is visible to the caller`);
  }
});

test("a Runner refusal after the result was captured keeps the captured result, not an unreadable failure", async (context) => {
  // Once existingResult has pinned the bytes, a later 401/403/404 is a failed
  // provenance finalization, not an unreadable result: the completed command
  // must stay recoverable and the captured bytes must survive reconciliation.
  for (const status of [401, 403, 404] as const) {
    const f = await fixture(context);
    let id = "";
    const runner = {
      health: async () => ({ runnerInstanceId: "original-ledger", runnerBootId: "boot-one", capabilities: { executionRecoveryVersion: 1 } }),
      startShellExecution: async (r: ShellExecutionRequest) => {
        id = r.executionId;
        return { ...owner, id, state: "running", queuedAt: "now", receipt: receipt(1) };
      },
      getShellExecution: async () => recoveredTerminal(id, f),
    } as unknown as RunnerClient;
    const job = await f.service.start(owner, identity, () => runner, async (executionId, dispatch) => {
      await dispatch(request(executionId)); // pins the result via existingResult
      throw Object.assign(new Error("Execution not found for this Agent"), { statusCode: status });
    }, recoveryContext);
    const record = await f.service.wait(job.id, owner, 1_000);
    assert.equal(record.state, "unknown", `${status}: a captured result is not an unreadable failure`);
    assert.equal(record.provenance, "unconfirmed", `${status}: the captured result is not committed as a loss`);
    assert.equal(record.finalization, "failed", `${status}: finalization failed and stays recoverable`);
    assert.doesNotMatch(record.error ?? "", /would not return its result/, `${status}: a completed command is not reported unreadable`);

    // reconcile re-runs the finalizer on the same pinned bytes.
    let finalized: ShellExecutionResult | undefined;
    const recovered = await f.service.reconcile(job.id, owner, {
      runner: () => runner,
      finalize: async (_context: unknown, result: ShellExecutionResult) => { finalized = result; return result; },
    });
    assert.equal(recovered.state, "completed", `${status}: reconciliation completes with the captured result`);
    assert.equal(finalized?.stdout, "done", `${status}: the pinned result bytes are re-used`);
  }
});

test("a Runner 4xx rejection on submission settles failed, not unknown, and the error is visible", async (context) => {
  // #978: the Runner answered the submit call with a definite 4xx (e.g. 401
  // "Execution not found for this Agent"). The command never ran, so this is a
  // terminal failure with a visible error, not an unknown outcome that leaves
  // the tool call and the run stuck in "running".
  for (const [message, status] of [["Runner request failed (401)", 401], ["Execution not found for this Agent", 404]] as const) {
    const f = await fixture(context);
    let submissions = 0;
    const runner = {
      startShellExecution: async () => { submissions++; throw Object.assign(new Error(message), { statusCode: status }); },
      getShellExecution: async () => { throw new Error("a rejected submission must not be observed again"); },
    } as unknown as RunnerClient;
    const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)), recoveryContext);
    const record = await f.service.wait(job.id, owner, 1_000);
    assert.equal(record.state, "failed", `${status}: a rejected submission is a failure`);
    assert.equal(record.provenance, "committed", `${status}: the rejection is recorded, not left unconfirmed`);
    assert.equal(record.accepted, false, `${status}: never accepted`);
    assert.equal(record.result, undefined, `${status}: no execution result is fabricated`);
    assert.equal(record.startedAt, undefined, `${status}: no start time for a command that never ran`);
    assert.equal(record.finishedAt !== undefined, true, `${status}: a terminal record`);
    assert.match(record.error ?? "", /command was not run/, `${status}: the error says the command did not run`);
    assert.equal(record.observation?.lastError?.retryable, false, `${status}: a 4xx rejection is not retried`);
    assert.equal(submissions, 1);
    assert.equal(f.notices.unread(owner).length, 1, `${status}: a completion notice makes the failure visible`);
    // The workspace is no longer blocked: the outcome is settled, not unknown.
    await assert.doesNotReject(f.service.start(owner, identity, () => runner,
      (id, dispatch) => dispatch(request(id)), recoveryContext));
  }
});

test("a successful Runner observation clears the consecutive transport failure count", async (context) => {
  const f = await fixture(context);
  const waits: number[] = [];
  const service = new ShellExecutions(f.db, f.versions, f.notices, 200, async (ms) => { waits.push(ms); });
  let id = ""; let observations = 0; let submitted = 0;
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => {
      submitted++;
      id = r.executionId;
      return { ...owner, id, state: "running", queuedAt: "now" };
    },
    getShellExecution: async () => {
      observations++;
      if (observations <= 4 || (observations >= 6 && observations <= 9)) { throw new TypeError("fetch failed"); }
      if (observations === 5) { return { ...owner, id, state: "running", queuedAt: "now" }; }
      return { ...owner, id, state: "completed", queuedAt: "now", result: f.result, version: f.ref };
    },
  } as unknown as RunnerClient;
  const job = await service.start(owner, identity, () => runner, (executionId, dispatch) => dispatch(request(executionId)));
  const result = await service.wait(job.id, owner, 3_000);
  assert.equal(result.state, "completed");
  assert.equal(result.provenance, "committed");
  assert.equal(submitted, 1);
  assert.equal(observations, 10);
  assert.deepEqual(waits, [200, 200, 400, 800, 1_600, 200, 200, 400, 800, 1_600],
    "one exponential wait follows each failure, and a successful observation resets the delay");
});

test("retryable Runner status errors include wrapped transport, timeouts, disconnects and gateway HTTP responses", async (context) => {
  const failures: Array<[string, Error]> = [
    ["wrapped fetch failure", new Error("status observation failed", { cause: new TypeError("fetch failed") })],
    ["abort", Object.assign(new Error("This operation was aborted"), { name: "AbortError" })],
    ["timeout", Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })],
    ["disconnected Runner", new Error("Remote runner is not connected")],
    ["gateway 502", Object.assign(new Error("Bad Gateway"), { statusCode: 502 })],
    ["gateway 503", new Error("Runner request failed (503)")],
    ["gateway 504", Object.assign(new Error("Gateway Timeout"), { statusCode: 504 })],
    ["nested socket reset", new Error("status observation failed", { cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }) })],
    ["undici timeout", new Error("status observation failed", { cause: Object.assign(new Error("socket closed"), { code: "UND_ERR_CONNECT_TIMEOUT" }) })],
  ];
  for (const [label, failure] of failures) {
    const f = await fixture(context);
    let id = ""; let submitted = 0; let observations = 0;
    const runner = {
      startShellExecution: async (r: ShellExecutionRequest) => {
        submitted++; id = r.executionId;
        return { ...owner, id, state: "running", queuedAt: "now" };
      },
      getShellExecution: async () => {
        observations++;
        if (observations === 1) { throw failure; }
        return { ...owner, id, state: "completed", queuedAt: "now", result: f.result, version: f.ref };
      },
    } as unknown as RunnerClient;
    const job = await f.service.start(owner, identity, () => runner, (executionId, dispatch) => dispatch(request(executionId)));
    const result = await f.service.wait(job.id, owner, 1_000);
    assert.equal(result.state, "completed", label);
    assert.equal(result.provenance, "committed", label);
    assert.equal(submitted, 1, label);
    assert.equal(observations, 2, label);
  }
});

test("HTTP 500 status is not retried even when its message resembles a transport failure", async (context) => {
  const f = await fixture(context);
  let observations = 0; let submitted = 0;
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => {
      submitted++;
      return { ...owner, id: r.executionId, state: "running", queuedAt: "now" };
    },
    getShellExecution: async () => {
      observations++;
      throw Object.assign(new Error("fetch failed"), { statusCode: 500 });
    },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (executionId, dispatch) => dispatch(request(executionId)));
  const result = await f.service.wait(job.id, owner, 1_000);
  assert.equal(result.state, "unknown");
  assert.equal(result.provenance, "unconfirmed");
  assert.equal(submitted, 1);
  assert.equal(observations, 1);
});

test("five consecutive Runner status failures remain unconfirmed without replaying accepted work", async (context) => {
  const f = await fixture(context);
  let submitted = 0; let observations = 0;
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => {
      submitted++;
      return { ...owner, id: r.executionId, state: "running", queuedAt: "now" };
    },
    getShellExecution: async () => {
      observations++;
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }) });
    },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (executionId, dispatch) => dispatch(request(executionId)));
  const result = await f.service.wait(job.id, owner, 1_000);
  assert.equal(result.state, "unknown");
  assert.equal(result.provenance, "unconfirmed");
  assert.match(result.error!, /Runner status remained unavailable after 5 consecutive attempts/);
  assert.match(result.error!, /ECONNRESET/);
  assert.equal(submitted, 1);
  assert.equal(observations, 5);
});

test("explicit cancellation retains committed result and stopped Agent inbox without waking it", async (context) => {
  const f = await fixture(context); const finish = deferred<void>(); let id = ""; let reported = "";
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => { id = r.executionId; return { ...owner, id, state: "running", queuedAt: "now" }; },
    getShellExecution: async () => { await finish.promise; return { ...owner, id, state: "cancelled", queuedAt: "now", result: { ...f.result, exitCode: -1 }, version: f.ref }; },
    cancelShellExecution: async () => { finish.resolve(); return { ...owner, id, state: "running", queuedAt: "now" }; },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, async (id, dispatch, status) => {
    const result = await dispatch(request(id)); reported = status(); return result;
  });
  f.notices.createTimer(owner, { dueAt: Date.now() + 60_000, message: "reminder", executionId: job.id });
  f.notices.stopAgent(owner);
  await f.service.cancel(job.id, owner, () => runner);
  const result = await f.service.wait(job.id, owner, 1000);
  assert.equal(result.state, "cancelled"); assert.equal(reported, "cancelled");
  assert.equal(result.provenance, "committed");
  assert.equal(f.notices.prepareDelivery(owner), undefined);
  assert.equal(f.notices.unread(owner).length, 1);
  assert.equal(f.notices.timers(owner)[0]!.state, "cancelled");
});

test("child timeout during Runner acceptance cancels only the accepted child command and waits for its receipt", async context => {
  const f = await fixture(context);
  const child = { ...owner, agentId: "subagent:test" };
  const controller = new AbortController();
  const entering = deferred<void>(), accept = deferred<void>(), stop = deferred<void>();
  let id = "";
  const runner = {
    startShellExecution: async (request: ShellExecutionRequest) => {
      id = request.executionId;
      entering.resolve();
      await accept.promise;
      return { ...child, id, state: "running", queuedAt: "now" };
    },
    cancelShellExecution: async (target: string, scope: typeof owner) => {
      assert.equal(target, id);
      assert.deepEqual(scope, child);
      stop.resolve();
    },
    getShellExecution: async () => {
      await stop.promise;
      return { ...child, id, state: "cancelled", queuedAt: "now", result: f.result, version: f.ref };
    },
  } as unknown as RunnerClient;
  const started = f.service.start(child, { ...identity, ownerSignal: controller.signal }, () => runner,
    async (executionId, dispatch) => dispatch(request(executionId)));
  await entering.promise;
  controller.abort();
  accept.resolve();
  const job = await started;
  assert.equal((await f.service.wait(job.id, child, 1000)).state, "cancelled");
  assert.deepEqual(f.service.list(owner), []);
});

test("cancelling an unconfirmed execution settles it instead of blocking the workspace forever", async (context) => {
  // #1012: the record was left `unknown` by a failed commit, the workspace guard
  // then refused every new command in it, and `cancel` only forwarded to the
  // Runner — which no longer held the execution, so the request never answered
  // and the project delete waited behind it until the adapter deadline.
  const f = await fixture(context);
  let cancelled = 0;
  const runner = {
    startShellExecution: async () => { throw new TypeError("fetch failed"); },
    cancelShellExecution: async () => { cancelled++; throw Object.assign(new Error("Execution not found for this Agent"), { statusCode: 404 }); },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
  assert.equal(job.state, "unknown", "the lost submission is still unconfirmed");

  const settled = await f.service.cancel(job.id, owner, () => runner);
  assert.equal(cancelled, 1, "the Runner is still asked to cancel");
  assert.equal(settled.state, "cancelled", "the local record reaches a terminal state anyway");
  assert.equal(settled.provenance, "unconfirmed", "the outcome was never confirmed and the record says so");
  assert.equal(settled.finalization, "committed");
  assert.equal(settled.finishedAt !== undefined, true);
  assert.match(settled.error ?? "", /Cancelled before the Runner confirmed the outcome/);

  // The workspace is usable again: the guard no longer finds an unknown record.
  let submissions = 0;
  const healthy = {
    startShellExecution: async (r: ShellExecutionRequest) => { submissions++; return { ...owner, id: r.executionId, state: "running", queuedAt: "now" }; },
  } as unknown as RunnerClient;
  await assert.doesNotReject(f.service.start(owner, identity, () => healthy, (id, dispatch) => dispatch(request(id))));
  assert.equal(submissions, 1, "a cancelled unknown no longer blocks new work");
});

test("a failed result commit keeps its code/cause and safe reason and settles through status guidance plus cancel", async (context) => {
  const f = await fixture(context);
  let id = "";
  let submissions = 0;
  const runner = {
    health: async () => ({ runnerInstanceId: "original-ledger", runnerBootId: "boot-one", capabilities: { executionRecoveryVersion: 1 } }),
    startShellExecution: async (r: ShellExecutionRequest) => {
      submissions++;
      id = r.executionId;
      return { ...owner, id, state: "running", queuedAt: "now", receipt: receipt(1) };
    },
    getShellExecution: async () => recoveredTerminal(id, f),
    cancelShellExecution: async () => { throw Object.assign(new Error("Execution not found for this Agent"), { statusCode: 404 }); },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, async (executionId, dispatch) => {
    await dispatch(request(executionId));
    throw Object.assign(new Error("disk full while committing result SENTINEL_SECRET_XYZ"), { code: "EIO" });
  }, recoveryContext);
  const failed = await f.service.wait(job.id, owner, 1000);
  assert.equal(failed.state, "unknown");
  assert.equal(failed.observation?.lastError?.code, "PROVENANCE_COMMIT_FAILED");
  assert.equal(failed.observation?.lastError?.cause, "EIO");
  assert.match(failed.observation?.lastError?.message ?? "", /Existing execution result could not be committed/);
  assert.match(failed.observation?.lastError?.message ?? "", /EIO/);
  assert.match(failed.error ?? "", /Existing execution result could not be committed/);
  assert.doesNotMatch(JSON.stringify(failed), /disk full|SENTINEL_SECRET_XYZ/,
    "arbitrary finalizer messages never reach the record");

  // A new command in the same workspace is blocked, and the refusal names the
  // underlying code/reason and the explicit cancel next step.
  const startInWorkspace = () => f.service.start(owner, identity, () => runner,
    (executionId, dispatch) => dispatch(request(executionId)), recoveryContext);
  const blocked = await startInWorkspace().then(
    () => assert.fail("unexpected success"),
    (error: Error) => error,
  );
  assert.equal((blocked as Error & { code?: string }).code, "ORIGINAL_EXECUTION_UNCONFIRMED");
  assert.match(blocked.message, /PROVENANCE_COMMIT_FAILED\/EIO/);
  assert.match(blocked.message, /Existing execution result could not be committed/);
  assert.doesNotMatch(blocked.message, /disk full|SENTINEL_SECRET_XYZ/);
  assert.match(blocked.message, /execution_cancel\(execution_id=/);
  assert.equal(submissions, 1);

  // Deterministic commit failure cannot be confirmed by re-synchronization:
  // reconcile stays unknown, keeps the safe reason, and stops retrying.
  const handlers = { runner: () => runner, finalize: async () => {
    throw Object.assign(new Error("storage offline SENTINEL_SECRET_XYZ"), { code: "ESTORAGE" });
  } };
  let record = failed;
  for (let attempt = 0; attempt < 6; attempt++) record = await f.service.reconcile(job.id, owner, handlers);
  assert.equal(record.state, "unknown");
  assert.equal(record.provenance, "unconfirmed");
  assert.equal(record.observation?.lastError?.retryable, false);
  assert.equal(record.observation?.lastError?.cause, "ESTORAGE");
  assert.match(record.observation?.lastError?.message ?? "", /Existing execution result could not be committed/);
  assert.match(record.observation?.lastError?.message ?? "", /ESTORAGE/);
  assert.match(record.error ?? "", /Retrying the commit stopped after 5 attempts/);
  assert.doesNotMatch(JSON.stringify(record), /storage offline|SENTINEL_SECRET_XYZ/);

  // The model-visible status carries the code/reason and the explicit next step.
  const tools = createWorkspaceTools(f.versions.dataDir, {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    shellExecutions: {
      start: async () => { throw new Error("unused"); },
      wait: (executionId, ms, signal) => f.service.wait(executionId, owner, ms, signal),
      list: () => f.service.list(owner),
      get: (executionId) => f.service.get(executionId, owner),
      logs: async () => { throw new Error("unused"); },
      cancel: (executionId) => f.service.cancel(executionId, owner, () => runner),
    },
  });
  const status = await tools.find((tool) => tool.name === "execution_status")!.execute("status", { execution_id: job.id, wait_ms: 0 });
  const statusView = JSON.parse(status.content[0]!.text) as Record<string, unknown>;
  assert.equal(statusView.state, "unknown");
  assert.equal(statusView.errorCode, "PROVENANCE_COMMIT_FAILED");
  assert.equal(statusView.errorCause, "ESTORAGE");
  assert.match(String(statusView.error), /Existing execution result could not be committed/);
  assert.match(String(statusView.error), /ESTORAGE/);
  assert.doesNotMatch(String(statusView.error), /storage offline|SENTINEL_SECRET_XYZ/);
  assert.match(String(statusView.instruction), new RegExp(`execution_cancel\\(execution_id="${job.id}"\\)`));

  // Explicit cancel converges the unknown record to a terminal state, retaining
  // the underlying failure code and safe reason; new work is then accepted.
  const cancelled = await tools.find((tool) => tool.name === "execution_cancel")!.execute("cancel", { execution_id: job.id });
  const cancelledView = JSON.parse(cancelled.content[0]!.text) as Record<string, unknown>;
  assert.equal(cancelledView.state, "cancelled");
  assert.equal(cancelledView.errorCode, "PROVENANCE_COMMIT_FAILED");
  assert.equal(cancelledView.errorCause, "ESTORAGE");
  assert.match(String(cancelledView.error), /Cancelled before the Runner confirmed/);
  assert.match(String(cancelledView.error), /ESTORAGE/);
  assert.doesNotMatch(String(cancelledView.error), /storage offline|SENTINEL_SECRET_XYZ/);

  let nextId = "";
  const nextRunner = {
    health: async () => ({ runnerInstanceId: "original-ledger", runnerBootId: "boot-one" }),
    startShellExecution: async (r: ShellExecutionRequest) => {
      nextId = r.executionId;
      return { ...owner, id: r.executionId, state: "running", queuedAt: "now", receipt: receipt(1) };
    },
    getShellExecution: async () => recoveredTerminal(nextId, f),
  } as unknown as RunnerClient;
  const next = await f.service.start(owner, identity, () => nextRunner,
    (executionId, dispatch) => dispatch(request(executionId)), recoveryContext);
  assert.notEqual(next.state, "unknown", next.error ?? "missing error");
  assert.equal((await f.service.wait(next.id, owner, 1000)).state, "completed");
});

test("external workspace executions without snapshots commit live and reconcile without locking the workspace", async (context) => {
  const externalRoot = "/Users/example/project";
  const requestFor = (id: string) => ({ ...request(id), workspaceRoot: externalRoot, workspaceExternalRoot: externalRoot } as ShellExecutionRequest);
  const contextFor = (executionId: string) => ({ ...recoveryContext(executionId), workspaceRoot: externalRoot, workspaceExternalRoot: externalRoot });
  for (const mode of ["live", "reconcile"] as const) {
    for (const files of [
      { createdFiles: [] as string[], modifiedFiles: [] as string[] },
      { createdFiles: ["analysis.txt"], modifiedFiles: ["data.csv"] },
    ]) {
      const f = await fixture(context);
      let id = "";
      let submissions = 0;
      const result = { ...f.result, ...files, workspaceSnapshot: undefined } as ShellExecutionResult;
      const runner = {
        health: async () => ({ runnerInstanceId: "original-ledger", runnerBootId: "boot-one", capabilities: { executionRecoveryVersion: 1 } }),
        startShellExecution: async (request: ShellExecutionRequest) => {
          submissions++;
          id = request.executionId;
          if (mode === "reconcile") throw new TypeError("fetch failed");
          return { ...owner, id, state: "running", queuedAt: "now", receipt: receipt(1) };
        },
        getShellExecution: async () => recoveredTerminal(id, f, "completed", result),
        cancelShellExecution: async () => undefined,
      } as unknown as RunnerClient;
      const started = await f.service.start(owner, identity, () => runner,
        async (executionId, dispatch) => dispatch(requestFor(executionId)), contextFor);
      let settled = started;
      if (mode === "reconcile") {
        assert.equal(started.state, "unknown", "the lost submission response is unconfirmed first");
        settled = await f.service.reconcile(started.id, owner, {
          runner: () => runner,
          finalize: async (_context, candidate) => candidate,
        });
      } else {
        settled = await f.service.wait(started.id, owner, 1000);
      }
      assert.equal(settled.state, "completed", `${mode}: ${settled.error ?? "missing error"}`);
      assert.equal(settled.provenance, "committed");
      assert.deepEqual(settled.result?.createdFiles, files.createdFiles);
      assert.deepEqual(settled.result?.modifiedFiles, files.modifiedFiles);
      assert.equal(settled.result?.workspaceSnapshot, undefined, "external results have no snapshot");
      assert.equal(submissions, 1);

      let nextId = "";
      const nextRunner = {
        health: async () => ({ runnerInstanceId: "original-ledger", runnerBootId: "boot-one" }),
        startShellExecution: async (request: ShellExecutionRequest) => {
          nextId = request.executionId;
          return { ...owner, id: request.executionId, state: "running", queuedAt: "now", receipt: receipt(1) };
        },
        getShellExecution: async () => recoveredTerminal(nextId, f, "completed", result),
      } as unknown as RunnerClient;
      const next = await f.service.start(owner, identity, () => nextRunner,
        async (executionId, dispatch) => dispatch(requestFor(executionId)), contextFor);
      assert.notEqual(next.state, "unknown", `${mode}: subsequent external start must not be blocked`);
      assert.equal((await f.service.wait(next.id, owner, 1000)).state, "completed");
    }
  }
});

test("a suppressed cancel settles an unconfirmed execution without leaving a wake notice", async (context) => {
  const f = await fixture(context);
  const runner = {
    startShellExecution: async () => { throw new TypeError("fetch failed"); },
    cancelShellExecution: async () => { throw Object.assign(new Error("Execution not found"), { statusCode: 404 }); },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
  assert.equal(job.state, "unknown");
  const settled = await f.service.cancel(job.id, owner, () => runner, { suppressNotice: true });
  assert.equal(settled.state, "cancelled");
  assert.deepEqual(f.notices.unread(owner), [], "no completion notice remains for an explicit stop");
});

test("a cancelled unconfirmed execution is not reopened by the recovery scan", async (context) => {
  // The settlement only holds if the scan leaves it alone: `scanPending` used to
  // select anything whose provenance was not `committed`, so the next tick
  // reopened a cancelled record as `unknown` and the workspace blocked again.
  const f = await fixture(context);
  const runner = {
    startShellExecution: async () => { throw new TypeError("fetch failed"); },
    cancelShellExecution: async () => { throw Object.assign(new Error("Execution not found"), { statusCode: 404 }); },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)), recoveryContext);
  const settled = await f.service.cancel(job.id, owner, () => runner);
  assert.equal(settled.state, "cancelled");

  f.service.configureRecovery({ runner: () => runner, finalize: async (_context: unknown, result: ShellExecutionResult) => result });
  await f.service.reconcilePending(undefined, true);
  const after = await f.service.get(job.id, owner);
  assert.equal(after.state, "cancelled", "a settled record is not reopened");
  assert.equal(after.provenance, "unconfirmed");
  assert.equal(after.finalization, "committed");
  assert.equal(after.finishedAt, settled.finishedAt);
  assert.equal(after.observation?.lastError?.code, settled.observation?.lastError?.code);

  // A context-carrying submission is the shape the workspace guard checks.
  let submissions = 0;
  const healthy = {
    startShellExecution: async (r: ShellExecutionRequest) => { submissions++; return { ...owner, id: r.executionId, state: "running", queuedAt: "now" }; },
  } as unknown as RunnerClient;
  await assert.doesNotReject(f.service.start(owner, identity, () => healthy, (id, dispatch) => dispatch(request(id)), recoveryContext));
  assert.equal(submissions, 1, "the workspace accepts work after the cancel and a full scan");
});

test("an explicit status read does not reopen a cancelled record", async (context) => {
  // `agent-run/workspace-bindings.ts` reconciles before every `get`/`wait`, and a
  // settled cancel is deliberately `provenance: "unconfirmed"`, so reading the status
  // the guard recommends used to push the record back to `unknown` — #1012 again, this
  // time through the one action the guard's own message asks for.
  const f = await fixture(context);
  const runner = {
    startShellExecution: async () => { throw new TypeError("fetch failed"); },
    cancelShellExecution: async () => { throw Object.assign(new Error("Execution not found"), { statusCode: 404 }); },
    getShellExecution: async () => { throw Object.assign(new Error("Execution not found"), { statusCode: 404 }); },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)), recoveryContext);
  const settled = await f.service.cancel(job.id, owner, () => runner);
  assert.equal(settled.state, "cancelled");

  const after = await f.service.reconcile(job.id, owner,
    { runner: () => runner, finalize: async (_context: unknown, result: ShellExecutionResult) => result });
  assert.equal(after.state, "cancelled", "a status read leaves the settlement alone");
  assert.equal(after.provenance, "unconfirmed");
  assert.equal(after.finalization, "committed");
  assert.equal(after.finishedAt, settled.finishedAt);
  assert.equal(after.observation?.lastError?.code, settled.observation?.lastError?.code);

  let submissions = 0;
  const healthy = {
    startShellExecution: async (r: ShellExecutionRequest) => { submissions++; return { ...owner, id: r.executionId, state: "running", queuedAt: "now" }; },
  } as unknown as RunnerClient;
  await assert.doesNotReject(f.service.start(owner, identity, () => healthy, (id, dispatch) => dispatch(request(id)), recoveryContext));
  assert.equal(submissions, 1, "the workspace accepts work after the status read");
});

test("a concurrent observer write during cancel does not fail the settlement", async (context) => {
  // `reconcile` runs before every `execution_status` / `wait`, and each of those
  // rewrites an `unknown` record, so the settlement's revision CAS can lose. The
  // cancel is idempotent, so it must re-read and settle rather than answering 500
  // with nothing settled — the guard's own message tells the agent to poll the
  // status, so this overlap is the normal shape of the #1012 flow.
  const f = await fixture(context);
  const started: { id: string }[] = [];
  const runner = {
    startShellExecution: async () => { throw new TypeError("fetch failed"); },
    getShellExecution: async () => { throw Object.assign(new Error("Execution not found"), { statusCode: 404 }); },
    cancelShellExecution: async () => {
      // An observer write lands while the cancel request is in flight.
      await f.service.reconcile(started[0]!.id, owner,
        { runner: () => runner, finalize: async (_context: unknown, result: ShellExecutionResult) => result });
      throw Object.assign(new Error("Execution not found"), { statusCode: 404 });
    },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)), recoveryContext);
  started.push(job);
  assert.equal(job.state, "unknown");
  const before = await f.service.get(job.id, owner);

  const settled = await f.service.cancel(job.id, owner, () => runner);
  assert.ok((settled.observation?.failureCount ?? 0) > (before.observation?.failureCount ?? 0),
    "the observer really rewrote the record mid-cancel");
  assert.equal(settled.state, "cancelled", "the cancel still settles instead of rejecting");
  assert.equal(settled.provenance, "unconfirmed");
  assert.equal(settled.finalization, "committed");
  assert.equal(settled.finishedAt !== undefined, true);

  let submissions = 0;
  const healthy = {
    startShellExecution: async (r: ShellExecutionRequest) => { submissions++; return { ...owner, id: r.executionId, state: "running", queuedAt: "now" }; },
  } as unknown as RunnerClient;
  await assert.doesNotReject(f.service.start(owner, identity, () => healthy, (id, dispatch) => dispatch(request(id)), recoveryContext));
  assert.equal(submissions, 1, "the workspace accepts work after the racing cancel");
});

test("a confirmed-running execution still reports a failed cancel", async (context) => {
  // The best-effort path is only for an outcome nobody can read. A Runner that
  // refuses to cancel work it knows about must keep failing loudly.
  const f = await fixture(context);
  const runner = {
    cancelShellExecution: async () => { throw Object.assign(new Error("Runner refused"), { statusCode: 500 }); },
    getShellExecution: async () => new Promise(() => undefined),
    startShellExecution: async (r: ShellExecutionRequest) => ({ ...owner, id: r.executionId, state: "running", queuedAt: "now" }),
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, async (id, dispatch) => dispatch(request(id)));
  await assert.rejects(f.service.cancel(job.id, owner, () => runner), /Runner refused/);
});

test("lost submission and API restart are unknown, never command replay", async (context) => {
  const f = await fixture(context); let submitted = 0;
  const runner = { startShellExecution: async () => { submitted++; throw new Error("lost response"); } } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
  assert.equal(job.state, "unknown"); assert.equal(job.accepted, false);
  await f.service.wait(job.id, owner, 100);
  assert.equal(submitted, 1);
  const pending = { ...job, id: "pending", state: "running", accepted: true, provenance: "pending" };
  f.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run("pending", owner.sessionId, owner.agentId, JSON.stringify(pending));
  const restarted = new ShellExecutions(f.db, f.versions, f.notices);
  assert.equal((await restarted.get("pending", owner)).state, "unknown");
  assert.match((await restarted.get("pending", owner)).error!, /not replayed/);
  assert.equal(submitted, 1);
});

test("uncommitted Runner result or mismatched identity cannot publish successful completion", async (context) => {
  const f = await fixture(context);
  for (const mismatch of [false, true]) {
    let id = ""; let observations = 0;
    const runner = {
      startShellExecution: async (r: ShellExecutionRequest) => { id = r.executionId; return { ...owner, id, state: "running", queuedAt: "now" }; },
      getShellExecution: async () => {
        observations++;
        return { ...owner, id, agentId: mismatch ? "foreign" : owner.agentId, state: "completed",
          queuedAt: "now", result: f.result } as ManagedExecution;
      },
    } as unknown as RunnerClient;
    const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
    const result = await f.service.wait(job.id, owner, 1000);
    assert.equal(result.state, "unknown"); assert.equal(result.provenance, "unconfirmed");
    assert.equal(result.result, undefined);
    assert.equal(observations, 1, "identity or missing provenance is not a retryable status-query failure");
  }
});

test("cancellation before process admission records a terminal outcome without fabricating a snapshot", async (context) => {
  const f = await fixture(context);
  const runner = { startShellExecution: async (r: ShellExecutionRequest) => ({
    ...owner, id: r.executionId, state: "cancelled", queuedAt: "now", error: "Cancelled before admission",
  }) } as unknown as RunnerClient;
  let recorded = false;
  const job = await f.service.start(owner, identity, () => runner, async (id, dispatch, status) => {
    try { return await dispatch(request(id)); }
    catch (error) { assert.equal(status(), "cancelled"); recorded = true; throw error; }
  });
  const result = await f.service.wait(job.id, owner, 1000);
  assert.equal(recorded, true);
  assert.equal(result.state, "cancelled"); assert.equal(result.provenance, "committed");
  assert.equal(result.result, undefined); assert.equal(result.runnerVersionId, undefined);
  assert.equal(f.notices.unread(owner).length, 1);
});

test("remote execution observations keep Runner receipts outside the API CAS closure, including saved results", async (context) => {
  const f = await fixture(context);
  const remote = new VersionStore(join(f.versions.dataDir, "remote"));
  const workspace = await remote.putRecord("WorkspaceTree", { entries: [] });
  const version = await remote.putRecord("WorkspaceExecution", { workspace, executionId: "remote-job" });
  const runner = { startShellExecution: async (r: ShellExecutionRequest) => ({
    ...owner, id: r.executionId, state: "completed", queuedAt: "now",
    result: { ...f.result, workspaceSnapshot: workspace, workspaceVersion: version }, version,
  }) } as unknown as RunnerClient;
  let submissions = 0;
  const job = await f.service.start(owner, identity, () => runner, async (id, dispatch) => {
    submissions++;
    const result = await dispatch(request(id));
    assert.deepEqual(result.workspaceVersion, version, "provenance receives the original Runner receipt");
    return result;
  });
  const completed = await f.service.wait(job.id, owner, 1000);
  assert.equal(completed.state, "completed");
  const restarted = new ShellExecutions(f.db, f.versions, f.notices);
  const refs = await RefStore.open(f.versions);
  context.after(() => refs.close());
  for (const [index, result] of [completed, await restarted.get(job.id, owner)].entries()) {
    // Tool observations/actions/events all discover embedded ObjectRefs in the same way.
    const observation = await f.versions.putRecord("ToolObservation", { details: result });
    await refs.commit(f.versions, `observations/${index}`, null, observation);
    assert.equal(result.result?.stdout, "done");
    assert.equal(result.runnerVersionId, version.digest);
    assert.deepEqual(result.result?.workspaceVersion, {
      runnerId: identity.runnerId, pool: version.pool, objectId: version.digest, size: version.size, mediaType: version.mediaType,
    });
  }
  await assert.rejects(f.versions.readState(version), { code: "ENOENT" }, "remote objects were not silently copied");
  const notice = f.notices.prepareDelivery(owner)!;
  f.notices.acknowledge(notice);
  await restarted.wait(job.id, owner, 0);
  assert.equal(f.notices.prepareDelivery(owner), undefined);
  assert.equal(submissions, 1, "status inspection and restart never dispatch a second command");
});

test("local execution results retain strong snapshot dependencies and reject missing local objects", async (context) => {
  const f = await fixture(context);
  const version = await f.versions.putRecord("WorkspaceExecution", {});
  const runner = { startShellExecution: async (r: ShellExecutionRequest) => ({
    ...owner, id: r.executionId, state: "completed", queuedAt: "now", result: f.result, version,
  }) } as unknown as RunnerClient;
  const job = await f.service.start(owner, { ...identity, runnerId: "local" }, () => runner, (id, dispatch) => dispatch(request(id)));
  const result = await f.service.wait(job.id, owner, 1000);
  assert.deepEqual(result.result?.workspaceVersion, version);
  const observation = await f.versions.putRecord("ToolObservation", { details: result });
  await f.versions.validateClosure(observation);
  await rm(f.versions.objectPath(version));
  await assert.rejects(f.versions.validateClosure(observation), { code: "ENOENT" });
});

// Recovery fixtures deliberately cannot submit through the finalizer.
const recoveryContext = (executionId: string) => ({
  ...owner, ...identity, executionId, code: "echo done", workspaceRoot: "/workspace",
  permissionEpoch: { id: "epoch", sessionId: owner.sessionId, networkPolicy: "none",
    createdAt: "2026-01-01T00:00:00.000Z", environmentRevisionId: "shell", mounts: [], reason: "fixture", secretRefs: [] },
} as import("@sciencediscovery/provenance").ShellExecutionContext);
const receipt = (revision = 1) => ({ runnerInstanceId: "original-ledger", runnerBootId: "boot-one",
  revision, requestDigest: "sha256:request", acceptedAt: "2026-01-01T00:00:00.000Z" });
function recoveredTerminal(id: string, f: Awaited<ReturnType<typeof fixture>>, state: "completed" | "failed" = "completed",
  result: ShellExecutionResult = f.result): ManagedExecution {
  return { ...owner, id, state, queuedAt: "now", receipt: receipt(3), result, version: f.ref,
    evidence: { runnerInstanceId: "original-ledger", runnerBootId: "boot-one", revision: 3,
      processTerminated: true, terminationReason: "exited", resultDigest: "sha256:result", workspaceVersionDigest: f.ref.digest } };
}
async function lostAck(f: Awaited<ReturnType<typeof fixture>>, lookup: (id: string) => Promise<ManagedExecution>, workspaceId = identity.workspaceId) {
  let submissions = 0;
  const runner = {
    health: async () => ({ runnerInstanceId: "original-ledger", runnerBootId: "boot-one", capabilities: { executionRecoveryVersion: 1 } }),
    startShellExecution: async () => { submissions++; throw new TypeError("fetch failed"); },
    getShellExecution: lookup,
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, { ...identity, workspaceId }, () => runner, (id, dispatch) => dispatch(request(id)), recoveryContext);
  await f.service.wait(job.id, owner, 1000);
  return { job, runner, submissions: () => submissions };
}

test("lost accepted response is recovered with one POST and one finalization under 100 concurrent inspections", async context => {
  const f = await fixture(context); const release = deferred<void>(); let queries = 0; let commits = 0;
  const lost = await lostAck(f, async id => { queries++; await release.promise; return recoveredTerminal(id, f); });
  assert.equal(lost.job.state, "unknown"); assert.equal(lost.job.finishedAt, undefined);
  assert.equal(f.notices.unread(owner).length, 0, "an observation failure is not a completion notice");
  const handlers = { runner: () => lost.runner, finalize: async (_context: unknown, result: ShellExecutionResult) => { commits++; return result; } };
  const reads = Array.from({ length: 100 }, () => f.service.reconcile(lost.job.id, owner, handlers));
  release.resolve(); await Promise.all(reads);
  const final = await f.service.get(lost.job.id, owner);
  assert.equal(final.id, lost.job.id); assert.equal(final.state, "completed"); assert.equal(final.provenance, "committed");
  assert.equal(final.result?.stdout, "done"); assert.equal(final.observation?.status, "fresh");
  assert.equal(queries, 1); assert.equal(commits, 1); assert.equal(lost.submissions(), 1);
  assert.equal(f.notices.unread(owner).length, 1);
  assert.equal("recoveryContext" in final, false); assert.equal("candidateResultRef" in final, false);
  assert.equal("recoveryContext" in f.service.snapshot(owner.sessionId)[0]!, false);
  await f.service.reconcile(lost.job.id, owner, handlers);
  assert.equal(commits, 1); assert.equal(queries, 1);
});

test("status resolver preserves the durable finalizer and lease instead of adopting a modern result directly", async context => {
  const f = await fixture(context);
  const release = deferred<void>();
  let queries = 0; let commits = 0;
  const lost = await lostAck(f, async id => { queries++; await release.promise; return recoveredTerminal(id, f); });
  const handlers = { runner: () => lost.runner, finalize: async (_: unknown, result: ShellExecutionResult) => { commits++; return result; } };
  const observer = new ShellExecutions(f.db, f.versions, f.notices);
  const status = f.service.reconcile(lost.job.id, owner, handlers, () => lost.runner);
  const competingStatus = observer.reconcile(lost.job.id, owner, handlers, () => lost.runner);
  release.resolve();
  await Promise.all([status, competingStatus]);
  const result = await f.service.wait(lost.job.id, owner, 0, undefined, () => lost.runner);
  assert.equal(result.id, lost.job.id);
  assert.equal(result.state, "completed");
  assert.equal(result.provenance, "committed");
  assert.equal(queries, 1);
  assert.equal(commits, 1, "modern results must pass through the durable provenance finalizer");
  assert.equal(lost.submissions(), 1);
});

test("fifth status failure remains recoverable and rejoins the same running execution", async context => {
  const f = await fixture(context); let submits = 0; let queries = 0; let reconnect = false;
  const runner = {
    health: async () => ({ runnerInstanceId: "original-ledger" }),
    startShellExecution: async (input: ShellExecutionRequest) => { submits++; return { ...owner, id: input.executionId, state: "running", queuedAt: "now", receipt: receipt() }; },
    getShellExecution: async (id: string) => { queries++; if (!reconnect) { throw new TypeError("fetch failed"); } return recoveredTerminal(id, f); },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)), recoveryContext);
  assert.equal((await f.service.wait(job.id, owner, 1000)).state, "unknown");
  assert.equal(queries, 5); reconnect = true;
  const final = await f.service.reconcile(job.id, owner, { runner: () => runner, finalize: async (_, result) => result });
  assert.equal(final.state, "completed"); assert.equal(final.observation?.failureCount, 0); assert.equal(submits, 1); assert.equal(queries, 6);
});

test("API recreation rebuilds finalization from durable original context without calling the old closure", async context => {
  const f = await fixture(context); const lost = await lostAck(f, async id => recoveredTerminal(id, f));
  const restarted = new ShellExecutions(f.db, f.versions, f.notices);
  let restoredContext: unknown;
  const recovered = await restarted.reconcile(lost.job.id, owner, {
    runner: () => lost.runner, finalize: async (original, result) => { restoredContext = original; return result; },
  });
  assert.deepEqual(restoredContext, recoveryContext(lost.job.id));
  assert.equal(recovered.turnId, identity.turnId); assert.equal(recovered.state, "completed"); assert.equal(lost.submissions(), 1);
  assert.equal(f.notices.unread(owner).length, 1);
});

test("configured startup reconciliation automatically completes a durable interrupted intent", async context => {
  const f = await fixture(context); const lost = await lostAck(f, async id => recoveredTerminal(id, f));
  const restarted = new ShellExecutions(f.db, f.versions, f.notices); context.after(() => restarted.close());
  restarted.configureRecovery({ runner: () => lost.runner, finalize: async (_, result) => result });
  assert.equal((await restarted.wait(lost.job.id, owner, 1000)).state, "completed");
  assert.equal(lost.submissions(), 1);
});

test("404 and revoked authorization block recovery without a new submission", async context => {
  for (const [status, code] of [[404, "EXECUTION_NOT_FOUND"], [401, "AUTHORIZATION_REVOKED"], [403, "AUTHORIZATION_REVOKED"]] as const) {
    const f = await fixture(context); let queries = 0;
    const lost = await lostAck(f, async () => { queries++; throw Object.assign(new Error("sensitive server body token=secret"), { statusCode: status }); });
    const record = await f.service.reconcile(lost.job.id, owner, { runner: () => lost.runner, finalize: async () => { throw new Error("must not finalize"); } });
    assert.equal(record.state, "unknown"); assert.equal(record.observation?.lastError?.code, code);
    assert.equal(record.observation?.lastError?.retryable, false); assert.equal(record.observation?.nextRetryAt, undefined);
    assert.doesNotMatch(JSON.stringify(record), /secret/); assert.equal(queries, 1); assert.equal(lost.submissions(), 1);
  }
});

test("recovery rejects another owner or replaced Runner identity without publishing its result", async context => {
  for (const mismatch of ["owner", "instance", "no-evidence", "revision"] as const) {
    const f = await fixture(context);
    const lost = await lostAck(f, async id => {
      const value = recoveredTerminal(id, f);
      if (mismatch === "owner") { value.agentId = "foreign"; }
      if (mismatch === "instance") { value.receipt!.runnerInstanceId = "replacement-ledger"; }
      if (mismatch === "no-evidence") { delete value.evidence; }
      if (mismatch === "revision") { value.evidence!.revision = 2; }
      return value;
    });
    let finalized = false;
    const result = await f.service.reconcile(lost.job.id, owner, { runner: () => lost.runner, finalize: async (_, result) => { finalized = true; return result; } });
    assert.equal(result.state, "unknown", mismatch); assert.equal(result.result, undefined, mismatch); assert.equal(finalized, false, mismatch);
    assert.equal(lost.submissions(), 1); assert.equal(f.notices.unread(owner).length, 0);
    await assert.rejects(f.service.reconcile(lost.job.id, { ...owner, agentId: "someone-else" }), /not found/);
  }
});

test("Runner restart with no supervisor preserves unknown and never fabricates failure or resume eligibility", async context => {
  const f = await fixture(context);
  const lost = await lostAck(f, async id => ({ ...owner, id, state: "unknown", queuedAt: "now", receipt: receipt(2), error: "process state unverified" }));
  const result = await f.service.reconcile(lost.job.id, owner, { runner: () => lost.runner, finalize: async () => { throw new Error("must not finalize"); } });
  assert.equal(result.state, "unknown"); assert.equal(result.observation?.lastError?.code, "PROCESS_STATE_UNVERIFIABLE");
  assert.equal(result.evidence?.processTerminated, undefined); assert.equal(result.finishedAt, undefined); assert.equal(lost.submissions(), 1);
});

test("failed finalization retries pinned bytes across restart despite later Runner clock conversion", async context => {
  const f = await fixture(context); let reads = 0;
  const lost = await lostAck(f, async id => ({ ...recoveredTerminal(id, f),
    result: { ...f.result, startedAt: `2026-01-01T00:00:0${++reads}.000Z` } }));
  let first: ShellExecutionResult | undefined;
  const interrupted = await f.service.reconcile(lost.job.id, owner, { runner: () => lost.runner, finalize: async (_, result) => { first = result; throw new Error("storage unavailable"); } });
  assert.equal(interrupted.finalization, "failed"); assert.equal(interrupted.state, "unknown");
  const restarted = new ShellExecutions(f.db, f.versions, f.notices);
  const final = await restarted.reconcile(lost.job.id, owner, { runner: () => lost.runner, finalize: async (_, result) => { assert.deepEqual(result, first); return result; } });
  assert.equal(final.state, "completed"); assert.equal(lost.submissions(), 1); assert.equal(reads, 2);
});

test("a failing provenance commit stops being retried and stops rewriting the record", async context => {
  // #1018: the record was rescheduled every few seconds forever, and each retry
  // rewrote the ledger. An export revision hashes that ledger, so the session
  // became permanently un-exportable. The outcome still must not settle by
  // itself — that needs an explicit cancel — but the churn has to end.
  const f = await fixture(context);
  const lost = await lostAck(f, async id => recoveredTerminal(id, f));
  const handlers = { runner: () => lost.runner,
    finalize: async () => { throw new Error("storage unavailable"); } };
  let record = await f.service.reconcile(lost.job.id, owner, handlers);
  assert.equal(record.finalization, "failed");
  assert.equal(record.state, "unknown");
  assert.equal(record.observation?.lastError?.retryable, true, "the first attempts still retry");

  const before = JSON.stringify(record.observation);
  // Keep forcing reconciliation; the retry budget has to run out.
  for (let round = 0; round < 12; round += 1) {
    record = await f.service.reconcile(lost.job.id, owner, handlers);
  }
  assert.equal(record.observation?.lastError?.retryable, false, "retrying stopped");
  assert.equal(record.observation?.nextRetryAt, undefined, "nothing schedules another attempt");
  assert.match(record.observation?.lastError?.message ?? "", /Retrying the commit stopped after 5 attempts/);
  assert.equal(record.state, "unknown", "the outcome stays unconfirmed until someone cancels it");
  assert.notEqual(JSON.stringify(record.observation), before);
});

test("a failing authoritative-failure commit is bounded too, not just an existing result", async context => {
  // The other provenance commit in this file: a terminal failure with no result goes
  // through `finalizeFailure`, so it pins `candidateFailure` and never a
  // `candidateResultRef`. The budget used to require the result ref, so `observed()`
  // reopened this record on every attempt, `failureCount` never left 1 and the loop ran
  // forever — the #1018 churn, through the second commit shape.
  const f = await fixture(context);
  const lost = await lostAck(f, async id => ({ ...owner, id, state: "failed", queuedAt: "now", receipt: receipt(2),
    finishedAt: "2026-01-01T00:00:01.000Z", error: "Admission denied",
    evidence: { runnerInstanceId: "original-ledger", runnerBootId: "boot-one", revision: 2, processTerminated: true, terminationReason: "not_started" } }));
  let attempts = 0;
  let during: unknown;
  const handlers = { runner: () => lost.runner, finalize: async (_: unknown, result: ShellExecutionResult) => result,
    finalizeFailure: async () => {
      attempts += 1;
      if (attempts === 2) during = f.service.revisionSnapshot(owner.sessionId);
      throw new Error("audit storage unavailable");
    } };
  let record = await f.service.reconcile(lost.job.id, owner, handlers);
  assert.equal(record.finalization, "failed");
  assert.equal(record.observation?.lastError?.retryable, true, "the first attempts still retry");
  const blocked = f.service.revisionSnapshot(owner.sessionId);

  for (let round = 0; round < 12; round += 1) {
    record = await f.service.reconcile(lost.job.id, owner, handlers);
  }
  assert.deepEqual(during, blocked, "a retry of the failure commit does not reopen the record");
  assert.equal(record.observation?.lastError?.retryable, false, "retrying stopped");
  assert.equal(record.observation?.nextRetryAt, undefined, "nothing schedules another attempt");
  assert.match(record.observation?.lastError?.message ?? "", /Retrying the commit stopped after 5 attempts/);
  assert.equal(record.state, "unknown", "the outcome stays unconfirmed until someone cancels it");
  assert.equal(record.provenance, "unconfirmed");
  // The explanation has to be in the field a client renders. `observation` is not read
  // by the panel, so a stop described only there is invisible to the user.
  assert.match(f.service.list(owner)[0]?.error ?? "", /Retrying the commit stopped after 5 attempts/);
  assert.equal(f.service.list(owner)[0]?.finalization, "failed");
});

test("RESULT_NOT_COMMITTED terminal observation is non-retryable and stops background churn", async context => {
  const f = await fixture(context);
  let queries = 0;
  const lost = await lostAck(f, async id => {
    queries += 1;
    const value = recoveredTerminal(id, f);
    value.evidence = { ...value.evidence!, workspaceVersionDigest: "sha256:different" };
    return value;
  });
  let finalized = 0;
  const handlers = { runner: () => lost.runner,
    finalize: async (_: unknown, result: ShellExecutionResult) => { finalized += 1; return result; } };
  const record = await f.service.reconcile(lost.job.id, owner, handlers);
  assert.equal(record.state, "unknown");
  assert.equal(record.provenance, "unconfirmed");
  assert.equal(record.finalization, "failed");
  assert.equal(record.observation?.lastError?.code, "RESULT_NOT_COMMITTED");
  assert.equal(record.observation?.lastError?.retryable, false);
  assert.equal(record.observation?.nextRetryAt, undefined);
  assert.equal(record.observation?.failureCount, 1);
  assert.equal(finalized, 0);
  assert.equal(lost.submissions(), 1);
  assert.equal(queries, 1);

  // Startup installs recovery and performs one forced recheck; regular
  // background scans afterwards must neither contact the Runner nor write.
  f.service.configureRecovery(handlers);
  context.after(() => f.service.close());
  await f.service.reconcilePending();
  const queriesAfterStartup = queries;
  const writesAfterStartup = f.db.prepare("SELECT total_changes() AS changes").get()!.changes;
  await f.service.reconcilePending();
  assert.equal(queries, queriesAfterStartup, "a normal scan makes no Runner request");
  assert.equal(f.db.prepare("SELECT total_changes() AS changes").get()!.changes, writesAfterStartup,
    "a normal scan writes nothing");
  assert.equal(finalized, 0);
});

test("unpinned retryable terminal commit failures count to the limit and halt without blocking a later commit", async context => {
  const f = await fixture(context);
  const lost = await lostAck(f, async id => ({ ...owner, id, state: "failed", queuedAt: "now", receipt: receipt(2),
    finishedAt: "2026-01-01T00:00:01.000Z", error: "Admission denied",
    evidence: { runnerInstanceId: "original-ledger", runnerBootId: "boot-one", revision: 2, processTerminated: true, terminationReason: "not_started" } }));
  // No finalizeFailure handler: commitFailure throws before pinning candidateFailure,
  // so only the terminal failed-finalization guard can preserve failureCount.
  const handlers = { runner: () => lost.runner,
    finalize: async (_: unknown, result: ShellExecutionResult) => result };
  let record = await f.service.reconcile(lost.job.id, owner, handlers);
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    if (attempt > 1) record = await f.service.reconcile(lost.job.id, owner, handlers);
    assert.equal(record.observation?.failureCount, attempt, `failureCount at attempt ${attempt}`);
    assert.equal(record.observation?.lastError?.code, "PROVENANCE_COMMIT_FAILED");
    assert.equal(record.state, "unknown");
    assert.equal(record.provenance, "unconfirmed");
    assert.equal(record.finalization, "failed");
    if (attempt < 5) {
      assert.equal(record.observation?.lastError?.retryable, true);
      assert.notEqual(record.observation?.nextRetryAt, undefined);
    } else {
      assert.equal(record.observation?.lastError?.retryable, false);
      assert.equal(record.observation?.nextRetryAt, undefined);
      assert.match(record.observation?.lastError?.message ?? "", /Retrying the commit stopped after 5 attempts/);
    }
  }
  const committed = await f.service.reconcile(lost.job.id, owner, {
    ...handlers, finalizeFailure: async () => undefined });
  assert.equal(committed.state, "failed");
  assert.equal(committed.provenance, "committed");
  assert.equal(committed.finalization, "committed");
  assert.equal(committed.error, "Admission denied");
  assert.equal(lost.submissions(), 1);
});

test("the export projection holds its blocked value while a commit retry is in flight", async context => {
  // #1018 review F2: `observed()` used to reopen the record as `running` for the
  // duration of every attempt, so a preview sampled mid-retry still saw a moving
  // revision. The package carries `state`, so the projection must not move.
  //
  // Attempt 1 fails the commit on purpose, so the second call is a genuine retry
  // of a pinned commit. The read happens while that retry is blocked inside
  // `finalize` — signalled from inside it, not after a tick — so nothing races.
  const f = await fixture(context);
  const lost = await lostAck(f, async id => recoveredTerminal(id, f));
  const entered = deferred<void>();
  const gate = deferred<void>();
  let attempts = 0;
  const handlers = { runner: () => lost.runner,
    finalize: async (_context: unknown, result: ShellExecutionResult) => {
      attempts += 1;
      if (attempts === 1) throw new Error("storage unavailable");
      entered.resolve();
      await gate.promise;
      return result;
    } };
  await f.service.reconcile(lost.job.id, owner, handlers).catch(() => undefined);
  const before = f.service.revisionSnapshot(owner.sessionId);
  assert.equal(before[0]?.state, "unknown");
  assert.equal(before[0]?.finalization, "failed");

  const inFlight = f.service.reconcile(lost.job.id, owner, handlers).catch(() => undefined);
  await entered.promise;
  assert.deepEqual(f.service.revisionSnapshot(owner.sessionId), before,
    "a preview read during the attempt sees the same blocked record");

  gate.resolve();
  await inFlight;
  assert.equal((await f.service.get(lost.job.id, owner)).state, "completed",
    "and the retry still commits once the storage problem clears");
});

test("the export revision projection ignores retry bookkeeping", async context => {
  // The projection is what the revision hashes: two records that differ only in
  // `nextRetryAt` / `failureCount` must project identically, or a stuck retry
  // keeps the revision moving.
  const f = await fixture(context);
  const lost = await lostAck(f, async id => recoveredTerminal(id, f));
  const handlers = { runner: () => lost.runner, finalize: async () => { throw new Error("storage unavailable"); } };
  await f.service.reconcile(lost.job.id, owner, handlers);
  const first = f.service.revisionSnapshot(owner.sessionId);
  const record = await f.service.get(lost.job.id, owner);
  assert.equal(first.length, 1);
  assert.deepEqual(Object.keys(first[0]!).sort(),
    ["accepted", "error", "finalization", "finishedAt", "id", "provenance", "resultRef", "startedAt", "state"]);
  assert.equal(first[0]!.state, "unknown");
  assert.equal(first[0]!.error, "PROVENANCE_COMMIT_FAILED");

  // Same record, one more retry: the projection is unchanged.
  await f.service.reconcile(lost.job.id, owner, handlers);
  assert.deepEqual(f.service.revisionSnapshot(owner.sessionId), first);
  assert.equal(record.id, first[0]!.id);
});

test("provenance conflict is a non-retryable block and background scans never re-finalize it", async context => {
  const f = await fixture(context); let finalizeAttempts = 0;
  const lost = await lostAck(f, async id => recoveredTerminal(id, f));
  const conflict = Object.assign(new Error("EXECUTION_RESULT_CONFLICT: existing result digest differs"),
    { code: "EXECUTION_RESULT_CONFLICT" });
  const handlers = { runner: () => lost.runner,
    finalize: async (_: unknown, result: ShellExecutionResult) => { finalizeAttempts++; throw conflict; } };
  const record = await f.service.reconcile(lost.job.id, owner, handlers);
  assert.equal(record.state, "unknown"); assert.equal(record.provenance, "unconfirmed");
  assert.equal(record.observation?.lastError?.code, "EXECUTION_RESULT_CONFLICT");
  assert.equal(record.observation?.lastError?.retryable, false);
  assert.equal(record.observation?.nextRetryAt, undefined);
  assert.equal(record.observation?.lastError?.message, "Runner execution result conflict", "a conflict is persisted as the fixed safe string");
  assert.equal(record.error, "Runner execution result conflict");
  assert.doesNotMatch(JSON.stringify(record), /digest differs/, "the raw conflict message is not persisted");
  assert.equal(finalizeAttempts, 1); assert.equal(lost.submissions(), 1);
  assert.equal(f.notices.unread(owner).length, 0, "a conflict is not a completion notice");
  f.service.configureRecovery(handlers); context.after(() => f.service.close());
  // configureRecovery already kicks off the restart-level force scan; await it
  // without issuing another force request (which would coalesce into the same
  // scan and re-check the record a second time).
  await f.service.reconcilePending();
  assert.equal(finalizeAttempts, 2, "a restart-level force scan re-checks the record once");
  assert.equal((await f.service.get(lost.job.id, owner)).observation?.lastError?.retryable, false);
  await f.service.reconcilePending();
  assert.equal(finalizeAttempts, 2, "background scans must not re-finalize a non-retryable conflict");
  assert.equal(lost.submissions(), 1);
});

test("the observation guard pins a committed digest: a changed result digest on the same version is a non-retryable conflict", async context => {
  const f = await fixture(context);
  let changedDigest = false;
  const lookup = async (id: string) => {
    const value = recoveredTerminal(id, f);
    if (changedDigest) {
      value.result = { ...f.result, stdout: "different bytes" };
      value.evidence = { ...value.evidence!, resultDigest: "sha256:changed" };
    }
    return value;
  };
  const lost = await lostAck(f, lookup);
  let finalizeAttempts = 0;
  const handlers = { runner: () => lost.runner,
    finalize: async (_: unknown, result: ShellExecutionResult) => { finalizeAttempts++; throw new Error("storage unavailable"); } };
  const interrupted = await f.service.reconcile(lost.job.id, owner, handlers);
  assert.equal(interrupted.state, "unknown"); assert.equal(interrupted.finalization, "failed");
  assert.equal(finalizeAttempts, 1);
  changedDigest = true;
  const record = await f.service.reconcile(lost.job.id, owner, handlers);
  assert.equal(record.observation?.lastError?.code, "EXECUTION_ID_CONFLICT");
  assert.equal(record.observation?.lastError?.retryable, false);
  assert.equal(record.observation?.nextRetryAt, undefined);
  assert.equal(finalizeAttempts, 1, "the changed digest must never reach the finalizer");
  assert.equal(lost.submissions(), 1, "a digest conflict must not re-dispatch");
  assert.equal(record.result, undefined);
  assert.equal(f.notices.unread(owner).length, 0);
});

test("a legacy unknown record without recovery context blocks new work and is never cleared or resubmitted", async context => {
  const f = await fixture(context);
  const legacy = { ...owner, ...identity, id: "legacy-unknown", state: "unknown", queuedAt: "2026-01-01T00:00:00.000Z",
    accepted: true, provenance: "unconfirmed", dispatchPhase: "accepted", finalization: "pending",
    error: "API restarted before finalization; no recovery context", observation: { status: "stale", failureCount: 0 } };
  f.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run(legacy.id, owner.sessionId, owner.agentId, JSON.stringify(legacy));
  let submissions = 0;
  const runner = { startShellExecution: async () => { submissions++; throw new Error("must not submit"); } } as unknown as RunnerClient;
  const startInWorkspace = () => f.service.start(owner, identity, () => runner, async (id, dispatch) => dispatch(request(id)), recoveryContext);
  await assert.rejects(startInWorkspace(), { code: "ORIGINAL_EXECUTION_UNCONFIRMED" });
  const message = await startInWorkspace().then(
    () => "unexpected success",
    (error: Error) => error.message,
  );
  assert.match(message, /no recovery context/, "the legacy limit must be named");
  assert.match(message, /separate workspace/, "the error must name the safe independent-work path");
  assert.match(message, /not a generally safe way to re-run/, "switching workspaces must not be presented as a safe bypass");
  assert.equal(submissions, 0, "no replacement command is submitted while the outcome is unconfirmed");
  const record = await f.service.get(legacy.id, owner);
  assert.equal(record.state, "unknown"); assert.equal(record.provenance, "unconfirmed");
  assert.equal(record.finishedAt, undefined, "the legacy record is not fabricated as completed");
  // New work in an isolated workspace is not blocked.
  let isolatedSubmissions = 0;
  const isolatedRunner = { startShellExecution: async (r: ShellExecutionRequest) => {
    isolatedSubmissions++; return { ...owner, id: r.executionId, state: "completed", queuedAt: "now", result: f.result, version: f.ref };
  } } as unknown as RunnerClient;
  const isolated = await f.service.start(owner, { ...identity, workspaceId: "other-workspace" }, () => isolatedRunner,
    async (id, dispatch) => dispatch(request(id)), recoveryContext);
  assert.equal((await f.service.wait(isolated.id, owner, 1000)).state, "completed");
  assert.equal(isolatedSubmissions, 1);
});

test("an unknown record that still has recovery context blocks new work with a generic message", async context => {
  const f = await fixture(context);
  const contextFor = recoveryContext("recoverable-unknown");
  const recoverable = { ...owner, ...identity, id: "recoverable-unknown", state: "unknown", queuedAt: "2026-01-01T00:00:00.000Z",
    accepted: true, provenance: "unconfirmed", dispatchPhase: "accepted", finalization: "pending",
    recoveryContext: contextFor, expectedRunnerInstanceId: "original-ledger", receipt: receipt(),
    observation: { status: "stale", failureCount: 0 } };
  f.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run(recoverable.id, owner.sessionId, owner.agentId, JSON.stringify(recoverable));
  let submissions = 0;
  const runner = { startShellExecution: async () => { submissions++; throw new Error("must not submit"); } } as unknown as RunnerClient;
  const startInWorkspace = () => f.service.start(owner, identity, () => runner, async (id, dispatch) => dispatch(request(id)), recoveryContext);
  await assert.rejects(startInWorkspace(), { code: "ORIGINAL_EXECUTION_UNCONFIRMED" });
  const message = await startInWorkspace().then(
    () => "unexpected success",
    (error: Error) => error.message,
  );
  assert.match(message, /unconfirmed outcome/, "the generic reason must be shown");
  assert.doesNotMatch(message, /no recovery context/, "a recoverable record must not be described as lacking recovery context");
  assert.equal(submissions, 0);
});

test("remote Runner error text never reaches execution records or logs", async context => {
  // A real HTTP mock Runner whose error bodies carry an allowlisted code and a
  // sensitive sentinel. The RunnerClient sanitizes the message; the API record
  // must not contain the sentinel anywhere.
  const sentinel = "SENTINEL_SECRET_XYZ";
  let mode: "conflict" | "digest" | "unavailable" = "conflict";
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    if (mode === "conflict") {
      response.statusCode = 409;
      response.end(JSON.stringify({ code: "EXECUTION_RESULT_CONFLICT", error: `${sentinel} forged conflict` }));
    } else if (mode === "digest") {
      response.statusCode = 409;
      response.end(JSON.stringify({ code: "RESULT_DIGEST_MISMATCH", error: `${sentinel} forged digest` }));
    } else {
      response.statusCode = 503;
      response.end(JSON.stringify({ error: `${sentinel} forged unavailable` }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new RunnerClient(`http://127.0.0.1:${address.port}`, "fixture-token");
  const f = await fixture(context);
  const seeded = (id: string) => ({ ...owner, ...identity, id, state: "unknown", queuedAt: "now",
    accepted: true, provenance: "unconfirmed", dispatchPhase: "accepted", finalization: "pending",
    recoveryContext: recoveryContext(id), expectedRunnerInstanceId: "original-ledger", receipt: receipt(),
    observation: { status: "stale", failureCount: 0 } });
  f.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run("conflict-id", owner.sessionId, owner.agentId, JSON.stringify(seeded("conflict-id")));
  f.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run("digest-id", owner.sessionId, owner.agentId, JSON.stringify(seeded("digest-id")));
  f.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run("unavailable-id", owner.sessionId, owner.agentId, JSON.stringify(seeded("unavailable-id")));
  const handlers = { runner: () => client, finalize: async () => { throw new Error("must not finalize"); } };
  const conflict = await f.service.reconcile("conflict-id", owner, handlers);
  assert.equal(conflict.observation?.lastError?.code, "EXECUTION_RESULT_CONFLICT");
  assert.equal(conflict.observation?.lastError?.retryable, false);
  assert.doesNotMatch(conflict.error ?? "", /SENTINEL/, "the forged message must not reach execution.error");
  assert.doesNotMatch(conflict.observation?.lastError?.message ?? "", /SENTINEL/, "the forged message must not reach lastError.message");
  assert.equal(conflict.observation?.lastError?.message, "Runner execution result conflict", "an allowlisted code maps to a fixed safe message");
  mode = "digest";
  const digest = await f.service.reconcile("digest-id", owner, handlers);
  assert.equal(digest.observation?.lastError?.code, "RESULT_DIGEST_MISMATCH");
  assert.equal(digest.observation?.lastError?.retryable, false, "a digest mismatch is a permanent conflict");
  assert.doesNotMatch(digest.error ?? "", /SENTINEL/, "a forged digest mismatch must not reach execution.error");
  assert.doesNotMatch(digest.observation?.lastError?.message ?? "", /SENTINEL/, "a forged digest mismatch must not reach lastError.message");
  assert.equal(digest.observation?.lastError?.message, "Runner execution result digest mismatch", "a digest mismatch maps to a fixed safe message");
  mode = "unavailable";
  const unavailable = await f.service.reconcile("unavailable-id", owner, handlers);
  assert.equal(unavailable.observation?.lastError?.retryable, true, "an unallowlisted 503 stays retryable via its status");
  assert.doesNotMatch(unavailable.error ?? "", /SENTINEL/, "an unallowlisted remote message must not reach execution.error");
  assert.doesNotMatch(unavailable.observation?.lastError?.message ?? "", /SENTINEL/);
  assert.match(unavailable.observation?.lastError?.message ?? "", /HTTP 503/, "the record keeps the status, not the remote text");
  assert.equal(JSON.stringify(unavailable).includes(sentinel), false, "the sentinel is absent from the whole record");
});

test("a local code-bearing finalizer error persists only the fixed safe string, never its raw message", async context => {
  // The persistence boundary is unavailable(): even a LOCAL code-bearing error
  // (here thrown by the finalizer) must not write its raw message into
  // execution.error / lastError.message under the allowlisted conflict codes.
  const f = await fixture(context);
  const lost = await lostAck(f, async id => recoveredTerminal(id, f));
  const sentinel = "SENTINEL_SECRET_XYZ";
  const conflict = Object.assign(new Error(`EXECUTION_RESULT_CONFLICT: ${sentinel} digest differs`), { code: "EXECUTION_RESULT_CONFLICT" });
  const record = await f.service.reconcile(lost.job.id, owner, { runner: () => lost.runner, finalize: async () => { throw conflict; } });
  assert.equal(record.state, "unknown"); assert.equal(record.provenance, "unconfirmed");
  assert.equal(record.observation?.lastError?.code, "EXECUTION_RESULT_CONFLICT");
  assert.equal(record.observation?.lastError?.retryable, false);
  assert.equal(record.observation?.lastError?.message, "Runner execution result conflict", "the fixed safe string replaces the raw message");
  assert.equal(record.error, "Runner execution result conflict");
  assert.doesNotMatch(JSON.stringify(record), /SENTINEL/, "the raw finalizer message never reaches the record");
  assert.doesNotMatch(JSON.stringify(record), /digest differs/);
});

test("SQLite observation lease prevents two API instances finalizing the same record", async context => {
  const f = await fixture(context); const release = deferred<void>(); let queries = 0; let commits = 0;
  const lost = await lostAck(f, async id => { queries++; await release.promise; return recoveredTerminal(id, f); });
  const second = new ShellExecutions(f.db, f.versions, f.notices);
  const handlers = { runner: () => lost.runner, finalize: async (_: unknown, result: ShellExecutionResult) => { commits++; return result; } };
  const one = f.service.reconcile(lost.job.id, owner, handlers);
  const two = second.reconcile(lost.job.id, owner, handlers);
  release.resolve(); await Promise.all([one, two]);
  assert.equal(queries, 1); assert.equal(commits, 1); assert.equal(f.notices.unread(owner).length, 1);
});

test("new completion corrects a historical unknown notice once without losing its history", async context => {
  const f = await fixture(context); const lost = await lostAck(f, async id => recoveredTerminal(id, f));
  f.notices.complete(owner, lost.job.id, `Execution ${lost.job.id}: unknown; provenance unconfirmed.`);
  f.notices.markRead(owner, "execution", lost.job.id);
  await f.service.reconcile(lost.job.id, owner, { runner: () => lost.runner, finalize: async (_, result) => result });
  assert.equal(f.notices.unread(owner).length, 1);
  assert.match(f.notices.unread(owner)[0]!.message, /completed/);
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM agent_notifications").get()!.count, 2);
});

test("authoritative failure without result is audited before completion and retries pinned evidence", async context => {
  const f = await fixture(context); let reads = 0; let attempts = 0;
  const lost = await lostAck(f, async id => ({ ...owner, id, state: "failed", queuedAt: "now", receipt: receipt(2),
    finishedAt: `2026-01-01T00:00:0${++reads}.000Z`, error: "Admission denied",
    evidence: { runnerInstanceId: "original-ledger", runnerBootId: "boot-one", revision: 2, processTerminated: true, terminationReason: "not_started" } }));
  let original: unknown;
  const handlers = { runner: () => lost.runner, finalize: async (_: unknown, result: ShellExecutionResult) => result,
    finalizeFailure: async (_: unknown, failure: unknown) => {
      if (++attempts === 1) { original = failure; throw new Error("audit storage unavailable"); }
      assert.deepEqual(failure, original);
    } };
  const interrupted = await f.service.reconcile(lost.job.id, owner, handlers);
  assert.equal(interrupted.state, "unknown"); assert.equal(interrupted.provenance, "unconfirmed"); assert.equal(f.notices.unread(owner).length, 0);
  const restarted = new ShellExecutions(f.db, f.versions, f.notices);
  const failed = await restarted.reconcile(lost.job.id, owner, handlers);
  assert.equal(failed.state, "failed"); assert.equal(failed.error, "Admission denied"); assert.equal(failed.provenance, "committed");
  assert.equal(failed.evidence!.processTerminated, true); assert.equal(attempts, 2); assert.equal(lost.submissions(), 1);
});

test("authorization is rechecked during recovered result reads and revoked results are not published", async context => {
  const f = await fixture(context); const lost = await lostAck(f, async id => recoveredTerminal(id, f));
  let authorized = true; let catalogReads = 0;
  lost.runner.listEnvironments = async () => { catalogReads++; authorized = false; return []; };
  const record = await f.service.reconcile(lost.job.id, owner, {
    runner: () => { if (!authorized) { throw Object.assign(new Error("revoked"), { statusCode: 403 }); } return lost.runner; },
    finalize: async (_, result, runner) => { await runner.listEnvironments(); return result; },
  });
  assert.equal(catalogReads, 1); assert.equal(record.state, "unknown"); assert.equal(record.observation?.lastError?.code, "AUTHORIZATION_REVOKED");
  assert.equal(record.provenance, "unconfirmed"); assert.equal(record.result, undefined); assert.equal(f.notices.unread(owner).length, 0);
});

test("repeated background scans share one bounded batch rather than multiplying Runner queries", async context => {
  const f = await fixture(context); const release = deferred<void>(); const entered = deferred<void>();
  let queries = 0; let inFlight = 0; let maxInFlight = 0;
  const lookup = async (id: string) => {
    queries++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    if (queries === 4) { entered.resolve(); }
    await release.promise; inFlight--;
    return recoveredTerminal(id, f);
  };
  let runner!: RunnerClient;
  for (let index = 0; index < 12; index++) { runner = (await lostAck(f, lookup, `workspace-${index}`)).runner; }
  f.service.configureRecovery({ runner: () => runner, finalize: async (_, result) => result });
  context.after(() => f.service.close());
  await entered.promise;
  const scans = Array.from({ length: 10 }, () => f.service.reconcilePending(identity.runnerId));
  await Promise.resolve();
  assert.equal(queries, 4, "overlapping ticks must not launch another batch");
  release.resolve(); await Promise.all(scans);
  assert.equal(queries, 12); assert.equal(maxInFlight, 4);
});

test("reconnection arriving during another scan is coalesced rather than losing blocked recovery", async context => {
  const f = await fixture(context); const release = deferred<void>(); const denied = deferred<void>();
  let revoked = true; let firstId = "";
  const lookup = async (id: string) => {
    if (id === firstId && revoked) { denied.resolve(); throw Object.assign(new Error("revoked"), { statusCode: 403 }); }
    if (id !== firstId) { await release.promise; }
    return recoveredTerminal(id, f);
  };
  const first = await lostAck(f, lookup, "first-workspace"); firstId = first.job.id;
  const second = await lostAck(f, lookup, "second-workspace");
  f.service.configureRecovery({ runner: () => first.runner, finalize: async (_, result) => result });
  context.after(() => f.service.close());
  await denied.promise;
  revoked = false;
  const reconnect = f.service.reconcilePending(identity.runnerId);
  release.resolve(); await reconnect;
  assert.equal((await f.service.get(first.job.id, owner)).state, "completed");
  assert.equal((await f.service.get(second.job.id, owner)).state, "completed");
});

test("a retried logical tool call keeps its original ID across API restart and rejects changed input", async context => {
  const f = await fixture(context); let submissions = 0;
  const runner = { health: async () => ({ runnerInstanceId: "original-ledger" }), startShellExecution: async () => { submissions++; throw new TypeError("fetch failed"); } } as unknown as RunnerClient;
  const contextFor = (id: string) => ({ ...recoveryContext(id), toolCallId: "logical-call" });
  const callback = (id: string, dispatch: RunnerClient["executeShell"]) => dispatch(request(id));
  const original = await f.service.start(owner, identity, () => runner, callback, contextFor);
  await f.service.wait(original.id, owner, 1000);
  const restarted = new ShellExecutions(f.db, f.versions, f.notices);
  const retry = await restarted.start(owner, identity, () => runner, callback, contextFor);
  assert.equal(retry.id, original.id); assert.equal(retry.state, "unknown"); assert.equal(submissions, 1);
  const renewed = await restarted.start(owner, identity, () => runner, callback, id => ({ ...contextFor(id), permissionEpoch: { ...contextFor(id).permissionEpoch, id: "renewed-epoch", createdAt: "2026-01-02T00:00:00.000Z" } }));
  assert.equal(renewed.id, original.id);
  await assert.rejects(restarted.start(owner, identity, () => runner, callback, id => ({ ...contextFor(id), toolCallId: "fresh-call" })), { code: "ORIGINAL_EXECUTION_UNCONFIRMED" });
  await assert.rejects(restarted.start(owner, identity, () => runner, callback, id => ({ ...contextFor(id), code: "different" })), { code: "EXECUTION_ID_CONFLICT" });
  assert.equal(submissions, 1);
});

test("Runner publication recovery pending stays transient until its completed receipt is available", async context => {
  const f = await fixture(context); let journalPending = true;
  const lost = await lostAck(f, async id => {
    if (journalPending) { throw Object.assign(new Error("Runner is reconciling its journal"), { statusCode: 503, code: "EXECUTION_RECOVERY_PENDING" }); }
    return recoveredTerminal(id, f);
  });
  const handlers = { runner: () => lost.runner, finalize: async (_: unknown, result: ShellExecutionResult) => result };
  const pending = await f.service.reconcile(lost.job.id, owner, handlers);
  assert.equal(pending.observation?.lastError?.retryable, true); assert.ok(pending.observation?.nextRetryAt);
  journalPending = false;
  f.service.configureRecovery(handlers); context.after(() => f.service.close());
  assert.equal((await f.service.wait(lost.job.id, owner, 1000)).state, "completed"); assert.equal(lost.submissions(), 1);
});

test("a contender losing logical-intent insertion returns the winner instead of dispatching or failing", async context => {
  const f = await fixture(context); let submits = 0;
  const runner = { health: async () => ({ runnerInstanceId: "original-ledger" }),
    startShellExecution: async (input: ShellExecutionRequest) => { submits++; return recoveredTerminal(input.executionId, f); },
  } as unknown as RunnerClient;
  const contextFor = (id: string) => ({ ...recoveryContext(id), toolCallId: "shared-logical-call" });
  const callback = (id: string, dispatch: RunnerClient["executeShell"]) => dispatch(request(id));
  const winner = await f.service.start(owner, identity, () => runner, callback, contextFor);
  await f.service.wait(winner.id, owner, 1000);
  const contender = new ShellExecutions(f.db, f.versions, f.notices);
  const prepare = f.db.prepare.bind(f.db); let hidden = false;
  f.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (!hidden && sql === "SELECT record FROM shell_executions WHERE id = ?") {
      hidden = true;
      Object.defineProperty(statement, "get", { value: () => undefined });
    }
    return statement;
  });
  try {
    const result = await contender.start(owner, identity, () => runner, callback, contextFor);
    assert.equal(hidden, true); assert.equal(result.id, winner.id); assert.equal(result.state, "completed"); assert.equal(submits, 1);
  } finally { f.db.prepare = prepare; }
});
type Fixture = Awaited<ReturnType<typeof fixture>>;
type LogEvent = { level: "info" | "warn"; event: string; fields: { [key: string]: unknown } };
function captureLog() {
  const events: LogEvent[] = [];
  const write = (level: LogEvent["level"]) => (event: string, fields: LogEvent["fields"] = {}) => { events.push({ level, event, fields }); };
  return { events, log: { info: write("info"), warn: write("warn") }, named: (event: string) => events.filter((entry) => entry.event === event) };
}

/** A real HTTP Runner whose status endpoint can drop connections: transport faults come from fetch itself, not a fake throw. */
async function droppingRunner(context: TestContext, f: Fixture) {
  const runner = { id: "", posts: 0, statusRequests: 0, drop: 0, down: false, state: "running" as ManagedExecution["state"] };
  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    const url = new URL(request.url ?? "/", "http://runner");
    if (request.method === "POST" && url.pathname === "/shell-executions") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        runner.posts++;
        runner.id = (JSON.parse(body) as ShellExecutionRequest).executionId;
        send(202, { ...owner, id: runner.id, state: "running", queuedAt: new Date().toISOString() });
      });
      return;
    }
    if (request.method === "GET" && url.pathname === `/shell-executions/${runner.id}`) {
      runner.statusRequests++;
      if (runner.down || runner.drop > 0) {
        runner.drop = Math.max(0, runner.drop - 1);
        request.socket.destroy(); // the job keeps running; only this status read is lost
        return;
      }
      const ended = runner.state !== "queued" && runner.state !== "running";
      send(200, { ...owner, id: runner.id, state: runner.state, queuedAt: new Date().toISOString(),
        ...(ended ? { startedAt: new Date().toISOString(), result: f.result, version: f.ref } : {}) });
      return;
    }
    send(404, { error: "Execution not found for this Agent" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { runner, client: new RunnerClient(`http://127.0.0.1:${address.port}`, "token") };
}

test("a dropped status connection is retried by the same Execution ID and logged with its cause and Runner connection", async (context) => {
  const f = await fixture(context);
  const logs = captureLog();
  const service = new ShellExecutions(f.db, f.versions, f.notices, 1, undefined, logs.log);
  service.describeRunnerConnections(() => "ready");
  const { runner, client } = await droppingRunner(context, f);
  runner.drop = 1;
  runner.state = "completed";
  const job = await service.start(owner, identity, () => client, (executionId, dispatch) => dispatch(request(executionId)));
  const result = await service.wait(job.id, owner, 5_000);
  assert.equal(result.state, "completed");
  assert.equal(result.provenance, "committed");
  assert.equal(runner.posts, 1, "the accepted command is never submitted again");
  assert.equal(runner.statusRequests, 2);
  const [failure] = logs.named("shell_execution_observation_failed");
  assert.equal(logs.named("shell_execution_observation_failed").length, 1);
  assert.ok(failure, "the failed observation emits a warning");
  assert.equal(failure.level, "warn");
  assert.equal(failure.fields.executionId, job.id);
  assert.equal(failure.fields.runnerId, identity.runnerId);
  assert.equal(failure.fields.consecutiveFailures, 1);
  assert.equal(failure.fields.retryable, true);
  assert.equal(failure.fields.errorMessage, "fetch failed");
  assert.match(String(failure.fields.errorCode), /^(?:UND_ERR_|ECONN)/, "the socket-level code behind `fetch failed` is kept");
  assert.equal(failure.fields.runnerConnection, "ready");
  assert.deepEqual(logs.named("shell_execution_observation_recovered").map((entry) => entry.fields.consecutiveFailures), [1]);
  assert.deepEqual(logs.named("shell_execution_unconfirmed"), []);
});

test("an outage past the threshold stays unconfirmed, then execution_status adopts the Runner's committed outcome without replay", async (context) => {
  const f = await fixture(context);
  const logs = captureLog();
  const service = new ShellExecutions(f.db, f.versions, f.notices, 1, undefined, logs.log);
  let connection = "connecting";
  service.describeRunnerConnections(() => connection);
  const { runner, client } = await droppingRunner(context, f);
  runner.down = true;
  const job = await service.start(owner, identity, () => client, (executionId, dispatch) => dispatch(request(executionId)));
  const lost = await service.wait(job.id, owner, 5_000);
  assert.equal(lost.state, "unknown", "a lost observation is neither success nor job failure");
  assert.equal(lost.provenance, "unconfirmed");
  assert.match(lost.error!, /after 5 consecutive attempts \((?:UND_ERR_|ECONN)/);
  const failures = logs.named("shell_execution_observation_failed");
  assert.deepEqual(failures.map((entry) => entry.fields.consecutiveFailures), [1, 2, 3, 4, 5]);
  assert.deepEqual(failures.map((entry) => "retryInMs" in entry.fields), [true, true, true, true, false]);
  assert.ok(failures.every((entry) => entry.fields.executionId === job.id && entry.fields.runnerConnection === "connecting"));
  const [unconfirmed] = logs.named("shell_execution_unconfirmed");
  assert.ok(unconfirmed, "the exhausted observation reports an unconfirmed outcome");
  assert.equal(unconfirmed.fields.stage, "observation");
  assert.equal(unconfirmed.fields.accepted, true);

  assert.equal((await service.wait(job.id, owner, 0)).state, "unknown", "without a Runner resolver nothing is queried");
  connection = "ready"; runner.down = false; runner.state = "completed";
  const reconciled = await service.wait(job.id, owner, 0, undefined, () => client);
  assert.equal(reconciled.state, "completed");
  assert.equal(reconciled.provenance, "committed");
  assert.equal(reconciled.error, undefined);
  assert.equal(reconciled.result?.stdout, "done");
  assert.equal(reconciled.runnerVersionId, f.ref.digest);
  assert.equal(runner.posts, 1, "reconciliation reads the same Execution ID; it never submits the command");
  assert.deepEqual(logs.named("shell_execution_reconciled").map((entry) => entry.fields),
    [{ executionId: job.id, runnerId: identity.runnerId, sessionId: owner.sessionId, agentId: owner.agentId,
      runnerState: "completed", state: "completed", provenance: "committed" }]);
  const statusReads = runner.statusRequests;
  assert.equal((await service.wait(job.id, owner, 0, undefined, () => client)).state, "completed");
  assert.equal(runner.statusRequests, statusReads, "a confirmed outcome is not queried again");
});

test("an execution orphaned by an API restart is followed again while its Runner still runs it, and its real end notifies again", async (context) => {
  const f = await fixture(context);
  const logs = captureLog();
  const finish = deferred<void>();
  let observations = 0; let ended = false;
  const runner = {
    getShellExecution: async (id: string) => {
      observations++;
      if (observations > 1) { await finish.promise; ended = true; }
      return { ...owner, id, state: ended ? "completed" : "running", queuedAt: "now", startedAt: "now",
        ...(ended ? { result: f.result, version: f.ref } : {}) };
    },
  } as unknown as RunnerClient;
  const orphan = { ...owner, ...identity, id: "orphan", state: "running", queuedAt: "now", accepted: true, provenance: "pending" };
  f.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run("orphan", owner.sessionId, owner.agentId, JSON.stringify(orphan));
  const restarted = new ShellExecutions(f.db, f.versions, f.notices, 1, undefined, logs.log);
  assert.equal(logs.named("shell_execution_orphaned")[0]!.fields.executionId, "orphan");
  assert.equal((await restarted.get("orphan", owner)).state, "unknown");
  assert.equal(f.notices.unread(owner).length, 0, "an unknown outcome is not a completion notice");
  assert.equal((await restarted.get("orphan", owner)).finishedAt, undefined);
  f.notices.markRead(owner, "execution", "orphan");

  const resumed = await restarted.wait("orphan", owner, 0, undefined, () => runner);
  assert.equal(resumed.state, "running", "the Runner's live record replaces the restart's unknown");
  assert.equal(resumed.provenance, "pending");
  assert.equal(resumed.finishedAt, undefined);
  assert.equal(resumed.error, undefined);
  assert.doesNotThrow(() => f.notices.createTimer(owner, { dueAt: Date.now() + 60_000, message: "check", executionId: "orphan" }),
    "a running execution accepts reminders again");
  finish.resolve();
  const completed = await restarted.wait("orphan", owner, 2_000, undefined, () => runner);
  assert.equal(completed.state, "completed");
  assert.equal(completed.provenance, "committed");
  assert.equal(completed.result?.stdout, "done");
  const [notice] = f.notices.unread(owner);
  assert.ok(notice, "the confirmed completion creates a notification");
  assert.match(notice.message, /orphan on Runner remote: completed; provenance committed/);
  assert.equal(f.notices.timers(owner)[0]!.state, "cancelled", "the real completion supersedes the reminder");
});

test("a resumed observation that loses the Runner again stays unknown without a completion notice", async (context) => {
  const f = await fixture(context);
  let observations = 0;
  const runner = {
    getShellExecution: async (id: string) => {
      observations++;
      if (observations > 1) { throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }); }
      return { ...owner, id, state: "running", queuedAt: "now" };
    },
  } as unknown as RunnerClient;
  const orphan = { ...owner, ...identity, id: "orphan", state: "running", queuedAt: "now", accepted: true, provenance: "pending" };
  f.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run("orphan", owner.sessionId, owner.agentId, JSON.stringify(orphan));
  const restarted = new ShellExecutions(f.db, f.versions, f.notices, 1);
  f.notices.markRead(owner, "execution", "orphan");
  assert.equal((await restarted.wait("orphan", owner, 0, undefined, () => runner)).state, "running");
  const lost = await restarted.wait("orphan", owner, 2_000);
  assert.equal(lost.state, "unknown");
  assert.equal(lost.provenance, "unconfirmed");
  assert.match(lost.error!, /after 5 consecutive attempts \(ECONNRESET\)/);
  assert.equal(observations, 6);
  assert.equal(f.notices.unread(owner).length, 0, "a lost observation must not announce completion");
  assert.equal(lost.finishedAt, undefined);
  assert.equal(lost.finalization, "pending");
});

test("a lost submission response is reconciled once the Runner shows it accepted the Execution ID", async (context) => {
  const f = await fixture(context);
  const logs = captureLog();
  const service = new ShellExecutions(f.db, f.versions, f.notices, 1, undefined, logs.log);
  let submitted = 0;
  const runner = {
    startShellExecution: async () => { submitted++; throw new Error("lost response"); },
    getShellExecution: async (id: string) => ({ ...owner, id, state: "completed", queuedAt: "now", startedAt: "now", result: f.result, version: f.ref }),
  } as unknown as RunnerClient;
  const job = await service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
  assert.equal(job.state, "unknown"); assert.equal(job.accepted, false);
  assert.equal(logs.named("shell_execution_unconfirmed")[0]!.fields.stage, "submission");
  const reconciled = await service.wait(job.id, owner, 0, undefined, () => runner);
  assert.equal(reconciled.state, "completed");
  assert.equal(reconciled.provenance, "committed");
  assert.equal(reconciled.accepted, true);
  assert.equal(submitted, 1);
});

test("reconciliation adopts only Runner-committed outcomes and otherwise keeps the uncertainty explicit", async (context) => {
  const cases: Array<[string, (id: string) => Promise<Partial<ManagedExecution>>, { state: string; provenance: string; error?: RegExp }]> = [
    ["Runner still unreachable", async () => { throw new Error("Remote runner is not connected"); },
      { state: "unknown", provenance: "unconfirmed", error: /^Runner status remained unavailable/ }],
    ["Runner never received the ID", async () => { throw Object.assign(new Error("Execution not found for this Agent"), { statusCode: 400 }); },
      { state: "unknown", provenance: "unconfirmed", error: /^Runner status remained unavailable/ }],
    ["Runner restarted mid-run", async (id) => ({ id, state: "unknown", error: "Runner restarted before completion was recorded; the command was not replayed" }),
      { state: "unknown", provenance: "unconfirmed", error: /^Runner could not confirm the outcome: Runner restarted before completion/ }],
    ["completed without a committed version", async (id) => ({ id, state: "completed", startedAt: "now" }),
      { state: "unknown", provenance: "unconfirmed", error: /without a committed result/ }],
    ["recorded failure before a result", async (id) => ({ id, state: "failed", startedAt: "now", error: "sandbox setup failed",
      version: { pool: "agent-state", digest: "sha256:abc", size: 1, mediaType: "application/json" } }),
      { state: "failed", provenance: "committed", error: /^sandbox setup failed$/ }],
    ["foreign identity", async () => ({ id: "other", state: "completed" }),
      { state: "unknown", provenance: "unconfirmed", error: /^Runner status remained unavailable/ }],
  ];
  for (const [label, answer, expected] of cases) {
    const f = await fixture(context);
    const logs = captureLog();
    const service = new ShellExecutions(f.db, f.versions, f.notices, 1, undefined, logs.log);
    service.describeRunnerConnections(() => "disconnected");
    let observations = 0; let submitted = 0;
    const lost = {
      startShellExecution: async (r: ShellExecutionRequest) => { submitted++; return { ...owner, id: r.executionId, state: "running", queuedAt: "now" }; },
      getShellExecution: async () => { throw new TypeError("fetch failed"); },
    } as unknown as RunnerClient;
    const job = await service.start(owner, identity, () => lost, (id, dispatch) => dispatch(request(id)));
    assert.equal((await service.wait(job.id, owner, 2_000)).state, "unknown", label);
    const answering = {
      getShellExecution: async (id: string) => { observations++; return { ...owner, queuedAt: "now", ...await answer(id) }; },
    } as unknown as RunnerClient;
    const [first, second] = await Promise.all([
      service.wait(job.id, owner, 0, undefined, () => answering), service.wait(job.id, owner, 0, undefined, () => answering),
    ]);
    assert.equal(observations, 1, `${label}: concurrent inspections share one Runner query`);
    assert.ok(expected.error, `${label}: the fixture defines the expected error pattern`);
    for (const result of [first, second]) {
      assert.equal(result.state, expected.state, label);
      assert.equal(result.provenance, expected.provenance, label);
      assert.match(result.error ?? "", expected.error, label);
    }
    assert.equal(submitted, 1, `${label}: never replayed`);
    if (expected.state === "unknown" && !logs.named("shell_execution_reconciled").length) {
      const [failure] = logs.named("shell_execution_reconcile_failed");
      assert.ok(failure, `${label}: the failed reconciliation emits a warning`);
      assert.equal(failure.fields.executionId, job.id, label);
      assert.equal(failure.fields.runnerConnection, "disconnected", label);
    }
  }
});

test("lost observation completionStatus reports unconfirmed instead of failed", async (context) => {
  const f = await fixture(context);
  let reported = "";
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => ({ ...owner, id: r.executionId, state: "running", queuedAt: "now" }),
    getShellExecution: async () => { throw new TypeError("fetch failed"); },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, async (id, dispatch, status) => {
    try { return await dispatch(request(id)); }
    catch (error) { reported = status(); throw error; }
  });
  const result = await f.service.wait(job.id, owner, 1_000);
  assert.equal(result.state, "unknown");
  assert.equal(result.provenance, "unconfirmed");
  assert.equal(reported, "unconfirmed");
});

test("reconcile adopts exit-code settled status and clears stale error/finishedAt", async (context) => {
  const f = await fixture(context);
  // Provenance still calls a non-zero exit a failed *run* — that is what the run
  // did. `outcome` is the field that says the runner itself was fine (#2058).
  const cases: Array<{ exitCode: number; expected: "succeeded" | "failed"; outcome: string; label: string }> = [
    { exitCode: 0, expected: "succeeded", outcome: "succeeded", label: "exit 0" },
    { exitCode: 1, expected: "failed", outcome: "command-failed", label: "exit 1" },
    { exitCode: 127, expected: "failed", outcome: "command-failed", label: "exit 127" },
  ];
  for (const { exitCode, expected, outcome, label } of cases) {
    let submitted = 0;
    let observations = 0;
    const runner = {
      startShellExecution: async (r: ShellExecutionRequest) => {
        submitted++;
        return { ...owner, id: r.executionId, state: "running", queuedAt: "now" };
      },
      getShellExecution: async (id: string) => {
        observations++;
        if (observations <= 5) throw new TypeError("fetch failed");
        return {
          ...owner, id, state: "completed", queuedAt: "now",
          result: { ...f.result, exitCode }, version: f.ref,
        } as ManagedExecution;
      },
    } as unknown as RunnerClient;
    const adopted: Array<{ status: string; executionId: string }> = [];
    const service = new ShellExecutions(f.db, f.versions, f.notices, 1);
    service.setOutcomeAdopter(async ({ execution, status }) => {
      adopted.push({ status, executionId: execution.id });
    });
    const job = await service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
    const unknown = await service.wait(job.id, owner, 1_000);
    assert.equal(unknown.state, "unknown", label);
    assert.equal(unknown.provenance, "unconfirmed", label);
    assert.ok(unknown.error, label);
    const unknownFinishedAt = unknown.finishedAt;
    assert.equal(unknownFinishedAt, undefined, `${label}: uncertainty is not a completion`);
    // Live observe and later adopt must agree: completionStatus already reported unconfirmed;
    // reconcile through wait(runner) settles with exit-code rule.
    const before = Date.now();
    await new Promise((r) => setTimeout(r, 5)); // ensure finishedAt can move forward
    const reconciled = await service.wait(job.id, owner, 0, undefined, () => runner);
    assert.equal(reconciled.state, "completed", label);
    assert.equal(reconciled.provenance, "committed", label);
    assert.equal(reconciled.outcome, outcome, label);
    assert.equal(reconciled.error, undefined, `${label}: stale observation error must be cleared`);
    assert.equal(reconciled.result?.exitCode, exitCode, label);
    assert.ok(reconciled.finishedAt, label);
    assert.notEqual(reconciled.finishedAt, unknownFinishedAt, `${label}: finishedAt must be restamped by finish()`);
    assert.ok(Date.parse(reconciled.finishedAt!) >= before, label);
    assert.equal(submitted, 1, `${label}: never replayed`);
    assert.deepEqual(adopted, [{ status: expected, executionId: job.id }], label);
  }
});

test("live observe and reconcile write the same exit-code settled status", async (context) => {
  const f = await fixture(context);
  // Live path: observation never lost; completionStatus must use exit code.
  for (const exitCode of [0, 1, 127] as const) {
    let reported = "";
    const runner = {
      startShellExecution: async (r: ShellExecutionRequest) => ({ ...owner, id: r.executionId, state: "running", queuedAt: "now" }),
      getShellExecution: async (id: string) => ({
        ...owner, id, state: "completed", queuedAt: "now",
        result: { ...f.result, exitCode }, version: f.ref,
      }),
    } as unknown as RunnerClient;
    const job = await f.service.start(owner, identity, () => runner, async (id, dispatch, status) => {
      const result = await dispatch(request(id));
      reported = status();
      return result;
    });
    const done = await f.service.wait(job.id, owner, 1_000);
    assert.equal(done.state, "completed");
    assert.equal(done.provenance, "committed");
    assert.equal(done.outcome, exitCode === 0 ? "succeeded" : "command-failed", `live exit ${exitCode}`);
    assert.equal(reported, exitCode === 0 ? "succeeded" : "failed", `live exit ${exitCode}`);
  }
});

test("a command's own non-zero exit is a completed execution, not a failed one", async (context) => {
  const f = await fixture(context);
  // #2058: `find` returning 1 because one directory was unreadable used to be
  // reported as `state: "failed"` with an empty stderr, which reads exactly like
  // a sandbox that never started. The two are now separate: the exit code is the
  // command's verdict, and only a run that produced no result is a failure.
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => ({ ...owner, id: r.executionId, state: "running", queuedAt: "now" }),
    getShellExecution: async (id: string) => ({
      ...owner, id, state: "completed", queuedAt: "now",
      result: { ...f.result, exitCode: 1 }, version: f.ref,
    }),
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
  const done = await f.service.wait(job.id, owner, 1_000);
  assert.equal(done.state, "completed", "the runner did its job");
  assert.equal(done.outcome, "command-failed", "the command said no");
  assert.equal(done.result?.exitCode, 1, "the exit code is still reported truthfully");
  assert.equal(done.error, undefined, "a non-zero exit is not an execution error");
});

test("the completion notice names a non-zero exit instead of reporting finished work", async (context) => {
  const f = await fixture(context);
  // The notice is what the model reads when the execution wakes it (#2058): a
  // completed execution whose command failed must not read as done.
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => ({ ...owner, id: r.executionId, state: "running", queuedAt: "now" }),
    getShellExecution: async (id: string) => ({
      ...owner, id, state: "completed", outcome: "command-failed", queuedAt: "now",
      result: { ...f.result, exitCode: 1 }, version: f.ref,
    }),
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
  await f.service.wait(job.id, owner, 1_000);
  const [notice] = f.notices.unread(owner);
  assert.match(notice!.message, /: completed; the command exited non-zero; provenance committed\./);
});

test("an execution that produced no result is still a failed execution", async (context) => {
  const f = await fixture(context);
  // The other half of the distinction: nothing ran to completion, so this is
  // the shape that must keep reading as a failure.
  const runner = {
    startShellExecution: async (r: ShellExecutionRequest) => ({ ...owner, id: r.executionId, state: "running", queuedAt: "now" }),
    getShellExecution: async (id: string) => ({
      ...owner, id, state: "failed", queuedAt: "now",
      error: "sandbox setup failed",
    }),
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
  const done = await f.service.wait(job.id, owner, 1_000);
  assert.equal(done.state, "failed");
  assert.equal(done.outcome, "infrastructure-failed");
  assert.equal(done.result, undefined, "no result exists to interpret");
});

test("context recovery uses committed exit status once and never invokes legacy adoption", async context => {
  for (const exitCode of [0, 1, 127]) {
    const f = await fixture(context);
    const lost = await lostAck(f, async id => ({ ...recoveredTerminal(id, f), result: { ...f.result, exitCode } }));
    let finalized = 0;
    let adopted = 0;
    f.service.setOutcomeAdopter(async () => { adopted++; });
    const handlers = { runner: () => lost.runner, finalize: async (_: unknown, result: ShellExecutionResult, _runner: RunnerClient, status: string) => {
      finalized++;
      assert.equal(status, exitCode === 0 ? "succeeded" : "failed");
      return result;
    } };
    const result = await f.service.reconcile(lost.job.id, owner, handlers);
    assert.equal(result.provenance, "committed");
    assert.equal(result.error, undefined);
    assert.ok(result.finishedAt);
    assert.equal(result.result?.exitCode, exitCode);
    await f.service.reconcile(lost.job.id, owner, handlers);
    assert.equal(finalized, 1);
    assert.equal(adopted, 0, "context finalization must not also use legacy adoption");
    assert.equal(lost.submissions(), 1);
  }
});

test("a running row whose writer lease expired is adopted after restart, never resubmitted (#2468 A6-02)", async (context) => {
  const f = await fixture(context);
  const id = "restart-running";
  const record = { ...owner, ...identity, id, state: "running", queuedAt: "now",
    accepted: true, provenance: "pending", dispatchPhase: "accepted", finalization: "pending",
    originalExecutionContext: recoveryContext(id), expectedRunnerInstanceId: "original-ledger",
    receipt: receipt(), observation: { status: "fresh", failureCount: 0 } };
  f.db.prepare("INSERT INTO shell_executions VALUES (?, ?, ?, ?)").run(id, owner.sessionId, owner.agentId, JSON.stringify(record));
  // The killed API's lease is still inside its 30s window at restart.
  f.db.prepare("INSERT INTO shell_execution_leases VALUES (?, ?, ?)").run(id, "dead-api", Date.now() + 30_000);

  const restarted = new ShellExecutions(f.db, f.versions, f.notices);
  context.after(() => restarted.close());
  let submissions = 0;
  let finalizes = 0;
  const terminal = recoveredTerminal(id, f);
  const runner = {
    health: async () => ({ runnerInstanceId: "original-ledger", runnerBootId: "boot-one", capabilities: { executionRecoveryVersion: 1 } }),
    startShellExecution: async () => { submissions += 1; throw new Error("must not resubmit"); },
    getShellExecution: async () => terminal,
  } as unknown as RunnerClient;
  restarted.configureRecovery({ runner: () => runner,
    finalize: async (_context: unknown, result: ShellExecutionResult) => { finalizes += 1; return result; } });

  // A live lease still belongs to a writer: recovery must not steal it.
  await restarted.reconcilePending(undefined, true);
  assert.equal((await restarted.get(id, owner)).state, "running", "a live lease is not stolen");
  assert.equal(finalizes, 0);
  assert.equal(submissions, 0);

  // The old writer is gone; its lease expires. Nothing marked the row unknown,
  // and the old selector would have left it running forever.
  f.db.prepare("UPDATE shell_execution_leases SET expires = ? WHERE id = ?").run(Date.now() - 1, id);
  await restarted.reconcilePending(undefined, true);

  const settled = await restarted.get(id, owner);
  assert.equal(settled.id, id, "the original execution ID is kept");
  assert.equal(settled.state, "completed");
  assert.equal(settled.provenance, "committed");
  assert.equal(settled.result?.stdout, "done", "the original Runner result is adopted");
  assert.equal(finalizes, 1, "exactly one committed result");
  assert.equal(submissions, 0, "recovery never submits a replacement");
});


test("marking a turn stopped refuses a new submission without dispatch", async (context) => {
  const f = await fixture(context);
  f.service.markTurnsStopped(owner.sessionId, ["stopped-turn"]);
  let submitted = 0;
  const runner = {
    startShellExecution: async () => { submitted += 1; throw new Error("must not dispatch"); },
  } as unknown as RunnerClient;
  await assert.rejects(
    f.service.start(owner, { ...identity, turnId: "stopped-turn" }, () => runner, (id, dispatch) => dispatch(request(id))),
    /Run stopped before the execution started/,
  );
  assert.equal(submitted, 0, "a stopped turn never reaches the Runner");
});

test("Stop cancels only the stopped turn's non-terminal executions and leaves no unread notice", async (context) => {
  const f = await fixture(context);
  const gates = new Map<string, ReturnType<typeof deferred<void>>>();
  const cancelled: string[] = [];
  const cancelledIds = new Set<string>();
  const completed = new Set<string>();
  let starts = 0;
  const runner = {
    startShellExecution: async (input: ShellExecutionRequest) => {
      if (starts++ === 0) completed.add(input.executionId);
      return { ...owner, id: input.executionId, state: "running", queuedAt: "now" };
    },
    cancelShellExecution: async (id: string) => {
      cancelled.push(id);
      cancelledIds.add(id);
      gates.get(id)?.resolve();
    },
    getShellExecution: async (id: string) => {
      if (completed.has(id)) return { ...owner, id, state: "completed", queuedAt: "now", startedAt: "now", result: f.result, version: f.ref };
      if (!cancelledIds.has(id)) {
        let gate = gates.get(id);
        if (!gate) { gate = deferred<void>(); gates.set(id, gate); }
        await gate.promise;
      }
      return { ...owner, id, state: "cancelled", queuedAt: "now" };
    },
  } as unknown as RunnerClient;
  const startJob = async (turnId: string, background: boolean) => {
    const job = await f.service.start(owner, { ...identity, turnId, background }, () => runner,
      (id, dispatch) => dispatch(request(id)));
    return job.id;
  };
  const terminal = await startJob("run-a", false);
  assert.equal((await f.service.wait(terminal, owner, 1000)).state, "completed");
  const runningA = await startJob("run-a", false);
  const runningBackgroundA = await startJob("run-a", true);
  const otherTurn = await startJob("run-b", false);
  assert.equal(f.notices.unread(owner).length, 1, "the completed execution's notice starts unread");

  const outcomes = await f.service.cancelForStoppedTurns(owner.sessionId, new Set(["run-a"]), () => runner);
  assert.deepEqual(outcomes.map((entry) => entry.ok), [true, true, true], "terminal and running matches all handled");

  await f.service.wait(runningA, owner, 1000);
  await f.service.wait(runningBackgroundA, owner, 1000);
  assert.deepEqual(cancelled.sort(), [runningA, runningBackgroundA].sort(), "only non-terminal run-a executions go to the Runner");
  assert.equal((await f.service.get(runningA, owner)).state, "cancelled");
  assert.equal((await f.service.get(runningBackgroundA, owner)).state, "cancelled");
  assert.equal((await f.service.get(terminal, owner)).state, "completed", "a terminal execution is not cancelled");
  assert.equal((await f.service.get(otherTurn, owner)).state, "running", "another turn's execution keeps running");
  assert.equal(f.notices.prepareDelivery(owner), undefined, "Stop-cancelled results cannot wake the owner");
  assert.equal(f.notices.unread(owner).length, 0, "existing unread notices of the stopped run are read; cancelled ones are born read");
  const rows = f.db.prepare("SELECT source, read_at FROM agent_notifications WHERE session = ? AND agent = ?").all(owner.sessionId, owner.agentId) as Array<{ source: string; read_at: number | null }>;
  for (const id of [runningA, runningBackgroundA, terminal]) {
    const row = rows.find((entry) => entry.source === id);
    assert.ok(row, `notification row retained for ${id}`);
    assert.notEqual(row.read_at, null, `notification for ${id} is read`);
  }

  // Let the untouched turn finish so no observer is left behind.
  cancelledIds.add(otherTurn);
  gates.get(otherTurn)?.resolve();
  await f.service.wait(otherTurn, owner, 1000);
});

test("a stop that lands during Runner acceptance cancels the accepted execution silently", async (context) => {
  const f = await fixture(context);
  const accepting = deferred<void>();
  const cancelled = deferred<void>();
  let id = "";
  const runner = {
    startShellExecution: async (input: ShellExecutionRequest) => {
      id = input.executionId;
      await accepting.promise;
      return { ...owner, id, state: "running", queuedAt: "now" };
    },
    cancelShellExecution: async () => { cancelled.resolve(); },
    getShellExecution: async () => {
      await cancelled.promise;
      return { ...owner, id, state: "cancelled", queuedAt: "now" };
    },
  } as unknown as RunnerClient;
  const started = f.service.start(owner, { ...identity, turnId: "stopped-turn" }, () => runner,
    (executionId, dispatch) => dispatch(request(executionId)));
  await new Promise((resolve) => setTimeout(resolve, 5));
  f.service.markTurnsStopped(owner.sessionId, ["stopped-turn"]);
  accepting.resolve();
  const job = await started;
  assert.equal((await f.service.wait(job.id, owner, 1000)).state, "cancelled");
  assert.equal(f.notices.unread(owner).length, 0, "the Stop race produces no unread notice");
  assert.equal(f.notices.prepareDelivery(owner), undefined);
});


test("a failed Runner cancel keeps the execution for manual stop and still suppresses its later completion", async (context) => {
  const f = await fixture(context);
  const finish = deferred<void>();
  const runner = {
    startShellExecution: async (input: ShellExecutionRequest) => ({ ...owner, id: input.executionId, state: "running", queuedAt: "now" }),
    cancelShellExecution: async () => { throw Object.assign(new Error("Runner refused"), { statusCode: 500 }); },
    getShellExecution: async (id: string) => {
      await finish.promise;
      return { ...owner, id, state: "completed", queuedAt: "now", startedAt: "now", result: f.result, version: f.ref };
    },
  } as unknown as RunnerClient;
  const job = await f.service.start(owner, identity, () => runner, (id, dispatch) => dispatch(request(id)));
  const outcomes = await f.service.cancelForStoppedTurns(owner.sessionId, new Set([identity.turnId]), () => runner);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]!.id, job.id);
  assert.equal(outcomes[0]!.ok, false);
  assert.equal((await f.service.get(job.id, owner)).state, "running", "the execution stays visible for an explicit retry");

  finish.resolve();
  assert.equal((await f.service.wait(job.id, owner, 1000)).state, "completed");
  assert.equal(f.notices.unread(owner).length, 0, "its later completion still produces no unread notice");
  assert.equal(f.notices.prepareDelivery(owner), undefined);
});
