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
//      ready/healthy event never arrived — that IS the hang signal), or any
//      pair whose events arrived inverted by more than the jitter threshold
//      (misordered: nothing stalled, but the row has no trustworthy number
//      and a measurement that cannot be trusted is not a pass)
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
//        file the same D3 JSON (whether or not --json was passed) as up to
//        THREE files, one per metric this run measured:
//          <dir>/perf-3-cold-start-<win|mac>.json  first session, launch rows
//          <dir>/perf-4-warm-start-<win|mac>.json  warm session, launch rows
//          <dir>/perf-5-first-chat-<win|mac>.json  api rows of BOTH rounds
//                                                  + the first-chat ledger
//          <dir>/perf-7-prompt-size-<win|mac>.json  [SD-PERF] 7th metric: the
//                                                  first prompt-size mark of the
//                                                  first answered chat window
//                                                  (observation only, no verdict)
//        A metric with no rows writes no file, so "file absent" keeps meaning
//        "not measured". CI concatenates every gate's file into the
//        perf-metrics artifact without scraping mixed stdout. Best-effort:
//        a failure to write is logged, never fatal.
//        (Before the rename this was one <dir>/sessions.json holding all three.)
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
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePerfTimeline, splitSessions, firstChatAccounting, chatWindows, windowAnswered } from "./lib/parse-perf-timeline.mjs";
import { judgeSession, exitCode, accountingVerdict, BUDGETS, TOLERANCE_RATIO } from "./lib/perf-verdict.mjs";
import {
  splitSessionRows,
  firstChatLedger,
  metricDoc,
  writeMetricDoc,
  writerPlatform,
  promptSizeRows,
} from "./lib/perf-metrics-files.mjs";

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
  sessions: judged.map((j, i) => ({
    ...j,
    // sessionIndex: WHICH launch in this log a row came from.
    //
    // ③ can hold TWO `first` sessions — the smoke's round 0 provisions and
    // walks the wizard, round 1 seeds wizard-state.json and lands on the
    // workspace — and sessionKind alone cannot tell them apart, so both
    // rounds' rows were filed under one card as if they were one launch.
    // The index is what lets ③ keep only the no-user-data launch the owner
    // hand-times. It is a position in THIS log's session array, not a metric.
    rows: j.rows.map((r) => ({ ...r, sessionKind: j.kind, sessionIndex: i })),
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
      j.summary.hang > 0 ? "HANG" : j.summary.misordered > 0 ? "MISORDERED" : j.summary.regression > 0 ? "REGRESSION" : "ok";
    const blockedNote = j.summary.blocked > 0 ? `, blocked ${j.summary.blocked}` : "";
    const skippedNote = j.summary.skipped > 0 ? `, skipped ${j.summary.skipped}` : "";
    const misorderedNote = j.summary.misordered > 0 ? `, misordered ${j.summary.misordered}` : "";
    console.log(`  ${label}: ${verdict}  (ok ${j.summary.ok}, regression ${j.summary.regression}, hang ${j.summary.hang}${misorderedNote}${blockedNote}${skippedNote})`);
    for (const r of j.rows) {
      const ms = r.durationMs === null ? "missing" : `${r.durationMs}ms`;
      const line = `      ${r.component.padEnd(22)} ${String(ms).padStart(10)}  (budget ${r.budget}ms)`;
      if (r.verdict === "ok") console.log(r.note ? `${line}  <- ${r.note}` : line);
      else if (r.verdict === "skipped") console.log(`  SKP ${line}  <- ${r.note}`);
      else if (r.verdict === "regression") console.log(`  REG ${line}`);
      else if (r.verdict === "blocked") console.log(`  BLK ${line}  <- blocked by ${r.blockedBy}`);
      // MIS, not HANG: nothing stalled. The pair's two events arrived in an
      // order the pair table says cannot happen, so there is no duration to
      // judge — the reason names both events so the reader can go look.
      else if (r.verdict === "misordered") console.log(`  MIS ${line}  <- ${r.missing ?? "pair inverted"}`);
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
      // [SD-PERF-⑤] The split, printed next to the window it splits. ⑤'s
      // headline number is the app's own time, and a reader who sees only the
      // window cannot tell whether the subtraction happened — so the model
      // segment is always shown, and "已去除模型" is what makes the number
      // comparable to a hand-timed one.
      if (a.modelMs !== null) {
        console.log(
          `      first-chat ⑤ app own time: ${a.appMs}ms  (window ${a.windowMs}ms - model ${a.modelMs}ms over ${a.modelCalls} call(s); 已去除模型)`,
        );
      } else if (a.modelRecordMissing) {
        console.log("      first-chat ⑤ app own time: NOT MEASURED — no [model-sse-summary] record overlaps this window");
      }
    }
  }
  if (accountingFailures.length > 0) {
    // Spelled out, because the exit code alone does not say which session or
    // which of the shapes reddened the run.
    for (const f of accountingFailures) {
      if (f.reason === "residual") {
        console.log(`  FAIL session ${f.session}: the first-chat parts do not reconcile (residual ${f.residualMs}ms, must be 0)`);
      } else if (f.reason === "no-model-record") {
        console.log(`  FAIL session ${f.session}: ⑤ could not be measured — ${f.missing.join("; ")}`);
      } else if (f.reason === "misordered") {
        // The window DID close; one of its spans is inverted. Saying "never
        // closed" here would send a reader hunting for a missing run-end mark
        // that is in the log.
        console.log(`  FAIL session ${f.session}: a first-chat span is inverted — ${f.missing.join("; ")}`);
      } else {
        console.log(`  FAIL session ${f.session}: the first-chat window never closed — ${f.missing.join("; ")}`);
      }
    }
  }
  if (escalated === 1 && code === 0 && accountingCode === 0) {
    console.log("  (escalated: --fail-on-regression and regressions present)");
  }
  if (code === 1 && judged.some((j) => j.summary.hang === 0 && j.summary.misordered > 0)) {
    // Spelled out because the exit code alone does not distinguish the two
    // reds: a misordered run failed without anything stalling, and a reader
    // who assumes "exit 1 = something hung" would go looking for the wrong
    // thing.
    console.log("  (red: a pair's events arrived inverted by more than the jitter threshold — no duration was judged)");
  }
}

// SD_PERF_JSON_DIR: file the same D3 JSON for CI artifact collection.
// One invocation now writes up to THREE files, one per metric it measured:
//   perf-3-cold-start-*.json  the first session's launch components
//   perf-4-warm-start-*.json  the warm session's launch components
//   perf-5-first-chat-*.json  the api-domain rows of BOTH rounds + the ledger
// A metric with no rows writes no file at all, so "file absent" keeps meaning
// "not measured" for every reader (the renderer's 未运行 branch depends on it).
// Best-effort — a failure to write is logged, never fatal: an unwritable dir
// is a collection problem, not a gate verdict.
//
// [SD-PERF] 7th metric: also append perf-7-prompt-size-<platform>.json when the
// log carries a prompt-size mark inside the first ANSWERED chat window (the
// first chat's first task request). Absent (stub / fixed route / old binary) →
// no file, so the report treats ⑦ as unmeasured. Observation only: this write
// never touches the exit code.
function firstPromptSize(sessions) {
  let fallback = null;
  for (const s of sessions) {
    const wins = chatWindows(s);
    for (let i = 0; i < wins.length; i++) {
      const w = wins[i];
      const next = i + 1 < wins.length ? wins[i + 1].startIdx : s.length;
      const slice = s.slice(w.startIdx, next);
      const mark = slice.find((e) => e.domain === "api" && e.event === "prompt-size-mark" && e.promptSize);
      if (!mark) continue;
      if (windowAnswered(slice)) return mark.promptSize;
      if (!fallback) fallback = mark.promptSize;
    }
  }
  return fallback;
}
if (process.env.SD_PERF_JSON_DIR) {
  const dir = process.env.SD_PERF_JSON_DIR;
  try {
    // A gate run can be driven for a machine other than the one node runs on
    // (the local one-click chain, a cross-platform collector), so the platform
    // comes from the D3 machine tag when it names one. writerPlatform throws
    // when neither source answers — caught below and logged, never fatal.
    const platform = writerPlatform();
    const docSessions = doc.sessions;
    const split = splitSessionRows(docSessions);
    const common = {
      machine: doc.machine,
      generatedAt: doc.generatedAt,
      log: doc.log,
      toleranceRatio: doc.toleranceRatio,
      budgetSource: doc.budgetSource,
      mode: doc.mode,
    };
    // The session-level note rides its own metric's file: it is the reason that
    // session was not judged, and a note filed under the wrong metric would
    // explain a gap in a card that has no gap.
    //
    // `.find()` picked ONE session per kind, which was right when a kind named
    // exactly one launch. The smoke's round 0 is a `first` session too (it
    // provisions, so provisioning=true), so ③ now has TWO `first` sessions and
    // one of them can be unjudged while the other measures. Measured with a
    // round 0 that died before bootstrapPackaged-enter: the ③ artifact carried
    // 12 rows, `note: null`, and no trace that a whole cold start was never
    // judged -- an artifact-only reader would read it as one measured cold start
    // with nothing missing. That is the W25 shape in the artifact layer.
    //
    // So: collect EVERY note that belongs to the metric, naming the session it
    // came from. A kind that was never seen at all (kind === null, the verdict
    // layer refusing to guess) has no rows in any file, so its note would
    // otherwise vanish entirely -- it rides ③, because ③ is the metric whose
    // precondition failed.
    const notesFor = (kind) =>
      docSessions
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => s.note && (s.kind === kind || s.kind === null))
        .map(({ s, i }) => `session ${i} (${s.kind ?? "unknown kind"}): ${s.note}`);
    const noteOf = (kind) => {
      const notes = notesFor(kind);
      return notes.length ? notes.join(" | ") : undefined;
    };
    for (const [id, rows, note] of [
      ["3-cold-start", split.coldStart, noteOf("first")],
      ["4-warm-start", split.warmStart, noteOf("warm")],
      ["5-first-chat", split.firstChat, undefined],
    ]) {
      // A metric with no rows writes no file at all, so "file absent" keeps
      // meaning "not measured". An unknown-kind session's note must still
      // reach a reader, so ③ is written when it holds rows OR when a session
      // that should have fed it was refused.
      const hasOrphanedNote = id === "3-cold-start" && note !== undefined && rows.length === 0;
      if (rows.length === 0 && !hasOrphanedNote) continue;
      // ⑤ carries its own ledger (the first-chat window's parts, their sum and
      // the residual) — it accounts the ⑤ window, so filing it under ③ would be
      // the same "one measurement, two sections" error the renderer's F24 note
      // was written about.
      //
      // F3: the verdict lives at the DOCUMENT level (doc.accounting.failed);
      // the sessions carry no accounting of their own, so the ledger used to
      // sweep an empty list and ⑤ always recorded failed: [] — a red exitCode
      // with no reason for an artifact-only reader. Pass the document list in.
      const ledger = id === "5-first-chat" ? firstChatLedger(docSessions, doc.accounting?.failed) : {};
      writeMetricDoc(
        dir,
        id,
        metricDoc(id, { ...common, rows, exitCode: doc.exitCode, ...(note ? { note } : {}), ...ledger }),
        platform,
      );
    }
    // [SD-PERF] 7th metric — written after the three timed metrics; no sample
    // → no file (file absent keeps meaning "not measured").
    const promptSize = firstPromptSize(sessions);
    if (promptSize) {
      writeMetricDoc(
        dir,
        "7-prompt-size",
        metricDoc("7-prompt-size", { ...common, rows: promptSizeRows(promptSize), exitCode: doc.exitCode }),
        platform,
      );
    }
  } catch (e) {
    console.error(`perf-gate: SD_PERF_JSON_DIR write failed: ${e.message}`);
  }
}

process.exit(escalated);
