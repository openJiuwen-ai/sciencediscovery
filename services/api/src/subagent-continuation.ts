// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { RunFailureCode, Subagent } from "@sciencediscovery/schema";

import { classifyRunFailure, stopReasonOfFailure } from "./run-failure.js";

const FAILURE_STATUSES = new Set<Subagent["status"]>(["cancelled", "failed", "timed_out"]);

/** Written when a child is closed on startup because the API exited mid-task. */
export const SUBAGENT_RESTART_PLACEHOLDER_ERROR =
  "API process exited before this child finished; committed context retained, unfinished commands are not replayed";

/** Written when the store loads a record the dead API left `running`. */
export const SUBAGENT_RESTART_LOAD_PLACEHOLDER_ERROR = "Subagent interrupted by API restart before completion";

/** Both messages say the same thing: the task was cut off, not concluded. */
export const INTERRUPTION_PLACEHOLDER_ERRORS: ReadonlySet<string> = new Set([
  SUBAGENT_RESTART_PLACEHOLDER_ERROR,
  SUBAGENT_RESTART_LOAD_PLACEHOLDER_ERROR,
]);

/**
 * Reopen a finished child for a wake turn. Only the status moves: the record
 * keeps when and how the delegated task ended, so a turn that merely reads a
 * late notice cannot erase that history before it has even run.
 *
 * An interruption placeholder is the exception. It records that the API exited,
 * not how the task ended, and this turn resumes that unfinished task from the
 * committed context — so the placeholder is dropped and the turn writes the
 * outcome.
 */
export function reopenSubagentForContinuation(previous: Subagent): Subagent {
  if (!previous.interruptedByRestart) {
    const { stopReason: _previousStopReason, ...task } = previous;
    return { ...task, status: "running" };
  }
  const { error: _placeholderError, finishedAt: _placeholderFinishedAt, interruptedByRestart: _placeholder,
    stopReason: _previousStopReason, ...task } = previous;
  return { ...task, status: "running" };
}

/**
 * Close a wake turn. The turn reports on work the child already finished; it
 * never rewrites how that work ended. A recorded failure therefore outranks a
 * wake turn that closed normally, while a failure inside the wake turn itself
 * is still recorded as the newest outcome.
 *
 * A child that was interrupted by an API exit has no recorded outcome to
 * protect: the continuation ran the delegated task to a conclusion, so that
 * conclusion stands on its own.
 */
export function settleSubagentContinuation(previous: Subagent, current: Subagent): Subagent {
  if (previous.interruptedByRestart) return current;
  if (!FAILURE_STATUSES.has(previous.status) || current.status !== "completed") return current;
  return {
    ...current,
    status: previous.status,
    ...(previous.error ? { error: previous.error } : {}),
    ...(previous.resultValidation ? { resultValidation: previous.resultValidation } : {}),
    ...(previous.stopReason ? { stopReason: previous.stopReason } : {}),
  };
}

/** How a continuation run ended, with the fields its terminal event carries. */
export type ContinuationRunOutcome =
  | { error: string; errorCode: RunFailureCode; status: "failed"; stopReason: "failure" | "turn_limit" | "token_truncated" }
  | { status: "cancelled" }
  | { status: "completed" };

/**
 * How a continuation run ended, for the terminal event it emits. `runSubagent`
 * records a child failure — a timeout, the turn cap, a failed result
 * validation, a cancellation — on the child and returns normally, and
 * `settleSubagentContinuation` folds a previous task's failure back into a
 * record whose wake turn closed normally, so neither the call returning nor
 * the record's status can decide the event: the wake turn's own status can,
 * and the record stands in only when that is unknown.
 */
export function continuationRunOutcome(child: Subagent, turnStatus: Subagent["status"] | undefined): ContinuationRunOutcome {
  const outcome = turnStatus ?? child.status;
  if (outcome === "cancelled") return { status: "cancelled" };
  if (outcome !== "completed") {
    const error = child.error ?? `Subagent ${child.input.description} ${outcome}`;
    return { error, errorCode: classifyRunFailure(error), status: "failed", stopReason: stopReasonOfFailure(error) };
  }
  return { status: "completed" };
}
