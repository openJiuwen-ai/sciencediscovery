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

// #1643: the task panel is a column of the shell, and its header carries the
// research objective verbatim. With `overflow: hidden` on the panel and no
// height on the canvas, a long objective took the height the drawing needed —
// and nothing could scroll down to it. These cases pin the two declarations
// that make the panel reachable, and that the fix is scrolling rather than
// clipping the sentence the researcher wrote.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const CSS = readFileSync(new URL("../src/styles/idea-tree.css", import.meta.url), "utf8")
  .replace(/\/\*[\s\S]*?\*\//gu, "");

function rule(selector: string): string {
  const at = CSS.indexOf(selector + " {");
  assert.ok(at !== -1, `${selector} has no rule in idea-tree.css`);
  return CSS.slice(at, CSS.indexOf("}", at));
}

describe("the idea task panel is reachable under a long objective", () => {
  it("scrolls as a whole instead of hiding what overflows", () => {
    const panel = rule(".idea-panel");
    assert.match(panel, /overflow-y:\s*auto/u, "the panel does not scroll");
    assert.match(panel, /overflow-x:\s*hidden/u);
    assert.doesNotMatch(panel, /overflow:\s*hidden/u,
      "the panel still hides the canvas a long objective pushed past its height");
  });

  it("keeps a usable floor for the drawing, so flex cannot squeeze it to nothing", () => {
    const body = rule(".idea-panel-body");
    assert.match(body, /min-height:\s*240px/u, "the drawing has no floor under a long objective");
    assert.doesNotMatch(body, /min-height:\s*0\b/u);
  });

  it("does not clip the objective to make room, because the panel scrolls now", () => {
    const heading = rule(".idea-panel-header h2");
    assert.doesNotMatch(heading, /line-clamp|max-height/u,
      "the objective is cut off although the panel can scroll to the drawing");
  });
});
