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

import type { AgentToolResult } from "./types.js";

/**
 * The arguments a call cannot run without, in the order they are reported.
 *
 * A required argument counts as present when the model sent a non-empty value
 * for it. A tool's schema says the same thing; this list is what a run
 * enforces before the tool runs, so a call that omits one is answered with an
 * invalid-arguments result the model can act on, instead of a failure raised
 * deep inside the tool.
 */
export function missingRequiredArguments(
  args: Record<string, unknown>,
  required: readonly string[],
): string[] {
  return required.filter((name) => {
    const value = args[name];
    if (typeof value === "string") return value.trim().length === 0;
    return value === undefined || value === null;
  });
}

/**
 * The tools that cannot run without one of their arguments, by tool name.
 *
 * The run's model gateway withholds a call that leaves one out and asks the
 * model to re-issue it, so the run never shows a failed tool card for a call
 * that was never executable. Only tools that declare the requirement are
 * listed; a tool without one keeps its own argument handling.
 */
export function requiredArgumentsOf(
  tools: readonly { name: string; requiredArguments?: readonly string[] }[],
): Record<string, readonly string[]> {
  const required: Record<string, readonly string[]> = {};
  for (const tool of tools) {
    if (tool.requiredArguments?.length) required[tool.name] = tool.requiredArguments;
  }
  return required;
}

/** A value a rejection may quote back. Bounded and scalar only: a whole
 *  argument object (or a long command) must never be copied into telemetry or
 *  the transcript just because the field it sat in was wrong. */
function rejectedValue(value: unknown): unknown {
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length <= 64 ? value : `${value.slice(0, 61)}…`;
  if (value === null) return null;
  return Array.isArray(value) ? "[array]" : typeof value;
}

export interface InvalidToolArgumentsDetail {
  /** Where the call stopped. Validation is the argument contract; permission is
   *  a human (or policy) refusal. Both are before dispatch. */
  phase?: "validation" | "permission";
  /** False for every rejection that never reached an executor. Kept explicit so
   *  a reader cannot mistake "rejected" for "ran and failed". */
  dispatched?: boolean;
  retryable?: boolean;
  /** The argument that was refused, and the bound it violated. */
  field?: string;
  received?: unknown;
  constraint?: string;
  code?: string;
}

/**
 * The result a tool returns when its arguments cannot be used.
 *
 * It carries the same shape as the registry's answer to unparseable
 * arguments: a machine-readable code, and the retryable flag that tells the
 * model the call can be re-issued. A rejection also says where it stopped and
 * that nothing ran (#2468 A8): a call refused before dispatch is not a
 * command failure, and it never created the file it was about to create.
 */
export function invalidToolArguments(message: string, detail: InvalidToolArgumentsDetail = {}): AgentToolResult {
  const details = { ok: false, error: {
    attempts: 1,
    code: detail.code ?? "INVALID_TOOL_ARGUMENTS",
    phase: detail.phase ?? "validation",
    dispatched: detail.dispatched ?? false,
    retryable: detail.retryable ?? true,
    message: message.slice(0, 1_000),
    ...(detail.field !== undefined ? { field: detail.field } : {}),
    ...(detail.received !== undefined ? { received: rejectedValue(detail.received) } : {}),
    ...(detail.constraint !== undefined ? { constraint: detail.constraint } : {}),
  } };
  return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
}
