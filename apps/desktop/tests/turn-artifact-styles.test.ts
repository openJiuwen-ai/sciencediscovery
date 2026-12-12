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

test("an artifact card has the design's size and title (#2392)", () => {
  const sheet = stylesheet("conversation.css");

  // A 40px tile with 20px above and below it, inside a 1px border: 83px.
  const card = declarations(sheet, ".turn-artifact");
  assert.equal(declaration(card, "padding"), "20px 16px");
  const badge = declarations(sheet, ".turn-artifact .file-badge");
  assert.equal(declaration(badge, "width"), "40px");
  assert.equal(declaration(badge, "height"), "40px");
  const name = declarations(sheet, ".turn-artifact-name");
  assert.equal(declaration(name, "font-size"), "14px");
  assert.equal(declaration(name, "font-weight"), "600");
});

test("the cards stand one per line (#2392)", () => {
  const sheet = stylesheet("conversation.css");

  assert.equal(declaration(declarations(sheet, ".turn-artifacts-list"), "grid-template-columns"), "minmax(0, 1fr)");
});

test("the chevron sits at the card's far edge (#2392)", () => {
  const sheet = stylesheet("conversation.css");

  const chevron = declarations(sheet, ".turn-artifact-chev");
  assert.equal(declaration(chevron, "margin-left"), "auto");
  assert.equal(declaration(chevron, "flex"), "0 0 auto");
});
