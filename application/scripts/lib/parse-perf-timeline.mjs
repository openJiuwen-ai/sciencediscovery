// parse-perf-timeline: turn the shell.log perf instrumentation into a
// per-component duration map the timing budget gate can judge.
//
// Line shapes in a real shell.log (2026-11-24, signed v0.4.0 build):
//
//   2026-11-24T12:07:41.180Z [stack:err] [SD-PERF] stack runner-healthy +229ms
//   [SD-PERF] stack runner-spawn +7ms                          (bare, no ts)
//   2026-11-24T12:07:53.133Z [perf] AGENT-READY elapsed=18781ms watchAttempts=36
//   2026-11-24T12:07:38.435Z [perf] bootstrap enter +1ms       (shell, +Nms)
//   2026-11-24T12:07:40.517Z [perf] bootstrapPackaged total=2083ms
//   2026-11-24T12:07:54.389Z [warmup] first-chat /api/mcp/sources/reload -> 200
//
// Lines relayed through the child stderr pipe carry an ISO timestamp plus a
// "[stack:err] " prefix; lines the child wrote directly (pipe-flush race)
// arrive bare and inherit the last seen timestamp. The observed inheritance
// error is the interleave of two pipe flushes (sub-second) — far below the
// seconds-level budgets judged here.
//
// Durations are event-PAIR values, and pair arithmetic respects clock
// domains: shell / stack / jw run in different processes with independent
// Date.now() origins, so their +Nms offsets must NEVER be subtracted across
// domains. Same-domain pairs subtract offsets (exact, domain-local);
// cross-domain pairs (api-spawn[stack] -> HEALTH-200[shell],
// AGENT-READY[shell] -> warmup-first-chat[warmup]) use the ISO wall-clock
// difference of the two lines.
//
// Design mirrors pyc-budget.mjs: pure functions, pinned by
// application/test/perf-budget.test.ts against the REAL 2026-11-24
// three-session log of the signed v0.4.0 build — the numbers in the fixtures
// are the measured values, and any parser change that stops extracting them
// turns the test red by name.

/** A single parsed perf event. */
// eslint-disable-next-line jsdoc/require-jsdoc
export function parsePerfLine(line, lastTsMs) {
  let atMs = lastTsMs;
  let rest = line;
  const tsMatch = TS_PREFIX.exec(line);
  if (tsMatch) {
    atMs = Date.parse(tsMatch[1]);
    rest = line.slice(tsMatch[0].length);
  }
  if (atMs === null || atMs === undefined) return null;

  // Relay prefixes ("[stack:err] ") contain a colon; the perf markers
  // ("[SD-PERF] ", "[perf] ", "[warmup] ") never do — so only the relay
  // is stripped and a bare line's own marker survives.
  rest = rest.replace(RELAY_PREFIX, "");

  const sj = STACK_JW_RE.exec(rest);
  if (sj) {
    return {
      domain: sj[1] === "stack" ? "stack" : "jw",
      event: sj[2],
      atMs,
      offsetMs: Number(sj[3]),
      raw: line,
    };
  }
  // [SD-PERF] api domain: operational-logging lines (services/api writes
  // them to dataDir/logs/api.log — a SEPARATE file from shell.log). The
  // smoke collector concatenates api.log after the shell.log delta, so the
  // parser sees one combined text. Line shape (frozen contract, see
  // services/api/src/agent-run/sd-perf.ts):
  //   2026-12-01T03:00:00.000Z INFO [api] event=sd-perf component=run-enqueue phase=enter elapsed=0ms
  // ISO wall clock is the only clock both sides share (api is its own
  // process) — offsetMs carries the elapsed field for same-line visibility
  // but PAIRS use atMs (wall) arithmetic, never offset subtraction.
  const api = API_RE.exec(rest);
  if (api) {
    return { domain: "api", event: `${api[1]}-${api[2]}`, atMs, offsetMs: Number(api[3]), raw: line };
  }
  const sh = SHELL_RE.exec(rest);
  if (sh) {
    return { domain: "shell", event: sh[1], atMs, offsetMs: Number(sh[2]), raw: line };
  }
  if (rest.includes("[warmup] first-chat") && rest.includes("-> 200")) {
    // Only a 200 counts as warmup-done: a 5xx/timeout leaves the pair
    // missing, so the H8 budget flags it instead of silently passing.
    // The warmup callback appends elapsed=Nms (P2-2): prefer that exact
    // figure when present — wall-clock vs the AGENT-READY anchor is the
    // pair arithmetic anyway, and the field keeps the raw measurement
    // visible even in text reports. (An older draft spelled the query
    // string as "?<N>ms"; the shipped shape is elapsed=Nms only — the
    // second alternative, review round 3 confirmed it is the live one.)
    const el = /elapsed=(\d+)ms/.exec(rest);
    const offset = el ? Number(el[1]) : null;
    return { domain: "warmup", event: "warmup-first-chat", atMs, offsetMs: offset, raw: line };
  }
  return null;
}

const TS_PREFIX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) /;
const RELAY_PREFIX = /^\[[\w-]+:[\w.-]+\] /;
const STACK_JW_RE = /\[SD-PERF\] (stack|jw) ([\w.-]+) \+(\d+)ms/;
// api-domain operational lines: "INFO [api] event=sd-perf component=<seg>
// phase=<enter|done|mark> elapsed=<N>ms". Event name becomes "<seg>-<phase>"
// so PAIRS read like every other domain ("run-enqueue" from/to). The "mark"
// phase is a one-shot instant (services/api/src/agent-run/sd-perf.ts
// sdPerfApiMark) — it is nobody's pair half and lands in the timeline as
// "<marker>-mark".
const API_RE = /\[api\] event=sd-perf component=([\w-]+) phase=(\w+) elapsed=(\d+)ms/;
// Shell events can be multi-word ("bootstrap unpack-enter",
// "start-stack pre-API") and carry +Nms / elapsed=Nms / total=Nms.
const SHELL_RE = /\[perf\] (.+?) (?:\+|elapsed=|total=)(\d+)ms/;

/** Parse a whole shell.log into the perf event list, in file order. */
export function parsePerfTimeline(logText) {
  const events = [];
  let lastTsMs = null;
  for (const line of logText.split("\n")) {
    const tsMatch = TS_PREFIX.exec(line);
    if (tsMatch) lastTsMs = Date.parse(tsMatch[1]);
    const ev = parsePerfLine(line, lastTsMs);
    if (ev) events.push(ev);
  }
  return events;
}

/**
 * Slice the timeline at module-load boundaries: every shell module-load
 * starts a fresh session, so budgets are judged per session, never across
 * sessions (a warm start must never be judged against first-init budgets —
 * sessionKind() splits them by the provisioning flag).
 */
export function splitSessions(events) {
  const sessions = [];
  let current = [];
  for (const ev of events) {
    if (ev.domain === "shell" && ev.event === "module-load") {
      if (current.length) sessions.push(current);
      current = [ev];
    } else if (current.length) {
      current.push(ev);
    }
    // events before the first module-load are dropped (cannot be budgeted)
  }
  if (current.length) sessions.push(current);
  return sessions;
}

/**
 * "first" (provisioning=true: unpack + venv fix + precompile ran) or
 * "warm" (provisioning=false / short-circuit). The flag rides the
 * bootstrapPackaged-enter line; a session without it (e.g. attach mode)
 * reports null so the verdict layer can refuse to guess.
 */
export function sessionKind(session) {
  for (const ev of session) {
    if (ev.domain === "shell" && ev.event === "bootstrapPackaged-enter") {
      if (ev.raw.includes("provisioning=true")) return "first";
      if (ev.raw.includes("provisioning=false")) return "warm";
    }
  }
  return null;
}

/** A named duration, computed from one session's events. */
// eslint-disable-next-line jsdoc/require-jsdoc
export function componentDurations(session) {
  const out = [];
  for (const pair of PAIRS) {
    const fromIdx = session.findIndex(
      (e) => e.domain === pair.from[0] && e.event === pair.from[1],
    );
    if (fromIdx < 0) {
      out.push(missing(pair, "from"));
      continue;
    }
    const toIdx = session.findIndex(
      (e, i) => i > fromIdx && e.domain === pair.to[0] && e.event === pair.to[1],
    );
    if (toIdx < 0) {
      // F13: the `to` event may legitimately PRECEDE its `from` when the
      // two emitters run concurrently (shell-ui: AGENT-READY and
      // loadUi-loadURL are fired by independent async paths, measured 2ms
      // apart on the green CI run — either order is a healthy launch).
      // A strict after-from search would call the pair missing and the
      // gate would report HANG on a fine startup. Report the pair with
      // outOfOrder so the verdict layer shows it as a note, not a hang.
      const beforeIdx = session.findIndex(
        (e, i) => i < fromIdx && e.domain === pair.to[0] && e.event === pair.to[1],
      );
      if (beforeIdx >= 0) {
        out.push({
          component: pair.component,
          durationMs: duration(session, fromIdx, beforeIdx, pair),
          outOfOrder: true,
        });
        continue;
      }
      out.push(missing(pair, "to"));
      continue;
    }
    out.push({ component: pair.component, durationMs: duration(session, fromIdx, toIdx, pair) });
  }
  return out;
}

function missing(pair, end) {
  return {
    component: pair.component,
    durationMs: null,
    missing: `${end} event ${end === "from" ? pair.from[1] : pair.to[1]} (${end === "from" ? pair.from[0] : pair.to[0]}) not in log`,
  };
}

// Same domain -> offset difference (domain-local, exact). Cross domain ->
// wall-clock difference (both lines carry or inherit ISO timestamps).
// api-domain pairs are the documented exception: their offsetMs is the
// elapsed field carried on the line for visibility, NOT a clock origin —
// enter/done elapsed values are absolute (both measured from the segment
// start), so subtracting them is meaningless. api pairs always wall-clock.
function duration(session, fromIdx, toIdx, pair) {
  const from = session[fromIdx];
  const to = session[toIdx];
  if (pair.from[0] !== "api" && pair.to[0] !== "api"
    && pair.from[0] === pair.to[0] && from.offsetMs !== null && to.offsetMs !== null) {
    return to.offsetMs - from.offsetMs;
  }
  return to.atMs - from.atMs;
}

// Pair definitions. Domain pairs are [domain, eventName]; the domains may
// differ ONLY where the wall clock is the shared truth (api-ready, warmup-
// done). Component names are the budget keys in perf-budget.json.
const PAIRS = [
  { component: "shell-boot", from: ["shell", "module-load"], to: ["shell", "stack-spawned"] },
  // unpack only exists in provisioning=true sessions (H1's inner segment,
  // budget R11); warm sessions short-circuit it — reported missing on purpose.
  { component: "unpack", from: ["shell", "bootstrap unpack-enter"], to: ["shell", "bootstrap unpack-done"] },
  { component: "runner-ready", from: ["stack", "runner-spawn"], to: ["stack", "runner-healthy"] },
  { component: "memory-graph-ready", from: ["stack", "memory-graph-spawn"], to: ["stack", "memory-graph-healthy"] },
  { component: "evolve-ready", from: ["stack", "evolve-spawn"], to: ["stack", "evolve-healthy"] },
  // Cross-domain: api-spawn is stack-local, HEALTH-200 is the shell's own
  // probe — wall-clock difference is the only legal arithmetic.
  { component: "api-ready", from: ["stack", "api-spawn"], to: ["shell", "HEALTH-200"] },
  { component: "jw-ready", from: ["jw", "spawn-jw-app"], to: ["jw", "IS-UP"] },
  { component: "agent-ready", from: ["shell", "module-load"], to: ["shell", "AGENT-READY"] },
  // shell-ui pairs AGENT-READY with loadUi-loadURL (not the legacy loadUi
  // line): loadUi is Date.now()-appStartAt while the SD_PERF lines are
  // relative to sdPerfT0 — two different origins, so their difference is
  // biased by appStartAt-sdPerfT0 and can even go negative (F5).
  // loadUi-loadURL is an SD_PERF line microseconds later sharing the
  // same origin, so the subtraction is exact.
  { component: "shell-ui", from: ["shell", "AGENT-READY"], to: ["shell", "loadUi-loadURL"] },
  // Cross-domain: warmup runs in the renderer/api process; only the ISO
  // timestamps line it up with the shell's AGENT-READY.
  { component: "warmup-done", from: ["shell", "AGENT-READY"], to: ["warmup", "warmup-first-chat"] },
  // First-chat S5.1/5.2/5.3/5.3a/5.3c: api-domain pairs. api is its own
  // process with its own clock — wall-clock (atMs) differences are the only
  // legal arithmetic (offsetMs here is a same-line informational field,
  // never a pair operand). The smoke collector appends api.log after the
  // shell.log delta so these lines live in the same parsed text.
  { component: "run-enqueue", from: ["api", "run-enqueue-enter"], to: ["api", "run-enqueue-done"] },
  { component: "run-schedule", from: ["api", "run-schedule-enter"], to: ["api", "run-schedule-done"] },
  { component: "agent-build", from: ["api", "agent-build-enter"], to: ["api", "agent-build-done"] },
  { component: "skills-list", from: ["api", "skills-list-enter"], to: ["api", "skills-list-done"] },
  { component: "skills-import", from: ["api", "skills-import-enter"], to: ["api", "skills-import-done"] },
  // First-chat S5.4/5.6/5.7 (D2): the model-gateway emits one enter trio at
  // request open and a per-phase done; multi-turn runs emit one trio per
  // request. findIndex takes the FIRST pair, which is the first-chat turn —
  // the segment the budgets exist to guard.
  { component: "model-dispatch", from: ["api", "model-dispatch-enter"], to: ["api", "model-dispatch-done"] },
  { component: "first-byte", from: ["api", "first-byte-enter"], to: ["api", "first-byte-done"] },
  { component: "recording-done", from: ["api", "recording-done-enter"], to: ["api", "recording-done-done"] },
  // First-chat END-TO-END window: run-enqueue's enter (the moment the API
  // accepted the question) to the run's terminal transition. The end is a
  // one-shot MARK, not a pair half (see sd-perf.ts sdPerfApiMark): the run
  // row is written once by the run lifecycle and has no "enter" of its own,
  // so there is nothing to pair it with except the window's own start.
  //
  // This exists because the eight segments above are NOT a partition of the
  // window: agent-build wraps skills-list and skills-import inside its own
  // try block, first-byte and model-dispatch share one streamStarted origin
  // (first-byte ⊇ model-dispatch), and recording-done sits in the tail
  // after first-byte. Summing them double-counts, so the sum can never equal
  // the window — the accounting below names the gaps instead, and this row
  // is the total every gap reconciles against.
  { component: "first-chat-e2e", from: ["api", "run-enqueue-enter"], to: ["api", "first-chat-run-end-mark"] },
];

export const COMPONENT_NAMES = PAIRS.map((p) => p.component);

/** The DISJOINT partition of the first-chat window.
 *
 * The eight first-chat segments are not a partition of the window and were
 * never meant to be: agent-build wraps skills-list and skills-import inside
 * its own try block, first-byte and model-dispatch share one streamStarted
 * origin (so first-byte ⊇ model-dispatch), and recording-done sits in the
 * tail after first-byte. Adding them up double-counts — the sum can never
 * equal the window, and no amount of budgeting makes it.
 *
 * This table is what does add up: every entry owns a half-open interval,
 * no two overlap, and together they cover run-enqueue-enter ->
 * first-chat-run-end. `sumMs` therefore equals the window exactly, and the
 * gate asserts residual 0 rather than trusting the arithmetic.
 *
 * The gaps are named parts, not noise: each one is real time the product
 * spends between two instrumented segments (the scheduler hand-off, the
 * build-to-first-turn seam). Leaving them unnamed is what made "the
 * components do not add up" look like a measurement bug instead of the
 * honest accounting it always was.
 */
const FIRST_CHAT_BEFORE_BUILD = [
  { key: "run-enqueue", kind: "segment", from: "run-enqueue-enter", to: "run-enqueue-done" },
  { key: "idle:enqueue->schedule", kind: "gap", from: "run-enqueue-done", to: "run-schedule-enter" },
  { key: "run-schedule", kind: "segment", from: "run-schedule-enter", to: "run-schedule-done" },
];

const FIRST_CHAT_BUILD = [
  { key: "idle:schedule->build", kind: "gap", from: "run-schedule-done", to: "agent-build-enter" },
  { key: "agent-build", kind: "segment", from: "agent-build-enter", to: "agent-build-done" },
  { key: "idle:build->first-byte", kind: "gap", from: "agent-build-done", to: "first-byte-enter" },
];

const FIRST_CHAT_AFTER_BUILD = [
  { key: "first-byte", kind: "segment", from: "first-byte-enter", to: "first-byte-done" },
  // Everything after the first answer byte: remaining turns, recording,
  // run finalisation. A FIRST-pair read on purpose — turn 2..N are absorbed
  // here, so the tail is "the run after TTFT", not "one recording".
  { key: "tail:first-byte->run-end", kind: "segment", from: "first-byte-done", to: "first-chat-run-end-mark" },
];

/** Segments measured but CONTAINED inside a partition part above.
 *
 * Displayed as nesting detail — measured, reported, never added into the
 * total. Their containment is precisely why the raw eight segments cannot
 * be summed, so the report has to show the shape rather than hide it.
 */
const FIRST_CHAT_NESTED = [
  { key: "skills-list", inside: "agent-build", from: "skills-list-enter", to: "skills-list-done" },
  { key: "skills-import", inside: "agent-build", from: "skills-import-enter", to: "skills-import-done" },
  { key: "model-dispatch", inside: "first-byte", from: "model-dispatch-enter", to: "model-dispatch-done" },
  { key: "recording-done", inside: "tail:first-byte->run-end", from: "recording-done-enter", to: "recording-done-done" },
];

const FIRST_CHAT_PARTITION = [...FIRST_CHAT_BEFORE_BUILD, ...FIRST_CHAT_BUILD, ...FIRST_CHAT_AFTER_BUILD];
const FIRST_CHAT_WITHOUT_AGENT_BUILD = [
  ...FIRST_CHAT_BEFORE_BUILD,
  { key: "idle:schedule->first-byte", kind: "gap", from: "run-schedule-done", to: "first-byte-enter" },
  ...FIRST_CHAT_AFTER_BUILD,
];

export const FIRST_CHAT_PARTITION_KEYS = FIRST_CHAT_PARTITION.map((p) => p.key);

/** Wall-clock ms between two named api events, or null when either is absent. */
function apiSpanMs(session, from, to) {
  const fromIdx = session.findIndex((e) => e.domain === "api" && e.event === from);
  if (fromIdx < 0) return { ms: null, missing: `${from} not in log` };
  const toIdx = session.findIndex((e, i) => i > fromIdx && e.domain === "api" && e.event === to);
  if (toIdx < 0) return { ms: null, missing: `${to} not in log` };
  // api is its own process: wall clock is the only clock both sides share.
  // The elapsed= field on the line is a same-line informational value
  // measured from the SEGMENT start, never a pair operand (see duration()).
  return { ms: session[toIdx].atMs - session[fromIdx].atMs };
}

/**
 * The first-chat window, split into parts that provably add up.
 *
 * Returns the window total, the disjoint parts (segments and explicitly
 * named idle gaps), their sum, and the residual between sum and window.
 * A complete accounting reports residual 0 — that is the claim "the
 * end-to-end time and the component times reconcile", made checkable
 * instead of asserted. Anything unmeasured stays null with the missing
 * event named; nothing is estimated away.
 *
 * @param {Array} session - one session's PerfEvent[] (splitSessions output)
 * @returns {{ windowMs: number|null, parts: Array, nested: Array,
 *   sumMs: number|null, residualMs: number|null, complete: boolean,
 *   missing: string[] }}
 */
/** True when the session explicitly records that JiuwenSwarm did not run (stack or api marker). */
export function hasJwSkippedMarker(session) {
  return session.some(
    (e) => (e.domain === "stack" && e.event === "jw-skipped")
      || (e.domain === "api" && e.event === "jw-skipped-mark"),
  );
}

export function firstChatAccounting(session) {
  const window = apiSpanMs(session, "run-enqueue-enter", "first-chat-run-end-mark");
  const jwSkipped = hasJwSkippedMarker(session);
  const hasApiEvent = (event) => session.some((e) => e.domain === "api" && e.event === event);
  // A non-Swarm path without its own agent-build (e.g. native) joins
  // run-schedule-done -> first-byte-enter directly. Hyperbot emits its own
  // agent-build pair while still carrying jw-skipped, so it keeps the full
  // partition and only omits the Jiuwen-only skills nested segments.
  const withoutAgentBuild = jwSkipped
    && !hasApiEvent("agent-build-enter")
    && !hasApiEvent("agent-build-done");
  const partition = withoutAgentBuild ? FIRST_CHAT_WITHOUT_AGENT_BUILD : FIRST_CHAT_PARTITION;
  const parts = partition.map((p) => {
    const span = apiSpanMs(session, p.from, p.to);
    return { key: p.key, kind: p.kind, ms: span.ms, ...(span.missing ? { missing: span.missing } : {}) };
  });
  const nested = FIRST_CHAT_NESTED.filter((p) => {
    if (withoutAgentBuild && p.inside === "agent-build") return false;
    if (jwSkipped && p.inside === "agent-build" && !hasApiEvent(p.from) && !hasApiEvent(p.to)) return false;
    return true;
  }).map((p) => {
    const span = apiSpanMs(session, p.from, p.to);
    return { key: p.key, inside: p.inside, ms: span.ms, ...(span.missing ? { missing: span.missing } : {}) };
  });
  const missing = [];
  if (window.ms === null) missing.push(`window: ${window.missing}`);
  for (const p of parts) if (p.missing) missing.push(`${p.key}: ${p.missing}`);
  // Sum only over a COMPLETE partition: a partial sum silently compared
  // against the window is the exact "looks measured, means nothing" shape
  // the verdict layer refuses everywhere else.
  const complete = window.ms !== null && parts.every((p) => p.ms !== null);
  const sumMs = complete ? parts.reduce((acc, p) => acc + p.ms, 0) : null;
  return {
    windowMs: window.ms,
    parts,
    nested,
    sumMs,
    residualMs: complete ? window.ms - sumMs : null,
    complete,
    missing,
  };
}

/** Components whose pair lives in the api domain (first-chat segments).
 * A session with NO api-domain events (a pure launch smoke — no chat was
 * sent) must not judge these: the pair cannot exist because the run never
 * happened, not because anything hung. The verdict layer reads this. */
export const API_DOMAIN_COMPONENTS = PAIRS
  .filter((p) => p.from[0] === "api" && p.to[0] === "api")
  .map((p) => p.component);
