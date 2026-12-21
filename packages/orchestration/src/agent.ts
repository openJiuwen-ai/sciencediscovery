// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { ModelUsage } from "@sciencediscovery/model";
import type { AgentEventEvidence, SubagentUsage, ModelInputMetrics, ModelUsageContextBudget, SkillFallbackObservation } from "@sciencediscovery/schema";
import type { AgentToolResult } from "@sciencediscovery/tools";

export type AssistantMessageEvent =
  | { delta: string; responseId: string; type: "text_delta" }
  | { delta: string; responseId: string; type: "thinking_delta" };

export type AgentEvent = { evidence?: AgentEventEvidence } & (
  | { type: "model_input"; metrics: ModelInputMetrics }
  | { type: "skill_fallback"; fallback: SkillFallbackObservation }
  | { type: "turn_start" }
  /** One actual model invoke attempt begins; its text/thinking deltas carry the
   *  same `responseId`. Legacy compatibility belongs to stored Run events. */
  | { responseId: string; turn: number; type: "response_start" }
  | { assistantMessageEvent: AssistantMessageEvent; type: "message_update" }
  /** The model invoke attempt settled (completed, failed, or was aborted). */
  | { responseId: string; turn: number; type: "response_settled" }
  | { type: "model_usage"; usage?: ModelUsage; usageReported: boolean; contextBudget?: ModelUsageContextBudget }
  | { args: Record<string, unknown>; toolCallId: string; toolName: string; type: "tool_execution_start" }
  | { chunk: string; toolCallId: string; toolName: string; type: "tool_execution_progress" }
  | { isError: boolean; result: AgentToolResult; toolCallId: string; toolName: string; type: "tool_execution_end" }
  /** A deferred tool's schema was given to the model inside a rejection, so the
   *  call it is about to make was never backed by an entry in `tools`. Kept as
   *  its own event: the metrics and the audit trail both need to see it. */
  | { schemaBytes: number; toolCallId: string; toolName: string; type: "tool_schema_disclosed" }
  | { type: "usage"; usage: SubagentUsage }
  /** The last turn was cut at `max_tokens`. Emitted only when it was, so a
   *  consumer that ignores it behaves exactly as before. */
  | { type: "turn_truncated" }
  /** A tool-using turn stopped on a preamble and was continued once (#1583).
   *  `stalled` records that the continuation also stopped on a preamble, which
   *  the transcript records without drawing a second line. */
  | { type: "turn_continued"; stalled?: boolean });

export interface Agent {
  abort(): void;
  beginExternalWait(): () => void;
  prompt(text: string): Promise<void>;
  subscribe(listener: (event: AgentEvent) => void): () => void;
}
