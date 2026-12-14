// Pins the perf timing-budget gate against the REAL 2026-11-24 three-session
// log of the signed v0.4.0 build (the log the budgets were measured on).
// The numbers asserted below are the measured values:
//
//   session 1 (first, provisioning=true): shell-boot 6167ms (stack-spawned
//     elapsed), unpack 1969ms, runner 221ms, memory-graph 2858ms,
//     evolve 2852ms, api 2797ms (wall clock 12:07:41.201 -> 43.998),
//     jw 7868ms, AGENT-READY 18781ms, shell-ui 122ms (loadUi-loadURL), warmup 1256ms
//   session 2 (warm, 12:10:28): shell-boot 1577ms, runner 214ms,
//     memory-graph 640ms, evolve 1046ms, api 1660ms, jw 4845ms,
//     AGENT-READY 8456ms, shell-ui 151ms (loadUi-loadURL), warmup 533ms
//   session 3 (warm, 12:13:12): shell-boot 1516ms, runner 426ms,
//     memory-graph 653ms, evolve 1034ms, api 1481ms, jw 4782ms,
//     AGENT-READY 8178ms, shell-ui 68ms (loadUi-loadURL), warmup 713ms
//
// Any parser change that stops extracting these numbers turns a test red
// by name (pyc-budget precedent). The incident-shaped inputs pin the
// thresholds: a W25-shaped "every gate green but the user wait is minutes"
// must NOT pass — see the missing-healthy and regression tests near the end.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parsePerfLine,
  parsePerfTimeline,
  splitSessions,
  sessionKind,
  componentDurations,
  firstChatAccounting,
  COMPONENT_NAMES,
} from "../scripts/lib/parse-perf-timeline.mjs";
import {
  BUDGETS,
  TOLERANCE_RATIO,
  judgeComponent,
  judgeSession,
  exitCode,
} from "../scripts/lib/perf-verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// helpers

function durationRows(session) {
  return Object.fromEntries(
    componentDurations(session).map((r) => [r.component, r.durationMs]),
  );
}

// Shape-exact synthetic logs: real line shapes (timestamped relay lines,
// bare pipe-flush lines, multi-word shell events, warmup 200) with the
// 2026-11-24 measured timings, so judged rows land on the same numbers
// the budget file was built from. The api-domain lines at the tail are
// the D1 contract shapes (services/api/src/agent-run/sd-perf.ts writes
// them to dataDir/logs/api.log; the smoke collector concatenates that
// file after the shell.log delta) — their timings carry the DESIGN
// budget values (first) / plausible values under the warm table (warm),
// not 2026-11-24 measurements: the instrumentation postdates that log.
function syntheticFirstSession() {
  const lines = [
    "2026-11-24T12:07:34.353Z [perf] module-load elapsed=0ms",
    "2026-11-24T12:07:34.521Z [perf] app-ready elapsed=169ms sinceModuleLoad=169ms",
    "2026-11-24T12:07:34.749Z [perf] window-created elapsed=397ms",
    "2026-11-24T12:07:37.386Z [perf] ensureBackend-enter elapsed=3034ms",
    "2026-11-24T12:07:38.433Z [perf] bootstrapPackaged-enter elapsed=4081ms provisioning=true",
    "2026-11-24T12:07:38.434Z [perf] bootstrapPackaged start",
    "2026-11-24T12:07:38.435Z [perf] bootstrap enter +1ms",
    "2026-11-24T12:07:38.440Z [perf] bootstrap unpack-enter +6ms",
    "2026-11-24T12:07:40.409Z [perf] bootstrap unpack-done +1975ms self=1969ms",
    "2026-11-24T12:07:40.517Z [perf] bootstrapPackaged-done elapsed=6165ms",
    "2026-11-24T12:07:40.519Z [perf] stack-spawned elapsed=6167ms pid=67019",
    "2026-11-24T12:07:40.952Z [stack:err] [SD-PERF] stack script-enter +0ms",
    "2026-11-24T12:07:40.959Z [stack:err] [SD-PERF] stack port-preflight-done +8ms checked=5 failures=0",
    "[SD-PERF] stack runner-spawn +8ms",
    "2026-11-24T12:07:41.180Z [stack:err] [SD-PERF] stack runner-healthy +229ms",
    "[SD-PERF] stack memory-graph-spawn +229ms",
    "[SD-PERF] stack evolve-spawn +236ms",
    "2026-11-24T12:07:41.201Z [stack:err] [SD-PERF] stack api-spawn +250ms",
    "2026-11-24T12:07:43.535Z [stack:err] [SD-PERF] jw spawn-jw-app +1687ms self=5ms pid=67073",
    "2026-11-24T12:07:43.998Z [perf] HEALTH-200 elapsed=9646ms url=http://127.0.0.1:4410/api/health",
    "2026-11-24T12:07:44.038Z [stack:err] [SD-PERF] stack memory-graph-healthy +3087ms",
    "2026-11-24T12:07:44.039Z [stack:err] [SD-PERF] stack evolve-healthy +3088ms",
    "2026-11-24T12:07:51.403Z [stack:err] [SD-PERF] jw IS-UP +9555ms loopTotal=7866ms probe#32",
    "2026-11-24T12:07:53.133Z [perf] AGENT-READY elapsed=18781ms watchAttempts=36",
    "2026-11-24T12:07:53.255Z [perf] loadUi elapsed=18899ms",
    "2026-11-24T12:07:53.259Z [perf] loadUi-loadURL elapsed=18903ms ui=http://127.0.0.1:4310",
    "2026-11-24T12:07:54.389Z [warmup] first-chat /api/mcp/sources/reload -> 200",
    // First-chat S5.1-S5.3c (api domain, concatenated from api.log). The
    // wall-clock gaps are the first-table baselines exactly (100/200/2000/
    // 500/1341ms), so the tight baseline test pins them. skills-import is the
    // one S5.3 row re-baselined from the DMG measurement (1341ms, #1770 F2);
    // skills-list keeps its 500ms design value and agent-build is the 2000ms
    // parent that wraps both round trips.
    "2026-11-24T12:07:56.000Z INFO [api] event=sd-perf component=run-enqueue phase=enter elapsed=0ms",
    "2026-11-24T12:07:56.100Z INFO [api] event=sd-perf component=run-enqueue phase=done elapsed=100ms",
    "2026-11-24T12:07:56.200Z INFO [api] event=sd-perf component=run-schedule phase=enter elapsed=0ms",
    "2026-11-24T12:07:56.400Z INFO [api] event=sd-perf component=run-schedule phase=done elapsed=200ms",
    "2026-11-24T12:07:56.500Z INFO [api] event=sd-perf component=agent-build phase=enter elapsed=0ms",
    "2026-11-24T12:07:56.500Z INFO [api] event=sd-perf component=skills-list phase=enter elapsed=0ms",
    "2026-11-24T12:07:57.000Z INFO [api] event=sd-perf component=skills-list phase=done elapsed=500ms",
    "2026-11-24T12:07:57.100Z INFO [api] event=sd-perf component=skills-import phase=enter elapsed=0ms",
    "2026-11-24T12:07:58.441Z INFO [api] event=sd-perf component=skills-import phase=done elapsed=1341ms",
    "2026-11-24T12:07:58.500Z INFO [api] event=sd-perf component=agent-build phase=done elapsed=2000ms",
    // First-chat S5.4/5.6/5.7 (D2, model-gateway): model-dispatch and
    // first-byte pair the request-open enter with their phase done
    // (wall-clock gaps 2000/3000ms, the baselines); recording-done is a
    // phase-local pair (1000ms) — recording cost, independent of model
    // latency.
    "2026-11-24T12:07:58.600Z INFO [api] event=sd-perf component=model-dispatch phase=enter elapsed=0ms",
    "2026-11-24T12:07:58.600Z INFO [api] event=sd-perf component=first-byte phase=enter elapsed=0ms",
    "2026-11-24T12:08:00.600Z INFO [api] event=sd-perf component=model-dispatch phase=done elapsed=2000ms",
    "2026-11-24T12:08:01.600Z INFO [api] event=sd-perf component=first-byte phase=done elapsed=3000ms",
    "2026-11-24T12:08:01.700Z INFO [api] event=sd-perf component=recording-done phase=enter elapsed=0ms",
    "2026-11-24T12:08:02.700Z INFO [api] event=sd-perf component=recording-done phase=done elapsed=1000ms",
    // First-chat END-TO-END close (one-shot mark, not a pair half). Placed at
    // 12:08:08.000 — exactly 12000ms after run-enqueue's enter, which is the
    // first-chat-e2e baseline. The window then splits into the disjoint
    // partition with residual 0: 100(enqueue) + 100(gap) + 200(schedule) +
    // 100(gap) + 2000(build) + 100(gap) + 3000(first-byte) + 6400(tail) =
    // 12000. The residual assertion in perf-budget.test.ts holds this.
    "2026-11-24T12:08:08.000Z INFO [api] event=sd-perf component=first-chat-run-end phase=mark elapsed=12000ms",
  ];
  const events = parsePerfTimeline(lines.join("\n"));
  return splitSessions(events)[0];
}

function syntheticWarmSession() {
  const lines = [
    "2026-11-24T12:10:28.248Z [perf] module-load elapsed=0ms",
    "2026-11-24T12:10:29.812Z [perf] bootstrapPackaged-enter elapsed=1565ms provisioning=false",
    "2026-11-24T12:10:29.821Z [perf] bootstrap short-circuit +8ms unpackNeeded=false",
    "2026-11-24T12:10:29.824Z [perf] stack-spawned elapsed=1577ms pid=69078",
    "2026-11-24T12:10:29.983Z [stack:err] [SD-PERF] stack script-enter +0ms",
    "2026-11-24T12:10:29.990Z [stack:err] [SD-PERF] stack port-preflight-done +7ms checked=5 failures=0",
    "[SD-PERF] stack runner-spawn +7ms",
    "2026-11-24T12:10:30.204Z [stack:err] [SD-PERF] stack runner-healthy +221ms",
    "[SD-PERF] stack memory-graph-spawn +221ms",
    "[SD-PERF] stack evolve-spawn +222ms",
    "2026-11-24T12:10:30.222Z [stack:err] [perf] start-stack pre-API elapsed=238ms",
    "[SD-PERF] stack api-spawn +238ms",
    "2026-11-24T12:10:30.672Z [stack:err] [SD-PERF] jw spawn-jw-app +107ms self=1ms pid=69094",
    "2026-11-24T12:10:30.844Z [stack:err] [SD-PERF] stack memory-graph-healthy +861ms",
    "2026-11-24T12:10:31.252Z [stack:err] [SD-PERF] stack evolve-healthy +1268ms",
    "2026-11-24T12:10:31.882Z [perf] HEALTH-200 elapsed=3635ms",
    "2026-11-24T12:10:35.615Z [stack:err] [SD-PERF] jw gateway-first-tcp +4943ms",
    "[SD-PERF] jw IS-UP +4952ms loopTotal=4845ms probe#20",
    "2026-11-24T12:10:36.703Z [perf] AGENT-READY elapsed=8456ms watchAttempts=19",
    "2026-11-24T12:10:36.854Z [perf] loadUi elapsed=8601ms",
    "2026-11-24T12:10:36.858Z [perf] loadUi-loadURL elapsed=8607ms ui=http://127.0.0.1:4310",
    "2026-11-24T12:10:37.236Z [warmup] first-chat /api/mcp/sources/reload -> 200",
    // First-chat S5.1-S5.3c (api domain, concatenated from api.log after
    // the shell.log delta). Warm-table baselines for these five components
    // are the design values (100/200/1500/500/800); only the first table's
    // agent-build and skills-import were re-baselined (#1770 F2).
    "2026-11-24T12:10:38.000Z INFO [api] event=sd-perf component=run-enqueue phase=enter elapsed=0ms",
    "2026-11-24T12:10:38.100Z INFO [api] event=sd-perf component=run-enqueue phase=done elapsed=100ms",
    "2026-11-24T12:10:38.200Z INFO [api] event=sd-perf component=run-schedule phase=enter elapsed=0ms",
    "2026-11-24T12:10:38.400Z INFO [api] event=sd-perf component=run-schedule phase=done elapsed=200ms",
    "2026-11-24T12:10:38.500Z INFO [api] event=sd-perf component=agent-build phase=enter elapsed=0ms",
    "2026-11-24T12:10:38.500Z INFO [api] event=sd-perf component=skills-list phase=enter elapsed=0ms",
    "2026-11-24T12:10:39.000Z INFO [api] event=sd-perf component=skills-list phase=done elapsed=500ms",
    "2026-11-24T12:10:39.100Z INFO [api] event=sd-perf component=skills-import phase=enter elapsed=0ms",
    "2026-11-24T12:10:39.900Z INFO [api] event=sd-perf component=skills-import phase=done elapsed=800ms",
    "2026-11-24T12:10:40.000Z INFO [api] event=sd-perf component=agent-build phase=done elapsed=1500ms",
    // First-chat S5.4/5.6/5.7 (D2, model-gateway): request-open enters for
    // model-dispatch/first-byte (gaps 2000/3000ms = warm baselines);
    // recording-done phase-local pair (1000ms).
    "2026-11-24T12:10:40.100Z INFO [api] event=sd-perf component=model-dispatch phase=enter elapsed=0ms",
    "2026-11-24T12:10:40.100Z INFO [api] event=sd-perf component=first-byte phase=enter elapsed=0ms",
    "2026-11-24T12:10:42.100Z INFO [api] event=sd-perf component=model-dispatch phase=done elapsed=2000ms",
    "2026-11-24T12:10:43.100Z INFO [api] event=sd-perf component=first-byte phase=done elapsed=3000ms",
    "2026-11-24T12:10:43.200Z INFO [api] event=sd-perf component=recording-done phase=enter elapsed=0ms",
    "2026-11-24T12:10:44.200Z INFO [api] event=sd-perf component=recording-done phase=done elapsed=1000ms",
    // First-chat END-TO-END close (see the first-session note): 12000ms after
    // this session's run-enqueue enter, so the disjoint partition reconciles
    // with residual 0 here too.
    "2026-11-24T12:10:50.000Z INFO [api] event=sd-perf component=first-chat-run-end phase=mark elapsed=12000ms",
  ];
  const events = parsePerfTimeline(lines.join("\n"));
  return splitSessions(events)[0];
}

// ---------------------------------------------------------------------------
// parser: line shapes

test("timestamped relay lines parse (stack/jw domains)", () => {
  const ev = parsePerfLine(
    "2026-11-24T12:07:41.180Z [stack:err] [SD-PERF] stack runner-healthy +229ms",
    null,
  );
  assert.equal(ev.domain, "stack");
  assert.equal(ev.event, "runner-healthy");
  assert.equal(ev.offsetMs, 229);
});

test("bare [SD-PERF] lines inherit the last seen timestamp", () => {
  const lastTs = Date.parse("2026-11-24T12:07:40.959Z");
  const ev = parsePerfLine("[SD-PERF] stack runner-spawn +8ms", lastTs);
  assert.equal(ev.domain, "stack");
  assert.equal(ev.event, "runner-spawn");
  assert.equal(ev.offsetMs, 8);
  assert.equal(ev.atMs, lastTs);
});

test("shell [perf] lines parse with multi-word event names", () => {
  const ev = parsePerfLine(
    "2026-11-24T12:07:38.440Z [perf] bootstrap unpack-enter +6ms",
    null,
  );
  assert.equal(ev.domain, "shell");
  assert.equal(ev.event, "bootstrap unpack-enter");
  assert.equal(ev.offsetMs, 6);
});

test("shell [perf] elapsed= lines parse", () => {
  const ev = parsePerfLine(
    "2026-11-24T12:07:53.133Z [perf] AGENT-READY elapsed=18781ms watchAttempts=36",
    null,
  );
  assert.equal(ev.domain, "shell");
  assert.equal(ev.event, "AGENT-READY");
  assert.equal(ev.offsetMs, 18781);
});

test("warmup only counts on a 200 response", () => {
  const ok = parsePerfLine(
    "2026-11-24T12:07:54.389Z [warmup] first-chat /api/mcp/sources/reload -> 200",
    null,
  );
  assert.ok(ok, "200 warmup line must parse");
  assert.equal(ok.domain, "warmup");
  const fail = parsePerfLine(
    "2026-11-24T12:07:54.389Z [warmup] first-chat /api/mcp/sources/reload -> 500",
    null,
  );
  assert.equal(fail, null);
});

test("the warmup's issue-time line is a trace, never a pair half", () => {
  // #1770 finding 1: the attempt is now logged when it is issued, so a warmup
  // cut off before its response (the smoke can terminate ~1s after
  // AGENT-READY) leaves something behind instead of reading exactly like a
  // warmup that never ran. It must stay out of the pair: `warmup-done`'s `to`
  // event is the 200 line by contract, and a start line that parsed as an
  // event would close the pair on an attempt that had not finished.
  assert.equal(
    parsePerfLine("2026-12-09T10:00:00.010Z [warmup] first-chat /api/mcp/sources/reload start", null),
    null,
    "a start line is not a pair half",
  );
  const events = parsePerfTimeline([
    "2026-12-09T10:00:00.000Z [perf] AGENT-READY elapsed=9000ms watchAttempts=19",
    "2026-12-09T10:00:00.010Z [warmup] first-chat /api/mcp/sources/reload start",
    "2026-12-09T10:00:01.020Z [warmup] first-chat /api/mcp/sources/reload -> 200",
  ].join("\n"));
  const warmup = events.filter((e) => e.domain === "warmup");
  assert.equal(warmup.length, 1, "exactly one warmup event, from the 200 line");
  assert.equal(warmup[0]!.event, "warmup-first-chat");
});

test("the shell logs the warmup when it is issued, not only when it lands", () => {
  // The other half of #1770 finding 1 is that "issued but lost" and "never
  // issued" were indistinguishable: only the settled outcome was logged.
  const src = readFileSync(join(here, "..", "src", "main.ts"), "utf8");
  assert.ok(
    src.includes("[warmup] first-chat ${FIRST_CHAT_WARMUP_PATH} start"),
    "main.ts must log the attempt at issue time (#1770 finding 1)",
  );
  assert.ok(
    src.includes("[warmup] first-chat ${FIRST_CHAT_WARMUP_PATH} -> ${status}"),
    "the settled line stays: it is the pair's `to` event",
  );
});

// ---------------------------------------------------------------------------
// parser: sessions and durations

test("splitSessions slices at module-load and kind is detected", () => {
  const first = syntheticFirstSession();
  assert.equal(sessionKind(first), "first");
  const warm = syntheticWarmSession();
  assert.equal(sessionKind(warm), "warm");
});

test("first-session durations match the 2026-11-24 measured values", () => {
  const rows = durationRows(syntheticFirstSession());
  assert.equal(rows["shell-boot"], 6167);
  assert.equal(rows["unpack"], 1969);
  assert.equal(rows["runner-ready"], 221);
  assert.equal(rows["memory-graph-ready"], 2858);
  assert.equal(rows["evolve-ready"], 2852);
  assert.equal(rows["api-ready"], 2797);
  assert.equal(rows["jw-ready"], 7868);
  assert.equal(rows["agent-ready"], 18781);
  assert.equal(rows["shell-ui"], 122);
  assert.equal(rows["warmup-done"], 1256);
});

test("warm-session durations match the measured values (session 2)", () => {
  const rows = durationRows(syntheticWarmSession());
  assert.equal(rows["shell-boot"], 1577);
  assert.equal(rows["runner-ready"], 214);
  assert.equal(rows["memory-graph-ready"], 640);
  assert.equal(rows["evolve-ready"], 1046);
  assert.equal(rows["api-ready"], 1660);
  assert.equal(rows["jw-ready"], 4845);
  assert.equal(rows["agent-ready"], 8456);
  assert.equal(rows["shell-ui"], 151);
  assert.equal(rows["warmup-done"], 533);
});

// ---------------------------------------------------------------------------
// verdict: the three states and the missing-pair rule

test("judgeComponent: ok under both lines, hang over hangMs, regression between", () => {
  const budget = { hangMs: 30000, baselineMs: 6200 };
  assert.equal(judgeComponent("shell-boot", 6200, undefined, budget).verdict, "ok");
  assert.equal(judgeComponent("shell-boot", 8681, undefined, budget).verdict, "regression");
  assert.equal(judgeComponent("shell-boot", 30001, undefined, budget).verdict, "hang");
});

test("missing pair is a hang, not a pass", () => {
  const budget = { hangMs: 30000, baselineMs: 6200 };
  const row = judgeComponent("shell-boot", null, "from event module-load (shell) not in log", budget);
  assert.equal(row.verdict, "hang");
  assert.match(row.missing, /module-load/);
});

test("judgeSession judges first sessions with the first table", () => {
  const judged = judgeSession(syntheticFirstSession());
  assert.equal(judged.kind, "first");
  assert.equal(judged.summary.hang, 0);
  assert.equal(judged.summary.regression, 0);
  // 19 = the 18 measured/designed components plus first-chat-e2e, the
  // end-to-end window the disjoint partition reconciles against.
  assert.equal(judged.summary.ok, 19);
});

test("judgeSession judges warm sessions with the warm table", () => {
  const judged = judgeSession(syntheticWarmSession());
  assert.equal(judged.kind, "warm");
  assert.equal(judged.summary.hang, 0);
  assert.equal(judged.summary.regression, 0);
  assert.equal(judged.summary.ok, 18);
});

// ---------------------------------------------------------------------------
// verdict: W25-shaped incident inputs must NOT pass

test("the missing-healthy incident shape fails (hang verdict, not green)", () => {
  // The W25-class failure: a component never reaches healthy but every
  // other line is normal. The gate must say hang, not ok.
  const warm = syntheticWarmSession();
  const filtered = warm.filter((e) => !(e.domain === "jw" && e.event === "IS-UP"));
  const judged = judgeSession(filtered);
  const jwRow = judged.rows.find((r) => r.component === "jw-ready");
  assert.equal(jwRow.verdict, "hang");
  assert.match(jwRow.missing, /IS-UP/);
});

test("a 2x regression is reported as regression (warn), not hang", () => {
  const warm = syntheticWarmSession();
  // Slow the api pair to ~4x baseline by pushing HEALTH-200 into the
  // future: wall clock grows, hang line untouched.
  const mutated = warm.map((e) =>
    e.event === "HEALTH-200" ? { ...e, atMs: e.atMs + 5000, offsetMs: e.offsetMs + 5000 } : e,
  );
  const judged = judgeSession(mutated);
  const apiRow = judged.rows.find((r) => r.component === "api-ready");
  assert.equal(apiRow.verdict, "regression");
  assert.ok(apiRow.durationMs > 6600, "mutated duration should be ~6.7s");
  assert.equal(judged.summary.hang, 0, "regression only, not a hang");
});

test("exitCode: hang anywhere fails the run, regression alone does not, nothing-judged is exit 3", () => {
  // F1: a run whose sessions produced ZERO verdict rows measured nothing
  // and must not report green — that is the W25 shape wearing a CI badge.
  const hangRun = [{ summary: { hang: 1, regression: 0, ok: 9 }, rows: [{}] }];
  const regressionRun = [{ summary: { hang: 0, regression: 2, ok: 7 }, rows: [{}, {}] }];
  const healthyRun = [{ summary: { hang: 0, regression: 0, ok: 9 }, rows: Array(9) }];
  const nothingJudgedRun = [{ summary: { hang: 0, regression: 0, ok: 0 }, rows: [] }];
  const mixedRun = [nothingJudgedRun[0], healthyRun[0]]; // one judged session suffices
  assert.equal(exitCode(hangRun), 1);
  assert.equal(exitCode(regressionRun), 0);
  assert.equal(exitCode(healthyRun), 0);
  assert.equal(exitCode(nothingJudgedRun), 3, "zero verdict rows = measured nothing = exit 3");
  assert.equal(exitCode(mixedRun), 0, "one judged session makes the run measurable");
});

// ---------------------------------------------------------------------------
// verdict: hang-only mode — CI machines with no local baseline

test("hang-only mode judges the hang layer but never reports regression", () => {
  // CI runner has no baseline measured on ITS hardware: the regression
  // layer (baseline x tolerance) is machine-relative and must not judge.
  // Take a session that WOULD be a regression under full judging and
  // assert it comes out ok under hang-only (hang line still enforced).
  const warm = syntheticWarmSession();
  const mutated = warm.map((e) =>
    e.event === "HEALTH-200" ? { ...e, atMs: e.atMs + 5000, offsetMs: e.offsetMs + 5000 } : e,
  );
  const full = judgeSession(mutated);
  assert.equal(full.rows.find((r) => r.component === "api-ready").verdict, "regression");
  const hangOnly = judgeSession(mutated, undefined, { hangOnly: true });
  const apiRow = hangOnly.rows.find((r) => r.component === "api-ready");
  assert.equal(apiRow.verdict, "ok");
  assert.match(apiRow.note, /no baseline for this machine/);
  assert.equal(hangOnly.summary.regression, 0);
  assert.equal(hangOnly.summary.hang, 0);
});

test("hang-only mode still fails a hang (absolute line, machine-independent)", () => {
  // The hang layer is fixed seconds, valid on any machine: a missing
  // IS-UP must still fail in hang-only mode, and the subordination
  // cascade must still paint ONE red (not four).
  const warm = syntheticWarmSession();
  const filtered = warm.filter(
    (e) =>
      !(
        (e.domain === "jw" && e.event === "IS-UP") ||
        (e.domain === "shell" && (e.event === "AGENT-READY" || e.event === "loadUi-loadURL" || e.event === "loadUi")) ||
        (e.domain === "warmup" && e.event === "warmup-first-chat")
      ),
  );
  const judged = judgeSession(filtered, undefined, { hangOnly: true });
  assert.equal(judged.summary.hang, 1, "the absolute hang line must still fail on a CI machine");
  assert.equal(judged.summary.blocked, 3, "subordination is mode-independent");
  assert.equal(exitCode([judged]), 1);
});

// ---------------------------------------------------------------------------
// verdict: F7 — a legitimately-disabled sidecar must not read as a hang

test("a feature-off sidecar (skipped marker) is skipped, not hang (F7)", () => {
  // SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE=0 (or a missing venv) means the
  // stack never starts memory-graph and never emits the spawn/healthy
  // pair — the stack's explicit *-skipped marker is the evidence. The
  // session is healthy; judging the absent pair as hang would false-fail
  // a documented-supported configuration and get the gate switched off.
  const warm = syntheticWarmSession();
  const withSkippedMarker = warm.map((e) =>
    e.event === "memory-graph-spawn"
      ? { domain: "stack", event: "memory-graph-skipped", atMs: e.atMs, offsetMs: e.offsetMs, raw: "[SD-PERF] stack memory-graph-skipped +2ms" }
      : e,
  ).filter((e) => e.event !== "memory-graph-healthy");
  const judged = judgeSession(withSkippedMarker);
  const mgRow = judged.rows.find((r) => r.component === "memory-graph-ready");
  assert.equal(mgRow.verdict, "skipped");
  assert.match(mgRow.note, /feature off/);
  assert.equal(judged.summary.hang, 0, "a feature-off session is healthy");
  assert.equal(judged.summary.skipped, 1);
  assert.equal(exitCode([judged]), 0);
});

test("skipped applies in hang-only mode too (CI default)", () => {
  const warm = syntheticWarmSession();
  const withSkippedMarker = warm.map((e) =>
    e.event === "memory-graph-spawn"
      ? { domain: "stack", event: "memory-graph-skipped", atMs: e.atMs, offsetMs: e.offsetMs, raw: "[SD-PERF] stack memory-graph-skipped +2ms" }
      : e,
  ).filter((e) => e.event !== "memory-graph-healthy");
  const judged = judgeSession(withSkippedMarker, undefined, { hangOnly: true });
  assert.equal(judged.rows.find((r) => r.component === "memory-graph-ready").verdict, "skipped");
  assert.equal(judged.summary.hang, 0);
});

test("the evolve twin of the skipped exemption works the same (F7)", () => {
  // SKIPPABLE carries both optional sidecars; only memory-graph had a test.
  // Pin the evolve entry so a refactor that drops it turns this red.
  const warm = syntheticWarmSession();
  const withSkippedMarker = warm.map((e) =>
    e.event === "evolve-spawn"
      ? { domain: "stack", event: "evolve-skipped", atMs: e.atMs, offsetMs: e.offsetMs, raw: "[SD-PERF] stack evolve-skipped +2ms" }
      : e,
  ).filter((e) => e.event !== "evolve-healthy");
  const judged = judgeSession(withSkippedMarker);
  const evRow = judged.rows.find((r) => r.component === "evolve-ready");
  assert.equal(evRow.verdict, "skipped");
  assert.equal(judged.summary.hang, 0);
  assert.equal(judged.summary.skipped, 1);
});

test("jw-skipped marks jw-ready and Jiuwen-only first-chat segments skipped (Hyperbot F7)", () => {
  const warm = syntheticWarmSession();
  // Drop jw spawn/IS-UP and the Jiuwen-adapter-only api pairs, then plant the
  // start-stack skip marker Hyperbot/native emit when JiuwenSwarm is off.
  const filtered = warm
    .filter((e) => !(
      (e.domain === "jw") ||
      (e.domain === "api" && /^(agent-build|skills-list|skills-import)-/.test(e.event))
    ))
    .concat([{
      domain: "stack",
      event: "jw-skipped",
      atMs: warm[0]!.atMs,
      offsetMs: 1,
      raw: "[SD-PERF] stack jw-skipped +1ms feature-off",
    }]);
  const judged = judgeSession(filtered);
  for (const component of ["jw-ready", "agent-build", "skills-list", "skills-import"]) {
    const row = judged.rows.find((r) => r.component === component);
    assert.equal(row?.verdict, "skipped", component);
  }
  assert.equal(judged.summary.hang, 0);
  assert.equal(exitCode([judged]), 0);
});


test("a skipped marker never hides a real measurement (round 6 nit)", () => {
  // A session carrying BOTH a *-skipped marker and a live measured pair
  // keeps its measurement: the marker exempts only a MISSING pair, so a
  // marker-plus-measurement session reports the measured duration, never
  // a skipped row that would hide live data.
  const warm = syntheticWarmSession();
  // inject the marker AFTER the pair so the pair stays intact
  const withBoth = [...warm, { domain: "stack", event: "evolve-skipped", atMs: 1, offsetMs: 1, raw: "[SD-PERF] stack evolve-skipped +2ms" }];
  const judged = judgeSession(withBoth);
  const evRow = judged.rows.find((r) => r.component === "evolve-ready");
  assert.notEqual(evRow.verdict, "skipped", "a measured pair is never swallowed by a marker");
  assert.ok(evRow.durationMs !== null && evRow.durationMs !== undefined, "the measurement is preserved");
  assert.equal(judged.summary.skipped, 0);
});

// ---------------------------------------------------------------------------
// verdict: F6 — blockedBy reports the ROOT, not the intermediate hop

test("blockedBy names the transitive root, not the intermediate hop (F6)", () => {
  // jw stalls -> agent-ready blocked by jw -> shell-ui blocked by agent-ready
  // (intermediate). The on-call reads blockedBy to find the cause: it must
  // say jw-ready (the root), not agent-ready (an implementation detail).
  const warm = syntheticWarmSession();
  const filtered = warm.filter(
    (e) =>
      !(
        (e.domain === "jw" && e.event === "IS-UP") ||
        (e.domain === "shell" && (e.event === "AGENT-READY" || e.event === "loadUi-loadURL" || e.event === "loadUi")) ||
        (e.domain === "warmup" && e.event === "warmup-first-chat")
      ),
  );
  const judged = judgeSession(filtered);
  const shellUiRow = judged.rows.find((r) => r.component === "shell-ui");
  assert.equal(shellUiRow.verdict, "blocked");
  assert.equal(shellUiRow.blockedBy, "jw-ready", "the ROOT cause, not the intermediate agent-ready hop");
  const warmupRow = judged.rows.find((r) => r.component === "warmup-done");
  assert.equal(warmupRow.blockedBy, "jw-ready");
});

test("the walk never crosses a HEALTHY hop: agent-ready-root shape (F12)", () => {
  // jw comes UP fine, but AGENT-READY never fires (the shell's own watch
  // stalled). The old walk went to the chain's end unconditionally, so
  // shell-ui/warmup-done said "blocked by jw-ready" — naming a component
  // that measured ok, while the real stall (agent-ready) hid among several
  // rows. The fixed walk stops at the first hop that is not itself a
  // missing-pair hang: blockedBy must say agent-ready here.
  const warm = syntheticWarmSession();
  const filtered = warm.filter(
    (e) =>
      !(
        (e.domain === "shell" && (e.event === "AGENT-READY" || e.event === "loadUi-loadURL" || e.event === "loadUi")) ||
        (e.domain === "warmup" && e.event === "warmup-first-chat")
      ),
  );
  const judged = judgeSession(filtered);
  const jwRow = judged.rows.find((r) => r.component === "jw-ready");
  assert.equal(jwRow.verdict, "ok", "precondition: jw is healthy in this shape");
  const shellUiRow = judged.rows.find((r) => r.component === "shell-ui");
  assert.equal(shellUiRow.verdict, "blocked");
  assert.equal(shellUiRow.blockedBy, "agent-ready", "the walk stops at the healthy jw hop and names the real stall");
  const warmupRow = judged.rows.find((r) => r.component === "warmup-done");
  assert.equal(warmupRow.blockedBy, "agent-ready");
});

// ---------------------------------------------------------------------------
// verdict: F13 — concurrent emitters may legally reverse a pair's order

test("a pair whose to event PRECEDES its from is a note, not a hang (F13)", () => {
  // shell-ui pairs AGENT-READY (shell's 250ms agent poll) with
  // loadUi-loadURL (void-invoked right before the watch starts) — the two
  // emitters are concurrent and either order is a healthy launch (the
  // green CI run measured 2ms between them). A reversal must surface as
  // "events out of order — measured, not judged", keeping the number,
  // never a HANG.
  const warm = syntheticWarmSession();
  // swap AGENT-READY and loadUi-loadURL in the event list: move AGENT-READY
  // to AFTER loadUi-loadURL, so the pair's to event genuinely precedes from
  const arIdx = warm.findIndex((e) => e.domain === "shell" && e.event === "AGENT-READY");
  const luIdx = warm.findIndex((e) => e.domain === "shell" && e.event === "loadUi-loadURL");
  assert.ok(arIdx >= 0 && luIdx > arIdx, "precondition: normal order in the synthetic session");
  const reversed = [...warm];
  const [ar] = reversed.splice(arIdx, 1);
  reversed.splice(luIdx, 0, ar); // AGENT-READY now sits AFTER loadUi-loadURL
  const judged = judgeSession(reversed);
  const shellUiRow = judged.rows.find((r) => r.component === "shell-ui");
  assert.equal(shellUiRow.verdict, "ok");
  assert.match(shellUiRow.note ?? "", /out of order/);
  assert.ok(shellUiRow.durationMs !== null, "the measurement is kept");
  // F19b: the reported number must be the ABSOLUTE value — the raw delta is
  // negative (to preceded from) and a text report printing "shell-ui -3ms"
  // reads like an impossible measurement.
  assert.ok(
    (shellUiRow.durationMs as number) >= 0,
    `out-of-order duration must be reported as Math.abs, got ${shellUiRow.durationMs}`,
  );
  assert.equal(judged.summary.hang, 0, "a concurrent-order launch is healthy");
  assert.equal(exitCode([judged]), 0);
});

// ---------------------------------------------------------------------------
// verdict: subordination (F4) — one upstream stall paints ONE red

test("a jw stall cascades to blocked rows, not four hangs", () => {
  const warm = syntheticWarmSession();
  // A real jw stall means jw never came up, so AGENT-READY never fired
  // either (the shell watches the agent port jw serves) — filter both,
  // plus everything downstream of AGENT-READY (loadUi-loadURL, warmup).
  const filtered = warm.filter(
    (e) =>
      !(
        (e.domain === "jw" && e.event === "IS-UP") ||
        (e.domain === "shell" && (e.event === "AGENT-READY" || e.event === "loadUi-loadURL" || e.event === "loadUi")) ||
        (e.domain === "warmup" && e.event === "warmup-first-chat")
      ),
  );
  const judged = judgeSession(filtered);
  const jwRow = judged.rows.find((r) => r.component === "jw-ready");
  assert.equal(jwRow.verdict, "hang", "the stalled component itself is the hang");
  // agent-ready's FROM is module-load (present) and its TO AGENT-READY is
  // absent because jw never came up: blocked by jw-ready, not a second hang.
  const agentRow = judged.rows.find((r) => r.component === "agent-ready");
  assert.equal(agentRow.verdict, "blocked", "agent-ready is blocked BY the jw stall");
  assert.equal(agentRow.blockedBy, "jw-ready");
  // shell-ui / warmup-done's FROM (AGENT-READY) is absent: blocked by
  // agent-ready, which itself is blocked — one root, three blocked rows,
  // exactly ONE hang for the on-call to read.
  const shellUiRow = judged.rows.find((r) => r.component === "shell-ui");
  assert.equal(shellUiRow.verdict, "blocked");
  const warmupRow = judged.rows.find((r) => r.component === "warmup-done");
  assert.equal(warmupRow.verdict, "blocked");
  assert.equal(judged.summary.hang, 1);
  assert.equal(judged.summary.blocked, 3);
});

// ---------------------------------------------------------------------------
// verdict: the win32 in-place path (F2) — no unpack pair, no false hang

test("an in-place first session (win32) does not hang on the missing unpack pair", () => {
  // provisioning=true + in-place branch: bootstrapPackaged-enter carries
  // provisioning=true (kind=first) but the copy path never ran, so there
  // is no unpack-enter/unpack-done pair. The healthy session must pass.
  const warm = syntheticWarmSession();
  const inPlace = warm.map((e) => {
    if (e.event === "bootstrapPackaged-enter") {
      return { ...e, raw: e.raw.replace("provisioning=false", "provisioning=true") };
    }
    return e;
  });
  // rename the short-circuit marker to the in-place marker (either is
  // acceptable evidence; use in-place to exercise that branch)
  for (const e of inPlace) {
    if (e.event === "bootstrap short-circuit") e.event = "bootstrap in-place-fix-enter";
    if (e.event === "bootstrapPackaged-enter") e.event = "bootstrapPackaged-enter";
  }
  const judged = judgeSession(inPlace);
  assert.equal(judged.kind, "first");
  const unpackRow = judged.rows.find((r) => r.component === "unpack");
  assert.equal(unpackRow, undefined, "no unpack row at all when the copy path is proven skipped");
  assert.equal(judged.summary.hang, 0, "healthy in-place first start must not fail");
});

// ---------------------------------------------------------------------------
// verdict: pure launch smoke (D6 round 2) — no chat, no first-chat hangs

test("a no-chat session skips first-chat segments instead of hanging (D6)", () => {
  // Round 2 of the warm-start smoke relaunches the app but sends no chat:
  // zero api-domain events. Judging the absent first-chat pairs as hang
  // would false-red every healthy second launch (13 hang rows). The
  // exemption is evidence-driven: NO api enter event at all = no chat
  // happened; a session WITH an enter but a missing done still hangs.
  const warm = syntheticWarmSession();
  const noChat = warm.filter((e) => e.domain !== "api");
  const judged = judgeSession(noChat);
  assert.equal(judged.kind, "warm");
  const apiRow = judged.rows.find((r) => r.component === "run-enqueue");
  assert.equal(apiRow.verdict, "skipped");
  assert.match(apiRow.note, /no chat/);
  assert.equal(judged.summary.hang, 0, "a no-chat launch is healthy");
  assert.equal(judged.summary.skipped, 9, "all 9 first-chat rows skipped (8 segments + the e2e window)");
});

test("a chat that started but never finished still hangs (exemption is not a loophole)", () => {
  // The exemption keys on NO api enter at all. Keep the enters, drop every
  // close — the dones AND the terminal mark (a run stuck mid-first-chat
  // never reaches its terminal transition, so it writes no mark): that is
  // the W25 shape and must stay a hang — the exemption can never swallow a
  // real stuck run.
  const warm = syntheticWarmSession();
  const startedUnfinished = warm.filter((e) =>
    !(e.domain === "api" && (e.event.endsWith("-done") || e.event.endsWith("-mark"))));
  const judged = judgeSession(startedUnfinished);
  const apiRow = judged.rows.find((r) => r.component === "run-enqueue");
  assert.equal(apiRow.verdict, "hang", "an entered-but-never-done pair is a hang, never skipped");
  assert.equal(judged.summary.hang, 9, "8 segments + the e2e window all hang when no close ever lands");
});

// ---------------------------------------------------------------------------
// parser: shell-ui pairs same-origin events (F5)

test("shell-ui uses loadUi-loadURL (SD_PERF origin), never the legacy loadUi line", () => {
  // The pair must subtract offsets sharing sdPerfT0. loadUi is
  // Date.now()-appStartAt — a different origin — so its absence from the
  // pair is intentional and pinned here (see parse-perf-timeline.mjs).
  const warm = syntheticWarmSession();
  const rows = durationRows(warm);
  // AGENT-READY 8456 -> loadUi-loadURL 8607 = 151ms (same-origin diff)
  assert.equal(rows["shell-ui"], 151);
  // and the legacy loadUi line alone (elapsed=8601, different origin)
  // must NOT be used: remove the loadUrl-loadURL line and the pair goes
  // missing rather than silently falling back to the biased line.
  const without = warm.filter((e) => e.event !== "loadUi-loadURL");
  const withoutRows = durationRows(without);
  assert.equal(withoutRows["shell-ui"], null, "no loadUi-loadURL -> pair missing, no biased fallback");
});

// ---------------------------------------------------------------------------
// budget file integrity

test("perf-budget.json first baselines match the measured values (n=1, tight)", () => {
  const budget = JSON.parse(readFileSync(join(here, "..", "scripts", "perf-budget.json"), "utf8"));
  assert.equal(budget.toleranceRatio, 1.4);
  const first = durationRows(syntheticFirstSession());
  for (const [component, ms] of Object.entries(first)) {
    if (budget.sessions.first[component]) {
      assert.ok(
        Math.abs(budget.sessions.first[component].baselineMs - ms) <= 20,
        `first baseline ${component}: budget ${budget.sessions.first[component].baselineMs} vs measured ${ms}`,
      );
    }
  }
});

test("perf-budget.json warm baselines are exactly the n=2 session means", () => {
  // The two real warm sessions, pair-difference values, hard-pinned:
  // any change to the warm baselines must update these measured rows.
  // (session2, session3) -> mean, per component.
  const measured = {
    "shell-boot": [1577, 1516],
    "runner-ready": [214, 426],
    "memory-graph-ready": [640, 653],
    "evolve-ready": [1046, 1034],
    "api-ready": [1660, 1481],
    "jw-ready": [4845, 4782],
    "agent-ready": [8456, 8178],
    "shell-ui": [151, 68],
    "warmup-done": [533, 713],
  };
  const budget = JSON.parse(readFileSync(join(here, "..", "scripts", "perf-budget.json"), "utf8"));
  for (const [component, [s2, s3]] of Object.entries(measured)) {
    const expected = Math.round((s2 + s3) / 2);
    assert.equal(
      budget.sessions.warm[component].baselineMs,
      expected,
      `warm baseline ${component}: expected mean(${s2},${s3})=${expected}`,
    );
  }
});

test("agent-ready hang budget equals the shell's AGENT_READY_TIMEOUT_MS (read from source)", () => {
  // 180s from design sec4a H7, matching the code constant so the gate and
  // the runtime timeout blow together. F3: assert against the constant AS
  // DECLARED IN src/main.ts — a change to either side must turn this red,
  // so the coupling cannot silently rot.
  const budget = JSON.parse(readFileSync(join(here, "..", "scripts", "perf-budget.json"), "utf8"));
  const src = readFileSync(join(here, "..", "src", "main.ts"), "utf8");
  const m = /const AGENT_READY_TIMEOUT_MS = ([\d_]+);/.exec(src);
  assert.ok(m, "AGENT_READY_TIMEOUT_MS must stay declarative in src/main.ts (const, single line)");
  const declared = Number(m[1].replaceAll("_", ""));
  assert.equal(budget.sessions.first["agent-ready"].hangMs, declared);
  assert.equal(budget.sessions.warm["agent-ready"].hangMs, declared);
});

// ---------------------------------------------------------------------------
// budget file sanity (fool-proofing the JSON against bad edits)

test("every hang line sits strictly above its regression line", () => {
  // A hangMs at or below baseline x tolerance would be self-contradictory:
  // a run could regress (warn) and hang (fail) on the same number, and a
  // slightly-too-tight hang would fail runs the two-strike rule was
  // supposed to warn on first. Any budget that violates this ordering is
  // a mis-edit, caught here by name.
  const budget = JSON.parse(readFileSync(join(here, "..", "scripts", "perf-budget.json"), "utf8"));
  for (const [kind, table] of Object.entries(budget.sessions)) {
    for (const [component, line] of Object.entries(table)) {
      const regression = Math.round(line.baselineMs * budget.toleranceRatio);
      assert.ok(
        line.hangMs > regression,
        `${kind}/${component}: hangMs ${line.hangMs} must be > regression line ${regression}`,
      );
    }
  }
});

test("tolerance ratio stays inside the designed 1.2-2.0 band", () => {
  // 1.4 is the design value (sec2). Below 1.2 the gate cries wolf on
  // machine jitter; above 2.0 it stops catching the slow drift it exists
  // to catch (the frog-boiling failure mode, problems RP2). A fat-finger
  // 14 (missing dot) or 0.14 turns this red.
  const budget = JSON.parse(readFileSync(join(here, "..", "scripts", "perf-budget.json"), "utf8"));
  assert.ok(
    budget.toleranceRatio >= 1.2 && budget.toleranceRatio <= 2.0,
    `toleranceRatio ${budget.toleranceRatio} outside the 1.2-2.0 band`,
  );
  // and BUDGETS in perf-verdict.mjs must be loaded from the same file
  // (a stale or divergent copy defeats the single-source rule).
  assert.deepEqual(Object.keys(BUDGETS), Object.keys(budget.sessions), "BUDGETS keys must match the json sessions");
  for (const kind of Object.keys(budget.sessions)) {
    assert.deepEqual(
      Object.keys(BUDGETS[kind]),
      Object.keys(budget.sessions[kind]),
      `BUDGETS[${kind}] keys must match the json`,
    );
  }
});

test("every budget component exists in the parser's pair table", () => {
  // A budget entry whose component name the parser never produces is a
  // silently-dead line (it judges nothing) — same shape as the W25
  // lesson: a gate that looks present but measures nothing. The parser
  // exports COMPONENT_NAMES for exactly this cross-check.
  const budget = JSON.parse(readFileSync(join(here, "..", "scripts", "perf-budget.json"), "utf8"));
  for (const [kind, table] of Object.entries(budget.sessions)) {
    for (const component of Object.keys(table)) {
      assert.ok(
        COMPONENT_NAMES.includes(component),
        `${kind}/${component}: no parser pair produces this component — dead budget line`,
      );
    }
  }
});

test("the budget header separates measured baselines from design placeholders", () => {
  // The header used to say every baseline was measured on the 2026-11-24 log.
  // Eight of the eighteen first-session components did not exist on that log:
  // the api-domain instrumentation was added by this work, after it. A budget
  // file that misstates its own provenance is worse than an uncalibrated one —
  // a reader (or a reviewer) has no way to tell which numbers to trust, and
  // #1770 finding 2 (real hardware measures agent-build 3x the design value)
  // looks like a regression report instead of an expected placeholder.
  const budget = JSON.parse(readFileSync(join(here, "..", "scripts", "perf-budget.json"), "utf8"));
  const source: string = budget.source;

  // it must name both provenances...
  assert.match(source, /SHELL-domain/i, "the header names the measured shell-domain baselines");
  assert.match(source, /API-domain/i, "the header names the api-domain baselines separately");
  assert.match(source, /DESIGN budget values/i, "the api-domain values are declared as design values");
  assert.match(source, /NOT measurements/i, "and explicitly not measurements from that log");
  // ...and explain WHY they cannot be measurements (the instrumentation
  // postdates the log). Without the reason the claim is unfalsifiable.
  assert.match(source, /postdates/i, "the header gives the reason the api domain has no measured values");

  // the split is not cosmetic: prove the api-domain components really are a
  // distinct set, so a future edit that drops the caveat while leaving eight
  // unmeasured baselines in place fails here.
  const apiDomain = [
    "run-enqueue", "run-schedule", "agent-build", "skills-list",
    "skills-import", "model-dispatch", "first-byte", "recording-done",
  ];
  // first-chat-e2e is api-domain too, but it is NOT one of the eight
  // segments: it is the whole window they sit inside. Kept in its own list
  // so "eight segments" stays a true statement about the segment set while
  // the window is still accounted for in the provenance split below.
  const e2eWindow = ["first-chat-e2e"];
  const first = budget.sessions.first;
  for (const component of apiDomain) {
    assert.ok(first[component], `${component}: api-domain baseline must stay in the first table`);
  }
  assert.equal(apiDomain.length, 8, "the api domain is eight components — the number the header refers to");
  for (const component of e2eWindow) {
    assert.ok(first[component], `${component}: the end-to-end window baseline must stay in the first table`);
  }
  // the shell domain is the rest; together they cover the table exactly, so
  // neither list can drift out of sync with the file without this failing.
  const all = Object.keys(first);
  assert.equal(all.length, 19, "19 first-session components: 10 measured + 8 design segments + 1 design window");
  for (const component of all) {
    assert.ok(
      apiDomain.includes(component) || e2eWindow.includes(component) || /^(shell-boot|unpack|runner-ready|memory-graph-ready|evolve-ready|api-ready|jw-ready|agent-ready|shell-ui|warmup-done)$/.test(component),
      `${component}: not in either declared provenance group — the header's split no longer covers the table`,
    );
  }
  // the window's budget must stay a DESIGN line and say so, with the reason
  // no sum-of-segments derivation was used (nested, not additive).
  assert.match(source, /first-chat-e2e/i, "the header accounts for the end-to-end window budget");
  assert.match(source, /nested, not additive/i, "and states why it is not the sum of the segments");
  assert.match(source, /residual 0/i, "and names the reconciliation the gate holds to");
});

// ---------------------------------------------------------------------------
// first-chat accounting: end-to-end vs the parts, reconciled
//
// The claim "the end-to-end time and the component times add up" is only
// worth anything if it is CHECKED. The eight first-chat segments do not add
// up to the window and never could — agent-build wraps skills-list and
// skills-import, first-byte contains model-dispatch (one streamStarted
// origin), recording-done sits in the tail. firstChatAccounting() splits the
// window into a DISJOINT partition (segments + explicitly named idle gaps)
// so the equality holds by construction, and these tests pin it.

test("the disjoint partition reconciles with the end-to-end window (residual 0)", () => {
  for (const [label, session] of [["first", syntheticFirstSession()], ["warm", syntheticWarmSession()]]) {
    const acct = firstChatAccounting(session);
    assert.equal(acct.complete, true, `${label}: the fixture covers every partition part`);
    assert.ok(acct.windowMs > 0, `${label}: window measured`);
    // the whole point: parts sum to the window, exactly, no rounding slack.
    assert.equal(acct.sumMs, acct.windowMs, `${label}: sum of parts must equal the window`);
    assert.equal(acct.residualMs, 0, `${label}: residual must be 0 — unaccounted time is a bug, not noise`);
  }
});

test("the eight raw segments do NOT sum to the window (nesting is why)", () => {
  // Pins the reason the accounting table exists. If a future refactor ever
  // makes the eight segments additive (someone un-nests skills-* out of
  // agent-build, or splits the first-byte origin), this goes red and the
  // partition table needs revisiting — which is the right prompt, because
  // the doc comments then describe a shape that no longer holds.
  const session = syntheticFirstSession();
  const rows = durationRows(session);
  const eight = [
    "run-enqueue", "run-schedule", "agent-build", "skills-list",
    "skills-import", "model-dispatch", "first-byte", "recording-done",
  ].reduce((acc, c) => acc + rows[c], 0);
  const acct = firstChatAccounting(session);
  assert.notEqual(eight, acct.windowMs, "the sum of the eight segments must not equal the window");

  // Two independent reasons, both pinned:
  // (a) NESTING inflates the raw sum — four of the eight sit inside another
  //     segment, so they are counted twice. Removing them from the raw sum
  //     must leave EXACTLY the four non-nested top-level segments.
  const nestedSum = acct.nested.reduce((acc, n) => acc + n.ms, 0);
  const topLevel = ["run-enqueue", "run-schedule", "agent-build", "first-byte"]
    .reduce((acc, c) => acc + rows[c], 0);
  assert.equal(eight - nestedSum, topLevel, "stripping the nested four must leave the top-level four");
  assert.ok(nestedSum > 0, "the nested segments are what makes the raw sum double-counted");

  // (b) UNMETERED stretches make the raw sum LARGER or SMALLER than the
  //     window depending on their size — here the three gaps and the long
  //     post-TTFT tail are not in the eight at all, and the tail alone
  //     (6400ms) outweighs the 4841ms of double-counted nesting, so the
  //     raw sum lands BELOW the window. That is the honest shape: the two
  //     errors do not cancel, which is exactly why summing eight numbers
  //     could never be trusted as "the end-to-end time".
  assert.ok(eight < acct.windowMs, "double-counting is outweighed by the unmetered tail and gaps");
  const gaps = acct.parts.filter((p) => p.kind === "gap").reduce((acc, p) => acc + p.ms, 0);
  assert.equal(
    acct.sumMs,
    topLevel + gaps + (acct.parts.find((p) => p.key === "tail:first-byte->run-end").ms),
    "the partition is exactly: top-level segments + named gaps + the post-TTFT tail",
  );
});

test("nested segments are reported with their enclosing part", () => {
  const acct = firstChatAccounting(syntheticFirstSession());
  const byKey = Object.fromEntries(acct.nested.map((n) => [n.key, n]));
  // the containment is the whole story, so it has to be stated, not implied
  assert.equal(byKey["skills-list"].inside, "agent-build");
  assert.equal(byKey["skills-import"].inside, "agent-build");
  assert.equal(byKey["model-dispatch"].inside, "first-byte");
  assert.equal(byKey["recording-done"].inside, "tail:first-byte->run-end");
  for (const n of acct.nested) assert.ok(n.ms > 0, `${n.key} measured inside ${n.inside}`);
});

test("every named idle gap is a real part, not a placeholder", () => {
  // The gaps are the time the product spends between instrumented segments.
  // They are named parts BECAUSE leaving them unnamed is what made "the
  // components do not add up" look like a measurement bug. Each must be
  // present in the partition with a measured value.
  const acct = firstChatAccounting(syntheticFirstSession());
  const gaps = acct.parts.filter((p) => p.kind === "gap");
  assert.equal(gaps.length, 3, "enqueue->schedule, schedule->build, build->first-byte");
  for (const gap of gaps) assert.ok(gap.ms >= 0, `${gap.key} must be measured, not invented`);
  // the fixture sets each hand-off to exactly 100ms (the api lines are 100ms
  // apart across every seam), so a silently-broken pair shows up here.
  for (const gap of gaps) assert.equal(gap.ms, 100, `${gap.key} measures the real seam`);
});

test("an incomplete accounting reports null, never a guessed total", () => {
  // The stall shape: the run never reached its terminal transition, so no
  // mark exists. A partial sum compared against a missing window would be
  // the "looks measured, means nothing" failure the verdict layer refuses
  // everywhere else — so complete is false and every total is null.
  const session = syntheticFirstSession().filter((e) => e.event !== "first-chat-run-end-mark");
  const acct = firstChatAccounting(session);
  assert.equal(acct.complete, false);
  assert.equal(acct.windowMs, null);
  assert.equal(acct.sumMs, null, "a partial sum must never be published as the total");
  assert.equal(acct.residualMs, null);
  assert.ok(acct.missing.some((m) => /first-chat-run-end-mark/.test(m)), "the missing event is named");
});

test("a missing interior event names the part it broke", () => {
  const session = syntheticFirstSession().filter((e) => e.event !== "run-schedule-done");
  const acct = firstChatAccounting(session);
  assert.equal(acct.complete, false);
  assert.ok(acct.missing.some((m) => /run-schedule/.test(m)), "the broken part is named in missing[]");
});

test("non-Swarm first-chat accounting reconciles without adapter build markers", () => {
  const events = syntheticFirstSession().filter(({ event }) => !["agent-build-enter", "agent-build-done"].includes(event));
  const marker = { ...events[0]!, domain: "stack", event: "jw-skipped" };
  const accounting = firstChatAccounting([...events, marker]);
  assert.equal(accounting.complete, true);
  assert.equal(accounting.residualMs, 0);
  assert.equal(accounting.windowMs, 12000);
  assert.ok(accounting.parts.find((part) => part.key === "idle:schedule->first-byte")?.ms);
  assert.equal(firstChatAccounting(events).complete, false);
  assert.equal(firstChatAccounting([...events.filter(({ event }) => event !== "first-chat-run-end-mark"), marker]).complete, false);
  const interruptedBuild = syntheticFirstSession().filter(({ event }) => event !== "agent-build-done");
  assert.equal(firstChatAccounting([...interruptedBuild, marker]).complete, false);
});

test("Hyperbot first-chat with agent-build and jw-skipped keeps agent-build, skips skills, and detects partial build hang", () => {
  const warm = syntheticWarmSession();
  const hyperbotWarm = warm
    .filter((e) => !(
      (e.domain === "jw")
      || (e.domain === "api" && /^(skills-list|skills-import)-/.test(e.event))
    ))
    .concat([{
      domain: "api",
      event: "jw-skipped-mark",
      atMs: warm[0]!.atMs,
      offsetMs: 1,
      raw: "2026-11-24T12:00:00.001Z INFO [api] event=sd-perf component=jw-skipped phase=mark elapsed=0ms",
    }]);
  const judged = judgeSession(hyperbotWarm);
  assert.equal(judged.rows.find((r) => r.component === "agent-build")?.verdict, "ok");
  assert.equal(judged.rows.find((r) => r.component === "skills-list")?.verdict, "skipped");
  assert.equal(judged.rows.find((r) => r.component === "skills-import")?.verdict, "skipped");
  assert.equal(judged.summary.hang, 0);
  assert.equal(exitCode([judged]), 0);

  const partialBuild = hyperbotWarm.filter((e) => !(e.domain === "api" && e.event === "agent-build-done"));
  const judgedPartial = judgeSession(partialBuild);
  assert.equal(judgedPartial.rows.find((r) => r.component === "agent-build")?.verdict, "hang");
  assert.equal(exitCode([judgedPartial]), 1);

  const first = syntheticFirstSession()
    .filter((e) => !(e.domain === "api" && /^(skills-list|skills-import)-/.test(e.event)))
    .concat([{
      domain: "api",
      event: "jw-skipped-mark",
      atMs: 0,
      offsetMs: 0,
      raw: "2026-11-24T12:00:00.001Z INFO [api] event=sd-perf component=jw-skipped phase=mark elapsed=0ms",
    }]);
  const acct = firstChatAccounting(first);
  assert.equal(acct.complete, true);
  assert.equal(acct.residualMs, 0);
  assert.deepEqual(acct.nested.map((n) => n.key), ["model-dispatch", "recording-done"]);
});

test("the e2e window is judged against its own budget line", () => {
  const judged = judgeSession(syntheticFirstSession());
  const row = judged.rows.find((r) => r.component === "first-chat-e2e");
  assert.ok(row, "the end-to-end window must be a judged row, not a parser-only artifact");
  assert.equal(row.verdict, "ok");
  assert.equal(row.durationMs, 12000, "the fixture's window equals the design baseline");
});

test("the e2e window hangs when the run never terminates (no mark)", () => {
  // The user-facing stall: the chat was accepted and never finished. The
  // segments may all be healthy (the first turn answered) and the window
  // must still be red — a missing terminal transition IS the hang signal.
  const session = syntheticFirstSession().filter((e) => e.event !== "first-chat-run-end-mark");
  const judged = judgeSession(session);
  const row = judged.rows.find((r) => r.component === "first-chat-e2e");
  assert.equal(row.verdict, "hang", "an unfinished run is a hang on the window even when every segment passed");
  assert.match(row.missing, /first-chat-run-end-mark/);
});
