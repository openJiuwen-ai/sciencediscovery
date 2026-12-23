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

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function normalize(selector: string): string {
  return selector.trim().replace(/\s+/g, " ");
}

/** Split a stylesheet into top-level rules and `@media` bodies. */
function scan(css: string): { top: Array<{ selectors: string[]; body: string }>; media: Map<string, string> } {
  const source = stripComments(css);
  const top: Array<{ selectors: string[]; body: string }> = [];
  const media = new Map<string, string>();
  let depth = 0;
  let preludeStart = 0;
  let bodyStart = 0;
  let prelude = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === "{") {
      if (depth === 0) {
        prelude = source.slice(preludeStart, index);
        bodyStart = index + 1;
      }
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        const head = prelude.trim();
        const body = source.slice(bodyStart, index);
        if (head.startsWith("@media")) media.set(normalize(head), body);
        else {
          top.push({
            selectors: head.split(",").map(normalize),
            body,
          });
        }
        preludeStart = index + 1;
      }
    } else if (character === ";" && depth === 0) {
      preludeStart = index + 1;
    }
  }
  return { top, media };
}

function declarations(css: string, selector: string, media?: string): string {
  const wanted = normalize(selector);
  const tree = scan(css);
  const rules = media === undefined
    ? tree.top
    : scan(tree.media.get(normalize(media)) ?? "").top;
  const blocks = rules.filter(rule => rule.selectors.includes(wanted)).map(rule => rule.body);
  assert.ok(blocks.length > 0, `no ${media ?? "top-level"} rule for ${selector}`);
  return blocks.join(";");
}

function declaration(block: string, property: string): string | undefined {
  const values = [...block.matchAll(new RegExp(`(?:^|[\\s;])${property}:\\s*([^;]+);`, "g"))];
  return values.at(-1)?.[1]?.trim();
}

function positiveMinHeight(value: string | undefined): boolean {
  if (value === undefined) return false;
  const match = value.match(/^(\d+(?:\.\d+)?)(rem|px|em)$/);
  if (!match) return false;
  return Number(match[1]) > 0;
}

const STARTING_HIDDEN = ":root:has(.jw-banner) .app-shell.workspace-hidden > .main-area:has(> .research-package-resume)";
const STARTING_1100 = ":root:has(.jw-banner) .app-shell > .main-area:has(> .research-package-resume)";
const STARTING_1151_SIDEBAR = ":root:has(.jw-banner) .app-shell:not(.sidebar-hidden) > .main-area:has(> .research-package-resume)";
const MEDIA_1100 = "@media (max-width: 1100px)";
const MEDIA_1151 = "@media (max-width: 1151px)";

test("the start banner stays a painted overlay and does not become click-through", () => {
  const overlays = stylesheet("overlays.css");
  const banner = declarations(overlays, ".jw-banner");
  assert.equal(declaration(banner, "position"), "fixed");
  assert.equal(declaration(banner, "right"), "1rem");
  assert.equal(declaration(banner, "bottom"), "1rem");
  assert.notEqual(declaration(banner, "pointer-events"), "none");
  assert.doesNotMatch(stripComments(overlays), /body:has\(\.jw-banner\).*main-area/);
});

test("design.css already lets the conversation shrink, so the starting slot must give it a floor", () => {
  const design = stylesheet("design.css");
  const conversation = declarations(design, ".conversation");
  assert.equal(declaration(conversation, "flex"), "1 1 auto");
  assert.equal(declaration(conversation, "min-height"), "0");
  assert.equal(declaration(conversation, "overflow-y"), "auto");
  const main = declarations(design, ".main-area");
  assert.equal(declaration(main, "overflow"), "hidden");
  assert.equal(declaration(main, "min-height"), "0");
});

test("shell.css hides the task panel at 1100px always and at 1151px only with the sidebar up", () => {
  const shell = stylesheet("shell.css");
  const tree = scan(shell);
  const hide1100 = declarations(shell, ".workspace-panel", MEDIA_1100);
  assert.equal(declaration(hide1100, "display"), "none !important");
  const hide1151 = declarations(shell, ".app-shell:not(.sidebar-hidden) .workspace-panel", MEDIA_1151);
  assert.equal(declaration(hide1151, "display"), "none !important");
  assert.equal(tree.media.has(MEDIA_1100), true);
  assert.equal(tree.media.has(MEDIA_1151), true);
  assert.doesNotMatch(
    stripComments(tree.media.get(MEDIA_1151) ?? ""),
    /(?:^|[,{])\s*\.workspace-panel\s*\{/,
  );
});

test("ready snapshot resume keeps the original nowrap strip", () => {
  const css = stylesheet("research-package.css");
  const resume = declarations(css, ".research-package-resume");
  assert.equal(declaration(resume, "display"), "flex");
  assert.equal(declaration(resume, "flex-wrap"), undefined);
  assert.equal(declaration(resume, "margin"), "0 28px 12px");
});

test("starting snapshot keeps a positive conversation height and a scrolling main column", () => {
  const css = stylesheet("research-package.css");
  const column = declarations(css, STARTING_HIDDEN);
  assert.equal(declaration(column, "overflow-y"), "auto");
  assert.equal(declaration(column, "overflow-x"), "hidden");

  const conversation = declarations(css, `${STARTING_HIDDEN} > .conversation`);
  const minHeight = declaration(conversation, "min-height");
  assert.equal(positiveMinHeight(minHeight), true, `conversation min-height must stay positive, got ${minHeight}`);
  assert.notEqual(minHeight, "0");
  assert.equal(declaration(conversation, "overflow-y"), "auto");

  const history = declarations(css, `${STARTING_HIDDEN} > .history-channel-status`);
  const cases = declarations(css, `${STARTING_HIDDEN} > .case-index-status`);
  const resume = declarations(css, `${STARTING_HIDDEN} > .research-package-resume`);
  assert.equal(declaration(history, "flex-shrink"), "0");
  assert.equal(declaration(cases, "flex-shrink"), "0");
  assert.equal(declaration(resume, "flex-shrink"), "0");
  assert.equal(declaration(resume, "margin-bottom"), "calc(1rem + 5.75rem)");
});

test("panel hide breakpoints match shell.css instead of a blanket 1151px rule", () => {
  const css = stylesheet("research-package.css");
  const tree = scan(css);

  const column1100 = declarations(css, STARTING_1100, MEDIA_1100);
  assert.equal(declaration(column1100, "overflow-y"), "auto");
  const conversation1100 = declarations(css, `${STARTING_1100} > .conversation`, MEDIA_1100);
  const minHeight1100 = declaration(conversation1100, "min-height");
  assert.equal(positiveMinHeight(minHeight1100), true, `1100px conversation min-height must stay positive, got ${minHeight1100}`);
  assert.notEqual(minHeight1100, "0");

  const column1151 = declarations(css, STARTING_1151_SIDEBAR, MEDIA_1151);
  assert.equal(declaration(column1151, "overflow-y"), "auto");
  const conversation1151 = declarations(css, `${STARTING_1151_SIDEBAR} > .conversation`, MEDIA_1151);
  const minHeight1151 = declaration(conversation1151, "min-height");
  assert.equal(positiveMinHeight(minHeight1151), true, `1151px conversation min-height must stay positive, got ${minHeight1151}`);
  assert.notEqual(minHeight1151, "0");

  const media1151 = tree.media.get(MEDIA_1151) ?? "";
  assert.match(media1151, /\.app-shell:not\(\.sidebar-hidden\)/);
  assert.doesNotMatch(
    stripComments(media1151),
    /:root:has\(\.jw-banner\) \.app-shell > \.main-area:has\(> \.research-package-resume\)/,
  );
  assert.throws(
    () => declarations(css, STARTING_1100, MEDIA_1151),
    /no @media \(max-width: 1151px\) rule/,
  );
});

test("the starting slot is not applied to every main column or every 1151px shell", () => {
  const css = stripComments(stylesheet("research-package.css"));
  assert.doesNotMatch(css, /body:has\([^)]*jw-banner[^)]*\)[^{]*\.main-area\s*\{/);
  assert.doesNotMatch(css, /:root:has\(\.jw-banner\)\s+\.main-area\s*\{/);
  assert.match(css, /\.app-shell\.workspace-hidden > \.main-area:has\(> \.research-package-resume\)/);
  assert.doesNotMatch(
    css,
    /@media \(max-width: 1151px\) \{[^}]*:root:has\(\.jw-banner\) \.app-shell > \.main-area:has\(> \.research-package-resume\)/,
  );
});
