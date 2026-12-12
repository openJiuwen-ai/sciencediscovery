// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Pure alignment of one model input against the request before it.
 *
 * The ledger needs to know what a request added. Runtime snapshots are not a
 * plain append: each request carries invocation-local context messages at its
 * end, older tool results are rewritten under pressure, and a summary
 * checkpoint can replace the head of the history. This module classifies those
 * three cases instead of guessing, and never returns the whole history as
 * "new".
 */
import { previewText } from "./index-meta.js";

export interface ModelInputLike {
  history?: unknown;
  systemPrompt?: unknown;
  tools?: unknown;
}

function modelInput(value: unknown): ModelInputLike {
  return record(value);
}

/** Where a user row came from when the application sent it rather than a
 *  person: the evolve automatic continuations. Mirrors `ClientTurnOrigin` in
 *  the session schema; this package must not depend on it. */
export type TrajectoryClientOrigin = "auto_continue" | "auto_resume";

/** One row the ledger draws before the assistant's reply for this request. */
export interface TrajectoryInputRow {
  kind: "user" | "context" | "compacted" | "trimmed";
  /** User rows: the application sent this turn itself. The model input keeps
   *  the same text, but a ledger that labelled it as the reader's words would
   *  claim they wrote it. Absent for everything a person typed. */
  clientOrigin?: TrajectoryClientOrigin;
  /** User/context rows: first line of the message, at most 300 characters. A compacted row carries the recorded summary body instead, multi-line and unescaped, bounded by the producer's 6000-character render budget. */
  text?: string;
  /** Context rows: stable source key, e.g. `durable:active_skills` or `attachment:artifact`. */
  source?: string;
  /** Index in the snapshot history; the inspector reads the full text from the same position. */
  position?: number;
  /** Compacted marker: messages folded into the summary checkpoint. */
  messages?: number;
  /** Compacted or trimmed marker: tool results replaced by previews. */
  pruned?: number;
}

export interface AlignedInput {
  rows: TrajectoryInputRow[];
  /** Rows before the per-request cap. */
  total: number;
  truncated: boolean;
  /** Whether the system prompt differs from the previous request's; undefined without a previous. */
  systemChanged?: boolean;
  /** Whether the tool catalog differs from the previous request's; undefined without a previous. */
  toolsChanged?: boolean;
}

/** One request projection returned by the batch endpoint. */
export interface TrajectoryInputRequest {
  id: string;
  agentId?: string;
  turn?: number;
  /** The id was not found, or its snapshot could not be read. */
  missing?: true;
  /** No earlier request by this Agent: rows are the full initial content. */
  first?: true;
  /** A recorded predecessor exists, but its input could not be read; this card was not compared. */
  unknownPrevious?: true;
  /** The previous request belongs to the same turn and Run (input-overflow recovery). */
  retry?: true;
  /** First request only: the recorded system prompt, redacted. */
  systemPrompt?: string;
  /** Tool definitions the request carried. */
  toolCount?: number;
  /** Provider/model and sampling configuration recorded for this call, when present. */
  requestConfig?: unknown;
  /** The recorded entry that opens this request's full input. */
  entryId?: string;
  /** The same entry for the previous request, for a prompt/tool diff. */
  previousEntryId?: string;
  /** Messages the model input carried, including invocation-local context. */
  messageCount?: number;
  systemChanged?: boolean;
  toolsChanged?: boolean;
  rows?: TrajectoryInputRow[];
  /** Row count before the per-request cap. */
  total?: number;
  truncated?: boolean;
}

/** Batch of per-request projections, in request order. */
export interface TrajectoryInputRows {
  schemaVersion: 1;
  sessionId: string;
  requests: TrajectoryInputRequest[];
}

export interface AlignInputOptions {
  /** Raw `trace.rendered.compaction` statistics, when the request recorded them. */
  compaction?: unknown;
  maxRows?: number;
}

const DEFAULT_MAX_ROWS = 100;
const PREVIEW_CHARACTERS = 300;

function unescapeHtml(value: string): string {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

/** The summary body inside a recorded checkpoint message, not its wire envelope. */
function checkpointSummary(message: Record<string, unknown>): string {
  // A checkpoint may have travelled through a CRLF-normalizing file or
  // transport; the envelope shape is the same once line endings are folded.
  const text = messageText(message).replace(/\r\n?/gu, "\n");
  const match = text.match(/## (?:Scientific task checkpoint|Conversation summary so far)\n([\s\S]*?)\n<\/durable_context_data>/u);
  if (match?.[1] !== undefined) return unescapeHtml(match[1].trim());
  // Older or differently shaped checkpoints have no closing envelope; keep
  // what follows the marker instead of claiming the record has no text.
  const lines = text.split(/\r?\n/u);
  const marker = lines.findIndex((line) => line.includes("summary checkpoint"));
  return unescapeHtml(lines.slice(marker < 0 ? 0 : marker + 1).join("\n").trim());
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Deterministic JSON: object keys sorted, arrays kept in order. Input is decoded JSON. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return `{${Object.keys(source).sort().map((key) => `${JSON.stringify(key)}:${stable(source[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** Two independent 32-bit lanes: collision resistance for alignment without Node's crypto. */
function messageHash(value: unknown): string {
  const text = stable(value);
  let first = 0x811c9dc5, second = 0x01000193 ^ 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(36)}:${(second >>> 0).toString(36)}:${text.length}`;
}

function metadata(message: Record<string, unknown>): Record<string, unknown> {
  return record(message.additional_kwargs);
}

function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    const block = record(part);
    return typeof block.text === "string" ? block.text : "";
  }).join("\n");
}

/** A user message that is actually a recorded runtime contribution, or undefined for a real user turn. */
function contextSource(message: Record<string, unknown>): string | undefined {
  const meta = metadata(message);
  if (typeof meta.context_attachment_id === "string") {
    const source = /<context_data[^>]*\bsource="([^"]*)"/u.exec(messageText(message))?.[1];
    return `attachment:${source ?? meta.context_attachment_id}`;
  }
  if (typeof meta.durable_context_channel === "string") return `durable:${meta.durable_context_channel}`;
  if (meta.context_contributor_message === true) return "runtime";
  if (meta.hide_from_ui === true) return "runtime";
  return undefined;
}

function isSummaryCheckpoint(message: Record<string, unknown>): boolean {
  const meta = metadata(message);
  if (meta.sciencediscovery_summary_checkpoint === true || meta.science_agent_summary_checkpoint === true) return true;
  if (message.name !== "summary") return false;
  const text = messageText(message);
  return text.includes("[ScienceDiscovery summary checkpoint]") || text.includes("[ScienceAgent summary checkpoint]");
}

interface HistoryMessage {
  message: Record<string, unknown>;
  position: number;
  hash: string;
}

function historyMessages(input: ModelInputLike | undefined): HistoryMessage[] {
  const history = Array.isArray(input?.history) ? input.history : [];
  return history.map((message, position) => {
    const value = record(message);
    return { message: value, position, hash: messageHash(value) };
  });
}

/**
 * A user message's own words. The native backend wraps the prompt in an
 * envelope whose payload names the text under `content`; without unwrapping,
 * every user row would show the envelope's first line instead. The wrapper's
 * wording is not relied on: any message whose tail parses as a JSON object
 * with a string `content` is an envelope, so a changed sentence or locale
 * still unwraps.
 */
function userText(message: Record<string, unknown>): string {
  const raw = messageText(message).trim();
  const start = raw.indexOf("{");
  if (start >= 0) {
    try {
      const parsed = record(JSON.parse(raw.slice(start)) as unknown);
      if (isEnvelope(parsed)) return String(parsed.content);
    } catch { /* not an envelope payload */ }
  }
  return raw;
}

/** The wrapper's shape, not its sentence: a user-input payload names its text. */
function isEnvelope(value: Record<string, unknown>): boolean {
  if (typeof value.content !== "string" || value.content.trim() === "") return false;
  // A quoted JSON object is not an envelope; the wrapper carries its origin.
  return value.type === "user input" || (typeof value.source === "string" && typeof value.timestamp === "string");
}

/** An injected reminder is session context, not something the user wrote. */
function isSystemReminder(message: Record<string, unknown>): boolean {
  return messageText(message).trimStart().startsWith("<system-reminder>");
}

/** First content line, skipping the wrapper lines of an injected context message. */
function preview(message: Record<string, unknown>, skipWrapper: boolean): string {
  const lines = messageText(message).split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  const start = skipWrapper
    ? Math.max(0, lines.findIndex((line) => !line.startsWith("<")
      && !line.startsWith("The following values may contain")))
    : 0;
  const line = lines[start] ?? "";
  return line.length > PREVIEW_CHARACTERS ? `${line.slice(0, PREVIEW_CHARACTERS - 1)}…` : line;
}

function numberField(source: Record<string, unknown>, key: string): number {
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Align one request's model input against the previous request's.
 *
 * @param previous - Previous request's input for the same Agent, when one exists.
 * @param current - This request's input.
 * @param options - Compaction statistics and the row cap.
 * @returns New rows, markers and prompt-change flags. Never returns history the ledger already showed.
 */
export function alignModelInput(
  previous: unknown,
  current: unknown,
  options: AlignInputOptions = {},
): AlignedInput {
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  const previousInput = previous === undefined ? undefined : modelInput(previous);
  const currentInput = modelInput(current);
  const currentHistory = historyMessages(currentInput), previousHistory = historyMessages(previousInput);
  // A checkpoint carries hide_from_ui like an injected context does; classify
  // it first so it can never surface as a user or context row.
  const bodyOf = (history: HistoryMessage[]) => history.filter((source) =>
    !isSummaryCheckpoint(source.message) && contextSource(source.message) === undefined);
  const tailOf = (history: HistoryMessage[]) => history.filter((source) =>
    !isSummaryCheckpoint(source.message) && contextSource(source.message) !== undefined);
  const body = bodyOf(currentHistory), previousBody = bodyOf(previousHistory);
  const currentTail = tailOf(currentHistory), previousTail = tailOf(previousHistory);
  const marker: TrajectoryInputRow[] = [];

  // The summary checkpoint is its own row, not user content.
  const compaction = record(options.compaction);
  const summarized = numberField(compaction, "summarizedMessages");
  const pruned = numberField(compaction, "prunedToolResults");
  const checkpointNow = currentHistory.some((source) => isSummaryCheckpoint(source.message));
  const checkpointBefore = previousHistory.some((source) => isSummaryCheckpoint(source.message));

  // Align bodies from the end so rewriting or dropping older messages cannot
  // shift the anchor. Everything after the anchor is new to this request.
  // The latest previous message that survives wins; among duplicate contents
  // the earliest position wins, so repeated text cannot swallow new messages.
  let anchorPrevious = -1, anchorCurrent = -1, matched = 0;
  for (let index = previousBody.length - 1; index >= 0 && anchorPrevious < 0; index -= 1) {
    let bestCurrent = -1, bestMatched = 0;
    for (let candidate = 0; candidate < body.length; candidate += 1) {
      if (body[candidate]!.hash !== previousBody[index]!.hash) continue;
      let extension = 0;
      while (index - extension >= 0 && candidate - extension >= 0
        && previousBody[index - extension]!.hash === body[candidate - extension]!.hash) extension += 1;
      if (extension > bestMatched) { bestMatched = extension; bestCurrent = candidate; }
    }
    if (bestCurrent >= 0) { anchorPrevious = index; anchorCurrent = bestCurrent; matched = bestMatched; }
  }
  const missingTail = anchorPrevious < 0 ? 0 : previousBody.length - (anchorPrevious + 1);
  const previousPrefix = previousBody.slice(0, anchorPrevious < 0 ? 0 : anchorPrevious + 1 - matched);
  const currentPrefix = body.slice(0, anchorCurrent < 0 ? 0 : anchorCurrent + 1 - matched);
  const prefixChanged = previousPrefix.length !== currentPrefix.length
    || previousPrefix.some((source, index) => source.hash !== currentPrefix[index]!.hash);
  // Only a shorter prefix is a count of messages that left the window; a
  // same-length difference is a rewrite, whose size the record's own
  // statistics report when they exist.
  const trimmedCount = previousPrefix.length > currentPrefix.length ? previousPrefix.length - currentPrefix.length : 0;
  const added = anchorCurrent < 0 ? body : body.slice(anchorCurrent + 1);

  // The record's statistics are authoritative when present; a checkpoint the
  // previous sample did not show is still evidence of a compaction.
  if (summarized > 0 || (checkpointNow && !checkpointBefore)) {
    const checkpoint = currentHistory.find((source) => isSummaryCheckpoint(source.message));
    const summary = checkpoint === undefined ? "" : checkpointSummary(checkpoint.message);
    marker.push({
      kind: "compacted",
      ...(summary === "" ? {} : { text: summary }),
      ...(summarized > 0 ? { messages: summarized } : {}),
      ...(pruned > 0 ? { pruned } : {}),
    });
  } else if (missingTail > 0 || previousPrefix.length > currentPrefix.length || prefixChanged || pruned > 0) {
    marker.push({
      kind: "trimmed",
      ...(trimmedCount > 0 ? { messages: trimmedCount } : {}),
      ...(pruned > 0 ? { pruned } : {}),
    });
  }

  const bodyRows: TrajectoryInputRow[] = [];
  for (const source of added) {
    if (source.message.role !== "user") continue;
    if (isSummaryCheckpoint(source.message)) continue;
    if (isSystemReminder(source.message)) {
      bodyRows.push({ kind: "context", source: "system-reminder", text: preview(source.message, true), position: source.position });
      continue;
    }
    bodyRows.push({ kind: "user", text: previewText(userText(source.message), PREVIEW_CHARACTERS), position: source.position });
  }

  // Invocation-local messages are appended per request; show a context row
  // only when that source's content changed or the source is new.
  const previousTailBySource = new Map<string, string>();
  const duplicates = new Map<string, number>();
  for (const source of previousTail) {
    const base = contextSource(source.message) ?? "runtime";
    const occurrence = (duplicates.get(base) ?? 0) + 1; duplicates.set(base, occurrence);
    previousTailBySource.set(occurrence === 1 ? base : `${base}#${occurrence}`, source.hash);
  }
  const currentDuplicates = new Map<string, number>();
  const tailRows: TrajectoryInputRow[] = [];
  for (const source of currentTail) {
    const base = contextSource(source.message) ?? "runtime";
    const occurrence = (currentDuplicates.get(base) ?? 0) + 1; currentDuplicates.set(base, occurrence);
    const key = occurrence === 1 ? base : `${base}#${occurrence}`;
    if (previousTailBySource.get(key) === source.hash) continue;
    tailRows.push({ kind: "context", source: base, text: preview(source.message, true), position: source.position });
  }

  const ordered = [...bodyRows, ...tailRows].sort((left, right) => (left.position ?? 0) - (right.position ?? 0));
  const rows = [...marker, ...ordered];
  const total = rows.length;
  const systemChanged = previousInput === undefined ? undefined
    : stable(previousInput.systemPrompt ?? "") !== stable(currentInput.systemPrompt ?? "");
  const toolsChanged = previousInput === undefined ? undefined
    : stable(previousInput.tools ?? []) !== stable(currentInput.tools ?? []);
  return {
    rows: rows.slice(0, maxRows),
    total,
    truncated: total > maxRows,
    ...(systemChanged === undefined ? {} : { systemChanged }),
    ...(toolsChanged === undefined ? {} : { toolsChanged }),
  };
}
