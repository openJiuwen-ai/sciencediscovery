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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** One of the shell's stylesheets, as the browser receives it. */
function stylesheet(name: string): string {
  return readFileSync(new URL(`../src/styles/${name}`, import.meta.url), "utf8");
}

/**
 * Everything a selector declares at the sheet's top level, in cascade order.
 * At-rule bodies are skipped: their declarations do not apply at every width.
 */
function declarations(css: string, selector: string): string {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const wanted = selector.trim();
  const blocks: string[] = [];
  let depth = 0;
  let preludeStart = 0;
  let bodyStart = 0;
  let inAtRule = false;
  let prelude = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === "{") {
      if (depth === 0) {
        prelude = source.slice(preludeStart, index);
        inAtRule = prelude.trimStart().startsWith("@");
        bodyStart = index + 1;
      }
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        const groups = prelude.split(",").map(group => group.trim().replace(/\s+/g, " "));
        if (!inAtRule && groups.includes(wanted)) blocks.push(source.slice(bodyStart, index));
        preludeStart = index + 1;
      }
    } else if (character === ";" && depth === 0) {
      preludeStart = index + 1;
    }
  }
  assert.ok(blocks.length > 0, `no top-level rule for ${selector}`);
  return blocks.join(";");
}

/** The value the cascade ends with for `property`, or `undefined`. */
function declaration(block: string, property: string): string | undefined {
  const values = [...block.matchAll(new RegExp(`(?:^|[\\s;])${property}:\\s*([^;]+);`, "g"))];
  return values.at(-1)?.[1]?.trim();
}

/** The one-pixel line a head draws in its last pixel row. */
function assertHairline(design: string, head: string): void {
  assert.equal(declaration(declarations(design, head), "position"), "relative", `${head} anchors its hairline`);
  const line = declarations(design, `${head}::after`);
  assert.equal(declaration(line, "content"), '""');
  assert.equal(declaration(line, "position"), "absolute");
  assert.equal(declaration(line, "top"), "calc(var(--d-head) - 1px)");
  assert.equal(declaration(line, "height"), "1px");
  assert.equal(declaration(line, "background"), "var(--border)");
  // Above the body that follows the head, which paints its own background.
  assert.equal(declaration(line, "z-index"), "1");
}

test("the session bar carries the hairline and the text sizes of the design (#2390)", () => {
  const design = stylesheet("design.css");

  assertHairline(design, ".task-head");
  const line = declarations(design, ".task-head::after");
  assert.equal(declaration(line, "left"), "0");
  assert.equal(declaration(line, "right"), "0");
  assert.equal(declaration(declarations(design, ".task-head-title"), "font-size"), "14px");
  assert.equal(declaration(declarations(design, ".task-head-meta"), "font-size"), "13px");
});

test("the hairline continues under the workspace panel's head (#2390)", () => {
  const design = stylesheet("design.css");

  assertHairline(design, ".panel-head");
  const line = declarations(design, ".panel-head::after");
  assert.equal(declaration(line, "left"), "0");
  assert.equal(declaration(line, "right"), "0");
});

test("the two heads sit level and their hairlines join (#2390)", () => {
  const design = stylesheet("design.css");

  // workspace.css pads the panel's top by 20px, which put its head below the session bar.
  assert.equal(declaration(declarations(design, ".workspace-panel"), "padding-top"), "0");
  // Beside the conversation column the line reaches back across the panel's 18px side
  // padding, its 1px border and the 6px gutter, and forward to the window edge.
  const joined = declarations(design, ".workspace-panel:not(.is-fullscreen) .panel-head::after");
  assert.equal(declaration(joined, "left"), "-25px");
  assert.equal(declaration(joined, "right"), "-18px");
});

test("workspace group icons and labels share a fixed text line (#2390)", () => {
  const design = stylesheet("design.css");

  const tab = declarations(design, ".panel-group-tab");
  assert.equal(declaration(tab, "display"), "inline-flex");
  assert.equal(declaration(tab, "align-items"), "center");
  assert.equal(declaration(tab, "line-height"), "16px");
});
