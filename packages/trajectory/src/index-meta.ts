// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * The two optional index fields the ledger shows inline: a short preview of a
 * record's content and the token usage a model request reported. Both are read
 * from what a record already holds; nothing is estimated or inferred.
 */

export interface TrajectoryUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Shorten a preview to one line of at most `max` characters. */
export function previewText(text: string, max = 300): string {
  const line = text.split(/\r?\n/u).find((candidate) => candidate.trim().length > 0)?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Usage as the recorder stores it (`inputTokens`, `outputTokens`,
 * `reasoningTokens`, `cacheReadTokens`, `cacheWriteTokens`), or undefined when
 * the record reported none.
 */
export function usageOf(value: unknown): TrajectoryUsage | undefined {
  const usage = record(record(value).usage);
  const result: TrajectoryUsage = {};
  const fields: [keyof TrajectoryUsage, unknown][] = [
    ["input", usage.inputTokens], ["output", usage.outputTokens], ["reasoning", usage.reasoningTokens],
    ["cacheRead", usage.cacheReadTokens], ["cacheWrite", usage.cacheWriteTokens],
  ];
  for (const [key, value] of fields) {
    const counted = count(value);
    if (counted !== undefined) result[key] = counted;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** The text of a content value that may be a string or a list of blocks. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    const text = record(part).text;
    return typeof text === "string" ? text : "";
  }).join("\n");
}

/** A sub-agent's recorded usage, in the index's field names. */
export function subagentUsageOf(agent: unknown): TrajectoryUsage | undefined {
  return usageOf({ usage: record(agent).usage });
}

/**
 * The preview for one ledger row, from the detail the server already has.
 *
 * `kind` is the index entry's kind and `eventType` its recorded event type, so
 * a caller can decide what the row is without re-deriving it.
 */
export function previewOf(kind: string, eventType: string | undefined, detail: unknown): string | undefined {
  const value = record(detail);
  if (kind === "output") {
    // The final response of a request; stream packets are not promoted to it.
    if (eventType !== "model.completed") return undefined;
    // The value is the recorded model turn; its reply is the assistant message.
    // `contentText` takes a string or a list of content blocks as recorded.
    const text = contentText(record(value.assistantMessage ?? value.message).content) || contentText(value.content);
    return text === "" ? undefined : previewText(text);
  }
  if (kind === "thinking") {
    const packets = Array.isArray(value.packets) ? value.packets.map((packet) => record(record(packet).event ?? packet).delta) : [];
    const text = typeof value.delta === "string" ? value.delta : packets.map((part) => String(part ?? "")).join("");
    return text === "" ? undefined : previewText(text);
  }
  if (kind === "tool" || kind === "mcp") {
    const call = record(value.call ?? value.trace);
    const name = call.name ?? call.tool ?? value.toolId;
    const args = call.args ?? call.arguments ?? value.arguments;
    const summary = args === undefined ? "" : previewText(typeof args === "string" ? args : JSON.stringify(args), 120);
    return [String(name ?? ""), summary].filter((part) => part.length > 0).join(" ");
  }
  return undefined;
}
