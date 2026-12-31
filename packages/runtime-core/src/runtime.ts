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

/**
 * Provider- and domain-neutral Agent Loop.
 *
 * The core owns only universal orchestration invariants. Prompt construction,
 * context compaction, tool governance, permissions, provenance, MCP routing,
 * and provider protocols are supplied through ports by the composition root.
 */

import {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  resolveMaxParallelToolCalls,
  scheduleToolCalls,
  type ToolExecutionMode,
} from "./tool-scheduler.js";

/**
 * Hard safety net against a runaway model loop; the wall-clock budgets remain
 * the primary bound (`runTimeoutMs` / `runIdleTimeoutMs`).
 *
 * It lives next to the loop it bounds so the number a caller is told about and
 * the number the loop enforces cannot drift apart (#1106).
 */
export const MODEL_TURN_CEILING = 128;

/**
 * The turn bound a run will actually enforce.
 *
 * A caller may ask for fewer turns (a subagent budget, for instance). Asking for
 * more than the ceiling is accepted but does not raise it: the ceiling exists to
 * stop a runaway loop. Callers that care must report both numbers rather than
 * assuming the requested one is in force.
 */
export function effectiveModelTurns(configured?: number): number {
  if (configured === undefined) return MODEL_TURN_CEILING;
  const asked = Math.trunc(configured);
  if (!Number.isFinite(asked) || asked < 1) return MODEL_TURN_CEILING;
  return Math.min(asked, MODEL_TURN_CEILING);
}

export type RuntimeMessage = Record<string, unknown> & { role?: string };

export interface RuntimeToolCall {
  args: Record<string, unknown>;
  argsParseError?: string;
  id: string;
  name: string;
}

export interface ContextAssembly<TMessage extends RuntimeMessage, TModelInput> {
  /** The authoritative history after context policies such as compaction. */
  history: TMessage[];
  /** Opaque, provider-adapter-specific input passed to ModelClient. */
  modelInput: TModelInput;
}

export interface ContextRecovery {
  /** 1-based rebuild count within the turn. */
  attempt: number;
  reason: "model-input-overflow" | "output-limit" | "preamble";
}

export interface ContextInputBudgetDetails {
  /** Conservative estimate of the rendered model input. */
  estimatedInputTokens: number;
  /** Effective input ceiling after output reservation. */
  maxInputTokens: number;
  modelContextTokens?: number;
  outputReserveTokens?: number;
  windowTokens?: number;
}

/**
 * Raised by a ContextAssembler when its own estimate exceeds the effective
 * input budget. Carrying structured figures lets the runtime enter the same
 * one-shot recovery path as a provider-side context-window overflow.
 */
export class ContextInputBudgetError extends Error {
  readonly code = "CONTEXT_INPUT_BUDGET_EXCEEDED";
  readonly details: ContextInputBudgetDetails;

  constructor(details: ContextInputBudgetDetails) {
    super(
      `Required model input needs approximately ${details.estimatedInputTokens} tokens, exceeding the model-aware input budget ${details.maxInputTokens} after output reservation`,
    );
    this.name = "ContextInputBudgetError";
    this.details = details;
  }
}

export interface ContextAssembler<TMessage extends RuntimeMessage, TModelInput> {
  assemble(input: {
    history: readonly TMessage[];
    /** Present only for a forced rebuild after provider overflow or output limit. */
    recovery?: ContextRecovery;
    signal: AbortSignal;
    turn: number;
    onProgress: () => void;
  }): Promise<ContextAssembly<TMessage, TModelInput>>;
}

export interface ModelClientObserver {
  onProgress(): void;
  onTextDelta(delta: string): void;
  onThinkingDelta(delta: string): void;
}

export interface ModelTurn<TMessage extends RuntimeMessage, TUsage> {
  assistantMessage: TMessage;
  toolCalls: RuntimeToolCall[];
  usage?: TUsage;
  /** The provider cut this turn at `max_tokens`. Carried so a run that ends
   *  with neither text nor a tool call can say why instead of looking idle. */
  truncated?: boolean;
}

export interface ModelClient<TMessage extends RuntimeMessage, TModelInput, TUsage> {
  /** Provider adapter owns recognition of its wire-level overflow errors. */
  isInputTooLargeError?(error: unknown): boolean;
  invoke(
    input: TModelInput,
    signal: AbortSignal,
    observer: ModelClientObserver,
  ): Promise<ModelTurn<TMessage, TUsage>>;
}

export interface ToolDispatchResult<TMessage extends RuntimeMessage> {
  /** Domain/UI-facing tool result payload. */
  content: string;
  /** Full structured tool result payload, when the concrete tool provides one. */
  details?: unknown;
  isError: boolean;
  /** Canonical message appended to the model history. */
  message: TMessage;
}

export interface PreparedToolBatch<TMessage extends RuntimeMessage> {
  /** Fail-closed scheduling classification; only an explicit parallel result overlaps. */
  executionMode?(call: RuntimeToolCall): ToolExecutionMode;
  execute(call: RuntimeToolCall, signal: AbortSignal): Promise<ToolDispatchResult<TMessage>>;
}

export interface ToolDispatcher<TMessage extends RuntimeMessage> extends PreparedToolBatch<TMessage> {
  /**
   * Optional per-model-step policy seam. It may replace individual calls with
   * deterministic no-op results, but the Runtime still owns bounded scheduling,
   * ordering, cancellation, and durable Step boundaries.
   */
  prepareBatch?(calls: readonly RuntimeToolCall[]): PreparedToolBatch<TMessage>;
}

export type AgentLoopPhase =
  | "idle"
  | "assembling_context"
  | "calling_model"
  | "executing_tools"
  | "waiting_external"
  | "suspended"
  | "completed"
  | "cancelled"
  | "failed";

/** A tool-level loop guard stopped a repeated call and the run must not continue. */
interface ToolLoopStop {
  attempts?: number;
  message?: string;
}

function findToolLoopStop(results: readonly ToolDispatchResult<RuntimeMessage>[]): ToolLoopStop | undefined {
  for (const result of results) {
    if (!result.isError || typeof result.details !== "object" || result.details === null) continue;
    const error = (result.details as { error?: unknown }).error;
    if (typeof error !== "object" || error === null) continue;
    const record = error as { attempts?: unknown; code?: unknown; message?: unknown };
    if (record.code !== "TOOL_LOOP_DETECTED") continue;
    return {
      ...(typeof record.attempts === "number" ? { attempts: record.attempts } : {}),
      ...(typeof record.message === "string" ? { message: record.message } : {}),
    };
  }
  return undefined;
}

export interface AgentLoopState<TMessage extends RuntimeMessage> {
  history: TMessage[];
  phase: AgentLoopPhase;
  turn: number;
}

export interface RunTransition {
  phase: AgentLoopPhase;
  turn: number;
}

const TERMINAL_PHASES: ReadonlySet<AgentLoopPhase> = new Set(["suspended", "completed", "cancelled", "failed"]);

const phaseSet = (...phases: AgentLoopPhase[]): ReadonlySet<AgentLoopPhase> => new Set(phases);
const NEXT_PHASES: Readonly<Record<AgentLoopPhase, ReadonlySet<AgentLoopPhase>>> = Object.freeze({
  idle: phaseSet("assembling_context", "cancelled", "failed"),
  assembling_context: phaseSet("calling_model", "waiting_external", "cancelled", "failed"),
  calling_model: phaseSet("assembling_context", "executing_tools", "waiting_external", "completed", "cancelled", "failed"),
  executing_tools: phaseSet("assembling_context", "waiting_external", "suspended", "completed", "cancelled", "failed"),
  waiting_external: phaseSet("assembling_context", "calling_model", "executing_tools", "cancelled", "failed"),
  suspended: phaseSet(),
  completed: phaseSet(),
  cancelled: phaseSet(),
  failed: phaseSet(),
});

/** Pure transition reducer used by the loop and independently testable. */
export function reduceRunState<TMessage extends RuntimeMessage>(
  state: AgentLoopState<TMessage>,
  transition: RunTransition,
): AgentLoopState<TMessage> {
  if (state.phase === transition.phase && state.turn === transition.turn) return state;
  if (!NEXT_PHASES[state.phase].has(transition.phase)) {
    throw new Error(`Invalid AgentLoop transition: ${state.phase} -> ${transition.phase}`);
  }
  return { ...state, phase: transition.phase, turn: transition.turn };
}

export type RunEvent<TUsage> =
  | { state: AgentLoopPhase; turn: number; type: "state_changed" }
  | { type: "turn_start"; turn: number }
  /** One actual model invoke attempt begins. All text/thinking deltas of the
   *  attempt share `responseId`; a retry (e.g. input-overflow recovery) or a
   *  new turn starts a fresh identity. */
  | { responseId: string; turn: number; type: "response_start" }
  | { delta: string; kind: "text" | "thinking"; responseId: string; type: "model_delta" }
  /** The model invoke attempt settled (completed, failed, or aborted mid-invoke).
   *  Terminal for the responseId only — a run continues with the next attempt. */
  | { responseId: string; turn: number; type: "response_settled" }
  | { call: RuntimeToolCall; type: "tool_execution_start" }
  | { call: RuntimeToolCall; content: string; details?: unknown; isError: boolean; type: "tool_execution_end" }
  | { type: "model_usage"; usage: TUsage }
  /** Messages the reader sent while this run was working entered the history at
   *  this turn boundary. `count` is how many; the messages themselves are the
   *  caller's (they were pulled from it), so the event stays a signal. */
  | { count: number; turn: number; type: "user_message_inserted" }
  | { attempt: number; reason: ContextRecovery["reason"]; turn: number; type: "context_recovery" }
  /** The continuation itself ended on another preamble; no further invocation. */
  | { type: "completed"; preamblePersisted?: boolean; truncated?: boolean; usage?: TUsage };

export type RunEventSink<TUsage> = (event: RunEvent<TUsage>) => void;

export interface ExternalWaitHandle {
  readonly id: string;
  release(): void;
}

type ExternalWaitListener = (activeCount: number) => void;

/**
 * Run-scoped coordination for permission prompts and other external waits.
 * Every handle is independent and idempotent; one approval can never release
 * or reject another pending action.
 */
export class ExternalWaitController {
  private readonly active = new Set<string>();
  private readonly listeners = new Set<ExternalWaitListener>();
  private nextId = 0;

  get activeCount(): number {
    return this.active.size;
  }

  begin(label = "external"): ExternalWaitHandle {
    const id = `${label}:${this.nextId += 1}`;
    this.active.add(id);
    this.notify();
    let released = false;
    return Object.freeze({
      id,
      release: () => {
        if (released) return;
        released = true;
        this.active.delete(id);
        this.notify();
      },
    });
  }

  subscribe(listener: ExternalWaitListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener(this.active.size);
  }
}

/** Awaited durable boundary, unlike best-effort event observers. Failures stop the run. */
export interface TurnLifecycle<TMessage extends RuntimeMessage, TModelInput, TUsage> {
  beforeTurn(input: { turn: number; history: TMessage[] }): Promise<void>;
  afterAssembly(input: { turn: number; assembly: ContextAssembly<TMessage, TModelInput> }): Promise<void>;
  afterTurn(input: { turn: number; history: TMessage[]; modelTurn: ModelTurn<TMessage, TUsage>; results: ToolDispatchResult<TMessage>[] }): Promise<void>;
}

export interface AgentLoopOptions<TMessage extends RuntimeMessage, TModelInput, TUsage> {
  contextAssembler: ContextAssembler<TMessage, TModelInput>;
  eventSink?: RunEventSink<TUsage>;
  maxModelTurns: number;
  maxParallelToolCalls?: number;
  modelClient: ModelClient<TMessage, TModelInput, TUsage>;
  toolDispatcher: ToolDispatcher<TMessage>;
  waitController?: ExternalWaitController;
  turnLifecycle?: TurnLifecycle<TMessage, TModelInput, TUsage>;
  /** Bounded in-turn recovery for a turn cut at the output token limit. */
  outputRecovery?: {
    /** Build the user message that asks the model to continue after a truncation. */
    feedback(truncatedTurn: ModelTurn<TMessage, TUsage>, attempt: number): TMessage;
    /** Which turns are eligible; default is a truncated turn with no tool call. */
    eligible?(turn: ModelTurn<TMessage, TUsage>): boolean;
    /** Extra attempts after the first truncated turn; defaults to 2. */
    maxRecoveries?: number;
  };
  /**
   * Bounded in-turn continuation for a tool-using turn that ended on a
   * preamble instead of a result (#1583).
   *
   * The caller owns the domain predicate: the loop only knows whether this run
   * executed at least one tool and whether the turn already used its one extra
   * invocation. The continued invocation keeps the same turn number, so elapsed
   * time and usage describe one turn rather than two.
   */
  preambleRecovery?: {
    /** Whether this terminal turn only announced a next step. */
    eligible(input: {
      history: readonly TMessage[];
      turn: ModelTurn<TMessage, TUsage>;
      usedTool: boolean;
    }): boolean;
    /** Build the user message that asks for the result, not another plan. */
    feedback(turn: ModelTurn<TMessage, TUsage>, attempt: number): TMessage;
    /** Extra invocations per run; a preamble continuation is at most 1. */
    maxRecoveries?: number;
  };
  /** Called only after the tool batch and its durable Step have committed. */
  suspendAfterTurn?: (input: { turn: number; history: TMessage[] }) => boolean | Promise<boolean>;
  /**
   * User messages that arrived while this run was working, to be taken in at
   * the next turn boundary.
   *
   * A message the reader sends "now" — rather than waiting for the head of the
   * queue — has to enter the conversation the model is already having, not
   * start a second run beside it. The loop is the only place that can do that:
   * it owns `state.history`, and a boundary is the only moment where a message
   * lands between two turns instead of cutting one in half.
   *
   * The loop calls this once per turn, after `beforeTurn` has observed the
   * history and before the assembler reads it, and appends whatever comes back
   * to `state.history`. Returning nothing is the ordinary case (most turns have
   * no message waiting) and costs nothing beyond the call.
   *
   * It is a pull, not a push, and deliberately so: an external caller must not
   * be able to reach into `state.history` between turns, because the durable
   * Step and the assembler both read that array and a write landing between
   * them would describe a history the model never saw. `beforeTurn` was the
   * tempting place for this and cannot do it — it receives a clone and returns
   * `void`, so it can observe a boundary but never cross one.
   *
   * These are ordinary user messages: they are not recovery feedback, and the
   * loop gives them no special treatment after inserting them. Whatever they
   * turn out to be — a new instruction, a correction, an answer to a question
   * the model asked — is the caller's business, and the model reads them the
   * same way it reads anything else the reader typed.
   */
  pendingUserMessages?: () => TMessage[];
  /**
   * How to add one turn's usage to the run's running total.
   *
   * `usage` on the result used to be the last turn's figure, overwritten every
   * turn (#1109), which made one row of the usage ledger describe one turn while
   * its timestamps described the whole run. The loop cannot add `TUsage` itself
   * — it does not know the shape — so a caller that wants a total supplies this;
   * without it the previous behaviour is kept for callers that mean "latest".
   */
  accumulateUsage?: (previous: TUsage | undefined, next: TUsage) => TUsage;
}

export interface AgentLoopResult<TMessage extends RuntimeMessage, TUsage> {
  history: TMessage[];
  suspended?: boolean;
  turns: number;
  /** The run's usage when `accumulateUsage` is supplied, otherwise the last turn's. */
  usage?: TUsage;
  /** How many turns reported usage; absent when the caller did not ask for a total. */
  turnsWithUsage?: number;
}

export class AgentLoop<TMessage extends RuntimeMessage, TModelInput, TUsage> {
  private state: AgentLoopState<TMessage> = { history: [], phase: "idle", turn: 0 };
  private readonly options: Readonly<AgentLoopOptions<TMessage, TModelInput, TUsage>>;
  private activePhase: AgentLoopPhase = "idle";

  constructor(options: AgentLoopOptions<TMessage, TModelInput, TUsage>) {
    if (!Number.isInteger(options.maxModelTurns) || options.maxModelTurns <= 0) {
      throw new Error("maxModelTurns must be a positive integer");
    }
    const maxParallelToolCalls = resolveMaxParallelToolCalls(options.maxParallelToolCalls);
    // Copy and freeze the run registry. Mutating caller-owned composition
    // objects after construction cannot alter an in-flight run.
    this.options = Object.freeze({ ...options, maxParallelToolCalls });
  }

  snapshot(): AgentLoopState<TMessage> {
    return structuredClone(this.state);
  }

  async run(history: readonly TMessage[], signal: AbortSignal, onProgress: () => void): Promise<AgentLoopResult<TMessage, TUsage>> {
    if (this.state.phase !== "idle") throw new Error("AgentLoop instances execute exactly once");
    this.state = { history: structuredClone([...history]), phase: "idle", turn: 0 };
    let usage: TUsage | undefined;
    let turnsWithUsage = 0;
    // Run-scoped, not turn-scoped: a continuation that calls tools must not
    // earn a second continuation when its next turn also stops on a preamble.
    let usedTool = false;
    let preambleRecoveries = 0;
    // One figure per turn, added into the run's total when the caller supplied a
    // shape-aware adder (#1109). Without one, `usage` keeps its old meaning.
    const recordUsage = (next: TUsage) => {
      turnsWithUsage += 1;
      usage = this.options.accumulateUsage ? this.options.accumulateUsage(usage, next) : next;
      this.emit({ type: "model_usage", usage: next });
    };
    const unsubscribeWait = this.options.waitController?.subscribe((activeCount) => {
      if (this.isTerminal(this.state.phase)) return;
      if (activeCount > 0 && this.state.phase !== "waiting_external") {
        this.transition("waiting_external", this.state.turn, false);
      } else if (activeCount === 0 && this.state.phase === "waiting_external") {
        this.transition(this.activePhase, this.state.turn, false);
      }
    });
    try {
      for (let turn = 0; turn < this.options.maxModelTurns; turn += 1) {
        // One monotone rebuild counter per turn, shared by output-limit and
        // preamble recovery. Their events and trace filenames must not both
        // call themselves attempt 1 in the same turn.
        let recoveryAttempt = 0;
        this.raiseForAbort(signal);
        if (this.options.turnLifecycle) await this.options.turnLifecycle.beforeTurn({ turn, history: structuredClone(this.state.history) });
        this.raiseForAbort(signal);
        // A reader's "send now" lands here, between two turns: the previous
        // turn's assistant message and tool results are already in the
        // history, and the assembler below has not looked at it yet. Inserting
        // before the assembler is what makes the message part of this turn
        // rather than something the model is told about a turn later.
        //
        // The pull is drained, not sampled: two presses in one boundary both
        // belong to this turn, in the order the reader made them, and leaving
        // either behind would deliver it against the following turn's history
        // — a message that reads as an answer to work it never saw.
        const arriving = this.options.pendingUserMessages?.() ?? [];
        if (arriving.length > 0) {
          this.state.history.push(...structuredClone(arriving));
          this.emit({ type: "user_message_inserted", turn, count: arriving.length });
        }
        this.transition("assembling_context", turn);
        const assembleForTurn = async (recovery?: ContextRecovery) => {
          const assembled = await this.options.contextAssembler.assemble({
            history: this.state.history,
            ...(recovery ? { recovery } : {}),
            signal,
            turn,
            onProgress,
          });
          this.raiseForAbort(signal);
          this.state.history = [...assembled.history];
          if (this.options.turnLifecycle) await this.options.turnLifecycle.afterAssembly({ turn, assembly: structuredClone(assembled) });
          this.raiseForAbort(signal);
          return assembled;
        };
        const isInputOverflow = (error: unknown): boolean =>
          error instanceof ContextInputBudgetError
          || Boolean(this.options.modelClient.isInputTooLargeError?.(error));
        const recoverFromInputOverflow = async (): Promise<ContextAssembly<TMessage, TModelInput>> => {
          if (this.state.phase !== "assembling_context") this.transition("assembling_context", turn);
          recoveryAttempt += 1;
          this.emit({ type: "context_recovery", attempt: recoveryAttempt, reason: "model-input-overflow", turn });
          const recovered = await assembleForTurn({ attempt: recoveryAttempt, reason: "model-input-overflow" });
          this.transition("calling_model", turn);
          return recovered;
        };
        // The assembler's own model-aware budget check runs before the provider
        // call. Treat it like a provider-side overflow: one forced rebuild, then
        // surface the failure if the rebuilt input still cannot fit.
        let assembly!: ContextAssembly<TMessage, TModelInput>;
        let prepared: ContextAssembly<TMessage, TModelInput> | undefined;
        try {
          prepared = await this.options.contextAssembler.assemble({
            history: this.state.history,
            signal,
            turn,
            onProgress,
          });
        } catch (error) {
          if (!isInputOverflow(error) || signal.aborted) throw error;
          assembly = await recoverFromInputOverflow();
        }
        if (prepared) {
          assembly = prepared;
          this.raiseForAbort(signal);
          this.state.history = [...assembly.history];
          if (this.options.turnLifecycle) await this.options.turnLifecycle.afterAssembly({ turn, assembly: structuredClone(assembly) });
          this.raiseForAbort(signal);
          this.transition("calling_model", turn);
        }
        this.emit({ type: "turn_start", turn });
        let modelTurn: ModelTurn<TMessage, TUsage>;
        try {
          modelTurn = await this.invokeModel(assembly.modelInput, signal, turn, onProgress);
        } catch (error) {
          if (!isInputOverflow(error) || signal.aborted) throw error;
          assembly = await recoverFromInputOverflow();
          modelTurn = await this.invokeModel(assembly.modelInput, signal, turn, onProgress);
        }
        if (modelTurn.usage !== undefined) recordUsage(modelTurn.usage);
        this.raiseForAbort(signal);
        onProgress();
        // The same bounded output recovery applies to the first invocation and
        // to a preamble continuation: a continuation cut at max_tokens is the
        // same unfinished answer, not a new failure (#1583).
        const applyOutputRecovery = async (initial: ModelTurn<TMessage, TUsage>): Promise<ModelTurn<TMessage, TUsage>> => {
          const outputRecovery = this.options.outputRecovery;
          if (!outputRecovery) return initial;
          const maxRecoveries = outputRecovery.maxRecoveries ?? 2;
          const eligible = outputRecovery.eligible
            ?? ((turnResult) => turnResult.truncated === true && turnResult.toolCalls.length === 0);
          let recovered = initial;
          let recoveries = 0;
          while (eligible(recovered) && recoveries < maxRecoveries) {
            recoveries += 1;
            recoveryAttempt += 1;
            this.raiseForAbort(signal);
            // Never replay the truncated turn as a completed answer: append a
            // user message that asks for one small continuation instead.
            this.state.history.push(outputRecovery.feedback(recovered, recoveries));
            this.transition("assembling_context", turn);
            this.emit({ type: "context_recovery", attempt: recoveryAttempt, reason: "output-limit", turn });
            assembly = await this.options.contextAssembler.assemble({
              history: this.state.history,
              recovery: { attempt: recoveryAttempt, reason: "output-limit" },
              signal,
              turn,
              onProgress,
            });
            this.raiseForAbort(signal);
            this.state.history = [...assembly.history];
            if (this.options.turnLifecycle) await this.options.turnLifecycle.afterAssembly({ turn, assembly: structuredClone(assembly) });
            this.raiseForAbort(signal);
            this.transition("calling_model", turn);
            recovered = await this.invokeModel(assembly.modelInput, signal, turn, onProgress);
            if (recovered.usage !== undefined) recordUsage(recovered.usage);
            this.raiseForAbort(signal);
            onProgress();
          }
          return recovered;
        };
        modelTurn = await applyOutputRecovery(modelTurn);
        // A tool-free turn normally ends the run. Before accepting it as the
        // answer, give a tool-using turn that only promised a next step one
        // bounded continuation, in the same turn number so its cost is combined
        // with the invocation it continues (#1583).
        while (true) {
          this.state.history.push(modelTurn.assistantMessage);
          if (modelTurn.toolCalls.length > 0) break;
          const preamble = this.options.preambleRecovery;
          const maxRecoveries = preamble?.maxRecoveries ?? 1;
          const eligibleNow = preamble !== undefined && modelTurn.truncated !== true && usedTool
            && preamble.eligible({ history: this.state.history, turn: modelTurn, usedTool });
          const persisted = eligibleNow && preambleRecoveries > 0;
          if (!eligibleNow || preambleRecoveries >= maxRecoveries) {
            if (this.options.turnLifecycle) await this.options.turnLifecycle.afterTurn({ turn, history: structuredClone(this.state.history), modelTurn, results: [] });
            this.raiseForAbort(signal);
            this.transition("completed", turn);
            this.emit({
              type: "completed",
              ...(persisted ? { preamblePersisted: true } : {}),
              ...(usage !== undefined ? { usage } : {}),
              ...(modelTurn.truncated ? { truncated: true } : {}),
            });
            return { history: structuredClone(this.state.history), turns: turn + 1, ...(usage !== undefined ? { usage } : {}), ...(this.options.accumulateUsage ? { turnsWithUsage } : {}) };
          }
          preambleRecoveries += 1;
          recoveryAttempt += 1;
          this.raiseForAbort(signal);
          this.state.history.push(preamble.feedback(modelTurn, preambleRecoveries));
          this.transition("assembling_context", turn);
          this.emit({ type: "context_recovery", attempt: recoveryAttempt, reason: "preamble", turn });
          assembly = await this.options.contextAssembler.assemble({
            history: this.state.history,
            recovery: { attempt: recoveryAttempt, reason: "preamble" },
            signal,
            turn,
            onProgress,
          });
          this.raiseForAbort(signal);
          this.state.history = [...assembly.history];
          if (this.options.turnLifecycle) await this.options.turnLifecycle.afterAssembly({ turn, assembly: structuredClone(assembly) });
          this.raiseForAbort(signal);
          this.transition("calling_model", turn);
          modelTurn = await this.invokeModel(assembly.modelInput, signal, turn, onProgress);
          if (modelTurn.usage !== undefined) recordUsage(modelTurn.usage);
          this.raiseForAbort(signal);
          onProgress();
          modelTurn = await applyOutputRecovery(modelTurn);
        }

        usedTool = true;
        this.transition("executing_tools", turn);
        // The scheduler drains every started writer on failure/cancellation.
        // Only a successfully settled batch may reach the durable Step boundary.
        const batch = this.options.toolDispatcher.prepareBatch?.(modelTurn.toolCalls)
          ?? this.options.toolDispatcher;
        const results = await scheduleToolCalls({
          calls: modelTurn.toolCalls,
          classify: (call) => batch.executionMode?.(call) ?? "exclusive",
          execute: (call) => batch.execute(call, signal),
          maxParallelToolCalls: this.options.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS,
          onResult: (call, result) => {
            this.state.history.push(result.message);
            this.emit({
              type: "tool_execution_end",
              call,
              content: result.content,
              ...(result.details !== undefined ? { details: result.details } : {}),
              isError: result.isError,
            });
            onProgress();
          },
          onStart: (call) => this.emit({ type: "tool_execution_start", call }),
          signal,
        });
        this.raiseForAbort(signal);
        if (this.options.turnLifecycle) await this.options.turnLifecycle.afterTurn({ turn, history: structuredClone(this.state.history), modelTurn, results });
        this.raiseForAbort(signal);
        const loopStop = findToolLoopStop(results);
        if (loopStop) {
          const attempts = loopStop.attempts === undefined ? "" : ` after ${loopStop.attempts} identical calls`;
          throw new Error(
            `Tool loop detected (TOOL_LOOP_DETECTED)${attempts}; stopping the run before another model turn.`
            + `${loopStop.message ? ` ${loopStop.message}` : ""}`,
          );
        }
        if (await this.options.suspendAfterTurn?.({ turn, history: structuredClone(this.state.history) })) {
          this.raiseForAbort(signal);
          this.transition("suspended", turn);
          return { history: structuredClone(this.state.history), turns: turn + 1,
            suspended: true, ...(usage !== undefined ? { usage } : {}), ...(this.options.accumulateUsage ? { turnsWithUsage } : {}) };
        }
      }

      // Every allowed turn was spent and the model still had work to do. That is
      // not a finished run: reporting it as completed is what let a truncated
      // subagent reach its parent looking successful (#1106). The message carries
      // the bound so the failure classifier can name the budget, and the catch
      // block below records the terminal transition.
      throw Object.assign(new Error(`Agent exceeded maxTurns=${this.options.maxModelTurns}`), { code: "turn-limit" });
    } catch (error) {
      this.transition(signal.aborted ? "cancelled" : "failed", this.state.turn);
      throw error;
    } finally {
      unsubscribeWait?.();
    }
  }

  /** Each attempt owns its identity, including a recovery attempt that fails. */
  private async invokeModel(modelInput: TModelInput, signal: AbortSignal, turn: number, onProgress: () => void): Promise<ModelTurn<TMessage, TUsage>> {
    const responseId = globalThis.crypto.randomUUID();
    this.emit({ responseId, turn, type: "response_start" });
    const observer: ModelClientObserver = {
      onProgress,
      onTextDelta: (delta) => this.emit({ type: "model_delta", kind: "text", delta, responseId }),
      onThinkingDelta: (delta) => this.emit({ type: "model_delta", kind: "thinking", delta, responseId }),
    };
    try {
      return await this.options.modelClient.invoke(modelInput, signal, observer);
    } finally {
      this.emit({ responseId, turn, type: "response_settled" });
    }
  }

  private transition(phase: AgentLoopPhase, turn: number, remember = true): void {
    if (remember && phase !== "waiting_external") this.activePhase = phase;
    this.state = reduceRunState(this.state, { phase, turn });
    this.emit({ type: "state_changed", state: phase, turn });
  }

  private raiseForAbort(signal: AbortSignal): void {
    if (signal.aborted) throw new Error("Agent run cancelled");
  }

  private emit(event: RunEvent<TUsage>): void {
    // Event sinks are observers. Telemetry/UI projection failures must never
    // mutate the run state machine or create a second terminal transition.
    try { this.options.eventSink?.(event); } catch { /* observer isolation */ }
  }

  private isTerminal(phase: AgentLoopPhase): boolean {
    return TERMINAL_PHASES.has(phase);
  }
}

/** Explicit, typed composition root for the stable core ports. */
export class RuntimeBuilder<TMessage extends RuntimeMessage, TModelInput, TUsage> {
  private contextAssembler?: ContextAssembler<TMessage, TModelInput>;
  private eventSink?: RunEventSink<TUsage>;
  private maxModelTurns?: number;
  private maxParallelToolCalls = DEFAULT_MAX_PARALLEL_TOOL_CALLS;
  private modelClient?: ModelClient<TMessage, TModelInput, TUsage>;
  private toolDispatcher?: ToolDispatcher<TMessage>;
  private waitController?: ExternalWaitController;
  private turnLifecycle?: TurnLifecycle<TMessage, TModelInput, TUsage>;
  private outputRecovery?: AgentLoopOptions<TMessage, TModelInput, TUsage>["outputRecovery"];
  private preambleRecovery?: AgentLoopOptions<TMessage, TModelInput, TUsage>["preambleRecovery"];
  private suspendAfterTurn?: AgentLoopOptions<TMessage, TModelInput, TUsage>["suspendAfterTurn"];
  private accumulateUsage?: AgentLoopOptions<TMessage, TModelInput, TUsage>["accumulateUsage"];
  private pendingUserMessages?: AgentLoopOptions<TMessage, TModelInput, TUsage>["pendingUserMessages"];

  withContextAssembler(value: ContextAssembler<TMessage, TModelInput>): this { this.contextAssembler = value; return this; }
  withEventSink(value: RunEventSink<TUsage>): this { this.eventSink = value; return this; }
  withMaxModelTurns(value: number): this { this.maxModelTurns = value; return this; }
  withMaxParallelToolCalls(value: number): this { this.maxParallelToolCalls = value; return this; }
  withModelClient(value: ModelClient<TMessage, TModelInput, TUsage>): this { this.modelClient = value; return this; }
  withToolDispatcher(value: ToolDispatcher<TMessage>): this { this.toolDispatcher = value; return this; }
  withWaitController(value: ExternalWaitController): this { this.waitController = value; return this; }
  withTurnLifecycle(value: TurnLifecycle<TMessage, TModelInput, TUsage> | undefined): this { this.turnLifecycle = value; return this; }
  withOutputRecovery(value: AgentLoopOptions<TMessage, TModelInput, TUsage>["outputRecovery"]): this { this.outputRecovery = value; return this; }
  withPreambleRecovery(value: AgentLoopOptions<TMessage, TModelInput, TUsage>["preambleRecovery"]): this { this.preambleRecovery = value; return this; }
  withSuspendAfterTurn(value: AgentLoopOptions<TMessage, TModelInput, TUsage>["suspendAfterTurn"]): this { this.suspendAfterTurn = value; return this; }
  withAccumulateUsage(value: AgentLoopOptions<TMessage, TModelInput, TUsage>["accumulateUsage"]): this { this.accumulateUsage = value; return this; }
  /**
   * The turn boundary's pull. Spelled out here rather than left to the caller's
   * object literal because a builder is a closed list: a composition that names
   * a port the builder does not carry is silently dropped, and the loop then
   * runs with that port absent — which reads as "the boundary delivered
   * nothing" rather than as the wiring fault it is.
   */
  withPendingUserMessages(value: AgentLoopOptions<TMessage, TModelInput, TUsage>["pendingUserMessages"]): this { this.pendingUserMessages = value; return this; }

  build(): AgentLoop<TMessage, TModelInput, TUsage> {
    const missing = [
      !this.contextAssembler && "contextAssembler",
      !this.modelClient && "modelClient",
      !this.toolDispatcher && "toolDispatcher",
      this.maxModelTurns === undefined && "maxModelTurns",
    ].filter(Boolean);
    if (missing.length) throw new Error(`Runtime composition is incomplete: ${missing.join(", ")}`);
    return new AgentLoop({
      contextAssembler: this.contextAssembler!,
      maxModelTurns: this.maxModelTurns!,
      maxParallelToolCalls: this.maxParallelToolCalls,
      modelClient: this.modelClient!,
      toolDispatcher: this.toolDispatcher!,
      ...(this.eventSink ? { eventSink: this.eventSink } : {}),
      ...(this.waitController ? { waitController: this.waitController } : {}),
      ...(this.turnLifecycle ? { turnLifecycle: this.turnLifecycle } : {}),
      ...(this.outputRecovery ? { outputRecovery: this.outputRecovery } : {}),
      ...(this.preambleRecovery ? { preambleRecovery: this.preambleRecovery } : {}),
      ...(this.suspendAfterTurn ? { suspendAfterTurn: this.suspendAfterTurn } : {}),
      ...(this.accumulateUsage ? { accumulateUsage: this.accumulateUsage } : {}),
      ...(this.pendingUserMessages ? { pendingUserMessages: this.pendingUserMessages } : {}),
    });
  }
}
