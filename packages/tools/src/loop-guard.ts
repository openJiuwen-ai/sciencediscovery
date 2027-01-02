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
 * A deterministic validation failure, reduced to what makes two of them the
 * same failure (#2468 A9-01).
 *
 * The argument hash cannot see this: a scripted model changed the script name
 * while keeping the same out-of-range wait, so every attempt looked new. The
 * normalized identity is the tool plus the error's code, field and violated
 * constraint — never the command text, and never anything a transient
 * observation failure could share.
 */
export interface ValidationFailure {
  key: string;
  code: string;
  field?: string;
  constraint?: string;
}

export function validationFailure(tool: string, details: unknown): ValidationFailure | undefined {
  const error = (details as { error?: Record<string, unknown> } | undefined)?.error;
  if (!error || typeof error !== "object") return undefined;
  const code = typeof error["code"] === "string" ? error["code"] : undefined;
  if (!code) return undefined;
  const field = typeof error["field"] === "string" ? error["field"] : undefined;
  const constraint = typeof error["constraint"] === "string" ? error["constraint"] : undefined;
  const validation = error["phase"] === "validation" || /^INVALID_TOOL_ARGUMENTS/u.test(code);
  if (!validation) return undefined;
  // Without a field the errors are not comparable: two unrelated malformed
  // calls must not converge, only the same violated contract may.
  if (!field && !constraint) return undefined;
  return { key: `${tool}\n${code}\n${field ?? ""}\n${constraint ?? ""}`, code,
    ...(field ? { field } : {}), ...(constraint ? { constraint } : {}) };
}

/** Run-scoped convergence for deterministic validation failures. */
export class ValidationConvergenceGuard {
  private readonly counts = new Map<string, number>();

  /** The number of times this normalized failure has been seen, including now. */
  observe(failure: ValidationFailure | undefined): number {
    if (!failure) return 0;
    const count = (this.counts.get(failure.key) ?? 0) + 1;
    this.counts.set(failure.key, count);
    return count;
  }

  count(failure: ValidationFailure | undefined): number {
    return failure ? this.counts.get(failure.key) ?? 0 : 0;
  }

  snapshot(): [string, number][] {
    return [...this.counts.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  }
}

/** Run-scoped policy; intentionally separate from the universal Agent Loop. */
export class ToolLoopGuard {
  private readonly counts = new Map<string, number>();

  constructor(private readonly warnAt = 10, private readonly stopAt = 20) {
    if (warnAt < 1 || stopAt <= warnAt) throw new Error("Tool loop thresholds must satisfy 1 <= warnAt < stopAt");
  }

  inspect(name: string, args: Record<string, unknown>): ToolLoopDecision {
    const key = createHash("sha256").update(`${name}\n${JSON.stringify(stableJsonValue(args))}`).digest("hex");
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    if (count >= this.stopAt) {
      const details = { ok: false, error: {
        attempts: count, code: "TOOL_LOOP_DETECTED", retryable: false,
        message: `Stopped repeated ${name} call with identical arguments after ${count} attempts. Do not call this same tool with the same arguments again; synthesize from existing results or choose a different action.`,
      } };
      return { action: "stop", count, content: JSON.stringify(details), details };
    }
    if (count >= this.warnAt) {
      const details = { ok: false, warning: {
        code: "REPEATED_TOOL_CALL", count, retryable: true,
        message: `Repeated ${name} call with identical arguments detected ${count} times. Reconsider your approach, use the previous result if available, or change arguments meaningfully before retrying.`,
      } };
      return { action: "warn", count, content: JSON.stringify(details), details };
    }
    return { action: "allow", count };
  }

  snapshot(): { warnAt: number; stopAt: number; counts: [string, number][] } {
    return { warnAt: this.warnAt, stopAt: this.stopAt, counts: [...this.counts.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) };
  }
}
