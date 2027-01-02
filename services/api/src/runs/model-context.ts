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

import type { AgentHistoryMessage } from "@sciencediscovery/orchestration";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assistantToolCallIds(message: AgentHistoryMessage): string[] {
  if (message.role !== "assistant") return [];
  const ids = new Set<string>();
  for (const raw of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if (isRecord(raw) && typeof raw.id === "string" && raw.id) ids.add(raw.id);
  }
  for (const raw of Array.isArray(message.response_items) ? message.response_items : []) {
    if (isRecord(raw) && raw.type === "function_call" && typeof raw.call_id === "string" && raw.call_id) {
      ids.add(raw.call_id);
    }
  }
  return [...ids];
}

/** Keep only protocol-closed assistant/tool segments. If a provider/runtime
 * ends with an assistant tool call that has no matching result, dropping that
 * assistant and everything dependent on it is safer than replaying a request
 * shape that OpenAI-compatible and Anthropic endpoints reject. */
export function closedModelContext(messages: readonly AgentHistoryMessage[]): AgentHistoryMessage[] {
  let segmentStart = -1;
  const pending = new Set<string>();
  for (const [index, message] of messages.entries()) {
    const ids = assistantToolCallIds(message);
    if (ids.length) {
      if (pending.size) return structuredClone(messages.slice(0, segmentStart));
      segmentStart = index;
      ids.forEach((id) => pending.add(id));
      continue;
    }
    if (!pending.size) continue;
    if (message.role !== "tool") return structuredClone(messages.slice(0, segmentStart));
    if (typeof message.tool_call_id === "string") pending.delete(message.tool_call_id);
    if (!pending.size) segmentStart = -1;
  }
  return structuredClone(pending.size ? messages.slice(0, segmentStart) : [...messages]);
}

/** What the model reads in place of a tool result that will never arrive.
 *
 *  A batch of tool calls is issued by one assistant message and answered by one
 *  `tool` message per call. A stop can land between two answers, leaving the
 *  batch half-answered — a shape both OpenAI-compatible and Anthropic endpoints
 *  reject. `closedModelContext` resolves that by dropping the whole segment,
 *  which for a finished run is right (the work is over, nothing continues from
 *  it) and for a stopped one is not: the calls that did run produced real
 *  results, and the model resuming the answer needs them.
 *
 *  So the batch is closed from the other side: every call that never got a
 *  result gets this sentence as its result. It says plainly that nothing ran,
 *  which is exactly what the model must not guess about — an invented result
 *  would be indistinguishable from a real one in the transcript it reads back. */
export const ABORTED_BEFORE_DISPATCH = "Not run: the reader stopped the answer before this tool call "
  + "was dispatched. No result exists — do not assume this call succeeded or failed.";

function assistantToolCalls(message: AgentHistoryMessage): { id: string; name?: string }[] {
  if (message.role !== "assistant") return [];
  const calls: { id: string; name?: string }[] = [];
  for (const raw of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) continue;
    const named = isRecord(raw.function) && typeof raw.function.name === "string" ? raw.function.name : undefined;
    calls.push({ id: raw.id, ...(typeof raw.name === "string" ? { name: raw.name } : named ? { name: named } : {}) });
  }
  for (const raw of Array.isArray(message.response_items) ? message.response_items : []) {
    if (!isRecord(raw) || raw.type !== "function_call" || typeof raw.call_id !== "string" || !raw.call_id) continue;
    if (calls.some((call) => call.id === raw.call_id)) continue;
    calls.push({ id: raw.call_id, ...(typeof raw.name === "string" ? { name: raw.name } : {}) });
  }
  return calls;
}

/** Close the segment a stop left open instead of dropping it.
 *
 *  `closedModelContext` is the right cut for a finished run and the wrong one
 *  here: it keeps only segments that already close themselves, so a batch
 *  stopped after three of five results would lose all three. Every call that
 *  never answered gets `ABORTED_BEFORE_DISPATCH`, which closes the batch and
 *  keeps the results that do exist. A history that already closes needs no
 *  repair and is returned as-is. */
export function closedInterruptedContext(
  messages: readonly AgentHistoryMessage[],
): AgentHistoryMessage[] {
  const history = structuredClone([...messages]) as AgentHistoryMessage[];
  const callIndex = history.findLastIndex((message) => assistantToolCallIds(message).length > 0);
  if (callIndex < 0) return history;
  const answered = new Set<string>();
  for (const message of history.slice(callIndex + 1)) {
    if (message.role === "tool" && typeof message.tool_call_id === "string") answered.add(message.tool_call_id);
  }
  const unanswered = assistantToolCalls(history[callIndex]!).filter((call) => !answered.has(call.id));
  // A later assistant message means the batch did close — the runtime does not
  // start a turn while a previous batch is open.
  if (unanswered.length === 0 || history.slice(callIndex + 1).some((message) => message.role === "assistant")) {
    return closedModelContext(history);
  }
  const filler = unanswered.map((call) => ({
    content: ABORTED_BEFORE_DISPATCH,
    role: "tool",
    tool_call_id: call.id,
    ...(call.name ? { name: call.name } : {}),
  })) as AgentHistoryMessage[];
  return structuredClone([...history, ...filler]);
}
