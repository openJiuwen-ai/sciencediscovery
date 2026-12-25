#!/usr/bin/env node
// perf-linux-binary-metrics — Linux single-file binary metrics for the
// status-board six-metric ingest (D3 JSON under SD_PERF_JSON_DIR).
//
// Product reality (main's binary release job):
//   - Linux ships a single executable (ScienceDiscovery-*-linux-{x86_64|aarch64}),
//     NOT an Electron desktop installer. electron-builder.yml only targets
//     win (NSIS) + mac (DMG/zip). There is no AppImage/deb/desktop .app.
//   - Therefore this gate does NOT (and must not) invent Electron sessions
//     (first / warm). Those need a GUI shell + perf-smoke timeline; ⑤ first
//     chat and ⑦ prompt size are measured by perf-smoke-linux.sh's api gate
//     (perf-5-first-chat-linux.json / perf-7-prompt-size-linux.json), not here.
//
// What this DOES measure (honest subset the board can ingest today):
//   ① perf-1-installer-size-linux.json
//        — binary file size as component "installer" (MB)
//   ② perf-2-install-duration-linux.json
//        — wall clock of `ScienceDiscovery extract --to <dir>`
//          (user-facing unpack; analogous to ditto/NSIS install)
//   ⑥ perf-6-uninstall-residue-linux.json
//        — after removing the extract tree: leftover processes whose argv
//          reference that tree, and whether the extract dir still exists
//          (data-footprint). Ports are reported ok on this extract-only path
//          (serve is the package binary smoke gate's job, not this one).
//   ⑥ perf-6-residue-scan-targets-linux.json
//        — what the residue scan actually looked at (the extract dir and the
//          payload cache beside it), so a clean verdict can be read against
//          the scope it covers rather than taken as "nothing anywhere".
//
// File names follow the platform-suffixed convention shared with the desktop
// gates: the metric number comes from the six-metric parent, not from how many
// metrics this platform happens to have. ③④ stay unassigned here because
// Linux ships no Electron desktop package, and renumbering would collide with
// the desktop platforms' files on a shared status board. The architecture is
// carried by `machine` (linux-x64 / linux-arm64) and by the CI artifact name,
// not by the file name.
//
// perf-capability-linux.json is also written so humans can see what is
// intentionally absent (③ first-start / ④ warm-start until a Linux Electron
// desktop target exists; ⑤ and ⑦ come from the api gate instead).
//
// Usage:
//   node application/scripts/perf-linux-binary-metrics.mjs --binary <path> [--json]
//
// Env:
//   SD_PERF_MACHINE      machine tag (default linux-x64 / linux-arm64 from name)
//   SD_PERF_JSON_DIR     write the metric JSON files here
//   SD_INSTALL_BUDGET    override the extract hang line, ms
//   SD_SIZE_HANG_MB      override the binary size hang line, MB
//   SD_SIZE_BASELINE_MB  override the size regression baseline, MB
//
// The three overrides win over the calibrated table below; left unset they fall
// back to the entry for the run's `machine`.
//
// Exit: 0 ok/regression-warn; 1 hang on size or install or residue; 2 usage.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Calibrated against four real daily runs on GitHub-hosted runners
// (48506256024 / 48512410977 / 48515035800 / 48532828012, 2026-12-10), NOT design
// values. Before this the size baseline was 490MB — a guess from when the script
// had never seen a real build — and every real run landed above its regression
// line (round(490 x 1.4) = 686 < the measured ~703), so the two-strike chain saw
// the same overage on consecutive runs and escalated to a hard fail. That is the
// gate working as designed against a number that was simply wrong.
//
// The two metrics are calibrated differently on purpose, because their measured
// noise is not comparable:
//
//   size    x64 703.1..703.2, arm64 673.8..673.9 — 0.015% spread across four
//           runs. The baseline is the measured value itself, so the x1.4 band
//           is real headroom rather than a noise allowance.
//   install x64 22689..41074 — 81% spread on the SAME commit, because unpack is
//           wall clock on a shared runner. The baseline is the measured MAXIMUM,
//           not the median: a median baseline would put the regression line
//           below ordinary runner noise and manufacture strikes out of nothing.
//
// Each entry keeps the invariant the two-strike chain depends on: the hang line
// sits strictly above the regression line, so the warn band is never empty (the
// F7 shape, where hangMB < round(baseline x tolerance) turns every overage into
// an immediate hard fail). Raising the size baseline to the measured value
// moved the x64 regression line to 986, which is why the hang line had to move
// with it — 900 was fine against a 490 baseline and is not fine against 704.
const LINUX_BINARY_BUDGETS = {
  "linux-x64": {
    sizeHangMB: 1100, sizeBaselineMB: 704,
    installHangMs: 180_000, installBaselineMs: 42_000,
  },
  "linux-arm64": {
    sizeHangMB: 1100, sizeBaselineMB: 674,
    installHangMs: 180_000, installBaselineMs: 27_000,
  },
};
// An unrecognised machine tag takes the wider of the two entries: a tag this
// script does not know is not evidence of a regression, and the tighter
// (arm64) lines would red a build whose only sin is an unexpected tag.
const DEFAULT_LINUX_BINARY_BUDGET = LINUX_BINARY_BUDGETS["linux-x64"];
const SIZE_TOLERANCE = 1.4;

/**
 * Resolve the budget lines for one run. The three SD_* env overrides still win,
 * so a one-off experiment does not need a table edit; left unset they fall back
 * to the calibrated entry for this machine.
 */
export function budgetsForMachine(machine) {
  const entry = LINUX_BINARY_BUDGETS[machine] ?? DEFAULT_LINUX_BINARY_BUDGET;
  return {
    sizeHangMB: Number(process.env.SD_SIZE_HANG_MB || entry.sizeHangMB),
    sizeBaselineMB: Number(process.env.SD_SIZE_BASELINE_MB || entry.sizeBaselineMB),
    installHangMs: Number(process.env.SD_INSTALL_BUDGET || entry.installHangMs),
    installBaselineMs: entry.installBaselineMs,
    tolerance: SIZE_TOLERANCE,
  };
}

const SIZE_HANG_MB = Number(process.env.SD_SIZE_HANG_MB || DEFAULT_LINUX_BINARY_BUDGET.sizeHangMB);
const SIZE_BASELINE_MB = Number(process.env.SD_SIZE_BASELINE_MB || DEFAULT_LINUX_BINARY_BUDGET.sizeBaselineMB);
const INSTALL_HANG_MS = Number(process.env.SD_INSTALL_BUDGET || DEFAULT_LINUX_BINARY_BUDGET.installHangMs);
const INSTALL_BASELINE_MS = DEFAULT_LINUX_BINARY_BUDGET.installBaselineMs;

export function inferMachine(binaryPath, envMachine) {
  if (envMachine && String(envMachine).trim()) return String(envMachine).trim();
  const name = basename(binaryPath);
  if (/aarch64|arm64/i.test(name)) return "linux-arm64";
  return "linux-x64";
}

export function judgeSizeMB(
  measuredMB,
  { hangMB = SIZE_HANG_MB, baselineMB = SIZE_BASELINE_MB, tolerance = SIZE_TOLERANCE } = {},
) {
  const regressionLine = Math.round(baselineMB * tolerance);
  if (measuredMB > hangMB) {
    return { component: "installer", durationMs: measuredMB, verdict: "hang", budget: hangMB, sessionKind: "size" };
  }
  if (measuredMB > regressionLine) {
    return { component: "installer", durationMs: measuredMB, verdict: "regression", budget: hangMB, sessionKind: "size" };
  }
  return { component: "installer", durationMs: measuredMB, verdict: "ok", budget: hangMB, sessionKind: "size" };
}

export function judgeInstallMs(
  elapsedMs,
  { hangMs = INSTALL_HANG_MS, baselineMs = INSTALL_BASELINE_MS, tolerance = SIZE_TOLERANCE } = {},
) {
  const regressionLine = Math.round(baselineMs * tolerance);
  if (elapsedMs > hangMs) {
    return { component: "install-extract", durationMs: elapsedMs, verdict: "hang", budget: hangMs, sessionKind: "install" };
  }
  if (elapsedMs > regressionLine) {
    return { component: "install-extract", durationMs: elapsedMs, verdict: "regression", budget: hangMs, sessionKind: "install" };
  }
  return { component: "install-extract", durationMs: elapsedMs, verdict: "ok", budget: hangMs, sessionKind: "install" };
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function parseArgs(argv) {
  const options = { json: false, binary: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") {
      options.json = true;
      continue;
    }
    if (a === "--binary") {
      const v = argv[i + 1];
      if (!v) throw new Error("--binary requires a path");
      options.binary = resolve(v);
      i += 1;
      continue;
    }
    if (a === "-h" || a === "--help") {
      process.stdout.write("usage: perf-linux-binary-metrics.mjs --binary <path> [--json]\n");
      process.exit(0);
    }
    throw new Error(`unknown argument: ${a}`);
  }
  if (!options.binary) throw new Error("missing --binary <path>");
  return options;
}

function runExtract(binary, extractDir, env) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(binary, ["extract", "--to", extractDir], {
      env: {
        ...env,
        SCIENCE_DISCOVERY_PAYLOAD_CACHE_DIR: join(dirname(extractDir), "payload-cache"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => {
      out += c.toString();
    });
    child.stderr.on("data", (c) => {
      out += c.toString();
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) resolveRun({ code, output: out });
      else reject(new Error(`extract exited ${code ?? signal}\n${out}`));
    });
  });
}

export function listResidueProcesses(needle) {
  const hits = [];
  let entries = [];
  try {
    entries = readdirSync("/proc");
  } catch {
    return hits;
  }
  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    if (Number(ent) === process.pid) continue;
    let cmdline = "";
    try {
      cmdline = readFileSync(`/proc/${ent}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      continue;
    }
    if (cmdline.includes(needle)) {
      hits.push({ pid: Number(ent), cmdline: cmdline.slice(0, 200) });
    }
  }
  return hits;
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

// [SD-PERF P-009, linux sync of the Windows rule]: wait until no process
// still runs out of the extract tree, stopping the stragglers, BEFORE the
// tree is removed. The Windows twin is perf-wait-install-idle-win.ps1; the
// rule is the same (WAIT -> STOP -> CONFIRM) but the defect shape differs
// by platform:
//
//   Windows: an uninstaller cannot delete the executable a live process is
//   running (the file is held open), so the tree is left behind for good.
//   That is why the wait must run before the uninstaller there.
//
//   Linux: rm unlinks files a live process is running just fine, so the
//   directory goes away either way - but the worker keeps running off the
//   unlinked inode with the extract path still in its argv, and the residue
//   sweep below then correctly reports `processes: hang` for a straggler
//   that could have been waited out or stopped. Package #62's Windows run
//   showed the app starts detached environment workers (micromamba) that
//   survive the parent; the same launcher code runs here.
//
// Why this is a function in THIS file rather than a sibling .sh the CI
// calls separately (the Windows shape): Linux has no external uninstaller
// to gate - the "uninstall" IS the `rm(extractDir)` two lines below, inside
// this same program. Waiting in here is atomic with the removal, needs no
// env-var hand-off, and no ci.yml change. The residue sweep stays the
// referee: whatever this function cannot stop simply falls through to the
// hang verdict below - a bug in the wait can never read as a false green.
//
// The needle never rides argv (F16): it is the mkdtemp'd extractDir held in
// a local, and listResidueProcesses already skips this process's own pid.
// The caller chain (CI bash -> node) carries no extract path either, so
// there is nothing to exclude beyond that.
export async function waitExtractIdle(
  needle,
  {
    listResidueFn = listResidueProcesses,
    killFn = (pid, signal) => process.kill(pid, signal),
    waitSeconds = 60,
    confirmSeconds = 30,
    pollMs = 2000,
    log = (message) => console.log(message),
  } = {},
) {
  const sweep = () => listResidueFn(needle);
  let procs = sweep();
  if (procs.length === 0) {
    log(`perf-wait-extract-idle-linux: no process references ${needle}`);
    return procs;
  }
  log(
    `perf-wait-extract-idle-linux: ${procs.length} process(es) still reference ${needle} - waiting up to ${waitSeconds}s for them to finish`,
  );
  for (const p of procs) {
    log(`perf-wait-extract-idle-linux:   pid=${p.pid} ${p.cmdline}`);
  }

  // 1. WAIT: a bounded window so a normal run is not interrupted mid-way.
  const waitDeadline = Date.now() + waitSeconds * 1000;
  while (Date.now() < waitDeadline) {
    await sleep(pollMs);
    procs = sweep();
    if (procs.length === 0) {
      log("perf-wait-extract-idle-linux: they finished on their own");
      return procs;
    }
  }

  // 2. STOP: TERM first (Linux convention - the worker may clean up), then
  // whatever is still alive gets SIGKILLed during CONFIRM. The caller is
  // about to remove the whole tree, so a half-created environment under it
  // does not matter.
  log(
    `perf-wait-extract-idle-linux: ${procs.length} still alive after ${waitSeconds}s - stopping them (the extract tree is about to be removed)`,
  );
  for (const p of procs) {
    try {
      killFn(p.pid, "SIGTERM");
      log(`perf-wait-extract-idle-linux:   sent SIGTERM pid=${p.pid}`);
    } catch (error) {
      log(`perf-wait-extract-idle-linux:   could not signal pid=${p.pid}: ${error.message}`);
    }
  }

  // 3. CONFIRM: a kill that returned is not proof the process is gone, and a
  // detached worker can be re-spawned - re-sweep until none is left.
  const confirmDeadline = Date.now() + confirmSeconds * 1000;
  while (Date.now() < confirmDeadline) {
    procs = sweep();
    if (procs.length === 0) {
      log(`perf-wait-extract-idle-linux: no process references ${needle} any more`);
      return procs;
    }
    for (const p of procs) {
      try {
        killFn(p.pid, "SIGKILL");
      } catch {
        // already gone between sweep and signal
      }
    }
    await sleep(pollMs);
  }

  procs = sweep();
  if (procs.length === 0) {
    log(`perf-wait-extract-idle-linux: no process references ${needle} any more`);
    return procs;
  }
  log(`perf-wait-extract-idle-linux: RESIDUE - ${procs.length} process(es) would not stop:`);
  for (const p of procs) {
    log(`perf-wait-extract-idle-linux:   pid=${p.pid} cmd=${p.cmdline}`);
  }
  return procs;
}

function writeDocs(dir, docs) {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const [name, doc] of Object.entries(docs)) {
    writeFileSync(join(dir, name), `${JSON.stringify(doc, null, 2)}\n`);
  }
}

export async function collectLinuxBinaryMetrics({
  binary,
  machine,
  jsonDir,
  runExtractFn = runExtract,
  listResidueFn = listResidueProcesses,
  waitIdleFn = waitExtractIdle,
  now = () => new Date(),
}) {
  const st = statSync(binary);
  const measuredMB = round1(st.size / (1024 * 1024));
  // Resolved per run, so the two architectures are judged against their own
  // measured lines rather than one shared guess.
  const budgets = budgetsForMachine(machine);
  const sizeRow = judgeSizeMB(measuredMB, {
    hangMB: budgets.sizeHangMB,
    baselineMB: budgets.sizeBaselineMB,
    tolerance: budgets.tolerance,
  });
  const sizeDoc = {
    machine,
    generatedAt: now().toISOString(),
    kind: "size",
    installer: { path: binary, mb: measuredMB },
    platform: "linux",
    product: "single-file-binary",
    rows: [sizeRow],
    summary: {
      hang: sizeRow.verdict === "hang" ? 1 : 0,
      regression: sizeRow.verdict === "regression" ? 1 : 0,
      ok: sizeRow.verdict === "ok" ? 1 : 0,
      "not-judged": 0,
    },
    exitCode: sizeRow.verdict === "hang" ? 1 : 0,
  };

  const workParent = await mkdtemp(join(tmpdir(), "sd-linux-perf-"));
  const extractDir = join(workParent, "extract");
  const payloadCacheDir = join(workParent, "payload-cache");
  mkdirSync(extractDir, { recursive: true });
  mkdirSync(payloadCacheDir, { recursive: true });

  let installRow;
  let installExit = 0;
  // [SD-PERF] G9: the payload manifest (manifest.json at the extract root,
  // written by scripts/binary-release/build-payload.sh with the same
  // `agentBackend` field version.json carries on desktop) is read HERE, right
  // after the extract and BEFORE the extract dir is removed. The size doc and
  // the scan-targets hand-off then name the backend this binary was built
  // with, aligned with the win/mac hand-off keys the report already reads.
  let payloadManifest = null;
  const t0 = Date.now();
  try {
    await runExtractFn(binary, extractDir, process.env);
    const elapsed = Date.now() - t0;
    installRow = judgeInstallMs(elapsed, {
      hangMs: budgets.installHangMs,
      baselineMs: budgets.installBaselineMs,
      tolerance: budgets.tolerance,
    });
    if (installRow.verdict === "hang") installExit = 1;
    try {
      payloadManifest = JSON.parse(readFileSync(join(extractDir, "manifest.json"), "utf8"));
    } catch {
      payloadManifest = null;
    }
  } catch (error) {
    const elapsed = Date.now() - t0;
    installRow = {
      component: "install-extract",
      durationMs: elapsed,
      verdict: "hang",
      budget: budgets.installHangMs,
      sessionKind: "install",
      note: `extract failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`.slice(0, 240),
    };
    installExit = 1;
  }
  const rawBackend = payloadManifest?.agentBackend;
  const agentBackend = typeof rawBackend === "string" && rawBackend.trim()
    ? rawBackend.trim().toLowerCase()
    : null;
  // What answered Hyperbot in this artifact: the binary embeds its runtime
  // when the manifest carries the `hyperbot` section (build-payload.sh writes
  // it for --backend hyperbot). This extract-only gate starts no chat, so the
  // fixture records what the PACKAGE ships, not a stub/external process it
  // never launched.
  const fixture = agentBackend === "hyperbot" && payloadManifest?.hyperbot
    ? "bundled-runtime"
    : "none";
  // sizeDoc was built before the extract; attach the backend it was built with.
  sizeDoc.agentBackend = agentBackend;

  const installDoc = {
    machine,
    generatedAt: now().toISOString(),
    kind: "install",
    installer: binary,
    rows: [installRow],
    exitCode: installExit,
  };

  // [SD-PERF P-009, linux sync]: make the extract tree idle BEFORE removing
  // it. The residue sweep after the rm stays the referee - a straggler this
  // wait could not stop falls through to `processes: hang` below, never a
  // false green. In the Windows twin the uninstaller needs an empty tree to
  // delete into; here the rm unlinks regardless, but an alive worker keeps
  // the deleted path in its argv and reddens the sweep, so the wait buys
  // the same guarantee one step earlier.
  const idleResidue = await waitIdleFn(extractDir);
  if (idleResidue.length > 0) {
    console.error(
      `perf-linux-binary-metrics: RESIDUE pre-uninstall - ${idleResidue.length} process(es) would not stop; the residue verdict below will carry the failure`,
    );
  }

  await rm(extractDir, { recursive: true, force: true });
  const procs = listResidueFn(extractDir);
  const footprintExists = existsSync(extractDir);
  const uninstallRows = [
    {
      component: "processes",
      durationMs: null,
      verdict: procs.length ? "hang" : "ok",
      sessionKind: "uninstall",
      note: procs.length ? `leftover=${procs.length}` : "",
    },
    {
      component: "ports",
      durationMs: null,
      verdict: "ok",
      sessionKind: "uninstall",
      note: "extract-only path; serve not started by this gate",
    },
    {
      component: "data-footprint",
      durationMs: null,
      verdict: footprintExists ? "hang" : "ok",
      sessionKind: "uninstall",
      note: footprintExists ? "extract dir still present" : "",
    },
  ];
  const uninstallExit = uninstallRows.some((r) => r.verdict === "hang") ? 1 : 0;
  const uninstallDoc = {
    machine,
    generatedAt: now().toISOString(),
    kind: "uninstall",
    app: extractDir,
    rows: uninstallRows,
    exitCode: uninstallExit,
  };

  // The residue scan targets, written as their own file for the same reason
  // the desktop gates hand off smoke-paths.json: the verdict above is read BY
  // REFERENCE, so "clean" only means anything next to the scope it covered.
  // Without this, a reader cannot tell a clean sweep from a sweep that never
  // looked at the path it claims to have checked.
  //
  // appCopy/dataDir are the desktop hand-off's field names, kept so the report
  // renderer's existing "smoke 交接" line reads this file without a special
  // case; `app` is the string the process sweep actually matched on.
  //
  // `dataDir` is the payload cache this gate HANDS to the product via
  // SCIENCE_DISCOVERY_PAYLOAD_CACHE_DIR, and it is NOT part of the residue
  // verdict: the process sweep matches extractDir only and the footprint row
  // is existsSync(extractDir). Listing it here without saying so would make
  // a clean verdict read against a scope wider than the one examined. It is
  // not swept for a reason — this gate creates the directory, so an existence
  // check on it would be true by construction and judge nothing. `scanned`
  // names what the verdict actually covers.
  const scanTargetsDoc = {
    machine,
    generatedAt: now().toISOString(),
    kind: "residue-scan-targets",
    product: "single-file-binary",
    // [SD-PERF] G9: same backend/fixture keys as the win/mac hand-off —
    // payloadManifest.agentBackend (read before the extract dir was removed)
    // and whether the binary embeds its Hyperbot runtime.
    agentBackend,
    fixture,
    app: extractDir,
    appCopy: extractDir,
    dataDir: payloadCacheDir,
    // What the residue rows above were judged against. Anything not listed
    // here was provided to the product but never examined.
    scanned: { processes: extractDir, dataFootprint: extractDir },
    notScanned: { dataDir: payloadCacheDir },
    workParent,
    binary,
    rows: [],
    exitCode: 0,
  };

  const capabilityDoc = {
    machine,
    generatedAt: now().toISOString(),
    product: "linux-single-file-binary",
    // [SD-PERF] G9: the backend the package was built with + the fixture the
    // measurement is based on (the embedded runtime, never a mock stub on this
    // extract-only path). `coverage` spells out the Linux boundary next to the
    // measurement: ③④ are desktop-shell only (not measured here), ⑤ and ⑦ come
    // from perf-smoke-linux.sh's api gate, and ① / ② / ⑥ are the rows above.
    agentBackend,
    fixture,
    coverage: {
      measuredHere: ["1-installer-size", "2-install-duration", "6-uninstall-residue"],
      apiGate: ["5-first-chat", "7-prompt-size"],
      notMeasured: ["3-cold-start", "4-warm-start"],
      note: "Linux ships a single-file binary with no Electron desktop shell; ③④ stay unmeasured until a Linux desktop package exists. ⑤ first chat and ⑦ prompt size are measured by perf-smoke-linux.sh's api gate (perf-5-first-chat-linux.json / perf-7-prompt-size-linux.json).",
    },
    measured: [
      "size.installer",
      "install.install-extract",
      "uninstall.processes",
      "uninstall.ports",
      "uninstall.data-footprint",
    ],
    notMeasured: [
      "sessions.first (no Electron Linux desktop package)",
      "sessions.warm (no Electron Linux desktop package)",
    ],
    followUp:
      "Only ③ first-start and ④ warm-start stay unmeasured on Linux: they need an Electron Linux desktop target in application/electron-builder.yml. ⑤ first chat and ⑦ prompt size already come from perf-smoke-linux.sh's api gate (daily/package/release).",
  };

  writeDocs(jsonDir, {
    "perf-1-installer-size-linux.json": sizeDoc,
    "perf-2-install-duration-linux.json": installDoc,
    "perf-6-uninstall-residue-linux.json": uninstallDoc,
    "perf-6-residue-scan-targets-linux.json": scanTargetsDoc,
    "perf-capability-linux.json": capabilityDoc,
  });

  await rm(workParent, { recursive: true, force: true }).catch(() => {});

  const exitCode = Math.max(sizeDoc.exitCode, installDoc.exitCode, uninstallDoc.exitCode);
  return { sizeDoc, installDoc, uninstallDoc, scanTargetsDoc, capabilityDoc, exitCode };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`perf-linux-binary-metrics: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  if (!existsSync(options.binary)) {
    console.error(`perf-linux-binary-metrics: binary not found: ${options.binary}`);
    process.exit(2);
  }
  const machine = inferMachine(options.binary, process.env.SD_PERF_MACHINE);
  const jsonDir = process.env.SD_PERF_JSON_DIR || null;
  const result = await collectLinuxBinaryMetrics({
    binary: options.binary,
    machine,
    jsonDir,
  });
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          machine,
          size: result.sizeDoc,
          install: result.installDoc,
          uninstall: result.uninstallDoc,
          scanTargets: result.scanTargetsDoc,
          capability: result.capabilityDoc,
          exitCode: result.exitCode,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const s = result.sizeDoc.rows[0];
    const i = result.installDoc.rows[0];
    console.log(`perf-linux-binary-metrics: ${options.binary} (${machine})`);
    console.log(`  size installer: ${s.durationMs} MB [${s.verdict}] (hang ${s.budget}MB)`);
    console.log(
      `  install-extract: ${i.durationMs} ms [${i.verdict}] (hang ${i.budget}ms)${i.note ? ` — ${i.note}` : ""}`,
    );
    for (const r of result.uninstallDoc.rows) {
      console.log(`  uninstall ${r.component}: ${r.verdict}${r.note ? ` — ${r.note}` : ""}`);
    }
    if (jsonDir) console.log(`  wrote D3 JSON under ${jsonDir}`);
  }
  process.exitCode = result.exitCode;
}

const isDirect = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
