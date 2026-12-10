#!/usr/bin/env node
// perf-two-strike.mjs — two-strike regression escalation + trend chain (T3.2).
//
// Noise control (L-C3): a single run over a regression line (baseline x
// tolerance) only WARNS — shared-runner timing noise must not fail a
// commit on one bad sample. The SECOND consecutive run with the SAME
// regression fails. That needs cross-run state, and a check-run's
// conclusion cannot carry it: a strike-1 run exits 0 (success), so
// "previous check green" cannot distinguish clean from strike-1. The
// state carrier is the perf-metrics artifact itself: every run appends
// its verdicts to trend.json, CI downloads the previous run's
// perf-metrics artifact before this script runs, and this script:
//
//   1. compares the current regression rows against the LAST entry of
//      the previous trend (the immediately previous run — consecutive
//      semantics); matching key (machine/sessionKind/component) = the
//      second strike;
//   2. appends this run's entry to trend.json (in the current metrics
//      dir — uploaded with this run's artifact, carrying the chain on).
//
// Exit codes:
//   0  no double strike (no regressions, or first strike of a pair)
//   1  at least one regression struck twice (consecutive runs)
//   2  usage error / --current dir does not exist (wiring bug)
//
// An EXISTING current dir with no gate JSON is not an error (the gates
// did not run — e.g. the build failed first; the job is already red):
// an empty entry is still appended so the chain records "measured
// nothing", and the next run's regressions cannot strike against it
// (conservative: an unmeasured run breaks the consecutive chain).
//
// hang rows never strike: the absolute hang layer already hard-fails
// its own gate every run — two-strike is exclusively for the tolerance
// band where noise lives.
//
// Usage:
//   node scripts/perf-two-strike.mjs --current <metrics-dir> [--previous <prev-dir>]
//
// Env (optional, recorded into the trend entry for traceability):
//   SD_PERF_RUN_ID / SD_PERF_SHA / SD_PERF_BRANCH
//
// The trend file shape (frozen, D3-adjacent):
//   { history: [ entry, ... ] }   (capped, most recent LAST)
// entry:
//   { runId, sha, branch, generatedAt,
//     gates: [ { gate, machine, rows: [ { component, sessionKind,
//       durationMs, verdict } ] } ],
//     regressions: [ "machine/kind/component", ... ],
//     summary: { ok, regression, hang, skipped } }
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// The gate kinds this chain ingests. Each kind may be filed under more than
// one name: the platform-suffixed convention names the file after the metric
// it carries, while the older layout named it after the gate that produced
// it. Both are read, newest name first — the kinds, their row shapes and the
// trend keys are unchanged, so a chain may hold either or both.
//
// The list is fixed rather than a glob on purpose: a glob would also pick up
// the trend file itself on a re-run.
const GATE_FILES = ["sessions", "size", "install", "uninstall"];
const GATE_FILE_NAMES = {
  sessions: ["perf-5-first-chat-linux.json", "sessions.json"],
  size: ["perf-1-installer-size-linux.json", "size.json"],
  install: ["perf-2-install-duration-linux.json", "install.json"],
  uninstall: ["perf-6-uninstall-residue-linux.json", "uninstall.json"],
};
// The chain carrier itself, under both naming conventions.
const TREND_FILE_NAMES = ["perf-history-linux.json", "trend.json"];
const TREND_CAP = 30;

// --- argv --------------------------------------------------------------------
const argv = process.argv.slice(2);
function argValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
const currentDir = argValue("--current");
const previousDir = argValue("--previous");
if (!currentDir) {
  console.error("usage: node scripts/perf-two-strike.mjs --current <metrics-dir> [--previous <prev-dir>]");
  process.exit(2);
}
if (!existsSync(currentDir)) {
  console.error(`perf-two-strike: --current dir does not exist: ${currentDir} (SD_PERF_JSON_DIR wiring bug)`);
  process.exit(2);
}

// --- load the current run's gate JSONs ----------------------------------------
// Fixed file names by convention (SD_PERF_JSON_DIR layout, v8-d8) — a glob
// would also pick up trend.json itself on re-runs.
function rowsOfGateDoc(gate, doc) {
  if (gate === "sessions") {
    const out = [];
    for (const s of doc.sessions ?? []) for (const r of s.rows ?? []) out.push(r);
    return out;
  }
  return doc.rows ?? [];
}
// First name that exists wins. Returning the name too, so a miss is reported
// against the name that was actually looked for.
function resolveGateFile(dir, names) {
  for (const name of names) {
    const p = join(dir, name);
    if (existsSync(p)) return { name, path: p };
  }
  return null;
}
const currentGates = [];
for (const gate of GATE_FILES) {
  const found = resolveGateFile(currentDir, GATE_FILE_NAMES[gate]);
  if (!found) continue;
  try {
    const doc = JSON.parse(readFileSync(found.path, "utf8"));
    currentGates.push({ gate, fileName: found.name, doc, rows: rowsOfGateDoc(gate, doc) });
  } catch (e) {
    console.error(`perf-two-strike: unreadable ${found.name} (${e.message}) — skipped`);
  }
}
if (currentGates.length === 0) {
  console.log("perf-two-strike: no gate JSON under the metrics dir (gates did not run) — appending an empty entry, no strikes");
}

// --- load the previous run's trend ---------------------------------------------
let prevTrend = null;
let prevTrendName = null;
if (previousDir) {
  const found = resolveGateFile(previousDir, TREND_FILE_NAMES);
  if (found) {
    prevTrendName = found.name;
    try {
      prevTrend = JSON.parse(readFileSync(found.path, "utf8"));
      if (!Array.isArray(prevTrend.history)) prevTrend = null;
    } catch (e) {
      console.error(`perf-two-strike: unreadable previous ${found.name} (${e.message}) — fresh chain`);
    }
  } else {
    console.log("perf-two-strike: no trend file from the previous run — fresh chain (first gated run on this branch?)");
  }
}
const previousEntry = prevTrend ? prevTrend.history[prevTrend.history.length - 1] ?? null : null;

// --- strike comparison ----------------------------------------------------------
const keyOf = (machine, r) => `${machine}/${r.sessionKind}/${r.component}`;
const currentRows = [];
for (const g of currentGates) {
  for (const r of g.rows) currentRows.push({ gate: g.gate, machine: g.doc.machine ?? "unknown", row: r });
}
const currentRegressions = currentRows.filter((x) => x.row.verdict === "regression");
const prevRegressionKeys = new Set(previousEntry?.regressions ?? []);
const strikes = currentRegressions.filter((x) => prevRegressionKeys.has(keyOf(x.machine, x.row)));

// --- report -----------------------------------------------------------------------
console.log(
  `perf-two-strike: ${currentRows.length} rows across ${currentGates.length} gates ` +
    `(regression ${currentRegressions.length}, hang ${currentRows.filter((x) => x.row.verdict === "hang").length})`,
);
if (previousEntry) {
  console.log(
    `  previous run ${previousEntry.runId ?? "?"} (sha ${String(previousEntry.sha ?? "").slice(0, 10)}): ` +
      `${previousEntry.regressions?.length ?? 0} regression`,
  );
} else {
  console.log("  no previous entry — every current regression is a first strike (warn)");
}
for (const x of currentRegressions) {
  const struck = prevRegressionKeys.has(keyOf(x.machine, x.row));
  const ms = x.row.durationMs === null || x.row.durationMs === undefined ? "missing" : `${x.row.durationMs}ms`;
  console.log(
    `  REG ${keyOf(x.machine, x.row)} ${ms} (budget ${x.row.budget}) — ` +
      (struck ? "SECOND strike (consecutive)" : "first strike (warn)"),
  );
}
if (strikes.length > 0) {
  console.log(`perf-two-strike: ${strikes.length} second strike(s) — escalating (two consecutive runs over the same line)`);
}

// --- chain the trend ---------------------------------------------------------------
const entry = {
  runId: process.env.SD_PERF_RUN_ID || null,
  sha: process.env.SD_PERF_SHA || null,
  branch: process.env.SD_PERF_BRANCH || null,
  generatedAt: new Date().toISOString(),
  gates: currentGates.map((g) => ({
    gate: g.gate,
    machine: g.doc.machine ?? "unknown",
    rows: g.rows.map((r) => ({
      component: r.component,
      sessionKind: r.sessionKind,
      durationMs: r.durationMs ?? null,
      verdict: r.verdict,
    })),
  })),
  regressions: currentRegressions.map((x) => keyOf(x.machine, x.row)),
  summary: {
    ok: currentRows.filter((x) => x.row.verdict === "ok").length,
    regression: currentRegressions.length,
    hang: currentRows.filter((x) => x.row.verdict === "hang").length,
    skipped: currentRows.filter((x) => x.row.verdict === "skipped").length,
  },
};
const history = [...(prevTrend?.history ?? []), entry].slice(-TREND_CAP);
// Write the chain back under the convention this dir already speaks, so a
// re-run replaces its own carrier instead of forking a second one: an existing
// file wins, otherwise the name follows the gates that were found (a dir
// whose gates use the platform-suffixed names gets the suffixed carrier).
// Desktop platforms file legacy names, so their behaviour is unchanged.
const existingCarrier = resolveGateFile(currentDir, TREND_FILE_NAMES);
const usedSuffixedName = currentGates.some((g) => g.fileName !== GATE_FILE_NAMES[g.gate].at(-1));
const trendName = existingCarrier?.name ?? (usedSuffixedName ? TREND_FILE_NAMES[0] : TREND_FILE_NAMES.at(-1));
try {
  mkdirSync(currentDir, { recursive: true });
  writeFileSync(join(currentDir, trendName), JSON.stringify({ history }, null, 2) + "\n");
  console.log(`perf-two-strike: ${trendName} written (${history.length} entr${history.length === 1 ? "y" : "ies"}, cap ${TREND_CAP})`);
} catch (e) {
  // The chain is best-effort: a write failure must not flip a passing
  // gate run red — the stdout report above is this run's evidence.
  console.error(`perf-two-strike: ${trendName} write failed (${e.message}) — chain NOT carried, next run starts fresh`);
}

process.exit(strikes.length > 0 ? 1 : 0);
