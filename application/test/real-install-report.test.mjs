// Pins the real-install-report CLI contract.
//
// This script reads logs a human's own installation wrote — not a throwaway
// world a harness built — and judges them against the real-scenario budget.
// The tests below pin the things that are easy to get subtly wrong and that a
// green run would hide:
//
//   1. discovery   — both userData names are probed, and the live (bigger)
//                    tree wins over a stale one; a missing log is exit 2
//                    with a message that asks the right question
//   2. launch kind — sessions split at module-load are labelled from evidence
//                    (unpacked => first, short-circuited => warm), never
//                    from an assumed order
//   3. chat ledger — the window balances against its parts, and the parts
//                    sum to the window with residual 0
//   4. incomplete  — a ledger missing its terminal pair reports the missing
//                    EVENT and exits non-zero instead of printing a partial
//                    sum that looks like a measurement
//   5. judgement   — a duration over the real line is `regression`; the same
//                    duration under the mock line is not, which is the whole
//                    reason a separate real table exists
//   6. json        — --json emits machine-readable data and writes no file
//   7. launches    — a launch is judged against ITS OWN kind's table, so a
//                    boot regression is reported instead of being dropped on
//                    the floor while the report only talks about chats
//   8. reload      — a second window load inside one module-load session is
//                    cut off and named, never averaged in as a 20-minute
//                    startup
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

// ①'s judgement, imported rather than re-implemented: the card and the exit code
// run this same function, and a copy here could agree with itself while the
// script it is supposed to pin drifted away.
// pathToFileURL for the same reason as in the perf-gate test: import() takes a
// URL, and a bare `D:\...` path is not one on Windows.
const { sizeVerdict, sizeRows, sizeFailureCount, worstOf, windowsInstallDuration, installRows, renderHtml, realMetrics } = await import(pathToFileURL(join(here, "scripts", "real-install-report.mjs")).href);
const SCRIPT = join(here, "scripts", "real-install-report.mjs");

/**
 * process.env for a child that must see `home` as its home directory.
 *
 * The script finds logs and the downloaded DMG through os.homedir(), and
 * which variable that reads depends on the platform: HOME on macOS and Linux,
 * USERPROFILE on Windows. Setting the wrong one leaves the child looking in
 * the real home directory — the fixture is never found, and the assertions
 * fail on the real machine's contents instead of on the script.
 */
function envWithHome(home) {
  return { ...process.env, [process.platform === "win32" ? "USERPROFILE" : "HOME"]: home };
}

/**
 * Run the script with an ISOLATED history tree.
 *
 * The report reads its automation reference line from <history-root>/
 * perf-local/ and writes its own snapshot to <history-root>/real-install/.
 * Without a redirect every test run would write a real snapshot into the
 * repository's release dir — polluting the chain that the next real report
 * reads, so a green suite would silently move the numbers in the next report.
 * `historyRoot` defaults to a throwaway temp dir: no chain means every test
 * asserts the CURRENT run's behaviour and nothing else.
 */
function run(args, historyRoot) {
  const root = historyRoot ?? mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  return spawnSync(process.execPath, [SCRIPT, "--history-root", root, ...args], { encoding: "utf8" });
}

/** A temp dir holding <root>/app/logs/api.log and <root>/logs/shell.log. */
function fixture({ api = "", shell = "", appName = "ScienceDiscovery", logsName = "sd-shell" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sd-real-report-"));
  const dataDir = join(root, "app");
  const logsDir = join(root, "logs");
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  if (api) writeFileSync(join(dataDir, "logs", "api.log"), api);
  if (shell) writeFileSync(join(logsDir, "shell.log"), shell);
  return { root, dataDir, logsDir, appName, logsName };
}

// Takes the FIXTURE, not the `node:test` TestContext. `t.after(() => cleanup(t))`
// reads as "clean up after this test" and silently does not: the context has no
// `root`, so the hook threw ERR_INVALID_ARG_TYPE and failed the test even when
// its body passed. The assert makes that mistake loud instead of green-then-red.
const cleanup = (f) => {
  assert.equal(typeof f?.root, "string", "cleanup takes the fixture object, not the TestContext");
  rmSync(f.root, { recursive: true, force: true });
};

// --- log builders ----------------------------------------------------------

const ts = (sec, ms = 0) => {
  const s = String(sec).padStart(2, "0");
  const m = String(ms).padStart(3, "0");
  return `2026-12-07T12:00:${s}.${m}Z`;
};

/** A chat ledger whose window balances. Overrides let a test bend one row. */
function chatLog({ firstByteMs = 3000, skillsImportMs = 1400, tailMs = 2000, includeEnd = true } = {}) {
  const lines = [];
  let t = 0;
  const at = () => {
    const base = Date.parse("2026-12-07T12:00:00Z");
    const d = new Date(base + t);
    return d.toISOString().replace("T", "T").replace(/\.(\d{3})Z$/, ".$1Z");
  };
  const mark = (component, phase, elapsed) => {
    lines.push(`${at()} INFO [api] event=sd-perf component=${component} phase=${phase} elapsed=${Math.round(elapsed)}ms`);
  };

  mark("run-enqueue", "enter", 0); t += 10;
  mark("run-enqueue", "done", 10);
  mark("run-schedule", "enter", 0); t += 10;
  mark("run-schedule", "done", 10);
  mark("agent-build", "enter", 0);
  mark("skills-import", "enter", 0); t += skillsImportMs;
  mark("skills-import", "done", skillsImportMs);
  mark("agent-build", "done", skillsImportMs + 10);
  t += 10;
  mark("first-byte", "enter", 0); t += firstByteMs;
  mark("model-dispatch", "enter", 0);
  mark("model-dispatch", "done", 60);
  mark("first-byte", "done", firstByteMs);
  t += tailMs;
  if (includeEnd) {
    mark("first-chat-run-end", "mark", 10 + 10 + skillsImportMs + 10 + firstByteMs + tailMs);
  }
  return lines.join("\n") + "\n";
}

/**
 * A launch session as the product writes it.
 *
 * sessionKind() reads `bootstrapPackaged-enter ... provisioning=<bool>`, so the
 * fixture MUST carry that line for a kind to exist at all — the log shape is
 * the contract, not an incidental detail.
 *
 * It must also carry the WHOLE chain, not just the four lines a glance
 * suggests: a launch is judged on ten components, and a component whose pair
 * is missing reads as `hang` (that is the point — a ready event that never
 * arrives IS the hang signal). A fixture with only unpack + AGENT-READY would
 * therefore report eight hangs on a perfectly healthy launch, and the test
 * would be asserting the fixture's gaps rather than the code.
 *
 * Offsets are the elapsed values the shell writes (all measured from module
 * load), so component durations are differences of those offsets. The two
 * cross-domain pairs (api-ready, warmup-done) are wall-clock differences, so
 * their ISO timestamps are what encode the intended duration.
 */
function launchLog({
  unpackMs = null,
  agentReadyMs = 8000,
  provisioning = unpackMs !== null,
  shellBootMs = null,
  runnerReadyMs = 210,
  memoryGraphMs = 420,
  evolveMs = 613,
  apiReadyMs = 900,
  jwReadyMs = 2500,
  shellUiMs = 40,
  warmupMs = 280,
  startAt = "2026-12-07T11:59:00.000Z",
} = {}) {
  const base = Date.parse(startAt);
  const at = (ms) => new Date(base + ms).toISOString();
  // stack-spawned closes shell-boot (module-load -> stack-spawned), so it has
  // to land after the bootstrap block. 500ms of slack is enough for any
  // unpackMs a test passes and keeps the value out of the other pairs' way.
  const spawnAt = shellBootMs ?? 400 + (unpackMs ?? 5) + 500;
  const unpackDone = unpackMs === null ? null : 4 + unpackMs;
  const lines = [
    `${at(0)} [perf] module-load elapsed=0ms`,
    `${at(400)} [perf] bootstrapPackaged-enter elapsed=400ms provisioning=${provisioning}`,
  ];
  if (unpackMs !== null) {
    lines.push(`${at(404)} [perf] bootstrap unpack-enter +4ms`);
    // unpack is the PAIR (enter +4ms -> done +unpackMs), so the measured value
    // is unpackMs - 4. Callers pass the done line's offset, matching how the
    // real log reads.
    lines.push(`${at(404 + unpackMs)} [perf] bootstrap unpack-done +${unpackMs}ms self=${unpackMs}ms`);
  } else {
    lines.push(`${at(404)} [perf] bootstrap short-circuit +5ms unpackNeeded=false`);
  }
  lines.push(`${at(spawnAt)} [perf] bootstrapPackaged-done elapsed=${spawnAt}ms`);
  lines.push(`${at(spawnAt)} [perf] stack-spawned elapsed=${spawnAt}ms pid=46233`);

  // stack-domain pairs: same process, so the +Nms offsets are the operands.
  lines.push(`${at(spawnAt + 20)} [SD-PERF] stack runner-spawn +20ms`);
  lines.push(`${at(spawnAt + 20 + runnerReadyMs)} [SD-PERF] stack runner-healthy +${20 + runnerReadyMs}ms`);
  lines.push(`${at(spawnAt + 30)} [SD-PERF] stack memory-graph-spawn +30ms`);
  lines.push(`${at(spawnAt + 30 + memoryGraphMs)} [SD-PERF] stack memory-graph-healthy +${30 + memoryGraphMs}ms`);
  lines.push(`${at(spawnAt + 40)} [SD-PERF] stack evolve-spawn +40ms`);
  lines.push(`${at(spawnAt + 40 + evolveMs)} [SD-PERF] stack evolve-healthy +${40 + evolveMs}ms`);

  // jw-domain pair (its own process, own clock).
  lines.push(`${at(spawnAt + 50)} [SD-PERF] jw spawn-jw-app +5ms`);
  lines.push(`${at(spawnAt + 50 + jwReadyMs)} [SD-PERF] jw IS-UP +${5 + jwReadyMs}ms`);

  // api-ready is cross-domain (stack api-spawn -> shell HEALTH-200): the wall
  // clock is the only legal arithmetic, so the two ISO stamps carry it.
  const apiSpawnAt = spawnAt + 60;
  lines.push(`${at(apiSpawnAt)} [SD-PERF] stack api-spawn +60ms`);
  lines.push(`${at(apiSpawnAt + apiReadyMs)} [perf] HEALTH-200 elapsed=${apiSpawnAt + apiReadyMs}ms url=http://127.0.0.1:4410/api/health`);

  // shell-ui pairs AGENT-READY -> loadUi-loadURL. The real log emits
  // loadUi-loadURL ~2ms BEFORE AGENT-READY (concurrent emitters, F13); the
  // fixture puts it after so the value is positive and the test reads as the
  // duration it means.
  lines.push(`${at(agentReadyMs)} [perf] loadUi elapsed=${agentReadyMs}ms`);
  lines.push(`${at(agentReadyMs + 2)} [perf] loadUi-loadURL elapsed=${agentReadyMs + shellUiMs}ms ui=http://127.0.0.1:4310`);
  lines.push(`${at(agentReadyMs + 3)} [perf] AGENT-READY elapsed=${agentReadyMs}ms watchAttempts=10`);
  // warmup-done is cross-domain (shell AGENT-READY -> the renderer's warmup).
  lines.push(`${at(agentReadyMs + warmupMs)} [warmup] first-chat /api/mcp/sources/reload -> 200 elapsed=${warmupMs}ms`);
  return lines.join("\n") + "\n";
}

// --- 1. discovery ---------------------------------------------------------

// The default (auto-probe) discovery is platform-specific: macOS probes
// ~/Library/Application Support/<name>/logs/api.log and ~/Library/Logs/<name>/
// shell.log, Windows reads the install dir from the uninstall registry and the
// dataDir from the wizard's persisted choice. Neither layout exists on the
// other platform, so a test that builds one and expects to be found only holds
// where that layout is real. Each branch below is skipped elsewhere rather
// than weakened to a path that would pass on the wrong platform for the wrong
// reason.
const IS_WIN = process.platform === "win32";

test("finds the logs under both userData names, biggest tree wins", { skip: IS_WIN ? "macOS/Linux layout; Windows reads the registry + wizard state (see the Windows discovery tests)" : false }, (t) => {
  // A stale sd-shell tree next to the live ScienceDiscovery one: the app writes
  // its package name, which can be either, and picking the stale one silently
  // reads a run that is not happening. Passing the two dirs explicitly keeps
  // the test on the discovery logic rather than on $HOME layout.
  const root = mkdtempSync(join(tmpdir(), "sd-real-disc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const staleData = join(root, "stale", "logs");
  const liveData = join(root, "live", "logs");
  mkdirSync(staleData, { recursive: true });
  mkdirSync(liveData, { recursive: true });
  writeFileSync(join(staleData, "api.log"), chatLog({ includeEnd: false }));
  writeFileSync(join(liveData, "api.log"), chatLog() + "\n" + "x".repeat(500));

  const shellDir = join(root, "Logs");
  mkdirSync(shellDir, { recursive: true });
  writeFileSync(join(shellDir, "shell.log"), launchLog());

  // --data-dir/--logs-dir are the "explicit" path; to exercise the default
  // probe, run with HOME pointing at a tree laid out like macOS's.
  const home = join(root, "home");
  const appSupport = join(home, "Library", "Application Support");
  mkdirSync(join(appSupport, "sd-shell", "logs"), { recursive: true });
  mkdirSync(join(appSupport, "ScienceDiscovery", "logs"), { recursive: true });
  writeFileSync(join(appSupport, "sd-shell", "logs", "api.log"), chatLog({ includeEnd: false }));
  writeFileSync(join(appSupport, "ScienceDiscovery", "logs", "api.log"), chatLog() + "\n" + "x".repeat(500));
  const homeLogs = join(home, "Library", "Logs", "sd-shell");
  mkdirSync(homeLogs, { recursive: true });
  writeFileSync(join(homeLogs, "shell.log"), launchLog());

  const r = spawnSync(process.execPath, [SCRIPT, "--json"], {
    encoding: "utf8",
    env: envWithHome(home),
  });
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.match(data.sources.api.file, /ScienceDiscovery/, "the live tree must win over the stale one");
});

test("no api.log at all is exit 2 with a question, not a stack trace", (t) => {
  const f = fixture({ shell: launchLog() });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--no-html"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no api\.log found/);
  assert.match(r.stderr, /installed and has it run at least once/, "must ask the right question");
});

// --- 1b. Windows discovery ------------------------------------------------
//
// On Windows the two ledgers hang off directories the USER chose, so the
// default probe cannot look in a fixed root: the shell log lives under the
// install dir NSIS recorded, and the api log under the dataDir the wizard
// persisted. These tests build that shape and assert the probe finds it.
//
// The registry is NOT faked: reg.exe reads the real machine's keys, and a test
// that wrote HKCU would be editing the developer's own uninstall entry. What
// is pinned here is the dataDir half (APPDATA is redirectable through the
// child env) plus the "a recorded path that does not exist is not a
// candidate" rule, which is the part that can silently read a dead tree.

test("Windows: the same dataDir recorded twice is probed once", { skip: IS_WIN ? false : "Windows-only discovery (registry + %APPDATA% wizard state)" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "sd-real-win-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appData = join(root, "AppData", "Roaming");
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  writeFileSync(join(dataDir, "logs", "api.log"), chatLog());

  // wizard-state.ts writes data-dir.txt AS A MIRROR of wizard-state.json's
  // dataDir, so one machine legitimately records the same path twice — and
  // both userData names can exist at once. Each recording is a separate probe
  // unless the probe deduplicates.
  mkdirSync(join(appData, "sd-shell"), { recursive: true });
  writeFileSync(join(appData, "sd-shell", "data-dir.txt"), dataDir + "\n");
  writeFileSync(join(appData, "sd-shell", "wizard-state.json"), JSON.stringify({ step: "done", dataDir }));

  const logsDir = join(root, "logs");
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, "shell.log"), launchLog());

  const r = spawnSync(process.execPath, [SCRIPT, "--json", "--logs-dir", logsDir], {
    encoding: "utf8",
    env: { ...process.env, APPDATA: appData },
  });
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  // Every candidate is reported, so a duplicate shows up as the same file
  // listed twice — which is what the no-logs message and the HTML source line
  // would then print as two separate probes.
  const same = data.sources.api.otherCandidates.filter((c) => c.file === data.sources.api.file);
  assert.equal(same.length, 1, `one probe per path, got ${same.length}: ${JSON.stringify(data.sources.api.otherCandidates)}`);
});

test("Windows: the wizard's live dataDir is found and a stale sibling does not win", { skip: IS_WIN ? false : "Windows-only discovery (registry + %APPDATA% wizard state)" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "sd-real-win-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const appData = join(root, "AppData", "Roaming");
  const staleDir = join(root, "stale-data");
  const liveDir = join(root, "live-data");
  mkdirSync(join(staleDir, "logs"), { recursive: true });
  mkdirSync(join(liveDir, "logs"), { recursive: true });
  writeFileSync(join(staleDir, "logs", "api.log"), chatLog({ includeEnd: false }));
  // The live tree is the bigger one — the same evidence rule the macOS branch
  // uses (a live tree grows, a stale one does not).
  writeFileSync(join(liveDir, "logs", "api.log"), chatLog() + "\n" + "x".repeat(500));

  // Two userData names, each pointing somewhere different: the package name
  // and the product name both exist in the wild, and only one is live.
  mkdirSync(join(appData, "sd-shell"), { recursive: true });
  mkdirSync(join(appData, "ScienceDiscovery"), { recursive: true });
  writeFileSync(join(appData, "sd-shell", "data-dir.txt"), staleDir + "\n");
  writeFileSync(join(appData, "ScienceDiscovery", "data-dir.txt"), liveDir + "\n");

  // --logs-dir is explicit because the registry half reads the real machine's
  // uninstall entry; the shell ledger is not what this test is about.
  const logsDir = join(root, "logs");
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, "shell.log"), launchLog());

  const r = spawnSync(process.execPath, [SCRIPT, "--json", "--logs-dir", logsDir], {
    encoding: "utf8",
    env: { ...process.env, APPDATA: appData },
  });
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.match(data.sources.api.file, /live-data/, "the live tree must win over the stale one");
});

// --- 1c. Windows ① facts --------------------------------------------------
//
// ①'s real column on Windows comes from the install's OWN
// resources/version.json — the same file and the same `piecesMB` field
// perf-1-installer-size.mjs takes as argv[1]. That is the point of the test:
// the report must not re-derive the pieces by walking directories, because a
// second derivation rounds differently and can disagree with the gate that is
// supposed to be the reference.
//
// The install dir itself is read from the machine's real uninstall entry, so
// this case cannot fabricate one. What it pins is that the pieces are NOT
// recomputed: a manifest whose numbers are deliberately odd (852.2 etc. are
// the real ones, 999.9 is not) must come back verbatim.

test("Windows: ① pieces come from the install's version.json, not a re-walk", { skip: IS_WIN ? false : "Windows-only (reads the real uninstall registry entry)" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "sd-real-win-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appData = join(root, "AppData", "Roaming");
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  writeFileSync(join(dataDir, "logs", "api.log"), chatLog());
  mkdirSync(join(appData, "sd-shell"), { recursive: true });
  writeFileSync(join(appData, "sd-shell", "data-dir.txt"), dataDir + "\n");

  const logsDir = join(root, "logs");
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(logsDir, "shell.log"), launchLog());

  const r = spawnSync(process.execPath, [SCRIPT, "--json", "--logs-dir", logsDir], {
    encoding: "utf8",
    env: { ...process.env, APPDATA: appData },
  });
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  // The real install is on this machine (the report was installed to run the
  // suite against); when it is absent the facts are null and there is nothing
  // to assert about provenance.
  if (!data.install.appExists) {
    t.diagnostic("no ScienceDiscovery install on this machine — provenance not asserted");
    return;
  }
  const manifest = JSON.parse(readFileSync(join(data.install.appPath, "resources", "version.json"), "utf8"));
  assert.deepEqual(
    data.install.piecesMB,
    manifest.piecesMB,
    "① must report the manifest's own piecesMB verbatim",
  );
  assert.match(data.install.piecesSource, /version\.json/, "and say where they came from");
  assert.equal(data.install.version, manifest.appVersion, "the version is the manifest's too");
});

// --- 2. launch kind -------------------------------------------------------

test("launch sessions are labelled from evidence: unpacked=first, short-circuit=warm", (t) => {
  const f = fixture({
    api: chatLog(),
    shell: launchLog({ unpackMs: null }) + "\n" + launchLog({ unpackMs: 720 }),
  });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.launches.length, 2);
  assert.equal(data.launches[0].kind, "warm", "no unpack pair => warm");
  assert.equal(data.launches[1].kind, "first", "unpack pair present => first");
  // unpack is the PAIR (enter +4ms -> done +720ms), i.e. 716ms of work, not the
  // 720ms cumulative offset on the done line. Asserting the difference pins
  // that the pair semantics are honoured rather than the raw elapsed copied.
  assert.equal(data.launches[1].durations.unpack, 716);
});

// --- 7. launch judgement --------------------------------------------------

test("each launch is judged against its own kind's table, not the chat scenario", (t) => {
  // agent-ready 30000ms: the first table's line is 18780 x 1.4 = 26292, so this
  // is a regression; the warm table's line is 8317 x 1.4 = 11644, so the same
  // value is a far bigger regression there. What matters is that BOTH are
  // reported: a launch that regressed must not exit 0 just because the chat
  // ledger was clean, which is exactly the hole the report had when it only
  // rendered chats.
  const f = fixture({ api: chatLog(), shell: launchLog({ unpackMs: 720, agentReadyMs: 30000 }) });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  const data = JSON.parse(r.stdout);
  const row = data.launches[0].rows.find((x) => x.component === "agent-ready");
  assert.equal(row.verdict, "regression", "agent-ready 30000ms is over the first table's 26292ms line");
  assert.equal(r.status, 1, "a boot regression must fail the run, not just the chat column");
  assert.ok(data.failures.launches >= 1, "the failure count must attribute it to launches");
});

test("a launch's api-domain rows are left to the chat sections, not printed as skipped", (t) => {
  const f = fixture({ api: chatLog(), shell: launchLog({ unpackMs: 720 }) });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  const data = JSON.parse(r.stdout);
  const names = data.launches[0].rows.map((x) => x.component);
  assert.equal(names.includes("first-byte"), false, "first-byte cannot exist in a shell slog slice");
  assert.equal(names.includes("agent-ready"), true, "the shell rows must survive the filter");
});

// --- 8. reload tails ------------------------------------------------------

test("a second window load in one module-load session is cut off and named", (t) => {
  // The real shape: one module-load, a healthy launch (watchAttempts=10), then
  // the window re-shown 21 minutes later on the SAME process. loadUi's elapsed
  // still counts from the first launch, so without a cut shell-ui pairs a
  // healthy AGENT-READY with a line 21 minutes in its future and reports
  // 1246569ms -- a number that belongs to no launch.
  const shell = [
    `2026-12-07T12:11:07.752Z [perf] module-load elapsed=0ms`,
    `2026-12-07T12:11:09.149Z [perf] bootstrapPackaged-enter elapsed=1398ms provisioning=false`,
    `2026-12-07T12:11:09.155Z [perf] bootstrap short-circuit +5ms unpackNeeded=false`,
    `2026-12-07T12:11:09.200Z [perf] bootstrapPackaged-done elapsed=1404ms`,
    `2026-12-07T12:11:09.300Z [perf] HEALTH-200 elapsed=1500ms url=http://127.0.0.1:4410/api/health`,
    `2026-12-07T12:11:12.794Z [perf] loadUi elapsed=5041ms`,
    `2026-12-07T12:11:12.794Z [perf] loadUi-loadURL elapsed=5043ms ui=http://127.0.0.1:4310`,
    `2026-12-07T12:11:12.852Z [perf] AGENT-READY elapsed=5101ms watchAttempts=10`,
    // --- the re-show, 21 minutes later, no module-load in between ---
    `2026-12-07T12:31:59.421Z [perf] loadUi elapsed=1251668ms`,
    `2026-12-07T12:31:59.421Z [perf] loadUi-loadURL elapsed=1251670ms ui=http://127.0.0.1:4310`,
    `2026-12-07T12:31:59.426Z [perf] AGENT-READY elapsed=1251675ms watchAttempts=0`,
    ``,
  ].join("\n");
  const f = fixture({ api: chatLog(), shell });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  const data = JSON.parse(r.stdout);

  assert.equal(data.launches.length, 1, "the re-show is not a second launch");
  assert.equal(data.reloadTails.length, 1, "and it must be reported, not silently dropped");
  // shell-ui on the kept launch is the real 4ms (5043 - 5101 would be negative
  // but the pair is out of order here; what must NOT appear is 1251669).
  assert.notEqual(data.launches[0].durations["shell-ui"], 1251669);
  assert.equal(data.reloadTails[0].agentReadyElapsed[0], 1251675, "the evidence must be carried");
  assert.match(data.reloadTails[0].reason, /second loadUi/);
  // And the absurd value must not be judged as a hang.
  const ui = data.launches[0].rows.find((x) => x.component === "shell-ui");
  assert.notEqual(ui?.verdict, "hang", "a re-show must never hang the launch it was cut from");
});

// --- 3. chat ledger -------------------------------------------------------

test("the chat window balances against its parts (residual 0)", (t) => {
  const f = fixture({ api: chatLog({ firstByteMs: 3000, skillsImportMs: 1400, tailMs: 2000 }), shell: launchLog() });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  const acc = data.chats[0].accounting;
  assert.equal(acc.complete, true);
  assert.equal(acc.residualMs, 0, "window must equal the sum of its disjoint parts");
  assert.equal(r.stdout.includes("LEDGER INCOMPLETE"), false);
});

test("two chats in one api.log become two ledgers, split at run-enqueue-enter", (t) => {
  const f = fixture({ api: chatLog() + chatLog({ firstByteMs: 1000 }), shell: launchLog() });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.chats.length, 2);
  assert.equal(data.chats[0].accounting.residualMs, 0);
  assert.equal(data.chats[1].accounting.residualMs, 0);
});

// --- 4. incomplete ledger -------------------------------------------------

test("a ledger with no terminal mark reports the missing event and exits non-zero", (t) => {
  const f = fixture({ api: chatLog({ includeEnd: false }), shell: launchLog() });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--no-html"]);
  assert.notEqual(r.status, 0, "an incomplete ledger must not exit 0");
  assert.match(r.stdout, /LEDGER INCOMPLETE/);
  assert.match(r.stdout, /first-chat-run-end-mark/, "the missing event must be named");
  assert.match(r.stdout, /DOES NOT BALANCE|INCOMPLETE/, "must never print a clean partial sum");
});

// --- 5. judgement ---------------------------------------------------------

test("over the real line is a regression; the same value passes under the mock line", (t) => {
  // skills-import 5000ms: over real (1400 x 1.4 = 1960) and over first (1341 x 1.4
  // = 1877) too, so use a value that separates the two tables: 1900ms is over
  // the mock line (1877) but under the real one (1960). This is the whole
  // reason the real table exists — a genuine first-install cost must not be
  // reported as a regression forever. The window is only 83ms wide since #1770
  // finding 2 re-baselined the first table's skills-import from the cold DMG
  // measurement (1341ms, n=1), just under the real table's cold 1400ms.
  const f = fixture({ api: chatLog({ skillsImportMs: 1900 }), shell: launchLog() });
  t.after(() => cleanup(f));

  const real = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json", "--budget", "real"]);
  const realData = JSON.parse(real.stdout);
  const realRow = realData.chats[0].rows.find((r) => r.component === "skills-import");
  assert.equal(realRow.verdict, "ok", "1900ms is under the real line 1960ms");
  assert.equal(real.status, 0);

  const mock = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json", "--budget", "first"]);
  const mockData = JSON.parse(mock.stdout);
  const mockRow = mockData.chats[0].rows.find((r) => r.component === "skills-import");
  assert.equal(mockRow.verdict, "regression", "1900ms is over the mock line 1877ms");
  assert.equal(mock.status, 1);
});

test("a hang over the hard ceiling fails even on the real table", (t) => {
  const f = fixture({ api: chatLog({ firstByteMs: 130_000, tailMs: 10 }), shell: launchLog() });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  const data = JSON.parse(r.stdout);
  const row = data.chats[0].rows.find((c) => c.component === "first-byte");
  assert.equal(row.verdict, "hang", "first-byte hangMs is 120000");
  assert.equal(r.status, 1);
});

// --- 6. json --------------------------------------------------------------

test("--json writes no file and prints one parseable document", (t) => {
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout); // throws if not one document
  assert.equal(data.budgetName, "real");
  assert.ok(data.sources.api.file);
  assert.ok(Array.isArray(data.chats));
  assert.doesNotMatch(r.stdout, /report written/, "--json must not write the HTML");
});

test("--out writes the HTML where asked, and it names the scenario", (t) => {
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));
  const out = join(f.root, "out", "report.html");
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--out", out]);
  assert.equal(r.status, 0, r.stderr);
  const html = readFileSync(out, "utf8");
  assert.match(html, /真实安装实测报告/);
  assert.match(html, /real 场景/);
  assert.match(html, new RegExp(escRe(f.dataDir)), "the report must name which log it read");
});


// --- 9. the report's shape: trend + six cards -----------------------------
//
// The deliverable is report 1's SHAPE filled with this machine's numbers:
// a 历史趋势曲线 section with six cards, an 六指标卡片 section with six cards,
// and — the part that is easy to lose — the same number of cards in both. A
// reader counts them, and one short means they cannot tell whether a metric
// is missing from the product or from the picture.

/** Render into a throwaway history root and return the HTML. */
function renderHtmlFor(t, { api = chatLog(), shell = launchLog(), historyRoot } = {}) {
  const f = fixture({ api, shell });
  t.after(() => cleanup(f));
  const hist = historyRoot ?? mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  const out = join(f.root, "real_report.html");
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--out", out], hist);
  assert.equal(r.status, 0, r.stderr);
  const html = readFileSync(out, "utf8");
  t.after(() => rmSync(hist, { recursive: true, force: true }));
  return { html, dataDir: f.dataDir, hist, out };
}

test("six trend cards and six metric cards, in report 1's two sections", (t) => {
  const { html } = renderHtmlFor(t);
  assert.match(html, /历史趋势曲线/, "the trend section must exist by that name");
  assert.match(html, /六指标卡片/, "and the metric section by its name");

  const trend = html.match(/<details class="card trend"/g) ?? [];
  const cards = html.match(/<section class="card">/g) ?? [];
  assert.equal(trend.length, 6, "one trend card per metric");
  assert.equal(cards.length, 6, "one metric card per metric — counting them must not come up short");

  for (const n of ["①", "②", "③", "④", "⑤", "⑥"]) {
    assert.ok(html.includes(`${n} `), `metric ${n} must be present`);
  }
});

test("every metric card carries a 预算 column next to 实测值", (t) => {
  const { html } = renderHtmlFor(t);
  const heads = html.match(/<thead><tr><th>组件<\/th><th class="num">实测值<\/th><th class="num">预算<\/th>/g) ?? [];
  assert.equal(heads.length, 6, "all six tables need 组件 / 实测值 / 预算");
});

test("the trend plots the real and the automation series on ONE time axis", (t) => {
  // A real snapshot in the history root must surface as a point on the real
  // line, and the automation chain next to it as the grey line. Both carry
  // time labels — the axis is time, not a run index, because the two chains
  // have different lengths and no shared index.
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));

  // one automation run
  const autoDir = join(hist, "perf-local", "20261201-110000");
  mkdirSync(autoDir, { recursive: true });
  writeFileSync(join(autoDir, "size.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", kind: "size",
    rows: [{ component: "installer", durationMs: 555.4, verdict: "ok", budget: 830, sessionKind: "size" }],
  }));
  // two real snapshots -> a real LINE, not a lone dot
  for (const [stamp, iso, mb] of [["20261202-100000", "2026-12-02T02:00:00.000Z", 550], ["20261203-100000", "2026-12-03T02:00:00.000Z", 551]]) {
    const d = join(hist, "real-install", stamp);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "real.json"), JSON.stringify({
      generatedAt: iso, metrics: { size: { v: mb, unit: "MB", budget: 830, verdict: "ok" } },
    }));
  }

  const { html } = renderHtmlFor(t, { historyRoot: hist });
  assert.match(html, /实测/, "the real series must be named");
  assert.match(html, /自动化/, "and the automation series too");
  const titles = html.match(/<title>(自动化|实测) · [^<]+<\/title>/g) ?? [];
  assert.ok(titles.length >= 3, `expected points from both chains, saw ${titles.length}`);
  assert.ok(titles.some((x) => x.includes("实测")), "the real chain must contribute a point");
  assert.ok(titles.some((x) => x.includes("自动化")), "the automation chain must contribute a point");
});

test("the run writes its own snapshot, and the next run reads it back", (t) => {
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));

  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));

  const r1 = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--out", join(f.root, "a.html")], hist);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /snapshot written/, "a real run must persist its numbers");

  const dirs = readdirSync(join(hist, "real-install"));
  assert.equal(dirs.length, 1);
  const snap = JSON.parse(readFileSync(join(hist, "real-install", dirs[0], "real.json"), "utf8"));
  assert.ok(snap.metrics, "the snapshot carries the six metrics");
  for (const id of ["size", "install", "session-first", "session-warm", "first-chat", "uninstall"]) {
    assert.ok(id in snap.metrics, `metric ${id} must be in the snapshot`);
  }
  assert.equal(snap.metrics.install.verdict, "missing", "② stays missing in the snapshot too");

  // second run: the first snapshot is now history, so the trend has a real past
  const r2 = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--out", join(f.root, "b.html")], hist);
  assert.equal(r2.status, 0, r2.stderr);
  const html2 = readFileSync(join(f.root, "b.html"), "utf8");
  assert.match(html2, /真机历史 1 次/, "the second run sees the first as history");
});

test("two runs in the same second do not overwrite each other's snapshot", (t) => {
  // The stamp is second-resolution, so `a && b` (or this very test) collides on
  // one directory. Both runs are separate measurements; letting the second
  // overwrite the first means the curve loses a run, which reads as "only one
  // real run ever happened". Measured before the fix: this test's second run
  // reported 真机历史 0 次.
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));

  for (const name of ["a.html", "b.html", "c.html"]) {
    const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--out", join(f.root, name)], hist);
    assert.equal(r.status, 0, r.stderr);
  }
  const dirs = readdirSync(join(hist, "real-install")).sort();
  assert.equal(dirs.length, 3, `three runs need three dirs, saw ${dirs.join(", ")}`);
  assert.equal(new Set(dirs).size, 3, "the stamp must differ per run");

  // and the latest report counts the other two as history
  const html = readFileSync(join(f.root, "c.html"), "utf8");
  assert.match(html, /真机历史 2 次/, "both earlier runs must be on the curve");
});

test("--no-html writes no file, not even a snapshot", (t) => {
  // The flag promises "text summary only, write no file". The snapshot used to
  // be written outside the `opts.html` guard, so a look-but-do-not-record run
  // still pinned a point on the trend — history fabricated by a preview, with
  // no report behind it. Measured before the fix: running --no-html created
  // release/real-install/<stamp>/real.json.
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));

  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--no-html"], hist);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /verdict:/, "the text summary still prints");
  assert.equal(existsSync(join(hist, "real-install")), false,
    "--no-html must leave the history chain untouched");
});

test("the default output is real_report.html, the automation's is perf_report.html", (t) => {
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir], hist);
  assert.equal(r.status, 0, r.stderr);
  const dirs = readdirSync(join(hist, "real-install"));
  const files = readdirSync(join(hist, "real-install", dirs[0])).sort();
  assert.deepEqual(files, ["real.json", "real_report.html"],
    "the two reports must not share a filename — a directory holding both would make report 1 and report 2 indistinguishable");
});

test("② install duration is 缺失, never the automation's ditto number", (t) => {
  // install-dit 28000ms is `ditto` into a temp dir. Printing it under 实测
  // would be the exact lie this report exists to prevent: a number that is
  // real, measured by someone else, for a different operation.
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));
  const autoDir = join(hist, "perf-local", "20261201-110000");
  mkdirSync(autoDir, { recursive: true });
  writeFileSync(join(autoDir, "install.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", kind: "install",
    rows: [{ component: "install-dit", durationMs: 28000, verdict: "ok", budget: 180000, sessionKind: "install" }],
  }));

  const { html } = renderHtmlFor(t, { historyRoot: hist });
  // the METRIC card (a <section>, not the trend card above it — the title
  // appears in both, and slicing on the bare title picks whichever comes first)
  const card = html.match(/<section class="card">\s*<header><span class="title">② 安装时长<\/span>.*?<\/section>/s);
  assert.ok(card, "② metric card must exist");
  assert.match(card[0], /缺失/, "② must read 缺失");
  assert.doesNotMatch(card[0], /28\.0s|28000/, "the ditto number must not appear as the measured value");
});

test("⑥ reads the platform's own verdict, never a fabricated clean sweep", (t) => {
  // The card must report what THIS platform can know. On macOS nothing is
  // swept (not-applicable); elsewhere no uninstall ran (missing). Matching the
  // prose instead of the verdict is what let a hard-coded "macOS" hint stay
  // green on Linux CI, so the assertion is on the verdict cell itself.
  const { html } = renderHtmlFor(t);
  const isMac = process.platform === "darwin";
  const card = html.split("⑥ 卸载残留").slice(-1)[0].slice(0, 900);
  if (isMac) {
    assert.match(card, /无需看护/, "macOS has nothing to sweep");
  } else {
    assert.match(card, /缺失/, "a platform that never uninstalled must say 缺失");
    assert.doesNotMatch(card, /无需看护/, "do not claim macOS semantics on another platform");
  }
  // "0 residue, passed" would be reporting a test nobody ran.
  assert.doesNotMatch(card, />通过</, "⑥ must not wear a 通过 badge when no sweep happened");
});

function escRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// --- F5/F6: ① reads the size gate's own lines, and its verdict counts ------
//
// The mac installer row is baseline 554 / regression 776 / hang 830. The old
// code RECOVERED the regression line from `budget` as round(budget/1.4/1.4*1.4),
// which yielded 593 — so a 700MB DMG read 通过 here while the gate called it a
// regression, and ① never reached the exit code at all. Driven through the
// exported helper: the judgement is pure, and a real DMG on disk is not needed
// to pin which line it compares against.

const SIZE_ROW = {
  component: "installer", durationMs: 555.4, verdict: "ok", budget: 830,
  baselineMB: 554, regressionMB: 776, hangMB: 830, sessionKind: "size",
};
const sizeHistory = (row) => [{ size: { rows: [row] } }];
const judgeAt = (mb, row = SIZE_ROW) =>
  sizeVerdict({ install: { dmgSizeBytes: Math.round(mb * 1024 ** 2) } }, sizeHistory(row));

test("① uses the row's regression line, not a budget/1.4 inversion", () => {
  // 700MB sits ABOVE the old formula's 593 and BELOW the gate's 776. It is ok.
  assert.equal(judgeAt(700).verdict, "ok", "700MB is under the gate's 776MB line");
  assert.equal(judgeAt(700).regressionLine, 776, "and the line is the row's own, not 593");
  assert.equal(judgeAt(700).baseline, 554);
  assert.equal(judgeAt(700).budget, 830, "budget keeps meaning the HANG line");
});

test("① flags above the regression line and hangs above the hang line", () => {
  assert.equal(judgeAt(800).verdict, "regression", "800MB is over 776, under 830");
  assert.equal(judgeAt(900).verdict, "hang", "900MB is over the 830 hang line");
  assert.equal(judgeAt(500).verdict, "ok");
});

test("① does not trust a row whose budget holds the REGRESSION line", () => {
  // A history row that was itself a regression carries budget = 776. The old
  // inversion would read that as budget/1.4 = 554... and then divide again,
  // inventing a line the gate never had. The named fields remove the question.
  const regressed = { ...SIZE_ROW, verdict: "regression", budget: 776 };
  assert.equal(judgeAt(800, regressed).verdict, "regression");
  assert.equal(judgeAt(700, regressed).verdict, "ok", "700MB is still under 776");
});

test("① says not-judged when the chain carries no size row", () => {
  const v = sizeVerdict({ install: { dmgSizeBytes: 700 * 1024 ** 2 } }, []);
  assert.equal(v.verdict, "not-judged", "no table means no verdict, never a silent ok");
  assert.equal(v.budget, null);
});

test("① falls back to `budget` for a row recorded before the named fields existed", () => {
  // The eight-segment rows written by the previous release carry only `budget`.
  const legacy = { component: "installer", durationMs: 555.4, verdict: "ok", budget: 830, sessionKind: "size" };
  assert.equal(judgeAt(900, legacy).verdict, "hang", "budget still reads as the hang line");
  assert.equal(judgeAt(700, legacy).verdict, "ok", "and with no regression line, under hang is ok");
});

test("F11: the installer note names only the line the judgement actually used", () => {
  // The note exists to reconcile the 预算 column (the hang line) with a green
  // badge, so naming a line the judgement did not have is worse than saying
  // nothing: it invites exactly the trust it cannot support.
  const legacy = { component: "installer", durationMs: 555.4, verdict: "ok", budget: 830, sessionKind: "size" };
  const rows = sizeRows({ install: { dmgSizeBytes: 600 * 1024 ** 2, dmgPath: "/x/a.dmg" } }, sizeHistory(legacy));
  const installer = rows.find((r) => r.component === "installer");
  assert.equal(installer.verdict, "ok");
  assert.equal(installer.regressionLine, null, "a legacy row has no regression line");
  assert.doesNotMatch(installer.note, /判定依据 回归线/, "so the note must not claim it compared against one");
  assert.match(installer.note, /超标线/, "it says which line it did use");

  // And on a row that DOES carry the named fields the note still says 回归线 —
  // otherwise "never name a regression line" would satisfy the assertion above.
  const modern = sizeRows({ install: { dmgSizeBytes: 700 * 1024 ** 2, dmgPath: "/x/a.dmg" } }, sizeHistory(SIZE_ROW));
  assert.match(modern.find((r) => r.component === "installer").note, /判定依据 回归线/);
});

test("F9: reaching the script through a symlink still runs it", (t) => {
  // argv[1] keeps the spelling the caller used while import.meta.url is the
  // module's real path, so comparing them raw made `invokedDirectly` false and
  // the process printed nothing and exited 0 — a successful-looking run that
  // did no work. macOS makes this the normal path: /tmp and /var are symlinks
  // to /private/..., which this PR's own shell script already had to handle.
  const dir = mkdtempSync(join(tmpdir(), "sd-real-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "rr-link.mjs");
  // Creating a symlink is a privilege on Windows: without it the call fails
  // with EPERM and there is no link to reach the script through, so the case
  // cannot be exercised here. Where it is allowed (Developer Mode, or an
  // elevated shell) the case runs unchanged.
  try {
    symlinkSync(SCRIPT, link);
  } catch (e) {
    if (e.code !== "EPERM" && e.code !== "EACCES") throw e;
    t.skip(`creating a symlink is not permitted on this machine (${e.code}); the symlink case needs it`);
    return;
  }

  const viaLink = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });
  // --help exits 2 (usage is the "you asked for nothing" path here), so the
  // assertion is on the TEXT — the bug was that no output appeared at all.
  assert.match(viaLink.stdout + viaLink.stderr, /Usage:/, "the usage text must not be swallowed by the guard");

  // The direct path keeps working, and a genuine import still fires nothing —
  // otherwise a guard that always returns true would satisfy the case above.
  const direct = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8" });
  assert.match(direct.stdout + direct.stderr, /Usage:/);
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e",
    `const m = await import(${JSON.stringify(pathToFileURL(link).href)}); console.log("exports:" + Object.keys(m).join(","));`], { encoding: "utf8" });
  assert.equal(imported.status, 0, imported.stderr);
  for (const name of ["sizeVerdict", "sizeRows", "worstOf"]) {
    assert.ok(imported.stdout.includes(name), `importing must still expose ${name}`);
  }
  assert.doesNotMatch(imported.stdout, /Usage:/, "and it must not have run main()");
});

test("F10: ① counts the rows the card renders, including the payload pieces", () => {
  // worstOf(rows) ranks the installer row TOGETHER with the pieces, so a piece
  // over its budget paints ① and the banner red. Counting sizeVerdict() alone
  // (the installer row) left that red card paired with `failures.size: 0` and
  // exit 0 — the same disagreement, in the rows the first fix added.
  const installer = { component: "installer", budget: 830, baselineMB: 554, regressionMB: 776, hangMB: 830, verdict: "ok" };
  const backend = { component: "backend", budget: 500, verdict: "ok" };
  const automation = [{ size: { rows: [installer, backend] } }];

  const overData = { install: { dmgSizeBytes: 554 * 1024 ** 2, piecesMB: { backend: 600 } } };
  assert.equal(sizeVerdict(overData, automation).verdict, "ok",
    "the installer row alone is ok — that is why a verdict-only count missed this");
  assert.equal(sizeFailureCount(overData, automation), 1,
    "but the number the exit code uses must see the piece");
  assert.equal(worstOf(sizeRows(overData, automation)), "hang", "and that is what paints ① red");
  // The count and the card are the same question, so they must answer together.
  assert.equal(
    sizeFailureCount(overData, automation),
    sizeRows(overData, automation).filter((r) => r.verdict === "hang" || r.verdict === "regression").length,
  );

  const underData = { install: { dmgSizeBytes: 554 * 1024 ** 2, piecesMB: { backend: 400 } } };
  assert.equal(sizeFailureCount(underData, automation), 0,
    "under budget counts nothing — the assertion above must not be satisfied by always counting one");
});

// --- F6's other half: ① reaches the EXIT CODE, not only the card -----------
//
// The five cases above pin which line ① compares against. They do not pin that
// the answer is acted on: `failures` was `launchFailures + chatFailures`, so a
// DMG over its line coloured the card and the banner red while the process
// exited 0 and the text said `verdict: pass`. A script trusting the exit code
// read a failing report as a pass. These run the real CLI, because the defect
// was in main()'s arithmetic and not in any helper a unit test could call.

/**
 * A $HOME laid out the way `installFacts()` looks for the downloaded installer.
 *
 * The file name is the platform's: macOS looks for `ScienceDiscovery-*.dmg`,
 * Windows for `ScienceDiscovery-*-setup.exe`. What these cases pin is ①'s
 * JUDGEMENT (which line it compares against, and that the answer reaches the
 * exit code) — identical on both platforms — so the fixture carries whichever
 * name the running platform will actually look for rather than being skipped.
 */
function homeWithDmg(mb) {
  const home = mkdtempSync(join(tmpdir(), "sd-real-home-"));
  mkdirSync(join(home, "Downloads"), { recursive: true });
  // A sparse file: `statSync().size` is what the report reads, so the bytes
  // never have to be written. One file of the exact size avoids a 900MB write
  // in the suite.
  const name = IS_WIN
    ? "ScienceDiscovery-0.5.0-win-x64-setup.exe"
    : "ScienceDiscovery-0.5.0-arm64.dmg";
  const dmg = join(home, "Downloads", name);
  writeFileSync(dmg, "");
  truncateSync(dmg, Math.round(mb * 1024 ** 2));
  return home;
}

/** The ① card's installer table row — the one with the judgement, not the trend badge. */
function installerRow(html) {
  const at = html.indexOf('<td class="mono">installer</td>');
  assert.ok(at > 0, "the ① card must render an installer row");
  const open = html.lastIndexOf("<tr", at);
  const close = html.indexOf("</tr>", at);
  return html.slice(open, close);
}

/** An automation chain whose newest size row is the mac installer's real one. */
function sizeChain(hist) {
  const dir = join(hist, "perf-local", "20261201-110000");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "size.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", kind: "size",
    rows: [{
      component: "installer", durationMs: 555.4, verdict: "ok", budget: 830,
      baselineMB: 554, regressionMB: 776, hangMB: 830, sessionKind: "size",
    }],
  }));
}

test("F6: a DMG over the hang line fails the run, with no launch or chat overrun", (t) => {
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  const home = homeWithDmg(900); // over 830
  t.after(() => { rmSync(hist, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  sizeChain(hist);
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));

  const r = spawnSync(process.execPath, [
    SCRIPT, "--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--history-root", hist, "--json",
  ], { encoding: "utf8", env: envWithHome(home) });

  assert.equal(r.status, 1, "① over its line is a failing report; exit 0 is the bug this pins");
  const data = JSON.parse(r.stdout);
  assert.ok(data.install.dmgSizeBytes > 0, "the fixture DMG must be the one discovered");
  assert.equal(data.failures.size, 1, "① is counted in failures, and named separately");
  assert.equal(data.failures.launches, 0, "and it is the ONLY failure — no launch overran");
  assert.equal(data.failures.chats, 0, "and no chat overran");
  assert.equal(data.verdict, "fail", "the text/JSON verdict agrees with the exit code");
});

test("F6: the card and the exit code cannot disagree about ①", (t) => {
  // The defect was exactly this disagreement, and it survived the first fix:
  // the card built its row from budgetFor() + the raw `budget` field (the HANG
  // line) while main() counted sizeVerdict(), which reads the named lines. In
  // the band between the regression and hang lines the two answered
  // differently — exit 1 with a green 通过 badge.
  //
  // 800MB is that band, so the test runs there rather than at 900MB where both
  // helpers happen to agree.
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  const home = homeWithDmg(800); // over 776, under 830
  t.after(() => { rmSync(hist, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  sizeChain(hist);
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));

  const out = join(f.root, "r.html");
  const r = spawnSync(process.execPath, [
    SCRIPT, "--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--history-root", hist, "--out", out,
  ], { encoding: "utf8", env: envWithHome(home) });

  assert.equal(r.status, 1, "the run that renders a red ① must exit non-zero");
  const html = readFileSync(out, "utf8");
  // The ① card's own table row, isolated: the badge in it must not say 通过.
  // The installer TABLE ROW, taken from the table rather than from the card
  // header: `① 安装包大小` also titles the trend section, whose badge is a
  // different element that would satisfy the wrong assertion.
  const row = installerRow(html);
  assert.doesNotMatch(row, /通过/, "an 800MB DMG is over the 776MB regression line, so 通过 is the bug");
  assert.match(row, /回归预警|超标/, "and the row says which line it exceeded");
  assert.match(row, /回归线/, "the note names the line the badge came from");
});

test("F6: the text breakdown accounts for every failure it totals", (t) => {
  // `verdict: fail` followed by "1 row(s) over their line (启动 0, 对话 0)" was
  // a total its own parts did not add up to: the size failure was counted but
  // not named, so the reader went looking for a launch or chat that overran.
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  const home = homeWithDmg(900);
  t.after(() => { rmSync(hist, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  sizeChain(hist);
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));

  const r = spawnSync(process.execPath, [
    SCRIPT, "--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--history-root", hist, "--no-html",
  ], { encoding: "utf8", env: envWithHome(home) });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /安装包 1/, "the size failure must be named in the breakdown, not only counted");
});

test("F6: the pieces rows take the newest budget, not the oldest", (t) => {
  // The chain is ascending and `budgetFor()` used to take the FIRST match — the
  // oldest run. A chain whose budget was re-baselined then judged a piece
  // against a table nobody uses any more.
  //
  // Driven through sizeRows() rather than the whole CLI because the installer
  // row now comes from sizeVerdict(); the pieces' rows are the only consumers
  // of budgetFor() left, so this is the lookup the fix is about.
  const old = { component: "backend", budget: 2000, sessionKind: "size" };
  const now = { component: "backend", budget: 1430, sessionKind: "size" };
  const chain = [
    { size: { rows: [old] } },
    { size: { rows: [now] } },
  ];
  const rows = sizeRows({ install: { piecesMB: { backend: 1500 } } }, chain);
  const backend = rows.find((r) => r.component === "backend");
  assert.equal(backend.budget, 1430, "the newest row is the table of record");
  assert.equal(backend.verdict, "hang", "1500MB is over the NEW 1430 line, under the OLD 2000 one");

  // The assertion above only has force if the two rows actually differ: judged
  // against the OLD row this DMG would be ok, which is what the bug reported.
  const againstOld = sizeRows({ install: { piecesMB: { backend: 1500 } } }, [chain[0]]);
  assert.equal(againstOld.find((r) => r.component === "backend").verdict, "ok",
    "1500MB is under the old 2000 line — the two answers differ, so the case is real");
});

test("F6: a regression-sized DMG also fails, and a DMG under the line still passes", (t) => {
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  const home = homeWithDmg(800); // over 776, under 830
  t.after(() => { rmSync(hist, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  sizeChain(hist);
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(f));

  const over = spawnSync(process.execPath, [
    SCRIPT, "--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--history-root", hist, "--json",
  ], { encoding: "utf8", env: envWithHome(home) });
  assert.equal(over.status, 1, "a regression-sized DMG is a failing report too");
  assert.equal(JSON.parse(over.stdout).failures.size, 1);

  // The same run with the DMG under the regression line must pass — otherwise
  // the previous assertion would be satisfied by failing everything.
  const under = homeWithDmg(700); // over the old formula's 593, under the real 776
  t.after(() => rmSync(under, { recursive: true, force: true }));
  const ok = spawnSync(process.execPath, [
    SCRIPT, "--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--history-root", hist, "--json",
  ], { encoding: "utf8", env: envWithHome(under) });
  assert.equal(ok.status, 0, "700MB is under the gate's 776 line, so nothing failed");
  const okData = JSON.parse(ok.stdout);
  assert.equal(okData.failures.size, 0);
  assert.equal(okData.verdict, "pass");

  // And the card must agree with that pass. Asserting only the failing
  // direction would be satisfied by a card that always renders red.
  const okOut = join(f.root, "ok.html");
  const rendered = spawnSync(process.execPath, [
    SCRIPT, "--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--history-root", hist, "--out", okOut,
  ], { encoding: "utf8", env: envWithHome(under) });
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(installerRow(readFileSync(okOut, "utf8")), /通过/,
    "700MB is under the regression line, so the card must say 通过");
});

// --- renamed artifacts: the NEW names must feed this report exactly like the
// legacy ones did. The cases above pin the legacy names (size.json /
// install.json) on purpose — they are the compat window. These pin the names
// the gates write from now on, including the ③④⑤ split: a perf-local dir
// holding the three per-metric files must contribute ONE run, not three.
test("the renamed artifacts feed the automation chain (new names, one run per dir)", (t) => {
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));

  const autoDir = join(hist, "perf-local", "20261201-110000");
  mkdirSync(autoDir, { recursive: true });
  writeFileSync(join(autoDir, "perf-1-installer-size-mac.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", kind: "size",
    rows: [{ component: "installer", durationMs: 555.4, verdict: "ok", budget: 830, sessionKind: "size" }],
  }));
  // ③④⑤ as three files: the split must reassemble into ONE run's sessions.
  writeFileSync(join(autoDir, "perf-3-cold-start-mac.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", kind: "cold-start", exitCode: 0,
    rows: [{ component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" }],
  }));
  writeFileSync(join(autoDir, "perf-4-warm-start-mac.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", kind: "warm-start", exitCode: 0,
    rows: [{ component: "shell-boot", durationMs: 2100, verdict: "ok", budget: 30000, sessionKind: "warm" }],
  }));
  writeFileSync(join(autoDir, "perf-5-first-chat-mac.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", kind: "first-chat", exitCode: 0,
    rows: [{ component: "run-enqueue", durationMs: 900, verdict: "ok", budget: 10000, sessionKind: "first" }],
  }));

  const { html } = renderHtmlFor(t, { historyRoot: hist });
  // The automation series must surface from the NEW names. ① carries its own
  // MB value in the point's label; ③④⑤ carry seconds. (The ① CARD reads the
  // real DMG on disk, not the chain — that is a different source entirely.)
  const titles = html.match(/<title>自动化 · [^<]+<\/title>/g) ?? [];
  assert.ok(titles.some((x) => x.includes("555.4MB")), "① must read the renamed size artifact");
  assert.ok(titles.some((x) => x.includes("6.2s")), "③ must read the renamed cold-start artifact");
  assert.ok(titles.some((x) => x.includes("2.1s")), "④ must read the renamed warm-start artifact");
  // ③④⑤ in ONE dir must contribute ONE run's worth of points — reading the
  // three files as three runs would triple every launch row. Two shell-boot
  // points (one first + one warm) is the split working; six would be a bug.
  const bootPoints = titles.filter((x) => x.includes("6.2s") || x.includes("2.1s")).length;
  assert.equal(bootPoints, 2, `one first + one warm session, saw ${bootPoints} launch points`);
});

test("a dir holding BOTH the new and the legacy name reads the new one once", (t) => {
  // During the transition a dir can legitimately hold both (a re-run over an
  // old dir). Reading both would double the chain; the contract is new-first.
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));
  const autoDir = join(hist, "perf-local", "20261201-110000");
  mkdirSync(autoDir, { recursive: true });
  const newDoc = {
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", kind: "size",
    rows: [{ component: "installer", durationMs: 555.4, verdict: "ok", budget: 830, sessionKind: "size" }],
  };
  const oldDoc = { ...newDoc, rows: [{ ...newDoc.rows[0], durationMs: 111.1 }] };
  writeFileSync(join(autoDir, "perf-1-installer-size-mac.json"), JSON.stringify(newDoc));
  writeFileSync(join(autoDir, "size.json"), JSON.stringify(oldDoc));

  const { html } = renderHtmlFor(t, { historyRoot: hist });
  const titles = html.match(/<title>自动化 · [^<]+<\/title>/g) ?? [];
  assert.ok(titles.some((x) => x.includes("555.4MB")), "the NEW name wins when both are present");
  assert.ok(!titles.some((x) => x.includes("111.1MB")), "the legacy copy must not also be read");
  assert.equal(titles.filter((x) => x.includes("MB")).length, 1, "exactly one size point, not two");
});

test("F6: a leftover sessions.json next to a new-name file must not serve the stale run", (t) => {
  // `sessions.json` is the legacy name of ③④⑤ ALL THREE, so a dir holding it
  // plus even ONE new per-metric file used to read as "purely pre-rename":
  // every hit reported `legacy: true`, the whole-document branch fired, and the
  // newer measurement was thrown away while the stale rows were served as the
  // current run -- with nothing on the page to say so. The writers are
  // all-or-nothing per run, so no CI flow produces the mix; a re-run into a
  // downloaded artifact dir, or an in-place upgrade of an old dir, does.
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));
  const autoDir = join(hist, "perf-local", "20261201-110000");
  mkdirSync(autoDir, { recursive: true });
  // The leftover pre-rename pack: ③ 1111 ms, ④ 9999 ms.
  writeFileSync(join(autoDir, "sessions.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", mode: "gate", exitCode: 0,
    sessions: [
      { kind: "first", rows: [{ component: "shell-boot", durationMs: 1111, verdict: "ok", budget: 30000, sessionKind: "first" }] },
      { kind: "warm", rows: [{ component: "shell-boot", durationMs: 9999, verdict: "ok", budget: 30000, sessionKind: "warm" }] },
    ],
  }));
  // The newer run's ③, under the new name.
  writeFileSync(join(autoDir, "perf-3-cold-start-mac.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-10T03:00:00.000Z", kind: "cold-start", exitCode: 0,
    rows: [{ component: "shell-boot", durationMs: 6167, verdict: "ok", budget: 30000, sessionKind: "first" }],
  }));

  const { html } = renderHtmlFor(t, { historyRoot: hist });
  const titles = html.match(/<title>自动化 · [^<]+<\/title>/g) ?? [];
  assert.ok(titles.some((x) => x.includes("6.2s")), "the NEW ③ measurement must be on the curve");
  assert.ok(!titles.some((x) => x.includes("1.1s")), "the stale ③ row must not be served as the current run");
  assert.ok(!titles.some((x) => x.includes("10.0s")), "the stale ④ row must not be served as the current run");
  assert.equal(titles.filter((x) => x.includes("6.2s")).length, 1, "one ③ point, not one per legacy hit");
});

test("F6: a dir holding ONLY the legacy sessions.json still reads it whole", (t) => {
  // The other half of the same fix: the whole-document branch must SURVIVE for
  // a genuinely pre-rename dir, or the retention window breaks. Deleting the
  // branch outright would fix the mixed case and take this out with it.
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));
  const autoDir = join(hist, "perf-local", "20261201-110000");
  mkdirSync(autoDir, { recursive: true });
  writeFileSync(join(autoDir, "sessions.json"), JSON.stringify({
    machine: "local-macos-ref", generatedAt: "2026-12-01T03:00:00.000Z", mode: "gate", exitCode: 0,
    sessions: [
      { kind: "first", rows: [{ component: "shell-boot", durationMs: 1111, verdict: "ok", budget: 30000, sessionKind: "first" }] },
      { kind: "warm", rows: [{ component: "shell-boot", durationMs: 9999, verdict: "ok", budget: 30000, sessionKind: "warm" }] },
    ],
  }));

  const { html } = renderHtmlFor(t, { historyRoot: hist });
  const titles = html.match(/<title>自动化 · [^<]+<\/title>/g) ?? [];
  assert.ok(titles.some((x) => x.includes("1.1s")), "a purely pre-rename dir still contributes its ③");
  assert.ok(titles.some((x) => x.includes("10.0s")), "and its ④, read from the one legacy document");
});

// --- 10. F13 / F14: the real install's own clock, and the two macOS labels --
//
// F13: `installer.nsh` has been writing `install duration: N ms` into
// `<INSTDIR>\logs\install-diagnostics.log` since the instrumentation shipped,
// and nothing in the product read it — so ② said a real install cannot be
// timed, which this head makes false on Windows. The reader is pinned here
// because the two ways it can come back empty mean different things, and
// flattening them into one "缺失" sends a reader to reinstall for a number
// that cannot appear.
//
// F14: `windowsInstallFacts()` has carried an `installerName` field since it
// was written, and the renderer never read it — so a Windows report printed
// `DMG  D:\...\ScienceDiscovery-0.4.3-setup.exe` and told the reader the
// product had been copied into /Applications, a directory that does not exist
// there.
//
// These drive the two exported helpers directly rather than the CLI: the
// Windows discovery path reads the real machine's uninstall registry, which a
// test must not fake, and the point being pinned here is what the helpers DO
// with a log they are handed — not where they found it.

/** A throwaway install dir whose logs/ holds the given diagnostics text. */
function installDirWith(t, text) {
  const root = mkdtempSync(join(tmpdir(), "sd-install-dur-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (text !== null) {
    mkdirSync(join(root, "logs"), { recursive: true });
    writeFileSync(join(root, "logs", "install-diagnostics.log"), text);
  }
  return root;
}

test("F13: the installer's duration line is read out of install-diagnostics.log", (t) => {
  const dir = installDirWith(t, [
    "[2026-12-11 01:00:00] install start: old-install-present=no",
    "[2026-12-11 01:00:58] install duration: 58412 ms (onInit to section tail)",
    "[2026-12-11 01:00:58] install section end: extraction+tail done",
    "",
  ].join("\r\n"));

  const got = windowsInstallDuration(dir);
  assert.equal(got.ms, 58412, "the millisecond count is the number the installer wrote");
  assert.equal(got.reason, null, "a successful read names no reason");
  assert.match(got.source, /install-diagnostics\.log$/, "and says which file it came from");
});

test("F13: several installs in one log — the LAST line is the install on disk", (t) => {
  // The installer opens the file in APPEND mode at all three write sites and
  // never deletes or truncates it, so a machine that installed three times
  // carries three duration lines. The registry points at the tree the most
  // recent install produced, so the newest line is the one that describes it.
  // Taking the FIRST match would report an install that is no longer on disk.
  const dir = installDirWith(t, [
    "[2026-12-01 01:00:00] install duration: 99000 ms (onInit to section tail)",
    "[2026-12-05 01:00:00] install duration: 71000 ms (onInit to section tail)",
    "[2026-12-11 01:00:00] install duration: 58412 ms (onInit to section tail)",
    "",
  ].join("\r\n"));

  assert.equal(windowsInstallDuration(dir).ms, 58412, "the newest install wins, not the first line");
});

test("F13: the three ways this reads empty are told apart", (t) => {
  // Each reason means something different to the reader, and the card prints
  // it: "no install dir" is a machine that never installed the product,
  // "no log" is an install whose logs are gone, "no duration line" is an
  // install that predates the instrumentation. Only the last one is fixed by
  // reinstalling with a current build.
  const noLog = installDirWith(t, null);
  assert.deepEqual(windowsInstallDuration(noLog), { ms: null, source: null, reason: "no-log" },
    "an install dir with no logs/ at all is no-log");

  const noLine = installDirWith(t, "[2026-12-11 01:00:00] install start: old-install-present=no\r\n");
  assert.equal(windowsInstallDuration(noLine).reason, "no-duration-line",
    "a log that exists but carries no duration line is no-duration-line");

  assert.equal(windowsInstallDuration(null).reason, "no-install-dir",
    "no install dir at all is its own case");
});

test("F19: the newest install's own section decides — an earlier install never fills in for it", (t) => {
  // The duration write is guarded by `${If} $R1 != ""`, so an install whose
  // tick file read failed writes a start marker, an end marker and NO duration
  // line. Reading "the last duration line in the file" then reports the
  // PREVIOUS install's number as this install's.
  //
  // Measured before the fix: this exact log returned `ms=99000, reason=null`,
  // and a truncated line slipped past `unparseable` the same way by not
  // matching the regex at all.
  const dir = installDirWith(t, [
    "[2026-12-01 01:00:00] install start: old-install-present=no",
    "[2026-12-01 01:00:58] install duration: 99000 ms (onInit to section tail)",
    "[2026-12-11 01:00:00] install start: old-install-present=yes",
    "[2026-12-11 01:00:58] install section end: extraction+tail done",
    "",
  ].join("\r\n"));

  const got = windowsInstallDuration(dir);
  assert.equal(got.ms, null,
    "the newest install wrote no duration line, so there is no number to report — 99000 belongs to an install that is no longer on disk");
  assert.equal(got.reason, "no-duration-line",
    "and the reason names that install, not an earlier one");
});

test("F19: a truncated duration line in the newest install is unparseable, not a fallback", (t) => {
  // A write cut off mid-line leaves `install duration: 58412` with no ` ms`.
  // The regex never matches it, so before the fix the reader walked back to
  // the previous install's 99000 — and after a naive section split it would
  // read as `no-duration-line`, naming the wrong failure. The line IS there;
  // its number is not usable. That is `unparseable`.
  const dir = installDirWith(t, [
    "[2026-12-01 01:00:00] install start: old-install-present=no",
    "[2026-12-01 01:00:58] install duration: 99000 ms (onInit to section tail)",
    "[2026-12-11 01:00:00] install start: old-install-present=yes",
    "[2026-12-11 01:00:58] install duration: 58412",
    "",
  ].join("\r\n"));

  const got = windowsInstallDuration(dir);
  assert.equal(got.ms, null, "a truncated line must never resolve to another install's number");
  assert.equal(got.reason, "unparseable",
    "the line exists and its number is unreadable — that is unparseable, not no-duration-line");
});

test("F19: several installs each wrote a duration — the newest section's number wins", (t) => {
  // The case the previous code got right, now pinned against the split. Both
  // installs wrote a line, so the newest one's number is the install on disk.
  //
  // What this does NOT distinguish: taking the FIRST start marker instead of
  // the last. The section would still run to end-of-file and the last duration
  // line in it would be the same. The two tests above are what catch that —
  // they are the shape where the newest install has no readable line. So this
  // one pins "the newest install's number is reported", not "the newest marker
  // was chosen"; claiming the latter would be an assertion that cannot fail.
  const dir = installDirWith(t, [
    "[2026-12-01 01:00:00] install start: old-install-present=no",
    "[2026-12-01 01:00:58] install duration: 99000 ms (onInit to section tail)",
    "[2026-12-05 01:00:00] install start: old-install-present=yes",
    "[2026-12-05 01:00:58] install duration: 71000 ms (onInit to section tail)",
    "[2026-12-11 01:00:00] install start: old-install-present=yes",
    "[2026-12-11 01:00:58] install duration: 58412 ms (onInit to section tail)",
    "",
  ].join("\r\n"));

  assert.equal(windowsInstallDuration(dir).ms, 58412,
    "the install on disk is the newest one — splitting at the start markers must not read an earlier section");
});

test("F19: a log with no start marker at all still reads its last duration line", (t) => {
  // The pre-instrumentation shape, and the shape the F13 test above uses. It
  // carries no `install start:` marker, so there is no section to split on
  // and the whole file is read — the fallback the fix must not break.
  const dir = installDirWith(t, [
    "[2026-12-01 01:00:00] install duration: 99000 ms (onInit to section tail)",
    "[2026-12-11 01:00:00] install duration: 58412 ms (onInit to section tail)",
    "",
  ].join("\r\n"));

  assert.equal(windowsInstallDuration(dir).ms, 58412,
    "with no start markers there is nothing to split on, so the last duration line still wins");
});

// --- F28: the torn tail ------------------------------------------------------
//
// F19 split the log at `install start:` so an earlier install could not fill in
// for the newest one. Review found the shape that defeats the split: a marker
// cut off before its colon is not a boundary, so the reader sees no marker for
// the newest install and falls back to reading the whole file — and the earlier
// install's number comes back as this install's.
//
// The fix is not "recognise more marker spellings". Every write site appends
// `$\r$\n` and nothing ever rewrites the file, so a write that was cut off can
// only be the last line, and a log that does not end in a newline is exactly
// that. The tail is refused outright, which is the only rule that holds for
// every tear position — including a tear inside the timestamp, where the
// fragment shows neither a whole marker nor half of one.
//
// The tests below pin both halves: the tears that used to leak an earlier
// install's number, and the complete logs that must keep reading.

const EARLIER_INSTALL = [
  "[2026-12-01 01:00:00] install start: old-install-present=no",
  "[2026-12-01 01:00:58] install duration: 99000 ms (onInit to section tail)",
  "",
].join("\r\n");

test("F28: a start marker torn before its colon never lets an earlier install's number through", (t) => {
  // The shape the review ran: an earlier install's 99,000 ms line plus a newer
  // install whose marker lost its colon at end of file. Measured before the
  // fix: `ms=99000, reason=null` — an install that is no longer on disk,
  // reported as the one that is.
  const dir = installDirWith(t, EARLIER_INSTALL + "[2026-12-11 01:00:00] install start");

  const got = windowsInstallDuration(dir);
  assert.equal(got.ms, null,
    "99000 belongs to an install that is no longer on disk — a torn marker must not hand it to the newest install");
  assert.equal(got.reason, "torn-log-tail",
    "and the reason must name the torn tail, not fall through to a generic empty read");
});

test("F28: the tear position does not matter — every cut of the marker line is refused", (t) => {
  // Recognising `install start` without its colon would fix only one of these.
  // A tear inside the timestamp leaves a fragment that looks like neither a
  // marker nor half of one, and it is still a line that could have been the
  // newest install's marker. So the rule is the file's ending, not its content.
  for (const tail of [
    "[2026-12-11 01:00:00] install start",  // torn before the colon
    "[2026-12-11 01:00:00] install st",     // torn mid-word
    "[2026-12-11 01:00",                    // torn inside the timestamp
    "[2026-12-11 01:00:00] install start: old-install-present=ye", // torn in the value
  ]) {
    const dir = installDirWith(t, EARLIER_INSTALL + tail);
    const got = windowsInstallDuration(dir);
    assert.equal(got.ms, null, `"${tail}" must not resolve to an earlier install's number`);
    assert.equal(got.reason, "torn-log-tail", `"${tail}" must be named as a torn tail`);
  }
});

test("F28: a torn tail is named as torn even when no duration line exists anywhere", (t) => {
  // The reason is what the card prints, so it has to be right even where the
  // number would be empty either way. A log with NO duration line anywhere and
  // a torn tail could be called `no-duration-line` — the ms is null in both
  // cases — but that reason's wording says this machine's install predates the
  // instrumentation, which a reader cannot conclude from a log that was cut
  // off mid-write. The tear is the thing that happened; it is what gets named.
  //
  // This is the assertion that catches gating the tear check on a duration line
  // being present: the check must fire on the file's ending alone.
  for (const [label, text] of [
    ["only a torn marker", "[2026-12-11 01:00:00] install start"],
    ["a complete marker-less install plus a torn tail",
      "[2026-12-01 01:00:00] install start: old-install-present=no\r\n"
      + "[2026-12-01 01:00:58] install section end: extraction+tail done\r\n"
      + "[2026-12-11 01:00:00] install st"],
  ]) {
    const got = windowsInstallDuration(installDirWith(t, text));
    assert.equal(got.ms, null, `${label}: there is no number to report`);
    assert.equal(got.reason, "torn-log-tail",
      `${label}: the tear is what happened and must be the reason — naming a missing line would send the reader to reinstall for nothing`);
  }
});

test("F28: a torn tail costs the number even when a complete install precedes it", (t) => {
  // The deliberate cost. A warmup line cut off by a power loss sits behind a
  // fully written install, and the reader cannot tell that torn line apart from
  // a torn marker. Reporting nothing is the honest answer; reporting 58412
  // would require assuming the tear could not have been a marker, which is the
  // assumption that produced the F28 defect.
  const dir = installDirWith(t, [
    "[2026-12-11 01:00:00] install start: old-install-present=yes",
    "[2026-12-11 01:00:58] install duration: 58412 ms (onInit to section tail)",
    "[2026-12-11 01:01:00] warmup sd-jw: bg-st",
  ].join("\r\n"));

  const got = windowsInstallDuration(dir);
  assert.equal(got.ms, null, "a torn tail means the log cannot be trusted to bound an install");
  assert.equal(got.reason, "torn-log-tail", "and the reason says so rather than naming a missing line");
});

test("F28: complete logs are untouched — the tear check must not cost a real number", (t) => {
  // The other half of the same rule. Every write site ends its line with
  // `$\r$\n`, so a log that ends in a newline is complete by construction and
  // must read exactly as it did before this check existed. If this test goes
  // red, the check is refusing healthy logs — which on a real machine would
  // turn a measured ② into an empty one on every report.
  for (const [text, ms, why] of [
    [EARLIER_INSTALL + "[2026-12-11 01:00:00] install start: old-install-present=yes\r\n"
      + "[2026-12-11 01:00:58] install duration: 58412 ms (onInit to section tail)\r\n",
      58412, "the newest of two complete installs"],
    [EARLIER_INSTALL + "[2026-12-11 01:00:00] install start: old-install-present=yes\r\n"
      + "[2026-12-11 01:00:58] install section end: extraction+tail done\r\n",
      null, "a complete newest install that wrote no duration line"],
    ["[2026-12-01 01:00:58] install duration: 99000 ms (onInit to section tail)\r\n"
      + "[2026-12-11 01:00:58] install duration: 58412 ms (onInit to section tail)\r\n",
      58412, "a complete marker-less log"],
    ["", null, "an empty log"],
  ]) {
    const got = windowsInstallDuration(installDirWith(t, text));
    assert.equal(got.ms, ms, `${why} must read as it did before the tear check`);
    assert.notEqual(got.reason, "torn-log-tail", `${why} is complete and must never be called torn`);
  }
});

test("F28: ② names the torn tail instead of falling through to the generic empty read", (t) => {
  // A new reason is only useful if the card says it. Without this the row would
  // print 没有读到安装耗时, which reads as a broken feature and sends the reader
  // to reinstall for a number that would in fact appear.
  const rows = installRows(
    { install: { installDurationMs: null, installDurationSource: null, installDurationReason: "torn-log-tail" } },
    [],
  );
  assert.equal(rows[0].verdict, "missing", "an unread ② is still a missing row");
  assert.match(rows[0].note, /最后一行没写完/,
    "the card must name the torn tail, not hand the reader the generic fallback");
});

test("F13: ② carries the measured ms and says what the span is", (t) => {
  const rows = installRows({ install: { installDurationMs: 58412, installDurationReason: null } }, []);
  assert.equal(rows.length, 1, "② is still one row — a number replaces the gap, it does not add a row");
  assert.equal(rows[0].value, 58412, "the installer's own millisecond count is the real value");
  assert.equal(rows[0].unit, "ms");
  // The span is the point of the fix. Without it a reader compares this
  // against the gate's 99.4s line, which stops later (the installer process's
  // exit) and so measures a different thing.
  assert.match(rows[0].note, /安装向导启动/, "the note must name where the clock starts");
  assert.match(rows[0].note, /文件全部展开完/, "and where it stops");
  assert.match(rows[0].note, /含向导停留时间/, "an interactive install folds in wizard dwell time");
  assert.match(rows[0].note, /不含收尾的预热和完成页/, "and excludes the warm-up and finish page");
  assert.match(rows[0].note, /口径不同/, "so the two lines are not directly comparable");
});

test("F13: a measured ② is not judged against the automation budget", (t) => {
  // The automation row carries a hang budget for ITS OWN measurement, which
  // ends at the installer process's exit. Judging the real number against it
  // would read as "your install was fine" or "your install was slow" on a
  // different quantity — so the row reports what was measured and no verdict.
  const automation = [{ install: { rows: [{ component: "install-dit", durationMs: 52000, budget: 180000, verdict: "ok" }] } }];
  const rows = installRows({ install: { installDurationMs: 58412, installDurationReason: null } }, automation);
  assert.equal(rows[0].verdict, "not-judged", "a measured ② must not borrow the automation row's verdict");
  assert.equal(rows[0].budget, null, "nor its budget — the two lines end at different points");
});

test("F13: an unreadable ② stays missing and names WHY", (t) => {
  // "本机无此项" on its own reads as a broken feature. This machine's own
  // install (2026-12-10 20:07) predates the instrumentation (22:10 the same
  // evening), so this is the case a reader on this host actually hits.
  const rows = installRows({ install: { installDurationMs: null, installDurationReason: "no-duration-line" } }, []);
  assert.equal(rows[0].value, null, "no number is invented");
  assert.equal(rows[0].verdict, "missing");
  assert.match(rows[0].note, /早于打点功能/, "the note must say the install predates the instrumentation");
  assert.match(rows[0].note, /不是同一件事/, "and keep the warning that the automation line is a different thing");
});

test("F13: ② reads the Windows automation row's budget too (install-nsis, not only install-dit)", (t) => {
  // The budget lookup used to find `install-dit` only, so on a Windows chain
  // it found nothing. It is still not used to judge anything (see above), but
  // a lookup that silently matches nothing on half the platforms is a lookup
  // nobody notices is broken.
  const automation = [{ install: { rows: [{ component: "install-nsis", durationMs: 61000, budget: 180000, verdict: "ok" }] } }];
  const rows = installRows({ install: { installDurationMs: null, installDurationReason: "no-log" } }, automation);
  assert.equal(rows[0].budget, 180000, "a Windows chain's install-nsis row contributes its budget");
});

// --- 11. F14: the two labels that name a macOS artifact --------------------
//
// Asserted on the RENDERED HTML rather than on the two local label variables,
// because the defect was precisely that the renderer never read the field the
// facts carried: `windowsInstallFacts()` has had `installerName` since it was
// written, and a test that checked the facts object would have passed the
// whole time. What a Windows reader sees is the only thing that was wrong.

/** Minimal data object renderHtml() accepts, with the given install facts. */
function renderHtmlWithInstall(t, install) {
  const hist = mkdtempSync(join(tmpdir(), "sd-real-hist-"));
  t.after(() => rmSync(hist, { recursive: true, force: true }));
  return renderHtml({
    generatedAt: "2026-12-11T00:00:00.000Z",
    budgetName: "real",
    toleranceRatio: 1.4,
    sources: {
      api: { file: "api.log", size: 1, name: "api.log", otherCandidates: [] },
      shell: { file: "shell.log", size: 1, name: "shell.log", otherCandidates: [] },
    },
    install,
    launches: [],
    reloadTails: [],
    chats: [],
    metrics: {},
  }, { historyRoot: hist });
}

/** The install-facts <dl> out of that render. */
function renderWithInstall(t, install) {
  const html = renderHtmlWithInstall(t, install);
  const dl = /<dl class="kv">[\s\S]*?<\/dl>/.exec(html);
  assert.ok(dl, "the install-facts table must be rendered when the install exists");
  return dl[0];
}

const WIN_FACTS = {
  appPath: String.raw`D:\ProgramData\SD\ScienceDiscovery`,
  appExists: true,
  version: "0.4.3",
  bundleCreatedAt: 1794000000000,
  bundleSizeBytes: 1531000000,
  dmgPath: String.raw`D:\Users\jiang\Downloads\ScienceDiscovery-0.4.3-setup.exe`,
  dmgSizeBytes: 581000000,
  dataDirCreatedAt: 1794003600000,
  dataDir: String.raw`D:\data`,
  gapMs: 3600000,
  piecesMB: {},
  piecesSource: "resources/version.json",
  installerName: "安装包",
  installDurationMs: 58412,
  installDurationSource: "logs/install-diagnostics.log",
  installDurationReason: null,
};

test("F14: a Windows report labels the setup .exe 安装包, not DMG", (t) => {
  const dl = renderWithInstall(t, WIN_FACTS);
  assert.match(dl, /<dt>安装包<\/dt>/, "the installer row must be labelled by what it is");
  assert.ok(!/<dt>DMG<\/dt>/.test(dl), "a Windows report must not label a setup .exe DMG");
  assert.match(dl, /ScienceDiscovery-0\.4\.3-setup\.exe/, "and the row must still name the file it found");
});

test("F14: a Windows report does not say the product was copied into /Applications", (t) => {
  // /Applications does not exist on Windows. The row was telling a reader
  // their product had been copied into a macOS directory, on the same page
  // whose install facts are the evidence for ①.
  const dl = renderWithInstall(t, WIN_FACTS);
  assert.ok(!dl.includes("/Applications"), "no macOS path may appear in a Windows install-facts table");
  assert.match(dl, /<dt>装进安装目录<\/dt>/, "the copy row names where it actually went");
});

test("F14: a macOS report keeps DMG and 拷进 /Applications", (t) => {
  // The other half: the Windows fix must not take the macOS wording with it.
  // A report that drops `installerName` (the macOS facts never set it) is
  // unchanged, and its labels are still correct there.
  const { installerName, ...macFacts } = WIN_FACTS;
  const dl = renderWithInstall(t, { ...macFacts, dmgPath: "/Users/x/Downloads/ScienceDiscovery-0.4.3.dmg" });
  assert.match(dl, /<dt>DMG<\/dt>/, "macOS still calls its installer a DMG");
  assert.match(dl, /<dt>拷进 \/Applications<\/dt>/, "and still says where the bundle went");
  assert.ok(!dl.includes("安装包"), "the Windows-only label must not leak onto macOS");
  assert.ok(!dl.includes("装进安装目录"), "nor its copy-row counterpart");
});

test("F14: the labels are escaped, not interpolated raw", (t) => {
  // `installerName` comes from the facts object, so it goes through esc()
  // like every other cell in that table.
  const dl = renderWithInstall(t, { ...WIN_FACTS, installerName: "<script>x</script>" });
  assert.ok(!dl.includes("<script>"), "the label must not be able to inject markup");
  assert.match(dl, /&lt;script&gt;/, "it must appear escaped");
});

// --- 12. F13: the six survivors the mutation run exposed -------------------
//
// The first version of these pins drove the two helpers directly and left four
// paths uncovered; a mutation run caught all four. Each is a revert that would
// have shipped green:
//
//   - the read CALL inside windowsInstallFacts() — the helpers were tested,
//     the fact that nothing calls them was not (that is the F13 defect itself)
//   - an unparseable number accepted as a real measurement
//   - structurallyMissing back to an unconditional true, which tells the trend
//     card 「再跑多少次也不会有点」 on a machine that now produces points
//   - realMetrics' ② branch, which feeds the snapshot AND the trend curve
//   - COMPARABILITY.install, the sentence that told the reader a real install
//     cannot be timed

test("F13: windowsInstallFacts() actually CALLS the reader — the F13 defect itself", (t) => {
  // The reader being correct is not the fix; being CALLED is. F13 was
  // precisely "the measurement lands and nothing opens it", so a pin that only
  // drives windowsInstallDuration() would pass while the number sits unread.
  // windowsInstallFacts() resolves the install dir from the real machine's
  // registry, so this asserts the wiring through the exported facts shape:
  // every field the reader produces must be present on the facts object, and
  // they are only present because the call ran.
  const src = readFileSync(SCRIPT, "utf8");
  const facts = src.slice(src.indexOf("function windowsInstallFacts()"), src.indexOf("function windowsInstallDuration("));
  assert.match(facts, /windowsInstallDuration\(installDir\)/,
    "windowsInstallFacts must call the reader — a reader nobody calls is the defect F13 named");
  for (const field of ["installDurationMs", "installDurationSource", "installDurationReason"]) {
    assert.match(facts, new RegExp(`facts\\.${field}\\s*=`),
      `the facts object must carry ${field}, or ② has nothing to read`);
  }
  // And ② must read it from there, not from its own separate probe.
  const rows = src.slice(src.indexOf("export function installRows("), src.indexOf("function launchRows("));
  assert.match(rows, /ins\.installDurationMs/,
    "installRows must take the value from the facts object");
});

test("F13: an unparseable or non-positive duration is refused, not reported", (t) => {
  // GetTickCount64 subtraction can land on 0 when the tick file was written
  // and read inside the same millisecond, and a truncated write could leave a
  // number the regex would not match at all. A 0 here would print as a real
  // "0 ms install" — the most misleading possible value for a metric whose
  // whole point is how long an install takes.
  for (const [text, why] of [
    ["[2026-12-11 01:00:00] install duration: 0 ms (onInit to section tail)\r\n", "a zero duration"],
    ["[2026-12-11 01:00:00] install duration: -5 ms (onInit to section tail)\r\n", "a negative duration"],
  ]) {
    const dir = installDirWith(t, text);
    const got = windowsInstallDuration(dir);
    assert.equal(got.ms, null, `${why} must not be reported as a measurement`);
    assert.equal(got.reason, "unparseable", `${why} must be named as unparseable`);
  }
});

test("F13: realMetrics ② carries the number, so the snapshot and the curve see it", (t) => {
  // realMetrics feeds TWO consumers: the snapshot the next run reads back, and
  // the trend curve's current point. A ② that reads fine in the card table but
  // stays missing here would draw a curve with no real line while the table
  // showed a number — the two disagreeing is the exact class of defect this
  // report exists to prevent.
  const measured = realMetrics(
    { install: { installDurationMs: 58412, installDurationReason: null }, launches: [], chats: [] },
    [],
  );
  assert.equal(measured.install.v, 58412, "the metric-level ② value is the measured number");
  assert.equal(measured.install.verdict, "not-judged", "and it is not judged against the automation line");

  const unread = realMetrics(
    { install: { installDurationMs: null, installDurationReason: "no-log" }, launches: [], chats: [] },
    [],
  );
  assert.equal(unread.install.v, null, "an unread ② stays null at the metric level too");
  assert.equal(unread.install.verdict, "missing");
});

test("F13: the ② explainer no longer tells a Windows reader a real install cannot be timed", (t) => {
  // That sentence was true before the instrumentation and is false on this
  // head. It is asserted on the RENDERED card, not on the COMPARABILITY
  // object, because the object is only wrong if the report actually prints it.
  //
  // Which wording gets printed follows the HOST, not the facts handed in:
  // COMPARABILITY.install and the card's note both branch on the running
  // platform's IS_WIN. So the expectation branches with it. Asserting the
  // Windows wording unconditionally made this case red on every Linux and
  // macOS machine — for a reason unrelated to the defect it exists to catch —
  // which is what stopped this suite from being usable as a local gate there.
  const dl = renderWithInstall(t, WIN_FACTS);
  const html = renderHtmlWithInstall(t, WIN_FACTS);
  const card = /<section class="card">\s*<header><span class="title">② 安装时长<\/span>[\s\S]*?<\/section>/.exec(html);
  assert.ok(card, "the ② metric card must be rendered");
  if (IS_WIN) {
    assert.ok(!card[0].includes("真机安装没有打点"),
      "the report must not claim a real install has no instrumentation — it does now");
    assert.match(card[0], /安装向导启动/, "the card must say where the real line's clock starts");
    assert.match(card[0], /文件全部展开完/, "and where it stops");
    assert.match(card[0], /安装进程退出/, "and what the automation line stops at instead");
  } else {
    // The other half is equally worth holding: a Linux/macOS install really is
    // untimed, so the macOS wording must still be the one printed there. The
    // comparison note is the part that branches on the host — the table row's
    // own note does not, and is unreachable off Windows because
    // installFacts() only fills installDurationMs on Windows.
    const hint = /<p class="hint">([\s\S]*?)<\/p>/.exec(card[0]);
    assert.ok(hint, "the ② card must carry its comparison note");
    assert.match(hint[1], /真机安装没有打点/,
      "off Windows a real install still has no instrumentation, and the card must keep saying so");
    assert.ok(!hint[1].includes("安装向导启动"),
      "the Windows-only span must not be printed on a host that never reads the installer's clock");
  }
  assert.ok(dl.length > 0, "the install-facts table is still rendered");
});

test("F13: the trend card stops saying 再跑多少次也不会有点 on a host that can produce points", (t) => {
  // `structurallyMissing` was a constant when ② could never carry a number.
  // On Windows it can, so leaving it true tells a reader to stop trying on a
  // machine where reinstalling with a current build does produce a point.
  //
  // The first two assertions read the SOURCE, so they hold on every host. The
  // rendered half follows the host, because `structurallyMissing: !IS_WIN` is
  // evaluated on the running machine: off Windows the flag is still true and
  // the growth hint is the correct thing to print there. Pinning the Windows
  // rendering unconditionally made this case red on Linux/macOS.
  const src = readFileSync(SCRIPT, "utf8");
  assert.match(src, /structurallyMissing:\s*!IS_WIN/,
    "②'s structurallyMissing must follow the host — macOS has no instrumentation, Windows reads the installer's line");
  assert.ok(!/rows: installRows, structurallyMissing: true/.test(src),
    "an unconditional true would claim Windows can never produce a ② point");

  // And the rendered trend card must not print the macOS-only growth hint.
  const html = renderHtmlWithInstall(t, WIN_FACTS);
  const trend = /<details class="card trend"[\s\S]*?② 安装时长[\s\S]*?<\/details>/.exec(html);
  assert.ok(trend, "the ② trend card must be rendered");
  if (IS_WIN) {
    assert.ok(!trend[0].includes("再跑多少次也不会有点"),
      "a Windows reader must not be told that no number of runs can produce a point");
  } else {
    assert.ok(trend[0].includes("再跑多少次也不会有点"),
      "off Windows no number of runs can produce a ② point, and the hint must still say so");
  }
});

test("F14: the copy-row label is one of two fixed strings, never the facts' own text", (t) => {
  // The first version of this pin asserted `!/<dt><b>/` after handing
  // `installerName` a markup payload — and it was VACUOUS. `copyLabel` is
  // chosen by whether `installerName` EXISTS, not from its content, so it can
  // only ever be one of two literals and removing `esc()` around it changes
  // nothing. A pin that cannot go red is worse than none: it reads as
  // coverage. What is actually worth holding is the property that made it
  // vacuous — the copy row never echoes caller-supplied text.
  const hostile = { ...WIN_FACTS, installerName: "<b>x</b>" };
  const dl = renderWithInstall(t, hostile);
  const label = /<dt>([^<]*)<\/dt><dd>[^<]*<span class="muted"> bundle 创建时间/.exec(dl);
  assert.ok(label, "the copy row must still be rendered");
  assert.ok(["装进安装目录", "拷进 /Applications"].includes(label[1]),
    `the copy label must be one of the two literals, got ${JSON.stringify(label[1])}`);
  // The escaped payload belongs to the INSTALLER row, which is exactly where
  // it should be — the point is that it is not the copy row's label.
  const copyRow = /<dt>[^<]*<\/dt><dd>[^<]*<span class="muted"> bundle 创建时间/.exec(dl)[0];
  assert.ok(!copyRow.includes("&lt;b&gt;") && !copyRow.includes("<b>"),
    "the facts' own text must never become the copy row's label");
});

// --- F21: a host with NO install must still find the installer it was asked about
//
// windowsInstallFacts() used to short-circuit with `if (!facts.appExists) return
// facts;` BEFORE scanning homedir()/Downloads. On a machine that never installed
// the product — the CI runner — ① therefore read `missing` instead of the
// over-the-line value the setup .exe carries, and the report exited 0 for a
// 900MB installer against an 830MB line. Four F6 tests caught it in CI and all
// four pass on a developer machine that HAS the product installed, because
// there the early return never fires.
//
// So these pins must not depend on this host's install state: they read the
// function's structure. A structural pin is the only kind that goes red on
// every machine for a defect that is invisible on the machine it was written on.

/** windowsInstallFacts()'s own source, comments stripped. */
function windowsInstallFactsSource() {
  const src = readFileSync(SCRIPT, "utf8");
  const start = src.indexOf("function windowsInstallFacts() {");
  const end = src.indexOf("function windowsInstallDuration(installDir) {");
  assert.ok(start > 0 && end > start, "windowsInstallFacts() must be locatable in the script");
  return src.slice(start, end)
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
}

/**
 * Blank out comments and string/template literals, preserving length and line
 * breaks, so brace matching sees only code.
 *
 * Regex literals are not recognised as such. That is safe for this function —
 * its one regex carries no quote and no brace — and the self-checks in
 * appExistsGuardRanges() fail loudly rather than silently if that stops being
 * true.
 */
function stripNonCode(code) {
  const out = [];
  const n = code.length;
  let i = 0;
  const blank = () => { out.push(code[i] === "\n" ? "\n" : " "); i += 1; };
  while (i < n) {
    const c = code[i];
    const d = code[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && code[i] !== "\n") blank();
    } else if (c === "/" && d === "*") {
      blank(); blank();
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) blank();
      if (i < n) { blank(); blank(); }
    } else if (c === "'" || c === '"' || c === "`") {
      const q = c;
      blank();
      while (i < n && code[i] !== q) {
        if (code[i] === "\\" && i + 1 < n) blank();
        blank();
      }
      if (i < n) blank();
    } else {
      out.push(code[i]); i += 1;
    }
  }
  return out.join("");
}

/**
 * [open, close] of every `if (facts.appExists) {` block, by brace matching.
 *
 * Three earlier versions of this pin were each wrong in a way that let a real
 * defect through:
 *
 *   1. Counting raw braces. Object literals (`readdirSync(dir, { withFileTypes:
 *      true })`) and `catch {` blocks move a naive counter, which reported
 *      depth 1 for a scan that is plainly at function top level.
 *   2. Matching the guard to "the first later line that is exactly its own
 *      indent + `}`". A mutation that wraps the scan in a SECOND guard survived:
 *      the first guard's closing brace still comes before the scan, so the scan
 *      read as "outside the guard" while sitting inside one.
 *   3. Reading only the first guard. The question is not "is the scan after the
 *      guard closes" but "is the scan enclosed by ANY appExists guard".
 */
function appExistsGuardRanges(code) {
  const clean = stripNonCode(code);
  assert.equal(clean.length, code.length,
    "stripNonCode must preserve length, or indices no longer point into `code`");
  assert.ok(clean !== code,
    "stripNonCode must have blanked something — a no-op stripper makes the brace match below meaningless");
  assert.ok(!clean.includes("//") && !clean.includes("/*"),
    "no comment syntax may survive stripping, or a commented-out brace would count");
  const ranges = [];
  const re = /if \(facts\.appExists\) \{/g;
  for (let m = re.exec(clean); m !== null; m = re.exec(clean)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < clean.length; i += 1) {
      if (clean[i] === "{") depth += 1;
      else if (clean[i] === "}") { depth -= 1; if (depth === 0) { close = i; break; } }
    }
    assert.ok(close > open, "every `if (facts.appExists) {` block must be balanced");
    ranges.push([m.index, close]);
  }
  return ranges;
}

function scanIsInsideGuard(code) {
  const scanAt = code.indexOf("const dl = join(homedir()");
  assert.ok(scanAt > 0, "the Downloads scan must exist");
  const ranges = appExistsGuardRanges(code);
  assert.ok(ranges.length > 0, "the appExists guard must exist");
  return ranges.some(([a, b]) => scanAt > a && scanAt < b);
}

/** [open, close] of the `const facts = { ... }` object literal. */
function factsLiteralRange(code) {
  const clean = stripNonCode(code);
  const start = clean.indexOf("const facts = {");
  assert.ok(start > 0, "windowsInstallFacts must build a `const facts = {` object");
  const open = clean.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < clean.length; i += 1) {
    if (clean[i] === "{") depth += 1;
    else if (clean[i] === "}") { depth -= 1; if (depth === 0) return [open, i]; }
  }
  throw new Error("the `const facts = { ... }` literal must be balanced");
}

test("F21: the Downloads scan runs even when no install dir resolves", () => {
  const code = windowsInstallFactsSource();
  // Comments legitimately quote the old line (the fix's rationale names it), so
  // every assertion here runs against comment-stripped source.
  assert.ok(!/if\s*\(!facts\.appExists\)\s*return facts;/.test(code),
    "windowsInstallFacts must not short-circuit on a missing install dir — the Downloads scan sits below it");
  assert.ok(!/if\s*\(!installDir\)\s*return facts;/.test(code),
    "nor may any other install-dir test return before the scan");
  assert.match(code, /if \(facts\.appExists\) \{/,
    "the install-dir reads must be guarded by an appExists block, as the macOS branch does");
  assert.ok(!scanIsInsideGuard(code),
    "the Downloads scan must NOT sit inside the appExists guard — nesting it there is the same defect as returning early");
  // And nothing anywhere before it may return: only the function's own
  // trailing `return facts;` may exist.
  const before = code.slice(0, code.indexOf("const dl = join(homedir()"));
  assert.ok(!/return facts;/.test(before),
    "no `return facts;` may precede the Downloads scan — any early return there skips ① on a host with no install");
});

test("F21: a host with no install still carries the three ② fields", () => {
  // The early return also skipped the ② fields entirely, so installRows() fell
  // through to its generic 没有读到安装耗时 instead of naming `no-install-dir`
  // — the one reason that is actually true on such a host.
  //
  // The fields are declared on the `const facts = { ... }` literal itself, and
  // that is what is pinned: "declared somewhere before the guard" was the
  // earlier wording and a mutation moved them into a throwaway sibling object
  // that still satisfied it. Declaring them on the literal is what makes them
  // survive any future early return added after the scan.
  const code = windowsInstallFactsSource();
  const [open, close] = factsLiteralRange(code);
  const literal = code.slice(open, close);
  for (const field of ["installDurationMs", "installDurationSource", "installDurationReason"]) {
    assert.match(literal, new RegExp(`\\b${field}: null\\b`),
      `${field} must be declared inside the \`const facts = { ... }\` literal — a host with no install has to carry it`);
  }
  // And the declaration must precede the guarded install-dir reads, so nothing
  // between the two can drop them.
  assert.ok(open < code.indexOf("if (facts.appExists) {"),
    "the facts literal must be built before the guarded install-dir reads");
});

test("F21: installRows names no-install-dir rather than falling through", (t) => {
  // The user-visible half, pinned on the rows themselves so the wording cannot
  // regress while the structure stays right. This is the reason a machine that
  // never installed the product must be told, and a machine whose log merely
  // lacks the line must NOT be told the same thing.
  const rows = installRows({ install: { installDurationMs: null, installDurationReason: "no-install-dir" } }, []);
  assert.equal(rows[0].verdict, "missing");
  assert.match(rows[0].note, /注册表里没有本产品的安装项/,
    "a host with no install must be told the registry has no entry, not handed the generic fallback");
  const other = installRows({ install: { installDurationMs: null, installDurationReason: "no-log" } }, []);
  assert.ok(!other[0].note.includes("注册表里没有本产品的安装项"),
    "a host that HAS an install must not be told the registry is empty");
});


test("F20: a measured ② wears 未判定, never 未测量", (t) => {
  // The defect this pins: the row printed a real 58.4s next to a badge that
  // said 未测量 ("not measured"). The two halves of one row contradicted each
  // other, on every Windows report that carried ② at all.
  //
  // It is pinned on the RENDERED card rather than on `rows[0].verdict` — the
  // verdict was already `not-judged` and already correct, and a test reading
  // the field would have passed the whole time. The label is the only thing
  // that was wrong, and the label only exists in the HTML.
  const html = renderHtmlWithInstall(t, WIN_FACTS);
  const card = /<section class="card">[\s\S]*?② 安装时长[\s\S]*?<\/section>/.exec(html);
  assert.ok(card, "the ② card must be rendered");
  assert.match(card[0], /58\.4s|58412/, "the card must carry the measured value");
  assert.match(card[0], /未判定/, "a measured row that reached no verdict is 未判定");
  assert.ok(!/未测量/.test(card[0]),
    "a row that prints a real number must never be labelled 未测量");
});

test("F20: the label asserts no reason — the note column carries it", (t) => {
  // 未判定（无预算） would be wrong on the ② row: ② has no budget because its
  // span is not comparable with the automation line, not because a budget is
  // missing. `not-judged` has four sources with four different reasons
  // (no size row, no per-component budget, incomparable span, no e2e row), so
  // no single reason can sit in a shared label without lying on three of them.
  const rows = installRows({ install: { installDurationMs: 58412, installDurationReason: null } }, []);
  assert.match(rows[0].note, /口径不同/, "the reason stays where it can be specific");
  const html = renderHtmlWithInstall(t, WIN_FACTS);
  assert.ok(!/未判定（无预算）/.test(html),
    "a shared label must not name one source's reason");
});
