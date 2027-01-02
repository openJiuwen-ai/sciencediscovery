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

import type { ApiClient } from "./client.js";

/** What a node records: the Context/Agent state, one model input request, one
 *  model output, a thinking step, a tool call, an MCP call, or a lifecycle
 *  notice. It is the axis the viewer filters on. */
export type TrajectoryKind = "state" | "input" | "output" | "thinking" | "tool" | "mcp" | "lifecycle";

/** One Agent that took part in the Session — the main agent or a Subagent —
 *  with the parent it was delegated from when it is not the root. */
export interface TrajectoryAgent {
  id: string;
  label: string;
  parentId?: string;
  parentRunId?: string;
  /** Token usage a sub-agent reported, when its record carries it. */
  usage?: TrajectoryUsage;
}

/** Token usage a model request reported; a field is absent when it was not. */
export interface TrajectoryUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** One node on the trajectory. `timestamp` is null for a record whose time was
 *  never captured; the viewer lists those separately rather than placing them
 *  on the axis at a made-up moment. */
export interface TrajectoryEntry {
  id: string;
  agentId: string;
  kind: TrajectoryKind;
  label: string;
  timestamp: string | null;
  endTime?: string;
  contextId?: string;
  runId?: string;
  turn?: number;
  sequence?: number;
  streamId?: string;
  requestExecutionId?: string;
  eventType?: string;
  status?: string;
  /** First line of the record's content, at most 300 characters. */
  preview?: string;
  /** Tool events: the id the call and its result share, so the two can be one row. */
  callId?: string;
  /** Tool completions and recorded call results: the output text, at most 300 characters. */
  resultPreview?: string;
  usage?: TrajectoryUsage;
}

/** The readable trajectory: the Agents, every timed node, and the records that
 *  carry no time, plus the recording-integrity notices to show as-is.
 *  `historicalEntries` is the compatibility alias the API still returns. */
export interface TrajectoryIndex {
  schemaVersion: 1;
  sessionId: string;
  capturedAt: string;
  agents: TrajectoryAgent[];
  entries: TrajectoryEntry[];
  warnings: string[];
  historicalEntries?: TrajectoryEntry[];
  untimedEntries?: TrajectoryEntry[];
}

/** One node with the evidence behind it. `value` is whatever that kind records
 *  (a message, a tool result, ...), and `context` holds the request's captured
 *  input and assembly when the node names one. */
export interface TrajectoryDetail {
  entry: TrajectoryEntry;
  value: unknown;
  context?: { input: unknown; blocks: unknown[]; assembly: unknown; state: unknown };
}

/** One row of what a request added over the previous request: a `user`
 *  message, injected `context` with its source, or a `compacted`/`trimmed`
 *  marker standing in for history that was dropped. The server aligns the two
 *  snapshots, so these rows can be shown without the client reading either. */
export interface TrajectoryInputRow {
  kind: "user" | "context" | "compacted" | "trimmed";
  text?: string;
  source?: string;
  position?: number;
  messages?: number;
  pruned?: number;
}

/** One request in the batch, with its new rows. `missing` means the recorded
 *  id no longer resolves, `retry` that the same turn was assembled again,
 *  `first` that there was no earlier request to compare against, and
 *  `truncated` that the initial content hit the preview cap. */
export interface TrajectoryInputRequest {
  id: string;
  agentId?: string;
  turn?: number;
  missing?: true;
  first?: true;
  /** A recorded predecessor exists, but its input could not be read; the card was not compared. */
  unknownPrevious?: true;
  retry?: true;
  systemPrompt?: string;
  /** Provider/model and sampling configuration recorded for this call. */
  requestConfig?: unknown;
  /** Entry that opens this request's full recorded input. */
  entryId?: string;
  /** The previous request's entry, for a prompt/tool diff. */
  previousEntryId?: string;
  toolCount?: number;
  messageCount?: number;
  systemChanged?: boolean;
  toolsChanged?: boolean;
  rows?: TrajectoryInputRow[];
  total?: number;
  truncated?: boolean;
}

export interface TrajectoryInputRows {
  schemaVersion: 1;
  sessionId: string;
  requests: TrajectoryInputRequest[];
}

/**
 * The Session's trajectory index: everything the viewer draws its axis from.
 *
 * The API lists the Agents and every timed node, and keeps the untimed records
 * apart instead of inventing a time for them. This is a read: viewing a
 * trajectory never executes or recovers anything.
 */
export function fetchTrajectoryIndex(
  client: ApiClient,
  sessionId: string,
  signal?: AbortSignal,
): Promise<TrajectoryIndex> {
  return client.request<TrajectoryIndex>(`/api/sessions/${encodeURIComponent(sessionId)}/trajectory`, { signal });
}

/** One node's recorded content and context. Read on demand, because a single
 *  model output or tool result is what makes the index large in the first
 *  place. */
export function fetchTrajectoryDetail(
  client: ApiClient,
  sessionId: string,
  id: string,
  signal?: AbortSignal,
): Promise<TrajectoryDetail> {
  return client.request<TrajectoryDetail>(
    `/api/sessions/${encodeURIComponent(sessionId)}/trajectory/detail?id=${encodeURIComponent(id)}`,
    { signal },
  );
}

/**
 * What the named requests added over the previous request of their Agent.
 *
 * The server does the comparing, so the client asks only for the requests it
 * is showing. An empty list is answered here with an empty batch: the route
 * rejects a request without ids, and a page with nothing to show should not
 * reach the network at all.
 */
export function fetchTrajectoryInputRows(
  client: ApiClient,
  sessionId: string,
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<TrajectoryInputRows> {
  if (ids.length === 0) return Promise.resolve({ schemaVersion: 1, sessionId, requests: [] });
  return client.request<TrajectoryInputRows>(
    `/api/sessions/${encodeURIComponent(sessionId)}/trajectory/input-rows?ids=${ids.map(encodeURIComponent).join(",")}`,
    { signal },
  );
}

/**
 * Open the Session's trajectory export as a live response.
 *
 * The API owns the content — a `trajectory` line, one `entry` per recorded
 * event, a `complete` line — and streams it, so the caller must consume the
 * body rather than expecting JSON. Reading it is authorized exactly like the
 * rest of `/api/*`: the client adds the bearer token.
 */
export function openTrajectoryExport(client: ApiClient, sessionId: string, signal?: AbortSignal): Promise<Response> {
  return client.fetchStream(`/api/sessions/${encodeURIComponent(sessionId)}/trajectory/export`, { signal });
}