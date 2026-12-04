// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createHash } from "node:crypto";

function stableJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) return value.map((item) => stableJsonValue(item, seen));
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map((key) => [key, stableJsonValue((value as Record<string, unknown>)[key], seen)]));
  }
  return value;
}

export type ToolLoopDecision =
  | { action: "allow"; count: number }
  | { action: "warn" | "stop"; content: string; count: number; details: unknown };

/**
 * Run-scoped tool retry policy; intentionally separate from the universal Agent Loop.
 *
 * `warn` is advisory: the caller executes the tool and attaches the warning to
 * the real result, so a warning never silently disables a capability and its
 * outcome can reset the state. Only `stop` suppresses execution.
 *
 * The failure streak is a circuit breaker, not a permanent ban. It counts
 * consecutive failed invocations of the same tool regardless of arguments (a
 * distinct `run_shell` command can still be one unresolved failure when the
 * environment is broken). A success, or the stop itself, clears the streak so a
 * legitimate repair is not locked out forever; the next N failures trip it
 * again. The identical-argument counter deliberately has no such reset: the
 * only way out of that loop is to change the call.
 */
export class ToolLoopGuard {
  private readonly counts = new Map<string, number>();
  /** Consecutive failed invocations of one tool, regardless of arguments. */
  private readonly failures = new Map<string, number>();

  constructor(
    private readonly warnAt = 10,
    private readonly stopAt = 20,
    private readonly failureWarnAt = 5,
    private readonly failureStopAt = 12,
  ) {
    if (warnAt < 1 || stopAt <= warnAt) throw new Error("Tool loop thresholds must satisfy 1 <= warnAt < stopAt");
    if (failureWarnAt < 1 || failureStopAt <= failureWarnAt) {
      throw new Error("Tool failure thresholds must satisfy 1 <= failureWarnAt < failureStopAt");
    }
  }

  inspect(name: string, args: Record<string, unknown>): ToolLoopDecision {
    const key = createHash("sha256").update(`${name}\n${JSON.stringify(stableJsonValue(args))}`).digest("hex");
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    const failures = this.failures.get(name) ?? 0;
    const identicalStop = count >= this.stopAt;
    const failureStop = failures >= this.failureStopAt;
    if (identicalStop || failureStop) {
      // Any stop clears the failure streak: a broken environment may be fixed
      // between attempts, and the stop itself already paid the retry cost.
      if (failureStop) this.failures.delete(name);
      const details = { ok: false, error: identicalStop ? {
        attempts: count, code: "TOOL_LOOP_DETECTED", retryable: false,
        message: `Stopped repeated ${name} call with identical arguments after ${count} attempts. Do not call this same tool with the same arguments again; synthesize from existing results or choose a different action.`,
      } : {
        attempts: failures, code: "TOOL_FAILURE_STREAK", retryable: false,
        message: `Stopped ${name} after ${failures} consecutive failed calls with different arguments. Inspect the last error and use a different tool or approach, or report the blocker instead of retrying.`,
      } };
      return { action: "stop", count: identicalStop ? count : failures, content: JSON.stringify(details), details };
    }
    const warnings: Array<Record<string, unknown>> = [];
    if (count >= this.warnAt) {
      warnings.push({
        code: "REPEATED_TOOL_CALL", count, retryable: true,
        message: `Repeated ${name} call with identical arguments detected ${count} times. Reconsider your approach, use the previous result if available, or change arguments meaningfully before retrying.`,
      });
    }
    if (failures >= this.failureWarnAt) {
      warnings.push({
        code: "REPEATED_TOOL_FAILURE", count: failures, retryable: true,
        message: `${name} has failed ${failures} times in a row with different arguments. Check the error before changing arguments again; a different tool or an explicit blocker may be the right next step.`,
      });
    }
    if (warnings.length) {
      const warning = warnings.length === 1 ? warnings[0] : { code: "REPEATED_TOOL_ATTEMPTS", warnings };
      const details = { ok: false, warning };
      return { action: "warn", count: warnings.some((entry) => entry.code === "REPEATED_TOOL_FAILURE") ? failures : count,
        content: JSON.stringify(details), details };
    }
    return { action: "allow", count };
  }

  /** Record the settled outcome of a registered tool invocation. */
  observeResult(name: string, isError: boolean): void {
    if (!isError) {
      this.failures.delete(name);
      return;
    }
    this.failures.set(name, (this.failures.get(name) ?? 0) + 1);
  }

  snapshot(): { failureCounts: [string, number][]; warnAt: number; stopAt: number; counts: [string, number][] } {
    return {
      failureCounts: [...this.failures.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      warnAt: this.warnAt,
      stopAt: this.stopAt,
      counts: [...this.counts.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    };
  }
}
