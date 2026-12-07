#!/usr/bin/env node
// first-chat-timeline.mjs — break one first-chat run into parts that add up.
//
// WHY THIS EXISTS
//   "The first chat takes N seconds" is three different claims depending on who
//   is asking, and the logs answer them with two different instruments:
//
//     marker mode  the app's own sd-perf markers. Exact segments, and the
//                  partition is provably disjoint (sum === window). Only
//                  present when api.log was actually written — i.e. when the
//                  API's operational logger was configured, which the CI smoke
//                  does and a plain packaged run may not.
//
//     http mode    the HTTP access log plus the gateway's model-sse-summary.
//                  Coarser: the boundaries are request arrivals, not internal
//                  segment starts. Exists on EVERY run, because the access log
//                  is the stack's stdout and never depends on a logger config.
//
//   Both modes must be readable, because the interesting comparison is between
//   them: a run with no markers is not "unmeasurable", it is measurable through
//   the coarser instrument. Refusing to report it is how a real 8s chat gets
//   quoted as 3.6s of component time that only accounted for the app side.
//
//   The model's own share is a separate axis again. In marker mode it rides
//   inside the first-byte segment; in http mode it is the gap from dispatch to
//   the model's first byte, straight off the gateway's sse summary line. Either
//   way it is reported ALONGSIDE the window, never folded into it, because
//   "the model took 4.6s of an 8s wait" is the sentence a reader needs.
//
// Usage:
//   node scripts/first-chat-timeline.mjs <log> [--json] [--mode auto|marker|http]
//                                        [--session N]
//
//   <log> is any of: a shell.log, a judge.log (shell + api folded), or the
//   concatenation. Mode auto picks marker when sd-perf markers exist and falls
//   back to http otherwise, saying which it used.
//
//   --session N picks the Nth first-chat run in the file (1-based, in file
//   order). Default: the LAST one, because the most recent run is nearly always
//   the one being asked about.
//
// Exit code:
//   0  a ledger was produced and (marker mode) reconciles, or (http mode) every
//      boundary was found
//   1  a ledger was produced but does NOT reconcile / is missing boundaries —
//      a real finding, not a formatting problem
//   2  usage error, unreadable log, or no first-chat run at all
//
// Pure reading: never mutates the log, never writes anything but stdout.
import { readFileSync } from "node:fs";
import { parsePerfTimeline, firstChatAccounting } from "./lib/parse-perf-timeline.mjs";

const USAGE =
  "usage: node scripts/first-chat-timeline.mjs <log> [--json] [--mode auto|marker|http] [--session N]";

function usageExit(msg) {
  if (msg) console.error(`first-chat-timeline: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

/** ms since epoch from an ISO timestamp, or null. */
function tsToMs(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Round for display without lying about direction: 4.4 -> "4.4", 0 -> "0". */
function fmt(n, digits = 0) {
  if (n === null || n === undefined) return "—";
  return n.toFixed(digits);
}

function fmtSigned(n) {
  if (n === null || n === undefined) return "—";
  const s = n.toFixed(0);
  return n > 0 ? `+${s}` : s;
}

// ---------------------------------------------------------------------------
// marker mode
// ---------------------------------------------------------------------------

/** Sessions that opened the first-chat window, in file order.
 *
 * Grouped by run-enqueue-enter rather than by splitSessions(): that helper
 * slices at the shell's module-load, which is the right boundary for judging
 * launch budgets but drops every event when the input is an api-only fragment
 * (a judge log whose shell section is absent, or an api.log read on its own).
 * The window's own opening marker is the honest boundary here — each
 * run-enqueue-enter begins one first-chat run, and the next one ends it.
 */
function markerLedgers(logText) {
  const events = parsePerfTimeline(logText);
  const starts = [];
  events.forEach((e, i) => {
    if (e.domain === "api" && e.event === "run-enqueue-enter") starts.push(i);
  });
  const ledgers = [];
  for (let k = 0; k < starts.length; k += 1) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : events.length;
    ledgers.push(firstChatAccounting(events.slice(from, to)));
  }
  return ledgers;
}

function renderMarker(ledger, index, total) {
  const lines = [];
  lines.push(`mode: marker (sd-perf, from api.log)`);
  lines.push(`run:  ${index}/${total} first-chat run(s) in this log`);
  lines.push("");
  lines.push(`window  ${fmt(ledger.windowMs)}ms   run-enqueue enter -> run terminal`);
  lines.push("");
  lines.push("  part                        ms      share");
  lines.push("  " + "-".repeat(46));
  for (const p of ledger.parts) {
    const share = ledger.windowMs ? (p.ms / ledger.windowMs) * 100 : null;
    const label = p.kind === "gap" ? `${p.key} (idle)` : p.key;
    lines.push(`  ${label.padEnd(24)} ${fmt(p.ms).padStart(7)}  ${fmt(share, 1).padStart(6)}%`);
  }
  lines.push("  " + "-".repeat(46));
  lines.push(`  ${"sum".padEnd(24)} ${fmt(ledger.sumMs).padStart(7)}`);
  lines.push(`  ${"residual".padEnd(24)} ${fmtSigned(ledger.residualMs).padStart(7)}`);
  if (ledger.nested.length && ledger.nested.some((n) => n.ms !== null)) {
    lines.push("");
    lines.push("  nested (measured, already inside a part above — never added):");
    for (const n of ledger.nested) {
      if (n.ms === null) continue;
      lines.push(`    ${n.key.padEnd(22)} ${fmt(n.ms).padStart(7)}ms   in ${n.inside}`);
    }
  }
  if (!ledger.complete) {
    lines.push("");
    lines.push("  INCOMPLETE — missing:");
    for (const m of ledger.missing) lines.push(`    ${m}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// http mode
// ---------------------------------------------------------------------------

// The access log is the stack's stdout, not the operational logger, so its
// lines look nothing like an sd-perf marker. Every boundary below is a line
// this app actually wrote on the real run — nothing is inferred from timing.
const RE_MESSAGES = /"POST \/api\/sessions\/[0-9a-f-]+\/messages HTTP\/1\.1" 200/;
const RE_SKILLS_GET = /"GET \/agent\/skills HTTP\/1\.1" 200/;
const RE_SKILLS_POST = /"POST \/agent\/skills HTTP\/1\.1" 200/;
const RE_AGENT_RUNS = /"POST \/agent\/runs HTTP\/1\.1" 200/;
// The gateway fronts the model at /llm/<profile>/v1/chat/completions. A 400 is
// a probe (unknown profile -> default -> hashed), so only a 200 is the request
// whose latency a user felt.
const RE_LLM_OK = /"POST \/llm\/[^/"]+\/v1\/chat\/completions HTTP\/1\.1" 200/;
const RE_LLM_400 = /"POST \/llm\/[^/"]+\/v1\/chat\/completions HTTP\/1\.1" 400/;
const RE_RUN_START = /\brun-binding start run=([0-9a-f-]+)/;
const RE_RUN_RELEASE = /\brun-binding release run=([0-9a-f-]+)[^]*?terminal=True/;
const RE_SSE = /\[model-sse-summary\] (\{.*\})\s*$/;

/** Lines carrying a parseable ISO timestamp, as [tsMs, line] pairs. */
function timedLines(logText) {
  const out = [];
  const re = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\s(.*)$/;
  for (const line of logText.split("\n")) {
    const m = re.exec(line);
    if (!m) continue;
    const ms = tsToMs(m[1]);
    if (ms !== null) out.push([ms, m[1], m[2]]);
  }
  return out;
}

/** Group into runs: each POST .../messages opens one, its run release closes it. */
function httpRuns(logText) {
  const rows = timedLines(logText);
  const runs = [];
  let current = null;
  for (const [ms, iso, body] of rows) {
    if (RE_MESSAGES.test(body)) {
      if (current) runs.push(current);
      current = { openedAt: ms, openedIso: iso, releaseAt: null, sse: null, marks: {}, probes: 0 };
      continue;
    }
    if (!current) continue;
    if (RE_SKILLS_GET.test(body) && !current.marks.skillsGet) current.marks.skillsGet = { ms, iso };
    if (RE_SKILLS_POST.test(body) && !current.marks.skillsPost) current.marks.skillsPost = { ms, iso };
    if (RE_AGENT_RUNS.test(body) && !current.marks.agentRuns) current.marks.agentRuns = { ms, iso };
    if (RE_LLM_400.test(body)) current.probes += 1;
    if (RE_LLM_OK.test(body) && !current.marks.llmOk) current.marks.llmOk = { ms, iso };
    const sseMatch = RE_SSE.exec(body);
    if (sseMatch) {
      try {
        const parsed = JSON.parse(sseMatch[1]);
        if (parsed.httpStatus === 200 && !current.sse) current.sse = { ms, ...parsed };
      } catch {
        // A malformed summary line is not a boundary; the access-log 200 above
        // already carries the request. Ignore rather than abort the whole run.
      }
    }
    if (RE_RUN_RELEASE.test(body)) {
      current.releaseAt = ms;
      current.releaseIso = iso;
      runs.push(current);
      current = null;
    }
  }
  if (current) runs.push(current);
  return runs.filter((r) => r.sse || r.releaseAt);
}

function httpLedger(run) {
  const t0 = run.openedAt;
  const at = (m) => (m ? m.ms - t0 : null);
  // The window is messages -> run release. Release is the run's terminal
  // transition, the same closing instant marker mode uses; the access log
  // names it on the run-binding line.
  const windowMs = run.releaseAt !== null ? run.releaseAt - t0 : null;

  // Absolute positions. The model's three instants come from the sse summary's
  // own ISO timestamps, NOT from the access-log line: that line is written when
  // the response finishes, so reading it as "dispatched" would place the model
  // call after its own first byte and drive the tail negative. The summary is
  // the gateway timing itself; use it, and let the access log only say whether
  // the request happened at all.
  const rel = (iso) => {
    const ms = iso ? tsToMs(iso) : null;
    return ms === null ? null : ms - t0;
  };
  const anchors = [
    { key: "request -> agent/skills", kind: "gap", end: at(run.marks.skillsGet) },
    { key: "skills load+import", kind: "segment", end: at(run.marks.skillsPost) },
    { key: "-> POST /agent/runs", kind: "gap", end: at(run.marks.agentRuns) },
    { key: "-> model dispatch", kind: "gap", end: run.sse ? rel(run.sse.startedAt) : null },
    { key: "model TTFT", kind: "segment", end: run.sse ? rel(run.sse.firstByteAt) : null },
    { key: "model stream", kind: "segment", end: run.sse ? rel(run.sse.completedAt) : null },
    { key: "tail -> run release", kind: "segment", end: windowMs },
  ];

  // Consecutive differences of a monotone chain telescope to
  // last - first === window, so the residual is 0 by construction whenever
  // every anchor is present. That is the property being reported, not a
  // coincidence of this particular run.
  let prevEnd = 0;
  let monotone = true;
  const parts = anchors.map((a) => {
    if (a.end === null) return { key: a.key, kind: a.kind, ms: null, atMs: null };
    if (a.end < prevEnd) monotone = false;
    const ms = a.end - prevEnd;
    const atMs = a.end;
    prevEnd = a.end;
    return { key: a.key, kind: a.kind, ms, atMs };
  });
  // A non-monotone chain means two instruments disagree on the order of
  // events (clock skew between the access log and the gateway summary). Report
  // it rather than printing a tidy negative that reads as a measurement.
  if (!monotone) for (const p of parts) if (p.ms !== null && p.ms < 0) p.negative = true;

  const complete = windowMs !== null && parts.every((p) => p.ms !== null) && monotone;
  const sumMs = parts.every((p) => p.ms !== null) ? parts.reduce((acc, p) => acc + p.ms, 0) : null;
  return {
    windowMs,
    parts,
    complete,
    sumMs,
    // A residual computed from a non-monotone chain is meaningless even when it
    // happens to land on 0 (the deltas telescope regardless of order). Report
    // null there so no reader mistakes "adds up" for "measured in order".
    residualMs: complete ? windowMs - sumMs : null,
    monotone,
    modelMs: run.sse ? run.sse.elapsedMs : null,
    prose: run.sse,
    probes: run.probes,
  };
}

function renderHttp(ledger, index, total) {
  const lines = [];
  lines.push(`mode: http (access log + model-sse-summary; no sd-perf markers found)`);
  lines.push(`run:  ${index}/${total} first-chat run(s) in this log`);
  lines.push("");
  lines.push(`window  ${fmt(ledger.windowMs)}ms   POST messages -> run-binding release`);
  if (ledger.modelMs !== null) {
    const pct = ledger.windowMs ? (ledger.modelMs / ledger.windowMs) * 100 : null;
    lines.push(
      `model   ${fmt(ledger.modelMs)}ms   ${fmt(pct, 1)}% of the window  ` +
        `(${ledger.prose.protocol}, HTTP ${ledger.prose.httpStatus}, ` +
        `attempts ${ledger.prose.attempts}, retries ${ledger.prose.retries})`,
    );
    lines.push(`app     ${fmt(ledger.windowMs - ledger.modelMs)}ms   window minus model`);
  }
  lines.push("");
  lines.push("  stage                        at      delta");
  lines.push("  " + "-".repeat(46));
  for (const p of ledger.parts) {
    if (p.ms === null) {
      lines.push(`  ${p.key.padEnd(24)} ${"—".padStart(7)} ${"—".padStart(9)}`);
      continue;
    }
    // "at" is the running position on the run's own clock; "delta" is what
    // this stage cost. Reading only the deltas is how a reader adds up the
    // real time; reading only the positions is how they see the shape.
    const mark = p.negative ? " !" : "";
    lines.push(
      `  ${p.key.padEnd(24)} ${fmt(p.atMs).padStart(7)} ${fmtSigned(p.ms).padStart(8)}ms${mark}`,
    );
  }
  lines.push("  " + "-".repeat(46));
  lines.push(`  ${"sum of deltas".padEnd(24)} ${"".padStart(7)} ${fmt(ledger.sumMs).padStart(8)}ms`);
  lines.push(`  ${"residual".padEnd(24)} ${"".padStart(7)} ${fmtSigned(ledger.residualMs).padStart(8)}ms`);
  if (!ledger.monotone) {
    lines.push("");
    lines.push(
      `  NOT MONOTONE (!): the access log and the gateway summary disagree on ` +
        `event order.`,
    );
    lines.push(
      `  One clock is skewing; this ledger must not be read as a latency split.`,
    );
  }
  if (ledger.probes > 0) {
    lines.push("");
    lines.push(
      `  note: ${ledger.probes} request(s) got 400 before the 200 — the gateway ` +
        `probes profile names. Present on reference runs too; fixed overhead, not a fault.`,
    );
  }
  // Distinguish the two ways a ledger fails to close: a boundary is absent
  // (unmeasurable) versus the boundaries are all there but out of order (a
  // clock problem). They need different follow-up, so they get different text.
  if (!ledger.complete) {
    lines.push("");
    const absent = ledger.parts.filter((p) => p.ms === null).map((p) => p.key);
    if (absent.length) {
      lines.push(`  INCOMPLETE — missing boundaries: ${absent.join(", ")}`);
    }
    if (!ledger.monotone) {
      lines.push(`  DOES NOT CLOSE — event order is not monotone (clock skew).`);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const jsonOut = argv.includes("--json");
function flag(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
}
const mode = flag("--mode", "auto");
const sessionArg = flag("--session", null);
const positional = argv.filter((a, i) => {
  if (a.startsWith("--")) return false;
  const prev = argv[i - 1];
  return !["--mode", "--session"].includes(prev);
});

if (positional.length !== 1) usageExit("need exactly one log path");
if (!["auto", "marker", "http"].includes(mode)) usageExit(`bad --mode "${mode}"`);

let logText;
try {
  logText = readFileSync(positional[0], "utf8");
} catch (e) {
  usageExit(`cannot read ${positional[0]}: ${e.message}`);
}

function pick(list, label) {
  if (!list.length) {
    console.error(
      `first-chat-timeline: no first-chat run in ${positional[0]}` +
        (label ? ` (${label})` : "") +
        "\n  a launch-only log has no chat to measure; pass a log from a run " +
        "that actually sent a message.",
    );
    process.exit(2);
  }
  if (sessionArg === null) return { item: list[list.length - 1], index: list.length, total: list.length };
  const n = Number(sessionArg);
  if (!Number.isInteger(n) || n < 1 || n > list.length) {
    usageExit(`--session ${sessionArg} out of range 1..${list.length}`);
  }
  return { item: list[n - 1], index: n, total: list.length };
}

let result;
const markerList = markerLedgers(logText);
// Distinguish "this log cannot be read in the mode you asked for" from "this
// log has no chat at all". Collapsing the two produced a message telling the
// operator to go find a log with a message in it, when the log had one and the
// only problem was the requested instrument.
if (mode === "marker" && !markerList.length) {
  console.error(
    `first-chat-timeline: --mode marker was requested, but this log carries no ` +
      `sd-perf markers.\n  markers come from api.log, which only exists when the ` +
      `API's operational logger was configured (the CI smoke does this).\n  ` +
      `use --mode http (or --mode auto) to read the same run from the access log.`,
  );
  process.exit(2);
}
if (mode === "marker" || (mode === "auto" && markerList.length)) {
  const chosen = pick(markerList, "marker mode");
  result = {
    mode: "marker",
    index: chosen.index,
    total: chosen.total,
    ledger: chosen.item,
  };
} else {
  const httpList = httpRuns(logText).map(httpLedger);
  const chosen = pick(httpList, "http mode");
  result = {
    mode: "http",
    index: chosen.index,
    total: chosen.total,
    ledger: chosen.item,
  };
}

if (jsonOut) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const lines =
    result.mode === "marker"
      ? renderMarker(result.ledger, result.index, result.total)
      : renderHttp(result.ledger, result.index, result.total);
  for (const l of lines) console.log(l);
}

// Machine-readable verdict: did the ledger actually close?
const closes =
  result.ledger.complete === true &&
  (result.ledger.residualMs === null || Math.abs(result.ledger.residualMs) <= 2);
process.exit(closes ? 0 : 1);
