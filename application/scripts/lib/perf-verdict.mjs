// perf-verdict: judge parsed component durations against the two-layer
// budget from design doc P1 sec4 (hang budget = fixed seconds; regression
// budget = baseline x tolerance). Pure functions, pinned by
// application/test/perf-budget.test.ts against the REAL 2026-11-24
// three-session measured values (signed v0.4.0 build) — the numbers in
// perf-budget.json are the measured values, and any change that stops
// rejecting the incident-shaped inputs turns the test red by name
// (pyc-budget precedent: thresholds must never loosen past the failure
// they exist to catch).
//
// Verdicts per component:
//   ok          within both layers
//   hang        over hangMs (component stuck / never ready) — hard fail
//   regression  over baseline x tolerance but under hang — warn first,
//               hard fail on 2nd consecutive run (two-strike, design sec4e)
//   blocked     the pair is missing ONLY because an upstream component
//               never reached its own TO event (subordination, sec4d
//               rule 5): one jw stall paints ONE red, the rows it
//               cascades into are marked blocked, not hang
//   misordered  both events are present but the pair is inverted by more
//               than OUT_OF_ORDER_JITTER_MS — the two events cannot both
//               belong to the launch the row claims to measure, so no
//               duration is reported (durationMs: null) and the row is
//               never silently green. A small inversion is still jitter
//               and still reports ok (F13).
//   skipped     an optional sidecar the stack never started (explicit
//               *-skipped marker, F7): visible, judged nothing
//
// Missing data is never guessed away: a component whose event pair is
// only half present (durationMs === null) reports hang (or blocked) with
// the missing event name — the ready/healthy event not arriving IS the
// hang signal. Hiding it would repeat the W25 shape: every gate green
// while the user sits on a multi-minute wait.
//
// Session kinds are judged with separate budget tables (design sec4d
// rule 3): "first" (provisioning ran) vs "warm" (short-circuited
// bootstrap). Mixing kinds is a guaranteed false alarm — the unpack tax
// only exists in copy-path sessions.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  componentDurations,
  sessionKind,
  hasJwSkippedMarker,
  API_DOMAIN_COMPONENTS,
  pairEventsOf,
  pairScreenOf,
} from "./parse-perf-timeline.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The single source of truth for budgets: application/scripts/perf-budget.json
 * (H1-H9 / R1-R12 from design doc sec4). Baselines were measured on the
 * 2026-11-24 three-session log of the signed v0.4.0 build. Keeping the
 * numbers in JSON (not here) means the gate, future CI jobs and the
 * re-baselining flow all read one file.
 */
const BUDGET_FILE = JSON.parse(readFileSync(join(here, "..", "perf-budget.json"), "utf8"));
export const BUDGETS = BUDGET_FILE.sessions;
export const TOLERANCE_RATIO = BUDGET_FILE.toleranceRatio;

// Subordination map (design sec4d rule 5): when a component's FROM event
// sits downstream of another component's TO event, a missing upstream TO
// cascades into "missing" rows here. Those rows are reported `blocked`
// (attributed to the upstream hang) instead of `hang`, so one stalled
// component paints ONE red, not four (F4).
const BLOCKED_BY = {
  "agent-ready": "jw-ready",      // AGENT-READY never fires while jw is down
  // shell-ui no longer hangs off AGENT-READY: it is loadUi-loadURL ->
  // UI-PAINTED, the interface's own render cost. A jw stall cannot cascade
  // into it, because a jw stall does not stop loadUi either — the two run in
  // parallel (main.ts calls loadUi and watchAgentReady back to back).
  //
  // It hangs off ui-ready instead: both rows END on the same UI-PAINTED event,
  // so "the interface never painted" would otherwise paint TWO reds for one
  // cause. ui-ready owns the root (its FROM, module-load, always exists), and
  // shell-ui — the render cost inside that window — reports blocked by it.
  "shell-ui": "ui-ready",
  "warmup-done": "agent-ready",   // warmup starts after AGENT-READY
};

/**
 * How far two concurrent emitters may drift before the order is not jitter
 * any more but a contradiction (F13).
 *
 * The out-of-order fallback exists because two independent async paths can
 * emit in either order: on the machine the budgets were measured on, the two
 * events landed 2ms apart, and a strict after-from search would call that a
 * missing pair and red a healthy launch. The fallback was written to absorb
 * that, and it absorbed everything: any inversion, at any magnitude, was
 * reported as a green `ok` carrying the ABSOLUTE value. A real log measured
 * the pair inverted by 10.5 SECONDS, and the report printed "10.5s, ok" —
 * a number that reads like a slow-but-healthy render and was never judged.
 *
 * So the magnitude decides. Under the threshold the fallback still applies
 * (concurrent jitter, either order is a healthy launch). Over it, the pair's
 * two events cannot both belong to the launch the row claims to measure, and
 * reporting a duration would be reporting fiction — the row is marked
 * `misordered` instead: visible, counted, never silently green.
 *
 * 1s: concurrent emitters drift in the tens of milliseconds (the parser's own
 * comment records 2ms), and the tightest budget here — shell-ui's 15s hang
 * line against a 122ms baseline — is three orders of magnitude away from 1s.
 * Anything past a second means the events' real relationship is not the one
 * the pair assumes.
 */
export const OUT_OF_ORDER_JITTER_MS = 1_000;

/**
 * True when the session's own lines prove the copy path did not run:
 * the warm short-circuit (unpackNeeded=false) OR the Windows in-place
 * branch (the in-place path returns before ever emitting unpack-enter;
 * see bootstrap.ts). Keyed on evidence, not on the provisioning flag,
 * because provisioning=true + in-place ALSO legitimately produces no
 * unpack pair (F2: that combination is a healthy win32 first run, and
 * must not read as a hang).
 */
function copyPathSkipped(session) {
  return session.some(
    (e) =>
      e.domain === "shell" &&
      (e.event === "bootstrap short-circuit" || e.event === "bootstrap in-place-fix-enter"),
  );
}

/**
 * Components the stack may legitimately not start (F7): an optional
 * sidecar disabled by configuration (SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE=0)
 * or without its venv. The stack emits an explicit "<name>-skipped" perf
 * marker for each; a session carrying that marker reports the component
 * as `skipped` (visible in the report, judged nothing) — the same
 * evidence-based exemption shape as unpack's copyPathSkipped.
 */
const SKIPPABLE = {
  "memory-graph-ready": { domain: "stack", event: "memory-graph-skipped" },
  "evolve-ready":       { domain: "stack", event: "evolve-skipped" },
  // Hyperbot/native: start-stack emits stack jw-skipped when JiuwenSwarm is
  // not started. jw-ready and the Jiuwen-adapter-only first-chat segments
  // (agent-build / skills-list / skills-import) share that evidence.
  "jw-ready":           { domain: "stack", event: "jw-skipped" },
  "agent-build":        { domain: "stack", event: "jw-skipped" },
  "skills-list":        { domain: "stack", event: "jw-skipped" },
  "skills-import":      { domain: "stack", event: "jw-skipped" },
  // [SD-PERF] G1：内嵌 Hyperbot 就绪段。非 Hyperbot 会话（JiuwenSwarm / 源码
  // 模式 / 外部 URL）由 start-stack 发 hyperbot-skipped，判 skipped 不判 hang。
  // 注：hyperbot-submit 无豁免项——没有 Hyperbot 证据的会话解析器本来就不
  // 出行（见 parse-perf-timeline.mjs 的 hyperbotOnly emit 判断），而只要有
  // 提交打点，缺 done 就是真半对，必须判 hang。
  "hyperbot-ready":     { domain: "stack", event: "hyperbot-skipped" },
  "hyperbot-dispatch":  { domain: "api", event: "hyperbot-fixed-route-mark" },
  // [SD-PERF] G4：fixed 路由不走 SD 网关，模型段不存在 → 由 hyperbot-fixed-route
  // mark 豁免，不判 hang。
  "model-dispatch":     { domain: "api", event: "hyperbot-fixed-route-mark" },
  "first-byte":         { domain: "api", event: "hyperbot-fixed-route-mark" },
  "recording-done":     { domain: "api", event: "hyperbot-fixed-route-mark" },
};

// Every SKIPPABLE api pair: a started or partial pair (one half in the log)
// was NOT skipped, whatever exemption marker the session carries — never let
// a marker mask a real hang. The three model segments joined this set with
// the fixed-route exemption: on a fixed-route window the route mark is present
// AND, by design, neither half of the pair is — but a window carrying the mark
// plus ONE half of recording-done is a defect (the gateway ran and lost a
// write), not a skipped feature, and must judge as a hang.
const API_PAIR_SKIPPABLE = new Set([
  "agent-build", "skills-list", "skills-import",
  "model-dispatch", "first-byte", "recording-done",
]);

export function componentSkipped(session, component) {
  const spec = SKIPPABLE[component];
  if (!spec) return false;
  // A started or partial api pair (e.g. Hyperbot emitting agent-build-enter
  // without done) was NOT skipped — never let jw-skipped mask a real hang.
  if (API_PAIR_SKIPPABLE.has(component)
    && session.some((e) => e.domain === "api" && (e.event === `${component}-enter` || e.event === `${component}-done`))) {
    return false;
  }
  if (spec.event === "jw-skipped") return hasJwSkippedMarker(session);
  return session.some((e) => e.domain === spec.domain && e.event === spec.event);
}

/**
 * Judge one component duration against its budget line.
 * Pure; returns a verdict row (see header for the verdicts).
 *
 * hangOnly: skip the regression layer entirely — used on CI machines with
 * no local baseline (regression lines are baseline-relative and only
 * meaningful on the machine the baselines were measured on; see the
 * build-machine-baseline iron rule in README-perf-budget.md). The hang
 * line is an absolute number, valid on any machine, so it stays enforced.
 *
 * A budget line with NO baselineMs is the same situation for ONE component:
 * the pair was added after the 2026-11-24 log, so there is no measured value
 * to compare against and the regression layer has nothing to say. Such a row
 * is judged on the hang layer alone and says so — it is NOT `ok`, because
 * `ok` claims both layers passed and only one was applied. Before this branch
 * existed, `Math.round(undefined * 1.4)` produced NaN, `durationMs > NaN` was
 * false, and the row fell through to `ok`: a component with no baseline
 * silently reported green with a regression line of NaN, which is the
 * "looks measured, means nothing" shape this layer exists to refuse.
 */
export function judgeComponent(component, durationMs, missing, budget, toleranceRatio = TOLERANCE_RATIO, hangOnly = false) {
  const hangMs = budget.hangMs;
  if (durationMs === null || durationMs === undefined) {
    return {
      component,
      verdict: "hang",
      durationMs: null,
      budget: hangMs,
      missing: missing || "event pair incomplete",
    };
  }
  if (durationMs > hangMs) {
    return { component, verdict: "hang", durationMs, budget: hangMs };
  }
  if (hangOnly) {
    // No baseline to compare against on this machine: report the measured
    // duration for visibility, but judge only the hang layer. The row is
    // still "ok" (it passed the only layer this machine can judge).
    return { component, verdict: "ok", durationMs, budget: hangMs, note: "no baseline for this machine" };
  }
  if (typeof budget.baselineMs !== "number") {
    // The budget line exists (so the hang layer is enforced) but carries no
    // measured baseline: this component's instrumentation postdates the log
    // the baselines came from. Judge the hang layer, report the duration, and
    // name the missing layer — never a green `ok` that implies both passed.
    return {
      component,
      verdict: "ok",
      durationMs,
      budget: hangMs,
      note: "no baseline for this component (hang layer only — add a measured baselineMs to judge regressions)",
    };
  }
  const regressionLine = Math.round(budget.baselineMs * toleranceRatio);
  if (durationMs > regressionLine) {
    return { component, verdict: "regression", durationMs, budget: regressionLine };
  }
  return { component, verdict: "ok", durationMs, budget: hangMs };
}

/**
 * Judge one parsed session end to end.
 *
 * @param {Array} session - one session's PerfEvent[] (splitSessions output)
 * @param {object} [budgets] - budget tables (defaults to perf-budget.json; injectable for tests)
 * @param {object} [options] - { hangOnly?: boolean } — hang-only mode for
 *   CI machines with no local baseline: the regression layer is skipped
 *   (baseline-relative lines are meaningless off the machine the baselines
 *   were measured on), the hang layer (absolute seconds) stays enforced,
 *   and rows report "no baseline for this machine".
 * @returns {{ kind: string|null, rows: Array, summary: { hang: number,
 *   regression: number, ok: number, blocked: number, skipped: number,
 *   notApplicable: number, misordered: number }, note?: string }}
 *   kind null (no provisioning flag seen) -> rows: [] with a note: the
 *   verdict layer refuses to guess a session kind it cannot identify.
 */
export function judgeSession(session, budgets = BUDGETS, options = {}) {
  const hangOnly = options.hangOnly === true;
  const kind = sessionKind(session);
  const durations = componentDurations(session);
  const table = kind ? budgets[kind] : null;
  if (!table) {
    return {
      kind,
      rows: [],
      summary: { hang: 0, regression: 0, ok: 0, blocked: 0, skipped: 0, notApplicable: 0, misordered: 0 },
      note: "session kind unknown (no bootstrapPackaged-enter flag) — refusing to guess",
    };
  }
  const skipCopyPair = copyPathSkipped(session);
  // First-chat segments (api-domain pairs): a session that never saw a
  // chat (a pure launch smoke — round 2 of the warm-start smoke sends
  // nothing) has no api events at all, and judging the absent pairs as
  // hang would false-red a healthy launch. A session WITH at least one
  // api enter event did start a chat: missing pairs there ARE hangs.
  const chatStarted = session.some((e) => e.domain === "api" && e.event.endsWith("-enter"));
  const judgedRows = [];
  for (const d of durations) {
    // [SD-PERF-③④] THE LAUNCH WINDOW FILTER (owner 2026-12-15, 拍板 A).
    // Only components whose start AND end lie inside the hand-timed launch
    // window are reported: ③ wizard-next-click → UI-PAINTED(screen=setup),
    // ④ startupFlow-enter → UI-PAINTED(screen=ready). Crossing the boundary
    // at either end drops the whole row (A, not B): shell-boot starts before
    // the window, jw-ready / agent-ready / warmup-done finish after it, and
    // the "not applicable" row of the other launch kind describes a screen
    // this launch never paints. Handing a reader rows outside the 18.3s/11.2s
    // they timed is what made the card "对不上". The parser marks these
    // `outsideWindow`; dropping them keeps `componentDurations` a full table
    // for parser-level callers while every judged consumer (gate JSON, report
    // cards, trends, badges) sees only the window's own rows.
    //
    // THE FILTER RUNS AFTER THE JUDGEMENT, NEVER BEFORE IT. A row outside the
    // window is still a row this launch produced, and the window says nothing
    // about whether it STALLED: `runner-ready` 30001ms against a 30000ms hang
    // line is a hang whose TO event happens to land after the paint, and the
    // first version of this filter dropped it BEFORE judging — turning a red
    // run into a green one (measured: `perf-gate-process.st` "an absolute hang
    // on a later launch fails the CLI even in hang-only mode" went exit 1 → 0).
    // Silently deleting a failure is the one thing a gate may never do, so the
    // row is judged first and only dropped when it is NOT a failure (see
    // `dropOutsideWindow` below).
    const budget = table[d.component];
    if (!budget) continue; // unbudgeted component: parser-only, not judged
    // [SD-PERF-③] The row never applied to this launch — a screen-restricted
    // pair whose screen was not the one painted, or the wizard-only pair on a
    // launch that seeded wizard-state.json and skipped the wizard entirely.
    // It is NOT a hang: nothing stalled, the measurement simply has no subject
    // here. Reading it as a missing pair would red every existing CI run for a
    // row that never applied to it, which is the W25 shape (a gate that cannot
    // tell "did not apply" from "stalled") in the opposite direction.
    //
    // The row is still emitted, carrying its reason, so the report can say WHY
    // the number is absent instead of silently dropping a line the reader
    // expects to see.
    if (d.notApplicable) {
      judgedRows.push({
        component: d.component,
        verdict: "skipped",
        durationMs: null,
        budget: budget.hangMs,
        // [SD-PERF-⑤b] `notApplicable` is a fact about the RUN (no second
        // message was sent, so no later chat exists), not an exemption from
        // judging something that did happen. It is counted apart from the
        // exempted `skipped` rows below, because the half-pair guard in
        // perf-api-gate.test.mjs pins `summary.skipped === 0` to prove no
        // exemption was widened — and a row that says "nothing to measure"
        // must not be able to move that number.
        notApplicable: true,
        note: d.missing ?? "this row does not apply to this launch",
      });
      continue;
    }
    if (!chatStarted && API_DOMAIN_COMPONENTS.includes(d.component)) {
      judgedRows.push({
        component: d.component,
        verdict: "skipped",
        durationMs: null,
        budget: budget.hangMs,
        note: "no chat in this session (pure launch smoke) — first-chat segments not judged",
      });
      continue;
    }
    // The copy path never ran (warm short-circuit, or the win32 in-place
    // branch which returns before unpack-enter): a missing unpack pair
    // is expected, not a hang (F2).
    if (d.component === "unpack" && skipCopyPair && d.durationMs === null) continue;
    // An optional sidecar this stack never started (F7): the stack's own
    // *-skipped marker is the evidence — report `skipped`, judge nothing,
    // never a hang on a documented-supported configuration. Only a MISSING
    // pair can be skipped this way: a session carrying both a marker and a
    // real measured pair keeps its measurement (the marker would otherwise
    // hide live data — nit from round 6).
    if (componentSkipped(session, d.component) && d.durationMs === null) {
      judgedRows.push({ component: d.component, verdict: "skipped", durationMs: null, budget: budget.hangMs, note: "feature off (evidence: skipped marker)" });
      continue;
    }
    // F13: the pair's events arrived out of order. Two independent async
    // paths can emit in either order, so a small inversion is jitter and
    // either order is a healthy launch — the row is measured and reported
    // without being judged. But the magnitude decides: this fallback used to
    // absorb EVERY inversion, and a real log had the pair inverted by 10.5
    // SECONDS, which it reported as a green `ok` carrying the absolute value
    // — a row that was never judged and read like a slow-but-fine render.
    //
    // Past OUT_OF_ORDER_JITTER_MS the two events cannot both belong to the
    // launch this row claims to measure, so a duration would be fiction:
    // `misordered` names the contradiction instead of hiding it.
    if (d.outOfOrder) {
      const gapMs = Math.abs(d.durationMs);
      if (gapMs > OUT_OF_ORDER_JITTER_MS) {
        judgedRows.push({
          component: d.component,
          verdict: "misordered",
          durationMs: null,
          budget: budget.hangMs,
          // The raw delta is negative (to preceded from); the magnitude plus
          // both event names is what a reader needs to go look at the log.
          missing: `pair inverted by ${gapMs}ms — ${pairEventsOf(d.component)} no longer describe one launch`,
        });
        continue;
      }
      judgedRows.push({
        component: d.component,
        verdict: "ok",
        // F19b: report the ABSOLUTE value — the raw delta is negative (to
        // preceded from) and a text report printing "shell-ui -3ms" reads
        // like an impossible measurement; the note carries the story.
        durationMs: gapMs,
        budget: budget.hangMs,
        note: `events out of order by ${gapMs}ms (concurrent emitters) — measured, not judged`,
      });
      continue;
    }
    // [SD-PERF-③] A screen-restricted pair that settled on a line carrying NO
    // `screen=` label: the build that wrote this log predates the label, so
    // the span cannot be attributed to either screen. It is still reported —
    // refusing it would blank every archived artifact and the 14-day history
    // chain reads those — but the row SAYS so, because a reader comparing this
    // number against a hand-timed figure needs to know the end point was not
    // confirmed to be the screen this row names. Silently reporting it would
    // file a no-user-data launch's 18s under a row compared against 15.04s.
    const base = judgeComponent(d.component, d.durationMs, d.missing, budget, undefined, hangOnly);
    // [SD-PERF-⑤] A derived row carries the split it was computed from, and
    // judgeComponent's fixed shape would drop it — leaving a report able to
    // print an app-time number with no way to show the model segment it
    // removed. Only `first-chat-app` sets these, so every other row keeps the
    // exact shape it had.
    const split = d.modelMs === undefined ? {} : {
      modelMs: d.modelMs,
      modelCalls: d.modelCalls,
      windowMs: d.windowMs,
      modelRemoved: true,
      // [SD-PERF-⑤] WHICH model the removed segment came from. A report that
      // prints an app-time figure without it cannot be compared to a hand
      // timing: the mock (sd-mock, ~10ms round trip) and a real provider
      // (DeepSeek-V4-Pro, 11-15s) reach the same app-time number by
      // completely different routes. Only present when the row carried it,
      // so every other row keeps the exact shape it had.
      ...(d.modelNames === undefined ? {} : { modelNames: d.modelNames }),
    };
    if (!d.unlabelled) {
      judgedRows.push({ ...base, ...split });
      continue;
    }
    const caveat = `the UI-PAINTED line this row ended on carries no screen= label (the build predates it), so the span is not confirmed to end on screen=${pairScreenOf(d.component)}`;
    judgedRows.push({
      ...base,
      ...split,
      unlabelled: true,
      note: base.note ? `${base.note} — ${caveat}` : caveat,
    });
  }
  // Subordination (F4), second pass: a missing row whose pair cannot exist
  // because an upstream component's TO event never fired is a cascade,
  // not an independent hang — whatever direction its own missing half is
  // (agent-ready lacks its TO AGENT-READY; shell-ui lacks its FROM). Blocked
  // can itself be blocked (jw -> agent-ready -> shell-ui): resolve
  // transitively and report THE ROOT in blockedBy (F6: the intermediate
  // hop is an implementation detail; the on-call reads the root cause).
  // F12: advance only while the hop being entered is ITSELF a missing-pair
  // hang — walking unconditionally passes straight through a healthy hop
  // and names a green component as the cause (jw healthy, agent-ready
  // stalled: shell-ui must say "blocked by agent-ready", never "by jw-ready").
  const byName = new Map(judgedRows.map((r) => [r.component, r]));
  const stalledHang = (name) => {
    const r = byName.get(name);
    return !!r && r.verdict === "hang" && r.durationMs === null;
  };
  const subordinated = judgedRows.map((row) => {
    if (row.verdict !== "hang" || row.durationMs !== null) return row;
    let upstream = BLOCKED_BY[row.component];
    if (!upstream || !stalledHang(upstream)) return row;
    // walk to the ROOT, hop by hop, never crossing a healthy one: every
    // hop entered must itself be a missing-pair hang (F12)
    let r = upstream;
    for (;;) {
      const next = BLOCKED_BY[r];
      if (!next || !stalledHang(next)) break;
      r = next;
    }
    return { ...row, verdict: "blocked", blockedBy: r };
  });

  // [SD-PERF-③④] The window filter, applied to JUDGED rows.
  //
  // Dropping an outside-window row is only safe when the row is NOT a failure:
  // `ok` / `regression` / `skipped` rows outside the window are noise the owner
  // asked to ignore (they are not part of the 18.3s / 11.2s they timed). A
  // FAILURE is never noise — a hang, a misordered pair, or a row blocked by one
  // is a fact about this launch that must survive the filter, or the gate turns
  // a red run green by deleting the evidence (see the note at the top of the
  // loop). Such a row keeps its verdict AND says it came from outside the
  // window, so a reader is never told it belongs to the span they timed.
  const outsideNames = new Set(durations.filter((d) => d.outsideWindow).map((d) => d.component));
  const FAILURE_VERDICTS = new Set(["hang", "misordered", "blocked"]);
  const rows = subordinated
    .filter((row) => !outsideNames.has(row.component) || FAILURE_VERDICTS.has(row.verdict))
    .map((row) => (outsideNames.has(row.component)
      ? {
        ...row,
        outsideWindow: true,
        note: [row.note, "起点或终点不在用户手测的那段窗口内（窗口外），因判定为失败而保留"].filter(Boolean).join(" — "),
      }
      : row));
  const summary = {
    hang: rows.filter((r) => r.verdict === "hang").length,
    regression: rows.filter((r) => r.verdict === "regression").length,
    ok: rows.filter((r) => r.verdict === "ok").length,
    blocked: rows.filter((r) => r.verdict === "blocked").length,
    // Exemptions only. Rows that never applied (`notApplicable`) are counted
    // in their own bucket so `skipped` keeps meaning "a measurement that
    // happened was excused from judging" — the number the half-pair guard
    // pins to zero.
    skipped: rows.filter((r) => r.verdict === "skipped" && !r.notApplicable).length,
    notApplicable: rows.filter((r) => r.verdict === "skipped" && r.notApplicable).length,
    misordered: rows.filter((r) => r.verdict === "misordered").length,
  };
  return { kind, rows, summary };
}

/**
 * Overall exit decision for CI (design sec4e two-strike rule).
 *   exit 0  every session judged, no hang (regressions warn only)
 *   exit 1  a hang anywhere — hard fail, this run
 *   exit 1  a misordered pair anywhere — hard fail, this run
 *   exit 3  NO session produced a verdict — nothing was measured
 * A gate that measures nothing must not report green (F1: same shape as
 * the W25 lesson — "all green" while nothing was actually checked).
 *
 * misordered reds the run for the same reason a hang does: the row carries
 * no trustworthy number, and "the measurement cannot be trusted" is not a
 * pass. It is NOT a hang — nothing stalled, and the report says so in words
 * — but the gate cannot certify a launch it did not measure. With the pair
 * table as it stands no pair can invert any more (UI-PAINTED necessarily
 * follows loadUi-loadURL, module-load is necessarily first), so this cannot
 * redden a healthy run: it fires only if someone re-pairs two events whose
 * order is not guaranteed.
 */
export function exitCode(judged) {
  if (judged.some((j) => j.summary.hang > 0)) return 1;
  if (judged.some((j) => j.summary.misordered > 0)) return 1;
  if (judged.length > 0 && judged.every((j) => j.rows.length === 0)) return 3;
  return 0;
}

/**
 * The first-chat accounting as a VERDICT, not a printout.
 *
 * perf-budget.json and README-perf-budget both state that a non-zero residual
 * fails the run. The residual used to be computed and printed by the gate and
 * never reach its exit code, so a ledger whose parts did not add up passed, and
 * the only enforcement left was the standalone first-chat-timeline.mjs. This is
 * that promise expressed where the exit code can see it.
 *
 * Two shapes fail:
 *   - `residual`: the ledger is COMPLETE but the parts do not sum to the window.
 *     The partition is chained (each part's `to` is the next `from`) and the
 *     window shares the tail's endpoints, so this cannot come from an honest
 *     log — it means the partition table and the chain disagree, which is the
 *     regression worth stopping.
 *   - `incomplete`: the chat started and the window never closed. That is a
 *     hang, not "not judged": the run happened, so refusing to judge it would
 *     be the false green this layer exists to prevent.
 *   - `misordered`: the window closed, but one of its spans is inverted by
 *     more than the jitter line, so its parts contradict each other. Reported
 *     apart from `incomplete` so a text gate does not claim the window never
 *     closed when it did; it fails the run on the same path.
 *
 * A session with NO accounting at all (a launch-only session, no chat sent) is
 * skipped — nothing to reconcile, and a fabricated all-null ledger would read
 * as a failed measurement instead of one that never applied.
 *
 * A THIRD shape fails, added with ⑤'s model split:
 *   - `no-model-record`: the window closed and answered, but no
 *     `[model-sse-summary]` record overlaps it, so ⑤'s headline number (the
 *     app's own time) cannot be computed at all. `first-chat-app` reports
 *     `notApplicable` and would be `skipped` — and every OTHER row would still
 *     be green, so ⑤ would silently stop reporting while the gate stayed
 *     green. The metric the owner watches daily disappearing is a failure, not
 *     a pass.
 *
 *     The exemption is the same narrow one the api gate already applies: a run
 *     that ENDED WITHOUT ANSWERING (user cancel, model 502) never wrote a
 *     model record and is not red for it — `answered` rides the ledger so this
 *     function can tell the two apart without re-parsing the log. A run that
 *     answered and still has no record is the real fault (the line was lost, or
 *     the collector did not feed the file it lands in).
 *
 * @param {Array<{firstChat?: object}>} judged
 * @returns {Array<{session:number,
 *   reason:"residual"|"incomplete"|"misordered"|"no-model-record",
 *   residualMs:number|null, missing:string[]}>}
 */
export function accountingVerdict(judged) {
  const failed = [];
  judged.forEach((j, session) => {
    const a = j.firstChat;
    if (!a) return;
    if (!a.complete) {
      // Two different facts share the "incomplete" shape, and the text gates
      // word them differently: a window that never closed (`incomplete`) vs a
      // window that closed but whose parts contradict each other because one
      // span's events arrived inverted (`misordered`). The latter is the
      // accounting-side twin of a `misordered` row: the two clocks disagree
      // about the span, so the ledger cannot vouch for the window. Telling
      // them apart by the ledger's own `missing` text keeps every caller on
      // the same exit path while the printed reason stays true.
      const inverted = (a.missing ?? []).some((m) => /inverted by \d+ms/.test(m));
      failed.push({
        session,
        reason: inverted ? "misordered" : "incomplete",
        residualMs: null,
        missing: a.missing ?? [],
      });
    } else if (a.residualMs !== 0) {
      failed.push({ session, reason: "residual", residualMs: a.residualMs, missing: [] });
    } else if (a.modelRecordMissing === true && a.answered === true) {
      failed.push({
        session,
        reason: "no-model-record",
        residualMs: 0,
        missing: ["no [model-sse-summary] record overlaps the answered window — ⑤ (the app's own time) cannot be measured"],
      });
    }
  });
  return failed;
}
