// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { committedWorkspaceSnapshot, markExternalWorkspaceRoot, withWorkspaceMutation, RefStore, VersionStore, type TrajectoryStep, type WorkspaceTree } from "@sciencediscovery/cas";
import { AgentLoop, type RuntimeMessage } from "@sciencediscovery/runtime-core";
import { AgentStateAssembler, AgentVersionRecorder, agentHeadName, type AgentStateSnapshot, type ContextAssemblyRecord, type ModelContextSnapshot } from "./versioning.js";

test("turn state uses a committed Workspace tree while the next execution is still writing", async (t) => {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/agent-versioning-busy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  const store = new VersionStore(resolve(root, "data"));
  await writeFile(resolve(workspace, "result"), "previous");
  const baseline = await committedWorkspaceSnapshot(store, workspace);
  let ready!: () => void; const started = new Promise<void>((done) => { ready = done; });
  let release!: () => void; const finish = new Promise<void>((done) => { release = done; });
  const writing = withWorkspaceMutation(store, workspace, async () => {
    await writeFile(resolve(workspace, "result"), "unfinished"); ready(); await finish;
  }, { kind: "next-execution" });
  await started;
  try {
    const manifest = await store.putRecord("AgentManifest", {});
    const assembler = new AgentStateAssembler(store, workspace, () => ({}), async () => ({}));
    const ref = await assembler.assemble({ agentId: "main", trajectoryId: "turn", turn: 1, phase: "after",
      manifest, agentRevision: manifest, predecessor: null, transcript: [], history: [], observations: [] });
    assert.deepEqual((await store.readRecord<AgentStateSnapshot>(ref)).value.workspace, baseline);
  } finally { release(); await writing; }
});

test("an external workspace snapshot is recorded as not restorable", async (t) => {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/agent-versioning-external-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  const dataDir = resolve(root, "data");
  const store = new VersionStore(dataDir);
  await markExternalWorkspaceRoot(dataDir, workspace);
  const manifest = await store.putRecord("AgentManifest", {});
  const assembler = new AgentStateAssembler(store, workspace, () => ({}), async () => ({}));
  const ref = await assembler.assemble({ agentId: "main", trajectoryId: "turn", turn: 1, phase: "after",
    manifest, agentRevision: manifest, predecessor: null, transcript: [], history: [], observations: [] });
  const snapshot = (await store.readRecord<AgentStateSnapshot>(ref)).value;
  const tree = (await store.readRecord<WorkspaceTree>(snapshot.workspace)).value;
  assert.deepEqual(tree.entries, [], "the external folder is intentionally not captured");
  assert.equal(snapshot.forkFidelity[0]?.fidelity, "reference-only");
  assert.match(snapshot.forkFidelity[0]?.detail ?? "", /not restorable/i);
});

test("overflow retry retains both exact inputs and commits only the successful input", async () => {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/versioning-recovery-"));
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  type Input = { history: RuntimeMessage[] };
  const recorder = new AgentVersionRecorder<RuntimeMessage, Input, never>(resolve(root, "data"), workspace, {
    agentId: "recovery-agent", trajectoryId: "recovery-trajectory", requestExecutionId: "recovery-request",
  }, () => ({}));
  const received: Input[] = [];
  let refs: RefStore | undefined;
  try {
    await recorder.initialize({}, []);
    const loop = new AgentLoop<RuntimeMessage, Input, never>({
      maxModelTurns: 1,
      contextAssembler: { async assemble({ history, recovery }) {
        const next = recovery ? [{ role: "user", content: "compacted input" }] : [...history];
        return { history: next, modelInput: { history: next } };
      } },
      modelClient: {
        isInputTooLargeError: () => true,
        async invoke(input) {
          received.push(structuredClone(input));
          if (received.length === 1) throw new Error("context too large");
          return { assistantMessage: { role: "assistant", content: "done" }, toolCalls: [] };
        },
      },
      toolDispatcher: { async execute() { throw new Error("unused"); } },
      turnLifecycle: recorder,
    });
    await loop.run([{ role: "user", content: "original input" }], new AbortController().signal, () => {});
    refs = await RefStore.open(recorder.store);
    const attempts = refs.history("attempts/recovery-trajectory/0");
    assert.equal(attempts.length, 2);
    assert.equal(refs.history(agentHeadName("recovery-agent")).length, 1);
    const step = (await recorder.store.readRecord<TrajectoryStep>(refs.head(agentHeadName("recovery-agent"))!)).value;
    const input = (await recorder.store.readRecord<ModelContextSnapshot<Input>>(step.modelContext)).value.input;
    assert.notDeepEqual(received[0], received[1]);
    assert.deepEqual(input, received[1]);
    for (const [index, attempt] of attempts.entries()) {
      const context = (await recorder.store.readRecord<ContextAssemblyRecord>(attempt)).value;
      assert.deepEqual((await recorder.store.readRecord<ModelContextSnapshot<Input>>(context.modelContext)).value.input, received[index]);
      await recorder.store.validateClosure(attempt);
    }
    await recorder.store.validateClosure(refs.head(agentHeadName("recovery-agent"))!);
  } finally { recorder.close(); refs?.close(); await rm(root, { recursive: true, force: true }); }
});

test("a completion record keeps the response id of the call it answers (#1133)", async (t) => {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/versioning-response-id-"));
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  const records: Array<{ name: string; evidence: { turn?: number; responseId?: string } }> = [];
  const recorder = new AgentVersionRecorder<RuntimeMessage, { history: RuntimeMessage[] }, never>(resolve(root, "data"), workspace, {
    agentId: "response-id-agent", trajectoryId: "response-id-trajectory", requestExecutionId: "response-id-request",
    recordEvent: async (event: unknown) => { records.push(event as never); },
  }, () => ({}));
  t.after(() => rm(root, { recursive: true, force: true }));
  try {
    await recorder.initialize({}, []);
    await recorder.beforeTurn({ turn: 1, history: [] });
    await recorder.afterAssembly({ turn: 1, assembly: { history: [], modelInput: { history: [] } } });
    recorder.event({ type: "response_start", responseId: "r1", turn: 1 } as never);
    const completion = recorder.modelCompleted({ ok: true });
    await recorder.beforeTurn({ turn: 2, history: [] });
    await completion;
    const record = records.find((item) => item.name === "model.completed");
    assert.equal(record?.evidence.responseId, "r1", "the completion names the response it answers");
    assert.equal(record?.evidence.turn, 1, "and the turn that response belongs to");
  } finally { recorder.close(); }
});

test("an identity passed by the caller wins over a recorder field that has moved on (#1133)", async (t) => {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/versioning-identity-"));
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  const records: Array<{ name: string; evidence: { turn?: number; responseId?: string } }> = [];
  const recorder = new AgentVersionRecorder<RuntimeMessage, { history: RuntimeMessage[] }, never>(resolve(root, "data"), workspace, {
    agentId: "identity-agent", trajectoryId: "identity-trajectory", requestExecutionId: "identity-request",
    recordEvent: async (event: unknown) => { records.push(event as never); },
  }, () => ({}));
  t.after(() => rm(root, { recursive: true, force: true }));
  try {
    await recorder.initialize({}, []);
    await recorder.beforeTurn({ turn: 1, history: [] });
    await recorder.afterAssembly({ turn: 1, assembly: { history: [], modelInput: { history: [] } } });
    recorder.event({ type: "response_start", responseId: "r9", turn: 1 } as never);
    await recorder.beforeTurn({ turn: 2, history: [] });
    await recorder.modelCompleted({ ok: true }, { turn: 1, responseId: "r9" });
    const record = records.find((item) => item.name === "model.completed");
    assert.equal(record?.evidence.responseId, "r9");
    assert.equal(record?.evidence.turn, 1);
  } finally { recorder.close(); }
});

test("a response id minted after the completion was requested still reaches it (#1133)", async (t) => {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/versioning-late-id-"));
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  const records: Array<{ name: string; evidence: { turn?: number; responseId?: string } }> = [];
  const recorder = new AgentVersionRecorder<RuntimeMessage, { history: RuntimeMessage[] }, never>(resolve(root, "data"), workspace, {
    agentId: "late-id-agent", trajectoryId: "late-id-trajectory", requestExecutionId: "late-id-request",
    recordEvent: async (event: unknown) => { records.push(event as never); },
  }, () => ({}));
  t.after(() => rm(root, { recursive: true, force: true }));
  try {
    await recorder.initialize({}, []);
    await recorder.beforeTurn({ turn: 1, history: [] });
    await recorder.afterAssembly({ turn: 1, assembly: { history: [], modelInput: { history: [] } } });
    const completion = recorder.modelCompleted({ toolCalls: ["x"] }, { turn: 1 });
    recorder.event({ type: "response_start", responseId: "late-1", turn: 1 } as never);
    await completion;
    const record = records.find((item) => item.name === "model.completed");
    assert.equal(record?.evidence.responseId, "late-1");
    assert.equal(record?.evidence.turn, 1);
  } finally { recorder.close(); }
});

test("a leftover id from another turn is never attributed to this record (#1133)", async (t) => {
  await mkdir(resolve(".tmp"), { recursive: true });
  const root = await mkdtemp(resolve(".tmp/versioning-foreign-id-"));
  const workspace = resolve(root, "workspace"); await mkdir(workspace);
  const records: Array<{ name: string; evidence: { turn?: number; responseId?: string } }> = [];
  const recorder = new AgentVersionRecorder<RuntimeMessage, { history: RuntimeMessage[] }, never>(resolve(root, "data"), workspace, {
    agentId: "foreign-id-agent", trajectoryId: "foreign-id-trajectory", requestExecutionId: "foreign-id-request",
    recordEvent: async (event: unknown) => { records.push(event as never); },
  }, () => ({}));
  t.after(() => rm(root, { recursive: true, force: true }));
  try {
    await recorder.initialize({}, []);
    await recorder.beforeTurn({ turn: 1, history: [] });
    await recorder.afterAssembly({ turn: 1, assembly: { history: [], modelInput: { history: [] } } });
    recorder.event({ type: "response_start", responseId: "r-one", turn: 1 } as never);
    await recorder.beforeTurn({ turn: 2, history: [] });
    await recorder.afterAssembly({ turn: 2, assembly: { history: [], modelInput: { history: [] } } });
    recorder.event({ type: "response_start", responseId: "r-two", turn: 2 } as never);
    await recorder.modelCompleted({ ok: true }, { turn: 1 });
    const record = records.find((item) => item.name === "model.completed");
    assert.notEqual(record?.evidence.responseId, "r-two", "the other turn's id must not be reused");
    assert.equal(record?.evidence.responseId, undefined);
  } finally { recorder.close(); }
});
