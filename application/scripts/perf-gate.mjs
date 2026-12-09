// perf-gate: run the timing-budget gate over a shell.log.
//
// This is the CLI wrapper the build's smoke step (build-mac.sh step 6, and
// the future Windows twin) calls after a first-launch run: it parses the
// log, judges every session against perf-budget.json and prints a
// human-readable report. Exit code is the verdict:
//
//   0  all sessions judged, no hang (regressions are WARNED but do not
//      fail a single run — the two-strike rule counts consecutive runs;
//      see scripts/lib/perf-verdict.mjs for the escalation design)
//   1  any hang (component over its hangMs budget, or a pair whose
//      ready/healthy event never arrived — that IS the hang signal)
//   2  usage error (no log file, unreadable, or no sessions found)
//   3  sessions exist but NONE was judged (zero verdict rows) — the
//      gate measured nothing and must not report green (F1: a log with
//      no recognizable kind flag is evidence of a coverage gap, not a
//      pass; the wizard/reuse shell paths currently emit no kind flag —
//      see perf-verdict.mjs sessionKind note)
//
// Usage (from application/, or anywhere — paths are argv-based):
//   node scripts/perf-gate.mjs <path-to-shell.log>
//   node scripts/perf-gate.mjs <log> --json          (machine output)
//   node scripts/perf-gate.mjs <log> --fail-on-regression
//        (escalate regressions to exit 1 for release runs / two-strike
//         counting; a wrapper may pass this on the 2nd consecutive run)
//   node scripts/perf-gate.mjs <log> --hang-only
//        (CI machines with NO local baseline: judge only the absolute
//         hang layer — regression lines are baseline-relative and only
//         meaningful on the machine the baselines were measured on, so
//         they are reported "no baseline for this machine" instead of
//         being judged; first-run CI data collection sets a baseline
//         later, P3-2)
//   SD_PERF_JSON_DIR=<dir> (env, optional)
//        write the same D3 JSON (whether or not --json was passed) to
//        <dir>/sessions.json — CI concatenates every gate's file into the
//        perf-metrics artifact without scraping mixed stdout. Best-effort:
//         a failure to write is logged, never fatal.
//
// Pure reading and judging: this script never mutates the log, never
// writes baselines (refreshing baselines is the release-run flow, P3-2)
// and never touches the budget file beyond reading it.
//
// The --json shape is the D3 unified-metrics contract (frozen):
//   { machine, generatedAt, log, toleranceRatio, budgetSource, sessions,
//     exitCode }
// Each session carries { kind, rows, summary }; each row carries
// { component, durationMs, verdict, budget, sessionKind? } — the same row
// shape Phase 2 collectors (package size, install duration) will emit, so
// CI jobs concatenate one artifact from all collectors. `machine` comes
// from SD_PERF_MACHINE (set by CI: runner name/label); "unknown" keeps
// the file loadable when the env is absent.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePerfTimeline, splitSessions, firstChatAccounting } from "./lib/parse-perf-timeline.mjs";
import { judgeSession, exitCode, accountingVerdict, BUDGETS, TOLERANCE_RATIO } from "./lib/perf-verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function usage() {
  console.log(`usage: node scripts/perf-gate.mjs <shell.log> [--json] [--fail-on-regression] [--hang-only]`);
}

function failUsage(msg) {
  console.error(`perf-gate: ${msg}`);
  usage();
  process.exit(2);
}

// --- argv -------------------------------------------------------------------
const argv = process.argv.slice(2);
const jsonOut = argv.includes("--json");
const failOnRegression = argv.includes("--fail-on-regression");
const hangOnly = argv.includes("--hang-only");
const logPath = argv.find((a) => !a.startsWith("--"));
if (!logPath) failUsage("missing <shell.log> path");

let logText;
try {
  logText = readFileSync(logPath, "utf8");
} catch (e) {
  failUsage(`cannot read ${logPath}: ${e.message}`);
}

// --- parse and judge ---------------------------------------------------------
const sessions = splitSessions(parsePerfTimeline(logText));
if (sessions.length === 0) {
  failUsage(`no perf sessions found in ${logPath} (no [perf] module-load line?)`);
}
const judged = sessions.map((s, i) => ({
  ...judgeSession(s, undefined, { hangOnly }),
  // The first-chat accounting travels with its session: it is the checkable
  // form of "end-to-end equals the parts" (a disjoint partition, residual
  // 0). Emitted only when the session saw a chat — a launch-only session
  // has no window to account for, and a fabricated all-null ledger would
  // read as a measurement that failed instead of one that never applied.
  ...(s.some((e) => e.domain === "api" && e.event === "run-enqueue-enter")
    ? { firstChat: firstChatAccounting(s) }
    : {}),
}));
const code = exitCode(judged);
// The accounting is a judgement, not a printout. `perf-budget.json` and
// README-perf-budget both state that a non-zero residual is a failure; until
// now the residual was computed and printed here and never reached the exit
// code, so the gate would pass a ledger whose parts do not add up and the only
// enforcement left was the standalone first-chat-timeline.mjs. Two shapes fail:
// a COMPLETE ledger whose residual is not 0 (the partition table no longer
// describes the chain), and an INCOMPLETE ledger (a chat started and the window
// never closed -- that is the hang the partition exists to catch, and it cannot
// be called "not judged" when the run did happen).
const accountingFailures = accountingVerdict(judged);
const accountingCode = accountingFailures.length === 0 ? 0 : 1;
const escalated = Math.max(
  code,
  failOnRegression && judged.some((j) => j.summary.regression > 0) ? 1 : 0,
  accountingCode,
);

// --- report ------------------------------------------------------------------
// The D3 JSON document is built once; --json prints it, SD_PERF_JSON_DIR
// files it (both are optional and independent).
const doc = {
  machine: process.env.SD_PERF_MACHINE || "unknown",
  generatedAt: new Date().toISOString(),
  log: logPath,
  toleranceRatio: TOLERANCE_RATIO,
  budgetSource: join(here, "perf-budget.json"),
  mode: hangOnly ? "hang-only" : "full",
  sessions: judged.map((j) => ({
    ...j,
    rows: j.rows.map((r) => ({ ...r, sessionKind: j.kind })),
  })),
  accounting: {
    // Named so a reader of the JSON sees WHY the run is red without re-deriving
    // it from the ledger: session index plus the two failing shapes spelled out.
    failed: accountingFailures,
  },
  exitCode: escalated,
};
if (jsonOut) {
  console.log(JSON.stringify(doc, null, 2));
} else {
  console.log(`perf-gate: ${logPath}`);
  console.log(`  budgets: perf-budget.json (tolerance x${TOLERANCE_RATIO})`);
  if (hangOnly) console.log("  mode: hang-only (no local baseline on this machine — regression layer skipped)");
  for (const [i, j] of judged.entries()) {
    const label = `session ${i + 1} [${j.kind ?? "unknown"}]`;
    if (j.note) {
      console.log(`  ${label}: ${j.note}`);
      continue;
    }
    const verdict =
      j.summary.hang > 0 ? "HANG" : j.summary.regression > 0 ? "REGRESSION" : "ok";
    const blockedNote = j.summary.blocked > 0 ? `, blocked ${j.summary.blocked}` : "";
    const skippedNote = j.summary.skipped > 0 ? `, skipped ${j.summary.skipped}` : "";
    console.log(`  ${label}: ${verdict}  (ok ${j.summary.ok}, regression ${j.summary.regression}, hang ${j.summary.hang}${blockedNote}${skippedNote})`);
    for (const r of j.rows) {
      const ms = r.durationMs === null ? "missing" : `${r.durationMs}ms`;
      const line = `      ${r.component.padEnd(22)} ${String(ms).padStart(10)}  (budget ${r.budget}ms)`;
      if (r.verdict === "ok") console.log(r.note ? `${line}  <- ${r.note}` : line);
      else if (r.verdict === "skipped") console.log(`  SKP ${line}  <- ${r.note}`);
      else if (r.verdict === "regression") console.log(`  REG ${line}`);
      else if (r.verdict === "blocked") console.log(`  BLK ${line}  <- blocked by ${r.blockedBy}`);
      else console.log(`  HANG ${line}${r.missing ? `  <- ${r.missing}` : ""}`);
    }
    // The reconciliation, printed where a human reads the numbers: the
    // window, its disjoint parts, and the residual. A non-zero residual
    // means the partition table no longer describes the chain — worth
    // seeing in the log rather than discovering in a report discrepancy.
    if (j.firstChat) {
      const a = j.firstChat;
      if (a.complete) {
        console.log(`      first-chat window: ${a.windowMs}ms = parts ${a.sumMs}ms (residual ${a.residualMs}ms)`);
        for (const p of a.parts) {
          console.log(`        ${p.kind === "gap" ? "gap " : "seg "} ${p.key.padEnd(28)} ${String(p.ms).padStart(8)}ms`);
        }
        for (const n of a.nested) {
          console.log(`        nest ${n.key.padEnd(28)} ${String(n.ms).padStart(8)}ms  (inside ${n.inside})`);
        }
      } else {
        console.log(`      first-chat window: INCOMPLETE — ${a.missing.join("; ")}`);
      }
    }
  }
  if (accountingFailures.length > 0) {
    // Spelled out, because the exit code alone does not say which session or
    // which of the two shapes reddened the run.
    for (const f of accountingFailures) {
      console.log(
        f.reason === "residual"
          ? `  FAIL session ${f.session}: the first-chat parts do not reconcile (residual ${f.residualMs}ms, must be 0)`
          : `  FAIL session ${f.session}: the first-chat window never closed — ${f.missing.join("; ")}`,
      );
    }
  }
  if (escalated === 1 && code === 0 && accountingCode === 0) {
    console.log("  (escalated: --fail-on-regression and regressions present)");
  }
}

// SD_PERF_JSON_DIR: file the same D3 JSON for CI artifact collection.
// Best-effort — an unwritable dir is a collection problem, not a gate
// verdict; the stdout report above is always the evidence of record.
if (process.env.SD_PERF_JSON_DIR) {
  try {
    mkdirSync(process.env.SD_PERF_JSON_DIR, { recursive: true });
    writeFileSync(join(process.env.SD_PERF_JSON_DIR, "sessions.json"), JSON.stringify(doc, null, 2) + "\n");
  } catch (e) {
    console.error(`perf-gate: SD_PERF_JSON_DIR write failed: ${e.message}`);
  }
}

process.exit(escalated);
