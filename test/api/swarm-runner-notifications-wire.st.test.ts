// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { cleanupTempDir } from "../../services/api/src/testing/temp-dir.js";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { SessionDetail, SessionRun } from "../../packages/schema/src/index.js";
import type { AgentTimer } from "../../services/api/src/agent-notifications.js";
import { waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { registerSharedRunnerCleanup, runnerProcess, runnerToken } from "../helpers/runner-process.js";
import { createTest } from "../support/tagged/compat.mjs";
import { agentArtifactFixture } from "../helpers/agent-artifact-fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "agent:required", "status:external"],
});

type Step = { name: string; args: Record<string, unknown> };
type ToolReply = { executionId: string; state: string; exitCode?: number };
type Message = { role: string; content: string; tool_call_id?: string };
const outputName = "owned-background-reading.txt";
const outputBytes = "One calibrated observation\n";

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const sharedRoot = await mkdtemp(resolve(tmpdir(), "sd-runner-system-"));
  const runnerCleanup: Array<() => Promise<unknown>> = [];
  const apiCleanup: Array<() => Promise<unknown>> = [];
  // Both services use this root. Keep their hooks under one owner so the
  // API finishes writing before the Runner stops and the root is removed.
  registerSharedRunnerCleanup(t, {
    root: sharedRoot, apiCleanup, runnerCleanup,
    cleanupRoot: root => cleanupTempDir(root, { label: "swarm-runner-notifications-wire root" }),
  });
  const runner = await runnerProcess({ after: cleanup => { runnerCleanup.push(cleanup); } },
    { sandboxProvider: "bubblewrap" }, sharedRoot, undefined, { SD_ST_RECORD_HTTP: "1" }, { requireGracefulShutdown: true });
  const f = await agentArtifactFixture({ after: cleanup => { apiCleanup.push(cleanup); } },
    { dataDir: sharedRoot, runnerUrl: runner.origin, runnerToken });
  const root = `/api/sessions/${f.sessionId}`;
  await json(await f.api.json(root, { approvalMode: "always_allow" }, "PATCH"));
  const read = <T>(path: string) => f.api.request(root + path).then(response => json<T>(response));
  const runs = () => read<SessionRun[]>("/runs");
  const timers = async () => (await read<{ timers: AgentTimer[] }>("/agent-activity")).timers;
  const outbound = (sourceId: string) => f.modelRequests.flatMap(request => request.messages as Message[]).some(message =>
    typeof message.content === "string" && message.content.includes("[Execution notifications]") && message.content.includes(sourceId));
  const script = `while [ ! -f owned-release.signal ]; do sleep 0.05; done; printf 'One calibrated observation\\n' >> ${outputName}`;
  const release = () => writeFile(resolve(runner.root, "projects", f.project.id, "sessions", f.sessionId, "workspace", "owned-release.signal"), "ready");
  const submissions = () => runner.output().split("\n").filter(line => line.trim() === "OBSERVED_ROUTE=/shell-executions").length;
  let callCount = 0;
  const invoke = async (prompt: string, ...steps: Step[]) => {
    const calls = steps.map(step => ({ id: `owned-observation-${++callCount}`, name: step.name, arguments: step.args }));
    f.planned.push(...calls);
    const finished = await f.settle(await f.start(prompt));
    assert.equal(finished.status, "completed", finished.error ?? "");
    const histories = f.modelRequests.flatMap(request => request.messages as Message[]);
    return Promise.all(calls.map(async ({ id }) => {
      const result = histories.find(message => message.role === "tool" && message.tool_call_id === id);
      assert.ok(result, id);
      return modelToolText(result.content);
    }));
  };
  const start = async () => {
    const [output] = await invoke("Start the calibration in the background and return while it is still active.",
      { name: "run_shell", args: { command: script, background: true } });
    const receipt = JSON.parse(output!.split("\n")[0]!) as ToolReply;
    assert.ok(["queued", "running"].includes(receipt.state));
    return receipt.executionId;
  };
  const delivered = async (executionId: string, outcome: "succeeded" | "command-failed" = "succeeded") => {
    const received = (run: SessionRun) => run.automaticWake && run.notificationDelivery?.notifications
      .some(row => row.kind === "execution" && row.sourceId === executionId);
    const settled = await waitFor(runs, list => list.some(run => received(run) && run.status === "completed"), 40_000);
    const wakes = settled.filter(received);
    assert.equal(wakes.length, 1);
    const detail = await read<SessionDetail>("");
    const records = detail.messages.flatMap(row => row.runtimeNotice?.records ?? []).filter(row => row.sourceId === executionId);
    assert.deepEqual(records, [{ agentId: "main", kind: "execution", sourceId: executionId, runnerId: "local", state: "completed", outcome }]);
    assert.ok(outbound(executionId));
    return wakes[0]!;
  };
  const bytes = async () => {
    const reply = await f.api.request(`${root}/file?${new URLSearchParams({ path: outputName })}`);
    assert.equal(reply.status, 200, await reply.clone().text());
    return reply.text();
  };
  return { ...f, bytes, delivered, invoke, outbound, release, runs, start, submissions, timers };
}

test("a completed background Runner execution wakes its owning Swarm conversation exactly once across Control restart", async t => {
  const f = await setup(t);
  const id = await f.start();
  assert.equal((await f.runs()).some(row => row.automaticWake), false);
  await f.release();
  const wake = await f.delivered(id);
  assert.equal(await f.bytes(), outputBytes);
  await f.api.stop();
  await f.api.start();
  const persisted = await f.delivered(id);
  assert.equal(persisted.id, wake.id);
  assert.equal(f.submissions(), 1);
});

test("a Runner completion cancels only its linked Swarm reminder and delivers the actual execution outcome", async t => {
  const f = await setup(t);
  const id = await f.start();
  const [linked, standalone] = (await f.invoke("Set one reminder for the pending operation and one for the independent observation.",
    { name: "timer_create", args: { message: "Inspect the running calibration", after_ms: 120_000, execution_id: id } },
    { name: "timer_create", args: { message: "Schedule the next manual reading", after_ms: 120_000 } })).map(value => JSON.parse(value) as AgentTimer);
  assert.equal(linked?.executionId, id);
  assert.equal(standalone?.executionId, undefined);
  assert.ok((await f.timers()).every(timer => timer.state === "pending"));
  await f.release();
  const wake = await f.delivered(id);
  assert.deepEqual(wake.notificationDelivery?.notifications.map(row => [row.kind, row.sourceId]), [["execution", id]]);
  assert.deepEqual(new Map((await f.timers()).map(row => [row.id, row.state])),
    new Map([[linked?.id, "cancelled"], [standalone?.id, "pending"]]));
  assert.equal(f.submissions(), 1);
});

test("a new Swarm reminder for an already completed execution is refused without changing the delivered receipt", async t => {
  const f = await setup(t);
  const id = await f.start();
  await f.release();
  const wake = await f.delivered(id);
  const [rejected] = await f.invoke("Check whether the completed calibration can be watched again.",
    { name: "timer_create", args: { message: "Redundant calibration reminder", after_ms: 120_000, execution_id: id } });
  assert.match(rejected ?? "", /Execution already completed/u);
  assert.deepEqual(await f.timers(), []);
  assert.equal((await f.delivered(id)).id, wake.id);
  assert.equal(f.submissions(), 1);
});

test("an execution completed and read during a Swarm tool call does not produce a redundant automatic wake", async t => {
  const f = await setup(t);
  const [output] = await f.invoke("Run the short calibration and read its result in this same turn.",
    { name: "run_shell", args: { command: "printf 'A foreground observation\\n'" } });
  const foreground = JSON.parse(output!.split("\n")[0]!) as ToolReply;
  assert.equal(foreground.state, "completed");
  assert.match(output ?? "", /A foreground observation/u);
  const background = await f.start();
  await f.release();
  const wake = await f.delivered(background);
  assert.deepEqual(wake.notificationDelivery?.notifications.map(row => row.sourceId), [background]);
  assert.equal(f.outbound(foreground.executionId), false);
  assert.equal((await f.runs()).filter(row => row.automaticWake).length, 1);
  assert.equal(f.submissions(), 2);
});

test("a background command failure delivers its completed execution and failed outcome to Swarm before a separate command can recover", async t => {
  const f = await setup(t);
  const [output] = await f.invoke("Start a controlled background calibration that will stop with a nonzero exit.", {
    name: "run_shell", args: { background: true, command: "while [ ! -f owned-release.signal ]; do sleep 0.05; done; exit 19" },
  });
  const receipt = JSON.parse(output!.split("\n")[0]!) as ToolReply;
  assert.ok(["queued", "running"].includes(receipt.state));
  await f.release();
  const wake = await f.delivered(receipt.executionId, "command-failed");
  const message = wake.notificationDelivery?.notifications[0]?.message ?? "";
  assert.match(message, /completed; the command exited non-zero; provenance committed/u);
  assert.match(message, /Do not replay the command\./u);
  const [recovered] = await f.invoke("Run an independent corrected measurement after inspecting the failure.", {
    name: "run_shell", args: { command: "printf 'Corrected background observation\\n'" },
  });
  const latest = JSON.parse(recovered!.split("\n")[0]!) as ToolReply;
  assert.equal(latest.state, "completed");
  assert.notEqual(latest.executionId, receipt.executionId);
  assert.equal(f.submissions(), 2);
});
