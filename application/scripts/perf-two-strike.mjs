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
// band where noise lives. `misordered` is in the same position and for the
// same reason: perf-gate exits 1 on it the moment it happens, so there is
// nothing for a second strike to add. Both are still COUNTED in the entry's
// summary, because a trend reader must be able to see them.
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
//     summary: { ok, regression, hang, misordered, skipped } }
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  readMetricDoc,
  readSessionsView,
  metricFileName,
  writerPlatform,
} from "./lib/perf-metrics-files.mjs";

// The gate groups this chain collects rows from. ①②⑥ are one file each; ③④⑤
// share the `sessions` group because that is how they were collected before the
// rename AND how the renderer still sees them (readSessionsView reassembles the
// three files back into one session array). `gate` is the label written into
// each history entry — it is a chain-internal name, not a file name, and it stays
// stable so an old entry and a new entry remain comparable.
//
// ⑦ `7-prompt-size` is collected too: the report draws its history from this
// chain, so without it the ⑦ trend card could only ever show the current run
// (every run writes perf-7-prompt-size-<platform>.json). Every ⑦ row is
// `verdict: observed` and `budget: null`, so collecting it can never create a
// regression or a second strike — it only completes the chain. Its rows also
// carry no `sessionKind` (single point-in-time marker), which is fine: the
// strike key is `${machine}/${sessionKind}/${component}` and the row still
// lands in the entry with its component + durationMs (the character count —
// ⑦ stores chars in `durationMs` so every existing reader works).
//
// The file names themselves come from the shared table, never from a list here.
// A hard-coded per-platform list would know the platform it was written for
// only: main's Linux chain shipped one that named `perf-*-linux.json` and
// nothing else, so on a mac/win artifact dir the same chain read no gates at
// all and appended an empty entry — which reads as "measured nothing" and
// silently resets a two-strike streak.
const SESSIONS_GATE = "sessions";
const FLAT_GATE_METRICS = ["1-installer-size", "2-install-duration", "6-uninstall-residue", "7-prompt-size"];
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
// Names come from the shared table, never a glob: a glob would also pick up the
// history file itself on re-runs.
//
// ①②⑥ are read one metric at a time. ③④⑤ are NOT, and the reason is the
// legacy file: all three used to live in ONE `sessions.json`, and reading each
// metric through its own fallback would open that same file three times and
// file every row three times — tripling the regression count and striking on
// itself. `readSessionsView` reads the three new files and reassembles them
// (or hands back a legacy `sessions.json` whole), so the rows arrive exactly
// once whichever layout the dir uses.
function rowsOfGateDoc(gate, doc) {
  if (gate === SESSIONS_GATE) {
    const out = [];
    for (const s of doc.sessions ?? []) for (const r of s.rows ?? []) out.push(r);
    return out;
  }
  return doc.rows ?? [];
}
const currentGates = [];
{
  const view = readSessionsView(currentDir);
  if (view.doc && !view.doc.parseError) {
    currentGates.push({ gate: SESSIONS_GATE, doc: view.doc, rows: rowsOfGateDoc(SESSIONS_GATE, view.doc) });
  } else if (view.doc?.parseError) {
    console.error(`perf-two-strike: unreadable ${view.doc.file} (${view.doc.parseError}) — skipped`);
  }
  for (const gate of FLAT_GATE_METRICS) {
    const hit = readMetricDoc(currentDir, gate);
    if (!hit) continue;
    if (hit.doc.parseError) {
      console.error(`perf-two-strike: unreadable ${hit.file} (${hit.doc.parseError}) — skipped`);
      continue;
    }
    currentGates.push({ gate, doc: hit.doc, rows: rowsOfGateDoc(gate, hit.doc) });
  }
}
if (currentGates.length === 0) {
  console.log("perf-two-strike: no gate JSON under the metrics dir (gates did not run) — appending an empty entry, no strikes");
}

// --- load the previous run's trend ---------------------------------------------
// The history file is read through the shared table (new name first, legacy
// `trend.json` as fallback). This is the compat window that matters most: CI
// locates the previous run's chain BY FILE NAME, so a hard rename would make
// every run in the 14-day retention window look like a first run — the
// two-strike rule would silently stop firing right when it is being relied on.
// Reading the legacy name keeps the chain unbroken across the rename.
let prevTrend = null;
if (previousDir) {
  const hit = readMetricDoc(previousDir, "history");
  if (hit && hit.doc.parseError) {
    console.error(`perf-two-strike: unreadable previous ${hit.file} (${hit.doc.parseError}) — fresh chain`);
  } else if (hit) {
    prevTrend = hit.doc;
    if (!Array.isArray(prevTrend.history)) prevTrend = null;
  } else {
    console.log("perf-two-strike: no history file from the previous run — fresh chain (first gated run on this branch?)");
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
    `(regression ${currentRegressions.length}, hang ${currentRows.filter((x) => x.row.verdict === "hang").length}, ` +
    `misordered ${currentRows.filter((x) => x.row.verdict === "misordered").length})`,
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
      // The launch's position in the log, when the gate stamped one. A desktop
      // ⑤ doc stacks every launch's rows and two of them share the `first`
      // kind (round 0 — no chat, every row skipped — and the launch that
      // answered); without this the chain cannot tell them apart, and a reader
      // picking "the first `first` row" gets round 0's null. Older chain
      // entries have no such field and readers cope without it.
      ...(r.sessionIndex === undefined ? {} : { sessionIndex: r.sessionIndex }),
      durationMs: r.durationMs ?? null,
      verdict: r.verdict,
    })),
  })),
  regressions: currentRegressions.map((x) => keyOf(x.machine, x.row)),
  summary: {
    ok: currentRows.filter((x) => x.row.verdict === "ok").length,
    regression: currentRegressions.length,
    hang: currentRows.filter((x) => x.row.verdict === "hang").length,
    misordered: currentRows.filter((x) => x.row.verdict === "misordered").length,
    skipped: currentRows.filter((x) => x.row.verdict === "skipped").length,
  },
};
const history = [...(prevTrend?.history ?? []), entry].slice(-TREND_CAP);
try {
  // Written under the NEW name only. The reader above tries new-then-legacy, so
  // this run's own chain still reads back, and a previous run's legacy
  // `trend.json` still feeds this one — no dual write needed, and no window in
  // which the same chain exists under two names.
  const name = metricFileName("history", writerPlatform());
  mkdirSync(currentDir, { recursive: true });
  writeFileSync(join(currentDir, name), JSON.stringify({ history }, null, 2) + "\n");
  console.log(`perf-two-strike: ${name} written (${history.length} entr${history.length === 1 ? "y" : "ies"}, cap ${TREND_CAP})`);
} catch (e) {
  // The chain is best-effort: a write failure must not flip a passing
  // gate run red — the stdout report above is this run's evidence.
  console.error(`perf-two-strike: history write failed (${e.message}) — chain NOT carried, next run starts fresh`);
}

process.exit(strikes.length > 0 ? 1 : 0);
