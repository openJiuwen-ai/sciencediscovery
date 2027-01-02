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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { MAX_SNIPPET_CHARS, snippetFor } from "./snippet.js";

/** True when `text` carries a surrogate half without its partner, which a cut
 *  in the middle of an emoji would produce. */
function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

test("the snippet is the line that matched, with an ellipsis where the line was cut", () => {
  // The prefix is longer than the context window, and the tail longer than what
  // the budget leaves, so this line is cut on both sides.
  const prefix = "前面这段铺垫里没有任何要查的词，".repeat(2);
  const content = [
    "第一行与查询无关，只是一段铺垫文字。",
    `${prefix}membrane pressure，${"后面还有更多解释性内容，".repeat(20)}`,
    "最后一行也与查询无关。",
  ].join("\n");
  const snippet = snippetFor(content, "membrane pressure");
  assert.ok(snippet !== undefined);
  assert.match(snippet, /membrane pressure/u, "the matched phrase is kept whole");
  assert.match(snippet, /^…/u, "the cut before it is marked");
  assert.match(snippet, /…$/u, "and the cut after it");
  assert.doesNotMatch(snippet, /铺垫文字|最后一行/u, "no other line leaks into the snippet");
  assert.doesNotMatch(snippet, /\n/u, "a snippet is one line");
  assert.ok(snippet.length <= MAX_SNIPPET_CHARS, `snippet is ${snippet.length} code units`);
});

test("a short line is returned whole, without a leading ellipsis", () => {
  const snippet = snippetFor("membrane pressure was stable", "MEMBRANE");
  assert.equal(snippet, "membrane pressure was stable", "short lines need no trimming markers");
});

test("matching is case-insensitive and the query is trimmed", () => {
  assert.equal(snippetFor("Pressure rose 8%", "  pressure  "), "Pressure rose 8%");
});

test("only one occurrence is reported: the first line by default, the last line from the end", () => {
  const content = ["alpha needle", "beta", "gamma needle"].join("\n");
  assert.equal(snippetFor(content, "needle"), "alpha needle");
  assert.equal(snippetFor(content, "needle", { fromEnd: true }), "gamma needle");
});

test("an empty query or an empty body has no snippet", () => {
  assert.equal(snippetFor("anything at all", "   "), undefined);
  assert.equal(snippetFor("", "needle"), undefined);
  assert.equal(snippetFor("\n\n\n", "needle"), undefined);
});

test("an over-long matching line is clipped to the budget, not returned whole", () => {
  const content = `start ${"x".repeat(1_000)} needle ${"y".repeat(1_000)} end`;
  const snippet = snippetFor(content, "needle");
  assert.ok(snippet !== undefined);
  assert.ok(snippet.length <= MAX_SNIPPET_CHARS, `snippet is ${snippet.length} code units`);
  assert.match(snippet, /needle/u);
  assert.match(snippet, /^…/u);
  assert.match(snippet, /…$/u);
});

test("white space inside the matched line collapses to single spaces", () => {
  const snippet = snippetFor("a\tb   needle    c\nd", "needle");
  assert.equal(snippet, "a b needle c");
});

test("a cut never splits a surrogate pair", () => {
  // The context window starts exactly on the emoji's second half: a naive slice
  // at that offset would begin with a lone low surrogate.
  const content = `${"a".repeat(5)}😀${"b".repeat(29)}needle tail`;
  const snippet = snippetFor(content, "needle");
  assert.ok(snippet !== undefined);
  assert.equal(hasLoneSurrogate(snippet), false, `no lone surrogate in ${JSON.stringify(snippet)}`);
  assert.match(snippet, /😀/u, "the emoji survives whole");
});

test("a body that repeats the query across lines reports exactly one of them", () => {
  const content = ["needle one", "needle two", "needle three"].join("\r\n");
  assert.equal(snippetFor(content, "needle"), "needle one");
  assert.equal(snippetFor(content, "needle", { fromEnd: true }), "needle three");
});

test("a match close to the whole budget is cut with an ellipsis that says so", () => {
  // The trailing ellipsis has to be decided after the clip: reserving it up
  // front and then clipping the slice again leaves a bare cut.
  assert.equal(snippetFor("a".repeat(200), "a".repeat(200)), `${"a".repeat(199)}…`);
  const near = snippetFor("a".repeat(200), "a".repeat(197));
  assert.ok(near !== undefined);
  assert.equal(near, `${"a".repeat(199)}…`);
  assert.match(near, /…$/u, "the cut after the match is marked");
  assert.match(near, new RegExp("a".repeat(197), "u"), "the query itself is kept whole");
});

test("a case mapping that changes length does not shift the window past the match", () => {
  // U+0130 lowercases to two UTF-16 units, so an offset taken from the lowered
  // copy drifts right by one per character; forty of them push a 30-unit window
  // past the match and the snippet would explain nothing.
  const snippet = snippetFor(`${"İ".repeat(40)} needle tail`, "needle");
  assert.ok(snippet !== undefined);
  assert.match(snippet, /needle/u, `the match survives: ${JSON.stringify(snippet)}`);
});

test("a query whose own lowercase form changes length keeps its window too", () => {
  // Here the `i` flag cannot fold the needle (`İstanbul`), so the lowered
  // offset is the one that is used — and it must be translated back, or forty
  // `İ` before the match put the window past it.
  const content = `${"İ".repeat(40)}İstanbul and more text ${"x".repeat(120)}`;
  const snippet = snippetFor(content, "İstanbul");
  assert.ok(snippet !== undefined);
  assert.match(snippet, /İstanbul/u, `the match survives: ${JSON.stringify(snippet)}`);
});

test("a word-final sigma that lowercases to the other form still matches", () => {
  // Lowering is context-sensitive: "ΟΣ".toLocaleLowerCase() is "ος" (final ς),
  // which does not contain the needle "σ", so asking the lowered copy first
  // would report no hit for a line that literally contains Σ.
  assert.equal(snippetFor("ΟΣ", "Σ"), "ΟΣ");
  assert.equal(snippetFor("ΑΣ", "Σ"), "ΑΣ");
});
