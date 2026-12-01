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
 * What a `pausing` research is waiting for.
 *
 * Pause and end are observed by the engine only between steps, after the model
 * calls it is running have returned. The engine gathers assessor calls and runs
 * candidates concurrently, so more than one call can be in flight; the SSE stream
 * keeps the connection alive with comments but writes no frame during them, so an
 * elapsed value driven by frames would freeze. These helpers keep a local 1 s
 * clock instead and read the activities the engine already reports.
 */

import { useEffect, useState } from "react";
import type { IdeaResearchActivity, IdeaResearchState } from "@sciencediscovery/schema";

/** Every model call still in flight, oldest first. Activities are appended when
 *  a call starts, so their array order is start order; a stop settles only after
 *  all of them return. */
export function inFlightActivities(research: IdeaResearchState): IdeaResearchActivity[] {
  return (research.activities ?? []).filter((activity) => activity.status === "running");
}

/** Whole seconds since `startedAt`; an unreadable timestamp counts as 0 rather
 *  than as a guessed wait. */
export function elapsedSeconds(startedAt: string, now: number): number {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((now - started) / 1000));
}

/** A clock that ticks once a second while `waiting`, and not at all otherwise:
 *  the panel keeps counting without a stream frame, and a stopped research does
 *  not re-render every second. The interval is cleared on unmount and whenever
 *  the wait ends. */
export function useElapsedClock(waiting: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!waiting) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [waiting]);
  return now;
}
