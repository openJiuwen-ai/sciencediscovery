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

import type { Subagent } from "../api/types.js";
import { allSubagents, type RunStreamState } from "../run-stream/model.js";
import type { RunReplay } from "../run-stream/replay.js";

const TERMINAL_SUBAGENT_STATUSES: ReadonlySet<Subagent["status"]> = new Set([
  "cancelled",
  "completed",
  "failed",
  "timed_out",
]);

/** Whether a child's record can no longer change. */
export function isTerminalSubagentStatus(status: Subagent["status"] | undefined): boolean {
  return status !== undefined && TERMINAL_SUBAGENT_STATUSES.has(status);
}

export type SubagentSnapshotSource = "live" | "replay";

/** A snapshot plus whether it came from the streaming run or a cached replay. */
export interface OpenSubagentSnapshot {
  source: SubagentSnapshotSource;
  subagent: Subagent;
}

export interface OpenSubagentSnapshots {
  replay: Subagent | undefined;
  live: Subagent | undefined;
}

/** Locate the open child in the live run and in cached replays, keeping provenance. */
export function findOpenSubagentSnapshots(
  run: RunStreamState,
  replays: readonly RunReplay[],
  openSubagentId: string | undefined,
): OpenSubagentSnapshots {
  if (openSubagentId === undefined) return { live: undefined, replay: undefined };
  return {
    live: allSubagents(run).find((subagent) => subagent.id === openSubagentId),
    replay: replays
      .flatMap((replay) => allSubagents(replay.state))
      .find((subagent) => subagent.id === openSubagentId),
  };
}

export interface ResolveOpenSubagentOptions {
  catalog: Subagent | undefined;
  last: OpenSubagentSnapshot | undefined;
  /** Snapshot from the run that is streaming now (`state.run`). */
  live: Subagent | undefined;
  /** Snapshot from a finished/cached replay (`state.replays`). */
  replay: Subagent | undefined;
  openSubagentId: string | undefined;
}

/**
 * Pick the record the open child panel shows.
 *
 * The provenance of the snapshot matters. A wake continuation reopens a
 * finished child on the same id and emits a live `running` snapshot on the
 * streaming run; that snapshot is fresher than any cached terminal catalog
 * record and must win so the panel keeps polling and following the running
 * child.
 *
 * A cached replay is different: it can keep an old `running` snapshot after
 * the child settled under a wake turn, where the terminal record lives in the
 * catalog rather than the original run's events. There the catalog terminal
 * record overrides the stale running snapshot. A replay snapshot that is
 * already terminal stays in front of a running catalog copy, and its steps
 * stay on the record for `mergedSubagentSteps` to fold without duplicating
 * ids.
 */
export function resolveOpenSubagent(options: ResolveOpenSubagentOptions): Subagent | undefined {
  const { catalog, last, live, replay, openSubagentId } = options;
  if (openSubagentId === undefined) return undefined;
  const current = catalog?.id === openSubagentId ? catalog : undefined;
  const liveFound = live?.id === openSubagentId ? live : undefined;
  if (liveFound !== undefined) return liveFound;
  const replayFound = replay?.id === openSubagentId ? replay : undefined;
  const held = last?.subagent.id === openSubagentId ? last : undefined;
  const found = replayFound ?? held?.subagent;
  if (found === undefined) return current;
  const source = replayFound !== undefined ? "replay" : held!.source;
  if (source === "live") return found;
  if (current !== undefined
    && found.status === "running"
    && isTerminalSubagentStatus(current.status)) {
    return { ...found, ...current, steps: found.steps };
  }
  return found;
}

export interface OpenSubagentActivity {
  /** The child's own stream is followed only while the resolved child runs. */
  followRunId: string | undefined;
  /** The catalog is polled only while the resolved child runs. */
  pollCatalog: boolean;
}

/** Poll and follow decisions driven by the resolved record, never a stale snapshot. */
export function openSubagentActivity(subagent: Subagent | undefined): OpenSubagentActivity {
  const running = subagent?.status === "running";
  return {
    followRunId: running && subagent?.parentTurnId ? subagent.parentTurnId : undefined,
    pollCatalog: running,
  };
}
