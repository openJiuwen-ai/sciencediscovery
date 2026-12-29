// Pins the Windows D7 residue gate's data-footprint rule (#2234) and the
// wiring that makes a red D7 stop discarding a verified installer.
//
// The defect this file was written against: S6.3 judged residue on
// `Test-Path` alone, so a leftover install dir with ZERO files (the normal
// shape of an NSIS uninstall - the uninstaller cannot delete the directory
// that holds its own running exe) reported `data-footprint: hang` and exited
// 1, while `.github/workflows/ci.yml` uploaded the already built, verified,
// size- and duration-checked installer AFTER that step and therefore never
// uploaded it. Two `main` nightly runs produced the identical 0-file `hang`
// (runs 48103576416 / 48085070805), so the failure is deterministic.
//
// Two layers, on purpose:
//   1. static pins over the .ps1 and ci.yml - these run everywhere (the .ps1
//      needs Windows: Get-CimInstance, netstat, %APPDATA%);
//   2. a behavioural regression that executes the checker on Windows with a
//      temp dir handed through SD_INSTALL_DIR_RESIDUE, asserting that an
//      empty dir reads `ok`/exit 0 while a dir still holding data reads
//      `hang`/exit 1. It skips on other hosts (and says so in the report)
//      and runs in the Windows packaging job, which owns D7.
//
// The behavioural case must NOT pass the dir in argv: S6.1 sweeps command
// lines containing the path, so argv would make the checker match itself
// (F16). SD_INSTALL_DIR_RESIDUE is the env-var hand-off for that reason.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const ps1Path = join(here, "scripts", "perf-6-uninstall-residue-win.ps1");
const ciPath = join(here, "..", ".github", "workflows", "ci.yml");

const ps1Raw = readFileSync(ps1Path, "utf8");
const ci = readFileSync(ciPath, "utf8");

/** Collapse CRLF/CR line endings to LF so multi-line lookups written against
 * `\n` behave the same on a Git for Windows checkout. Same precedent as
 * mac-keychain-lock.test.ts and frozen-evaluator-support.test.ts. */
function normalizeEol(text) {
  return text.replace(/\r\n?/g, "\n");
}

const ps1 = normalizeEol(ps1Raw);

// The S6.3 (a) arm - the classic install-dir flow - from its log line to the
// -PathsFrom wizard-state arm that follows it.
function footprintArm(src) {
  const start = src.indexOf('Write-Host "perf-6-uninstall-residue-win: S6.3 data footprint');
  const end = src.indexOf("if ($DataDirRef) {", start);
  assert.ok(start > 0 && end > start, "S6.3 data-footprint arm not found in the checker");
  return src.slice(start, end);
}

/** The bounded re-check loop and the text after its closing brace. Input line
 * endings are normalized here so a CRLF checkout parses identically; the
 * terminator is asserted before slicing so a missing `}` line fails loudly
 * instead of `slice(-1)` making the tail look non-empty. */
function boundedRecheck(src) {
  const text = normalizeEol(src);
  const loopAt = text.indexOf("while ($round -le $S61_ROUNDS) {");
  assert.ok(loopAt > 0, "the bounded re-check loop must exist");
  const endAt = text.indexOf("\n}\n", loopAt);
  assert.notEqual(endAt, -1, "the bounded re-check loop terminator must be findable");
  return { loop: text.slice(loopAt), after: text.slice(endAt) };
}

// A `- name:` step of ci.yml, up to the next step of the same job.
function ciStep(name) {
  const at = ci.indexOf(`      - name: ${name}`);
  assert.ok(at > 0, `ci.yml step not found: ${name}`);
  const next = ci.indexOf("\n      - name: ", at + 1);
  return ci.slice(at, next < 0 ? ci.length : next);
}

test("win uninstall checker: the install-dir verdict follows DATA, not the mere existence of the dir", () => {
  const arm = footprintArm(ps1);
  // Hidden and system leftovers are residue too: a plain -File sweep counts
  // them as 0 and would report a dirty tree as clean.
  assert.match(arm, /Get-ChildItem -LiteralPath \$installReal -Recurse -Force/,
    "S6.3 must count entries with -Force (hidden/system leftovers included)");
  // The guard that the bug was missing: residue only when entries remain.
  assert.match(arm, /if \(\$entries\.Count -gt 0\) \{[\s\S]*?\$footprintResidue = \$true/,
    "S6.3 must set the residue verdict only inside an entries > 0 guard");
  assert.equal((arm.match(/\$footprintResidue = \$true/g) || []).length, 1,
    "exactly one assignment in the install-dir arm, and it must be guarded");
  assert.match(arm, /NOTE empty \(0 entries\) - data footprint is clean/,
    "an empty surviving dir must be reported as clean, not as residue");
  // Evidence of record: the counts are still printed (entries/files/bytes).
  assert.match(arm, /entries=\$\(\$entries\.Count\) files=\$\(\$files\.Count\) bytes=\$bytes/,
    "S6.3 must print the measured footprint");
  // The wizard-state arm (#rail-1 restore) is a different residue class and
  // must keep failing on its own.
  assert.match(ps1, /RESIDUE \$wizard still points at the throwaway dataDir/,
    "the wizard-state residue arm must survive");
});

test("win uninstall checker: the header states the data-footprint rule instead of 'on disk is residue'", () => {
  const header = ps1.split("\n").slice(0, 32).join("\n");
  assert.doesNotMatch(header, /anything still alive or\s*\n?#?\s*on disk is residue/,
    "the header must not claim that any surviving path is residue (that is the bug)");
  assert.match(header, /survives EMPTY is not residue/,
    "the header must state that an empty surviving install dir is not residue");
  assert.match(header, /hidden and system items included/i,
    "the header must state that hidden/system entries count as data");
});

test("win uninstall checker: a processes hang names its reference, pid, ppid, start and command line", () => {
  // Every swept reference carries the label the evidence prints (Issue #2499:
  // the survivor was printed as `pid=7140 micromamba.exe`, so nothing could
  // say whether the install dir or a smoke path matched).
  assert.match(ps1, /\$sweepTargets \+= @\{ name = "install dir"; ref = \$installReal \}/,
    "the install dir must be swept under its own name");
  assert.match(ps1, /\$sweepTargets \+= @\{ name = "appCopy"; ref = \$AppCopy \}/,
    "the smoke's appCopy must be a separately named sweep reference");
  assert.match(ps1, /\$sweepTargets \+= @\{ name = "dataDir"; ref = \$DataDirRef \}/,
    "the smoke's dataDir must be a separately named sweep reference");
  // A hit keeps what it matched plus the process evidence.
  assert.match(ps1, /arm = \$t\.name/, "a hit must record which reference matched");
  assert.match(ps1, /ppid = \$proc\.ParentProcessId/, "a hit must record the parent pid");
  assert.match(ps1, /created = \$proc\.CreationDate/, "a hit must record the start time");
  assert.match(ps1, /cmdline = \$proc\.CommandLine/, "a hit must record the command line");
  // And the hang prints all of it, for every hit.
  assert.match(
    ps1,
    /arm=\$\(\$hit\.arm\) ref=\$\(\$hit\.ref\) pid=\$\(\$hit\.pid\) ppid=\$\(\$hit\.ppid\) created=\$created cmd=\$\(\$hit\.cmdline\)/,
    "the RESIDUE line must print the matched reference, pid, ppid, start time and command line",
  );
  // The old evidence shape could never attribute the survivor.
  assert.doesNotMatch(ps1, /pid=\$\(\$_\.ProcessId\) \$\(\$_\.Name\)/,
    "the pid + image-name-only dump must be gone: it cannot say which reference matched");
});

test("win uninstall checker: the processes verdict is the last round of a bounded re-check", () => {
  assert.match(ps1, /\$S61_ROUNDS = 6/, "the re-check stays bounded at 6 rounds");
  assert.match(ps1, /\$S61_INTERVAL = 5/, "the re-check waits 5 s between rounds");
  // Every round prints the pids it still sees, per reference.
  assert.match(ps1, /S6\.1 round \$round\/\$\{S61_ROUNDS\}: still referenced - \$\(\$arms -join ' '\)/,
    "each round must print the reference and the pids it still sees");
  assert.match(ps1, /S6\.1 round \$round\/\$\{S61_ROUNDS\}: clean/, "a clean round must say so");
  assert.match(ps1, /if \(\$round -lt \$S61_ROUNDS\) \{ Start-Sleep -Seconds \$S61_INTERVAL \}/,
    "the wait must sit between rounds, not after the deciding one");

  const { loop, after } = boundedRecheck(ps1);
  // A clean round ends the re-check instead of burning the whole bound.
  assert.match(loop, /S61_ROUNDS\}: clean[\s\S]*?break/, "a clean round must break out of the re-check");

  // The verdict is the loop's own last reading: no fresh scan after it.
  assert.doesNotMatch(after, /Get-SweepHits/,
    "no post-loop rescan - the verdict must come from the final round's own reading");
  assert.match(after, /if \(\$procHits\.Count -gt 0\) \{[\s\S]*?rows \+= @\{ component = "processes"; verdict = "hang" \}/,
    "the hang row must be decided by the loop's last hits");
  assert.match(after, /rows \+= @\{ component = "processes"; verdict = "ok" \}/,
    "the ok row must be the loop's clean reading");
});

test("win uninstall checker: the bounded re-check parses on a CRLF checkout", () => {
  // Git for Windows checks out .ps1 files with CRLF, while the multi-line
  // lookups are written against LF. Reproduce that checkout and require the
  // same loop tail the LF copy gets, so dropping normalization makes this fail.
  const crlf = normalizeEol(ps1Raw).replace(/\n/g, "\r\n");
  assert.match(crlf, /while \(\$round -le \$S61_ROUNDS\) \{\r\n/,
    "the fixture must be a real CRLF copy of the checker");
  const { loop, after } = boundedRecheck(crlf);
  assert.match(loop, /S61_ROUNDS\}: clean[\s\S]*?break/,
    "a clean round must still break out of the re-check on a CRLF checkout");
  assert.doesNotMatch(after, /Get-SweepHits/,
    "no post-loop rescan - the verdict must come from the final round's own reading");
  assert.match(after, /if \(\$procHits\.Count -gt 0\) \{[\s\S]*?rows \+= @\{ component = "processes"; verdict = "hang" \}/,
    "the hang row must be decided by the loop's last hits on a CRLF checkout");
  assert.match(after, /rows \+= @\{ component = "processes"; verdict = "ok" \}/,
    "the ok row must be the loop's clean reading on a CRLF checkout");
});

test("win uninstall checker: a missing loop terminator fails explicitly", () => {
  const text = normalizeEol(ps1Raw);
  const loopAt = text.indexOf("while ($round -le $S61_ROUNDS) {");
  const endAt = text.indexOf("\n}\n", loopAt);
  assert.ok(loopAt > 0 && endAt > loopAt, "the real checker must contain the loop terminator");
  // Truncate the loop's closing brace line so the tail lookup cannot match.
  const truncated = text.slice(0, endAt);
  assert.throws(() => boundedRecheck(truncated), /terminator must be findable/,
    "a missing terminator must fail loudly, not let slice(-1) pass as a non-empty tail");
});

test("ci.yml: the verified installer is uploaded before D7 can fail the job", () => {
  const upload = ciStep("Upload the Windows installer");
  const d5 = ci.indexOf("      - name: Install duration gate (D5)");
  const uploadAt = ci.indexOf("      - name: Upload the Windows installer");
  const d7 = ci.indexOf("      - name: Uninstall residue check (D7)");
  assert.ok(d5 > 0 && d7 > 0, "D5 and D7 steps must exist");
  assert.ok(uploadAt > d5 && uploadAt < d7,
    "the upload must sit after D5 and before D7, or a residue failure discards a verified installer");
  // No `if:`: the upload stays gated by build -> verify -> D4 -> D5. An
  // `if: always()` would also publish an unverified exe.
  assert.doesNotMatch(upload, /^\s+if:/m,
    "the upload must keep running only after its preceding steps succeeded (no if: always())");
  assert.match(upload, /if-no-files-found: error/, "the upload still fails when the installer is missing");
  // The trend chain and the metrics artifact stay after D7: they must record
  // the uninstall rows, and an always-uploaded metrics dir is the only evidence
  // of a red gate.
  const twoStrike = ci.indexOf("      - name: Two-strike escalation + trend chain");
  assert.ok(twoStrike > d7, "the trend chain must stay after D7 so the uninstall rows are chained");
});

test("ci.yml: D7's uninstall poll waits on every swept reference, still bounded", () => {
  const d7 = ciStep("Uninstall residue check (D7) — processes, ports, footprint");
  // The waste the fix removes: a loop that can only end when the directory
  // disappears always burned the full 60 x 2 s, because an empty leftover dir
  // never disappears.
  assert.doesNotMatch(d7, /-lt 60 -and \(Test-Path -LiteralPath \$target\)/,
    "the poll must not be conditioned on Test-Path alone");
  assert.match(d7, /for \(\$i = 0; \$i -lt 60; \$i\+\+\)/,
    "the poll must stay bounded at 60 x 2 s");
  assert.match(d7, /Get-ChildItem -LiteralPath \$target -Recurse -Force/,
    "the early break must ask whether the tree still holds any entry");
  // #2584 replaced the throwaway %TEMP% root with a fixed root published by
  // D5 through GITHUB_ENV: D7 must read that hand-off, never rediscover a tree.
  assert.match(d7, /\$target = if \(\$env:SD_INSTALL_DIR\) \{ \$env:SD_INSTALL_DIR \} else \{ '' \}/,
    "the install dir must come from D5's SD_INSTALL_DIR hand-off (#2584)");
  assert.doesNotMatch(d7, /Get-ChildItem -Path \$env:TEMP -Directory -Filter 'sd-install-gate/,
    "D7 must not rediscover the install dir by a %TEMP% prefix scan any more");
  // Issue #2499: the wait must cover the same references the checker sweeps.
  // The smoke's appCopy/dataDir only exist in the hand-off file, so the file
  // must be read before the poll set is built.
  const pathsAt = d7.indexOf("$pathsFile = Join-Path");
  const targetsAt = d7.indexOf("$sweepTargets = @()");
  const pollAt = d7.indexOf("for ($i = 0; $i -lt 60; $i++)");
  assert.ok(pathsAt > 0 && targetsAt > 0 && pollAt > 0, "the hand-off read, the poll set and the poll must exist");
  assert.ok(pathsAt < targetsAt,
    "the smoke hand-off must be read before the poll set is built, or appCopy/dataDir never reach the poll");
  assert.ok(targetsAt < pollAt, "the poll set must be built before the poll");
  assert.match(d7, /\$sweepTargets \+= \$target/, "the install dir is one poll reference");
  assert.match(d7, /\$sweepTargets \+= \$appCopy/,
    "the smoke's appCopy must keep the poll waiting (Issue #2499)");
  assert.match(d7, /\$sweepTargets \+= \$dataDir/,
    "the smoke's dataDir must keep the poll waiting (Issue #2499)");
  assert.match(d7, /foreach \(\$refPath in \$sweepTargets\)/,
    "a live process must be matched against every swept reference");
  assert.match(d7, /if \(\(\$gone -or \$entries -eq 0\) -and \$liveHits\.Count -eq 0\) \{ break \}/,
    "the break must require a clean install dir AND no live process on any swept path");
  // The defect itself: a predicate that only ever read $target.
  assert.doesNotMatch(d7, /CommandLine\.Contains\(\$target\)/,
    "the poll must not judge the install dir alone");
  assert.match(d7, /\$env:SD_INSTALL_DIR_RESIDUE = \$target/,
    "the env-var hand-off to the checker must survive");
});

// --- behavioural regression (Windows only) ---------------------------------
// The checker cannot even parse-and-run on Linux (Get-CimInstance, netstat,
// %APPDATA%), so this case skips there and executes in the Windows packaging
// job, which is the job that owns D7.
function findPowerShell() {
  for (const exe of ["powershell", "pwsh"]) {
    const probe = spawnSync(exe, ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" });
    if (!probe.error && probe.status === 0) return exe;
  }
  return null;
}

function runChecker(exe, dir) {
  const res = spawnSync(exe, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1Path], {
    encoding: "utf8",
    // env hand-off, never argv: S6.1 sweeps command lines containing the path
    env: { ...process.env, SD_INSTALL_DIR_RESIDUE: dir },
  });
  return { status: res.status, out: `${res.stdout || ""}${res.stderr || ""}` };
}

// The verdict of one D3 row: `{"component": "data-footprint", ..., "verdict": "ok", ...}`
function verdictOf(out, component) {
  const m = new RegExp(`"component": "${component}",[^}]*"verdict": "([a-z]+)"`).exec(out);
  return m && m[1];
}

test("win uninstall checker behaviour: an empty leftover dir passes, a dir still holding data fails", (t) => {
  if (process.platform !== "win32") {
    t.skip("perf-6-uninstall-residue-win.ps1 is Windows-only (Get-CimInstance/netstat/%APPDATA%); this case runs in the Windows packaging job");
    return;
  }
  const exe = findPowerShell();
  assert.ok(exe, "Windows without powershell/pwsh cannot exercise the checker");

  // case 1: the exact shape from the failing nightly - the dir survived the
  // uninstall with zero files in it (empty root, no data).
  const empty = mkdtempSync(join(tmpdir(), "sd-residue-empty-"));
  try {
    const { status, out } = runChecker(exe, empty);
    assert.equal(status, 0, `an empty leftover install dir must pass D7:\n${out}`);
    assert.equal(verdictOf(out, "data-footprint"), "ok", `data-footprint must read ok:\n${out}`);
    assert.equal(verdictOf(out, "processes"), "ok", `processes row unchanged:\n${out}`);
    assert.equal(verdictOf(out, "ports"), "ok", `ports row unchanged:\n${out}`);
    assert.match(out, /empty \(0 entries\) - data footprint is clean/,
      "the NOTE must say why the surviving dir is not residue");
  } finally {
    try { rmSync(empty, { recursive: true, force: true }); } catch { }
  }

  // case 2: real residue - the dir still holds a file, marked hidden so the
  // count also proves -Force is in effect. attrib may be unavailable; the
  // file is residue either way, the static pin covers the -Force part.
  const dirty = mkdtempSync(join(tmpdir(), "sd-residue-dirty-"));
  try {
    const leftover = join(dirty, ".sd-leftover-state");
    writeFileSync(leftover, "residue");
    spawnSync("attrib", ["+h", leftover], { encoding: "utf8" });
    const { status, out } = runChecker(exe, dirty);
    assert.equal(status, 1, `a dir still holding data must fail D7:\n${out}`);
    assert.equal(verdictOf(out, "data-footprint"), "hang", `data-footprint must read hang:\n${out}`);
    assert.match(out, /RESIDUE install dir still holds 1 entries/,
      "the residue report must name the measured footprint");
  } finally {
    try { rmSync(dirty, { recursive: true, force: true }); } catch { }
  }
});

// --- the Windows job now runs the perf smoke (③④⑤), which the macOS job has
// always measured inside build-mac.sh step 6. Three things must hold, and each
// one fails silently when it does not:
//   1. the smoke sits BEFORE the installer uploads — a plain failure there
//      would skip them and discard a build that already passed D4/D5 (#2234);
//   2. continue-on-error alone does NOT red the job (it rewrites the step's
//      conclusion to success), so a closing step must re-raise it via
//      `outcome` — without that the smoke verdict is swallowed entirely;
//   3. D7 must sweep the smoke's throwaway paths by reference as well as the
//      install dir, or session residue is invisible (#2234's reduced coverage).
test("ci.yml: the win smoke runs before the uploads, and its verdict still reds the job", () => {
  const smoke = ciStep("Perf smoke (③④⑤) — launch the installed app and judge");
  const d5 = ci.indexOf("      - name: Install duration gate (D5)");
  const smokeAt = ci.indexOf("      - name: Perf smoke (③④⑤)");
  const uploadAt = ci.indexOf("      - name: Upload the Windows installer");
  const d7 = ci.indexOf("      - name: Uninstall residue check (D7)");
  assert.ok(smokeAt > d5, "the smoke needs the D5 step's installed tree");
  assert.ok(smokeAt < uploadAt, "the smoke must sit before the uploads or a red smoke discards a verified installer");
  assert.ok(uploadAt < d7, "D7 stays after the uploads (#2234)");
  // --hang-only: the runner has no baseline measured on its own hardware.
  assert.match(smoke, /-GateArgs '--hang-only'/, "CI must judge only the absolute hang layer");
  // no -ExePath on the INVOCATION: the smoke finds the D5 step's newest
  // install tree itself. (The comment explaining why may name it, so assert
  // against the command line, not the whole step.)
  const invoke = smoke.split("\n").find((l) => /perf-smoke-win\.ps1/.test(l)) ?? "";
  assert.ok(invoke, "the step must call the win smoke");
  assert.doesNotMatch(invoke, /-ExePath/, "the smoke must auto-discover the install gate's tree");
  assert.match(smoke, /^\s+continue-on-error: true$/m, "a red smoke must not suppress the uploads");
  // The verdict must survive: outcome (not conclusion) is the raw result.
  assert.match(smoke, /^\s+id: perf-smoke$/m, "the step needs an id so the closing step can read its outcome");
  const enforce = ciStep("Enforce the perf smoke verdict");
  assert.match(enforce, /steps\.perf-smoke\.outcome == 'failure'/,
    "the closing step must key off outcome — continue-on-error rewrites conclusion to success");
  assert.match(enforce, /exit 1/, "and it must actually fail the job");
  const enforceAt = ci.indexOf("      - name: Enforce the perf smoke verdict");
  const metricsAt = ci.indexOf("      - name: Upload perf metrics (D3)");
  assert.ok(enforceAt > metricsAt, "the metrics artifact must upload before the job is redded");
});

test("ci.yml: D7 sweeps the smoke's throwaway paths as well as the install dir", () => {
  const d7 = ciStep("Uninstall residue check (D7) — processes, ports, footprint");
  assert.match(d7, /perf-6-residue-scan-targets-win\.json/,
    "D7 must read the smoke's scan-targets hand-off");
  assert.match(d7, /-PathsFrom/, "and pass it to the checker by reference (F16: swept paths never ride argv)");
  assert.match(d7, /SD_INSTALL_DIR_RESIDUE = \$target/,
    "the install dir hand-off survives — the two sweeps are not exclusive");
  // A smoke that died before its hand-off must degrade, not skip the check.
  assert.match(d7, /reduced coverage/, "the no-hand-off case must say so out loud");
  assert.match(d7, /nothing to sweep/, "and having neither source must skip cleanly");
});


// --- [SD-PERF] G8: the uninstall sweep explicitly covers the embedded
// Hyperbot runtime (headless node, Python Worker, smoke stub) and their
// listeners. Static pins over the .ps1 (it is Windows-only) + the behaviour
// case below runs the real script on Windows with a live headless-shaped
// process and proves the hit. The shapes are ANCHORED on the swept refs so a
// real installation on a dev box is never mistaken for residue (F22), and the
// smoke-only stub (sd-mock-hyperbot.mjs) is the one reference-free shape:
// its command line carries no swept path at all.
test("win uninstall checker G8: Hyperbot headless/Worker shapes are anchored on the swept refs", () => {
  // 1. the shape matcher exists and is used by the S6.1 process sweep
  assert.match(ps1, /function Test-HyperbotResidue\(\[string\]\$Text, \[string\[\]\]\$Refs\)/,
    "G8: the explicit Hyperbot shape matcher must exist");
  assert.match(ps1, /\$byShape = Test-HyperbotResidue \$proc\.CommandLine \$sweepRefs/,
    "G8: the S6.1 sweep must call the matcher with the swept refs");
  // 2. anchored, never a global name match (a real install would false-positive)
  assert.match(ps1, /\$Text\.IndexOf\(\$ref, \[System\.StringComparison\]::OrdinalIgnoreCase\) -lt 0\) \{ continue \}/,
    "G8: the anchored shapes require the swept ref (case-insensitive) in the command line");
  // 3. the three anchored runtime shapes + the smoke stub
  assert.match(ps1, /hyperbot\[\\\\\/\]bin\[\\\\\/\]node\(\\\.exe\)\?/,
    "G8: backend\\hyperbot\\bin\\node(.exe) must be matched");
  assert.match(ps1, /hyperbot\[\\\\\/\]server\[\\\\\/\]dist\[\\\\\/\]headless\\\.js/,
    "G8: hyperbot\\server\\dist\\headless.js must be matched");
  assert.match(ps1, /hyperbot\[\\\\\/\]worker\[\\\\\/\]worker\\\.py/,
    "G8: hyperbot\\worker\\worker.py must be matched");
  assert.match(ps1, /sd-mock-hyperbot\\\.mjs/,
    "G8: the smoke-only stub is matched reference-free (its argv names no swept path)");
  // 4. the Worker is also caught by parentage (a stdio-fed Worker has no path)
  assert.match(ps1, /\$childOf\[/,
    "G8: a descendant of a Hyperbot hit is residue by parentage");
  // 5. the hit joins the same $procHits set, so S6.2 covers its listeners
  assert.match(ps1, /if \(\$byShape\) \{ \$hyperbotPids\[\[string\]\$proc\.ProcessId\] = \$true \}/,
    "G8: Hyperbot hits must be tagged as such");
  assert.match(ps1, /listeners owned by install-dir or Hyperbot processes/,
    "G8: the S6.2 port sweep must name the Hyperbot owners it covers");
});


// --- [SD-PERF] G8 behaviour: a live Hyperbot stub process (the smoke's
// sd-mock-hyperbot.mjs) is caught even though its command line names no
// swept path at all - the old sweep was blind to it.
test("win uninstall checker G8 behaviour: a live Hyperbot stub is residue by shape", (t) => {
  if (process.platform !== "win32") {
    t.skip("perf-6-uninstall-residue-win.ps1 is Windows-only (Get-CimInstance/netstat/%APPDATA%); this case runs in the Windows packaging job");
    return;
  }
  const exe = findPowerShell();
  assert.ok(exe, "Windows without powershell/pwsh cannot exercise the checker");
  const stub = join(here, "scripts", "sd-mock-hyperbot.mjs");
  const empty = mkdtempSync(join(tmpdir(), "sd-g8-empty-"));
  const child = spawn(process.execPath, [stub, "0"], { stdio: "ignore", windowsHide: true });
  try {
    const { status, out } = runChecker(exe, empty);
    assert.equal(status, 1, `a live Hyperbot stub must fail D7:\n${out}`);
    assert.equal(verdictOf(out, "processes"), "hang", `processes must read hang:\n${out}`);
    assert.match(out, /\(hyperbot runtime\)/, "the residue line must name the Hyperbot runtime class");
    assert.equal(verdictOf(out, "ports"), "hang", `the stub's listener is swept via the same pid set:\n${out}`);
    assert.equal(verdictOf(out, "data-footprint"), "ok", `the empty dir is still clean:\n${out}`);
  } finally {
    try { child.kill(); } catch { }
    try { rmSync(empty, { recursive: true, force: true }); } catch { }
  }
});

// --- P-009: a process running out of the install dir must not be alive when
// the uninstaller runs.
//
// The defect this pins: the packaged app starts detached background workers
// (micromamba creating the Python environment) that are children of neither
// the Electron process nor anything the smoke's tree kill names. An
// uninstaller that runs while they are alive cannot delete the executable
// they run (Windows holds the file open) and never comes back for it. In
// Package #62 the Windows job failed its D7 residue check on exactly that:
// four "micromamba.exe package extract" processes and the 11.3 MB
// micromamba.exe they were running, while the same code passed in #60/#61.
//
// Layers:
//   1. ci.yml: the idle wait runs BEFORE the uninstaller, from the same
//      env-var hand-off, and its failure stops the job;
//   2. the smoke: direct-run Cleanup waits for the workers it started;
//   3. behaviour on Windows: the wait script really waits out a finishing
//      worker and really stops a straggler.
const idlePath = join(here, "scripts", "perf-wait-install-idle-win.ps1");
const idle = readFileSync(idlePath, "utf8");
const smokePs1 = readFileSync(join(here, "scripts", "perf-smoke-win.ps1"), "utf8");

test("P-009 ci.yml: the install dir is made idle BEFORE the uninstaller runs", () => {
  const d7 = ciStep("Uninstall residue check (D7) — processes, ports, footprint");
  const iEnv = d7.indexOf("$env:SD_INSTALL_DIR_RESIDUE = $target");
  const iWait = d7.indexOf("perf-wait-install-idle-win.ps1");
  const iUninst = d7.indexOf("Filter 'Uninstall*.exe'");
  const iChecker = d7.indexOf("perf-6-uninstall-residue-win.ps1");
  assert.ok(iEnv > 0, "the install dir must ride the env var (F16: never argv)");
  assert.ok(iWait > iEnv, "the idle wait must be called after the hand-off is set");
  assert.ok(iWait < iUninst,
    "the idle wait must run BEFORE the uninstaller: waiting after it cannot free a file the uninstaller already failed to delete");
  assert.ok(iChecker > iUninst, "the residue checker must still run after the uninstall");
  assert.match(d7, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/,
    "a worker that would not stop must stop the job before the uninstaller runs");
});

test("P-009 smoke: a direct run waits for the background workers it started", () => {
  const at = smokePs1.indexOf("function Cleanup {");
  assert.ok(at > 0, "Cleanup not found in the smoke");
  const body = smokePs1.slice(at, smokePs1.indexOf("\n}", at) + 2);
  assert.match(body, /if \(\$directRun -and \$targetRoot\) \{/,
    "only the direct run shares the install tree with the uninstaller (and only with a root to watch)");
  assert.ok(body.indexOf("Stop-JwApp") < body.indexOf("perf-wait-install-idle-win.ps1"),
    "the wait must come after the app and jw are stopped");
  assert.match(body, /SD_INSTALL_DIR_RESIDUE = \$targetRoot/,
    "the smoke hands the watched dir over by env var, like the CI step");
  assert.match(body, /Remove-Item Env:\\SD_INSTALL_DIR_RESIDUE/,
    "the hand-off must be cleared again so it cannot leak into later steps");
  assert.match(body, /\$script:IdleCleanupFailure = \$idleRc/,
    "a worker that would not stop must be recorded, not thrown (Cleanup runs from the finally)");
  assert.doesNotMatch(body, /throw "perf-wait-install-idle-win/,
    "Cleanup must not throw on the wait failure: a throw in finally skips the rest of the teardown and overwrites the gate's exit code");
  assert.doesNotMatch(body, /\bexit \$idleRc\b/,
    "Cleanup must not exit on the wait failure either: an exit in finally overwrites the gate's exit code");
  assert.doesNotMatch(body, /if \(\$LASTEXITCODE -ne 0\) \{ (throw|exit) /,
    "the wait result must be recorded, not thrown or exited from inside Cleanup");
  // and the recorded failure reaches the process exit code AFTER cleanup ran
  const afterFinally = smokePs1.slice(smokePs1.lastIndexOf("} finally {"));
  assert.match(afterFinally, /if \(\$script:IdleCleanupFailure -and -not \$script:SmokeExitCode\)/,
    "a green gate must not hide a worker that would not stop; a non-zero verdict keeps its own code");
  assert.match(afterFinally, /exit \$script:IdleCleanupFailure/, "the recorded failure must become the step's exit code");
  assert.ok(afterFinally.indexOf("exit $script:IdleCleanupFailure") < afterFinally.indexOf("exit $script:SmokeExitCode"),
    "the failure branch must precede the pass-through exit");
});

test("P-009 wait script: bounded wait, then stop, then confirm; argv never carries the path", () => {
  assert.ok(!/\[string\]\$InstallDir/.test(idle),
    "the install dir must come from SD_INSTALL_DIR_RESIDUE, never from argv (F16 self-match)");
  assert.match(idle, /\$env:SD_INSTALL_DIR_RESIDUE/);
  const iWait = idle.indexOf("Get-Date).AddSeconds($WaitSeconds)");
  const iStop = idle.indexOf("Stop-Process -Id $p.ProcessId -Force");
  assert.ok(iWait > 0 && iStop > iWait, "wait first, then stop what is still alive");
  assert.match(idle, /Get-CimInstance Win32_Process/, "the sweep is by command line, like the checker's");
  assert.match(idle, /ParentProcessId/, "this script's own ancestry must be excluded");
});

test("P-009 behaviour: the wait script waits out a finishing worker and stops a straggler", (t) => {
  if (process.platform !== "win32") {
    t.skip("perf-wait-install-idle-win.ps1 is Windows-only (Get-CimInstance/Stop-Process); this case runs in the Windows packaging job");
    return;
  }
  const exe = findPowerShell();
  assert.ok(exe, "Windows without powershell/pwsh cannot exercise the wait script");
  // a stand-in worker: a node process whose command line names the watched
  // dir (as argv), the same shape as micromamba's "package extract ... <dir>"
  const root = mkdtempSync(join(tmpdir(), "sd-idle-test-"));
  const startWorker = (seconds) => spawn(process.execPath, ["-e", `setTimeout(() => {}, ${seconds * 1000})`, root], { stdio: "ignore", windowsHide: true });
  const alive = () => {
    const r = spawnSync(exe, ["-NoProfile", "-Command",
      `@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${root}') }).Count`],
      { encoding: "utf8" });
    return Number((r.stdout || "0").trim());
  };
  const runIdle = (waitSeconds) => {
    const sw = Date.now();
    const r = spawnSync(exe, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", idlePath, "-WaitSeconds", String(waitSeconds)], {
      encoding: "utf8",
      env: { ...process.env, SD_INSTALL_DIR_RESIDUE: root },
    });
    return { status: r.status, out: `${r.stdout || ""}${r.stderr || ""}`, seconds: (Date.now() - sw) / 1000 };
  };
  let child;
  try {
    const first = runIdle(5);
    assert.equal(first.status, 0, `nothing to wait for must be exit 0:\n${first.out}`);

    // (a) a worker that finishes INSIDE the window: the wait returns early
    child = startWorker(4);
    assert.ok(alive() >= 1, "the stand-in worker must be visible before the wait");
    const second = runIdle(40);
    assert.equal(second.status, 0, `a worker finishing on its own must pass:\n${second.out}`);
    assert.ok(second.seconds < 25, `the wait must return when the worker is gone (took ${second.seconds}s, window 40s)`);
    assert.match(second.out, /they finished on their own/,
      "a worker that exits inside the window must be waited out, not killed the moment it is seen");
    assert.doesNotMatch(second.out, /stopping them/, "an early exit must not be reported as a force stop");

    // (b) a worker that OUTLIVES the window: stopped, and none is left
    child = startWorker(300);
    assert.ok(alive() >= 1, "the straggler must be visible before the wait");
    const third = runIdle(4);
    assert.equal(third.status, 0, `a straggler that stops must read clean:\n${third.out}`);
    assert.match(third.out, /still alive after 4s - stopping them/, "the straggler must be stopped, not waited on forever");
    assert.equal(alive(), 0, "no process may still reference the install dir after the wait");
  } finally {
    try { child && child.kill(); } catch { }
    spawnSync(exe, ["-NoProfile", "-Command",
      `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${root}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { encoding: "utf8" });
    try { rmSync(root, { recursive: true, force: true }); } catch { }
  }
});
