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

import type { Session, SessionActiveRun, SessionRun } from "../api/types.js";

/** Which active run a Session row shows when it holds more than one. */
function activeRunRank(status: SessionActiveRun["status"]): number {
  return status === "blocked" ? 3 : status === "running" ? 2 : 1;
}

function isActiveRunStatus(status: SessionRun["status"]): status is SessionActiveRun["status"] {
  return status === "blocked" || status === "running" || status === "queued";
}

/**
 * Fold one run snapshot into the sidebar's per-Session indicators.
 *
 * A terminal snapshot clears only its own row mark; a different run still
 * executing in the same Session keeps its indicator. Two different active runs
 * are ranked `blocked > running > queued`, while a later snapshot of the same
 * run is authoritative — a queued message that starts executing must replace
 * its own "queued" mark rather than being outranked by it.
 */
export function mergeRunSnapshot(
  current: Record<string, SessionActiveRun | undefined>,
  sessionId: string,
  run: Pick<SessionRun, "id" | "status">,
): Record<string, SessionActiveRun | undefined> {
  const existing = current[sessionId];
  if (!isActiveRunStatus(run.status)) {
    if (existing?.id !== run.id) return current;
    const next = { ...current };
    delete next[sessionId];
    return next;
  }
  const incoming: SessionActiveRun = { id: run.id, status: run.status };
  if (existing?.id === incoming.id && existing.status === incoming.status) return current;
  if (existing !== undefined && existing.id !== incoming.id
    && activeRunRank(existing.status) > activeRunRank(incoming.status)) return current;
  return { ...current, [sessionId]: incoming };
}

/**
 * Apply one session-list read to the indicators.
 *
 * `eventsSinceRead` says a run event landed while the read was in flight. The
 * read then predates that event, so a Session with no `activeRun` in the answer
 * must keep the indicator the event just wrote: otherwise a message sent during
 * a refresh disappears from the sidebar until the next read. The same applies to
 * the same run id: an older answer must not replace a newer status (a just-
 * approved run going blocked → running). Cross-run priority still picks the most
 * actionable run. A run a terminal event already settled never comes back from
 * an older answer, even when the answer was not overtaken by an event.
 */
export function mergeListedRuns(
  current: Record<string, SessionActiveRun | undefined>,
  sessions: readonly Pick<Session, "id" | "activeRun" | "archivedAt">[],
  options: { eventsSinceRead: boolean; settledRunIds: ReadonlySet<string> },
): Record<string, SessionActiveRun | undefined> {
  const listed = new Set(sessions.map((session) => session.id));
  const next: Record<string, SessionActiveRun | undefined> = options.eventsSinceRead ? { ...current } : {};
  if (options.eventsSinceRead) {
    // A Session that left the listing (archived, deleted, or moved) must not
    // keep an indicator the list can no longer draw.
    for (const sessionId of Object.keys(next)) {
      if (!listed.has(sessionId)) delete next[sessionId];
    }
  }
  for (const session of sessions) {
    const incoming = session.activeRun;
    if (incoming === undefined || options.settledRunIds.has(incoming.id)) {
      // With no event overtaking the read, the answer is the whole truth: a
      // Session absent from `activeRun` has no unfinished run. Otherwise the
      // event's newer mark stays until a later read confirms it.
      continue;
    }
    const existing = next[session.id] ?? current[session.id];
    if (existing !== undefined && existing.id === incoming.id) {
      // The same run: only a read taken after the event may replace the event's
      // status. With `eventsSinceRead`, this answer predates the event, so a
      // stale "blocked" must not downgrade the newer "running" (or vice versa).
      next[session.id] = options.eventsSinceRead ? existing : incoming;
      continue;
    }
    next[session.id] = existing !== undefined
      && activeRunRank(existing.status) > activeRunRank(incoming.status)
      ? existing
      : incoming;
  }
  return next;
}
