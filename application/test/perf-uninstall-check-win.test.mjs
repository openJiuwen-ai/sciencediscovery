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
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const ps1Path = join(here, "scripts", "perf-6-uninstall-residue-win.ps1");
const ciPath = join(here, "..", ".github", "workflows", "ci.yml");

const ps1 = readFileSync(ps1Path, "utf8");
const ci = readFileSync(ciPath, "utf8");

// The S6.3 (a) arm - the classic install-dir flow - from its log line to the
// -PathsFrom wizard-state arm that follows it.
function footprintArm(src) {
  const start = src.indexOf('Write-Host "perf-6-uninstall-residue-win: S6.3 data footprint');
  const end = src.indexOf("if ($DataDirRef) {", start);
  assert.ok(start > 0 && end > start, "S6.3 data-footprint arm not found in the checker");
  return src.slice(start, end);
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

  const loopAt = ps1.indexOf("while ($round -le $S61_ROUNDS) {");
  assert.ok(loopAt > 0, "the bounded re-check loop must exist");
  const loop = ps1.slice(loopAt);
  // A clean round ends the re-check instead of burning the whole bound.
  assert.match(loop, /S61_ROUNDS\}: clean[\s\S]*?break/, "a clean round must break out of the re-check");

  const after = ps1.slice(ps1.indexOf("\n}\n", loopAt));
  assert.ok(after.length > 0, "the loop terminator must be findable");
  // The verdict is the loop's own last reading: no fresh scan after it.
  assert.doesNotMatch(after, /Get-SweepHits/,
    "no post-loop rescan - the verdict must come from the final round's own reading");
  assert.match(after, /if \(\$procHits\.Count -gt 0\) \{[\s\S]*?rows \+= @\{ component = "processes"; verdict = "hang" \}/,
    "the hang row must be decided by the loop's last hits");
  assert.match(after, /rows \+= @\{ component = "processes"; verdict = "ok" \}/,
    "the ok row must be the loop's clean reading");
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
