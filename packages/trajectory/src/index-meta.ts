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

/**
 * The text of an assistant message. One backend stores it in `content`; the
 * other stores text, thinking and tool-use blocks in `anthropic_content`.
 * Prefer the reply text, then its thinking, then the tools it asked for.
 */
export function assistantText(message: unknown): string {
  const value = record(message);
  const plain = contentText(value.content);
  if (plain !== "") return plain;
  const blocks = Array.isArray(value.anthropic_content) ? value.anthropic_content.map(record) : [];
  const texts = blocks.map((block) => typeof block.text === "string" ? block.text : "").filter((part) => part !== "");
  if (texts.length > 0) return texts.join("\n");
  const thinking = blocks.map((block) => block.type === "thinking" && typeof block.thinking === "string" ? block.thinking : "")
    .filter((part) => part !== "");
  if (thinking.length > 0) return thinking.join("\n");
  return blocks.map((block) => block.type === "tool_use" ? String(block.name ?? "") : "").filter((part) => part !== "").join(", ");
}

/** A tool result's text, from the completion record or its captured output. */
export function toolOutputText(value: unknown): string {
  const source = record(value);
  const trace = record(source.call ?? source.trace);
  const details = record(trace.details);
  const result = record(source.result);
  return contentText(source.output) || contentText(trace.output) || contentText(details.stdout)
    || contentText(result.content) || contentText(source.result)
    || contentText(source.chunk) || contentText(source.content);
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
    // One backend keeps the reply in `content`, the other in `anthropic_content`.
    const text = assistantText(record(value.assistantMessage ?? value.message)) || contentText(value.content);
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

/** The result text of a completed tool call, or undefined before it finished. */
export function resultPreviewOf(eventType: string | undefined, value: unknown): string | undefined {
  if (eventType !== "tool.completed" && eventType !== "tool_execution_end") return undefined;
  const text = toolOutputText(value);
  return text === "" ? undefined : previewText(text);
}
