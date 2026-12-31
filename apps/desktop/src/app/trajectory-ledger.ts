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

/**
 * Fold a trajectory index and the batch of new input rows into the ledger the
 * view draws. This module is deliberately pure: the client never compares
 * snapshots, and every row here is either a recorded index entry or a row the
 * server aligned for one request.
 */

export interface LedgerAgent {
  id: string;
  label: string;
  parentId?: string;
  /** The parent Run a sub-agent was delegated from. */
  parentRunId?: string;
  usage?: LedgerUsage;
}

/** Token usage a model request reported; a field is absent when it was not. */
export interface LedgerUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface LedgerEntry {
  id: string;
  agentId: string;
  kind: string;
  label: string;
  timestamp: string | null;
  endTime?: string;
  contextId?: string;
  runId?: string;
  /** The Session run the event belongs to; this is the id a sub-agent records as parentRunId. */
  requestExecutionId?: string;
  turn?: number;
  eventType?: string;
  status?: string;
  preview?: string;
  /** Tool events: the id the call and its result share. */
  callId?: string;
  /** Tool completions and recorded call results: the output text. */
  resultPreview?: string;
  usage?: LedgerUsage;
}

export interface LedgerIndex {
  agents: readonly LedgerAgent[];
  entries: readonly LedgerEntry[];
  untimedEntries?: readonly LedgerEntry[];
  historicalEntries?: readonly LedgerEntry[];
  warnings?: readonly string[];
}

/** Where a user row came from when the application sent it rather than a
 *  person: the evolve automatic continuations. The server derives it from the
 *  Run's own record, never from the row text. */
export type LedgerClientOrigin = "auto_continue" | "auto_resume";

export interface LedgerInputRow {
  kind: "user" | "context" | "compacted" | "trimmed";
  /** User rows: the application sent this turn itself, so the view must not
   *  label it with the reader's own role. */
  clientOrigin?: LedgerClientOrigin;
  text?: string;
  source?: string;
  position?: number;
  messages?: number;
  pruned?: number;
}

export interface LedgerInputRequest {
  id: string;
  turn?: number;
  missing?: true;
  first?: true;
  /** A recorded predecessor exists but its input could not be read. */
  unknownPrevious?: true;
  retry?: true;
  systemChanged?: boolean;
  toolsChanged?: boolean;
  systemPrompt?: string;
  requestConfig?: unknown;
  entryId?: string;
  previousEntryId?: string;
  toolCount?: number;
  messageCount?: number;
  rows?: readonly LedgerInputRow[];
}

export interface LedgerInputs {
  requests: readonly LedgerInputRequest[];
}

export type LedgerRowKind =
  | "system"
  | "context"
  | "user"
  | "assistant"
  | "tool"
  | "tool-result"
  | "mcp"
  | "request"
  | "compacted"
  | "trimmed"
  | "uncompared"
  | "missing"
  | "update"
  | "subagent-group";

export interface LedgerRow {
  key: string;
  kind: LedgerRowKind;
  /** User rows: the application sent the turn, not the reader. */
  clientOrigin?: LedgerClientOrigin;
  /** Source text: a message preview, a tool name or a marker. The view adds labels. */
  text: string;
  /** Context rows: stable source key from the server (`durable:…`, `attachment:…`). */
  source?: string;
  /** Index entry this row opens, when it has one. */
  entryId?: string;
  /** Update rows: the previous request's entry, for the prompt/tool diff. */
  previousEntryId?: string;
  requestId?: string;
  /** Request/update rows: the provider/model configuration recorded for the call. */
  requestConfig?: unknown;
  /** The request's 1-based number in this Agent's ledger. */
  requestNumber?: number;
  /** Tool rows: the per-Agent run id the event carries. */
  runId?: string;
  /** Tool rows: the Session run id from the event's evidence. */
  requestExecutionId?: string;
  /** Delegation rows: the sub-agent and its recorded size. */
  subagentId?: string;
  subagentLabel?: string;
  subagentCount?: number;
  /** Delegation rows: the token usage the sub-agent reported. */
  subagentUsage?: LedgerUsage;
  /** Delegation rows: the task result entry that carries the sub-agent summary. */
  taskResultEntryId?: string;
  turn: number | null;
  time: string | null;
  endTime?: string;
  status?: string;
  /** Input rows: position inside the recorded snapshot. */
  position?: number;
  messages?: number;
  pruned?: number;
  messageCount?: number;
  toolCount?: number;
  /** First line of the record's content, when it has one. */
  preview?: string;
  /** Tool rows: the completion's output, when one was recorded. */
  resultPreview?: string;
  /** Tool rows: the result entry, for the inspector's result tab. */
  resultEntryId?: string;
  /** The first row of a request carries its boundary dot. */
  requestStart?: boolean;
  /** Update rows: which part changed. */
  systemChanged?: boolean;
  toolsChanged?: boolean;
  /** Token usage the model request reported. */
  usage?: LedgerUsage;
  /** Request rows: user and context rows this request added. */
  inputRows?: number;
  /** Request rows: tool/MCP calls this request made. */
  toolCalls?: number;
  retry?: boolean;
  first?: boolean;
}

export interface LedgerTurn {
  turn: number | null;
  rows: LedgerRow[];
  start: string | null;
  end: string | null;
}

/** One sub-agent of the Agent this ledger was built for. */
export interface LedgerSubagent {
  id: string;
  label: string;
  /** The Agent that delegated this sub-agent, from the index roster. */
  parentId?: string;
  parentRunId?: string;
  /** Ledger rows recorded for the sub-agent. */
  count: number;
  /** A delegation row in this ledger owns it. */
  matched: boolean;
  /** Token usage the sub-agent reported, when its record carries it. */
  usage?: LedgerUsage;
}

export interface Ledger {
  headerRows: LedgerRow[];
  turns: LedgerTurn[];
  /** Every request the index knows, whether or not its rows are loaded. */
  requestIds: string[];
  /** Every loaded request's own metadata, for the boundary dot's inspector. */
  requests: LedgerRow[];
  /** Visible index entries, for the summary line. */
  entryCount: number;
  agentCount: number;
  /** Some visible records have no reliable time. */
  untimed: boolean;
  warnings: string[];
  /** Sub-agents delegated by this ledger's Agent. */
  subagents: LedgerSubagent[];
}

const REQUEST_ID_PREFIX = "context:";

/** Entries that belong in the ledger: one row per assistant reply, tool call,
 *  tool result and MCP invocation. Stream deltas and internal state stay out. */
export function isLedgerEntry(entry: LedgerEntry): boolean {
  if (entry.id.startsWith("before:") || entry.kind === "state" || entry.kind === "lifecycle" || entry.kind === "thinking") return false;
  if (entry.kind === "input") return false;
  // Output chunks are part of the result, not a row of their own.
  if (entry.eventType === "tool.output") return false;
  if (entry.kind === "output") return entry.eventType === "model.completed";
  return entry.kind === "tool" || entry.kind === "mcp";
}

function mainAgentId(index: LedgerIndex): string | undefined {
  return (index.agents.find((agent) => agent.parentId === undefined) ?? index.agents[0])?.id;
}

function timestampNumber(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function firstLine(text: string, max = 120): string {
  const line = text.split(/\r?\n/u).find((candidate) => candidate.trim().length > 0)?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function entryRowKind(entry: LedgerEntry): LedgerRowKind | undefined {
  if (entry.kind === "output") return "assistant";
  if (entry.kind === "mcp") return "mcp";
  if (entry.kind !== "tool") return undefined;
  const type = entry.eventType ?? "";
  if (type === "tool.started" || type === "tool_execution_start") return "tool";
  if (type === "tool.completed" || type === "tool_execution_end") return "tool-result";
  return "tool";
}

function markerRow(requestId: string, turn: number | null, time: string | null, row: LedgerInputRow, index: number): LedgerRow {
  return {
    key: `${requestId}:${row.kind}:${index}`,
    kind: row.kind,
    text: row.text ?? "",
    requestId, turn, time,
    ...(row.messages === undefined ? {} : { messages: row.messages }),
    ...(row.pruned === undefined ? {} : { pruned: row.pruned }),
  };
}

/**
 * Build the main Agent's ledger from the index and the loaded input rows.
 *
 * Only requests whose rows are loaded are drawn; their index entries come with
 * them. Sub-agent entries stay out of the main ledger, and entries for earlier
 * requests wait until that page is loaded. When the batch is empty (not yet
 * fetched or failed), the entry rows still render so the view can explain
 * itself instead of going blank.
 */
export function buildLedger(
  index: LedgerIndex,
  inputs: LedgerInputs | undefined,
  options: { agentId?: string; includeHeader?: boolean; headerRequest?: LedgerInputRequest } = {},
): Ledger {
  const mainId = options.agentId ?? mainAgentId(index);
  const allEntries = [...index.entries, ...(index.untimedEntries ?? index.historicalEntries ?? [])];
  const visible = allEntries.filter((entry) => entry.agentId === mainId && isLedgerEntry(entry));
  const requestIds: string[] = [];
  const requestNumber = new Map<string, number>();
  const requestTime = new Map<string, string | null>();
  const requestTurn = new Map<string, number | undefined>();
  const entryRepresentative = new Map<string, string>();
  for (const entry of allEntries) {
    if (entry.agentId !== mainId || entry.contextId === undefined) continue;
    const id = entry.contextId;
    if (!requestNumber.has(id)) {
      requestIds.push(id);
      requestNumber.set(id, requestIds.length);
      requestTime.set(id, entry.timestamp ?? null);
    } else if (requestTime.get(id) === null && entry.timestamp !== null) {
      requestTime.set(id, entry.timestamp);
    }
    if (!entryRepresentative.has(id)) entryRepresentative.set(id, entry.id);
    if (requestTurn.get(id) === undefined && entry.turn !== undefined) requestTurn.set(id, entry.turn);
  }
  // A request row the index cannot see still gets its place from the batch.
  for (const request of inputs?.requests ?? []) {
    if (!requestNumber.has(request.id)) {
      requestIds.push(request.id);
      requestNumber.set(request.id, requestIds.length);
      requestTime.set(request.id, null);
    }
    if (request.turn !== undefined && requestTurn.get(request.id) === undefined) requestTurn.set(request.id, request.turn);
  }

  const loaded = new Map<string, LedgerInputRequest>();
  for (const request of inputs?.requests ?? []) {
    if (request.missing !== true && request.rows !== undefined) loaded.set(request.id, request);
  }

  // Turn buckets. A turn exists when a loaded request or a visible entry names it.
  const turns = new Map<number | null, { requests: LedgerInputRequest[]; entries: LedgerEntry[]; orphans: LedgerEntry[] }>();
  const bucket = (turn: number | null) => {
    let value = turns.get(turn);
    if (value === undefined) { value = { requests: [], entries: [], orphans: [] }; turns.set(turn, value); }
    return value;
  };
  for (const request of loaded.values()) {
    bucket(request.turn ?? requestTurn.get(request.id) ?? null).requests.push(request);
  }
  // A missing snapshot is a resolved request of its own: it still gets its
  // place in the ledger, and its notice must keep loading earlier pages moving.
  for (const request of inputs?.requests ?? []) {
    if (request.missing === true) {
      bucket(request.turn ?? requestTurn.get(request.id) ?? null).requests.push(request);
    }
  }
  const loadedTurn = (entry: LedgerEntry): number | null =>
    entry.turn ?? (entry.contextId === undefined ? null : requestTurn.get(entry.contextId) ?? null);
  // An entry belongs to its request, so an entry whose request is outside the
  // loaded window waits with that request. Entries without a request attach to
  // their turn; before the batch arrives, every entry is drawn by its turn so
  // the view can show something while the rows load.
  if ((inputs?.requests.length ?? 0) === 0) {
    for (const entry of visible) bucket(entry.turn ?? null).orphans.push(entry);
  } else {
    for (const entry of visible) {
      if (entry.contextId !== undefined) {
        if (!loaded.has(entry.contextId)) continue;
        bucket(loadedTurn(entry)).entries.push(entry);
      } else if (turns.has(entry.turn ?? null)) {
        bucket(entry.turn ?? null).orphans.push(entry);
      }
    }
  }
  for (const value of turns.values()) {
    value.requests.sort((left, right) => (requestNumber.get(left.id) ?? 0) - (requestNumber.get(right.id) ?? 0));
  }

  const entryRow = (entry: LedgerEntry, turnOfEntry: number | null, requestId?: string): LedgerRow => ({
    key: `entry:${entry.id}`,
    kind: entryRowKind(entry) ?? "tool",
    text: entry.label,
    ...(entry.preview === undefined ? {} : { preview: entry.preview }),
    ...(entry.resultPreview === undefined ? {} : { resultPreview: entry.resultPreview }),
    ...(entry.usage === undefined ? {} : { usage: entry.usage }),
    entryId: entry.id,
    ...(requestId === undefined ? {} : { requestId }),
    ...(entry.runId === undefined ? {} : { runId: entry.runId }),
    ...(entry.requestExecutionId === undefined ? {} : { requestExecutionId: entry.requestExecutionId }),
    turn: entry.turn ?? turnOfEntry,
    time: entry.timestamp,
    ...(entry.endTime === undefined ? {} : { endTime: entry.endTime }),
    ...(entry.status === undefined ? {} : { status: entry.status }),
  });

  /**
   * Draw one row per tool call, with its completion folded into it. The call
   * and the result share a `callId`; a result with no call stays one row.
   */
  const pushEntries = (entries: readonly LedgerEntry[], target: LedgerRow[], turnOfEntry: number | null, requestId?: string): void => {
    const callRows = new Map<string, LedgerRow>();
    for (const entry of entries) {
      const kind = entryRowKind(entry);
      if (kind === undefined) continue;
      if (kind === "tool-result") {
        const call = entry.callId === undefined ? undefined : callRows.get(entry.callId);
        if (call !== undefined) {
          call.resultPreview = entry.resultPreview ?? entry.preview;
          call.resultEntryId = entry.id;
          call.endTime = entry.endTime ?? entry.timestamp ?? call.endTime;
          continue;
        }
        const resultRow = entryRow(entry, turnOfEntry, requestId);
        resultRow.kind = "tool";
        // The completion's own preview is its output; without a call row to
        // carry the name, the second half would repeat the first.
        resultRow.preview = entry.label;
        resultRow.resultPreview = entry.resultPreview ?? entry.preview;
        resultRow.resultEntryId = entry.id;
        target.push(resultRow);
        continue;
      }
      const row = entryRow(entry, turnOfEntry, requestId);
      if (kind === "tool" && entry.callId !== undefined) callRows.set(entry.callId, row);
      target.push(row);
    }
  };

  const requestsOut: LedgerRow[] = [];
  const turnsOut: LedgerTurn[] = [];
  for (const [turn, value] of [...turns.entries()].sort((left, right) => {
    if (left[0] === null) return 1;
    if (right[0] === null) return -1;
    return left[0] - right[0];
  })) {
    const rows: LedgerRow[] = [];
    for (const request of value.requests) {
      const time = requestTime.get(request.id) ?? null;
      const turnOfRequest = request.turn ?? requestTurn.get(request.id) ?? null;
      const reply = value.entries.find((entry) => entry.contextId === request.id
        && entry.kind === "output" && entry.eventType === "model.completed");
      // The boundary is a dot on the request's first row, not a row of its own;
      // the request itself stays selectable through that dot and its inspector.
      const numberOfRequest = requestNumber.get(request.id);
      const requestMeta: LedgerRow = {
        key: `request:${request.id}`,
        kind: "request",
        text: "",
        requestId: request.id,
        ...(numberOfRequest === undefined ? {} : { requestNumber: numberOfRequest }),
        ...(request.missing === true || entryRepresentative.get(request.id) === undefined ? {} : { entryId: entryRepresentative.get(request.id) }),
        ...(request.requestConfig === undefined ? {} : { requestConfig: request.requestConfig }),
        turn: turnOfRequest,
        time,
        ...(reply === undefined ? {} : { usage: reply.usage }),
        ...(reply?.timestamp === null || reply?.timestamp === undefined ? {} : { endTime: reply.timestamp }),
        ...(request.messageCount === undefined ? {} : { messageCount: request.messageCount }),
        ...(request.toolCount === undefined ? {} : { toolCount: request.toolCount }),
        ...(request.rows === undefined ? {} : {
          inputRows: request.rows.filter((row) => row.kind === "user" || row.kind === "context").length,
        }),
        ...(request.retry === true ? { retry: true } : {}),
        ...(request.first === true ? { first: true } : {}),
      };
      requestsOut.push(requestMeta);
      const start = rows.length;
      if (request.missing === true) {
        // The index still knows this request, but its input snapshot could not
        // be read. Name it on the board instead of silently dropping it.
        rows.push({
          key: `missing:${request.id}`,
          kind: "missing",
          text: "",
          requestId: request.id,
          ...(numberOfRequest === undefined ? {} : { requestNumber: numberOfRequest }),
          turn: turnOfRequest,
          time,
        });
      } else {
        for (const [index, row] of (request.rows ?? []).entries()) {
          if (row.kind === "compacted" || row.kind === "trimmed") rows.push(markerRow(request.id, turnOfRequest, time, row, index));
        }
        if (request.systemChanged === true || request.toolsChanged === true) {
          rows.push({
            key: `update:${request.id}`,
            kind: "update",
            text: "",
            requestId: request.id,
            ...(entryRepresentative.get(request.id) === undefined ? {} : { entryId: entryRepresentative.get(request.id) }),
            ...(request.previousEntryId === undefined ? {} : { previousEntryId: request.previousEntryId }),
            ...(request.requestConfig === undefined ? {} : { requestConfig: request.requestConfig }),
            turn: turnOfRequest,
            time,
            ...(request.systemChanged === true ? { systemChanged: true } : {}),
            ...(request.toolsChanged === true ? { toolsChanged: true } : {}),
          });
        }
        if (request.unknownPrevious === true) {
          rows.push({
            key: `uncompared:${request.id}`,
            kind: "uncompared",
            text: "",
            requestId: request.id,
            turn: turnOfRequest,
            time,
          });
        }
        if (request.retry !== true) {
          for (const [position, row] of (request.rows ?? []).entries()) {
            if (row.kind !== "user" && row.kind !== "context") continue;
            rows.push({
              key: `input:${request.id}:${position}`,
              kind: row.kind,
              text: row.text ?? "",
              ...(row.clientOrigin === undefined ? {} : { clientOrigin: row.clientOrigin }),
              ...(row.source === undefined ? {} : { source: row.source }),
              requestId: request.id,
              ...(entryRepresentative.get(request.id) === undefined ? {} : { entryId: entryRepresentative.get(request.id) }),
              turn: turnOfRequest,
              time,
              ...(row.position === undefined ? {} : { position: row.position }),
            });
          }
          pushEntries(value.entries.filter((entry) => entry.contextId === request.id), rows, turnOfRequest, request.id);
        }
        if (numberOfRequest !== undefined) {
          for (let index = start; index < rows.length; index += 1) {
            rows[index] = { ...rows[index]!, requestNumber: numberOfRequest };
          }
        }
        // A retried request's superseded rows stay hidden, but the request still
        // needs a boundary: the dot and its snapshot must remain reachable, and
        // the retry must not disappear from the numbering.
        if (rows.length === start && request.retry === true) {
          rows.push({
            key: `boundary:${request.id}`,
            kind: "request",
            text: "",
            requestId: request.id,
            ...(numberOfRequest === undefined ? {} : { requestNumber: numberOfRequest }),
            turn: turnOfRequest,
            time,
            ...(request.messageCount === undefined ? {} : { messageCount: request.messageCount }),
            ...(request.toolCount === undefined ? {} : { toolCount: request.toolCount }),
            retry: true,
            ...(request.first === true ? { first: true } : {}),
          });
        }
      }
      requestMeta.toolCalls = rows.slice(start)
        .filter((row) => row.kind === "tool" || row.kind === "mcp").length;
      if (rows.length > start) rows[start] = { ...rows[start]!, requestStart: true };
    }
    pushEntries(value.orphans, rows, turn);
    if (rows.length === 0) continue;
    const times = rows.flatMap((row) => [timestampNumber(row.time), timestampNumber(row.endTime) ?? timestampNumber(row.time)])
      .filter((value): value is number => value !== null);
    turnsOut.push({
      turn,
      rows,
      start: times.length === 0 ? null : new Date(Math.min(...times)).toISOString(),
      end: times.length === 0 ? null : new Date(Math.max(...times)).toISOString(),
    });
  }

  // Sub-agents delegated by this Agent, including every deeper descendant so
  // nested levels stay visible and searchable from any ledger. A delegation
  // row is the `task` call owned by this ledger's own Agent; only its direct
  // children can match those rows, while deeper descendants stay attributed to
  // their own parent's ledger (and are listed here with their parent link).
  // The child's parentRunId is the Session run that created it, and the call
  // event records that id as requestExecutionId; the event's runId is a
  // per-Agent id space and is only a fallback for records with no evidence.
  const subagents: LedgerSubagent[] = [];
  const ledgerId = options.agentId ?? mainAgentId(index);
  const descendants: { agent: LedgerAgent; depth: number }[] = [];
  if (ledgerId !== undefined) {
    const seen = new Set<string>([ledgerId]);
    const collect = (parentId: string, depth: number): void => {
      for (const agent of index.agents) {
        if (agent.parentId !== parentId || seen.has(agent.id)) continue;
        seen.add(agent.id);
        descendants.push({ agent, depth });
        collect(agent.id, depth + 1);
      }
    };
    collect(ledgerId, 1);
  }
  const subagentById = new Map<string, LedgerSubagent>();
  for (const { agent: child } of descendants) {
    const count = allEntries.filter((entry) => entry.agentId === child.id && isLedgerEntry(entry)).length;
    const subagent: LedgerSubagent = {
      id: child.id, label: child.label, count, matched: false,
      ...(child.parentId === undefined ? {} : { parentId: child.parentId }),
      ...(child.usage === undefined ? {} : { usage: child.usage }),
      ...(child.parentRunId === undefined ? {} : { parentRunId: child.parentRunId }),
    };
    subagents.push(subagent);
    subagentById.set(child.id, subagent);
  }
  const directChildren = descendants
    .filter(({ depth }) => depth === 1)
    .map(({ agent }) => subagentById.get(agent.id))
    .filter((subagent): subagent is LedgerSubagent => subagent !== undefined);
  const taskName = (label: string): boolean => label === "task" || label.startsWith("task · ");
  const taskRows: { row: LedgerRow; requestExecutionId?: string; runId?: string }[] = [];
  for (const turn of turnsOut) {
    for (const row of turn.rows) {
      if (row.kind === "tool" && taskName(row.text)) {
        taskRows.push({
          row,
          ...(row.requestExecutionId === undefined ? {} : { requestExecutionId: row.requestExecutionId }),
          ...(row.runId === undefined ? {} : { runId: row.runId }),
        });
      }
    }
  }
  // Legacy records may not carry the Session run id at all; only then does
  // the per-Agent run id become the pairing key.
  const usesSessionRun = taskRows.some((call) => call.requestExecutionId !== undefined);
  const callMatches = (call: { requestExecutionId?: string; runId?: string }, parentRunId: string): boolean =>
    usesSessionRun ? call.requestExecutionId === parentRunId : call.runId === parentRunId;
  const byRun = new Map<string, LedgerSubagent[]>();
  const unmatched: LedgerSubagent[] = [];
  for (const subagent of directChildren) {
    if (subagent.parentRunId === undefined) { unmatched.push(subagent); continue; }
    const group = byRun.get(subagent.parentRunId) ?? [];
    group.push(subagent);
    byRun.set(subagent.parentRunId, group);
  }
  for (const [parentRunId, group] of byRun) {
    const calls = taskRows.filter((call) => callMatches(call, parentRunId))
      .sort((left, right) => (timestampNumber(left.row.time) ?? 0) - (timestampNumber(right.row.time) ?? 0));
    group.forEach((subagent, position) => {
      const call = calls[position];
      if (call === undefined) { unmatched.push(subagent); return; }
      subagent.matched = true;
      call.row.subagentId = subagent.id;
      call.row.subagentLabel = subagent.label;
      call.row.subagentCount = subagent.count;
      if (subagent.usage !== undefined) call.row.subagentUsage = subagent.usage;
      // The result event that follows the call carries the sub-agent summary.
      const result = allEntries
        .filter((entry) => entry.agentId === ledgerId && entry.kind === "tool" && taskName(entry.label)
          && (entry.eventType === "tool.completed" || entry.eventType === "tool_execution_end")
          && (usesSessionRun ? entry.requestExecutionId === parentRunId : entry.runId === parentRunId)
          && entry.id !== call.row.entryId)
        .sort((left, right) => (timestampNumber(left.timestamp) ?? 0) - (timestampNumber(right.timestamp) ?? 0))
        .find((entry) => (timestampNumber(entry.timestamp) ?? 0) >= (timestampNumber(call.row.time) ?? 0));
      if (result !== undefined) call.row.taskResultEntryId = result.id;
    });
  }
  for (const subagent of unmatched) {
    const childEntries = allEntries.filter((entry) => entry.agentId === subagent.id && isLedgerEntry(entry));
    const firstTime = timestampNumber(childEntries[0]?.timestamp ?? null);
    // The child numbers its own turns inside its run; place the group by the
    // parent's recorded time range, never by the child's turn number.
    const target = turnsOut.find((candidate) => {
      const start = timestampNumber(candidate.start), end = timestampNumber(candidate.end);
      return firstTime !== null && start !== null && end !== null && firstTime >= start && firstTime <= end;
    }) ?? (firstTime === null ? undefined : turnsOut.find((candidate) => {
      const start = timestampNumber(candidate.start);
      return start !== null && start >= firstTime;
    })) ?? turnsOut.at(-1);
    const bucket = target ?? { turn: null, rows: [], start: null, end: null };
    if (target === undefined) turnsOut.push(bucket);
    bucket.rows.push({
      key: `subagent-group:${subagent.id}`,
      kind: "subagent-group",
      text: subagent.label,
      subagentId: subagent.id,
      subagentLabel: subagent.label,
      subagentCount: subagent.count,
      turn: bucket.turn,
      time: childEntries[0]?.timestamp ?? null,
    });
  }

  // The header shows the first request once, with the prompt and tool catalog
  // it was sent. It is loaded separately from the tail window.
  const first = options.headerRequest
    ?? [...loaded.values()].find((request) => request.first === true)
    ?? (inputs?.requests ?? []).find((request) => request.first === true);
  const headerRows: LedgerRow[] = [];
  if (options.includeHeader !== false && first !== undefined && first.missing !== true) {
    const time = requestTime.get(first.id) ?? null;
    headerRows.push({
      key: `system:${first.id}`,
      kind: "system",
      text: firstLine(first.systemPrompt ?? ""),
      requestId: first.id,
      entryId: entryRepresentative.get(first.id),
      turn: first.turn ?? requestTurn.get(first.id) ?? null,
      time,
    });
  }

  return {
    headerRows,
    turns: turnsOut,
    requests: requestsOut,
    requestIds,
    entryCount: visible.length,
    agentCount: index.agents.length,
    untimed: visible.some((entry) => entry.timestamp === null),
    warnings: [...(index.warnings ?? [])],
    subagents,
  };
}

/** The newest page of requests; the header request is fetched separately. */
export function latestRequestWindow(requestIds: readonly string[], size = 20): string[] {
  return requestIds.slice(Math.max(0, requestIds.length - size));
}

/**
 * The requests to load first: the newest page, plus the session's first
 * request so the ledger can show the system prompt.
 */
export function initialRequestWindow(requestIds: readonly string[], size = 20): string[] {
  if (requestIds.length === 0) return [];
  const page = requestIds.slice(Math.max(0, requestIds.length - size));
  return page.includes(requestIds[0]!) ? page : [requestIds[0]!, ...page];
}

/**
 * The page before the loaded tail, or undefined when the start is reached.
 *
 * The first request is pinned into the initial batch, so its presence must not
 * end paging: only a contiguous run reaching back to id 0 means every request
 * is loaded. The run is measured from the newest id; the pinned first request
 * joins it once the gap before it has been filled.
 */
export function earlierRequestWindow(requestIds: readonly string[], resolved: ReadonlySet<string>, size = 20): string[] | undefined {
  if (requestIds.length === 0 || !resolved.has(requestIds[requestIds.length - 1]!)) return undefined;
  let start = requestIds.length;
  while (start > 0 && resolved.has(requestIds[start - 1]!)) start -= 1;
  if (start === 0) return undefined;
  const page = requestIds.slice(Math.max(0, start - size), start).filter((id) => !resolved.has(id));
  return page.length === 0 ? undefined : page;
}