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

import type { FileDiffHunk, SessionFileDiff } from "../api/types.js";
import { TEXT } from "../text.js";

/** One line of a hunk with the line number it has on each side. */
type DiffRow =
  | { kind: "add"; new: number; text: string }
  | { kind: "del"; old: number; text: string }
  | { kind: "context"; new: number; old: number; text: string };

/** One side-by-side row: the old side, the new side, or both. */
interface SplitRow {
  left?: { kind: "context" | "del"; no: number; text: string };
  right?: { kind: "add" | "context"; no: number; text: string };
}

/**
 * Number a hunk's lines: context counts on both sides, a deletion on the old
 * side, an addition on the new side.
 */
function numberedLines(hunk: FileDiffHunk): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  for (const prefixed of hunk.lines) {
    const sign = prefixed.charAt(0);
    const text = prefixed.substring(1);
    if (sign === "+") {
      rows.push({ kind: "add", new: newLine, text });
      newLine += 1;
    } else if (sign === "-") {
      rows.push({ kind: "del", old: oldLine, text });
      oldLine += 1;
    } else {
      rows.push({ kind: "context", new: newLine, old: oldLine, text });
      oldLine += 1;
      newLine += 1;
    }
  }
  return rows;
}

/**
 * Pair a hunk's lines for the side-by-side view: each run of deletions lines up
 * with the additions that follow it, row by row, and context sits on both
 * sides. A run with more deletions than additions leaves empty cells on the
 * right, and the other way round.
 */
function pairedLines(hunk: FileDiffHunk): SplitRow[] {
  const lines = numberedLines(hunk);
  const pairs: SplitRow[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const current = lines[cursor];
    if (current === undefined) break;
    if (current.kind === "context") {
      pairs.push({
        left: { kind: "context", no: current.old, text: current.text },
        right: { kind: "context", no: current.new, text: current.text },
      });
      cursor += 1;
      continue;
    }
    const removed: Array<{ no: number; text: string }> = [];
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line?.kind !== "del") break;
      removed.push({ no: line.old, text: line.text });
      cursor += 1;
    }
    const inserted: Array<{ no: number; text: string }> = [];
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (line?.kind !== "add") break;
      inserted.push({ no: line.new, text: line.text });
      cursor += 1;
    }
    const rows = Math.max(removed.length, inserted.length);
    for (let at = 0; at < rows; at += 1) {
      const oldSide = removed[at];
      const newSide = inserted[at];
      pairs.push({
        ...(oldSide === undefined ? {} : { left: { kind: "del" as const, no: oldSide.no, text: oldSide.text } }),
        ...(newSide === undefined ? {} : { right: { kind: "add" as const, no: newSide.no, text: newSide.text } }),
      });
    }
  }
  return pairs;
}

function hunkHeader(hunk: FileDiffHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
}

/** One cell of a side-by-side row: its line number and its text. */
function SplitCell({ cell, side }: {
  cell: SplitRow["left"] | SplitRow["right"] | undefined;
  side: "left" | "right";
}) {
  const kind = cell === undefined ? "is-empty" : cell.kind === "del" ? "is-deleted" : cell.kind === "add" ? "is-added" : "";
  return (
    <div className={`file-diff-cell${kind === "" ? "" : ` ${kind}`}`} data-diff-line={cell?.kind ?? "empty"} data-diff-side={side}>
      <span className="file-diff-number">{cell?.no ?? ""}</span>
      <span className="file-diff-text">{cell?.text ?? ""}</span>
    </div>
  );
}

/**
 * A comparison with additions and deletions: two columns, old on the left and
 * new on the right, with empty cells where one side has no line.
 *
 * Each row is one grid row across both columns, so the sides stay aligned when
 * a long line wraps. Wrapping, rather than a horizontal scroller, is what keeps
 * both columns on screen at a narrow panel width.
 */
function SplitDiff({ hunks }: { hunks: readonly FileDiffHunk[] }) {
  return (
    <div className="file-diff-columns">
      {hunks.map((hunk, position) => (
        <section className="file-diff-hunk" key={position}>
          <div className="file-diff-head">{hunkHeader(hunk)}</div>
          {pairedLines(hunk).map((row, at) => (
            <div className="file-diff-row" key={at}>
              <SplitCell cell={row.left} side="left" />
              <SplitCell cell={row.right} side="right" />
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

/** A comparison that only adds or only removes lines: one column with both
 *  line numbers and the sign, which is where a created file starts. */
function UnifiedDiff({ hunks }: { hunks: readonly FileDiffHunk[] }) {
  return (
    <div className="file-diff-unified">
      {hunks.map((hunk, position) => (
        <section className="file-diff-hunk" key={position}>
          <div className="file-diff-head">{hunkHeader(hunk)}</div>
          {numberedLines(hunk).map((row, at) => (
            <div className={`file-diff-unified-line ${row.kind === "add" ? "is-added" : row.kind === "del" ? "is-deleted" : ""}`} key={at}>
              <span className="file-diff-number">{"old" in row ? row.old : ""}</span>
              <span className="file-diff-number">{"new" in row ? row.new : ""}</span>
              <span className="file-diff-sign">{row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}</span>
              <span className="file-diff-text">{row.text}</span>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

/**
 * What one run did to one workspace file.
 *
 * A comparison with both sides is drawn side by side, the old file on the left
 * and the new one on the right; a created or emptied file has only one side and
 * is drawn as a single numbered column. The counts are always shown; when the
 * server could not line the sides up, the view says why instead of drawing an
 * empty comparison.
 */
export function FileDiffView({ diff }: { diff: SessionFileDiff }) {
  if (diff.kind === "binary") return <div className="doc-placeholder">{TEXT.turnFiles.diffBinary}</div>;
  if (diff.kind === "oversized") return <div className="doc-placeholder">{TEXT.turnFiles.diffOversized}</div>;
  if (diff.kind === "unavailable") return <div className="doc-placeholder">{TEXT.turnFiles.diffUnavailable}</div>;
  const hunks = diff.hunks ?? [];
  const hasAdditions = hunks.some((hunk) => hunk.lines.some((line) => line.startsWith("+")));
  const hasDeletions = hunks.some((hunk) => hunk.lines.some((line) => line.startsWith("-")));
  return (
    <div className="file-diff">
      <div className="file-diff-summary">
        <span className="file-diff-path">{diff.path}</span>
        {diff.before ? null : <span className="file-diff-new">{TEXT.turnFiles.created}</span>}
        <span className="file-diff-added">{`+${diff.added}`}</span>
        <span className="file-diff-deleted">{`−${diff.deleted}`}</span>
      </div>
      {diff.coarse === true ? <div className="file-diff-note">{TEXT.turnFiles.diffCoarse}</div> : null}
      {diff.coarse === true || hunks.length === 0
        ? (diff.added === 0 && diff.deleted === 0 ? <div className="file-diff-note">{TEXT.turnFiles.diffEmpty}</div> : null)
        : (hasAdditions && hasDeletions ? <SplitDiff hunks={hunks} /> : <UnifiedDiff hunks={hunks} />)}
    </div>
  );
}