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

import { compactStatus, evidencePreview, isExploration, reasoningStatus, reportedFailure, researchLabel, returnedPaperCount } from "./research-label.js";
import type {
  ApprovalMode,
  ArtifactReviewRun,
  ComposerReference,
  IdeaTreePhase,
  PermissionAction,
  PermissionDecision,
  PermissionRequest,
  RunStreamEvent,
  SkillReviewDraftSummary,
  Subagent,
  SubagentStep,
  SubagentUsage,
  ToolTrace,
} from "@sciencediscovery/schema";
import React, { useEffect, useRef, useState, type ReactNode } from "react";

import { BrandIcon, CheckIcon, ChevronRightIcon, SpinnerIcon, WarningIcon } from "../icons.js";
import { IdeaResearchTimelineCard } from "../IdeaResearchTimelineCard.js";
import { MarkdownRenderer } from "../Markdown.js";
import { MessageTime } from "../MessageTime.js";
import { SubagentCards } from "../Orchestration.js";
import { PermissionDecisionActions, permissionMatchingKey } from "../PermissionDecisionActions.js";
import { mergePermissionRequestSnapshot } from "../permission-state.js";
import { formatPermissionRequest, permissionActionLabel } from "../permission-summary.js";
import { ReviewerPanel } from "../ReviewerPanel.js";
import { SkillReviewRecords } from "../SkillReviewRecords.js";
import { ToolIoSections } from "./ToolIoSections.js";
import { translateActive, useLocale } from "../i18n/index.js";
import { ErrorDiagnosticActions } from "../ErrorDiagnosticActions.js";
import { formatRunFailure } from "../run-failure.js";
import type { ApiClient } from "../api.js";

// Memory-graph tools are internal bookkeeping: the LLM uses them to read the
// graph and record claims/evidence while composing the report, but they are
// not work the user asked to see. Hide their tool cards so the timeline shows
// the report-writing work, not the graph plumbing behind it.
const GRAPH_TOOL_NAMES = new Set(["query_graph", "declare_evidence", "declare_claim", "declare_claims_batch"]);

function isGraphToolTrace(trace: ToolTrace): boolean {
  return GRAPH_TOOL_NAMES.has(trace.name);
}

export type RunTimelineEntry =
  | { id: string; type: "mcp-readiness"; content: string }
  | {
      id: string;
      researchId: string;
      type: "idea-research";
    }
  | {
      id: string;
      nodeId?: string;
      phase: IdeaTreePhase;
      status: "completed" | "running";
      treeId?: string;
      type: "idea-tree-phase";
    }
  | {
      content: string;
      expanded: boolean;
      userExpanded?: boolean;
      id: string;
      /** Response identity this thinking belongs to, when the producing event carried one. */
      responseId?: string;
      status: "completed" | "running";
      truncated?: boolean;
      turn: number;
      type: "thinking";
    }
  | {
      expanded: boolean;
      id: string;
      trace: ToolTrace;
      preview?: string;
      paperCount?: number;
      liveFailure?: string;
      /** Error from the Run event, kept separate from tool result text. */
      diagnosticError?: string;
      userExpanded?: boolean;
      type: "tool";
    }
  | {
      content: string;
      /** When the run's terminal message carrying this answer was sent. Filled
       * from `run.completed` only, because the streamed deltas that build the
       * entry before that carry no clock of their own. */
      createdAt?: string;
      id: string;
      /** Response identity this answer belongs to, when the producing event carried one. */
      responseId?: string;
      /** True while the response that produced this entry is still streaming.
       * Cleared when the response settles or the run terminates, so bypass
       * cards appended after the entry (approval switches, permissions)
       * cannot hide the streaming cursor. */
      streaming?: boolean;
      /** Chip references the run.completed message carried. Filled when the
       * terminal event arrives so the assistant entry renders [alias] chips
       * from the message's own references rather than the session-wide
       * `references` prop (which picks one report file and can mismatch when
       * a run has several report-kind outputs). Undefined during streaming
       * and on entries built from assistant.delta before run.completed. */
      references?: ComposerReference[];
      truncated?: boolean;
      type: "assistant";
    }
  | {
      droppedEvents: number;
      id: string;
      type: "history-truncated";
    }
  | {
      id: string;
      request: PermissionRequest;
      type: "permission";
    }
  | {
      approvalMode: ApprovalMode;
      id: string;
      previousApprovalMode: ApprovalMode;
      type: "approval-mode";
    }
  | {
      agentId: string;
      authorizationId: string;
      executionId: string;
      hosts: string[];
      id: string;
      purpose: string;
      runnerId: string;
      type: "network-authorization";
    }
  | {
      action: PermissionAction;
      authorizationId: string;
      id: string;
      reason: string;
      resource: string;
      type: "auto-approved";
    }
  | {
      id: string;
      subagents: Subagent[];
      type: "subagents";
    };

const TERMINAL_SUBAGENT_STATUSES = new Set<Subagent["status"]>([
  "cancelled",
  "completed",
  "failed",
  "timed_out",
]);

function sameSubagentStep(left: SubagentStep, right: SubagentStep): boolean {
  return left.id === right.id
    && left.content === right.content
    && left.createdAt === right.createdAt
    && left.input === right.input
    && left.kind === right.kind
    && left.status === right.status
    && left.toolCallId === right.toolCallId
    && left.toolName === right.toolName;
}

function mergeSubagentSteps(current: SubagentStep[], incoming: SubagentStep[]): SubagentStep[] {
  if (!incoming.length) return current;
  const merged = [...current];
  let changed = false;
  for (const step of incoming) {
    const index = merged.findIndex((candidate) => candidate.id === step.id);
    if (index < 0) {
      merged.push(step);
      changed = true;
    } else if (!sameSubagentStep(merged[index]!, step)) {
      merged[index] = step;
      changed = true;
    }
  }
  return changed ? merged : current;
}

function sameSubagentUsage(left: SubagentUsage | undefined, right: SubagentUsage | undefined): boolean {
  return left === right || Boolean(left && right
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
    && left.inputTokens === right.inputTokens
    && left.outputTokens === right.outputTokens
    && left.reasoningTokens === right.reasoningTokens
    && left.totalTokens === right.totalTokens);
}

/** Merge snapshots without allowing a delayed running event to undo a terminal state. */
export function mergeSubagentSnapshot(current: Subagent, incoming: Subagent): Subagent {
  const steps = mergeSubagentSteps(current.steps, incoming.steps);
  const keepTerminalState = TERMINAL_SUBAGENT_STATUSES.has(current.status) && incoming.status === "running";
  const usage = incoming.usage ?? current.usage;
  const merged: Subagent = {
    ...current,
    ...incoming,
    status: keepTerminalState ? current.status : incoming.status,
    steps,
    turnCount: Math.max(current.turnCount, incoming.turnCount),
    ...(usage ? { usage } : {}),
    ...(keepTerminalState && current.finishedAt ? { finishedAt: current.finishedAt } : {}),
    ...(keepTerminalState && current.error ? { error: current.error } : {}),
  };
  return merged;
}

function updateSubagent(
  subagent: Subagent,
  event: Extract<RunStreamEvent, { type: "subagent.step" | "subagent.updated" | "subagent.usage" }>,
): Subagent {
  if (event.type === "subagent.updated") return mergeSubagentSnapshot(subagent, event.subagent);
  if (event.type === "subagent.step") {
    const steps = mergeSubagentSteps(subagent.steps, [event.step]);
    return steps === subagent.steps ? subagent : { ...subagent, steps };
  }
  if (sameSubagentUsage(subagent.usage, event.usage)) return subagent;
  return { ...subagent, usage: event.usage };
}

/** Fold one SubAgent event into the catalog projection used outside the timeline. */
export function reduceSubagentSnapshots(subagents: Subagent[], event: RunStreamEvent): Subagent[] {
  if (event.type !== "subagent.updated" && event.type !== "subagent.step" && event.type !== "subagent.usage") {
    return subagents;
  }
  const subagentId = event.type === "subagent.updated" ? event.subagent.id : event.subagentId;
  const index = subagents.findIndex((subagent) => subagent.id === subagentId);
  if (index < 0) return event.type === "subagent.updated"
    ? [...subagents, event.subagent].toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
    : subagents;
  const updated = updateSubagent(subagents[index]!, event);
  if (updated === subagents[index]) return subagents;
  return subagents.map((subagent, candidateIndex) => candidateIndex === index ? updated : subagent);
}

function updateTimelineSubagent(
  entries: RunTimelineEntry[],
  subagentId: string,
  event: Extract<RunStreamEvent, { type: "subagent.step" | "subagent.updated" | "subagent.usage" }>,
): RunTimelineEntry[] {
  const groupIndex = entries.findIndex((entry) =>
    entry.type === "subagents" && entry.subagents.some((subagent) => subagent.id === subagentId));
  if (groupIndex < 0) return entries;
  const group = entries[groupIndex]!;
  if (group.type !== "subagents") return entries;
  const subagentIndex = group.subagents.findIndex((subagent) => subagent.id === subagentId);
  const updated = updateSubagent(group.subagents[subagentIndex]!, event);
  if (updated === group.subagents[subagentIndex]) return entries;
  return entries.map((entry, index) => index === groupIndex && entry.type === "subagents"
    ? {
        ...entry,
        subagents: entry.subagents.map((subagent, candidateIndex) =>
          candidateIndex === subagentIndex ? updated : subagent),
      }
    : entry);
}

function approvalModeLabelKey(mode: ApprovalMode): "timeline.approvalModeAlwaysAllow" | "timeline.approvalModeAsk" | "timeline.approvalModeAuto" {
  return mode === "always_allow" ? "timeline.approvalModeAlwaysAllow"
    : mode === "auto" ? "timeline.approvalModeAuto" : "timeline.approvalModeAsk";
}

/** Close running thinking entries. Identity-carrying entries belong to a
 * response that has not settled: a bypass event (approval switch, permission
 * prompt, subagent progress) must not fake their end. Only the response's
 * own first text — reasoning precedes the answer — its settled lifecycle
 * event, or a terminal run event may close them. */
function finishThinking(entries: RunTimelineEntry[], scope: { all?: boolean; responseId?: string } = {}): RunTimelineEntry[] {
  return entries
    .map((entry) => entry.type === "thinking" && entry.status === "running"
      && (scope.all
        || entry.responseId === undefined
        || (scope.responseId !== undefined && entry.responseId === scope.responseId))
      ? { ...entry, expanded: entry.userExpanded ?? false, status: "completed" }
      : entry)
    // Drop a thinking step that ended up with no reasoning text — it would
    // render as an empty "Thought process" card wedged between assistant
    // turns, and its presence also blocks the next assistant delta from
    // appending to the previous assistant message.
    .filter((entry): boolean => !(entry.type === "thinking" && entry.status === "completed" && !entry.content.trim())) as RunTimelineEntry[];
}

function finishIdeaTreePhases(entries: RunTimelineEntry[]): RunTimelineEntry[] {
  return entries.map((entry) => entry.type === "idea-tree-phase" && entry.status === "running"
    ? { ...entry, status: "completed" }
    : entry);
}

function nextAnswerId(entries: RunTimelineEntry[]): string {
  return `answer-${entries.filter((entry) => entry.type === "assistant").length + 1}`;
}

function nextThinkingId(entries: RunTimelineEntry[], turn: number): string {
  const segment = entries.filter((entry) => entry.type === "thinking" && entry.turn === turn).length + 1;
  return segment === 1 ? `thinking-${turn}` : `thinking-${turn}-${segment}`;
}

/** Entry index of the assistant entry carrying this response identity, if any. */
function findAssistantByResponseId(entries: RunTimelineEntry[], responseId: string): number {
  return entries.findIndex((entry) => entry.type === "assistant" && entry.responseId === responseId);
}

/** Entry index of the thinking entry carrying this response identity, if any. */
function findThinkingByResponseId(entries: RunTimelineEntry[], responseId: string): number {
  return entries.findIndex((entry) => entry.type === "thinking" && entry.responseId === responseId);
}

/**
 * Legacy events carry no response identity. This conservative lookup only
 * repairs the known historical defect where approval-switch audit cards sat
 * between two halves of one answer: skip trailing approval-mode entries and
 * resume the nearest assistant behind them. Everything else (tools,
 * permissions, subagents, non-empty thinking) still stops the search, keeping
 * old replay segmentation intact. Never used for events that do carry an ID.
 */
function findLegacyContinuation(entries: RunTimelineEntry[]): number {
  let index = entries.length - 1;
  while (index >= 0 && entries[index]!.type === "approval-mode") index -= 1;
  const entry = entries[index];
  return entry?.type === "assistant" && entry.responseId === undefined ? index : -1;
}

/** Update one entry in place; entries keep the position of first appearance. */
function replaceEntry(entries: RunTimelineEntry[], index: number, update: (entry: RunTimelineEntry) => RunTimelineEntry): RunTimelineEntry[] {
  return entries.map((entry, entryIndex) => entryIndex === index ? update(entry) : entry);
}

/** Keep streamed agent activity in the exact order in which each step started. */
export function reduceRunTimeline(
  entries: RunTimelineEntry[],
  event: RunStreamEvent,
): RunTimelineEntry[] {
  if (event.type === "subagent.updated") {
    const subagentId = event.subagent.id;
    const updated = updateTimelineSubagent(entries, subagentId, event);
    if (updated !== entries) return updated;

    const finished = finishThinking(entries);
    return [...finished, {
      id: `subagents-${subagentId}`,
      subagents: [event.subagent],
      type: "subagents",
    }];
  }

  if (event.type === "subagent.step" || event.type === "subagent.usage") {
    return updateTimelineSubagent(entries, event.subagentId, event);
  }

  if (event.type === "idea_tree.phase") {
    const finished = finishIdeaTreePhases(finishThinking(entries));
    const previousPhaseIndex = finished.findLastIndex((entry) => entry.type === "idea-tree-phase");
    const previousPhase = finished[previousPhaseIndex];
    if (previousPhase?.type === "idea-tree-phase" && previousPhase.phase === event.phase
      && previousPhase.nodeId === event.nodeId && previousPhase.treeId === event.treeId) {
      return finished.map((entry, index) => index === previousPhaseIndex && entry.type === "idea-tree-phase"
        ? { ...entry, status: "running" }
        : entry);
    }
    return [...finished, {
      id: `idea-tree-phase-${finished.filter((entry) => entry.type === "idea-tree-phase").length + 1}`,
      ...(event.nodeId ? { nodeId: event.nodeId } : {}),
      phase: event.phase,
      status: "running",
      ...(event.treeId ? { treeId: event.treeId } : {}),
      type: "idea-tree-phase",
    }];
  }

  if (event.type === "idea_research.created") {
    if (entries.some(entry => entry.type === "idea-research" && entry.researchId === event.researchId)) return entries;
    return [...finishThinking(entries), { id: `idea-research-${event.researchId}`, researchId: event.researchId, type: "idea-research" }];
  }

  if (event.type === "agent.phase") {
    const finished = finishThinking(entries);
    const last = finished.at(-1);
    // Reopen only an unstamped placeholder: one carrying a responseId belongs
    // to a settled attempt (e.g. a retried invoke or a second execution of
    // the same run), and that attempt keeps its own completed card.
    if (last?.type === "thinking" && last.turn === event.turn && last.responseId === undefined) {
      return finished.map((entry, index) => index === finished.length - 1 && entry.type === "thinking"
        ? { ...entry, expanded: entry.userExpanded ?? false, status: "running" }
        : entry);
    }
    return [...finished, {
      content: "",
      expanded: false,
      id: nextThinkingId(finished, event.turn),
      status: "running",
      turn: event.turn,
      type: "thinking",
    }];
  }

  if (event.type === "assistant.thinking.delta") {
    if (event.responseId !== undefined) {
      const index = findThinkingByResponseId(entries, event.responseId);
      if (index >= 0) {
        return replaceEntry(entries, index, (entry) => entry.type === "thinking"
          ? { ...entry, content: entry.content + event.delta, expanded: entry.userExpanded ?? false, status: "running" }
          : entry);
      }
      return [...entries, {
        content: event.delta,
        expanded: false,
        id: nextThinkingId(entries, event.turn),
        responseId: event.responseId,
        status: "running",
        turn: event.turn,
        type: "thinking",
      }];
    }
    const last = entries.at(-1);
    if (last?.type === "thinking" && last.turn === event.turn && last.responseId === undefined) {
      return entries.map((entry, entryIndex) => entryIndex === entries.length - 1 && entry.type === "thinking"
        ? { ...entry, content: entry.content + event.delta, expanded: entry.userExpanded ?? false, status: "running" }
        : entry);
    }
    const finished = finishThinking(entries);
    return [...finished, {
      content: event.delta,
      expanded: false,
      id: nextThinkingId(finished, event.turn),
      status: "running",
      turn: event.turn,
      type: "thinking",
    }];
  }

  if (event.type === "assistant.thinking.snapshot") {
    if (event.responseId !== undefined) {
      const index = findThinkingByResponseId(entries, event.responseId);
      const thinkingFields = {
        content: event.content,
        ...(event.truncated ? { truncated: true } : {}),
      } as const;
      if (index >= 0) {
        return replaceEntry(entries, index, (entry) => entry.type === "thinking"
          ? { ...entry, ...thinkingFields }
          : entry);
      }
      return [...entries, {
        expanded: false,
        id: nextThinkingId(entries, event.turn),
        responseId: event.responseId,
        status: "completed",
        turn: event.turn,
        type: "thinking",
        ...thinkingFields,
      }];
    }
    const finished = finishThinking(entries);
    const last = finished.at(-1);
    if (last?.type === "thinking" && last.turn === event.turn && last.responseId === undefined) {
      return finished.map((entry, entryIndex) => entryIndex === finished.length - 1 && entry.type === "thinking"
        ? {
            ...entry,
            content: event.content,
            ...(event.truncated ? { truncated: true } : {}),
          }
        : entry);
    }
    return [...finished, {
      content: event.content,
      expanded: false,
      id: nextThinkingId(finished, event.turn),
      status: "completed",
      ...(event.truncated ? { truncated: true } : {}),
      turn: event.turn,
      type: "thinking",
    }];
  }

  // Response lifecycle: `started` cannot render anything by itself — the first
  // delta (or snapshot) of the identity creates the entry where it first
  // appears. What it does is adopt the unstamped thinking placeholder that
  // `agent.phase` opened for this turn (agent.phase fires at turn_start,
  // before this response's identity exists), so later thinking deltas of this
  // response land on that card instead of stacking a second one. A retry
  // attempt finds no unstamped placeholder and is a no-op.
  if (event.type === "assistant.response.started") {
    let adoptIndex = -1;
    entries.forEach((entry, index) => {
      if (entry.type === "thinking" && entry.status === "running"
        && entry.responseId === undefined && entry.turn === event.turn) adoptIndex = index;
    });
    if (adoptIndex < 0) return entries;
    return entries.map((entry, index) => index === adoptIndex && entry.type === "thinking"
      ? { ...entry, responseId: event.responseId }
      : entry);
  }

  // `settled` is terminal for this response identity only — the run may
  // continue with tool calls or another attempt. Close the response's
  // thinking (dropping an adopted placeholder that never received reasoning)
  // and stop its streaming cursor, even while the run itself keeps running.
  if (event.type === "assistant.response.settled") {
    let changed = false;
    const closed = entries.map((entry) => {
      if (entry.type === "thinking" && entry.responseId === event.responseId && entry.status === "running") {
        changed = true;
        return { ...entry, expanded: entry.userExpanded ?? false, status: "completed" as const };
      }
      if (entry.type === "assistant" && entry.responseId === event.responseId && entry.streaming) {
        changed = true;
        return { ...entry, streaming: false };
      }
      return entry;
    });
    if (!changed) return entries;
    return closed.filter((entry): boolean =>
      !(entry.type === "thinking" && entry.responseId === event.responseId && !entry.content.trim())) as RunTimelineEntry[];
  }

  if (event.type === "tool.started") {
    // A model response is complete once it hands off to a tool. Some external
    // executors do not emit assistant.response.settled at that boundary, so
    // close any streamed answer here as well; otherwise its cursor remains
    // visible while the tool is running or waiting for approval.
    const finished = finishThinking(entries).map((entry) => entry.type === "assistant" && entry.streaming
      ? { ...entry, streaming: false }
      : entry);
    if (isGraphToolTrace(event.trace)) return finished;
    const index = finished.findIndex((entry) => entry.type === "tool" && entry.trace.id === event.trace.id);
    if (index >= 0) {
      return finished.map((entry, entryIndex) => entryIndex === index && entry.type === "tool"
        ? { ...entry, trace: event.trace }
        : entry);
    }
    return [...finished, {
      expanded: false,
      id: `tool-${event.trace.id}`,
      trace: event.trace,
      type: "tool",
    }];
  }

  if (event.type === "tool.output") {
    return entries.map(entry => entry.type === "tool" && entry.trace.id === event.toolCallId
      ? { ...entry, trace: { ...entry.trace, outputStream: entry.trace.outputStream ?? `tool-${event.toolCallId}`, outputChars: (entry.trace.outputChars ?? 0) + event.chunk.length },
          preview: evidencePreview((entry.preview ?? "") + event.chunk),
          paperCount: returnedPaperCount(event.chunk) ?? entry.paperCount,
          liveFailure: entry.trace.status === "completed" ? undefined
            : reportedFailure((entry.preview ?? "") + event.chunk) ?? entry.liveFailure }
      : entry);
  }

  if (event.type === "tool.completed") {
    if (isGraphToolTrace(event.trace)) return entries;
    const index = entries.findIndex((entry) => entry.type === "tool" && entry.trace.id === event.trace.id);
    if (index < 0) {
      return [...finishThinking(entries), {
        expanded: false,
        id: `tool-${event.trace.id}`,
        trace: event.trace,
        type: "tool",
      }];
    }
    // The completion event no longer repeats the arguments; carry the started
    // entry's arguments forward (older records that still ship them win the spread).
    return entries.map((entry, entryIndex) => entryIndex === index && entry.type === "tool"
      ? {
          ...entry,
          expanded: entry.userExpanded ?? false,
          // Completion is authoritative; output keywords may just be file contents.
          liveFailure: event.trace.status === "completed" ? undefined : entry.liveFailure,
          trace: {
            ...(entry.trace.args !== undefined ? { args: entry.trace.args } : {}),
            ...(entry.trace.input !== undefined
              ? { input: entry.trace.input, ...(entry.trace.inputTruncated ? { inputTruncated: true } : {}) }
              : {}),
            ...event.trace,
          },
        }
      : entry);
  }

  if (event.type === "assistant.delta") {
    // Text of a response closes that response's own thinking (reasoning
    // precedes the answer); other responses' thinking is left to its own
    // lifecycle events.
    const finished = finishThinking(entries, { responseId: event.responseId });
    if (event.responseId !== undefined) {
      const index = findAssistantByResponseId(finished, event.responseId);
      if (index >= 0) {
        return replaceEntry(finished, index, (entry) => entry.type === "assistant"
          // More text on this response reopens the cursor even if tool.started
          // closed streaming at a hand-off boundary (executors that omit
          // assistant.response.settled).
          ? { ...entry, content: entry.content + event.delta, streaming: true }
          : entry);
      }
      return [...finished, {
        content: event.delta,
        id: nextAnswerId(finished),
        responseId: event.responseId,
        streaming: true,
        type: "assistant",
      }];
    }
    const legacy = findLegacyContinuation(finished);
    if (legacy >= 0) {
      return replaceEntry(finished, legacy, (entry) => entry.type === "assistant"
        ? { ...entry, content: entry.content + event.delta }
        : entry);
    }
    return [...finished, { content: event.delta, id: nextAnswerId(finished), type: "assistant" }];
  }

  if (event.type === "assistant.snapshot") {
    const finished = finishThinking(entries, { responseId: event.responseId });
    const snapshotFields = { content: event.content, ...(event.truncated ? { truncated: true } : {}) } as const;
    if (event.responseId !== undefined) {
      const index = findAssistantByResponseId(finished, event.responseId);
      if (index >= 0) {
        return replaceEntry(finished, index, (entry) => entry.type === "assistant"
          ? { ...entry, ...snapshotFields }
          : entry);
      }
      return [...finished, {
        id: nextAnswerId(finished),
        responseId: event.responseId,
        streaming: true,
        type: "assistant",
        ...snapshotFields,
      }];
    }
    const legacy = findLegacyContinuation(finished);
    if (legacy >= 0) {
      return replaceEntry(finished, legacy, (entry) => entry.type === "assistant"
        ? { ...entry, ...snapshotFields }
        : entry);
    }
    return [...finished, { id: nextAnswerId(finished), type: "assistant", ...snapshotFields }];
  }

  if (event.type === "mcp.readiness") {
    return [...entries, { id: `mcp-readiness-${entries.length}`, type: "mcp-readiness",
      content: `MCP (${event.agentId ?? "main"}): ${event.summary}` }];
  }

  if (event.type === "permission.required" || event.type === "permission.resolved") {
    const finished = finishThinking(entries);
    const index = finished.findIndex((entry) => entry.type === "permission" && entry.request.id === event.request.id);
    if (index >= 0) {
      return finished.map((entry, entryIndex) => entryIndex === index && entry.type === "permission"
        ? { ...entry, request: mergePermissionRequestSnapshot(entry.request, event.request) }
        : entry);
    }
    return [...finished, {
      id: `permission-${event.request.id}`,
      request: event.request,
      type: "permission",
    }];
  }

  // One entry per real switch. The epoch id keys it, so replaying the stream
  // after a reload rebuilds the same card instead of stacking duplicates.
  if (event.type === "session.approval_mode.changed") {
    const finished = finishThinking(entries);
    const id = `approval-mode-${event.permissionEpochId}`;
    if (finished.some((entry) => entry.id === id)) return finished;
    return [...finished, {
      approvalMode: event.approvalMode,
      id,
      previousApprovalMode: event.previousApprovalMode,
      type: "approval-mode",
    }];
  }

  // Full access approves these without a card, so this line is the transcript's
  // only account of what it opened. Keyed by the authorization so a live event
  // and its replay land on one entry instead of stacking duplicates.
  if (event.type === "permission.auto_authorized") {
    // Sandbox egress and Auto's read-only decisions share this event. Both are
    // rendered: the first is scoped to one execution, the second is the
    // transcript's only account of what Auto let through without a card.
    const finished = finishThinking(entries);
    if (!event.hosts?.length) {
      const id = `auto-approved-${event.authorizationId}`;
      if (finished.some((entry) => entry.id === id)) return finished;
      return [...finished, {
        action: event.action ?? "code",
        authorizationId: event.authorizationId,
        id,
        reason: event.reason ?? "",
        resource: event.resource ?? "",
        type: "auto-approved",
      }];
    }
    const id = `network-authorization-${event.authorizationId}`;
    if (finished.some((entry) => entry.id === id)) return finished;
    return [...finished, {
      agentId: event.agentId,
      authorizationId: event.authorizationId,
      executionId: event.executionId,
      hosts: event.hosts,
      id,
      purpose: event.purpose ?? "",
      runnerId: event.runnerId ?? "",
      type: "network-authorization",
    }];
  }

  if (event.type === "run.history.truncated") {
    const existing = entries.findIndex((entry) => entry.type === "history-truncated");
    if (existing >= 0) {
      return entries.map((entry, index) => index === existing && entry.type === "history-truncated"
        ? { ...entry, droppedEvents: event.droppedEvents }
        : entry);
    }
    return [{
      droppedEvents: event.droppedEvents,
      id: "run-history-truncated",
      type: "history-truncated",
    }, ...entries];
  }

  if (event.type === "run.completed") {
    const finished = finishIdeaTreePhases(finishThinking(entries, { all: true })).map((entry) =>
      entry.type === "assistant" && entry.streaming ? { ...entry, streaming: false } : entry);
    const messageReferences = event.message.references;
    // Thread the message's own chip references onto the assistant entry that
    // carries the same report prose. The terminal message is the authoritative
    // source — updateMessageReferences back-fills it from the run's drained
    // chips — so prefer it over the session-wide `references` prop, which
    // resolves a single report file and mismatches when a run declares several
    // report-kind outputs (e.g. a leader delivery_summary alongside a
    // report-writer's squares_report).
    if (finished.some((entry) => entry.type === "assistant" && entry.content.trim())) {
      // Only the reply the terminal message closes carries its send time: an
      // earlier answer inside the same run streamed at its own moment, so
      // stamping it with this run's completion would misdate it.
      const reply = finished.findLastIndex((entry) => entry.type === "assistant" && entry.content.trim());
      return finished.map((entry, index) => {
        if (entry.type !== "assistant") return entry;
        const sentAt = index === reply ? event.message.createdAt : undefined;
        if (!sentAt && !messageReferences?.length) return entry;
        return {
          ...entry,
          ...(sentAt ? { createdAt: sentAt } : {}),
          ...(messageReferences?.length ? { references: messageReferences } : {}),
        };
      });
    }
    return [...finished, {
      ...(event.message.createdAt ? { createdAt: event.message.createdAt } : {}),
      content: event.message.content,
      id: nextAnswerId(finished),
      ...(messageReferences?.length ? { references: messageReferences } : {}),
      type: "assistant",
    }];
  }

  if (event.type === "run.failed" || event.type === "run.cancelled") {
    const summary = event.type === "run.failed"
      ? formatRunFailure(event.errorCode)
      : event.reason;
    return finishIdeaTreePhases(finishThinking(entries, { all: true })).map((entry) => {
      if (entry.type === "assistant" && entry.streaming) return { ...entry, streaming: false };
      if (entry.type === "tool" && entry.trace.status === "running") {
        return { ...entry, diagnosticError: event.type === "run.failed" ? event.error : summary, expanded: entry.userExpanded ?? false, trace: { ...entry.trace, status: "failed", summary } };
      }
      return cancelPendingPermission(entry);
    });
  }

  if (event.type === "run.status"
    && (event.status === "completed"
      || event.status === "failed"
      || event.status === "cancelled"
      || event.status === "interrupted")) {
    const summary = event.status === "failed"
      ? formatRunFailure(undefined)
      : event.reason ?? event.run.error ?? translateActive("timeline.runStatusFallback", { status: event.status });
    return finishIdeaTreePhases(finishThinking(entries, { all: true })).map((entry) => {
      if (entry.type === "assistant" && entry.streaming) return { ...entry, streaming: false };
      if (entry.type === "tool" && entry.trace.status === "running" && event.status !== "completed") {
        return { ...entry, diagnosticError: event.run.error ?? event.reason ?? summary, expanded: entry.userExpanded ?? false, trace: { ...entry.trace, status: "failed", summary } };
      }
      return cancelPendingPermission(entry);
    });
  }

  return entries;
}

/**
 * A run past its terminal event can never decide its requests anymore — the
 * API cancels them on teardown. Replays recorded before that fix (or cut off
 * mid-teardown) still end with a pending card; normalize it so a refreshed
 * timeline never shows an undecidable pending approval.
 */
function cancelPendingPermission(entry: RunTimelineEntry): RunTimelineEntry {
  return entry.type === "permission" && entry.request.state === "pending"
    ? { ...entry, request: { ...entry.request, state: "cancelled" } }
    : entry;
}

export function setTimelineEntryExpanded(
  entries: RunTimelineEntry[],
  id: string,
  expanded: boolean,
): RunTimelineEntry[] {
  return entries.map((entry) => entry.id === id && (entry.type === "thinking" || entry.type === "tool")
    ? { ...entry, expanded, userExpanded: expanded }
    : entry);
}

export function collectTimelineSubagentIds(entries: RunTimelineEntry[]): Set<string> {
  return new Set(entries.flatMap((entry) => entry.type === "subagents"
    ? entry.subagents.map((subagent) => subagent.id)
    : []));
}

function statusIcon(status: ToolTrace["status"] | "completed" | "running") {
  if (status === "running") return <SpinnerIcon size={14} />;
  if (status === "failed") return <WarningIcon size={14} />;
  return <CheckIcon size={14} />;
}

export function skillDraftNameFromTrace(trace: ToolTrace): string | undefined {
  const argumentName = trace.args?.name;
  if (typeof argumentName === "string" && argumentName.trim()) return argumentName.trim();
  if (!trace.input) return undefined;
  try {
    const input = JSON.parse(trace.input) as { name?: unknown };
    return typeof input.name === "string" && input.name.trim() ? input.name.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Only adjacent successful/running exploration is grouped; failures and approvals stay visible. */
export function explorationGroups(entries: RunTimelineEntry[]): RunTimelineEntry[][] {
  const groups: RunTimelineEntry[][] = [];
  const eligible = (entry: RunTimelineEntry) => entry.type === "tool" && isExploration(entry.trace.name)
    && entry.trace.status !== "failed" && !entry.liveFailure && !entry.userExpanded;
  for (const entry of entries) {
    const previous = groups.at(-1);
    if (eligible(entry) && previous && previous.every(eligible)) previous.push(entry);
    else groups.push([entry]);
  }
  return groups;
}

export function RunTimeline({
  agentLabel = "ScienceDiscovery",
  artifactReviews = [],
  ideaResearchClient,
  ideaResearchSessionId,
  entries,
  footer,
  isRunning,
  modelName,
  loadWorkspaceImage,
  onLoadToolOutput,
  onOpenArtifacts,
  onOpenSkillReviews,
  onListSkillDrafts,
  onPermissionDecision,
  onOpenSubagent,
  subagentDisclosure,
  onToggle,
  references,
  onChipClick,
  reviewerLevel,
  workspaceSessionId,
  diagnosticRunId,
}: {
  diagnosticRunId?: string;
  agentLabel?: string;
  artifactReviews?: ArtifactReviewRun[];
  ideaResearchClient?: ApiClient;
  ideaResearchSessionId?: string;
  entries: RunTimelineEntry[];
  /** Content that belongs to the completed run, rendered before its final action. */
  footer?: ReactNode;
  isRunning: boolean;
  modelName?: string;
  loadWorkspaceImage?: (path: string, signal: AbortSignal) => Promise<Blob>;
  /** Fetches the full result of a tool whose output lives in a child stream. */
  onLoadToolOutput?: (trace: ToolTrace) => Promise<string | undefined>;
  onOpenArtifacts?: () => void;
  onOpenSkillReviews?: (skillId?: string) => void;
  onListSkillDrafts?: () => Promise<SkillReviewDraftSummary[]>;
  onPermissionDecision?: (request: PermissionRequest, decision: PermissionDecision) => Promise<void>;
  onOpenSubagent?: (subagent: Subagent) => void;
  subagentDisclosure?: import("../session/run-activity.js").ActivityCardDisclosure;
  onToggle: (id: string, expanded: boolean) => void;
  /** Chip references (alias → graph node) for the session's latest report
   * artifact version, so [evidence1]/[artifact1] tokens in assistant report messages
   * render as clickable chips inline. Absent on sessions without a report. */
  references?: ComposerReference[];
  onChipClick?: (reference: ComposerReference) => void;
  reviewerLevel?: "quick" | "smart" | "deep";
  workspaceSessionId?: string;
}) {
  const { locale, t } = useLocale();
  const [decidingPermissionIds, setDecidingPermissionIds] = useState<string[]>([]);
  const [decidingPermissionMatchers, setDecidingPermissionMatchers] = useState<string[]>([]);
  const [toolOutputs, setToolOutputs] = useState<Record<string, string>>({});
  const loadingToolIds = useRef(new Set<string>());
  const loadedToolRevisions = useRef(new Map<string, string>());
  const toolLoadTimes = useRef(new Map<string, number>());
  const [refreshTick, setRefreshTick] = useState(0);
  useEffect(() => {
    if (!onLoadToolOutput) return;
    let refreshDelay = Infinity;
    for (const entry of entries) {
      if (entry.type !== "tool" || (!entry.expanded && entry.trace.name !== "create_skill")) continue;
      const trace = entry.trace;
      if (!trace.outputStream || trace.output !== undefined) continue;
      const revision = `${trace.status}:${trace.outputChars ?? 0}`;
      if (loadedToolRevisions.current.get(trace.id) === revision || loadingToolIds.current.has(trace.id)) continue;
      // Coalesce live revisions without delaying the first load or terminal result.
      const delay = 1000 - (Date.now() - (toolLoadTimes.current.get(trace.id) ?? -Infinity));
      if (trace.status === "running" && delay > 0) {
        refreshDelay = Math.min(refreshDelay, delay);
        continue;
      }
      toolLoadTimes.current.set(trace.id, Date.now());
      loadingToolIds.current.add(trace.id);
      void onLoadToolOutput(trace)
        .then((output) => {
          loadedToolRevisions.current.set(trace.id, revision);
          setToolOutputs((current) => ({ ...current, [trace.id]: output ?? "" }));
        })
        .catch(() => { /* Keep the existing summary when loading the full result fails. */ })
        .finally(() => loadingToolIds.current.delete(trace.id));
    }
    if (Number.isFinite(refreshDelay)) {
      const timer = setTimeout(() => setRefreshTick(tick => tick + 1), refreshDelay);
      return () => clearTimeout(timer);
    }
  }, [entries, onLoadToolOutput, toolOutputs, refreshTick]);
  if (!entries.length || (!footer && entries.every((entry) => entry.type === "permission" && entry.request.state !== "pending"))) return null;
  const reviewTraces = entries.filter((entry): entry is Extract<RunTimelineEntry, { type: "tool" }> =>
    entry.type === "tool"
      && entry.trace.name === "create_skill"
      && entry.trace.status === "completed");
  async function decidePermission(request: PermissionRequest, decision: PermissionDecision): Promise<void> {
    if (!onPermissionDecision) return;
    const matcher = permissionMatchingKey(request);
    setDecidingPermissionIds((current) => [...current, request.id]);
    if (decision === "allow_matching") setDecidingPermissionMatchers((current) => [...current, matcher]);
    try {
      await onPermissionDecision(request, decision);
    } finally {
      setDecidingPermissionIds((current) => current.filter((id) => id !== request.id));
      if (decision === "allow_matching") {
        setDecidingPermissionMatchers((current) => {
          const index = current.indexOf(matcher);
          return index < 0 ? current : current.toSpliced(index, 1);
        });
      }
    }
  }
  function renderEntry(entry: RunTimelineEntry): ReactNode {
        if (entry.type === "idea-research") {
          return <IdeaResearchTimelineCard client={ideaResearchClient} key={entry.id} researchId={entry.researchId} sessionId={ideaResearchSessionId} />;
        }
        if (entry.type === "idea-tree-phase") {
          const label = t(`ideaTree.phase.${entry.phase}`);
          return (
            <aside className={`boundary-note idea-tree-phase ${entry.status}`} key={entry.id}>
              <span>{statusIcon(entry.status)}</span>
              <p><strong>{label}</strong>{entry.nodeId ? ` · ${entry.nodeId}` : ""}</p>
            </aside>
          );
        }

        if (entry.type === "mcp-readiness") {
          return <aside className="boundary-note process-notice" key={entry.id}>
            <span><WarningIcon size={15} /></span><p style={{ whiteSpace: "pre-line" }}>{entry.content}</p>
          </aside>;
        }

        if (entry.type === "history-truncated") {
          return (
            <aside className="boundary-note process-notice" key={entry.id}>
              <span><WarningIcon size={15} /></span>
              <p>{t("timeline.historyTruncated", { count: entry.droppedEvents })}</p>
            </aside>
          );
        }

        if (entry.type === "approval-mode") {
          return (
            <aside className="boundary-note process-notice" key={entry.id}>
              <span><WarningIcon size={15} /></span>
              <p>{t("timeline.approvalModeChanged", {
                from: t(approvalModeLabelKey(entry.previousApprovalMode)),
                to: t(approvalModeLabelKey(entry.approvalMode)),
              })}</p>
            </aside>
          );
        }

        if (entry.type === "network-authorization") {
          return (
            <aside className="boundary-note process-notice network-authorization" key={entry.id}>
              <span><WarningIcon size={15} /></span>
              <p>{t("timeline.sandboxNetworkAuthorized", {
                hosts: entry.hosts.join(", "),
                purpose: entry.purpose,
                runner: entry.runnerId,
              })}</p>
            </aside>
          );
        }

        if (entry.type === "auto-approved") {
          const actionLabel = permissionActionLabel(entry.action, t) ?? entry.action;
          // `code` approves the fixed `workspace-code` resource and a connector
          // approves `web:search`; neither names anything the reader can act
          // on, and the reason already says what was allowed. A host origin is
          // the one resource that adds information to that sentence.
          const showResource = entry.action === "host" && entry.resource;
          return (
            <aside className="boundary-note process-notice auto-approved" key={entry.id}>
              <span>{statusIcon("completed")}</span>
              <p>
                {entry.reason
                  ? t("timeline.autoApprovedReason", { action: actionLabel, reason: entry.reason })
                  : t("timeline.autoApproved", { action: actionLabel })}
                {showResource ? <code>{entry.resource}</code> : null}
              </p>
            </aside>
          );
        }

        if (entry.type === "permission") {
          if (entry.request.state !== "pending") return null;
          const pending = entry.request.state === "pending";
          const actionLabel = permissionActionLabel(entry.request.action, t);
          const status = entry.request.action === "sandbox_network" ? t("permissions.sandboxNetwork") : t("permissions.required");
          return (
            <article className={`permission-card timeline-permission ${entry.request.state}`} key={entry.id}>
              <div>
                <span className="eyebrow">{status}</span>
                {/* Composed from the request's structured description in the
                    reader's language, exactly like the permission panel: this
                    card is the approval surface a running Session shows, so it
                    must not print the API's English sentence. A direct-host
                    command keeps its newlines. */}
                <h4 style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{formatPermissionRequest(entry.request, locale, actionLabel)}</h4>
                {entry.request.action !== "sandbox_network" ? <code>{entry.request.resource}</code> : null}
                {!pending && entry.request.decidedAt ? <small>{t("timeline.decided")} {new Date(entry.request.decidedAt).toLocaleString(locale)}</small> : null}
                <details className="permission-details">
                  <summary>{t("timeline.details")}</summary>
                  <dl>
                    <dt>{t("timeline.action")}</dt><dd><code>{entry.request.action === "sandbox_network" ? t("permissions.sandboxNetwork") : entry.request.action}</code></dd>
                    <dt>{t("timeline.resource")}</dt><dd><code>{entry.request.resource}</code></dd>
                    <dt>{t("timeline.requested")}</dt><dd>{new Date(entry.request.createdAt).toLocaleString(locale)}</dd>
                    {entry.request.decision ? <><dt>{t("timeline.decision")}</dt><dd>{entry.request.decision}</dd></> : null}
                    {entry.request.decidedAt ? <><dt>{t("timeline.decided")}</dt><dd>{new Date(entry.request.decidedAt).toLocaleString(locale)}</dd></> : null}
                    {entry.request.executionId ? <><dt>{t("timeline.execution")}</dt><dd><code>{entry.request.executionId}</code></dd></> : null}
                    {entry.request.toolCallId ? <><dt>{t("timeline.toolCall")}</dt><dd><code>{entry.request.toolCallId}</code></dd></> : null}
                  </dl>
                </details>
              </div>
              {pending && isRunning && onPermissionDecision ? (
                <PermissionDecisionActions
                  action={entry.request.action}
                  resource={entry.request.resource}
                  description={entry.request.description}
                  busy={decidingPermissionIds.includes(entry.request.id)
                    || decidingPermissionMatchers.includes(permissionMatchingKey(entry.request))}
                  onDecision={(decision) => void decidePermission(entry.request, decision)}
                />
              ) : null}
            </article>
          );
        }

        if (entry.type === "subagents") {
          return (
            <SubagentCards
              {...subagentDisclosure}
              className="timeline-subagents"
              hideHeading
              key={entry.id}
              onOpenSubagent={onOpenSubagent ?? (() => undefined)}
              subagents={entry.subagents}
            />
          );
        }

        if (entry.type === "assistant") {
          return (
            <article className="message assistant streaming assistant-continuation" key={entry.id}>
              <div className="message-body">
                <MarkdownRenderer
                  className="message-content"
                  content={entry.content}
                  loadWorkspaceImage={loadWorkspaceImage}
                  onChipClick={onChipClick}
                  onOpenArtifacts={onOpenArtifacts}
                  references={entry.references ?? references}
                  workspaceSessionId={workspaceSessionId}
                />
                {entry.truncated ? <p className="muted">{t("timeline.replayTextTruncated")}</p> : null}
                {isRunning && (entry.responseId !== undefined
                  ? entry.streaming
                  : entries[findLegacyContinuation(entries)]?.id === entry.id) ? <span className="cursor" /> : null}
              </div>
            </article>
          );
        }

        if (entry.type === "thinking") {
          const label = reasoningStatus(entry.content) ?? (entry.status === "running"
            ? t("timeline.thinking") : t("timeline.thoughtTurn", { turn: entry.turn }));
          return (
            <details
              className={`timeline-disclosure thinking ${entry.status}${entry.status !== "running" ? " process-record" : ""}`}
              key={entry.id}
              open={entry.expanded}
              onToggle={(event) => {
                if (event.target === event.currentTarget && event.currentTarget.open !== entry.expanded) onToggle(entry.id, event.currentTarget.open);
              }}
            >
              <summary onClick={(event) => {
                event.preventDefault();
                onToggle(entry.id, !entry.expanded);
              }}>
                <span className="timeline-chevron"><ChevronRightIcon size={16} /></span>
                <span className="timeline-icon">{statusIcon(entry.status)}</span>
                <span className="timeline-label"><strong>{label}</strong><small>{entry.status === "running" ? t("timeline.modelDeciding") : t("timeline.modelReasoning")}</small></span>
                <span className={`timeline-status ${entry.status}`}>{entry.status}</span>
              </summary>
              <div className="timeline-content reasoning-content">
                {entry.content
                  ? <MarkdownRenderer content={entry.content} />
                  : <p>{entry.status === "running" ? t("timeline.waitingReasoning") : t("timeline.noReasoning")}</p>}
                {entry.truncated ? <p className="muted">{t("timeline.replayStepTruncated")}</p> : null}
              </div>
            </details>
          );
        }

        if (entry.trace.name === "review_checkpoint") {
          const linked = artifactReviews.some((review) => review.toolCallId === entry.trace.id);
          if (linked || entry.trace.status === "running") {
            return (
              <ReviewerPanel
                checkpointStatus={entry.trace.status}
                key={entry.id}
                reviewLevel={reviewerLevel}
                reviews={artifactReviews}
                toolCallId={entry.trace.id}
              />
            );
          }
          // Keep setup failures that happen before a Reviewer Sub-agent exists.
          if (entry.trace.status !== "failed") return null;
        }

        const label = researchLabel(entry.trace);
        const failure = entry.trace.status === "failed" && entry.trace.summary ? compactStatus(entry.trace.summary) : entry.liveFailure;
        const outputText = entry.trace.output ?? toolOutputs[entry.trace.id] ?? entry.trace.summary;

        const paperCount = entry.trace.paperCount ?? entry.paperCount;
        const preview = paperCount !== undefined ? t("timeline.papersReturned", { count: paperCount }) : entry.trace.name === "task" ? "" : evidencePreview(entry.trace.preview ?? entry.preview ?? entry.trace.output ?? (failure ? "" : entry.trace.summary) ?? "");
        const command = entry.trace.name === "run_shell" && typeof entry.trace.args?.command === "string"
          ? compactStatus(entry.trace.args.command) : undefined;
        return (
          <React.Fragment key={entry.id}>
          <details
            className={`timeline-disclosure tool ${entry.trace.status}${entry.trace.status !== "running" ? " process-record" : ""}`}
            key={entry.id}
            open={entry.expanded}
            onToggle={(event) => {
              if (event.target === event.currentTarget && event.currentTarget.open !== entry.expanded) onToggle(entry.id, event.currentTarget.open);
            }}
          >
            <summary onClick={(event) => {
              // Native toggle is asynchronous; save the choice before a
              // terminal refresh can replace this live timeline instance.
              event.preventDefault();
              onToggle(entry.id, !entry.expanded);
            }}>
              <span className="timeline-chevron"><ChevronRightIcon size={16} /></span>
              <span className="timeline-icon">{statusIcon(entry.trace.status)}</span>
              <span className="timeline-label"><strong><span className="timeline-title-text">{entry.trace.status === "running" ? label : t(entry.trace.status === "failed" ? "record.toolFailed" : "record.toolCompleted", { name: label })}</span></strong><small>{entry.trace.name}</small>{failure ? <span className="timeline-failure-summary">{failure}</span> : null}{command ? <code className="timeline-command">{t(entry.trace.status === "running" ? "timeline.runningCommand" : "timeline.ranCommand")} · {command}</code> : null}{preview ? <pre className="timeline-evidence">{preview}</pre> : null}</span>
              {(entry.trace.status === "running" || entry.expanded) && entries.some((candidate) => candidate.type === "permission" && candidate.request.state === "allowed" && candidate.request.toolCallId === entry.trace.id) ? <small className="tool-authorization">{t("record.authorized")}</small> : null}
              <span className={`timeline-status ${entry.trace.status}`}>{entry.trace.status}</span>
            </summary>
            <div className="timeline-content tool-content">
              <ToolIoSections outputText={outputText} trace={entry.trace} />
            </div>
          </details>
          {entry.trace.status === "failed" || entry.liveFailure ? <ErrorDiagnosticActions title={t("record.toolFailed", { name: entry.trace.name })} detail={entry.diagnosticError ?? t("diagnostics.toolFailure")} ids={{ ...(workspaceSessionId ? { sessionId: workspaceSessionId } : {}), ...(diagnosticRunId ? { runId: diagnosticRunId } : {}) }} /> : null}
          </React.Fragment>
        );
  }
  // The run's own label row carries when its answer was sent. The answer body
  // has no role line of its own, so a stamp inside it would sit on a line by
  // itself while every other message shows its send time beside the sender.
  const answerSentAt = entries.findLast(
    (entry): entry is Extract<RunTimelineEntry, { type: "assistant" }> =>
      entry.type === "assistant" && Boolean(entry.createdAt),
  )?.createdAt;
  return (
    <section className="run-timeline" aria-label={t("timeline.activity")} aria-live="polite">
      <header className="message assistant run-identity">
        <div className="avatar"><BrandIcon size={19} /></div>
        <div><span className="message-meta"><span className="message-role">{agentLabel}</span><MessageTime value={answerSentAt} /></span>{modelName ? <details className="run-model-details"><summary>{t("timeline.details")}</summary>{modelName}</details> : null}</div>
      </header>
      {explorationGroups(entries).map(group => {
        const latest = group.findLast(entry => entry.type === "tool" && (entry.trace.preview || entry.preview || entry.trace.summary || entry.trace.paperCount !== undefined || entry.paperCount !== undefined));
        const paperCount = latest?.type === "tool" ? latest.trace.paperCount ?? latest.paperCount : undefined;
        const preview = latest?.type === "tool" ? paperCount !== undefined ? t("timeline.papersReturned", { count: paperCount }) : evidencePreview(latest.trace.preview ?? latest.preview ?? latest.trace.summary ?? "") : "";
        return group.length === 1 ? renderEntry(group[0]!) : (
        <details className="timeline-exploration process-record" key={group[0]!.id}>
          <summary><strong>{t(group.some(entry => entry.type === "tool" && entry.trace.status === "running") ? "timeline.exploring" : "timeline.explored", { count: group.length })}</strong>
            <span> · {group.filter(entry => entry.type === "tool").map(entry => researchLabel(entry.trace)).slice(-2).join(" · ")}</span>
            {preview ? <pre className="timeline-evidence">{preview}</pre> : null}
          </summary>
          {group.map(renderEntry)}
        </details>
      ); })}
      {footer}
      {reviewTraces.length && onOpenSkillReviews ? <SkillReviewRecords listDrafts={onListSkillDrafts} onOpen={onOpenSkillReviews}
        traces={reviewTraces.map(({ trace }) => ({ ...trace, output: trace.output ?? toolOutputs[trace.id] }))} /> : null}
    </section>
  );
}
