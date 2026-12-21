// Pins the macOS D7 residue gate's evidence rule (#2396) and the wiring that
// makes a red D7 stop discarding a verified macOS installer.
//
// The defect this file was written against: `proc_residue()` in the D7
// checker (renamed to `perf-6-uninstall-residue-mac.sh` by #2351 before this
// fix landed) returned a bare boolean, so a `processes: hang` row printed only
// "RESIDUE: processes still reference the .app/data-dir" plus a
// `pgrep -af <app>/Contents` dump — and nightly run
// 48590419368 leaked a process that matched only the DATA-DIR arm, so the
// log named no pid, parent, state or command line at all. In the same run the
// macOS installer artifact was uploaded AFTER the D7 step, so the red gate
// discarded the already built and verified .app/ dmg (the shape #2234 fixed
// for Windows).
//
// Two layers, on purpose:
//   1. static pins over the .sh and ci.yml — these run everywhere, including
//      the Windows packaging job that also runs `pnpm --dir application test`;
//   2. behavioural cases that execute the checker on Linux/macOS with a
//      synthetic `python3 ... <dataDir>` process: a data-dir-only leak must
//      read `processes: hang`, print the pid and its ps row, and decide on
//      the LAST round of the 6 x 5 s bound; with nothing matching, the same
//      run must read `ok`, exit 0 and print no pid evidence.
//
// The behavioural cases never depend on S6.2: this container has no `lsof`
// and the script already reports a clean ports row without it. S6.3 reads
// ~/Library/Application Support, which does not exist on Linux, so it stays
// clean there too.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const shPath = join(here, "scripts", "perf-6-uninstall-residue-mac.sh");
const ciPath = join(here, "..", ".github", "workflows", "ci.yml");

const sh = readFileSync(shPath, "utf8");
const ci = readFileSync(ciPath, "utf8");

// A `- name:` step of ci.yml, up to the next step of the same job.
function ciStep(name) {
  const at = ci.indexOf(`      - name: ${name}`);
  assert.ok(at > 0, `ci.yml step not found: ${name}`);
  const next = ci.indexOf("\n      - name: ", at + 1);
  return ci.slice(at, next < 0 ? ci.length : next);
}

// The verdict of one D3 row: `{"component": "processes", ..., "verdict": "ok", ...}`
function verdictOf(out, component) {
  const m = new RegExp(`"component": "${component}",[^}]*"verdict": "([a-z]+)"`).exec(out);
  return m && m[1];
}

// --- static pins ------------------------------------------------------------

test("mac uninstall checker: a processes hang names each reference arm and prints its ps row", () => {
  // The two arms still match BY REFERENCE (never a bare process name).
  assert.match(sh, /pgrep -f "\$\{APP_REAL\}\/Contents"/,
    "the app-argv arm still matches the .app bundle's Contents");
  assert.match(sh, /grep -F -- "\$DATA_DIR"/,
    "the data-dir arm still matches a process that keeps the data dir in argv");

  // The load-bearing assertion of #2396: the hang prints the leaked process
  // row, not just a verdict.
  assert.match(sh, /ps -o pid=,ppid=,stat=,etime=,command= -p "\$list"/,
    "a processes hang must print pid/ppid/stat/etime/command for the leaked pids");

  // Both arms reach the report, and the report is called from the hang branch.
  const hang = sh.slice(sh.indexOf('if [ "$S61_RESIDUE" = "1" ]; then'));
  assert.ok(hang.length > 0, "the processes verdict branch must exist");
  assert.match(hang, /s61_report_arm "app-argv" "\$S61_APP_PIDS"/,
    "the app-argv arm's pids must reach the report");
  assert.match(hang, /s61_report_arm "data-dir-argv" "\$S61_DATA_PIDS"/,
    "the data-dir arm's pids must reach the report — a data-dir-only leak is the shape nightly 48590419368 hit");

  // The old shape dumped only the app arm (`pgrep -af <app>/Contents`), which
  // is exactly why a data-dir-only leak printed no pid at all.
  assert.doesNotMatch(sh, /pgrep -af "\$\{APP_REAL\}\/Contents"/,
    "the app-only pgrep dump must be gone; it can never show a data-dir-only leak");
});

test("mac uninstall checker: the processes verdict is the last round of a bounded re-check", () => {
  assert.match(sh, /S61_ROUNDS=6/, "the re-check stays bounded at 6 rounds");
  assert.match(sh, /S61_INTERVAL=5/, "the re-check waits 5 s between rounds");

  // Every round prints the pids it still sees, per arm.
  assert.match(
    sh,
    /S6\.1 round \$\{S61_ROUND\}\/\$\{S61_ROUNDS\}: still referenced — app-argv \[\$\(s61_flat "\$S61_APP_PIDS"\)\] data-dir-argv \[\$\(s61_flat "\$S61_DATA_PIDS"\)\]/,
    "each round must print the pids it still sees, per reference arm",
  );

  const loopAt = sh.indexOf('while [ "$S61_ROUND" -le "$S61_ROUNDS" ]; do');
  assert.ok(loopAt > 0, "the bounded re-check loop must exist");
  const loop = sh.slice(loopAt);
  const after = loop.slice(loop.indexOf("\ndone\n"));
  assert.ok(after.length > 0, "the loop terminator must be findable");

  // The verdict is the loop's own last reading: no fresh scan after it.
  assert.doesNotMatch(after, /s61_scan/,
    "no post-loop rescan — the verdict must come from the final round's own reading");
  assert.match(after, /if \[ "\$S61_RESIDUE" = "1" \]; then[\s\S]*?rows\+=\("processes\|hang"\)/,
    "the hang row must be decided by the loop's S61_RESIDUE");
  assert.match(after, /else\s*\n\s*rows\+=\("processes\|ok"\)/,
    "the ok row must be the loop's clean reading");
  // A clean round ends the re-check instead of burning the whole bound.
  assert.match(loop, /S61_RESIDUE=0\s*\n\s*break/,
    "a clean round must break out of the re-check");
});

test("ci.yml: the verified macOS installer is uploaded before D7 can fail the job", () => {
  const build = ci.indexOf("      - name: Prepare inputs, build and verify the macOS installer");
  const uploadAt = ci.indexOf("      - name: Upload the macOS installer");
  const uninstallerAt = ci.indexOf("      - name: Upload the macOS uninstaller");
  const d7 = ci.indexOf("      - name: Uninstall residue check (processes, ports, data footprint)");
  assert.ok(build > 0 && d7 > 0,
    "the macOS build/verify step and its D7 residue sweep must exist");
  assert.ok(uploadAt > build && uploadAt < d7,
    "the installer upload must sit after build+verify and before D7, or a residue failure discards a verified installer");
  assert.ok(uninstallerAt > build && uninstallerAt < d7,
    "the release-asset uninstaller must be uploaded before D7 too");

  const upload = ciStep("Upload the macOS installer");
  const uninstaller = ciStep("Upload the macOS uninstaller");
  // Without `if:`, upload-artifact runs only when every earlier step
  // succeeded. `if: always()` would also publish an unverified .app.
  assert.doesNotMatch(upload, /if:\s*always\(\)/,
    "the installer upload must stay gated by build+verify (no if: always())");
  assert.doesNotMatch(uninstaller, /if:\s*always\(\)/,
    "the uninstaller upload must stay gated by build+verify (no if: always())");
  assert.match(upload, /if-no-files-found: error/,
    "the installer upload still fails when the installer is missing");
  assert.match(uninstaller, /if-no-files-found: error/,
    "the uninstaller upload still fails when the uninstaller is missing");
  assert.doesNotMatch(uninstaller, /macos_signed/,
    "the uninstaller is a release asset and is uploaded in every signing mode");

  // The always-uploaded evidence stays after D7: a red gate must keep its rows.
  const twoStrike = ci.indexOf("      - name: Two-strike escalation + trend chain", d7);
  assert.ok(twoStrike > d7,
    "the mac trend chain must stay after D7 so the uninstall rows are chained");
  const d3 = ci.indexOf("      - name: Upload perf metrics (D3)", d7);
  assert.ok(d3 > d7,
    "the always-uploaded perf metrics stay after D7 so a red gate keeps its rows");
});

// --- behavioural regression (Linux/macOS) -----------------------------------
// The checker is a bash script; the container has no `lsof`, so S6.2 reports
// a clean ports row without it, and S6.3's macOS-only userData path does not
// exist here. Windows is skipped: the Windows packaging job runs
// `pnpm --dir application test` and this helper is not part of its gate.
function runChecker(appPath, dataDir) {
  const res = spawnSync("bash", [shPath, "--app", appPath, "--data-dir", dataDir, "--json"], {
    encoding: "utf8",
    timeout: 120_000,
  });
  return { status: res.status, out: `${res.stdout || ""}${res.stderr || ""}` };
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The synthetic leak must be visible to the checker's own `ps axo` sweep
// before the checker starts, or the case races process startup.
async function waitForVisible(pid, dataDir) {
  for (let i = 0; i < 100; i += 1) {
    const line = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    if (line.status === 0 && (line.stdout || "").includes(dataDir)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`the synthetic process ${pid} never showed the data dir in its argv`);
}

test("mac uninstall checker behaviour: a data-dir leak reads hang and prints the pid and its ps row", async (t) => {
  if (process.platform === "win32") {
    t.skip("perf-6-uninstall-residue-mac.sh is a bash script run by the macOS D7 job; this case runs on Linux/macOS");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "sd-mac-residue-"));
  const app = join(root, "ScienceDiscovery.app");
  const dataDir = join(root, "data");
  mkdirSync(app, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // A backend-shaped process that only the DATA-DIR arm can see: the exact
  // shape nightly 48590419368 failed on, where the app arm was empty and the
  // old code printed no pid at all.
  const child = spawn("python3", ["-c", "import time; time.sleep(120)", dataDir], { stdio: "ignore" });
  try {
    await waitForVisible(child.pid, dataDir);
    const { status, out } = runChecker(app, dataDir);

    assert.equal(status, 1, `a data-dir-only leak must fail D7:\n${out}`);
    assert.equal(verdictOf(out, "processes"), "hang", `processes must read hang:\n${out}`);

    // Per-round evidence, all the way to the final round of the bound.
    assert.match(
      out,
      new RegExp(`S6\\.1 round 1/6: still referenced — app-argv \\[\\] data-dir-argv \\[${child.pid}\\]`),
      `round 1 must name the pid it still sees:\n${out}`,
    );
    assert.match(out, /S6\.1 round 6\/6: still referenced/,
      `the verdict must come from the last round of the 6 x 5 s bound:\n${out}`);

    // The arm name and the ps row (pid ppid stat etime command).
    assert.match(out, /RESIDUE data-dir-argv pids: /,
      `the report must name the matching arm:\n${out}`);
    assert.match(
      out,
      new RegExp(`^\\s*${child.pid}\\s+\\d+\\s+\\S+\\s+[\\d:.\\-]+\\s+python3 .*${escapeRe(dataDir)}`, "m"),
      `the hang must print the leaked process's pid/ppid/stat/etime/command row:\n${out}`,
    );
    assert.doesNotMatch(out, /RESIDUE app-argv pids:/,
      `the app arm must be reported only when it matched:\n${out}`);
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("mac uninstall checker behaviour: no matching process reads ok, exits 0 and prints no pid evidence", (t) => {
  if (process.platform === "win32") {
    t.skip("perf-6-uninstall-residue-mac.sh is a bash script run by the macOS D7 job; this case runs on Linux/macOS");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "sd-mac-clean-"));
  const app = join(root, "ScienceDiscovery.app");
  const dataDir = join(root, "data");
  mkdirSync(app, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  try {
    const { status, out } = runChecker(app, dataDir);

    assert.equal(status, 0, `a clean sweep must exit 0:\n${out}`);
    assert.equal(verdictOf(out, "processes"), "ok", `processes must read ok:\n${out}`);
    assert.match(out, /S6\.1 round 1\/6: clean/,
      `the first clean round must end the re-check:\n${out}`);
    assert.doesNotMatch(out, /RESIDUE/, `a clean run must not print a residue report:\n${out}`);
    assert.doesNotMatch(out, /pids:/, `a clean run must not print pid evidence:\n${out}`);
    // Early break, asserted structurally rather than with a stopwatch: a
    // wall-clock bound would flake on the loaded macOS packaging runner that
    // executes this file. A full 6 x 5 s sweep would print round 2; a clean
    // first round must break instead of sleeping through the bound.
    assert.doesNotMatch(out, /S6\.1 round 2\/6/, 'a clean first round must break instead of sleeping through the bound:\n' + out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- [SD-PERF] G8 (mac twin): the embedded Hyperbot runtime shapes -------------
// Behavioural cases for the hyperbot-shape arm. They live in THIS file (not
// the smoke-rounds file) on purpose: `node --test` runs test FILES in
// parallel, and the stub's reference-free match would fire on a stub
// spawned by a sibling file's case — the two files' cases collided exactly
// that way before the move. Within one file the cases run serially, so the
// stub is dead before the clean case above re-runs (and this block sits
// after it, completing before the file exits).

test("mac uninstall checker behaviour: a leaked hyperbot stub reads hang with its pid (the reference-free arm)", async (t) => {
  if (process.platform === "win32") {
    t.skip("perf-6-uninstall-residue-mac.sh is a bash script run by the macOS D7 job; this case runs on Linux/macOS");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "sd-mac-hb-"));
  const app = join(root, "fake.app");
  mkdirSync(app, { recursive: true });
  // the stub: its argv names the repo scripts dir — NO swept path at all,
  // which is exactly why the win twin's (b) exception exists.
  const child = spawn(process.execPath, [join(here, "scripts", "sd-mock-hyperbot.mjs"), "0"], { stdio: "ignore" });
  try {
    await waitForVisible(child.pid, "sd-mock-hyperbot.mjs");
    const { status, out } = runChecker(app, "");

    assert.equal(status, 1, `a leaked stub must fail D7:\n${out}`);
    assert.equal(verdictOf(out, "processes"), "hang", `processes must read hang:\n${out}`);
    // the arm names the pid in every round and in the report
    assert.match(
      out,
      new RegExp(`S6\\.1 round 1/6: still referenced[^\n]*hyperbot-shape \\[${child.pid}\\]`),
      `round 1 must name the stub's pid in the hyperbot-shape arm:\n${out}`,
    );
    assert.match(out, /RESIDUE hyperbot-shape pids:/,
      `the report must name the hyperbot-shape arm:\n${out}`);
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("mac uninstall checker behaviour: an anchored hyperbot runtime shape reads hang (the ref+shape arm)", async (t) => {
  if (process.platform === "win32") {
    t.skip("perf-6-uninstall-residue-mac.sh is a bash script run by the macOS D7 job; this case runs on Linux/macOS");
    return;
  }
  // A process whose argv carries BOTH a swept ref (the .app path) and a
  // hyperbot runtime shape — the anchored arm. Faked with a bash exec -a
  // argv rewrite so no real runtime is needed.
  const root = mkdtempSync(join(tmpdir(), "sd-mac-hb2-"));
  const app = join(root, "fake.app");
  mkdirSync(app, { recursive: true });
  const fakeArgv = `node ${app}/Contents/Resources/backend/hyperbot/bin/node server.js`;
  const child = spawn("bash", ["-c", `exec -a ${JSON.stringify(fakeArgv)} sleep 300`], { stdio: "ignore" });
  try {
    await waitForVisible(child.pid, "hyperbot/bin/node");
    const { status, out } = runChecker(app, "");

    assert.equal(status, 1, `a leaked runtime node must fail D7:\n${out}`);
    assert.equal(verdictOf(out, "processes"), "hang", `processes must read hang:\n${out}`);
    assert.match(
      out,
      new RegExp(`hyperbot-shape \\[${child.pid}\\]`),
      `the hyperbot-shape arm names the runtime node's pid:\n${out}`,
    );
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});
