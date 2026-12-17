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
  "INVALID_TOOL_ARGUMENTS", "DEFERRED_TOOL_NOT_PROMOTED", "RETIRED_TOOL", "UNKNOWN_TOOL", "TOOL_UNAVAILABLE",
]);
/** A refusal of admission, not any permission-flavoured execution error: a
 *  dispatched 403/EACCES is a failed dispatch, and must stay one (#2468 F2). */
const DENIAL = /denied by (?:the )?user|user (?:has )?denied|user denied|permission request (?:was )?denied|approval denied|the user declined/i;

/** Whether the payload says anything about an execution having happened.
 *
 *  `details` is `unknown` at the boundary, so it is narrowed before the `in`
 *  checks: `in` throws on a primitive, which would fail the call instead of
 *  classifying it (#2468 F11). A primitive carries no execution evidence. */
const executionEvidence = (details: Json): boolean =>
  details !== undefined && typeof details === "object" && details !== null
  && (!("error" in details)
    || ["executionId", "exitCode", "state", "outcome"].some((key) => key in details));

/** Where a call stopped, from the result the tool returned. */
export function classifyToolDisposition(input: {
  callId: string;
  tool: string;
  isError: boolean;
  details?: unknown;
  /** The tool that answers Hyperbot's own discovery query. */
  discoveryTool?: string;
}): ToolDispositionRecord {
  const details = (typeof input.details === "object" && input.details !== null ? input.details : undefined) as Json;
  const code = codeOf(details);
  const message = messageOf(details);
  const record = (disposition: ToolDisposition, reason?: string): ToolDispositionRecord => ({
    callId: input.callId, tool: input.tool, disposition, ...(reason ? { reason: reason.slice(0, 160) } : {}),
  });

  if (!input.isError && (input.tool === (input.discoveryTool ?? "tool_search") || code === "TOOL_SEARCH")) {
    return record("discovered");
  }
  // Structured admission evidence comes first: a result that reports its own
  // phase or dispatch state is never re-read through its message text (#2468 F2).
  // `AUTHORIZATION_REVOKED` is only an admission refusal while nothing shows an
  // execution: `failUnreadableResult` uses the same code for an *accepted*
  // execution whose result cannot be read, and that call was dispatched (#2468 F12).
  if (details?.error?.["phase"] === "permission" || code === "PERMISSION_DENIED"
    || (code === "AUTHORIZATION_REVOKED" && !executionEvidence(details))) {
    return record("permission_rejected", message || code);
  }
  if (details?.error?.["phase"] === "validation" || (code !== undefined && VALIDATION_CODES.has(code))) {
    return record("validation_rejected", message || code);
  }
  if (input.isError && details?.error?.["dispatched"] === false) {
    return record(DENIAL.test(message) ? "permission_rejected" : "validation_rejected", message || code);
  }
  // Only an execution that failed may be "outcome unknown": a successful
  // `execution_status` view of an unknown row is a dispatched status read
  // (#2468 F9).
  if (input.isError && (code === "PROCESS_STATE_UNVERIFIABLE"
    || details?.["outcome"] === "unknown" || details?.["state"] === "unknown")) {
    return record("outcome_unknown", message || code);
  }
  // A message that says the *user* refused the call is a legacy admission
  // refusal; a 403 or EACCES from a tool that ran is a dispatch failure.
  if (input.isError && !executionEvidence(details) && DENIAL.test(message)) {
    return record("permission_rejected", message);
  }
  // Everything else reached its tool: a command's non-zero exit is a result,
  // and a tool that ran and failed was dispatched.
  return record("dispatched", input.isError ? message || code : undefined);
}

/**
 * Hyperbot runs some tools itself (`tool_search`, `read_skill`, the Worker's
 * own denial path). They never reach the bridge, so their disposition is read
 * from the Worker's status instead (#2468 F1).
 */
export function classifyNativeDisposition(input: {
  callId: string;
  tool: string;
  /** Hyperbot's SSE status: executing | complete | failed | denied | unknown. */
  status: string;
}): ToolDispositionRecord {
  const record = (disposition: ToolDisposition, reason?: string): ToolDispositionRecord => ({
    callId: input.callId, tool: input.tool, disposition, ...(reason ? { reason: reason.slice(0, 160) } : {}),
  });
  if (input.status === "denied") return record("permission_rejected", "denied by the user");
  if (input.status === "unknown") return record("outcome_unknown", "the Worker did not report an outcome");
  if (input.tool === "tool_search" && input.status !== "failed") return record("discovered");
  if (input.status === "executing") return record("dispatched");
  return record("dispatched", input.status === "failed" ? "the native tool reported failure" : undefined);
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
