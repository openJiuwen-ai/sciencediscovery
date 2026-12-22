// Static contract for the loading page's shipped default copy (issue #2335).
//
// The page's inline script cannot be imported, so this pins the half that the
// script does NOT supply: the markup must render the DAILY copy before any
// bridge answer arrives, because that is what almost every launch is and what
// a plain browser (no preload) will always see. The first-run strings are not
// duplicated here — they come from loadingCopy() through the bridge, and
// loading-wiring.test.ts asserts the page does not carry its own copy.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { loadingCopy } from "../src/loading-stage.ts";

const html = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "src", "loading.html"),
  "utf8",
);

const daily = loadingCopy(false, "win32", true);
const dailyNonLazy = loadingCopy(false, "darwin", false);

test("loading.html ships the daily copy as the markup default", () => {
  // Correct even if the bridge is unavailable (plain browser, preload regression).
  assert.match(html, new RegExp(`id="heading"[^>]*>${daily.heading}<`));
  assert.match(html, new RegExp(`id="boot-sub"[^>]*>${daily.sub}<`));
  assert.match(html, new RegExp(`id="boot-hint"[^>]*>${daily.hint}<`));
});

test("the markup default carries no first-run wording", () => {
  // Everything before the inline script is what renders before any JS runs.
  const markupOnly = html.slice(0, html.indexOf("<script>"));
  assert.doesNotMatch(markupOnly, /首次/);
  assert.doesNotMatch(markupOnly, /Python 环境/);
  assert.doesNotMatch(markupOnly, /运行时/);
  assert.doesNotMatch(markupOnly, /几分钟/);
});

test("the daily copies of both launch modes are distinguishable", () => {
  // The bridge supplies whichever one main.ts computed; this asserts the pure
  // function actually distinguishes them.
  assert.notEqual(daily.sub, dailyNonLazy.sub);
  assert.match(daily.sub, /十几秒/);
  assert.doesNotMatch(dailyNonLazy.sub, /十几秒/);
  assert.equal(daily.heading, dailyNonLazy.heading);
});

test("loading.html references only ids that exist in the markup", () => {
  // Same guard class as wizard-dom.test.ts: a renamed id turns the copy
  // application into a silent no-op.
  const ids = new Set<string>();
  for (const m of html.matchAll(/id="([a-z0-9-]+)"/gi)) ids.add(m[1]);
  for (const m of html.matchAll(/getElementById\("([a-z0-9-]+)"\)/gi)) {
    assert.ok(ids.has(m[1]), `getElementById("${m[1]}") has no matching id in the markup`);
  }
  // The three copy targets must be named in the markup, not looked up by class.
  for (const id of ["heading", "boot-sub", "boot-hint"]) {
    assert.ok(ids.has(id), `loading.html is missing id="${id}"`);
  }
});
