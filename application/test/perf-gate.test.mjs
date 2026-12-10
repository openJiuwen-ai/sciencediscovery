// Pins the perf-gate CLI's --json output to the D3 unified-metrics contract
// (the shape CI collectors concatenate into one artifact). Any change that
// drops machine / generatedAt / mode / sessionKind turns this red by name.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { metricFileName, writerPlatform, CHAT_ROWS } from "../scripts/lib/perf-metrics-files.mjs";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

// The accounting verdict lives in the verdict library so both the gate and this
// test drive the SAME function; a copy here could drift from the one CI runs.
// pathToFileURL: import() takes a URL, and a bare `D:\...` path is not one on
// Windows, so the file would fail before its first case ran.
const { accountingVerdict } = await import(pathToFileURL(join(here, "scripts", "lib", "perf-verdict.mjs")).href);

// F1: writerPlatform() throws on any host that is neither win32 nor darwin
// unless SD_PERF_MACHINE names a platform, and the tag below is derived inside
// a test body, so on Linux the throw escaped the case instead of failing it
// with a useful message. Defaulting the env here also covers every spawned
// child (spawnSync passes {...process.env}).
//
// `??=` leaves a real SD_PERF_MACHINE alone, and two cases below still set it
// explicitly — one to "ci-macos-test", one to "" to assert the gate reports
// machine "unknown". This default changes nothing on the mac/win CI jobs:
// writerPlatform reads process.platform first and only falls back to the tag
// when the host cannot answer.
process.env.SD_PERF_MACHINE ??= "ci-mac-test";

// A minimal warm session: provisioning=false marker + one complete pair
// (module-load -> stack-spawned) is enough to produce judged rows.
const WARM_LOG = [
  "2026-11-24T12:10:28.248Z [perf] module-load elapsed=0ms",
  "2026-11-24T12:10:29.812Z [perf] bootstrapPackaged-enter elapsed=1565ms provisioning=false",
  "2026-11-24T12:10:29.821Z [perf] bootstrap short-circuit +8ms unpackNeeded=false",
  "2026-11-24T12:10:29.824Z [perf] stack-spawned elapsed=1577ms pid=69078",
].join("\n");

function runGate(logPath, env = {}) {
  // A hang verdict exits 1 — that is the gate working, not a spawn failure,
  // so read stdout without letting the non-zero code throw.
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", join(here, "scripts", "perf-gate.mjs"), logPath, "--json", "--hang-only"],
    { encoding: "utf8", env: { ...process.env, SD_PERF_MACHINE: "ci-macos-test", ...env } },
  );
  assert.equal(res.error, undefined);
  assert.equal(res.status, 1, "minimal log without pairs must hang (exit 1)");
  return JSON.parse(res.stdout);
}

test("--json emits the D3 contract: machine, generatedAt, mode, sessionKind rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-test."));
  try {
    const log = join(dir, "shell.log");
    writeFileSync(log, WARM_LOG);
    const doc = runGate(log, "--json", "--hang-only");
    assert.equal(doc.machine, "ci-macos-test");
    assert.match(doc.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(doc.mode, "hang-only");
    assert.equal(doc.sessions.length, 1);
    const session = doc.sessions[0];
    assert.equal(session.kind, "warm");
    assert.ok(session.rows.length > 0, "rows must be non-empty");
    for (const row of session.rows) {
      assert.equal(row.sessionKind, "warm", "every row carries its session kind");
      assert.equal(typeof row.component, "string");
      assert.ok("durationMs" in row);
      assert.ok("verdict" in row);
      assert.ok("budget" in row);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--json without SD_PERF_MACHINE reports machine 'unknown'", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-test."));
  try {
    const log = join(dir, "shell.log");
    writeFileSync(log, WARM_LOG);
    const res = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", join(here, "scripts", "perf-gate.mjs"), log, "--json", "--hang-only"],
      { encoding: "utf8", env: { ...process.env, SD_PERF_MACHINE: "" } },
    );
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.machine, "unknown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SD_PERF_JSON_DIR files one doc per metric it measured (no --json needed)", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-test."));
  try {
    const log = join(dir, "shell.log");
    writeFileSync(log, WARM_LOG);
    const res = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", join(here, "scripts", "perf-gate.mjs"), log, "--hang-only"],
      { encoding: "utf8", env: { ...process.env, SD_PERF_MACHINE: "ci-macos-test", SD_PERF_JSON_DIR: join(dir, "metrics") } },
    );
    // stdout here is the human report (no --json), the files are the JSON.
    assert.ok(!res.stdout.trim().startsWith("{"), "stdout without --json stays human-readable");

    // WARM_LOG is a single warm session that sent NO chat. That is not the same
    // as "⑤ was not measured": the verdict layer's no-chat exemption emits the
    // nine api rows as `skipped`, and the renderer RELAYS that exemption as ⑤'s
    // reason ("未发送对话（无对话豁免）"). So ⑤ IS filed — with every row
    // skipped — and dropping the file would make the renderer say 未运行 about a
    // round that ran and deliberately sent nothing. ③ is the real absent case:
    // no first session exists at all, so there is nothing to say about it, and
    // "file absent" must keep meaning 未运行.
    //
    // The platform tag comes from the process the gate runs in (the module's
    // writerPlatform), NOT from SD_PERF_MACHINE — a file named `-mac` written
    // by a Windows process would misstate where it was measured. So the
    // expected names are computed, never hard-coded: this test runs on both
    // the mac and the win CI job and must mean the same thing on each.
    const metrics = join(dir, "metrics");
    const tag = writerPlatform();
    const warm = JSON.parse(readFileSync(join(metrics, metricFileName("4-warm-start", tag)), "utf8"));
    assert.equal(warm.machine, "ci-macos-test");
    assert.equal(warm.mode, "hang-only");
    assert.equal(warm.kind, "warm-start");
    assert.ok(warm.rows.length > 0, "the warm session's launch rows are filed under ④");
    assert.ok(
      warm.rows.every((r) => r.sessionKind === "warm"),
      "every ④ row keeps its sessionKind — the two-strike key is machine/sessionKind/component",
    );
    assert.ok(
      !warm.rows.some((r) => r.component === "run-enqueue" || r.component === "first-chat-e2e"),
      "no api-domain row leaks into ④ — the warm round sent no chat",
    );

    // ⑤ exists and is entirely the no-chat exemption, with no ledger: a round
    // that never started a chat has no window to account for, and a fabricated
    // all-null ledger would read as a measurement that failed.
    const chat = JSON.parse(readFileSync(join(metrics, metricFileName("5-first-chat", tag)), "utf8"));
    assert.equal(chat.kind, "first-chat");
    assert.equal(chat.rows.length, 9, "the nine api-domain rows");
    assert.ok(
      chat.rows.every((r) => r.verdict === "skipped"),
      "every ⑤ row is the no-chat exemption, never a measured verdict",
    );
    assert.equal(chat.firstChat, undefined, "no chat started -> no ledger");

    assert.ok(!existsSync(join(metrics, metricFileName("3-cold-start", tag))), "③ not measured -> no file");

    // the filed rows and the --json stdout carry the SAME rows. The stdout
    // session holds all 19 judged rows; ④ holds only its launch half, so the
    // comparison is against that session's NON-chat rows — the split is a
    // partition of one set, not a different judgement.
    const res2 = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", join(here, "scripts", "perf-gate.mjs"), log, "--json", "--hang-only"],
      { encoding: "utf8", env: { ...process.env } },
    );
    const stdoutDoc = JSON.parse(res2.stdout);
    const stdoutWarm = stdoutDoc.sessions.find((s) => s.kind === "warm");
    const stdoutLaunchRows = stdoutWarm.rows.filter((r) => !CHAT_ROWS.includes(r.component));
    assert.equal(
      JSON.stringify(warm.rows),
      JSON.stringify(stdoutLaunchRows),
      "④'s filed rows are exactly the --json warm session's launch rows",
    );
    // …and the partition is total: launch rows + chat rows account for every
    // row the gate judged, so no measurement was dropped on the way to disk.
    assert.equal(
      warm.rows.length + chat.rows.length,
      stdoutWarm.rows.length,
      "③④⑤ split is a partition of the judged rows — nothing lost",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the accounting is a judgement, not a printout ---------------------------
//
// perf-budget.json and README-perf-budget both promise that a non-zero residual
// turns the gate red. The residual used to be printed and never reach the exit
// code, so a ledger whose parts did not add up passed. These cases pin both
// failing shapes by name; deleting the accounting branch in perf-gate.mjs makes
// the first one fail and the second hang (exit 0 where 1 is required).

/** One complete first-chat ledger: 4 top-level segments, 3 named gaps, a tail. */
function chatLedger({ includeEnd = true } = {}) {
  const base = Date.parse("2026-12-07T12:00:00Z");
  const lines = [];
  let t = 0;
  const at = (ms) => new Date(base + ms).toISOString();
  const mark = (component, phase, elapsed) => {
    lines.push(`${at(t)} INFO [api] event=sd-perf component=${component} phase=${phase} elapsed=${Math.round(elapsed)}ms`);
  };
  // The session anchor plus a warm-launch shell chain: splitSessions() opens a
  // session at a shell module-load line and drops anything before it, and the
  // shell rows are what produce judged rows at all. Without them the session is
  // "everything skipped" and the gate exits 3, which would mask the accounting
  // verdict these cases exist to pin.
  const t0 = at(0);
  lines.push(`${t0} INFO [perf] module-load elapsed=0ms`);
  lines.push(`${t0} INFO [perf] bootstrapPackaged-enter elapsed=1565ms provisioning=false`);
  lines.push(`${t0} INFO [perf] bootstrap short-circuit +8ms unpackNeeded=false`);
  lines.push(`${t0} INFO [perf] stack-spawned elapsed=1577ms pid=69078`);
  mark("run-enqueue", "enter", 0); mark("run-enqueue", "done", 0);
  t += 10;
  mark("run-schedule", "enter", 0); mark("run-schedule", "done", 0);
  t += 10;
  mark("agent-build", "enter", 0);
  mark("skills-import", "enter", 0); t += 1400; mark("skills-import", "done", 1400);
  mark("agent-build", "done", 1400);
  t += 10;
  mark("model-dispatch", "enter", 0); mark("model-dispatch", "done", 60);
  mark("first-byte", "enter", 0); t += 3000; mark("first-byte", "done", 3000);
  t += 2000;
  if (includeEnd) mark("first-chat-run-end", "mark", t);
  return lines.join("\n") + "\n";
}

function gateStatus(logPath, extraEnv = {}) {
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", join(here, "scripts", "perf-gate.mjs"), logPath, "--json", "--hang-only"],
    { encoding: "utf8", env: { ...process.env, SD_PERF_MACHINE: "ci-macos-test", ...extraEnv } },
  );
}

test("a complete ledger with residual 0 passes the gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-acct."));
  try {
    const log = join(dir, "api.log");
    writeFileSync(log, chatLedger());
    const res = gateStatus(log);
    const doc = JSON.parse(res.stdout);
    assert.ok(doc.sessions[0].firstChat, "the session carries its accounting");
    assert.equal(doc.sessions[0].firstChat.residualMs, 0);
    assert.deepEqual(doc.accounting.failed, [], "a reconciling ledger names no accounting failure");
    // Not asserting exit 0: in --hang-only a warm launch's own rows can still
    // hang on this fixture, and that is the gate doing its job. What this case
    // pins is that the ACCOUNTING contributes nothing.
    assert.equal(doc.exitCode, res.status, "the JSON's exitCode is the process's");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-zero residual is a gate failure, even when every row is otherwise fine", () => {
  // The partition is chained: each part's `to` is the next part's `from`, and
  // the window shares the tail's two endpoints. A COMPLETE ledger therefore
  // reconciles by construction, and a real log cannot express a residual -- it
  // can only appear when the partition table and the chain disagree, which is
  // precisely the defect this branch guards. So the branch is exercised
  // directly here rather than through a fixture that cannot exist.
  assert.equal(
    accountingVerdict([{ firstChat: { complete: true, residualMs: 0, missing: [] } }]).length,
    0,
    "residual 0 is the pass shape",
  );
  const bad = accountingVerdict([{ firstChat: { complete: true, residualMs: -37, missing: [] } }]);
  assert.deepEqual(bad, [{ session: 0, reason: "residual", residualMs: -37, missing: [] }]);
});

test("an INCOMPLETE ledger is a gate failure that names the missing event", () => {
  // Reachable from a real log: the chat started and the window never closed.
  const bad = accountingVerdict([
    { firstChat: { complete: false, residualMs: null, missing: ["window: first-chat-run-end-mark not in log"] } },
  ]);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].reason, "incomplete");
  assert.match(bad[0].missing[0], /first-chat-run-end-mark/);
});

test("a chat whose window never closed FAILS the gate and names what is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-acct."));
  try {
    const log = join(dir, "api.log");
    writeFileSync(log, chatLedger({ includeEnd: false }));
    const res = gateStatus(log);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.sessions[0].firstChat.complete, false);
    assert.equal(res.status, 1, "an unclosed window is a hang, not 'not judged'");
    assert.equal(doc.accounting.failed[0].reason, "incomplete");
    assert.ok(
      doc.accounting.failed[0].missing.some((m) => m.includes("first-chat-run-end")),
      "the missing event must be named",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- F3: the red run must explain itself IN THE ARTIFACT --------------------
//
// The gate keeps its accounting verdict at the DOCUMENT level
// (doc.accounting.failed) and its sessions carry no accounting of their own, so
// firstChatLedger swept an empty per-session list and ⑤ always recorded
// `"accounting": {"failed": []}`. An artifact-only reader got `exitCode: 1`
// with no reason — the exact case the field exists for. The case above pins the
// stdout JSON; this one pins the FILED file, which is what the artifact carries.
test("F3: a broken ledger files its accounting failures in ⑤, not an empty list", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-acct."));
  try {
    const log = join(dir, "api.log");
    const metrics = join(dir, "metrics");
    writeFileSync(log, chatLedger({ includeEnd: false }));
    const res = gateStatus(log, { SD_PERF_JSON_DIR: metrics });
    assert.equal(res.status, 1, "an unclosed window fails the gate");

    const chatPath = join(metrics, metricFileName("5-first-chat", writerPlatform()));
    assert.ok(existsSync(chatPath), "⑤ is filed even though its window never closed");
    const chat = JSON.parse(readFileSync(chatPath, "utf8"));

    assert.equal(chat.exitCode, 1, "⑤ carries the red exit code");
    // THE F3 ASSERTION: the reason must travel with it.
    assert.ok(Array.isArray(chat.accounting?.failed), "⑤ carries an accounting.failed list");
    assert.ok(
      chat.accounting.failed.length > 0,
      `a red ⑤ must name WHY — the empty list is the F3 defect (got ${JSON.stringify(chat.accounting)})`,
    );
    assert.equal(chat.accounting.failed[0].reason, "incomplete");
    assert.ok(
      chat.accounting.failed[0].missing.some((m) => m.includes("first-chat-run-end")),
      "the filed failure names the missing event, so the artifact needs no re-derivation",
    );
    // The session index is only meaningful next to the sessions that produced
    // it, so it must survive the handoff into the file.
    assert.equal(typeof chat.accounting.failed[0].session, "number", "the failure names its session");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F3: a reconciling ledger files an EMPTY accounting.failed (the pass shape is not lost)", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-acct."));
  try {
    const log = join(dir, "api.log");
    const metrics = join(dir, "metrics");
    writeFileSync(log, chatLedger());
    gateStatus(log, { SD_PERF_JSON_DIR: metrics });

    const chatPath = join(metrics, metricFileName("5-first-chat", writerPlatform()));
    assert.ok(existsSync(chatPath), "⑤ is filed");
    const chat = JSON.parse(readFileSync(chatPath, "utf8"));
    assert.deepEqual(
      chat.accounting.failed,
      [],
      "a ledger that reconciles files no failure — the field must not be padded",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
