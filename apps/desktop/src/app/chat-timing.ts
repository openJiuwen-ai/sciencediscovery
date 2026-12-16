// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd.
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

import type { RunStreamEvent } from "../api/types.js";
import { CHAT_TIMING_STORAGE_KEY, readStoredFlag } from "../state/storage.js";

/**
 * Coarse timing of one chat turn in this window: from the press that sent it
 * to the frame that shows its answer.
 *
 * This is the front end's half of the service's `chat.timing` probes
 * (`services/api/src/agent-run/chat-timing.ts`). Those start when the message
 * request enters the service and end when the run completes, so they cannot
 * see what the reader waits through on either side of that: the account
 * refresh and the Session creation before the request leaves, the time the
 * first token takes to reach the screen, and the re-read that follows the
 * answer.
 *
 * Off unless the desktop storage flag `CHAT_TIMING_STORAGE_KEY` is "1" — the
 * counterpart of the service's `SCIENCE_AGENT_TRACE_CHAT_TIMING`. Off,
 * `startChatTiming` returns `undefined` and every mark is one skipped optional
 * call, so the send path does the work it did before.
 *
 * Each phase writes one `[chat.timing]` line to the console, with the fields
 * the service's lines carry where the meaning is the same (`phase`, `ms`,
 * `runId`, `sessionId`), and a mark on the performance timeline, so a DevTools
 * recording shows each phase beside the main-thread work around it. `ms`
 * counts from the previous line of the same turn and `sincePressMs` from the
 * press, so the lines of a turn form a gapless timeline. No message text is
 * recorded: phase names, durations and ids only.
 */

/** One record, as the console line carries it. */
export interface ChatTimingLine {
  /** Wall-clock epoch milliseconds, for placing the record beside the service's own log. */
  at: number;
  /** Milliseconds since the previous record of this turn. */
  ms: number;
  phase: string;
  /** Milliseconds since the press that sent the message. */
  sincePressMs: number;
  /** Counts sends since the page loaded. The run id is unknown until
   *  `run.queued`, so this is what groups a turn's earlier records. */
  seq: number;
  runId?: string;
  sessionId?: string;
  [field: string]: unknown;
}

/** The timing of one turn. `mark` records every call; `once` records each
 *  identity once, and `paint` records each phase once. Disposal is idempotent. */
export interface ChatTiming {
  /** Record a phase now. A `runId` or `sessionId` given here is repeated on
   *  the turn's later records. */
  mark(phase: string, fields?: Record<string, unknown>): void;
  /** `mark` once per key (the phase by default); a response id can distinguish model turns. */
  once(phase: string, fields?: Record<string, unknown>, key?: string): void;
  /**
   * Record a phase in the first frame after the DOM change that shows it has
   * been committed — once `committed` has reported that commit.
   *
   * The event that carries the text is not when the reader sees it: the fold,
   * React's render and the browser's layout and paint come between. Asking
   * here and recording at the frame is what measures them.
   */
  paint(phase: string): void;
  /**
   * Report that the state the `paint` phases wait on has been committed to
   * the DOM. Called after every commit of the run state, since which one
   * carries the text is not known in advance.
   */
  committed(): void;
  /** Stop recording and discard pending frames when this turn leaves the view. */
  dispose(): void;
}

export interface ChatTimingOptions {
  /** Overrides the stored switch. */
  enabled?: boolean;
  /** A monotonic clock, in milliseconds. */
  now?: () => number;
  /** Runs before the next frame is painted; optionally returns a cancellation callback. */
  frame?: (callback: () => void) => void | (() => void);
  emit?: (line: ChatTimingLine) => void;
}

let sends = 0;

const round = (ms: number): number => Math.round(ms * 10) / 10;

function switchedOn(): boolean {
  // The same guard the other stored preferences use: this module also runs
  // where there is no storage at all.
  if (typeof localStorage === "undefined") return false;
  return readStoredFlag(localStorage, CHAT_TIMING_STORAGE_KEY);
}

function nextFrame(callback: () => void): void | (() => void) {
  // No animation frames means nothing is painted either — a hidden window, or
  // a host without a display. The phase is then left unrecorded rather than
  // timed as if it had been painted at once.
  const frame = globalThis.requestAnimationFrame;
  if (typeof frame === "function") {
    const id = frame(() => callback());
    return () => globalThis.cancelAnimationFrame?.(id);
  }
}

function writeLine(line: ChatTimingLine): void {
  if (typeof performance.mark === "function") performance.mark(`chat-timing ${line.phase}`);
  console.info(`[chat.timing] ${JSON.stringify(line)}`);
}

/** Start the clock for a send, or return `undefined` when timing is off. */
export function startChatTiming(options: ChatTimingOptions = {}): ChatTiming | undefined {
  if (!(options.enabled ?? switchedOn())) return undefined;
  const now = options.now ?? (() => performance.now());
  const frame = options.frame ?? nextFrame;
  const emit = options.emit ?? writeLine;
  sends += 1;
  const seq = sends;
  const pressedMs = now();
  let lastMs = pressedMs;
  const known: { runId?: string; sessionId?: string } = {};
  const named = new Set<string>();
  let waitingForCommit: string[] = [];
  let waitingForFrame: string[] = [];
  let framePending = false;
  let disposed = false;
  let cancelFrame: void | (() => void);

  const record = (phase: string, fields?: Record<string, unknown>): void => {
    if (disposed) return;
    const time = now();
    if (typeof fields?.runId === "string") known.runId = fields.runId;
    if (typeof fields?.sessionId === "string") known.sessionId = fields.sessionId;
    emit({
      at: Date.now(),
      ms: round(time - lastMs),
      phase,
      sincePressMs: round(time - pressedMs),
      seq,
      ...known,
      ...fields,
    });
    lastMs = time;
  };

  return {
    mark: record,
    once(phase, fields, key = phase) {
      if (disposed || named.has(key)) return;
      named.add(key);
      record(phase, fields);
    },
    paint(phase) {
      if (disposed || named.has(phase)) return;
      named.add(phase);
      waitingForCommit.push(phase);
    },
    committed() {
      if (disposed || waitingForCommit.length === 0) return;
      waitingForFrame.push(...waitingForCommit);
      waitingForCommit = [];
      if (framePending) return;
      framePending = true;
      cancelFrame = frame(() => {
        framePending = false;
        cancelFrame = undefined;
        if (disposed) return;
        for (const phase of waitingForFrame.splice(0)) record(phase);
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      waitingForCommit = [];
      waitingForFrame = [];
      cancelFrame?.();
      cancelFrame = undefined;
    },
  };
}

/**
 * The phases one run event marks: the events that announce a change of the
 * run itself, by their own names, and the first of each kind of model output,
 * which is what the reader is waiting for.
 *
 * Each is recorded once. A stream can deliver an event twice — a replay, or a
 * frame the server wrote again — and a second copy must neither reopen a
 * phase nor add a near-zero line to the turn's timeline.
 */
export function timeRunEvent(timing: ChatTiming, event: RunStreamEvent | null): void {
  if (event === null) return;
  switch (event.type) {
    case "run.queued":
      timing.once(event.type, { runId: event.run.id });
      break;
    case "run.started":
    case "run.failed":
    case "run.cancelled":
      timing.once(event.type);
      break;
    case "run.completed":
      timing.once(event.type);
      timing.paint("completed_paint");
      break;
    case "assistant.response.settled":
      // The service sends a response's last text ahead of this event, so the
      // response is complete on the wire when it arrives. A turn interrupted
      // by tool calls has several responses; the last of them ends the reply.
      timing.once("reply_end", { responseId: event.responseId, turn: event.turn },
        JSON.stringify([event.type, event.responseId, event.turn]));
      break;
    case "assistant.thinking.delta":
    case "assistant.thinking.snapshot":
      // A snapshot replaces the text so far; an empty one shows nothing yet.
      if ("content" in event && event.content === "") break;
      timing.once("first_thinking");
      break;
    case "assistant.delta":
    case "assistant.snapshot":
      if ("content" in event && event.content === "") break;
      timing.once("first_text");
      timing.paint("first_text_paint");
      break;
    default:
      break;
  }
}
