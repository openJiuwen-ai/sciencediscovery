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

/**
 * Every class the evolve screens put on an element has a rule behind it.
 *
 * This has now failed silently twice, the same way both times: a wholesale
 * block replacement in `evolve.css` swallowed neighbouring rules, the markup
 * kept referencing the class, and the element rendered bare. The correction
 * box became a two-row postage stamp; the artifact page's "make this better"
 * button was crushed by its flex row into one character per line. Nothing
 * type-checks a className against a stylesheet, no unit test renders CSS, so
 * the only detector was a person looking at the screen — the slowest and most
 * annoyed detector there is.
 *
 * The check is textual on purpose: no DOM, no build. A class is "covered" when
 * it appears as a selector token anywhere in the stylesheet bundle. That is
 * deliberately weak — it cannot see a wrong rule, only a vanished one — and a
 * vanished one is exactly the accident this exists to catch.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "../src");

/** The screens this guards: the evolve surfaces plus the artifact header that
 *  carries the evolve entry point. */
const COMPONENT_FILES = [
  ...readdirSync(join(src, "evolve")).filter((name) => name.endsWith(".tsx"))
    .map((name) => join(src, "evolve", name)),
  join(src, "ScientificArtifacts.tsx"),
];

/** Classes owned by surfaces other than the evolve stylesheet. The artifact
 *  modal's own chrome is styled elsewhere; this test only vouches for the
 *  classes the evolve work introduced. */
const FOREIGN = /^(?!evolve-|artifact-evolve)/;

function classesIn(source: string): string[] {
  const found = new Set<string>();
  // Literal className="a b" and the template/ternary halves that appear as
  // plain strings. Computed names the regex cannot see are not guarded — the
  // cost of guarding them would be executing the component.
  for (const match of source.matchAll(/className=(?:"([^"]+)"|\{`([^`]+)`\}|\{[^}]*?"([^"]+)"[^}]*?\})/g)) {
    for (const chunk of (match[1] ?? match[2] ?? match[3] ?? "").split(/\s+/)) {
      const name = chunk.trim().replace(/\$\{[^}]*\}/g, "").replace(/["'`]+$/, "");
      // A trailing hyphen is a template prefix (`evolve-diff-${kind}`): the
      // full names are dynamic and this check cannot vouch for them.
      if (!name || name.endsWith("-") || name.includes("$") || FOREIGN.test(name)) continue;
      found.add(name);
    }
  }
  return [...found];
}

test("every evolve class in the markup still has a rule in the stylesheet", () => {
  const stylesheet = readFileSync(join(src, "styles/evolve.css"), "utf-8");
  const missing: string[] = [];
  for (const file of COMPONENT_FILES) {
    const source = readFileSync(file, "utf-8");
    for (const name of classesIn(source)) {
      // A selector token, not a substring: `.evolve-draft` must not vouch for
      // `.evolve-draft-risks`.
      const token = new RegExp(`\\.${name.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}(?![\\w-])`);
      if (!token.test(stylesheet)) missing.push(name);
    }
  }
  assert.deepEqual(
    missing.sort(),
    [],
    `these classes are used in the markup but have no rule in the stylesheet — most likely `
    + `another wholesale replacement swallowed them: ${missing.join(", ")}`,
  );
});

test("an auto-approved network notice wraps instead of clipping the grant it records", () => {
  const timeline = readFileSync(join(src, "styles/timeline.css"), "utf-8");
  const workspace = readFileSync(join(src, "styles/workspace.css"), "utf-8");
  // The notice is one more audit row in the timeline, so it keeps the same
  // configured width instead of a width of its own.
  assert.match(timeline, /\.run-timeline > \.timeline-permission,\s*\.run-timeline > \.boundary-note\s*\{[^}]*width:\s*calc\(100% - var\(--timeline-gutter\)\);/);
  // A runner, two hosts and a purpose do not fit one line, and the generic
  // boundary note ellipsises exactly the part that says what was granted.
  assert.match(workspace, /\.boundary-note\.network-authorization p\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*white-space:\s*pre-wrap;/);
  // Every block with this selector, not just the first: a later duplicate
  // that reintroduced the single-line rule would win the cascade while the
  // assertion above still matched the rule it replaced.
  const wrapping = [...workspace.matchAll(/\.boundary-note\.network-authorization p\s*\{([^}]*)\}/g)];
  assert.notEqual(wrapping.length, 0, "the notice has no rule of its own");
  for (const [, declarations] of wrapping) {
    assert.doesNotMatch(declarations, /white-space:\s*nowrap|text-overflow:\s*ellipsis/);
  }
});

test("an Auto approval line wraps its reason instead of clipping it", () => {
  const workspace = readFileSync(join(src, "styles/workspace.css"), "utf-8");
  // The reason is a policy sentence, so the generic single-line boundary note
  // would cut it off before the reader learns what Auto allowed.
  assert.match(workspace, /\.boundary-note\.auto-approved p\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*white-space:\s*pre-wrap;/);
  const wrapping = [...workspace.matchAll(/\.boundary-note\.auto-approved p\s*\{([^}]*)\}/g)];
  assert.notEqual(wrapping.length, 0, "the Auto line has no rule of its own");
  for (const [, declarations] of wrapping) {
    assert.doesNotMatch(declarations, /white-space:\s*nowrap|text-overflow:\s*ellipsis/);
  }
});

test("model wizard copy can shrink beside actions and reset its basis in the narrow column", () => {
  const settings = readFileSync(join(src, "styles/settings.css"), "utf-8");
  const responsive = readFileSync(join(src, "styles/responsive.css"), "utf-8");
  // This guards the sizing chain only. Actual CJK geometry and reachable
  // controls are checked by journey-model-connect-wizard with real fonts.
  assert.match(settings, /\.wizard-header-desc\s*\{[^}]*flex:\s*1 1 20rem;[^}]*min-width:\s*0;/);
  assert.match(settings, /\.wizard-fetch-side\s*\{[^}]*flex:\s*1 1 18rem;[^}]*max-width:\s*100%;/);
  assert.match(settings, /\.wizard-actions\s*\{[^}]*flex:\s*0 0 auto;/);
  assert.match(settings, /\.wizard-footer-row\s*\{[^}]*flex-wrap:\s*wrap;[^}]*align-items:\s*flex-start;/);
  assert.match(responsive, /\.wizard-footer-row\s*\{[^}]*flex-direction:\s*column;/);
  // A horizontal flex basis must not turn into an 18rem height on phones.
  assert.match(responsive, /\.wizard-fetch-side\s*\{[^}]*flex:\s*0 1 auto;/);
});
