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
 * One run's comparison of a workspace file with the content before the run.
 *
 * The transcript lists the files a run wrote and how many lines it changed;
 * this is the change itself, for the reader who asks "what did it do?". It is
 * computed when a client asks, from the same pair of workspace revisions the
 * counts come from: the first revision naming one of the run's executions is
 * the earlier side, and the last is the later one. A run's whole change is one
 * comparison, so a file it wrote twice shows the net result, not the last write.
 *
 * The comparison is a line diff with three lines of context. It is bounded on
 * every side the counts are: a file over two megabytes or three thousand lines
 * is reported as such instead of being read, and a changed window too large to
 * line up degrades to counts only (`coarse`). A change is never guessed at.
 */
import type { FileDiffHunk, SessionFileDiff } from "@sciencediscovery/schema";
import { settledExecutionRuns, type ProvenanceRecorder } from "@sciencediscovery/provenance";

import {
  countLineChanges,
  isBinary,
  MAX_COUNTED_BYTES,
  MAX_COUNTED_LINES,
} from "./execution-lines.js";
import type { SessionStore } from "./store.js";

/** Unchanged lines shown on each side of a hunk. */
export const DIFF_CONTEXT_LINES = 3;

/** The largest comparison table this build allocates: (left+1)×(right+1)
 *  counters. Above it the answer is counts without hunks, not a slower request. */
export const MAX_DIFF_CELLS = 1_000_000;

type DiffOp = { kind: " " | "-" | "+"; text: string };

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split(/\r?\n/);
}

/**
 * Trim the equal start and end, so the comparison table is the changed window
 * rather than the whole file. The counts cover the window; the trimmed lines
 * become the context of the hunks that touch them.
 */
function changedWindow(before: readonly string[], after: readonly string[]): {
  left: string[];
  prefix: number;
  right: string[];
  suffix: number;
} {
  const shortest = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shortest && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < shortest - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) {
    suffix += 1;
  }
  return {
    left: before.slice(prefix, before.length - suffix),
    prefix,
    right: after.slice(prefix, after.length - suffix),
    suffix,
  };
}

/**
 * The line operations that turn the left window into the right one, farthest
 * from the table's size bound returning `undefined`.
 *
 * The table holds the length of the longest common subsequence of every prefix
 * pair, and the walk back reads it into the smallest edit script.
 */
function windowOps(left: readonly string[], right: readonly string[]): DiffOp[] | undefined {
  const cells = (left.length + 1) * (right.length + 1);
  if (cells > MAX_DIFF_CELLS) return undefined;
  const width = right.length + 1;
  const table = new Uint32Array(cells);
  for (let row = 1; row <= left.length; row += 1) {
    for (let column = 1; column <= right.length; column += 1) {
      table[row * width + column] = left[row - 1] === right[column - 1]
        ? table[(row - 1) * width + column - 1]! + 1
        : Math.max(table[(row - 1) * width + column]!, table[row * width + column - 1]!);
    }
  }
  const ops: DiffOp[] = [];
  let row = left.length;
  let column = right.length;
  while (row > 0 || column > 0) {
    if (row > 0 && column > 0 && left[row - 1] === right[column - 1]) {
      ops.push({ kind: " ", text: left[row - 1]! });
      row -= 1;
      column -= 1;
    } else if (column > 0 && (row === 0 || table[row * width + column - 1]! >= table[(row - 1) * width + column]!)) {
      ops.push({ kind: "+", text: right[column - 1]! });
      column -= 1;
    } else {
      ops.push({ kind: "-", text: left[row - 1]! });
      row -= 1;
    }
  }
  return ops.reverse();
}

/** The hunks of an edit script, each with its surrounding context. */
function hunksOf(ops: readonly DiffOp[], context = DIFF_CONTEXT_LINES): FileDiffHunk[] {
  const changed: number[] = [];
  ops.forEach((op, index) => {
    if (op.kind !== " ") changed.push(index);
  });
  const spans: Array<[number, number]> = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length, index + context + 1);
    const last = spans[spans.length - 1];
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else spans.push([start, end]);
  }
  return spans.map(([start, end]) => {
    let oldBefore = 0;
    let newBefore = 0;
    for (let index = 0; index < start; index += 1) {
      const kind = ops[index]!.kind;
      if (kind !== "+") oldBefore += 1;
      if (kind !== "-") newBefore += 1;
    }
    let oldLines = 0;
    let newLines = 0;
    const lines: string[] = [];
    for (let index = start; index < end; index += 1) {
      const op = ops[index]!;
      if (op.kind !== "+") oldLines += 1;
      if (op.kind !== "-") newLines += 1;
      lines.push(`${op.kind}${op.text}`);
    }
    return {
      oldStart: oldLines === 0 ? oldBefore : oldBefore + 1,
      oldLines,
      newLines,
      newStart: newLines === 0 ? newBefore : newBefore + 1,
      lines,
    };
  });
}

/**
 * Two texts compared line by line.
 *
 * `coarse` is set, and `hunks` empty, when the sides are over the line bound or
 * the changed window is over the comparison bound; the counts are still the
 * real ones in the first case and the whole-window replacement in the second,
 * which is what `countLineChanges` already reports at these sizes.
 */
export function diffText(before: string, after: string): Pick<SessionFileDiff, "added" | "coarse" | "deleted" | "hunks"> {
  const left = splitLines(before);
  const right = splitLines(after);
  if (left.length > MAX_COUNTED_LINES || right.length > MAX_COUNTED_LINES) {
    return { ...countLineChanges(before, after), coarse: true, hunks: [] };
  }
  const { left: leftWindow, prefix, right: rightWindow, suffix } = changedWindow(left, right);
  const window = windowOps(leftWindow, rightWindow);
  if (window === undefined) {
    return { ...countLineChanges(before, after), coarse: true, hunks: [] };
  }
  const ops: DiffOp[] = [
    ...left.slice(0, prefix).map((text): DiffOp => ({ kind: " ", text })),
    ...window,
    ...left.slice(left.length - suffix).map((text): DiffOp => ({ kind: " ", text })),
  ];
  let added = 0;
  let deleted = 0;
  for (const op of window) {
    if (op.kind === "+") added += 1;
    else if (op.kind === "-") deleted += 1;
  }
  return { added, deleted, hunks: hunksOf(ops) };
}

/**
 * One run's comparison of `path`, or undefined when the path is not part of
 * what this run wrote.
 *
 * The sides come from the file's own revision history: the earliest revision
 * the run's settled executions recorded, and the one before it. A file the run
 * created has no earlier side and every line is an addition; an earlier side
 * that exists but cannot be read is reported as unavailable, never as an empty
 * file.
 */
export async function runFileDiff(
  store: SessionStore,
  recorder: ProvenanceRecorder,
  sessionId: string,
  runId: string,
  path: string,
): Promise<SessionFileDiff | undefined> {
  let provenance: ReturnType<SessionStore["getWorkspaceFileProvenance"]>;
  try {
    provenance = store.getWorkspaceFileProvenance(sessionId, path);
  } catch {
    return undefined;
  }
  if (provenance === undefined) return undefined;
  const runs = settledExecutionRuns(await store.listExecutionRuns(sessionId))
    .filter((run) => run.turnId === runId && run.remoteHostAlias === undefined);
  const executionIds = new Set(runs.map((run) => run.id));
  if (executionIds.size === 0) return undefined;
  let first = -1;
  let last = -1;
  provenance.revisions.forEach((revision, index) => {
    if (revision.executionRunId === undefined || !executionIds.has(revision.executionRunId)) return;
    if (first < 0) first = index;
    last = index;
  });
  if (first < 0) return undefined;
  const current = provenance.revisions[last]!;
  const previous = first > 0 ? provenance.revisions[first - 1] : undefined;
  const before = previous !== undefined;
  if (current.contentHash === undefined || current.size > MAX_COUNTED_BYTES) {
    return { added: 0, before, deleted: 0, kind: "oversized", path };
  }
  if (previous !== undefined && (previous.contentHash === undefined || previous.size > MAX_COUNTED_BYTES)) {
    return { added: 0, before, deleted: 0, kind: "unavailable", path };
  }
  try {
    const after = await recorder.cas.read(current.contentHash);
    const earlier = previous === undefined ? undefined : await recorder.cas.read(previous.contentHash!);
    if (isBinary(after) || (earlier !== undefined && isBinary(earlier))) {
      return { added: 0, before, deleted: 0, kind: "binary", path };
    }
    return {
      ...diffText(earlier?.toString("utf8") ?? "", after.toString("utf8")),
      before,
      kind: "text",
      path,
    };
  } catch {
    return { added: 0, before, deleted: 0, kind: "unavailable", path };
  }
}
