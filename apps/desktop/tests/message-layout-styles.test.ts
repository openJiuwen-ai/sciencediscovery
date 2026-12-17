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

test("the reader's bubble is as tall as the design's (#2391)", () => {
  const design = stylesheet("design.css");

  // 23px of line height and 15px above and below it: a one-line bubble is 53px.
  const bubble = declarations(design, ".message.user .body");
  assert.equal(declaration(bubble, "padding"), "15px 18px");
  assert.equal(declaration(bubble, "line-height"), "23px");
});

test("the assistant's answer follows the reader's question closely, with the copy action kept in flow (#2391)", () => {
  const design = stylesheet("design.css");

  // The older sheet in conversation.css leaves 18px under every message; the
  // design puts the answer right behind the question.
  assert.equal(declaration(declarations(design, ".message.user"), "margin-bottom"), "0");
  assert.equal(declaration(declarations(design, ".message.user + .message.assistant"), "margin-top"), "-18px");
  // The copy action stays a row of its own under the bubble, only closer to it.
  const copy = declarations(design, ".user-answer-tools");
  assert.equal(declaration(copy, "margin"), "-12px 2px 0 0");
  assert.equal(declaration(copy, "justify-content"), "flex-end");
});

test("the conversation's text has the design's sizes (#2391, item T1)", () => {
  const design = stylesheet("design.css");

  // The answer's prose, the assistant's name and the run's status line.
  const prose = declarations(design, ".message .text");
  assert.equal(declaration(prose, "font-size"), "14px");
  assert.equal(declaration(prose, "line-height"), "22px");
  assert.equal(declaration(declarations(design, ".assistant-head .role"), "font-size"), "13px");
  assert.equal(declaration(declarations(design, ".msg-collapse > summary"), "font-size"), "13px");
});

test("ordered answer lists keep the number beside the design's text column (#2400)", () => {
  const design = stylesheet("design.css");

  // A document preview and a subagent reply keep the plain list, so the
  // gutter is scoped to a message.
  const plain = declarations(design, ".text ol");
  assert.equal(declaration(plain, "padding-left"), "22px");
  assert.equal(declaration(plain, "list-style"), undefined);

  const list = declarations(design, ".message .text ol");
  assert.equal(declaration(list, "padding-left"), "0");
  assert.equal(declaration(list, "list-style"), "none");

  // A counter of our own would renumber a list the author started above 1
  // (`<ol start="5">`), and would ignore `reversed` and per-item `value`.
  assert.equal(declaration(list, "counter-reset"), undefined);

  const item = declarations(design, ".message .text ol > li");
  assert.equal(declaration(item, "padding-left"), "46px");
  assert.equal(declaration(item, "counter-increment"), undefined);

  const marker = declarations(design, ".message .text ol > li::before");
  assert.equal(declaration(marker, "left"), "14px");
  assert.equal(declaration(marker, "content"), 'counter(list-item) "."');
});
