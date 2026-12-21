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

import type { ModelRunInfo } from "./model-usage.js";

export type JsonSchema = Record<string, unknown>;

export interface SubagentBrief {
  collaborationRules: string[];
  constraints: string[];
  goal: string;
  /** Required child-local input files; delivery is checked before execution. */
  inputRequirements?: string[];
  outputJsonSchema?: JsonSchema;
  outputRequirements: string[];
  version?: number;
}

export interface SubagentResultValidation {
  errors: string[];
  schema?: JsonSchema;
  status: "failed" | "passed" | "skipped";
  validatedAt: string;
}

export interface UpdateSubagentBriefRequest {
  brief: SubagentBrief;
}

export interface SubagentInput {
  /** Select declared workflow stages with the first dispatch; immutable for this request. */
  workflow?: { skillId: string; profiles: string[] };
  /** Optional host-enforced analysis workflow phase. */
  analysisPhase?: "plan" | "review-plan" | "implement";
  planTaskId?: string;
  planReviewTaskId?: string;
  brief?: SubagentBrief;
  description: string;
  inputPaths?: string[];
  /** Host-selected finished task whose parent-input receipt pins inputPaths. */
  inputSnapshotFromTaskId?: string;
  /** Explicit files from finished tasks in this Session, copied from one committed snapshot per source. */
  inputSources?: Array<{
    subagentId: string;
    /** File paths or directory prefixes ending in /; expanded from the selected immutable snapshot. */
    paths: string[];
    /** Reuse only files that this finished task received from the named source. */
    snapshotFromTaskId?: string;
    /** A retained file checkpoint created by the source task before later edits. */
    checkpointId?: string;
  }>;
  maxTurns?: number;
  prompt: string;
  specialistId?: string;
  subagentType?: string;
  timeoutSeconds?: number;
  tools?: string[] | null;
}

export interface SubagentHandoff {
  /** Host checkpoint of the implementation manifest, pending independent evaluation. */
  analysisBundle?: { checkpointId: string; digest: string; paths: string[] };
  /** Actual parent Workspace inputs, pinned to one committed snapshot; never a synthetic task source. */
  parentSnapshot?: {
    workspaceId: string;
    snapshot: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
    paths: string[];
    snapshotFromTaskId?: string;
  };
  /** Host-recorded input versions; a receipt of delivery, not scientific approval. */
  sourceSnapshots?: Array<{
    subagentId: string;
    workspaceId: string;
    snapshot: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
    paths: string[];
    snapshotFromTaskId?: string;
    checkpointId?: string;
  }>;
  /** Stable independent Workspace identity; absent on legacy parent-directory handoffs. */
  workspaceId?: string;
  inputPaths: string[];
  manifestPath: string;
  privateWorkspacePath: string;
  skippedInputPaths?: Array<{
    path: string;
    reason: string;
    size?: number;
  }>;
}

export interface SubagentUsage {
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number | null;
  totalTokens: number;
}

export interface SubagentStep {
  content: string;
  /** Intermediate tool output retained alongside the terminal result. */
  progress?: string;
  createdAt: string;
  /** Full structured tool result details, when the step records a completed tool call. */
  details?: unknown;
  id: string;
  /** Raw tool input retained when a completed tool step replaces its running snapshot. */
  input?: string;
  /** Exact structured arguments; input remains the compact chat summary. */
  args?: Record<string, unknown>;
  kind: "assistant" | "system" | "thinking" | "tool";
  status?: "completed" | "failed" | "running";
  toolCallId?: string;
  toolName?: string;
}

/**
 * Why a delegated child stopped. Every value is produced by a real terminal
 * path; `gateway_idle` is the idle-watchdog branch, which used to be hidden
 * behind `failed` and a prose error (see #2702).
 */
export type SubagentStopReason =
  | "cancelled"
  | "completed"
  | "failed"
  | "gateway_idle"
  | "result_validation_failed"
  | "timed_out"
  | "turn_capped"
  | "wall_clock_capped";

export const SUBAGENT_STOP_REASONS: readonly SubagentStopReason[] = [
  "cancelled",
  "completed",
  "failed",
  "gateway_idle",
  "result_validation_failed",
  "timed_out",
  "turn_capped",
  "wall_clock_capped",
];

export interface Subagent {
  runtimeOptions?: Exclude<import("./specialist.js").SpecialistRuntime, { kind: "native" }>;
  /** Credential-free interactive setup state; the secret travels over a dedicated API. */
  runtimeInput?: { id: string; runtime: "codex" | "claude-code" | "acp"; state: "pending" | "configured" };
  runtimeSessionId?: string;
  runtimeDiagnostics?: {
    failureReason?: "unavailable" | "policy_or_task" | "cancelled" | "timeout";
    fallbackCount: number;
    sandboxProbe?: { ok: boolean; mode: "sandbox" | "direct" };
  };
  /** Closed model history in the existing agent-state pool, never executable replay. */
  contextRef?: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
  createdAt: string;
  error?: string;
  finishedAt?: string;
  handoff?: SubagentHandoff;
  id: string;
  input: SubagentInput;
  /**
   * The terminal status is a placeholder, not a reported outcome: the API process
   * exited while this child was still working. The delegated task can still be
   * resumed from the committed context, and the turn that finishes it records the
   * real outcome.
   */
  interruptedByRestart?: boolean;
  maxTurns: number;
  /** The bound the engine actually enforces. It can be lower than `maxTurns`
   *  when the configured budget is above the engine's hard ceiling, so a reader
   *  must not assume `maxTurns` is what stopped the child (#1106). */
  effectiveMaxTurns?: number;
  model?: ModelRunInfo;
  parentTurnId: string;
  resultValidation?: SubagentResultValidation;
  rawStructuredResult?: string;
  structuredResult?: unknown;
  sessionId: string;
  /** Exact executable Specialist configuration used for this task. */
  specialistConfigHash?: string;
  specialistId?: string;
  status: "cancelled" | "completed" | "failed" | "running" | "timed_out";
  /** Machine-readable terminal reason; absent on records written before #2702. */
  stopReason?: SubagentStopReason;
  steps: SubagentStep[];
  timeoutSeconds: number;
  turnCount: number;
  usage?: SubagentUsage;
}
