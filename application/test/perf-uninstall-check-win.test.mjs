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
const ps1Path = join(here, "scripts", "perf-uninstall-check-win.ps1");
const ciPath = join(here, "..", ".github", "workflows", "ci.yml");

const ps1 = readFileSync(ps1Path, "utf8");
const ci = readFileSync(ciPath, "utf8");

// The S6.3 (a) arm - the classic install-dir flow - from its log line to the
// -PathsFrom wizard-state arm that follows it.
function footprintArm(src) {
  const start = src.indexOf('Write-Host "perf-uninstall-check-win: S6.3 data footprint');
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

test("ci.yml: D7's uninstall poll stops as soon as the tree is clean, still bounded", () => {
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
  assert.match(d7, /\$_\.ProcessId -ne \$PID -and \$_\.CommandLine -and \$_\.CommandLine\.Contains\(\$target\)/,
    "a still-running uninstaller referencing the dir must keep the poll waiting (F16 race half)");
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
    t.skip("perf-uninstall-check-win.ps1 is Windows-only (Get-CimInstance/netstat/%APPDATA%); this case runs in the Windows packaging job");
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
