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
 * The main agent's final reply, kept apart from the accumulated assistant text.
 *
 * `assistantText` in `runs/index.ts` concatenates every model turn of a run and
 * is what the transcript and the prompt manifest display. A scorer needs
 * something narrower: the text of the *last* model turn only, so that
 * "suggest A → call a tool → choose B" reports B and never A or the tool's
 * output. This tracker maintains that second value in parallel; nothing here
 * reads or writes `assistantText`.
 *
 * A turn ends when the next one begins (the executors emit `turn_start` for
 * each new model turn and no separate "turn ended" event), or when the run
 * ends. The last turn's text is the reply. When the last turn produced no text
 * the reply is `null`, and it does *not* fall back to an earlier turn: an
 * earlier turn that was followed by more work is an intermediate reply, which
 * is exactly what a consumer must not be handed as the final answer.
 */

import type { RunFinalReply } from "@sciencediscovery/schema";

export interface FinalReplySnapshot {
  /** The text accumulated for the turn currently in progress. */
  currentTurnText: string;
  /** The reply of the most recent turn that has been settled. */
  finalReply: RunFinalReply | null;
  /** Whether the turn currently in progress has hit its token limit. */
  currentTurnTruncated: boolean;
  /** Whether the most recently settled turn hit its token limit. */
  finalReplyTruncated: boolean;
  /** The 1-based number of the turn currently in progress; 0 before the first. */
  turn: number;
}

export function createFinalReplyTracker(): FinalReplySnapshot {
  return {
    currentTurnText: "",
    currentTurnTruncated: false,
    finalReply: null,
    finalReplyTruncated: false,
    turn: 0,
  };
}

/**
 * A new model turn is starting: settle the turn that just ended, then open
 * the next one. `turn` is the 1-based number of the turn that is starting.
 */
export function beginTurn(state: FinalReplySnapshot, turn: number): void {
  state.finalReply = settleTurnText(state.currentTurnText, state.turn);
  state.finalReplyTruncated = state.currentTurnTruncated;
  state.currentTurnText = "";
  state.currentTurnTruncated = false;
  state.turn = turn;
}

/** The model produced a piece of text for the turn in progress. */
export function appendTurnText(state: FinalReplySnapshot, delta: string): void {
  state.currentTurnText += delta;
}

/** The turn in progress was cut off at its token limit. */
export function markTurnTruncated(state: FinalReplySnapshot): void {
  state.currentTurnTruncated = true;
}

/**
 * Discard the reply of the turn in progress without settling it. Used when the
 * run is rewound for another attempt (a rejected completion, for example): the
 * text that was produced is no longer the answer to anything.
 */
export function resetCurrentTurn(state: FinalReplySnapshot): void {
  state.currentTurnText = "";
  state.currentTurnTruncated = false;
}

/**
 * The reply the run ended on. The turn in progress has not been settled by a
 * following `turn_start`, so its text is read directly; it is the last turn.
 * Returns `null` when that turn produced no text.
 */
export function resolveFinalReply(state: FinalReplySnapshot): RunFinalReply | null {
  const text = state.currentTurnText.trim();
  return text ? { text, turn: state.turn } : null;
}

/** Whether the reply the run ended on was cut off at its token limit. */
export function finalReplyTruncated(state: FinalReplySnapshot): boolean {
  return state.currentTurnTruncated;
}

/**
 * The `stopReason` of a run that reached `run.completed`.
 *
 * "no answer" wins over "truncated" when both apply: a model that spent its
 * whole allowance on hidden reasoning produced nothing a scorer can grade, and
 * calling that a truncated answer would invite a grade for text that does not
 * exist.
 */
export function completedStopReason(state: FinalReplySnapshot): "completed" | "no_answer" | "token_truncated" {
  if (!resolveFinalReply(state)) return "no_answer";
  return finalReplyTruncated(state) ? "token_truncated" : "completed";
}

function settleTurnText(text: string, turn: number): RunFinalReply | null {
  const trimmed = text.trim();
  return trimmed ? { text: trimmed, turn } : null;
}
