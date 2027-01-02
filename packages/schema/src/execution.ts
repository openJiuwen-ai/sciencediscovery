// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ExecutionRecovery, RecoveryContext } from "./recovery.js";
import type { ShellExecutionResult } from "./environment.js";

/** Observation budgets only; expiry never terminates the underlying command. */
export const DEFAULT_SHELL_FOREGROUND_WAIT_MS = 30_000;
export const MAX_SHELL_FOREGROUND_WAIT_MS = 300_000;
export const DEFAULT_EXECUTION_STATUS_WAIT_MS = 60_000;
export const MAX_EXECUTION_STATUS_WAIT_MS = 300_000;

export interface ExecutionOwner { sessionId: string; agentId: string }

/** Stable acceptance identity, persisted with the Runner's execution ledger. */
export interface ExecutionReceipt {
  runnerInstanceId: string;
  runnerBootId: string;
  revision: number;
  requestDigest: string;
  acceptedAt: string;
}

/** Evidence is populated only by the process owner, never inferred from a lost connection. */
export interface ExecutionEvidence {
  runnerInstanceId: string;
  runnerBootId: string;
  revision: number;
  processTerminated: boolean;
  terminationReason?: string;
  resultDigest?: string;
  workspaceVersionDigest?: string;
}

export interface ExecutionObservation {
  status: "fresh" | "stale" | "reconciling" | "blocked";
  lastObservedAt?: string;
  lastRunnerState?: ManagedExecution["state"];
  failureCount: number;
  nextRetryAt?: string;
  lastError?: { code: string; message: string; retryable: boolean; httpStatus?: number;
    /** An allowlisted identifier for the underlying failure — a transport code, a
     *  `RecoveryError` code, or a safe local error code — never free text, so the
     *  record stays diagnosable without carrying an HTTP body, command arguments or
     *  a credential. */
    cause?: string };
}

/**
 * What the end of an execution means, kept apart from whether the process ran.
 *
 * `state` answers a lifecycle question — did this execution reach a terminal
 * point, and did the infrastructure produce a result? A command that ran to
 * completion and exited 1 answers yes. Whether that exit code means the work
 * failed is a different question, and conflating the two made `find` returning
 * 1 for a permission error indistinguishable from a sandbox that never started
 * (#2058).
 *
 * - `succeeded`: the process exited 0 with no denied network target.
 * - `command-failed`: the process ran and exited non-zero. The command's own
 *   verdict, not a broken execution; `exitCode` carries the reason.
 * - `network-denied`: the process exited 0 but the egress gateway refused at
 *   least one host, so the result is partial rather than clean.
 * - `infrastructure-failed`: no result exists — spawn, sandbox setup, quota or
 *   storage failed. This is the only outcome that is an execution failure.
 * - `cancelled`: the caller aborted it; neither verdict applies.
 */
export type ExecutionOutcome = "succeeded" | "command-failed" | "network-denied" | "infrastructure-failed" | "cancelled";

/** Derive the outcome from a terminal state and the result, if one exists.
 *
 *  `completed` and `failed` are deliberately treated alike here: `failed` is
 *  what records written before this distinction called *any* non-zero exit, so
 *  reading it back through the same rule recovers the command verdict those
 *  records were trying to express. A record that carries an explicit `outcome`
 *  is authoritative — this is the fallback for the ones that do not. */
export function executionOutcome(
  state: ManagedExecution["state"],
  result?: Pick<ShellExecutionResult, "exitCode" | "networkDeniedHosts">,
): ExecutionOutcome | undefined {
  if (state === "cancelled") return "cancelled";
  if (state !== "completed" && state !== "failed") return undefined;
  // A `failed` record with no result is the execution failure proper; a
  // `completed` one with no result is an inconsistent record, so it gets no
  // verdict rather than a fabricated one.
  if (!result) return state === "failed" ? "infrastructure-failed" : undefined;
  if (result.exitCode !== 0) return "command-failed";
  return result.networkDeniedHosts?.length ? "network-denied" : "succeeded";
}

export interface ManagedExecution extends ExecutionOwner {
  receipt?: ExecutionReceipt;
  evidence?: ExecutionEvidence;
  /** Canonical admission key, persisted to quarantine unconfirmed work after restart. */
  workspaceKey?: string;
  npuDevices?: number[];
  id: string;
  state: "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";
  /** How the run ended, when a terminal state has settled. Absent while queued
   *  or running, and on records written before the field existed — read it
   *  through `executionOutcome()` so both shapes agree. */
  outcome?: ExecutionOutcome;
  queuedAt: string;
  recovery?: ExecutionRecovery;
  recoveryContext?: RecoveryContext;
  startedAt?: string;
  finishedAt?: string;
  result?: ShellExecutionResult;
  error?: string;
  logTruncated?: boolean;
  /** CAS record containing the completed workspace tree and execution logs. */
  version?: { pool: "agent-state"; digest: `sha256:${string}`; size: number; mediaType: string };
}
export interface ExecutionLogPage {
  chunks: Array<{ cursor: number; stream: "stdout" | "stderr"; text: string }>;
  nextCursor: number;
  truncated: boolean;
  retentionTruncated: boolean;
  /** The control plane's record of how the execution ended, attached when the
   * page is read through an Agent tool after the execution reached a terminal
   * state. A Runner's own page never carries it. */
  state?: ManagedExecution["state"];
  finishedAt?: string;
}

/** Control-plane ownership; Runner refs remain namespaced, not local CAS refs. */
export interface RunnerWorkspaceReference {
  runnerId: string;
  pool: "agent-state";
  /** Address in the named Runner's store, not a dependency in the API's CAS. */
  objectId: `sha256:${string}`;
  size: number;
  mediaType: string;
}

export type AgentShellExecutionResult = Omit<ShellExecutionResult, "workspaceSnapshot" | "workspaceVersion"> & {
  workspaceSnapshot?: ShellExecutionResult["workspaceSnapshot"] | RunnerWorkspaceReference;
  workspaceVersion?: ShellExecutionResult["workspaceVersion"] | RunnerWorkspaceReference;
};

export interface AgentShellExecution extends ExecutionOwner {
  /** Explicit background intent. Older records and other execution tools may omit it. */
  background?: boolean;
  /** The command text, for background task surfaces; absent on older records. */
  command?: string;
  receipt?: ExecutionReceipt;
  evidence?: ExecutionEvidence;
  observation?: ExecutionObservation;
  dispatchPhase?: "prepared" | "dispatching" | "accepted" | "rejected";
  finalization?: "pending" | "committed" | "failed";
  id: string;
  runnerId: string;
  workspaceId: string;
  turnId: string;
  state: ManagedExecution["state"];
  /** How the run ended. Settled alongside `state`; absent while the execution
   *  is queued or running, and on records written before the field existed. */
  outcome?: ExecutionOutcome;
  queuedAt: string;
  recovery?: ExecutionRecovery;
  recoveryContext?: RecoveryContext;
  startedAt?: string;
  finishedAt?: string;
  accepted: boolean;
  provenance: "pending" | "committed" | "unconfirmed";
  runnerVersionId?: string;
  result?: AgentShellExecutionResult;
  error?: string;
}
