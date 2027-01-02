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
//   node application/scripts/perf-api-gate.mjs <api.log> [--model-log <serve.log>] [--agent-backend <hyperbot|jiuwenswarm>] [--json] [--hang-only]
//
// Env:
//   SD_PERF_MACHINE   machine tag (default "unknown")
//   SD_PERF_JSON_DIR  write perf-5-first-chat-linux.json here (best-effort);
//                     [SD-PERF] also perf-7-prompt-size-<platform>.json when
//                     the log carries a prompt-size mark (observation only)
//   SD_PERF_AGENT_BACKEND  --agent-backend fallback (the smoke passes the flag)
//
// Exit:
//   0  judged, no hang, no misordered pair, and every window reconciles
//   1  a hang, a misordered pair, or a window whose parts do not reconcile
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
  LATER_CHAT_COMPONENTS,
  pairEventsOf,
} from "./lib/parse-perf-timeline.mjs";
import { judgeComponent, accountingVerdict, componentSkipped, BUDGETS, TOLERANCE_RATIO, OUT_OF_ORDER_JITTER_MS } from "./lib/perf-verdict.mjs";
import { writeMetricDoc, writerPlatform, metricDoc, promptSizeRows } from "./lib/perf-metrics-files.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const OUT_FILE = "perf-5-first-chat-linux.json";

function usage() {
  console.log("usage: node scripts/perf-api-gate.mjs <api.log> [--model-log <serve.log>] [--agent-backend <hyperbot|jiuwenswarm>] [--json] [--hang-only]");
}

function failUsage(msg) {
  console.error(`perf-api-gate: ${msg}`);
  usage();
  process.exit(2);
}

// --- argv -------------------------------------------------------------------
// Positional args are collected by walking the list rather than with
// `find(a => !a.startsWith("--"))`: `--model-log <path>` takes a VALUE, and a
// value is not a flag, so the naive find would happily return the model log as
// the api log whenever it came first on the command line.
const argv = process.argv.slice(2);
const jsonOut = argv.includes("--json");
const hangOnly = argv.includes("--hang-only");
const positional = [];
let modelLogPath = null;
let agentBackendArg = null;
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--model-log") {
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) failUsage("--model-log needs a path");
    modelLogPath = value;
    i += 1;
    continue;
  }
  // [SD-PERF] G9: the backend the artifact measured, passed by
  // perf-smoke-linux.sh after reading /health's agentExecutor. Recorded on
  // the doc so the report names hyperbot vs jiuwenswarm even without a size
  // doc; the env fallback SD_PERF_AGENT_BACKEND keeps a direct invocation
  // (CI / a manual gate run) able to say the same thing.
  if (arg === "--agent-backend") {
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) failUsage("--agent-backend needs a value");
    agentBackendArg = value;
    i += 1;
    continue;
  }
  if (arg.startsWith("--")) continue;
  positional.push(arg);
}
const rawAgentBackend = agentBackendArg ?? process.env.SD_PERF_AGENT_BACKEND ?? null;
const agentBackend = typeof rawAgentBackend === "string" && rawAgentBackend.trim()
  ? rawAgentBackend.trim().toLowerCase()
  : null;
const logPath = positional[0];
if (!logPath) failUsage("missing <api.log> path");

let logText;
try {
  logText = readFileSync(logPath, "utf8");
} catch (e) {
  failUsage(`cannot read ${logPath}: ${e.message}`);
}

// [SD-PERF-⑤] The model records live in a DIFFERENT file from the segments.
// api.log is written by the operational logger; `[model-sse-summary]` is a
// `console.info` (jiuwenswarm-model-gateway.ts:476, native-agent/index.ts:184),
// and `serve` starts the API through Supervisor with `stdio: "inherit"`
// (services/launcher/src/supervisor.ts:92), so it lands in serve.log — with no
// ISO line prefix, which is why parsePerfLine accepts a model line without a
// clock. Without this second file ⑤ can never be measured on Linux: the row
// would be `notApplicable` on every run and the accounting verdict would fail
// it as unmeasured, which is the honest outcome but a useless daily gate.
//
// A missing model log is NOT a usage error. It is the same "⑤ could not be
// measured" fact the accounting layer already reports by name, and exiting 2
// here would hide it behind a message about arguments.
let modelEvents = [];
if (modelLogPath) {
  try {
    modelEvents = parsePerfTimeline(readFileSync(modelLogPath, "utf8"))
      .filter((e) => e.domain === "model");
  } catch (e) {
    console.error(`perf-api-gate: cannot read model log ${modelLogPath}: ${e.message} — ⑤ will report unmeasured`);
    modelEvents = [];
  }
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

// [SD-PERF-⑤] Model events are appended to EVERY window rather than sorted
// into one. Their position in a file is meaningless here — they come from a
// different log than the segments, and a record is written when it COMPLETES,
// i.e. after the window it belongs to has already closed. Attribution is done
// by time, not by order: modelTimeInWindow clamps each interval to the window
// and drops the ones that do not overlap it, so a window sees exactly the model
// time that fell inside it. Appending also keeps the api pairs' indices intact,
// which the window's own slicing depends on.
const windowsWithModel = windows.map((w) => [...w, ...modelEvents]);

/**
 * Whether a window is one this gate may judge, and why not when it is not.
 *
 * A window is `answered` when it carries a `recording-done` pair. That marker
 * is the evidence that the model produced a completed turn: in
 * jiuwenswarm-model-gateway.ts the pair's enter rides `record()`, which only
 * runs on the success path, and the request-level catch deliberately writes no
 * orphan done when `record()` never ran. A user-cancelled or failed run
 * therefore has NO recording-done pair.
 *
 * WHY THIS GATE NEEDS THE DISTINCTION. Judging every window made a real
 * measurement unreadable. The v2 field log holds three runs — one cancelled by
 * the user (36160ms), one that failed on a 502 (25686ms), one that answered
 * (7527ms, residual 0). All three reached a terminal mark, so all three
 * produced an `first-chat-e2e` row, and the two that never answered had no
 * `recording-done` — which this gate scored as HANG. The run exited 1 while the
 * log contained a perfectly good first chat, and the red said "a segment
 * hung" about a user pressing cancel.
 *
 * A cancelled or failed run is NOT a performance regression: the user chose to
 * stop one, and a 502 is the model's network, not the app's timing. Both stay
 * in the JSON — `outcome` names them, so nothing is hidden and a reader can
 * still see that three runs happened — but they no longer redden the gate.
 * They are reported as `skipped` with a named reason, which every existing
 * reader already understands (the no-chat exemption uses the same verdict), so
 * no consumer needs a new verdict value.
 *
 * The exemption is NARROW and deliberately so: it covers a run that ENDED
 * without answering. A run that never reached a terminal mark at all
 * (`never-closed`) is still judged — that is the hang this gate exists to
 * catch, and exempting it would let a genuinely stalled run report green.
 *
 * WHAT THE EXEMPTION DOES *NOT* COVER (M5). A HALF pair — only one half of
 * `recording-done` in the log — is NOT exempt, in either direction. The
 * exemption's whole argument is "record() never ran, so there is no
 * recording-done line at all"; a half pair DISPROVES that, because the
 * gateway only writes the done after setting `recordingEntered` (the done at
 * `record()`'s finally and the catch's backfill are both gated on it), so
 * either half's presence proves record() ran. Calling that run cancelled
 * would be a false statement about the log, and it would bury a real missing
 * pair under a `skipped` — the one thing the file's own rule forbids ("a
 * missing segment is a HANG, not a skip: the pair was budgeted, the run
 * happened, and half of it never arrived").
 *
 * Half pairs are reachable on a real machine even though the gateway always
 * writes the done in a `finally`: operational-logging wraps every write in
 * try/catch and DROPS the line on failure (`packages/operational-logging/src/
 * index.ts`) — a full disk, a permission error, or a rotation race past
 * `SCIENCE_AGENT_LOG_MAX_BYTES` — while the lines around it land normally.
 * The enter, the done and the terminal mark are three separate writes, so the
 * middle one can be lost alone.
 *
 * @param {Array} window - one run's PerfEvent[]
 * @returns {{ answered: boolean, closed: boolean, outcome: string }}
 */
function windowOutcome(window) {
  const has = (name) => window.some((e) => e.domain === "api" && e.event === name);
  const entered = has("recording-done-enter");
  const finished = has("recording-done-done");
  const closed = has("first-chat-run-end-mark");
  const fixedRoute = has("hyperbot-fixed-route-mark");
  // The exemption is exactly ONE shape: the run reached its terminal mark and
  // carries NO recording-done line at all.
  if (!entered && !finished) {
    // A fixed-route window has no recording-done pair BY DESIGN: the route
    // bypasses the SD model gateway, so `record()` never runs and the pair
    // never appears (hyperbot-agent.ts marks the route for exactly this
    // reason; perf-verdict.mjs already skips the model segments on it). Its
    // absence is therefore not evidence of "not answered". Such a window is
    // judged like any other closed window — a run that never closes is still
    // the hang this gate exists to catch — and its outcome names the evidence
    // it rests on, so a reader can still tell the two routes apart.
    // KNOWN LIMIT (stated, not hidden): the terminal mark is written for every
    // terminal status, succeeded or cancelled alike, and a fixed-route run
    // emits no success-only marker. A fixed-route run that was cancelled is
    // therefore judged (and may redden the gate) rather than exempted; the
    // per-row verdicts still say which segment, if any, actually hung.
    if (fixedRoute && closed) return { answered: true, closed, outcome: "answered-fixed-route" };
    return { answered: false, closed, outcome: closed ? "ended-without-answer" : "never-closed" };
  }
  if (entered && finished) {
    return { answered: true, closed, outcome: closed ? "answered" : "never-closed" };
  }
  // A half pair is judged. It is NOT "cancelled before recording": one half
  // exists, so record() ran and the other half is a lost write or a broken
  // pair — a real defect, and the hang row names which half is missing.
  return { answered: false, closed, outcome: closed ? "half-pair" : "never-closed" };
}

// A pair whose events arrived inverted is not a timing sample. This mirrors
// judgeSession (perf-verdict.mjs): within the jitter line either order is a
// healthy run and the row is measured but not judged; past it the two events
// cannot both belong to the window this row claims to measure, and
// `misordered` names the contradiction instead of hiding it. Without this
// branch judgeComponent read a NEGATIVE duration as a fast `ok` and printed it
// — the api gate and the desktop gate disagreed about the same kind of row.
function outOfOrderRow(d, budget) {
  const gapMs = Math.abs(d.durationMs);
  if (gapMs > OUT_OF_ORDER_JITTER_MS) {
    return {
      component: d.component,
      verdict: "misordered",
      durationMs: null,
      budget: budget.hangMs,
      // The raw delta is negative (to preceded from); the magnitude plus both
      // event names is what a reader needs to go look at the log.
      missing: `pair inverted by ${gapMs}ms — ${pairEventsOf(d.component)} no longer describe one window`,
    };
  }
  return {
    component: d.component,
    verdict: "ok",
    // The ABSOLUTE value: the raw delta is negative and a text report
    // printing "-3ms" reads like an impossible measurement.
    durationMs: gapMs,
    budget: budget.hangMs,
    note: `events out of order by ${gapMs}ms (concurrent emitters) — measured, not judged`,
  };
}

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
function judgeRows(window, outcome, laterRows, isFirstAnswered) {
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
    // [SD-PERF-⑤b] The later-chat rows describe the WHOLE log (the 2nd
    // answered message onward), not one run. They are judged once, on the
    // last window, from the full event list (`laterRows`); a per-window
    // slice would report "no second message" on every window of a log that
    // plainly has one, and would file the second message as a second FIRST
    // chat. Every other window emits only its own first-chat rows.
    if (LATER_CHAT_COMPONENTS.includes(d.component)) continue;
    // [SD-PERF-⑤b] Likewise the two ⑤ headline rows name THE FIRST chat. On a
    // window that answered after an earlier one already did (the smoke's
    // second message), emitting them again would put two "first chats" in
    // one report. Its segments are still judged — they are this run's own
    // cost — but ⑤ itself is answered by the first answered window and ⑤b
    // by the later-chat rows.
    if (!isFirstAnswered && (d.component === "first-chat-e2e" || d.component === "first-chat-app")) continue;
    const budget = table[d.component];
    if (!budget) continue; // unbudgeted: parser-only, not judged
    // [SD-PERF-⑤] A row that never applied to this window is NOT a hang.
    // `first-chat-app` reports `notApplicable` when no model record overlaps
    // the window, and judgeComponent reads a null duration as "the pair never
    // completed" — which would red a healthy run with the words "a segment
    // hung" about a missing log line. judgeSession (perf-verdict.mjs) already
    // makes this distinction for the desktop gate; the api gate needs the same
    // branch or the two gates disagree about the same row. The run is still
    // not green: accountingVerdict fails it as `no-model-record`.
    if (d.notApplicable) {
      rows.push({
        component: d.component,
        verdict: "skipped",
        durationMs: null,
        budget: budget.hangMs,
        // Counted apart from exempted rows in `summary` below (same reason
        // as judgeSession: the half-pair guard pins summary.skipped to zero).
        notApplicable: true,
        note: d.missing ?? "this row does not apply to this window",
      });
      continue;
    }
    // A run that ended without answering (user cancel, model 502) is not a
    // timing measurement. Every row of it is `skipped` with the reason named,
    // so the window stays visible in the JSON without reddening the gate.
    // Checked BEFORE the per-component "feature off" branch: the whole-window
    // reason is the wider one, and a feature-off row inside a cancelled run
    // must still say the run was cancelled.
    if (outcome.outcome === "ended-without-answer") {
      rows.push({
        component: d.component,
        verdict: "skipped",
        durationMs: d.durationMs ?? null,
        budget: budget.hangMs,
        note: "the run ended without an answer (cancelled or failed) — not a timing measurement",
      });
      continue;
    }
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
    // A pair whose events arrived inverted is not a timing sample. This
    // mirrors judgeSession (perf-verdict.mjs): within the jitter line either
    // order is a healthy run and the row is measured but not judged, past it
    // the two events cannot both belong to the window this row claims to
    // measure and `misordered` names the contradiction. Without this branch
    // judgeComponent read a negative duration as a fast `ok` and printed it.
    if (d.outOfOrder) {
      rows.push(outOfOrderRow(d, budget));
      continue;
    }
    const base = judgeComponent(d.component, d.durationMs, d.missing, budget, undefined, hangOnly);
    // [SD-PERF-⑤] Same reason as judgeSession's split: the derived row's
    // model segment must survive into the JSON, or a report can print an
    // app-time number with no way to show what was removed from it.
    rows.push(d.modelMs === undefined ? base : {
      ...base,
      modelMs: d.modelMs,
      modelCalls: d.modelCalls,
      windowMs: d.windowMs,
      modelRemoved: true,
      // Which model the removed segment came from — a report that prints an
      // app-time figure without it cannot be compared to a hand timing.
      ...(d.modelNames === undefined ? {} : { modelNames: d.modelNames }),
    });
  }
  // [SD-PERF-⑤b] The later-chat rows, judged once on the last window from the
  // whole log. Same shape as the first-chat rows above: notApplicable is a
  // fact about the run (no second answered message), a missing end is a hang,
  // and the app row carries its model split so the report can label it.
  for (const d of laterRows) {
    const budget = table[d.component];
    if (!budget) continue;
    if (d.notApplicable) {
      rows.push({
        component: d.component,
        verdict: "skipped",
        durationMs: null,
        budget: budget.hangMs,
        notApplicable: true,
        note: d.missing ?? "this row does not apply to this log",
      });
      continue;
    }
    if (d.outOfOrder) {
      rows.push(outOfOrderRow(d, budget));
      continue;
    }
    const base = judgeComponent(d.component, d.durationMs, d.missing, budget, undefined, hangOnly);
    rows.push(d.modelMs === undefined ? { ...base, ...(d.chats ? { chats: d.chats } : {}) } : {
      ...base,
      modelMs: d.modelMs,
      modelCalls: d.modelCalls,
      windowMs: d.windowMs,
      modelRemoved: true,
      ...(d.modelNames === undefined ? {} : { modelNames: d.modelNames }),
      ...(d.chats ? { chats: d.chats } : {}),
    });
  }
  return rows;
}

  // The first window that ANSWERED is the first chat (⑤). A cancelled or
  // failed run before it does not take that role — a run that never answered
  // is not a conversation — so ⑤ is not lost to a user pressing cancel.
  // Matched on the `answered` flag, not on one outcome string: a fixed-route
  // window answers too (`answered-fixed-route`) and is ⑤ on its own.
  const firstAnswered = windows.findIndex((win) => windowOutcome(win).answered);

  // [SD-PERF-⑤b] The LATER chats start AFTER that first ANSWERED one. The
  // parser's laterChatRows() slices chatWindows()[1..], which agrees with ⑤
  // only when window 0 answered. With a cancelled/failed run in front, the
  // answered window is ⑤ AND would also be filed as ⑤b — the same number
  // under two names. Slicing the source events at the first answered window
  // makes laterChatRows() see its windows[0] as ⑤ and windows[1..] as ⑤b,
  // the same rule the desktop path applies to a plain log. When nothing
  // answered (firstAnswered < 0) the source stays whole, so an all-unanswered
  // / all-unclosed log keeps its existing later-chat report.
  const laterSource = firstAnswered > 0
    ? [...events.slice(starts[firstAnswered]), ...modelEvents]
    : [...events, ...modelEvents];
  const laterDurations = componentDurations(laterSource)
    .filter((d) => LATER_CHAT_COMPONENTS.includes(d.component));

  const judged = windowsWithModel.map((w, i) => {
  // windowOutcome reads only api events, so it runs on the api-only slice —
  // the appended model events are irrelevant to it and must not change which
  // shape a window is classified as.
  const outcome = windowOutcome(windows[i]);
  const isLast = i === windowsWithModel.length - 1;
  const laterRows = isLast ? laterDurations : [];
  // Only windows AFTER the first answered one drop their ⑤ rows. A window
  // BEFORE it (cancelled, failed, never closed) keeps them: a never-closed
  // run's `first-chat-e2e` is the hang this gate must report, and the
  // exemption tests pin exactly that.
  const afterFirstAnswered = firstAnswered >= 0 && i > firstAnswered;
  const rows = judgeRows(w, outcome, laterRows, !afterFirstAnswered);
  return {
    kind: "first",
    outcome: outcome.outcome,
    rows,
    summary: {
      hang: rows.filter((r) => r.verdict === "hang").length,
      regression: rows.filter((r) => r.verdict === "regression").length,
      ok: rows.filter((r) => r.verdict === "ok").length,
      blocked: rows.filter((r) => r.verdict === "blocked").length,
      skipped: rows.filter((r) => r.verdict === "skipped" && !r.notApplicable).length,
      notApplicable: rows.filter((r) => r.verdict === "skipped" && r.notApplicable).length,
      // Counted, and counted as a failure below. An inverted pair is the same
      // order of defect as a hang — the pair was budgeted, the run happened,
      // and the two halves contradict each other — so it must reach the exit
      // code, not only the row list. judgeSession's summary carries the same
      // counter (perf-verdict.mjs).
      misordered: rows.filter((r) => r.verdict === "misordered").length,
    },
    // The accounting travels with its window: it is the checkable form of
    // "end-to-end equals the parts" (a disjoint partition, residual 0).
    //
    // `events` (the whole api log) is passed as the second argument because
    // this gate SLICES one window per run-enqueue-enter: counted inside the
    // slice alone, every window would report "the first chat" and a warm
    // measurement would be filed as a cold one. The ordinal is what tells the
    // reader whether this window paid the data dir's skill import.
    firstChat: firstChatAccounting(w, events),
  };
});

// A hang anywhere is a hard fail. Zero verdict rows means nothing was
// measured and must not report green (the same shape perf-gate's exit 3
// guards).
//
// The exclusion is ONE outcome, not "everything that is not answered": a run
// that ENDED without answering is exempt (see windowOutcome()), but a run
// that NEVER reached a terminal mark is still judged. A never-closed window is
// exactly the hang this gate exists to catch — exempting it would let a
// genuinely stalled run report green, trading a false red for a false green.
//
// A `half-pair` window is judged for the same reason: one half of
// recording-done is in the log, so record() ran and the other half is a lost
// write or a broken pair. It is not "the user cancelled", and it must not be
// laundered into a `skipped`.
// A window is judged BEFORE the filter places it, so the ordinal it reports
// must be the one the window list prints (`window ${i + 1}/${judged.length}`
// below) and `doc.sessions` stores. Indexing the FILTERED list filed every
// failure one window too early as soon as one run had ended without an
// answer — a residual in window 3 printed "FAIL window 2". The judged set
// keeps its original index, so the failure can carry it back out.
const judgedWindows = judged
  .map((j, index) => ({ j, index }))
  .filter(({ j }) => j.outcome !== "ended-without-answer");
const rowCount = judgedWindows.reduce((n, { j }) => n + j.rows.length, 0);
// A misordered pair fails the run exactly as a hang does (perf-verdict.mjs's
// exitFor: "a misordered pair anywhere — hard fail"). Counting it in the
// summary without carrying it here left a 10-second inverted run-schedule
// pair exiting 0 while the text report printed HANG for the same row.
const hasHang = judgedWindows.some(({ j }) => j.summary.hang > 0 || j.summary.misordered > 0);
const accountingFailures = accountingVerdict(judgedWindows.map(({ j }) => j)).map((f) => ({
  ...f,
  session: judgedWindows[f.session].index,
}));
const exit = hasHang || accountingFailures.length > 0 ? 1 : rowCount === 0 ? 3 : 0;

const doc = {
  machine: process.env.SD_PERF_MACHINE || "unknown",
  generatedAt: new Date().toISOString(),
  log: logPath,
  // [SD-PERF] G9: which backend this artifact measured (hyperbot /
  // jiuwenswarm), null when neither the flag nor the env said.
  agentBackend,
  // [SD-PERF-⑤] Which file the model records came from. A reader of an artifact
  // needs to know whether ⑤ was measurable at all, and "null" is the honest
  // answer when the collector did not feed one.
  modelLog: modelLogPath,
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
  console.log(
    modelLogPath
      ? `  model log: ${modelLogPath} (${modelEvents.length} [model-sse-summary] record(s))`
      : "  model log: none — ⑤ (the app's own time) cannot be measured from api.log alone",
  );
  for (const [i, j] of judged.entries()) {
    // A window with no verdict row at all must not read as "ok": it measured
    // nothing. An exempt window (cancelled / failed) says so by name, and its
    // rows are skipped rather than green.
    const verdict =
      j.summary.hang > 0 ? (j.outcome === "half-pair" ? "HALF PAIR" : "HANG")
        : j.summary.misordered > 0 ? "MISORDERED"
          : j.summary.regression > 0 ? "REGRESSION"
            : j.summary.ok === 0 ? (j.outcome === "ended-without-answer" ? "NOT ANSWERED" : "nothing judged")
              : "ok";
    const skippedNote = j.summary.skipped > 0 ? `, skipped ${j.summary.skipped}` : "";
    const misorderedNote = j.summary.misordered > 0 ? `, misordered ${j.summary.misordered}` : "";
    console.log(
      `  window ${i + 1}/${judged.length} [${j.kind}]: ${verdict}  (ok ${j.summary.ok}, regression ${j.summary.regression}, hang ${j.summary.hang}${misorderedNote}${skippedNote})`,
    );
    for (const r of j.rows) {
      const ms = r.durationMs === null ? "missing" : `${r.durationMs}ms`;
      const line = `      ${r.component.padEnd(22)} ${String(ms).padStart(10)}  (budget ${r.budget}ms)`;
      if (r.verdict === "ok") console.log(r.note ? `${line}  <- ${r.note}` : line);
      else if (r.verdict === "skipped") console.log(`  SKP ${line}  <- ${r.note}`);
      else if (r.verdict === "regression") console.log(`  REG ${line}`);
      // `MIS`, not `HANG`: the row names a contradiction, not a missing event,
      // and the desktop gate prints the same tag for the same row.
      else if (r.verdict === "misordered") console.log(`  MIS ${line}  <- ${r.missing}`);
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
    // [SD-PERF-⑤] The split, printed next to the window it splits — ⑤'s
    // headline number is the app's own time, and "已去除模型" is what makes it
    // comparable to a hand-timed one. A window with no record says so rather
    // than printing a number that was never measured.
    if (a.modelMs !== null) {
      console.log(
        `      first-chat ⑤ app own time: ${a.appMs}ms  (window ${a.windowMs}ms - model ${a.modelMs}ms over ${a.modelCalls} call(s); 已去除模型)`,
      );
    } else if (a.modelRecordMissing) {
      console.log("      first-chat ⑤ app own time: NOT MEASURED — no [model-sse-summary] record overlaps this window");
    }
  }
  for (const f of accountingFailures) {
    if (f.reason === "residual") {
      console.log(`  FAIL window ${f.session + 1}: the first-chat parts do not reconcile (residual ${f.residualMs}ms, must be 0)`);
    } else if (f.reason === "no-model-record") {
      console.log(`  FAIL window ${f.session + 1}: ⑤ could not be measured — ${f.missing.join("; ")}`);
    } else if (f.reason === "misordered") {
      // The window DID close; one of its spans is inverted. Saying "never
      // closed" here would send a reader hunting for a missing run-end mark
      // that is in the log.
      console.log(`  FAIL window ${f.session + 1}: a first-chat span is inverted — ${f.missing.join("; ")}`);
    } else {
      console.log(`  FAIL window ${f.session + 1}: the first-chat window never closed — ${f.missing.join("; ")}`);
    }
  }
}

// SD_PERF_JSON_DIR: file the same D3 JSON for CI artifact collection.
// Best-effort — an unwritable dir is a collection problem, not a verdict.
if (process.env.SD_PERF_JSON_DIR) {
  try {
    mkdirSync(process.env.SD_PERF_JSON_DIR, { recursive: true });
    writeFileSync(join(process.env.SD_PERF_JSON_DIR, OUT_FILE), `${JSON.stringify(doc, null, 2)}\n`);
    // [SD-PERF] 7th metric: the first prompt-size mark of the first ANSWERED
    // chat window (falling back to the first window that carries one). No
    // sample → no file; observation only, never part of `exit`.
    let promptSize = null;
    if (firstAnswered >= 0) {
      const win = windows[firstAnswered];
      promptSize = win.find((e) => e.domain === "api" && e.event === "prompt-size-mark" && e.promptSize)?.promptSize ?? null;
    }
    if (!promptSize) {
      for (const win of windows) {
        const mark = win.find((e) => e.domain === "api" && e.event === "prompt-size-mark" && e.promptSize);
        if (mark) { promptSize = mark.promptSize; break; }
      }
    }
    if (promptSize) {
      const platform = (() => { try { return writerPlatform(); } catch { return "linux"; } })();
      writeMetricDoc(
        process.env.SD_PERF_JSON_DIR,
        "7-prompt-size",
        metricDoc("7-prompt-size", {
          machine: doc.machine,
          generatedAt: doc.generatedAt,
          log: doc.log,
          agentBackend: doc.agentBackend,
          toleranceRatio: TOLERANCE_RATIO,
          budgetSource: join(here, "perf-budget.json"),
          mode: doc.mode,
          rows: promptSizeRows(promptSize),
          exitCode: exit,
        }),
        platform,
      );
    }
  } catch (e) {
    console.error(`perf-api-gate: SD_PERF_JSON_DIR write failed: ${e.message}`);
  }
}

process.exit(exit);
