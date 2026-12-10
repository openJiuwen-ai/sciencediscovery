// --- F11: the two local-chain fixes that had no test ------------------------
//
// Both fixes in this branch were verified by hand on a developer machine and
// neither was pinned, so reverting either would leave the suite green. They
// are the two edits in the chain where a silent revert costs something real:
//
//   perf-smoke-win.ps1          the copy into the smoke's throwaway tree
//   perf-local-metrics-win.ps1  the registry guard on the NSIS uninstaller
//
// The second is the one that matters most. As the commit message records, the
// step it replaced removed a REAL `D:\ProgramData\SD` installation on a
// developer machine while the chain was only ever cleaning its own %TEMP%
// tree. A reverted guard costs a developer their installation AND their data
// directory, silently, the next time they run the one-click chain. The first
// costs a smoke run that dies mid-copy and measures nothing — which is exactly
// how it stayed invisible on CI (the runner's workspace happens to be short
// enough for the path to fit).
//
// The .ps1 files cannot execute on this host, so these pin STRUCTURE, the way
// the existing win-smoke pins in perf-report-html.test.mjs do. A structural pin
// is weaker than a behavioural one and is chosen deliberately: the invariants
// are textual (which tool copies, which path it targets, what guards the
// uninstaller), and a later edit that changes any of them is a change someone
// has to look at.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const smoke = readFileSync(join(here, "scripts", "perf-smoke-win.ps1"), "utf8");
const chain = readFileSync(join(here, "scripts", "perf-local-metrics-win.ps1"), "utf8");

// --- the copy: robocopy into $AppDir, never a re-added leaf directory --------

test("F11: the smoke copies with robocopy, into $AppDir itself", () => {
  // MAX_PATH, not a style preference. The deepest file in the packaged
  // install measures 196 characters below the install root; the tree is
  // copied under a temp prefix, so every path grows by (target root - source
  // root). Windows refuses any path over 260 unless LongPathsEnabled is set,
  // which a CI runner and most dev boxes do not have.
  //
  // Measured before the fix: source root 37 -> deepest 233; the old target
  // root 85 -> deepest 281, over the limit, and the smoke died mid-copy with
  // DirectoryNotFoundException on the deepest .xsd. After: target root 49 ->
  // deepest 245, all 29639 files copied.
  assert.match(smoke, /\$targetRoot\s*=\s*\$AppDir\s*$/m,
    "the copy target must be $AppDir itself — re-adding the source's leaf name buys nothing and costs 25 characters on every path in the tree");
  assert.match(smoke, /\brobocopy\s+\$installRoot\s+\$targetRoot\b/,
    "the copy must use robocopy: Copy-Item aborts the whole copy on the first path it cannot create, robocopy reports the count and keeps going");
  assert.ok(!/Copy-Item[^\n]*\$installRoot/.test(smoke),
    "Copy-Item must not come back for the tree copy — it is the shape that died mid-copy");
});

test("F11: robocopy's exit code fails the run at 8, and only at 8", () => {
  // robocopy exit codes: 0-7 are success (1 = files copied), 8+ are failures.
  // A check written as `-ne 0` would fail every run that actually copied
  // anything, which is why the threshold is the invariant worth pinning.
  //
  // Scoped to the robocopy block on purpose: the script reads $LASTEXITCODE
  // for other tools too (the budget reader judges its own at 0), so a
  // whole-file "must not contain -ne 0" would fail on code that was never
  // about robocopy — a pin that fires on an unrelated line teaches people to
  // ignore it.
  const rc = /\$rc\s*=\s*robocopy[^\n]*\n([^\n]*\n){0,3}?[^\n]*\$LASTEXITCODE[^\n]*/.exec(smoke);
  assert.ok(rc, "the robocopy invocation must be followed by an $LASTEXITCODE check");
  assert.match(rc[0], /\$LASTEXITCODE\s*-ge\s*8/,
    "robocopy is judged at 8 — the first failure code, not at 0");
  assert.ok(!/-ne\s*0|-eq\s*0/.test(rc[0]),
    "judging robocopy at 0 would fail every successful copy (exit 1 means files were copied)");
  assert.match(rc[0], /Die[^\n]*robocopy exit/,
    "a failed copy must stop the run with robocopy's own exit code in the message");
});

test("F11: the copied tree is still checked for its exe before it is used", () => {
  // The copy succeeding is not the same as the tree being usable. A missing
  // exe would otherwise surface much later as a launch failure that reads
  // like a product problem.
  assert.match(smoke, /\$Bin\s*=\s*Join-Path\s+\$targetRoot\s+"ScienceDiscovery\.exe"/,
    "the exe path must be built from $targetRoot, the same root the copy wrote");
  assert.match(smoke, /if\s*\(-not\s*\(Test-Path\s+\$Bin\)\)\s*\{\s*Die/,
    "a copied install without its exe must die here, not at launch");
});

// --- the uninstaller guard: only ever remove this run's own tree -------------

test("F11: the NSIS uninstaller runs only when the registry names this run's tree", () => {
  // The guard is a path comparison against the registered UninstallString, and
  // the branch structure is the invariant: `if ($uninst -and $ours)` may run
  // the uninstaller, and nothing else may.
  //
  // The initialiser is asserted as a STANDALONE STATEMENT BEFORE the guard, not
  // merely "present somewhere". The first version of this pin used
  // `/\$ours\s*=\s*\$false/`, which also matches the `catch { $ours = $false }`
  // on the comparison line below — so flipping the real initialiser to `$true`
  // still found a match, in the catch block, and the pin stayed green with the
  // guard disabled. That is exactly the revert that costs a developer their
  // installation, so the pin is anchored to the declaration, not to the token.
  //
  // Anchoring also means the pattern has to tolerate the file's CRLF endings,
  // hence `\r?$` rather than `$`.
  const decl = /^[ \t]*\$ours[ \t]*=[ \t]*\$false[ \t]*\r?$/m.exec(chain);
  const guard = /if\s*\(\$uninst\s+-and\s+\$ours\)/.exec(chain);
  assert.ok(decl, "$ours must be declared false on its own line — the guard defaults to refusing");
  assert.ok(guard, "the uninstaller call must sit under the -and $ours guard");
  assert.ok(decl.index < guard.index,
    "the declaration must come BEFORE the guard it feeds — an initialiser after the branch would be dead");

  // Nothing anywhere in the file may hand $ours a literal true. The only thing
  // allowed to make it true is the resolved-path comparison itself, so a
  // literal is a disabled guard with the lines still in place — whether it sits
  // before the declaration, between the declaration and the guard, inside the
  // catch, or after the branch.
  assert.ok(!/\$ours[ \t]*=[ \t]*\$true/.test(chain),
    "no line may assign $ours a literal $true — only the resolved-path comparison may make it true");

  // The comparison must be the thing that WRITES $ours. Asserting only that the
  // comparison appears is satisfied by a line that evaluates it and throws the
  // result away (`... | Out-Null`), which leaves $ours at its false default and
  // the guard never firing — a silent no-op cleanup that reads like a working
  // one. So the assignment and the comparison are asserted as one statement.
  assert.match(chain,
    /\$ours[ \t]*=[ \t]*\[IO\.Path\]::GetFullPath\(\$registeredExe\)[ \t]*-eq[ \t]*\[IO\.Path\]::GetFullPath\(\$uninst\.FullName\)/,
    "$ours must be ASSIGNED the resolved-path comparison — the expression appearing without an assignment would leave the guard permanently false");
  // The uninstaller invocation must not appear anywhere outside that guard.
  const guarded = /if\s*\(\$uninst\s+-and\s+\$ours\)\s*\{([\s\S]*?)\n\s*\}\s*elseif/.exec(chain);
  assert.ok(guarded, "the guarded branch must still have the shape the guard relies on");
  assert.match(guarded[1], /Start-Process[^\n]*\$uninst\.FullName/,
    "the uninstaller runs inside the guard, on this run's own file");

  // "Inside the guard" is only half of the invariant; the other half is that
  // there is exactly ONE such invocation in the whole file. The positive
  // assertion above is satisfied by any file that keeps the call where it is
  // and adds a second one elsewhere — which is precisely the data-loss shape
  // the guard exists to prevent, since the second call would run whatever the
  // registry entry names. The count makes the comment above true: a mutation
  // that inserts the invocation into the skip branch (a FOREIGN installation's
  // uninstaller) now reddens this test instead of passing silently.
  assert.equal((chain.match(/Start-Process[^\n]*\$uninst\.FullName/g) ?? []).length, 1,
    "the uninstaller must be invoked exactly once, inside the guard");
});

test("F11: the skip branch names the path it would have removed", () => {
  // A skip that says nothing is indistinguishable from a no-op cleanup. The
  // developer who sees it has to be able to tell what was protected, because
  // the failure it prevents is losing a real installation.
  assert.match(chain, /elseif\s*\(\$uninst\)/, "there must be a branch for 'found an uninstaller but it is not ours'");
  assert.match(chain, /SKIPPED the NSIS uninstaller/,
    "the skip must say it skipped — a silent no-op reads as a successful cleanup");
  assert.match(chain, /would remove:/,
    "the skip must print what the uninstaller would have removed");
  assert.match(chain, /not this run's install dir/,
    "the skip must state why: the registered path is not this run's tree");
  assert.match(chain, /could remove a real installation/,
    "the skip must name the risk it is avoiding");
});

test("F11: the registered path is read from the registry, not from the tree", () => {
  // The guard is only as good as what it compares against. The registered
  // UninstallString is the same place NSIS reads, so it is the only source
  // that can answer "is this entry pointing at this run's tree".
  assert.match(chain, /CurrentVersion\\Uninstall/, "the guard reads the uninstall registry hive");
  assert.match(chain, /\$entry\.UninstallString/, "the comparison uses the registered UninstallString");
  // UninstallString is `"<path>\Uninstall ScienceDiscovery.exe" /currentuser`, so
  // the path has to be pulled out of the quotes before it can be compared —
  // and a bare split on whitespace would keep the opening quote.
  //
  // The PowerShell pattern is read out and compared as a LITERAL: matching it
  // with a JS regex means re-escaping a character class that already contains
  // `^`, `"` and `]`, which is how the first version of this assertion ended up
  // testing a pattern the script never had.
  const extraction = /\$m\s*=\s*\[regex\]::Match\(\$raw,\s*'(.*)'\)/.exec(chain);
  assert.ok(extraction, "the registered value must be matched with a regex to extract its path");
  assert.equal(extraction[1], '"([^"]+)"',
    "the extraction pattern must capture the quoted path — a shape change here changes what $ours compares");
  assert.match(chain, /\$m\.Groups\[1\]\.Value/,
    "the captured group — the path without its quotes — is what becomes $registeredExe");
  assert.match(chain, /\(\$raw\s*-split\s*'\\s\+'\)\[0\]/,
    "an unquoted value still yields a path (the fallback), so a differently-shaped entry cannot silently disable the guard");
});

// --- F12: the install-duration file must not claim both things --------------

test("F12: perf-2-install-duration-win.ps1 says one thing about a relaunch", () => {
  // The stop condition now relies on the parent's exit being the end of the
  // work, and the measurement supports that: the parent exited with 29637
  // files in place, no same-named child survived, and the tail was two
  // zero-byte files. The exit-code comment used to still assert a relaunch was
  // possible, which left the file saying both things at once.
  //
  // This is a comment, so there is no behaviour to pin — what is pinned is
  // that the file does not carry the stale claim alongside the measurement. A
  // relaunch would not be caught by the exit-code read either way: the run
  // stops at the parent's exit, the target already holds files, the payload
  // check passes, and the sample reads ok with a duration that excludes the
  // child's copying. The defence is the payload check plus the next nightly's
  // `elapsed=` against the regression line — so the file must say THAT.
  const install = readFileSync(join(here, "scripts", "perf-2-install-duration-win.ps1"), "utf8");

  assert.ok(!/NSIS relaunch\)/.test(install),
    "the stale '(NSIS relaunch)' justification must be gone — it contradicted the measurement the same file records");
  assert.ok(!/may throw once the handle is gone \(NSIS relaunch\)/.test(install),
    "the exact sentence that asserted a relaunch must not come back");

  // and the file must state what actually ends the clock, so a reader is not
  // left to infer it from an absence
  assert.match(install, /does not relaunch/,
    "the file must state the measured conclusion, not merely drop the old claim");
  assert.match(install, /parent's exit IS the end of the work/,
    "the file must say what ends the clock — the stop condition depends on it");
  assert.match(install, /payload check[\s\S]{0,120}nightly/,
    "the file must name what defends the number instead of a wait on a process that was never seen");
});
