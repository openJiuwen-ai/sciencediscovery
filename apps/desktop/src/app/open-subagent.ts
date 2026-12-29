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

export interface ResolveOpenSubagentOptions {
  catalog: Subagent | undefined;
  last: Subagent | undefined;
  openSubagentId: string | undefined;
  snapshot: Subagent | undefined;
}

/**
 * Pick the record the open child panel shows.
 *
 * A cached replay can keep an old `running` snapshot for a child that later
 * settled — including under a wake turn, where the terminal record lives in
 * the catalog rather than the original run's events. The catalog is
 * authoritative, so its terminal record overrides a stale running snapshot.
 * A snapshot that is already terminal stays in front of a running catalog
 * copy, and its steps stay on the record for `mergedSubagentSteps` to fold
 * without duplicating ids.
 */
export function resolveOpenSubagent(options: ResolveOpenSubagentOptions): Subagent | undefined {
  const { catalog, last, openSubagentId, snapshot } = options;
  if (openSubagentId === undefined) return undefined;
  const found = snapshot?.id === openSubagentId ? snapshot : undefined;
  const current = catalog?.id === openSubagentId ? catalog : undefined;
  const held = last?.id === openSubagentId ? last : undefined;
  const base = found ?? current ?? held;
  if (base === undefined) return undefined;
  if (found !== undefined
    && found.status === "running"
    && current !== undefined
    && isTerminalSubagentStatus(current.status)) {
    return { ...found, ...current, steps: found.steps };
  }
  return base;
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
