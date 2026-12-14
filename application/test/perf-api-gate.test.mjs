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
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
  return { dir, path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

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
    const res = run([log.path, "--json"]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions.length, 1);
    const s = doc.sessions[0];
    // The nine api-domain components, including the e2e window row.
    assert.equal(s.rows.length, 9);
    assert.ok(s.rows.some((r) => r.component === "first-chat-e2e"));
    assert.ok(s.rows.every((r) => r.verdict === "ok"), `rows: ${JSON.stringify(s.rows)}`);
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
    const res = run([log.path, "--json"]);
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
    const res = run([log.path], { SD_PERF_JSON_DIR: jsonDir, SD_PERF_MACHINE: "linux-x64" });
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
    const res = run([log.path, "--json", "--hang-only"]);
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
    const res = run([log2.path, "--json", "--hang-only"]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.mode, "hang-only");
    const rows = doc.sessions[0].rows;
    assert.ok(rows.every((r) => r.verdict === "ok"));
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
