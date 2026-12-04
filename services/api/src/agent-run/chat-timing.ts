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

import { performance } from "node:perf_hooks";
import type { LogFields } from "@sciencediscovery/operational-logging";
import { runLog } from "../logging.js";

/**
 * Coarse-grained timing of one chat run's HTTP entry -> run.completed path.
 *
 * Enabled only when `SCIENCE_AGENT_TRACE_CHAT_TIMING=1`. Every phase logs one
 * `chat.timing` line to run.log; `mark*` advances a continuous lap chain so the
 * per-phase `ms` add up to the total, while `span*` records nested model-leg
 * intervals without disturbing that chain. No prompts, answers, tool arguments
 * or credentials are recorded — only phase names and durations.
 */
export type ChatTimingCategory = "code" | "queue" | "model" | "network";

interface ChatTimingEntry {
  entryMs: number;
  lastMs: number;
  sessionId: string;
}

const timings = new Map<string, ChatTimingEntry>();
const MAX_ENTRIES = 1_000;

function enabled(): boolean {
  // Read per call (like SCIENCE_AGENT_TRACE_MODEL_STREAM) so toggling does not
  // need a module reload.
  return process.env.SCIENCE_AGENT_TRACE_CHAT_TIMING === "1";
}

const round = (ms: number): number => Math.round(ms * 10) / 10;

/** Register a run's entry timestamp. `entryMs` lets the caller start the clock before the run row exists. */
export function startChatTiming(runId: string, sessionId: string, entryMs?: number): void {
  if (!enabled()) return;
  if (timings.size >= MAX_ENTRIES) {
    const oldest = timings.keys().next().value;
    if (oldest !== undefined) timings.delete(oldest);
  }
  const start = entryMs ?? performance.now();
  timings.set(runId, { entryMs: start, lastMs: start, sessionId });
}

/** Close the previous lap and log it. Consecutive marks form a gapless timeline. */
export function markChatTiming(runId: string, phase: string, category: ChatTimingCategory, extra?: LogFields): void {
  if (!enabled()) return;
  const entry = timings.get(runId);
  if (!entry) return;
  const now = performance.now();
  const ms = now - entry.lastMs;
  entry.lastMs = now;
  runLog.info("chat.timing", {
    category,
    ms: round(ms),
    phase,
    runId,
    sessionId: entry.sessionId,
    sinceEntryMs: round(now - entry.entryMs),
    ...extra,
  });
}

/** Log a nested interval (e.g. a model leg) without advancing the lap chain. */
export function spanChatTiming(
  runId: string,
  phase: string,
  category: ChatTimingCategory,
  startedMs: number,
  extra?: LogFields,
): void {
  if (!enabled()) return;
  const entry = timings.get(runId);
  if (!entry) return;
  const now = performance.now();
  runLog.info("chat.timing", {
    category,
    ms: round(now - startedMs),
    phase,
    runId,
    sessionId: entry.sessionId,
    sinceEntryMs: round(now - entry.entryMs),
    ...extra,
  });
}

/** Log the end-to-end total and release the entry. */
export function finishChatTiming(runId: string, phase = "completed"): void {
  if (!enabled()) return;
  const entry = timings.get(runId);
  if (!entry) return;
  const now = performance.now();
  runLog.info("chat.timing", {
    category: "total",
    ms: round(now - entry.entryMs),
    phase,
    runId,
    sessionId: entry.sessionId,
    sinceEntryMs: round(now - entry.entryMs),
  });
  timings.delete(runId);
}

/** Idempotent cleanup for cancel/failure paths that never reach a completion. */
export function endChatTiming(runId: string): void {
  timings.delete(runId);
}
