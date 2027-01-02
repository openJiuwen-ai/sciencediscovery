// perf-1-installer-size: judge installer size + payload composition against a
// size budget (D4 — the six-metric CI guard, metric 1).
//
// Data sources (no new instrumentation needed):
//   S1.1  the installer file itself (DMG on darwin, setup.exe on win32) —
//         stat the file
//   S1.2-S1.5  the payload composition from version.json (written by
//         assemble-backend.mjs: piecesMB.backend / envs-template / python /
//         micromamba, plus hyperbot — the embedded runtime, a subset of
//         backend recorded for observation only until phase 2 sets its line)
//         — the pieces the installer carries, so a component that balloons
//         shows up by NAME
//
// The two-layer verdict shape mirrors perf-verdict.mjs (L-C3):
//   hang       over the absolute hang line — hard fail. Installer size is
//              an absolute business number: 554.4MB mac measured from the
//              shipped 0.4.0 installer (581,166,851 bytes; issue #1165);
//              the hang line sits above at the shipped-size + slack, and
//              GROWTH is what the budget exists to catch.
//   regression over baseline x tolerance — warn on the first run, fail on
//              the second consecutive run (two-strike, handled by CI).
//   ok         within both.
//
// Machine-relative numbers: sizes are platform-specific but machine-
// INdependent (a file is its bytes everywhere), so baselines need no
// per-machine split — only per-platform (mac/win tables).
//
// Usage (from application/, or anywhere — paths are argv-based):
//   node scripts/perf-1-installer-size.mjs <installer> <version.json> [--json]
//
// Exit codes (perf-gate.mjs convention):
//   0  all components judged, no overage
//   1  any component over its hang line
//   2  usage error (missing/unreadable file)
//   3  nothing judged (version.json carries no piecesMB — a stale or
//      foreign manifest must not read as green; F1 shape)
//
// Output (--json): the D3 unified row shape so CI concatenates one
// artifact with the timing gate's rows:
//   { machine, generatedAt, kind: "size", installer, rows, exitCode }
//   row: { component, durationMs: MB, verdict, budget, sessionKind: "size" }
// (durationMs carries MB — one number per component, same key name for the
// concatenating consumer; the README documents the unit.)
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeMetricDoc, writerPlatform } from "./lib/perf-metrics-files.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// --- budget ------------------------------------------------------------------
// Platform tables calibrated from the shipped 0.4.0 darwin-arm64
// installer (581,166,851 bytes = 554.4MB) and its real manifest:
// piecesMB backend 947.7 / envs-template 350.4 / python 62 /
// micromamba 13.8. Baselines are the measured values rounded to whole
// MB; the hang line is round(baseline x 1.5) — generous slack, because
// the budget exists to catch accidental ballooning (a debug build
// shipping, a duplicated payload), not 5MB drift (manifest sizes drift
// with dependency updates; recalibrate on the same page when they do).
// The win32 payload table starts from the darwin measurements — the
// pieces are the same cross-platform payload family (backend SEA,
// envs-template, cpython, micromamba), same order of magnitude; win's
// own numbers land with the first daily run and recalibrate there. The
// installer hang line (830 mac) must sit ABOVE its regression line
// (round(554 x 1.4) = 776) or the warn band is empty and every overage
// reads as an immediate hard fail — the two-strike layer the chain
// exists for would never see a sample. The eval-pinned test re-checks
// that invariant for every component in every table.
const SIZE_BUDGETS = {
  darwin: {
    toleranceRatio: 1.4,
    components: {
      installer:  { hangMB: 830, baselineMB: 554 },
      backend:    { hangMB: 1430, baselineMB: 948 },
      "envs-template": { hangMB: 530, baselineMB: 350 },
      python:     { hangMB: 95,  baselineMB: 62 },
      micromamba: { hangMB: 22,  baselineMB: 14 },
      // [SD-PERF] G10: the embedded Hyperbot runtime (a subset of `backend`).
      // Phase 1 records it for observation only — no baseline/hang line until
      // a real package measures it (phase 2). observeOnly keeps it out of
      // payloadJudged and out of the exit code.
      hyperbot:   { observeOnly: true },
    },
  },
  win32: {
    toleranceRatio: 1.4,
    components: {
      installer:  { hangMB: 880, baselineMB: 587 },
      backend:    { hangMB: 1430, baselineMB: 948 },
      "envs-template": { hangMB: 530, baselineMB: 350 },
      python:     { hangMB: 95,  baselineMB: 62 },
      micromamba: { hangMB: 22,  baselineMB: 14 },
      hyperbot:   { observeOnly: true },
    },
  },
};

function usage() {
  console.log(`usage: node scripts/perf-1-installer-size.mjs <installer> <version.json> [--json]`);
}

function failUsage(msg) {
  console.error(`perf-1-installer-size: ${msg}`);
  usage();
  process.exit(2);
}

// --- argv --------------------------------------------------------------------
// Strict argv: --json is the only flag. An unknown flag is a usage error
// (exit 2), NOT a silent no-op — the CI wiring forwards flag sets around
// (SD_PERF_SMOKE_ARGS), and a flag that vanishes without a trace once
// wired a timing-gate flag into this gate and nobody noticed (review
// round 3: --hang-only reached here and was dropped by the argv filter).
const KNOWN_FLAGS = new Set(["--json"]);
for (const a of process.argv.slice(2)) {
  if (a.startsWith("--") && !KNOWN_FLAGS.has(a)) {
    failUsage(`unknown flag: ${a} (this gate takes only --json — the timing-gate flags belong to perf-gate.mjs)`);
  }
}
const argv = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const jsonOut = process.argv.slice(2).includes("--json");
if (argv.length < 2) failUsage("missing <installer> and <version.json> paths");
const [installerPath, manifestPath] = argv;

let installerBytes;
try {
  installerBytes = statSync(installerPath).size;
} catch (e) {
  failUsage(`cannot stat installer ${installerPath}: ${e.message}`);
}

let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (e) {
  failUsage(`cannot read manifest ${manifestPath}: ${e.message}`);
}

// --- platform table selection -------------------------------------------------
// The manifest records the payload platform exactly as assemble-backend
// writes it (assemble-backend.mjs:1429): "win32-x64" / "darwin-arm64" /
// "darwin-x64" — the assemble platform dialect values, NOT the bare family
// this table keys on. Normalize through the family (assemblePlatformFamily
// shape: startsWith darwin/win32) so a real manifest finds its table; the
// installer extension is the last-resort fallback for a foreign manifest.
const assembleFamily = (p) =>
  typeof p === "string" && p.startsWith("darwin") ? "darwin" :
  typeof p === "string" && p.startsWith("win32") ? "win32" : null;
const platform =
  assembleFamily(manifest.platform) ??
  (/\.(dmg)$/i.test(installerPath) ? "darwin" : /\.(exe)$/i.test(installerPath) ? "win32" : null);
const table = platform ? SIZE_BUDGETS[platform] : null;
if (!table) {
  console.error("perf-1-installer-size: platform unknowable (manifest has no platform, installer extension unrecognized)");
  process.exit(3);
}

// --- measure + judge ----------------------------------------------------------
const installerMB = Math.round((installerBytes / (1024 * 1024)) * 10) / 10;
const pieces = manifest.piecesMB ?? null;
const rows = [];
const missingComponents = [];

function judgeSize(component, measuredMB, budgetLine) {
  // [SD-PERF] G10: phase-1 observation row. It has no baseline/hang line yet
  // (the first real Hyperbot package has not been measured), so there is
  // nothing to compare against — the row carries the measured MB and a word
  // that says so instead of pretending to be ok. It never enters the exit
  // code and never counts as a missing component.
  if (budgetLine.observeOnly) {
    return {
      component,
      durationMs: measuredMB,
      verdict: "observed",
      budget: null,
      sessionKind: "size",
      note: "阶段 1 观测：尚无基线/超标线，待真机 Hyperbot 包实测后定线（阶段 2）",
    };
  }
  // Both lines travel on EVERY row, whatever the verdict.
  //
  // `budget` alone was ambiguous: it held the hang line on an ok/hang row and
  // the REGRESSION line on a regression row, so a consumer that tried to
  // recover the pair from `budget` had to guess which one it was holding —
  // real-install-report guessed wrong and produced a ① verdict the gate never
  // gave. `baselineMB`/`regressionMB`/`hangMB` name each quantity once, so no
  // reader has to invert a formula to find them.
  const regressionLine = Math.round(budgetLine.baselineMB * table.toleranceRatio);
  const lines = {
    baselineMB: budgetLine.baselineMB,
    regressionMB: regressionLine,
    hangMB: budgetLine.hangMB,
  };
  if (measuredMB === null || measuredMB === undefined) {
    // F1 shape: a component the manifest did not measure is NOT a size
    // overage — reporting it "hang" would dress a payload-manifest gap as
    // the hard-fail layer. Record it as not-judged and let the exit code
    // below speak (nothing judged for the payload -> exit 3, never green).
    missingComponents.push(component);
    return { component, durationMs: null, verdict: "not-judged", budget: budgetLine.hangMB, ...lines, sessionKind: "size", missing: `${component} not in manifest piecesMB` };
  }
  if (measuredMB > budgetLine.hangMB) {
    return { component, durationMs: measuredMB, verdict: "hang", budget: budgetLine.hangMB, ...lines, sessionKind: "size" };
  }
  if (measuredMB > regressionLine) {
    return { component, durationMs: measuredMB, verdict: "regression", budget: regressionLine, ...lines, sessionKind: "size" };
  }
  return { component, durationMs: measuredMB, verdict: "ok", budget: budgetLine.hangMB, ...lines, sessionKind: "size" };
}

rows.push(judgeSize("installer", installerMB, table.components.installer));
if (pieces) {
  for (const [name, budgetLine] of Object.entries(table.components)) {
    if (name === "installer") continue;
    // [SD-PERF] G10: a piece the manifest does not carry at all (the embedded
    // runtime on a JiuwenSwarm build) is simply absent — an observation row
    // with no number would be noise, not a gap in the payload.
    if (budgetLine.observeOnly && (pieces[name] === undefined || pieces[name] === null)) continue;
    rows.push(judgeSize(name, pieces[name] ?? null, budgetLine));
  }
}

const summary = {
  hang: rows.filter((r) => r.verdict === "hang").length,
  regression: rows.filter((r) => r.verdict === "regression").length,
  ok: rows.filter((r) => r.verdict === "ok").length,
  observed: rows.filter((r) => r.verdict === "observed").length,
  "not-judged": missingComponents.length,
};
// F1: the gate is green only when the payload composition (the S1.2-S1.5
// segments this gate exists for) was actually measured. A manifest without
// piecesMB, or a partial map with components missing, measured less than
// the table expects — a green exit would be the W25 shape wearing a CI
// badge, so exit 3 either way.
const payloadJudged = pieces !== null && missingComponents.length === 0;
const code = summary.hang > 0 ? 1 : !payloadJudged ? 3 : 0;

// --- report --------------------------------------------------------------------
// The D3 JSON document is built once; --json prints it, SD_PERF_JSON_DIR
// files it (both are optional and independent).
// [SD-PERF] G7: the backend the package was assembled with. assemble-backend
// writes it into version.json (`agentBackend: "hyperbot" | "jiuwenswarm"`,
// assemble-backend.mjs:86/2062); the report keys its backend badge off this
// field, so the doc must carry it. Falls back to the build-time env var for a
// manifest that predates the field, and stays null when neither says (an empty
// or blank value is \"not recorded\", never a backend called \"\").
const agentBackendRaw = manifest.agentBackend ?? process.env.SD_PACKAGE_BACKEND;
const agentBackend = typeof agentBackendRaw === "string" && agentBackendRaw.trim()
  ? agentBackendRaw.trim().toLowerCase()
  : null;
const doc = {
  machine: process.env.SD_PERF_MACHINE || "unknown",
  generatedAt: new Date().toISOString(),
  kind: "size",
  installer: { path: installerPath, mb: installerMB },
  platform,
  agentBackend,
  rows,
  summary,
  exitCode: code,
};
if (jsonOut) {
  console.log(JSON.stringify(doc, null, 2));
} else {
  console.log(`perf-1-installer-size: ${installerPath} (${platform})`);
  console.log(`  installer: ${installerMB} MB`);
  for (const r of rows) {
    const mb = r.durationMs === null ? "missing" : `${r.durationMs}MB`;
    if (r.verdict === "observed") {
      console.log(`  OBS ${r.component.padEnd(16)} ${String(mb).padStart(10)}  (${r.note})`);
      continue;
    }
    const line = `      ${r.component.padEnd(16)} ${String(mb).padStart(10)}  (budget ${r.budget}MB)`;
    if (r.verdict === "ok") console.log(line);
    else if (r.verdict === "regression") console.log(`  REG ${line}`);
    else if (r.verdict === "not-judged") console.log(`  ??? ${line}${r.missing ? `  <- ${r.missing}` : ""}`);
    else console.log(`  HANG ${line}`);
  }
}

// SD_PERF_JSON_DIR: file the same D3 JSON for CI artifact collection.
// Best-effort — an unwritable dir is a collection problem, not a gate
// verdict; the stdout report above is always the evidence of record.
if (process.env.SD_PERF_JSON_DIR) {
  try {
    writeMetricDoc(process.env.SD_PERF_JSON_DIR, "1-installer-size", doc, writerPlatform());
  } catch (e) {
    console.error(`perf-1-installer-size: SD_PERF_JSON_DIR write failed: ${e.message}`);
  }
}

process.exit(code);
