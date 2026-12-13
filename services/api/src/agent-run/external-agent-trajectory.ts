// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { recordingStage, trackRecordingWork } from "./recording-wait.js";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { AgentStateRef, CommittedSnapshotMetrics } from "@sciencediscovery/cas";

import { canonicalState, captureStateView, type StateCaptureMetrics, type StateProvider, type StateView } from "@sciencediscovery/context";
import type { ModelTurn } from "@sciencediscovery/model";
import type { AgentEventEvidence } from "@sciencediscovery/schema";

import { runLog } from "../logging.js";
import type { NativeAgentOptions } from "../native-agent/index.js";
import { AgentVersionRecorder, jsonValue } from "../native-agent/versioning.js";
import type { ModelCallIdentity } from "./jiuwenswarm-model-gateway.js";

/** What the model was given for one call: the system prompt, the conversation and the tools, as sent. */
export interface ModelCallInput {
  history: unknown[];
  systemPrompt: string;
  tools: unknown[];
  /** The identity the gateway minted for this call, when it named it. */
  call?: ModelCallIdentity;
}

/**
 * The assembly record for one call, in the shape the trajectory viewer reads.
 *
 * The built-in loop's dynamic assembler reports the system prompt as the ordered sections it
 * admitted, each with the component that contributed it, which is how the viewer can say where
 * every part of the prompt came from. JiuwenSwarm owns its own loop and hands over the prompt it
 * assembled whole, with no section boundaries to report — but the source is not therefore unknown:
 * it is JiuwenSwarm, and the prompt recorded here is exactly the one that was sent. Reporting that
 * as the one section it is tells the reader the truth; leaving the trace out made the viewer label
 * the block "origin unavailable", which is a stronger claim than the backend's actual limitation.
 */
function assemblyTrace(input: ModelCallInput, executor: string): Record<string, unknown> {
  const section = { id: `${executor}-system`, slot: "system", contributorId: executor, content: input.systemPrompt };
  return {
    admitted: { sections: [section] },
    renderedContext: { sectionIds: [section.id] },
    // Not "dynamic" (this process assembled nothing) and not "legacy": an external executor did.
    selectedPath: "external",
  };
}

/** One component of a state checkpoint, identified and hashed the way the built-in loop does its own. */
export function stateProvider(id: string, read: () => unknown | Promise<unknown>,
  fidelity: "captured" | "reference-only" = "captured"): StateProvider {
  return {
    id,
    capture: async () => {
      const value = jsonValue(await read());
      return { id, schemaVersion: 1, revision: createHash("sha256").update(canonicalState(value)).digest("hex"), value, fidelity };
    },
  };
}

/**
 * Record the model and tool boundaries an external executor exposes to ScienceDiscovery.
 *
 * JiuwenSwarm owns the loop, but every model call passes through the run's model gateway and every tool result
 * through this process, so the same `AgentVersionRecorder` records each turn: the exact model input before the
 * call, the model's answer after it, the tool observations, and the step once the next call (or the end of the
 * run) shows the turn is over. Events are tagged with the recorder's evidence, which is how the trajectory view
 * ties them to the model input they belong to.
 */
export class ExternalAgentTrajectory {
  private readonly recorder?: AgentVersionRecorder<never, ModelCallInput, unknown>;
  /**
   * `modelRequest` increments before it records, so this starts one below the first turn number.
   * The built-in loop counts `for (let turn = 0; …)`, and the trajectory's own readers rely on that
   * number meaning the same thing under either executor — an export marks where a Run began by its
   * turn-0 records, which numbering from 1 left with no turn 0 at all.
   */
  private turn = -1;
  /**
   * The response id this call announced, captured synchronously from
   * `assistant.response.started` and handed to the completion record as data.
   * The recorder's own field is cleared from inside the recording queue, so
   * reading it when that queue drains could lose the id for the call that had
   * just answered (#1133).
   */
  private callResponseId?: string;
  /** Ids the completion records for a turn carry, awaiting that turn's announcement. */
  private readonly recordedResponseIds = new Map<number, Set<string>>();
  /** The turn each dispatched call was given, keyed by the identity the gateway minted for it. */
  private readonly callTurns = new Map<ModelCallIdentity, number>();
  private sequence = 0;
  private pending?: { history: unknown[]; modelTurn: ModelTurn; turn: number };
  private readonly results = new Map<string, { content: string; details?: unknown; isError: boolean }>();
  private queue = Promise.resolve();
  private readonly readRuntime: () => unknown;
  private readonly readAuthorities: () => Promise<unknown>;
  private readonly trajectoryId: string;
  private readonly sessionId: string;
  private readonly dataDir: string;
  private stateCapture?: { providers: readonly StateProvider[]; scope: string; signal: AbortSignal };
  private lastSnapshotMetrics?: CommittedSnapshotMetrics;
  private lastStateCaptureMetrics?: StateCaptureMetrics;
  private lastModelCompletedAt?: number;
  private lastToolObservedAt?: number;
  private lastModelCompletedMs?: number;

  constructor(options: NativeAgentOptions, private readonly executor: "jiuwenswarm" | "hyperbot" = "jiuwenswarm") {
    this.dataDir = options.config.dataDir;
    this.sessionId = options.sessionId;
    this.readRuntime = () => ({ executor });
    // The same fallback the recorder's own assembler uses, so a view reports what a viewless
    // capture would have read.
    this.readAuthorities = options.versioning?.readAuthorities ?? (async () => ({}));
    this.trajectoryId = options.versioning?.trajectoryId ?? "";
    if (options.versioning) {
      this.recorder = new AgentVersionRecorder(options.config.dataDir, options.workspaceRoot, options.versioning, this.readRuntime);
    }
  }

  /**
   * The component states this run's turns are recorded against.
   *
   * A state snapshot carries a `checkpoint` — the component ids, revisions and fidelity the trajectory
   * viewer lists under "Component states" — only when the state was assembled through a `StateView`.
   * The built-in loop builds that view inside its context assembler; JiuwenSwarm owns the loop, so
   * nothing on this path ever built one and every snapshot went out without a checkpoint at all. The
   * components are in this process regardless (the same tool registry, the same durable context, the
   * same workspace), so they are captured here instead.
   *
   * What this checkpoint claims is narrower than the built-in loop's, and deliberately so: there it
   * records the state the turn was *assembled from*, while here it records the state read at the call
   * — JiuwenSwarm assembled the prompt itself, out of process. `tools` is ScienceDiscovery's registry,
   * which is what the bridge exposes and what every tool result came back through; JiuwenSwarm's own
   * native tools do not pass through it and are not in it.
   */
  useStateProviders(input: { providers: readonly StateProvider[]; scope: string; signal: AbortSignal }): void {
    if (!this.recorder) return;
    this.stateCapture = {
      providers: [
        ...input.providers,
        this.recorder.workspaceStateProvider((metrics) => { this.lastSnapshotMetrics = metrics; }),
        stateProvider("runtime", () => this.readRuntime()),
        stateProvider("authorities", () => this.readAuthorities(), "reference-only"),
      ],
      scope: input.scope,
      signal: input.signal,
    };
  }

  /**
   * Recording must not end a run that is otherwise fine. Without a view the snapshot is exactly what
   * it was before any of this existed, minus the checkpoint, and the reason is logged rather than lost.
   */
  private async captureState(turn: number): Promise<StateView | undefined> {
    const capture = this.stateCapture;
    if (!capture) return undefined;
    this.lastSnapshotMetrics = undefined;
    this.lastStateCaptureMetrics = undefined;
    try {
      return await captureStateView({
        id: `${this.trajectoryId}:${turn}`,
        providers: capture.providers,
        scope: capture.scope,
        signal: capture.signal,
        onMetrics: (metrics) => { this.lastStateCaptureMetrics = metrics; },
      });
    } catch (error) {
      console.warn(`[${this.executor}-trajectory] state capture for turn ${turn} failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  get enabled(): boolean {
    return Boolean(this.recorder);
  }

  async start(behavior: unknown): Promise<void> {
    await this.recorder?.initialize(behavior, []);
  }

  /** Serialized: JiuwenSwarm can overlap requests (a title while the turn runs); the recorder takes one at a time. */
  private stage<T>(name: string, operation: () => Promise<T>): Promise<T> {
    return recordingStage(name, { sessionId: this.sessionId, trajectoryId: this.trajectoryId, turn: this.turn },
      operation, this.stateCapture?.signal);
  }

  private run(name: string, step: () => Promise<void>): Promise<void> {
    const ready = this.stage(`${name}.queue`, () => this.queue.catch(() => undefined));
    this.queue = ready.then(step, step);
    return trackRecordingWork(this.dataDir, this.queue);
  }

  /** A model call is about to be made: the turn before it is over, and this one begins with its exact input. */
  modelRequest(input: ModelCallInput): Promise<void> {
    if (!this.recorder) return Promise.resolve();
    const enteredAt = performance.now();
    const prevBoundaryAt = Math.max(this.lastModelCompletedAt ?? 0, this.lastToolObservedAt ?? 0);
    const interTurnGapMs = prevBoundaryAt > 0 ? Math.round(enteredAt - prevBoundaryAt) : undefined;
    return this.run("model_request", async () => {
      const queueWaitMs = Math.round(performance.now() - enteredAt);
      // This is one tool/model boundary: the previous turn's after-state and
      // the next turn's before-state may share its freshly verified tree.
      // Keep the in-memory barrier's double reads while holding the workspace
      // lease once; never cache by file metadata or reuse across boundaries.
      const tCapture = performance.now();
      const view = await this.stage("capture_state", () => this.captureState(this.turn + 1));
      const captureStateMs = Math.round(performance.now() - tCapture);
      const tCommit = performance.now();
      await this.stage("commit_pending", () => this.commitPending(view?.read<AgentStateRef>("workspace")));
      const commitPendingMs = Math.round(performance.now() - tCommit);
      const prevCommitTiming = this.recorder!.consumeTurnTiming();
      this.turn += 1;
      // The call's own number, taken while this queued step owns the counter. Held against the
      // identity the gateway minted, so a call that finishes after a later one was dispatched still
      // reports its own turn and id (#1133).
      const turn = this.turn;
      if (input.call) this.callTurns.set(input.call, turn);
      this.callResponseId = undefined;
      const history = input.history as never[];
      // Capture the input checkpoint before writing the turn's before-state to avoid an extra
      // workspace scan. A failed view capture still falls back to the ordinary before-state.
      const tBefore = performance.now();
      await this.stage("before_turn", () => this.recorder!.beforeTurn({ turn, history },
        () => Promise.resolve(view)));
      const beforeTurnMs = Math.round(performance.now() - tBefore);
      // The trace is a separate entry point, not part of the assembly argument: `afterAssembly`
      // reads only `modelInput` and folds in whatever `trace()` last recorded. The built-in loop
      // calls them in this order too (its assembler's onTrace runs before the turn is assembled).
      this.recorder!.trace(assemblyTrace(input, this.executor));
      const tAssembly = performance.now();
      await this.stage("after_assembly", () => this.recorder!.afterAssembly({ turn, assembly: { history, modelInput: input } }));
      const afterAssemblyMs = Math.round(performance.now() - tAssembly);
      const assemblyTiming = this.recorder!.consumeTurnTiming();
      const totalPrepareMs = Math.round(performance.now() - enteredAt);
      const timingSummary = {
        executor: this.executor, sessionId: this.sessionId, trajectoryId: this.trajectoryId, turn,
        ...(interTurnGapMs !== undefined ? { interTurnGapMs } : {}),
        ...(this.lastModelCompletedMs !== undefined ? { prevModelCompletedMs: this.lastModelCompletedMs } : {}),
        queueWaitMs, captureStateMs, commitPendingMs, beforeTurnMs, afterAssemblyMs, totalPrepareMs,
        ...(this.lastStateCaptureMetrics ? {
          stateCapture: {
            attempts: this.lastStateCaptureMetrics.attempts,
            providerMs: Object.fromEntries(Object.entries(this.lastStateCaptureMetrics.providerMs).map(([k, v]) => [k, Math.round(v)])),
          },
        } : {}),
        ...(this.lastSnapshotMetrics ? { workspaceSnapshot: summarizeSnapshotMetrics(this.lastSnapshotMetrics) } : {}),
        ...(Object.keys(prevCommitTiming).length ? { prevCommit: prevCommitTiming } : {}),
        assembly: assemblyTiming,
      };
      this.lastModelCompletedMs = undefined;
      runLog.info("trajectory.turn_timing", timingSummary);
      if (process.env.SCIENCE_AGENT_TRACE_GATEWAY_PROGRESS === "1" || totalPrepareMs >= 2_000) {
        console.info(`[trajectory-timing] ${JSON.stringify(timingSummary)}`);
      }
    });
  }

  /** The model answered the call named by `call`, if the gateway named it. */
  modelCompleted(turn: ModelTurn, history: unknown[], call?: ModelCallIdentity): Promise<void> {
    if (!this.recorder) return Promise.resolve();
    // Bound to this call, never to the shared field: JiuwenSwarm's own sub-agents share the run's
    // gateway (`jiuwenswarm-model-gateway.ts`, `recoversWithheldCalls`), so two observed calls can be
    // in flight — dispatch A, dispatch B, complete A must still record A's id and A's turn. The
    // field is only the fallback for a call the gateway did not name.
    const boundTurn = call ? this.callTurns.get(call) ?? this.turn : this.turn;
    const responseId = call?.responseId ?? this.callResponseId;
    if (call) this.callTurns.delete(call);
    // What this turn's record was written with, kept beside the fallback rather than in it: an
    // announcement that arrives afterwards is compared against this, so an adapter from before the
    // id was minted upstream is reported instead of silently naming the response twice.
    if (responseId) {
      const recorded = this.recordedResponseIds.get(boundTurn) ?? new Set<string>();
      recorded.add(responseId);
      this.recordedResponseIds.set(boundTurn, recorded);
    }
    const identity = { turn: boundTurn, ...(responseId ? { responseId } : {}) };
    return this.run("model_completed", async () => {
      const t0 = performance.now();
      await this.stage("model_completed", () => this.recorder!.modelCompleted(turn, identity));
      this.lastModelCompletedMs = Math.round(performance.now() - t0);
      this.lastModelCompletedAt = performance.now();
      this.pending = { history: [...history, turn.assistantMessage], modelTurn: turn, turn: boundTurn };
    });
  }

  /** A tool finished (one of ours, through the bridge, or one of JiuwenSwarm's own). */
  async observe(input: { call: { args: unknown; id: string; name: string }; content: string; details?: unknown; isError: boolean }): Promise<void> {
    if (!this.recorder) return;
    this.results.set(input.call.id, { content: input.content, isError: input.isError, ...(input.details !== undefined ? { details: input.details } : {}) });
    await this.recorder.recordObservation({ ...input, call: input.call as never, sequence: this.sequence++ });
    this.lastToolObservedAt = performance.now();
  }

  /** The evidence an event carries: which run, turn, response and model input it belongs to. */
  evidence(event: { type: string; responseId?: unknown; turn?: unknown }): AgentEventEvidence | undefined {
    if (!this.recorder) return undefined;
    // The turn is not decoration on a `turn_start`: the recorder assigns it to `currentTurn` and
    // stamps everything recorded afterwards with it. This executor's `turn_start` carries no turn
    // (the built-in runtime's does), so forwarding the event as it arrived set `currentTurn` to
    // undefined and every later record — the turn's own model.completed included — went out with no
    // turn at all. The authoritative number is this class's own counter, the one `beforeTurn` and
    // `afterAssembly` already use, so send that rather than trusting whatever the event carried.
    const runEvent = event.type === "response_start"
      ? { type: "response_start", responseId: String(event.responseId), turn: this.turn }
      : { type: event.type, turn: this.turn };
    // Remembered for the completion record of this same call; the recorder's
    // copy of the field lives only until the next turn's `beforeTurn` clears it.
    // An adapter from before the id was minted upstream announces its own, which
    // no longer matches the record this call already wrote: say so instead of
    // silently recording two names for one response. The comparison needs an
    // unambiguous record, so it waits until no other turn is awaiting an
    // announcement — an overlapping run would otherwise alarm about an id that
    // belongs to the call still in flight.
    if (event.type === "response_start") {
      const announced = String(event.responseId);
      const recorded = this.recordedResponseIds.get(this.turn);
      if (recorded !== undefined) {
        const ids = [...recorded];
        this.recordedResponseIds.delete(this.turn);
        // Only an unambiguous record can be compared: with another call still in
        // flight the announcement may belong to that one, and a false alarm sends
        // an operator after an id swap that did not happen.
        if (this.recordedResponseIds.size === 0 && ids.length > 0 && !ids.includes(announced)) {
          console.warn(`[${this.executor}-trajectory] adapter announced ${announced} for a call recorded as ${ids.join(", ")}`);
        }
      }
      this.callResponseId = announced;
    }
    return this.recorder.event(runEvent as never);
  }

  /** The run ended: commit the last turn and let the records reach the run's stream. */
  finish(): Promise<void> {
    if (!this.recorder) return Promise.resolve();
    return this.run("finish", async () => {
      try {
        await this.stage("finish.commit_pending", () => this.commitPending());
        await this.stage("finish.flush_events", () => this.recorder!.flushEvents());
      } finally {
        this.recorder!.close();
      }
    });
  }

  private async commitPending(capturedWorkspace?: AgentStateRef): Promise<void> {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    const results = pending.modelTurn.toolCalls.map((call) => {
      const result = this.results.get(call.id) ?? { content: "", isError: true };
      return {
        content: result.content, isError: result.isError, ...(result.details !== undefined ? { details: result.details } : {}),
        message: { role: "tool", tool_call_id: call.id, content: result.content },
      };
    });
    await this.recorder!.afterTurn({
      turn: pending.turn, history: pending.history as never[], modelTurn: pending.modelTurn as never, results: results as never,
    }, capturedWorkspace);
  }
}

function summarizeSnapshotMetrics(metrics: CommittedSnapshotMetrics) {
  return {
    reusedHead: metrics.reusedHead,
    external: metrics.external,
    busyFallback: metrics.busyFallback,
    lockWaitMs: Math.round(metrics.lockWaitMs),
    snapshotMs: Math.round(metrics.snapshotMs),
    refCommitMs: Math.round(metrics.refCommitMs),
    totalMs: Math.round(metrics.totalMs),
    ...(metrics.snapshot ? {
      files: metrics.snapshot.files,
      bytesHashed: metrics.snapshot.bytesHashed,
      bytesCopied: metrics.snapshot.bytesCopied,
      cacheHits: metrics.snapshot.cacheHits,
      reverifiedObjects: metrics.snapshot.reverifiedObjects,
      workerHashedFiles: metrics.snapshot.workerHashedFiles,
      hashMs: Math.round(metrics.snapshot.hashMs),
      treePutMs: Math.round(metrics.snapshot.treePutMs),
    } : {}),
  };
}
