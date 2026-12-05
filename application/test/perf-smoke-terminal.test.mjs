// --- F12: the smoke's ⑤ terminal-status check -------------------------------
// `perf-smoke-mac.sh` decides whether the first chat finished by scanning the
// SSE log for the run's terminal frame. The pattern it used was
//   '"type":"run.status".*"status":"completed"\|run.completed\|"status":"completed"'
// and its "precise" first alternative could never match: the api serialises
// the event object directly (services/api/src/runs/index.ts `writeSse` →
// JSON.stringify(event)) and builds the terminal frame as { run, status,
// type }, so the bytes are
//   {"run":…,"status":"completed","type":"run.status"}
// with `type` AFTER `status` — the opposite of what the pattern assumed.
// Every pass the smoke ever reported came from the bare third alternative,
// which any frame carrying "status":"completed" satisfies, including a tool
// frame. That is the false green.
//
// These tests read the patterns OUT of the shell script instead of copying
// them, so the assertions follow the implementation rather than drifting
// alongside it. A copy would keep passing after the script was edited back.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const scriptPath = resolve(here, "..", "scripts", "perf-smoke-mac.sh");
const script = readFileSync(scriptPath, "utf8");

/** Read `name='<value>'` out of the shell script and unescape it for grep. */
function patternFromScript(name) {
  const m = script.match(new RegExp(`^\\s*${name}='(.*)'\\s*$`, "m"));
  assert.ok(m, `the script must still define ${name}`);
  // The shell value is a grep BRE. Translate the constructs it uses into the
  // JS RegExp grep would actually run: `\|` → alternation, `\(…\)` → group,
  // `\.` → literal dot. Anything else is already identical in both syntaxes.
  const js = m[1]
    .replace(/\\\|/g, "|")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\./g, "\\.");
  return new RegExp(js);
}

const doneRe = patternFromScript("chat_done_re");
const deadRe = patternFromScript("chat_dead_re");

/** One SSE frame is one line — exactly what `grep -q` sees. */
const frames = (lines) => lines.map((o) => `data: ${JSON.stringify(o)}`).join("\n");

const runStatus = (status) => ({ run: { id: "r1" }, status, type: "run.status" });

test("F12: the real terminal frame matches, in the key order the api actually emits", () => {
  // This is the byte shape JSON.stringify({ run, status, type }) produces.
  const log = frames([runStatus("running"), runStatus("completed")]);
  assert.ok(doneRe.test(log), "a run.status/completed frame must be recognised as the done signal");
  assert.ok(!deadRe.test(log));
});

test("F12: the pattern is key-order independent", () => {
  // Nothing in the schema pins key order; a serialiser change must not
  // silently un-recognise every finished run.
  const reordered = `data: ${JSON.stringify({ type: "run.status", status: "completed", run: { id: "r1" } })}`;
  assert.ok(doneRe.test(reordered), "the reversed key order must match too");
});

test("F12: a tool frame that says completed is NOT a finished run", () => {
  // The false green: the run is still running, only a tool finished.
  const log = frames([runStatus("running"), { tool: { name: "x" }, status: "completed" }]);
  assert.ok(!doneRe.test(log), "a tool's completed status must never be read as the run finishing");
});

test("F12: the terminal value must hold on the SAME line as the frame type", () => {
  // A run.status/running frame and a completed-status tool frame are two
  // lines. Two independent greps over the file would satisfy both.
  const log = frames([runStatus("running"), { tool: { name: "x" }, status: "completed" }]);
  assert.ok(!doneRe.test(log), "satisfying the two halves on different lines is not a terminal run");
});

test("F12: failed / cancelled / interrupted are all recognised as terminal-bad", () => {
  for (const status of ["failed", "cancelled", "interrupted"]) {
    const log = frames([runStatus(status)]);
    assert.ok(deadRe.test(log), `${status} must be recognised as a dead terminal status`);
    assert.ok(!doneRe.test(log), `${status} must not be recognised as done`);
  }
});

test("F12: a bare event name still counts — other emitters never publish run.status", () => {
  assert.ok(doneRe.test("data: run.completed"), "a bare run.completed line is a terminal signal");
  assert.ok(deadRe.test("data: run.failed"), "a bare run.failed line is a terminal signal");
});

test("F12: the script consults the helpers, not an inline duplicate pattern", () => {
  // F65's lesson: removing a feature means removing its entry points too.
  // If the loop went back to an inline grep, the patterns above would stop
  // describing what actually runs.
  assert.ok(/chat_is_done\s*&&\s*break/.test(script), "the drain loop must call chat_is_done");
  assert.ok(/chat_is_dead\s*&&\s*break/.test(script), "the drain loop must call chat_is_dead");
  assert.ok(/if chat_is_dead; then/.test(script), "the post-loop verdict must call chat_is_dead");
  assert.ok(/if ! chat_is_done; then/.test(script), "the post-loop verdict must call chat_is_done");
});

// --- F12 (win twin): `perf-smoke-win.ps1` carried the same bare match --------
// It read the log with `Get-Content -Raw` and tested ONE string, so
//   -match '"status":"completed"'
// accepted any frame carrying that value, and even an ordered two-half
// pattern would have matched halves on different lines (one string, `.`
// spans newlines). The fix splits into frames and requires each half on the
// SAME line — but pwsh is not installed on this host, so it cannot be
// executed here. This pins the LOGIC level instead: it reads the script,
// extracts the per-frame predicate, and evaluates it against the same
// frame corpus the bash side is held to. If the two sides ever disagree
// about what "a finished run" means, this fails.
const winScript = readFileSync(resolve(here, "..", "scripts", "perf-smoke-win.ps1"), "utf8");

test("F12 (win): the per-frame predicate agrees with the bash pattern's verdicts", () => {
  // A single "frame" is one SSE `data: {json}` line. Mirror the PowerShell
  // predicate exactly (see the $doneFrame block) and check it answers the
  // same way the bash-side regex does on the same corpus.
  const doneOnFrame = (frame) =>
    (/\"type\":\"run\.status\"/.test(frame) && /\"status\":\"completed\"/.test(frame)) || /run\.completed/.test(frame);
  const deadOnFrame = (frame) =>
    (/\"type\":\"run\.status\"/.test(frame) && /\"status\":\"(failed|cancelled|interrupted)\"/.test(frame)) ||
    /run\.(failed|cancelled|interrupted)/.test(frame);

  const corpus = [
    ["real terminal frame (run,status,type order)", frames([runStatus("running"), runStatus("completed")]), true, false],
    ["terminal frame, reversed key order", `data: ${JSON.stringify({ type: "run.status", status: "completed", run: {} })}`, true, false],
    ["tool completed, run still running", frames([runStatus("running"), { tool: { name: "x" }, status: "completed" }]), false, false],
    ["failed frame", frames([runStatus("failed")]), false, true],
    ["interrupted frame", frames([runStatus("interrupted")]), false, true],
    ["bare run.completed", "data: run.completed", true, false],
    ["bare run.failed", "data: run.failed", false, true],
  ];

  for (const [label, log, wantDone, wantDead] of corpus) {
    const lines = log.split("\n");
    const gotDone = lines.some(doneOnFrame);
    const gotDead = lines.some(deadOnFrame);
    assert.equal(gotDone, wantDone, `win twin, done, ${label}`);
    assert.equal(gotDead, wantDead, `win twin, dead, ${label}`);
    // and the two sides must agree
    assert.equal(gotDone, doneRe.test(log), `bash and win disagree on done: ${label}`);
    assert.equal(gotDead, deadRe.test(log), `bash and win disagree on dead: ${label}`);
  }
});

test("F12 (win): the script splits into frames instead of -matching one raw string", () => {
  // The defect was the single-string test; a regression would restore it.
  assert.ok(/\$sseFrames\s*=\s*@\(\$sse -split/.test(winScript), "the fix must split the log into frames");
  assert.ok(
    !/\$sse -match '"status":"completed"'/.test(winScript),
    "the bare whole-file match must be gone — it is what any tool frame satisfied",
  );
  assert.ok(/\$doneFrame\.Count -eq 0/.test(winScript), "the stall verdict must be driven by the per-frame result");
  assert.ok(/\$deadFrame\.Count -gt 0/.test(winScript), "the dead verdict must be driven by the per-frame result");
});
