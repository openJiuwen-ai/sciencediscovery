#!/usr/bin/env node
// perf-api-gate: judge the first-chat window from an API-only log.
//
// WHY A SEPARATE ENTRY POINT
//   perf-gate.mjs slices its log into sessions at the desktop shell's
//   `[perf] module-load` line and then asks sessionKind() which budget table
//   applies (the `provisioning=true|false` flag on bootstrapPackaged-enter).
//   Linux ships no Electron shell, so an api.log read on its own carries
//   neither line: splitSessions() returns zero sessions and perf-gate exits
//   2 with "no perf sessions found ... (no [perf] module-load line?)".
//
//   The eight segments plus the run-end marker ARE written on Linux — they
//   ride services/api's operational logger, which is platform-agnostic and
//   files <dataDir>/logs/api.log at the default `info` level. What was
//   missing was an entry point that judges them without inventing a shell.
//
//   This gate therefore groups by the window's own opening marker
//   (run-enqueue-enter), exactly as first-chat-timeline.mjs does, and judges
//   the api-domain components against the SAME perf-budget.json table the
//   desktop gates use. Nothing about the budget or the verdict layer is
//   duplicated here; see `judgeRows` for the one deliberate difference.
//
// Usage:
//   node application/scripts/perf-api-gate.mjs <api.log> [--json] [--hang-only]
//
// Env:
//   SD_PERF_MACHINE   machine tag (default "unknown")
//   SD_PERF_JSON_DIR  write perf-5-first-chat-linux.json here (best-effort)
//
// Exit:
//   0  judged, no hang, and every window reconciles
//   1  a hang, or a window whose parts do not reconcile
//   2  usage error (no log, unreadable, or no first-chat window in it)
//   3  windows exist but none produced a verdict row — measured nothing,
//      must not report green
//
// The JSON shape is perf-gate's D3 contract (frozen): { machine, generatedAt,
// log, toleranceRatio, budgetSource, mode, sessions, accounting, exitCode },
// with each session carrying { kind, rows, summary, firstChat? }. The
// platform-suffixed file name is the one the trend chain and the report
// renderer read for this metric; `machine` and the CI artifact name carry the
// architecture, the file name does not.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parsePerfTimeline,
  componentDurations,
  firstChatAccounting,
  API_DOMAIN_COMPONENTS,
} from "./lib/parse-perf-timeline.mjs";
import { judgeComponent, accountingVerdict, componentSkipped, BUDGETS, TOLERANCE_RATIO } from "./lib/perf-verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const OUT_FILE = "perf-5-first-chat-linux.json";

function usage() {
  console.log("usage: node scripts/perf-api-gate.mjs <api.log> [--json] [--hang-only]");
}

function failUsage(msg) {
  console.error(`perf-api-gate: ${msg}`);
  usage();
  process.exit(2);
}

// --- argv -------------------------------------------------------------------
const argv = process.argv.slice(2);
const jsonOut = argv.includes("--json");
const hangOnly = argv.includes("--hang-only");
const logPath = argv.find((a) => !a.startsWith("--"));
if (!logPath) failUsage("missing <api.log> path");

let logText;
try {
  logText = readFileSync(logPath, "utf8");
} catch (e) {
  failUsage(`cannot read ${logPath}: ${e.message}`);
}

// --- group into first-chat windows -------------------------------------------
// One window per run-enqueue-enter, closed by the next one. This is
// first-chat-timeline.mjs's boundary, not splitSessions()'s: an api-only log
// has no shell line to slice at, and the window's own opening marker is the
// honest boundary for what this gate measures.
const events = parsePerfTimeline(logText);
const starts = [];
events.forEach((e, i) => {
  if (e.domain === "api" && e.event === "run-enqueue-enter") starts.push(i);
});
if (starts.length === 0) {
  failUsage(`no first-chat window in ${logPath} (no [api] event=sd-perf component=run-enqueue phase=enter line?)`);
}
const windows = starts.map((from, k) => {
  const to = k + 1 < starts.length ? starts[k + 1] : events.length;
  return events.slice(from, to);
});

// --- judge ------------------------------------------------------------------
// The budget table: `first`. Its api-domain rows are identical to `warm`'s
// (verified component by component), so reading one table cannot misjudge a
// warm run — and a third table for Linux would be three tables to keep in
// step for no measured difference.
//
// `kind` is reported as "first" because that is the table actually read, and
// because the report renderer collects the ⑤ first-chat rows out of the
// session whose kind is "first" or "warm". A Linux session carries no shell
// rows at all, so the ③ card this session also feeds renders as 未测量
// (zero rows -> not-judged) rather than wearing a green badge.
function judgeRows(window) {
  const table = BUDGETS.first;
  const durations = componentDurations(window);
  const rows = [];
  for (const d of durations) {
    // Only the api-domain components exist in this log. A shell/stack pair is
    // absent because Linux has no desktop shell, not because anything hung —
    // judging it would false-red a healthy run on a component this platform
    // never had. Skipping is not the same as reporting it green: the row is
    // simply not emitted, so the report shows ③ as unmeasured.
    if (!API_DOMAIN_COMPONENTS.includes(d.component)) continue;
    const budget = table[d.component];
    if (!budget) continue; // unbudgeted: parser-only, not judged
    if (componentSkipped(window, d.component) && d.durationMs === null) {
      rows.push({
        component: d.component,
        verdict: "skipped",
        durationMs: null,
        budget: budget.hangMs,
        note: "feature off (evidence: skipped marker)",
      });
      continue;
    }
    rows.push(judgeComponent(d.component, d.durationMs, d.missing, budget, undefined, hangOnly));
  }
  return rows;
}

const judged = windows.map((w) => {
  const rows = judgeRows(w);
  return {
    kind: "first",
    rows,
    summary: {
      hang: rows.filter((r) => r.verdict === "hang").length,
      regression: rows.filter((r) => r.verdict === "regression").length,
      ok: rows.filter((r) => r.verdict === "ok").length,
      blocked: rows.filter((r) => r.verdict === "blocked").length,
      skipped: rows.filter((r) => r.verdict === "skipped").length,
    },
    // The accounting travels with its window: it is the checkable form of
    // "end-to-end equals the parts" (a disjoint partition, residual 0).
    firstChat: firstChatAccounting(w),
  };
});

// A hang anywhere is a hard fail. Zero verdict rows means nothing was
// measured and must not report green (the same shape perf-gate's exit 3
// guards).
const rowCount = judged.reduce((n, j) => n + j.rows.length, 0);
const hasHang = judged.some((j) => j.summary.hang > 0);
const accountingFailures = accountingVerdict(judged);
const exit = hasHang || accountingFailures.length > 0 ? 1 : rowCount === 0 ? 3 : 0;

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
  accounting: { failed: accountingFailures },
  exitCode: exit,
};

if (jsonOut) {
  console.log(JSON.stringify(doc, null, 2));
} else {
  console.log(`perf-api-gate: ${logPath}`);
  console.log(`  budgets: perf-budget.json (tolerance x${TOLERANCE_RATIO})`);
  if (hangOnly) console.log("  mode: hang-only (no local baseline on this machine — regression layer skipped)");
  for (const [i, j] of judged.entries()) {
    const verdict = j.summary.hang > 0 ? "HANG" : j.summary.regression > 0 ? "REGRESSION" : "ok";
    const skippedNote = j.summary.skipped > 0 ? `, skipped ${j.summary.skipped}` : "";
    console.log(
      `  window ${i + 1}/${judged.length} [${j.kind}]: ${verdict}  (ok ${j.summary.ok}, regression ${j.summary.regression}, hang ${j.summary.hang}${skippedNote})`,
    );
    for (const r of j.rows) {
      const ms = r.durationMs === null ? "missing" : `${r.durationMs}ms`;
      const line = `      ${r.component.padEnd(22)} ${String(ms).padStart(10)}  (budget ${r.budget}ms)`;
      if (r.verdict === "ok") console.log(r.note ? `${line}  <- ${r.note}` : line);
      else if (r.verdict === "skipped") console.log(`  SKP ${line}  <- ${r.note}`);
      else if (r.verdict === "regression") console.log(`  REG ${line}`);
      else console.log(`  HANG ${line}${r.missing ? `  <- ${r.missing}` : ""}`);
    }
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
  for (const f of accountingFailures) {
    console.log(
      f.reason === "residual"
        ? `  FAIL window ${f.session + 1}: the first-chat parts do not reconcile (residual ${f.residualMs}ms, must be 0)`
        : `  FAIL window ${f.session + 1}: the first-chat window never closed — ${f.missing.join("; ")}`,
    );
  }
}

// SD_PERF_JSON_DIR: file the same D3 JSON for CI artifact collection.
// Best-effort — an unwritable dir is a collection problem, not a verdict.
if (process.env.SD_PERF_JSON_DIR) {
  try {
    mkdirSync(process.env.SD_PERF_JSON_DIR, { recursive: true });
    writeFileSync(join(process.env.SD_PERF_JSON_DIR, OUT_FILE), `${JSON.stringify(doc, null, 2)}\n`);
  } catch (e) {
    console.error(`perf-api-gate: SD_PERF_JSON_DIR write failed: ${e.message}`);
  }
}

process.exit(exit);
