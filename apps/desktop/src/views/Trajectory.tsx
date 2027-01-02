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

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { ApiClient } from "../api/client.js";
import {
  fetchTrajectoryDetail,
  fetchTrajectoryIndex,
  fetchTrajectoryInputRows,
  type TrajectoryDetail,
  type TrajectoryEntry,
  type TrajectoryIndex,
  type TrajectoryInputRows,
} from "../api/trajectory.js";
import {
  buildLedger,
  earlierRequestWindow,
  initialRequestWindow,
  latestRequestWindow,
  type Ledger,
  type LedgerEntry,
  type LedgerInputRequest,
  type LedgerRow,
  type LedgerTurn,
} from "../app/trajectory-ledger.js";
import { entriesMatch, foldsWithCall, matchesQuery, searchableText } from "../app/trajectory-search.js";
import type { TimeBlock, TimeDomain } from "../app/trajectory-time-scale.js";
import { TEXT } from "../text.js";
import { TrajectoryTimeline } from "./TrajectoryTimeline.js";

interface Props {
  client: ApiClient;
  sessionId: string;
  onClose: () => void;
  /** The Session's model, when the board can name it. */
  model?: string;
  /** The Session is running; the board refreshes itself while it is. */
  running?: boolean;
  /** How often a running Session is re-read. Tests pass a shorter one. */
  pollMs?: number;
}

type DetailTab = "overview" | "raw" | "update" | "system" | "tools" | "content" | "preview"
  | "args" | "result" | "schema" | "timing" | "options" | "usage";

interface FlatItem {
  key: string;
  type: "header" | "turn" | "row" | "gap" | "subagent-title" | "sub-row" | "sub-state" | "sub-earlier";
  row?: LedgerRow;
  turn?: LedgerTurn;
  subagentId?: string;
  requestNumber?: number;
  loading?: boolean;
  error?: string;
  /** The earlier-page row says why it is offered while a query is active. */
  reason?: "search";
  /** The gap row's count of requests that are not loaded. */
  count?: number;
  /** How many sub-agent levels deep this row sits (1 for a direct child). */
  depth?: number;
}

const ROW_HEIGHT = 30;
const OVERSCAN = 10;
const RAW_PREVIEW_CHARACTERS = 20_000;
/** How many matched sub-agents a query opens at once; the rest wait for a click. */
const AUTO_OPEN_SUBAGENTS = 8;
/** Where a reader still counts as at the bottom of the ledger. */
const FOLLOW_BOTTOM_PX = 24;
/** How often a running Session's trajectory is re-read. */
const LIVE_POLL_MS = 4000;
/** Requests a live read asks for: the newest page plus the session's first. */
const LIVE_REQUEST_PAGE = 20;

function atBottom(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight <= FOLLOW_BOTTOM_PX;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function kindLabel(row: LedgerRow, requestNumber: number | undefined): string {
  const labels = TEXT.trajectoryView.kind;
  if (row.kind === "request") return labels.request(requestNumber ?? 0);
  switch (row.kind) {
    case "system": return labels.system;
    case "context": return labels.context;
    // The model input keeps a client continuation's text unchanged, so this
    // row's own origin is the only thing that stops it reading as the reader's.
    case "user": return row.clientOrigin === undefined ? labels.user : labels.clientContinuation;
    case "assistant": return labels.assistant;
    case "tool": return labels.tool;
    case "tool-result": return labels.toolResult;
    case "mcp": return labels.mcp;
    case "compacted": return labels.compacted;
    case "trimmed": return labels.trimmed;
    case "uncompared": return labels.uncompared;
    case "missing": return labels.missing;
    case "update": return labels.update;
    case "subagent-group": return TEXT.trajectoryView.inspector.subagent;
    default: return row.kind;
  }
}

function rowText(row: LedgerRow): string {
  if (row.kind === "compacted") {
    const counts = TEXT.trajectoryView.compactedRow(row.messages, row.pruned);
    return row.text === "" ? counts : `${counts} — ${summaryPreview(row.text)}`;
  }
  if (row.kind === "trimmed") return TEXT.trajectoryView.trimmedRow(row.messages, row.pruned);
  if (row.kind === "uncompared") return TEXT.trajectoryView.uncomparedRow;
  if (row.kind === "missing") return TEXT.trajectoryView.missingRow(row.requestNumber ?? 0);
  if (row.kind === "update") return TEXT.trajectoryView.updateRow(row.systemChanged === true, row.toolsChanged === true);
  if (row.kind === "subagent-group") return TEXT.trajectoryView.subagentTitle(row.text);
  if (row.kind === "context" && row.source === undefined && row.toolCount !== undefined) return TEXT.trajectoryView.toolsRow(row.toolCount);
  if (row.kind === "context" && row.source !== undefined) return sourceLabel(row.source);
  // A tool call and its result share one row: name and arguments, then the output.
  if ((row.kind === "tool" || row.kind === "mcp") && row.resultPreview !== undefined) {
    const call = row.preview ?? row.text;
    const result = clipLine(row.resultPreview);
    return result === "" ? clipLine(call) : `${clipLine(call)} → ${result}`;
  }
  // A reply's preview is what the model wrote; a tool row's is its name and arguments.
  if (row.preview !== undefined && row.preview !== "") return row.preview;
  if (row.kind === "assistant" && (row.text === "model.completed" || row.text === "Model result")) return "";
  return row.text;
}

/** A compacted row's first meaningful line, skipping Markdown headings. */
function summaryPreview(text: string): string {
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  return clipLine(lines.find((line) => !/^#{1,6}\s/u.test(line)) ?? lines[0] ?? "");
}

/** One line of text, shortened for a ledger cell. */
function clipLine(text: string, max = 120): string {
  const line = text.split(/\r?\n/u).find((candidate) => candidate.trim().length > 0)?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A token count, or the dash the table uses for an unreported one. */
function tokens(value: number | undefined): string {
  return value === undefined ? TEXT.trajectoryView.timeUnknown : value.toLocaleString(TEXT.languageTag);
}

function sourceLabel(source: string): string {
  const labels = TEXT.trajectoryView.contextSource;
  if (source.startsWith("durable:")) return labels.durable(source.slice("durable:".length));
  if (source.startsWith("attachment:")) return labels.attachment(source.slice("attachment:".length));
  if (source === "runtime") return labels.runtime;
  if (source === "system-reminder") return labels.systemReminder;
  return labels.other(source);
}

function clock(time: string | null): string {
  if (time === null) return TEXT.trajectoryView.timeUnknown;
  const parsed = Date.parse(time);
  if (!Number.isFinite(parsed)) return TEXT.trajectoryView.timeUnknown;
  return new Date(parsed).toLocaleTimeString(TEXT.languageTag, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/** A span in the ledger's own units: tenths of a second from one second up. */
function formatSpan(milliseconds: number): string {
  const value = Math.max(0, milliseconds);
  return value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`;
}

/** A recorded time in epoch milliseconds, or null when it cannot be read. */
function at(time: string | null | undefined): number | null {
  if (typeof time !== "string") return null;
  const parsed = Date.parse(time);
  return Number.isFinite(parsed) ? parsed : null;
}

function span(row: LedgerRow): string | null {
  const start = at(row.time), end = at(row.endTime);
  return start === null || end === null ? null : formatSpan(end - start);
}

/**
 * The row a stretch is measured on. A model reply and the request boundary are
 * both the same model call, and its wall clock is the request's: the input was
 * captured when it started, the reply completed when it ended. The reply row's
 * own `time` stays where it is — the timeline and `focusOf` read it.
 */
function measuredRow(row: LedgerRow, requests: ReadonlyMap<string, LedgerRow> | undefined): LedgerRow {
  if (row.kind !== "assistant" && row.kind !== "request") return row;
  return (row.requestId === undefined ? undefined : requests?.get(row.requestId)) ?? row;
}

/** The stream delta events that count as output: a reasoning model writes its
 *  thinking channel before any reply text, so both mark the first output. */
const OUTPUT_EVENTS = new Set(["assistant.delta", "assistant.thinking.delta"]);

/** The earliest output of every model call in the index, by request id. Built
 *  once per read: a ledger row asks for it while it scrolls into view. */
function firstOutputs(index: TrajectoryIndex | undefined): Map<string, number> {
  const found = new Map<string, number>();
  for (const entry of [...(index?.entries ?? []), ...(index?.untimedEntries ?? index?.historicalEntries ?? [])]) {
    if (entry.contextId === undefined || entry.eventType === undefined || !OUTPUT_EVENTS.has(entry.eventType)) continue;
    const stamp = at(entry.timestamp);
    if (stamp === null) continue;
    const seen = found.get(entry.contextId);
    if (seen === undefined || stamp < seen) found.set(entry.contextId, stamp);
  }
  return found;
}

/** A row's readable stretch, and for a model call the split between waiting for
 *  the first output and generating the rest. */
interface Timing {
  total: number | null;
  first: number | null;
  generate: number | null;
}

function timingOf(row: LedgerRow, requests: ReadonlyMap<string, LedgerRow> | undefined, outputs: ReadonlyMap<string, number>): Timing {
  const measured = measuredRow(row, requests);
  const start = at(measured.time), end = at(measured.endTime);
  const total = start === null || end === null ? null : Math.max(0, end - start);
  let first: number | null = null, generate: number | null = null;
  const output = measured.kind === "request" && measured.requestId !== undefined ? outputs.get(measured.requestId) : undefined;
  if (output !== undefined && start !== null && end !== null) {
    const clamped = Math.min(Math.max(output, start), end);
    first = clamped - start;
    generate = end - clamped;
  }
  return { total, first, generate };
}

/** The duration cell: one stretch for every row, never a clock. */
function cellSpan(row: LedgerRow, requests: ReadonlyMap<string, LedgerRow> | undefined): string | null {
  return span(measuredRow(row, requests));
}

/** The cell's hover text: the localized clock, plus the split the 88 px column
 *  cannot hold. */
function timeTitle(row: LedgerRow, requests: ReadonlyMap<string, LedgerRow> | undefined, outputs: ReadonlyMap<string, number>): string | undefined {
  const measured = measuredRow(row, requests);
  if (measured.time === null) return undefined;
  const labels = TEXT.trajectoryView.inspector;
  const start = clock(measured.time);
  const end = measured.endTime === undefined ? null : clock(measured.endTime);
  const parts = [end === null || end === start ? start : `${start} – ${end}`];
  const timing = timingOf(row, requests, outputs);
  if (timing.first !== null && timing.generate !== null) {
    parts.push(`${labels.firstOutput} ${formatSpan(timing.first)} · ${labels.generation} ${formatSpan(timing.generate)}`);
  }
  return parts.join(" · ");
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The task call's recorded arguments, from the tool result's trace. */
function taskArgs(detail: TrajectoryDetail | undefined): Record<string, unknown> {
  return recordOf(recordOf(recordOf(detail?.value).trace).args);
}

/** The sub-agent summary the task tool returned. */
function taskSummary(detail: TrajectoryDetail | undefined): Record<string, unknown> {
  return recordOf(recordOf(recordOf(recordOf(detail?.value).trace).details).summary);
}

function snapshotOf(detail: TrajectoryDetail | undefined): unknown {
  return detail?.context?.input;
}

function rawValue(row: LedgerRow, detail: TrajectoryDetail | undefined): unknown {
  const snapshot = snapshotOf(detail);
  if (snapshot !== undefined) {
    if (row.kind === "request" || row.kind === "system" || (row.kind === "context" && row.source === undefined)) return snapshot;
    if ((row.kind === "user" || row.kind === "context") && row.position !== undefined) {
      const history = (snapshot as { history?: unknown }).history;
      if (Array.isArray(history) && history[row.position] !== undefined) return history[row.position];
    }
  }
  if (detail !== undefined) return detail.value;
  if (row.kind === "compacted" || row.kind === "trimmed") {
    return { kind: row.kind, messages: row.messages, pruned: row.pruned };
  }
  return undefined;
}

/** The request snapshot's input, when the detail carries one. */
function snapshotInput(detail: TrajectoryDetail | undefined): Record<string, unknown> {
  return recordOf(recordOf(detail?.context).input);
}

/** An assistant message's text: `content`, then the recorded anthropic blocks. */
function assistantBody(value: unknown): string {
  const message = recordOf(recordOf(value).assistantMessage ?? recordOf(value).message);
  const plain = messageText(message.content);
  if (plain !== "") return plain;
  const blocks = Array.isArray(message.anthropic_content) ? message.anthropic_content.map(recordOf) : [];
  const texts = blocks.map((block) => typeof block.text === "string" ? block.text : "").filter((part) => part !== "");
  if (texts.length > 0) return texts.join("\n");
  const thinking = blocks.map((block) => block.type === "thinking" && typeof block.thinking === "string" ? block.thinking : "")
    .filter((part) => part !== "");
  if (thinking.length > 0) return thinking.join("\n");
  return "";
}

/** A content value that may be a string or a list of blocks. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => typeof part === "string" ? part
    : typeof recordOf(part).text === "string" ? String(recordOf(part).text) : "").join("\n");
}

/**
 * A user message's own words, unwrapping the native backend's envelope. The
 * shape is matched, not the sentence, so a different wording or locale still
 * unwraps while a user who quotes a JSON object keeps their words.
 */
function userBody(value: unknown): string {
  const content = messageText(recordOf(value).content);
  const raw = content.trim();
  const start = raw.indexOf("{");
  if (start >= 0) {
    try {
      const parsed = recordOf(JSON.parse(raw.slice(start)) as unknown);
      const envelope = typeof parsed.content === "string" && parsed.content.trim() !== ""
        && (parsed.type === "user input" || (typeof parsed.source === "string" && typeof parsed.timestamp === "string"));
      if (envelope) return String(parsed.content);
    } catch { /* not an envelope payload */ }
  }
  return content;
}

/** A tool call's recorded arguments. */
function toolArgs(detail: TrajectoryDetail | undefined): unknown {
  const value = recordOf(detail?.value);
  const call = recordOf(value.call ?? value.trace ?? value.step);
  return call.args ?? call.arguments ?? value.arguments;
}

/** The tool a row names: the record's own name, else its label without a turn suffix. */
function toolName(row: LedgerRow, detail: TrajectoryDetail | undefined): string {
  const value = recordOf(detail?.value);
  const call = recordOf(value.call ?? value.trace ?? value.step);
  const recorded = call.name ?? call.tool;
  if (typeof recorded === "string" && recorded !== "") return recorded;
  return row.text.replace(/ · turn \d+$/u, "");
}

/** A tool result's recorded output. */
function toolResult(detail: TrajectoryDetail | undefined): string {
  const value = recordOf(detail?.value);
  const trace = recordOf(value.call ?? value.trace);
  const details = recordOf(trace.details);
  return messageText(value.output) || messageText(trace.output) || messageText(details.stdout)
    || messageText(value.chunk) || messageText(value.content)
    || messageText(recordOf(value.result).content) || messageText(value.result);
}

/** The tool definitions of one request snapshot. */
function toolDefinitions(detail: TrajectoryDetail | undefined): Record<string, unknown>[] {
  const tools = snapshotInput(detail).tools;
  return Array.isArray(tools) ? tools.map(recordOf) : [];
}

/** One tool's definition, by the name the row shows. */
function toolDefinition(detail: TrajectoryDetail | undefined, name: string): Record<string, unknown> | undefined {
  return toolDefinitions(detail).find((tool) => String(tool.name ?? tool.id ?? "") === name);
}

function pretty(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value);
}

/** The tabs a record type offers, in the order the panel shows them. */
function detailTabs(row: LedgerRow | undefined): { id: DetailTab; label: string }[] {
  const labels = TEXT.trajectoryView.inspector;
  const overview = { id: "overview" as const, label: labels.overview };
  const raw = { id: "raw" as const, label: labels.raw };
  if (row === undefined) return [overview, raw];
  switch (row.kind) {
    case "system": return [overview, { id: "system", label: labels.systemPrompt }, { id: "tools", label: labels.toolList }, raw];
    case "update": return [overview, { id: "update", label: labels.update }, { id: "system", label: labels.systemPrompt }, { id: "tools", label: labels.toolList }, raw];
    case "compacted": return [overview, { id: "content", label: labels.content }, raw];
    case "context":
      return row.toolCount !== undefined && row.source === undefined
        ? [overview, { id: "tools", label: labels.toolList }, raw]
        : [overview, raw];
    case "request": return [overview, { id: "options", label: labels.options }, { id: "usage", label: labels.usage }, { id: "timing", label: labels.timing }, raw];
    case "user": return [overview, { id: "content", label: labels.content }, raw];
    case "assistant": return [overview, { id: "timing", label: labels.timing }, { id: "preview", label: labels.preview }, raw];
    case "tool":
    case "tool-result": return [overview, { id: "args", label: labels.args }, { id: "result", label: labels.result }, { id: "schema", label: labels.schema }, { id: "timing", label: labels.timing }, raw];
    default: return [overview, raw];
  }
}


/**
 * The Session's trajectory board: the recorded requests and their entries in
 * one ledger, with a details panel for whichever row is selected.
 *
 * The board reads the index and the batch of new input rows; it never compares
 * snapshots itself. The first request is loaded with the tail window so the
 * system prompt is on screen, and earlier pages load on demand.
 */
export function Trajectory({ client, sessionId, onClose, model, running = false, pollMs = LIVE_POLL_MS }: Props) {
  const [index, setIndex] = useState<TrajectoryIndex>();
  const [inputs, setInputs] = useState<TrajectoryInputRows>();
  /** The first request's rows, kept apart from the paged history. */
  const [headerRequest, setHeaderRequest] = useState<LedgerInputRequest>();
  const [loading, setLoading] = useState(true);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [indexError, setIndexError] = useState<string>();
  const [inputsError, setInputsError] = useState<string>();
  const [collapsed, setCollapsed] = useState<ReadonlySet<number | null>>(new Set());
  const [selected, setSelected] = useState<LedgerRow>();
  const [detail, setDetail] = useState<TrajectoryDetail>();
  const [detailError, setDetailError] = useState<string>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [previousDetail, setPreviousDetail] = useState<TrajectoryDetail>();
  const [previousError, setPreviousError] = useState<string>();
  const [previousLoading, setPreviousLoading] = useState(false);
  const [resultDetail, setResultDetail] = useState<TrajectoryDetail>();
  const [resultError, setResultError] = useState<string>();
  const [resultLoading, setResultLoading] = useState(false);
  const [tab, setTab] = useState<DetailTab>("overview");
  const [showAllRaw, setShowAllRaw] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(600);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [subLedgers, setSubLedgers] = useState<ReadonlyMap<string, { inputs?: TrajectoryInputRows; ledger?: Ledger; loading?: boolean; error?: string }>>(new Map());
  const [taskDetail, setTaskDetail] = useState<TrajectoryDetail>();
  const [actualDuration, setActualDuration] = useState(false);
  const [timelineSelection, setTimelineSelection] = useState<TimeDomain>();
  const [query, setQuery] = useState("");
  const [callsCollapsed, setCallsCollapsed] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  /** Whether the reader is at the bottom, so new records should scroll into view. */
  const following = useRef(true);
  /** One live read at a time; a slow answer must not stack another on top. */
  const polling = useRef(false);
  const selectedRef = useRef<LedgerRow | undefined>(undefined);
  /** The read issued when the run reports finished; consumed by the next free tick. */
  const finalPending = useRef<AbortController | undefined>(undefined);
  /** The detail read one live tick issued, so a newer tick can supersede it. */
  const liveDetail = useRef<AbortController | undefined>(undefined);
  const detailTick = useRef(0);
  const wasRunning = useRef(running);
  const [liveTick, setLiveTick] = useState(0);

  const reload = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setIndexError(undefined);
    setInputsError(undefined);
    setSelected(undefined);
    try {
      const nextIndex = await fetchTrajectoryIndex(client, sessionId, signal);
      if (signal.aborted) return;
      setIndex(nextIndex);
      const requestIds = buildLedger(nextIndex, undefined).requestIds;
      const window = latestRequestWindow(requestIds);
      if (window.length === 0) {
        setHeaderRequest(undefined);
        setInputs({ schemaVersion: 1, sessionId, requests: [] });
        setLoading(false);
        return;
      }
      try {
        // The header request is read with the page but kept out of the paged
        // history, so the system prompt is always visible without pinning a
        // request into the middle of the window.
        const ids = [...new Set([...window, requestIds[0]!])];
        const rows = await fetchTrajectoryInputRows(client, sessionId, ids, signal);
        if (signal.aborted) return;
        setHeaderRequest(rows.requests.find((request) => request.id === requestIds[0]));
        setInputs({
          ...rows,
          requests: rows.requests.filter((request) => request.id !== requestIds[0] || window.includes(request.id)),
        });
      } catch (reason) {
        if (!signal.aborted) setInputsError(messageOf(reason));
      }
      if (!signal.aborted) setLoading(false);
    } catch (reason) {
      if (signal.aborted) return;
      setIndexError(messageOf(reason));
      setLoading(false);
    }
  }, [client, sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  const ledger = useMemo(() => (index === undefined ? undefined : buildLedger(index, inputs, { headerRequest })), [headerRequest, index, inputs]);
  const focusOf = (row: LedgerRow): "inside" | "outside" | undefined => {
    if (timelineSelection === undefined || row.time === null) return undefined;
    const start = Date.parse(row.time);
    if (!Number.isFinite(start)) return undefined;
    const end = row.endTime === undefined ? start : Date.parse(row.endTime);
    const finish = Number.isFinite(end) ? Math.max(start, end) : start;
    return finish >= timelineSelection.start && start <= timelineSelection.end ? "inside" : "outside";
  };
  const requestNumbers = useMemo(() => {
    const numbers = new Map<string, number>();
    (ledger?.requestIds ?? []).forEach((id, position) => numbers.set(id, position + 1));
    return numbers;
  }, [ledger]);
  // Every loaded request, the main Agent's and every expanded sub-agent's: a
  // reply is measured on the request that produced it, and the inspector must
  // find that row whether it was opened from the reply or from a boundary dot.
  const requestRows = useMemo(() => {
    const rows = new Map<string, LedgerRow>();
    for (const row of ledger?.requests ?? []) {
      if (row.requestId !== undefined) rows.set(row.requestId, row);
    }
    for (const state of subLedgers.values()) {
      for (const row of state.ledger?.requests ?? []) {
        if (row.requestId !== undefined && !rows.has(row.requestId)) rows.set(row.requestId, row);
      }
    }
    return rows;
  }, [ledger, subLedgers]);
  const searching = query.trim() !== "";
  const matchRow = useCallback((row: LedgerRow, agentLabel?: string, requestNumber?: number): boolean => {
    const number = requestNumber ?? requestNumbers.get(row.requestId ?? "");
    return matchesQuery(searchableText([
      kindLabel(row, number),
      ...(row.requestStart === true ? [TEXT.trajectoryView.kind.request(number ?? 0)] : []),
      rowText(row), row.kind === "compacted" ? row.text : "", row.status, row.resultPreview, row.subagentLabel, agentLabel,
    ]), query);
  }, [query, requestNumbers]);
  const entriesByAgent = useMemo(() => {
    const map = new Map<string, LedgerEntry[]>();
    for (const entry of [...(index?.entries ?? []), ...(index?.untimedEntries ?? index?.historicalEntries ?? [])]) {
      const list = map.get(entry.agentId);
      if (list === undefined) map.set(entry.agentId, [entry]); else list.push(entry);
    }
    return map;
  }, [index]);
  // The first output of a model call is a delta packet, which the ledger never
  // draws as a row; the read is indexed once so a scrolling cell stays O(1).
  const outputs = useMemo(() => firstOutputs(index), [index]);
  // A search box hit inside a sub-agent opens it, so the user does not have to
  // expand every delegation to find the record.
  const matchedSubagents = useMemo(() => {
    const ids = new Set<string>();
    if (!searching) return ids;
    for (const subagent of ledger?.subagents ?? []) {
      if (matchesQuery(searchableText([subagent.label]), query)
        || entriesMatch(entriesByAgent.get(subagent.id) ?? [], query, subagent.label)) ids.add(subagent.id);
    }
    return ids;
  }, [entriesByAgent, ledger, query, searching]);
  const subagentById = useMemo(
    () => new Map((ledger?.subagents ?? []).map((subagent) => [subagent.id, subagent] as const)),
    [ledger],
  );
  /** Ancestor Agents of every search hit, so their delegation rows stay visible. */
  const matchedAncestors = useMemo(() => {
    const ids = new Set<string>();
    if (!searching) return ids;
    for (const id of matchedSubagents) {
      let parentId = subagentById.get(id)?.parentId;
      const seen = new Set<string>([id]);
      while (parentId !== undefined && !seen.has(parentId)) {
        const parent = subagentById.get(parentId);
        if (parent === undefined) break;
        seen.add(parent.id);
        ids.add(parent.id);
        parentId = parent.parentId;
      }
    }
    return ids;
  }, [matchedSubagents, searching, subagentById]);
  /** A hit inside a nested Agent opens its parent chain as well as itself. */
  const autoOpened = useMemo(() => {
    const ids = new Set<string>();
    if (!searching) return ids;
    let opened = 0;
    for (const id of matchedSubagents) {
      if (opened >= AUTO_OPEN_SUBAGENTS) break;
      opened += 1;
      const visited = new Set<string>();
      let cursor: string | undefined = id;
      while (cursor !== undefined && !visited.has(cursor)) {
        const subagent = subagentById.get(cursor);
        if (subagent === undefined) break;
        visited.add(cursor);
        ids.add(cursor);
        cursor = subagent.parentId;
      }
    }
    return ids;
  }, [matchedSubagents, searching, subagentById]);
  const timeline = useMemo(() => {
    const blocks: TimeBlock[] = [];
    const rowByKey = new Map<string, LedgerRow>();
    const timed = new Set(["request", "assistant", "tool", "tool-result", "mcp"]);
    const add = (rows: readonly LedgerRow[], lane: string): void => {
      for (const row of rows) {
        if (row.time === null || !timed.has(row.kind)) continue;
        const start = Date.parse(row.time);
        if (!Number.isFinite(start)) continue;
        const end = row.endTime === undefined ? start : Date.parse(row.endTime);
        blocks.push({
          key: `${lane}:${row.key}`, lane, start,
          end: Math.max(start, Number.isFinite(end) ? end : start),
          rowKey: row.key, kind: row.kind, label: row.text || row.kind,
        });
        rowByKey.set(row.key, row);
      }
    };
    for (const turn of ledger?.turns ?? []) add(turn.rows, "main");
    const subagents = ledger?.subagents ?? [];
    const subagentById = new Map(subagents.map((subagent) => [subagent.id, subagent] as const));
    // A nested lane is only drawn when its parent lane is open too. Its
    // visible label keeps the nested Agent's own name (with a depth marker)
    // while the hover title carries the full parent chain.
    const laneParts = (id: string): string[] => {
      const parts: string[] = [];
      const seen = new Set<string>();
      let current = subagentById.get(id);
      while (current !== undefined && !seen.has(current.id)) {
        seen.add(current.id);
        parts.unshift(current.label);
        current = current.parentId === undefined ? undefined : subagentById.get(current.parentId);
      }
      return parts;
    };
    const laneLabel = (id: string): string => {
      const parts = laneParts(id);
      return parts.length === 0 ? id : parts.at(-1)!;
    };
    const laneTitle = (id: string): string => {
      const parts = laneParts(id);
      return parts.length === 0 ? id : parts.join(" / ");
    };
    const laneText = (id: string): string => {
      const subagent = subagentById.get(id);
      return subagent?.parentId !== undefined && subagentById.has(subagent.parentId)
        ? `↳ ${laneLabel(id)}` : laneLabel(id);
    };
    const open: [string, { inputs?: TrajectoryInputRows; ledger?: Ledger; loading?: boolean; error?: string }][] = [];
    const openIds = new Set<string>();
    for (const subagent of subagents) {
      if (!expanded.has(subagent.id) && !autoOpened.has(subagent.id)) continue;
      const parentId = subagent.parentId;
      if (parentId !== undefined && subagentById.has(parentId) && !openIds.has(parentId)) continue;
      const state = subLedgers.get(subagent.id);
      if (state?.ledger === undefined) continue;
      openIds.add(subagent.id);
      open.push([subagent.id, state]);
    }
    for (const [id, state] of open) {
      for (const turn of state.ledger!.turns) add(turn.rows, id);
    }
    return {
      blocks, rowByKey,
      lanes: [
        { id: "main", label: TEXT.trajectoryView.laneMain },
        ...open.map(([id]) => ({ id, label: laneText(id), title: laneTitle(id) })),
      ],
    };
  }, [autoOpened, expanded, ledger, subLedgers]);
  // A request the server answered as `missing` is settled: there is nothing
  // more to load for it, so paging must walk past it instead of retrying it.
  const resolvedIds = useMemo(() => new Set((inputs?.requests ?? [])
    .map((request) => request.id)), [inputs]);
  const earlier = useMemo(() => (ledger === undefined ? undefined
    : earlierRequestWindow(ledger.requestIds, resolvedIds)), [ledger, resolvedIds]);
  // The history is a contiguous tail. Everything before its first resolved
  // request is not loaded yet, and the boundary sits at the top of the ledger.
  const gap = useMemo(() => {
    if (ledger === undefined) return undefined;
    const ids = ledger.requestIds;
    const firstResolved = ids.findIndex((id) => resolvedIds.has(id));
    if (firstResolved <= 0) return undefined;
    const missing = ids.slice(0, firstResolved).filter((id) => !resolvedIds.has(id));
    return missing.length === 0 ? undefined : { count: missing.length };
  }, [ledger, resolvedIds]);

  const loadEarlier = useCallback(async () => {
    if (ledger === undefined || earlier === undefined || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const next = await fetchTrajectoryInputRows(client, sessionId, earlier);
      setInputs((current) => current === undefined ? next : {
        ...current,
        requests: [
          ...next.requests.filter((request) => !current.requests.some((existing) => existing.id === request.id)),
          ...current.requests,
        ],
      });
    } catch (reason) {
      setInputsError(messageOf(reason));
    } finally {
      setLoadingEarlier(false);
    }
  }, [client, earlier, ledger, loadingEarlier, sessionId]);

  const loadSubagent = useCallback(async (id: string) => {
    if (index === undefined) return;
    if (subLedgers.get(id)?.ledger !== undefined || subLedgers.get(id)?.loading === true) return;
    setSubLedgers((current) => new Map(current).set(id, { loading: true }));
    try {
      const empty = buildLedger(index, undefined, { agentId: id, includeHeader: false });
      const window = initialRequestWindow(empty.requestIds);
      const rows = window.length === 0
        ? { schemaVersion: 1 as const, sessionId, requests: [] }
        : await fetchTrajectoryInputRows(client, sessionId, window);
      const loaded = buildLedger(index, rows, { agentId: id, includeHeader: false });
      setSubLedgers((current) => new Map(current).set(id, { inputs: rows, ledger: loaded }));
    } catch (reason) {
      setSubLedgers((current) => new Map(current).set(id, { error: messageOf(reason) }));
    }
  }, [client, index, sessionId, subLedgers]);

  /**
   * Re-read a running Session without disturbing the board: the index and the
   * requests that are new since the last read are merged in, a selected record
   * that has not ended yet has its detail refreshed, and the reader's fold and
   * search state is left alone. A failed read is retried on the next tick.
   */
  const poll = useCallback(async (signal: AbortSignal) => {
    // The request rows may have failed on mount; the index still arrives, so
    // the tick starts from an empty batch instead of returning forever.
    if (polling.current) return;
    polling.current = true;
    try {
      // Decide whether to follow from the geometry as it stands before this
      // tick appends rows. A board opened at the top has never scrolled, so
      // the flag it was created with cannot answer this.
      const element = scroller.current;
      if (element !== null) following.current = atBottom(element.scrollTop, element.scrollHeight, element.clientHeight);
      const next = await fetchTrajectoryIndex(client, sessionId, signal);
      if (signal.aborted) return;
      const requestIds = buildLedger(next, undefined).requestIds;
      const base = inputs ?? { schemaVersion: 1 as const, sessionId, requests: [] };
      const loaded = new Set((base.requests ?? []).map((request) => request.id));
      const wanted = latestRequestWindow(requestIds, LIVE_REQUEST_PAGE).filter((id) => !loaded.has(id));
      const rows = wanted.length === 0 ? undefined : await fetchTrajectoryInputRows(client, sessionId, wanted, signal);
      if (signal.aborted) return;
      setIndex(next);
      if (rows !== undefined) {
        // Merge into whatever is loaded now, not into the snapshot this tick
        // started with: a page loaded while the read was in flight must stay.
        setInputs((current) => {
          const base = current ?? { schemaVersion: 1 as const, sessionId, requests: [] };
          return {
            ...base,
            requests: [
              ...rows.requests.filter((request) => !base.requests.some((existing) => existing.id === request.id)),
              ...base.requests,
            ],
          };
        });
        setInputsError(undefined);
      }
      setLiveTick((tick) => tick + 1);
    } catch {
      // A failed read says nothing about the run; the next tick asks again.
    } finally {
      polling.current = false;
      const pending = finalPending.current;
      if (pending !== undefined && !pending.signal.aborted) {
        finalPending.current = undefined;
        // Let this call leave the single-flight guard before the next read.
        setTimeout(() => { void pollRef.current(pending.signal); }, 0);
      }
    }
  }, [client, inputs, sessionId]);

  // The interval owns one controller for the life of the run. `poll` changes
  // identity whenever a tick lands new state, so depending on it here would
  // rebuild the timer and abort the detail read the previous tick started;
  // the ref keeps the latest closure without touching the controller.
  const pollRef = useRef(poll);
  useEffect(() => { pollRef.current = poll; }, [poll]);

  useEffect(() => {
    if (!running) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      // A hidden window costs nothing to skip; it asks again when shown.
      if (typeof document !== "undefined" && document.hidden) return;
      void pollRef.current(controller.signal);
    }, pollMs);
    return () => { controller.abort(); clearInterval(timer); };
  }, [pollMs, running]);

  // The run's last records can land between the final tick and the moment it
  // reports finished. The stop leaves a pending read that the in-flight tick
  // starts as soon as its single-flight guard is free.
  useEffect(() => {
    const was = wasRunning.current;
    wasRunning.current = running;
    if (!was || running) return;
    const controller = new AbortController();
    finalPending.current?.abort();
    finalPending.current = controller;
    if (!polling.current) {
      finalPending.current = undefined;
      void pollRef.current(controller.signal);
    }
  }, [running]);

  useEffect(() => () => { finalPending.current?.abort(); liveDetail.current?.abort(); }, []);

  // A live tick leaves the list with new row objects. Resolve the selected row
  // in the rebuilt ledger so the panel's status and duration do not freeze, and
  // re-read its detail while it is unfinished or the tick just ended it. The
  // selected key does not change, so the panel keeps its tab and scroll state.
  useEffect(() => {
    if (ledger === undefined || liveTick === detailTick.current) return;
    detailTick.current = liveTick;
    const current = selectedRef.current;
    // A pick and a tick can land in one commit; the ref then still names the
    // previous row, and replacing that row would undo the click.
    if (current === undefined || selected?.key !== current.key) return;
    const fresh = [
      ...ledger.headerRows,
      ...ledger.turns.flatMap((turn) => turn.rows),
      // A request dot selects a metadata row from `ledger.requests`, which is
      // outside the turn rows; sub-agent request dots use the sub ledgers.
      ...ledger.requests,
      ...[...subLedgers.values()].flatMap((state) => state.ledger === undefined ? [] : [
        ...state.ledger.headerRows,
        ...state.ledger.turns.flatMap((turn) => turn.rows),
        ...state.ledger.requests,
      ]),
    ].find((row) => row.key === current.key);
    if (fresh === undefined) return;
    const changed = fresh.endTime !== current.endTime || fresh.status !== current.status
      || fresh.time !== current.time || fresh.preview !== current.preview || fresh.text !== current.text
      || fresh.toolCalls !== current.toolCalls
      || fresh.messageCount !== current.messageCount || fresh.toolCount !== current.toolCount
      || JSON.stringify(fresh.usage) !== JSON.stringify(current.usage);
    if (changed) { selectedRef.current = fresh; setSelected(fresh); }
    if (fresh.entryId === undefined || (!changed && fresh.endTime !== undefined)) return;
    const entryId = fresh.entryId;
    liveDetail.current?.abort();
    const controller = new AbortController();
    liveDetail.current = controller;
    void fetchTrajectoryDetail(client, sessionId, entryId, controller.signal)
      .then((value) => {
        if (value !== undefined && !controller.signal.aborted && selectedRef.current?.entryId === entryId) setDetail(value);
      })
      .catch(() => undefined);
  }, [client, ledger, liveTick, sessionId, subLedgers]);

  useEffect(() => { selectedRef.current = selected; }, [selected]);
  // A live read lands its records at the end; only a reader already there is
  // carried along. Someone reading older rows keeps their place.
  useEffect(() => {
    if (liveTick === 0) return;
    const element = scroller.current;
    if (element !== null && following.current) element.scrollTop = element.scrollHeight;
  }, [liveTick]);

  const loadEarlierSubagent = useCallback(async (id: string) => {
    const state = subLedgers.get(id);
    if (state?.ledger === undefined || state.loading === true || index === undefined) return;
    const loaded = new Set((state.inputs?.requests ?? []).map((request) => request.id));
    const earlier = earlierRequestWindow(state.ledger.requestIds, loaded);
    if (earlier === undefined) return;
    setSubLedgers((current) => new Map(current).set(id, { ...state, loading: true }));
    try {
      const next = await fetchTrajectoryInputRows(client, sessionId, earlier);
      const previous = state.inputs;
      const merged = previous === undefined ? next : {
        ...previous,
        requests: [
          ...next.requests.filter((request) => !previous.requests.some((existing) => existing.id === request.id)),
          ...previous.requests,
        ],
      };
      const rebuilt = buildLedger(index, merged, { agentId: id, includeHeader: false });
      setSubLedgers((current) => new Map(current).set(id, { inputs: merged, ledger: rebuilt }));
    } catch (reason) {
      setSubLedgers((current) => new Map(current).set(id, { ...state, error: messageOf(reason) }));
    }
  }, [client, index, sessionId, subLedgers]);

  const toggleSubagent = (id: string): void => {
    const open = !expanded.has(id);
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.add(id); else next.delete(id);
      return next;
    });
    if (open) void loadSubagent(id);
  };

  const subagentIds = useMemo(() => (ledger?.subagents ?? []).map((subagent) => subagent.id), [ledger]);
  const expandAllSubagents = (): void => {
    setExpanded(new Set(subagentIds));
    subagentIds.forEach((id) => { void loadSubagent(id); });
  };
  const collapseAllSubagents = (): void => { setExpanded(new Set()); };

  const turnKeys = useMemo(() => (ledger?.turns ?? []).map((turn) => turn.turn), [ledger]);
  const allTurnsCollapsed = turnKeys.length > 0 && turnKeys.every((turn) => collapsed.has(turn));
  const toggleAllTurns = (): void => { setCollapsed(allTurnsCollapsed ? new Set() : new Set(turnKeys)); };
  const hasCalls = useMemo(() => (ledger?.turns ?? []).some((turn) => turn.rows.some(foldsWithCall))
    || [...subLedgers.values()].some((state) => state.ledger?.turns.some((turn) => turn.rows.some(foldsWithCall)) === true),
  [ledger, subLedgers]);
  // A hit that is only visible once a sub-agent's rows are loaded opens it.
  useEffect(() => {
    for (const id of autoOpened) void loadSubagent(id);
  }, [autoOpened, loadSubagent]);

  const selectedKey = selected?.key;
  const selectedResultEntryId = selected?.resultEntryId;
  const selectedPreviousEntryId = selected?.previousEntryId;
  useEffect(() => {
    setDetail(undefined);
    setDetailError(undefined);
    setPreviousDetail(undefined);
    setPreviousError(undefined);
    setTaskDetail(undefined);
    setShowAllRaw(false);
    // The row object is replaced by a live tick on the same key; only a new
    // pick resets the panel and starts this first read.
    const current = selectedRef.current;
    if (current === undefined) return;
    setTab(current.kind === "compacted" ? "content" : "overview");
    const controller = new AbortController();
    setDetailLoading(current.entryId !== undefined);
    if (current.entryId !== undefined) {
      void fetchTrajectoryDetail(client, sessionId, current.entryId, controller.signal)
        .then((value) => { if (!controller.signal.aborted) { setDetail(value); setDetailLoading(false); } })
        .catch((reason) => {
          if (!controller.signal.aborted) { setDetailError(messageOf(reason)); setDetailLoading(false); }
        });
    }
    setPreviousLoading(current.previousEntryId !== undefined);
    if (current.previousEntryId !== undefined) {
      void fetchTrajectoryDetail(client, sessionId, current.previousEntryId, controller.signal)
        .then((value) => { if (!controller.signal.aborted) { setPreviousDetail(value); setPreviousLoading(false); } })
        .catch((reason) => {
          if (!controller.signal.aborted) { setPreviousError(messageOf(reason)); setPreviousLoading(false); }
        });
    }
    if (current.taskResultEntryId !== undefined) {
      void fetchTrajectoryDetail(client, sessionId, current.taskResultEntryId, controller.signal)
        .then((value) => { if (!controller.signal.aborted) setTaskDetail(value); })
        .catch(() => undefined);
    }
    return () => controller.abort();
  }, [client, selectedKey, sessionId]);

  // A tool row's result lives in a second record. Read it when its tab is
  // opened, including when a live tick pairs the row while that tab is open.
  useEffect(() => {
    setResultDetail(undefined);
    setResultError(undefined);
    if (tab !== "result" || selectedResultEntryId === undefined) { setResultLoading(false); return; }
    const controller = new AbortController();
    setResultLoading(true);
    void fetchTrajectoryDetail(client, sessionId, selectedResultEntryId, controller.signal)
      .then((value) => { if (!controller.signal.aborted) { setResultDetail(value); setResultLoading(false); } })
      .catch((reason) => {
        if (!controller.signal.aborted) { setResultError(messageOf(reason)); setResultLoading(false); }
      });
    return () => controller.abort();
  }, [client, selectedResultEntryId, sessionId, tab]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (selected !== undefined) {
        event.preventDefault();
        setSelected(undefined);
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, selected]);

  useEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    if (typeof ResizeObserver === "undefined") {
      setViewport(element.clientHeight || 600);
      return;
    }
    const observer = new ResizeObserver(() => setViewport(element.clientHeight || 600));
    observer.observe(element);
    setViewport(element.clientHeight || 600);
    return () => observer.disconnect();
  }, [loading]);

  const items = useMemo(() => {
    const flat: FlatItem[] = [];
    if (ledger === undefined) return flat;
    const folded = callsCollapsed && !searching;
    const subtreeMatched = (subagentId: string): boolean =>
      matchedSubagents.has(subagentId) || matchedAncestors.has(subagentId);
    // A delegation row stays visible when its sub-agent or a nested descendant
    // holds the hit.
    const rowShown = (row: LedgerRow, agentLabel?: string): boolean => {
      if (folded && foldsWithCall(row)) return false;
      if (!searching) return true;
      if (matchRow(row, agentLabel)) return true;
      return row.subagentId !== undefined && subtreeMatched(row.subagentId);
    };
    const pushSubagent = (row: LedgerRow, subagentId: string, path: string, depth: number): void => {
      flat.push({ key: `${path}:title`, type: "subagent-title", row, subagentId, depth });
      const state = subLedgers.get(subagentId);
      if (state?.ledger === undefined) {
        flat.push({
          key: `${path}:state`, type: "sub-state", subagentId, depth,
          loading: state?.loading === true, error: state?.error,
        });
        return;
      }
      const numbers = new Map<string, number>();
      state.ledger.requestIds.forEach((id, position) => numbers.set(id, position + 1));
      const subLabel = subagentById.get(subagentId)?.label ?? row.subagentLabel;
      let matchedRows = 0;
      const emitRows = (rows: readonly LedgerRow[]): void => {
        for (const subRow of rows) {
          if (folded && foldsWithCall(subRow)) continue;
          const subMatches = searching && matchRow(subRow, subLabel, numbers.get(subRow.requestId ?? ""));
          const childMatched = subRow.subagentId !== undefined && subtreeMatched(subRow.subagentId);
          if (searching && !subMatches && !childMatched) continue;
          matchedRows += 1;
          const rowPath = `${path}/${subRow.key}`;
          flat.push({
            key: rowPath, type: "sub-row", row: subRow, subagentId,
            requestNumber: numbers.get(subRow.requestId ?? ""), depth,
          });
          // A nested delegation row expands its own child ledger the same way.
          if (subRow.subagentId !== undefined && (expanded.has(subRow.subagentId) || autoOpened.has(subRow.subagentId))) {
            pushSubagent(subRow, subRow.subagentId, rowPath, depth + 1);
          }
        }
      };
      for (const subTurn of state.ledger.turns) emitRows(subTurn.rows);
      const subLoaded = new Set((state.inputs?.requests ?? []).map((request) => request.id));
      // While a query is active the loaded window may not hold the hit; the
      // earlier page is the only way to reach it, so its control stays.
      if (earlierRequestWindow(state.ledger.requestIds, subLoaded) !== undefined) {
        flat.push({
          key: `${path}:earlier`, type: "sub-earlier", subagentId, depth,
          ...(searching && matchedRows === 0 ? { reason: "search" as const } : {}),
        });
      }
    };
    for (const row of ledger.headerRows) {
      if (rowShown(row)) flat.push({ key: row.key, type: "header", row });
    }
    if (gap !== undefined) flat.push({ key: "gap:top", type: "gap", count: gap.count });
    for (const turn of ledger.turns) {
      // A search ignores the folded turn: its hits must be visible.
      if (!searching && collapsed.has(turn.turn)) {
        flat.push({ key: `turn:${turn.turn ?? "none"}`, type: "turn", turn });
        continue;
      }
      const rows = turn.rows.filter((row) => rowShown(row));
      if (rows.length === 0) continue;
      flat.push({ key: `turn:${turn.turn ?? "none"}`, type: "turn", turn });
      for (const row of rows) {
        flat.push({ key: row.key, type: "row", row });
        const subagentId = row.subagentId;
        if (subagentId === undefined || !(expanded.has(subagentId) || autoOpened.has(subagentId))) continue;
        pushSubagent(row, subagentId, `sub:${row.key}`, 1);
      }
    }
    return flat;
  }, [autoOpened, callsCollapsed, collapsed, expanded, gap, ledger, matchRow, matchedAncestors, matchedSubagents, searching, subagentById, subLedgers]);

  // Filtering or folding shortens the list; keep the scroll position inside it.
  useEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const max = Math.max(0, items.length * ROW_HEIGHT - element.clientHeight);
    if (element.scrollTop > max) element.scrollTop = max;
  }, [items.length]);

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(items.length, Math.ceil((scrollTop + viewport) / ROW_HEIGHT) + OVERSCAN);
  const raw = selected === undefined ? undefined
    : selected.subagentId !== undefined && taskDetail !== undefined ? taskDetail.value
      : rawValue(selected, detail);
  const rawText = raw === undefined ? "" : JSON.stringify(raw, null, 2) ?? String(raw);
  const rawShown = showAllRaw || rawText.length <= RAW_PREVIEW_CHARACTERS
    ? rawText : `${rawText.slice(0, RAW_PREVIEW_CHARACTERS)}\n…`;

  const toggleTurn = (turn: number | null): void => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(turn)) next.delete(turn); else next.add(turn);
      return next;
    });
  };

  const tabs = detailTabs(selected);
  const renderTab = (): ReactNode => {
    if (selected === undefined) return null;
    const labels = TEXT.trajectoryView.inspector;
    const loadingDetail = detailLoading && detail === undefined;
    const notice = (text: string): ReactNode => <p className="trajectory-notice">{text}</p>;
    if (tab === "update") {
      if ((detailLoading && detail === undefined) || (previousLoading && previousDetail === undefined)) return notice(labels.loading);
      if (selected.previousEntryId === undefined) return notice(labels.comparisonUnavailable);
      if (detailError !== undefined) return notice(`${labels.comparisonUnavailable}：${detailError}`);
      if (previousError !== undefined) return notice(`${labels.comparisonUnavailable}：${previousError}`);
      const beforePrompt = snapshotInput(previousDetail).systemPrompt;
      const afterPrompt = snapshotInput(detail).systemPrompt;
      const promptBefore = typeof beforePrompt === "string" ? beforePrompt : "";
      const promptAfter = typeof afterPrompt === "string" ? afterPrompt : "";
      const beforeTools = toolDefinitions(previousDetail).map((tool) => String(tool.name ?? tool.id ?? ""));
      const afterTools = toolDefinitions(detail).map((tool) => String(tool.name ?? tool.id ?? ""));
      const added = afterTools.filter((name) => !beforeTools.includes(name));
      const removed = beforeTools.filter((name) => !afterTools.includes(name));
      return (
        <div className="trajectory-update">
          <h4>{labels.systemPrompt}</h4>
          {promptBefore === promptAfter ? <p className="trajectory-notice">{labels.unchanged}</p> : (
            <>
              <h5>{labels.before}</h5>
              <pre className="trajectory-raw">{promptBefore}</pre>
              <h5>{labels.after}</h5>
              <pre className="trajectory-raw">{promptAfter}</pre>
            </>
          )}
          <h4>{labels.toolList}</h4>
          {added.length === 0 && removed.length === 0 ? <p className="trajectory-notice">{labels.unchanged}</p> : (
            <ul className="trajectory-tools">
              {added.map((name) => <li key={`added:${name}`}><strong>+ {name}</strong></li>)}
              {removed.map((name) => <li key={`removed:${name}`}><strong>− {name}</strong></li>)}
            </ul>
          )}
        </div>
      );
    }
    if (tab === "system") {
      if (loadingDetail) return notice(labels.loading);
      const prompt = snapshotInput(detail).systemPrompt;
      return typeof prompt === "string" && prompt !== "" ? <pre className="trajectory-raw">{prompt}</pre> : notice(labels.noContent);
    }
    if (tab === "tools") {
      if (loadingDetail) return notice(labels.loading);
      const tools = toolDefinitions(detail);
      if (tools.length === 0) return notice(labels.noTools);
      return (
        <ul className="trajectory-tools">
          {tools.map((tool, index) => (
            <li key={String(tool.name ?? index)}>
              <strong>{String(tool.name ?? `#${index + 1}`)}</strong>
              {typeof tool.description === "string" && tool.description !== ""
                ? <p>{tool.description}</p> : null}
            </li>
          ))}
        </ul>
      );
    }
    if (tab === "content") {
      if (loadingDetail) return notice(labels.loading);
      const text = userBody(rawValue(selected, detail)) || selected.text;
      return text === "" ? notice(labels.noContent) : <pre className="trajectory-raw">{text}</pre>;
    }
    if (tab === "preview") {
      if (loadingDetail) return notice(labels.loading);
      const text = assistantBody(detail?.value) || selected.preview || "";
      return text === "" ? notice(labels.noContent) : <pre className="trajectory-raw">{text}</pre>;
    }
    if (tab === "args") {
      if (loadingDetail) return notice(labels.loading);
      const args = toolArgs(detail);
      return args === undefined ? notice(labels.noArgs) : <pre className="trajectory-raw">{pretty(args)}</pre>;
    }
    if (tab === "result") {
      const source = selected.kind === "tool-result" ? detail : resultDetail ?? detail;
      const text = toolResult(source);
      if (text !== "") return <pre className="trajectory-raw">{text}</pre>;
      // The completion read may still be in flight; wait for it rather than
      // claiming nothing was recorded.
      if (detailLoading || resultLoading) return notice(labels.loading);
      // A failed completion read does not erase what the row itself recorded.
      if (selected.resultPreview !== undefined) return <pre className="trajectory-raw">{selected.resultPreview}</pre>;
      if (resultError !== undefined) return notice(`${TEXT.trajectoryView.errors.detail}：${resultError}`);
      return notice(labels.noResult);
    }
    if (tab === "schema") {
      if (loadingDetail) return notice(labels.loading);
      const name = toolName(selected, detail);
      const definition = toolDefinition(detail, name) ?? toolDefinition(resultDetail, name);
      return definition === undefined ? notice(labels.noSchema) : <pre className="trajectory-raw">{pretty(definition)}</pre>;
    }
    if (tab === "timing") {
      const timing = timingOf(selected, requestRows, outputs);
      const measured = measuredRow(selected, requestRows);
      return (
        <dl className="trajectory-overview">
          {measured.time !== null ? <div><dt>{labels.started}</dt><dd>{clock(measured.time)}</dd></div> : null}
          {measured.endTime !== undefined ? <div><dt>{labels.ended}</dt><dd>{clock(measured.endTime)}</dd></div> : null}
          <div><dt>{labels.duration}</dt><dd>{timing.total === null ? TEXT.trajectoryView.timeUnknown : formatSpan(timing.total)}</dd></div>
          {measured.kind === "request" ? (
            <>
              <div><dt>{labels.firstOutput}</dt><dd>{timing.first === null ? TEXT.trajectoryView.timeUnknown : formatSpan(timing.first)}</dd></div>
              <div><dt>{labels.generation}</dt><dd>{timing.generate === null ? TEXT.trajectoryView.timeUnknown : formatSpan(timing.generate)}</dd></div>
            </>
          ) : null}
        </dl>
      );
    }
    if (tab === "options") {
      return selected.requestConfig === undefined
        ? notice(labels.noConfig)
        : <pre className="trajectory-raw">{pretty(selected.requestConfig)}</pre>;
    }
    if (tab === "usage") {
      const usage = selected.usage;
      return usage === undefined ? notice(TEXT.trajectoryView.timeUnknown) : (
        <dl className="trajectory-overview">
          <div><dt>{labels.input}</dt><dd>{tokens(usage.input)}</dd></div>
          <div><dt>{labels.output}</dt><dd>{tokens(usage.output)}</dd></div>
          <div><dt>{labels.thinking}</dt><dd>{tokens(usage.reasoning)}</dd></div>
          <div><dt>Cache read</dt><dd>{tokens(usage.cacheRead)}</dd></div>
          <div><dt>Cache write</dt><dd>{tokens(usage.cacheWrite)}</dd></div>
        </dl>
      );
    }
    if (tab === "overview") {
      const measured = measuredRow(selected, requestRows);
      return (
        <dl className="trajectory-overview">
          <div><dt>{labels.type}</dt><dd>{kindLabel(selected, selected.requestNumber ?? requestNumbers.get(selected.requestId ?? ""))}</dd></div>
          {selected.turn !== null ? <div><dt>{labels.turn}</dt><dd>{selected.turn}</dd></div> : null}
          {selected.requestId !== undefined ? (
            <div><dt>{labels.request}</dt><dd>{selected.requestNumber ?? requestNumbers.get(selected.requestId) ?? "—"}</dd></div>
          ) : null}
          {selected.messageCount !== undefined ? <div><dt>{labels.messages}</dt><dd>{selected.messageCount}</dd></div> : null}
          {selected.toolCount !== undefined ? <div><dt>{labels.tools}</dt><dd>{selected.toolCount}</dd></div> : null}
          {selected.kind === "compacted" && selected.messages !== undefined
            ? <div><dt>{labels.mergedMessages}</dt><dd>{selected.messages}</dd></div> : null}
          {selected.kind === "compacted" && selected.pruned !== undefined
            ? <div><dt>{labels.prunedResults}</dt><dd>{selected.pruned}</dd></div> : null}
          {selected.inputRows !== undefined ? <div><dt>{labels.rows}</dt><dd>{labels.requestRows(selected.inputRows)}</dd></div> : null}
          {selected.status !== undefined ? <div><dt>{labels.status}</dt><dd>{selected.status}</dd></div> : null}
          {measured.time !== null ? <div><dt>{labels.started}</dt><dd>{clock(measured.time)}</dd></div> : null}
          {measured.endTime !== undefined ? <div><dt>{labels.ended}</dt><dd>{clock(measured.endTime)}</dd></div> : null}
          {span(measured) !== null ? <div><dt>{labels.duration}</dt><dd>{span(measured)}</dd></div> : null}
          {selected.subagentId !== undefined ? (
            <>
              <div><dt>{labels.subagent}</dt><dd>{selected.subagentLabel ?? selected.subagentId}</dd></div>
              <div><dt>{labels.records}</dt><dd>{selected.subagentCount ?? 0}</dd></div>
              {selected.subagentUsage !== undefined ? (
                <>
                  <div><dt>{labels.input}</dt><dd>{tokens(selected.subagentUsage.input)}</dd></div>
                  <div><dt>{labels.output}</dt><dd>{tokens(selected.subagentUsage.output)}</dd></div>
                  <div><dt>{labels.thinking}</dt><dd>{tokens(selected.subagentUsage.reasoning)}</dd></div>
                </>
              ) : null}
              {taskDetail !== undefined ? (
                <>
                  <div><dt>{labels.task}</dt><dd>{String(taskArgs(detail).description ?? "—")}</dd></div>
                  <div><dt>{labels.subagentType}</dt><dd>{String(taskArgs(detail).subagent_type ?? taskArgs(detail).specialistId ?? "—")}</dd></div>
                  <div><dt>{labels.status}</dt><dd>{String(taskSummary(taskDetail).status ?? taskSummary(taskDetail).subagent_status ?? "—")}</dd></div>
                  <div><dt>{labels.result}</dt><dd>{String(taskSummary(taskDetail).finalText ?? taskSummary(taskDetail).error ?? taskSummary(taskDetail).subagent_error ?? "—")}</dd></div>
                </>
              ) : null}
            </>
          ) : null}
        </dl>
      );
    }
    // raw
    return (
      <>
        {detailError !== undefined ? <p className="trajectory-notice" role="alert">{TEXT.trajectoryView.errors.detail}：{detailError}</p> : null}
        {detailLoading && detail === undefined ? <p className="trajectory-notice">{labels.loading}</p>
          : rawText === "" && detailError === undefined ? (
            <p className="trajectory-notice">{labels.unavailable}</p>
          ) : (
            <pre className="trajectory-raw">{rawShown}</pre>
          )}
        {rawText.length > RAW_PREVIEW_CHARACTERS ? (
          <button className="trajectory-button" onClick={() => setShowAllRaw((current) => !current)} type="button">
            {showAllRaw ? labels.showLess : labels.showAll}
          </button>
        ) : null}
        {selected.kind === "request" || selected.kind === "system" ? (
          <p className="trajectory-hint">{labels.snapshot}</p>
        ) : null}
      </>
    );
  };

  return (
    <section className="trajectory" aria-label={TEXT.trajectoryView.title}>
      <header className="trajectory-toolbar">
        {ledger !== undefined ? (
          <span className="trajectory-summary">
            {TEXT.trajectoryView.summary(ledger.turns.length, ledger.entryCount, ledger.agentCount)}
          </span>
        ) : null}
        <div className="trajectory-actions">
          <button
            aria-pressed={actualDuration}
            className="trajectory-button"
            onClick={() => setActualDuration((value) => !value)}
            title={actualDuration ? TEXT.trajectoryView.equalWidth : TEXT.trajectoryView.actualDuration}
            type="button"
          >
            {TEXT.trajectoryView.duration}
          </button>
          <button
            aria-pressed={allTurnsCollapsed}
            className="trajectory-button trajectory-fold"
            disabled={searching || turnKeys.length === 0}
            onClick={toggleAllTurns}
            title={allTurnsCollapsed ? TEXT.trajectoryView.expandTurns : TEXT.trajectoryView.collapseTurns}
            type="button"
          >
            {TEXT.trajectoryView.turns}
          </button>
          <button
            aria-pressed={callsCollapsed}
            className="trajectory-button trajectory-fold"
            disabled={searching || !hasCalls}
            onClick={() => setCallsCollapsed((value) => !value)}
            title={callsCollapsed ? TEXT.trajectoryView.expandCalls : TEXT.trajectoryView.collapseCalls}
            type="button"
          >
            {TEXT.trajectoryView.calls}
          </button>
          {subagentIds.length > 0 ? (
            <button
              className="trajectory-button"
              onClick={expanded.size > 0 ? collapseAllSubagents : expandAllSubagents}
              title={TEXT.trajectoryView.subCallsTitle}
              type="button"
            >
              {TEXT.trajectoryView.subCalls}
            </button>
          ) : null}
          <input
            aria-label={TEXT.trajectoryView.search}
            className="trajectory-search"
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={TEXT.trajectoryView.searchPlaceholder}
            title={query.trim() === "" ? TEXT.trajectoryView.searchPlaceholder : query}
            type="search"
            value={query}
          />
          <button className="trajectory-button" onClick={() => { const controller = new AbortController(); void reload(controller.signal); }} type="button">
            {TEXT.trajectoryView.refresh}
          </button>
        </div>
      </header>

      {index !== undefined && index.warnings.length > 0 ? (
        <details className="trajectory-warnings">
          <summary>{TEXT.trajectoryView.integrity(index.warnings.length)}</summary>
          <ul>{index.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
        </details>
      ) : null}
      {inputsError !== undefined ? (
        <p className="trajectory-notice" role="alert">
          {TEXT.trajectoryView.errors.inputs}：{inputsError}
        </p>
      ) : null}
      {ledger?.untimed === true ? <p className="trajectory-notice">{TEXT.trajectoryView.untimed}</p> : null}

      {timeline.blocks.length > 0 ? (
        <TrajectoryTimeline
          actualDuration={actualDuration}
          blocks={timeline.blocks}
          hasEarlier={earlier !== undefined}
          lanes={timeline.lanes}
          loadingEarlier={loadingEarlier}
          onLoadEarlier={() => void loadEarlier()}
          onSelect={(rowKey) => {
            const row = timeline.rowByKey.get(rowKey);
            if (row !== undefined) setSelected(row);
          }}
          onSelectionChange={setTimelineSelection}
          selectedRowKey={selected?.key}
          selection={timelineSelection}
        />
      ) : null}

      <div className="trajectory-split">
        <div className="trajectory-ledger">
        {ledger !== undefined && ledger.entryCount > 0 ? (
          <div className="trajectory-columns" aria-hidden="true">
            <span>{TEXT.trajectoryView.inspector.event}</span>
            <span>{TEXT.trajectoryView.inspector.input}</span>
            <span>{TEXT.trajectoryView.inspector.output}</span>
            <span>{TEXT.trajectoryView.inspector.thinking}</span>
            <span>{TEXT.trajectoryView.inspector.elapsed}</span>
          </div>
        ) : null}
        <div
          className="trajectory-list"
          onScroll={(event) => {
            const element = event.currentTarget;
            setScrollTop(element.scrollTop);
            following.current = atBottom(element.scrollTop, element.scrollHeight, element.clientHeight);
            // Reaching the top asks for the page before it, once; the loader
            // ignores the repeated events while that page is in flight.
            if (element.scrollTop <= 8) void loadEarlier();
          }}
          ref={scroller}
        >
          {loading ? (
            <p className="trajectory-state">{TEXT.trajectoryView.loading}</p>
          ) : indexError !== undefined ? (
            <div className="trajectory-state" role="alert">
              <p>{TEXT.trajectoryView.loadError}：{indexError}</p>
              <button className="trajectory-button" onClick={() => { const controller = new AbortController(); void reload(controller.signal); }} type="button">
                {TEXT.trajectoryView.retry}
              </button>
            </div>
          ) : ledger !== undefined && ledger.requestIds.length === 0 && ledger.entryCount === 0 ? (
            <p className="trajectory-state">{TEXT.trajectoryView.empty}</p>
          ) : searching && items.length === 0 ? (
            <p className="trajectory-state">{TEXT.trajectoryView.searchEmpty}</p>
          ) : (
            <div className="trajectory-inner">
              <div style={{ height: start * ROW_HEIGHT }} aria-hidden="true" />
              {items.slice(start, end).map((item) => {
                if (item.type === "gap") {
                  return (
                    <div className="trajectory-row trajectory-status-row trajectory-gap" key={item.key}>
                      <span className="trajectory-event">
                        <span className="trajectory-text">{TEXT.trajectoryView.gapRows(item.count ?? 0)}</span>
                        <button className="trajectory-button" disabled={loadingEarlier} onClick={() => void loadEarlier()} type="button">
                          {loadingEarlier ? TEXT.trajectoryView.loadingEarlier : TEXT.trajectoryView.loadEarlier}
                        </button>
                      </span>
                    </div>
                  );
                }
                if (item.type === "turn") {
                  return (
                    <div
                      className="trajectory-turn"
                      data-turn={item.turn?.turn ?? "none"}
                      key={item.key}
                      onClick={() => toggleTurn(item.turn?.turn ?? null)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggleTurn(item.turn?.turn ?? null); } }}
                    >
                      <span className="trajectory-turn-label">
                        {item.turn?.turn === null ? TEXT.trajectoryView.noTimeGroup : TEXT.trajectoryView.turn(item.turn!.turn)}
                      </span>
                      <span className="trajectory-turn-count">{item.turn?.rows.length ?? 0}</span>
                      <span className="trajectory-turn-caret" aria-hidden="true">{collapsed.has(item.turn?.turn ?? null) ? "▸" : "▾"}</span>
                    </div>
                  );
                }
                if (item.type === "subagent-title") {
                  // A static heading: the delegation row above owns the only
                  // collapse control for this sub-agent.
                  const indent = Math.max(0, (item.depth ?? 1) - 1) * 18;
                  return (
                    <div
                      className="trajectory-subagent-title"
                      data-depth={item.depth}
                      data-subagent={item.subagentId}
                      key={item.key}
                      style={item.depth === undefined ? undefined : { paddingLeft: 38 + indent }}
                    >
                      <span className="trajectory-kind" data-kind="context">{TEXT.trajectoryView.inspector.subagent}</span>
                      <span className="trajectory-text">{TEXT.trajectoryView.subagentTitle(item.row?.subagentLabel ?? "")}</span>
                      <span className="trajectory-turn-count">{TEXT.trajectoryView.subagentRecords(item.row?.subagentCount ?? 0)}</span>
                    </div>
                  );
                }
                if (item.type === "sub-earlier") {
                  const sub = subLedgers.get(item.subagentId ?? "");
                  const indent = Math.max(0, (item.depth ?? 1) - 1) * 18;
                  return (
                    <div className="trajectory-row trajectory-sub-row trajectory-status-row" data-depth={item.depth} data-subagent={item.subagentId} key={item.key}>
                      <span className="trajectory-event" style={item.depth === undefined ? undefined : { paddingLeft: 22 + indent }}>
                        {item.reason === "search" ? <span className="trajectory-text">{TEXT.trajectoryView.searchEarlier}</span> : null}
                        <button
                          className="trajectory-button"
                          disabled={sub?.loading === true}
                          onClick={() => { void loadEarlierSubagent(item.subagentId ?? ""); }}
                          type="button"
                        >
                          {sub?.loading === true ? TEXT.trajectoryView.loadingEarlier : TEXT.trajectoryView.loadEarlier}
                        </button>
                      </span>
                      <span className="trajectory-time" />
                    </div>
                  );
                }
                if (item.type === "sub-state") {
                  const indent = Math.max(0, (item.depth ?? 1) - 1) * 18;
                  return (
                    <div className="trajectory-row trajectory-sub-row trajectory-status-row" data-depth={item.depth} data-subagent={item.subagentId} key={item.key}>
                      <span className="trajectory-event" style={item.depth === undefined ? undefined : { paddingLeft: 22 + indent }}>
                        <span className="trajectory-kind" data-kind="context">{TEXT.trajectoryView.inspector.subagent}</span>
                        <span className="trajectory-text">
                          {item.loading === true ? TEXT.trajectoryView.subagentLoading
                            : `${TEXT.trajectoryView.subagentError} ${item.error ?? ""}`}
                        </span>
                      </span>
                      <span className="trajectory-time" />
                    </div>
                  );
                }
                const row = item.row!;
                const sub = item.type === "sub-row";
                const requestNumber = sub ? item.requestNumber : requestNumbers.get(row.requestId ?? "");
                const request = requestRows.get(row.requestId ?? "");
                const indent = Math.max(0, (item.depth ?? 1) - 1) * 18;
                return (
                  <div
                    className={sub ? "trajectory-row trajectory-sub-row" : "trajectory-row"}
                    data-depth={item.depth}
                    data-kind={row.kind}
                    data-row-key={row.key}
                    data-selected={selected?.key === row.key || undefined}
                    data-subagent={item.subagentId}
                    data-timeline-focus={focusOf(row)}
                    key={item.key}
                    onClick={() => setSelected(row)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setSelected(row); return; }
                      if (row.subagentId === undefined) return;
                      if (event.key === "ArrowRight" && !expanded.has(row.subagentId)) { event.preventDefault(); toggleSubagent(row.subagentId); }
                      if (event.key === "ArrowLeft" && expanded.has(row.subagentId)) { event.preventDefault(); toggleSubagent(row.subagentId); }
                    }}
                  >
                    <span className="trajectory-event" style={item.depth === undefined ? undefined : { paddingLeft: 22 + indent }}>
                      {row.requestStart === true ? (
                        <>
                          <button
                            aria-label={TEXT.trajectoryView.requestAria(requestNumber ?? 0)}
                            className="trajectory-request-dot"
                            data-selected={selected?.key === `request:${row.requestId}` || undefined}
                            key="request-dot"
                            onClick={(event) => {
                              event.stopPropagation();
                              if (request !== undefined) setSelected(request);
                            }}
                            onKeyDown={(event) => {
                              // Enter and Space are the row's activation keys;
                              // Escape must reach the window handler that closes
                              // the inspector and returns to the conversation.
                              if (event.key === "Enter" || event.key === " ") event.stopPropagation();
                            }}
                            title={TEXT.trajectoryView.requestAria(requestNumber ?? 0)}
                            type="button"
                          >
                            <span className="trajectory-request-dot-label">
                              {TEXT.trajectoryView.kind.request(requestNumber ?? 0)}
                            </span>
                          </button>
                          {row.kind !== "request" && request?.retry === true ? (
                            <span className="trajectory-badge trajectory-badge-retry">
                              {TEXT.trajectoryView.retryBadge}
                            </span>
                          ) : null}
                        </>
                      ) : null}
                      <span className="trajectory-kind" data-kind={row.kind}>
                        {kindLabel(row, sub ? item.requestNumber : requestNumbers.get(row.requestId ?? ""))}
                      </span>
                      {row.kind === "request" ? (
                        <span className="trajectory-meta">
                          <span className="trajectory-meta-text">
                            {TEXT.trajectoryView.requestMeta(row.messageCount ?? 0, row.toolCount ?? 0)}
                          </span>
                          {row.first === true ? <span className="trajectory-badge">{TEXT.trajectoryView.firstBadge}</span> : null}
                          {row.retry === true ? <span className="trajectory-badge trajectory-badge-retry">{TEXT.trajectoryView.retryBadge}</span> : null}
                        </span>
                      ) : rowText(row) !== "" ? (
                        <span className="trajectory-text">{rowText(row)}</span>
                      ) : null}
                      {row.subagentId !== undefined ? (
                        <button
                          className="trajectory-expand"
                          onClick={(event) => { event.stopPropagation(); toggleSubagent(row.subagentId ?? ""); }}
                          type="button"
                        >
                          {expanded.has(row.subagentId)
                            ? TEXT.trajectoryView.collapseSubagent
                            : TEXT.trajectoryView.expandSubagent(row.subagentCount ?? 0)}
                        </button>
                      ) : null}
                    </span>
                    {/* Only a model reply carries request usage. Other rows keep
                        the three cells empty so the reported numbers stand out. */}
                    {row.kind === "assistant" ? (
                      <>
                        <span className="trajectory-tokens" title={tokens(row.usage?.input)}>{tokens(row.usage?.input)}</span>
                        <span className="trajectory-tokens" title={tokens(row.usage?.output)}>{tokens(row.usage?.output)}</span>
                        <span className="trajectory-tokens" title={tokens(row.usage?.reasoning)}>{tokens(row.usage?.reasoning)}</span>
                      </>
                    ) : (
                      <span className="trajectory-tokens trajectory-tokens-empty" aria-hidden="true" />
                    )}
                    <span className="trajectory-time" title={timeTitle(row, requestRows, outputs)}>
                      {cellSpan(row, requestRows) ?? TEXT.trajectoryView.timeUnknown}
                    </span>
                  </div>
                );
              })}
              <div style={{ height: Math.max(0, items.length - end) * ROW_HEIGHT }} aria-hidden="true" />
            </div>
          )}
        </div>
        </div>

        {selected !== undefined ? (
          <aside className="trajectory-inspector" aria-label={TEXT.trajectoryView.inspector.raw} data-row-kind={selected.kind}>
            <header className="trajectory-inspector-head">
              <span className="trajectory-kind" data-kind={selected.kind}>
                {kindLabel(selected, selected.requestNumber ?? requestNumbers.get(selected.requestId ?? ""))}
              </span>
              <span className="trajectory-inspector-time">{clock(selected.time)}</span>
              <button className="trajectory-inspector-close" onClick={() => setSelected(undefined)} type="button" aria-label={TEXT.trajectoryView.inspector.close}>
                ×
              </button>
            </header>
            <div className="trajectory-tabs" role="tablist">
              {tabs.map((entry) => (
                <button
                  aria-selected={tab === entry.id}
                  className={tab === entry.id ? "trajectory-tab active" : "trajectory-tab"}
                  key={entry.id}
                  onClick={() => setTab(entry.id)}
                  role="tab"
                  type="button"
                >
                  {entry.label}
                </button>
              ))}
            </div>
            <div className="trajectory-inspector-body">{renderTab()}</div>
          </aside>
        ) : null}
      </div>
    </section>
  );
}