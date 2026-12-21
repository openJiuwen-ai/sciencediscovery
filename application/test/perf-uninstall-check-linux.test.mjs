// [SD-PERF P-009, linux sync of the Windows rule] — pin the wiring that
// makes the extract tree idle BEFORE it is removed, and the WAIT/STOP/
// CONFIRM shape of the wait itself.
//
// The Windows defect this family pins: the packaged app starts detached
// background workers (micromamba creating the Python environment) that are
// children of neither the app process nor anything the smoke's tree kill
// names. Package #62 failed the Windows D7 residue check on exactly that.
// On Linux the same launcher runs, with a platform twist in how the defect
// shows up: rm unlinks a running executable just fine, so the tree goes
// away either way — but the worker stays alive off the unlinked inode with
// the extract path still in its argv, and the residue sweep correctly
// reports `processes: hang` for a straggler that could have been waited
// out or stopped first.
//
// Why this file pins a FUNCTION and not a CI step (unlike the Windows
// twin's ci.yml pins): Linux has no external uninstaller to gate — the
// "uninstall" IS the `rm(extractDir)` inside
// perf-linux-binary-metrics.mjs, so the wait lives in the same program,
// atomic with the removal. There is no ci.yml change to pin; what CAN be
// pinned statically is that the collector still calls the wait in the
// right order (idle -> rm -> sweep).
//
// Two layers, mirroring the win file:
//   1. static pins over the collector source — these run on every host;
//   2. a behavioural regression that runs only where /proc exists (Linux),
//      spawning a real straggler process whose argv names a temp needle
//      dir and asserting the wait really waits it out / really stops it.
//      It skips on other hosts (and says so in the report); application
//      tests run in the windows-desktop job, and the true Linux
//      behavioural stage is the `binary` job's own
//      "Linux binary metrics collection" step, which executes this code
//      on every run.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  collectLinuxBinaryMetrics,
  waitExtractIdle,
  listResidueProcesses,
} from "../scripts/perf-linux-binary-metrics.mjs";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const srcPath = join(here, "scripts", "perf-linux-binary-metrics.mjs");
const src = readFileSync(srcPath, "utf8");

test("P-009 linux: the collector makes the extract tree idle BEFORE the rm", () => {
  const iIdle = src.indexOf("const idleResidue = await waitIdleFn(extractDir)");
  const iRm = src.indexOf("await rm(extractDir, { recursive: true, force: true })");
  const iSweep = src.indexOf("const procs = listResidueFn(extractDir)");
  assert.ok(iIdle > 0, "the idle wait call must exist");
  assert.ok(iRm > iIdle, "the rm must come after the idle wait: removing the tree first would leave a live worker with a dead path in its argv");
  assert.ok(iSweep > iRm, "the residue sweep stays after the rm, as the referee");
  // The wait's own failure is reported, and the sweep below carries the
  // verdict: no exit on the spot, no swallowing either.
  assert.match(src, /RESIDUE pre-uninstall/,
    "a straggler the wait could not stop must be said out loud");
  // The wait is injectable, so a test can pin the wiring without /proc.
  assert.match(src, /waitIdleFn = waitExtractIdle/,
    "collectLinuxBinaryMetrics must default to the real wait and accept an injection");
});

test("P-009 linux: the wait is WAIT -> STOP -> CONFIRM with a bounded window", () => {
  const iWait = src.indexOf("waiting up to ${waitSeconds}s for them to finish");
  const iWaitLoop = src.indexOf("const waitDeadline = Date.now() + waitSeconds * 1000");
  const iTerm = src.indexOf('killFn(p.pid, "SIGTERM")');
  const iKill = src.indexOf('killFn(p.pid, "SIGKILL")');
  assert.ok(iWait > 0, "the bounded wait window must exist");
  // The polling loop itself: a wait that goes straight to STOP would kill a
  // worker that was about to finish on its own, and on hosts where the
  // behavioural case skips (no /proc) nothing else would catch it.
  assert.ok(iWaitLoop > iWait, "the WAIT polling loop must exist after the initial log");
  assert.match(src, /they finished on their own/,
    "the WAIT loop must have an early exit when the workers finish by themselves");
  assert.ok(src.indexOf("they finished on their own") > iWaitLoop,
    "the early exit must sit inside the WAIT loop, not in the log preamble");
  assert.ok(iTerm > iWaitLoop, "TERM must come after the wait closes: a normal run is not interrupted mid-way");
  assert.ok(iKill > iTerm, "SIGKILL must come after TERM (the confirm re-sweep)");
  // Bounded, not forever: the defaults match the Windows twin's 60s + 30s.
  assert.match(src, /waitSeconds = 60/);
  assert.match(src, /confirmSeconds = 30/);
  // TERM is graceful-first (Linux convention), the tree is about to be
  // removed either way — but only the confirm arm escalates to SIGKILL.
  assert.ok(src.indexOf('"SIGKILL"') > 0 && src.indexOf('"SIGTERM"') < src.indexOf('"SIGKILL"'));
});

test("P-009 linux: the needle never rides argv (F16) — the sweep predicate is contains()", () => {
  // listResidueProcesses reads /proc/<pid>/cmdline and matches on a needle
  // held in a local; the collector passes extractDir, never a CLI arg.
  // The function signature is the contract: one needle, and this process's
  // own pid is skipped.
  assert.match(src, /if \(Number\(ent\) === process\.pid\) continue;/,
    "the sweep must skip its own process");
});

// --- behavioural regression (Linux only, /proc) -----------------------------
// A stand-in worker: a node process whose argv names the watched dir, the
// same shape as micromamba's "package extract ... <dir>". The wait must
// (a) let one that finishes inside the window finish on its own, and
// (b) stop one that outlives the window — and report which is which.
function canRunBehaviour() {
  try {
    return readFileSync("/proc/self/cmdline", "utf8").includes("node");
  } catch {
    return false;
  }
}

test("P-009 linux behaviour: the wait waits out a finishing worker and stops a straggler", async (t) => {
  if (!canRunBehaviour()) {
    t.skip("/proc not usable on this host; the Linux behavioural stage is the binary job's own metrics step");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "sd-idle-linux-"));
  const logs = [];
  const log = (m) => logs.push(m);
  // fast clocks so the test is quick: 3s wait, 4s confirm, 500ms polls
  const opts = { waitSeconds: 3, confirmSeconds: 4, pollMs: 500, log };
  const startWorker = (seconds) =>
    spawn(process.execPath, ["-e", `setTimeout(() => {}, ${seconds * 1000})`, root], {
      stdio: "ignore",
    });
  const alive = () => listResidueProcesses(root).length;
  let child;
  try {
    // case 1: nothing to wait for
    const first = await waitExtractIdle(root, opts);
    assert.equal(first.length, 0);
    assert.match(logs.join("\n"), /no process references/,
      "an empty sweep must say so");

    // case (a): a worker that finishes INSIDE the window is waited out
    logs.length = 0;
    child = startWorker(2);
    assert.ok(alive() >= 1, "the stand-in worker must be visible before the wait");
    const t0 = Date.now();
    const second = await waitExtractIdle(root, opts);
    const elapsed = (Date.now() - t0) / 1000;
    assert.equal(second.length, 0, `a worker finishing on its own must pass:\n${logs.join("\n")}`);
    assert.ok(elapsed < 25, `the wait must return when the worker is gone (took ${elapsed}s)`);
    assert.match(logs.join("\n"), /they finished on their own/,
      "a worker that exits inside the window must be waited out, not killed");
    assert.doesNotMatch(logs.join("\n"), /stopping them/,
      "an early exit must not be reported as a force stop");

    // case (b): a worker that OUTLIVES the window: stopped, none left
    logs.length = 0;
    child = startWorker(300);
    assert.ok(alive() >= 1, "the straggler must be visible before the wait");
    const third = await waitExtractIdle(root, opts);
    assert.equal(third.length, 0, `a straggler that stops must read clean:\n${logs.join("\n")}`);
    assert.match(logs.join("\n"), /still alive after 3s - stopping them/,
      "the straggler must be stopped, not waited on forever");
    assert.equal(alive(), 0, "no process may still reference the extract dir after the wait");
  } finally {
    try { child && child.kill("SIGKILL"); } catch { }
    try { rmSync(root, { recursive: true, force: true }); } catch { }
  }
});

test("P-009 linux behaviour: an unstoppable straggler falls through to the residue verdict", async () => {
  // A killFn that "fails" models a process that would not die: the wait
  // must NOT silently succeed — it returns the stragglers so the residue
  // sweep can carry the hang verdict (never a false green). All-fake, so
  // it runs wherever node runs.
  const fakeSweep = () => [{ pid: 424242, cmdline: "stub --to /gone/extract" }];
  const procs = await waitExtractIdle("/gone/extract", {
    listResidueFn: fakeSweep,
    killFn: () => { throw new Error("EPERM"); },
    waitSeconds: 1,
    confirmSeconds: 1,
    pollMs: 100,
    log: () => { },
  });
  assert.equal(procs.length, 1, "the wait must return the stragglers it could not stop");
  const rmLogs = [];
  await waitExtractIdle("/gone/extract", {
    listResidueFn: fakeSweep,
    killFn: () => { throw new Error("ESRCH"); },
    waitSeconds: 1,
    confirmSeconds: 1,
    pollMs: 100,
    log: (m) => rmLogs.push(m),
  });
  assert.match(rmLogs.join("\n"), /RESIDUE - 1 process\(es\) would not stop/,
    "the wait must name the stragglers it could not stop");
});

// The wiring-level regression: a collector run whose extract leaves a
// straggler behind must STILL judge `processes: hang` — the wait is a
// best-effort clean-up before the rm, and the sweep stays the referee.
// (The reverse direction — a stopped straggler reads `ok` — is covered by
// the wait's own behaviour above plus the wiring pin.) The sweep and the
// wait are both injected, so this needs no /proc.
test("P-009 linux wiring: a straggler the wait cannot stop still reddens the sweep", async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-idle-wiring-"));
  const binary = join(root, "ScienceDiscovery-p009-linux-x86_64");
  writeFileSync(binary, Buffer.alloc(64, 1));
  const jsonDir = join(root, "perf-metrics");
  const straggler = { pid: 424242, cmdline: "stub extract --to a-dir" };
  try {
    const result = await collectLinuxBinaryMetrics({
      binary,
      machine: "linux-x64",
      jsonDir,
      runExtractFn: async (_bin, extractDir) => {
        writeFileSync(join(extractDir, "stub"), "x");
        return { code: 0, output: "" };
      },
      // the wait reports one straggler it could not stop...
      waitIdleFn: async () => [straggler],
      // ...and the sweep sees it too: the referee carries the verdict
      listResidueFn: (needle) => (needle ? [straggler] : []),
    });
    assert.equal(result.uninstallDoc.rows[0].component, "processes");
    assert.equal(result.uninstallDoc.rows[0].verdict, "hang",
      "the residue sweep must stay the referee after the wait");
    assert.equal(result.uninstallDoc.exitCode, 1);
    assert.equal(result.exitCode, 1, "the collector exit code must carry the residue failure");
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { }
  }
});

// And the happy wiring: a wait that stops its straggler (or finds none)
// must not disturb a clean verdict.
test("P-009 linux wiring: a successful wait leaves a clean verdict untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-idle-wiring-ok-"));
  const binary = join(root, "ScienceDiscovery-p009b-linux-x86_64");
  writeFileSync(binary, Buffer.alloc(64, 1));
  const jsonDir = join(root, "perf-metrics");
  let idleCalled = false;
  try {
    const result = await collectLinuxBinaryMetrics({
      binary,
      machine: "linux-x64",
      jsonDir,
      runExtractFn: async (_bin, extractDir) => {
        writeFileSync(join(extractDir, "stub"), "x");
        return { code: 0, output: "" };
      },
      waitIdleFn: async (needle) => {
        idleCalled = true;
        assert.ok(needle.length > 0, "the wait must receive the extract dir");
        return [];
      },
      listResidueFn: () => [],
    });
    assert.ok(idleCalled, "collectLinuxBinaryMetrics must call the wait before the rm");
    assert.equal(result.uninstallDoc.rows[0].verdict, "ok");
    assert.equal(result.exitCode, 0);
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { }
  }
});
