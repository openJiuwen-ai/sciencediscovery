// Static contract for the loading page's first-run/daily copy split
// (issue #1849 symptom A).
//
// The page's inline script cannot be imported, so the two halves are pinned
// here instead: the shipped markup must default to the DAILY copy, the inline
// script must read the synchronous `firstRun` bridge flag, and the copy strings
// it applies in the first-run branch must match loadingCopy(true) verbatim.
// Without this, editing loading-stage.ts and loading.html separately silently
// drifts them apart — the failure mode this whole change exists to prevent.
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

const daily = loadingCopy(false);
const firstWin = loadingCopy(true, "win32");
const firstMac = loadingCopy(true, "darwin");

test("loading.html ships the daily copy as the markup default", () => {
  // A daily start is the overwhelmingly common case, so it must be correct
  // even if the bridge is unavailable (plain browser, or a preload regression).
  assert.match(html, new RegExp(`id="heading"[^>]*>${daily.heading}<`));
  assert.match(html, new RegExp(`id="boot-sub"[^>]*>${daily.sub}<`));
  assert.match(html, new RegExp(`id="boot-hint"[^>]*>${daily.hint}<`));
});

test("loading.html default markup carries no first-run wording", () => {
  // Take the body up to the inline script, so the JS that *sets* the first-run
  // copy is not mistaken for shipped default text.
  const markupOnly = html.slice(0, html.indexOf("<script>"));
  assert.doesNotMatch(markupOnly, /首次/);
  assert.doesNotMatch(markupOnly, /Python 环境/);
});

test("loading.html reads the synchronous firstRun flag from the bridge", () => {
  // sendSync-backed, not a stage payload: the first pushStage races the
  // page's listener (see preload.firstRun).
  assert.match(html, /window\.sdShell\.firstRun/);
  assert.doesNotMatch(html, /s\.firstRun/, "must not travel in the stage payload");
});

test("loading.html first-run copy matches loadingCopy() verbatim", () => {
  // Both platform variants are asserted so a one-sided edit fails here.
  assert.ok(html.includes(firstWin.heading), "first-run heading drifted");
  assert.ok(html.includes(firstWin.sub), "Windows first-run subtitle drifted");
  assert.ok(html.includes(firstMac.sub), "macOS first-run subtitle drifted");
  assert.ok(html.includes(firstWin.hint), "first-run hint drifted");
});

test("loading.html references only ids that exist in the markup", () => {
  // Same class of guard as wizard-dom.test.ts: a renamed id turns the copy
  // swap into a silent no-op.
  const ids = new Set<string>();
  for (const m of html.matchAll(/id="([a-z0-9-]+)"/gi)) ids.add(m[1]);
  for (const m of html.matchAll(/getElementById\("([a-z0-9-]+)"\)/gi)) {
    assert.ok(ids.has(m[1]), `getElementById("${m[1]}") has no matching id in the markup`);
  }
});
