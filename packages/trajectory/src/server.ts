// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { CasStore, RefStore, VersionStore, type AgentStateRef, type TrajectoryStep } from "@sciencediscovery/cas";
import { isDeepStrictEqual } from "node:util";
import { contextBlocks, eventKind, object, previewOf, redact, resultPreviewOf, usageOf, type TrajectoryAgent, type TrajectoryDetail, type TrajectoryEntry, type TrajectoryIndex } from "./index.js";
import { readAgentJournal, type JournalEvent } from "./journal.js";

export interface RecordedEvent { id: string; agentId: string; createdAt: string; runId: string; event: unknown; streamId?: string; sequence?: number }
export interface SessionTrajectorySource {
  sessionId: string; agents: TrajectoryAgent[]; events: RecordedEvent[];
  /** Server-owned relocation of imported evidence; never used to discover source refs. */
  agentAliases?: Record<string, string>;
}
/** One recorded request in the order the Agent made it. */
export interface TrajectoryRequestRef {
  id: string;
  agentId: string;
  turn?: number;
  /** The per-Agent trajectory id this request belongs to (`AgentStateSnapshot.trajectoryId`). */
  runId?: string;
  /** The Session Run this request executed, from the Agent revision's
   *  `requestExecutionId`. Distinct from `runId`; absent when the record
   *  predates the revision or an imported package does not carry it. */
  requestExecutionId?: string;
}
/** The exact model input of one request, plus the compaction policy statistics it recorded. */
export interface TrajectoryModelInput { input: unknown; config?: unknown; compaction?: unknown }
interface Assembly { capturedAt?: string; state: AgentStateRef; modelContext: AgentStateRef; turn: number; trace?: unknown }
/** What the index shows inline for a payload: its first line and reported usage. */
type EntryMeta = { preview?: string; usage?: TrajectoryEntry["usage"] };
/**
 * A CAS digest addresses its content, so what was computed from a payload never
 * changes. The cache lives for the process because the index is rebuilt on every
 * poll while a Session runs: a per-build cache would re-read every reply payload
 * on every poll. It is bounded because one server serves many Sessions; an
 * evicted entry costs only a re-read.
 */
const entryMetaCache = new Map<string, EntryMeta>();
const ENTRY_META_CACHE_LIMIT = 4096;
function entryMetaKey(dataDir: string, digest: string): string {
  return `${dataDir}\u0000${digest}`;
}
function cachedEntryMeta(dataDir: string, digest: string): EntryMeta | undefined {
  return entryMetaCache.get(entryMetaKey(dataDir, digest));
}
function cacheEntryMeta(dataDir: string, digest: string, meta: EntryMeta): void {
  if (entryMetaCache.size >= ENTRY_META_CACHE_LIMIT) {
    const oldest = entryMetaCache.keys().next().value;
    if (oldest !== undefined) entryMetaCache.delete(oldest);
  }
  entryMetaCache.set(entryMetaKey(dataDir, digest), meta);
}
function timestamp(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}
function compareKey(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? Number.POSITIVE_INFINITY, b = right[index] ?? Number.POSITIVE_INFINITY;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}
function toolRecord(value: unknown): { type: unknown; trace: Record<string, unknown> } {
  const event = object(value), step = object(event.step);
  if (event.type === "subagent.step" && step.kind === "tool") return {
    type: step.status === "running" ? "tool.started" : "tool.completed",
    trace: { id: step.toolCallId, name: step.toolName, args: step.args, status: step.status,
      details: step.details, ...(step.status !== "running" ? { output: step.content } : {}) },
  };
  return { type: event.type, trace: object(event.trace) };
}

/** A read projection over an authorized Session's refs. Never accepts arbitrary client CAS refs. */
export async function openSessionTrajectory(dataDir: string, source: SessionTrajectorySource, signal: AbortSignal) {
  const owner = (agentId: unknown) => typeof agentId === "string" && source.agentAliases && Object.hasOwn(source.agentAliases, agentId)
    ? source.agentAliases[agentId] : agentId;
  const store = new VersionStore(dataDir);
  const entries: TrajectoryEntry[] = [], historicalEntries: TrajectoryEntry[] = [], loaders = new Map<string, () => Promise<unknown>>();
  const states = new Map<string, AgentStateRef>(), linkedContexts = new Set<string>();
  const journal: JournalEvent[] = [], journalRuns = new Set<string>(), coveredExecutions = new Set<string>();
  const unifiedRuns = new Set<string>();
  const contexts = new Map<string, { ref: AgentStateRef; assembly: Assembly; agentId: string; runId?: string; requestId?: string }>();
  // Requests are ordered by trajectory publication, then turn, then attempt —
  // not by discovery order, because attempt payloads are read after the steps.
  const contextOrder = new Map<string, { key: [number, number, number]; insertion: number }>();
  const trajectoryOrder = new Map<string, number>();
  let insertion = 0;
  const trajectoryIndex = (agentId: string, trajectoryId: string | undefined): number =>
    trajectoryId === undefined ? Number.POSITIVE_INFINITY : trajectoryOrder.get(`${agentId}:${trajectoryId}`) ?? Number.POSITIVE_INFINITY;
  /** Key a context by the request that recorded it; the earliest attempt wins. */
  const noteContext = (ref: AgentStateRef, attempt?: { turn: number; index: number }) => {
    const id = `context:${ref.digest}`, context = contexts.get(id);
    if (context === undefined) return;
    const turn = attempt?.turn ?? (Number.isFinite(context.assembly.turn) ? context.assembly.turn : Number.POSITIVE_INFINITY);
    const key: [number, number, number] = [trajectoryIndex(context.agentId, context.runId), turn, attempt?.index ?? Number.POSITIVE_INFINITY];
    const previous = contextOrder.get(id);
    if (previous === undefined) contextOrder.set(id, { key, insertion: insertion++ });
    else if (compareKey(key, previous.key) < 0) previous.key = key;
  };
  // The preview and usage live in record payloads the index does not otherwise
  // read. Each distinct payload is read once per process (see `entryMetaCache`):
  // the index is rebuilt on every poll while a Session runs, and a long Session
  // holds hundreds of model replies.
  /** Entry id to the digest of the payload its preview and usage come from. */
  const entryPayloads = new Map<string, string>();
  const rememberMeta = (ref: AgentStateRef, kind: string, eventType: string | undefined, value: unknown): void => {
    if (cachedEntryMeta(dataDir, ref.digest) !== undefined) return;
    const meta: EntryMeta = {};
    const preview = previewOf(kind, eventType, value);
    if (preview !== undefined) meta.preview = preview;
    const usage = usageOf(value);
    if (usage !== undefined) meta.usage = usage;
    cacheEntryMeta(dataDir, ref.digest, meta);
  };
  const legacyLinks = new Map<string, { contextId: string; args?: unknown }>();
  const responses = new Map<string, string>(), calls = new Map<string, { contextId: string; agentId: string } | null>();
  const rememberCall = (id: string, contextId: string, agentId: string) => {
    const previous = calls.get(id);
    // Providers can reuse tool IDs in another run. Such audit joins are
    // ambiguous; retain exact CAS links, but never attach a guessed context.
    calls.set(id, previous === null || previous && previous.contextId !== contextId ? null : { contextId, agentId });
  };
  const warnings = new Set<string>(), agentIds = new Set(source.agents.map(a => a.id));
  for (const item of source.events) {
    const evidence = object(object(item.event).evidence);
    if (evidence.agentId === item.agentId && typeof evidence.agentRunId === "string") {
      unifiedRuns.add(`${item.agentId}:${evidence.agentRunId}`);
      journalRuns.add(`${item.agentId}:${evidence.agentRunId}`);
    }
  }
  for (const agent of source.agents) {
    const result = await readAgentJournal(dataDir, agent.id, signal);
    result.warnings.forEach(w => warnings.add(w));
    for (const event of result.events) {
      if (unifiedRuns.has(`${agent.id}:${event.runId}`)) continue;
      journal.push(event); journalRuns.add(`${agent.id}:${event.runId}`);
      coveredExecutions.add(`${agent.id}:${agent.parentRunId ?? event.requestExecutionId}`);
      if (event.contextRef) linkedContexts.add(`context:${event.contextRef.digest}`);
    }
  }
  const add = (entry: TrajectoryEntry, load: () => Promise<unknown>) => {
    if (loaders.has(entry.id)) return;
    (entry.timestamp ? entries : historicalEntries).push(entry); loaders.set(entry.id, load);
  };
  const record = async (ref: AgentStateRef, kind?: string) => {
    signal.throwIfAborted(); return (await store.readRecord(ref, kind)).value;
  };
  const addContext = async (agentId: string, ref: AgentStateRef) => {
    const id = `context:${ref.digest}`;
    if (contexts.has(id)) {
      if (contexts.get(id)!.agentId !== agentId) throw new Error("Context ownership mismatch");
      return;
    }
    const assembly = await record(ref, "ContextAssemblyRecord") as Assembly;
    const state = object(await record(assembly.state, "AgentStateSnapshot"));
    if (owner(state.agentId) !== agentId) throw new Error("Context ownership mismatch");
    let requestId: string | undefined;
    if (state.agentRevision) {
      const revision = object(await record(state.agentRevision as AgentStateRef, "AgentRevision"));
      if (owner(revision.agentId) !== agentId) throw new Error("Revision ownership mismatch");
      if (typeof revision.requestExecutionId === "string") requestId = revision.requestExecutionId;
    }
    // A snapshot is not an event, even if an old producer embedded a timestamp.
    const runId = typeof state.trajectoryId === "string" ? state.trajectoryId : undefined;
    contexts.set(id, { ref, assembly, agentId, runId, requestId });
    add({ id: `before:${ref.digest}`, agentId, runId, kind: "state", label: `State before · turn ${assembly.turn}`, timestamp: null, turn: assembly.turn, contextId: id }, () => record(assembly.state, "AgentStateSnapshot"));
    add({ id, agentId, runId, kind: "input", label: `Model input · turn ${assembly.turn}`, timestamp: null, turn: assembly.turn, contextId: id }, () => record(assembly.modelContext, "ModelContextSnapshot"));
  };
  const addSegment = async (agentId: string, ref: AgentStateRef) => {
    const segment = object(await record(ref, "EventSegment"));
    const values: unknown[] = Array.isArray(segment.events) ? segment.events : [];
    for (let i = 0; i < values.length; i++) {
      let value = values[i];
      const event = object(value), contextRef = event.contextRef as AgentStateRef | undefined;
      const first = i;
      let endTime: string | null = null;
      // Token packets are retained in the detail, but one contiguous response
      // channel becomes one interval rather than thousands of overlapping buttons.
      if (event.type === "model_delta") {
        const packets = [event];
        while (i + 1 < values.length) {
          const next = object(values[i + 1]);
          if (next.type !== event.type || next.kind !== event.kind || next.responseId !== event.responseId || object(next.contextRef).digest !== contextRef?.digest) break;
          packets.push(next); i++;
        }
        endTime = timestamp(packets.at(-1)!.recordedAt);
        value = { ...event, delta: packets.map(p => String(p.delta ?? "")).join(""), packets };
      } else if (event.type === "tool_execution_start") {
        const finish = values.map(object).find(e => e.type === "tool_execution_end" && object(e.call).id === object(event.call).id);
        endTime = timestamp(finish?.recordedAt);
      }
      // Older segments have no exact attempt association. Do not guess from wall time.
      if (contextRef) { await addContext(agentId, contextRef); linkedContexts.add(`context:${contextRef.digest}`); }
      if (contextRef && typeof event.responseId === "string") responses.set(`${agentId}:${event.responseId}`, `context:${contextRef.digest}`);
      if (contextRef && typeof object(event.call).id === "string") rememberCall(String(object(event.call).id), `context:${contextRef.digest}`, agentId);
      // A legacy tool segment and the Run stream describe the same invocation.
      // Require authority-derived execution scope, unique call identity, arguments
      // and (for completion) the full result. Never deduplicate on wall-clock proximity.
      if (contextRef && ["tool_execution_start", "tool_execution_end"].includes(String(event.type))) {
        const contextId = `context:${contextRef.digest}`, context = contexts.get(contextId)!;
        const requestId = source.agents.find(a => a.id === agentId)?.parentRunId ?? context.requestId;
        const call = object(event.call);
        const scoped = source.events.filter(item => item.agentId === agentId && (
          object(object(item.event).evidence).contextRef
            ? object(object(object(item.event).evidence).contextRef).digest === contextRef.digest
            : requestId !== undefined && item.runId === requestId));
        const starts = scoped.filter(item => {
          const { type, trace } = toolRecord(item.event);
          return type === "tool.started" && trace.id === call.id && trace.name === call.name
            && (trace.args === undefined || isDeepStrictEqual(trace.args, call.args ?? {}));
        });
        const finished = event.type === "tool_execution_end";
        const candidates = finished ? scoped.filter(item => {
          const { type, trace } = toolRecord(item.event);
          if (type !== "tool.completed" || trace.id !== call.id || trace.name !== call.name
            || trace.status !== (event.isError ? "failed" : "completed") || !isDeepStrictEqual(trace.details, event.details)) return false;
          const outputs = scoped.filter(output => object(output.event).type === "tool.output" && object(output.event).progress !== true && object(output.event).toolCallId === call.id);
          const content = trace.output ?? (outputs.length ? outputs.map(output => String(object(output.event).chunk ?? "")).join("") : undefined);
          return content === event.content;
        }) : starts;
        if (starts.length === 1 && candidates.length === 1 && typeof call.id === "string") {
          const target = candidates[0]!;
          const previous = legacyLinks.get(target.id);
          if (!previous || previous.contextId === contextId) {
            legacyLinks.set(target.id, { contextId, args: call.args });
            rememberCall(`${agentId}:${target.runId}:${call.id}`, contextId, agentId);
            continue;
          }
        }
      }
      // Prefer the original Run stream only with exact response identity and
      // equal complete content. Equal text in different responses is legitimate.
      if (event.type === "model_delta" && typeof event.responseId === "string") {
        const type = event.kind === "thinking" ? "assistant.thinking.delta" : "assistant.delta";
        const candidates = source.events.filter(item => item.agentId === agentId && object(item.event).type === type
          && object(item.event).responseId === event.responseId);
        if (candidates.length && candidates.map(item => String(object(item.event).delta ?? "")).join("") === object(value).delta) continue;
      }
      const segCall = object(event.call ?? event.trace ?? event.step);
      const segCallId = typeof segCall.id === "string" ? segCall.id
        : typeof event.toolCallId === "string" ? event.toolCallId : undefined;
      const segResult = resultPreviewOf(String(event.type), value);
      add({ id: `segment:${ref.digest}:${first}`, agentId, streamId: `segment:${ref.digest}`, sequence: first, kind: eventKind(event), label: String(event.type),
        eventType: String(event.type), ...(typeof event.state === "string" ? { status: event.state } : {}),
        ...(segCallId === undefined ? {} : { callId: segCallId }),
        ...(segResult === undefined ? {} : { preview: segResult, resultPreview: segResult }),
        timestamp: timestamp(event.recordedAt), ...(endTime ? { endTime } : {}), ...(contextRef ? { contextId: `context:${contextRef.digest}` } : {}) }, async () => value);
    }
  };
  const refs = await RefStore.open(store);
  try {
    // Freeze published step heads before reading payloads. Later appends appear on Refresh.
    const scopes = source.agents.map(agent => ({ agent, steps: refs.history(`agents/${encodeURIComponent(agent.id)}/head`),
      starts: refs.list(`agents/${encodeURIComponent(agent.id)}/trajectories/`) }));
    for (const { agent, steps, starts } of scopes) {
      // Publication order, not name order: trajectory ids are random and an
      // Agent's runs must stay in the order they were committed.
      const orderedStarts = [...starts].sort((left, right) =>
        (refs.publicationSequence(left.name) ?? 0) - (refs.publicationSequence(right.name) ?? 0)
        || left.name.localeCompare(right.name));
      orderedStarts.forEach((start, index) => {
        trajectoryOrder.set(`${agent.id}:${decodeURIComponent(start.name.split("/").at(-1)!)}`, index);
      });
      let fallbackOrder = orderedStarts.length;
      const trajectories = new Set(starts.map(start => decodeURIComponent(start.name.split("/").at(-1)!)));
      for (const ref of steps) {
        signal.throwIfAborted();
        try {
          const step = await record(ref, "TrajectoryStep") as TrajectoryStep;
          if (step.agentId !== agent.id) throw new Error("Step ownership mismatch");
          trajectories.add(step.trajectoryId);
          if (!trajectoryOrder.has(`${agent.id}:${step.trajectoryId}`)) trajectoryOrder.set(`${agent.id}:${step.trajectoryId}`, fallbackOrder++);
          await addContext(agent.id, step.context);
          noteContext(step.context);
          for (const segment of step.eventSegments) await addSegment(agent.id, segment.events);
          const contextId = `context:${step.context.digest}`;
          if (journalRuns.has(`${agent.id}:${step.trajectoryId}`)) continue;
          for (const [i, action] of step.actions.entries()) {
            const payload = object(await record(action)), call = object(payload.call);
            if (typeof call.id === "string") rememberCall(call.id, contextId, agent.id);
            const kind = i === 0 ? "output" : eventKind({ type: "tool", call });
            const eventType = i === 0 ? "model.completed" : undefined;
            // The payload is read here anyway, so its preview and usage cost
            // nothing extra; remember them by digest for the index pass.
            // A reply is read from its recorded model turn (`result`); a tool
            // call keeps its name and arguments beside the result, under `call`.
            rememberMeta(action, kind, eventType, i === 0 ? payload.result : payload);
            entryPayloads.set(`action:${ref.digest}:${i}`, action.digest);
            const callId = typeof call.id === "string" ? call.id : undefined;
            const resultPreview = kind === "tool" || kind === "mcp" ? resultPreviewOf("tool.completed", payload) : undefined;
            add({ id: `action:${ref.digest}:${i}`, agentId: agent.id, runId: step.trajectoryId, kind, ...(i === 0 ? { eventType } : {}),
              ...(callId === undefined ? {} : { callId }),
              ...(resultPreview === undefined ? {} : { resultPreview }),
              label: `${i === 0 ? "Model result" : String(call.name ?? "Tool result")} · turn ${step.turn}`, timestamp: null, turn: step.turn, contextId }, async () => payload);
          }
          add({ id: `after:${ref.digest}`, agentId: agent.id, runId: step.trajectoryId, kind: "state", label: `State after · turn ${step.turn}`, timestamp: null, turn: step.turn, contextId }, () => record(step.after, "AgentStateSnapshot"));
        } catch (error) {
          signal.throwIfAborted();
          warnings.add(`Some committed records for ${agent.label} are missing or invalid; this view is incomplete.`);
        }
      }
      // Includes failed/cancelled model attempts and overflow retries, not just completed turns.
      for (const trajectory of trajectories) {
        for (const segment of refs.list(`trajectory-events/${encodeURIComponent(trajectory)}/`)) {
          try { await addSegment(agent.id, segment.target); }
          catch { signal.throwIfAborted(); warnings.add(`Some event segments for ${agent.label} cannot be read.`); }
        }
        for (const attempt of refs.list(`attempts/${encodeURIComponent(trajectory)}/`)) {
          const turn = Number(attempt.name.split("/").at(-1));
          for (const [index, ref] of refs.history(attempt.name).entries()) {
            try {
              await addContext(agent.id, ref);
              noteContext(ref, { turn: Number.isFinite(turn) ? turn : Number.POSITIVE_INFINITY, index });
            } catch { signal.throwIfAborted(); warnings.add(`Some model attempts for ${agent.label} cannot be read.`); }
          }
        }
      }
    }
  } finally { refs.close(); }
  for (let i = 0; i < journal.length; i++) {
    const event = journal[i]!, contextId = event.contextRef ? `context:${event.contextRef.digest}` : undefined;
    if (event.contextRef) {
      try { await addContext(event.agentId, event.contextRef); noteContext(event.contextRef); }
      catch { signal.throwIfAborted(); warnings.add("A journal context is missing or invalid; the event remains available."); }
    }
    const packets = [event];
    if (event.type === "model_delta") {
      while (i + 1 < journal.length) {
        const next = journal[i + 1]!;
        if (next.agentId !== event.agentId || next.runId !== event.runId || next.type !== event.type || next.kind !== event.kind
          || next.responseId !== event.responseId || next.contextRef?.digest !== event.contextRef?.digest || next.sequence !== packets.at(-1)!.sequence + 1) break;
        packets.push(next); i++;
      }
    }
    const finish = event.type === "tool_execution_start" ? journal.find(e => e.agentId === event.agentId && e.runId === event.runId
      && e.type === "tool_execution_end" && e.callId === event.callId && e.sequence > event.sequence && e.contextRef?.digest === event.contextRef?.digest) : undefined;
    const id = `journal:${event.agentId}:${event.runId}:${event.sequence}`;
    let status: unknown;
    if (event.type === "state_changed") {
      try { status = object(await record(event.payloadRef, "TrajectoryEventPayload")).state; }
      catch { signal.throwIfAborted(); warnings.add(`State notification payload unavailable: ${id}`); }
    }
    if (event.stateRef) states.set(id, event.stateRef);
    add({ id, agentId: event.agentId, runId: event.runId, requestExecutionId: event.requestExecutionId,
      streamId: "journal", sequence: event.sequence, turn: event.turn, contextId,
      eventType: event.type, ...(typeof status === "string" ? { status } : {}),
      kind: eventKind(event), label: event.type, timestamp: timestamp(event.recordedAt),
      ...(finish ? { endTime: finish.recordedAt } : packets.length > 1 ? { endTime: packets.at(-1)!.recordedAt } : {}),
    }, async () => {
      const values = await Promise.all(packets.map(p => record(p.payloadRef, "TrajectoryEventPayload")));
      return { ...object(values[0]), ...event, ...(packets.length > 1 ? { packets: values } : {}) };
    });
    if (event.callId && contextId) {
      const requestId = source.agents.find(a => a.id === event.agentId)?.parentRunId ?? event.requestExecutionId;
      rememberCall(`${event.agentId}:${requestId}:${event.callId}`, contextId, event.agentId);
    }
  }
  for (let i = 0; i < source.events.length; i++) {
    const item = source.events[i]!;
    if (!agentIds.has(item.agentId)) continue;
    const event = object(item.event), step = object(event.step);
    const metadata = object(event.evidence);
    const evidence = metadata.agentId === item.agentId ? metadata : {};
    const contextRef = evidence.contextRef as AgentStateRef | undefined;
    if (contextRef) {
      try { await addContext(item.agentId, contextRef); linkedContexts.add(`context:${contextRef.digest}`); noteContext(contextRef); }
      catch { signal.throwIfAborted(); warnings.add("A Run event context is missing or invalid; the event remains available."); }
    }
    // Chat projections of recorded model/tool events are not a second timeline.
    // Command output, MCP audit and product-side events retain their own entries.
    if (!event.evidence && coveredExecutions.has(`${item.agentId}:${item.runId}`) &&
      !/^(tool\.output|mcp\.|artifact\.|workspace\.|permission\.|run\.failed|run\.cancelled)/.test(String(event.type))) continue;
    let payload: unknown = item.event, endTime = timestamp(evidence.endedAt ?? event.finishedAt);
    if (["assistant.delta", "assistant.thinking.delta", "tool.output"].includes(String(event.type))) {
      const packets = [item];
      while (i + 1 < source.events.length) {
        const next = source.events[i + 1]!, nextEvent = object(next.event);
        if (next.agentId !== item.agentId || next.runId !== item.runId || next.streamId !== item.streamId || nextEvent.type !== event.type || nextEvent.responseId !== event.responseId || nextEvent.toolCallId !== event.toolCallId
          || object(object(nextEvent.evidence).contextRef).digest !== object(evidence.contextRef).digest) break;
        packets.push(next); i++;
      }
      payload = { ...event, packets };
      const lastEvidence = object(object(packets.at(-1)!.event).evidence);
      endTime = timestamp(lastEvidence.endedAt ?? lastEvidence.recordedAt ?? packets.at(-1)!.createdAt);
    }
    const trace = object(event.trace ?? step.toolTrace);
    const callId = String(event.toolCallId ?? trace.id ?? trace.toolCallId ?? step.toolCallId ?? "");
    const scopedCall = `${item.agentId}:${item.runId}:${callId}`;
    const call = calls.has(scopedCall) ? calls.get(scopedCall) : coveredExecutions.has(`${item.agentId}:${item.runId}`) ? undefined : calls.get(callId);
    const legacy = legacyLinks.get(item.id);
    const contextId = contextRef ? `context:${contextRef.digest}` : legacy?.contextId ?? call?.contextId ?? responses.get(`${item.agentId}:${String(event.responseId ?? evidence.responseId)}`);
    if (legacy?.args && event.trace && !trace.args) payload = { ...object(payload), trace: { ...trace, args: legacy.args } };
    if (legacy?.args && event.type === "subagent.step" && !step.args) payload = { ...object(payload), step: { ...step, args: legacy.args } };
    if (contextId && callId) rememberCall(scopedCall, contextId, item.agentId);
    if (contextId && typeof (event.responseId ?? evidence.responseId) === "string") responses.set(`${item.agentId}:${String(event.responseId ?? evidence.responseId)}`, contextId);
    const eventType = event.type === "subagent.step" && step.kind === "tool"
      ? step.status === "running" ? "tool.started" : "tool.completed"
      : event.type === "subagent.step" && step.kind === "system" && /^Turn \d+ started$/.test(String(step.content))
        ? "turn_start" : String(event.type === "agent.record" ? event.name : event.type);
    const id = `event:${item.id}`;
    if (evidence.stateRef) states.set(id, evidence.stateRef as AgentStateRef);
    if (event.type === "tool.started" || (event.type === "subagent.step" && step.kind === "tool" && step.status === "running")) {
      const finish = source.events.find(candidate => {
        const value = object(candidate.event), otherStep = object(value.step), otherTrace = object(value.trace);
        return candidate.agentId === item.agentId && candidate.runId === item.runId
          && object(value.evidence).agentRunId === evidence.agentRunId
          && object(object(value.evidence).contextRef).digest === contextRef?.digest
          && ((value.type === "tool.completed" && otherTrace.id === callId)
            || (value.type === "subagent.step" && otherStep.toolCallId === callId && otherStep.status !== "running"));
      });
      if (finish) endTime = timestamp(object(object(finish.event).evidence).recordedAt ?? finish.createdAt);
    }
    const payloadRef = event.type === "agent.record" ? event.payloadRef as AgentStateRef | undefined : undefined;
    // A model reply's usage is only in its payload. Read it for the index, once
    // per payload; a reply whose payload cannot be read simply carries none.
    if (payloadRef !== undefined && eventType === "model.completed") {
      // The association is per build; only the payload read is per process.
      entryPayloads.set(`event:${item.id}`, payloadRef.digest);
      if (cachedEntryMeta(dataDir, payloadRef.digest) === undefined) {
        try {
          const saved = await store.readRecord(payloadRef);
          rememberMeta(payloadRef, "output", "model.completed", saved.kind === "ModelAction" ? object(saved.value).result : saved.value);
        } catch { signal.throwIfAborted(); cacheEntryMeta(dataDir, payloadRef.digest, {}); }
      }
    }
    const eventCall = object(event.trace ?? event.call ?? event.step);
    const eventCallId = typeof eventCall.id === "string" ? eventCall.id
      : typeof event.toolCallId === "string" ? event.toolCallId
        : typeof step.toolCallId === "string" ? step.toolCallId : undefined;
    const toolKind = eventKind({ ...event, type: eventType });
    const directPreview = toolKind === "tool" || toolKind === "mcp" ? previewOf(toolKind, eventType, payload) : undefined;
    const resultPreview = resultPreviewOf(eventType, payload);
    add({ id, agentId: item.agentId, kind: toolKind,
      eventType, ...(typeof event.state === "string" ? { status: event.state } : {}),
      ...(contextId ? { contextId } : {}),
      ...(eventCallId === undefined || (toolKind !== "tool" && toolKind !== "mcp") ? {} : { callId: eventCallId }),
      ...((resultPreview ?? directPreview) === undefined ? {} : { preview: (resultPreview ?? directPreview)! }),
      ...(resultPreview === undefined ? {} : { resultPreview }),
      label: String(event.toolId ?? trace.name ?? trace.tool ?? step.toolName ?? step.kind ?? eventType), timestamp: timestamp(evidence.recordedAt ?? item.createdAt),
      ...(typeof evidence.turn === "number" ? { turn: evidence.turn } : {}),
      ...(typeof evidence.requestExecutionId === "string" ? { requestExecutionId: evidence.requestExecutionId } : {}),
      ...(endTime ? { endTime } : {}), runId: typeof evidence.agentRunId === "string" ? evidence.agentRunId : item.runId,
      streamId: item.streamId ?? "events", sequence: item.sequence }, async () => {
        if (event.type !== "agent.record" || !event.payloadRef) return payload;
        const saved = await store.readRecord(event.payloadRef as AgentStateRef);
        if (saved.kind !== "AgentEventPayload" && !(event.name === "model.completed" && saved.kind === "ModelAction")) throw new Error("Unexpected event payload kind");
        return { ...object(saved.kind === "ModelAction" ? object(saved.value).result : saved.value), ...event, type: eventType };
      });
  }
  // Every recorded request, in the order its Agent made it. A request is a
  // context snapshot; several entries and events can point at the same one.
  const orderedIds = [...contexts.keys()].sort((left, right) => {
    const a = contextOrder.get(left), b = contextOrder.get(right);
    return compareKey(a?.key ?? [], b?.key ?? [])
      || (a?.insertion ?? 0) - (b?.insertion ?? 0)
      || left.localeCompare(right);
  });
  const requests: TrajectoryRequestRef[] = orderedIds.map((id) => {
    const context = contexts.get(id)!;
    return {
      id, agentId: context.agentId,
      ...(Number.isFinite(context.assembly.turn) ? { turn: context.assembly.turn } : {}),
      ...(context.runId === undefined ? {} : { runId: context.runId }),
      ...(context.requestId === undefined ? {} : { requestExecutionId: context.requestId }),
    };
  });
  const inputs = new Map<string, Promise<TrajectoryModelInput | undefined>>();
  /** The exact input sent for one request, redacted. What was recorded is returned as-is; nothing is inferred. */
  const modelInput = (id: string): Promise<TrajectoryModelInput | undefined> => {
    const cached = inputs.get(id);
    if (cached !== undefined) return cached;
    const pending = (async () => {
      const context = contexts.get(id);
      if (context === undefined) return undefined;
      signal.throwIfAborted();
      const snapshot = object(await record(context.assembly.modelContext, "ModelContextSnapshot"));
      const trace = object(context.assembly.trace);
      // Producers record the rendered context as `renderedContext`; older
      // records used `rendered`. Accept both, as the system-prompt reader does.
      const rendered = object(trace.renderedContext ?? trace.rendered);
      const compaction = object(rendered.compaction);
      return {
        input: redact(snapshot.input),
        ...(snapshot.config === undefined ? {} : { config: redact(snapshot.config) }),
        ...(Object.keys(compaction).length === 0 ? {} : { compaction }),
      };
    })();
    inputs.set(id, pending);
    return pending;
  };
  // Attach what the payloads carried. An entry without a remembered payload
  // keeps no preview or usage, and the client shows a dash for it. Committed
  // step actions carry no event timestamp and live with the untimed records.
  for (const entry of [...entries, ...historicalEntries]) {
    if (entry.kind !== "output" && entry.kind !== "tool" && entry.kind !== "mcp" && entry.kind !== "thinking") continue;
    const payloadDigest = entryPayloads.get(entry.id);
    const meta = payloadDigest === undefined ? undefined : cachedEntryMeta(dataDir, payloadDigest);
    if (meta?.preview !== undefined) entry.preview = meta.preview;
    if (meta?.usage !== undefined && entry.eventType === "model.completed") entry.usage = meta.usage;
  }
  const ordered = orderEvents(entries);
  // Assign element by element: spreading `ordered` into `splice` passes one
  // argument per entry, and V8 refuses that call once a long Session has more
  // entries than the argument limit (200k recorded Run events is enough), which
  // turned the whole trajectory read into a RangeError (#1063).
  entries.length = 0;
  for (const entry of ordered) entries.push(entry);
  // Context snapshots referenced by events are details, not standalone markers.
  const history = historicalEntries.filter(e => !(e.contextId && linkedContexts.has(e.contextId) && (e.id.startsWith("before:") || e.id.startsWith("context:"))));
  if (history.length) warnings.add("Some invocation records have no reliable event timestamp. They remain inspectable with their invocation, but have no wall-clock position.");
  if (source.events.length && !contexts.size) warnings.add("No recorded model contexts are available for this Session.");
  const index: TrajectoryIndex = { schemaVersion: 1, sessionId: source.sessionId, capturedAt: new Date().toISOString(), agents: source.agents, entries, untimedEntries: history, historicalEntries: history, warnings: [...warnings] };
  const byId = new Map([...entries, ...history].map(entry => [entry.id, entry]));
  // Reuse immutable projections for adjacent events, without pinning every
  // context/state of a long research run in a viewer or size preview.
  const projections = new Map<string, { bytes: number; value: Promise<unknown> }>();
  const projectionBudget = 32 * 1024 * 1024;
  let projectionBytes = 0;
  function projection<T>(key: string, bytes: number, load: () => Promise<T>): Promise<T> {
    const cached = projections.get(key);
    if (cached) {
      projections.delete(key); projections.set(key, cached);
      return cached.value as Promise<T>;
    }
    const value = load();
    if (bytes <= projectionBudget) {
      while (projections.size && (projectionBytes + bytes > projectionBudget || projections.size >= 128)) {
        const oldest = projections.keys().next().value!;
        projectionBytes -= projections.get(oldest)!.bytes; projections.delete(oldest);
      }
      const cached = { bytes, value }; projections.set(key, cached); projectionBytes += bytes;
      void value.catch(() => {
        if (projections.get(key) === cached) { projections.delete(key); projectionBytes -= bytes; }
      });
    }
    return value;
  }
  const stateProjection = (ref: AgentStateRef) => projection(
    `state:${JSON.stringify([ref.pool, ref.digest, ref.size, ref.mediaType])}`, ref.size,
    async () => redact(await record(ref, "AgentStateSnapshot")));
  async function detail(id: string): Promise<TrajectoryDetail | undefined> {
    signal.throwIfAborted();
    const entry = byId.get(id), load = loaders.get(id);
    if (!entry || !load) return undefined;
    const state = states.get(id);
    const result: TrajectoryDetail = { entry, value: state && entry.kind === "state" ? await stateProjection(state) : redact(await load()) };
    if (entry.kind === "mcp" && object(result.value).type === "mcp.invocation") {
      const invocation = object(result.value), payloads: Record<string, unknown> = {};
      for (const key of ["request", "rawResponse", "normalizedResult"]) {
        const hash = object(invocation[key]).hash;
        if (typeof hash !== "string") continue;
        try {
          const bytes = await new CasStore(dataDir).read(hash);
          let value: unknown = bytes.toString("utf8");
          try { value = JSON.parse(value as string); } catch { /* non-JSON audit content */ }
          payloads[key] = redact(value);
        } catch { signal.throwIfAborted(); payloads[key] = { unavailable: "Audit payload missing or invalid" }; }
      }
      result.value = { ...invocation, payloads };
    }
    const context = entry.contextId ? contexts.get(entry.contextId) : undefined;
    if (context) {
      const projected = await projection(`context:${entry.contextId}`, context.ref.size + context.assembly.modelContext.size + context.assembly.state.size, async () => {
        const input = redact(object(await record(context.assembly.modelContext, "ModelContextSnapshot")).input);
        const assembly = redact(await record(context.ref, "ContextAssemblyRecord"));
        return { input, assembly, state: await stateProjection(context.assembly.state), blocks: contextBlocks(input, assembly) };
      });
      // Event-specific state overrides own their container, never the cached one.
      result.context = { ...projected };
    }
    if (state) {
      const snapshot = await stateProjection(state);
      if (owner(object(snapshot).agentId) !== entry.agentId) throw new Error("State ownership mismatch");
      if (result.context) result.context.state = snapshot;
      if (entry.kind === "state") result.value = snapshot;
    }
    return result;
  }
  async function* exportRecords() {
    yield JSON.stringify({ type: "trajectory", ...index }) + "\n";
    for (const entry of [...entries, ...history]) {
      signal.throwIfAborted();
      // Each line is self-contained; an interrupted HTTP transfer lacks the final completion marker.
      yield JSON.stringify({ type: "entry", ...await detail(entry.id) }) + "\n";
    }
    yield JSON.stringify({ type: "complete", entries: entries.length + history.length, capturedAt: index.capturedAt }) + "\n";
  }
  return { index, detail, exportRecords, requests, modelInput };
}

/** Merge stream heads by wall time without reversing a producer's sequence. */
export function orderEvents(entries: TrajectoryEntry[]): TrajectoryEntry[] {
  const streams = new Map<string, TrajectoryEntry[]>();
  for (const entry of entries) {
    const key = `${entry.agentId}:${entry.runId}:${entry.streamId ?? entry.id}`;
    const stream = streams.get(key) ?? []; stream.push(entry); streams.set(key, stream);
  }
  const queues = [...streams.values()].map(items => items.sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)));
  const positions = queues.map(() => 0), result: TrajectoryEntry[] = [];
  while (result.length < entries.length) {
    let best = -1;
    for (let i = 0; i < queues.length; i++) {
      const next = queues[i]![positions[i]!];
      if (next && (best < 0 || next.timestamp! < queues[best]![positions[best]!]!.timestamp!)) best = i;
    }
    result.push(queues[best]![positions[best]!]!); positions[best]!++;
  }
  return result;
}
