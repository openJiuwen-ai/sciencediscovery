// Pins the perf-gate CLI's --json output to the D3 unified-metrics contract
// (the shape CI collectors concatenate into one artifact). Any change that
// drops machine / generatedAt / mode / sessionKind turns this red by name.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accountingVerdict } from "../scripts/lib/perf-verdict.mjs";
import { metricFileName, writerPlatform, CHAT_ROWS } from "../scripts/lib/perf-metrics-files.mjs";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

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
    // 12 = 8 segments + the e2e window + first-chat-app (⑤'s headline row,
    // added when ⑤ became "window minus model time") + the two ⑤b later-chat
    // rows. All twelve are filed with the other API rows even when skipped:
    // a round with no chat skips the nine pairs, and the three derived rows
    // (first-chat-app, later-chat-e2e, later-chat-app) are `notApplicable` —
    // no window to subtract from, no second message — counted apart from the
    // exemptions so `skipped` keeps meaning "excused from judging".
    assert.equal(chat.rows.length, 12, "the twelve api-domain rows");
    assert.ok(
      chat.rows.every((r) => r.verdict === "skipped"),
      "every ⑤ row is skipped or not applicable, never a measured verdict",
    );
    // The filed rows carry the flag even though the file holds no summary:
    // nine exempted pairs, three not-applicable derived rows.
    assert.equal(chat.rows.filter((r) => r.verdict === "skipped" && !r.notApplicable).length, 9, "the nine first-chat pairs are the no-chat exemption");
    assert.equal(chat.rows.filter((r) => r.notApplicable).length, 3, "first-chat-app + the two later-chat rows did not apply");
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

// --- the three-launch shape: ③ has TWO `first` sessions -----------------------
//
// The smoke's round 0 (the no-user-data cold start) provisions, so it carries
// `provisioning=true` and sessionKind() calls it `first` — exactly like round 1
// (the with-data cold start). ③ is therefore assembled from two `first` sessions
// and each of them can fail independently, so the artifact's single `note`
// field has to carry every reason, not the first one found.
//
// Measured before the fix, with a round 0 that died before
// bootstrapPackaged-enter: the ③ artifact held 12 rows, `note: null`, and no
// trace that a whole cold start was never judged. An artifact-only reader would
// read it as one measured cold start with nothing missing.

/** A shell session; `provisioning` omitted entirely leaves the kind unknown. */
function shellSession({ at, provisioning, screen, wizard = false }) {
  const lines = [`${at(0)} INFO [perf] module-load elapsed=0ms`];
  if (wizard) lines.push(`${at(432)} INFO [perf] wizard-mode-enter elapsed=432ms`);
  if (wizard) lines.push(`${at(9000)} INFO [perf] wizard-next-click elapsed=9000ms`);
  // [用户口径 B 2026-12-16] ③ 起点 = startupFlow-enter（加载页出现），
  // 与 wizard-next-click 同刻落在夹具里，保证 ③ 窗口 27000-9000=18000。
  if (wizard) lines.push(`${at(9000)} INFO [perf] startupFlow-enter elapsed=9000ms`);
  if (provisioning !== undefined) {
    lines.push(`${at(11241)} INFO [perf] bootstrapPackaged-enter elapsed=11241ms provisioning=${provisioning}`);
  }
  if (screen) {
    lines.push(`${at(23400)} INFO [perf] loadUi-loadURL elapsed=23400ms`);
    lines.push(`${at(27000)} INFO [perf] UI-PAINTED elapsed=27000ms screen=${screen}`);
  }
  return lines.join("\n");
}

function threeLaunchGate(sessions, metrics) {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-three."));
  try {
    const log = join(dir, "shell.log");
    const base = Date.parse("2026-12-14T12:00:00Z");
    const at = (ms) => new Date(base + ms).toISOString();
    writeFileSync(log, sessions.map((s) => shellSession({ ...s, at })).join("\n"));
    const res = gateStatus(log, { SD_PERF_JSON_DIR: metrics });
    const cold = join(metrics, metricFileName("3-cold-start", writerPlatform()));
    return { res, cold, doc: JSON.parse(res.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("three launches: BOTH cold starts are measured, and the screen distinction holds both ways", () => {
  const metrics = mkdtempSync(join(tmpdir(), "perf-gate-three-m."));
  try {
    const { cold, doc } = threeLaunchGate(
      [
        { provisioning: true, screen: "setup", wizard: true }, // round 0
        { provisioning: true, screen: "ready" },               // round 1
        { provisioning: false, screen: "ready" },              // round 2
      ],
      metrics,
    );
    assert.equal(doc.sessions.length, 3, "each launch is its own session");
    assert.deepEqual(doc.sessions.map((s) => s.kind), ["first", "first", "warm"]);

    const coldDoc = JSON.parse(readFileSync(cold, "utf8"));
    const wizardRows = coldDoc.rows.filter((r) => r.component === "wizard-ui-ready");
    const uiRows = coldDoc.rows.filter((r) => r.component === "ui-ready");
    // [SD-PERF-③④] Owner 2026-12-15, 拍板 A: a row that never applied to a
    // launch (the other kind's screen, or the wizard on a wizard-less launch)
    // describes nothing inside that launch's window and is dropped — so each
    // `first` round now carries ONLY the row its own launch measures.
    assert.equal(wizardRows.length, 1, "only the wizard round carries wizard-ui-ready");
    assert.equal(uiRows.length, 1, "only the workspace round carries ui-ready");

    // round 0 landed on setup: its ui-ready must NOT report a number (that span
    // belongs to the other cold start), and its wizard-ui-ready must.
    assert.equal(wizardRows[0].verdict, "ok", "round 0 measures the no-user-data cold start");
    assert.equal(wizardRows[0].durationMs, 18000, "startupFlow-enter -> UI-PAINTED(screen=setup)（B 口径）");
    assert.equal(wizardRows[0].sessionIndex, 0);
    assert.equal(uiRows[0].sessionIndex, 1, "the workspace round's ui-ready is round 1's, not round 0's");

    // round 1 landed on ready: the mirror image.
    assert.equal(uiRows[0].verdict, "ok", "round 1 measures the with-data cold start");
    assert.equal(uiRows[0].durationMs, 27000, "startupFlow-enter/module-load -> UI-PAINTED(screen=ready)");
  } finally {
    rmSync(metrics, { recursive: true, force: true });
  }
});

test("three launches: a wizard run that lands on the WORKSPACE reports neither cold start", () => {
  // The shape the two pins above cannot see: the wizard opened and the click
  // was delivered, but the data dir already had a catalog — so the launch
  // painted `ready`. Neither owner's hand timing describes that span: ③
  // no-data ends at the model-configuration page, ③ with-data starts at
  // 「正在准备工作环境」 and ends at the workspace. Reporting `wizard-ui-ready`
  // here would file a number under the no-data row that is not the no-data
  // measurement.
  //
  // `wizardOnly` does NOT cover this case — the click is present, so the row
  // applies. Only `toScreen: "setup"` keeps it honest. Measured: removing that
  // field left every other pin in this file green.
  //
  // [SD-PERF-③④] Owner 2026-12-15, 拍板 A: the row the parser marks
  // notApplicable (wrong screen) is dropped from the judged rows, so the
  // report never shows a ③ row for a launch that did not paint setup. The
  // parser-level flag still records WHY it does not apply.
  const metrics = mkdtempSync(join(tmpdir(), "perf-gate-three-w."));
  try {
    const { cold, doc } = threeLaunchGate(
      [{ provisioning: true, screen: "ready", wizard: true }],
      metrics,
    );
    const coldDoc = JSON.parse(readFileSync(cold, "utf8"));
    assert.equal(
      coldDoc.rows.find((r) => r.component === "wizard-ui-ready"),
      undefined,
      "a wizard row that landed on ready is dropped — not a ③ measurement, not a ③ row",
    );
    const ui = coldDoc.rows.find((r) => r.component === "ui-ready");
    assert.equal(ui.verdict, "ok", "the workspace screen is exactly what ui-ready measures");
    void doc;
  } finally {
    rmSync(metrics, { recursive: true, force: true });
  }
});

test("three launches: an unjudged cold start still reaches the ③ artifact's note", () => {
  const metrics = mkdtempSync(join(tmpdir(), "perf-gate-three-n."));
  try {
    // round 0 died before bootstrapPackaged-enter: the verdict layer refuses to
    // guess its kind, so it produces rows: [] and a note. Round 1 measures.
    const { cold } = threeLaunchGate(
      [
        { wizard: true },                          // round 0, kind unknown
        { provisioning: true, screen: "ready" },   // round 1
      ],
      metrics,
    );
    assert.ok(existsSync(cold), "③ is still filed — round 1 measured it");
    const coldDoc = JSON.parse(readFileSync(cold, "utf8"));
    // THE assertion: the reason a whole cold start is absent must travel with
    // the artifact. Before the fix this was null and the file looked complete.
    assert.ok(coldDoc.note, "the ③ artifact names the session it could not judge");
    assert.match(coldDoc.note, /session 0/, "the note identifies WHICH launch");
    assert.match(coldDoc.note, /refusing to guess/, "and WHY");
    // round 1's own numbers are untouched by the orphan's note.
    const ui = coldDoc.rows.find((r) => r.component === "ui-ready");
    assert.equal(ui.verdict, "ok", "the healthy cold start is still measured");
  } finally {
    rmSync(metrics, { recursive: true, force: true });
  }
});


// --- [SD-PERF] 7th metric: prompt-size -------------------------------------
//
// ⑦ is observation only: the gate appends perf-7-prompt-size-<platform>.json
// when the log carries a prompt-size mark inside the first ANSWERED chat
// window, and never touches the exit code. No mark → no file (file absent =
// unmeasured); a mark outside an answered window is not attributed to ⑦.

// One prompt-size mark inserted right before first-byte-enter in chatLedger()
// (i.e. inside the answered first chat window, before the model call).
const PS_LINE = "2026-12-07T12:00:05.000Z INFO [api] event=sd-perf component=prompt-size phase=mark elapsed=0ms chars=4321 systemChars=1234 historyChars=2100 toolsChars=987 messageCount=1";
const withPromptSizeMark = (log) => log.replace(
  /^.*component=first-byte phase=enter elapsed=0ms$/m,
  PS_LINE + "\n$&",
);

test("⑦ prompt-size: a mark in the first answered chat files perf-7-prompt-size-<platform>.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-ps."));
  try {
    const log = join(dir, "api.log");
    const metrics = join(dir, "metrics");
    const base = chatLedger();
    writeFileSync(log, withPromptSizeMark(base));
    const res = gateStatus(log, { SD_PERF_JSON_DIR: metrics });
    // Not asserting exit 0: in --hang-only a warm launch's own rows can still
    // hang on this fixture (same as the accounting test above). What this case
    // pins is the filed ⑦ artifact, not the launch verdict.
    const tag = writerPlatform();
    const out = join(metrics, metricFileName("7-prompt-size", tag));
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
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑦ prompt-size: no mark files no perf-7 artifact and never changes the exit code", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-ps."));
  try {
    const log = join(dir, "api.log");
    const metrics = join(dir, "metrics");
    writeFileSync(log, chatLedger());
    gateStatus(log, { SD_PERF_JSON_DIR: metrics });
    const tag = writerPlatform();
    assert.equal(existsSync(join(metrics, metricFileName("7-prompt-size", tag))), false,
      "no mark → no file (file absent = unmeasured)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑦ prompt-size: a prompt-size mark does not change the verdict vs the same log without it", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-ps."));
  try {
    const logA = join(dir, "a.log");
    const logB = join(dir, "b.log");
    writeFileSync(logA, chatLedger());
    writeFileSync(logB, withPromptSizeMark(chatLedger()));
    const a = gateStatus(logA);
    const b = gateStatus(logB);
    assert.equal(b.status, a.status, "adding a ⑦ mark never changes the exit code");
    const da = JSON.parse(a.stdout);
    const db = JSON.parse(b.stdout);
    assert.equal(db.exitCode, da.exitCode, "the JSON exitCode is unchanged too");
    assert.deepEqual(
      db.sessions[0].rows.map((r) => [r.component, r.verdict, r.durationMs]),
      da.sessions[0].rows.map((r) => [r.component, r.verdict, r.durationMs]),
      "the ⑤ rows are byte-identical with and without the ⑦ mark — ⑦ is not a judged pair",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
