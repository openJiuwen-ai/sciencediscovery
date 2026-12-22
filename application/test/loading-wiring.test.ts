// Wiring contract for the first-run flag and the loading page copy (issue #2335).
//
// The two pure-function suites (loading-stage.test.ts, loading-copy.test.ts)
// pin WHAT the copy says. This file pins HOW it reaches the page, because the
// wiring is what makes it appear at all — and every link in it can be removed
// with those suites still green:
//
//   main.ts  assigns provisioningThisRun BEFORE showLoading()
//            (assigning it after — where it was before — renders the daily
//            copy on a real first run, the exact bug being fixed, just reversed)
//   main.ts  records the launch mode the stack is spawned with
//   main.ts  registers the synchronous sd-shell:first-run handler
//   preload  reads it with sendSync (an async invoke would race the page)
//   loading  applies the copy the bridge returns
//
// Static contract in the style of wizard-dom.test.ts / startup-wiring.test.ts:
// the repository has no DOM harness for these pages, so the source is asserted
// directly.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { loadingCopy, stageProgress } from "../src/loading-stage.ts";

const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const mainTs = readFileSync(join(src, "main.ts"), "utf8");
const preloadTs = readFileSync(join(src, "preload.ts"), "utf8");
const loadingHtml = readFileSync(join(src, "loading.html"), "utf8");

/** Strip // and /* *\/ comments so prose cannot be mistaken for code. */
function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => {
      // Keep string literals intact: only cut at a // that follows code.
      const at = line.indexOf("//");
      if (at < 0) return line;
      const before = line.slice(0, at);
      const quotes = (before.match(/"/g) ?? []).length;
      return quotes % 2 === 0 ? before : line;
    })
    .join("\n");
}

/** The body of `async function startupFlow`, up to the next top-level brace. */
function startupFlowBody(): string {
  const start = mainTs.indexOf("async function startupFlow(");
  assert.ok(start >= 0, "startupFlow is missing from main.ts");
  // Walk braces so a nested block cannot end the scan early.
  const open = mainTs.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < mainTs.length; i += 1) {
    if (mainTs[i] === "{") depth += 1;
    else if (mainTs[i] === "}") {
      depth -= 1;
      if (depth === 0) return stripComments(mainTs.slice(open, i + 1));
    }
  }
  throw new Error("unbalanced braces in startupFlow");
}

test("main.ts decides provisioningThisRun before the loading page loads", () => {
  // Ordering matters: the page reads the flag synchronously while parsing, so
  // deciding it after showLoading() hands the page a stale false.
  const body = startupFlowBody();
  const assign = body.indexOf("provisioningThisRun =");
  const show = body.indexOf("showLoading();");
  assert.ok(assign >= 0, "provisioningThisRun is never assigned in startupFlow");
  assert.ok(show >= 0, "startupFlow no longer calls showLoading()");
  assert.ok(
    assign < show,
    "provisioningThisRun must be assigned BEFORE showLoading(), or the page reads a stale flag",
  );
});

test("main.ts records the launch mode the stack is spawned with", () => {
  // The countdown and the copy depend on whether jiuwenswarm blocks the window,
  // so the flag the shell actually uses must reach the page. Both spawn sites
  // set it from the same inplaceEnv the child inherits.
  assert.match(mainTs, /lazyJiuwenThisRun = inplaceEnv\.SCIENCE_AGENT_LAZY_JIUWEN === "1"/);
  assert.equal(
    (mainTs.match(/lazyJiuwenThisRun = inplaceEnv\.SCIENCE_AGENT_LAZY_JIUWEN === "1"/g) ?? []).length,
    2,
    "both spawn sites (ensureBackend and startWizardBackend) must record the mode",
  );
  // Seeded before any spawn so the first render is already correct.
  assert.match(mainTs, /let lazyJiuwenThisRun = !IS_DARWIN/);
  // Both estimate and copy consume it.
  assert.match(mainTs, /stageProgress\(stage, provisioningThisRun, lazyJiuwenThisRun\)/);
});

test("main.ts answers sd-shell:first-run synchronously with the copy", () => {
  // ipcMain.on + event.returnValue is the sendSync shape; ipcMain.handle would
  // be async and reintroduce the race.
  assert.match(mainTs, /ipcMain\.on\("sd-shell:first-run"/);
  assert.match(mainTs, /event\.returnValue = \{ firstRun: provisioningThisRun, copy: loadingCopyThisRun\(\) \}/);
  // The copy must come from the pure function, not a second inline literal.
  assert.match(mainTs, /return loadingCopy\(provisioningThisRun, process\.platform, lazyJiuwenThisRun\)/);
});

test("preload reads the flag with sendSync and keeps a safe fallback", () => {
  assert.match(preloadTs, /ipcRenderer\.sendSync\("sd-shell:first-run"\)/);
  // invoke() would resolve after the page already rendered.
  assert.doesNotMatch(preloadTs, /invoke\("sd-shell:first-run"\)/);
  // A plain browser has no bridge; the fallback must be the DAILY copy, since
  // guessing "first run" would show a multi-minute warning on a routine start.
  const fallback = loadingCopy(false, "win32", true);
  assert.ok(preloadTs.includes(fallback.heading), "preload fallback heading is not the daily copy");
  assert.ok(preloadTs.includes(fallback.sub), "preload fallback subtitle is not the daily copy");
  assert.ok(preloadTs.includes(fallback.hint), "preload fallback hint is not the daily copy");
});

test("loading.html applies the bridge copy instead of hardcoding it", () => {
  assert.match(loadingHtml, /window\.sdShell\.firstRun/);
  assert.match(loadingHtml, /shellCopy\.copy\.heading/);
  assert.match(loadingHtml, /shellCopy\.copy\.sub/);
  assert.match(loadingHtml, /shellCopy\.copy\.hint/);
  // The first-run sentences must live in loading-stage.ts only — a second copy
  // in the page is how the two halves drift apart.
  const scriptStart = loadingHtml.indexOf("<script>");
  const script = loadingHtml.slice(scriptStart);
  assert.doesNotMatch(script, /首次启动需要准备运行时/, "first-run copy is duplicated in the page script");
  assert.doesNotMatch(script, /沙箱为 macOS 内置/, "macOS copy is duplicated in the page script");
  // No platform-branch copy override left in the page: the shell owns it now.
  assert.doesNotMatch(script, /sdShell\??\.platform === "darwin"/, "old darwin copy override is still in the page");
});

test("the estimates the page will receive match the pure function", () => {
  // Cheap end-to-end sanity: the numbers main.ts computes are the ones the
  // tests above assert, in both launch modes.
  assert.equal(stageProgress("connect", false, true).estimateSec, 11);
  assert.equal(stageProgress("connect", false, false).estimateSec, 36);
  // The non-lazy copy must not promise a duration it cannot meet.
  assert.doesNotMatch(loadingCopy(false, "darwin", false).sub, /(十几|\d+)\s*(秒|分钟)/);
});
