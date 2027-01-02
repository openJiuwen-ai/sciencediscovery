// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { randomUUID } from "node:crypto";
import type { AgentEvent } from "@sciencediscovery/orchestration";
import type { ModelInputMetrics, RunStreamEvent } from "@sciencediscovery/schema";

/**
 * @param disclosedNames deferred tools whose schema this run already returned
 *   inside a rejection. They never appear in `tools`, so they are counted apart
 *   from `deferredToolCount` — otherwise a reader adding up the three figures
 *   would double-count them.
 */
export function measureModelInput(
  systemPrompt: string, tools: readonly { name: string }[],
  deferredNames: ReadonlySet<string>, selectedSkillCount: number, responseId?: string,
  disclosedNames: ReadonlySet<string> = new Set<string>(),
): ModelInputMetrics {
  const visible = new Set(tools.map(tool => tool.name));
  const hidden = [...deferredNames].filter(name => !visible.has(name));
  return {
    requestId: randomUUID(), ...(responseId ? { responseId } : {}),
    toolsSchemaBytes: Buffer.byteLength(JSON.stringify(tools), "utf8"),
    systemPromptBytes: Buffer.byteLength(systemPrompt, "utf8"),
    deferredToolCount: hidden.filter(name => !disclosedNames.has(name)).length,
    disclosedToolCount: hidden.filter(name => disclosedNames.has(name)).length,
    selectedSkillCount, visibleToolCount: tools.length,
  };
}

/** Both lead and child events use the same persisted run stream. */
export function capabilityObservationEvent(event: AgentEvent, agentId: string): RunStreamEvent | undefined {
  const evidence = event.evidence ? { evidence: event.evidence } : {};
  if (event.type === "model_input") return { type: "model.input", agentId, metrics: event.metrics, ...evidence };
  if (event.type === "skill_fallback") return { type: "skill.fallback", agentId, fallback: event.fallback, ...evidence };
  if (event.type === "tool_schema_disclosed") return {
    type: "tool.schema_disclosed", agentId,
    toolCallId: event.toolCallId, toolName: event.toolName, schemaBytes: event.schemaBytes, ...evidence,
  };
  return undefined;
}
