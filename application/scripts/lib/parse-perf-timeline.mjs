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
  if (atMs === null || atMs === undefined) {
    // [SD-PERF-⑤] The ONE domain that may arrive without a line timestamp is
    // model, and only because it never needs one: its interval comes from the
    // record's own startedAt/completedAt, never from atMs (see modelEventOf).
    // Every other domain is pair arithmetic on atMs, so a line without a clock
    // cannot be placed on the timeline and is dropped rather than guessed at.
    //
    // This is the Linux shape, not a hypothetical. `serve` starts the API
    // through Supervisor with `stdio: "inherit"` (services/launcher/src/
    // supervisor.ts:92), so the gateway's `console.info` lands in serve.log
    // VERBATIM — no ISO prefix, unlike shell.log where the Electron shell
    // writes one. Dropping those lines silently would make Linux's ⑤
    // permanently `notApplicable` while the record was sitting in the log.
    return modelEventOf(rest, atMs, line);
  }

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
    const event = { domain: "api", event: `${api[1]}-${api[2]}`, atMs, offsetMs: Number(api[3]), raw: line };
    if (api[1] === "prompt-size") {
      // [SD-PERF] 7th metric: one prompt-size sample per task request, written
      // by the hyperbot model gateway. The detail fields are optional for the
      // event to exist in the timeline, but a sample without them cannot be
      // judged: dropped (null) rather than guessed from a partial line.
      const fields = PROMPT_SIZE_FIELDS_RE.exec(rest);
      if (!fields) return null;
      event.promptSize = {
        chars: Number(fields[1]),
        systemChars: Number(fields[2]),
        historyChars: Number(fields[3]),
        toolsChars: Number(fields[4]),
        messages: Number(fields[5]),
      };
    }
    return event;
  }
  // [SD-PERF-⑤] model domain: the gateway's one-line wire record per model
  // request, written by jiuwenswarm-model-gateway.ts:476 and
  // native-agent/index.ts:184 (`console.info("[model-sse-summary] " + JSON)`).
  // modelEventOf owns the parsing and the drop rules; see it for the shape.
  const modelEvent = modelEventOf(rest, atMs, line);
  if (modelEvent !== undefined) return modelEvent;
  const sh = SHELL_RE.exec(rest);
  if (sh) {
    // [SD-PERF-③] WHICH screen UI-PAINTED landed on rides the line as
    // `screen=setup|ready` (main.ts whitelists the value before writing it).
    // The two usable boot states are the ENDS OF TWO DIFFERENT MEASUREMENTS:
    // a machine with no user data lands on 「自定义模型配置」 (`setup`) and a
    // start with data lands on the workspace (`ready`). Without the label a
    // single `ui-ready` row reported whichever one happened to occur, so a
    // no-data launch's number was read as a warm-start number.
    //
    // `screen` stays null on an OLDER line that carries no label: the pair
    // table refuses to guess which measurement an unlabelled paint belongs to,
    // and a launch that cannot be attributed is reported missing with that
    // reason rather than filed under one of the two.
    const screen = sh[1] === "UI-PAINTED" ? (/ screen=(\S+)/.exec(rest)?.[1] ?? null) : null;
    return {
      domain: "shell",
      event: sh[1],
      atMs,
      offsetMs: Number(sh[2]),
      ...(sh[1] === "UI-PAINTED" ? { screen } : {}),
      raw: line,
    };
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
// [SD-PERF] 7th metric detail fields on the prompt-size mark line (see
// services/api/src/agent-run/sd-perf.ts sdPerfApiPromptSize).
const PROMPT_SIZE_FIELDS_RE = /\[api\] event=sd-perf component=prompt-size phase=mark elapsed=0ms chars=(\d+) systemChars=(\d+) historyChars=(\d+) toolsChars=(\d+) messageCount=(\d+)/;
// Shell events can be multi-word ("bootstrap unpack-enter",
// "start-stack pre-API") and carry +Nms / elapsed=Nms / total=Nms.
const SHELL_RE = /\[perf\] (.+?) (?:\+|elapsed=|total=)(\d+)ms/;
// [SD-PERF-⑤] the gateway's one-line wire record. The JSON is single-line and
// always last on the line, so anchoring on the marker plus end-of-line keeps a
// pretty-printed record from being half-read.
const MODEL_SSE_RE = /\[model-sse-summary\] (\{.*\})\s*$/;

/**
 * [SD-PERF-⑤] Parse one `[model-sse-summary]` line into a model event.
 *
 *   2026-12-15T08:20:30.966Z [stack] [model-sse-summary] {"requestId":"model-…",
 *     "endpoint":"https://…","protocol":"openai-chat-completions","model":"…",
 *     "attempts":1,"retries":0,"httpStatus":200,"startedAt":"…","completedAt":"…",
 *     "elapsedMs":11017,"timeToFirstByteMs":5080,"purpose":"task",…}
 *
 * This is NOT a pair half — it is one self-contained interval per model
 * request, and the subtraction ⑤ needs is built from its own two timestamps
 * (startedAt / completedAt), never from the log line's atMs (which is when
 * the record was WRITTEN, i.e. after completion). That is also why this is the
 * only domain that survives a line with no timestamp at all: `atMs` is carried
 * for timeline placement and may be null.
 *
 * A record whose timestamps do not parse, or whose interval runs backwards, is
 * dropped (`null`) rather than repaired: a subtraction that silently used a
 * half-known interval would report a number that was never measured.
 *
 * @param {string} rest - the line with any timestamp prefix removed
 * @param {number|null} atMs - the line's wall clock, or null when it had none
 * @param {string} line - the original line, kept as `raw`
 * @returns {object|null|undefined} the event, `null` for a malformed record,
 *   or `undefined` when the line is not a model record at all
 */
function modelEventOf(rest, atMs, line) {
  const model = MODEL_SSE_RE.exec(rest);
  if (!model) return undefined;
  let record;
  try {
    record = JSON.parse(model[1]);
  } catch {
    return null;
  }
  const startedMs = Date.parse(record.startedAt);
  const completedMs = Date.parse(record.completedAt);
  if (!Number.isFinite(startedMs) || !Number.isFinite(completedMs)) return null;
  if (completedMs < startedMs) return null;
  return {
    domain: "model",
    event: "model-call",
    atMs,
    // elapsedMs is the model's OWN elapsed figure, carried for visibility.
    // It is never a pair operand (model is nobody's pair half).
    offsetMs: typeof record.elapsedMs === "number" ? record.elapsedMs : null,
    startedMs,
    completedMs,
    requestId: typeof record.requestId === "string" ? record.requestId : null,
    purpose: typeof record.purpose === "string" ? record.purpose : null,
    httpStatus: typeof record.httpStatus === "number" ? record.httpStatus : null,
    modelName: typeof record.model === "string" ? record.model : null,
    raw: line,
  };
}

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

/**
 * The wizard's park-time as an interval, in session-clock ms.
 *
 * W13: a wizard session parks between `wizard-mode-enter` and
 * `startupFlow-enter` for as long as the user takes to fill the form. That
 * span is user think-time, not startup work — but `shell-boot` measures
 * module-load -> stack-spawned, which spans it. On a real no-user-data launch
 * the dwell was 10504ms and it turned a 1072ms boot into a reported 11576ms,
 * past first.shell-boot's 8638ms regression line: a FALSE `regression` on a
 * healthy launch.
 *
 * Both naive alternatives are wrong, which is why this is a subtraction and
 * not a re-pointing:
 *   - keep module-load  -> 11576ms, counts the dwell (false red)
 *   - use startupFlow   ->   640ms, drops the 432ms that precedes the wizard
 *                                    (false green, harder to notice)
 *
 * Returns null when either event is absent, or when the two do not form a
 * forward interval — a wizard-less session is untouched. Same-domain shell
 * lines, so `offsetMs` subtraction is exact.
 */
function wizardDwellWindow(session) {
  const entered = session.find((e) => e.domain === "shell" && e.event === "wizard-mode-enter");
  const confirmed = session.find((e) => e.domain === "shell" && e.event === "startupFlow-enter");
  if (!entered || !confirmed) return null;
  if (entered.offsetMs === null || confirmed.offsetMs === null) return null;
  // An inverted window (the wizard entered AFTER startup work began) is not a
  // wizard session. Returning null says so at the source.
  //
  // This is defence in depth, not the only guard: netOfWizardDwell's overlap
  // clamp already refuses a non-positive overlap, so removing this line
  // changes no output (verified by mutation — the suite stays green without
  // it). It is kept because "no window at all" and "a window that subtracts
  // nothing" are different facts, and the caller should be able to tell them
  // apart if the subtraction ever grows a second consumer.
  if (confirmed.offsetMs <= entered.offsetMs) return null;
  return { startMs: entered.offsetMs, endMs: confirmed.offsetMs };
}

/**
 * Subtract the part of the wizard's park-time that falls INSIDE a pair.
 *
 * Overlap rather than a flat subtraction: a pair that only partly covers the
 * dwell must lose only the covered part. `shell-boot` (module-load ->
 * stack-spawned) covers all of it because stack-spawned follows
 * startupFlow-enter; a pair ending before the wizard ends loses nothing.
 *
 * Only pairs whose origin is module-load are candidates — that origin is what
 * puts the pair's window around the wizard. `ui-ready` / `agent-ready` start
 * at startupFlow-enter via `fromFallback` (W12), which is already past the
 * dwell, and `shell-ui` starts at loadUi-loadURL. Every other pair's origin
 * and endpoint both sit outside the window.
 */
function netOfWizardDwell(pair, fromEvent, toEvent, durationMs, window) {
  if (!window) return durationMs;
  if (pair.from[0] !== "shell" || pair.from[1] !== "module-load") return durationMs;
  if (fromEvent.offsetMs === null || toEvent.offsetMs === null) return durationMs;
  const overlap = Math.min(toEvent.offsetMs, window.endMs) - Math.max(fromEvent.offsetMs, window.startMs);
  if (overlap <= 0) return durationMs;
  return durationMs - overlap;
}

// [SD-PERF-③④] THE WINDOW THE OWNER HAND-TIMES.
//
// The owner's instruction (2026-12-15): 「冷启动，热启动都知道打点位置了，就把
// 打点之间的小指标取出来，其他外面的指标忽略」. The window is the launch
// itself (2026-12-16 确认 B 口径：③ 起点 = startupFlow-enter):
//
//   ③ 冷启动（无用户数据）  startupFlow-enter → UI-PAINTED(screen=setup)
//   ④ 热启动                startupFlow-enter → UI-PAINTED(screen=ready)
//
// Only components whose start AND end both lie inside that window are
// reported. Everything outside is not part of what the user waited for:
// shell-boot starts before the window (module-load), jw-ready / agent-ready /
// warmup-done finish after it. They are dropped, not shown as skipped: a
// reader asking "what took the 18.3s" must not be handed rows that are not
// inside those 18.3s.
//
// Resolution reuses the same pair table as the window row itself: the window
// is the pair matching the screen this launch painted — setup → ③
// (wizard-ui-ready), ready → ④ (ui-ready). A session that never painted has
// no window at all — the filter then falls back to reporting every row so a
// missing UI-PAINTED is still visible as a hang rather than silently emptying
// the card.
function resolvePairIdx(session, pair) {
  const from = (pair.fromFallback
    && session.some((e) => e.domain === pair.fromFallback[0] && e.event === pair.fromFallback[1]))
    ? pair.fromFallback
    : pair.from;
  const fromIdx = session.findIndex((e) => e.domain === from[0] && e.event === from[1]);
  if (fromIdx < 0) return null;
  const toIdx = session.findIndex((e, i) => i > fromIdx && matchesTo(e, pair));
  if (toIdx < 0) return null;
  return { fromIdx, toIdx };
}

function launchWindowOf(session) {
  const wizardPair = PAIRS.find((p) => p.component === "wizard-ui-ready");
  const uiPair = PAIRS.find((p) => p.component === "ui-ready");
  // ③/④ 同起点 startupFlow-enter，窗口靠终点画的屏区分：画 setup → ③，
  // 画 ready → ④。先看本次启动实际画了哪个屏（无 screen 标签的老日志按
  // ready 走，与 ui-ready 的无标签兼容一致）。
  const painted = session.find((e) => e.domain === "shell" && e.event === "UI-PAINTED");
  const primary = painted?.screen === "setup" ? wizardPair : uiPair;
  const idx = resolvePairIdx(session, primary) ?? resolvePairIdx(session, uiPair);
  if (!idx) return null;
  return {
    startAt: session[idx.fromIdx].atMs,
    endAt: session[idx.toIdx].atMs,
  };
}

/** A named duration, computed from one session's events. */
// eslint-disable-next-line jsdoc/require-jsdoc
export function componentDurations(session) {
  const out = [];
  // W13: pairs that span the wizard's park-time must not charge the user for
  // filling in a form. Computed once per session; null on a wizard-less log.
  const dwellWindow = wizardDwellWindow(session);
  // [SD-PERF-③④] The window this launch is timed over; null when the launch
  // never painted (the hang must stay visible — see launchWindowOf).
  const launchWindow = launchWindowOf(session);
  // A row is outside the window when either endpoint lies outside it. The
  // judge layer drops such rows (SD-PERF-③④); the parser still reports them
  // with the flag so older consumers and parser tests see the whole table.
  const outside = (fromIdx, toIdx) => launchWindow !== null && (
    session[fromIdx].atMs < launchWindow.startAt || session[toIdx].atMs > launchWindow.endAt
  );
  // [SD-PERF-⑤b] The api-domain pairs describe the FIRST chat. Every pair
  // takes the first match after its `from`, which is the first chat's own when
  // the log is complete; when the first chat is MISSING a `done`, though, the
  // search would run on into a later chat's same-named event and report a
  // number for a segment that never finished. Searching the first window only
  // keeps such a segment missing (a failure, kept — never filled from the
  // next chat). No window leaves the session whole so "no chat" stays visible.
  const firstChat = chatWindows(session)[0];
  const apiScope = firstChat
    ? session.slice(0, firstChat.endIdx >= 0 ? firstChat.endIdx + 1 : session.length)
    : session;
  for (const pair of PAIRS) {
    // [SD-PERF] G1/G3 Hyperbot-only rows describe the EMBEDDED Hyperbot
    // runtime (stack readiness, submit round trip, dispatch). Emit them only
    // when the session's own lines prove Hyperbot actually ran:
    //   - hyperbot-ready is a STACK pair: the stack emits hyperbot-start /
    //     hyperbot-ready when it starts the bundled runtime, and
    //     hyperbot-skipped when it does not (external URL / JiuwenSwarm /
    //     source mode). The skipped marker keeps the row (componentSkipped
    //     turns it into skipped) so an external-runtime launch never reads
    //     as a hang; no stack stamp at all means "not a Hyperbot launch" and
    //     the row does not exist.
    //   - hyperbot-submit / hyperbot-dispatch are API pairs: they exist only
    //     when the api side wrote a hyperbot stamp (submit enter/done or the
    //     fixed-route mark), or when the bundled runtime started (stack
    //     hyperbot-start). A JiuwenSwarm / source-mode / old log has neither
    //     and emits no row (same shape as a Linux api-only judgement emitting
    //     no shell rows).
    if (pair.hyperbotOnly) {
      const stackHas = (ev) => session.some((e) => e.domain === "stack" && e.event === ev);
      const apiHas = (ev) => session.some((e) => e.domain === "api" && e.event === ev);
      const emit = pair.component === "hyperbot-ready"
        ? (stackHas("hyperbot-start") || stackHas("hyperbot-ready") || stackHas("hyperbot-skipped"))
        : (stackHas("hyperbot-start") || stackHas("hyperbot-ready")
          || apiHas("hyperbot-submit-enter") || apiHas("hyperbot-submit-done")
          || apiHas("hyperbot-fixed-route-mark"));
      if (!emit) continue;
    }
    // Only launch-domain pairs belong to the launch window: api-domain rows
    // are the first-chat measurement, a different window entirely, so the
    // launch window never classifies them.
    const isLaunchPair = pair.from[0] !== "api" && pair.to[0] !== "api";
    // api pairs search the first chat's window; every other pair the session.
    const scope = pair.from[0] === "api" ? apiScope : session;
    // `scope` is a prefix of `session`, so an index found in it is the same
    // index in `session` — `outside()` and `duration()` can be given either.
    const winFlag = (fromIdx, toIdx) => (isLaunchPair && outside(fromIdx, toIdx) ? { outsideWindow: true } : {});
    // A row that never applied to this launch (screen mismatch / wizard-less
    // launch) has no timestamps to classify, and it is exactly the kind of
    // row the window filter exists to remove: when a window IS known, the
    // "not applicable" sentence describes a row outside it. With no window
    // (the launch never painted) the flag stays off so the hang remains.
    const naFlag = (row) => (isLaunchPair && launchWindow !== null && row.notApplicable
      ? { ...row, outsideWindow: true }
      : row);
    // W12: a pair may name a preferred origin that is not always present.
    // `startupFlow-enter` exists only once the startup work has actually
    // begun; before that point a wizard session is parked on user think-time,
    // which no startup metric may count. Absent the preferred origin the
    // declared `from` still applies, so a log without a wizard is unaffected.
    const from = (pair.fromFallback
      && session.some((e) => e.domain === pair.fromFallback[0] && e.event === pair.fromFallback[1]))
      ? pair.fromFallback
      : pair.from;
    const fromIdx = scope.findIndex(
      (e) => e.domain === from[0] && e.event === from[1],
    );
    if (fromIdx < 0) {
      out.push(naFlag(missing(pair, "from", from, session)));
      continue;
    }
    const toIdx = scope.findIndex(
      (e, i) => i > fromIdx && matchesTo(e, pair),
    );
    if (toIdx < 0) {
      // F13: the `to` event may legitimately PRECEDE its `from` when the
      // two emitters run concurrently (the original shell-ui pairing put
      // AGENT-READY against loadUi-loadURL, fired by independent async
      // paths, measured 2ms apart on the green CI run — either order is a
      // healthy launch). A strict after-from search would call the pair
      // missing and the gate would report HANG on a fine startup. Report the
      // pair with outOfOrder so the verdict layer shows it as a note.
      const beforeIdx = scope.findIndex(
        (e, i) => i < fromIdx && matchesTo(e, pair),
      );
      if (beforeIdx >= 0) {
        out.push({
          component: pair.component,
          durationMs: duration(session, fromIdx, beforeIdx, pair),
          outOfOrder: true,
          ...winFlag(fromIdx, beforeIdx),
        });
        continue;
      }
      out.push(naFlag(missing(pair, "to", pair.from, session)));
      continue;
    }
    const durationMs = duration(session, fromIdx, toIdx, pair);
    // [SD-PERF-③] A screen-restricted pair that settled on an UNLABELLED
    // line could not be attributed to either screen — the log predates the
    // label. The number is kept (refusing it would turn every archived
    // artifact into a missing row), but the row SAYS so, because a reader
    // comparing it against a hand-timed figure needs to know the span was
    // not confirmed to end on the screen this row names.
    const unlabelled = !!pair.toScreen && !session[toIdx].screen;
    // File order is NOT clock order, so an inversion can hide behind an
    // in-order findIndex: a bare line inherits the last seen timestamp
    // (parsePerfLine), and the smoke collector concatenates api.log AFTER the
    // shell.log delta — two ways the array can say "to came second" while the
    // clocks the pair is measured with say otherwise. The SIGN of the duration
    // is the only thing that knows which clock actually ran backwards, so a
    // negative duration marks the pair inverted wherever its two lines sit.
    //
    // This is not a new rule — it is the same contradiction the beforeIdx
    // branch above already reports, caught by a second route. Without it a
    // pair inverted by 10 seconds flows into the verdict layer as a NEGATIVE
    // duration wearing an ordinary ok row, which is the exact shape the
    // verdict layer's threshold exists to refuse.
    out.push(
      durationMs < 0
        ? {
          component: pair.component,
          durationMs,
          outOfOrder: true,
          ...winFlag(fromIdx, toIdx),
        }
        : {
          component: pair.component,
          durationMs: netOfWizardDwell(pair, session[fromIdx], session[toIdx], durationMs, dwellWindow),
          ...(unlabelled ? { unlabelled: true } : {}),
          ...winFlag(fromIdx, toIdx),
        },
    );
  }
  // [SD-PERF-⑤] derived rows: not pairs — computed from a window minus the
  // model time inside it. Appended after the pair rows so a reader of the row
  // list still sees every pair row first.
  for (const row of derivedDurations(session)) out.push(row);
  return out;
}

/**
 * The model time inside one window, as a UNION of intervals.
 *
 * ⑤'s contract is "how long the software itself took, with the model's time
 * removed". The subtraction is only honest if it cannot double-count: a run
 * can make several model requests (the 2026-12-14 archive carries five records
 * in one session, including 502 retries), and two records can overlap. So the
 * intervals are clamped to the window, deduplicated by requestId, then merged
 * — never summed.
 *
 * `calls` counts DISTINCT requests that actually overlap the window, which is
 * what makes "no model time was seen here" a checkable statement rather than an
 * assumption.
 *
 * [SD-PERF-⑤] `modelNames` is the distinct `model` field of those same
 * requests, in first-seen order. It exists because the owner's question was
 * "is this number from the mock or from a real model" — and a report that
 * prints an app-time figure without naming the model cannot answer it. A mock
 * (`sd-mock`, ~10ms round trip) and a real provider (DeepSeek-V4-Pro, 11-15s)
 * produce the SAME app-time number for two completely different reasons, so
 * the name is part of the measurement, not decoration. Empty when no record
 * overlaps, which is exactly `calls === 0`.
 *
 * @param {Array} session - one session's PerfEvent[]
 * @param {number} fromMs - window start (wall clock)
 * @param {number} toMs - window end (wall clock)
 * @returns {{ modelMs: number, calls: number, modelNames: string[] }}
 */
export function modelTimeInWindow(session, fromMs, toMs) {
  const seen = new Set();
  const intervals = [];
  const modelNames = [];
  for (const e of session) {
    if (e.domain !== "model") continue;
    // A duplicated record (a log folded twice, a rotation overlap) must not
    // inflate the count. The union below already protects the TIME; this
    // keeps `calls` an honest number of requests.
    if (e.requestId) {
      if (seen.has(e.requestId)) continue;
      seen.add(e.requestId);
    }
    const start = Math.max(e.startedMs, fromMs);
    const end = Math.min(e.completedMs, toMs);
    if (end <= start) continue;
    intervals.push([start, end]);
    // Only records that actually overlap the window name a model: a record
    // belonging to a DIFFERENT window must not be attributed to this one.
    if (typeof e.modelName === "string" && e.modelName !== "" && !modelNames.includes(e.modelName)) {
      modelNames.push(e.modelName);
    }
  }
  if (intervals.length === 0) return { modelMs: 0, calls: 0, modelNames: [] };
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = intervals[0];
  for (let i = 1; i < intervals.length; i += 1) {
    const [start, end] = intervals[i];
    if (start <= curEnd) {
      curEnd = Math.max(curEnd, end);
      continue;
    }
    total += curEnd - curStart;
    curStart = start;
    curEnd = end;
  }
  total += curEnd - curStart;
  return { modelMs: total, calls: intervals.length, modelNames };
}

/**
 * [SD-PERF-⑤b] Every chat window in one session, in time order.
 *
 * A chat window opens at `run-enqueue-enter` (the API accepted the question)
 * and closes at the NEXT `first-chat-run-end-mark` (the run reached a
 * terminal state). The mark carries no run id, so "next mark after this
 * open" is the only pairing the log supports — which is also why the smoke
 * sends its chats one after another rather than concurrently: two open runs
 * would share one mark and neither window could be cut cleanly.
 *
 * The owner's vocabulary is 「首对话」 (the data dir's 1st chat) vs
 * 「后续对话」 (every later one), and they are different measurements: a
 * cold data dir pays the one-time skills import (2351-4960ms measured), a
 * warm one does not (9-10ms). Windows[0] is the first chat; windows[1..]
 * are later chats.
 *
 * A window that opened but never closed is returned with `endIdx: -1` so the
 * caller can report "started and never finished" instead of silently dropping
 * the run (W18's rule: a failure is never filtered away).
 *
 * @param {Array} session - one session's PerfEvent[]
 * @returns {Array<{startIdx:number, endIdx:number}>}
 */
// Whether one CLOSED chat window answered, judged on its own events only.
// The answered evidence is the `recording-done` pair, which rides `record()`
// on the gateway's success path. A FIXED-route window (hyperbot-agent.ts emits
// `hyperbot-fixed-route` when the run bypasses the SD model gateway) never
// produces that pair by design — perf-verdict.mjs already skips its model
// segments on that mark — so on a fixed-route window the pair's absence is not
// evidence of "not answered" and the window counts as answered. Same rule as
// perf-api-gate.mjs windowOutcome; the two must not disagree about a row.
// Known limit, shared with the api gate: the terminal mark is written for
// every terminal status, so a fixed-route run that was cancelled also reads
// as answered here.
// PR #2603 review, F11: a HALF pair is judged, and outranks the fixed-route
// fallback. `record()` writes the done only after the enter, so either half
// proves record() ran and the other half is a lost write (the api gate's
// windowOutcome returns `half-pair` for it, answered:false). This reader used
// to return true for a half pair on a fixed-route window — the two readers
// disagreed about one row, which the comment above forbids. The route's
// exemption applies only when the pair is absent ALTOGETHER, exactly as in
// windowOutcome.
export function windowAnswered(slice) {
  const has = (ev) => slice.some((e) => e.domain === "api" && e.event === ev);
  const entered = has("recording-done-enter");
  const finished = has("recording-done-done");
  if (entered && finished) return true;
  if (entered || finished) return false; // half pair: judged, not exempt
  return has("hyperbot-fixed-route-mark");
}
export function chatWindows(session) {
  const windows = [];
  for (let i = 0; i < session.length; i++) {
    const e = session[i];
    if (e.domain !== "api" || e.event !== "run-enqueue-enter") continue;
    let endIdx = -1;
    for (let j = i + 1; j < session.length; j++) {
      // Stop at the next open: a mark that belongs to a later run must not
      // close this one (concurrent runs), and an unclosed open has no end.
      if (session[j].domain === "api" && session[j].event === "run-enqueue-enter") break;
      if (session[j].domain === "api" && session[j].event === "first-chat-run-end-mark") { endIdx = j; break; }
    }
    windows.push({ startIdx: i, endIdx });
  }
  return windows;
}

/**
 * [SD-PERF-⑤] `first-chat-app`: the window minus the model's time in it.
 *
 * WHY THIS ROW EXISTS. The owner's hand-timed first chat is 7s with a real
 * model, and the same software measured 13.4-23.7s on the same machine an hour
 * later — the model's own time-to-first-token moved 5080ms -> 11798ms between
 * those runs and nothing in the app changed. Watching the WHOLE window therefore
 * watches the provider, not the software: across nine real windows the window's
 * coefficient of variation was 40.6%, and removing the model segment brought it
 * to 13.4% (cold data dir) / 5.3% (warm). It also made the CI mock comparable
 * to a real model for the first time — mock app 9652ms vs real-model app
 * 2547-10755ms, where the raw windows differed by more than 2x.
 *
 * WHY A SUBTRACTION AND NOT A RE-POINTING. There is no event pair that measures
 * "the app's own time": the model's interval is interleaved with app work
 * (the gateway streams while the recorder writes), so any pair that ended
 * before the model started would drop the app work that follows it. The window
 * is measured; the model segment is measured; the difference is the number.
 *
 * WHAT IS DELIBERATELY NOT SUBTRACTED. `gap:build->first-byte` contains a
 * `POST /llm/<hash>/v1/chat/completions -> 400` line that is NOT a model round
 * trip: jiuwenswarm-model-gateway.ts:415-419 rejects it locally (openjiuwen's
 * image-modality capability probe, `unsupported_image_input`) before any
 * dispatch — the gateway's own test asserts `calls.length === 0`, "a capability
 * rejection must never reach the model". It takes ~1ms and produces no
 * `[model-sse-summary]` record, so it stays in the app's time, where it belongs.
 *
 * MISSING DATA IS NEVER GUESSED. A window with no overlapping model record
 * cannot be split: the row reports `notApplicable` with the reason (so it is
 * `skipped`, never a fabricated number and never a claim that something
 * stalled), and `firstChatAccounting` separately flags `no-model-record` so the
 * gate still fails a run whose ⑤ could not be measured at all.
 */
function derivedDurations(session) {
  // The first-chat row and the later-chat rows are independent facts. Whatever
  // the first chat's state (no window, unclosed, out of order, no model record),
  // the later chats are still measured and still reported: an early return on
  // the first chat used to drop them, and a report with ⑤b silently missing
  // reads as "no later chat was sent" when one was.
  return [...firstChatAppRow(chatWindows(session)[0], session), ...laterChatRows(session, chatWindows(session).slice(1))];
}

/** The ⑤ headline row: the first window minus the model time inside it. */
function firstChatAppRow(first, session) {
  const rows = [];
  if (!first) {
    rows.push({
      component: "first-chat-app",
      durationMs: null,
      notApplicable: true,
      missing: "no run-enqueue-enter (api) in log — this session sent no chat, so ⑤ has no window to subtract from",
    });
    return rows;
  }
  if (first.endIdx < 0) {
    rows.push({
      component: "first-chat-app",
      durationMs: null,
      missing: "to event first-chat-run-end-mark (api) not in log",
    });
    return rows;
  }
  // The SAME window first-chat-e2e measures (its pair is found the same way),
  // so the two rows can never disagree about which run they describe.
  const fromMs = session[first.startIdx].atMs;
  const toMs = session[first.endIdx].atMs;
  const windowMs = toMs - fromMs;
  if (windowMs < 0) {
    rows.push({ component: "first-chat-app", durationMs: windowMs, outOfOrder: true });
    return rows;
  }
  const { modelMs, calls, modelNames } = modelTimeInWindow(session, fromMs, toMs);
  if (calls === 0) {
    rows.push({
      component: "first-chat-app",
      durationMs: null,
      notApplicable: true,
      missing: "no [model-sse-summary] record overlaps this window — ⑤ cannot separate the app's own time from the model's (this build predates the record, or the line was lost)",
    });
    return rows;
  }
  rows.push({
    component: "first-chat-app",
    durationMs: windowMs - modelMs,
    modelMs,
    modelCalls: calls,
    // [SD-PERF-⑤] WHICH model the removed segment came from. Carried on the
    // row (not just the ledger) because the row is what a report prints: an
    // app-time figure with no model name cannot be compared to a hand-timed
    // one — the mock and a real provider reach the same app-time number by
    // completely different routes.
    modelNames,
    windowMs,
  });
  return rows;
}

/**
 * [SD-PERF-⑤b] The LATER chats: `later-chat-e2e` and `later-chat-app`.
 *
 * The owner asked for a duration case for a later chat next to the first one
 * (2026-12-16). Both rows describe the WORST later chat of the session — the
 * one with the largest app-own time — because a gate that reports the best of
 * several runs passes while one of them is slow. Every later window's own
 * numbers ride along on the row (`chats`) so the report can list them.
 *
 * A session with no later chat reports both rows `notApplicable`: the row did
 * not apply (the smoke sent one message, or SD_SMOKE_NO_LATER_CHAT=1), which is
 * a different fact from "a later chat was sent and stalled". A later window
 * that opened but never closed IS reported, as a missing end (a failure, kept).
 */
function laterChatRows(session, later) {
  if (later.length === 0) {
    const why = "no second run-enqueue-enter (api) in log — this session sent no later chat, so ⑤b does not apply";
    return [
      { component: "later-chat-e2e", durationMs: null, notApplicable: true, missing: why },
      { component: "later-chat-app", durationMs: null, notApplicable: true, missing: why },
    ];
  }
  const chats = [];
  const unclosed = [];
  const unanswered = [];
  for (const w of later) {
    if (w.endIdx < 0) {
      unclosed.push(session[w.startIdx].atMs);
      continue;
    }
    // A closed window is a CHAT only if it answered. A run the user cancelled
    // or the model failed also reaches a terminal mark, but it is not a
    // conversation and has no model record to subtract; counting it as a
    // "later chat" would file a cancelled turn's wall-clock under ⑤b. The
    // recording-done pair is the answered evidence (same rule perf-api-gate's
    // windowOutcome applies to tell a cancelled run from an answered one); a
    // fixed-route window answers without it (see windowAnswered).
    const slice = session.slice(w.startIdx, w.endIdx + 1);
    const answered = windowAnswered(slice);
    if (!answered) {
      unanswered.push(session[w.startIdx].atMs);
      continue;
    }
    const fromMs = session[w.startIdx].atMs;
    const toMs = session[w.endIdx].atMs;
    const windowMs = toMs - fromMs;
    const split = modelTimeInWindow(session, fromMs, toMs);
    chats.push({
      windowMs,
      // A closed window with NO model record is not "the model took 0ms" — it
      // is "unknown". Both halves say null so the worst-pick below can never
      // subtract a fabricated zero and call the result a measurement.
      modelMs: split.calls > 0 ? split.modelMs : null,
      appMs: split.calls > 0 ? windowMs - split.modelMs : null,
      modelCalls: split.calls,
      modelNames: split.modelNames,
    });
  }
  // An opened-but-never-closed later chat is a failure to keep, not a run to
  // average away: report it as a missing end (the verdict layer reds it).
  if (unclosed.length > 0) {
    return [
      { component: "later-chat-e2e", durationMs: null, missing: `to event first-chat-run-end-mark (api) not in log — ${unclosed.length} later chat(s) opened but never closed`, chats },
      { component: "later-chat-app", durationMs: null, missing: `to event first-chat-run-end-mark (api) not in log — ${unclosed.length} later chat(s) opened but never closed`, chats },
    ];
  }
  // Every later window closed without answering (cancel, then retry): none of
  // them is a conversation, so there is no later chat to report. That is the
  // same "does not apply" as having sent one message — not a failure.
  if (chats.length === 0) {
    const why = `${unanswered.length} later run(s) reached a terminal mark without answering (cancelled or failed) — no later chat was answered, so ⑤b does not apply`;
    return [
      { component: "later-chat-e2e", durationMs: null, notApplicable: true, missing: why },
      { component: "later-chat-app", durationMs: null, notApplicable: true, missing: why },
    ];
  }
  const e2eRow = { component: "later-chat-e2e", chats };
  const appRow = { component: "later-chat-app", chats };
  // The e2e window is a pure wall-clock span between two api marks; it is
  // measured the moment the window closes, whether or not a model record sits
  // inside it. Only the app row needs the model split. (The first-chat rows work
  // the same way: first-chat-e2e reports a number when first-chat-app is
  // notApplicable.) So the e2e row reports the widest closed window even when
  // the app row below cannot be computed.
  const widest = chats.reduce((a, c) => (c.windowMs > a.windowMs ? c : a));
  e2eRow.durationMs = widest.windowMs;
  const measured = chats.filter((c) => c.appMs !== null);
  if (measured.length === 0) {
    // Windows closed but no model record overlapped any of them: ⑤b's
    // headline cannot be computed. Report it rather than inventing a split.
    const why = "no [model-sse-summary] record overlaps any later-chat window — ⑤b cannot separate the app's own time from the model's";
    return [
      e2eRow,
      { ...appRow, durationMs: null, notApplicable: true, missing: why },
    ];
  }
  // Worst = the largest app-own time. The e2e row reports the SAME chat's
  // window so the two rows always describe one run, never a mix of two.
  const worst = measured.reduce((a, c) => (c.appMs > a.appMs ? c : a));
  e2eRow.durationMs = worst.windowMs;
  appRow.durationMs = worst.appMs;
  appRow.modelMs = worst.modelMs;
  appRow.modelCalls = worst.modelCalls;
  appRow.modelNames = worst.modelNames;
  appRow.windowMs = worst.windowMs;
  return [e2eRow, appRow];
}

/**
 * Whether an event can serve as a pair's TO end.
 *
 * A pair may restrict WHICH occurrence of its `to` event counts. Only the two
 * screen-tagged pairs do: `UI-PAINTED` fires once per launch, but it answers
 * two different questions depending on WHICH screen it landed on, and pairing
 * the wrong one would report a no-user-data launch under the name of a warm
 * start (see the pair table's SD-PERF-③ note).
 *
 * An UNLABELLED line is a log written before the screen label shipped. It
 * cannot be attributed to either screen, so it is accepted here and the row
 * carries `unlabelled` — refusing it would turn every archived artifact into a
 * missing ③/④, and the 14-day history chain still reads those.
 *
 * A pair with NO `toScreen` accepts any occurrence, so every existing pair
 * behaves exactly as before this filter existed.
 */
function matchesTo(event, pair) {
  if (event.domain !== pair.to[0] || event.event !== pair.to[1]) return false;
  if (!pair.toScreen) return true;
  if (event.screen === null || event.screen === undefined) return true;
  return event.screen === pair.toScreen;
}

function missing(pair, end, from = pair.from, session = null) {
  const ev = end === "from" ? from : pair.to;
  // A screen-restricted pair that found its event with the WRONG screen is a
  // different fact from "the event never happened", and a reader chasing a
  // missing ③ row needs to know which. Naming the screen that was painted
  // turns "not in log" from a mystery into a statement about THIS run.
  //
  // `notApplicable` says the row never applied to this launch, which is NOT a
  // hang: a no-user-data launch legitimately never paints the workspace, and a
  // launch with data legitimately never clicks 「下一步」. Without the flag the
  // verdict layer reads both as a missing pair and reds a healthy launch —
  // the W25 shape (a gate that cannot tell "did not apply" from "stalled").
  if (end === "to" && pair.toScreen && session) {
    const painted = session.filter((e) => e.domain === pair.to[0] && e.event === pair.to[1]);
    if (painted.length > 0) {
      const seen = painted.map((e) => e.screen ?? "unlabelled").join(", ");
      return {
        component: pair.component,
        durationMs: null,
        notApplicable: true,
        missing: `${ev[1]} (${ev[0]}) was emitted for screen=${seen}, not screen=${pair.toScreen} — this launch did not reach the screen this row measures`,
      };
    }
  }
  // A wizard-only pair whose FROM is absent. There are TWO different reasons
  // for that and they must not share one sentence, because one of them is a
  // statement about the product and the other about the build:
  //
  //   (a) the launch never opened the wizard — the row has no subject here;
  //   (b) the wizard DID open, but no click was recorded. Either the user
  //       never pressed 「下一步」 (the app is correctly waiting for a human,
  //       nothing stalled), or this build predates the wizard-next-click
  //       stamp — the 2026-12-14 archived no-user-data launch is exactly that
  //       log: wizard-mode-enter at 432ms, no click line, UI-PAINTED at 29419ms.
  //
  // Telling (b) "this launch did not go through the first-run wizard" would be
  // false about a launch that plainly did, and a reader who trusted it would
  // conclude the smoke never exercised the wizard when it did. `wizard-mode-enter`
  // is the evidence that separates them, and it has existed since the wizard.
  if (end === "from" && pair.wizardOnly) {
    const opened = session?.some((e) => e.domain === "shell" && e.event === "wizard-mode-enter") ?? false;
    return {
      component: pair.component,
      durationMs: null,
      notApplicable: true,
      missing: opened
        ? `${from[1]} (${from[0]}) not in log, but wizard-mode-enter is — the wizard opened and startup never began: this build predates the ${from[1]} stamp (or the launch is parked on the wizard page). The row cannot be measured from this log.`
        : `${from[1]} (${from[0]}) not in log — this launch did not go through the first-run wizard, so the row does not apply`,
    };
  }
  // [SD-PERF] G1/G3 hyperbotOnly pairs reach this function only on sessions
  // that carry Hyperbot runtime evidence (componentDurations skips the others),
  // so the generic "event not in log" below is the honest statement: the
  // runtime ran and the event never arrived — a hang.
  return {
    component: pair.component,
    durationMs: null,
    missing: `${end} event ${ev[1]} (${ev[0]}) not in log`,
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
  { component: "agent-ready", from: ["shell", "module-load"], to: ["shell", "AGENT-READY"], fromFallback: ["shell", "startupFlow-enter"] },
  // ui-ready is the launch a user perceives: the moment the machine starts
  // working -> the moment the loading page is gone and the first real screen
  // is drawn. UI-PAINTED is reported by the renderer over the preload bridge
  // — only the frontend can know it, because loadUi-loadURL is stamped BEFORE
  // navigateUi and the SPA then fetches its bundle plus /api/models,
  // /api/settings and /api/providers.
  //
  // agent-ready answers a different question — is the agent cluster reachable
  // — from a poll (watchAgentReady) that runs in PARALLEL with loadUi and
  // never waits for it. Sharing an endpoint made the launch metric count
  // seconds the user had already spent looking at a working interface (a real
  // log measured 4.7s cold / 5.2s warm of exactly that).
  //
  // `fromFallback` (W12): a wizard session parks on the data-dir step for as
  // long as the user thinks, and that think-time is not startup. main.ts:387
  // already solves this for the loadUi line (`startupFlowEnteredAt ??
  // appStartAt`), and its comment records a 34216661ms observation from a
  // session parked for hours. The pair table lagged behind it, so the two
  // launch metrics kept measuring from module-load while the loadUi line in
  // the SAME log measured from startupFlow-enter — one log, two origins.
  // On a real no-user-data launch the gap was 10931ms (59.1%): the user spent
  // 10503ms on the wizard page and every second of it was counted as startup.
  // `startupFlow-enter` is stamped immediately before `showLoading()` (W12:
  // the "正在准备工作环境" heading the user times from), so it is the origin
  // both the user and main.ts agree on. Sessions with no wizard stamp it
  // ~300ms after module-load, so the fallback keeps those unchanged.
  //
  // [SD-PERF-③] `toScreen: "ready"` — this row now ends on the WORKSPACE
  // only. UI-PAINTED fires once per launch, but which screen it landed on
  // answers two different questions, and until the label shipped one row
  // reported whichever one happened to occur. The owner's two hand-timed
  // cold starts stop at two different screens:
  //
  //   有数据冷启动 15.04s  「正在准备工作环境」 → 对话界面      = this row
  //   无数据冷启动   18s   点「下一步」      → 自定义模型配置页 = wizard-ui-ready
  //
  // A no-user-data launch paints `setup` and must NOT report here: doing so
  // filed an 18s no-data measurement under a row a reader compares against
  // the 15.04s with-data figure. `matchesTo` keeps an UNLABELLED line (a log
  // predating the label) accepted, so archived artifacts still read.
  { component: "ui-ready", from: ["shell", "module-load"], to: ["shell", "UI-PAINTED"], fromFallback: ["shell", "startupFlow-enter"], toScreen: "ready" },
  // [SD-PERF-③] The no-user-data cold start, which had NO row at all.
  //
  // The owner times it from the click on 「下一步」 to 「自定义模型配置」
  // appearing (18 s on the 2026-12-14 install). Neither end existed as an
  // event before this work: `wizard-mode-enter` fires when the wizard OPENS
  // (before the user reads or types anything) and `startupFlow-enter` fires
  // only once the handler has probed and created the directory, so pairing
  // either against UI-PAINTED folded in time the measurement must not count.
  // `wizard-next-click` is stamped at the top of the confirm handler, which
  // is the moment the click reaches the main process.
  //
  // `wizardOnly` marks it as a row that simply cannot exist on a launch that
  // skipped the wizard, so `missing()` reports notApplicable rather than a
  // hang. That distinction is load-bearing: the smoke's round 1 seeds
  // wizard-state.json with step=done precisely to SKIP the wizard, so without
  // the flag every existing CI run would red on a row that never applied.
  // [SD-PERF-③ · 用户口径 B 2026-12-16]
  // ③ 无用户数据冷启动：「正在准备工作环境」加载页出现 → 「选择一个模型提供方」
  // 配置页画出 = startupFlow-enter → UI-PAINTED(screen=setup)。
  // 起点不用 wizard-next-click：main.ts 的 startupFlow() 开头先
  // `startupFlowEnteredAt ??= Date.now(); SD_PERF("startupFlow-enter")` 紧接
  // `void showLoading()`，与加载页出现同步；而 wizard-next-click 打在 confirm
  // handler 顶部，后面还有目录探测/创建才轮到 startupFlow，按用户口径属于
  // 启动耗时的起点应为加载页。与 ④ ui-ready 同起点，靠 toScreen 区分
  // setup / ready（两种启动分属两行，各不混报）。
  // 不再需要 wizardOnly：startupFlow-enter 每次启动都有；有数据启动画的是
  // ready 屏，由 toScreen 逻辑给出 notApplicable（画错屏），不是 hang。
  // 保留 wizardOnly=false? 先保留 true 行为：缺 startupFlow-enter 的老日志/夹具
  // 不能变成 hang；实际启动 startupFlow-enter 一定存在。
  { component: "wizard-ui-ready", from: ["shell", "startupFlow-enter"], to: ["shell", "UI-PAINTED"], toScreen: "setup", wizardOnly: true },
  // shell-ui is the interface's OWN render cost: loadUi-loadURL -> UI-PAINTED.
  // Both are SD_PERF lines sharing sdPerfT0, so the subtraction is exact (the
  // legacy `loadUi` line is Date.now()-appStartAt — a different origin, and
  // never a pair half, F5).
  //
  // It used to pair AGENT-READY -> loadUi-loadURL, which made it measure the
  // cluster poll rather than the interface and made it NEGATIVE on every
  // machine where the UI loads before the cluster is reachable (a real log
  // measured -10.5s cold / -10.8s warm). The verdict layer's out-of-order
  // fallback then reported the absolute value as a green row, so the row was
  // never actually judged. UI-PAINTED always follows loadUi-loadURL by
  // construction, so this pair can no longer invert.
  { component: "shell-ui", from: ["shell", "loadUi-loadURL"], to: ["shell", "UI-PAINTED"] },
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
  // [SD-PERF] G1 Hyperbot 内嵌 runtime 就绪段（D1 §4）：stack 已有打点
  // start-stack.mjs:837/850，此前未进 PAIRS / 预算。hang 线取 160s(win)/100s
  // 之外（代码超时 win150/其他90，留余量）。只在打包 Hyperbot 会话出现；
  // JiuwenSwarm 会话没有 hyperbot-* 事件 → 由 hyperbot-skipped 豁免。
  { component: "hyperbot-ready", from: ["stack", "hyperbot-start"], to: ["stack", "hyperbot-ready"], hyperbotOnly: true },
  // [SD-PERF] G3 提交 host execution 往返（agent-build 关闭 → 提交返回）。
  // 此前落在 idle:build->first-byte 匿名 gap 里，慢在哪无可归因。
  { component: "hyperbot-submit", from: ["api", "hyperbot-submit-enter"], to: ["api", "hyperbot-submit-done"], hyperbotOnly: true },
  // [SD-PERF] G3 提交返回到首个模型请求到达网关（含事件流连接 / Worker 启动）。
  // 终点复用网关已有 model-dispatch-enter；fixed 路由不出该段 → 由
  // hyperbot-fixed-route mark 豁免（G4）。
  { component: "hyperbot-dispatch", from: ["api", "hyperbot-submit-done"], to: ["api", "model-dispatch-enter"], hyperbotOnly: true },
];

/**
 * [SD-PERF-⑤] components that are NOT event pairs.
 *
 * `first-chat-app` is a subtraction (window − model time), computed by
 * `derivedDurations`. It is listed here rather than in PAIRS because PAIRS
 * drives `pairEventsOf` / `matchesTo` / `duration`, all of which assume two
 * log lines to pair — a derived row has none.
 *
 * [SD-PERF-⑤b] `later-chat-e2e` / `later-chat-app` are derived too, for the
 * same reason: they describe the session's 2nd+ chat windows, which the PAIRS
 * table cannot express (every pair row takes the FIRST match by design).
 */
const DERIVED_COMPONENTS = ["first-chat-app", "later-chat-e2e", "later-chat-app"];

/** The ⑤b rows, for consumers that must treat the later chat as its own group. */
export const LATER_CHAT_COMPONENTS = ["later-chat-e2e", "later-chat-app"];

export const COMPONENT_NAMES = [...PAIRS.map((p) => p.component), ...DERIVED_COMPONENTS];

/** The raw pair of a component — its from/to events (and the origin fallback
 * / screen a pair carries), or null for a component the table does not pair.
 *
 * The ONLY read access to PAIRS by shape. A consumer that must reason about
 * where a span sits relative to another (the small-metric containment test in
 * perf-metric-glossary.test.mjs) needs the events, not the readable phrase
 * `pairEventsOf` returns, and must not reach into the table by hand — a second
 * reader of PAIRS is a second place the table's shape gets assumed. */
export function pairOf(component) {
  return PAIRS.find((p) => p.component === component) ?? null;
}

/** The two events a component pairs, as one readable phrase.
 *
 * A verdict that says "this pair is inverted" is only actionable if it names
 * which two events — the reader has to go look at those lines. Kept here so
 * the message can never drift from the pair table it describes.
 *
 * A pair with a `fromFallback` (W12) names both origins: which one a given
 * session actually used depends on whether the log carries a wizard stamp, and
 * a message that named only `module-load` would send the reader to the wrong
 * line on exactly the sessions where the fallback applies.
 *
 * A pair with a `toScreen` (SD-PERF-③) names the screen too: `UI-PAINTED`
 * fires once per launch but answers two different questions, so a message that
 * named only the event would send the reader to the wrong PAINT among several
 * that look identical apart from the label. */
export function pairEventsOf(component) {
  const pair = PAIRS.find((p) => p.component === component);
  if (!pair) return component;
  const to = pair.toScreen ? `${pair.to[1]} (screen=${pair.toScreen})` : pair.to[1];
  if (pair.fromFallback) {
    return `${pair.fromFallback[1]} (or ${pair.from[1]} without a wizard) → ${to}`;
  }
  return `${pair.from[1]} → ${to}`;
}

/** The screen a component's pair is restricted to, or null when it is not.
 *
 * Read by the verdict layer to name the screen in the `unlabelled` caveat, so
 * the sentence can never name a screen the pair table does not carry. */
export function pairScreenOf(component) {
  return PAIRS.find((p) => p.component === component)?.toScreen ?? null;
}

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
  // [SD-PERF] G3 The two submission segments, the same pair the row table
  // judges (`hyperbot-submit`, `hyperbot-dispatch`). On a Hyperbot gateway
  // run they tile the `idle:build->first-byte` gap end to end — measured on
  // 2026-12-19: 13ms + 2710ms = 2723ms = the whole gap — so a gap labelled
  // idle is really the host execution round trip plus the wait for the first
  // model request to reach the gateway. Listed here so the ledger shows that
  // attribution (PR #2603 review F3: the rows existed, the ledger did not
  // name them). NESTED, not a split of the gap: a session without Hyperbot
  // evidence has neither pair, and the gap must stay one connected part on
  // every route so the parts still sum to the window. `hyperbot-dispatch`
  // ends at `model-dispatch-enter`, which a FIXED-route window never writes,
  // so it is dropped there (see firstChatAccounting).
  { key: "hyperbot-submit", inside: "idle:build->first-byte", from: "hyperbot-submit-enter", to: "hyperbot-submit-done" },
  { key: "hyperbot-dispatch", inside: "idle:build->first-byte", from: "hyperbot-submit-done", to: "model-dispatch-enter" },
];

const FIRST_CHAT_PARTITION = [...FIRST_CHAT_BEFORE_BUILD, ...FIRST_CHAT_BUILD, ...FIRST_CHAT_AFTER_BUILD];
const FIRST_CHAT_WITHOUT_AGENT_BUILD = [
  ...FIRST_CHAT_BEFORE_BUILD,
  { key: "idle:schedule->first-byte", kind: "gap", from: "run-schedule-done", to: "first-byte-enter" },
  ...FIRST_CHAT_AFTER_BUILD,
];

// [SD-PERF-⑤] A FIXED-route window (hyperbot-agent.ts emits
// `hyperbot-fixed-route` when the run bypasses the SD model gateway) never
// writes the gateway's model segments: no `first-byte` pair, and so no
// `first-byte-done` to open the tail. On the full partition those three parts
// are "missing", the ledger reads `complete: false`, and accountingVerdict
// files a healthy completed run as `incomplete` — the gate exits 1 on a run
// whose every real segment measured clean. The route does not skip time, it
// spends it elsewhere: after the build, the whole run runs to the terminal
// mark. That tail is one part here, so the chain stays connected and the
// parts still sum to the window (the reconciliation the ledger exists for).
// Selected by the window's own events (see firstChatAccounting), never by a
// caller flag, and only for a window that carries the route mark: a gateway
// run missing its first-byte pair is a hang and must stay one.
const FIRST_CHAT_FIXED_ROUTE_TAIL = { key: "tail:build->run-end", kind: "segment", from: "agent-build-done", to: "first-chat-run-end-mark" };
const FIRST_CHAT_FIXED_ROUTE = [...FIRST_CHAT_BEFORE_BUILD, ...FIRST_CHAT_BUILD.slice(0, 2), FIRST_CHAT_FIXED_ROUTE_TAIL];

export const FIRST_CHAT_PARTITION_KEYS = FIRST_CHAT_PARTITION.map((p) => p.key);

/**
 * How far (ms) a ledger span's two events may be inverted before the span is
 * declared contradictory rather than merely concurrent. Mirrors
 * OUT_OF_ORDER_JITTER_MS in perf-verdict.mjs, which cannot be imported here
 * (that module imports this one); a test pins the two numbers together.
 */
export const LEDGER_OUT_OF_ORDER_JITTER_MS = 1000;

/** Wall-clock ms between two named api events, or null when either is absent. */
function apiSpanMs(session, from, to) {
  const fromIdx = session.findIndex((e) => e.domain === "api" && e.event === from);
  if (fromIdx < 0) return { ms: null, missing: `${from} not in log` };
  const toIdx = session.findIndex((e, i) => i > fromIdx && e.domain === "api" && e.event === to);
  if (toIdx < 0) return { ms: null, missing: `${to} not in log` };
  // api is its own process: wall clock is the only clock both sides share.
  // The elapsed= field on the line is a same-line informational value
  // measured from the SEGMENT start, never a pair operand (see duration()).
  const ms = session[toIdx].atMs - session[fromIdx].atMs;
  // [SD-PERF misordered ledger] An INVERTED pair is not a span. The lines keep
  // their file order (the parser pairs on order) while the clocks say the `to`
  // event happened BEFORE the `from` one, and returning the negative number
  // lets the ledger do the one thing it exists to prevent: a negative part and
  // the oversized gap that follows it cancel out to a residual of exactly 0,
  // and the accounting vouches for a window whose parts contradict each other.
  // The jitter line is OUT_OF_ORDER_JITTER_MS (perf-verdict.mjs); the import
  // would be circular, so the same threshold is restated here and a test pins
  // the two to each other.
  if (ms < -LEDGER_OUT_OF_ORDER_JITTER_MS) {
    return { ms: null, missing: `${from} -> ${to} inverted by ${-ms}ms (the ${to} line is stamped first — the two events cannot both belong to one span)` };
  }
  // Within the line the raw difference is kept, sign included. Taking the
  // absolute value here does NOT preserve the reconciliation: each gap is the
  // clock difference between neighbouring events, so an inverted part makes
  // the gap after it SHORTER by twice the inversion, and abs(part) + that gap
  // overshoots the window (measured: residual -200 for a 100ms inversion).
  // The chained partition only adds up when every part is its true clock
  // difference. The row layer reports the absolute value for this case
  // (outOfOrderRow) — it judges one pair in isolation; the ledger reconciles
  // a chain, and a different rule would break the sum.
  return { ms };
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
 * [SD-PERF-⑤] `modelMs` / `appMs` ride the same ledger, because ⑤'s headline
 * number IS `appMs` and a reader who only sees the row cannot tell whether the
 * subtraction happened. They are null (not 0) when no model record overlaps the
 * window: `appMs: 0` would claim the model took no time, while null says the
 * split could not be made. `modelCalls` is 0 in exactly that case, so the
 * difference between "no model time" and "no model record" is checkable, and
 * `modelRecordMissing` names it for the verdict layer.
 *
 * @param {Array} session - one session's PerfEvent[] (splitSessions output)
 * @param {Array} [allEvents] - every event the caller parsed, used ONLY to
 *   count how many chats this data dir had already seen. Defaults to `session`,
 *   which is correct for a caller that passes a whole session. A caller that
 *   SLICES windows (perf-api-gate, real-install-report's chatRuns) MUST pass
 *   its full list: every slice holds exactly one `run-enqueue-enter`, so
 *   counting inside the slice would report "the first chat" for every window
 *   and turn a warm measurement into a cold one.
 * @returns {{ windowMs: number|null, parts: Array, nested: Array,
 *   sumMs: number|null, residualMs: number|null, complete: boolean,
 *   missing: string[], modelMs: number|null, appMs: number|null,
 *   modelCalls: number, modelNames: string[], modelRecordMissing: boolean,
 *   answered: boolean, chatOrdinal: number|null, dataDirCold: boolean|null }}
 */
/** True when the session explicitly records that JiuwenSwarm did not run (stack or api marker). */
export function hasJwSkippedMarker(session) {
  return session.some(
    (e) => (e.domain === "stack" && e.event === "jw-skipped")
      || (e.domain === "api" && e.event === "jw-skipped-mark"),
  );
}

export function firstChatAccounting(session, allEvents = session) {
  // [SD-PERF-⑤b] This ledger describes the FIRST chat only. Every span below
  // takes the first match after its `from`, which is already the first chat's
  // when the log is complete — but if the first chat is MISSING an event (a
  // segment that never finished), the search would run on into a later chat's
  // same-named event and vouch for a run that never did it. Clamping to the
  // first window keeps a missing first-chat event missing. No window at all
  // leaves the session untouched so the "no chat" verdict stays reportable.
  const firstWin = chatWindows(session)[0];
  const scope = firstWin ? session.slice(0, firstWin.endIdx >= 0 ? firstWin.endIdx + 1 : session.length) : session;
  const window = apiSpanMs(scope, "run-enqueue-enter", "first-chat-run-end-mark");
  const jwSkipped = hasJwSkippedMarker(session);
  const hasApiEvent = (event) => scope.some((e) => e.domain === "api" && e.event === event);
  // A non-Swarm path without its own agent-build (e.g. native) joins
  // run-schedule-done -> first-byte-enter directly. Hyperbot emits its own
  // agent-build pair while still carrying jw-skipped, so it keeps the full
  // partition and only omits the Jiuwen-only skills nested segments.
  const withoutAgentBuild = jwSkipped
    && !hasApiEvent("agent-build-enter")
    && !hasApiEvent("agent-build-done");
  // A closed window that took the fixed route has no gateway model segments by
  // design, so it reconciles against the fixed-route partition (see
  // FIRST_CHAT_FIXED_ROUTE). Three conditions, all read off the window: it
  // closed (an unclosed one is a hang whatever route it took), it carries the
  // route mark, and NO gateway first-byte event appears — not the enter, not
  // the done. The exemption is one exact shape; a window that wrote either
  // half of the gateway pair has a defect on the very segment the short ledger
  // leaves out (the api gate judges it, never exempts it), and handing it the
  // short ledger reported complete:true / residual 0 on that defect. Any
  // first-byte event, not a list of two names, so a new gateway phase is
  // refused for the same reason.
  const inFirstWindow = firstWin && firstWin.endIdx >= 0 ? session.slice(firstWin.startIdx, firstWin.endIdx + 1) : [];
  const isGatewayFirstByte = (e) => e.domain === "api" && e.event.startsWith("first-byte-");
  const fixedRoute = inFirstWindow.length > 0
    && inFirstWindow.some((e) => e.domain === "api" && e.event === "hyperbot-fixed-route-mark")
    && !inFirstWindow.some(isGatewayFirstByte);
  const partition = fixedRoute
    ? FIRST_CHAT_FIXED_ROUTE
    : (withoutAgentBuild ? FIRST_CHAT_WITHOUT_AGENT_BUILD : FIRST_CHAT_PARTITION);
  const parts = partition.map((p) => {
    const span = apiSpanMs(scope, p.from, p.to);
    return { key: p.key, kind: p.kind, ms: span.ms, ...(span.missing ? { missing: span.missing } : {}) };
  });
  const partKeys = new Set(partition.map((p) => p.key));
  // Where a nested span sits on THIS partition. Its declared parent is the
  // part that contains it on the full partition; a partition that replaced
  // the parent (the fixed route folds the gateway gap into one build-to-end
  // tail) still has the span inside the part starting at the same anchor, so
  // it nests there instead of vanishing.
  const insideOf = (p) => {
    if (partKeys.has(p.inside)) return p.inside;
    const declared = FIRST_CHAT_PARTITION.find((q) => q.key === p.inside);
    const host = declared && partition.find((q) => q.from === declared.from);
    return host ? host.key : null;
  };
  const nested = FIRST_CHAT_NESTED.filter((p) => {
    if (withoutAgentBuild && p.inside === "agent-build") return false;
    if (jwSkipped && p.inside === "agent-build" && !hasApiEvent(p.from) && !hasApiEvent(p.to)) return false;
    // The gateway's nested detail has no parent on a fixed-route window.
    if (fixedRoute && (p.inside === "first-byte" || p.inside.startsWith("tail:first-byte"))) return false;
    // A nested span is only shown under a part of this partition. Without
    // one there is no place to nest it, and the span itself may be
    // unmeasurable there: `hyperbot-dispatch` ends at `model-dispatch-enter`,
    // which a fixed-route window never writes by design (the row table skips
    // it there — G3/G4), so it is not a missing measurement.
    const inside = insideOf(p);
    if (inside === null) return false;
    if (p.key === "hyperbot-dispatch" && fixedRoute) return false;
    // The Hyperbot submission pair is Hyperbot evidence, not a requirement: a
    // session that never ran the bundled runtime writes none of it and must
    // not read as a missing nested measurement. Keyed on the submit ENTER —
    // the opening of the pair — not on either endpoint: `hyperbot-dispatch`
    // ends at `model-dispatch-enter`, which a JiuwenSwarm window writes too,
    // and keying on "either endpoint" listed an orphan dispatch there.
    if (p.key.startsWith("hyperbot-") && !hasApiEvent("hyperbot-submit-enter")) return false;
    return true;
  }).map((p) => {
    const span = apiSpanMs(scope, p.from, p.to);
    return { key: p.key, inside: insideOf(p), ms: span.ms, ...(span.missing ? { missing: span.missing } : {}) };
  });
  const missing = [];
  if (window.ms === null) missing.push(`window: ${window.missing}`);
  for (const p of parts) if (p.missing) missing.push(`${p.key}: ${p.missing}`);
  // Sum only over a COMPLETE partition: a partial sum silently compared
  // against the window is the exact "looks measured, means nothing" shape
  // the verdict layer refuses everywhere else.
  const complete = window.ms !== null && parts.every((p) => p.ms !== null);
  const sumMs = complete ? parts.reduce((acc, p) => acc + p.ms, 0) : null;
  // [SD-PERF-⑤] the model split. Computed over the SAME window endpoints the
  // ledger reconciles against, so `windowMs === modelMs + appMs` holds by
  // construction whenever both are measured.
  let modelMs = null;
  let appMs = null;
  let modelCalls = 0;
  let modelNames = [];
  let answered = false;
  let chatOrdinal = null;
  // [SD-PERF-⑤b] The ledger describes the FIRST chat window by definition
  // (windows[0]), not "the first pair a findIndex happens to return". With a
  // later chat in the log both agree; naming the window makes it a rule.
  const firstWindow = firstWin;
  if (firstWindow && firstWindow.endIdx >= 0) {
    const fromIdx = firstWindow.startIdx;
    const toIdx = firstWindow.endIdx;
    const split = modelTimeInWindow(session, session[fromIdx].atMs, session[toIdx].atMs);
    modelCalls = split.calls;
    modelNames = split.modelNames;
    if (split.calls > 0) {
      modelMs = split.modelMs;
      appMs = window.ms - split.modelMs;
    }
    // Scanned INSIDE the window, not across the session: a session can hold a
    // second window (the api gate slices on run-enqueue-enter, and a desktop
    // log can carry several chats), and a later window's recording-done must
    // not vouch for this one.
    const inWindow = session.slice(fromIdx, toIdx + 1);
    answered = windowAnswered(inWindow);
    // [SD-PERF-⑤] WHICH chat this is, counted over the caller's FULL event
    // list rather than this window. The owner's own vocabulary is
    // 「首对话」 vs 「后续对话」 and the two are different measurements: on a
    // cold data dir the adapter imports the skills (2351-4960ms measured), on
    // a warm one the import is idempotent (9-10ms), so the same software
    // reports ~10s and ~2.5s for the same question depending only on which
    // chat it was. A report that prints the number without saying which one
    // cannot be compared to a hand timing.
    //
    // Counted by matching THIS window's opening event by identity, not by
    // timestamp: a log folded from two files (shell + api) can carry the same
    // api line twice, and a time comparison would then count the duplicate as
    // an extra chat. Counting all `run-enqueue-enter` up to and including this
    // one is the definition — an enqueue that never answered still consumed a
    // turn of the data dir, so it must not be skipped.
    const fromEvent = session[fromIdx];
    let ordinal = 0;
    let found = false;
    for (const e of allEvents) {
      if (e.domain === "api" && e.event === "run-enqueue-enter") {
        ordinal += 1;
        if (e === fromEvent) { found = true; break; }
      }
    }
    chatOrdinal = found ? ordinal : null;
  }
  return {
    windowMs: window.ms,
    parts,
    nested,
    sumMs,
    residualMs: complete ? window.ms - sumMs : null,
    complete,
    missing,
    modelMs,
    appMs,
    modelCalls,
    // [SD-PERF-⑤] WHICH model produced the segment that was removed. The
    // owner asked for this directly: an app-time figure with no model name
    // cannot be compared to a hand-timed one, because the mock (sd-mock, ~10ms
    // round trip) and a real provider (DeepSeek-V4-Pro, 11-15s) reach the
    // same app-time number by completely different routes. Empty exactly when
    // `modelCalls === 0`, so "no record" and "no name" stay one fact.
    modelNames,
    // [SD-PERF-⑤] A window that was measured but carries NO overlapping model
    // record cannot be split, so ⑤ has no number for it. That is a different
    // fact from "the model took no time" (modelMs: 0, modelCalls > 0) and from
    // "no chat was sent" (this whole ledger is absent). accountingVerdict reads
    // this flag to fail such a run instead of letting ⑤ vanish under a green
    // gate — the metric the owner watches daily would silently stop reporting.
    //
    // Scoped to the Jiuwen path. A session carrying the `jw-skipped` marker
    // runs a non-Jiuwen backend (Hyperbot, native), whose agent is reached
    // through the control API rather than the model gateway, so no
    // [model-sse-summary] record is ever written for it. That absence is the
    // backend's shape, not a lost record, and it must not red a Hyperbot run
    // for failing to produce a Jiuwen artefact. ⑤'s row still says "not
    // measured" for such a window (judgeRows); only the accounting failure
    // is waived.
    //
    // The same holds for a window that took the FIXED route (`fixedRoute`
    // above): it bypasses the gateway by design, so it never writes a model
    // record either. Judged on the window's own route mark, so a fixed-route
    // window is green even when the session carries no `jw-skipped` marker.
    modelRecordMissing: !jwSkipped && !fixedRoute && window.ms !== null && modelCalls === 0,
    // Whether THIS window reconciled against the fixed-route partition: it
    // closed, it carries the route mark, and it wrote no gateway first-byte.
    // Rides the ledger so accountingVerdict can tell a route that has no
    // model record by design from a gateway run whose record was lost.
    fixedRoute,
    // Whether THIS window produced an answer at all, read the same way the api
    // gate's windowOutcome() reads it: `recording-done` only rides record(),
    // which only runs on the success path, so a user-cancelled or 502'd run
    // carries no pair. It is here because accountingVerdict sees ONLY this
    // ledger and must not red a cancelled run for lacking a model record it
    // could never have written.
    answered,
    // [SD-PERF-⑤] WHICH chat this window was, 1-based, and whether that makes
    // it a cold or a warm data dir. `null` when the window's opening event
    // could not be located in `allEvents` (a caller that passed a slice it
    // built itself) — an unknown ordinal must never read as "the first chat".
    chatOrdinal,
    // The cold/warm distinction the owner named: a data dir's FIRST chat pays
    // the skill import (2351-4960ms measured on this machine), every later one
    // is idempotent (9-10ms). It is a fact about the data dir, not about the
    // software, which is why it rides the ledger instead of being folded into
    // any budget line.
    dataDirCold: chatOrdinal === null ? null : chatOrdinal === 1,
  };
}

/** Components whose pair lives in the api domain (first-chat segments).
 * A session with NO api-domain events (a pure launch smoke — no chat was
 * sent) must not judge these: the pair cannot exist because the run never
 * happened, not because anything hung. The verdict layer reads this.
 *
 * [SD-PERF-⑤] `first-chat-app` belongs here too, for the same reason and
 * through the same rule: it is ⑤'s headline row, and a launch-only session has
 * no window to subtract from. Keeping it out of this list would make the
 * no-chat exemption miss it and red every launch-only smoke. */
export const API_DOMAIN_COMPONENTS = [
  ...PAIRS
    .filter((p) => p.from[0] === "api" && p.to[0] === "api")
    .map((p) => p.component),
  ...DERIVED_COMPONENTS,
];
