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
 * One disposition per proposed model tool call (#2468 A10-01).
 *
 * The ordinary tool trace only knew about calls that reached an executor. A
 * call rejected for its arguments, refused by a human, or withheld before the
 * bridge left no record of its own, so a controlled ten-call run looked like
 * five. This ledger records every call the bridge is asked to answer, keyed by
 * the model call ID, and never invents a Runner execution: a rejection is a
 * fact about admission, not about a process.
 */
export type ToolDisposition =
  | "discovered"
  | "validation_rejected"
  | "permission_rejected"
  | "dispatched"
  | "outcome_unknown";

export interface ToolDispositionRecord {
  /** The model's stable tool-call ID; the ledger's identity for the call. */
  callId: string;
  /** The tool name as the model wrote it. */
  tool: string;
  disposition: ToolDisposition;
  /** Why a call was rejected or why its outcome is unknown. Never raw arguments. */
  reason?: string;
}

type Json = { error?: Record<string, unknown>; [key: string]: unknown } | undefined;

const codeOf = (details: Json): string | undefined => {
  const code = details?.error?.["code"];
  return typeof code === "string" ? code : undefined;
};
const messageOf = (details: Json): string => {
  const message = details?.error?.["message"];
  return typeof message === "string" ? message : "";
};
const VALIDATION_CODES = new Set([
  "INVALID_TOOL_ARGUMENTS", "DEFERRED_TOOL_NOT_PROMOTED", "RETIRED_TOOL", "UNKNOWN_TOOL",
]);
const PERMISSION = /denied|not allowed|may not run|may only run|not authorized|unauthori[sz]ed|forbidden|permission/i;

/** Where a call stopped, from the result the tool returned. */
export function classifyToolDisposition(input: {
  callId: string;
  tool: string;
  isError: boolean;
  details?: unknown;
  /** The tool that answers Hyperbot's own discovery query. */
  discoveryTool?: string;
}): ToolDispositionRecord {
  const details = (input.details ?? undefined) as Json;
  const code = codeOf(details);
  const message = messageOf(details);
  const record = (disposition: ToolDisposition, reason?: string): ToolDispositionRecord => ({
    callId: input.callId, tool: input.tool, disposition, ...(reason ? { reason: reason.slice(0, 160) } : {}),
  });

  if (!input.isError && (input.tool === (input.discoveryTool ?? "tool_search") || code === "TOOL_SEARCH")) {
    return record("discovered");
  }
  if (details?.error?.["phase"] === "permission" || code === "PERMISSION_DENIED") {
    return record("permission_rejected", message || code);
  }
  if (details?.error?.["phase"] === "validation" || (code !== undefined && VALIDATION_CODES.has(code))) {
    return record("validation_rejected", message || code);
  }
  // A result that never reached an executor says so itself; a name the run does
  // not offer is still an admission refusal, not an execution failure.
  if (input.isError && details?.error?.["dispatched"] === false) {
    return record(PERMISSION.test(message) ? "permission_rejected" : "validation_rejected", message || code);
  }
  if (code === "PROCESS_STATE_UNVERIFIABLE" || details?.["outcome"] === "unknown" || details?.["state"] === "unknown") {
    return record("outcome_unknown", message || code);
  }
  // Denials reach the bridge as the tool's own failure sentence rather than a
  // structured phase in older paths; the sentence is the only evidence there.
  if (input.isError && PERMISSION.test(message)) return record("permission_rejected", message);
  // Everything else reached its tool: a command's non-zero exit is a result,
  // and a tool that ran and failed was dispatched.
  return record("dispatched", input.isError ? message || code : undefined);
}

/** Run-scoped ledger: one entry per model call ID, first classification wins. */
export class ToolDispositionLedger {
  private readonly records = new Map<string, ToolDispositionRecord>();

  record(entry: ToolDispositionRecord): void {
    // A repeated observation of the same call is not a new proposed call.
    if (!this.records.has(entry.callId)) this.records.set(entry.callId, entry);
  }

  snapshot(): ToolDispositionRecord[] {
    return [...this.records.values()].sort((a, b) => a.callId < b.callId ? -1 : a.callId > b.callId ? 1 : 0);
  }

  counts(): Record<ToolDisposition, number> {
    const counts: Record<ToolDisposition, number> = {
      discovered: 0, validation_rejected: 0, permission_rejected: 0, dispatched: 0, outcome_unknown: 0,
    };
    for (const entry of this.records.values()) counts[entry.disposition] += 1;
    return counts;
  }

  get size(): number { return this.records.size; }
}
