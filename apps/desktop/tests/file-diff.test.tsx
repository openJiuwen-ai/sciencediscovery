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

// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { SessionFileDiff } from "../src/api/types.js";
import { TEXT } from "../src/text.js";
import { FileDiffView } from "../src/views/FileDiffView.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

function diff(over: Partial<SessionFileDiff> = {}): SessionFileDiff {
  return {
    added: 1,
    before: true,
    deleted: 1,
    hunks: [{ lines: [" a", "-b", "+c"], newLines: 2, newStart: 1, oldLines: 2, oldStart: 1 }],
    kind: "text",
    path: "report.md",
    ...over,
  };
}

describe("the comparison a run's file row opens", () => {
  it("draws the old and new sides in two columns, and the heading's counts", () => {
    const html = renderToStaticMarkup(<FileDiffView diff={diff()} />);
    assert.ok(html.includes("file-diff-columns"));
    assert.equal((html.match(/class="file-diff-cell/gu) ?? []).length, 4, "two rows, one cell per side in each");
    assert.ok(html.includes("file-diff-cell is-added"), "the new side marks the added line");
    assert.ok(html.includes("file-diff-cell is-deleted"), "the old side marks the removed line");
    assert.equal((html.match(/@@ -1,2 \+1,2 @@/gu) ?? []).length, 1, "one hunk header spans both sides");
    assert.ok(html.includes("+1") && html.includes("−1"), "the counts are shown");
    assert.equal(html.includes(TEXT.turnFiles.created), false, "a changed file is not called new");
  });

  it("calls a created file created, and draws a one-sided comparison in one column", () => {
    const html = renderToStaticMarkup(<FileDiffView diff={diff({
      before: false,
      deleted: 0,
      hunks: [{ lines: ["+a", "+b"], newLines: 2, newStart: 1, oldLines: 0, oldStart: 0 }],
    })} />);
    assert.ok(html.includes(TEXT.turnFiles.created));
    assert.ok(html.includes("file-diff-unified"), "a file with one side does not split");
    assert.equal((html.match(/file-diff-unified-line is-added/gu) ?? []).length, 2);
    assert.equal((html.match(/file-diff-columns/gu) ?? []).length, 0);
  });

  it("shows the counts without hunks when the comparison is coarse", () => {
    const html = renderToStaticMarkup(<FileDiffView diff={diff({ coarse: true, hunks: [] })} />);
    assert.ok(html.includes(TEXT.turnFiles.diffCoarse));
    assert.equal(html.includes("@@ "), false);
    assert.ok(html.includes("+1") && html.includes("−1"));
  });

  it("says a binary, oversized or unreadable change cannot be shown", () => {
    assert.ok(renderToStaticMarkup(<FileDiffView diff={diff({ hunks: [], kind: "binary" })} />)
      .includes(TEXT.turnFiles.diffBinary));
    assert.ok(renderToStaticMarkup(<FileDiffView diff={diff({ hunks: [], kind: "oversized" })} />)
      .includes(TEXT.turnFiles.diffOversized));
    assert.ok(renderToStaticMarkup(<FileDiffView diff={diff({ hunks: [], kind: "unavailable" })} />)
      .includes(TEXT.turnFiles.diffUnavailable));
  });

  it("says no line changed when the counts are zero", () => {
    const html = renderToStaticMarkup(<FileDiffView diff={diff({ added: 0, deleted: 0, hunks: [] })} />);
    assert.ok(html.includes(TEXT.turnFiles.diffEmpty));
  });
});
