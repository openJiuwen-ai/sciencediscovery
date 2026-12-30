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
  windowAnswered,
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
    // UI-PAINTED is NOT in the 2026-11-24 log — the renderer-side
    // instrumentation postdates it, exactly like the api-domain lines below.
    // The value is SYNTHETIC, chosen only to keep this fixture's timestamps
    // monotonic: it sits between loadUi-loadURL (18903) and the warmup line
    // (12:07:54.389), so shell-ui = 19603 - 18903 = 700ms and
    // ui-ready = 19603ms. Neither figure is a measurement, and neither has a
    // budget baseline (perf-budget.json carries only hangMs for both), so no
    // test asserts them against a measured line.
    //
    // The REAL gap between loadUi-loadURL and the interface appearing was
    // measured on a different machine (5.78s cold / 5.58s warm, from the
    // installed app's shell.log) — far larger than 700ms, and deliberately
    // not reproduced here: inventing a 5.78s value would push this line past
    // the fixture's own chat lines and make the fixture describe a launch
    // that never happened.
    "2026-11-24T12:07:53.956Z [perf] UI-PAINTED elapsed=19603ms",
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
    // [SD-PERF-⑤] The gateway's wire record for this window's model request.
    // It is a console.info, so it carries no ISO line prefix in the real log
    // (serve.log inherits the API's stdio) — here it is written the way
    // shell.log carries it, after the shell delta, and the parser anchors on
    // the record's own startedAt/completedAt either way.
    //
    // The window is 12:07:56.400 -> 12:08:08.000 (12000ms) and the model
    // segment is 12:07:58.600 -> 12:08:01.600 (3000ms, matching this
    // fixture's first-byte segment), so `first-chat-app` = 9000ms. It is
    // SYNTHETIC, like every api-domain timing in this fixture: the budgets
    // file carries no baselineMs for it, and the number's job here is to make
    // the subtraction checkable, not to calibrate anything.
    "[model-sse-summary] {\"requestId\":\"fixture-first-model\",\"endpoint\":\"http://127.0.0.1:16228/v1/chat/completions\",\"protocol\":\"openai-chat-completions\",\"model\":\"sd-mock\",\"attempts\":1,\"retries\":0,\"httpStatus\":200,\"startedAt\":\"2026-11-24T12:07:58.600Z\",\"completedAt\":\"2026-11-24T12:08:01.600Z\",\"elapsedMs\":3000,\"timeToFirstByteMs\":2400,\"purpose\":\"task\"}",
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
    // UI-PAINTED, synthetic for the same reason as the first session's (see
    // that note): placed between loadUi-loadURL (8607) and the warmup line
    // (12:10:37.236) to keep the timestamps monotonic, so shell-ui = 300ms
    // and ui-ready = 8907ms. Not a measurement; no budget baseline exists.
    "2026-11-24T12:10:37.155Z [perf] UI-PAINTED elapsed=8907ms",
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
    // [SD-PERF-⑤] The model record for this window — see the first session's
    // note. Window 12:10:38.000 -> 12:10:50.000 (12000ms), model segment
    // 12:10:40.100 -> 12:10:43.100 (3000ms), so `first-chat-app` = 9000ms.
    "[model-sse-summary] {\"requestId\":\"fixture-warm-model\",\"endpoint\":\"http://127.0.0.1:53061/v1/chat/completions\",\"protocol\":\"openai-chat-completions\",\"model\":\"sd-mock\",\"attempts\":1,\"retries\":0,\"httpStatus\":200,\"startedAt\":\"2026-11-24T12:10:40.100Z\",\"completedAt\":\"2026-11-24T12:10:43.100Z\",\"elapsedMs\":3000,\"timeToFirstByteMs\":2400,\"purpose\":\"task\"}",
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
  // shell-ui and ui-ready are NOT measured values: UI-PAINTED is synthetic in
  // this fixture (the instrumentation postdates the 2026-11-24 log), so the
  // numbers only pin the PAIRING — 19603 - 18903 = 700 and 19603 - 0 = 19603
  // — not a measurement. A change that re-pairs either one changes these.
  assert.equal(rows["shell-ui"], 700, "loadUi-loadURL -> UI-PAINTED, same sdPerfT0 origin");
  assert.equal(rows["ui-ready"], 19603, "module-load -> UI-PAINTED");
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
  // synthetic UI-PAINTED, pairing only (see the first-session note)
  assert.equal(rows["shell-ui"], 300, "loadUi-loadURL -> UI-PAINTED");
  assert.equal(rows["ui-ready"], 8907, "module-load -> UI-PAINTED");
  assert.equal(rows["warmup-done"], 533);
});

// ---------------------------------------------------------------------------
// W12: the launch origin must exclude wizard think-time
//
// main.ts:387 already measures the loadUi line from `startupFlowEnteredAt ??
// appStartAt`, so a session parked on the wizard's data-dir step never inflates
// it (its comment records a 34216661ms observation). The pair table lagged
// behind, so ui-ready / agent-ready kept measuring from module-load while the
// loadUi line in the SAME log measured from startupFlow-enter. A real
// no-user-data launch showed the gap: the user spent 10503ms on the wizard
// page and ui-ready reported 29419ms where the launch itself was 18483ms
// (59.1% of the reported number was user think-time).
//
// These fixtures are the two shapes that must both stay correct: a wizard
// session (fallback origin present, think-time excluded) and a plain launch
// (no fallback origin, module-load still applies). The second is what keeps a
// "just make it always use startupFlow-enter" shortcut from silently turning
// a wizard-less log into a missing pair.

function wizardSessionLines() {
  // Shape of the real 2026-12-14 no-user-data launch: the user sits on the
  // wizard page for ~10.5s between window-created and startupFlow-enter.
  return [
    "2026-12-14T09:53:52.087Z [perf] module-load elapsed=0ms",
    "2026-12-14T09:53:52.515Z [perf] wizard-mode-enter elapsed=432ms",
    "2026-12-14T09:54:03.018Z [perf] startupFlow-enter elapsed=10936ms",
    "2026-12-14T09:54:03.323Z [perf] bootstrapPackaged-enter elapsed=11241ms provisioning=true",
    "2026-12-14T09:54:03.658Z [perf] stack-spawned elapsed=11576ms pid=18856",
    "2026-12-14T09:54:13.266Z [perf] HEALTH-200 elapsed=21184ms url=http://127.0.0.1:4410/api/health",
    "2026-12-14T09:54:15.482Z [perf] loadUi-loadURL elapsed=23400ms ui=http://127.0.0.1:4310",
    "2026-12-14T09:54:21.501Z [perf] UI-PAINTED elapsed=29419ms",
    "2026-12-14T09:54:28.559Z [perf] AGENT-READY elapsed=36477ms watchAttempts=35",
  ];
}

function wizardSession() {
  return splitSessions(parsePerfTimeline(wizardSessionLines().join("\n")))[0];
}

test("W12: a wizard session measures the launch from startupFlow-enter, not module-load", () => {
  const rows = durationRows(wizardSession());
  // 29419 - 10936 = 18483: the user's 10503ms on the wizard page is excluded.
  assert.equal(rows["ui-ready"], 18483, "startupFlow-enter -> UI-PAINTED");
  assert.equal(rows["agent-ready"], 25541, "startupFlow-enter -> AGENT-READY (36477 - 10936)");
  // The module-load origin would have reported these; assert the gap so a
  // regression back to it fails by name rather than by a plausible number.
  assert.notEqual(rows["ui-ready"], 29419, "module-load origin would count wizard think-time");
});

test("W12: shell-ui is unaffected by the origin choice", () => {
  // Its pair (loadUi-loadURL -> UI-PAINTED) carries no fallback, so a wizard
  // session must not move it. Real measurements agree: 6019ms with no user
  // data vs 5974ms with it.
  const rows = durationRows(wizardSession());
  assert.equal(rows["shell-ui"], 6019, "loadUi-loadURL -> UI-PAINTED");
});

test("W12: a log without a wizard still measures from module-load", () => {
  // The fallback is a fallback, not a replacement. Dropping the
  // startupFlow-enter line must leave both metrics measurable from
  // module-load — otherwise a wizard-less log (or an older package) would
  // report a missing pair and the gate would call a healthy launch a HANG.
  const lines = wizardSessionLines().filter((l) => !l.includes("startupFlow-enter"));
  const session = splitSessions(parsePerfTimeline(lines.join("\n")))[0];
  const rows = durationRows(session);
  assert.equal(rows["ui-ready"], 29419, "module-load -> UI-PAINTED when no wizard stamp exists");
  assert.equal(rows["agent-ready"], 36477, "module-load -> AGENT-READY");
});

test("W13: a wizard session's shell-boot excludes the wizard park-time", () => {
  // shell-boot measures module-load -> stack-spawned, which on a wizard
  // session spans the wizard's data-dir form. The user spent 10504ms there;
  // that is think-time, not boot work. Charging it turned a 1072ms boot into a
  // reported 11576ms — past first.shell-boot's regression line (6170 x 1.4 =
  // 8638ms), so a healthy no-user-data launch was judged `regression`.
  const rows = durationRows(wizardSession());
  assert.equal(rows["shell-boot"], 1072, "11576 minus the 10504ms wizard dwell");
  // Pin the raw span too, so a regression in the subtraction fails by name
  // rather than by a plausible-looking number.
  assert.notEqual(rows["shell-boot"], 11576, "the raw module-load -> stack-spawned span counts the dwell");
});

test("W13: the wizard subtraction cannot push a duration below its own work", () => {
  // The fix subtracts only the OVERLAP between the pair's window and the
  // wizard window. A pair that ends before the wizard ends must keep its full
  // duration — a flat subtraction would drive it negative or near zero.
  const lines = wizardSessionLines();
  // Move stack-spawned to BEFORE startupFlow-enter so shell-boot's window
  // closes inside the wizard park-time (overlap = stack-spawned - wizard).
  const adjusted = lines.map((l) => (l.includes("stack-spawned")
    ? "2026-12-14T09:53:54.515Z [perf] stack-spawned elapsed=2430ms pid=18856"
    : l));
  const session = splitSessions(parsePerfTimeline(adjusted.join("\n")))[0];
  const rows = durationRows(session);
  // Raw span 2430ms; wizard window is 432..10936, so overlap = 2430 - 432 = 1998.
  assert.equal(rows["shell-boot"], 432, "only the covered part of the dwell is removed");
  assert.ok(rows["shell-boot"] > 0, "never negative");
});

test("W13: shell-boot keeps its module-load origin", () => {
  // The origin is NOT re-pointed: shell-boot is the process's own boot cost,
  // and module-load is where that begins. Re-pointing at startupFlow-enter
  // would report 640ms — dropping the 432ms that precedes the wizard, i.e.
  // UNDER-counting, which is a false green and harder to notice than the false
  // red the subtraction fixes.
  //
  // Note this pair ends at stack-spawned (the backend process is spawned), so
  // it never sees the ~25s that follows — backend warmup, HEALTH-200,
  // UI-PAINTED, AGENT-READY. Those belong to ui-ready / agent-ready. Do not
  // read 1072ms as "the whole launch took 1s"; the whole launch is ~36s on
  // this log.
  const rows = durationRows(wizardSession());
  const events = wizardSession().filter((e) => e.domain === "shell");
  const ml = events.find((e) => e.event === "module-load");
  const ss = events.find((e) => e.event === "stack-spawned");
  assert.equal(rows["shell-boot"], ss.offsetMs - ml.offsetMs - 10504, "module-load origin, dwell removed");
});

test("W13: re-pointing shell-boot's origin would change a wizard-LESS session too", () => {
  // The reason the origin is kept is usually told as "it only matters on a
  // wizard session". Measured, that is wrong: a wizard-less log stamps
  // startupFlow-enter ~300ms after module-load, so re-pointing would silently
  // shorten EVERY session by that much — 1155 -> 853 and 991 -> 677 on the two
  // real v2 sessions.
  //
  // The sibling test above asserts an ARITHMETIC identity (ss - ml - 10504),
  // which a re-pointed origin also satisfies as long as the subtraction still
  // runs. This one pins the absolute value on a wizard-less fixture, so the
  // mutation that actually matters fails here by name.
  const lines = wizardSessionLines().filter((l) => !l.includes("wizard-mode-enter"));
  const session = splitSessions(parsePerfTimeline(lines.join("\n")))[0];
  const rows = durationRows(session);
  // module-load 0 -> stack-spawned 11576. startupFlow-enter sits at 10936, so
  // a re-pointed origin would report 640 — the mutation's value, not this one.
  assert.equal(rows["shell-boot"], 11576, "a wizard-less session measures module-load -> stack-spawned");
  assert.notEqual(rows["shell-boot"], 640, "re-pointing at startupFlow-enter drops the pre-wizard work");
});

test("W13: a wizard-less session's shell-boot is unchanged", () => {
  // The subtraction applies only when wizard-mode-enter exists. Without it the
  // pair measures exactly what it always did — this is what keeps an older
  // package (whose logs predate the wizard stamp) from silently shifting.
  const lines = wizardSessionLines().filter((l) => !l.includes("wizard-mode-enter"));
  const session = splitSessions(parsePerfTimeline(lines.join("\n")))[0];
  const rows = durationRows(session);
  assert.equal(rows["shell-boot"], 11576, "no wizard stamp -> no subtraction");
});

test("W13: an inverted wizard window is refused, not subtracted", () => {
  // wizard-mode-enter AFTER startupFlow-enter is not a wizard session. The
  // window is refused rather than producing a negative dwell, which would
  // lengthen shell-boot instead of shortening it.
  const lines = wizardSessionLines().map((l) => (l.includes("wizard-mode-enter")
    ? "2026-12-14T09:54:20.018Z [perf] wizard-mode-enter elapsed=27936ms"
    : l));
  const session = splitSessions(parsePerfTimeline(lines.join("\n")))[0];
  const rows = durationRows(session);
  assert.equal(rows["shell-boot"], 11576, "inverted window -> no subtraction");
  // Honest note: this case is ALSO covered by netOfWizardDwell's overlap clamp
  // (a negative overlap subtracts nothing), so deleting the guard in
  // wizardDwellWindow leaves this test green — verified by mutation. The test
  // pins the OBSERVABLE behaviour, not the guard's existence.
});

test("W12: an inverted fallback pair names BOTH origins, so the reader can find the line", () => {
  // pairEventsOf must not name only module-load on a pair that may have used
  // startupFlow-enter — that sends the reader to the wrong line on exactly the
  // sessions where the fallback applied.
  const warm = syntheticWarmSession();
  const painted = warm.find((e) => e.domain === "shell" && e.event === "UI-PAINTED");
  const ml = warm.find((e) => e.domain === "shell" && e.event === "module-load");
  const inverted = warm.map((e) => (e === ml ? { ...e, offsetMs: painted.offsetMs + 10_500 } : e));
  const judged = judgeSession(inverted);
  const row = judged.rows.find((r) => r.component === "ui-ready");
  assert.equal(row?.verdict, "misordered");
  assert.match(row?.missing ?? "", /startupFlow-enter/, "names the origin a wizard session uses");
  assert.match(row?.missing ?? "", /module-load/, "and the origin a wizard-less session uses");
});

// ---------------------------------------------------------------------------
// SD-PERF-③: the two cold starts are TWO measurements, not one
//
// The owner hand-timed two different spans on the same machine and the gate
// reported one row for both:
//
//   有数据冷启动 15.04s  「正在准备工作环境」 → 对话界面          = ui-ready
//   无数据冷启动   18s   点「下一步」      → 自定义模型配置页    = wizard-ui-ready
//
// The fix has three load-bearing parts, each pinned below: UI-PAINTED carries
// WHICH screen it landed on; ui-ready only accepts the workspace; the
// wizard row exists and measures from the CLICK, not from the wizard opening.
// Every fixture here is the real 2026-12-14 no-user-data launch with its
// click stamp added (the archived log predates that stamp), so the numbers
// are the measured ones.

function noUserDataLines({ screen = "setup", click = true } = {}) {
  const lines = [
    "2026-12-14T09:53:52.087Z [perf] module-load elapsed=0ms",
    "2026-12-14T09:53:52.515Z [perf] wizard-mode-enter elapsed=432ms",
    // The click on 「下一步」 — main.ts stamps it at the TOP of the confirm
    // handler, before probing and creating the data directory.
    ...(click ? ["2026-12-14T09:54:03.018Z [perf] wizard-next-click elapsed=10936ms dataDir=D:/tmp"] : []),
    "2026-12-14T09:54:03.020Z [perf] startupFlow-enter elapsed=10938ms",
    "2026-12-14T09:54:03.323Z [perf] bootstrapPackaged-enter elapsed=11241ms provisioning=true",
    "2026-12-14T09:54:03.324Z [perf] bootstrap enter +1ms",
    "2026-12-14T09:54:03.329Z [perf] bootstrap unpack-enter +6ms",
    "2026-12-14T09:54:05.298Z [perf] bootstrap unpack-done +1975ms self=1969ms",
    "2026-12-14T09:54:03.658Z [perf] stack-spawned elapsed=11576ms pid=18856",
    "2026-12-14T09:54:03.952Z [stack:err] [SD-PERF] stack script-enter +0ms",
    "[SD-PERF] stack runner-spawn +8ms",
    "2026-12-14T09:54:04.180Z [stack:err] [SD-PERF] stack runner-healthy +229ms",
    "[SD-PERF] stack memory-graph-spawn +229ms",
    "[SD-PERF] stack evolve-spawn +236ms",
    "2026-12-14T09:54:04.201Z [stack:err] [SD-PERF] stack api-spawn +250ms",
    "2026-12-14T09:54:06.535Z [stack:err] [SD-PERF] jw spawn-jw-app +1687ms self=5ms pid=67073",
    "2026-12-14T09:54:13.266Z [perf] HEALTH-200 elapsed=21184ms url=http://127.0.0.1:4410/api/health",
    "2026-12-14T09:54:07.038Z [stack:err] [SD-PERF] stack memory-graph-healthy +3087ms",
    "2026-12-14T09:54:07.039Z [stack:err] [SD-PERF] stack evolve-healthy +3088ms",
    "2026-12-14T09:54:14.403Z [stack:err] [SD-PERF] jw IS-UP +9555ms loopTotal=7866ms probe#32",
    "2026-12-14T09:54:28.559Z [perf] AGENT-READY elapsed=36477ms watchAttempts=35",
    "2026-12-14T09:54:15.482Z [perf] loadUi-loadURL elapsed=23400ms ui=http://127.0.0.1:4310",
    `2026-12-14T09:54:21.501Z [perf] UI-PAINTED elapsed=29419ms${screen ? ` screen=${screen}` : ""}`,
    "2026-12-14T09:54:29.815Z [warmup] first-chat /api/mcp/sources/reload -> 200",
  ];
  return lines;
}

function noUserDataSession(opts) {
  return splitSessions(parsePerfTimeline(noUserDataLines(opts).join("\n")))[0];
}

test("SD-PERF-③: the no-user-data cold start measures 「正在准备工作环境」 → model-config page (B 口径 2026-12-16)", () => {
  const rows = durationRows(noUserDataSession());
  // [用户口径 B] 起点 startupFlow-enter（「正在准备工作环境」加载页出现），
  // 不再用 wizard-next-click（点「下一步」）。29419 - 10938 = 18481ms。
  assert.equal(rows["wizard-ui-ready"], 18481, "startupFlow-enter → UI-PAINTED(screen=setup)");
  // And the row a reader compares against the WITH-data figure must NOT
  // report this launch: it painted `setup`, not the workspace.
  assert.equal(rows["ui-ready"], null, "a no-data launch does not report under the with-data row");
});

test("SD-PERF-③: the with-data cold start measures 「正在准备工作环境」 → workspace", () => {
  // Same log shape, but a launch that already has user data: no wizard, and
  // the paint lands on the workspace.
  const lines = [
    "2026-12-14T09:53:52.087Z [perf] module-load elapsed=0ms",
    "2026-12-14T09:53:52.515Z [perf] startupFlow-enter elapsed=432ms",
    "2026-12-14T09:53:52.700Z [perf] bootstrapPackaged-enter elapsed=615ms provisioning=true",
    "2026-12-14T09:53:53.658Z [perf] stack-spawned elapsed=1572ms pid=18856",
    "2026-12-14T09:54:01.482Z [perf] loadUi-loadURL elapsed=9395ms ui=http://127.0.0.1:4310",
    "2026-12-14T09:54:07.482Z [perf] UI-PAINTED elapsed=15395ms screen=ready",
  ];
  const rows = durationRows(splitSessions(parsePerfTimeline(lines.join("\n")))[0]);
  // 15395 - 432 = 14963ms against the owner's 15.04s.
  assert.equal(rows["ui-ready"], 14963, "startupFlow-enter → UI-PAINTED(screen=ready)");
  assert.equal(rows["wizard-ui-ready"], null, "a launch with data never clicked 「下一步」");
});

test("SD-PERF-③: the screen label decides which row a launch files under", () => {
  // The same log with the label flipped is the whole mechanism: without it
  // one row reported whichever launch happened to occur, so an 18s no-data
  // launch was filed as a 15.04s with-data measurement.
  //
  // Note the two rows do NOT report the same number even on the same log, and
  // that is correct: ui-ready's origin is startupFlow-enter (W12's
  // fromFallback, which excludes the wizard think-time), while
  // wizard-ui-ready's origin is the click — two real, different spans, each
  // answering its own question. What the label decides is WHICH row files.
  const asSetup = durationRows(noUserDataSession({ screen: "setup" }));
  const asReady = durationRows(noUserDataSession({ screen: "ready" }));
  assert.equal(asSetup["wizard-ui-ready"], 18481, "startupFlow-enter → UI-PAINTED(screen=setup)");
  assert.equal(asSetup["ui-ready"], null, "nothing filed under the with-data row");
  assert.equal(asReady["wizard-ui-ready"], null, "nothing filed under the no-data row");
  // 29419 - 10938: same startupFlow-enter origin — ③ and ④ share the origin,
  // the screen label alone decides which row files.
  assert.equal(asReady["ui-ready"], 18481, "the with-data row files this launch instead");
});

test("SD-PERF-③: a screen mismatch is notApplicable, never a hang", () => {
  // A healthy launch that simply did not reach the screen this row measures
  // must not read as "the interface never painted". This is the W25 shape in
  // the opposite direction: a gate that cannot tell "did not apply" from
  // "stalled" reds every healthy run.
  //
  // [SD-PERF-③④] The row is `notApplicable` at the parser level, and the
  // launch-window filter then drops it from the judged rows: a row about the
  // OTHER launch kind's screen describes nothing inside this launch's window
  // (owner 2026-12-15, 拍板 A).
  const session = noUserDataSession({ screen: "setup" });
  const parsed = componentDurations(session).find((r) => r.component === "ui-ready");
  assert.equal(parsed?.notApplicable, true, "parser: the row never applied to this launch");
  assert.match(parsed?.missing ?? "", /screen=setup/, "names the screen that WAS painted");
  assert.match(parsed?.missing ?? "", /screen=ready/, "and the one this row measures");
  const judged = judgeSession(session);
  assert.equal(judged.rows.find((r) => r.component === "ui-ready"), undefined,
    "judge: a notApplicable row outside the window is dropped, never shown and never a hang");
  assert.equal(judged.summary.hang, 0, "a healthy no-data launch is not a hang");
  assert.equal(exitCode([judged]), 0);
});

test("SD-PERF-③: a launch that never painted still hangs (the exemption is not a loophole)", () => {
  // The exemption keys on the WRONG screen being painted. A launch that
  // painted NOTHING must still be red — the interface never appeared.
  const lines = noUserDataLines().filter((l) => !l.includes("UI-PAINTED"));
  const judged = judgeSession(splitSessions(parsePerfTimeline(lines.join("\n")))[0]);
  const uiRow = judged.rows.find((r) => r.component === "ui-ready");
  assert.equal(uiRow.verdict, "hang", "no paint at all is a hang on both rows");
  assert.match(uiRow.missing ?? "", /UI-PAINTED/);
  const wizardRow = judged.rows.find((r) => r.component === "wizard-ui-ready");
  assert.equal(wizardRow.verdict, "hang", "the click happened and the page never appeared");
  assert.equal(judged.summary.hang, 2, "two rows, two different launches, both red");
});

test("SD-PERF-③: the no-data row measures from startupFlow-enter, no click stamp needed (B 口径)", () => {
  // [用户口径 B 2026-12-16] ③ 起点 = startupFlow-enter（「正在准备工作环境」加载页
  // 出现），不再依赖 wizard-next-click（点「下一步」）。因此：
  //   - 日志缺 click 打点照样能测（起点是 startupFlow-enter）；
  //   - 但有数据启动画的是 ready 屏，由 toScreen 给 notApplicable，不是 ③。
  const noClick = judgeSession(noUserDataSession({ click: false }));
  const row = noClick.rows.find((r) => r.component === "wizard-ui-ready");
  assert.equal(row?.verdict, "ok", "the row no longer depends on the click stamp");
  assert.equal(row?.durationMs, 18481, "still 29419 - 10938");

  // A launch that painted the workspace and never a setup screen: ③ is
  // notApplicable (wrong screen painted), not a hang.
  const withData = judgeSession(splitSessions(parsePerfTimeline([
    "2026-12-14T09:53:52.087Z [perf] module-load elapsed=0ms",
    "2026-12-14T09:53:52.515Z [perf] startupFlow-enter elapsed=432ms",
    "2026-12-14T09:53:52.700Z [perf] bootstrapPackaged-enter elapsed=615ms provisioning=true",
    "2026-12-14T09:53:53.658Z [perf] stack-spawned elapsed=1572ms pid=18856",
    "2026-12-14T09:54:01.482Z [perf] loadUi-loadURL elapsed=9395ms ui=http://127.0.0.1:4310",
    "2026-12-14T09:54:07.482Z [perf] UI-PAINTED elapsed=15395ms screen=ready",
  ].join("\n")))[0]);
  const row2 = withData.rows.find((r) => r.component === "wizard-ui-ready");
  assert.equal(row2, undefined, "a launch with data drops ③ (notApplicable outside the window)");
});

test("SD-PERF-③④: only components wholly inside the launch window are judged", () => {
  // Owner's rule (2026-12-15, 拍板 A): 「冷启动，热启动都知道打点位置了，就把打点
  // 之间的小指标取出来，其他外面的指标忽略」 — a component is kept only when
  // BOTH its start and its end lie inside the hand-timed window:
  //   ③ wizard-next-click → UI-PAINTED(screen=setup)
  //   ④ startupFlow-enter → UI-PAINTED(screen=ready)
  // A pair crossing either boundary is dropped whole (not trimmed), and a row
  // that never applied to this launch kind is dropped too. The parser still
  // reports the full table (older consumers + parser tests read it); the
  // judge is where the window is applied.
  // ③ fixture: window = 12-14T09:54:03.018Z (click) .. 09:54:21.501Z (paint).
  // Every launch row whose endpoints both lie inside is kept, plus the
  // window's own row; the boundary-crossers are gone.
  const judgedFirst = judgeSession(noUserDataSession());
  const firstComponents = judgedFirst.rows.map((r) => r.component);
  // in-window in THIS fixture: unpack (3.329→5.298), runner-ready, memory-graph-ready,
  // evolve-ready, api-ready (4.201→13.266), jw-ready (6.535→14.403), shell-ui, wizard-ui-ready
  for (const c of ["runner-ready", "api-ready", "memory-graph-ready", "evolve-ready", "shell-ui", "wizard-ui-ready"]) {
    assert.ok(firstComponents.includes(c), `③ keeps ${c} (inside the window)`);
  }
  // outside in this fixture: shell-boot starts before the click, agent-ready
  // ends after the paint, warmup-done after the paint, ui-ready never applied
  for (const c of ["shell-boot", "agent-ready", "warmup-done", "ui-ready"]) {
    assert.ok(!firstComponents.includes(c), `③ drops ${c} (crosses the window or never applied)`);
  }
  // ④ fixture: window = 12-14T09:53:52.515Z (startupFlow-enter) .. 09:54:07.482Z (paint)
  const warmLines = [
    "2026-12-14T09:53:52.087Z [perf] module-load elapsed=0ms",
    "2026-12-14T09:53:52.515Z [perf] startupFlow-enter elapsed=432ms",
    "2026-12-14T09:53:52.700Z [perf] bootstrapPackaged-enter elapsed=615ms provisioning=true",
    "2026-12-14T09:53:53.658Z [perf] stack-spawned elapsed=1572ms pid=18856",
    "2026-12-14T09:54:01.482Z [perf] loadUi-loadURL elapsed=9395ms ui=http://127.0.0.1:4310",
    "2026-12-14T09:54:07.482Z [perf] UI-PAINTED elapsed=15395ms screen=ready",
  ];
  const warmSession = splitSessions(parsePerfTimeline(warmLines.join("\n")))[0];
  const warm = judgeSession(warmSession).rows.map((r) => r.component);
  assert.ok(warm.includes("ui-ready"), "④ keeps ui-ready (the window itself)");
  assert.ok(warm.includes("shell-ui"), "④ keeps shell-ui (loadUi-loadURL → paint, both inside)");
  assert.ok(!warm.includes("shell-boot"), "④ drops shell-boot (starts before startupFlow-enter)");
  assert.ok(!warm.includes("wizard-ui-ready"), "④ drops wizard-ui-ready (never applied — the wizard was not run)");
  // A boundary-crossing component is dropped even when its span overlaps the
  // window heavily: shell-boot starts before the window, agent-ready ends after.
  const parsed = componentDurations(noUserDataSession());
  for (const c of ["shell-boot", "agent-ready", "warmup-done", "ui-ready"]) {
    const row = parsed.find((r) => r.component === c);
    assert.ok(row, `parser still reports ${c}`);
    assert.equal(row.outsideWindow, true, `${c} is outside the ③ window`);
  }
  for (const c of ["runner-ready", "api-ready", "memory-graph-ready", "evolve-ready", "shell-ui", "wizard-ui-ready"]) {
    assert.notEqual(parsed.find((r) => r.component === c)?.outsideWindow, true, `${c} lies inside the ③ window`);
  }
});

// --- Issue #2646: the harness must settle sidecars before killing, while the
// gate's missing-pair HANG contract stays unchanged. These fixtures pin both
// halves of that boundary: a truncated round (spawn without *-healthy) is
// still red, healthy markers inside the launch window are measured, and
// healthy markers landing after the paint stay dropped as outside-window.
test("sidecar healthy markers: in-window is measured, post-paint is dropped, missing healthy stays HANG", () => {
  const sidecars = ["memory-graph-ready", "evolve-ready"];
  const healthyMarkers = ["memory-graph-healthy", "evolve-healthy"];
  const hangOnly = { hangOnly: true };

  // 1. The healthy log (as the fixed harness produces before the kill): both
  //    sidecar pairs are complete and inside the ③ launch window -> measured.
  const healthyJudged = judgeSession(noUserDataSession(), undefined, hangOnly);
  for (const component of sidecars) {
    const row = healthyJudged.rows.find((r) => r.component === component);
    assert.equal(row?.verdict, "ok", `${component}: complete in-window pair is measured ok`);
    assert.ok(row?.durationMs !== null && row?.durationMs !== undefined,
      `${component}: keeps its measured duration`);
  }
  assert.equal(healthyJudged.summary.hang, 0);
  assert.equal(exitCode([healthyJudged]), 0);

  // 2. Healthy markers emitted AFTER UI-PAINTED (the race the harness must
  //    prevent): the parser flags them outsideWindow and the judge drops the
  //    ok rows rather than misreporting them as in-window measurements.
  const afterPaintLines = noUserDataLines().map((line) => {
    if (line.includes("memory-graph-healthy")) return line.replace(/^[^ ]+/, "2026-12-14T09:54:21.700Z");
    if (line.includes("evolve-healthy")) return line.replace(/^[^ ]+/, "2026-12-14T09:54:21.710Z");
    return line;
  });
  const afterPaintSession = splitSessions(parsePerfTimeline(afterPaintLines.join("\n")))[0];
  const parsedAfter = componentDurations(afterPaintSession);
  for (const component of sidecars) {
    const row = parsedAfter.find((r) => r.component === component);
    assert.equal(row?.outsideWindow, true, `${component}: pair ending after paint is outsideWindow`);
  }
  const afterPaintJudged = judgeSession(afterPaintSession, undefined, hangOnly);
  for (const component of sidecars) {
    assert.equal(afterPaintJudged.rows.find((r) => r.component === component), undefined,
      `${component}: outside-window ok row is dropped, not reported as an in-window measurement`);
  }
  assert.equal(afterPaintJudged.summary.hang, 0);
  assert.equal(exitCode([afterPaintJudged]), 0);

  // 3. The truncated round the old harness produced (spawn, no *-healthy):
  //    the gate must still exit 1 with a real HANG on both rows. The fix is
  //    the harness settle, never a verdict-layer exemption for missing `to`.
  const truncatedLines = noUserDataLines().filter((line) =>
    !healthyMarkers.some((marker) => line.includes(marker)));
  const truncatedSession = splitSessions(parsePerfTimeline(truncatedLines.join("\n")))[0];
  const truncatedJudged = judgeSession(truncatedSession, undefined, hangOnly);
  for (const [component, marker] of [["memory-graph-ready", "memory-graph-healthy"], ["evolve-ready", "evolve-healthy"]]) {
    const row = truncatedJudged.rows.find((r) => r.component === component);
    assert.equal(row?.verdict, "hang", `${component}: missing ${marker} is a real HANG`);
    assert.match(row?.missing ?? "", new RegExp(marker),
      `${component}: the hang names the missing ${marker} marker`);
  }
  assert.equal(truncatedJudged.summary.hang, 2, "both truncated sidecars are red");
  assert.equal(exitCode([truncatedJudged]), 1, "the gate exits 1 on the truncated round");
});

test("SD-PERF-③: an unlabelled UI-PAINTED is still reported, and says it was not attributed", () => {
  // 14 days of archived artifacts predate the screen= label, and the history
  // chain reads them. Refusing them would blank every historical ③/④, so the
  // span is kept — but the row says the end point was never confirmed, because
  // a reader comparing it against a hand-timed figure needs to know that.
  const rows = componentDurations(noUserDataSession({ screen: "" }));
  const row = rows.find((r) => r.component === "ui-ready");
  // 29419 - 10938, the startupFlow-enter origin (see the label test above).
  assert.equal(row.durationMs, 18481, "the archived span is still read");
  assert.equal(row.unlabelled, true, "and flagged");
  const judged = judgeSession(noUserDataSession({ screen: "" }));
  const jRow = judged.rows.find((r) => r.component === "ui-ready");
  assert.equal(jRow.unlabelled, true, "the flag survives into the verdict row");
  assert.match(jRow.note ?? "", /carries no screen= label/);
  assert.match(jRow.note ?? "", /screen=ready/, "names the screen the row was supposed to end on");
});

test("SD-PERF-③: parsePerfLine reads the screen label off UI-PAINTED only", () => {
  const labelled = parsePerfLine("2026-12-14T09:54:21.501Z [perf] UI-PAINTED elapsed=29419ms screen=setup", null);
  assert.equal(labelled.screen, "setup");
  const bare = parsePerfLine("2026-12-14T09:54:21.501Z [perf] UI-PAINTED elapsed=29419ms", null);
  assert.equal(bare.screen, null, "an older line carries no label");
  // Only UI-PAINTED carries one: a screen= on any other line must not be
  // read as a paint, or a pair could file a launch under the wrong row.
  const other = parsePerfLine("2026-12-14T09:54:03.018Z [perf] wizard-next-click elapsed=10936ms screen=setup", null);
  assert.equal(other.screen, undefined, "no screen field on a non-paint line");
});

test("SD-PERF-③: the wizard click stamp cannot forge a second perf line", () => {
  // main.ts interpolates the renderer-supplied dataDir into the perf line. A
  // value carrying a newline would let the renderer write a second `[perf]`
  // line — the exact shape the `screen` whitelist on sd-shell:ui-painted
  // refuses. Pin the sanitiser at the source.
  const src = readFileSync(join(here, "..", "src", "main.ts"), "utf8");
  assert.match(
    src,
    /SD_PERF\("wizard-next-click", `dataDir=\$\{clean\.replace\(\/\[\\r\\n\]\+\/g, " "\)\.slice\(0, 260\)\}`\)/,
    "the path is newline-stripped and length-capped before it reaches the log",
  );
  // and the screen value is whitelisted, not interpolated verbatim.
  assert.match(
    src,
    /const which = screen === "setup" \|\| screen === "ready" \? screen : "unknown";/,
    "the screen is whitelisted to the two usable boot states",
  );
});

test("SD-PERF-③: the screen label reaches the log from the renderer", () => {
  // The whole mechanism stands on three hops; a break in any one silently
  // restores the old behaviour (one row, whichever launch occurred), which no
  // timing test can see. Pin all three at the source.
  const src = readFileSync(join(here, "..", "src", "main.ts"), "utf8");
  const preload = readFileSync(join(here, "..", "src", "preload.ts"), "utf8");
  assert.match(src, /SD_PERF\("UI-PAINTED", `screen=\$\{which\}`\)/, "main.ts writes the label");
  assert.match(preload, /reportUiPainted: \(screen\?: "setup" \| "ready"\)/, "preload forwards it");
  // The renderer is where the two screens are actually known.
  const app = readFileSync(join(here, "..", "..", "apps", "desktop", "src", "App.tsx"), "utf8");
  assert.match(app, /const painted: "setup" \| "ready" = boot;/, "App.tsx pins the narrowed boot state");
  assert.match(app, /reportUiPainted\(painted\)/, "and reports that, not the outer binding");
  // offline is deliberately NOT a paint: the boot page a gate must refuse to
  // call a launch is not a screen the user could have timed.
  assert.doesNotMatch(app, /reportUiPainted\(boot\)/, "the rAF closures must never re-read the outer boot");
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
  // [SD-PERF-③④] 20 = the 18 measured/designed components plus first-chat-e2e
  // (the end-to-end window the disjoint partition reconciles against) plus
  // ui-ready (the launch a user perceives, added by the endpoint work) plus
  // first-chat-app (⑤'s headline row: the window minus the model segment),
  // MINUS the launch rows outside the launch window (shell-boot, jw-ready,
  // agent-ready, warmup-done — owner 2026-12-15, 拍板 A). The parser still
  // reports every row; the judge keeps only rows inside the window.
  assert.equal(judged.summary.ok, 20);
  // The derived row must carry the split it was computed from, or a report
  // can print an app-time number with no way to show what it removed.
  const app = judged.rows.find((r) => r.component === "first-chat-app");
  assert.ok(app, "first-chat-app must be a JUDGED row, not a parser-only artifact");
  assert.equal(app.durationMs, 9000, "window 12000ms minus the fixture's 3000ms model segment");
  assert.equal(app.modelMs, 3000);
  assert.equal(app.modelCalls, 1);
  assert.equal(app.windowMs, 12000);
  assert.equal(app.modelRemoved, true);
  assert.equal(app.windowMs, app.modelMs + app.durationMs, "window === model + app, by construction");
});

test("judgeSession judges warm sessions with the warm table", () => {
  const judged = judgeSession(syntheticWarmSession());
  assert.equal(judged.kind, "warm");
  assert.equal(judged.summary.hang, 0);
  assert.equal(judged.summary.regression, 0);
  // [SD-PERF-③④] 19 = the warm table's 20 rows minus warmup-done, whose pair
  // ends at 12:10:37.236 — AFTER the window's UI-PAINTED at 12:10:37.155, so
  // it is outside the launch window (owner 2026-12-15, 拍板 A). The parser
  // still reports every row; the judge keeps only rows inside the window.
  assert.equal(judged.summary.ok, 19);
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
  // cascade must still paint ONE red.
  //
  // A jw stall does NOT take the interface down with it: main.ts calls
  // `void loadUi(...)` and `watchAgentReady(...)` back to back inside the
  // same `if (healthy && !quitConfirmed)`, so the UI still navigates and
  // the renderer still reports UI-PAINTED. Filtering loadUi-loadURL out
  // here would manufacture a failure the code cannot produce and would
  // assert a cascade that does not exist.
  const warm = syntheticWarmSession();
  const filtered = warm.filter(
    (e) =>
      !(
        (e.domain === "jw" && e.event === "IS-UP") ||
        (e.domain === "shell" && e.event === "AGENT-READY") ||
        (e.domain === "warmup" && e.event === "warmup-first-chat")
      ),
  );
  const judged = judgeSession(filtered, undefined, { hangOnly: true });
  assert.equal(judged.summary.hang, 1, "the absolute hang line must still fail on a CI machine");
  assert.equal(judged.summary.blocked, 2, "subordination is mode-independent");
  assert.equal(exitCode([judged]), 1);
  // The interface rows are untouched by a jw stall — a cluster that never
  // came up is not an interface that never painted.
  assert.equal(judged.rows.find((r) => r.component === "ui-ready").verdict, "ok");
  assert.equal(judged.rows.find((r) => r.component === "shell-ui").verdict, "ok");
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
  // 1, not 2: the feature-off sidecar is the only judged skipped row.
  // wizard-ui-ready is notApplicable on this wizard-less fixture and the
  // launch-window filter drops it (owner 2026-12-15, 拍板 A) — a row about a
  // launch the fixture never performed describes nothing inside its window.
  // The notApplicable flag itself is still pinned at the parser level below
  // so a regression in `missing()` cannot hide behind the filter.
  assert.equal(judged.summary.skipped, 1, "memory-graph (feature off) only");
  assert.equal(judged.rows.find((r) => r.component === "wizard-ui-ready"), undefined,
    "wizard-ui-ready (never applied) is dropped from the judged rows");
  const parsedWizard = componentDurations(withSkippedMarker).find((r) => r.component === "wizard-ui-ready");
  assert.equal(parsedWizard?.notApplicable, true, "the parser still reports why the wizard row does not apply");
  assert.match(parsedWizard?.missing ?? "", /did not go through the first-run wizard/);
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
  // 1 = evolve (feature off) only: wizard-ui-ready is notApplicable on this
  // wizard-less fixture and the launch-window filter drops it (owner
  // 2026-12-15, 拍板 A).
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
  // 1, and it is wizard-ui-ready — a row that cannot exist on this fixture
  // because it never ran the first-run wizard. The point of the assertion is
  // that NO row was skipped because of the marker, so the skipped list is
  // checked by identity rather than by count: a future edit that lets the
  // marker skip evolve would show up here as a second entry.
  const skipped = judged.rows.filter((r) => r.verdict === "skipped");
  // The later-chat pair is `notApplicable` on this one-message fixture (⑤b
  // did not apply: no second message). It is a verdict-skipped row with the
  // flag set, NOT an exemption — so the exemption list stays empty.
  const exempt = skipped.filter((r) => !r.notApplicable);
  assert.equal(exempt.length, 0,
    "no judged row is exempted: the marker did not swallow evolve, and wizard-ui-ready (notApplicable) is dropped by the launch-window filter");
  assert.ok(skipped.every((r) => r.notApplicable && r.component.startsWith("later-chat")), `only the later-chat pair may be not-applicable: ${JSON.stringify(skipped.map((r) => r.component))}`);
  assert.equal(judged.rows.find((r) => r.component === "wizard-ui-ready"), undefined);
});

// ---------------------------------------------------------------------------
// verdict: F6 — blockedBy reports the ROOT, not the intermediate hop

test("blockedBy names the transitive root, not the intermediate hop (F6)", () => {
  // jw stalls -> agent-ready blocked by jw -> warmup-done blocked by
  // agent-ready (intermediate). The on-call reads blockedBy to find the
  // cause: it must say jw-ready (the root), not agent-ready (an
  // implementation detail).
  //
  // The interface rows are deliberately NOT part of this cascade any more.
  // main.ts:1099-1100 calls loadUi and watchAgentReady back to back and
  // neither waits for the other, so a jw stall does not stop the UI from
  // loading or painting: loadUi-loadURL and UI-PAINTED still arrive. The old
  // fixture filtered loadUi-loadURL out to manufacture a cascade that the
  // code cannot produce; now the filter only removes what a jw stall really
  // removes, and the UI rows are asserted HEALTHY — which is the point: a
  // cluster stall must not paint the interface red.
  const warm = syntheticWarmSession();
  const filtered = warm.filter(
    (e) =>
      !(
        (e.domain === "jw" && e.event === "IS-UP") ||
        (e.domain === "shell" && e.event === "AGENT-READY") ||
        (e.domain === "warmup" && e.event === "warmup-first-chat")
      ),
  );
  const judged = judgeSession(filtered);
  const agentRow = judged.rows.find((r) => r.component === "agent-ready");
  assert.equal(agentRow.verdict, "blocked");
  assert.equal(agentRow.blockedBy, "jw-ready", "the ROOT cause, not the intermediate hop");
  const warmupRow = judged.rows.find((r) => r.component === "warmup-done");
  assert.equal(warmupRow.verdict, "blocked");
  assert.equal(warmupRow.blockedBy, "jw-ready", "the ROOT cause, not the intermediate agent-ready hop");
  // the interface is unaffected by a cluster stall
  for (const component of ["ui-ready", "shell-ui"]) {
    const row = judged.rows.find((r) => r.component === component);
    assert.equal(row.verdict, "ok", `${component}: a jw stall does not stop the UI from painting`);
    assert.ok(row.durationMs !== null, `${component}: measured, not missing`);
  }
  assert.equal(judged.summary.hang, 1, "one root hang, never several");
});

test("the walk never crosses a HEALTHY hop: agent-ready-root shape (F12)", () => {
  // jw comes UP fine, but AGENT-READY never fires (the shell's own watch
  // stalled). The old walk went to the chain's end unconditionally, so
  // warmup-done said "blocked by jw-ready" — naming a component that measured
  // ok, while the real stall (agent-ready) hid among several rows. The fixed
  // walk stops at the first hop that is not itself a missing-pair hang:
  // blockedBy must say agent-ready here.
  const warm = syntheticWarmSession();
  const filtered = warm.filter(
    (e) =>
      !(
        (e.domain === "shell" && e.event === "AGENT-READY") ||
        (e.domain === "warmup" && e.event === "warmup-first-chat")
      ),
  );
  const judged = judgeSession(filtered);
  const jwRow = judged.rows.find((r) => r.component === "jw-ready");
  assert.equal(jwRow.verdict, "ok", "precondition: jw is healthy in this shape");
  const warmupRow = judged.rows.find((r) => r.component === "warmup-done");
  assert.equal(warmupRow.verdict, "blocked");
  assert.equal(warmupRow.blockedBy, "agent-ready", "the walk stops at the healthy jw hop and names the real stall");
  assert.equal(judged.summary.hang, 1, "agent-ready is the only hang");
});

test("a UI that never paints is ONE red, not two (shell-ui is subordinate to ui-ready)", () => {
  // Both launch rows END on UI-PAINTED, so "the interface never painted" is
  // one cause with two rows. ui-ready owns the root (its FROM, module-load,
  // always exists); shell-ui — the render cost inside that window — reports
  // blocked by it, so the on-call reads one red instead of two identical ones.
  const warm = syntheticWarmSession();
  const filtered = warm.filter((e) => !(e.domain === "shell" && e.event === "UI-PAINTED"));
  const judged = judgeSession(filtered);
  const uiRow = judged.rows.find((r) => r.component === "ui-ready");
  assert.equal(uiRow.verdict, "hang", "the root is a hang: the first real screen never appeared");
  assert.match(uiRow.missing, /UI-PAINTED/);
  const shellUiRow = judged.rows.find((r) => r.component === "shell-ui");
  assert.equal(shellUiRow.verdict, "blocked");
  assert.equal(shellUiRow.blockedBy, "ui-ready");
  assert.equal(judged.summary.hang, 1, "one cause, one red");
  assert.equal(judged.summary.blocked, 1);
});

// ---------------------------------------------------------------------------
// verdict: F13 — concurrent emitters may legally reverse a pair's order

// ---------------------------------------------------------------------------
// verdict: F13 — an inverted pair is jitter below the threshold, a
// contradiction above it
//
// The pair this was written for (AGENT-READY -> loadUi-loadURL) no longer
// exists: shell-ui was re-paired to loadUi-loadURL -> UI-PAINTED, and
// UI-PAINTED necessarily follows loadUi-loadURL by construction, so that
// pair cannot invert. The threshold stays because the defect it guards
// against is one line of pair-table edit away: the old pairing measured
// -10.5s on a real log and the fallback reported it as a green `ok`.
//
// Both tests mutate the PARSED event rather than the log text, because that
// is the shape the defect actually took: two emitters with their own clock
// origins whose offsets disagree with the file order. The parser's beforeIdx
// branch cannot see it (the array order still looks normal), so the sign of
// the duration is the only thing that knows which clock ran backwards.

test("a pair inverted by JITTER is measured, not judged (F13)", () => {
  // Two concurrent emitters drift in the tens of milliseconds — the parser's
  // own comment records 2ms on the green CI run. Either order is a healthy
  // launch, so the row keeps its number and must NOT be a hang.
  const warm = syntheticWarmSession();
  const painted = warm.find((e) => e.domain === "shell" && e.event === "UI-PAINTED");
  const loadUrl = warm.find((e) => e.domain === "shell" && e.event === "loadUi-loadURL");
  assert.ok(painted && loadUrl, "precondition: both pair halves are in the synthetic session");
  const jitter = warm.map((e) =>
    e === loadUrl ? { ...e, offsetMs: painted.offsetMs + 3 } : e,
  );
  const judged = judgeSession(jitter);
  const shellUiRow = judged.rows.find((r) => r.component === "shell-ui");
  assert.equal(shellUiRow.verdict, "ok");
  assert.match(shellUiRow.note ?? "", /out of order/);
  assert.ok(shellUiRow.durationMs !== null, "the measurement is kept");
  // F19b: the reported number must be the ABSOLUTE value — the raw delta is
  // negative (to preceded from) and a text report printing "shell-ui -3ms"
  // reads like an impossible measurement.
  assert.equal(shellUiRow.durationMs, 3, "out-of-order duration is reported as Math.abs");
  assert.equal(judged.summary.hang, 0, "a concurrent-order launch is healthy");
  assert.equal(judged.summary.misordered, 0, "3ms is jitter, not a contradiction");
  assert.equal(exitCode([judged]), 0);
});

test("a pair inverted PAST the threshold is misordered, never a green number", () => {
  // The real magnitude: a real log measured the old shell-ui pair inverted by
  // 10.5 SECONDS, and the fallback printed it as an absolute value on an `ok`
  // row — a number that reads like a slow-but-healthy render and was never
  // judged. Past the threshold the two events cannot both belong to the launch
  // the row claims to measure, so no duration is reported at all.
  const warm = syntheticWarmSession();
  const painted = warm.find((e) => e.domain === "shell" && e.event === "UI-PAINTED");
  const loadUrl = warm.find((e) => e.domain === "shell" && e.event === "loadUi-loadURL");
  const inverted = warm.map((e) =>
    e === loadUrl ? { ...e, offsetMs: painted.offsetMs + 10_500 } : e,
  );
  const judged = judgeSession(inverted);
  const shellUiRow = judged.rows.find((r) => r.component === "shell-ui");
  assert.equal(shellUiRow.verdict, "misordered");
  assert.equal(shellUiRow.durationMs, null, "no duration: reporting one would be reporting fiction");
  // The message has to name BOTH events — an "inverted pair" with no event
  // names sends the reader hunting through the log for a pair they cannot
  // identify. pairEventsOf keeps it from drifting from the pair table.
  assert.match(shellUiRow.missing ?? "", /pair inverted by 10500ms/);
  assert.match(shellUiRow.missing ?? "", /loadUi-loadURL → UI-PAINTED/);
  assert.equal(judged.summary.misordered, 1);
  assert.equal(judged.summary.hang, 0, "nothing stalled — this is not a hang");
  // The gate cannot certify a launch it did not measure: an untrustworthy
  // measurement is not a pass (the same rule the exit-3 case enforces).
  assert.equal(exitCode([judged]), 1);
});

// ---------------------------------------------------------------------------
// verdict: subordination (F4) — one upstream stall paints ONE red

test("a jw stall cascades to blocked rows, not four hangs", () => {
  const warm = syntheticWarmSession();
  // A real jw stall means jw never came up, so AGENT-READY never fired
  // either (the shell watches the agent port jw serves) — filter both,
  // plus the warmup that is issued after AGENT-READY.
  //
  // The interface is deliberately NOT filtered: main.ts calls
  // `void loadUi(endpoints, readToken(dataDir))` and
  // `watchAgentReady(endpoints, dataDir)` back to back inside the same
  // `if (healthy && !quitConfirmed)` block, so a jw stall does not stop
  // the UI from navigating or the renderer from reporting UI-PAINTED.
  // Removing loadUi-loadURL here used to model a failure the code cannot
  // produce — and it asserted that the interface was broken when it is not.
  const filtered = warm.filter(
    (e) =>
      !(
        (e.domain === "jw" && e.event === "IS-UP") ||
        (e.domain === "shell" && e.event === "AGENT-READY") ||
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
  // warmup-done's FROM (AGENT-READY) is absent: blocked by agent-ready,
  // which itself is blocked — one root, two blocked rows, exactly ONE hang
  // for the on-call to read.
  const warmupRow = judged.rows.find((r) => r.component === "warmup-done");
  assert.equal(warmupRow.verdict, "blocked");
  assert.equal(warmupRow.blockedBy, "jw-ready", "the walk reports the ROOT, not the hop (F6)");
  // The two interface rows do not hang off the cluster at all: a jw stall is
  // an agent problem, and painting the interface red would send the on-call
  // looking at the wrong process.
  assert.equal(judged.rows.find((r) => r.component === "ui-ready").verdict, "ok");
  assert.equal(judged.rows.find((r) => r.component === "shell-ui").verdict, "ok");
  assert.equal(judged.summary.hang, 1);
  assert.equal(judged.summary.blocked, 2);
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
  // 9 = the nine first-chat PAIRS, exempted by the no-chat rule. The three
  // derived rows (first-chat-app and the two ⑤b later-chat rows) are
  // `notApplicable` instead — "no window to subtract from" / "no second
  // message" is a fact about the run, not an exemption from judging — and
  // are counted in their own bucket so `skipped` keeps meaning "exempted".
  // wizard-ui-ready (notApplicable on this wizard-less fixture) is dropped by
  // the launch-window filter (owner 2026-12-15, 拍板 A).
  assert.equal(judged.summary.skipped, 9, "the nine first-chat pairs are exempted by the no-chat rule");
  assert.equal(judged.summary.notApplicable, 3, "first-chat-app + the two later-chat rows did not apply");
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
  // 10 = 8 segments + the e2e window + first-chat-app, which has no window to
  // subtract from either (the run never closed, so there is no window end).
  assert.equal(judged.summary.hang, 10, "8 segments + the e2e window + first-chat-app all hang when no close ever lands");
  // first-chat-app's reason must be the MISSING WINDOW, not "no model record":
  // a run that never closed has no window at all, and blaming the model record
  // would send a reader looking at the wrong file.
  const app = judged.rows.find((r) => r.component === "first-chat-app");
  assert.equal(app.verdict, "hang");
  assert.match(app.missing, /first-chat-run-end-mark/);
});

// ---------------------------------------------------------------------------
// parser: shell-ui pairs same-origin events (F5)

test("shell-ui uses loadUi-loadURL (SD_PERF origin), never the legacy loadUi line", () => {
  // The pair must subtract offsets sharing sdPerfT0. loadUi is
  // Date.now()-appStartAt — a different origin — so its absence from the
  // pair is intentional and pinned here (see parse-perf-timeline.mjs).
  const warm = syntheticWarmSession();
  const rows = durationRows(warm);
  // loadUi-loadURL 8607 -> UI-PAINTED 8907 = 300ms (same-origin diff). The
  // 300ms is a synthetic fixture value, not a measurement (see the fixture
  // note): what this test pins is WHICH two lines the pair subtracts.
  assert.equal(rows["shell-ui"], 300);
  // The legacy `loadUi` line (elapsed=8601, different origin) must NOT be a
  // pair half: removing it changes nothing.
  const withoutLegacy = warm.filter((e) => e.event !== "loadUi");
  assert.equal(durationRows(withoutLegacy)["shell-ui"], 300, "the legacy line is not an operand");
  // And there is no silent fallback to it: remove loadUi-loadURL and the
  // pair goes missing rather than re-deriving a biased number from the
  // legacy line plus UI-PAINTED.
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
    const line = budget.sessions.first[component];
    if (!line) continue;
    // A line with NO baselineMs is judged on the hang layer alone (see
    // judgeComponent's no-baseline branch). Its fixture value is synthetic, so
    // there is nothing to pin — but the ABSENCE must be deliberate, so it is
    // asserted to be absent rather than skipped silently.
    if (typeof line.baselineMs !== "number") {
      assert.equal(line.baselineMs, undefined, `${component}: a line with no baseline must omit the key, not carry a placeholder`);
      continue;
    }
    assert.ok(
      Math.abs(line.baselineMs - ms) <= 20,
      `first baseline ${component}: budget ${line.baselineMs} vs measured ${ms}`,
    );
  }
});

test("perf-budget.json warm baselines are exactly the n=2 session means", () => {
  // The two real warm sessions, pair-difference values, hard-pinned:
  // any change to the warm baselines must update these measured rows.
  // (session2, session3) -> mean, per component.
  //
  // shell-ui is deliberately NOT here any more: it used to pair
  // AGENT-READY -> loadUi-loadURL (means 151/68ms) and now pairs
  // loadUi-loadURL -> UI-PAINTED, a different measurement whose real value
  // does not exist yet (UI-PAINTED postdates both logs). Its old baseline was
  // removed rather than carried over, because a baseline that measures a
  // different thing would flag every healthy run as a regression. It re-enters
  // this table once real warm runs supply a measured pair.
  const measured = {
    "shell-boot": [1577, 1516],
    "runner-ready": [214, 426],
    "memory-graph-ready": [640, 653],
    "evolve-ready": [1046, 1034],
    "api-ready": [1660, 1481],
    "jw-ready": [4845, 4782],
    "agent-ready": [8456, 8178],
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
  // and the three components that have no measured baseline yet are pinned as
  // HAVING none — a future edit that invents one (or leaves a stale one from
  // the old pairing) turns this red instead of quietly judging regressions
  // against a number nobody measured. wizard-ui-ready joins them with a
  // stronger reason than the other two: its `from` event (wizard-next-click)
  // did not exist on EITHER log the baselines come from.
  for (const component of ["shell-ui", "ui-ready", "wizard-ui-ready"]) {
    assert.equal(
      budget.sessions.warm[component].baselineMs,
      undefined,
      `${component}: no measured baseline exists yet — it must not carry one`,
    );
    assert.equal(
      budget.sessions.first[component].baselineMs,
      undefined,
      `${component}: no measured baseline exists yet — it must not carry one`,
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
  //
  // A line with NO baseline has no regression line to be above — that is the
  // deliberate shape for a pair whose instrumentation postdates the log the
  // baselines were measured on (ui-ready, and shell-ui since it was re-paired).
  // Such a line is skipped here, and its hangMs must still be a positive
  // number: the ordering check is what caught self-contradictory lines, so
  // dropping it entirely would let a line with neither a baseline nor a real
  // hang ceiling through.
  const budget = JSON.parse(readFileSync(join(here, "..", "scripts", "perf-budget.json"), "utf8"));
  for (const [kind, table] of Object.entries(budget.sessions)) {
    for (const [component, line] of Object.entries(table)) {
      assert.ok(
        typeof line.hangMs === "number" && line.hangMs > 0,
        `${kind}/${component}: hangMs must be a positive number, got ${line.hangMs}`,
      );
      if (typeof line.baselineMs !== "number") continue;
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
  // [SD-PERF-⑤] first-chat-app is the DERIVED headline row (the window minus
  // the model segments). It is neither one of the eight segments nor the
  // window, so it gets its own group — and both of its lines must carry NO
  // baselineMs, because the window's variance is the provider's and the app
  // value has no frozen n>=5 series yet (see the header's (3) and (5)).
  const derivedApp = ["first-chat-app"];
  // [SD-PERF-⑤b] the later-chat rows: the 2nd answered message onward on the
  // same session. Derived from the whole session (window minus model time),
  // hangMs only, in every table — a cancelled retry is not a later chat.
  const laterChat = ["later-chat-e2e", "later-chat-app"];
  const first = budget.sessions.first;
  for (const component of apiDomain) {
    assert.ok(first[component], `${component}: api-domain baseline must stay in the first table`);
  }
  assert.equal(apiDomain.length, 8, "the api domain is eight components — the number the header refers to");
  for (const component of e2eWindow) {
    assert.ok(first[component], `${component}: the end-to-end window baseline must stay in the first table`);
  }
  for (const component of derivedApp) {
    assert.ok(first[component], `${component}: the derived ⑤ headline row must stay in the first table`);
  }
  for (const component of laterChat) {
    assert.ok(first[component], `${component}: the ⑤b later-chat row must stay in the first table`);
    assert.equal(first[component].baselineMs, undefined, `${component}: hangMs only until an n>=5 series exists`);
  }
  // the shell domain is the rest; together they cover the table exactly, so
  // neither list can drift out of sync with the file without this failing.
  const all = Object.keys(first);
  // (4) hang-only lines: a pair whose instrumentation postdates the log, so
  // no measured baseline can exist. They carry hangMs and NO baselineMs, and
  // the header must say so — a reader seeing an empty regression line needs
  // to know it is deliberate, not a half-finished edit.
  //
  // wizard-ui-ready is the third (SD-PERF-③): its `from` is wizard-next-click,
  // an event that did not exist on the 2026-11-24 log at all, and its `to` is
  // the labelled UI-PAINTED. Nothing on that log can produce the pair.
  // [SD-PERF] G1/G3 hyperbot rows: hangMs only, no baselineMs (the embedded
  // runtime postdates the 2026-11-24 log; first real measurement comes with
  // the Hyperbot pack's own smoke runs — P2 定线, not this batch).
  const hyperbotLines = ["hyperbot-ready", "hyperbot-submit", "hyperbot-dispatch"];
  const hangOnlyLines = ["ui-ready", "shell-ui", "wizard-ui-ready", ...hyperbotLines];
  assert.equal(
    all.length, 27,
    "27 first-session components: 9 measured + 8 design segments + 1 window + 1 derived app row + 2 later-chat rows + 3 hang-only launch lines + 3 Hyperbot lines",
  );
  for (const component of all) {
    assert.ok(
      apiDomain.includes(component) || laterChat.includes(component)
        || e2eWindow.includes(component)
        || derivedApp.includes(component)
        || hangOnlyLines.includes(component)
        || /^(shell-boot|unpack|runner-ready|memory-graph-ready|evolve-ready|api-ready|jw-ready|agent-ready|warmup-done)$/.test(component),
      `${component}: not in any declared provenance group — the header's split no longer covers the table`,
    );
  }
  // [SD-PERF-⑤] The window and the derived row must BOTH be baseline-free, and
  // the header must say WHY — the window contains the provider's round trip
  // (its CV was 40.6% across nine real windows) and the app value has no frozen
  // series. A baseline creeping back in here would flag the provider, not the
  // software.
  for (const component of [...e2eWindow, ...derivedApp]) {
    assert.equal(
      first[component].baselineMs, undefined,
      `${component}: must carry NO baselineMs — the model split is why (header (3)/(5))`,
    );
  }
  for (const table of ["first", "warm", "real"]) {
    for (const component of [...e2eWindow, ...derivedApp]) {
      const line = budget.sessions[table][component];
      assert.ok(line, `${table}.${component}: must exist in every table the gates read`);
      assert.equal(
        line.baselineMs, undefined,
        `${table}.${component}: must carry NO baselineMs in any table`,
      );
    }
  }
  assert.match(source, /first-chat-app/, "the header accounts for the derived ⑤ row");
  assert.match(source, /已去除模型|provider|model segment/i, "and says the model segment is what was removed");
  for (const component of hangOnlyLines) {
    assert.ok(first[component], `${component}: hang-only line must stay in the first table`);
    assert.equal(
      first[component].baselineMs, undefined,
      `${component}: a hang-only line must carry NO baselineMs — the header declares it unmeasurable`,
    );
  }
  // the header must declare this third provenance, with the reason.
  assert.match(source, /hangMs line and NO baselineMs/i, "the header declares the hang-only lines");
  assert.match(source, /UI-PAINTED/, "and names the event that postdates the log");
  assert.match(source, /RE-PAIRED/, "and records that shell-ui's old baselines measured a different pair");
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

// ---------------------------------------------------------------------------
// ⑤b (SD-PERF-⑤b): the LATER chats of one launch
//
// The smoke now sends a SECOND message on the same session after the first
// chat has finished. That second turn has its own window (run-enqueue-enter ->
// first-chat-run-end-mark) and its own model request, and it answers a
// different question from ⑤: the first chat pays the one-off costs (skills
// import, cold caches), a later chat does not. The parser cuts the session at
// every run-enqueue-enter so the two never bleed into each other.

/** The first fixture's raw log lines (syntheticFirstSession returns events). */
function firstSessionLines() {
  return syntheticFirstSession().map((e) => e.raw);
}

const LATER_BASE = Date.parse("2026-11-24T12:08:20.000Z");
// `offsetMs` slides the whole window forward, so a SECOND later chat can be
// placed after the first one. Windows must not overlap in time: chatWindows
// cuts by index at each run-enqueue-enter, and interleaved timestamps would
// hand the second window the first one's marks.
const laterIso = (ms, offsetMs = 0) => new Date(LATER_BASE + offsetMs + ms).toISOString();
const laterApi = (ms, component, phase, elapsed = 0, offsetMs = 0) =>
  `${laterIso(ms, offsetMs)} INFO [api] event=sd-perf component=${component} phase=${phase} elapsed=${elapsed}ms`;
const laterModel = (a, z, offsetMs = 0) =>
  "[model-sse-summary] " + JSON.stringify({
    // requestId must be unique per window: modelTimeInWindow de-duplicates by
    // it across the whole session, so two later chats sharing one id would
    // have the second one's model time silently dropped.
    requestId: `fixture-later-model-${offsetMs}`, endpoint: "http://127.0.0.1:16228/v1/chat/completions",
    protocol: "openai-chat-completions", model: "sd-mock", attempts: 1, retries: 0, httpStatus: 200,
    startedAt: laterIso(a, offsetMs), completedAt: laterIso(z, offsetMs), elapsedMs: z - a, timeToFirstByteMs: 100, purpose: "task",
  });

/**
 * One later-chat window, offset from LATER_BASE: enqueue -> build -> model ->
 * terminal mark. `windowMs` is the whole span, `modelMs` the model segment
 * inside it (starting at 800ms), so app-own = windowMs - modelMs.
 */
function laterChatLines(windowMs, modelMs, offsetMs = 0) {
  return [
    laterApi(0, "run-enqueue", "enter", 0, offsetMs),
    laterApi(100, "run-enqueue", "done", 100, offsetMs),
    laterApi(200, "agent-build", "enter", 0, offsetMs),
    laterApi(700, "agent-build", "done", 500, offsetMs),
    laterApi(800, "model-dispatch", "enter", 0, offsetMs),
    laterApi(800, "first-byte", "enter", 0, offsetMs),
    ...(modelMs > 0 ? [
      laterApi(800 + modelMs, "model-dispatch", "done", modelMs, offsetMs),
      laterApi(800 + modelMs, "first-byte", "done", modelMs, offsetMs),
      laterModel(800, 800 + modelMs, offsetMs),
    ] : []),
    // The answered evidence: a later window counts as a chat only when the
    // model produced a completed turn (a cancelled run reaches the mark too,
    // and must not be filed as a later chat).
    laterApi(windowMs - 200, "recording-done", "enter", 0, offsetMs),
    laterApi(windowMs - 100, "recording-done", "done", 100, offsetMs),
    laterApi(windowMs, "first-chat-run-end", "mark", windowMs, offsetMs),
  ];
}

function sessionOf(lines) {
  return splitSessions(parsePerfTimeline(lines.join("\n")))[0];
}

function laterRows(session) {
  const rows = componentDurations(session);
  return {
    e2e: rows.find((r) => r.component === "later-chat-e2e"),
    app: rows.find((r) => r.component === "later-chat-app"),
  };
}

test("⑤b: a session with no second message reports both later-chat rows not applicable", () => {
  const { e2e, app } = laterRows(syntheticFirstSession());
  assert.equal(e2e.notApplicable, true, "no second run-enqueue-enter -> ⑤b does not apply");
  assert.equal(app.notApplicable, true);
  assert.equal(e2e.durationMs, null, "not applicable is not a zero");
  assert.match(e2e.missing, /no second run-enqueue-enter/);
});

test("⑤b: the first-chat rows are unchanged when a later chat is appended", () => {
  const only = durationRows(syntheticFirstSession());
  const both = durationRows(sessionOf([...firstSessionLines(), ...laterChatLines(7000, 4000)]));
  for (const c of ["first-chat-e2e", "first-chat-app", "run-enqueue", "agent-build", "first-byte", "skills-import"]) {
    assert.equal(both[c], only[c], `${c} must not move when a later chat exists`);
  }
  assert.equal(both["first-chat-e2e"], 12000);
  assert.equal(both["first-chat-app"], 9000);
});

test("⑤b: the later chat is measured on its own window and its own model request", () => {
  const { e2e, app } = laterRows(sessionOf([...firstSessionLines(), ...laterChatLines(7000, 4000)]));
  assert.equal(e2e.durationMs, 7000, "the second window's wall-clock span");
  assert.equal(app.durationMs, 3000, "window 7000 - model 4000 = the app's own 3000");
  assert.equal(app.modelMs, 4000, "the model record INSIDE the second window, not the first's 3000");
  assert.equal(app.modelCalls, 1);
  assert.deepEqual(app.modelNames, ["sd-mock"]);
  assert.equal(app.windowMs, 7000);
  assert.equal(e2e.notApplicable, undefined);
  assert.equal(app.notApplicable, undefined);
});

test("⑤b: a first chat with no model record is not healed by the later chat's model record", () => {
  // The first window has no [model-sse-summary]; the later window does. A
  // whole-session search would subtract the LATER model segment from the
  // FIRST window and file a number that was never measured.
  const lines = firstSessionLines().filter((l) => !l.includes("[model-sse-summary]"));
  const session = sessionOf([...lines, ...laterChatLines(7000, 4000)]);
  const rows = componentDurations(session);
  const first = rows.find((r) => r.component === "first-chat-app");
  assert.equal(first.notApplicable, true, "first-chat-app stays not applicable");
  assert.equal(first.durationMs, null);
  const { app } = laterRows(session);
  assert.equal(app.durationMs, 3000, "the later chat is still measured");
});

test("⑤b: a later chat opened but never closed is a missing end, and the first chat is untouched", () => {
  const session = sessionOf([
    ...firstSessionLines(),
    laterApi(0, "run-enqueue", "enter"),
    laterApi(100, "agent-build", "enter"),
  ]);
  const { e2e, app } = laterRows(session);
  assert.equal(e2e.durationMs, null);
  assert.equal(e2e.missing, "to event first-chat-run-end-mark (api) not in log — 1 later chat(s) opened but never closed");
  assert.equal(app.missing, e2e.missing);
  assert.ok(!e2e.notApplicable, "an opened window is NOT 'not applicable' — it is a hang the gate must red");
  const first = componentDurations(session).find((r) => r.component === "first-chat-e2e");
  assert.equal(first.durationMs, 12000, "the first chat keeps its number");
});

test("⑤b: two later chats report the WORST app-own time, and the e2e row names the same chat", () => {
  // The second later chat starts 20s after the first so the two windows do
  // not overlap in time (see the offsetMs note above).
  const session = sessionOf([
    ...firstSessionLines(),
    ...laterChatLines(7000, 4000), // app 3000
    ...laterChatLines(5000, 1000, 20000), // app 4000
  ]);
  const { e2e, app } = laterRows(session);
  assert.equal(app.durationMs, 4000, "the larger app-own time wins (the gate reports the worst, not the best)");
  assert.equal(e2e.durationMs, 5000, "the e2e row describes the SAME chat as the app row, never a mix");
  assert.equal(app.modelMs, 1000);
  assert.equal(app.chats.length, 2, "both windows stay visible in the detail");
  assert.deepEqual(app.chats.map((c) => c.appMs), [3000, 4000]);
});

test("⑤b: a closed later window with no model record still reports its e2e span", () => {
  // The e2e span is pure wall-clock between two marks; it is measured the
  // moment the window closes. Only the app row needs the model split — the
  // same rule first-chat-e2e already follows.
  const session = sessionOf([...firstSessionLines(), ...laterChatLines(7000, 0)]);
  const { e2e, app } = laterRows(session);
  assert.equal(e2e.durationMs, 7000, "the span is measured even without a model record");
  assert.equal(e2e.notApplicable, undefined);
  assert.equal(app.notApplicable, true, "the split is not");
  assert.equal(app.durationMs, null);
  assert.deepEqual(app.chats, [{ windowMs: 7000, modelMs: null, appMs: null, modelCalls: 0, modelNames: [] }]);
});

test("⑤b: the first chat's missing segment is not healed by the later chat's same-named event", () => {
  // The first window lacks agent-build-done; the later window has one. A
  // whole-session search would pair the first's enter with the LATER's done
  // and file a 20-second "agent-build" under ⑤.
  const lines = firstSessionLines().filter((l) => !l.includes("component=agent-build phase=done"));
  const session = sessionOf([...lines, ...laterChatLines(7000, 4000)]);
  const ab = componentDurations(session).find((r) => r.component === "agent-build");
  assert.equal(ab.durationMs, null, "the FIRST window's agent-build stays missing");
  assert.match(ab.missing, /agent-build-done/);
});

test("⑤b: a cancelled run followed by an answered one is not a later chat", () => {
  // The real shape: the user cancels, then retries. Both runs reach the
  // terminal mark, but the cancelled one is not a conversation. Counting it
  // as a "later chat" would file a cancelled turn's wall-clock under ⑤b and
  // report it as the app's own time with no model record to subtract.
  const cancelled = [
    laterApi(0, "run-enqueue", "enter"),
    laterApi(100, "run-enqueue", "done", 100),
    laterApi(200, "agent-build", "enter"),
    laterApi(700, "agent-build", "done", 500),
    laterApi(3000, "first-chat-run-end", "mark", 3000), // closed, never answered
  ];
  const session = sessionOf([...firstSessionLines(), ...cancelled, ...laterChatLines(7000, 4000, 10000)]);
  const { e2e, app } = laterRows(session);
  assert.equal(e2e.durationMs, 7000, "only the ANSWERED window is a later chat");
  assert.equal(app.durationMs, 3000);
  assert.equal(app.chats.length, 1, "the cancelled run is not among the later chats");
});

test("⑤b: a session whose only later runs were cancelled reports ⑤b not applicable", () => {
  const cancelled = [
    laterApi(0, "run-enqueue", "enter"),
    laterApi(3000, "first-chat-run-end", "mark", 3000),
  ];
  const session = sessionOf([...firstSessionLines(), ...cancelled]);
  const { e2e, app } = laterRows(session);
  assert.equal(e2e.notApplicable, true, "no answered later chat -> ⑤b does not apply");
  assert.equal(e2e.durationMs, null);
  assert.match(e2e.missing, /without answering/);
  assert.equal(app.notApplicable, true);
});

// ---------------------------------------------------------------------------
// [SD-PERF] G1/G3/G4 Hyperbot rows (2026-12-16)

test("G1/G3: Hyperbot rows exist ONLY when the session proves Hyperbot ran", () => {
  // A JiuwenSwarm session (the synthetic fixtures) has no hyperbot-* stamp at
  // all: the three Hyperbot rows must NOT appear in its durations — not even
  // as notApplicable noise. Old log / source mode / JiuwenSwarm = same shape.
  const jiuwen = componentDurations(syntheticFirstSession());
  for (const c of ["hyperbot-ready", "hyperbot-submit", "hyperbot-dispatch"]) {
    assert.equal(jiuwen.find((r) => r.component === c), undefined, `${c} must not be emitted without Hyperbot evidence`);
  }
});

test("G1: a bundled-Hyperbot stack emits hyperbot-ready and we judge the start->ready span", () => {
  const base = syntheticFirstSession();
  const at = base[0]!.atMs;
  const session = [
    ...base,
    { domain: "stack", event: "hyperbot-start", atMs: at + 1000, offsetMs: 1000, raw: "[SD-PERF] stack hyperbot-start +1000ms" },
    { domain: "stack", event: "hyperbot-ready", atMs: at + 9000, offsetMs: 9000, raw: "[SD-PERF] stack hyperbot-ready +9000ms" },
  ];
  const row = componentDurations(session).find((r) => r.component === "hyperbot-ready");
  assert.ok(row, "hyperbot-ready must appear once the stack stamps the runtime");
  assert.equal(row!.durationMs, 8000);
  const judged = judgeSession(session).rows.find((r) => r.component === "hyperbot-ready");
  assert.equal(judged?.verdict, "ok");
  assert.equal(judged?.budget, 160000);
});

test("G1: Worker stage lines stay stack diagnostics while hyperbot-ready remains the judged row", () => {
  const base = syntheticFirstSession();
  const at = base[0]!.atMs;
  const stageLines = [
    `${new Date(at + 1000).toISOString()} [stack] [SD-PERF] stack hyperbot-start +1000ms`,
    `${new Date(at + 1100).toISOString()} [stack] [SD-PERF] stack hyperbot-worker-boot +0ms`,
    `${new Date(at + 4500).toISOString()} [stack] [SD-PERF] stack hyperbot-worker-imports +3144ms deps=3583 pyc_hits=3583 pyc_misses=0 openai_modules=626 openai_hits=626 openai_misses=0`,
    `${new Date(at + 4600).toISOString()} [stack] [SD-PERF] stack hyperbot-worker-runtime-init +3145ms`,
    `${new Date(at + 4700).toISOString()} [stack] [SD-PERF] stack hyperbot-worker-listen +3146ms`,
    `${new Date(at + 4800).toISOString()} [stack:err] [SD-PERF] stack hyperbot-spawn +2000ms`,
    `${new Date(at + 6000).toISOString()} [stack:err] [SD-PERF] stack hyperbot-ready +6000ms`,
  ];
  const events = parsePerfTimeline(stageLines.join("\n"));
  const stageEvents = events.filter((e) => e.domain === "stack" && e.event.startsWith("hyperbot-worker-"));
  assert.deepEqual(stageEvents.map((e) => e.event), [
    "hyperbot-worker-boot", "hyperbot-worker-imports", "hyperbot-worker-runtime-init", "hyperbot-worker-listen",
  ]);
  assert.equal(stageEvents.find((e) => e.event === "hyperbot-worker-imports")?.offsetMs, 3144);
  const bare = parsePerfLine(
    "[SD-PERF] stack hyperbot-worker-imports +3144ms deps=3583 pyc_hits=3583 pyc_misses=0 openai_modules=626 openai_hits=626 openai_misses=0",
    at,
  );
  assert.equal(bare?.event, "hyperbot-worker-imports");
  assert.equal(bare?.atMs, at);

  const session = [...base, ...events];
  const durations = componentDurations(session);
  assert.equal(
    durations.some((r) => r.component.startsWith("hyperbot-worker")),
    false,
    "stage lines are diagnostics inside hyperbot-ready, not a parallel metric family",
  );
  const row = durations.find((r) => r.component === "hyperbot-ready");
  assert.equal(row?.durationMs, 5000);
  const judged = judgeSession(session).rows.find((r) => r.component === "hyperbot-ready");
  assert.equal(judged?.verdict, "ok");
  assert.equal(judged?.budget, 160000);
});

test("G1: a stack hyperbot-skipped marker skips hyperbot-ready instead of hanging", () => {
  const base = syntheticFirstSession();
  const session = [...base, { domain: "stack", event: "hyperbot-skipped", atMs: base[0]!.atMs + 1, offsetMs: 1, raw: "[SD-PERF] stack hyperbot-skipped +1ms feature-off" }];
  const row = componentDurations(session).find((r) => r.component === "hyperbot-ready");
  assert.ok(row, "hyperbot-skipped keeps the row so the exemption is visible");
  assert.equal(row!.durationMs, null);
  const judged = judgeSession(session).rows.find((r) => r.component === "hyperbot-ready");
  assert.equal(judged?.verdict, "skipped");
});

test("G3/G4: gateway mode judges hyperbot-submit and hyperbot-dispatch; fixed mode skips dispatch", () => {
  // The api pairs search the FIRST CHAT's window (index prefix up to
  // first-chat-run-end), so the Hyperbot stamps must be spliced INTO that
  // window, and the fixture's own gateway model lines must be dropped — a
  // fixed-route session never emits them (their absence is the thing the
  // fixed-route mark exempts).
  const base = syntheticFirstSession();
  const dropModelLines = (s: typeof base) => s.filter((e) => !(
    e.domain === "api" && /^(model-dispatch|first-byte|recording-done)-/.test(e.event)
  ));
  const at = (iso: string) => Date.parse(iso);
  const stamp = (ev: string, iso: string) => ({
    domain: "api", event: ev, atMs: at(iso), offsetMs: 0,
    raw: `${iso} INFO [api] event=sd-perf component=${ev.replace(/-[^-]+$/, "")} phase=${ev.slice(ev.lastIndexOf("-") + 1)} elapsed=0ms`,
  });
  const spliceBeforeEnd = (s: typeof base, events: ReturnType<typeof stamp>[]) => {
    const endIdx = s.findIndex((e) => e.domain === "api" && e.event === "first-chat-run-end-mark");
    return [...s.slice(0, endIdx), ...events, ...s.slice(endIdx)];
  };

  const gateway = spliceBeforeEnd(dropModelLines(base), [
    stamp("hyperbot-submit-enter", "2026-11-24T12:07:58.500Z"),
    stamp("hyperbot-submit-done", "2026-11-24T12:07:58.900Z"),
    stamp("model-dispatch-enter", "2026-11-24T12:07:59.400Z"),
  ]);
  const gw = componentDurations(gateway);
  assert.equal(gw.find((r) => r.component === "hyperbot-submit")?.durationMs, 400);
  assert.equal(gw.find((r) => r.component === "hyperbot-dispatch")?.durationMs, 500);

  const fixed = spliceBeforeEnd(dropModelLines(base), [
    stamp("hyperbot-fixed-route-mark", "2026-11-24T12:07:56.501Z"),
    stamp("hyperbot-submit-enter", "2026-11-24T12:07:58.500Z"),
    stamp("hyperbot-submit-done", "2026-11-24T12:07:58.900Z"),
  ]);
  const judged = judgeSession(fixed).rows;
  assert.equal(judged.find((r) => r.component === "hyperbot-submit")?.verdict, "ok");
  assert.equal(judged.find((r) => r.component === "hyperbot-dispatch")?.verdict, "skipped");
  assert.equal(judged.find((r) => r.component === "model-dispatch")?.verdict, "skipped");
  assert.equal(judged.find((r) => r.component === "first-byte")?.verdict, "skipped");
});

test("G4: a fixed-route first chat that reached its terminal mark is ANSWERED, not ended-without-answer", () => {
  // PR #2603 review: the answered evidence used to be the recording-done pair
  // alone. A fixed-route run bypasses the SD gateway, so that pair never
  // appears and a perfectly completed first chat was classed as a run that
  // "ended without an answer" — the api gate then dropped the window and
  // exited 3 on a healthy run. The fixed-route mark is the answered evidence
  // on that route (see windowAnswered).
  const base = syntheticFirstSession();
  const dropModelLines = (s: typeof base) => s.filter((e) => !(
    e.domain === "api" && /^(model-dispatch|first-byte|recording-done)-/.test(e.event)
  ));
  const noModel = dropModelLines(base);
  const endIdx = noModel.findIndex((e) => e.domain === "api" && e.event === "first-chat-run-end-mark");
  const mark = {
    domain: "api", event: "hyperbot-fixed-route-mark", atMs: noModel[endIdx].atMs - 500, offsetMs: 0,
    raw: `${new Date(noModel[endIdx].atMs - 500).toISOString()} INFO [api] event=sd-perf component=hyperbot-fixed-route phase=mark elapsed=0ms`,
  };
  // Drop the gateway model lines (a fixed route never emits them), then
  // insert the route mark inside the window, before its terminal mark.
  const fixed = [...noModel.slice(0, endIdx), mark, ...noModel.slice(endIdx)];
  const acct = firstChatAccounting(fixed);
  assert.equal(acct.answered, true, "a fixed-route first chat that closed must count as answered");
  // The window is measured the same way; only the "answered" evidence differs.
  assert.equal(typeof acct.windowMs, "number");
});

test("G4: a fixed-route LATER chat counts as a later chat (⑤b), not as cancelled", () => {
  // Same rule on ⑤b: laterChatRows() used to require recording-done-done and
  // filed every fixed-route later chat under "cancelled", reporting ⑤b as not
  // applicable on a run that had a second, completed message.
  // In the real agent the route mark is written after the run is enqueued,
  // next to agent-build's enter (hyperbot-agent.ts), so it sits INSIDE the
  // window it belongs to — never before the enqueue that opens the window.
  const fixedLater = [
    laterApi(0, "run-enqueue", "enter"),
    laterApi(50, "hyperbot-fixed-route", "mark"),
    laterApi(100, "run-enqueue", "done", 100),
    laterApi(200, "agent-build", "enter"),
    laterApi(700, "agent-build", "done", 500),
    laterApi(7000, "first-chat-run-end", "mark", 7000), // closed; no recording-done by design
  ];
  // The first chat must answer too, or ⑤b is "no later chat" by another rule.
  const first = firstSessionLines();
  const session = sessionOf([...first, ...fixedLater]);
  const { e2e, app } = laterRows(session);
  assert.equal(e2e.notApplicable, undefined, "a fixed-route later chat must be a later chat");
  assert.equal(e2e.durationMs, 7000, "its whole window is measured from the same marks");
  assert.equal(app.chats.length, 1);
});

// ---------------------------------------------------------------------------
// PR #2603 review (2026-12-18), F11 / F12 — the fixed-route exemption is one
// exact shape, and both readers of the log must agree on where it stops.

test("F11: a fixed-route window with a HALF recording-done pair is NOT answered — same verdict as the api gate", () => {
  // `record()` writes the done only after the enter, so either half proves
  // record() ran and the other half is a lost write. perf-api-gate's
  // windowOutcome returns `half-pair` (answered:false) for that shape;
  // windowAnswered used to return true whenever the route mark was present,
  // so the two readers disagreed about one row — which the comment on
  // windowAnswered forbids.
  const ev = (event: string) => ({ domain: "api", event, atMs: 0, offsetMs: 0, raw: "" });
  assert.equal(windowAnswered([ev("hyperbot-fixed-route-mark"), ev("recording-done-enter")]), false,
    "route mark + lone enter is a half pair: judged, not exempt");
  assert.equal(windowAnswered([ev("hyperbot-fixed-route-mark"), ev("recording-done-done")]), false,
    "route mark + lone done is a half pair: judged, not exempt");
  // The exemption is exactly ONE shape: the route mark and NO pair at all.
  assert.equal(windowAnswered([ev("hyperbot-fixed-route-mark")]), true, "a fixed-route window with no pair is answered");
  // And the ordinary shape is untouched.
  assert.equal(windowAnswered([ev("recording-done-enter"), ev("recording-done-done")]), true, "a full pair is answered");
  assert.equal(windowAnswered([]), false, "no evidence is not answered");
});

test("F12: a fixed-route window that also wrote a gateway first-byte half pair gets the FULL ledger, not the short one", () => {
  // The fixed-route predicate rejected a window that wrote `first-byte-enter`
  // but not one that wrote a lone `first-byte-done` (the lost-enter half).
  // Such a window was handed the shorter fixed-route ledger, which reported
  // complete:true / missing:[] / residual 0 while the parsed first-byte row
  // hung — the JSON accounting read clean on a defect the gate had caught.
  // Same fixture shape as G3/G4 above: drop the gateway model lines, splice
  // the route mark into the first chat's window.
  const base = syntheticFirstSession();
  const dropModelLines = (s: typeof base) => s.filter((e) => !(
    e.domain === "api" && /^(model-dispatch|first-byte|recording-done)-/.test(e.event)
  ));
  const stamp = (ev: string, atMs: number) => ({
    domain: "api", event: ev, atMs, offsetMs: 0,
    raw: `${new Date(atMs).toISOString()} INFO [api] event=sd-perf component=${ev.replace(/-[^-]+$/, "")} phase=${ev.slice(ev.lastIndexOf("-") + 1)} elapsed=0ms`,
  });
  const spliceBeforeEnd = (s: typeof base, events: ReturnType<typeof stamp>[]) => {
    const endIdx = s.findIndex((e) => e.domain === "api" && e.event === "first-chat-run-end-mark");
    return [...s.slice(0, endIdx), ...events, ...s.slice(endIdx)];
  };
  const mark = () => {
    const endIdx = dropModelLines(base).findIndex((e) => e.domain === "api" && e.event === "first-chat-run-end-mark");
    return stamp("hyperbot-fixed-route-mark", dropModelLines(base)[endIdx]!.atMs - 500);
  };
  const FIXED_ROUTE_KEYS = [
    "run-enqueue", "idle:enqueue->schedule", "run-schedule",
    "idle:schedule->build", "agent-build", "tail:build->run-end",
  ];
  // Healthy fixed route: the short ledger, complete.
  const healthy = firstChatAccounting(spliceBeforeEnd(dropModelLines(base), [mark()]));
  assert.deepEqual(healthy.parts.map((p) => p.key), FIXED_ROUTE_KEYS,
    "precondition: a healthy fixed-route window reconciles against the short ledger");
  assert.equal(healthy.complete, true);
  assert.equal(healthy.residualMs, 0);
  // Both halves of the gateway pair are a defect on this route: a lone done
  // (the lost-enter half) ...
  const endAt = dropModelLines(base).find((e) => e.domain === "api" && e.event === "first-chat-run-end-mark")!.atMs;
  for (const orphanEvent of ["first-byte-done", "first-byte-enter"]) {
    const broken = firstChatAccounting(spliceBeforeEnd(dropModelLines(base), [mark(), stamp(orphanEvent, endAt - 100)]));
    assert.equal(broken.fixedRoute, false, `${orphanEvent}: a window that wrote a gateway first-byte event is not the fixed route`);
    assert.deepEqual(broken.parts.map((p) => p.key).filter((k) => k === "idle:build->first-byte" || k === "first-byte"),
      ["idle:build->first-byte", "first-byte"], `${orphanEvent}: it is handed the FULL ledger`);
    assert.equal(broken.complete, false, `${orphanEvent}: the short ledger must not report it complete`);
    assert.ok(broken.missing.some((m: string) => /first-byte/.test(m)), `${orphanEvent}: the missing gateway event is named in missing[]`);
  }
});

// ---------------------------------------------------------------------------
// PR #2603 review (2026-12-18), F3 — the ledger names the Hyperbot submission
// segments it already judges.

test("F3: a Hyperbot gateway window lists hyperbot-submit/dispatch as nested in the idle:build->first-byte gap, and still reconciles to residual 0", () => {
  // The row table judged `hyperbot-submit` and `hyperbot-dispatch`, but the
  // ledger still carried one part labelled `idle:build->first-byte`, so the
  // two named segments were invisible in the reconciliation table and the
  // gap read as idle time. On the real 2026-12-19 run that gap is 2723ms of
  // a 3296ms first chat — 13ms submit + 2710ms dispatch = the whole gap.
  // The segments are NESTED in the gap (measured, shown, never added), so
  // the partition stays connected and the parts still sum to the window.
  const base = syntheticFirstSession();
  const stamp = (ev: string, iso: string) => ({
    domain: "api", event: ev, atMs: Date.parse(iso), offsetMs: 0,
    raw: `${iso} INFO [api] event=sd-perf component=${ev.replace(/-[^-]+$/, "")} phase=${ev.slice(ev.lastIndexOf("-") + 1)} elapsed=0ms`,
  });
  const spliceBefore = (s: typeof base, before: string, events: ReturnType<typeof stamp>[]) => {
    const idx = s.findIndex((e) => e.domain === "api" && e.event === before);
    return [...s.slice(0, idx), ...events, ...s.slice(idx)];
  };
  // The fixture's agent-build-done is 12:07:58.500 and its
  // model-dispatch-enter is 12:07:58.600: the gap is 100ms. The submission
  // pair tiles it exactly: 50ms submit, 50ms dispatch. Spliced where the real
  // log has it (after the build, before the gateway's first request) because
  // the pairs match on event order.
  const hyperbot = spliceBefore(base, "model-dispatch-enter", [
    stamp("hyperbot-submit-enter", "2026-11-24T12:07:58.500Z"),
    stamp("hyperbot-submit-done", "2026-11-24T12:07:58.550Z"),
  ]);
  const acct = firstChatAccounting(hyperbot);
  const nested = Object.fromEntries(acct.nested.map((n) => [n.key, n]));
  const gap = acct.parts.find((p) => p.key === "idle:build->first-byte")!;
  assert.ok(nested["hyperbot-submit"], "the submit segment is named in the ledger");
  assert.ok(nested["hyperbot-dispatch"], "the dispatch segment is named in the ledger");
  assert.equal(nested["hyperbot-submit"].inside, "idle:build->first-byte", "submit is nested in the gap it tiles");
  assert.equal(nested["hyperbot-dispatch"].inside, "idle:build->first-byte", "dispatch is nested in the gap it tiles");
  assert.equal(nested["hyperbot-submit"].ms, 50);
  assert.equal(nested["hyperbot-dispatch"].ms, 50);
  assert.equal(gap.ms, 100, "the gap is still one part, measured from its own anchors");
  assert.equal(nested["hyperbot-submit"].ms! + nested["hyperbot-dispatch"].ms!, gap.ms,
    "the two segments tile the gap end to end on a gateway run");
  // The contract the ledger exists for is unchanged by the added detail.
  assert.equal(acct.complete, true);
  assert.equal(acct.residualMs, 0, "nested detail is never added into the sum");
  assert.equal(acct.sumMs, acct.windowMs);
  // The row table and the ledger now agree on the same two measurements.
  const rows = Object.fromEntries(componentDurations(hyperbot).map((r) => [r.component, r.durationMs]));
  assert.equal(rows["hyperbot-submit"], nested["hyperbot-submit"].ms, "row table and ledger measure the same submit span");
  assert.equal(rows["hyperbot-dispatch"], nested["hyperbot-dispatch"].ms, "row table and ledger measure the same dispatch span");
  // A session without Hyperbot evidence lists neither, and reads nothing missing.
  const plain = firstChatAccounting(base);
  assert.equal(plain.nested.some((n) => n.key.startsWith("hyperbot-")), false,
    "a JiuwenSwarm window has no Hyperbot submission and must not list one");
  assert.equal(plain.missing.length, 0);
  // A FIXED-route window keeps the submit segment (it happens on that route
  // too) nested under the part that replaces the gap, and does not report the
  // dispatch as missing: its end event is a gateway event that route skips.
  const dropModelLines = (s: typeof base) => s.filter((e) => !(
    e.domain === "api" && /^(model-dispatch|first-byte|recording-done)-/.test(e.event)
  ));
  const endIdx = dropModelLines(base).findIndex((e) => e.domain === "api" && e.event === "first-chat-run-end-mark");
  const noModel = dropModelLines(base);
  const fixed = firstChatAccounting([
    ...noModel.slice(0, endIdx),
    stamp("hyperbot-fixed-route-mark", "2026-11-24T12:07:58.500Z"),
    stamp("hyperbot-submit-enter", "2026-11-24T12:07:58.500Z"),
    stamp("hyperbot-submit-done", "2026-11-24T12:07:58.550Z"),
    ...noModel.slice(endIdx),
  ]);
  const fixedSubmit = fixed.nested.find((n) => n.key === "hyperbot-submit")!;
  assert.equal(fixedSubmit.inside, "tail:build->run-end", "the submit segment nests under the part that replaced the gap");
  assert.equal(fixedSubmit.ms, 50);
  assert.equal(fixed.nested.some((n) => n.key === "hyperbot-dispatch"), false,
    "dispatch ends at a gateway event the fixed route never writes: not a missing measurement");
  assert.equal(fixed.complete, true);
  assert.equal(fixed.residualMs, 0);
});

// [SD-PERF] 7th metric (prompt characters): observation-only contract and the
// log-key redaction trap. The line shape is frozen here because the gateway
// writer, the parser and the budget note must agree on `messageCount`.
test("perf-budget.json promptSize section is observation-only: no numeric line, no baseline", () => {
  const budget = JSON.parse(readFileSync(join(here, "..", "scripts", "perf-budget.json"), "utf8"));
  const section = budget.promptSize;
  assert.ok(section, "perf-budget.json must carry the promptSize section");
  assert.equal(section.unit, "chars");
  assert.match(section.note, /OBSERVATION ONLY/i);
  for (const forbidden of ["hangChars", "baselineChars", "baseline", "tolerance", "hangMs", "budget"]) {
    assert.equal(Object.hasOwn(section, forbidden), false, `promptSize must not carry a numeric line: ${forbidden}`);
  }
  assert.equal(section.observed.component, "prompt-size");
  assert.equal(section.observed.parts.length, 3);
});

test("the ⑦ prompt-size line parses only with the messageCount key: the redacted messages= form is dropped", () => {
  const stamp = "2026-12-07T12:00:05.000Z";
  const good = parsePerfLine(`${stamp} INFO [api] event=sd-perf component=prompt-size phase=mark elapsed=0ms chars=4321 systemChars=1234 historyChars=2100 toolsChars=987 messageCount=3`);
  assert.equal(good?.domain, "api");
  assert.equal(good?.event, "prompt-size-mark");
  assert.deepEqual(good?.promptSize, { chars: 4321, systemChars: 1234, historyChars: 2100, toolsChars: 987, messages: 3 });

  // operational-logging redacts a log field literally named `messages` to
  // "[OMITTED]": the line must be dropped (null), never half-parsed with
  // guessed numbers.
  const redacted = parsePerfLine(`${stamp} INFO [api] event=sd-perf component=prompt-size phase=mark elapsed=0ms chars=4321 systemChars=1234 historyChars=2100 toolsChars=987 messages="[OMITTED]"`);
  assert.equal(redacted, null);
  // A bare detail-less marker is also dropped rather than guessed.
  const bare = parsePerfLine(`${stamp} INFO [api] event=sd-perf component=prompt-size phase=mark elapsed=0ms`);
  assert.equal(bare, null);
});

test("a prompt-size line does not disturb the judged session: same rows, same accounting", () => {
  const base = syntheticFirstSession();
  const before = componentDurations(base);
  const mark = parsePerfLine("2026-11-24T12:07:58.640Z INFO [api] event=sd-perf component=prompt-size phase=mark elapsed=0ms chars=4321 systemChars=1234 historyChars=2100 toolsChars=987 messageCount=1");
  assert.ok(mark, "the ⑦ line parses");
  const at = base.findIndex((e) => e.domain === "api" && e.event === "model-dispatch-enter");
  assert.ok(at >= 0, "the fixture has a model-dispatch-enter to anchor the mark");
  const withMark = [...base.slice(0, at), mark, ...base.slice(at)];
  assert.deepEqual(componentDurations(withMark), before, "a marker is not a pair half and adds no row");
  assert.equal(windowAnswered(withMark), windowAnswered(base));
  const beforeAcct = firstChatAccounting(base);
  const afterAcct = firstChatAccounting(withMark);
  assert.equal(afterAcct.complete, beforeAcct.complete);
  assert.equal(afterAcct.residualMs, beforeAcct.residualMs);
  assert.equal(afterAcct.sumMs, beforeAcct.sumMs);
});
