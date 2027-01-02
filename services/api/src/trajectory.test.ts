// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { RefStore, VersionStore } from "@sciencediscovery/cas";
import { SessionStore } from "./store.js";
import { writePackageTrajectory } from "./research-package-trajectory.js";
import {
  DEFAULT_TRAJECTORY_MAX_EVENTS,
  MAX_TRAJECTORY_MAX_EVENTS,
  MIN_TRAJECTORY_MAX_EVENTS,
  TRAJECTORY_MAX_EVENTS_ENV,
  sessionTrajectory,
  trajectoryMaxEvents,
} from "./trajectory.js";

const signal = () => new AbortController().signal;

async function sessionWithRuns(context: { after: (fn: () => Promise<void>) => void }, runs: number, perRun: number) {
  const root = resolve(process.cwd(), ".tmp", `trajectory-budget-${randomUUID()}`);
  const store = new SessionStore(root);
  // SQLite keeps the catalog open; close it before removing the directory, and
  // tolerate a host that releases the handle a moment late (Windows reports
  // EBUSY for a file another handle still holds). Nothing here asserts on the
  // cleanup, so a failed unlink must not be reported as a test failure.
  context.after(async () => {
    store.close();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(root, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      }
    }
  });
  await store.load();
  const project = await store.createProject("Trajectory budget");
  const session = await store.createSession(project.id, "Long session", {}, {}, { allowUnconfiguredModel: true });
  type Recorded = Awaited<ReturnType<SessionStore["listRunStreamEvents"]>>[number];
  const events = (run: number): Recorded[] => Array.from({ length: perRun }, (_, index) => ({
    sessionId: session.id, runId: `run-${run}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, run * 1_000 + index)).toISOString(),
    sequence: index + 1,
    event: { type: "tool.completed", trace: { id: `call-${run}-${index}`, name: "run_shell", status: "completed" } },
  }));
  const runIds: string[] = [];
  for (let run = 1; run <= runs; run += 1) {
    const created = await store.createSessionRun({
      sessionId: session.id, prompt: `Run ${run}`,
      settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
    });
    await store.restoreRunStream(session.id, created.id, "main", events(run));
    runIds.push(created.id);
  }
  return { store, session, runIds };
}

const eventIds = (index: { entries: Array<{ id: string }>; untimedEntries?: Array<{ id: string }> }) =>
  [...index.entries, ...(index.untimedEntries ?? [])].map((entry) => entry.id).filter((id) => id.startsWith("event:"));

test("the override is read, defaulted and refused instead of clamped", () => {
  assert.equal(trajectoryMaxEvents({}), DEFAULT_TRAJECTORY_MAX_EVENTS);
  assert.equal(trajectoryMaxEvents({ [TRAJECTORY_MAX_EVENTS_ENV]: " 2000 " }), 2000);
  for (const raw of ["0", "abc", "1.5", String(MIN_TRAJECTORY_MAX_EVENTS - 1), String(MAX_TRAJECTORY_MAX_EVENTS + 1)]) {
    assert.throws(() => trajectoryMaxEvents({ [TRAJECTORY_MAX_EVENTS_ENV]: raw }), /SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS/, raw);
  }
});

test("past the budget the view keeps the newest events and says how many it dropped", async (context) => {
  const { store, session, runIds } = await sessionWithRuns(context, 4, 5);
  const view = await sessionTrajectory(store, session.id, signal(), { maxEvents: 6 });
  const ids = eventIds(view.index);

  // Every entry that came from a Run event is one of the last six, and nothing
  // below that survives: the array is a tail, not a random sample.
  assert.equal(ids.length, 6);
  assert.deepEqual(ids, [
    `event:${runIds[2]}:main:5`,
    ...[1, 2, 3, 4, 5].map((sequence) => `event:${runIds[3]}:main:${sequence}`),
  ]);
  const warning = view.index.warnings.find((line) => line.includes("left out to keep this view within its budget"));
  assert.ok(warning, `the bounded view must say so: ${JSON.stringify(view.index.warnings)}`);
  assert.match(warning, /^Only the newest 6 recorded Run events are shown; 14 older events were left out/);
  assert.match(warning, /SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS/);

  // The dropped entries are not addressable any more, which is what makes the
  // warning the only way a reader could be misled.
  assert.equal(await view.detail(`event:${runIds[0]}:main:1`), undefined);
  assert.ok(await view.detail(`event:${runIds[3]}:main:5`));
});

test("a session inside its budget is unchanged, and carries no warning", async (context) => {
  const { store, session } = await sessionWithRuns(context, 2, 3);
  const bounded = await sessionTrajectory(store, session.id, signal(), { maxEvents: 1_000 });
  const unbounded = await sessionTrajectory(store, session.id, signal(), { maxEvents: 5_000_000 });

  assert.deepEqual(eventIds(bounded.index), eventIds(unbounded.index));
  assert.equal(eventIds(bounded.index).length, 6);
  assert.equal(bounded.index.warnings.some((line) => line.includes("within its budget")), false);
  assert.deepEqual(
    [...bounded.index.entries].map((entry) => entry.id),
    [...unbounded.index.entries].map((entry) => entry.id),
  );
});

test("input rows align each request against the previous one of its Agent", async (context) => {
  const { store, session } = await sessionWithRuns(context, 0, 0);
  const agentId = `main:${session.id}`;
  const version = new VersionStore(store.dataDir);
  const refs = await RefStore.open(version);
  const request = async (trajectoryId: string, turn: number, attempt: number, history: unknown[], legacyTrace = false) => {
    const state = await version.putRecord("AgentStateSnapshot", { agentId, trajectoryId, turn, phase: "before" });
    const modelContext = await version.putRecord("ModelContextSnapshot", {
      boundary: "ProviderModelClient.invoke",
      config: { model: "test-model", thinkingEffort: "high" },
      input: { systemPrompt: "rules", history, tools: [] },
    });
    const compaction = legacyTrace
      ? { summarizedMessages: 3, prunedToolResults: 1, reason: "message-count" }
      : { summarizedMessages: 0, prunedToolResults: 0, reason: "none" };
    const trace = legacyTrace ? { rendered: { compaction } } : { renderedContext: { compaction } };
    return version.putRecord("ContextAssemblyRecord", { turn, state, modelContext, trace });
  };
  const user = (content: string) => ({ role: "user", content });
  const assistant = (content: string) => ({ role: "assistant", content });
  const first = await request("run-1", 0, 1, [user("q1")]);
  const second = await request("run-1", 1, 1, [user("q1"), assistant("a1"), user("q2")]);
  // Input-overflow recovery assembles again inside the same turn.
  const recovery = await request("run-1", 1, 2, [user("q1"), user("q2")]);
  // An older record keeps the legacy `rendered` key; both spellings must read.
  const legacy = await request("run-2", 0, 1, [user("q1"), user("q3")], true);
  await refs.commit(version, `agents/${encodeURIComponent(agentId)}/trajectories/${encodeURIComponent("run-1")}`, null, first);
  await refs.commit(version, `attempts/${encodeURIComponent("run-1")}/0`, null, first);
  await refs.commit(version, `attempts/${encodeURIComponent("run-1")}/1`, null, second);
  await refs.commit(version, `attempts/${encodeURIComponent("run-1")}/1`, second, recovery);
  await refs.commit(version, `agents/${encodeURIComponent(agentId)}/trajectories/${encodeURIComponent("run-2")}`, null, legacy);
  await refs.commit(version, `attempts/${encodeURIComponent("run-2")}/0`, null, legacy);
  refs.close();

  const view = await sessionTrajectory(store, session.id, signal());
  const ids = view.requests.map((entry) => entry.id);
  assert.equal(ids.length, 4);
  const initial = await view.inputRows([ids[0]!]);
  assert.equal(initial.requests[0]!.first, true);
  assert.equal(initial.requests[0]!.systemPrompt, "rules");
  assert.equal(initial.requests[0]!.toolCount, 0);
  assert.equal(initial.requests[0]!.messageCount, 1);
  assert.deepEqual(initial.requests[0]!.requestConfig, { model: "test-model", thinkingEffort: "high" });
  assert.deepEqual(initial.requests[0]!.rows, [{ kind: "user", text: "q1", position: 0 }]);
  const next = await view.inputRows([ids[1]!]);
  assert.equal(next.requests[0]!.first, undefined);
  assert.equal(next.requests[0]!.systemChanged, false);
  assert.deepEqual(next.requests[0]!.rows, [{ kind: "user", text: "q2", position: 2 }]);
  const retried = await view.inputRows([ids[2]!]);
  assert.equal(retried.requests[0]!.retry, true);
  assert.equal(retried.requests[0]!.rows?.[0]?.kind, "trimmed");
  assert.deepEqual((await view.modelInput(ids[1]!))?.compaction, {
    summarizedMessages: 0, prunedToolResults: 0, reason: "none",
  });
  assert.deepEqual((await view.modelInput(ids[3]!))?.compaction, {
    summarizedMessages: 3, prunedToolResults: 1, reason: "message-count",
  }, "the legacy rendered key still yields the statistics");
  const missing = await view.inputRows(["context:sha256:absent"]);
  assert.deepEqual(missing.requests, [{ id: "context:sha256:absent", missing: true }]);
});

test("an unreadable snapshot answers missing without failing the batch", async (context) => {
  const { store, session } = await sessionWithRuns(context, 0, 0);
  const agentId = `main:${session.id}`;
  const version = new VersionStore(store.dataDir);
  const refs = await RefStore.open(version);
  const record = async (turn: number, content: string) => {
    const state = await version.putRecord("AgentStateSnapshot", { agentId, trajectoryId: "run-1", turn, phase: "before" });
    const modelContext = await version.putRecord("ModelContextSnapshot", {
      boundary: "ProviderModelClient.invoke",
      input: { systemPrompt: "rules", history: [{ role: "user", content }], tools: [] },
    });
    const context = await version.putRecord("ContextAssemblyRecord", {
      turn, state, modelContext, trace: { renderedContext: { compaction: { summarizedMessages: 0, prunedToolResults: 0, reason: "none" } } },
    });
    return { context, modelContext };
  };
  const first = await record(0, "q1");
  const second = await record(1, "q2");
  await refs.commit(version, `agents/${encodeURIComponent(agentId)}/trajectories/${encodeURIComponent("run-1")}`, null, first.context);
  await refs.commit(version, `attempts/${encodeURIComponent("run-1")}/0`, null, first.context);
  await refs.commit(version, `attempts/${encodeURIComponent("run-1")}/1`, null, second.context);
  refs.close();

  const view = await sessionTrajectory(store, session.id, signal());
  const ids = view.requests.map((entry) => entry.id);
  // The view was built before the blob went away; the batch must survive it
  // the way the index already tolerates a missing record.
  await rm(resolve(store.dataDir, "versioning", "agent-state", "blobs", "sha256", second.modelContext.digest.slice(7)));
  const rows = await view.inputRows([ids[1]!, ids[0]!]);
  assert.equal(rows.requests[0]!.id, ids[1]);
  assert.equal(rows.requests[0]!.missing, true);
  assert.equal(rows.requests[0]!.agentId, agentId);
  assert.deepEqual(rows.requests[1]!.rows, [{ kind: "user", text: "q1", position: 0 }]);
});

test("imported requests expose their recorded input and align in package order", async (context) => {
  const { store, session } = await sessionWithRuns(context, 0, 0);
  const agentId = `main:${session.id}`;
  const entry = (id: string, contextId: string) => ({
    id, agentId, kind: "output" as const, label: "Model response", timestamp: null, contextId,
  });
  const detail = (row: ReturnType<typeof entry>, turn: number, history: unknown[]) => ({
    entry: row, value: {},
    context: {
      input: { systemPrompt: "imported rules", history, tools: [] }, blocks: [],
      assembly: { turn, trace: { renderedContext: { compaction: { summarizedMessages: 0, prunedToolResults: 0, reason: "none" } } } },
      state: {},
    },
  });
  const firstEntry = entry("entry-1", "context:one");
  const secondEntry = entry("entry-2", "context:two");
  await writePackageTrajectory(store.dataDir, session.id, {
    index: {
      schemaVersion: 1, sessionId: session.id, capturedAt: new Date().toISOString(),
      agents: [{ id: agentId, label: "Main Agent" }], entries: [firstEntry, secondEntry], warnings: [],
    },
    details: [
      detail(firstEntry, 0, [{ role: "user", content: "imported q1" }]),
      detail(secondEntry, 1, [
        { role: "user", content: "imported q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "imported q2" },
      ]),
    ],
    runIds: [],
  });

  const view = await sessionTrajectory(store, session.id, signal());
  const rows = await view.inputRows(["context:two", "context:one"]);
  assert.deepEqual(rows.requests[0]!.rows, [{ kind: "user", text: "imported q2", position: 2 }]);
  assert.equal(rows.requests[1]!.first, true);
  assert.equal(rows.requests[1]!.systemPrompt, "imported rules");
  assert.deepEqual(rows.requests[1]!.rows, [{ kind: "user", text: "imported q1", position: 0 }]);
});

test("an unreadable predecessor is not reported as a first request", async (context) => {
  const { store, session } = await sessionWithRuns(context, 0, 0);
  const agentId = `main:${session.id}`;
  const version = new VersionStore(store.dataDir);
  const refs = await RefStore.open(version);
  const record = async (turn: number, history: unknown[]) => {
    const state = await version.putRecord("AgentStateSnapshot", { agentId, trajectoryId: "run-1", turn, phase: "before" });
    const modelContext = await version.putRecord("ModelContextSnapshot", {
      boundary: "ProviderModelClient.invoke", input: { systemPrompt: "rules", history, tools: [] },
    });
    const assembly = await version.putRecord("ContextAssemblyRecord", {
      turn, state, modelContext, trace: { renderedContext: { compaction: { summarizedMessages: 0, prunedToolResults: 0, reason: "none" } } },
    });
    return { context: assembly, modelContext };
  };
  const first = await record(0, [{ role: "user", content: "q1" }]);
  const second = await record(1, [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
  ]);
  await refs.commit(version, `agents/${encodeURIComponent(agentId)}/trajectories/${encodeURIComponent("run-1")}`, null, first.context);
  await refs.commit(version, `attempts/${encodeURIComponent("run-1")}/0`, null, first.context);
  await refs.commit(version, `attempts/${encodeURIComponent("run-1")}/1`, null, second.context);
  refs.close();

  const view = await sessionTrajectory(store, session.id, signal());
  const ids = view.requests.map((entry) => entry.id);
  await rm(resolve(store.dataDir, "versioning", "agent-state", "blobs", "sha256", first.modelContext.digest.slice(7)));
  const card = (await view.inputRows([ids[1]!])).requests[0]!;
  assert.equal(card.first, undefined, "a recorded predecessor means this is not the first request");
  assert.equal(card.systemPrompt, undefined, "the first-only prompt is not attached");
  assert.equal(card.unknownPrevious, true);
  assert.deepEqual(card.rows, [], "nothing is re-listed as new");
  assert.equal(card.total, 0);
  assert.equal(card.messageCount, 3);
  assert.equal(card.toolCount, 0);
});
/** One recorded model request in the producer's shape: the state names a
 *  per-Agent trajectory, and an AgentRevision joins that trajectory to the
 *  Session Run it executed (`requestExecutionId`). The two ids are distinct —
 *  the request's `runId` is never the Session Run id. */
async function recordRequest(input: {
  agentId: string;
  history: unknown[];
  refs: RefStore;
  runId: string;
  trajectoryId: string;
  turn: number;
  version: VersionStore;
}): Promise<void> {
  const { agentId, history, refs, runId, trajectoryId, turn, version } = input;
  const harness = await version.putRecord("HarnessBuild", { runtime: process.version });
  const manifest = await version.putRecord("AgentManifest", { behavior: {}, harness });
  const revision = await version.putRecord("AgentRevision", {
    agentId, trajectoryId, requestExecutionId: runId, manifest, parentRevision: null,
  });
  const state = await version.putRecord("AgentStateSnapshot", { agentId, trajectoryId, turn, phase: "before", agentRevision: revision });
  const modelContext = await version.putRecord("ModelContextSnapshot", {
    boundary: "ProviderModelClient.invoke", input: { systemPrompt: "rules", history, tools: [] },
  });
  const assembly = await version.putRecord("ContextAssemblyRecord", {
    turn, state, modelContext, trace: { renderedContext: { compaction: { summarizedMessages: 0, prunedToolResults: 0, reason: "none" } } },
  });
  await refs.commit(version, `agents/${encodeURIComponent(agentId)}/trajectories/${encodeURIComponent(trajectoryId)}`, null, assembly);
  await refs.commit(version, `attempts/${encodeURIComponent(trajectoryId)}/0`, null, assembly);
}

test("a client-sent turn's input row carries its origin, and a typed turn's does not", async (context) => {
  // The transcript keeps a client continuation's text unchanged on purpose (the
  // model must keep advancing the design). The ledger therefore cannot tell it
  // from a person's turn by reading the text: the Run's own origin, joined
  // through the revision's requestExecutionId, is what labels the row.
  const { store, session } = await sessionWithRuns(context, 0, 0);
  const agentId = `main:${session.id}`;
  const settings = store.resolveRuntimeSettings(session.id).effective;
  const typed = await store.createSessionRun({ prompt: "q1", sessionId: session.id, settingsSnapshot: settings });
  const continuation = await store.createSessionRun({
    prompt: "继续步骤 1/4。", sessionId: session.id, settingsSnapshot: settings, clientOrigin: "auto_continue",
  });
  const version = new VersionStore(store.dataDir);
  const refs = await RefStore.open(version);
  const user = (content: string) => ({ role: "user", content });
  await recordRequest({ agentId, history: [user("q1")], refs, runId: typed.id, trajectoryId: "agent-run-1", turn: 0, version });
  await recordRequest({
    agentId,
    history: [user("q1"), { role: "assistant", content: "a1" }, user("继续步骤 1/4。")],
    refs,
    runId: continuation.id,
    trajectoryId: "agent-run-2",
    turn: 1,
    version,
  });
  refs.close();

  const view = await sessionTrajectory(store, session.id, signal());
  const typedRequest = view.requests.find((entry) => entry.requestExecutionId === typed.id);
  const continuationRequest = view.requests.find((entry) => entry.requestExecutionId === continuation.id);
  assert.ok(typedRequest, "the person's request names its Session Run");
  assert.ok(continuationRequest, "the client's request names its Session Run");
  assert.notEqual(continuationRequest.runId, continuation.id, "the request's runId is the per-Agent trajectory, not the Session Run");
  assert.deepEqual((await view.inputRows([typedRequest.id])).requests[0]!.rows,
    [{ kind: "user", text: "q1", position: 0 }]);
  assert.deepEqual((await view.inputRows([continuationRequest.id])).requests[0]!.rows,
    [{ clientOrigin: "auto_continue", kind: "user", text: "继续步骤 1/4。", position: 2 }]);
});

test("only the turn a first client request added carries the origin, not the whole history", async (context) => {
  // With no readable predecessor `alignModelInput` reads the request's entire
  // body as added, so a first request's delta can hold the reader's earlier
  // messages too. Marking all of them would relabel typed words as the client's
  // own — the same misclassification, in the other direction.
  const { store, session } = await sessionWithRuns(context, 0, 0);
  const agentId = `main:${session.id}`;
  const settings = store.resolveRuntimeSettings(session.id).effective;
  const continuation = await store.createSessionRun({
    prompt: "继续步骤 1/4。", sessionId: session.id, settingsSnapshot: settings, clientOrigin: "auto_continue",
  });
  const version = new VersionStore(store.dataDir);
  const refs = await RefStore.open(version);
  await recordRequest({
    agentId,
    history: [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "继续步骤 1/4。" },
    ],
    refs,
    runId: continuation.id,
    trajectoryId: "agent-run-only",
    turn: 0,
    version,
  });
  refs.close();

  const view = await sessionTrajectory(store, session.id, signal());
  const request = view.requests.find((entry) => entry.requestExecutionId === continuation.id);
  assert.ok(request, "the client's request names its Session Run");
  const card = (await view.inputRows([request.id])).requests[0]!;
  assert.equal(card.first, true, "the request has no readable predecessor");
  assert.deepEqual(card.rows, [
    { kind: "user", text: "q1", position: 0 },
    { clientOrigin: "auto_continue", kind: "user", text: "继续步骤 1/4。", position: 2 },
  ]);
});

test("nested PTC MCP invocations attribute to their owning subagent via parentToolCallId", async (context) => {
  const { store, session, runIds } = await sessionWithRuns(context, 1, 1);
  const runId = runIds[0]!;
  const now = new Date().toISOString();
  const child = await store.createSubagent(session.id, runId, {
    description: "Run a PTC batch",
    prompt: "Batch query arXiv via PTC",
  });
  child.steps.push({
    content: "run_shell",
    createdAt: now,
    id: "step-shell-1",
    kind: "tool",
    status: "completed",
    toolCallId: "shell-call-parent",
  });
  await store.updateSubagent(child);
  const baseInvocation = {
    adapterVersion: "1.0.0",
    attempts: [],
    attribution: "arXiv",
    cache: { hit: false, key: "k1", scope: "global-public" },
    finishedAt: now,
    license: "arXiv",
    projectId: session.projectId,
    request: { size: 2, hash: "sha256:00" },
    resultCount: 1,
    sessionId: session.id,
    sourceId: "arxiv",
    startedAt: now,
    status: "succeeded" as const,
    toolId: "search",
    transport: "mcp" as const,
    turnId: runId,
  };
  await store.appendMcpInvocation({
    ...baseInvocation,
    id: "inv-ptc-subagent",
    parentToolCallId: "shell-call-parent",
    ptcExecutionId: "ptc-exec-sub",
    toolCallId: "ptc-child-call-1",
  });
  await store.appendMcpInvocation({
    ...baseInvocation,
    id: "inv-ptc-main",
    parentToolCallId: "main-shell-call",
    ptcExecutionId: "ptc-exec-main",
    toolCallId: "ptc-main-call-1",
  });

  const view = await sessionTrajectory(store, session.id, signal());
  const subagentEntry = view.index.entries.find((entry) => entry.id === "event:mcp:inv-ptc-subagent");
  const mainEntry = view.index.entries.find((entry) => entry.id === "event:mcp:inv-ptc-main");
  assert.ok(subagentEntry, `nested PTC call under a subagent must appear in trajectory: ${JSON.stringify(view.index.entries.map((entry) => entry.id))}`);
  assert.equal(subagentEntry.agentId, `subagent:${child.id}`);
  assert.ok(mainEntry, "nested PTC call under main agent must appear in trajectory");
  assert.equal(mainEntry.agentId, `main:${session.id}`);
  assert.equal(
    view.index.entries.some((entry) => entry.id.includes("ptc-child-call-1")),
    false,
    "must not synthesize fake model tool steps",
  );
  const subagentDetail = await view.detail("event:mcp:inv-ptc-subagent");
  assert.equal((subagentDetail?.value as { parentToolCallId?: string })?.parentToolCallId, "shell-call-parent");
  assert.equal((subagentDetail?.value as { ptcExecutionId?: string })?.ptcExecutionId, "ptc-exec-sub");
});

test("stored nested sub-agent lineage derives parentId from parentTurnId with safe fallbacks", async (context) => {
  const { store, session, runIds } = await sessionWithRuns(context, 1, 1);
  const runId = runIds[0]!;
  const child = await store.createSubagent(session.id, runId, { description: "Child agent", prompt: "Child work" });
  const grandchild = await store.createSubagent(session.id, child.id, { description: "Grandchild agent", prompt: "Grandchild work" });
  const unknown = await store.createSubagent(session.id, "missing-parent", { description: "Unknown parent", prompt: "Orphan work" });
  const cycleA = await store.createSubagent(session.id, "temporary-parent-a", { description: "Cycle A", prompt: "Cycle A work" });
  const cycleB = await store.createSubagent(session.id, cycleA.id, { description: "Cycle B", prompt: "Cycle B work" });
  await store.updateSubagent({ ...cycleA, parentTurnId: cycleB.id });

  const view = await sessionTrajectory(store, session.id, signal());
  const agent = (id: string) => view.index.agents.find((candidate) => candidate.id === id);
  const mainId = `main:${session.id}`;
  assert.equal(agent(`subagent:${child.id}`)?.parentId, mainId);
  assert.equal(agent(`subagent:${child.id}`)?.parentRunId, runId);
  assert.equal(agent(`subagent:${grandchild.id}`)?.parentId, `subagent:${child.id}`,
    "a sub-agent whose parentTurnId is another sub-agent keeps the nested parent");
  assert.equal(agent(`subagent:${grandchild.id}`)?.parentRunId, child.id);
  assert.equal(agent(`subagent:${unknown.id}`)?.parentId, mainId,
    "an unknown parentTurnId falls back to the main Agent");
  assert.equal(agent(`subagent:${cycleA.id}`)?.parentId, mainId,
    "a cyclic parent lineage falls back to the main Agent");
  assert.equal(agent(`subagent:${cycleB.id}`)?.parentId, mainId,
    "every Agent on a cycle falls back to the main Agent");
});
