// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { scenarioMessages } from "./tool-discovery.mjs";

/** Swarm compressors may retain tools for prefix caching. Their terminal
 * instruction identifies the request independently of the offered schemas.
 */
export function isCompactionRequest(messages: ReadonlyArray<{ role?: string; content?: unknown }>): boolean {
  const last = messages.at(-1);
  return last?.role === "user" && typeof last.content === "string"
    && /do not call (?:any )?tools\b/i.test(last.content)
    && last.content.includes("<coverage_check>") && last.content.includes("<state_snapshot>");
}

/** Small fixture histories need a lossless checkpoint of observed facts and
 * call IDs, without system schemas, discovery payloads or compressor rules.
 * Dedicated long-context journeys still supply their own bounded summaries.
 */
export function summarizeFixtureHistory(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string {
  if (!isCompactionRequest(messages)) return "Local fixture title";
  const history = scenarioMessages(messages.slice(0, -1)).filter(message => message.role !== "system"
    && !(message.role === "user" && typeof message.content === "string"
      && (message.content.startsWith("<system-reminder>") || message.content.startsWith("<runtime_context_data "))));
  // Keep nested prior checkpoints as JSON data, not extra XML blocks.
  const snapshot = JSON.stringify(history).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return "<coverage_check>Preserved only supplied fixture history, results and completed call IDs.</coverage_check>\n"
    + `<state_snapshot>${snapshot}</state_snapshot>`;
}
