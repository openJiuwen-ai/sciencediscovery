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

/** What the line's first character says about it, as a class the stylesheet
 *  colours. The sign itself stays in the text, so the distinction survives a
 *  reader who cannot tell the colours apart. */
function lineClass(line: string): string {
  if (line.startsWith("+")) return "file-diff-line is-added";
  if (line.startsWith("-")) return "file-diff-line is-deleted";
  return "file-diff-line";
}

function Hunk({ hunk }: { hunk: FileDiffHunk }) {
  return (
    <div className="file-diff-hunk">
      <div className="file-diff-head">{`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`}</div>
      <pre>
        {hunk.lines.map((line, index) => (
          <span className={lineClass(line)} key={index}>{`${line}\n`}</span>
        ))}
      </pre>
    </div>
  );
}

/**
 * What one run did to one workspace file, as a unified comparison.
 *
 * The counts are always shown; the hunks are absent when the server could not
 * line the two sides up, and the view says why instead of drawing an empty
 * comparison. A file the run created says so rather than presenting every line
 * as a mysterious addition.
 */
export function FileDiffView({ diff }: { diff: SessionFileDiff }) {
  if (diff.kind === "binary") return <div className="doc-placeholder">{TEXT.turnFiles.diffBinary}</div>;
  if (diff.kind === "oversized") return <div className="doc-placeholder">{TEXT.turnFiles.diffOversized}</div>;
  if (diff.kind === "unavailable") return <div className="doc-placeholder">{TEXT.turnFiles.diffUnavailable}</div>;
  const hunks = diff.hunks ?? [];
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
        : hunks.map((hunk, index) => <Hunk hunk={hunk} key={index} />)}
    </div>
  );
}
