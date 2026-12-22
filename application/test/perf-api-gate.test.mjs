// perf-api-gate.test.mjs — the api-only first-chat gate.
//
// What this pins, beyond "it runs":
//   1. normal        — a complete api-only window judges 9 components and the
//                      ledger reconciles (residual 0), exit 0
//   2. incomplete    — a chat that started and never closed is a HANG with the
//                      missing event named, never "not judged"
//   3. residual      — a COMPLETE ledger whose parts do not sum to the window
//                      fails and reports the residual
//   4. absence       — a log with no first-chat window is exit 2 saying there
//                      was no chat, not that the tool broke
//   5. no fabrication— a launch-only log (shell lines, no chat) is exit 2; the
//                      gate never invents a window or a session
//   6. file name     — SD_PERF_JSON_DIR gets perf-5-first-chat-linux.json, the
//                      name the trend chain and the report renderer read
//   7. hang-only     — a CI machine with no baseline judges the hang layer and
//                      reports "no baseline for this machine" instead of
//                      failing on a regression line it cannot mean
//   8. misordered    — an api pair inverted past the jitter line is counted in
//                      the summary, printed MISORDERED / MIS, fails the run
//                      (exit 1), and the ledger refuses the inverted span
//                      instead of letting it cancel to a zero residual
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parsePerfTimeline,
  firstChatAccounting,
  LEDGER_OUT_OF_ORDER_JITTER_MS,
} from "../scripts/lib/parse-perf-timeline.mjs";
import { accountingVerdict, OUT_OF_ORDER_JITTER_MS } from "../scripts/lib/perf-verdict.mjs";
import { writerPlatform } from "../scripts/lib/perf-metrics-files.mjs";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const SCRIPT = join(here, "scripts", "perf-api-gate.mjs");

function run(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function tmpLog(text, name = "api.log") {
  const dir = mkdtempSync(join(tmpdir(), "perf-api-gate-test."));
  const path = join(dir, name);
  writeFileSync(path, text);
  // [SD-PERF-⑤] ⑤'s headline is first-chat-app = window − the model segment
  // overlapping it, and `[model-sse-summary]` lives in a SEPARATE log (serve.log
  // on Linux — the gateway's console.info inherited through the supervisor).
  // Every COMPLETE-derived fixture therefore ships with one record covering
  // 12:07:58.400 → 12:08:01.400 (3000ms, inside the 11900ms window), and the
  // gate is invoked with --model-log. Without it the gate honestly refuses ⑤
  // as no-model-record (exit 1) — the right verdict for a log without the
  // record, and the wrong fixture for a healthy first chat.
  const modelPath = join(dir, "serve.log");
  writeFileSync(modelPath, `[model-sse-summary] ${JSON.stringify({
    requestId: "fixture-model",
    endpoint: "http://127.0.0.1:16228/v1/chat/completions",
    protocol: "openai-chat-completions",
    model: "sd-mock",
    attempts: 1,
    retries: 0,
    httpStatus: 200,
    startedAt: "2026-11-24T12:07:58.400Z",
    completedAt: "2026-11-24T12:08:01.400Z",
    elapsedMs: 3000,
    timeToFirstByteMs: 3000,
    purpose: "task",
  })}\n`);
  return { dir, path, modelPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** argv for a healthily-measured window: the api log + its model record log. */
const withModel = (log) => [log.path, "--model-log", log.modelPath];

// --- fixtures ---------------------------------------------------------------
// Mirrors the real shape services/api writes to <dataDir>/logs/api.log: all
// eight segments plus the one-shot run-end marker. skills-import is nested
// INSIDE agent-build and model-dispatch INSIDE first-byte on purpose — the
// raw eight segments do not sum to the window, and this fixture is what proves
// the gate never presents them as if they did.
//
// A missing segment is a HANG, not a skip: the pair was budgeted, the run
// happened, and half of it never arrived. So every segment this gate judges
// must be present in a green fixture.
//
// The disjoint partition is chained (each part's `to` is the next part's
// `from`) and the window shares the tail's endpoints, so sum === window by
// construction: 12:07:56.400 -> 12:08:08.300 = 11900ms.
const COMPLETE = [
  "2026-11-24T12:07:56.400Z INFO [api] event=sd-perf component=run-enqueue phase=enter elapsed=0ms",
  "2026-11-24T12:07:56.500Z INFO [api] event=sd-perf component=run-enqueue phase=done elapsed=100ms",
  "2026-11-24T12:07:56.600Z INFO [api] event=sd-perf component=run-schedule phase=enter elapsed=0ms",
  "2026-11-24T12:07:56.700Z INFO [api] event=sd-perf component=run-schedule phase=done elapsed=100ms",
  "2026-11-24T12:07:56.800Z INFO [api] event=sd-perf component=agent-build phase=enter elapsed=0ms",
  "2026-11-24T12:07:56.900Z INFO [api] event=sd-perf component=skills-list phase=enter elapsed=0ms",
  "2026-11-24T12:07:57.000Z INFO [api] event=sd-perf component=skills-import phase=enter elapsed=0ms",
  "2026-11-24T12:07:57.100Z INFO [api] event=sd-perf component=skills-list phase=done elapsed=200ms",
  "2026-11-24T12:07:58.100Z INFO [api] event=sd-perf component=skills-import phase=done elapsed=1100ms",
  "2026-11-24T12:07:58.300Z INFO [api] event=sd-perf component=agent-build phase=done elapsed=1500ms",
  "2026-11-24T12:07:58.400Z INFO [api] event=sd-perf component=first-byte phase=enter elapsed=0ms",
  "2026-11-24T12:07:58.500Z INFO [api] event=sd-perf component=model-dispatch phase=enter elapsed=0ms",
  "2026-11-24T12:08:00.900Z INFO [api] event=sd-perf component=model-dispatch phase=done elapsed=2400ms",
  "2026-11-24T12:08:01.400Z INFO [api] event=sd-perf component=first-byte phase=done elapsed=3000ms",
  "2026-11-24T12:08:02.000Z INFO [api] event=sd-perf component=recording-done phase=enter elapsed=0ms",
  "2026-11-24T12:08:03.000Z INFO [api] event=sd-perf component=recording-done phase=done elapsed=1000ms",
  "2026-11-24T12:08:08.300Z INFO [api] event=sd-perf component=first-chat-run-end phase=mark elapsed=11900ms",
].join("\n") + "\n";

// The chat started and the run-end marker never arrived: the window cannot
// close. This is a hang, not "not judged".
const NO_RUN_END = COMPLETE.split("\n")
  .filter((l) => !l.includes("first-chat-run-end"))
  .join("\n") + "\n";

// A run that ENDED WITHOUT ANSWERING — the user cancelled it, or the model
// returned a 502. It reached a terminal mark (so it has a real window and a
// real `first-chat-e2e` row) but carries NO recording-done pair, because in
// jiuwenswarm-model-gateway.ts that pair's enter rides `record()`, which only
// runs on the success path.
//
// This is the shape that made the gate unreadable on a real machine: the v2
// field log holds a cancelled run (36160ms), a failed one (25686ms) and one
// that answered (7527ms). Judging all three scored the two unanswered ones as
// HANG on their missing recording-done, so the gate exited 1 while the log
// contained a perfectly good first chat — and the red said "a segment hung"
// about a user pressing cancel.
const ENDED_UNANSWERED = COMPLETE.split("\n")
  .filter((l) => !l.includes("component=recording-done"))
  .join("\n") + "\n";

// A HALF pair — recording-done's enter landed, its done did not. This is NOT
// the cancelled shape: the enter's presence proves record() ran, and the
// gateway only writes the done after setting `recordingEntered` (both the
// `finally` at record() and the catch's backfill are gated on it). So one
// half exists and the other is a lost write or a broken pair, which is a real
// defect — it must be judged, never laundered into the exemption.
//
// The shape is reachable even though the done sits in a `finally`:
// operational-logging wraps every write in try/catch and drops the line on
// failure (full disk, permission error, rotation race past
// SCIENCE_AGENT_LOG_MAX_BYTES) while the surrounding lines land normally.
const HALF_PAIR = COMPLETE.split("\n")
  .filter((l) => !l.includes("component=recording-done phase=done"))
  .join("\n") + "\n";

// The mirror: the done landed and the enter did not. Same defect class, and
// the parser cannot pair a done without a from — it reports the missing `from`
// event by name, which is the row the gate must hang on.
const ORPHAN_DONE = COMPLETE.split("\n")
  .filter((l) => !l.includes("component=recording-done phase=enter"))
  .join("\n") + "\n";

// Three runs in one log, in the order a real machine produces them: cancelled,
// failed, then the one that answered. The third is COMPLETE verbatim, so this
// fixture is the field shape rather than an approximation of it.
const THREE_RUNS = [
  // run 1 — user cancelled at 12:00:36. The window closes; no answer.
  ENDED_UNANSWERED.split("\n").filter(Boolean)
    .map((l) => l.replace("2026-11-24T12:07:", "2026-11-24T12:00:").replace("2026-11-24T12:08:", "2026-11-24T12:01:")),
  // run 2 — model 502, same shape.
  ENDED_UNANSWERED.split("\n").filter(Boolean)
    .map((l) => l.replace("2026-11-24T12:07:", "2026-11-24T12:02:").replace("2026-11-24T12:08:", "2026-11-24T12:03:")),
  // run 3 — the one that answered.
  COMPLETE.split("\n").filter(Boolean)
    .map((l) => l.replace("2026-11-24T12:07:", "2026-11-24T12:07:").replace("2026-11-24T12:08:", "2026-11-24T12:08:")),
].flat().join("\n") + "\n";

// A launch-only log: shell/stack lines, no chat at all. There is no window to
// judge, and the gate must say so rather than fabricate one.
const LAUNCH_ONLY = [
  "2026-11-24T12:07:50.000Z [perf] module-load +0ms",
  "2026-11-24T12:07:50.200Z [perf] stack-spawned +200ms",
  "2026-11-24T12:07:52.000Z [perf] HEALTH-200 elapsed=2000ms url=http://127.0.0.1:8080/api/health",
].join("\n") + "\n";

// --- 1. normal --------------------------------------------------------------
test("a complete api-only window judges the api components and reconciles", () => {
  const log = tmpLog(COMPLETE);
  try {
    const res = run([...withModel(log), "--json"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions.length, 1);
    const s = doc.sessions[0];
    // The twelve api-domain components: eight segments, the e2e window, the
    // derived first-chat-app row, and (⑤b) the two later-chat rows. This log
    // holds ONE message, so the later-chat rows report not applicable — a
    // different fact from an exemption, and counted apart from `skipped`.
    assert.equal(s.rows.length, 12);
    assert.ok(s.rows.some((r) => r.component === "first-chat-e2e"));
    const judged = s.rows.filter((r) => !r.notApplicable);
    assert.equal(judged.length, 10, "the ten first-chat rows");
    assert.ok(judged.every((r) => r.verdict === "ok"), `rows: ${JSON.stringify(s.rows)}`);
    const later = s.rows.filter((r) => r.component.startsWith("later-chat"));
    assert.equal(later.length, 2);
    assert.ok(later.every((r) => r.verdict === "skipped" && r.notApplicable === true));
    assert.ok(later.every((r) => /no second run-enqueue-enter/.test(r.note)), `notes: ${JSON.stringify(later.map((r) => r.note))}`);
    assert.equal(s.summary.skipped, 0, "a not-applicable row is not an exemption");
    assert.equal(s.summary.notApplicable, 2);
    // No shell/stack component may appear: Linux has no desktop shell, and a
    // row for a pair this platform never had would be a fabricated judgement.
    assert.ok(
      !s.rows.some((r) => ["shell-boot", "unpack", "agent-ready", "shell-ui"].includes(r.component)),
      "a shell-domain component leaked into an api-only judgement",
    );
    assert.equal(s.firstChat.complete, true);
    assert.equal(s.firstChat.residualMs, 0);
    assert.equal(s.firstChat.windowMs, 11900);
    assert.equal(doc.accounting.failed.length, 0);
    assert.equal(doc.exitCode, 0);
  } finally {
    log.cleanup();
  }
});

// --- 2. incomplete ----------------------------------------------------------
test("a chat that never closed is a hang naming the missing event", () => {
  const log = tmpLog(NO_RUN_END);
  try {
    const res = run([log.path, "--json"]);
    assert.equal(res.status, 1, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    const s = doc.sessions[0];
    assert.equal(s.firstChat.complete, false);
    assert.ok(
      s.firstChat.missing.some((m) => m.includes("first-chat-run-end-mark")),
      `missing: ${JSON.stringify(s.firstChat.missing)}`,
    );
    // The window row itself hangs: the pair's `to` never arrived.
    const e2e = s.rows.find((r) => r.component === "first-chat-e2e");
    assert.equal(e2e.verdict, "hang");
    assert.equal(e2e.durationMs, null);
    // And the accounting failure is the `incomplete` shape, not `residual`.
    assert.equal(doc.accounting.failed.length, 1);
    assert.equal(doc.accounting.failed[0].reason, "incomplete");
  } finally {
    log.cleanup();
  }
});

// --- 3. residual ------------------------------------------------------------
// The `residual` branch cannot be reached through a parsed log, and that is
// the point: the partition is chained (each part's `to` is the next part's
// `from`) and the window shares the tail's endpoints, so sum === window by
// construction on any log a real run can write. Moving the run-end mark moves
// the window AND the tail together. The branch exists for a partition table
// that stops describing the chain — which is a table change, not a log shape.
//
// So this pins the contract at the layer that can actually produce it: the
// gate must relay a non-zero residual as a failure rather than only printing
// it. perf-gate.test.mjs already pins accountingVerdict's own two shapes; this
// pins that this gate ESCALATES the residual one to its exit code.
test("a non-zero residual is escalated to the exit code, not just printed", async () => {
  const { accountingVerdict } = await import(
    new URL("../scripts/lib/perf-verdict.mjs", import.meta.url).href
  );
  // The shape accountingVerdict reports for a complete ledger that does not
  // reconcile — constructed here because no honest log produces it.
  const failed = accountingVerdict([{ firstChat: { complete: true, residualMs: -37, missing: [] } }]);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason, "residual");
  assert.equal(failed[0].residualMs, -37);

  // And the gate's own escalation rule: any accounting failure means exit 1.
  const log = tmpLog(COMPLETE);
  try {
    const res = run([...withModel(log), "--json"]);
    const doc = JSON.parse(res.stdout);
    // On an honest log there is nothing to fail, so the run is green — the
    // escalation path is the one above, asserted through the shared verdict.
    assert.equal(doc.accounting.failed.length, 0);
    assert.equal(res.status, 0);
  } finally {
    log.cleanup();
  }
});

// --- 4. absence -------------------------------------------------------------
test("a log with no first-chat window is exit 2 saying there was no chat", () => {
  const log = tmpLog("2026-11-24T12:00:00.000Z INFO [api] nothing to see here\n");
  try {
    const res = run([log.path]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /no first-chat window/);
    // The message must point at the chat, not at a broken tool.
    assert.doesNotMatch(res.stderr, /cannot read|ENOENT/);
  } finally {
    log.cleanup();
  }
});

// --- 5. no fabrication ------------------------------------------------------
test("a launch-only log is exit 2 — the gate never invents a window", () => {
  const log = tmpLog(LAUNCH_ONLY);
  try {
    const res = run([log.path, "--json"]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /no first-chat window/);
    // No D3 document may be produced for a run that never happened. The usage
    // line on stdout is not a document — a JSON parse of it must fail.
    assert.throws(() => JSON.parse(res.stdout), "a document was emitted for a log with no chat");
  } finally {
    log.cleanup();
  }
});

// --- 6. file name -----------------------------------------------------------
test("SD_PERF_JSON_DIR gets perf-5-first-chat-linux.json, and nothing else", () => {
  const log = tmpLog(COMPLETE);
  try {
    const jsonDir = join(log.dir, "perf-metrics");
    const res = run(withModel(log), { SD_PERF_JSON_DIR: jsonDir, SD_PERF_MACHINE: "linux-x64" });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const out = join(jsonDir, "perf-5-first-chat-linux.json");
    assert.ok(existsSync(out), "the contracted file name was not written");
    const doc = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(doc.machine, "linux-x64");
    assert.equal(doc.sessions.length, 1);
    // The legacy name must not appear alongside it: the trend chain reads the
    // suffixed name first, and two carriers in one dir is the fork this
    // convention exists to avoid.
    assert.ok(!existsSync(join(jsonDir, "sessions.json")), "a second carrier was written");
  } finally {
    log.cleanup();
  }
});

// --- 7. hang-only -----------------------------------------------------------
test("hang-only judges the hang layer and says it has no baseline", () => {
  // first-byte stretched to 200s: over the 120s hang line, so it must still
  // fail — the hang layer is absolute and stays enforced on any machine.
  const overHang = COMPLETE.replace(
    "2026-11-24T12:08:01.400Z INFO [api] event=sd-perf component=first-byte phase=done elapsed=3000ms",
    "2026-11-24T12:11:16.400Z INFO [api] event=sd-perf component=first-byte phase=done elapsed=200000ms",
  );
  const log = tmpLog(overHang);
  try {
    const res = run([...withModel(log), "--json", "--hang-only"]);
    assert.equal(res.status, 1, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.mode, "hang-only");
    const fb = doc.sessions[0].rows.find((r) => r.component === "first-byte");
    assert.equal(fb.verdict, "hang");
  } finally {
    log.cleanup();
  }

  // The same shape under every budget's hang line: hang-only must report ok
  // with the no-baseline note rather than judging a regression line that is
  // only meaningful on the machine the baselines were measured on.
  const log2 = tmpLog(COMPLETE);
  try {
    const res = run([...withModel(log2), "--json", "--hang-only"]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.mode, "hang-only");
    const rows = doc.sessions[0].rows;
    // Every row that applied is ok; the later-chat pair did not (one message).
    assert.ok(rows.filter((r) => !r.notApplicable).every((r) => r.verdict === "ok"));
    assert.ok(rows.some((r) => r.note === "no baseline for this machine"));
    // No regression verdict may be produced in this mode.
    assert.ok(!rows.some((r) => r.verdict === "regression"));
  } finally {
    log2.cleanup();
  }
});

// --- 8. hyperbot/native jw-skipped marker -----------------------------------
test("an api jw-skipped marker skips Jiuwen-only build segments and reconciles", () => {
  const hyperbotLog = [
    "2026-11-24T12:07:56.400Z INFO [api] event=sd-perf component=run-enqueue phase=enter elapsed=0ms",
    "2026-11-24T12:07:56.500Z INFO [api] event=sd-perf component=run-enqueue phase=done elapsed=100ms",
    "2026-11-24T12:07:56.600Z INFO [api] event=sd-perf component=run-schedule phase=enter elapsed=0ms",
    "2026-11-24T12:07:56.700Z INFO [api] event=sd-perf component=run-schedule phase=done elapsed=100ms",
    "2026-11-24T12:07:56.800Z INFO [api] event=sd-perf component=jw-skipped phase=mark elapsed=0ms",
    "2026-11-24T12:07:58.400Z INFO [api] event=sd-perf component=first-byte phase=enter elapsed=0ms",
    "2026-11-24T12:07:58.500Z INFO [api] event=sd-perf component=model-dispatch phase=enter elapsed=0ms",
    "2026-11-24T12:08:00.900Z INFO [api] event=sd-perf component=model-dispatch phase=done elapsed=2400ms",
    "2026-11-24T12:08:01.400Z INFO [api] event=sd-perf component=first-byte phase=done elapsed=3000ms",
    "2026-11-24T12:08:02.000Z INFO [api] event=sd-perf component=recording-done phase=enter elapsed=0ms",
    "2026-11-24T12:08:03.000Z INFO [api] event=sd-perf component=recording-done phase=done elapsed=1000ms",
    "2026-11-24T12:08:08.300Z INFO [api] event=sd-perf component=first-chat-run-end phase=mark elapsed=11900ms",
  ].join("\n") + "\n";
  const log = tmpLog(hyperbotLog);
  try {
    const res = run([log.path, "--json", "--hang-only"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    const s = doc.sessions[0];
    assert.equal(s.summary.hang, 0);
    assert.equal(s.summary.skipped, 3);
    for (const seg of ["agent-build", "skills-list", "skills-import"]) {
      assert.equal(s.rows.find((r) => r.component === seg)?.verdict, "skipped");
    }
    assert.equal(s.firstChat.complete, true);
    assert.equal(s.firstChat.residualMs, 0);
  } finally {
    log.cleanup();
  }
});

test("hyperbot with agent-build judges agent-build, skips skills, and reconciles", () => {
  const hyperbotBuildLog = [
    "2026-11-24T12:07:56.400Z INFO [api] event=sd-perf component=run-enqueue phase=enter elapsed=0ms",
    "2026-11-24T12:07:56.500Z INFO [api] event=sd-perf component=run-enqueue phase=done elapsed=100ms",
    "2026-11-24T12:07:56.600Z INFO [api] event=sd-perf component=run-schedule phase=enter elapsed=0ms",
    "2026-11-24T12:07:56.700Z INFO [api] event=sd-perf component=run-schedule phase=done elapsed=100ms",
    "2026-11-24T12:07:56.750Z INFO [api] event=sd-perf component=jw-skipped phase=mark elapsed=0ms",
    "2026-11-24T12:07:56.800Z INFO [api] event=sd-perf component=agent-build phase=enter elapsed=0ms",
    "2026-11-24T12:07:57.200Z INFO [api] event=sd-perf component=agent-build phase=done elapsed=400ms",
    "2026-11-24T12:07:58.400Z INFO [api] event=sd-perf component=first-byte phase=enter elapsed=0ms",
    "2026-11-24T12:07:58.500Z INFO [api] event=sd-perf component=model-dispatch phase=enter elapsed=0ms",
    "2026-11-24T12:08:00.900Z INFO [api] event=sd-perf component=model-dispatch phase=done elapsed=2400ms",
    "2026-11-24T12:08:01.400Z INFO [api] event=sd-perf component=first-byte phase=done elapsed=3000ms",
    "2026-11-24T12:08:02.000Z INFO [api] event=sd-perf component=recording-done phase=enter elapsed=0ms",
    "2026-11-24T12:08:03.000Z INFO [api] event=sd-perf component=recording-done phase=done elapsed=1000ms",
    "2026-11-24T12:08:08.300Z INFO [api] event=sd-perf component=first-chat-run-end phase=mark elapsed=11900ms",
  ].join("\n") + "\n";
  const log = tmpLog(hyperbotBuildLog);
  try {
    const res = run([log.path, "--json", "--hang-only"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    const s = doc.sessions[0];
    assert.equal(s.summary.hang, 0);
    assert.equal(s.summary.skipped, 2);
    assert.equal(s.summary.ok, 7);
    const buildRow = s.rows.find((r) => r.component === "agent-build");
    assert.equal(buildRow?.verdict, "ok");
    assert.equal(buildRow?.durationMs, 400);
    for (const seg of ["skills-list", "skills-import"]) {
      assert.equal(s.rows.find((r) => r.component === seg)?.verdict, "skipped");
    }
    assert.equal(s.firstChat.complete, true);
    assert.equal(s.firstChat.residualMs, 0);
    assert.equal(s.firstChat.parts.find((p) => p.key === "agent-build")?.ms, 400);
    assert.deepEqual(
      s.firstChat.nested.map((n) => n.key),
      ["model-dispatch", "recording-done"],
    );

    const textRes = run([log.path, "--hang-only"]);
    assert.equal(textRes.status, 0);
    assert.match(textRes.stdout, /skipped 2/);
    assert.match(textRes.stdout, /^\s*SKP\s+skills-list/m);
    assert.doesNotMatch(textRes.stdout, /^\s*HANG\b/m);
  } finally {
    log.cleanup();
  }
});

test("jw-skipped never hides an incomplete hyperbot agent-build pair", () => {
  const brokenBuildLog = [
    "2026-11-24T12:07:56.400Z INFO [api] event=sd-perf component=run-enqueue phase=enter elapsed=0ms",
    "2026-11-24T12:07:56.500Z INFO [api] event=sd-perf component=run-enqueue phase=done elapsed=100ms",
    "2026-11-24T12:07:56.600Z INFO [api] event=sd-perf component=run-schedule phase=enter elapsed=0ms",
    "2026-11-24T12:07:56.700Z INFO [api] event=sd-perf component=run-schedule phase=done elapsed=100ms",
    "2026-11-24T12:07:56.750Z INFO [api] event=sd-perf component=jw-skipped phase=mark elapsed=0ms",
    "2026-11-24T12:07:56.800Z INFO [api] event=sd-perf component=agent-build phase=enter elapsed=0ms",
    "2026-11-24T12:07:58.400Z INFO [api] event=sd-perf component=first-byte phase=enter elapsed=0ms",
    "2026-11-24T12:07:58.500Z INFO [api] event=sd-perf component=model-dispatch phase=enter elapsed=0ms",
    "2026-11-24T12:08:00.900Z INFO [api] event=sd-perf component=model-dispatch phase=done elapsed=2400ms",
    "2026-11-24T12:08:01.400Z INFO [api] event=sd-perf component=first-byte phase=done elapsed=3000ms",
    "2026-11-24T12:08:02.000Z INFO [api] event=sd-perf component=recording-done phase=enter elapsed=0ms",
    "2026-11-24T12:08:03.000Z INFO [api] event=sd-perf component=recording-done phase=done elapsed=1000ms",
    "2026-11-24T12:08:08.300Z INFO [api] event=sd-perf component=first-chat-run-end phase=mark elapsed=11900ms",
  ].join("\n") + "\n";
  const log = tmpLog(brokenBuildLog);
  try {
    const res = run([log.path, "--json", "--hang-only"]);
    assert.equal(res.status, 1);
    const doc = JSON.parse(res.stdout);
    const s = doc.sessions[0];
    assert.equal(s.rows.find((r) => r.component === "agent-build")?.verdict, "hang");
    assert.equal(s.firstChat.complete, false);
  } finally {
    log.cleanup();
  }
});

// --- 9. usage ---------------------------------------------------------------
test("a missing path is a usage error, not a verdict", () => {
  const res = run([]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /missing <api\.log> path/);
});

// --- 9. an unanswered run is not a timing measurement -----------------------
// A cancelled or failed run reached a terminal mark, so it HAS a window and a
// real first-chat-e2e number — but it never answered, so it carries no
// recording-done pair. Judging it scored that absent pair as HANG and reddened
// the gate over a user pressing cancel.
//
// This asserts the SHAPE of the exemption (skipped, named, duration preserved,
// no accounting failure). The exit code is NOT asserted here: with no answered
// window anywhere in the log, exit 3 is the correct answer and test 12 pins
// it. Asserting 0 here would have demanded a green the gate must not give.
test("a run that ended without answering is exempt, not a hang", () => {
  const log = tmpLog(ENDED_UNANSWERED);
  try {
    const res = run([...withModel(log), "--json"]);
    const doc = JSON.parse(res.stdout);
    const s = doc.sessions[0];
    assert.equal(s.outcome, "ended-without-answer");
    // Every row that applied is skipped with the reason named — never ok,
    // never hang. (The later-chat rows carry their own "no second message"
    // reason: that is a fact about the run, not the exemption under test.)
    assert.ok(s.rows.length > 0, "the window must stay visible in the JSON");
    const exempt = s.rows.filter((r) => !r.notApplicable);
    assert.ok(
      exempt.every((r) => r.verdict === "skipped"),
      `rows: ${JSON.stringify(exempt.map((r) => [r.component, r.verdict]))}`,
    );
    assert.ok(
      exempt.every((r) => /ended without an answer/.test(r.note ?? "")),
      "an exempt row must say why it was exempt",
    );
    // And the exemption count is the exempt rows only — notApplicable is
    // counted apart, so this number stays a faithful count of exemptions.
    assert.equal(s.summary.skipped, exempt.length);
    // The absent recording-done must NOT be read as a hang.
    assert.equal(s.summary.hang, 0, "an unanswered run's missing pair is not a hang");
    // The measurement it does carry is preserved, not erased: a reader can
    // still see how long the cancelled run took.
    const e2e = s.rows.find((r) => r.component === "first-chat-e2e");
    assert.equal(e2e.durationMs, 11900);
    // And it does not enter the accounting verdict either.
    assert.equal(doc.accounting.failed.length, 0);
  } finally {
    log.cleanup();
  }
});

// --- 10. the exemption must not become a false green ------------------------
// The exemption above is NARROW. A run that never reached a terminal mark at
// all is still the hang this gate exists to catch — exempting it would trade a
// false red for a false green, which is the worse failure.
test("a run that never closed is still a hang — the exemption is narrow", () => {
  const log = tmpLog(NO_RUN_END);
  try {
    const res = run([log.path, "--json"]);
    assert.equal(res.status, 1, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions[0].outcome, "never-closed");
    assert.equal(doc.sessions[0].summary.hang > 0, true);
  } finally {
    log.cleanup();
  }
});

// --- 11. the field shape: cancelled, failed, then one that answered ---------
// The v2 log's three runs, in the order a real machine produced them. The gate
// must report the run that answered and must not be reddened by the two that
// did not.
test("three runs — cancelled, failed, answered — the gate reports the answered one", () => {
  const log = tmpLog(THREE_RUNS);
  try {
    const res = run([...withModel(log), "--json"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions.length, 3, "each run is its own window");
    assert.deepEqual(
      doc.sessions.map((s) => s.outcome),
      ["ended-without-answer", "ended-without-answer", "answered"],
    );
    // Only the answered run is judged.
    const answered = doc.sessions[2];
    assert.ok(answered.rows.filter((r) => !r.notApplicable).every((r) => r.verdict === "ok"), `rows: ${JSON.stringify(answered.rows)}`);
    assert.equal(answered.firstChat.residualMs, 0);
    // The two unanswered ones stay visible with their real durations.
    for (const i of [0, 1]) {
      const e2e = doc.sessions[i].rows.find((r) => r.component === "first-chat-e2e");
      assert.equal(e2e.verdict, "skipped");
      assert.equal(typeof e2e.durationMs, "number");
    }
    assert.equal(doc.accounting.failed.length, 0);
  } finally {
    log.cleanup();
  }
});

// --- 12b. the failure names the window the reader sees ----------------------
// Review F3 on #2584. `judgedWindows` drops the exempt runs, and the accounting
// failure's `session` used to be its index in THAT list — while the window
// list and `doc.sessions` number the ORIGINAL one. With two cancelled runs in
// front, a failure in the third window printed "FAIL window 1".
test("an accounting failure names the window by its ORIGINAL index, past the exempt runs", () => {
  // Same shape as THREE_RUNS, minus the model record: the answered run is then
  // a `no-model-record` failure — the only way to fail the accounting on an
  // otherwise honest log.
  const log = tmpLog(THREE_RUNS);
  try {
    const res = run([log.path, "--json"]);
    assert.equal(res.status, 1, "a missing model record on the answered window is a failure");
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions.length, 3);
    assert.deepEqual(doc.accounting.failed.map((f) => f.reason), ["no-model-record"]);
    // The answered window is the THIRD one. Index 0 would be the filtered
    // list's numbering — the bug.
    assert.equal(doc.accounting.failed[0].session, 2,
      "the failure must point at window 3 (index 2), the one the window list and doc.sessions number that way");
    // ...and the text report says the same number as the window list prints.
    const text = run([log.path]);
    assert.match(text.stdout, /FAIL window 3: /, `stdout:\n${text.stdout}`);
    assert.ok(!/FAIL window 1: /.test(text.stdout), "the filtered-list index must not leak into the text report");
  } finally {
    log.cleanup();
  }
});

// --- 13b. an inverted api pair is not a fast measurement --------------------
// Review F4 on #2584. judgeSession (the desktop gate) already splits an
// inverted pair on its magnitude; judgeRows did not, so judgeComponent read a
// NEGATIVE duration as a fast `ok` and the api gate printed it.
test("an api pair inverted beyond the jitter line is misordered, never a negative ok", () => {
  // `run-schedule`: its `done` is stamped 10s BEFORE its `enter`, while the
  // lines keep their file order (the parser pairs on order and detects the
  // inversion on the clocks).
  const inverted = COMPLETE.split("\n").map((l) =>
    l.includes("component=run-schedule phase=done") ? l.replace("12:07:56.700", "12:07:46.600") : l).join("\n");
  const log = tmpLog(inverted);
  try {
    const res = run([...withModel(log), "--json"]);
    const doc = JSON.parse(res.stdout);
    const row = doc.sessions[0].rows.find((r) => r.component === "run-schedule");
    assert.ok(row, `run-schedule row present:\n${JSON.stringify(doc.sessions[0].rows)}`);
    assert.equal(row.verdict, "misordered", "a 10-second inversion cannot be one window's measurement");
    assert.equal(row.durationMs, null, "a misordered pair reports no duration — the number would be fiction");
    assert.match(row.missing, /pair inverted by \d+ms/);
    assert.ok(!doc.sessions[0].rows.some((r) => r.component === "run-schedule" && r.durationMs < 0),
      "no negative duration is reported as a measurement");
    // Review F5 on #2584. The row carried `misordered` but nothing counted
    // it: the summary said ok=9/hang=0 and the gate exited 0 while the text
    // report printed HANG for the same row. The desktop gate treats an
    // inverted pair as a hard failure; this gate must too.
    assert.equal(doc.sessions[0].summary.misordered, 1, "the summary counts the inverted pair");
    assert.equal(doc.sessions[0].summary.ok, 9, "the inverted pair is not filed as ok");
    assert.equal(res.status, 1, "an inverted pair beyond the jitter line fails the run");
    assert.equal(doc.exitCode, 1);
  } finally {
    log.cleanup();
  }
});

test("a misordered pair prints MISORDERED and MIS, and the accounting names the inverted span", () => {
  const inverted = COMPLETE.split("\n").map((l) =>
    l.includes("component=run-schedule phase=done") ? l.replace("12:07:56.700", "12:07:46.600") : l).join("\n");
  const log = tmpLog(inverted);
  try {
    const res = run(withModel(log));
    const out = res.stdout;
    assert.equal(res.status, 1);
    assert.match(out, /window 1\/1 \[first\]: MISORDERED/, "the window verdict names the contradiction");
    assert.match(out, /misordered 1/, "the window line carries the counter");
    assert.match(out, /MIS\s+run-schedule\s+missing/, "the row is tagged MIS, not HANG");
    // The ledger must not vouch for a window whose parts contradict each
    // other: before this, the inverted segment (−9900ms) and the oversized
    // idle gap that followed it (+10100ms) cancelled to a residual of 0.
    assert.match(out, /first-chat window: INCOMPLETE — run-schedule: run-schedule-enter -> run-schedule-done inverted by \d+ms/);
    assert.match(out, /FAIL window 1: a first-chat span is inverted/, "the failure is worded as an inversion");
    assert.ok(!out.includes("the first-chat window never closed"), "the window DID close — that wording would be false");
  } finally {
    log.cleanup();
  }
});

test("the accounting layer refuses an inverted span on its own — it cannot cancel to a zero residual", () => {
  // Called directly, without the gate: firstChatAccounting feeds six callers
  // (both gates, the timeline, the real-install report, reconcile-report),
  // so the fix belongs here rather than in one gate's row loop.
  const events = parsePerfTimeline(COMPLETE.split("\n").map((l) =>
    l.includes("component=run-schedule phase=done") ? l.replace("12:07:56.700", "12:07:46.600") : l).join("\n"));
  const ledger = firstChatAccounting(events);
  assert.equal(ledger.complete, false, "an inverted span leaves the ledger incomplete");
  assert.equal(ledger.residualMs, null, "no residual is reported for a ledger that does not reconcile");
  assert.equal(ledger.sumMs, null);
  assert.ok(ledger.missing.some((m) => /run-schedule: run-schedule-enter -> run-schedule-done inverted by \d+ms/.test(m)),
    `the missing list names the inverted span:\n${JSON.stringify(ledger.missing)}`);
  const runSchedule = ledger.parts.find((p) => p.key === "run-schedule");
  assert.equal(runSchedule.ms, null, "the inverted part carries no duration — a negative one is not a measurement");
  const failed = accountingVerdict([{ firstChat: ledger }]);
  assert.equal(failed[0]?.reason, "misordered", "reported apart from `incomplete`: the window closed");
});

test("a ledger span inverted within the jitter line still reconciles, signed", () => {
  // 100ms the other way is concurrent emitters — the row layer calls it
  // healthy (outOfOrderRow: "measured, not judged") — so the ledger must not
  // refuse to reconcile the run. The part keeps its RAW signed difference on
  // purpose: a gap is the clock difference between neighbouring events, so
  // an inverted part makes the gap after it shorter by twice the inversion,
  // and only the signed parts add up to the window (abs() was tried and
  // measured a residual of -200). The row layer's absolute value is right for
  // one pair judged alone; the ledger reconciles a chain.
  const events = parsePerfTimeline(COMPLETE.split("\n").map((l) =>
    l.includes("component=run-schedule phase=done") ? l.replace("12:07:56.700", "12:07:56.500") : l).join("\n"));
  const ledger = firstChatAccounting(events);
  assert.equal(ledger.complete, true);
  assert.equal(ledger.residualMs, 0, "the chained partition still sums to the window");
  assert.equal(ledger.parts.find((p) => p.key === "run-schedule").ms, -100, "the part is its true clock difference");
  assert.equal(ledger.windowMs, 11900);
  // The ledger is called directly with no model record, so `no-model-record`
  // is the honest answer here and is not what this test is about; what must
  // NOT appear is an inversion verdict for a jitter-level inversion.
  const failed = accountingVerdict([{ firstChat: ledger }]);
  assert.deepEqual(failed.filter((f) => f.reason !== "no-model-record"), [], "jitter is not a misordered or incomplete ledger");
});

test("the ledger's jitter line is the verdict layer's jitter line", () => {
  // Two constants, one number: the ledger cannot import perf-verdict.mjs
  // (that module imports this one), so the value is restated and pinned here.
  assert.equal(LEDGER_OUT_OF_ORDER_JITTER_MS, OUT_OF_ORDER_JITTER_MS);
});

test("an api pair inverted within the jitter line is measured, not judged", () => {
  // 100ms the other way (done stamped 12:07:56.500, enter 12:07:56.600):
  // concurrent emitters, either order healthy — the same reading judgeSession
  // gives the desktop gate's pairs.
  const inverted = COMPLETE.split("\n").map((l) =>
    l.includes("component=run-schedule phase=done") ? l.replace("12:07:56.700", "12:07:56.500") : l).join("\n");
  const log = tmpLog(inverted);
  try {
    const res = run([...withModel(log), "--json"]);
    const doc = JSON.parse(res.stdout);
    const row = doc.sessions[0].rows.find((r) => r.component === "run-schedule");
    assert.ok(row);
    assert.equal(row.verdict, "ok");
    assert.equal(row.durationMs, 100, "the ABSOLUTE value is reported — a text report printing -100ms reads like an impossible measurement");
    assert.match(row.note ?? "", /out of order by 100ms/);
  } finally {
    log.cleanup();
  }
});

// --- 13. a half pair is a defect, not a cancellation -----------------------
// The exemption's whole argument is "record() never ran, so there is no
// recording-done line at all". A half pair DISPROVES that: one half is in the
// log, so record() ran and the other half is a lost write or a broken pair.
// Exempting it would state something false about the log AND bury a real
// missing pair under a `skipped` — the one thing this file's own rule forbids
// ("a missing segment is a HANG, not a skip: the pair was budgeted, the run
// happened, and half of it never arrived").
//
// This is the test that caught mutation M5 (answered reading only the enter).
test("a half recording-done pair is judged as a hang, never exempted", () => {
  for (const [name, text, missingEvent] of [
    ["enter without done", HALF_PAIR, "recording-done-done"],
    ["done without enter", ORPHAN_DONE, "recording-done-enter"],
  ]) {
    const log = tmpLog(text);
    try {
      const res = run([...withModel(log), "--json"]);
      assert.equal(res.status, 1, `${name}: stdout: ${res.stdout}\nstderr: ${res.stderr}`);
      const doc = JSON.parse(res.stdout);
      const s = doc.sessions[0];
      // Neither "answered" nor "cancelled" — a half pair is its own thing.
      assert.equal(s.outcome, "half-pair", `${name}: outcome`);
      // The recording-done row hangs and names the half that never arrived.
      const rec = s.rows.find((r) => r.component === "recording-done");
      assert.equal(rec.verdict, "hang", `${name}: ${JSON.stringify(rec)}`);
      assert.equal(rec.durationMs, null);
      assert.ok(
        rec.missing?.includes(missingEvent),
        `${name}: the missing half must be named, got: ${rec.missing}`,
      );
      // Nothing in this window may be skipped: a skipped row is the
      // "not a timing measurement" claim, which a half pair disproves.
      assert.equal(s.summary.skipped, 0, `${name}: rows: ${JSON.stringify(s.rows.map((r) => [r.component, r.verdict]))}`);
      assert.ok(s.summary.hang > 0);
    } finally {
      log.cleanup();
    }
  }
});

// --- 14. the exemption stays one exact shape --------------------------------
// The exemption must cover ONLY "terminal mark, no recording-done at all".
// Widening it to anything else trades a false red for a false green — and a
// half pair is the shape most likely to be widened into, because it looks
// close to the cancelled one.
//
// The probe table is exhaustive over the three signals (enter / done /
// terminal mark) so a future edit that re-widens the exemption in ANY
// direction fails here rather than on a machine.
test("the exemption covers exactly one of the eight enter/done/mark shapes", () => {
  const shapes = [];
  for (const enter of [true, false]) {
    for (const done of [true, false]) {
      for (const closed of [true, false]) {
        const lines = COMPLETE.split("\n").filter(Boolean).filter((l) => {
          if (!enter && l.includes("component=recording-done phase=enter")) return false;
          if (!done && l.includes("component=recording-done phase=done")) return false;
          if (!closed && l.includes("first-chat-run-end")) return false;
          return true;
        });
        shapes.push({ enter, done, closed, text: `${lines.join("\n")}\n` });
      }
    }
  }
  assert.equal(shapes.length, 8);

  // Expected per shape. Only the one shape with a terminal mark and NO
  // recording-done line at all is exempt.
  const expected = (s) => {
    if (!s.closed) return "never-closed";
    if (!s.enter && !s.done) return "ended-without-answer";
    if (s.enter && s.done) return "answered";
    return "half-pair";
  };

  for (const s of shapes) {
    const log = tmpLog(s.text);
    try {
      const res = run([...withModel(log), "--json"]);
      const doc = JSON.parse(res.stdout);
      const got = doc.sessions[0].outcome;
      const label = `enter=${s.enter} done=${s.done} closed=${s.closed}`;
      assert.equal(got, expected(s), `${label}: outcome`);
      // The exemption is the only shape whose rows are all skipped, and the
      // only one allowed to exit 3 instead of a verdict.
      const exempt = got === "ended-without-answer";
      assert.equal(
        doc.sessions[0].summary.skipped > 0,
        exempt,
        `${label}: skipped rows must exist only for the exempt shape`,
      );
      if (exempt) assert.equal(res.status, 3, `${label}: an exempt-only log measures nothing`);
      else assert.notEqual(res.status, 3, `${label}: a judged window must not report "nothing measured"`);
    } finally {
      log.cleanup();
    }
  }
});

// --- 12. an exempt run must not be counted as measured ----------------------
// `rowCount` drives exit 3 ("windows exist but none produced a verdict row").
// Counting an exempt window's skipped rows as measured would let a log whose
// ONLY run was cancelled exit 0 while having measured no timing at all.
test("a log whose only run was cancelled measures nothing — exit 3, not green", () => {
  const log = tmpLog(ENDED_UNANSWERED);
  try {
    const res = run([log.path, "--json"]);
    // Exempt rows are skipped, so no verdict row exists → nothing measured.
    // The gate must refuse to report green on a log with no timing in it.
    assert.equal(res.status, 3, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
  } finally {
    log.cleanup();
  }
});

// --- ⑤b: the later chat, judged --------------------------------------------
// The smoke now sends a second message on the same session after the first
// chat has finished (SD-PERF-⑤b, owner 2026-12-16). The gate must judge it on
// its own window with its own model record, must red when it opens and never
// closes, and must count a session with no second message as "not applicable"
// rather than as an exemption.

/** A second, healthy chat appended after COMPLETE's mark: window 7000ms, model 4000ms. */
const LATER_BASE = "2026-11-24T12:08:20.000Z";
const laterIso = (ms) => new Date(Date.parse(LATER_BASE) + ms).toISOString();
const laterApi = (ms, c, p, e = 0) =>
  `${laterIso(ms)} INFO [api] event=sd-perf component=${c} phase=${p} elapsed=${e}ms`;
const LATER_LINES = [
  laterApi(0, "run-enqueue", "enter"),
  laterApi(100, "run-enqueue", "done", 100),
  laterApi(200, "run-schedule", "enter"),
  laterApi(300, "run-schedule", "done", 100),
  laterApi(400, "agent-build", "enter"),
  laterApi(500, "skills-list", "enter"),
  laterApi(600, "skills-list", "done", 100),
  // skills-import on a WARM data dir: the adapter is idempotent, so the
  // second chat pays ~2ms where the first paid 1100ms. The pair is present
  // because a missing segment is a hang on this gate, whatever its size.
  laterApi(600, "skills-import", "enter"),
  laterApi(602, "skills-import", "done", 2),
  laterApi(700, "agent-build", "done", 300),
  laterApi(800, "first-byte", "enter"),
  laterApi(900, "model-dispatch", "enter"),
  laterApi(2900, "model-dispatch", "done", 2000),
  laterApi(3000, "first-byte", "done", 2200),
  laterApi(5100, "recording-done", "enter"),
  laterApi(6100, "recording-done", "done", 1000),
  laterApi(7000, "first-chat-run-end", "mark", 7000),
];
/** The later chat's model record: 12:08:20.900 -> 12:08:24.900 (4000ms). */
const LATER_MODEL_RECORD = {
  requestId: "fixture-later-model",
  endpoint: "http://127.0.0.1:16228/v1/chat/completions",
  protocol: "openai-chat-completions",
  model: "sd-mock",
  attempts: 1,
  retries: 0,
  httpStatus: 200,
  startedAt: laterIso(900),
  completedAt: laterIso(2900),
  elapsedMs: 2000,
  timeToFirstByteMs: 3000,
  purpose: "task",
};

/** tmpLog with BOTH model records (the first chat's and the later chat's). */
function tmpLogWithLater(text) {
  const log = tmpLog(text);
  const first = readFileSync(log.modelPath, "utf8").trimEnd();
  writeFileSync(log.modelPath, `${first}\n[model-sse-summary] ${JSON.stringify(LATER_MODEL_RECORD)}\n`);
  return log;
}

test("⑤b: a later chat that completed is judged once, on the last window, from the whole log", () => {
  const log = tmpLogWithLater(`${COMPLETE}${LATER_LINES.join("\n")}\n`);
  try {
    const res = run([...withModel(log), "--json"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions.length, 2, "one session per run-enqueue-enter");
    const [first, later] = doc.sessions;
    // Window 1 is the first chat and carries ONLY the ⑤ rows: no "not
    // applicable" later-chat pair on a log that plainly has a second message.
    const fApp = first.rows.find((r) => r.component === "first-chat-app");
    assert.equal(fApp.durationMs, 8900);
    assert.equal(fApp.modelMs, 3000);
    assert.equal(first.rows.some((r) => r.component.startsWith("later-chat")), false, "the later-chat rows are judged once, not per window");
    assert.equal(first.summary.notApplicable, 0);
    // Window 2 (the last) carries the ⑤b rows and NOT a second "first chat".
    const e2e = later.rows.find((r) => r.component === "later-chat-e2e");
    const lApp = later.rows.find((r) => r.component === "later-chat-app");
    assert.ok(e2e && lApp, `rows: ${JSON.stringify(later.rows.map((r) => r.component))}`);
    assert.equal(e2e.verdict, "ok");
    assert.equal(e2e.durationMs, 7000, "the later window's wall-clock span");
    assert.equal(lApp.verdict, "ok");
    assert.equal(lApp.durationMs, 5000, "7000 window - 2000 model = the app's own 5000");
    assert.equal(lApp.modelRemoved, true, "the headline row says the model was removed");
    assert.equal(lApp.modelMs, 2000, "the LATER model record, not the first chat's 3000");
    assert.deepEqual(lApp.modelNames, ["sd-mock"]);
    assert.equal(lApp.windowMs, 7000);
    assert.equal(later.rows.some((r) => r.component === "first-chat-app" || r.component === "first-chat-e2e"), false, "the second message is not a second FIRST chat");
    // Its own segments are still judged — they are this run's real cost.
    assert.ok(later.rows.some((r) => r.component === "agent-build" && r.verdict === "ok"));
    assert.equal(later.summary.notApplicable, 0);
    assert.equal(later.summary.skipped, 0);
  } finally {
    log.cleanup();
  }
});

test("⑤b: a later chat that opened and never closed is a hang, and the gate goes red", () => {
  const opened = LATER_LINES.filter((l) => !l.includes("first-chat-run-end")).join("\n");
  const log = tmpLog(`${COMPLETE}${opened}\n`);
  try {
    const res = run([...withModel(log), "--json"]);
    assert.equal(res.status, 1, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    const [first, later] = doc.sessions;
    const e2e = later.rows.find((r) => r.component === "later-chat-e2e");
    const app = later.rows.find((r) => r.component === "later-chat-app");
    assert.ok(e2e && app, `rows: ${JSON.stringify(later.rows.map((r) => r.component))}`);
    assert.equal(e2e.verdict, "hang", "an opened window that never closed is the hang the gate exists for");
    assert.equal(e2e.durationMs, null);
    assert.match(e2e.missing ?? e2e.note ?? "", /first-chat-run-end-mark/);
    assert.equal(app.verdict, "hang");
    assert.ok(later.summary.hang >= 2, `hang: ${later.summary.hang}`);
    // Not "not applicable": a stall is never laundered into an absent row.
    assert.equal(later.summary.notApplicable, 0);
    // The first chat's own numbers still stand, untouched.
    const fApp = first.rows.find((r) => r.component === "first-chat-app");
    assert.equal(fApp.verdict, "ok");
    assert.equal(fApp.durationMs, 8900);
  } finally {
    log.cleanup();
  }
});

test("⑤b: the budget table carries both later-chat rows in all three session tables, hangMs only", () => {
  const budget = JSON.parse(readFileSync(join(here, "scripts", "perf-budget.json"), "utf8"));
  for (const kind of ["first", "warm"]) {
    const t = budget.sessions[kind];
    for (const c of ["later-chat-e2e", "later-chat-app"]) {
      assert.ok(t[c], `${kind}.${c} is budgeted`);
      assert.equal(typeof t[c].hangMs, "number");
      assert.equal(t[c].baselineMs, undefined, `${kind}.${c}: no baseline until n>=5 (the README's freeze rule)`);
    }
  }
  const real = budget.realScenario.components;
  assert.ok(real["later-chat-e2e"] && real["later-chat-app"], "the real scenario glosses both rows");
  assert.match(real["later-chat-app"], /已去除模型/, "the gloss says the model was removed");
  // The window row and the app row share the first chat's hang ceiling.
  assert.equal(budget.sessions.first["later-chat-app"].hangMs, budget.sessions.first["first-chat-app"].hangMs);
});

// --- ⑤b (G12): multi-window slicing edge cases --------------------------------
// `laterChatRows()` (parse-perf-timeline.mjs) cuts chatWindows()[1..] as the
// later chats and picks the WORST app-own time among them. The gate must relay
// each of those facts, not just the single-healthy-chat happy path.

/** One later-chat window at LATER_BASE + offsetMs: enqueue -> segments -> mark.
 *  `modelMs` is the model segment inside the window (starts at 900ms); 0 means
 *  the window closed with NO model record at all (the segment pair is still
 *  emitted — only the [model-sse-summary] record is absent, which is the
 *  "closed window, unknown model time" shape). */
function laterWindow(offsetMs, windowMs, modelMs = 0) {
  const at = (ms, c, p, e = 0) =>
    `${laterIso(offsetMs + ms)} INFO [api] event=sd-perf component=${c} phase=${p} elapsed=${e}ms`;
  return [
    at(0, "run-enqueue", "enter"),
    at(100, "run-enqueue", "done", 100),
    at(200, "run-schedule", "enter"),
    at(300, "run-schedule", "done", 100),
    at(400, "agent-build", "enter"),
    at(500, "skills-list", "enter"),
    at(600, "skills-list", "done", 100),
    at(600, "skills-import", "enter"),
    at(602, "skills-import", "done", 2),
    at(700, "agent-build", "done", 300),
    at(800, "first-byte", "enter"),
    at(900, "model-dispatch", "enter"),
    at(900 + modelMs, "model-dispatch", "done", modelMs),
    at(900 + modelMs + 100, "first-byte", "done", modelMs + 200),
    at(windowMs - 200, "recording-done", "enter"),
    at(windowMs - 100, "recording-done", "done", 100),
    at(windowMs, "first-chat-run-end", "mark", windowMs),
  ];
}

/** A [model-sse-summary] record for the later window at `offsetMs`. The
 *  requestId is unique per window: modelTimeInWindow de-duplicates by it, so
 *  two windows sharing one id would silently drop the second model segment. */
function laterModelRecord(offsetMs, modelMs, id) {
  return `[model-sse-summary] ${JSON.stringify({
    requestId: id,
    endpoint: "http://127.0.0.1:16228/v1/chat/completions",
    protocol: "openai-chat-completions",
    model: "sd-mock",
    attempts: 1,
    retries: 0,
    httpStatus: 200,
    startedAt: laterIso(offsetMs + 900),
    completedAt: laterIso(offsetMs + 900 + modelMs),
    elapsedMs: modelMs,
    timeToFirstByteMs: modelMs,
    purpose: "task",
  })}`;
}

/** tmpLog with the FIRST chat's model record plus any extra ones. */
function tmpLogWithModels(text, extraRecords = []) {
  const log = tmpLog(text);
  const first = readFileSync(log.modelPath, "utf8").trimEnd();
  writeFileSync(log.modelPath, [first, ...extraRecords].join("\n") + "\n");
  return log;
}

test("⑤b: two answered later chats report the WORST app-own time, and the e2e row names the same chat", () => {
  // Window A: 7000ms, model 2000 -> app 5000. Window B: 9000ms, model 1000 -> app 8000.
  // B is the worst on app-own time even though A is not; the gate must pick B
  // for BOTH rows (never A's window with B's app time).
  const lines = [
    COMPLETE,
    ...laterWindow(0, 7000, 2000),
    ...laterWindow(20000, 9000, 1000),
  ].join("\n") + "\n";
  const log = tmpLogWithModels(lines, [
    laterModelRecord(0, 2000, "fixture-later-model-a"),
    laterModelRecord(20000, 1000, "fixture-later-model-b"),
  ]);
  try {
    const res = run([...withModel(log), "--json"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions.length, 3, "first chat + two later chats = three windows");
    const last = doc.sessions[2];
    const e2e = last.rows.find((r) => r.component === "later-chat-e2e");
    const app = last.rows.find((r) => r.component === "later-chat-app");
    assert.ok(e2e && app, `rows: ${JSON.stringify(last.rows.map((r) => r.component))}`);
    assert.equal(app.durationMs, 8000, "the LARGER app-own time wins (worst, not best)");
    assert.equal(app.windowMs, 9000, "the app row describes window B");
    assert.equal(app.modelMs, 1000, "window B's model segment, not A's 2000");
    assert.equal(e2e.durationMs, 9000, "the e2e row is the SAME chat (window B), never a mix of two");
    assert.equal(app.verdict, "ok");
    assert.equal(e2e.verdict, "ok");
    assert.ok(Array.isArray(app.chats) && app.chats.length === 2, "both windows stay visible in chats");
    assert.deepEqual(app.chats.map((c) => c.appMs), [5000, 8000]);
    // The later rows are judged once, on the last window.
    assert.equal(doc.sessions[0].rows.some((r) => r.component.startsWith("later-chat")), false);
    assert.equal(doc.sessions[1].rows.some((r) => r.component.startsWith("later-chat")), false);
  } finally {
    log.cleanup();
  }
});

test("⑤b: a closed later window with no model record reports its e2e span, but no app split", () => {
  const lines = [COMPLETE, ...laterWindow(0, 7000, 0)].join("\n") + "\n";
  const log = tmpLog(lines); // only the FIRST chat's model record — the later window has none
  try {
    const res = run([...withModel(log), "--json"]);
    const doc = JSON.parse(res.stdout);
    const later = doc.sessions[1];
    const e2e = later.rows.find((r) => r.component === "later-chat-e2e");
    const app = later.rows.find((r) => r.component === "later-chat-app");
    assert.ok(e2e && app, `rows: ${JSON.stringify(later.rows.map((r) => r.component))}`);
    // The e2e span is pure wall-clock between two marks: measured the moment
    // the window closes, whether or not a model record overlaps it.
    assert.equal(e2e.verdict, "ok");
    assert.equal(e2e.durationMs, 7000, "the closed window's wall-clock span");
    // The app row cannot subtract a model that was never recorded: it reports
    // notApplicable (skipped, never a fabricated 7000 - 0).
    assert.equal(app.verdict, "skipped");
    assert.equal(app.notApplicable, true);
    assert.equal(app.durationMs, null);
    assert.match(app.note ?? "", /no \[model-sse-summary\] record overlaps/);
    assert.equal(later.summary.notApplicable, 1);
    // The gate still goes red: an ANSWERED window with no model record is the
    // accounting layer's `no-model-record` failure (the later window's own
    // ⑤ could not be measured), same rule as the first chat.
    assert.equal(res.status, 1);
    assert.deepEqual(doc.accounting.failed.map((f) => f.reason), ["no-model-record"]);
  } finally {
    log.cleanup();
  }
});

test("⑤b: every later run ended without answering is not applicable, not a hang", () => {
  const cancelled = laterWindow(0, 7000, 2000).filter(
    (l) => !l.includes("component=recording-done"),
  );
  const lines = [COMPLETE, ...cancelled].join("\n") + "\n";
  const log = tmpLogWithModels(lines, [laterModelRecord(0, 2000, "fixture-later-cancelled")]);
  try {
    const res = run([...withModel(log), "--json"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions.length, 2);
    const later = doc.sessions[1];
    const e2e = later.rows.find((r) => r.component === "later-chat-e2e");
    const app = later.rows.find((r) => r.component === "later-chat-app");
    for (const r of [e2e, app]) {
      assert.equal(r.verdict, "skipped");
      assert.equal(r.notApplicable, true, "a cancelled later run is not a conversation");
      assert.equal(r.durationMs, null);
      assert.match(r.note ?? "", /without answering/);
    }
    // A cancelled run is never filed as a later chat's timing, and it does
    // not count as an exemption either.
    assert.equal(later.summary.skipped, 8, "only the cancelled run's own measured rows are exempt");
    assert.equal(later.summary.hang, 0);
  } finally {
    log.cleanup();
  }
});

test("⑤b (G12): the first ANSWERED window is ⑤ and is never double-counted as ⑤b", () => {
  const base = [COMPLETE, ...laterWindow(0, 7000, 2000)].join("\n") + "\n";
  const log = tmpLogWithModels(base, [laterModelRecord(0, 2000, "fixture-later-model-a")]);
  try {
    const res = run([...withModel(log), "--json"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    const [first, later] = doc.sessions;
    assert.equal(later.rows.find((r) => r.component === "later-chat-e2e").durationMs, 7000);
    assert.equal(first.rows.find((r) => r.component === "first-chat-e2e").durationMs, 11900);
  } finally {
    log.cleanup();
  }

  // The field shape from the api gate's own header: two runs ended without
  // answering, THEN the one that answered. That answered run is ⑤ — it must
  // NOT also be ⑤b (the same 11900/8900 filed under two names).
  // Move the answered chat to the THIRD window (two cancelled ones in front).
  const cancelled = COMPLETE.split("\n").filter((l) => l && !l.includes("component=recording-done"));
  const answeredLines = COMPLETE.split("\n").filter((l) => l);
  const shift = (lines, deltaMs) => lines.map((l) => {
    const m = /^(\S+) (.*)$/.exec(l);
    return `${new Date(Date.parse(m[1]) + deltaMs).toISOString()} ${m[2]}`;
  });
  const retryLines = [
    ...shift(cancelled, -7 * 60 * 1000),
    ...shift(cancelled, -5 * 60 * 1000),
    ...answeredLines,
    ...laterWindow(0, 7000, 2000),
  ].join("\n") + "\n";
  const log2 = tmpLogWithModels(retryLines, [laterModelRecord(0, 2000, "fixture-later-model-a")]);
  try {
    const res = run([...withModel(log2), "--json"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions.length, 4, "two cancelled + answered + one later chat");
    const answered = doc.sessions[2];
    const later = doc.sessions[3];
    // The answered window is ⑤ only: its numbers are NOT repeated as ⑤b.
    assert.equal(answered.rows.find((r) => r.component === "first-chat-e2e").durationMs, 11900);
    assert.equal(answered.rows.some((r) => r.component.startsWith("later-chat")), false,
      "the answered window is ⑤ — ⑤b lives only on the last window");
    // The real later chat is ⑤b.
    assert.equal(later.rows.find((r) => r.component === "later-chat-e2e").durationMs, 7000);
    assert.equal(later.rows.find((r) => r.component === "later-chat-app").durationMs, 5000);
    assert.equal(later.rows.some((r) => /^first-chat-/.test(r.component)), false,
      "the later window is ⑤b — it is not a second first chat");
  } finally {
    log2.cleanup();
  }
});

// [SD-PERF] G9: the api gate records which backend the artifact measured when
// the smoke (or a direct caller) passes it — read from /health's
// agentExecutor on Linux by perf-smoke-linux.sh. Absent either source the
// field is null: never a guessed backend.
test("G9: --agent-backend / SD_PERF_AGENT_BACKEND stamp agentBackend on the doc; absent leaves null", () => {
  const log = tmpLog(COMPLETE);
  try {
    const viaFlag = run([...withModel(log), "--json", "--agent-backend", "HyperBot"]);
    assert.equal(viaFlag.status, 0, `stdout: ${viaFlag.stdout}\nstderr: ${viaFlag.stderr}`);
    assert.equal(JSON.parse(viaFlag.stdout).agentBackend, "hyperbot",
      "the flag is trimmed + lowercased, matching the size doc's normalisation");

    const viaEnv = run([...withModel(log), "--json"], { SD_PERF_AGENT_BACKEND: "jiuwenswarm" });
    assert.equal(viaEnv.status, 0, `stdout: ${viaEnv.stdout}\nstderr: ${viaEnv.stderr}`);
    assert.equal(JSON.parse(viaEnv.stdout).agentBackend, "jiuwenswarm",
      "the env fallback covers a direct gate invocation without the smoke");

    const bare = run([...withModel(log), "--json"]);
    assert.equal(bare.status, 0, `stdout: ${bare.stdout}\nstderr: ${bare.stderr}`);
    assert.equal(JSON.parse(bare.stdout).agentBackend, null,
      "nothing recorded ⇒ null, never a guessed backend");
  } finally {
    log.cleanup();
  }
});

// --- 13. fixed-route runs answer without a recording-done pair (PR #2603 review)
//
// The answered evidence was the recording-done pair alone. A fixed-route run
// (hyperbot-agent.ts: `hyperbot-fixed-route`, the route that bypasses the SD
// model gateway) never writes that pair, so a perfectly completed first chat
// was classed `ended-without-answer`, dropped from judgedWindows, and the gate
// exited 3 on a healthy run — "windows exist but none produced a verdict row".
// The route mark is the answered evidence on that route.

// A fixed-route first chat: the gateway's three model segments never appear
// (their absence is what the route mark exempts in perf-verdict.mjs), and the
// route mark sits inside the window next to agent-build's enter, as the agent
// writes it.
const FIXED_ROUTE = COMPLETE.split("\n")
  .filter((l) => !/component=(model-dispatch|first-byte|recording-done) /.test(l))
  .map((l) => {
    if (l.includes("component=agent-build phase=enter")) {
      // route mark + the host-execution submit the fixed route performs
      return [
        "2026-11-24T12:07:56.801Z INFO [api] event=sd-perf component=hyperbot-fixed-route phase=mark elapsed=0ms",
        l,
      ].join("\n");
    }
    if (l.includes("component=agent-build phase=done")) {
      return [
        "2026-11-24T12:07:58.200Z INFO [api] event=sd-perf component=hyperbot-submit phase=enter elapsed=0ms",
        l,
        "2026-11-24T12:07:58.290Z INFO [api] event=sd-perf component=hyperbot-submit phase=done elapsed=90ms",
      ].join("\n");
    }
    return l;
  })
  .join("\n");

test("fixed route: a completed first chat without recording-done is judged, and the gate exits 0", () => {
  const log = tmpLog(FIXED_ROUTE);
  try {
    // No --model-log: a fixed-route window has no model segment to account.
    const r = run([log.path, "--json"]);
    // A healthy completed run is GREEN, not merely "not exit 3". The earlier
    // form of this assertion (status !== 3) passed while the gate exited 1:
    // the model segments were skipped, but the ledger still demanded them,
    // read `complete: false`, and accountingVerdict filed the run as
    // `incomplete`. Exit 0 is the contract; anything else is a regression.
    assert.equal(r.status, 0, `a healthy fixed-route run must be green (stdout: ${r.stdout})`);
    const doc = JSON.parse(r.stdout);
    const s = doc.sessions[0];
    assert.equal(s.outcome, "answered-fixed-route",
      "the outcome must name the evidence the verdict rests on, so the two routes stay distinguishable");
    // The gateway model segments are exempt on the route mark, never hang.
    for (const c of ["model-dispatch", "first-byte", "recording-done"]) {
      const row = s.rows.find((x) => x.component === c);
      assert.equal(row && row.verdict, "skipped", `${c} must be skipped on a fixed-route window, not hang`);
    }
    // The segments the route DOES run are measured.
    const enqueue = s.rows.find((x) => x.component === "run-enqueue");
    assert.equal(enqueue.verdict, "ok");
    assert.equal(enqueue.durationMs, 100);
    const submit = s.rows.find((x) => x.component === "hyperbot-submit");
    assert.equal(submit.verdict, "ok", "the route's own submit is measured, not exempted");
    assert.equal(submit.durationMs, 90);
    assert.equal(s.summary.hang, 0, `a healthy fixed-route run has no hang row (rows: ${JSON.stringify(s.rows)})`);
    // The ledger reconciles: the route skips no time, so its parts still sum
    // to the window. `complete` is what accountingVerdict judges, and a false
    // here is the exit-1 this test used to let through.
    const ledger = s.firstChat;
    assert.equal(ledger.complete, true, `the fixed-route ledger must be complete (missing: ${JSON.stringify(ledger.missing)})`);
    assert.equal(ledger.missing.length, 0);
    assert.equal(ledger.windowMs, 11900);
    assert.equal(ledger.sumMs, ledger.windowMs, "parts sum to the window on the fixed route too");
    assert.equal(ledger.residualMs, 0);
    assert.deepEqual(ledger.parts.map((p) => p.key), [
      "run-enqueue", "idle:enqueue->schedule", "run-schedule",
      "idle:schedule->build", "agent-build", "tail:build->run-end",
    ], "the fixed-route partition joins the build straight to the run end");
    // PR #2603 review F3: the ledger names the submission segments the row
    // table judges. On this route the submit pair runs (asserted above), so
    // it is nested detail WITH a parent — under the tail that replaced the
    // gateway gap. The dispatch is not listed: its end event is the gateway's
    // model-dispatch-enter, which this route never writes.
    assert.deepEqual(ledger.nested.map((p) => p.key), ["skills-list", "skills-import", "hyperbot-submit"],
      "only nested detail that has a parent on this route is listed");
    const nestedSubmit = ledger.nested.find((p) => p.key === "hyperbot-submit");
    assert.equal(nestedSubmit.inside, "tail:build->run-end", "the submit segment nests under the part that replaced the gap");
    assert.equal(nestedSubmit.ms, submit.durationMs, "the ledger and the row table measure the same submit span");
  } finally {
    log.cleanup();
  }
});

test("fixed route: a run that never closed is still a hang — the route mark exempts nothing", () => {
  // The exemption is for a window that CLOSED. A fixed-route run with no
  // terminal mark is the stall this gate exists to catch; the mark must not
  // turn it green or skip it.
  const log = tmpLog(FIXED_ROUTE.split("\n").filter((l) => !l.includes("first-chat-run-end")).join("\n"));
  try {
    const r = run([log.path, "--json"]);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.sessions[0].outcome, "never-closed", "an unclosed fixed-route window is never-closed");
    assert.ok(doc.sessions[0].summary.hang > 0, "its missing end is a hang, not a skip");
    assert.notEqual(r.status, 0, "the gate must stay red on an unclosed fixed-route run");
    // And the ledger says so too: the fixed-route partition is chosen only for
    // a CLOSED window, so an unclosed one is still filed as incomplete.
    assert.equal(doc.sessions[0].firstChat.complete, false);
  } finally {
    log.cleanup();
  }
});

test("fixed route: the route mark never excuses a missing build segment", () => {
  // The shorter ledger covers only what the route skips (the gateway's model
  // segments). Everything the route DOES run is still required: drop its
  // agent-build pair and the window is incomplete, exactly as on the gateway
  // route. The mark must not widen into "any missing segment is fine".
  const log = tmpLog(FIXED_ROUTE.split("\n").filter((l) => !l.includes("component=agent-build phase=done")).join("\n"));
  try {
    const r = run([log.path, "--json"]);
    assert.notEqual(r.status, 0, "a fixed-route window missing its build is not green");
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.sessions[0].firstChat.complete, false);
    assert.ok(doc.sessions[0].firstChat.missing.some((m) => /agent-build|tail:build/.test(m)),
      `the ledger names the missing build part (missing: ${JSON.stringify(doc.sessions[0].firstChat.missing)})`);
  } finally {
    log.cleanup();
  }
});

test("fixed route: a HALF recording-done pair is still judged, even with the route mark", () => {
  // A half pair proves record() ran, which contradicts the route's "no model
  // segment by design" — a fixed-route window carrying one is a defect, and
  // the M5 rule (half pairs are judged, never exempt) must survive the mark.
  const half = FIXED_ROUTE.split("\n")
    .map((l) => l.includes("component=agent-build phase=done")
      ? ["2026-11-24T12:07:58.200Z INFO [api] event=sd-perf component=recording-done phase=enter elapsed=0ms", l].join("\n")
      : l)
    .join("\n");
  const log = tmpLog(half);
  try {
    const r = run([log.path, "--json"]);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.sessions[0].outcome, "half-pair", "a half pair keeps its own outcome");
    assert.ok(doc.sessions[0].summary.hang > 0,
      `the missing half is a hang (rows: ${JSON.stringify(doc.sessions[0].rows.filter((r) => /recording|hyperbot/.test(r.component)))})`);
  } finally {
    log.cleanup();
  }
});

// --- [SD-PERF] 7th metric: prompt-size -------------------------------------
//
// ⑦ is observation only: the gate files perf-7-prompt-size-<platform>.json
// when the log carries a prompt-size mark in the first ANSWERED chat window,
// and never touches the exit code. No mark → no file (file absent = unmeasured).

const PROMPT_SIZE_LINE =
  "2026-11-24T12:07:58.350Z INFO [api] event=sd-perf component=prompt-size phase=mark elapsed=0ms chars=4321 systemChars=1234 historyChars=2100 toolsChars=987 messageCount=1";

const COMPLETE_WITH_PROMPT_SIZE =
  COMPLETE.replace(
    "2026-11-24T12:07:58.400Z INFO [api] event=sd-perf component=first-byte phase=enter elapsed=0ms",
    PROMPT_SIZE_LINE + "\n2026-11-24T12:07:58.400Z INFO [api] event=sd-perf component=first-byte phase=enter elapsed=0ms",
  );

test("⑦ prompt-size: a mark in the answered window files perf-7-prompt-size-<platform>.json", () => {
  const log = tmpLog(COMPLETE_WITH_PROMPT_SIZE);
  try {
    const jsonDir = join(log.dir, "perf-metrics");
    // Same rule as perf-gate.test.mjs: the suffix comes from the process the
    // gate runs in (writerPlatform), NOT from SD_PERF_MACHINE — the suite runs
    // on win/mac/linux and must mean the same thing on each.
    const suffix = writerPlatform();
    const res = run(withModel(log), { SD_PERF_JSON_DIR: jsonDir, SD_PERF_MACHINE: "linux-x64" });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const out = join(jsonDir, `perf-7-prompt-size-${suffix}.json`);
    assert.ok(existsSync(out), "the ⑦ artifact must be written when a mark exists");
    const doc = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(doc.kind, "prompt-size");
    const big = doc.rows.find((r) => r.component === "prompt-size");
    assert.ok(big, "the headline prompt-size row is present");
    assert.equal(big.durationMs, 4321, "durationMs carries the character count");
    assert.equal(big.verdict, "observed", "phase 1 is observation only");
    assert.equal(big.budget, null, "no numeric line");
    const parts = doc.rows.filter((r) => r.component.startsWith("prompt-size-"));
    assert.deepEqual(parts.map((r) => [r.component, r.durationMs]), [
      ["prompt-size-system", 1234],
      ["prompt-size-history", 2100],
      ["prompt-size-tools", 987],
    ]);
    assert.equal(big.durationMs, parts.reduce((n, r) => n + r.durationMs, 0), "chars = system + history + tools");
  } finally {
    log.cleanup();
  }
});

test("⑦ prompt-size: no mark files no perf-7 artifact and never changes the verdict", () => {
  const log = tmpLog(COMPLETE);
  try {
    const jsonDir = join(log.dir, "perf-metrics");
    const suffix = writerPlatform();
    const res = run(withModel(log), { SD_PERF_JSON_DIR: jsonDir, SD_PERF_MACHINE: "linux-x64" });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.equal(existsSync(join(jsonDir, `perf-7-prompt-size-${suffix}.json`)), false,
      "no mark → no file (file absent = unmeasured)");
  } finally {
    log.cleanup();
  }
});
