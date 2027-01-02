// --- round 0: the no-user-data cold start -------------------------------------
//
// The owner's hand timing for this metric is 18s, taken on the 2026-12-14
// install from the click on 「下一步」 to the 「自定义模型配置」 page appearing.
// The collector has to PRODUCE both ends of that span itself, and neither end
// existed before:
//
//   start - `SD_PERF("wizard-next-click")`, stamped at the top of the
//           `sd-shell:wizard-confirm-dir` handler (main.ts:1364). A smoke that
//           seeded wizard-state.json could never reach that handler at all.
//   end   - `UI-PAINTED screen=setup`, which needs an EMPTY catalog
//           (bootstrap.ts:39 returns { boot: "setup" } only when profiles[0] is
//           undefined). A round that shares round 1's data dir cannot reach it.
//
// That pair of preconditions is what makes this round a separate launch rather
// than another session of the existing two. Each pin below traces to a way the
// span could silently stop being the span the owner timed:
//
//   - a click that never happens leaves the row "not applicable", which the
//     gate counts as SKIPPED rather than as a hang -- so the failure is silent,
//     which is the W25 shape (a gate that is green while the user waits).
//   - a click that goes through anything but the renderer's own handler measures
//     a span no person could have timed.
//   - a round that runs without its own data dir would provision the REAL
//     user's data dir from a throwaway smoke.
//   - a round 1 that lands on the setup screen measures neither cold start.
//
// These are static pins: the .ps1 cannot execute on macOS, and the first real
// run happens on the Windows runner.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const appRoot = resolve(here, "..");
const ps1 = readFileSync(join(appRoot, "scripts", "perf-smoke-win.ps1"), "utf8");
const clicker = readFileSync(join(appRoot, "scripts", "click-wizard-next.mjs"), "utf8");

/**
 * Source with whole-line comments removed. Several pins below assert that a
 * statement EXISTS or that it appears in a given ORDER, and the .ps1 documents
 * each of those statements in prose right next to it -- so asserting against
 * the raw text makes the pin pass on the comment and survive a commented-out
 * statement. (Measured: five mutants that commented out the very line the pin
 * was about all survived the raw-text version.)
 */
const stripComments = (src) =>
  src
    .split("\n")
    .filter((line) => !/^\s*(#|\/\/)/.test(line))
    .join("\n");

const ps1Code = stripComments(ps1);
const clickerCode = stripComments(clicker);

/**
 * The slice of the smoke between the round-0 guard and the round-1 seeding,
 * comments removed.
 */
function round0() {
  const codeStart = ps1Code.indexOf("$wizardRound =");
  const end = ps1Code.indexOf("Seed-WizardDone $DataDir");
  assert.ok(ps1.includes("# --- round 0"), "the smoke still has a round 0");
  assert.ok(codeStart > 0, "round 0 still has its guard");
  assert.ok(end > codeStart, "round 1 still seeds the wizard-done state after round 0");
  return ps1Code.slice(codeStart, end);
}

/**
 * Rail 3b's own block, comments removed.
 *
 * Sliced by its own marker, NOT by rail 3's: rail 3's slice is bounded by
 * `# --- throwaway dirs`, which is where rail 3b ends, so the two must be read
 * separately or a pin on rail 3b would silently assert over rail 3's text.
 *
 * Anchored on a CODE statement, not on rail 3b's comment header: ps1Code has
 * whole-line comments stripped, so a comment anchor never matches (indexOf
 * returns -1) and every pin below would silently assert over nothing. The same
 * coordinate-system trap already broke the rail-1 pin once.
 */
function rail3b() {
  const start = ps1Code.indexOf("$lockHeld = $null");
  const end = ps1Code.indexOf("$Keep = if ($env:SD_SMOKE_KEEP)");
  assert.ok(start > 0, "rail 3b's own first statement is present");
  assert.ok(end > start, "rail 3b still sits before the throwaway dirs");
  return ps1Code.slice(start, end);
}

test("round 0 exists and is skipped by an env switch, not by deleting the code", () => {
  const body = round0();
  assert.ok(/SD_SMOKE_NO_WIZARD_ROUND/.test(ps1), "round 0 has an opt-out env var");
  assert.match(body, /\$env:SD_SMOKE_NO_WIZARD_ROUND -ne "1"/,
    "the round runs unless the env var is exactly 1");
  // The whole round must sit inside that guard. If the `if` block were left
  // open by an edit, the wizard launch would run on every smoke including the
  // mock runs, and the extra session would be parsed as a third launch.
  const openIdx = body.indexOf("$wizardRound =");
  const ifIdx = body.indexOf("if ($wizardRound) {");
  assert.ok(openIdx >= 0 && ifIdx > openIdx, "the guard wraps the round");
});

test("round 0 produces BOTH preconditions of the no-user-data span", () => {
  const body = round0();
  // precondition 1: no wizard-state.json, so the shell wizard opens at all.
  // Asserted against the stripped source: the call is documented in a comment
  // right above it, and a pin that matches the comment survives the call
  // being commented out (measured: it did).
  assert.ok(/\bClear-WizardState\b/.test(body), "round 0 removes the real wizard state so the wizard opens");
  // precondition 2: a data dir with no catalog, so the SPA lands on setup.
  // It must be a NEW dir of its own -- sharing round 1's dir means sharing its
  // seeded catalog, which boots to the workspace instead.
  //
  // WHERE that new dir lives has moved twice, and the pin follows the
  // INVARIANT rather than the spelling:
  //   - it was `Join-Path $SmokeDir "w0"` (under %TEMP%)
  //   - it moved to a drive-root child (`C:\s<guid>w`) when a skill-snapshot
  //     path under %TEMP% breached MAX_PATH and cost metric 5 three seconds
  //   - it is now a child of the DATA ROOT (`D:\tmp\s<guid>w`), on the owner's
  //     instruction that the data path default to D:/tmp
  // What must never change is that it is a fresh, unique path of its own, and
  // that it is not round 1's $DataDir. Asserting the exact spelling made this
  // pin fail on a move that preserved the property it exists to protect.
  const wizardDirAt = body.indexOf("$wizardDataDir =");
  assert.ok(wizardDirAt >= 0, "round 0 assigns its own data dir");
  const wizardDirLine = body.slice(wizardDirAt, body.indexOf("\n", wizardDirAt));
  // A fresh unique name: either the literal "w0" leaf, or a guid-derived one.
  assert.ok(/"w0"|NewGuid/.test(wizardDirLine),
    `round 0's data dir must be a fresh unique path of its own, got: ${wizardDirLine}`);
  // And it is created, so the launch cannot land on a path that does not exist.
  assert.ok(/New-Item[^\n]*\$wizardDataDir/.test(body),
    "round 0 creates its own data dir before launching");
  assert.ok(!/\$wizardDataDir = \$DataDir\b/.test(body),
    "round 0 must not reuse $DataDir -- that dir gets a seeded catalog and boots to the workspace");
  assert.ok(!/Seed-Catalog/.test(body),
    "round 0 must NOT seed a catalog -- a seeded catalog boots to the workspace, which is the other cold start's end point");
  // the seed must not happen anywhere before round 0 either
  const seedIdx = ps1Code.indexOf("Seed-Catalog $DataDir");
  const r0Idx = ps1Code.indexOf("$wizardRound =");
  assert.ok(seedIdx > r0Idx, "the catalog seed belongs to rounds 1/2, after round 0");
});

test("round 0 points the launch at its own throwaway data dir and restores the environment", () => {
  const body = round0();
  // Without this the wizard page prefills %LOCALAPPDATA%\ScienceDiscovery --
  // the REAL user's dir -- and the click would provision it from a throwaway.
  assert.ok(/SCIENCE_DISCOVERY_DATA_DIR/.test(body),
    "round 0 seeds the data dir through the env var the wizard page reads");
  assert.match(body, /\$script:PriorDataDirEnv = \$env:SCIENCE_DISCOVERY_DATA_DIR/,
    "the caller's value is saved BEFORE it is overwritten");
  assert.match(body, /\$env:SCIENCE_DISCOVERY_DATA_DIR = \$wizardDataDir/,
    "the launch sees the throwaway dir");
  // the env must be put back, or every later round sees a dir that is about to
  // be deleted by the cleanup wipe.
  assert.match(body, /Remove-Item Env:\\SCIENCE_DISCOVERY_DATA_DIR/,
    "an unset caller value is restored by removing the variable");
  assert.match(body, /\$env:SCIENCE_DISCOVERY_DATA_DIR = \$script:PriorDataDirEnv/,
    "a set caller value is restored by reassigning it");
  // ordering: the save precedes the overwrite, which precedes the launch.
  const saveIdx = body.indexOf("$script:PriorDataDirEnv =");
  const setIdx = body.indexOf("$env:SCIENCE_DISCOVERY_DATA_DIR = $wizardDataDir");
  const launchIdx = body.indexOf("Start-Process -FilePath $Bin");
  assert.ok(saveIdx > 0 && setIdx > saveIdx && launchIdx > setIdx,
    "save -> overwrite -> launch, in that order (an env set after Start-Process reaches nothing)");
});

test("round 0 launches with the debugging port the clicker needs", () => {
  const body = round0();
  assert.match(body, /--remote-debugging-port=\$wizardPort/,
    "the app is launched with the CDP port the clicker connects to");
  // the port handed to the clicker must be the same one the app was told to
  // open -- a drift here fails at the smoke's wait, not at the click, and the
  // row reads "not applicable".
  const portIdx = body.indexOf("$wizardPort = ");
  assert.ok(portIdx > 0, "the port is a named variable, not two literals that can drift");
  assert.match(body, /& node \$clicker \$wizardPort/, "the clicker is invoked with that same variable");
});

test("round 0's click failure is reported, not swallowed and not fatal", () => {
  const body = round0();
  // A click that never lands must not kill the run: rounds 1 and 2 still
  // measure two real launches, and throwing them away to report one missing
  // row would be worse than reporting the row as skipped.
  assert.match(body, /try \{[\s\S]{0,400}?node \$clicker[\s\S]{0,200}?\} catch \{ \$clicked = \$false \}/,
    "a clicker that throws or exits non-zero is caught");
  assert.match(body, /if \(-not \$clicked\)[\s\S]{0,300}?Write-Host/,
    "a failed click prints why -- a silent skip is indistinguishable from a pass");
  // and the exit status, not just the absence of a throw, decides.
  assert.match(body, /\$clicked = \(\$LASTEXITCODE -eq 0\)/,
    "the clicker's EXIT CODE decides whether the click was delivered");
});

test("round 0 waits for the far end of the span and kills the tree", () => {
  const body = round0();
  // The wait must break on the painted screen that closes the span. Asserted
  // as a break INSIDE the wait loop, not as the string "UI-PAINTED" anywhere:
  // the string also appears in the comments above the loop, so a raw match
  // survives the branch being deleted (measured: it did).
  const loopIdx = body.indexOf("while ([DateTime]::UtcNow -lt $w0Deadline) {");
  assert.ok(loopIdx > 0, "the wait loop exists and is bounded by a deadline");
  const loop = body.slice(loopIdx, body.indexOf("Write-Host \"[perf-smoke-win] round 0:", loopIdx));
  assert.match(loop, /UI-PAINTED[\s\S]{0,120}?break/,
    "reaching the painted screen must break the wait, not merely be matched");
  assert.match(body, /\$script:AppProc\.HasExited[\s\S]{0,120}?break/,
    "an app that dies during the wait ends the wait instead of polling to the deadline");
  assert.ok(/Kill-AppTree \$script:AppProc/.test(body), "the wizard launch is tree-killed like the other rounds");
  // the log offset must be taken BEFORE the launch or the delta it wrote is lost
  const offsetIdx = body.indexOf("$w0Offset =");
  const launchIdx = body.indexOf("Start-Process -FilePath $Bin");
  assert.ok(offsetIdx > launchIdx && /Get-Item \$LogPath/.test(body.slice(offsetIdx, offsetIdx + 200)),
    "the byte offset is read after the launch is possible but describes the pre-launch tail");
  assert.ok(/Get-LogDelta \$LogPath \$w0Offset/.test(body), "only the appended delta is judged");
});

test("round 0 is a launch-only round: it adds no Settle-Warmup / Settle-Jw / chat", () => {
  // F57/F72 count these calls and require exactly two. Round 0 cannot CALL
  // either function even to wait: both are defined further down the script,
  // and PowerShell needs a definition before the call. (It waits for the same
  // two pairs inline instead -- see the next two tests. An earlier version of
  // this comment claimed round 0 had no warmup pair to settle for; that was
  // wrong. The gate judges warmup-done and jw-ready in the round-0 `first`
  // session too, and skipping the wait produced a hang -- see the test after
  // next.)
  const body = round0();
  assert.ok(!/Settle-Warmup/.test(body), "round 0 does not call the warmup settle (it is defined later)");
  assert.ok(!/Settle-Jw/.test(body), "round 0 does not call the jw settle (it is defined later)");
  assert.ok(!/run-enqueue/.test(body), "round 0 sends no chat");
});

test("round 0 waits for its own jw pair inline, with the same nothing-spawned rule as Settle-Jw", () => {
  const body = round0();
  const loopIdx = body.indexOf("while ([DateTime]::UtcNow -lt $w0JwDeadline) {");
  assert.ok(loopIdx > 0, "round 0 has its own bounded jw wait");
  const loop = body.slice(loopIdx, body.indexOf("Write-Host \"[perf-smoke-win] round 0:", loopIdx));
  assert.match(loop, /jw IS-UP"\) \{ \$w0JwSeen = \$true; break \}/, "seeing IS-UP ends the wait");
  // The rule that makes a package with no jiuwen runtime exit in ~3 s instead
  // of burning the full 120 s window.
  // The script's own pattern is the literal text `"\[SD-PERF\] jw spawn-jw-app"`
  // (backslashes included), so the pin escapes each backslash as well.
  assert.match(loop, /-notmatch "\\\[SD-PERF\\\] jw spawn-jw-app"\) \{ break \}/,
    "a package that spawned no jw app has nothing to wait for");
  assert.ok(loop.indexOf("spawn-jw-app") < loop.lastIndexOf("HasExited"),
    "the nothing-spawned rule is checked inside the loop, before the exit check");
});

test("round 0 reports WHY its jw wait ended, and does not call an early exit a hang", () => {
  // Fork package run 49762948616 (default-backend package): round 0 printed
  // "no jw IS-UP within 120000ms - the row will read hang, and that is a real
  // one" over a round that had exited after 3 s by the nothing-spawned rule.
  // The jw-ready row was `skipped`; the only hang in that run was warmup-done.
  // The sentence was unconditional, so it described a timeout that did not
  // happen and sent the reader after a hang the gate never reported.
  const body = round0();
  assert.ok(!/no jw IS-UP within \$\{w0JwBudget\}ms - the row will read hang/.test(body),
    "the hang sentence is no longer printed for every exit without IS-UP");
  assert.match(body, /jw wait ended without IS-UP \(\$w0JwWhy\)/, "the exit is printed with its reason");
  assert.match(body, /spawned no jw app - nothing to wait for/,
    "and one of the reasons is that the package spawned no jw app");
  // "will read hang" for jw-ready may now only be reached when a jw app WAS
  // spawned and IS-UP never came.
  const hangIdx = body.indexOf("the jw-ready row will read hang");
  assert.ok(hangIdx > 0, "a real jw timeout is still reported as one");
  const elseIdx = body.indexOf("else {", body.indexOf("-notmatch \"[SD-PERF\\] jw spawn-jw-app\""));
  assert.ok(elseIdx > 0 && elseIdx < hangIdx,
    "the hang sentence sits in the branch after the nothing-spawned case was ruled out");
});

test("round 0 waits for the warmup pair before killing the tree", () => {
  // Fork package run 49762948616, default-backend package: round 0 killed the
  // app about 5 s after "[warmup] first-chat /api/mcp/sources/reload start",
  // before the "-> 200" line was written. The gate judges warmup-done
  // (AGENT-READY -> warmup -> 200) in the round-0 `first` session, found no
  // terminal event, and read a 60 s HANG on a request rounds 1 and 2 closed in
  // 2.5 s each. A hang the script created. Rounds 1 and 2 call Settle-Warmup
  // for exactly this; round 0 could not (defined later) and so had no wait.
  const body = round0();
  const waitIdx = body.indexOf("while ([DateTime]::UtcNow -lt $w0WarmDeadline) {");
  assert.ok(waitIdx > 0, "round 0 has a bounded warmup wait of its own");
  const wait = body.slice(waitIdx, body.indexOf("Write-Host \"[perf-smoke-win] round 0:", waitIdx));
  // The script's pattern is the literal text `"\[warmup\] first-chat .*-> 200"`;
  // the backslashes are characters in the source, so they are escaped here too.
  assert.match(wait, /-match "\\\[warmup\\\] first-chat \.\*-> 200"\) \{ \$w0WarmSeen = \$true; break \}/,
    "the warmup's 200 line ends the wait");
  assert.match(wait, /Get-LogDelta \$LogPath \$w0Offset/, "it reads this round's own delta, not a later offset");
  assert.match(wait, /\$script:AppProc\.HasExited\) \{ break \}/, "an app that dies ends the wait");
  // The budget is warmup-done's own hang line, read the same way Settle-Warmup
  // reads it (component then path; only jw-ready takes a session kind).
  assert.match(body, /read-perf-budget\.cjs"\) "warmup-done" \(Join-Path \$ScriptDir "perf-budget\.json"\)/,
    "the window is warmup-done's own budget");
  // ORDER is the fix: the wait must complete before the tree is killed, or the
  // line it waits for is cut off by the kill.
  assert.ok(waitIdx < body.indexOf("Kill-AppTree $script:AppProc"),
    "the warmup wait runs BEFORE the tree kill");
  assert.ok(waitIdx > body.indexOf("while ([DateTime]::UtcNow -lt $w0JwDeadline) {"),
    "and after the jw wait, matching the order rounds 1 and 2 settle in");
});

test("win smoke: one shared Settle-Sidecars helper settles optional sidecars in rounds 0, 1 and 2 before the kill", () => {
  const defIdx = ps1Code.indexOf("function Settle-Sidecars");
  assert.ok(defIdx > 0, "Settle-Sidecars is a single shared helper");
  const round0Idx = ps1Code.indexOf("$wizardRound =");
  assert.ok(round0Idx > defIdx,
    "defined before round 0 calls it (PowerShell needs the definition before the call)");

  const calls = [...ps1Code.matchAll(/Settle-Sidecars\s+"([^"]+)"\s+"([^"]+)"\s+(\$\w+)/g)].map((m) => ({
    label: m[1],
    kind: m[2],
    offset: m[3],
  }));
  assert.equal(calls.length, 3,
    `Settle-Sidecars runs in all three launch rounds (found: ${calls.map((c) => c.label).join(", ") || "none"})`);
  assert.deepEqual(
    calls.map((c) => [c.label.replace(/^round\s*/, ""), c.kind, c.offset]).sort(),
    [["0", "first", "$w0Offset"], ["1", "first", "$LogOffset"], ["2", "warm", "$LogOffset"]],
    "rounds 0/1 settle on the first session's budget, round 2 on the warm one, each on its own delta",
  );

  // Round 0: before its tree kill.
  const body0 = round0();
  const r0Call = body0.search(/Settle-Sidecars\s+"round 0"/);
  const r0Kill = body0.indexOf("Kill-AppTree $script:AppProc");
  assert.ok(r0Call > 0 && r0Kill > r0Call, "round 0 settles sidecars BEFORE Kill-AppTree");

  // Round 1: before the kill, and outside the chat-only branch so
  // SD_SMOKE_NO_CHAT=1 cannot skip it.
  const r1Call = ps1Code.search(/Settle-Sidecars\s+"round 1"/);
  const r1Kill = ps1Code.indexOf("Kill-AppTree $script:AppProc", r1Call);
  assert.ok(r1Call > 0 && r1Kill > r1Call, "round 1 settles sidecars BEFORE its Kill-AppTree");
  const noChatIdx = ps1Code.indexOf("if (-not $noChat) {", ps1Code.indexOf("Settle-Jw \"round 1\""));
  assert.ok(noChatIdx > 0, "round 1's chat branch is present");
  let depth = 0;
  let noChatEnd = -1;
  for (let i = ps1Code.indexOf("{", noChatIdx); i < ps1Code.length; i += 1) {
    if (ps1Code[i] === "{") depth += 1;
    else if (ps1Code[i] === "}") {
      depth -= 1;
      if (depth === 0) { noChatEnd = i; break; }
    }
  }
  assert.ok(noChatEnd > noChatIdx, "round 1's no-chat branch has a matching close");
  assert.ok(r1Call > noChatEnd,
    "round 1's sidecar settle runs outside the chat branch, so SD_SMOKE_NO_CHAT=1 still waits");

  // Round 2: after warmup/jw settle, before its tree kill.
  const r2Warm = ps1Code.search(/Settle-Warmup\s+"round 2/);
  const r2Jw = ps1Code.search(/Settle-Jw\s+"round 2"/);
  const r2Call = ps1Code.search(/Settle-Sidecars\s+"round 2"/);
  const r2Kill = ps1Code.indexOf("Kill-AppTree $script:AppProc", r2Call);
  assert.ok(r2Warm > 0 && r2Jw > r2Warm && r2Call > r2Jw, "round 2 settles warmup -> jw -> sidecars");
  assert.ok(r2Kill > r2Call, "round 2 settles sidecars BEFORE its Kill-AppTree");
});

test("win smoke: Settle-Sidecars uses per-component budgets, independent deadlines, skipped terminals, and breaks on app exit", () => {
  const fnIdx = ps1Code.indexOf("function Settle-Sidecars");
  const fnEnd = ps1Code.indexOf("\n  }", fnIdx);
  assert.ok(fnIdx > 0 && fnEnd > fnIdx, "Settle-Sidecars's body can be isolated");
  const body = ps1Code.slice(fnIdx, fnEnd);

  for (const component of ["memory-graph-ready", "evolve-ready"]) {
    assert.ok(body.includes(`"${component}"`), `waits for ${component}`);
  }
  assert.match(body, /memory-graph-healthy\|memory-graph-skipped/,
    "memory-graph settles on healthy OR skipped");
  assert.match(body, /evolve-healthy\|evolve-skipped/,
    "evolve settles on healthy OR skipped");
  // Spawn can appear after warmup starts; the wait must not require it first.
  assert.ok(!/memory-graph-spawn|evolve-spawn/.test(body),
    "does not gate the wait on a visible *-spawn marker");

  // Per-component budgets read from the session-aware reader, never a literal.
  assert.match(body, /&\s*node \$budgetReader "sidecar-ready" \$SessionKind \$component \$budgetPath/,
    "each component budget comes from read-perf-budget.cjs with the session kind and component");
  assert.ok(!/45000/.test(body), "no hard-coded 45 s budget in the helper");
  assert.match(body, /\$deadlines\[\$component\] = \$startedAt\.AddMilliseconds\(\$budget\)/,
    "each component gets its own deadline from its own budget, all started together");
  assert.match(body, /UtcNow -lt \$deadlines\[\$component\]/,
    "each component is bounded by its own deadline");
  assert.equal((body.match(/while\s*\(/g) || []).length, 1,
    "one shared polling loop tracks both deadlines independently (one hung sidecar does not add a second budget)");
  assert.match(body, /AppProc\.HasExited[\s\S]{0,160}?break/,
    "an exited app breaks the wait immediately");
});

// --- the clicker itself --------------------------------------------------------
// Every cheaper way to produce this click was checked against the real source
// and refused (the reasons are in the file's header). These pins keep the
// refused routes from coming back as a "simplification", because each of them
// would measure a span a person could not have timed.

test("the clicker drives the renderer's own handler, not an IPC shortcut", () => {
  assert.ok(/Runtime\.evaluate/.test(clickerCode), "the clicker talks CDP");
  assert.match(clickerCode, /document\.getElementById\("next"\)\.click\(\)/,
    "the click goes through the element, so the page's own handler runs");
  // the refused routes, named so a later edit cannot reintroduce them silently.
  // Asserted against the CODE, not the file: the header documents each refusal
  // by name, so a raw-text check would fire on the documentation.
  assert.ok(!/sd-shell:wizard-confirm-dir/.test(clickerCode),
    "the clicker must never call the IPC directly -- that skips the page's `if (!lastCheckOk) return` guard");
  assert.ok(!/dispatchEvent/.test(clickerCode),
    "no synthetic event: `.click()` on the element is the path a real pointer takes");
  assert.ok(!/sendKey|Input\.dispatchKeyEvent|keydown/.test(clickerCode),
    "keyboard Enter does nothing on this page (type=button, no form, no keydown listener)");
});

test("the clicker picks the wizard page by URL, never 'the first page'", () => {
  assert.match(clickerCode, /type === "page"[\s\S]{0,200}?wizard\\\.html/,
    "the target is matched on the wizard URL");
  assert.ok(!/list\[0\]|\[0\]\.webSocketDebuggerUrl/.test(clickerCode),
    "taking the first target could drive the loading page and click nothing");
});

test("the clicker waits for the button to become enabled before clicking", () => {
  // #next starts disabled and is only enabled once checkDir() resolves; a
  // click while disabled is a no-op, so the row would read "no click recorded"
  // on a perfectly healthy machine.
  assert.match(clickerCode, /!b\.disabled/, "the clicker reads the disabled flag");
  const waitIdx = clickerCode.indexOf("while (Date.now() < readyBy");
  const clickIdx = clickerCode.indexOf('.click()');
  assert.ok(waitIdx > 0 && clickIdx > waitIdx,
    "the click happens after the enable-wait loop, not before it");
  // Reading the flag is not the same as ACTING on it: without this guard the
  // clicker walks past a still-disabled button and reports a delivered click,
  // and the smoke records a span whose start point never happened. (Measured:
  // deleting the guard left every other pin in this file green.)
  assert.match(clickerCode, /if \(!enabled\)[\s\S]{0,260}?process\.exit\(1\)/,
    "a button that never enables must abort the click, not proceed to click it");
  // both waits are bounded
  const deadlines = [...clickerCode.matchAll(/Date\.now\(\) \+ timeoutMs/g)];
  assert.equal(deadlines.length, 2, "the target search and the enable wait are each bounded by timeoutMs");
});

test("the clicker reports a failure with a reason and a non-zero exit code", () => {
  assert.match(clickerCode, /no wizard\.html renderer target/,
    "a missing target explains itself");
  assert.match(clickerCode, /never became enabled/,
    "a button that never enables explains itself");
  const exits = [...clickerCode.matchAll(/process\.exit\((\d)\)/g)].map((m) => m[1]);
  assert.ok(exits.filter((c) => c === "1").length >= 3, "each failure path exits 1");
  assert.ok(exits.includes("0"), "the delivered click exits 0 -- the smoke reads this code");
});

// --- LIVE: the real clicker against the real wizard.html ----------------------
//
// Everything above is a static pin on the clicker's source. This case actually
// runs it: Electron loads the REAL application/src/wizard.html with only
// `window.sdShell.wizard` stubbed (the real bridge lives in a packaged app's
// main process), and the clicker has to make that page's OWN click handler
// call `api.confirmDir`.
//
// That is the property the whole metric turns on. A probe that merely imitates
// the page proves the CDP plumbing works; only the real page proves the click
// would reach `sd-shell:wizard-confirm-dir` on a user's machine -- because the
// page's handler is what decides whether to call it at all
// (`if (!lastCheckOk) return`, then `api.confirmDir(path)`).
//
// Skipped when Electron's binary is absent (a checkout without
// `npm install`), and when ELECTRON_RUN_AS_NODE is set (it turns Electron into
// plain Node, so `app` is undefined and no window exists).

const electronBin = join(appRoot, "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : "electron");
const canRunLive = existsSync(electronBin) && process.env.ELECTRON_RUN_AS_NODE !== "1";

test("LIVE: the clicker makes the real wizard page call api.confirmDir", { skip: !canRunLive }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wizard-live."));
  const trace = join(dir, "trace.json");
  try {
    // The harness: a preload that installs the bridge BEFORE the page's inline
    // script runs. Injecting it after `did-finish-load` is too late -- the page
    // has already taken its `if (!api)` branch and replaced the body with the
    // "preload 桥接缺失" fallback, so there is no #next to click at all.
    writeFileSync(join(dir, "decoy.html"), `<!doctype html><html><body><h1>loading</h1></body></html>`, "utf8");

    writeFileSync(join(dir, "stub-preload.js"), `
window.sdShell = {
  platform: "win32",
  wizard: {
    getState: async () => ({ dataDir: "", defaultDataDir: "D:\\\\tmp\\\\harness" }),
    // checkDir resolves only AFTER a delay, so #next really is disabled when
    // the clicker starts. The page calls checkDir once at init; on a fast
    // machine it would otherwise lift within a few ms and a clicker that skips
    // the enable-wait would be handed an enabled button by accident.
    checkDir: async (p) => {
      await new Promise((r) => setTimeout(r, 2500));
      window.__checkDirCalls = (window.__checkDirCalls || 0) + 1;
      window.__checkDirArg = p;
      return { ok: true, writable: true, freeBytes: 500 * 1024 ** 3, freeOk: true, warnings: [] };
    },
    confirmDir: async (p) => {
      window.__confirmDirCalls = (window.__confirmDirCalls || 0) + 1;
      window.__confirmDirArg = p;
      return { ok: true };
    },
  },
};
`, "utf8");

    writeFileSync(join(dir, "main.js"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const wizard = ${JSON.stringify(join(appRoot, "src", "wizard.html"))};
const decoy = ${JSON.stringify(join(dir, "decoy.html"))};
const trace = ${JSON.stringify(trace)};
const read = (w) => w.webContents.executeJavaScript(\`(() => {
  const b = document.getElementById("next");
  return {
    hasButton: !!b,
    disabled: b ? b.disabled : null,
    checkDirCalls: window.__checkDirCalls || 0,
    confirmDirCalls: window.__confirmDirCalls || 0,
    confirmDirArg: window.__confirmDirArg ?? null,
    msg: (document.getElementById("msg") || {}).textContent ?? null,
  };
})()\`);
app.whenReady().then(() => {
  // A DECOY page that CDP lists BEFORE the wizard. A real launch has the
  // loading page open while the wizard is still being decided, so "the first
  // CDP target" is not the wizard -- a clicker that takes it clicks nothing
  // and still exits 0.
  //
  // The ordering had to be MEASURED, not assumed. Two windows created back to
  // back listed the WIZARD first, and calling focus() on either window did not
  // change it, so a first-target clicker passed by luck. Only showInactive()
  // on the decoy put it first:
  //
  //   after decoy only:           decoy.html
  //   after wizard too:           wizard.html , decoy.html
  //   after decoy.focus():        wizard.html , decoy.html
  //   after wizard.focus():       wizard.html , decoy.html
  //   after decoy.showInactive(): decoy.html , wizard.html
  //
  // Showing it is also the more faithful shape: a real loading page is
  // visible, and the wizard window is not yet.
  const decoyWin = new BrowserWindow({
    show: true,
    webPreferences: { contextIsolation: false, nodeIntegration: false },
  });
  decoyWin.loadFile(decoy);

  setTimeout(() => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { preload: path.join(__dirname, "stub-preload.js"), contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on("did-finish-load", async () => {
      // showInactive() must come AFTER the wizard window exists -- that is the
      // order the measurement was taken in, and calling it earlier (before the
      // wizard was created) left the wizard first.
      decoyWin.showInactive();
      await new Promise((r) => setTimeout(r, 800));
      // Report as soon as the page EXISTS, before #next is enabled: the clicker
      // owns the wait-for-enabled, and this test is about whether IT waits. If
      // the harness waited for enabled first, a clicker that skips that wait
      // would be handed an already-enabled button and look correct.
      const deadline = Date.now() + 15000;
      let state = null;
      while (Date.now() < deadline) {
        state = await read(win);
        if (state.hasButton) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      // record what CDP lists, so the test can assert the decoy really is first
      let targets = [];
      try {
        targets = (await (await fetch("http://127.0.0.1:" + process.env.HARNESS_PORT + "/json")).json())
          .filter((t) => t.type === "page").map((t) => t.url);
      } catch {}
      fs.writeFileSync(trace, JSON.stringify({ ready: state, targets }));
      // keep re-reading: the page's handler is async, so confirmDir lands a
      // moment AFTER the clicker has already exited 0
      setInterval(async () => {
        try {
          const after = await read(win);
          if (after.confirmDirCalls > 0) fs.writeFileSync(trace, JSON.stringify({ ready: state, targets, after }));
        } catch {}
      }, 250);
    });
    win.loadFile(wizard);
  }, 3000);
});
app.on("window-all-closed", () => app.quit());
`, "utf8");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "wizard-live", version: "0.0.0", main: "main.js" }));

    const port = 39500 + Math.floor(Math.random() * 400);
    const child = spawn(electronBin, [dir, `--remote-debugging-port=${port}`], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, HARNESS_PORT: String(port) },
      stdio: "ignore",
    });

    try {
      // Wait only for the page to EXIST. The clicker owns the wait-for-enabled;
      // if the harness waited for `disabled === false` first, a clicker that
      // skipped that wait would be handed an enabled button and look correct.
      const readyBy = Date.now() + 40000;
      let ready = null;
      let targets = null;
      while (Date.now() < readyBy) {
        if (existsSync(trace)) {
          const t = JSON.parse(readFileSync(trace, "utf8"));
          if (t.ready && t.ready.hasButton) { ready = t.ready; targets = t.targets ?? null; break; }
        }
        await sleep(100);
      }
      assert.ok(ready, "the real wizard page rendered #next");
      assert.equal(ready.disabled, true,
        "and #next is still DISABLED when the clicker starts -- so the clicker's own wait is what lifts it");
      assert.equal(ready.confirmDirCalls, 0, "nothing has been clicked yet");
      // The precondition for the URL-matching pin being meaningful at all: CDP
      // must be listing something else BEFORE the wizard. Measured without the
      // load delay, both windows created back to back, CDP returned the wizard
      // first and a first-target clicker passed by luck.
      assert.ok(Array.isArray(targets) && targets.length >= 2,
        `CDP lists more than one page target (got ${JSON.stringify(targets)})`);
      assert.ok(!/wizard\.html/.test(targets[0]),
        `and the FIRST page target is not the wizard (got ${targets[0]}) — otherwise a first-target clicker passes by luck`);

      // THE assertion's subject: the real clicker, against the real page.
      const click = spawnSync(process.execPath, [join(appRoot, "scripts", "click-wizard-next.mjs"), String(port), "30000"], {
        encoding: "utf8",
      });
      assert.equal(click.status, 0, `the clicker must report a delivered click (stderr: ${click.stderr})`);
      assert.match(click.stdout, /clicked #next/);

      // and the page's OWN handler ran: it called api.confirmDir with the
      // prefilled dir, which is what stamps `wizard-next-click` in a real app.
      const afterBy = Date.now() + 15000;
      let after = null;
      while (Date.now() < afterBy) {
        if (existsSync(trace)) {
          const t = JSON.parse(readFileSync(trace, "utf8"));
          if (t.after && t.after.confirmDirCalls > 0) { after = t.after; break; }
        }
        await sleep(250);
      }
      assert.ok(after, "the page's own click handler ran");
      assert.equal(after.confirmDirCalls, 1, "exactly one confirmDir call -- the page's handler, not a double click");
      assert.equal(after.confirmDirArg, "D:\\tmp\\harness",
        "and it passed the dir the page had prefilled, i.e. the same value a user's click would send");
      assert.equal(after.disabled, true, "the page disabled #next on success, its own success branch");
    } finally {
      child.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


// --- the single-instance lock ------------------------------------------------
//
// Two defects, both found by measurement rather than by any test, and both of
// which let a run report green while measuring nothing.
//
// 1. Rail 3 asks "is a process named ScienceDiscovery running". Electron's
//    lock is keyed on the USER DATA DIR, so a shell under another process name
//    -- the repo's own electron.exe in a dev run -- holds the lock the smoke
//    needs and is invisible to that check. Measured on this host: a throwaway
//    Electron against %APPDATA%\sd-shell got LOCK=false while the owner's
//    installed app held it, and LOCK=true on a dir of its own.
//
// 2. A launch that loses the lock exits in ~100ms. Every round then reads
//    "not applicable", which the gate counts as skipped rather than as a
//    hang, so the run judges green having measured nothing.

test("rail 3b asks the LOCK FILE, which a process name cannot see", () => {
  const body = rail3b();
  // The whole point: the probe is an exclusive open of the lockfile, not a
  // process query. Chromium holds <userData>\lockfile with no sharing, so a
  // FileShare.None open fails exactly when somebody owns it.
  assert.match(body, /\[System\.IO\.File\]::Open\(\$lockPath, "Open", "Read", "None"\)/,
    "rail 3b probes the lock with an exclusive open (FileShare.None)");
  assert.match(body, /catch \{ \$held = \$true \}/,
    "a failed exclusive open is what proves the lock is HELD");
  assert.match(body, /if \(\$lockHeld\) \{[\s\S]{0,400}?Die/,
    "a held lock fails the run before anything is launched");
  // Both userData names, because rail 1 already writes wizard state to both.
  assert.match(body, /foreach \(\$name in @\("sd-shell", "ScienceDiscovery"\)\)/,
    "both userData candidates are probed");
  // The hole itself: a name-based query anywhere in rail 3b would reopen it.
  assert.ok(!/Get-Process -Name/.test(body),
    "rail 3b must not go back to a process-name query — that is the hole it exists to close");
});

test("rail 3b sits inside the same env guard as rail 3", () => {
  // SD_SMOKE_SKIP_LOCK=1 exists for mock runs. A lock probe that ran outside
  // the guard would fail those runs on a lock nobody in them takes.
  //
  // Anchored on CODE, not on rail 3b's comment header: ps1Code has comments
  // stripped, so a comment anchor never matches and this pin would pass on
  // nothing.
  const guardIdx = ps1Code.indexOf('if ($env:SD_SMOKE_SKIP_LOCK -ne "1") {');
  const rail3bIdx = ps1Code.indexOf("$lockHeld = $null");
  const guardEnd = ps1Code.indexOf("$Keep = if ($env:SD_SMOKE_KEEP)");
  assert.ok(guardIdx > 0, "the skip-lock guard is present");
  assert.ok(rail3bIdx > guardIdx && rail3bIdx < guardEnd,
    "rail 3b must sit between the guard and the end of the rail block");
  // Being before the throwaway dirs is NOT the same as being inside the guard:
  // the first version of this patch landed rail 3b AFTER the guard's closing
  // brace, which still satisfied the position check above while
  // SD_SMOKE_SKIP_LOCK=1 no longer bypassed it. Count braces from the guard's
  // own opening up to rail 3b and require depth >= 1.
  let depth = 0;
  for (let i = guardIdx; i < rail3bIdx; i += 1) {
    if (ps1Code[i] === "{") depth += 1;
    else if (ps1Code[i] === "}") depth -= 1;
  }
  assert.ok(depth >= 1,
    "rail 3b must be lexically INSIDE the SD_SMOKE_SKIP_LOCK guard — outside it, the env bypass no longer applies");
});

test("every round dies when its launch lost the single-instance lock", () => {
  // The defect this closes: a lost lock exits at once, the rows read skipped,
  // and the gate reports green. Each round must therefore inspect its OWN
  // delta -- an inspection in one round says nothing about the other two.
  const calls = [...ps1Code.matchAll(/^\s*Assert-NotLockLoss \(Get-LogDelta \$LogPath (\$\w+)\) "round (\d)"/gm)]
    .map((m) => ({ offset: m[1], round: m[2] }));
  assert.deepEqual(calls.map((c) => c.round).sort(), ["0", "1", "2"],
    `all three rounds check their own delta (found rounds: ${calls.map((c) => c.round).join(", ") || "none"})`);
  // round 0 reads $w0Offset, rounds 1 and 2 read $LogOffset: a round pointed at
  // the wrong offset would read a neighbour's delta and judge the wrong launch.
  for (const c of calls) {
    assert.equal(c.offset, c.round === "0" ? "$w0Offset" : "$LogOffset",
      `round ${c.round} must read its own delta offset`);
  }
  // The helper must exist AND be the thing that decides. A defined-but-uncalled
  // helper was a real hole in an earlier version of this file's rail-1 pin.
  assert.match(ps1Code, /function Assert-NotLockLoss/,
    "the lock-loss check is a named helper");
  assert.match(ps1Code, /single-instance lock not acquired/,
    "and it matches the shell's own log line for a lost lock");
});

test("the lock-loss check is a hard failure, never a warning", () => {
  // A warning would reintroduce the defect: the run continues, the rows read
  // skipped, and the gate goes green. Die is what stops it.
  const fn = ps1Code.slice(ps1Code.indexOf("function Assert-NotLockLoss"));
  const body = fn.slice(0, fn.indexOf("\n}"))
  assert.match(body, /single-instance lock not acquired[\s\S]{0,300}?Die /,
    "a lost lock calls Die — the run must not continue to judge skipped rows");
  assert.ok(!/Write-Host/.test(body),
    "and it must not merely print: a printed warning is the green-run defect");
});
