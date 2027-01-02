// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { recordingStage, type RecordingIdentity } from "../agent-run/recording-wait.js";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  RefStore, committedWorkspaceSnapshot, isExternalWorkspaceRoot, sharedVersionStore, StepCommitCoordinator,
  VersionStore, withCommittedWorkspaceSnapshot,
  type AgentStateRef, type CommittedSnapshotMetrics, type TrajectoryStep,
} from "@sciencediscovery/cas";
import type { RuntimeMessage, RuntimeToolCall, RunEvent, TurnLifecycle } from "@sciencediscovery/runtime-core";
import type { StateCheckpoint, StateView, StateProvider } from "@sciencediscovery/context";
import type { AgentEventEvidence, RunStreamEvent } from "@sciencediscovery/schema";

export interface AgentVersioningOptions {
  agentId: string;
  trajectoryId: string;
  requestExecutionId: string;
  /** Optional isolated VersionStore (tests). Production shares one per dataDir. */
  store?: VersionStore;
  /** Defer initial before-state creation when `captureInputState` supplies it on the same turn. */
  deferBeforeState?: boolean;
  /** Authority adapter, not a reconstruction from truncated model messages. */
  readAuthorities?: () => Promise<unknown>;
  /** The host's existing persisted Run stream, not a second trajectory log. */
  recordEvent?: (event: RunStreamEvent) => Promise<void>;
}

export interface TurnCommitTiming {
  modelContextPutMs?: number;
  contextPutMs?: number;
  contextRefCommitMs?: number;
  contextRecordEventMs?: number;
  modelCompletedMs?: number;
  actionsPutMs?: number;
  afterStatePutMs?: number;
  stepCommitMs?: number;
  stateRecordEventMs?: number;
  afterWorkspaceSnapshot?: CommittedSnapshotMetrics;
}

export interface AgentManifest {
  harness: AgentStateRef;
  behavior: unknown;
}

export interface AgentRevision {
  agentId: string;
  trajectoryId: string;
  requestExecutionId: string;
  manifest: AgentStateRef;
  parentRevision: AgentStateRef | null;
}

export interface ModelContextSnapshot<I = unknown> {
  boundary: "ProviderModelClient.invoke";
  /** Provider/model and sampling configuration in force for this call, when recorded. */
  config?: unknown;
  input: I;
}

export interface ContextAssemblyRecord {
  capturedAt?: string;
  checkpoint?: StateCheckpoint;
  turn: number;
  manifest: AgentStateRef;
  state: AgentStateRef;
  modelContext: AgentStateRef;
  trace: unknown;
}

export interface AgentStateSnapshot {
  checkpoint?: StateCheckpoint;
  agentId: string;
  trajectoryId: string;
  turn: number;
  phase: "before" | "after";
  manifest: AgentStateRef;
  agentRevision: AgentStateRef;
  predecessor: AgentStateRef | null;
  workspace: AgentStateRef;
  transcript: RuntimeMessage[];
  history: RuntimeMessage[];
  runtime: unknown;
  authorities: unknown;
  observations: AgentStateRef[];
  forkFidelity: { component: string; fidelity: "restorable" | "reference-only" | "external-side-effect"; detail: string }[];
}

/** Convert optional object fields to their existing JSON wire semantics before strict JCS. */
export function jsonValue<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

function isSubagentHandoff(details: unknown): details is { subagent: unknown; summary: unknown } {
  return typeof details === "object" && details !== null
    && "subagent" in details && "summary" in details;
}

let buildDescriptor: Promise<AgentStateRef["digest"]> | undefined;
export function harnessBuildDigest(): Promise<AgentStateRef["digest"]> {
  buildDescriptor ??= (async () => {
    const hash = createHash("sha256");
    const walk = async (root: string, dir: string): Promise<void> => {
      for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
        const path = resolve(dir, entry.name);
        if (entry.isDirectory()) await walk(root, path);
        else if (entry.isFile() && /\.(js|ts)$/.test(entry.name) && !/\.(test|d)\.(js|ts)$/.test(entry.name)) {
          hash.update(relative(root, path)); hash.update("\0"); hash.update(await readFile(path)); hash.update("\0");
        }
      }
    };
    const packages = ["runtime-core", "context", "model", "tools", "workspace", "plan", "evolve", "orchestration",
      "plugin-sdk", "skill", "mcp", "scheduler", "mcp-sources"];
    for (const name of packages) {
      const root = dirname(fileURLToPath(import.meta.resolve(`@sciencediscovery/${name}`)));
      hash.update(name); await walk(root, root);
    }
    const api = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    hash.update("api"); await walk(api, api);
    return `sha256:${hash.digest("hex")}`;
  })();
  return buildDescriptor;
}

export function agentHeadName(agentId: string): string { return `agents/${encodeURIComponent(agentId)}/head`; }

export class AgentStateAssembler {
  constructor(private readonly store: VersionStore, private readonly workspaceRoot: string,
    private readonly readRuntime: () => unknown, private readonly readAuthorities: () => Promise<unknown>,
    private readonly identity: RecordingIdentity = {}) {
    const rel = relative(resolve(workspaceRoot), resolve(store.dataDir, "versioning"));
    if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep))) {
      throw new Error("Version store must be outside the Agent workspace");
    }
  }

  private lastCapturedWorkspace?: AgentStateRef;

  takeLastCapturedWorkspace(): AgentStateRef | undefined {
    const ref = this.lastCapturedWorkspace;
    this.lastCapturedWorkspace = undefined;
    return ref;
  }

  captureWorkspace(onMetrics?: (metrics: CommittedSnapshotMetrics) => void): Promise<AgentStateRef> {
    return recordingStage("workspace_snapshot", this.identity,
      () => committedWorkspaceSnapshot(this.store, this.workspaceRoot, { onMetrics }), undefined, 5_000);
  }

  withCapturedWorkspace<T>(operation: (workspace: AgentStateRef) => Promise<T>,
    onMetrics?: (metrics: CommittedSnapshotMetrics) => void): Promise<T> {
    return recordingStage("workspace_snapshot", this.identity,
      () => withCommittedWorkspaceSnapshot(this.store, this.workspaceRoot, operation, { onMetrics }), undefined, 5_000);
  }

  async assemble(input: Omit<AgentStateSnapshot, "workspace" | "runtime" | "authorities" | "forkFidelity">, view?: StateView,
    capturedWorkspace?: AgentStateRef, onSnapshotMetrics?: (metrics: CommittedSnapshotMetrics) => void): Promise<AgentStateRef> {
    const authorities = view ? view.read("authorities") : await recordingStage("authority_capture", this.identity, () => this.readAuthorities());
    const workspace = view ? view.read<AgentStateRef>("workspace") : capturedWorkspace ?? await this.captureWorkspace(onSnapshotMetrics);
    this.lastCapturedWorkspace = workspace;
    // An external Project's folder is intentionally not versioned. Record that
    // honestly instead of claiming the empty tree beside it is restorable.
    const externalWorkspace = await isExternalWorkspaceRoot(this.store.dataDir, this.workspaceRoot);
    return this.store.putJsonRecord("AgentStateSnapshot", {
      ...input, workspace, runtime: view ? view.read("runtime") : this.readRuntime(), authorities,
      ...(view ? { checkpoint: view.checkpoint } : {}),
      forkFidelity: [
        externalWorkspace
          ? { component: "agent-state-and-workspace", fidelity: "reference-only", detail: "The external workspace folder is not captured; its files are not restorable from this snapshot" }
          : { component: "agent-state-and-workspace", fidelity: "restorable", detail: "Captured logical state and Linux file tree; no restore API in this phase" },
        { component: "kernel-environment-memory-graph", fidelity: "reference-only", detail: "External authority identifiers are captured; process heaps and graph databases are not snapshotted" },
        { component: "external-effects", fidelity: "external-side-effect", detail: "Network calls, remote jobs and external writes cannot be rolled back" },
      ],
    });
  }
}

export class AgentVersionRecorder<M extends RuntimeMessage, I, U> implements TurnLifecycle<M, I, U> {
  readonly store: VersionStore;
  private refs!: RefStore;
  private coordinator!: StepCommitCoordinator;
  private manifest!: AgentStateRef;
  private revision!: AgentStateRef;
  private head: AgentStateRef | null = null;
  private before!: AgentStateRef;
  private modelContext!: AgentStateRef;
  private modelAction?: AgentStateRef;
  private context!: AgentStateRef;
  private activeContext?: AgentStateRef;
  private transcript: M[] = [];
  private observations: AgentStateRef[] = [];
  private turnObservations: { sequence: number; ref: AgentStateRef }[] = [];
  private children: AgentStateRef[] = [];
  private assemblyTrace: unknown = null;
  private currentTurn = 0;
  private responseId?: string;
  /** The turn responseId was announced for, so a late id is only reused by its own record. */
  private responseIdTurn?: number;
  private pending = Promise.resolve();
  private readonly assembler: AgentStateAssembler;
  private inputView?: StateView;
  /** The model configuration the manifest recorded, repeated on each request. */
  private requestConfig?: unknown;
  private turnTiming: TurnCommitTiming = {};
  private lastAfterWorkspace?: AgentStateRef;

  constructor(dataDir: string, workspaceRoot: string, readonly options: AgentVersioningOptions, readRuntime: () => unknown) {
    this.store = options.store ?? sharedVersionStore(dataDir);
    this.assembler = new AgentStateAssembler(this.store, workspaceRoot, readRuntime, options.readAuthorities ?? (async () => ({})), { agentId: options.agentId, trajectoryId: options.trajectoryId });
  }

  consumeLastAfterWorkspace(): AgentStateRef | undefined {
    const ref = this.lastAfterWorkspace;
    this.lastAfterWorkspace = undefined;
    return ref;
  }

  consumeTurnTiming(): TurnCommitTiming {
    const timing = this.turnTiming;
    this.turnTiming = {};
    return timing;
  }

  async initialize(behavior: unknown, history: M[]): Promise<void> {
    this.requestConfig = (behavior as { model?: unknown } | null)?.model;
    this.refs = await RefStore.open(this.store);
    this.coordinator = new StepCommitCoordinator(this.store, this.refs, agentHeadName(this.options.agentId));
    this.head = this.refs.head(this.coordinator.name);
    this.transcript = structuredClone(history);
    const harness = await this.store.putRecord("HarnessBuild", { digest: await harnessBuildDigest(), runtime: process.version });
    this.manifest = await this.store.putJsonRecord("AgentManifest", { harness, behavior } satisfies AgentManifest);
    const previous = this.head ? (await this.store.readRecord<TrajectoryStep>(this.head, "TrajectoryStep")).value : null;
    this.revision = await this.store.putRecord("AgentRevision", {
      agentId: this.options.agentId, trajectoryId: this.options.trajectoryId,
      requestExecutionId: this.options.requestExecutionId,
      manifest: this.manifest, parentRevision: previous?.revision ?? null,
    } satisfies AgentRevision);
    const initialState = await this.state(0, "before", history);
    this.lastAfterWorkspace = this.assembler.takeLastCapturedWorkspace();
    const start = await this.store.putRecord("TrajectoryStart", { revision: this.revision, initialState });
    await this.refs.commit(this.store, `trajectories/${encodeURIComponent(this.options.trajectoryId)}/start`, null, start);
    await this.refs.commit(this.store, `agents/${encodeURIComponent(this.options.agentId)}/trajectories/${encodeURIComponent(this.options.trajectoryId)}`, null, start);
  }

  async beforeTurn({ turn, history }: Parameters<TurnLifecycle<M, I, U>["beforeTurn"]>[0],
    captureInputView?: () => Promise<StateView | undefined>): Promise<void> {
    this.turnObservations = [];
    this.currentTurn = turn;
    this.activeContext = undefined;
    this.responseId = undefined;
    this.responseIdTurn = undefined;
    this.children = [];
    this.assemblyTrace = null;
    this.before = undefined as never;
    this.inputView = captureInputView ? await captureInputView() : undefined;
    if (this.options.deferBeforeState && !this.inputView) return;
    this.before = await this.state(turn, "before", history, this.inputView);
  }

  trace(record: unknown): void { this.assemblyTrace = record; }

  workspaceStateProvider(onMetrics?: (metrics: CommittedSnapshotMetrics) => void): StateProvider {
    return {
      id: "workspace",
      capture: async (signal) => {
        signal.throwIfAborted();
        const value = await this.assembler.captureWorkspace(onMetrics);
        return { id: "workspace", schemaVersion: 1, revision: value.digest, value, fidelity: "captured" };
      },
      withCapturedState: async (signal, run) => {
        signal.throwIfAborted();
        return this.assembler.withCapturedWorkspace(async (value) => {
          return run({ id: "workspace", schemaVersion: 1, revision: value.digest, value, fidelity: "captured" });
        }, onMetrics);
      },
    };
  }

  async captureInputState(view: StateView, turn: number, history: M[]): Promise<void> {
    this.inputView = view;
    this.before = await this.state(turn, "before", history, view);
  }

  async afterAssembly({ turn, assembly }: Parameters<TurnLifecycle<M, I, U>["afterAssembly"]>[0]): Promise<void> {
    // The new response ID is allocated by the loop after assembly, including retries.
    this.responseId = undefined;
    this.responseIdTurn = undefined;
    if (!this.before) this.before = await this.state(turn, "before", assembly.history);
    const t0 = performance.now();
    this.modelContext = await this.store.putJsonRecord("ModelContextSnapshot", {
      boundary: "ProviderModelClient.invoke",
      ...(this.requestConfig === undefined ? {} : { config: this.requestConfig }),
      input: assembly.modelInput,
    } satisfies ModelContextSnapshot<I>);
    this.turnTiming.modelContextPutMs = Math.round(performance.now() - t0);
    this.modelAction = undefined;
    const t1 = performance.now();
    this.context = await this.store.putJsonRecord("ContextAssemblyRecord", {
      turn, manifest: this.manifest, state: this.before, modelContext: this.modelContext, trace: this.assemblyTrace,
      ...(this.inputView ? { checkpoint: this.inputView.checkpoint } : {}),
    } satisfies ContextAssemblyRecord);
    this.turnTiming.contextPutMs = Math.round(performance.now() - t1);
    // Root the exact input before invoking the model, including attempts that later fail or cancel.
    // This is an audit root, not a completed Step and never advances the Agent head.
    // Input-overflow recovery assembles again within the same turn. History
    // keeps both attempts while the live audit ref tracks the latest input.
    const name = `attempts/${encodeURIComponent(this.options.trajectoryId)}/${turn}`;
    const t2 = performance.now();
    await recordingStage("context_ref_commit", { agentId: this.options.agentId, trajectoryId: this.options.trajectoryId, turn },
      () => this.refs.commit(this.store, name, this.refs.head(name), this.context));
    this.turnTiming.contextRefCommitMs = Math.round(performance.now() - t2);
    this.activeContext = this.context;
    const t3 = performance.now();
    await this.record("context.captured", undefined, this.before);
    this.turnTiming.contextRecordEventMs = Math.round(performance.now() - t3);
  }

  async recordObservation(input: { call: RuntimeToolCall; content: string; details?: unknown; isError: boolean; sequence: number }): Promise<void> {
    const content = await this.store.put("agent-state", input.content, "text/plain;charset=utf-8");
    // `task` returns the live child snapshot for in-process consumers. That
    // snapshot can contain refs from the child's store, which must not become
    // dependencies of the parent's persisted observation.
    const details = isSubagentHandoff(input.details) ? { summary: input.details.summary } : input.details;
    const ref = await this.store.putJsonRecord("ToolObservation", { ...input, ...(details === undefined ? {} : { details }), content });
    this.turnObservations.push({ sequence: input.sequence, ref });
  }

  event(event: RunEvent<U>): AgentEventEvidence {
    if (event.type === "turn_start") this.currentTurn = event.turn;
    if (event.type === "response_start") { this.responseId = event.responseId; this.responseIdTurn = event.turn; }
    if (event.type === "context_recovery") {
      // A preamble continuation is not a context-window recovery: record it
      // under its own name so the trajectory does not mislabel the paid call.
      void this.record(event.reason === "preamble" ? "preamble_continuation" : "context_recovery", jsonValue(event));
    }
    return this.evidence();
  }

  async modelCompleted(result: unknown, identity?: { turn?: number; responseId?: string }): Promise<void> {
    // Snapshot the identity the caller knew, here, rather than when the
    // recording queue drains: `beforeTurn`/`afterAssembly` clear the recorder's
    // `responseId` from inside that queue, so a later read could stamp this
    // record with a turn that had already moved on — and drop a response id
    // that had been issued for this very call (#1133).
    // The built-in loop has already seen its `response_start` when it gets
    // here, so reading now is reading this call's own id and a later read
    // would only see the next turn's clearing.
    const snapshot = identity === undefined ? this.completedEvidence(undefined) : undefined;
    const supplied = identity?.responseId ? this.completedEvidence(identity) : undefined;
    const t0 = performance.now();
    await this.pending;
    // A call that produced no text and no reasoning gets its response opened
    // later, by the adapter, so its id is minted *after* this method was
    // called. When the caller had no id to give, read the recorder now instead
    // of writing "none": that is the only moment such an id can still be seen.
    const evidence = snapshot ?? supplied ?? this.completedEvidence(identity);
    // Persist the authoritative action once, before tools run (including failures).
    // Both the Run event and the committed Step reference this same object.
    this.modelAction = await this.store.putJsonRecord("ModelAction", { modelContext: this.modelContext, result });
    await this.record("model.completed", undefined, undefined, evidence, this.modelAction);
    this.turnTiming.modelCompletedMs = Math.round(performance.now() - t0);
  }

  /**
   * Evidence for a completion record, bound to the call that produced it.
   *
   * A caller that knows the response id passes it — the executor does, because
   * it is the side that sees `assistant.response.started`. A supplied id wins
   * over the recorder's field. Without one, the recorder's own value is used:
   * a tool-only call has its response opened later, and dropping that late id
   * would leave the record exactly as anonymous as the rows #1133 measured.
   */
  private completedEvidence(identity?: { turn?: number; responseId?: string }): AgentEventEvidence {
    const evidence = this.evidence();
    if (identity === undefined) return evidence;
    const turn = identity.turn ?? evidence.turn;
    // The caller's id wins. Without one, the recorder's value is used only when
    // it was announced for this same turn: a tool-only call opens its response
    // after this record was requested, and that late id belongs here, while a
    // value left over from another turn must not be attributed to this record.
    const late = this.responseIdTurn === turn ? this.responseId : undefined;
    const responseId = identity.responseId ?? late;
    const { responseId: _field, ...rest } = evidence;
    return { ...rest, turn, ...(responseId ? { responseId } : {}) };
  }

  childCompleted(agentId: string): void {
    const child = this.refs.head(agentHeadName(agentId));
    if (child) this.children.push(child);
  }

  async afterTurn({ turn, history, modelTurn, results }: Parameters<TurnLifecycle<M, I, U>["afterTurn"]>[0],
    capturedWorkspace?: AgentStateRef): Promise<void> {
    this.transcript.push(structuredClone(modelTurn.assistantMessage), ...results.map((result) => structuredClone(result.message)));
    const raw = this.turnObservations.sort((a, b) => a.sequence - b.sequence).map((item) => item.ref);
    this.observations.push(...raw);
    const tActions = performance.now();
    const actions: AgentStateRef[] = [this.modelAction ?? await this.store.putJsonRecord("ModelAction", { modelContext: this.modelContext, result: modelTurn })];
    for (const [index, call] of modelTurn.toolCalls.entries()) {
      actions.push(await this.store.putJsonRecord("ToolAction", { call, result: results[index], observation: raw[index] ?? null }));
    }
    this.turnTiming.actionsPutMs = Math.round(performance.now() - tActions);
    const eventSegments: TrajectoryStep["eventSegments"] = [];
    const tAfter = performance.now();
    const after = await this.state(turn, "after", history, undefined, capturedWorkspace, (metrics) => {
      this.turnTiming.afterWorkspaceSnapshot = metrics;
    });
    this.turnTiming.afterStatePutMs = Math.round(performance.now() - tAfter);
    this.lastAfterWorkspace = this.assembler.takeLastCapturedWorkspace();
    const tCommit = performance.now();
    this.head = await recordingStage("step_commit", { agentId: this.options.agentId, trajectoryId: this.options.trajectoryId, turn }, () => this.coordinator.commit({
      agentId: this.options.agentId, trajectoryId: this.options.trajectoryId, turn,
      parent: this.head, revision: this.revision, before: this.before, after,
      context: this.context, modelContext: this.modelContext, actions, childTrajectories: this.children, eventSegments,
    }));
    this.turnTiming.stepCommitMs = Math.round(performance.now() - tCommit);
    const tEvent = performance.now();
    await this.record("state.committed", undefined, after);
    this.turnTiming.stateRecordEventMs = Math.round(performance.now() - tEvent);
  }

  private evidence(): AgentEventEvidence {
    return { agentId: this.options.agentId, agentRunId: this.options.trajectoryId,
      requestExecutionId: this.options.requestExecutionId, recordedAt: new Date().toISOString(), turn: this.currentTurn,
      ...(this.responseId ? { responseId: this.responseId } : {}),
      ...(this.activeContext ? { contextRef: this.activeContext, stateRef: this.before } : {}) };
  }

  private record(name: Extract<RunStreamEvent, { type: "agent.record" }>["name"], payload?: unknown,
    stateRef?: AgentStateRef, evidence = this.evidence(), existingPayload?: AgentStateRef): Promise<void> {
    if (!this.options.recordEvent) return Promise.resolve();
    const value = payload === undefined ? undefined : structuredClone(payload);
    this.pending = this.pending.then(async () => {
      const payloadRef = existingPayload ?? (value === undefined ? undefined : await this.store.putJsonRecord("AgentEventPayload", value));
      await this.options.recordEvent!({ type: "agent.record", name, evidence: { ...evidence, ...(stateRef ? { stateRef } : {}) },
        ...(payloadRef ? { payloadRef } : {}) });
    });
    // Synchronous loop notifications are drained at the next awaited boundary.
    void this.pending.catch(() => undefined);
    return this.pending;
  }

  /** Drain supplemental records even after failure, without advancing the Agent head. */
  async flushEvents(): Promise<void> {
    await this.pending;
  }

  close(): void { this.refs?.close(); }

  private state(turn: number, phase: "before" | "after", history: M[], view?: StateView,
    capturedWorkspace?: AgentStateRef, onSnapshotMetrics?: (metrics: CommittedSnapshotMetrics) => void): Promise<AgentStateRef> {
    return this.assembler.assemble({
      agentId: this.options.agentId, trajectoryId: this.options.trajectoryId, turn, phase,
      manifest: this.manifest, predecessor: this.head, transcript: this.transcript,
      agentRevision: this.revision,
      history, observations: this.observations,
    }, view, capturedWorkspace, onSnapshotMetrics);
  }
}
