// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import {
  openSessionTrajectory, type RecordedEvent, type TrajectoryModelInput, type TrajectoryRequestRef,
} from "@sciencediscovery/trajectory/server";
import {
  alignModelInput, object, redact,
  subagentUsageOf,
  type TrajectoryAgent, type TrajectoryClientOrigin, type TrajectoryDetail, type TrajectoryInputRequest, type TrajectoryInputRows,
} from "@sciencediscovery/trajectory";
import type { SessionStore } from "./store.js";
import { readPackageTrajectory, type PackageTrajectory } from "./research-package-trajectory.js";

/**
 * How many recorded Run events this view may hold while it is built.
 *
 * The builder below appends every event of every Run, of every agent stream and
 * every `tool-<id>` stream, and hands the whole array to `openSessionTrajectory`,
 * which keeps it for the life of the request (#1063, one layer above the
 * whole-stream reads #1061 fixed). A long research session therefore became one
 * unbounded array. It is bounded now: past the budget the oldest events are
 * dropped as newer ones arrive, and the trajectory index carries a warning
 * naming how many were left out, so the view is honest about being a tail
 * instead of pretending the session was shorter.
 *
 * What the index is built from — committed steps, event segments, journals and
 * contexts — is read from CAS, not from this array, so the newest work stays
 * complete and the warning is the only visible difference.
 */
export const TRAJECTORY_MAX_EVENTS_ENV = "SCIENCE_AGENT_TRAJECTORY_MAX_EVENTS";
export const DEFAULT_TRAJECTORY_MAX_EVENTS = 120_000;
export const MIN_TRAJECTORY_MAX_EVENTS = 1_000;
export const MAX_TRAJECTORY_MAX_EVENTS = 5_000_000;

/** Trim in blocks: a per-event `splice` would make appending quadratic. */
const TRAJECTORY_TRIM_BLOCK = 4_096;

export function trajectoryMaxEvents(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[TRAJECTORY_MAX_EVENTS_ENV]?.trim();
  if (!raw) return DEFAULT_TRAJECTORY_MAX_EVENTS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < MIN_TRAJECTORY_MAX_EVENTS || value > MAX_TRAJECTORY_MAX_EVENTS) {
    throw new Error(`${TRAJECTORY_MAX_EVENTS_ENV} must be an integer between ${MIN_TRAJECTORY_MAX_EVENTS} and ${MAX_TRAJECTORY_MAX_EVENTS}, received "${raw}"`);
  }
  return value;
}

/** One request in an Agent's order, with its input available from either the live store or the imported package. */
interface RequestEntry {
  id: string;
  agentId: string;
  /** The recorded entry that opens this request's input. */
  entryId?: string;
  turn?: number;
  /** The per-Agent trajectory id, not the Session Run id. */
  runId?: string;
  /** The Session Run this request executed, from the Agent revision's
   *  `requestExecutionId`; it is what a Run's own record is keyed by. */
  requestExecutionId?: string;
  /** Present for imported requests; live requests read it from the version store. */
  input?: unknown;
  compaction?: unknown;
}

function systemPromptOf(input: unknown): string {
  const value = object(input).systemPrompt;
  return typeof value === "string" ? value : "";
}

function toolCountOf(input: unknown): number {
  const tools = object(input).tools;
  return Array.isArray(tools) ? tools.length : 0;
}

function messageCountOf(input: unknown): number {
  const history = object(input).history;
  return Array.isArray(history) ? history.length : 0;
}

/**
 * Requests recorded inside an imported package, in index order.
 *
 * A context snapshot is not an index entry of its own; any entry that carries
 * its `contextId` shows the same input, so the first such entry fixes the
 * request's position among the imported runs.
 */
function packageInputRequests(archived: PackageTrajectory | undefined): RequestEntry[] {
  if (archived === undefined) return [];
  const details = new Map(archived.details.map((detail) => [detail.entry.id, detail]));
  const seen = new Set<string>(), requests: RequestEntry[] = [];
  for (const entry of [...archived.index.entries, ...(archived.index.untimedEntries ?? archived.index.historicalEntries ?? [])]) {
    if (typeof entry.contextId !== "string" || seen.has(entry.contextId)) continue;
    const context = details.get(entry.id)?.context;
    if (context === undefined || context.input === undefined) continue;
    seen.add(entry.contextId);
    const assembly = object(context.assembly);
    const turn = typeof assembly.turn === "number" ? assembly.turn : entry.turn;
    // Producers record the rendered context as `renderedContext`; older
    // records used `rendered`.
    const rendered = object(object(assembly.trace).renderedContext ?? object(assembly.trace).rendered);
    requests.push({
      id: entry.contextId, agentId: entry.agentId, entryId: entry.id,
      ...(typeof turn === "number" ? { turn } : {}),
      ...(typeof entry.runId === "string" ? { runId: entry.runId } : {}),
      // Imported requests carry the execution id only when the package recorded
      // it; without one the row simply stays unmarked rather than guessed at.
      ...(typeof entry.requestExecutionId === "string" ? { requestExecutionId: entry.requestExecutionId } : {}),
      input: redact(context.input),
      compaction: object(rendered.compaction),
    });
  }
  return requests;
}

/** Imported requests precede live ones for the same Agent; each list keeps its own recorded order. */
function requestOrder(live: readonly TrajectoryRequestRef[], archived: readonly RequestEntry[], agentId: string): RequestEntry[] {
  return [
    ...archived.filter((request) => request.agentId === agentId),
    ...live.filter((request) => request.agentId === agentId).map((request) => ({
      id: request.id, agentId: request.agentId,
      ...(request.turn === undefined ? {} : { turn: request.turn }),
      ...(request.runId === undefined ? {} : { runId: request.runId }),
      ...(request.requestExecutionId === undefined ? {} : { requestExecutionId: request.requestExecutionId }),
    })),
  ];
}

/**
 * New rows for a batch of requests: what each request added over the previous
 * request of the same Agent, plus prompt changes and compaction markers.
 *
 * The comparison runs here, never on the client, and nothing is invented when
 * the two snapshots do not line up: the marker row says so instead.
 */
async function trajectoryInputRows(input: {
  sessionId: string;
  /** Runs the client sent on its own, by id. The model input carries no
   *  origin — the turn's text is deliberately unchanged — so this record is
   *  what lets the ledger label the turn as the client's own. */
  clientRuns: ReadonlyMap<string, TrajectoryClientOrigin>;
  live: {
    requests: readonly TrajectoryRequestRef[];
    modelInput(id: string): Promise<TrajectoryModelInput | undefined>;
    index: { entries: readonly { id: string; contextId?: string }[]; untimedEntries?: readonly { id: string; contextId?: string }[] };
  };
  archived?: PackageTrajectory;
  ids: readonly string[];
  signal: AbortSignal;
}): Promise<TrajectoryInputRows> {
  const archived = packageInputRequests(input.archived);
  const byId = new Map<string, RequestEntry>();
  for (const request of archived) byId.set(request.id, request);
  for (const request of input.live.requests) {
    if (!byId.has(request.id)) {
      byId.set(request.id, {
        id: request.id, agentId: request.agentId,
        ...(request.turn === undefined ? {} : { turn: request.turn }),
        ...(request.runId === undefined ? {} : { runId: request.runId }),
        ...(request.requestExecutionId === undefined ? {} : { requestExecutionId: request.requestExecutionId }),
      });
    }
  }
  const orders = new Map<string, RequestEntry[]>();
  const orderFor = (agentId: string): RequestEntry[] => {
    let order = orders.get(agentId);
    if (order === undefined) {
      order = requestOrder(input.live.requests, archived, agentId);
      orders.set(agentId, order);
    }
    return order;
  };
  const read = async (request: RequestEntry): Promise<{ input: unknown; config?: unknown; compaction?: unknown } | undefined> => {
    if (request.input !== undefined) {
      return { input: request.input, ...(request.compaction === undefined ? {} : { compaction: request.compaction }) };
    }
    try {
      return await input.live.modelInput(request.id);
    } catch {
      // One missing or invalid snapshot is a `missing` card for that request,
      // not a failed batch; cancellation still propagates.
      input.signal.throwIfAborted();
      return undefined;
    }
  };
  // The entry that opens a request's full recorded input; the inspector reads
  // the prompt and tool catalog from it, and the previous entry for the diff.
  const requestEntries = new Map<string, string>();
  for (const entry of [...input.live.index.entries, ...(input.live.index.untimedEntries ?? [])]) {
    if (entry.contextId !== undefined && !requestEntries.has(entry.contextId)) requestEntries.set(entry.contextId, entry.id);
  }
  const requests: TrajectoryInputRequest[] = [];
  for (const id of input.ids) {
    const request = byId.get(id);
    if (request === undefined) { requests.push({ id, missing: true }); continue; }
    const order = orderFor(request.agentId), position = order.findIndex((entry) => entry.id === id);
    const previous = position > 0 ? order[position - 1] : undefined;
    const current = await read(request);
    if (current === undefined) { requests.push({ id, agentId: request.agentId, missing: true }); continue; }
    const currentEntryId = request.entryId ?? requestEntries.get(id);
    const previousEntryId = previous === undefined
      ? undefined : previous.entryId ?? requestEntries.get(previous.id);
    // "First" is a fact about the recorded order, not about whether the
    // predecessor's input happened to be readable.
    const first = previous === undefined;
    const prior = first ? undefined : await read(previous);
    const retry = !first && previous !== undefined && previous.runId !== undefined && previous.runId === request.runId
      && previous.turn !== undefined && previous.turn === request.turn;
    if (!first && prior === undefined) {
      // The predecessor is recorded but unreadable. Do not claim this is the
      // first request and do not re-list its snapshot as new input.
      requests.push({
        id, agentId: request.agentId,
        ...(request.turn === undefined ? {} : { turn: request.turn }),
        ...(retry ? { retry: true } : {}),
        unknownPrevious: true,
        ...(currentEntryId === undefined ? {} : { entryId: currentEntryId }),
        ...(previousEntryId === undefined ? {} : { previousEntryId }),
        ...(current.config === undefined ? {} : { requestConfig: current.config }),
        toolCount: toolCountOf(current.input),
        messageCount: messageCountOf(current.input),
        rows: [], total: 0, truncated: false,
      });
      continue;
    }
    const aligned = alignModelInput(prior?.input, current.input, { compaction: current.compaction });
    // The turn this Run submitted is the *last* user row of its delta: one turn
    // adds one user message, and the model input carries it last. Marking the
    // whole delta would also mark earlier typed messages, because a request with
    // no readable predecessor (the first request, or an imported/pruned history)
    // reads its entire body as added — the same misclassification in the other
    // direction. A person's Run carries no origin and keeps the plain user row.
    // A Run's own record (and so its origin) is keyed by the Session Run id, not
    // by the per-Agent trajectory id the request itself is named by; the Agent
    // revision's `requestExecutionId` is the join.
    const origin = request.requestExecutionId === undefined
      ? undefined
      : input.clientRuns.get(request.requestExecutionId);
    let submitted = -1;
    if (origin !== undefined) aligned.rows.forEach((row, position) => { if (row.kind === "user") submitted = position; });
    const rows = submitted < 0 ? aligned.rows
      : aligned.rows.map((row, position) => position === submitted ? { ...row, clientOrigin: origin } : row);
    requests.push({
      id, agentId: request.agentId,
      ...(request.turn === undefined ? {} : { turn: request.turn }),
      ...(first ? { first: true } : {}),
      ...(retry ? { retry: true } : {}),
      ...(first ? { systemPrompt: systemPromptOf(current.input) } : {}),
      ...(currentEntryId === undefined ? {} : { entryId: currentEntryId }),
      ...(previousEntryId === undefined ? {} : { previousEntryId }),
      ...(current.config === undefined ? {} : { requestConfig: current.config }),
      toolCount: toolCountOf(current.input),
      messageCount: messageCountOf(current.input),
      ...(first ? {} : { systemChanged: aligned.systemChanged === true, toolsChanged: aligned.toolsChanged === true }),
      rows, total: aligned.total, truncated: aligned.truncated,
    });
  }
  return { schemaVersion: 1, sessionId: input.sessionId, requests };
}

/** The authenticated API host resolves ownership. The component never imports SessionStore. */
export async function sessionTrajectory(
  store: SessionStore,
  sessionId: string,
  signal: AbortSignal,
  options: { maxEvents?: number } = {},
) {
  const maxEvents = options.maxEvents ?? trajectoryMaxEvents();
  const archived = await readPackageTrajectory(store.dataDir, sessionId);
  const archivedRuns = new Set(archived?.runIds ?? []);
  const agentAliases: Record<string, string> = Object.create(null);
  const mainId = `main:${sessionId}`, children = store.listSubagents(sessionId);
  const subagentIds = new Set(children.map(child => child.id));
  const parentTurnById = new Map(children.map(child => [child.id, child.parentTurnId] as const));
  // A stored sub-agent's lineage points at the Session run that created it.
  // When that run id is another sub-agent of this Session, preserve the nested
  // parent; unknown ids and cycles attach to the main Agent instead.
  const parentIdOf = (child: (typeof children)[number]): string => {
    const parentTurnId = child.parentTurnId;
    if (!subagentIds.has(parentTurnId) || parentTurnId === child.id) return mainId;
    const visited = new Set<string>([child.id]);
    let cursor: string | undefined = parentTurnId;
    while (cursor !== undefined && subagentIds.has(cursor)) {
      if (visited.has(cursor)) return mainId;
      visited.add(cursor);
      cursor = parentTurnById.get(cursor);
    }
    return `subagent:${parentTurnId}`;
  };
  const agents: TrajectoryAgent[] = [{ id: mainId, label: "Main Agent" }, ...children.map(child => ({
    id: `subagent:${child.id}`, label: child.input.description || child.id, parentId: parentIdOf(child), parentRunId: child.parentTurnId,
    // The child's own usage record, when it reported one; never summed or estimated.
    ...(child.usage === undefined ? {} : { usage: subagentUsageOf({ usage: child.usage }) }),
  }))];
  const events: RecordedEvent[] = [];
  /** Records actually read per Run, so a caller can count without a second pass. */
  const eventCounts = new Map<string, number>();
  const archivedRunIds = new Set<string>();
  /** Streams this walk actually opened, so a counter can cover only the rest. */
  const visitedStreams = new Map<string, Set<string>>();
  const visited = (runId: string, streamId: string) => {
    const streams = visitedStreams.get(runId) ?? new Set<string>();
    streams.add(streamId);
    visitedStreams.set(runId, streams);
  };
  let omittedEvents = 0;
  // Trim in blocks so appending stays amortised constant; the exact budget is
  // restored once, after the last event is collected.
  const block = Math.max(1, Math.min(TRAJECTORY_TRIM_BLOCK, maxEvents));
  const keep = (recorded: RecordedEvent) => {
    events.push(recorded);
    if (events.length > maxEvents + block) {
      const drop = events.length - maxEvents;
      events.splice(0, drop);
      omittedEvents += drop;
    }
  };
  const recordedSteps = new Set<string>();
  const clientRuns = new Map<string, TrajectoryClientOrigin>();
  for (const run of await store.listSessionRuns(sessionId)) {
    if (run.clientOrigin !== undefined) clientRuns.set(run.id, run.clientOrigin);
    if (archivedRuns.has(run.id)) { archivedRunIds.add(run.id); continue; }
    signal.throwIfAborted();
    const streams = [{ id: "main", agentId: mainId }, ...children.map(child => ({ id: `subagent-${child.id}`, agentId: `subagent:${child.id}` }))];
    const tools = new Map<string, string>();
    for (const stream of streams) {
      const records = await store.listRunStreamEvents(sessionId, run.id, stream.id);
      visited(run.id, stream.id);
      eventCounts.set(run.id, (eventCounts.get(run.id) ?? 0) + records.length);
      for (const record of records) {
        let event = object(record.event);
        const evidence = object(event.evidence);
        // Older packages preserved source identities inside immutable CAS records.
        // Alias only this authorized stream's owner, never scan the source Agent's refs.
        if (store.getSession(sessionId)?.researchSnapshot && typeof evidence.agentId === "string" && evidence.agentId !== stream.agentId
          && archived?.access?.agentAliases[evidence.agentId] === stream.agentId
          && archived.access.refs.includes(`${String(object(evidence.contextRef).pool)}:${String(object(evidence.contextRef).digest)}`)) {
          agentAliases[evidence.agentId] = stream.agentId;
          event = { ...event, evidence: { ...evidence, agentId: stream.agentId } };
        }
        const trace = object(event.trace), step = object(event.step);
        if (typeof step.id === "string") recordedSteps.add(`${stream.agentId}:${step.id}`);
        const toolId = trace.id ?? trace.toolCallId ?? step.toolCallId;
        if (typeof toolId === "string") tools.set(toolId, stream.agentId);
        keep({ id: `${run.id}:${stream.id}:${record.sequence}`, agentId: stream.agentId, streamId: stream.id, sequence: record.sequence, createdAt: record.createdAt, runId: run.id, event });
      }
    }
    for (const [id, agentId] of tools) {
      const records = await store.listRunStreamEvents(sessionId, run.id, `tool-${id}`);
      visited(run.id, `tool-${id}`);
      eventCounts.set(run.id, (eventCounts.get(run.id) ?? 0) + records.length);
      for (const record of records) {
        keep({ id: `${run.id}:tool-${id}:${record.sequence}`, agentId, streamId: `tool-${id}`, sequence: record.sequence, createdAt: record.createdAt, runId: run.id, event: record.event });
      }
    }
  }
  for (const child of children) {
    if (archivedRuns.has(child.parentTurnId)) continue;
    for (const step of child.steps) {
      const agentId = `subagent:${child.id}`;
      if (recordedSteps.has(`${agentId}:${step.id}`)) continue;
      keep({ id: `subagent-step:${child.id}:${step.id}`, agentId, createdAt: step.createdAt, runId: child.parentTurnId,
        event: { type: "subagent.step", subagentId: child.id, step } });
    }
  }
  for (const invocation of await store.listMcpInvocations(sessionId)) {
    // Swarm invokes under the child ID. Native records can carry the parent
    // Run ID, in which case the persisted tool step must identify one owner.
    // Nested PTC calls link through their owning `run_shell` tool call.
    const ownerToolCallId = invocation.parentToolCallId ?? invocation.toolCallId;
    const directOwner = children.find(item => item.id === invocation.turnId);
    const owners = directOwner ? [directOwner] : children.filter(item => item.parentTurnId === invocation.turnId
      && item.steps.some(step => step.toolCallId === ownerToolCallId));
    const child = owners.length === 1 ? owners[0] : undefined;
    const runId = child?.parentTurnId ?? invocation.turnId;
    if (archivedRuns.has(runId)) continue;
    keep({ id: `mcp:${invocation.id}`, agentId: child ? `subagent:${child.id}` : mainId,
      createdAt: invocation.startedAt, runId, event: { type: "mcp.invocation", ...invocation } });
  }
  if (events.length > maxEvents) {
    const drop = events.length - maxEvents;
    events.splice(0, drop);
    omittedEvents += drop;
  }
  const live = await openSessionTrajectory(store.dataDir, { sessionId, agents, events, agentAliases }, signal);
  // The warning travels with the index, which the viewer already renders as its
  // "recording completeness" list, so a bounded view cannot be mistaken for a
  // short session.
  if (omittedEvents > 0) {
    live.index.warnings.push(`Only the newest ${maxEvents.toLocaleString("en-US")} recorded Run events are shown; ${omittedEvents.toLocaleString("en-US")} older events were left out to keep this view within its budget. Raise ${TRAJECTORY_MAX_EVENTS_ENV} to include more.`);
  }
  const inputRows = (ids: readonly string[]): Promise<TrajectoryInputRows> =>
    trajectoryInputRows({ sessionId, clientRuns, live, archived, ids, signal });
  if (!archived) return { ...live, eventCounts, archivedRunIds, visitedStreams, inputRows };
  const untimed = [...(archived.index.untimedEntries ?? archived.index.historicalEntries ?? []), ...(live.index.untimedEntries ?? [])];
  const index = { ...live.index, agents: [...new Map([...archived.index.agents, ...live.index.agents].map((agent) => [agent.id, agent])).values()],
    entries: [...archived.index.entries, ...live.index.entries], untimedEntries: untimed, historicalEntries: untimed,
    warnings: [...new Set([...archived.index.warnings, ...live.index.warnings])] };
  const saved = new Map(archived.details.map((detail) => [detail.entry.id, detail]));
  const detail = async (id: string): Promise<TrajectoryDetail | undefined> => {
    signal.throwIfAborted();
    const archivedDetail = saved.get(id);
    return archivedDetail ? redact(archivedDetail) as TrajectoryDetail : await live.detail(id);
  };
  async function* exportRecords() {
    yield JSON.stringify({ type: "trajectory", ...index }) + "\n";
    for (const entry of [...index.entries, ...untimed]) yield JSON.stringify({ type: "entry", ...await detail(entry.id) }) + "\n";
    yield JSON.stringify({ type: "complete", entries: index.entries.length + untimed.length, capturedAt: index.capturedAt }) + "\n";
  }
  return {
    index, detail, exportRecords, eventCounts, archivedRunIds, visitedStreams, inputRows,
    requests: live.requests, modelInput: live.modelInput,
  };
}
