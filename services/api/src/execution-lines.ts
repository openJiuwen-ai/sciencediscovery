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

/**
 * Line counts for the files an execution wrote.
 *
 * The transcript lists what a run wrote; the counts say how much. They are
 * computed when a client asks for a session's executions, not when the execution
 * finishes, so a slow or failing comparison can never hold up or break a run.
 * Each execution's answer is kept for the life of the process: the records and
 * the content behind them are immutable once settled.
 */
import type { ExecutionFileLines, ExecutionRun, SessionExecutionRun } from "@sciencediscovery/schema";
import type { ProvenanceRecorder } from "@sciencediscovery/provenance";

import type { SessionStore } from "./store.js";

/** A side larger than this is listed without counts: reading a whole large file
 *  on every request is not worth the number it would buy. */
export const MAX_COUNTED_BYTES = 2 * 1024 * 1024;

/** Above this many lines per side the comparison degrades to a whole-file
 *  replacement count, the way the desktop's own diff degrades. */
export const MAX_COUNTED_LINES = 3_000;

/** Bytes inspected for a NUL, which is what says a side is not text. */
const BINARY_SNIFF_BYTES = 8_000;

/** How many executions' answers are kept. A long session settles far fewer
 *  executions than this; the bound is what keeps a multi-session process from
 *  growing without one. */
const CACHE_LIMIT = 4_096;

export function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/**
 * The length of the longest common subsequence of two line arrays.
 *
 * Two rows instead of a matrix: the sides are bounded by `MAX_COUNTED_LINES`,
 * and this is the largest allocation the comparison makes.
 */
function sharedLines(left: readonly string[], right: readonly string[]): number {
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  if (short.length === 0) return 0;
  let previous = new Uint32Array(short.length + 1);
  let current = new Uint32Array(short.length + 1);
  for (let row = 1; row <= long.length; row += 1) {
    for (let column = 1; column <= short.length; column += 1) {
      current[column] = long[row - 1] === short[column - 1]
        ? previous[column - 1]! + 1
        : Math.max(previous[column]!, current[column - 1]!);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[short.length]!;
}

/**
 * The text's lines, as an editor counts them.
 *
 * A trailing newline terminates the last line; it does not start an empty one.
 * Splitting alone adds that empty element, which used to be counted as a line —
 * so creating `a\\nb\\n` reported three lines and deleting the final newline
 * reported a removed line (#1904). One trailing empty element is dropped; an
 * empty file has no lines, and a blank line (`a\\n\\n`) still counts as one.
 */
export function textLines(text: string): string[] {
  if (text.length === 0) return [];
  const parts = text.split(/\r?\n/);
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

/**
 * How many lines the later text added and removed.
 *
 * The common prefix and suffix are trimmed first, so an edit in a large file
 * costs only the edited window; inside it, a line the two sides share is
 * neither added nor removed. A side above `MAX_COUNTED_LINES` is counted as a
 * whole-file replacement instead: a worse number than a real comparison, and
 * the only one available at that size.
 */
export function countLineChanges(before: string, after: string): { added: number; deleted: number } {
  const left = textLines(before);
  const right = textLines(after);
  if (left.length > MAX_COUNTED_LINES || right.length > MAX_COUNTED_LINES) {
    return { added: right.length, deleted: left.length };
  }
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start += 1;
  let end = 0;
  while (end < left.length - start && end < right.length - start
    && left[left.length - 1 - end] === right[right.length - 1 - end]) end += 1;
  const removedWindow = left.slice(start, left.length - end);
  const addedWindow = right.slice(start, right.length - end);
  const shared = sharedLines(removedWindow, addedWindow);
  return { added: addedWindow.length - shared, deleted: removedWindow.length - shared };
}

/**
 * One path's counts inside one execution.
 *
 * The later content is the workspace revision that names this execution; the
 * earlier one is the revision before it, when the file's own history reaches
 * that far. A file created by the execution therefore counts every line as
 * added, and a file first seen at an upload counts from the content the upload
 * stored. A side that is missing, too large or unreadable leaves the path out
 * rather than guessing.
 */
async function countsForPath(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  run: ExecutionRun,
  path: string,
): Promise<ExecutionFileLines | undefined> {
  return countsBetweenRevisions(store, recorder, run.sessionId, path, new Set([run.id]));
}

/** The first and last revision a set of executions recorded for one path. */
function revisionSpan(
  revisions: readonly { contentHash?: string; executionRunId?: string }[],
  executionIds: ReadonlySet<string>,
): { first: number; last: number } | undefined {
  let first = -1;
  let last = -1;
  revisions.forEach((revision, index) => {
    if (revision.executionRunId === undefined || !executionIds.has(revision.executionRunId)) return;
    if (first < 0) first = index;
    last = index;
  });
  return first < 0 ? undefined : { first, last };
}

/**
 * The lines one or more executions changed in one path: the content before the
 * earliest revision naming any of them, against the latest.
 *
 * For one execution this is that execution's change; for a run's executions it
 * is the run's net change, which is the span the file comparison opens.
 */
async function countsBetweenRevisions(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  sessionId: string,
  path: string,
  executionIds: ReadonlySet<string>,
): Promise<ExecutionFileLines | undefined> {
  let provenance: ReturnType<SessionStore["getWorkspaceFileProvenance"]>;
  try {
    provenance = store.getWorkspaceFileProvenance(sessionId, path);
  } catch {
    return undefined;
  }
  if (provenance === undefined) return undefined;
  const span = revisionSpan(provenance.revisions, executionIds);
  if (span === undefined) return undefined;
  const current = provenance.revisions[span.last]!;
  const previous = span.first > 0 ? provenance.revisions[span.first - 1] : undefined;
  if (current.contentHash === undefined || current.size > MAX_COUNTED_BYTES) return undefined;
  // An earlier revision that exists but cannot be read is not an empty file:
  // leaving it out is the honest answer, while treating it as empty would
  // report every line of the new content as added. Only a genuinely first
  // revision — the file these executions created — counts as all additions.
  if (previous !== undefined && (previous.contentHash === undefined || previous.size > MAX_COUNTED_BYTES)) {
    return undefined;
  }
  try {
    const after = await recorder.cas.read(current.contentHash);
    const before = previous === undefined ? undefined : await recorder.cas.read(previous.contentHash!);
    if (isBinary(after) || (before !== undefined && isBinary(before))) {
      return { added: 0, deleted: 0, binary: true };
    }
    return countLineChanges(before?.toString("utf8") ?? "", after.toString("utf8"));
  } catch {
    return undefined;
  }
}

const cached = new Map<string, Promise<Record<string, ExecutionFileLines> | undefined>>();

/**
 * The line counts of every file one execution wrote, keyed by its path, or
 * undefined when the execution has nothing to count.
 *
 * Only a complete answer for a settled execution is kept. An execution first
 * seen as `unconfirmed` has no file list yet, and a settled one is written
 * before its workspace revisions are recorded, so an answer taken in either
 * window says "nothing to count" about files that do have counts. Pinning such
 * an answer would outlive the state it came from; it is recomputed instead,
 * which is cheap for a run that really has nothing.
 */
export function executionLineChanges(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  run: ExecutionRun,
): Promise<Record<string, ExecutionFileLines> | undefined> {
  const key = `${run.sessionId}:${run.id}`;
  const hit = cached.get(key);
  if (hit !== undefined) return hit;
  const paths = [...new Set([...run.createdFiles, ...run.modifiedFiles])];
  if (paths.length === 0) return Promise.resolve(undefined);
  const compute = (async () => {
    const changes: Record<string, ExecutionFileLines> = {};
    let complete = true;
    for (const path of paths) {
      const counts = await countsForPath(store, recorder, run, path);
      if (counts === undefined) complete = false;
      else changes[path] = counts;
    }
    if (run.status === "unconfirmed" || !complete) cached.delete(key);
    return Object.keys(changes).length > 0 ? changes : undefined;
  })();
  if (run.status !== "unconfirmed") {
    cached.set(key, compute);
    void compute.catch(() => cached.delete(key));
    if (cached.size > CACHE_LIMIT) {
      const oldest = cached.keys().next();
      if (!oldest.done) cached.delete(oldest.value);
    }
  }
  return compute;
}

/**
 * The net counts of every file a run's executions wrote: the content before the
 * run's first write against the content after its last.
 *
 * The per-execution counts say how much each write touched, which is not the
 * same number when a run edits a file more than once. This is the span the
 * file comparison opens, so the list's summary and the comparison agree.
 */
async function runLineChangesFor(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  sessionId: string,
  executions: readonly ExecutionRun[],
): Promise<Record<string, ExecutionFileLines> | undefined> {
  const settled = new Map<string, ExecutionRun>();
  for (const run of executions) {
    if (run.status === "unconfirmed") continue;
    const seen = settled.get(run.id);
    if (seen !== undefined && seen.finishedAt > run.finishedAt) continue;
    settled.set(run.id, run);
  }
  if (settled.size === 0) return undefined;
  const executionIds = new Set(settled.keys());
  const paths = [...new Set([...settled.values()].flatMap((run) => [...run.createdFiles, ...run.modifiedFiles]))];
  const changes: Record<string, ExecutionFileLines> = {};
  for (const path of paths) {
    const counts = await countsBetweenRevisions(store, recorder, sessionId, path, executionIds);
    if (counts !== undefined) changes[path] = counts;
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

/**
 * Whether each path a run's executions wrote is still in the Session
 * workspace, from the file's live provenance record — the same lookup the
 * comparison uses. A path whose lookup throws is left out (unknown), not
 * reported as absent.
 */
function existingFilesFor(
  store: SessionStore,
  sessionId: string,
  executions: readonly ExecutionRun[],
): Record<string, boolean> {
  const paths = new Set(executions.flatMap((run) => [...run.createdFiles, ...run.modifiedFiles]));
  const existing: Record<string, boolean> = {};
  for (const path of paths) {
    try {
      existing[path] = store.getWorkspaceFileProvenance(sessionId, path) !== undefined;
    } catch {
      // An unreadable history is unknown, not a missing file.
    }
  }
  return existing;
}

/**
 * The records a client reads, each with the counts of the files it wrote.
 * A failed count leaves its record without counts; the list is never held back
 * by one path.
 *
 * Each record also carries the run's net counts, so a consumer that lists one
 * file per run does not sum writes that the comparison shows as one change,
 * and whether each written path still exists.
 */
export async function sessionExecutionRuns(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  runs: readonly ExecutionRun[],
): Promise<SessionExecutionRun[]> {
  const lines = await Promise.all(runs.map((run) => executionLineChanges(store, recorder, run)));
  const byTurn = new Map<string, ExecutionRun[]>();
  for (const run of runs) {
    const group = byTurn.get(run.turnId);
    if (group === undefined) byTurn.set(run.turnId, [run]);
    else group.push(run);
  }
  const runLines = new Map<string, Record<string, ExecutionFileLines> | undefined>();
  const existing = new Map<string, Record<string, boolean>>();
  await Promise.all([...byTurn].map(async ([turnId, group]) => {
    const first = group[0]!;
    runLines.set(turnId, await runLineChangesFor(store, recorder, first.sessionId, group));
    existing.set(turnId, existingFilesFor(store, first.sessionId, group));
  }));
  return runs.map((run, index) => {
    const lineChanges = lines[index];
    const runLineChanges = runLines.get(run.turnId);
    const existingFiles = existing.get(run.turnId);
    return {
      ...run,
      ...(lineChanges === undefined ? {} : { lineChanges }),
      ...(existingFiles === undefined || Object.keys(existingFiles).length === 0 ? {} : { existingFiles }),
      ...(runLineChanges === undefined ? {} : { runLineChanges }),
    };
  });
}
