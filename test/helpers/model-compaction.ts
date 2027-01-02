// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { scenarioMessages } from "./tool-discovery.mjs";

const checkpointAudit = "<coverage_check>Preserved only supplied fixture history, results and completed call IDs.</coverage_check>";

/** Swarm compressors may retain tools for prefix caching. Their terminal
 * instruction identifies the request independently of the offered schemas.
 */
export function isCompactionRequest(messages: ReadonlyArray<{ role?: string; content?: unknown }>): boolean {
  const last = messages.at(-1);
  return last?.role === "user" && typeof last.content === "string"
    && !last.content.includes(checkpointAudit)
    && /do not call (?:any )?tools\b/i.test(last.content)
    && last.content.includes("<coverage_check>") && last.content.includes("<state_snapshot>");
}

export interface FixtureHistoryMessage {
  role?: string;
  content?: unknown;
  tool_calls?: Array<{ id?: string }>;
}

function isHistoryMessage(value: unknown): value is FixtureHistoryMessage {
  if (!value || typeof value !== "object" || !("role" in value) || typeof value.role !== "string") return false;
  if (!("tool_calls" in value) || value.tool_calls === undefined) return true;
  return Array.isArray(value.tool_calls) && value.tool_calls.every(call => call && typeof call === "object"
    && (!("id" in call) || call.id === undefined || typeof call.id === "string"));
}

/** Interpret only the JSON checkpoints this fixture produced. Custom textual
 * summaries keep their own recovery contract; never invent lost tool results.
 */
export function restoreFixtureHistory(messages: readonly FixtureHistoryMessage[], depth = 0): FixtureHistoryMessage[] {
  if (depth > 16) throw new Error("Fixture checkpoint nesting exceeds the recovery limit");
  return messages.flatMap(message => {
    if (message.role !== "user" || typeof message.content !== "string") return [message];
    const marker = message.content.indexOf(checkpointAudit);
    if (marker < 0) return [message];
    const snapshot = message.content.slice(marker + checkpointAudit.length).match(/<state_snapshot>([\s\S]*?)<\/state_snapshot>/)?.[1];
    if (!snapshot) throw new Error("Invalid fixture checkpoint: missing state snapshot");
    const decoded: unknown = JSON.parse(snapshot);
    if (!Array.isArray(decoded) || !decoded.every(isHistoryMessage)) throw new Error("Invalid fixture checkpoint history");
    return restoreFixtureHistory(decoded, depth + 1);
  });
}

/** Small fixture histories need a lossless checkpoint of observed facts and
 * call IDs, without system schemas, discovery payloads or compressor rules.
 * Dedicated long-context journeys still supply their own bounded summaries.
 */
export function summarizeFixtureHistory(messages: readonly FixtureHistoryMessage[]): string {
  if (!isCompactionRequest(messages)) return "Local fixture title";
  const history = scenarioMessages(restoreFixtureHistory(messages.slice(0, -1))).filter(message => message.role !== "system"
    && !(message.role === "user" && typeof message.content === "string"
      && (message.content.startsWith("<system-reminder>") || message.content.startsWith("<runtime_context_data "))));
  // Keep nested markup in observed results as JSON data, not extra XML blocks.
  const snapshot = JSON.stringify(history).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return checkpointAudit + "\n"
    + `<state_snapshot>${snapshot}</state_snapshot>`;
}
