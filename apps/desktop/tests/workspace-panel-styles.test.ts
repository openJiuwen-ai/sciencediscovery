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

import { PANEL_MAX_WIDTH, PANEL_MIN_CHAT_WIDTH, PANEL_SHELL_RESERVE, clampPanelWidth } from "../src/app/panel-width.js";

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

test("the panel can take about 70% of a 1920px window, as the design does (#2393)", () => {
  const ceiling = clampPanelWidth(PANEL_MAX_WIDTH, 1920);

  // The design's panel is 1336px of 1920; the transcript keeps its own minimum.
  assert.equal(ceiling, 1324);
  assert.equal(ceiling, 1920 - PANEL_SHELL_RESERVE - PANEL_MIN_CHAT_WIDTH);
  assert.ok(Math.abs(ceiling / 1920 - 0.70) < 0.02);
});

test("the artifact list keeps compact rows without an added selection bar (#2393)", () => {
  const design = stylesheet("design.css");

  assert.equal(declaration(declarations(design, ".panel-list-row"), "min-height"), "36px");
  assert.doesNotMatch(design, /\.panel-output > \.panel-list-row \+ \.panel-list-row\s*\{/);
  assert.doesNotMatch(design, /\.panel-list-row\.is-active::before\s*\{/);
  assert.equal(declaration(declarations(design, ".panel-list-row.is-active"), "background"), "#ededed");
});

test("the document's table rows are as short as the design's (#2393)", () => {
  const design = stylesheet("design.css");

  assert.equal(declaration(declarations(design, ".doc-body .text td"), "padding"), "3px 10px");
  assert.equal(declaration(declarations(design, ".doc-body .text th"), "padding"), "3px 10px");
});
