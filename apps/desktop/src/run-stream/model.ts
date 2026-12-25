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

import type {
  ModelInputMetrics,
  ChatMessage,
  ClientTurnOrigin,
  ComposerReference,
  PermissionAction,
  PermissionRequest,
  PlanSnapshot,
  SessionRunBlockedReason,
  SessionRunEndedOn,
  SessionRunStatus,
  Subagent,
  ToolTrace,
  WorkspaceFile,
} from "../api/types.js";

/** Frames whose stored age is at most this are still considered live. The
 *  server writes `age:` at frame-write time; a live frame is normally a few
 *  milliseconds old, while a replay of an old record is minutes old. */
export const LIVE_PROGRESS_AGE_MS = 5_000;

/** Whether a progress frame is live rather than a replay of an old record.
 *  A missing age is a live frame from a writer that did not send one. */
export function isLiveProgressAge(ageMs: number | undefined): boolean {
  return ageMs === undefined || ageMs <= LIVE_PROGRESS_AGE_MS;
}

/** The lead Agent's plan-store id.
 *
 *  The service creates the main run's plan store as `"main"` and a subagent's
 *  under `"subagent:<id>"`; both publish `plan.updated` on the same run stream.
 *  The live fold line describes the run itself, so only the lead snapshot may
 *  become its plan stage. `apps/web` already relies on the same id. */
export const LEAD_AGENT_ID = "main";

/** One model invoke attempt's visible text. A turn can hold several: the model
 *  may be re-invoked after a tool call, and each attempt gets its own
 *  `responseId` so an audit event landing between them cannot merge the two. */
export interface AssistantResponse {
  content: string;
  responseId?: string;
  settled: boolean;
  /** The server sent a *partial* snapshot: the text shown is not all of it. */
  truncated: boolean;
}

/**
 * One tool the model called, and where it happened in the answer.
 *
 * `after` is the index of the `responses` entry this call follows, with `-1`
 * for "before the first one". It is recorded at `tool.started` time as
 * `responses.length - 1`, which is exactly "between the model's i-th output and
 * its (i+1)-th" — the shape of an agent loop. Keeping the tools beside the
 * responses rather than merging both into one `steps` list avoids rewriting
 * every text path, which is the only reason the two are separate arrays.
 *
 * The tool's *output* is deliberately not here: it lives in a per-call
 * substream and is fetched by the card when it is opened, so the run state
 * never holds a result that only one card will ever show.
 */
export interface AssistantTool {
  after: number;
  id: string;
  trace: ToolTrace;
}

/**
 * One delegated subagent, and where it was started in the answer.
 *
 * `after` works exactly like `AssistantTool.after`: it names the response the
 * coordinator had just finished when it delegated. The whole Subagent lives
 * here, not a reference, because the transcript is the only reader and a live
 * update has to redraw the line it already sits on.
 */
export interface AssistantSubagent {
  after: number;
  subagent: Subagent;
}

/** Everything produced between two user messages. */
export interface AssistantTurn {
  turn: number;
  thinking: string;
  thinkingTruncated: boolean;
  responses: AssistantResponse[];
  tools: AssistantTool[];
  subagents: AssistantSubagent[];
}

/**
 * An authorization request the run raised, keyed by `request.id`.
 *
 * Keyed rather than appended because the same request arrives twice — once as
 * `permission.required` and again, decided, as `permission.resolved` — and a
 * reconnect can redeliver either.
 */
export interface PermissionEntry {
  request: PermissionRequest;
}

/**
 * One action an approval mode auto-approved for an execution.
 *
 * Always Allow publishes sandbox egress (hosts/purpose); Auto publishes the
 * read-only decision with its action and reason. Keyed by authorization id, so
 * the live event and its replay keep one entry.
 */
export interface AutoAuthorizedAction {
  action?: PermissionAction;
  agentId: string;
  authorizationId: string;
  /** The command or arguments the policy examined, when the source recorded them. */
  command?: string;
  executionId: string;
  hosts?: string[];
  purpose?: string;
  reason?: string;
  resource?: string;
  runnerId?: string;
}

/** One model-client boundary measurement persisted as `model.input`. */
export type ModelInputObservation = {
  agentId: string;
  metrics: ModelInputMetrics;
};

/** One unrecognised run-stream event type, aggregated for the status strip. */
export interface UnknownEventKind {
  /** Normalized event type name, bounded so a malformed frame cannot bloat the UI. */
  type: string;
  count: number;
  /** Stream sequence of the first and latest occurrence, when the frame carried one. */
  firstSequence?: number;
  lastSequence?: number;
}

/**
 * The live half of the transcript, rebuilt from the event stream.
 *
 * It is deliberately separate from the persisted `ChatMessage[]`: only the
 * assistant's final text is stored (`ChatMessage` has no thinking field), so a
 * reload shows正文 from the session and has to replay this run's events to get
 * the thinking back. The two are merged at render time.
 */
export interface RunStreamState {
  cancelledReason?: string;
  /** Why the run is parked in `blocked`: a permission or configuration wait
   *  plus the request that resolves it. Absent when the run is not blocked and
   *  on records written before the server persisted the reason. */
  blockedReason?: SessionRunBlockedReason;
  /** The authorization wait that ended this run, when one did (#1765).
   *
   * The counterpart to `blockedReason`: that one is live and disappears with
   * the wait, this one is kept afterwards so a turn that failed because nobody
   * answered can still say which question it was. Absent when the run ended for
   * any other reason, and on records written before the field existed. */
  endedOn?: SessionRunEndedOn;
  /** The automatic preamble continuation also stopped on a preamble. Recorded
   *  so a reader can tell the one continuation did not finish the task. */
  continuationStalled?: boolean;
  /** How many automatic preamble continuations this run performed (max 1).
   *  The transcript draws one visible line when this is non-zero. */
  continuedTurns?: number;
  /** Number of earlier events the server could not replay. Non-zero means the
   *  transcript below is genuinely incomplete and must say so. */
  droppedEvents: number;
  error?: { code?: string; message: string; timeout?: ChatMessage["timeout"] };
  /** `run.completed.message.content` — the persisted answer, which outranks
   *  anything assembled from deltas. */
  finalContent?: string;
  /**
   * The server's effective no-progress bound for this run (#1630).
   *
   * Published on `run.started`, where `0` means the bound is disabled and an
   * absent value means the record predates the field. The live transcript uses
   * it as the real "expected" side of elapsed-vs-expected; it never turns it
   * into an ETA or a percentage.
   */
  idleTimeoutMs?: number;
  /**
   * Whether the server has paused the run's no-progress idle deadline while it
   * waits on something outside the run (#1630). The quiet-time note is hidden
   * while this is true so a paused budget is never shown as overdue.
   */
  idleDeadlinePaused?: boolean;
  /**
   * When this client last received a real progress event for the live run.
   *
   * Deliberately not set by `reduceRunStream`: a replay would then claim the
   * moment of replay as progress. `use-workspace` stamps it only on the live
   * stream, and only for events that report model/tool work rather than a
   * status or title refresh.
   */
  lastProgressAt?: number;
  /**
   * Whether the last progress frame was live rather than replayed.
   *
   * A reopen replays the main stream but not tool/subagent substreams, so all
   * it can show for a still-working tool is the old `tool.started` frame. The
   * parent-budget note must wait for a genuinely live frame before it claims a
   * quiet tool is overdue. Absent means the record predates the field.
   */
  lastProgressWasLive?: boolean;
  /**
   * The newest `plan.updated` snapshot for the run's lead Agent. Its
   * in-progress item is one of the real stages the live line can name (#1630).
   * A subagent's plan snapshot shares the stream but never becomes this.
   */
  plan?: PlanSnapshot;
  /**
   * The newest model turn the server announced with `agent.phase` (#1630).
   *
   * The reducer keeps it so a model-only stretch can say 第 N 轮 instead of
   * repeating the same planning sentence for the whole run.
   */
  phaseTurn?: number;
  /**
   * When the run ended, and when it began — epoch milliseconds, taken from the
   * `SessionRun` snapshots the `run.queued` and `run.status` events carry. Their
   * difference is the "用时 …" the folded transcript line reports. Absent while
   * a run is still going, and absent for records old enough to predate the
   * fields.
   */
  finishedAt?: number;
  /**
   * How many searches this stream has announced (`evolve_run.created`).
   *
   * The search is designed in the conversation and then starts on the server,
   * so the run list changes without any client request — and the list is only
   * polled while something is running, which cannot be true yet. This counter
   * is the event the app watches to re-read the list once, immediately, rather
   * than waiting for the next poll or a manual refresh.
   */
  evolveRunsCreated: number;
  /**
   * How many Idea Tree researches this stream has announced
   * (`idea_research.created`).
   *
   * Same situation as `evolveRunsCreated`, and worse without it: the research is
   * created by the agent while the turn runs, and the desktop re-reads its list
   * only while the command that asked for it is still waiting — a real model
   * spends minutes on preparation first, so that window can be over before the
   * research exists and the card would never appear. Counting the event is what
   * makes the app re-read the list the moment the research starts, however long
   * the agent took to get there.
   */
  ideaResearchesCreated: number;
  /**
   * The workspace listing a terminal `run.cancelled` / `run.failed` carried.
   *
   * A model declares artifacts at the end of its turn; a run stopped or failed
   * before that call leaves its files in the workspace with nothing in the
   * transcript saying so. The event reports the same list `run.completed`
   * carries, and the status line offers to publish one of them — never
   * automatically, because that would publish intermediates the model never
   * meant to deliver.
   */
  terminalFiles?: WorkspaceFile[];
  /** Largest replay cursor seen, for `?after=` on a reconnect. */
  lastSequence?: number;
  /** Connector diagnostics reported when a run starts with degraded sources. */
  mcpReadiness: string[];
  modelName?: string;
  /** Every sandbox network grant Full access auto-approved, oldest first. */
  autoAuthorizedActions: AutoAuthorizedAction[];
  /** Every authorization request this run raised, oldest first. */
  permissions: PermissionEntry[];
  /**
   * The aliases this run's answer cites, as the server back-filled them onto
   * the persisted message (`run.completed.message.references`).
   *
   * A finished answer is drawn from the run's own text, not from the stored
   * `ChatMessage`, so without this the `[artifact1]` tokens in a live or
   * replayed transcript would stay plain text while the same body in the
   * report preview shows chips. Absent while the run is going (the aliases are
   * back-filled at completion) and on records written before the back-fill.
   */
  references?: ComposerReference[];
  /**
   * Text that arrived before the frame naming its turn, keyed by `responseId`.
   *
   * A delta or snapshot can precede its `assistant.response.started` — the
   * stream drops a frame it cannot read and older records omit some — and until
   * that frame arrives nothing says which turn the text answers. Keeping it
   * here rather than in the newest turn is what stops a later turn's answer
   * from being drawn under the turn before it; `closeRunStream` places anything
   * left over so a stream that never names it still shows the text.
   */
  pendingResponses: Record<string, AssistantResponse>;
  /** The question this run answers, from the `SessionRun` snapshot its
   *  `run.queued` / `run.status` events carry. The transcript's own row for it
   *  arrives only when the server persists the message, which for a run that
   *  sat queued behind another one is *after* the scheduler starts it — the
   *  reader who pressed send saw the sentence leave the composer, and this
   *  is what keeps it visible in the transcript from the moment its turn
   *  begins rather than from the moment the answer lands. */
  prompt?: string;
  /** The structured context references the prompt above was sent with, as
   *  the run snapshot carries them. The leading row draws these chips before
   *  the server persists the message; the persisted message takes over once
   *  it exists. */
  promptReferences?: ComposerReference[];
  /** The client's own automatic continuation that sent this run, when nobody
   *  typed the `prompt`. The leading row above draws the question as the
   *  reader's own; a continuation has to wait for its marked message instead of
   *  impersonating the reader while the turn is only queued. */
  clientOrigin?: ClientTurnOrigin;
  /** The persisted message the question became, as the run's own snapshot
   *  names it. While absent the question has no row of its own in the
   *  transcript, so the `prompt` above is drawn as the leading user row;
   *  once the server has written the message this is what lets that row be
   *  dropped without the turn ever appearing twice. */
  userMessageId?: string;
  runId?: string;
  startedAt?: number;
  status?: SessionRunStatus;
  /** True once a terminal `run.status` arrived, or the stream ended. */
  terminal: boolean;
  turns: AssistantTurn[];
  /** Model-input measurements (`model.input`), oldest first — folded so they are not unknown; not rendered in the transcript. */
  modelInputs: ModelInputObservation[];
  /** Events this version does not render, counted rather than swallowed. */
  unknownEvents: number;
  /** Unrecognised events grouped by type, in first-seen order (bounded). */
  unknownEventKinds: UnknownEventKind[];
}

export function emptyRunStream(): RunStreamState {
  return {
    autoAuthorizedActions: [],
    continuedTurns: 0,
    droppedEvents: 0,
    evolveRunsCreated: 0,
    mcpReadiness: [],
    ideaResearchesCreated: 0,
    pendingResponses: {},
    permissions: [],
    terminal: false,
    modelInputs: [],
    turns: [],
    unknownEvents: 0,
    unknownEventKinds: [],
  };
}

const TERMINAL_STATUSES: readonly SessionRunStatus[] = [
  "cancelled",
  "completed",
  "failed",
  "interrupted",
];

/** The server closes the `messages` response on exactly this condition, so a
 *  client that decides "done" any other way hangs on cancelled and interrupted
 *  runs. */
export function isTerminalRunStatus(status: SessionRunStatus | undefined): boolean {
  return status !== undefined && TERMINAL_STATUSES.includes(status);
}

/**
 * Split the thinking stream into the step list the UI shows.
 *
 * The wire format has no step boundaries — `assistant.thinking.delta` is one
 * undivided character stream — so a blank line is the only break the model
 * ever emits deliberately. Paragraphing on it is an approximation, and a
 * single paragraph simply reads as one step.
 */
export function thinkingSteps(text: string): string[] {
  return text
    .split(/\n\s*\n/u)
    .map((step) => step.trim())
    .filter((step) => step !== "");
}

/**
 * Whether the reconstructed run has an answer body worth showing.
 *
 * This is what decides if the persisted assistant message is hidden: when the
 * stream delivered nothing (a reconnect that found no events, an aborted
 * request), hiding it would leave the turn blank. Thinking does not count — a
 * run that only thought still owes the user its persisted answer.
 */
export function hasVisibleAnswer(state: RunStreamState): boolean {
  if ((state.finalContent ?? "").trim() !== "") return true;
  return state.turns.some((turn) => turn.responses.some((response) => response.content.trim() !== ""));
}

/** The turn with this number, or a new one appended in order. */
export function turnFor(state: RunStreamState, turn: number): AssistantTurn {
  const existing = state.turns.find((candidate) => candidate.turn === turn);
  if (existing) return existing;
  return { responses: [], subagents: [], thinking: "", thinkingTruncated: false, tools: [], turn };
}

/**
 * Every subagent this run started, in the order they first appeared.
 *
 * The transcript keeps them on the turn they were delegated from, because
 * that is where the line belongs; the right panel needs one flat list to look
 * one up by id.
 */
export function allSubagents(state: RunStreamState): Subagent[] {
  return state.turns.flatMap((turn) => turn.subagents.map((entry) => entry.subagent));
}

/**
 * Apply an incoming text frame.
 *
 * `snapshot` replaces and `delta` appends. The trap is a truncated snapshot:
 * the server uses one to describe *part* of a long answer, so letting it
 * overwrite a longer buffer would make already-rendered text vanish. The
 * longer buffer wins, and the truncation is recorded instead.
 */
export function mergeText(current: string, next: string, truncated: boolean): string {
  if (truncated && next.length < current.length) return current;
  return next;
}
