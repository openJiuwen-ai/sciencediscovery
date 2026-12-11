#!/usr/bin/env node
/**
 * real-install-report.mjs — read the logs of an app a human actually installed
 * and talked to, then judge them against the real-scenario budget.
 *
 * WHY THIS EXISTS
 *   perf-smoke-mac.sh and perf-real-first-chat.sh both BUILD a throwaway world:
 *   a DMG mounted into a temp dir, a fresh dataDir, a seeded wizard, a chat
 *   driven by curl. They answer "does this build behave" and they answer it
 *   well. They structurally cannot answer a different question:
 *
 *       what did the machine in front of the user actually do?
 *
 *   A real install has a persistent dataDir that survives restarts, a first
 *   run that unpacks 1.0G, a second run that short-circuits it, and a person
 *   choosing a model in the UI. None of that exists in the throwaway world,
 *   and reading it from the throwaway world is how two budget lines came to be
 *   wrong in the first place (skills-import 800ms, first-byte 3000ms -- see
 *   realScenario in perf-budget.json).
 *
 *   This script adds no instrumentation. It reads the two logs the product
 *   already writes and reports what they say.
 *
 * WHAT IT READS
 *   <dataDir>/logs/api.log        the [api] sd-perf markers (the chat ledger)
 *   ~/Library/Logs/<name>/shell.log   the [perf] shell markers (the launch ledger)
 *
 *   Both userData names are probed (`sd-shell` is the package name a packaged
 *   build writes, `ScienceDiscovery` the product name) because the app uses its
 *   own package.json and a stale tree under the other name is easy to mistake
 *   for the live one.
 *
 * SESSIONS, NOT ONE NUMBER
 *   The launch ledger is split into sessions at `module-load` and each is
 *   labelled by evidence: a run that had to unpack is `first`, one that
 *   short-circuited is `warm`. Which is which is read from the log, never
 *   assumed. The chat ledger is split at `run-enqueue-enter`, one run each.
 *
 * Usage:
 *   node application/scripts/real-install-report.mjs [options]
 *
 *   --data-dir <path>   dataDir holding logs/api.log (default: auto-probe
 *                       ~/Library/Application Support/{ScienceDiscovery,sd-shell})
 *   --logs-dir <path>   dir holding shell.log (default: auto-probe
 *                       ~/Library/Logs/{ScienceDiscovery,sd-shell})
 *   --out <path>        HTML output path (default: <history-root>/
 *                       real-install/<stamp>/real_report.html)
 *   --history-root <dir> tree holding perf-local/ and real-install/ —
 *                       the trend's history AND this run's snapshot
 *   --json              print the collected data as JSON instead of rendering
 *   --no-html           text summary only, write no file
 *   --budget <scenario> budget table for the chat ledger (default: real)
 *
 * Exit code: 0 = collected and every judged row is ok or within tolerance,
 *            1 = at least one row over its line, 2 = usage / no logs found.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parsePerfTimeline,
  splitSessions,
  sessionKind,
  componentDurations,
  COMPONENT_NAMES,
  API_DOMAIN_COMPONENTS,
  firstChatAccounting,
} from "./lib/parse-perf-timeline.mjs";
import { judgeComponent, judgeSession, BUDGETS, TOLERANCE_RATIO } from "./lib/perf-verdict.mjs";
import { readMetricDoc, readSessionsView } from "./lib/perf-metrics-files.mjs";
// The per-metric prose lives in ONE module so this report and the automation
// report cannot describe the same metric differently. ⑤ in particular is a
// single window row, never a sum of its nested segments — a renderer that
// restates that in its own words is how the two drift apart.
import { glossaryHtml, cardDerivationHtml } from "./lib/perf-metric-glossary.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(here, "..");

// Both names the app may use for its userData tree. Ordered by what a packaged
// build actually writes first, but the probe reads whichever exists — a log
// under the other name is plausible evidence, not a distraction.
const USERDATA_NAMES = ["sd-shell", "ScienceDiscovery"];

// ---------------------------------------------------------------------------
// argv

function parseArgs(argv) {
  const opts = {
    dataDir: null,
    logsDir: null,
    out: null,
    json: false,
    html: true,
    budget: "real",
    historyRoot: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) usage(`--${a.replace(/^--/, "")} needs a value`);
      i += 1;
      return v;
    };
    switch (a) {
      case "--data-dir": opts.dataDir = next(); break;
      case "--logs-dir": opts.logsDir = next(); break;
      case "--out": opts.out = next(); break;
      case "--budget": opts.budget = next(); break;
      case "--history-root": opts.historyRoot = next(); break;
      case "--json": opts.json = true; opts.html = false; break;
      case "--no-html": opts.html = false; break;
      case "-h": case "--help": usage(); break;
      default: usage(`unknown argument ${a}`);
    }
  }
  return opts;
}

function usage(msg) {
  if (msg) console.error(`\x1b[1;31m[real-install] ${msg}\x1b[0m`);
  console.error(`
Usage: node application/scripts/real-install-report.mjs [options]

  --data-dir <path>    dataDir containing logs/api.log (auto-probed if omitted)
  --logs-dir <path>    directory containing shell.log (auto-probed if omitted)
  --out <path>         HTML output path
  --budget <scenario>  budget table: real | first | warm (default: real)
  --history-root <dir> tree holding perf-local/ and real-install/ (default:
                       application/release) — both the trend's read and this
                       run's snapshot write go here
  --json               print collected data as JSON, write nothing
  --no-html            text summary only, write no file

Reads the logs of an app you installed and used yourself. Adds no
instrumentation; reports what the product already wrote.
`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// discovery

/**
 * Probe both userData names and return the first directory that has the file.
 *
 * `leaf` is the path BELOW the name dir; it is joined as ONE segment (or a
 * pre-joined relative path) so the Windows branch can ask for "logs/api.log"
 * under a dataDir without this helper growing a platform split.
 */
function probeDir(base, leaf, fileName) {
  const found = [];
  for (const name of USERDATA_NAMES) {
    const dir = join(base, name, ...(leaf ? [leaf] : []));
    const file = join(dir, fileName);
    if (existsSync(file)) {
      found.push({ name, dir, file, size: statSync(file).size });
    }
  }
  return found;
}

// --- Windows discovery -------------------------------------------------------
//
// Everything above is macOS-shaped: the shell writes ~/Library/Logs/<name>/
// shell.log and the api writes ~/Library/Application Support/<name>/logs/
// api.log. Neither path exists on Windows, and probing them there reports
// "no logs found" for a machine that is full of them.
//
// The Windows layout is decided in application/src/platform/win32.ts and
// application/src/wizard-state.ts:
//
//   shell.log  <installDir>\logs\shell.log
//              win32.ts shellLogDirPackagedWin32 = dirname(exe) + "logs".
//              The install dir is NOT guessable (the user picks it in the
//              wizard), so it is read from the uninstall registry entry —
//              the only place NSIS records where it actually landed.
//   api.log    <dataDir>\logs\api.log
//              dataDir is the wizard's persisted choice, mirrored as plain
//              text in %APPDATA%\sd-shell\data-dir.txt for the uninstaller.
//              wizard-state.json carries the same value as JSON.
//
// Both are read, never assumed: a registry entry can be stale (the ghost-key
// case installer.nsh self-heals) and a hand-edited data-dir.txt once named a
// directory that was not this product's data at all (installer.nsh W28 guard
// exists for exactly that). A candidate only counts when the log file is
// really there and non-empty — the same evidence rule probeDir() uses.

const IS_WIN = process.platform === "win32";

/** Read the install dir NSIS recorded, from the per-user uninstall entry. */
function windowsInstallDirFromRegistry() {
  if (!IS_WIN) return null;
  try {
    // reg.exe, not a PowerShell call: this script must run under plain node
    // on a machine that has no pwsh, and `reg query` ships with Windows.
    const out = execFileSync("reg", [
      "query",
      "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
      "/s",
      "/f",
      "ScienceDiscovery",
      "/d",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    // The /s /f /d form prints whole keys; UninstallString is the only value
    // that says WHICH tree would be removed (there is no InstallLocation).
    //
    // ANCHORED TO THE LINE START on purpose. `QuietUninstallString` CONTAINS
    // the string `UninstallString`, so an unanchored regex takes whichever of
    // the two reg.exe happens to print first — verified against the real key:
    // with Quiet first, the loose form returned the Quiet value. Both point at
    // the same uninstaller today, so the wrong pick is silent — which is
    // exactly the kind of defect that only shows up when a future build ships
    // a Quiet string pointing somewhere else. Requiring the value name to
    // start the line (after indent) makes the match the UninstallString value
    // and nothing else.
    const m = /(?:^|\n)[ \t]*UninstallString[ \t]+REG_SZ[ \t]+"([^"]+)"/i.exec(out);
    if (!m) return null;
    // "D:\path\Uninstall ScienceDiscovery.exe" /currentuser -> D:\path
    return dirname(m[1]);
  } catch {
    // reg missing, key absent, or no match: fall through to the other probes.
    return null;
  }
}

/** The wizard's persisted dataDir, as the uninstaller reads it. */
function windowsDataDirFromWizard() {
  if (!IS_WIN) return null;
  const appData = process.env.APPDATA;
  if (!appData) return null;
  const out = [];
  const seen = new Set();
  const add = (dir, via) => {
    // Deduplicated: the plain-text mirror and the JSON state carry the SAME
    // value (wizard-state.ts writes one from the other), and both userData
    // names can exist on one machine. Without this the same api.log reaches
    // the candidate list twice and the "probed:" line reports one path as two
    // probes.
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    out.push({ dir, via });
  };
  for (const name of USERDATA_NAMES) {
    // Plain-text mirror first (what NSIS reads), then the JSON state.
    try {
      const mirror = join(appData, name, "data-dir.txt");
      if (existsSync(mirror)) add(readFileSync(mirror, "utf8").trim(), `${name}/data-dir.txt`);
    } catch { /* unreadable mirror */ }
    try {
      const state = join(appData, name, "wizard-state.json");
      if (existsSync(state)) add(String(JSON.parse(readFileSync(state, "utf8"))?.dataDir ?? "").trim(), `${name}/wizard-state.json`);
    } catch { /* unreadable/corrupt state */ }
  }
  // A recorded path that no longer exists is deliberately NOT filtered here.
  //
  // Measured on the dev box this was written on: %APPDATA%\sd-shell\
  // data-dir.txt said `D:\tmp` and %APPDATA%\ScienceDiscovery\data-dir.txt
  // said `D:\sd-w30-cold`, and neither directory existed — both were left by
  // earlier throwaway runs. Such a path can never become a candidate anyway:
  // discoverWindows() only admits a dir whose logs/api.log is really on disk.
  // An earlier version filtered on isDirectory() here and claimed it kept the
  // "probed:" line honest; mutation testing showed removing that filter turned
  // no test red, because it changed nothing the candidate list depends on.
  // The honest statement is the one above: dead paths are harmless, and the
  // existence check that matters lives where the candidate is actually built.
  return out;
}

function discover(opts) {
  if (IS_WIN) {
    return discoverWindows(opts);
  }
  const home = homedir();
  const appSupport = join(home, "Library", "Application Support");
  const logsRoot = join(home, "Library", "Logs");

  const apiCandidates = opts.dataDir
    ? [{ name: "explicit", dir: opts.dataDir, file: join(opts.dataDir, "logs", "api.log"), size: existsSync(join(opts.dataDir, "logs", "api.log")) ? statSync(join(opts.dataDir, "logs", "api.log")).size : 0 }]
    : probeDir(appSupport, null, join("logs", "api.log"));

  const shellCandidates = opts.logsDir
    ? [{ name: "explicit", dir: opts.logsDir, file: join(opts.logsDir, "shell.log"), size: existsSync(join(opts.logsDir, "shell.log")) ? statSync(join(opts.logsDir, "shell.log")).size : 0 }]
    : probeDir(logsRoot, null, "shell.log");

  return { apiCandidates, shellCandidates, appSupport, logsRoot };
}

/**
 * Windows counterpart of discover().
 *
 * Same return shape as the macOS branch, so pick() and everything downstream
 * are unchanged. What differs is where the two ledgers live: the shell log
 * hangs off the INSTALL dir and the api log off the DATA dir, and both dirs
 * are user-chosen, so each is read from the place the product recorded it
 * rather than probed from a fixed root.
 */
function discoverWindows(opts) {
  const apiCandidates = [];
  const shellCandidates = [];

  if (opts.dataDir) {
    const file = join(opts.dataDir, "logs", "api.log");
    apiCandidates.push({ name: "explicit", dir: opts.dataDir, file, size: existsSync(file) ? statSync(file).size : 0 });
  } else {
    for (const { dir, via } of windowsDataDirFromWizard() ?? []) {
      const file = join(dir, "logs", "api.log");
      if (existsSync(file)) apiCandidates.push({ name: via, dir, file, size: statSync(file).size });
    }
  }

  if (opts.logsDir) {
    const file = join(opts.logsDir, "shell.log");
    shellCandidates.push({ name: "explicit", dir: opts.logsDir, file, size: existsSync(file) ? statSync(file).size : 0 });
  } else {
    const installDir = windowsInstallDirFromRegistry();
    if (installDir) {
      const dir = join(installDir, "logs");
      const file = join(dir, "shell.log");
      if (existsSync(file)) shellCandidates.push({ name: "registry", dir, file, size: statSync(file).size });
    }
  }

  return {
    apiCandidates,
    shellCandidates,
    appSupport: process.env.APPDATA ?? null,
    logsRoot: null,
  };
}

function pick(candidates, label) {
  const usable = candidates.filter((c) => c.size > 0);
  if (!usable.length) return null;
  // Biggest wins: a live tree grows, a stale one does not. Reported either way
  // so a surprising choice is visible rather than silent.
  usable.sort((a, b) => b.size - a.size);
  return { ...usable[0], all: candidates };
}

// ---------------------------------------------------------------------------
// collection: launch ledger

/**
 * Split the shell ledger into launch sessions at `module-load`.
 *
 * splitSessions() already does exactly this and is what the CI gate judges
 * with, so reusing it keeps one definition of a launch. The kind is read from
 * evidence (did bootstrapping unpack?) rather than from a flag.
 */
/**
 * Split the shell ledger into launch sessions at `module-load`.
 *
 * A REAL restart always re-runs module-load. A window RELOAD (the user hits
 * refresh, or the window is re-shown) does not: the main process keeps its
 * uptime, so the perf lines it re-emits carry the ORIGINAL elapsed origin and
 * land with no module-load in front of them. splitSessions() would treat that
 * tail as another session, and because its elapsed values are measured from
 * the first launch, the session would report numbers like shell-ui=1246569ms
 * (20.8 minutes) or a negative -- arithmetically real, factually meaningless.
 *
 * So a session is only kept when it owns a module-load. Anything after the
 * last one without a fresh module-load is a reload tail: counted, named, and
 * excluded from the numbers rather than silently averaged in.
 */
function launchSessions(shellText) {
  const events = parsePerfTimeline(shellText);
  const sessions = splitSessions(events);
  const kept = [];
  const reloadTails = [];
  sessions.forEach((session, index) => {
    const hasModuleLoad = session.some((e) => e.domain === "shell" && e.event === "module-load");
    if (!hasModuleLoad) {
      reloadTails.push(describeReloadTail(session, index, session));
      return;
    }
    // A reload WITHIN a session: module-load ran once, but the window was
    // loaded twice. The real log shows exactly this -- module-load at
    // 12:11:07, loadUi+AGENT-READY at 12:11:12 (watchAttempts=10, healthy),
    // then loadUi elapsed=1251668ms again at 12:31:59 (watchAttempts=0).
    // The second one is the window being re-shown 21 minutes later on the
    // SAME process, so its elapsed values still count from the first launch.
    // Cutting at the second loadUi keeps the launch that actually happened
    // and separates the re-show, instead of letting a 20-minute number stand
    // in for a 5-second startup.
    //
    // The cut is at loadUi, NOT AGENT-READY: loadUi and loadUi-loadURL are
    // emitted a millisecond before AGENT-READY on the same path, so cutting
    // at AGENT-READY would leave the reload's own loadUi-loadURL behind and
    // shell-ui would pair the HEALTHY agent-ready with a line 21 minutes in
    // its future -- the absurd number would survive the cut.
    const cut = secondWindowLoadIndex(session);
    const launchPart = cut < 0 ? session : session.slice(0, cut);
    const tailPart = cut < 0 ? [] : session.slice(cut);
    kept.push({
      index: kept.length,
      kind: sessionKind(session),
      durations: durationsByName(launchPart),
      startedAt: isoOf(launchPart[0]),
      endedAt: isoOf(launchPart[launchPart.length - 1]),
      events: launchPart.length,
      // Kept for judging only. judgeSession() wants the event list, and the
      // pair arithmetic must run over exactly the slice that survived the cut
      // above -- re-deriving it from `durations` is impossible. Stripped
      // before the data leaves this function's callers (see main()).
      raw: launchPart,
    });
    if (tailPart.length) reloadTails.push(describeReloadTail(tailPart, index, session));
  });
  return { sessions: kept, reloadTails };
}

/** ISO timestamp of an event, or null. Events carry epoch ms, not a string. */
function isoOf(event) {
  return event && typeof event.atMs === "number" ? new Date(event.atMs).toISOString() : null;
}

/**
 * Index of the SECOND window load in a session, or -1 when there is only one.
 *
 * The marker is `loadUi`: it is emitted once per window load, it starts the
 * reload's own cluster of lines, and it sits BEFORE the AGENT-READY that
 * closes that cluster. A second loadUi inside a single module-load session
 * therefore means the window was loaded again without the process
 * restarting -- the evidence that distinguishes a re-show from a restart,
 * since both produce the same loadUi / agent-ready pair.
 *
 * AGENT-READY would be the wrong cut even though it is the more obvious
 * "launch finished" marker: loadUi and loadUi-loadURL precede it by ~1ms, so
 * a cut at AGENT-READY leaves the reload's loadUi-loadURL in the launch part
 * and shell-ui pairs a healthy AGENT-READY with a line 21 minutes in its
 * future. The cut has to be at the first line of the cluster, not the last.
 */
function secondWindowLoadIndex(session) {
  let seen = 0;
  for (let i = 0; i < session.length; i += 1) {
    if (session[i].domain === "shell" && session[i].event === "loadUi") {
      seen += 1;
      if (seen === 2) return i;
    }
  }
  return -1;
}

/**
 * Describe an excluded tail so the report can say WHY it was excluded.
 *
 * The tell is arithmetic, not opinion: `shell-ui` is AGENT-READY -> loadUi,
 * and both are elapsed values from the ORIGINAL sdPerfT0. In a reload tail
 * they land as 1246569ms (20.8 minutes) or negative -- values that belong to
 * no launch. Printing them beside the reason is what makes the exclusion
 * auditable rather than a silent drop.
 */
function describeReloadTail(tail, sessionIndex, wholeSession) {
  const durations = durationsByName(tail);
  const agentReady = tail
    .filter((e) => e.domain === "shell" && e.event === "AGENT-READY")
    .map((e) => Number(/elapsed=(\d+)ms/.exec(e.raw)?.[1] ?? NaN))
    .filter((n) => Number.isFinite(n));
  const loadUi = tail
    .filter((e) => e.domain === "shell" && e.event === "loadUi")
    .map((e) => Number(/elapsed=(\d+)ms/.exec(e.raw)?.[1] ?? NaN))
    .filter((n) => Number.isFinite(n));
  return {
    sessionIndex,
    startedAt: isoOf(tail[0]),
    endedAt: isoOf(tail[tail.length - 1]),
    events: tail.length,
    shellUi: durations["shell-ui"] ?? null,
    // The raw elapsed values are the evidence: they are measured from the
    // FIRST launch's sdPerfT0, so on a re-show they read as minutes. Keeping
    // them in the report is what lets a reader check the exclusion instead of
    // taking it on trust.
    agentReadyElapsed: agentReady,
    loadUiElapsed: loadUi,
    // No module-load of its own is the cleaner proof, when the tail IS a whole
    // session; a tail cut out of a session relies on the second loadUi.
    reason: wholeSession === tail
      ? "no module-load: the process did not restart, so these lines carry an origin from before them"
      : "second loadUi in one module-load session: the window was re-shown, not relaunched",
  };
}

// ---------------------------------------------------------------------------
// collection: install

/**
 * Reconstruct when the .app landed compared to when it was first launched.
 *
 * The install itself leaves no perf marker: it is `hdiutil attach` + a Finder
 * copy, and the product is not running to time it. What IS recoverable is the
 * bundle's own creation timestamp (written by the copy) and the dataDir's
 * creation timestamp (written on first launch). The gap between them is the
 * "sat there before opening it" interval, not the copy duration -- so this
 * reports the two facts and the derived gap, and does NOT claim the gap is
 * install time. A wrong number here would be worse than none.
 *
 * APPS_DIR is deliberately fixed: the bundle lives in /Applications because a
 * user put it there, so that path is evidence, not an assumption to probe.
 *
 * On Windows the same shape is filled from the install dir NSIS recorded
 * (windowsInstallFacts below). Two fields mean different things there and are
 * named for what they are: `installerPath`/`installerSizeBytes` is the setup
 * .exe the user ran (the counterpart of the DMG), and `piecesMB` comes from
 * the install's OWN resources/version.json -- the same file, same field,
 * perf-1-installer-size.mjs reads, so ① needs no directory walk and cannot
 * drift from the gate's own numbers.
 */
function installFacts() {
  if (IS_WIN) return windowsInstallFacts();
  const appPath = "/Applications/ScienceDiscovery.app";
  const dataRoot = join(homedir(), "Library", "Application Support");
  const candidates = USERDATA_NAMES.map((n) => join(dataRoot, n)).filter((p) => existsSync(p));
  const facts = {
    appPath,
    appExists: existsSync(appPath),
    version: null,
    bundleCreatedAt: null,
    bundleSizeBytes: null,
    // The DMG the user actually installed from. The bytes are the bytes: this
    // number is identical to the automation's size.json installer figure when
    // both came from the same build, and showing it is what lets the six-metric
    // report put a real measurement next to the automation's budget line
    // instead of leaving ① with no real-side value at all.
    dmgPath: null,
    dmgSizeBytes: null,
    dataDirCreatedAt: null,
    dataDir: null,
    gapMs: null,
  };
  if (facts.appExists) {
    try { facts.bundleCreatedAt = statSync(appPath).birthtimeMs; } catch { /* fs without birthtime */ }
    try {
      const plist = join(appPath, "Contents", "Info.plist");
      const out = execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" });
      facts.version = JSON.parse(out).CFBundleShortVersionString ?? null;
    } catch { /* plutil missing or unreadable plist: version stays null */ }
    try {
      // `du -sk` rather than a recursive walk: the bundle is ~1.8G across
      // ~30k files, and walking it to report a size would cost more than the
      // report is worth.
      const out = execFileSync("du", ["-sk", appPath], { encoding: "utf8" });
      facts.bundleSizeBytes = Number(out.split(/\s+/)[0]) * 1024;
    } catch { /* du unavailable */ }
  }
  // The pieces inside the bundle, measured the same way perf-1-installer-size weighs
  // them, so ①'s real column can fill every row it has a real answer for
  // instead of only the installer total. `du -sk` per piece: the gate reports
  // these as the installed payload, and they are the same directories.
  facts.piecesMB = null;
  if (facts.appExists) {
    const res = join(appPath, "Contents", "Resources");
    const pieces = { backend: "backend", "envs-template": "envs-template", python: "python", micromamba: "micromamba" };
    const out = {};
    for (const [key, leaf] of Object.entries(pieces)) {
      const p = join(res, leaf);
      if (!existsSync(p)) continue;
      try {
        const kb = Number(execFileSync("du", ["-sk", p], { encoding: "utf8" }).split(/\s+/)[0]);
        out[key] = Math.round((kb / 1024) * 10) / 10;
      } catch { /* skip unreadable piece */ }
    }
    if (Object.keys(out).length > 0) facts.piecesMB = out;
  }
  // The DMG in Downloads is evidence of the distribution size — the same
  // artifact the automation's perf-1-installer-size weighed. Newest wins: a user who
  // tried several builds installed from the last one they downloaded.
  try {
    const dl = join(homedir(), "Downloads");
    let best = null;
    for (const n of readdirSync(dl)) {
      if (!/^ScienceDiscovery-.*\.dmg$/i.test(n)) continue;
      const p = join(dl, n);
      try {
        const st = statSync(p);
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, size: st.size, mtimeMs: st.mtimeMs };
      } catch { /* skip unreadable */ }
    }
    if (best) { facts.dmgPath = best.path; facts.dmgSizeBytes = best.size; }
  } catch { /* no Downloads dir: stays null */ }
  for (const dir of candidates) {
    try {
      const st = statSync(dir);
      // Earliest wins: the first launch created one, a later build may have
      // touched the other; the earliest birth is the first-run boundary.
      // birthtimeMs can carry a fractional part on APFS; rounding here keeps
      // the JSON free of numbers like 1796644849898.132 that read as precision
      // the filesystem does not actually have.
      const born = Math.round(st.birthtimeMs);
      if (facts.dataDirCreatedAt === null || born < facts.dataDirCreatedAt) {
        facts.dataDirCreatedAt = born;
        facts.dataDir = dir;
      }
    } catch { /* unreadable */ }
  }
  if (facts.bundleCreatedAt !== null && facts.dataDirCreatedAt !== null) {
    facts.gapMs = facts.dataDirCreatedAt - facts.bundleCreatedAt;
  }
  return facts;
}

/**
 * Windows counterpart of installFacts().
 *
 * Same field NAMES wherever the two platforms mean the same thing, so the
 * renderers need no branch: `appPath` is the install root, `bundleSizeBytes`
 * the installed tree's bytes, `dmgPath`/`dmgSizeBytes` the setup .exe the user
 * actually ran. Two Windows-only fields are added rather than overloaded:
 * `installerName` (the .exe, where the macOS side says "DMG") and
 * `piecesSource`, which says WHERE piecesMB came from.
 *
 * piecesMB is read from the install's OWN resources/version.json — the same
 * file and the same field perf-1-installer-size.mjs reads (its argv[1] is that
 * manifest). Measured on the v0.4.0 Windows package, both sides report
 * backend 852.2 / envs-template 316.2 / python 68.4 / micromamba 10.8, so ①'s
 * real column and the gate's line are the same quantity by construction
 * instead of by a directory walk that would round differently.
 *
 * The installed tree IS still walked, for bundleSizeBytes: measured 29639
 * files / 1531.4 MB in 405 ms, which is cheap enough to be worth reporting
 * (the macOS comment calls a ~30k-file walk too expensive; that is a `du -sk`
 * spawn on APFS, not this). The walk's total is deliberately NOT compared
 * against the pieces sum as a check — the difference (283.8 MB here) is the
 * Electron shell and runtime, which the gate never budgeted.
 */
function windowsInstallFacts() {
  const installDir = windowsInstallDirFromRegistry();
  const facts = {
    appPath: installDir,
    appExists: installDir !== null && existsSync(installDir),
    version: null,
    bundleCreatedAt: null,
    bundleSizeBytes: null,
    dmgPath: null,
    dmgSizeBytes: null,
    dataDirCreatedAt: null,
    dataDir: null,
    gapMs: null,
    piecesMB: null,
    piecesSource: null,
    installerName: "安装包",
    // Declared here, not at the read below, so a machine with no install at
    // all still carries the three ② fields. The early `return facts` this
    // replaces skipped them entirely, which left installRows() falling
    // through to its generic 没有读到安装耗时 instead of naming
    // `no-install-dir` — the one reason that is actually true on such a host.
    installDurationMs: null,
    installDurationSource: null,
    installDurationReason: null,
  };
  // The install-dir reads are guarded, NOT short-circuited. An earlier version
  // did `if (!facts.appExists) return facts;` here and that was wrong twice
  // over: the Downloads scan below sat AFTER the return, so a machine with no
  // install never looked for the setup .exe it was asked about — ① read
  // `missing` instead of the over-the-line value the artifact carries, and the
  // report exited 0 for a 900MB installer against an 830MB line. The macOS
  // branch has always guarded its own block and scanned Downloads
  // unconditionally; this now matches it. ① describes the artifact the user
  // downloaded, which does not stop existing because the install directory
  // does.
  if (facts.appExists) {
    try { facts.bundleCreatedAt = Math.round(statSync(installDir).birthtimeMs); } catch { /* no birthtime */ }

    // version.json: the manifest the size gate itself reads.
    try {
      const manifest = JSON.parse(readFileSync(join(installDir, "resources", "version.json"), "utf8"));
      facts.version = manifest.appVersion ?? null;
      if (manifest.piecesMB && typeof manifest.piecesMB === "object") {
        facts.piecesMB = manifest.piecesMB;
        facts.piecesSource = "resources/version.json（与体积门禁读同一个文件）";
      }
    } catch { /* unreadable manifest: version and pieces stay null */ }

    // The installed tree's real bytes, for the bundle total.
    try {
      let files = 0;
      let bytes = 0;
      const stack = [installDir];
      while (stack.length) {
        const dir = stack.pop();
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          const p = join(dir, e.name);
          if (e.isDirectory()) { stack.push(p); continue; }
          try { files += 1; bytes += statSync(p).size; } catch { /* vanished mid-walk */ }
        }
      }
      if (files > 0) facts.bundleSizeBytes = bytes;
    } catch { /* unreadable tree: bundle size stays null */ }
  }

  // The setup .exe the user ran: the distribution size, the same artifact
  // perf-1-installer-size weighed. Newest wins — a user who tried several
  // builds installed from the last one they downloaded.
  try {
    const dl = join(homedir(), "Downloads");
    let best = null;
    for (const n of readdirSync(dl)) {
      if (!/^ScienceDiscovery-.*-setup\.exe$/i.test(n)) continue;
      const p = join(dl, n);
      try {
        const st = statSync(p);
        if (!best || st.mtimeMs > best.mtimeMs) best = { path: p, size: st.size, mtimeMs: st.mtimeMs };
      } catch { /* skip unreadable */ }
    }
    if (best) { facts.dmgPath = best.path; facts.dmgSizeBytes = best.size; }
  } catch { /* no Downloads dir: stays null */ }

  // The wizard's dataDir, earliest birth wins — the same "first launch created
  // one" boundary the macOS branch uses.
  for (const { dir } of windowsDataDirFromWizard() ?? []) {
    try {
      const born = Math.round(statSync(dir).birthtimeMs);
      if (facts.dataDirCreatedAt === null || born < facts.dataDirCreatedAt) {
        facts.dataDirCreatedAt = born;
        facts.dataDir = dir;
      }
    } catch { /* unreadable */ }
  }
  if (facts.bundleCreatedAt !== null && facts.dataDirCreatedAt !== null) {
    facts.gapMs = facts.dataDirCreatedAt - facts.bundleCreatedAt;
  }

  // The installer's own clock, for ②. Read here rather than in installRows()
  // because this function already resolved the install dir from the registry
  // and already carries every other fact ① reads — a second lookup would be
  // a second chance to see a different tree than the one the size facts
  // describe.
  const dur = windowsInstallDuration(installDir);
  facts.installDurationMs = dur.ms;
  facts.installDurationSource = dur.source;
  facts.installDurationReason = dur.reason;
  return facts;
}

/**
 * Read the real install's duration out of `install-diagnostics.log`.
 *
 * `installer.nsh` stamps a `GetTickCount64()` into `$PLUGINSDIR` at `.onInit`
 * and subtracts it from a fresh reading at the end of the extraction section
 * (`:646-660`), appending `install duration: N ms (onInit to section tail)`.
 * Nothing else in the product reads that line, which is why ② used to say a
 * real install cannot be timed — a claim this head makes false on Windows.
 *
 * The file is opened in APPEND mode at all three write sites (`:235`, `:612`,
 * `:902`) and nothing in the installer ever deletes or truncates it, so a
 * machine that has installed several times carries several lines.
 *
 * The install currently on disk is the LAST one, and it is identified by its
 * `install start:` marker rather than by "the last duration line in the file"
 * (F19). Those are not the same thing: the duration write is guarded by
 * `${If} $R1 != ""`, so an install whose tick file read failed writes a start
 * marker, an end marker and NO duration line. Scanning the whole file then
 * reports the PREVIOUS install's number as this install's — measured on this
 * head: a log carrying a 99,000 ms line from an earlier install plus a newer
 * install with no duration line returned `ms=99000, reason=null`, and a
 * truncated line (`install duration: 58412`, no ` ms`) slipped past the
 * `unparseable` path the same way by not matching at all.
 *
 * So the log is split at `install start:` and only the last section is read.
 * A section with no duration line is `no-duration-line` — that install did not
 * produce a number — and never falls back to an earlier one.
 *
 * One shape still beat that, and it is why the split alone was not enough
 * (F28). A start marker cut off mid-line — `...] install start`, end of file —
 * is not a boundary, because the regex needs the colon. The reader then saw no
 * marker it could use for the newest install and fell back to reading the whole
 * file, which is how an EARLIER install's number came back as this install's.
 * Measured before this fix: a log carrying a 99,000 ms line plus a newer
 * install whose marker lost its colon returned `ms=99000, reason=null`.
 *
 * Every write site appends `$\r$\n`, so a log whose last character is not a
 * newline carries a write that was cut off — and because the file is append-only
 * and never rewritten, the torn line can only be the LAST one. That makes a
 * torn tail exactly detectable, and it is refused outright rather than parsed.
 *
 * `reason` distinguishes the ways this can come back empty, because
 * "本机无此项" on its own reads as a broken feature when the truth is that
 * this machine's install predates the instrumentation.
 */
export function windowsInstallDuration(installDir) {
  if (!installDir) return { ms: null, source: null, reason: "no-install-dir" };
  const file = join(installDir, "logs", "install-diagnostics.log");
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { ms: null, source: null, reason: "no-log" };
  }
  // A torn tail is refused BEFORE any number is attributed. Every write site
  // appends `$\r$\n` and nothing ever rewrites the file, so a log whose last
  // character is not a newline carries a write that was cut off — and that
  // write can only be the last line. Refusing it is what keeps the guarantee
  // literal: a marker torn before its colon would otherwise be invisible to
  // the split below, the whole-file fallback would run, and an earlier
  // install's number would come back as this install's.
  //
  // The cost is deliberate: a log whose last line was torn AFTER a complete
  // install also loses its number. A warmup line cut off by a power loss
  // takes ② down with it, and the reason names that case, because reporting
  // an earlier install's 99,000 ms as this install's is worse than reporting
  // nothing.
  if (text.length > 0 && !/\n$/.test(text)) {
    return { ms: null, source: null, reason: "torn-log-tail" };
  }
  // Every install that writes a duration line writes its start marker first
  // (`customInit`, `:235`), so the last start marker bounds the install on
  // disk. A log with no start marker at all predates that marker and is read
  // whole, which is the shape the previous code handled and the tests pin.
  const starts = [...text.matchAll(/install start:/g)];
  const section = starts.length ? text.slice(starts[starts.length - 1].index) : text;
  // The sign is matched so a malformed line is reported as `unparseable`
  // rather than as `no-duration-line`: the line IS there, its number is not
  // usable. A tick read inside the same millisecond lands on 0, and a
  // truncated write can leave anything — reporting either as a real "0 ms
  // install" would be the most misleading value this metric could print.
  const matches = [...section.matchAll(/install duration:\s*(-?\d+)\s*ms/g)];
  if (matches.length === 0) {
    // A bare `install duration:` in this section means the write was cut off
    // mid-line: the line is present and its number unreadable, which is
    // `unparseable`. Without this check a truncated line would read as
    // `no-duration-line` and the reason would name the wrong failure.
    if (/install duration:/.test(section)) {
      return { ms: null, source: null, reason: "unparseable" };
    }
    // The log exists but this install carries no duration line: the install
    // ran before the instrumentation shipped, or the line's
    // `sd-install-tick.txt` read failed and the installer skipped the write
    // (it is guarded by `${If} $R1 != ""`).
    return { ms: null, source: null, reason: "no-duration-line" };
  }
  const last = matches[matches.length - 1];
  const ms = Number(last[1]);
  if (!Number.isFinite(ms) || ms <= 0) {
    return { ms: null, source: null, reason: "unparseable" };
  }
  return { ms, source: file, reason: null };
}

// ---------------------------------------------------------------------------
// collection: chat ledger

/**
 * One entry per chat run, split at `run-enqueue-enter`.
 *
 * Grouped by the window's own opening marker rather than by splitSessions()
 * for the reason first-chat-timeline.mjs documents: an api-only fragment (a
 * polled api.log with no shell section) would otherwise be dropped entirely,
 * and the api ledger is precisely what this script exists to read.
 */
function chatRuns(apiText) {
  const events = parsePerfTimeline(apiText);
  const starts = [];
  events.forEach((e, i) => {
    if (e.domain === "api" && e.event === "run-enqueue-enter") starts.push(i);
  });
  const runs = [];
  for (let k = 0; k < starts.length; k += 1) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : events.length;
    const slice = events.slice(from, to);
    const accounting = firstChatAccounting(slice);
    const durations = durationsByName(slice);
    runs.push({
      index: k,
      startedAt: isoOf(slice[0]),
      accounting,
      durations,
    });
  }
  return runs;
}

// ---------------------------------------------------------------------------
// judging

/**
 * componentDurations() returns an ARRAY of {component, durationMs, ...}, not a
 * map — indexing it by name yields undefined and every row would read as a
 * missing pair (i.e. a hang). Convert once, here, so the rest of the file can
 * treat it as the lookup table it looks like.
 */
function durationsByName(session) {
  const map = {};
  for (const row of componentDurations(session)) {
    map[row.component] = row.durationMs ?? null;
  }
  return map;
}

/**
 * Judge a chat run against the chosen budget table.
 *
 * Only components present in the table AND in this ledger are judged. The
 * second condition matters: a launch-table consult (--budget first) carries
 * shell-domain rows like agent-ready, which live in the shell.log and can
 * never appear in an api-only slice. Judging them here would print a column
 * of not-measured rows that says nothing about this run.
 *
 * `skills-import` is in the real table on purpose: it is near 0 on a warm
 * dataDir and ~1.4s on a cold one, and the cold case is the one a real user's
 * first chat pays. A warm run passing trivially is the correct outcome, not a
 * hole in the gate.
 *
 * A component the run should have emitted but did not is NOT reported as ok:
 * a missing pair is exactly what a hang looks like, and quietly dropping it
 * would be the W25 shape (green gate over a wedged product). It reads as
 * `not-measured` with the missing event named, so "the feature did not run"
 * stays distinguishable from "the feature ran and was fast".
 */
function judgeChat(run, budgetTable) {
  const rows = [];
  for (const name of COMPONENT_NAMES) {
    const budget = budgetTable[name];
    if (!budget) continue;
    const ms = run.durations[name];
    // A component this run never emitted has nothing to report here: the row
    // would be a not-measured line repeating itself once per chat and drown
    // the rows that carry information. Components that CAN go missing
    // silently are the reason firstChatAccounting() has its own `complete`
    // flag and `missing` list — that is the honest place to read an
    // incomplete ledger from, and this report prints it per run.
    if (ms === null || ms === undefined) continue;
    rows.push(withLines(judgeComponent(name, ms, null, budget), budget));
  }
  return rows;
}

/**
 * Attach the line each row was actually judged against.
 *
 * judgeComponent() reports `budget = hangMs` on an `ok` row (the value it had
 * to stay under absolutely) and `budget = regressionLine` on a regression. That
 * is correct for the gate but wrong for a reader: "shell-boot 3744ms, 判定线
 * 30000ms" reads like 8x of headroom when the regression line is 8638ms and
 * the row is at 43% of it. Both numbers are shown, labelled, so the slack the
 * row really has is visible.
 */
function withLines(row, budget) {
  const regressionLineMs = Math.round(budget.baselineMs * TOLERANCE_RATIO);
  return { ...row, regressionLineMs, hangMs: budget.hangMs };
}

function summarize(rows) {
  return rows.reduce(
    (acc, r) => {
      acc[r.verdict] = (acc[r.verdict] ?? 0) + 1;
      return acc;
    },
    { ok: 0, regression: 0, hang: 0, blocked: 0, skipped: 0 },
  );
}

// ---------------------------------------------------------------------------
// judging: launches
//
// A launch is judged against the table for its OWN kind (first vs warm), never
// the chat table: --budget names the scenario for the CHAT ledger, while a
// launch's table is a property of the launch itself. A warm start measured
// against first-init lines would pass everything (first baselines are ~3x
// looser) and the report would go quiet exactly when startup regressed.
//
// This is also where the user's question -- "the report only had chats, where
// is the cold start" -- is answered: the shell ledger carries ten components
// per launch and they were being parsed, then thrown away.

function judgeLaunch(session, budgets) {
  const table = session.kind ? budgets[session.kind] : null;
  if (!table) {
    // sessionKind() is null when no bootstrapPackaged-enter flag exists
    // (attach/reuse paths). judgeSession() refuses to guess, and so do we:
    // the rows come back empty with a note rather than silently green.
    return { rows: [], summary: summarize([]), note: "session kind unknown (no bootstrapPackaged-enter flag) — refusing to guess" };
  }
  const judged = judgeSession(session.raw, budgets);
  // The api-domain (first-chat) components are structurally unmeasurable in a
  // shell.log session -- they live in api.log, which this slice by definition
  // does not contain. judgeSession() already marks them `skipped` rather than
  // `hang`, but printing nine skipped rows under every launch buries the ten
  // rows that were actually measured. They are judged where they belong: in
  // the chat sections. Dropping them here is a display decision only.
  const rows = judged.rows
    .filter((r) => !API_DOMAIN_COMPONENTS.includes(r.component))
    .map((r) => withLines(r, table[r.component]));
  return { rows, summary: summarize(rows), note: judged.note };
}

// ---------------------------------------------------------------------------
// rendering

function renderText(data) {
  const out = [];
  const ins = data.install;
  out.push("");
  out.push(`logs read`);
  out.push(`  api.log    ${data.sources.api.file}  (${data.sources.api.size} bytes, userData "${data.sources.api.name}")`);
  out.push(`  shell.log  ${data.sources.shell.file}  (${data.sources.shell.size} bytes, userData "${data.sources.shell.name}")`);

  // --- install ------------------------------------------------------------
  // No perf marker exists for the install itself (nothing is running to time
  // a Finder copy), so this section reports the FACTS that are recoverable and
  // refuses to dress them up as a duration.
  out.push("");
  out.push(`install`);
  if (!ins.appExists) {
    out.push(`  ${ins.appPath} not found — reading a machine the app is not on`);
  } else {
    out.push(`  bundle     ${ins.appPath}`);
    out.push(`  version    ${ins.version ?? "unknown"}   size ${ins.bundleSizeBytes ? (ins.bundleSizeBytes / 1024 ** 3).toFixed(2) + " GB" : "unknown"}`);
    out.push(`  dmg        ${ins.dmgPath ?? "not found"}${ins.dmgSizeBytes ? "  " + (ins.dmgSizeBytes / 1024 ** 2).toFixed(1) + " MB" : ""}`);
    out.push(`  copied at  ${ins.bundleCreatedAt ? new Date(ins.bundleCreatedAt).toISOString() : "unknown"}  (bundle birthtime)`);
    out.push(`  first run  ${ins.dataDirCreatedAt ? new Date(ins.dataDirCreatedAt).toISOString() : "unknown"}  (dataDir birthtime)`);
    if (ins.gapMs !== null) {
      const m = Math.round(ins.gapMs / 60000);
      out.push(`  gap        ${m} min between the copy landing and the first launch`);
      out.push(`             (NOT install time — it is how long the app sat there before being opened)`);
    }
  }

  // --- launches -----------------------------------------------------------
  out.push("");
  out.push(`launch sessions (${data.launches.length})   table: first / warm per session kind`);
  for (const s of data.launches) {
    const unpack = s.durations.unpack;
    const short = unpack === null ? "unpack skipped (short-circuit)" : `unpack ${fmt(unpack)}ms`;
    const head = s.summary
      ? `ok ${s.summary.ok}  reg ${s.summary.regression}  hang ${s.summary.hang}  blocked ${s.summary.blocked}`
      : "not judged";
    out.push("");
    out.push(`  #${s.index + 1}  kind=${s.kind ?? "unknown"}  ${s.startedAt ?? ""}  ${short}   [${head}]`);
    if (s.note) out.push(`      note: ${s.note}`);
    for (const r of s.rows) {
      const value = r.durationMs === null ? "—" : `${fmt(r.durationMs)}ms`;
      const line = r.verdict === "ok"
        ? `ok            ${value.padStart(8)}   (回归线 ${fmt(r.regressionLineMs)}ms)`
        : r.verdict === "skipped" || r.verdict === "blocked"
        ? `${r.verdict.padEnd(13)} ${value.padStart(8)}  (${r.note ?? `blocked by ${r.blockedBy}`})`
        : `${r.verdict.padEnd(13)} ${value.padStart(8)}  (回归线 ${fmt(r.regressionLineMs)}ms, 挂死线 ${fmt(r.hangMs)}ms)`;
      out.push(`      ${r.component.padEnd(20)} ${line}`);
    }
  }
  if (data.reloadTails.length) {
    out.push("");
    out.push(`excluded from the launch numbers (${data.reloadTails.length})`);
    for (const t of data.reloadTails) {
      out.push(`  tail @ ${t.startedAt ?? "?"}  ${t.events} events  shell-ui=${t.shellUi === null ? "—" : fmt(t.shellUi) + "ms"}`);
      const raw = [
        t.loadUiElapsed?.length ? `loadUi elapsed=${t.loadUiElapsed.join("/")}ms` : null,
        t.agentReadyElapsed?.length ? `AGENT-READY elapsed=${t.agentReadyElapsed.join("/")}ms` : null,
      ].filter(Boolean).join(", ");
      if (raw) out.push(`      evidence: ${raw}`);
      out.push(`      why: ${t.reason}`);
    }
  }

  // --- chats --------------------------------------------------------------
  out.push("");
  out.push(`chat runs (${data.chats.length})  budget=${data.budgetName}`);
  for (const c of data.chats) {
    const acc = c.accounting;
    out.push("");
    out.push(`  run #${c.index + 1}  ${c.startedAt ?? ""}`);
    if (!acc.complete) {
      // An incomplete ledger is reported as such, loudly: a partial sum
      // compared against the window is the "looks measured, means nothing"
      // shape this whole report exists to avoid.
      out.push(`    *** LEDGER INCOMPLETE — parts do not span the window ***`);
      for (const m of acc.missing ?? []) out.push(`      missing: ${m}`);
    } else {
      out.push(`    window ${fmt(acc.windowMs)}ms = parts ${fmt(acc.sumMs)}ms  residual ${fmt(acc.residualMs)}ms`
        + (acc.residualMs === 0 ? "  (balances)" : "  *** DOES NOT BALANCE ***"));
    }
    if (acc.parts?.length) {
      for (const p of acc.parts) {
        out.push(`      ${(p.key ?? "").padEnd(28)} ${String(fmt(p.ms)).padStart(8)}ms`
          + (p.kind === "gap" ? "   (idle)" : ""));
      }
    }
    if (acc.nested?.length) {
      out.push(`    nested (measured, contained above — never added in)`);
      for (const p of acc.nested) {
        out.push(`      ${(p.key ?? "").padEnd(28)} ${String(fmt(p.ms)).padStart(8)}ms   inside ${p.inside}`);
      }
    }
    if (c.rows.length) {
      out.push(`    judged:`);
      for (const r of c.rows) {
        const line = r.verdict === "ok"
          ? `ok           ${fmt(r.durationMs)}ms   (回归线 ${fmt(r.regressionLineMs)}ms)`
          : r.verdict === "not-measured"
          ? `not-measured — (this run emitted no pair)`
          : `${r.verdict.padEnd(12)} ${fmt(r.durationMs)}ms  (回归线 ${fmt(r.regressionLineMs)}ms, 挂死线 ${fmt(r.hangMs)}ms)`;
        out.push(`      ${r.component.padEnd(20)} ${line}`);
      }
    }
  }

  out.push("");
  out.push(`verdict: ${data.verdict}`);
  if (data.verdict !== "pass") {
    // All three streams are named, including 安装包. The total already counted
    // the size verdict, so omitting it from the breakdown printed a total that
    // its own parts did not add up to — "1 row(s) over their line (启动 0, 对话
    // 0)" — and sent the reader looking for a launch or chat that overran.
    out.push(`  ${data.failures.total} row(s) over their line`
      + ` (启动 ${data.failures.launches}, 对话 ${data.failures.chats}`
      + `, 安装包 ${data.failures.size ?? 0})`);
  }
  out.push("");
  return out.join("\n");
}


function fmt(n, digits = 0) {
  return n === null || n === undefined ? "—" : n.toFixed(digits);
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------------------------------------------------------------------------
// history: the two chains the trend draws
//
// Report 1 outlines the automation chain. Report 2 has to answer the other
// half of the question — what did the machine in front of the user do — and
// put it next to the automation's number instead of on a page of its own. So
// the trend carries two series on ONE clock:
//
//   自动化  release/perf-local/<stamp>/{size,install,sessions,uninstall}.json
//           the same chain report 1 reads, each point at that run's own
//           generatedAt.
//   实测    release/real-install/<stamp>/real.json — written by THIS script at
//           the end of every real run, so the second real run draws a line
//           instead of repeating a dot.
//
// Both are read off disk. Nothing here probes the host at render time: a
// report rendered on a CI runner from a mac artifact must print the mac's
// numbers, never the runner's.
const STAMP_RE = /^\d{8}-\d{6}$/;

// The ninth api-domain row. sessions.json carries it and API_DOMAIN_COMPONENTS
// does not list it, so a filter written against that list alone drops it from
// or leaks it into the wrong card (the same trap that put a chat window inside
// ④ in report 1 — see CHAT_ONLY_COMPONENTS there).
const CHAT_ONLY_COMPONENTS = [...API_DOMAIN_COMPONENTS, "first-chat-e2e"];

// Ranking for "the worst thing these rows say". `not-applicable` and
// `skipped` sit at the bottom: neither is a measurement, so neither may bury
// a real verdict — but a card with ONLY those must not read green either.
const SEVERITY = {
  hang: 5, regression: 4, blocked: 3, "not-judged": 2, missing: 2,
  ok: 1, skipped: 0, "not-applicable": 0,
};

export function worstOf(rows) {
  let worst = "ok";
  let seen = false;
  for (const r of rows) {
    const v = r.verdict ?? "not-judged";
    if (!seen || (SEVERITY[v] ?? 0) > (SEVERITY[worst] ?? 0)) worst = v;
    seen = true;
  }
  return seen ? worst : "not-judged";
}

function readJsonOr(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function stampDirs(root) {
  try {
    return readdirSync(root).filter((d) => STAMP_RE.test(d)).sort();
  } catch {
    return [];
  }
}

/** "20261207-161928" -> epoch ms. A stamp is machine-local by construction. */
function stampEpoch(stamp) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(String(stamp ?? ""));
  if (!m) return NaN;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

/**
 * The automation chain, oldest first.
 *
 * A run dir missing one of the four documents is still a run: the one-click
 * local chain writes size/install first and sessions/uninstall minutes later,
 * and dropping a half-written dir would punch a hole in every curve it had
 * already contributed a point to. Each doc is read independently.
 */
function automationHistory(historyRoot) {
  const root = join(historyRoot, "perf-local");
  const runs = [];
  for (const stamp of stampDirs(root)) {
    const dir = join(root, stamp);
    // Read through the shared name table (new name first, legacy as fallback)
    // so a perf-local dir written before the rename still feeds this report.
    // ③④⑤ come back as ONE session array via readSessionsView — reading the
    // three metrics separately would open a legacy `sessions.json` three times
    // and count every launch row three times.
    const size = readMetricDoc(dir, "1-installer-size")?.doc ?? null;
    const install = readMetricDoc(dir, "2-install-duration")?.doc ?? null;
    const uninstall = readMetricDoc(dir, "6-uninstall-residue")?.doc ?? null;
    const view = readSessionsView(dir);
    const sessions = view.doc && !view.doc.parseError ? view.doc : null;
    if (!size && !install && !sessions && !uninstall) continue;
    const docs = { size, install, sessions, uninstall };
    const iso = docs.sessions?.generatedAt || docs.size?.generatedAt
      || docs.install?.generatedAt || docs.uninstall?.generatedAt || null;
    const t = iso ? Date.parse(iso) : stampEpoch(stamp);
    if (!Number.isFinite(t)) continue;
    runs.push({ stamp, t, ...docs });
  }
  runs.sort((a, b) => a.t - b.t);
  return runs;
}

/** The real chain, oldest first, one snapshot per real run. */
function realHistory(historyRoot, skipSnapshot) {
  const root = join(historyRoot, "real-install");
  const runs = [];
  const skip = skipSnapshot ? resolve(skipSnapshot) : null;
  for (const stamp of stampDirs(root)) {
    const file = join(root, stamp, "real.json");
    if (skip && resolve(file) === skip) continue;
    const doc = readJsonOr(file);
    if (!doc || !doc.metrics) continue;
    const t = Date.parse(doc.generatedAt);
    if (!Number.isFinite(t)) continue;
    runs.push({ stamp, t, doc });
  }
  runs.sort((a, b) => a.t - b.t);
  return runs;
}

// ---------------------------------------------------------------------------
// metric extraction: one value per metric per chain

/** One automation run's point for a metric, or null when it has none. */
function automationMetric(run, id) {
  if (id === "size") {
    const row = (run.size?.rows || []).find((r) => r.component === "installer");
    if (!row || typeof row.durationMs !== "number") return null;
    return { v: row.durationMs, verdict: row.verdict, budget: row.budget ?? null };
  }
  if (id === "install") {
    const row = (run.install?.rows || []).find((r) => r.component === "install-dit");
    if (!row || typeof row.durationMs !== "number") return null;
    return { v: row.durationMs, verdict: row.verdict, budget: row.budget ?? null };
  }
  if (id === "session-first" || id === "session-warm") {
    // The card-level point is the SUM of that run's measured shell components
    // — the same definition report 1 uses, so the two reports' ③ curves are
    // the same quantity and can share an axis. It is a drift signal, not
    // wall-clock: the components overlap the boot in places.
    const kind = id === "session-first" ? "first" : "warm";
    const s = (run.sessions?.sessions || []).find((x) => x.kind === kind);
    if (!s) return null;
    const rows = (s.rows || []).filter((r) => !CHAT_ONLY_COMPONENTS.includes(r.component));
    const measured = rows.filter((r) => typeof r.durationMs === "number");
    if (measured.length === 0) return null;
    return {
      v: measured.reduce((n, r) => n + r.durationMs, 0),
      verdict: worstOf(rows),
      budget: measured.reduce((n, r) => n + (typeof r.budget === "number" ? r.budget : 0), 0),
    };
  }
  if (id === "first-chat") {
    // The end-to-end window, never a sum of the api segments: they nest
    // (agent-build wraps skills-import, first-byte contains model-dispatch),
    // so adding them double-counts the very window being reported.
    let row = null;
    for (const s of run.sessions?.sessions || []) {
      const hit = (s.rows || []).find((r) => r.component === "first-chat-e2e" && typeof r.durationMs === "number");
      if (hit) { row = hit; break; }
    }
    if (!row) return null;
    return { v: row.durationMs, verdict: row.verdict, budget: row.budget ?? null };
  }
  if (id === "uninstall") {
    const rows = run.uninstall?.rows || [];
    if (rows.length === 0) return null;
    // No duration: a residue sweep answers yes/no. The point carries the
    // verdict so the ⑥ card can lay out a pass/fail strip instead of a curve.
    return { v: null, verdict: worstOf(rows), budget: null };
  }
  return null;
}

/**
 * The real machine's six values, from the live reading.
 *
 * `missing` is a first-class verdict, not an empty cell. Two of the six are
 * structurally unmeasurable here and pretending otherwise is the one thing
 * this report exists to prevent:
 *
 *   ② install duration  a real install is a Finder drag with the product not
 *                       running. Nothing times it. The automation's
 *                       `install-dit 28000ms` is `ditto` into a temp dir —
 *                       a different operation — and printing it under 实测
 *                       would be a fabricated comparison.
 *   ⑥ uninstall residue macOS installs nothing outside the bundle to leave
 *                       behind, and nothing was ever uninstalled here, so the
 *                       honest answer is 无需看护 and not "0 residue, passed".
 */
/**
 * ① — judge the DMG the user actually downloaded against the size gate's own
 * table, read from the recorded chain rather than copied (a copy drifts).
 *
 * Kept as one function because TWO consumers read it: the ① card renders it and
 * the exit code counts it. When those were separate code paths the banner could
 * say 超出判定线 while the process exited 0.
 *
 * The three lines come from the row's own named fields. They used to be
 * RECOVERED from `budget` with `round((budget / 1.4 / 1.4) * 1.4)`, which
 * assumes `budget` holds baseline × 1.4 — but the size gate writes the HANG line
 * there on an ok row (mac installer: hang 830, baseline 554, regression 776).
 * That formula produced 593, so a DMG between 593 and 776 MB read `通过` here
 * while the gate called it a regression. Reading the row's named fields removes
 * the inversion entirely, including the case where `budget` held the regression
 * line (a history row that was itself a regression).
 */
export function sizeVerdict(data, automation) {
  const dmgMB = data.install?.dmgSizeBytes
    ? Math.round((data.install.dmgSizeBytes / 1024 ** 2) * 10) / 10
    : null;
  let sizeRow = null;
  for (const run of automation) {
    const row = (run.size?.rows || []).find((r) => r.component === "installer");
    // Later runs win, so the newest chain entry is the table of record.
    if (row) sizeRow = row;
  }
  const sizeBudgetMB = typeof sizeRow?.hangMB === "number"
    ? sizeRow.hangMB
    : (typeof sizeRow?.budget === "number" ? sizeRow.budget : null);
  const sizeRegLineMB = typeof sizeRow?.regressionMB === "number" ? sizeRow.regressionMB : null;
  const sizeBaselineMB = typeof sizeRow?.baselineMB === "number" ? sizeRow.baselineMB : null;
  return {
    v: dmgMB,
    unit: "MB",
    budget: sizeBudgetMB,
    baseline: sizeBaselineMB,
    regressionLine: sizeRegLineMB,
    verdict: dmgMB === null ? "missing"
      : sizeBudgetMB === null ? "not-judged"
        : dmgMB > sizeBudgetMB ? "hang"
          : sizeRegLineMB !== null && dmgMB > sizeRegLineMB ? "regression"
            : "ok",
    note: dmgMB === null
      ? "没有找到 DMG（下载目录里没有 ScienceDiscovery-*.dmg）"
      : sizeBudgetMB === null ? "历史里没有 size.json，无从取预算" : null,
  };
}

export function realMetrics(data, automation) {
  const out = {};
  // ① — the DMG the user actually downloaded, judged against the size table
  // the gate itself used (read from the chain, not copied: a copy drifts).
  // Extracted so the exit code and this card cannot disagree about it.
  out.size = sizeVerdict(data, automation);

  // ② — the installer's own clock, read out of install-diagnostics.log by
  // windowsInstallFacts(). Windows has had this since the instrumentation
  // shipped; macOS has not, because a real install there is a Finder drag
  // with the product not running and nothing times it.
  const ins = data.install ?? {};
  const installMs = typeof ins.installDurationMs === "number" ? ins.installDurationMs : null;
  out.install = installMs === null
    ? {
      v: null,
      unit: "ms",
      budget: null,
      verdict: "missing",
      note: process.platform === "darwin"
        ? "真机没有打点：安装是一次 Finder 拖拽，那一刻产品还没运行，没人给它计时"
        : "没有读到安装耗时：日志里没有 install duration 那一行，或这台机器的安装早于打点功能",
    }
    : {
      v: installMs,
      unit: "ms",
      budget: null,
      verdict: "not-judged",
      note: "量的是安装向导启动到文件全部展开完；含向导停留时间，不含收尾的预热和完成页",
    };

  // ③④ — the two launch sessions, sum of measured shell components.
  for (const kind of ["first", "warm"]) {
    const launch = data.launches.find((s) => s.kind === kind);
    const id = `session-${kind}`;
    if (!launch) {
      out[id] = { v: null, unit: "ms", budget: null, verdict: "missing", note: `日志里没有 ${kind} 档启动` };
      continue;
    }
    const measured = launch.rows.filter((r) => typeof r.durationMs === "number");
    if (measured.length === 0) {
      out[id] = { v: null, unit: "ms", budget: null, verdict: "missing", note: "该 session 没有被判定的组件" };
      continue;
    }
    out[id] = {
      v: measured.reduce((n, r) => n + r.durationMs, 0),
      unit: "ms",
      budget: measured.reduce((n, r) => n + (typeof r.budget === "number" ? r.budget : 0), 0),
      verdict: worstOf(launch.rows),
      note: null,
    };
  }

  // ⑤ — the first chat's end-to-end window.
  const chat = data.chats[0];
  const e2e = (chat?.rows || []).find((r) => r.component === "first-chat-e2e" && typeof r.durationMs === "number");
  out["first-chat"] = {
    v: e2e ? e2e.durationMs : (chat?.accounting?.windowMs ?? null),
    unit: "ms",
    budget: e2e?.budget ?? null,
    verdict: e2e ? e2e.verdict : chat ? "not-judged" : "missing",
    note: e2e ? null : chat ? "没有 first-chat-e2e 行，取窗口值" : "日志里没有对话",
  };

  // ⑥ — macOS has nothing to sweep.
  const isMac = process.platform === "darwin";
  out.uninstall = {
    v: null,
    unit: null,
    budget: null,
    verdict: isMac ? "not-applicable" : "missing",
    note: isMac
      ? "macOS 上不存在安装器式卸载：拖进 /Applications 就是安装，拖进废纸篓就是卸载，没有残留可扫"
      : "本机未执行卸载",
  };

  return out;
}

// ---------------------------------------------------------------------------
// rendering

const VERDICT_COLOR = {
  ok: "#22c55e",
  regression: "#f59e0b",
  hang: "#ef4444",
  blocked: "#f59e0b",
  skipped: "#64748b",
  "not-judged": "#94a3b8",
  missing: "#94a3b8",
  "not-applicable": "#94a3b8",
};
// The label says only that no verdict was reached — never WHY, because the
// sources of this verdict disagree about the reason and the note column already
// states each one precisely:
//
//   - ① with no size row in the chain      -> 历史里没有 size.json，无从取预算
//   - ① pieces with no per-component budget -> 解包后 .app 内的体积（无预算）
//   - ② measured by the installer itself    -> 口径不同，不能直接比
//   - ⑤ with a window but no e2e row       -> 没有 first-chat-e2e 行，取窗口值
//
// F20: this used to read 未测量 ("not measured"), which contradicted the row
// it sat on — ② prints a real 58.4s next to it. Naming a reason in the label
// would reintroduce the same defect in a subtler form: 「未判定（无预算）」 on
// the ② row asserts a missing budget when the actual reason is a different
// measuring span. The note column is where the reason belongs.
//
// `missing` stays 缺失: that verdict is for a value that was never obtained,
// and it is the one the reader should act on by re-running the collection.
const VERDICT_LABEL = {
  ok: "通过",
  regression: "回归预警",
  hang: "超时/超标",
  blocked: "被上游阻塞",
  skipped: "跳过（合理）",
  "not-judged": "未判定",
  missing: "缺失",
  "not-applicable": "无需看护",
};

function verdictBadge(v) {
  const c = VERDICT_COLOR[v] || "#94a3b8";
  const l = VERDICT_LABEL[v] || v;
  return `<span class="badge" style="background:${c}1a;color:${c};border:1px solid ${c}55">${esc(l)}</span>`;
}

function fmtValue(v, unit) {
  if (v === null || v === undefined) return "—";
  if (unit === "MB") return `${Math.round(v * 10) / 10}MB`;
  const x = Number.isInteger(v) ? v : Math.round(v * 10) / 10;
  return x >= 1000 ? `${(x / 1000).toFixed(1)}s` : `${x}ms`;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function timeLabel(ms) {
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * One chart, one absolute-time x axis, one line per chain.
 *
 * x is TIME and not a run index because the two chains are different lengths:
 * eight automation runs and one real run share no index. Plotting by index
 * would put the single real point at index 0 — next to the oldest automation
 * run — and invent a comparison between two measurements days apart. Time
 * puts each point where it happened, so the reader sees the real run landing
 * between two automation runs, which is the actual relationship.
 */
function trendChartSvg(series, opts = {}) {
  const points = series.flatMap((s) => s.points.filter((p) => typeof p.v === "number"));
  if (points.length === 0) return "";
  const W = opts.width ?? 660;
  const H = opts.height ?? 200;
  const P = { l: 60, r: 16, t: 30, b: 28 };
  const iw = W - P.l - P.r;
  const ih = H - P.t - P.b;

  let tMin = Math.min(...points.map((p) => p.t));
  let tMax = Math.max(...points.map((p) => p.t));
  if (tMax - tMin < 60_000) {
    // One instant on the axis is a degenerate domain: centre it with a day of
    // slack each side so the dot lands mid-plot instead of on the y axis.
    const mid = (tMin + tMax) / 2;
    tMin = mid - 43_200_000;
    tMax = mid + 43_200_000;
  }

  const values = points.map((p) => p.v);
  const maxV = Math.max(...values, 1);
  const budget = typeof opts.budget === "number" ? opts.budget : null;
  // Same rule as report 1: a reference line 10x away is not context, it is a
  // rescale. ③'s summed budgets are ~10x its measured totals, so a budget that
  // always won would flatten every point onto the axis.
  const budgetNearData = budget !== null && budget <= maxV * 2;
  const yMax = budgetNearData ? Math.max(maxV, budget) * 1.12 : maxV * 1.15;

  const x = (t) => P.l + ((t - tMin) / (tMax - tMin)) * iw;
  const y = (v) => P.t + ih - (v / yMax) * ih;
  const fmtV = (v) => fmtValue(v, opts.unit);
  const parts = [];

  for (let k = 0; k <= 4; k++) {
    const v = (yMax / 4) * k;
    const yy = y(v).toFixed(1);
    parts.push(`<line x1="${P.l}" y1="${yy}" x2="${W - P.r}" y2="${yy}" stroke="#e2e8f0" stroke-width="1"/>`);
    parts.push(`<text x="${P.l - 6}" y="${(Number(yy) + 4).toFixed(1)}" text-anchor="end" class="tick">${fmtV(v)}</text>`);
  }
  // x ticks: five instants across the domain. First and last are anchored
  // inward so their labels stay inside the viewBox.
  const X_TICKS = 5;
  for (let k = 0; k < X_TICKS; k++) {
    const t = tMin + ((tMax - tMin) * k) / (X_TICKS - 1);
    const xx = x(t);
    parts.push(`<line x1="${xx.toFixed(1)}" y1="${P.t}" x2="${xx.toFixed(1)}" y2="${P.t + ih}" stroke="#f1f5f9" stroke-width="1"/>`);
    const anchor = k === 0 ? "start" : k === X_TICKS - 1 ? "end" : "middle";
    parts.push(`<text x="${xx.toFixed(1)}" y="${H - P.b + 15}" text-anchor="${anchor}" class="tick">${timeLabel(t)}</text>`);
  }
  if (budgetNearData) {
    const by = y(budget).toFixed(1);
    parts.push(`<line x1="${P.l}" y1="${by}" x2="${W - P.r}" y2="${by}" stroke="#f59e0b" stroke-width="1.2" stroke-dasharray="6 4" opacity="0.85"/>`);
    parts.push(`<text x="${W - P.r}" y="${(Number(by) - 4).toFixed(1)}" text-anchor="end" class="tick" fill="#b45309">预算 ${fmtV(budget)}</text>`);
  } else if (budget !== null && opts.noteOffScaleBudget) {
    parts.push(`<text x="${W - P.r}" y="${P.t - 8}" text-anchor="end" class="tick" fill="#b45309">预算 ${fmtV(budget)}，超出本图范围</text>`);
  }

  for (const s of series) {
    const pts = [...s.points].filter((p) => typeof p.v === "number").sort((a, b) => a.t - b.t);
    if (pts.length >= 2) {
      parts.push(`<polyline fill="none" stroke="${s.color}" stroke-width="2" opacity="0.9" points="${pts
        .map((p) => `${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ")}"/>`);
    }
    pts.forEach((p, i) => {
      const cx = x(p.t).toFixed(1);
      const cy = y(p.v).toFixed(1);
      const isLast = i === pts.length - 1;
      // A real point is drawn larger: it is the measurement this report
      // exists for; the automation chain is the yardstick behind it.
      const r = s.emphasis ? 4.4 : 3.2;
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${VERDICT_COLOR[p.verdict] || "#94a3b8"}" stroke="${s.color}" stroke-width="${s.emphasis ? 1.6 : 0}"><title>${esc(s.name)} · ${esc(timeLabel(p.t))} · ${fmtV(p.v)}</title></circle>`);
      if (isLast) {
        parts.push(`<text x="${cx}" y="${(Number(cy) - 10).toFixed(1)}" text-anchor="middle" class="tick val" fill="${VERDICT_COLOR[p.verdict] || "#0f172a"}">${fmtV(p.v)}</text>`);
      }
    });
  }

  // legend: two chips, top-left of the plot
  let lx = P.l + 2;
  for (const s of series) {
    const n = s.points.filter((p) => typeof p.v === "number").length;
    const text = `${s.name}（${n}）`;
    parts.push(`<rect x="${lx}" y="${P.t - 20}" width="9" height="9" rx="2" fill="${s.color}"/>`);
    parts.push(`<text x="${lx + 13}" y="${P.t - 12}" class="tick" fill="#334155">${esc(text)}</text>`);
    lx += 26 + text.length * 6.6;
  }

  return `<svg class="bigchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.label || "趋势图")}">${parts.join("")}</svg>`;
}

/** One row of a metric card's table. */
function cardRowHtml(r) {
  const has = r.value !== null && r.value !== undefined;
  // The empty value cell says WHY it is empty, not a flat 缺失: ⑥ is
  // 无需看护 (nothing to sweep on macOS — not a gap) and ② is 缺失 (a real
  // gap). Printing 缺失 in both slots would flatten a design decision into a
  // hole in the data.
  const blank = r.verdict === "not-applicable" ? "无需看护" : "缺失";
  return `<tr class="${has ? "" : "missing-row"}">
  <td class="mono">${esc(r.component)}</td>
  <td class="num mono">${has ? fmtValue(r.value, r.unit) : esc(blank)}</td>
  <td class="num mono">${r.budget === null || r.budget === undefined ? "—" : fmtValue(r.budget, r.unit)}</td>
  <td>${verdictBadge(r.verdict)}</td>
  <td class="note">${esc(r.note || "")}</td>
</tr>`;
}

function cardTableHtml(rows) {
  return `<table>
  <thead><tr><th>组件</th><th class="num">实测值</th><th class="num">预算</th><th>判定</th><th>备注</th></tr></thead>
  <tbody>${rows.map(cardRowHtml).join("")}</tbody>
</table>`;
}

/**
 * How many ① rows are over their line — the number `failures.size` carries.
 *
 * A named function because TWO places depend on it agreeing with the card:
 * main()'s exit code, and every test that pins the exit code. It is derived
 * from sizeRows() — the rows the card renders — and not from sizeVerdict(),
 * which only judges the installer row.
 */
export function sizeFailureCount(data, automation) {
  return sizeRows(data, automation).filter((r) => r.verdict === "hang" || r.verdict === "regression").length;
}

// ---------------------------------------------------------------------------
// the six metric cards' rows, from the live reading

export function sizeRows(data, automation) {
  // Newest wins, matching sizeVerdict(): the chain is ascending, so walking it
  // backwards reads the entry that is the table of record. This used to take
  // the FIRST match — the oldest run — so a budget that had since been
  // re-baselined was judged against a table nobody uses any more.
  const budgetFor = (component) => {
    for (let i = automation.length - 1; i >= 0; i -= 1) {
      const row = (automation[i].size?.rows || []).find((r) => r.component === component);
      if (row && typeof row.budget === "number") return row.budget;
    }
    return null;
  };
  // The installer row comes from sizeVerdict(), not from budgetFor().
  //
  // sizeVerdict() is what main() counts into `failures`, so building this row
  // any other way let the card and the exit code disagree — which is exactly
  // the defect this pair of commits exists to remove. It was still there after
  // the first pass: sizeVerdict() read the named lines while this row compared
  // against the raw `budget` field (the HANG line on an ok row), so an 800MB
  // DMG sat in the band where one said regression and the other said 通过.
  const v = sizeVerdict(data, automation);
  // The 预算 column carries the HANG line (the hard-fail line, as the size gate
  // itself does). A verdict of 通过 judged against the regression line would
  // otherwise read as "800MB / 830MB / 通过", which looks like the wrong answer
  // until the reader knows the 830 is not the line being compared against. The
  // note says which line the badge came from.
  //
  // It may only name a line the judgement actually had. A chain recorded before
  // the named fields existed carries `budget` alone, so sizeVerdict() returns
  // regressionLine: null and compares against `budget` (the hang line) — saying
  // 判定依据 回归线 there would assert a comparison that never happened, in the
  // one sentence added to make the badge trustworthy.
  const judgedAgainst = v.verdict === "hang"
    ? "超标线"
    : v.verdict === "not-judged" || v.verdict === "missing" ? "无预算"
      : v.regressionLine === null ? "超标线（旧行无回归线）" : "回归线";
  const installerNote = v.verdict === "missing" || v.verdict === "not-judged"
    ? (v.note ?? "无从判定")
    : `DMG：${(data.install?.dmgPath ?? "").split("/").pop() || "—"}`
      + (v.regressionLine !== null ? `；回归线 ${v.regressionLine}MB` : "")
      + `；判定依据 ${judgedAgainst}`;
  const rows = [{
    component: "installer",
    value: v.v,
    unit: "MB",
    budget: v.budget,
    // Both lines are carried so the row can say which one it judged against;
    // `budget` alone is the hang line and reads as "ok" until the DMG is 830MB.
    baseline: v.baseline,
    regressionLine: v.regressionLine,
    verdict: v.verdict,
    note: installerNote,
  }];
  // The pieces are kept (the user asked for the volume collection to stay):
  // they are the only breakdown of what the 552MB DMG unpacks into, and a
  // backend that grows 200MB is invisible in the total.
  const pieces = data.install?.piecesMB || {};
  for (const [key, value] of Object.entries(pieces)) {
    const budget = budgetFor(key);
    rows.push({
      component: key,
      value,
      unit: "MB",
      budget,
      verdict: budget === null ? "not-judged" : value > budget ? "hang" : "ok",
      note: "解包后 .app 内的体积",
    });
  }
  return rows;
}

export function installRows(data, automation) {
  let budget = null;
  for (const run of automation) {
    const row = (run.install?.rows || []).find((r) => r.component === "install-dit" || r.component === "install-nsis");
    if (row && typeof row.budget === "number") budget = row.budget;
  }
  const ins = data.install ?? {};
  const ms = typeof ins.installDurationMs === "number" ? ins.installDurationMs : null;
  if (ms === null) {
    // The reason is named because "本机无此项" alone reads as a broken
    // feature. A machine whose install predates the instrumentation, or whose
    // log is missing, has a real install that simply was not timed — saying
    // so sends the reader to reinstall for a number that cannot appear.
    const why = {
      "no-install-dir": "注册表里没有本产品的安装项",
      "no-log": "安装目录下没有 logs\\install-diagnostics.log",
      "no-duration-line": "日志里没有 install duration 那一行——这台机器的安装早于打点功能，或安装器那一次没读到起点时间戳",
      unparseable: "日志里那一行的毫秒数读不出来",
      "torn-log-tail": "日志最后一行没写完（掉电或进程被杀）——这一行可能正是本次安装的起点标记，所以不拿上一次安装的耗时顶替，重装一次即可拿到数",
    }[ins.installDurationReason] ?? "没有读到安装耗时";
    return [{
      component: "install",
      value: null,
      unit: "ms",
      budget,
      verdict: "missing",
      note: `真机无此项：${why}。自动化那一行是脚本自己造的一次安装，不是同一件事，不能当实测值印在这里`,
    }];
  }
  // The verdict is deliberately NOT judged against the automation budget.
  // The two numbers end at different points — this one stops when extraction
  // finishes, the gate's stops at the installer process's exit — and an
  // interactive install folds in however long the wizard sat on screen. A
  // verdict here would read as "your install was fine/slow" when all the row
  // can honestly say is what was measured. The span is stated on the card.
  return [{
    component: "install",
    value: ms,
    unit: "ms",
    budget: null,
    verdict: "not-judged",
    note: "量的是安装向导启动到文件全部展开完；含向导停留时间，不含收尾的预热和完成页。自动化那一行计时到安装进程退出，口径不同，不能直接比",
  }];
}

function launchRows(data, kind) {
  const launch = data.launches.find((s) => s.kind === kind);
  if (!launch) {
    return [{ component: kind === "first" ? "首次初始化" : "热启动", value: null, unit: "ms", budget: null, verdict: "missing", note: `日志里没有 ${kind} 档启动` }];
  }
  return launch.rows.map((r) => ({
    component: r.component,
    value: r.durationMs,
    unit: "ms",
    budget: r.budget,
    verdict: r.verdict,
    note: r.verdict === "ok"
      ? `回归线 ${fmt(r.regressionLineMs)}ms · 挂死线 ${fmt(r.hangMs)}ms`
      : (r.note || `回归线 ${fmt(r.regressionLineMs)}ms · 挂死线 ${fmt(r.hangMs)}ms`),
  }));
}

function chatRows(data) {
  const chat = data.chats[0];
  if (!chat) {
    return [{ component: "首次对话", value: null, unit: "ms", budget: null, verdict: "missing", note: "日志里没有对话" }];
  }
  return chat.rows.map((r) => ({
    component: r.component,
    value: r.durationMs,
    unit: "ms",
    budget: r.budget,
    verdict: r.verdict,
    note: r.verdict === "ok" ? `回归线 ${fmt(r.regressionLineMs)}ms` : (r.note || `回归线 ${fmt(r.regressionLineMs)}ms`),
  }));
}

function uninstallRows() {
  const isMac = process.platform === "darwin";
  return [{
    component: "卸载残留",
    value: null,
    unit: null,
    budget: null,
    verdict: isMac ? "not-applicable" : "missing",
    note: isMac
      ? "macOS 上不需要看护：拖进 /Applications 就是安装，拖进废纸篓就是卸载，没有安装器留下的注册表和共享目录可扫"
      : "本机未执行卸载，无残留数据",
  }];
}
// ---------------------------------------------------------------------------
// the six metrics
//
// The SAME six the automation report carries, in the same order and with the
// same titles, because the point of this report is to be read side by side
// with that one. What differs is which side of the comparison is measured
// here and which is the yardstick.

const METRICS = [
  { id: "size", title: "① 安装包大小", unit: "MB", rows: sizeRows },
  // `structurallyMissing` was a constant when ② could never carry a number:
  // it told the trend card to say 「再跑多少次也不会有点」. Windows can carry
  // one now, so the flag follows the host instead of the metric — macOS still
  // has no instrumentation for a real install, Windows reads the installer's
  // own line. A machine whose Windows install predates the instrumentation
  // gets the "run it again" wording, which is true there: reinstalling with a
  // current build does produce a point.
  { id: "install", title: "② 安装时长", unit: "ms", rows: installRows, structurallyMissing: !IS_WIN },
  { id: "session-first", title: "③ 首次初始化", unit: "ms", kind: "first", rows: (d) => launchRows(d, "first") },
  { id: "session-warm", title: "④ 热启动", unit: "ms", kind: "warm", rows: (d) => launchRows(d, "warm") },
  { id: "first-chat", title: "⑤ 首对话", unit: "ms", rows: chatRows },
  { id: "uninstall", title: "⑥ 卸载残留", unit: null, rows: () => uninstallRows(), noCurve: true },
];

// Why each metric's automation line is a yardstick and not the same quantity.
// Stated on the card, because a reader comparing two numbers is entitled to
// know whether they measure the same thing.
const COMPARABILITY = {
  size: "同一件东西：DMG 的字节数。两条线可以直接比。",
  // ②'s two lines stop at different points, so they are not comparable even
  // now that Windows has a real number. The automation line times the
  // installer PROCESS's exit; the real line stops when extraction finishes
  // and folds in however long the wizard sat on screen. Stating the span is
  // the point: without it a reader compares this against the gate's line and
  // concludes their install was fast or slow on a different measurement.
  install: IS_WIN
    ? "不可比：自动化那一行是脚本自己造的一次 NSIS 静默安装，计时到安装进程退出；真机这一行是安装向导启动到文件全部展开完，含向导停留时间，不含收尾的预热和完成页。"
    : "不可比：自动化那一行是 ditto 计时（拷进临时目录），真机安装没有打点。",
  "session-first": "同一口径：该次启动里各组件实测时长的合计（漂移信号，非墙钟）。",
  "session-warm": "同一口径：该次启动里各组件实测时长的合计（漂移信号，非墙钟）。",
  "first-chat": "同一口径：run-enqueue 到 run 终态的端到端窗口。",
  // The reason ⑥ is not comparable depends on the host. Hard-coding the macOS
  // story makes the card state something false on Linux and Windows, where an
  // installer-style uninstall does exist and simply did not run here.
  uninstall: process.platform === "darwin"
    ? "不可比：真机是 macOS，没有安装器式卸载可扫。"
    : "不可比：本机没有执行卸载，没有残留扫描可比。",
};

export function renderHtml(data, ctx = {}) {
  const stamp = new Date().toISOString();
  const ins = data.install;
  const historyRoot = ctx.historyRoot ?? join(APP_ROOT, "release");
  const automation = automationHistory(historyRoot);
  const realPast = realHistory(historyRoot, ctx.snapshotPath);
  const currentT = Date.parse(data.generatedAt) || Date.now();

  // --- the live readings, once, for both sections -------------------------
  const live = {};
  for (const m of METRICS) live[m.id] = m.rows(data, automation);
  // the card-level numbers, one per metric — the same source the snapshot
  // writes, so the trend's real line and the snapshot's history can never
  // disagree about what this run measured.
  const card = realMetrics(data, automation);

  // --- trend cards -------------------------------------------------------
  const trendCards = METRICS.map((m) => {
    const rows = live[m.id];

    // ⑥ has no duration in either world, so it gets a pass/fail strip
    // instead of a curve. Drawing an empty plot and calling it "no data"
    // would be indistinguishable from a metric that failed to render.
    //
    // The real cell comes from realMetrics(), which answers 无需看护 on macOS
    // rather than a fabricated "0 residue, passed". macOS installs nothing
    // outside the bundle, so there is no registry or shared directory to sweep
    // and no uninstall was ever run here: claiming a clean sweep would be
    // reporting a test that did not happen.
    if (m.id === "uninstall") {
      const mine = card.uninstall;
      const mineLabel = mine.verdict === "not-applicable" ? "无需看护"
        : mine.verdict === "ok" ? "通过" : "未通过";
      const cells = [
        ...automation.map((run) => {
          const p = automationMetric(run, "uninstall");
          const v = p ? p.verdict : "not-judged";
          return `<li><span class="tick-lbl">${esc(timeLabel(run.t))}</span><span class="pf" style="color:${VERDICT_COLOR[v] || "#94a3b8"}">${p ? (v === "ok" ? "通过" : "未通过") : "未跑"}</span><span class="src-tag">自动化</span></li>`;
        }),
        ...realPast.map((run) => {
          const p = run.doc.metrics?.uninstall;
          const v = p?.verdict ?? "not-judged";
          return `<li><span class="tick-lbl">${esc(timeLabel(run.t))}</span><span class="pf" style="color:${VERDICT_COLOR[v] || "#94a3b8"}">${v === "not-applicable" ? "无需看护" : v === "ok" ? "通过" : "未通过"}</span><span class="src-tag real">实测</span></li>`;
        }),
        `<li><span class="tick-lbl">${esc(timeLabel(currentT))}</span><span class="pf" style="color:${VERDICT_COLOR[mine.verdict] || "#94a3b8"}">${esc(mineLabel)}</span><span class="src-tag real">实测</span></li>`,
      ].join("");
      return `<details class="card trend" open>
  <summary><span class="title">${esc(m.title)}</span>${verdictBadge(card.uninstall.verdict)}<span class="chev" aria-hidden="true">▾</span></summary>
  <div class="pf-strip">
    <div class="m-label">残留扫描（进程 / 端口 / 数据足迹）· 每次 run 的判定</div>
    <ul class="pf-list">${cells}</ul>
    <p class="hint" style="margin:6px 0 0">这一项没有时长可画：扫描给的是「有残留」/「没残留」的二分结果，曲线会假装它有一个连续的量。${mine.verdict === "not-applicable" ? "真机是 macOS——拖进废纸篓就是卸载，没有残留可扫，所以这里是「无需看护」，不是「0 残留，通过」。" : "本机没有卸载动作，这一项没测，所以是「缺失」，不拿别人的数顶上。"}${esc(COMPARABILITY.uninstall)}</p>
  </div>
</details>`;
    }

    // two series on one time axis
    const autoPoints = automation
      .map((run) => {
        const p = automationMetric(run, m.id);
        return p ? { t: run.t, v: p.v, verdict: p.verdict } : null;
      })
      .filter(Boolean);
    // The current run's real point is the METRIC-level number from
    // realMetrics(), not the card table's first measured row. ③'s first row
    // is shell-boot (3.7s) while the automation's ③ point is that run's SUM
    // (17.5s): plotting the two on one axis would compare a component with a
    // total and read the real machine as 5x faster for no reason. Same
    // quantity on both lines, or the comparison is a lie.
    const currentPoint = (() => {
      const c = card[m.id];
      if (!c || typeof c.v !== "number") return null;
      return { t: currentT, v: c.v, verdict: c.verdict ?? "ok" };
    })();
    const realPoints = [
      ...realPast.map((run) => {
        const p = run.doc.metrics?.[m.id];
        if (!p || typeof p.v !== "number") return null;
        return { t: run.t, v: p.v, verdict: p.verdict ?? "ok" };
      }).filter(Boolean),
      currentPoint,
    ].filter(Boolean);

    const budget = card[m.id]?.budget ?? rows.find((r) => typeof r.budget === "number")?.budget ?? null;
    const svg = trendChartSvg([
      { name: "自动化", color: "#94a3b8", points: autoPoints },
      { name: "实测", color: "#2563eb", points: realPoints, emphasis: true },
    ], {
      unit: m.unit,
      budget,
      noteOffScaleBudget: true,
      label: `${m.title} · 实测与自动化两条线，横轴为时间`,
    });

    const measuredReal = realPoints.length;
    // "run it again and the line appears" is TRUE for a metric this machine
    // measures and FALSE for one it structurally cannot. Saying it on ② would
    // send the reader off to run the script again expecting a point that no
    // number of runs can produce.
    const growth = m.structurallyMissing
      ? "本机无此项，再跑多少次也不会有点"
      : measuredReal < 2 ? "（再跑一次即连成线）" : "";
    const hint = svg
      ? `${esc(COMPARABILITY[m.id] || "")} 实测 ${measuredReal} 次${growth} · 自动化 ${autoPoints.length} 次`
      : `没有可画的时长：两边都没有测量值${m.structurallyMissing ? "（本机无此项）" : ""}。${esc(COMPARABILITY[m.id] || "")}`;

    return `<details class="card trend" open>
  <summary><span class="title">${esc(m.title)}</span>${verdictBadge(worstOf(rows))}<span class="chev" aria-hidden="true">▾</span></summary>
  ${svg ? `<div class="metric-curve">
    <div class="metric-curve-head"><span class="m-label">两条线 · 横轴时间</span><span class="hint">实线蓝 = 本机实测 · 灰 = 自动化历史 · 点色 = 当次判定 · 虚线 = 预算</span></div>
    ${svg}
  </div>` : `<p class="hint" style="margin:2px 18px 10px">${hint}</p>`}
  ${svg ? `<p class="hint" style="margin:0 18px 12px">${hint}</p>` : ""}
</details>`;
  }).join("\n");

  // --- metric cards ------------------------------------------------------
  // Each card carries its own one-line derivation under the title. The full
  // explainer (including what each metric is prone to being misread as) sits
  // once at the top of the report — repeating the trap under every card buried
  // the table, which is the same reasoning the bigchart's off-scale note uses.
  const metricCards = METRICS.map((m) => {
    const rows = live[m.id];
    return `<section class="card">
  <header><span class="title">${esc(m.title)}</span>${verdictBadge(worstOf(rows))}</header>
  ${cardDerivationHtml(esc, m.id)}
  <p class="hint">${esc(COMPARABILITY[m.id] || "")}</p>
  ${cardTableHtml(rows)}
</section>`;
  }).join("\n");

  // --- headline ----------------------------------------------------------
  // Counted per METRIC, not per table row. There are six metrics (that is
  // what 六指标 means) and ③④ alone contribute ten components each, so a
  // row count printed "实测 28/6" — a number that cannot exist. A metric is
  // counted as measured when its own headline row carries a number, and its
  // badge is the worst thing its rows say.
  const cardState = METRICS.map((m) => ({ id: m.id, rows: live[m.id], worst: worstOf(live[m.id]) }));
  const measuredMetrics = cardState.filter((c) => c.rows.some((r) => typeof r.value === "number"));
  const failedMetrics = cardState.filter((c) => c.worst === "hang" || c.worst === "regression");
  const missingMetrics = cardState.filter((c) => c.worst === "missing");
  const naMetrics = cardState.filter((c) => c.worst === "not-applicable");
  const overallColor = failedMetrics.some((c) => c.worst === "hang") ? "#ef4444"
    : failedMetrics.length > 0 ? "#f59e0b"
      : missingMetrics.length > 0 ? "#94a3b8" : "#22c55e";
  const overallLabel = failedMetrics.length > 0
    ? `${failedMetrics.map((c) => METRICS.find((m) => m.id === c.id).title).join("、")} 超出判定线`
    : missingMetrics.length > 0
      ? `已测项全部在预算线内 · ${missingMetrics.length} 项测不出来`
      : "六项全部在预算线内";
  const overallMeta = `实测 ${measuredMetrics.length}/6 · 缺失 ${missingMetrics.length}`
    + ` · 无需看护 ${naMetrics.length}`
    + ` · 自动化历史 ${automation.length} 次 · 真机历史 ${realPast.length} 次`;

  // --- evidence ---------------------------------------------------------
  const reloadBlock = data.reloadTails.length ? `
  <details class="card ev">
    <summary><span class="title">被剔除的时间段（${data.reloadTails.length}）</span><span class="chev" aria-hidden="true">▸</span></summary>
    <p class="muted">这些行的时间戳原点早于它们自己，算出来的值没有对应任何一次启动，所以不计入上面的数字。剔除以证据为准，不是为了把难看的数藏起来。</p>
    ${data.reloadTails.map((t) => `
      <div class="tail">
        <div class="mono">${esc(t.startedAt ?? "?")} 起 · ${t.events} 条事件 · shell-ui ${t.shellUi === null ? "—" : fmt(t.shellUi) + "ms"}</div>
        <div class="mono muted">证据：${esc([
          t.loadUiElapsed?.length ? `loadUi elapsed=${t.loadUiElapsed.join("/")}ms` : null,
          t.agentReadyElapsed?.length ? `AGENT-READY elapsed=${t.agentReadyElapsed.join("/")}ms` : null,
        ].filter(Boolean).join(" · ") || "（无原始 elapsed 行）")}</div>
        <div class="muted">${esc(t.reason)}</div>
      </div>`).join("")}
  </details>` : "";

  // The two labels that name a macOS artifact. `installerName` was added to
  // windowsInstallFacts() for exactly this and read by nothing until now, so a
  // Windows report said `DMG  D:\...\ScienceDiscovery-0.4.3-setup.exe` and told
  // the reader the product had been copied into /Applications — a directory
  // that does not exist there. macOS keeps its own wording; only the Windows
  // side branches.
  const installerLabel = ins.installerName ?? "DMG";
  const copyLabel = ins.installerName ? "装进安装目录" : "拷进 /Applications";

  const installFactsHtml = ins.appExists ? `
    <dl class="kv">
      <dt>bundle</dt><dd>${esc(ins.appPath)}</dd>
      <dt>版本 / 体积</dt><dd>${esc(ins.version ?? "unknown")}${ins.bundleSizeBytes ? ` · ${(ins.bundleSizeBytes / 1024 ** 3).toFixed(2)} GB` : ""}</dd>
      <dt>${esc(installerLabel)}</dt><dd>${esc(ins.dmgPath ?? "未找到")}${ins.dmgSizeBytes ? ` · ${(ins.dmgSizeBytes / 1024 ** 2).toFixed(1)}MB` : ""}</dd>
      <dt>${esc(copyLabel)}</dt><dd>${esc(ins.bundleCreatedAt ? new Date(ins.bundleCreatedAt).toISOString() : "unknown")}<span class="muted"> bundle 创建时间</span></dd>
      <dt>首次启动</dt><dd>${esc(ins.dataDirCreatedAt ? new Date(ins.dataDirCreatedAt).toISOString() : "unknown")}<span class="muted"> dataDir 创建时间</span></dd>
      ${ins.gapMs !== null ? `<dt>中间间隔</dt><dd>${Math.round(ins.gapMs / 60000)} 分钟<span class="muted"> 装完之后隔了多久才打开，不是安装耗时</span></dd>` : ""}
    </dl>` : `<p class="bad-note">${esc(ins.appPath)} 不存在——这份日志不是这台机器上当前的安装产生的。</p>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>真实安装实测报告</title>
<style>
  :root { --fg:#0f172a; --muted:#64748b; --line:#e2e8f0; --bg:#f8fafc; --card:#fff; }
  * { box-sizing:border-box; }
  body { margin:0; padding:24px; font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI","Microsoft YaHei",sans-serif;
         color:var(--fg); background:var(--bg); }
  .wrap { max-width:1100px; margin:0 auto; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:var(--muted); font-size:13px; margin-bottom:20px; }
  .muted { color:var(--muted); font-weight:400; font-size:12px; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13px; }
  .overall { display:flex; align-items:center; gap:12px; border:1px solid ${overallColor}55;
             background:${overallColor}0d; border-radius:10px; padding:14px 18px; margin-bottom:20px; }
  .overall .dot { width:12px; height:12px; border-radius:50%; background:${overallColor}; }
  .overall .label { font-weight:600; color:${overallColor}; }
  .overall .meta { margin-left:auto; color:var(--muted); font-size:13px; }
  .section-title { font-size:15px; font-weight:600; margin:28px 0 10px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px 18px; margin:16px 0; }
  .card .title { font-weight:600; font-size:15px; }
  .card .hint { color:var(--muted); font-size:12px; margin:4px 0 10px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
  .card header { display:flex; align-items:center; gap:10px; margin-bottom:6px; }
  /* One-line derivation under a card's title. Prose, not the mono .hint class:
     .hint carries file names and paths, and a sentence set in monospace at
     12px is harder to read than the table it is explaining.
     (No backticks in this comment: the whole stylesheet is one template
     literal, so a backtick here would close it.) */
  .card .derive { color:var(--fg); font-size:13px; margin:2px 0 8px; }
  /* The top-of-report explainer. Collapsed by default like the other details
     cards, but its summary states the subject so a reader knows what is inside
     before opening it. */
  details.card.glossary { padding:0; overflow:hidden; margin:0 0 20px; }
  details.card.glossary > summary { list-style:none; cursor:pointer; display:flex; align-items:center; gap:10px;
                                    padding:14px 18px; user-select:none; }
  details.card.glossary > summary::-webkit-details-marker { display:none; }
  details.card.glossary > summary .chev { color:var(--muted); font-size:12px; margin-left:auto; transition:transform .15s ease; }
  details.card.glossary:not([open]) > summary .chev { transform:rotate(-90deg); }
  .glossary-lead { margin:0 18px 10px; font-size:13px; color:var(--fg); }
  .glossary-table { margin:0 18px 16px; width:auto; }
  .glossary-table th[scope=row] { color:var(--fg); font-weight:600; font-size:13px; white-space:nowrap; }
  .glossary-table td { font-size:13px; max-width:320px; }
  .glossary-table td.trap { color:var(--muted); }
  table { border-collapse:collapse; width:100%; font-size:13px; }
  th,td { text-align:left; padding:5px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:500; font-size:12px; }
  td.num { text-align:right; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; white-space:nowrap; }
  td.note { color:var(--muted); font-size:12px; }
  tr.missing-row td { color:#94a3b8; }
  .badge { display:inline-block; padding:1px 10px; border-radius:999px; font-size:12px; font-weight:500; white-space:nowrap; }
  details.card.trend { padding:0; overflow:hidden; }
  details.card.trend > summary { list-style:none; cursor:pointer; display:flex; align-items:center; gap:10px;
                                 padding:14px 18px 8px; user-select:none; }
  details.card.trend > summary::-webkit-details-marker { display:none; }
  details.card.trend > summary .chev { color:var(--muted); font-size:12px; margin-left:auto; transition:transform .15s ease; }
  details.card.trend:not([open]) > summary .chev { transform:rotate(-90deg); }
  details.card.ev { padding:0; overflow:hidden; }
  details.card.ev > summary { list-style:none; cursor:pointer; display:flex; gap:10px; padding:14px 18px; user-select:none; }
  details.card.ev > summary::-webkit-details-marker { display:none; }
  details.card.ev > summary .chev { margin-left:auto; color:var(--muted); font-size:12px; transition:transform .15s ease; }
  details.card.ev[open] > summary .chev { transform:rotate(90deg); }
  details.card.ev > *:not(summary) { margin-left:18px; margin-right:18px; }
  details.card.ev > p:last-child { margin-bottom:16px; }
  .metric-curve { margin:2px 18px 6px; padding:10px 12px 12px; background:var(--bg); border:1px solid var(--line); border-radius:6px; }
  .metric-curve-head { display:flex; align-items:baseline; gap:10px; margin-bottom:6px; flex-wrap:wrap; }
  .metric-curve-head .m-label { font-weight:600; font-size:13px; }
  .metric-curve-head .hint { font-size:11px; margin:0; }
  svg.bigchart { display:block; width:100%; max-width:660px; height:auto; background:#fff; border:1px solid var(--line); border-radius:6px; }
  svg.bigchart text.tick { font-size:10px; fill:#64748b; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
  svg.bigchart text.val { font-weight:600; }
  .pf-strip { margin:2px 18px 14px; padding:10px 12px 12px; background:var(--bg); border:1px solid var(--line); border-radius:6px; }
  .pf-strip .m-label { font-weight:600; font-size:13px; margin-bottom:6px; }
  .pf-list { list-style:none; display:flex; flex-wrap:wrap; gap:6px 14px; margin:0; padding:0; }
  .pf-list li { display:flex; align-items:baseline; gap:5px; font-size:12px; }
  .pf-list .tick-lbl { color:var(--muted); font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11px; }
  .pf-list .pf { font-weight:600; }
  .pf-list .src-tag { font-size:10px; color:#64748b; background:#f1f5f9; border-radius:3px; padding:0 4px; }
  .pf-list .src-tag.real { color:#1d4ed8; background:#dbeafe; }
  .tail { border-left:3px solid var(--line); padding-left:12px; margin:12px 0; }
  .kv { display:grid; grid-template-columns:130px 1fr; gap:6px 14px; font-size:13px; }
  .kv dt { color:var(--muted); }
  .kv dd { margin:0; font-family:ui-monospace,Menlo,monospace; word-break:break-all; }
  .bad-note { background:#fdeeec; color:#c0392b; border-radius:6px; padding:8px 10px; font-size:13px; }
  .src { font-size:12px; color:var(--muted); }
  .src b { color:var(--fg); font-weight:500; }
  footer { margin-top:28px; color:#94a3b8; font-size:11px; text-align:center; }
</style>
</head>
<body>
<div class="wrap">
  <h1>真实安装实测报告</h1>
  <p class="sub">机器本机实测 · 生成于 ${esc(stamp)} · 对话判定场景 ${esc(data.budgetName)} 场景 · 自动化参照线读 ${esc(join(historyRoot, "perf-local"))}</p>

  <div class="overall">
    <span class="dot"></span>
    <span class="label">${esc(overallLabel)}</span>
    <span class="meta">${esc(overallMeta)}</span>
  </div>

  ${glossaryHtml(esc)}

  <div class="section-title">历史趋势曲线</div>
  ${trendCards}

  <div class="section-title">六指标卡片</div>
  ${metricCards}

  <div class="section-title">证据</div>

  <details class="card ev" open>
    <summary><span class="title">安装事实（从文件系统还原，不是计时）</span><span class="chev" aria-hidden="true">▸</span></summary>
    ${installFactsHtml}
    <p class="muted" style="margin-top:12px">
      安装本身没有打点——那一刻产品还没在运行，没人给它计时。这里报的是两个可还原的事实：bundle 被拷进来的时间、dataDir 被创建的时间。
      两者的间隔是「装完之后隔了多久才打开」，<b>不是</b>安装耗时。把它当安装耗时是错的，所以这里不叫它安装耗时——② 那一行因此记为「缺失」。
    </p>
  </details>

  ${reloadBlock}

  <details class="card ev">
    <summary><span class="title">读取的日志</span><span class="chev" aria-hidden="true">▸</span></summary>
    <div class="src"><b>api.log</b> ${esc(data.sources.api.file)}<br>
      ${data.sources.api.size} bytes · userData 名 “${esc(data.sources.api.name)}”</div>
    <div class="src" style="margin-top:8px"><b>shell.log</b> ${esc(data.sources.shell.file)}<br>
      ${data.sources.shell.size} bytes · userData 名 “${esc(data.sources.shell.name)}”</div>
    <div class="src" style="margin-top:8px"><b>本次快照</b> ${esc(ctx.snapshotPath ?? "（未落盘）")}<br>
      下一次运行时它成为实测线上的一个历史点。</div>
    <p class="muted" style="margin-top:12px">
      报告只读取产品自己写的日志，不注入任何探针；渲染时不探测本机文件系统，所以在一台 CI 机器上渲染 mac 的产物，印出来的仍是 mac 的数。
      启动判定用 first / warm 两档（由日志判定档位），对话判定用 “${esc(data.budgetName)}” 场景；残差为 0 表示窗口等于分项之和，账目对得上。
    </p>
  </details>

  <footer>real-install-report.mjs · 单文件离线报告 · 判定颜色语义与自动化报告一致</footer>
</div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// main

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const disc = discover(opts);
  const api = pick(disc.apiCandidates, "api.log");
  const shell = pick(disc.shellCandidates, "shell.log");

  if (!api) {
    console.error(`\x1b[1;31m[real-install] no api.log found\x1b[0m
       probed: ${disc.apiCandidates.map((c) => c.file).join("\n               ") || "(nothing)"}
       Is the app installed and has it run at least once?`);
    process.exit(2);
  }
  if (!shell) {
    console.error(`\x1b[1;31m[real-install] no shell.log found\x1b[0m
       probed: ${disc.shellCandidates.map((c) => c.file).join("\n               ") || "(nothing)"}`);
    process.exit(2);
  }

  const budgetTable = BUDGETS[opts.budget];
  if (!budgetTable) {
    console.error(`\x1b[1;31m[real-install] unknown budget "${opts.budget}"; known: ${Object.keys(BUDGETS).join(", ")}\x1b[0m`);
    process.exit(2);
  }

  const apiText = readFileSync(api.file, "utf8");
  const shellText = readFileSync(shell.file, "utf8");

  const { sessions, reloadTails } = launchSessions(shellText);
  const launches = sessions.map((s) => {
    const judged = judgeLaunch(s, BUDGETS);
    return { ...s, rows: judged.rows, summary: judged.summary, note: judged.note };
  });

  const chats = chatRuns(apiText).map((run) => ({
    ...run,
    rows: judgeChat(run, budgetTable),
  }));

  // Resolved here, before the verdict counts, because ① is counted too and its
  // table comes from this chain. Pure (a path), no side effects, and the
  // snapshot section below still uses the same value.
  const historyRoot = opts.historyRoot ? resolve(opts.historyRoot) : join(APP_ROOT, "release");

  // Two verdict streams, one exit code. A regressed boot and a regressed chat
  // are both over their lines and both must fail the run; blocking them in
  // separate columns but sharing a silent exit 0 would let the startup half be
  // decorative, which is exactly the shape this report was asked to fix.
  const launchFailures = launches.reduce(
    (n, s) => n + s.rows.filter((r) => r.verdict === "regression" || r.verdict === "hang").length,
    0,
  );
  const chatFailures = chats.reduce(
    (n, c) => n + c.rows.filter((r) => r.verdict === "regression" || r.verdict === "hang").length
      + (c.accounting.complete ? 0 : 1),
    0,
  );
  // ①'s verdict counts too. The report renders the size card and colours the
  // banner from all six groups, so a size row over its line is a failing report
  // — and the usage text promises `0 = every judged row is ok or within
  // tolerance`. It used to be excluded from `failures` altogether, so the HTML
  // said 超出判定线 while the command exited 0 and the text summary said
  // `verdict: pass`: an operator or a script trusting the exit code read a
  // failing report as a pass.
  //
  // Counted from sizeRows() — the rows the card actually renders — rather than
  // from sizeVerdict() alone. ① is not one number: the card ranks the installer
  // row TOGETHER with the payload pieces (backend, envs-template, python,
  // micromamba) through worstOf(), so a piece over its budget paints ① and the
  // banner red while a verdict-only count still said 0. That was the same
  // card-versus-exit-code disagreement this block exists to remove, surviving
  // in the rows the first fix added.
  //
  // install facts are computed ONCE and reused below for data.install: two
  // calls would scan the filesystem twice and — in the window where a DMG is
  // being written — could see two different sizes, leaving the exit code and
  // the card disagreeing about the same run. The pieces come from the same
  // object, so the count and the rendered rows cannot diverge either.
  const sizeFacts = installFacts();
  const automation = automationHistory(historyRoot);
  const sizeFailures = sizeFailureCount({ install: sizeFacts }, automation);
  const failures = launchFailures + chatFailures + sizeFailures;

  const data = {
    generatedAt: new Date().toISOString(),
    budgetName: opts.budget,
    toleranceRatio: TOLERANCE_RATIO,
    sources: {
      api: { file: api.file, size: api.size, name: api.name, otherCandidates: api.all.map((c) => ({ file: c.file, size: c.size })) },
      shell: { file: shell.file, size: shell.size, name: shell.name, otherCandidates: shell.all.map((c) => ({ file: c.file, size: c.size })) },
    },
    install: sizeFacts,
    // `raw` is the event slice a launch was judged over -- kept through
    // judging, then dropped here. It is ~50 objects per launch of parser
    // internals, and emitting it in --json would triple the document for
    // nothing a consumer of this report can use.
    launches: launches.map(({ raw, ...rest }) => rest),
    reloadTails,
    chats,
    failures: { total: failures, launches: launchFailures, chats: chatFailures, size: sizeFailures },
    verdict: failures === 0 ? "pass" : "fail",
  };

  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
    process.exit(failures === 0 ? 0 : 1);
  }

  console.log(renderText(data));

  // --- the snapshot -------------------------------------------------------
  //
  // The trend needs a history and the only place a real-machine point can come
  // from is a previous real run. So this run writes its own six values to
  // release/real-install/<stamp>/real.json and the NEXT run reads them back.
  //
  // It is written before renderHtml() so the file named in the report's
  // evidence block is the one that exists, and `--out` never changes where the
  // snapshot goes: the snapshot is history, the HTML is a rendering of it, and
  // a `--out /tmp/x.html` must not scatter history into /tmp.
  // --history-root redirects BOTH the read and the write. The tests need it:
  // a fixture run that wrote its snapshot into the real release dir polluted
  // the chain every later report reads, so a suite run silently changed the
  // numbers in the next real report. One knob, one tree.
  // A stamp is only second-resolution, so two runs inside the same second —
  // a test that runs twice, a shell `a && b`, a retry — collide on one
  // directory and the second OVERWRITES the first. That is not a cosmetic
  // clash: the trend's whole value is one point per run, and two runs sharing
  // a directory means one of them never happened as far as the curve knows
  // (measured: the "next run reads it back" test saw 0 history, not 1). Bump
  // to the next free second instead.
  const stampFormat = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  let snapshotDir = null;
  let snapshotPath = null;
  let snapshotWritten = false;
  // --no-html says "text summary only, write no file", and a snapshot is a
  // file. Writing one anyway is worse than a stray file: the snapshot IS the
  // trend's memory, so a look-but-do-not-record run would add a point that no
  // report ever showed — history fabricated by a preview. A run that renders
  // nothing records nothing.
  if (opts.html) {
    const now = new Date();
    let stamp = stampFormat(now);
    for (let k = 1; k <= 600 && existsSync(join(historyRoot, "real-install", stamp, "real.json")); k += 1) {
      stamp = stampFormat(new Date(now.getTime() + k * 1000));
    }
    snapshotDir = join(historyRoot, "real-install", stamp);
    snapshotPath = join(snapshotDir, "real.json");
    try {
      mkdirSync(snapshotDir, { recursive: true });
      writeFileSync(snapshotPath, JSON.stringify({
        generatedAt: data.generatedAt,
        budgetName: data.budgetName,
        machine: "real-macos",
        platform: process.platform,
        metrics: realMetrics(data, automationHistory(historyRoot)),
      }, null, 2) + "\n", "utf8");
      snapshotWritten = true;
    } catch (e) {
      // A snapshot that cannot be written costs the next run one point on the
      // curve; it must never cost this run its report.
      console.error(`\x1b[1;33m[real-install] snapshot not written: ${e.message}\x1b[0m`);
    }
  }

  if (opts.html) {
    const out = resolve(opts.out || join(snapshotDir, "real_report.html"));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, renderHtml(data, { historyRoot, snapshotPath: snapshotWritten ? snapshotPath : null }), "utf8");
    console.log(`report written: ${out}`);
    if (snapshotWritten) console.log(`snapshot written: ${snapshotPath}`);
  }

  process.exit(failures === 0 ? 0 : 1);
}

// Importable for its pure helpers (the tests drive sizeVerdict/sizeRows
// directly, so the ① judgement is pinned without needing a real DMG on disk).
// Running the file as a script still does the whole job.
//
// Both sides are resolved through realpath. `process.argv[1]` keeps the
// spelling the caller used while `import.meta.url` is the module's real path,
// so comparing them raw fails whenever the script is reached through a symlink
// — and macOS makes that the normal case, since /tmp and /var are links to
// /private/... . The failure mode was the worst kind: `invokedDirectly` went
// false, main() never ran, and the process printed nothing and exited 0, which
// reads as a successful run with nothing to report rather than as a failure to
// start. `--help` and unknown-option usage were swallowed the same way.
const argvPath = process.argv[1];
let invokedDirectly = false;
if (argvPath) {
  try {
    invokedDirectly = realpathSync(resolve(argvPath)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // A path that does not resolve cannot be this module.
    invokedDirectly = false;
  }
}
if (invokedDirectly) main();
