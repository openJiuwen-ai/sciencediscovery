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

/** The panel's retry policy for a dropped evolve event stream, kept pure so
 *  the limits are testable without a browser or timers. */

/** A dropped stream is reopened at most this many times. The server replays
 *  the log, so one resume folds only what the panel missed. */
export const RESUME_ATTEMPTS = 3;

/** Between resumes after a failure: long enough for a restarting server to
 *  listen again. A stream that closed cleanly has nothing to wait for. */
export const RESUME_DELAY_MS = 2_000;

export type StreamOutcome =
  | { kind: "closed"; received: number }
  | { kind: "failed"; reason: string };

export type ResumeDecision =
  | { kind: "done" }
  | { kind: "resume"; resumes: number; delayMs: number }
  | { kind: "error"; message: string };

/**
 * Decide what to do after one subscription ends.
 *
 * A close that delivered no record is the server saying the log is complete,
 * not a dropped connection: it is never retried. A clean close that did deliver
 * records is resumed immediately, because the server replays from the cursor. A
 * failure is resumed after `RESUME_DELAY_MS`. Once the attempts are spent, a
 * failure becomes the panel's error; a clean close simply stops.
 */
export function decideResume(outcome: StreamOutcome, resumes: number): ResumeDecision {
  if (outcome.kind === "closed" && outcome.received === 0) return { kind: "done" };
  if (resumes >= RESUME_ATTEMPTS) {
    return outcome.kind === "failed" ? { kind: "error", message: outcome.reason } : { kind: "done" };
  }
  return {
    kind: "resume",
    resumes: resumes + 1,
    delayMs: outcome.kind === "failed" ? RESUME_DELAY_MS : 0,
  };
}
