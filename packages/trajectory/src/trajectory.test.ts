// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CasStore, RefStore, VersionStore, type AgentStateRef } from "@sciencediscovery/cas";
import { contextBlocks, eventKind, redact } from "./index.js";
import { openSessionTrajectory, orderEvents, type RecordedEvent } from "./server.js";
import { readAgentJournal, type JournalEvent } from "./journal.js";
import { internalEntry } from "./presentation.js";

test("trajectory projections share context, isolate event states and evict old contexts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-projection-"));
  const store = new VersionStore(directory), agentId = "main:s";
  try {
    const stateRef = await store.putRecord("AgentStateSnapshot", { agentId, api_key: "secret", turn: 0 });
    const nextState = await store.putRecord("AgentStateSnapshot", { agentId, turn: 1 });
    const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: "rules", history: [] } });
    const contexts = await Promise.all(Array.from({ length: 130 }, (_, turn) => store.putRecord("ContextAssemblyRecord", { state: stateRef, modelContext, turn })));
    const events: RecordedEvent[] = contexts.map((contextRef, i) => ({ id: String(i), agentId, runId: "r", sequence: i,
      createdAt: "2026-10-24T00:00:00Z", event: { type: "model.completed", evidence: { agentId, contextRef, stateRef, agentRunId: "r" } } }));
    events.push({ ...events[0]!, id: "override", event: { type: "model.completed", evidence: { agentId, contextRef: contexts[0], stateRef: nextState, agentRunId: "r" } } });
    const view = await openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: agentId, label: "Main" }], events }, new AbortController().signal);
    const first = (await view.detail("event:0"))!;
    const override = (await view.detail("event:override"))!;
    assert.equal(first.context!.input, override.context!.input);
    assert.notEqual(first.context, override.context);
    assert.deepEqual(first.context!.state, { agentId, api_key: "[REDACTED]", turn: 0 });
    assert.deepEqual(override.context!.state, { agentId, turn: 1 });
    for (let i = 1; i < contexts.length; i++) await view.detail(`event:${i}`);
    const reloaded = (await view.detail("event:0"))!;
    assert.notEqual(first.context!.input, reloaded.context!.input, "old projections must be evicted by the entry bound");
    assert.deepEqual(first, reloaded, "eviction must preserve the detail contract");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("exact admitted system sections preserve order and separators, not rejected proposals", () => {
  const input = { systemPrompt: "rules\nscience", history: [{ role: "user", content: "question" }], tools: [{ name: "search" }] };
  const assembly = { trace: { used: "dynamic", admitted: { sections: [
    { id: "science", content: "science", contributorId: "skill", slot: "capabilities" },
    { id: "rules", content: "rules", contributorId: "governance", slot: "governance" },
  ] }, rendered: { sectionIds: ["rules", "science"] } } };
  const blocks = contextBlocks(input, assembly);
  assert.deepEqual(blocks.slice(0, 2).map(b => b.source), ["governance", "skill"]);
  assert.equal(blocks.slice(0, 2).map(b => b.content).join(""), input.systemPrompt);
  assert.equal(blocks[2]!.attribution, "unavailable");
  assert.equal(contextBlocks({ ...input, systemPrompt: "fallback" }, assembly)[0]!.attribution, "unavailable");
});
test("an external executor's whole prompt is one recorded section, still checked against what was sent", () => {
  // JiuwenSwarm assembles the prompt itself and reports it as the single section it is.
  const input = { systemPrompt: "assembled elsewhere", history: [{ role: "user", content: "question" }], tools: [] };
  const assembly = { trace: { selectedPath: "external", admitted: { sections: [
    { id: "jiuwenswarm-system", content: "assembled elsewhere", contributorId: "jiuwenswarm", slot: "system" },
  ] }, renderedContext: { sectionIds: ["jiuwenswarm-system"] } } };
  const [system] = contextBlocks(input, assembly);
  assert.equal(system!.attribution, "recorded");
  assert.equal(system!.source, "jiuwenswarm");
  assert.equal(system!.content, input.systemPrompt);
  // The equality is what earns "recorded": a section that is not what was sent falls back.
  assert.equal(contextBlocks({ ...input, systemPrompt: "something else" }, assembly)[0]!.attribution, "unavailable");
});
test("classification and structured credential redaction", () => {
  assert.equal(eventKind({ type: "model_delta", kind: "thinking" }), "thinking");
  assert.equal(eventKind({ type: "subagent.step", step: { kind: "tool" } }), "tool");
  assert.equal(eventKind({ type: "mcp.invocation" }), "mcp");
  assert.deepEqual(redact({ authorization: "secret", nested: [{ api_key: "secret", answer: "hello" }] }), { authorization: "[REDACTED]", nested: [{ api_key: "[REDACTED]", answer: "hello" }] });
});

test("imported CAS identities retain exact inputs and all reasoning packets without reading the source Agent's history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-import-"));
  const store = new VersionStore(directory), refs = await RefStore.open(store);
  const original = "main:source", imported = "main:imported", signal = new AbortController().signal;
  try {
    const revision = await store.putRecord("AgentRevision", { agentId: original, requestExecutionId: "original-request" });
    const stateRef = await store.putRecord("AgentStateSnapshot", { agentId: original, agentRevision: revision });
    const input = { systemPrompt: "exact original system", history: [{ role: "user", content: "exact original request" }], tools: [] };
    const modelContext = await store.putRecord("ModelContextSnapshot", { input });
    const contextRef = await store.putRecord("ContextAssemblyRecord", { state: stateRef, modelContext, turn: 0 });
    const privateContext = await store.putRecord("ContextAssemblyRecord", { state: stateRef, modelContext, turn: 99 });
    const start = await store.putRecord("TrajectoryStart", { state: stateRef });
    await refs.commit(store, `agents/${encodeURIComponent(original)}/trajectories/private-run`, null, start);
    await refs.commit(store, "attempts/private-run/99", null, privateContext);
    const evidence = { agentId: imported, agentRunId: "original-agent-run", requestExecutionId: "request", contextRef, stateRef, recordedAt: "2026-10-24T00:00:00Z" };
    const chunks = ["reasoning ".repeat(3000), "END_OF_REASONING"];
    const events: RecordedEvent[] = [
      { id: "input", agentId: imported, runId: "request", createdAt: evidence.recordedAt, event: { type: "agent.record", name: "context.captured", evidence } },
      ...chunks.map((delta, i) => ({ id: `thinking-${i}`, agentId: imported, runId: "request", streamId: "main", sequence: i + 2, createdAt: evidence.recordedAt, event: { type: "assistant.thinking.delta", delta, responseId: "response", evidence } })),
    ];
    const view = await openSessionTrajectory(directory, { sessionId: "imported", agents: [{ id: imported, label: "Main" }], events, agentAliases: { [original]: imported } }, signal);
    assert.deepEqual(view.index.warnings, []);
    assert.equal(view.index.entries.length, 2);
    assert.ok(!JSON.stringify(view.index).includes(privateContext.digest));
    const detail = (await view.detail("event:input"))!;
    assert.deepEqual(detail.context?.input, input);
    const thinking = (await view.detail("event:thinking-0"))!.value as { packets: RecordedEvent[] };
    assert.equal(thinking.packets.map((packet) => (packet.event as { delta: string }).delta).join(""), chunks.join(""));
    const unrelated = await openSessionTrajectory(directory, { sessionId: "imported", agents: [{ id: imported, label: "Main" }], events }, signal);
    assert.ok(unrelated.index.warnings.some((warning) => warning.includes("missing or invalid")), "ownership checks remain required without the server-owned import alias");
    assert.deepEqual((await store.readRecord(stateRef)).value, { agentId: original, agentRevision: revision });
  } finally { refs.close(); await rm(directory, { recursive: true, force: true }); }
});
test("failed attempts remain inspectable, scoped, immutable and self-contained in NDJSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-"));
  const store = new VersionStore(directory), refs = await RefStore.open(store);
  const agentId = "main:session", trajectoryId = "attempt";
  try {
    const state = await store.putRecord("AgentStateSnapshot", { agentId, checkpoint: { revision: "frozen" } });
    const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: "exact", history: [], tools: [] } });
    const assembly = await store.putRecord("ContextAssemblyRecord", { state, modelContext, turn: 0, capturedAt: "2026-09-14T10:00:00.000Z" });
    const start = await store.putRecord("TrajectoryStart", { state });
    await refs.commit(store, `agents/${encodeURIComponent(agentId)}/trajectories/${trajectoryId}`, null, start);
    await refs.commit(store, `attempts/${trajectoryId}/0`, null, assembly);
    const segment = await store.putRecord("EventSegment", { stream: agentId, events: [{ type: "model_delta", kind: "thinking", delta: "returned reasoning", recordedAt: "2026-09-14T10:00:01.000Z", contextRef: assembly }] });
    await refs.commit(store, `trajectory-events/${trajectoryId}/main`, null, segment);
    const view = await openSessionTrajectory(directory, { sessionId: "session", agents: [{ id: agentId, label: "Main" }], events: [
      { id: "foreign", agentId: "main:another-session", createdAt: "2026-09-14T10:00:00Z", runId: "r", event: { type: "assistant.delta", delta: "private" } },
    ] }, new AbortController().signal);
    assert.equal(view.index.entries.length, 1);
    assert.deepEqual(view.index.historicalEntries, []);
    const thinking = view.index.entries.find(e => e.kind === "thinking")!;
    assert.equal(thinking.timestamp, "2026-09-14T10:00:01.000Z");
    assert.deepEqual((await view.detail(thinking.id))!.context!.input, { systemPrompt: "exact", history: [], tools: [] });
    assert.equal(await view.detail(`context:sha256:${"0".repeat(64)}`), undefined);
    assert.equal(refs.head(`agents/${encodeURIComponent(agentId)}/head`), null);
    const lines: unknown[] = [];
    for await (const line of view.exportRecords()) lines.push(JSON.parse(line));
    assert.equal((lines.at(-1) as { type: string }).type, "complete");
    assert.equal(JSON.stringify(lines).includes("private"), false);
    const other = await openSessionTrajectory(directory, { sessionId: "other", agents: [{ id: "main:other", label: "Other" }], events: [] }, new AbortController().signal);
    assert.equal(other.index.entries.length, 0);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(openSessionTrajectory(directory, { sessionId: "session", agents: [{ id: agentId, label: "Main" }], events: [] }, controller.signal));
  } finally { refs.close(); await rm(directory, { recursive: true, force: true }); }
});

test("legacy committed ModelAction remains a final response without inventing a timestamp", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-final-"));
  const store = new VersionStore(directory), refs = await RefStore.open(store), agentId = "main:s";
  try {
    const state = await store.putRecord("AgentStateSnapshot", { agentId });
    const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: "exact", history: [], tools: [] } });
    const context = await store.putRecord("ContextAssemblyRecord", { state, modelContext, turn: 0 });
    const result = { assistantMessage: { content: "final answer" }, usage: { inputTokens: 7 } };
    const action = await store.putRecord("ModelAction", { modelContext, result });
    const step = await store.putRecord("TrajectoryStep", { agentId, trajectoryId: "r", turn: 0, context, before: state, after: state, actions: [action], eventSegments: [] });
    await refs.commit(store, `agents/${encodeURIComponent(agentId)}/head`, null, step);
    const view = await openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: agentId, label: "Main" }], events: [] }, new AbortController().signal);
    const output = view.index.untimedEntries!.find(e => e.kind === "output")!;
    assert.equal(output.eventType, "model.completed");
    assert.equal(internalEntry(output), false);
    assert.equal(output.timestamp, null);
    assert.deepEqual((await view.detail(output.id))!.value, { modelContext, result });
  } finally { refs.close(); await rm(directory, { recursive: true, force: true }); }
});

test("historical timestamps remain unknown instead of a fabricated timeline position", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-legacy-"));
  try {
    const view = await openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: "main:s", label: "Main" }], events: [
      { id: "old", agentId: "main:s", createdAt: "", runId: "r", event: { type: "run.started" } },
    ] }, new AbortController().signal);
    assert.equal(view.index.entries.length, 0);
    assert.equal(view.index.historicalEntries![0]!.timestamp, null);
    assert.deepEqual(view.index.untimedEntries, view.index.historicalEntries);
    assert.ok(view.index.warnings.some(w => w.includes("timestamp")));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("journal entries own order, exact context and run identity without snapshot timeline duplicates", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-journal-"));
  const store = new VersionStore(directory);
  const agentId = "main:s", signal = new AbortController().signal;
  try {
    for (const runId of ["run-a", "run-b"]) {
      // Construct an old on-disk fixture; production has no journal writer.
      let pending = Promise.resolve(), sequence = 0;
      const journal = { append(fields: Partial<JournalEvent>, payload: unknown) {
        pending = pending.then(async () => {
          const payloadRef = await store.putRecord("TrajectoryEventPayload", payload);
          const folder = join(directory, "trajectories", Buffer.from(agentId).toString("base64url"));
          await mkdir(folder, { recursive: true });
          await appendFile(join(folder, `${Buffer.from(runId).toString("base64url")}.jsonl`), JSON.stringify({
            schemaVersion: 1, agentId, runId, requestExecutionId: runId, sequence: ++sequence,
            recordedAt: new Date().toISOString(), ...fields, payloadRef,
          }) + "\n");
        });
      }, flush: () => pending };
      const state = await store.putRecord("AgentStateSnapshot", { agentId, trajectoryId: runId, checkpoint: { revision: runId } });
      const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: runId, history: [], tools: [] } });
      const context = await store.putRecord("ContextAssemblyRecord", { state, modelContext, turn: 0 });
      journal.append({ type: "context.captured", turn: 0, contextRef: context, stateRef: state }, { contextRef: context });
      journal.append({ type: "model.completed", turn: 0, contextRef: context }, { content: `output-${runId}` });
      journal.append({ type: "tool_execution_start", turn: 0, contextRef: context, callId: "reused" }, { call: { id: "reused", name: "run_shell" } });
      journal.append({ type: "tool_execution_end", turn: 0, contextRef: context, callId: "reused" }, { result: "done" });
      journal.append({ type: "state.committed", turn: 0, contextRef: context, stateRef: state }, { stateRef: state });
      await journal.flush();
    }
    const view = await openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: agentId, label: "Main" }], events: [
      { id: "duplicate", agentId, runId: "run-a", createdAt: new Date().toISOString(), event: { type: "assistant.delta", delta: "output-run-a" } },
      ...["run-a", "run-b"].map(runId => ({ id: runId, agentId, runId, createdAt: new Date().toISOString(), event: { type: "mcp.invocation", toolCallId: "reused" } })),
    ] }, signal);
    assert.equal(view.index.entries.length, 12);
    assert.deepEqual(view.index.historicalEntries, []);
    for (const run of ["run-a", "run-b"]) {
      const entries = view.index.entries.filter(e => e.runId === run && e.streamId === "journal");
      assert.deepEqual(entries.map(e => e.sequence), [1, 2, 3, 4, 5]);
      assert.ok(entries.every(e => e.timestamp && e.turn === 0));
      assert.equal(entries[2]!.endTime, entries[3]!.timestamp);
      assert.equal((await view.detail(`event:${run}`))!.context!.blocks[0]!.content, run);
      assert.equal((await view.detail(entries[4]!.id))!.value && (await view.detail(entries[4]!.id))!.context!.blocks[0]!.content, run);
    }
    const lines: string[] = []; for await (const line of view.exportRecords()) lines.push(line);
    assert.equal(JSON.parse(lines.at(-1)!).entries, 12);
    const foreign = await openSessionTrajectory(directory, { sessionId: "other", agents: [{ id: "main:other", label: "Other" }], events: [] }, signal);
    assert.deepEqual(foreign.index.entries, []);
    // A concurrent append/crash must not turn an incomplete tail into an event.
    await appendFile(join(directory, "trajectories", Buffer.from(agentId).toString("base64url"), `${Buffer.from("run-b").toString("base64url")}.jsonl`), '{"sequence":6');
    const partial = await readAgentJournal(directory, agentId, signal);
    assert.equal(partial.events.length, 10);
    assert.ok(partial.warnings.some(w => w.includes("unfinished")));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("stream sequence wins over equal timestamps, hash IDs and backwards wall clock", () => {
  const entries = [
    { id: "hash-z", sequence: 1, timestamp: "2026-09-15T10:00:02.000Z" },
    { id: "hash-a", sequence: 2, timestamp: "2026-09-15T10:00:01.000Z" },
    { id: "hash-b", sequence: 3, timestamp: "2026-09-15T10:00:02.000Z" },
  ].map(e => ({ ...e, agentId: "main:s", runId: "r", streamId: "journal", kind: "state" as const, label: "state.committed" }));
  assert.deepEqual(orderEvents([entries[2]!, entries[0]!, entries[1]!]).map(e => e.sequence), [1, 2, 3]);
});

test("original Run events carry exact input, state, producer time and per-request usage", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-run-events-"));
  const store = new VersionStore(directory), agentId = "main:s";
  try {
    const stateRef = await store.putRecord("AgentStateSnapshot", { agentId, trajectoryId: "agent-run" });
    const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: "rules", history: [{ role: "tool", content: "latest result" }], tools: [] } });
    const contextRef = await store.putRecord("ContextAssemblyRecord", { state: stateRef, modelContext, turn: 2 });
    const payloadRef = await store.putRecord("AgentEventPayload", { assistantMessage: { content: "answer" }, usage: { inputTokens: 7, outputTokens: 3 } });
    const evidence = { agentId, agentRunId: "agent-run", requestExecutionId: "r", turn: 2, contextRef, stateRef,
      recordedAt: "2026-09-15T10:00:00.000Z" };
    const events = [
      { type: "agent.record", name: "context.captured", evidence },
      { type: "assistant.thinking.delta", delta: "think", responseId: "response", evidence: { ...evidence, endedAt: "2026-09-15T10:00:01.000Z" } },
      { type: "agent.record", name: "model.completed", payloadRef, evidence: { ...evidence, responseId: "response" } },
    ].map((event, i) => ({ id: `${i}`, agentId, runId: "r", streamId: "main", sequence: i + 1,
      createdAt: "2026-09-15T10:00:09.000Z", event }));
    const view = await openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: agentId, label: "Main" }], events }, new AbortController().signal);
    assert.equal(view.index.entries.length, 3);
    assert.deepEqual(view.index.historicalEntries, []);
    assert.ok(view.index.entries.every(e => e.streamId === "main" && e.runId === "agent-run" && e.turn === 2 && e.timestamp === evidence.recordedAt));
    assert.equal(view.index.entries[1]!.endTime, "2026-09-15T10:00:01.000Z");
    const detail = (await view.detail("event:2"))!;
    assert.equal((detail.value as { usage: { inputTokens: number } }).usage.inputTokens, 7);
    assert.equal(JSON.stringify(detail.context!.input).includes("latest result"), true);
    const exported: string[] = []; for await (const line of view.exportRecords()) exported.push(line);
    assert.equal(JSON.parse(exported.at(-1)!).entries, 3);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("legacy EventSegment and original thinking are one entry only with exact identity and content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-duplicates-"));
  const store = new VersionStore(directory), refs = await RefStore.open(store), agentId = "main:s";
  try {
    const state = await store.putRecord("AgentStateSnapshot", { agentId });
    const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: "exact", history: [], tools: [] } });
    const contextRef = await store.putRecord("ContextAssemblyRecord", { state, modelContext, turn: 0 });
    const start = await store.putRecord("TrajectoryStart", { state });
    await refs.commit(store, `agents/${encodeURIComponent(agentId)}/trajectories/r`, null, start);
    const events = [{ type: "model_delta", kind: "thinking", responseId: "same", delta: "same content", contextRef, recordedAt: "2026-09-15T02:10:37.558Z" }];
    const segment = await store.putRecord("EventSegment", { events });
    await refs.commit(store, "trajectory-events/r/main", null, segment);
    const source = { sessionId: "s", agents: [{ id: agentId, label: "Main" }], events: ["same", "different"].map(responseId => ({
      id: responseId, agentId, runId: "r", createdAt: "2026-09-15T02:10:37.559Z", event: { type: "assistant.thinking.delta", responseId, delta: "same content" },
    })) };
    const view = await openSessionTrajectory(directory, source, new AbortController().signal);
    assert.equal(view.index.entries.length, 2, "another response with equal text is not a duplicate");
    assert.ok(view.index.entries.every(e => e.id.startsWith("event:") && e.runId === "r"));
    assert.ok((await view.detail("event:same"))!.context);
    source.events[0]!.event.delta = "partial";
    const partial = await openSessionTrajectory(directory, source, new AbortController().signal);
    assert.equal(partial.index.entries.length, 3, "unequal content must not be silently discarded");
  } finally { refs.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const child of [false, true]) test(`legacy parallel ${child ? "child" : "main"} tools reuse Run records without merging distinct executions`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-tool-duplicates-"));
  const store = new VersionStore(directory), refs = await RefStore.open(store);
  const agentId = child ? "subagent:child" : "main:s", runId = "request", trajectoryId = "agent-run";
  try {
    const agentRevision = await store.putRecord("AgentRevision", { agentId, requestExecutionId: runId });
    const state = await store.putRecord("AgentStateSnapshot", { agentId, trajectoryId, agentRevision });
    const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: "exact", history: [], tools: [] } });
    const contextRef = await store.putRecord("ContextAssemblyRecord", { state, modelContext, turn: 0 });
    const start = await store.putRecord("TrajectoryStart", { state });
    await refs.commit(store, `agents/${encodeURIComponent(agentId)}/trajectories/${trajectoryId}`, null, start);
    const source: RecordedEvent[] = [];
    for (const id of ["python", "shell"]) {
      const call = { id, name: "task", args: { description: id } };
      const events = [
        { type: "tool_execution_start", call, contextRef, recordedAt: "2026-09-15T02:10:46.019Z" },
        { type: "tool_execution_end", call, contextRef, recordedAt: "2026-09-15T02:16:06.880Z", content: `result-${id}`, isError: id === "shell" },
      ];
      const segment = await store.putRecord("EventSegment", { events });
      await refs.commit(store, `trajectory-events/${trajectoryId}/${id}`, null, segment);
      for (const [n, event] of [
        { type: "tool.started", trace: { ...call, status: "running" } },
        { type: "tool.output", toolCallId: id, chunk: `result-${id}` },
        { type: "tool.completed", trace: { id, name: "task", status: id === "shell" ? "failed" : "completed", outputStream: `tool-${id}` } },
      ].entries()) source.push({ id: `${id}-${n}`, agentId, runId, sequence: source.length + 1,
        createdAt: n === 0 ? "2026-09-15T02:10:46.027Z" : "2026-09-15T02:16:06.887Z",
        event: child && n !== 1 ? { type: "subagent.step", step: { kind: "tool", toolCallId: id, toolName: "task", args: call.args,
          status: n === 0 ? "running" : id === "shell" ? "failed" : "completed", content: n === 0 ? "input" : `result-${id}` } } : event });
    }
    const open = (events = source) => openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: agentId, label: "Main" }], events }, new AbortController().signal);
    const withProgress = await open([...source, {
      ...source[0]!, id: "progress", event: { type: "tool.output", toolCallId: "python", chunk: "intermediate output", progress: true },
    }]);
    assert.equal(withProgress.index.entries.filter(e => e.id.startsWith("segment:")).length, 0,
      "progress is transcript evidence, not part of the final result identity");
    const view = await open();
    assert.equal(view.index.entries.filter(e => e.eventType === "tool.started").length, 2);
    assert.equal(view.index.entries.filter(e => e.id.startsWith("segment:")).length, 0);
    assert.equal(view.index.entries.filter(e => e.endTime).length, 4); // Two tool intervals and two output packets.
    for (const id of ["python", "shell"]) for (const n of [0, 2]) {
      const detail = (await view.detail(`event:${id}-${n}`))!;
      assert.equal(detail.entry.contextId, `context:${contextRef.digest}`);
      assert.ok(detail.context);
      const value = detail.value as { trace?: { args: unknown }; step?: { args: unknown } };
      assert.deepEqual(value.trace?.args ?? value.step?.args, { description: id });
    }
    const exported: string[] = []; for await (const line of view.exportRecords()) exported.push(line);
    assert.equal(JSON.parse(exported.at(-1)!).entries, 6);
    const foreign = await open(source.map(e => ({ ...e, runId: "other-request" })));
    assert.equal(foreign.index.entries.filter(e => e.id.startsWith("segment:")).length, 4, "reused IDs in another execution must remain distinct");
    const changed = structuredClone(source);
    const changedValue = changed[0]!.event as { trace?: { args: unknown }; step?: { args: unknown } };
    (changedValue.trace ?? changedValue.step)!.args = { description: "different" };
    assert.equal((await open(changed)).index.entries.filter(e => e.id.startsWith("segment:")).length, 2, "different inputs cannot suppress either boundary");
    const partial = structuredClone(source);
    if (child) (partial[2]!.event as { step: { content: string } }).step.content = "truncated";
    else (partial[1]!.event as { chunk: string }).chunk = "truncated";
    assert.equal((await open(partial)).index.entries.filter(e => e.id.startsWith("segment:")).length, 1, "incomplete output keeps the complete legacy result");
    assert.equal((await open([...source, { ...source[0]!, id: "repeated-call" }])).index.entries.filter(e => e.id.startsWith("segment:")).length, 2, "ambiguous repeated IDs are not merged");
    const missingArgs = structuredClone(source);
    for (const e of missingArgs) {
      const value = e.event as { trace?: { args?: unknown }; step?: { args?: unknown } };
      if (value.trace) delete value.trace.args;
      if (value.step) delete value.step.args;
    }
    const enriched = await open(missingArgs);
    assert.equal(enriched.index.entries.filter(e => e.id.startsWith("segment:")).length, 0, "unique scoped calls can inherit missing full arguments from legacy evidence");
    const enrichedDetail = (await enriched.detail("event:python-0"))!.value as { trace?: { args: unknown }; step?: { args: unknown } };
    assert.deepEqual(enrichedDetail.trace?.args ?? enrichedDetail.step?.args, { description: "python" });
  } finally { refs.close(); await rm(directory, { recursive: true, force: true }); }
});

test("an auto-approved sandbox network grant stays in the trajectory index and export", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-auto-network-"));
  try {
    const event = {
      agentId: "main",
      authorizationId: "authorization-1",
      executionId: "request-1",
      hosts: ["pubmed.ncbi.nlm.nih.gov:443"],
      purpose: "Retrieve requested PubMed records",
      runId: "request-1",
      runnerId: "local",
      scope: "execution",
      source: "always_allow",
      type: "permission.auto_authorized",
    };
    const view = await openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: "main:s", label: "Main" }], events: [
      { id: "auto", agentId: "main:s", createdAt: "2026-11-29T10:00:00Z", runId: "request-1", event },
    ] }, new AbortController().signal);
    const entry = view.index.entries.find((candidate) => candidate.eventType === "permission.auto_authorized");
    assert.ok(entry, "the grant is a first-class trajectory entry");
    assert.match(JSON.stringify((await view.detail(entry.id))!.value), /pubmed\.ncbi\.nlm\.nih\.gov:443/);
    const lines: unknown[] = [];
    for await (const line of view.exportRecords()) lines.push(JSON.parse(line));
    const serialized = JSON.stringify(lines);
    assert.match(serialized, /permission\.auto_authorized/);
    assert.match(serialized, /pubmed\.ncbi\.nlm\.nih\.gov:443/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("MCP audit detail resolves owned payloads and redacts credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-mcp-"));
  try {
    const cas = new CasStore(directory);
    const request = await cas.put(JSON.stringify({ arguments: { query: "protein" }, authorization: "private-token" }));
    const rawResponse = await cas.put(JSON.stringify({ content: [{ text: "observed result" }] }));
    const view = await openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: "main:s", label: "Main" }], events: [
      { id: "audit", agentId: "main:s", createdAt: "2026-09-14T10:00:00Z", runId: "r", event: { type: "mcp.invocation", request, rawResponse } },
    ] }, new AbortController().signal);
    const detail = await view.detail("event:audit");
    assert.match(JSON.stringify(detail), /observed result/);
    assert.match(JSON.stringify(detail), /protein/);
    assert.doesNotMatch(JSON.stringify(detail), /private-token/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("requests keep trajectory, turn and attempt order and expose their recorded input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-requests-"));
  const store = new VersionStore(directory), agentId = "main:s";
  try {
    const modelInput = (turn: number, attempt: number) => ({
      systemPrompt: "rules",
      history: [{ role: "user", content: `q-${turn}-${attempt}` }],
      tools: [{ name: "search" }],
    });
    const recordRequest = async (trajectoryId: string, turn: number, attempt: number) => {
      const state = await store.putRecord("AgentStateSnapshot", { agentId, trajectoryId, turn, phase: "before" });
      const modelContext = await store.putRecord("ModelContextSnapshot", {
        boundary: "ProviderModelClient.invoke", input: modelInput(turn, attempt),
      });
      // Producers write `renderedContext`; an old record keeps `rendered`.
      const trace = trajectoryId === "run-two"
        ? { rendered: { compaction: { summarizedMessages: 3, prunedToolResults: 1, reason: "message-count" } } }
        : { renderedContext: { compaction: { summarizedMessages: turn === 1 ? 2 : 0, prunedToolResults: 0, reason: "none" } } };
      return store.putRecord("ContextAssemblyRecord", { turn, state, modelContext, trace });
    };
    const refs = await RefStore.open(store);
    const trajectoryName = (trajectoryId: string) =>
      `agents/${encodeURIComponent(agentId)}/trajectories/${encodeURIComponent(trajectoryId)}`;
    const attemptName = (trajectoryId: string, turn: number) =>
      `attempts/${encodeURIComponent(trajectoryId)}/${turn}`;
    const first = await recordRequest("run-one", 0, 0);
    const second = await recordRequest("run-one", 1, 0);
    const retry = await recordRequest("run-one", 1, 1);
    const later = await recordRequest("run-two", 0, 0);
    // Trajectory publication order is the commit order, not the random id order.
    await refs.commit(store, trajectoryName("run-one"), null, first);
    await refs.commit(store, attemptName("run-one", 0), null, first);
    await refs.commit(store, attemptName("run-one", 1), null, second);
    await refs.commit(store, attemptName("run-one", 1), second as AgentStateRef, retry);
    await refs.commit(store, trajectoryName("run-two"), null, later);
    await refs.commit(store, attemptName("run-two", 0), null, later);
    refs.close();

    const view = await openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: agentId, label: "Main" }], events: [] },
      new AbortController().signal);
    assert.deepEqual(view.requests.map((request) => [request.runId, request.turn]), [
      ["run-one", 0], ["run-one", 1], ["run-one", 1], ["run-two", 0],
    ]);
    const recorded = await view.modelInput(view.requests[1]!.id);
    assert.deepEqual(recorded?.input, modelInput(1, 0));
    assert.deepEqual(recorded?.compaction, { summarizedMessages: 2, prunedToolResults: 0, reason: "none" });
    assert.deepEqual(await view.modelInput(view.requests[2]!.id), {
      input: modelInput(1, 1),
      compaction: { summarizedMessages: 2, prunedToolResults: 0, reason: "none" },
    });
    assert.deepEqual((await view.modelInput(view.requests[3]!.id))?.compaction, {
      summarizedMessages: 3, prunedToolResults: 1, reason: "message-count",
    }, "the legacy rendered key is still read");
    assert.equal(await view.modelInput("context:sha256:absent"), undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the index carries each reply's preview and reported usage, and nothing when none was reported", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-index-meta-"));
  const store = new VersionStore(directory), agentId = "main:s";
  try {
    const stateRef = await store.putRecord("AgentStateSnapshot", { agentId, turn: 0 });
    const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: "rules", history: [] } });
    const contextRef = await store.putRecord("ContextAssemblyRecord", { state: stateRef, modelContext, turn: 0 });
    // A completed step: the first action is the model reply, the second a tool result.
    const reply = await store.putRecord("ModelAction", {
      modelContext, result: { assistantMessage: { role: "assistant", content: "The lattice is cubic." }, toolCalls: [], usage: { inputTokens: 21, outputTokens: 6, reasoningTokens: null } },
    });
    const quiet = await store.putRecord("ModelAction", {
      modelContext, result: { assistantMessage: { role: "assistant", content: [{ type: "text", text: "No usage was reported." }] }, toolCalls: [] },
    });
    const call = await store.putRecord("ToolAction", { call: { id: "c1", name: "run_shell", args: { command: "ls" } }, result: { content: "a.txt" }, usage: { inputTokens: 9 } });
    const stepRef = await store.putRecord("TrajectoryStep", {
      agentId, trajectoryId: "run-1", turn: 0, parent: null, revision: stateRef, before: stateRef, after: stateRef,
      context: contextRef, modelContext, actions: [reply, call], childTrajectories: [], eventSegments: [],
    });
    const quietStep = await store.putRecord("TrajectoryStep", {
      agentId, trajectoryId: "run-2", turn: 0, parent: null, revision: stateRef, before: stateRef, after: stateRef,
      context: contextRef, modelContext, actions: [quiet], childTrajectories: [], eventSegments: [],
    });
    const refs = await RefStore.open(store);
    await refs.commit(store, `agents/${encodeURIComponent(agentId)}/head`, null, stepRef);
    await refs.commit(store, `agents/${encodeURIComponent(agentId)}/head`, stepRef, quietStep);
    // A reply that only exists as a Run event: its payload is read for the index.
    const eventReply = await store.putRecord("ModelAction", {
      modelContext, result: { assistantMessage: { role: "assistant", content: "Streamed answer." }, toolCalls: [], usage: { inputTokens: 3, outputTokens: 2 } },
    });
    refs.close();

    const view = await openSessionTrajectory(directory, {
      sessionId: "s", agents: [{ id: agentId, label: "Main" }],
      events: [{ id: "e1", agentId, runId: "session-run-1", createdAt: "2026-12-07T10:00:00Z", sequence: 1,
        event: { type: "agent.record", name: "model.completed", payloadRef: eventReply, evidence: { agentId, agentRunId: "run-3", contextRef, recordedAt: "2026-12-07T10:00:00Z", turn: 0 } } }],
    }, new AbortController().signal);
    // Committed step actions carry no event timestamp, so they are indexed
    // with the untimed records; the run event is timed.
    const all = [...view.index.entries, ...(view.index.untimedEntries ?? [])];
    const byId = new Map(all.map((entry) => [entry.id, entry]));
    const committed = all.find((entry) => entry.id.startsWith("action:") && entry.eventType === "model.completed" && entry.usage?.input === 21);
    assert.ok(committed, "the committed reply is in the index with its usage");
    assert.equal(committed.preview, "The lattice is cubic.");
    assert.deepEqual(committed.usage, { input: 21, output: 6 });

    const streamed = byId.get("event:e1");
    assert.equal(streamed?.preview, "Streamed answer.");
    assert.deepEqual(streamed?.usage, { input: 3, output: 2 });

    const unreported = all.find((entry) => entry.eventType === "model.completed" && entry.preview === "No usage was reported.");
    assert.ok(unreported, "a reply that reported no usage still has its preview");
    assert.equal(unreported.usage, undefined, "and no usage is invented for it");

    const tool = all.find((entry) => entry.kind === "tool" && entry.id.startsWith("action:"));
    assert.equal(tool?.preview, 'run_shell {"command":"ls"}');
    assert.equal(tool?.usage, undefined, "a payload's usage is not attached to a row that is not a completed request");
    assert.equal(tool?.callId, "c1");
    assert.equal(tool?.resultPreview, "a.txt");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a reply payload is read once per process, not once per index build", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-index-meta-cache-"));
  const store = new VersionStore(directory), agentId = "main:s";
  const originalRead = VersionStore.prototype.readRecord;
  const reads: string[] = [];
  // The index is rebuilt on every poll. The payload memory is process-wide, so
  // the second build must find the payload already read.
  VersionStore.prototype.readRecord = (function (this: VersionStore, ref: AgentStateRef, kind?: string) {
    reads.push(ref.digest);
    return originalRead.call(this, ref, kind);
  }) as typeof originalRead;
  try {
    const stateRef = await store.putRecord("AgentStateSnapshot", { agentId, turn: 0 });
    const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: "rules", history: [] } });
    const contextRef = await store.putRecord("ContextAssemblyRecord", { state: stateRef, modelContext, turn: 0 });
    const reply = await store.putRecord("ModelAction", {
      modelContext, result: { assistantMessage: { role: "assistant", content: "Remembered." }, toolCalls: [], usage: { inputTokens: 4, outputTokens: 2 } },
    });
    const source = {
      sessionId: "s", agents: [{ id: agentId, label: "Main" }],
      events: [{ id: "e1", agentId, runId: "session-run-1", createdAt: "2026-12-07T10:00:00Z", sequence: 1,
        event: { type: "agent.record", name: "model.completed", payloadRef: reply,
          evidence: { agentId, agentRunId: "run-1", contextRef, recordedAt: "2026-12-07T10:00:00Z", turn: 0 } } }],
    };

    const first = await openSessionTrajectory(directory, source, new AbortController().signal);
    assert.equal(first.index.entries.find((entry) => entry.id === "event:e1")?.preview, "Remembered.");
    assert.equal(reads.filter((digest) => digest === reply.digest).length, 1, "the first build read the payload once");

    const second = await openSessionTrajectory(directory, source, new AbortController().signal);
    const remembered = second.index.entries.find((entry) => entry.id === "event:e1");
    assert.deepEqual(remembered?.usage, { input: 4, output: 2 }, "the second build still attaches what was remembered");
    assert.equal(reads.filter((digest) => digest === reply.digest).length, 1, "the second build reused the payload instead of reading it again");
  } finally {
    VersionStore.prototype.readRecord = originalRead;
    await rm(directory, { recursive: true, force: true });
  }
});

test("tool events share a call id, and the completion carries its output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trajectory-tool-preview-"));
  const store = new VersionStore(directory), agentId = "main:s";
  try {
    const stateRef = await store.putRecord("AgentStateSnapshot", { agentId, trajectoryId: "agent-run" });
    const modelContext = await store.putRecord("ModelContextSnapshot", { input: { systemPrompt: "rules", history: [], tools: [] } });
    const contextRef = await store.putRecord("ContextAssemblyRecord", { state: stateRef, modelContext, turn: 0 });
    const evidence = { agentId, agentRunId: "agent-run", turn: 0, contextRef, stateRef, recordedAt: "2026-12-08T10:00:00.000Z" };
    const events = [
      { type: "tool.started", trace: { id: "c1", name: "run_shell", args: { command: "ls" } }, evidence },
      { type: "tool.completed", trace: { id: "c1", name: "run_shell", details: { stdout: "a.txt\n" } },
        evidence: { ...evidence, recordedAt: "2026-12-08T10:00:02.000Z", endedAt: "2026-12-08T10:00:02.000Z" } },
    ].map((event, index) => ({ id: `tool-${index}`, agentId, runId: "agent-run", streamId: "main", sequence: index + 1,
      createdAt: "2026-12-08T10:00:02.000Z", event }));
    const view = await openSessionTrajectory(directory, { sessionId: "s", agents: [{ id: agentId, label: "Main" }], events }, new AbortController().signal);
    const call = view.index.entries.find((entry) => entry.eventType === "tool.started");
    const done = view.index.entries.find((entry) => entry.eventType === "tool.completed");
    assert.equal(call?.callId, "c1");
    assert.equal(call?.preview, 'run_shell {"command":"ls"}');
    assert.equal(done?.callId, "c1");
    assert.equal(done?.resultPreview, "a.txt");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
