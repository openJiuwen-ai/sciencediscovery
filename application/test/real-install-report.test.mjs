// Pins the real-install-report CLI contract.
//
// This script reads logs a human's own installation wrote — not a throwaway
// world a harness built — and judges them against the real-scenario budget.
// The tests below pin the things that are easy to get subtly wrong and that a
// green run would hide:
//
//   1. discovery   — both userData names are probed, and the live (bigger)
//                    tree wins over a stale one; a missing log is exit 2
//                    with a message that asks the right question
//   2. launch kind — sessions split at module-load are labelled from evidence
//                    (unpacked => first, short-circuited => warm), never
//                    from an assumed order
//   3. chat ledger — the window balances against its parts, and the parts
//                    sum to the window with residual 0
//   4. incomplete  — a ledger missing its terminal pair reports the missing
//                    EVENT and exits non-zero instead of printing a partial
//                    sum that looks like a measurement
//   5. judgement   — a duration over the real line is `regression`; the same
//                    duration under the mock line is not, which is the whole
//                    reason a separate real table exists
//   6. json        — --json emits machine-readable data and writes no file
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const SCRIPT = join(here, "scripts", "real-install-report.mjs");

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

/** A temp dir holding <root>/app/logs/api.log and <root>/logs/shell.log. */
function fixture({ api = "", shell = "", appName = "ScienceDiscovery", logsName = "sd-shell" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sd-real-report-"));
  const dataDir = join(root, "app");
  const logsDir = join(root, "logs");
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  if (api) writeFileSync(join(dataDir, "logs", "api.log"), api);
  if (shell) writeFileSync(join(logsDir, "shell.log"), shell);
  return { root, dataDir, logsDir, appName, logsName };
}

const cleanup = (t) => rmSync(t.root, { recursive: true, force: true });

// --- log builders ----------------------------------------------------------

const ts = (sec, ms = 0) => {
  const s = String(sec).padStart(2, "0");
  const m = String(ms).padStart(3, "0");
  return `2026-12-07T12:00:${s}.${m}Z`;
};

/** A chat ledger whose window balances. Overrides let a test bend one row. */
function chatLog({ firstByteMs = 3000, skillsImportMs = 1400, tailMs = 2000, includeEnd = true } = {}) {
  const lines = [];
  let t = 0;
  const at = () => {
    const base = Date.parse("2026-12-07T12:00:00Z");
    const d = new Date(base + t);
    return d.toISOString().replace("T", "T").replace(/\.(\d{3})Z$/, ".$1Z");
  };
  const mark = (component, phase, elapsed) => {
    lines.push(`${at()} INFO [api] event=sd-perf component=${component} phase=${phase} elapsed=${Math.round(elapsed)}ms`);
  };

  mark("run-enqueue", "enter", 0); t += 10;
  mark("run-enqueue", "done", 10);
  mark("run-schedule", "enter", 0); t += 10;
  mark("run-schedule", "done", 10);
  mark("agent-build", "enter", 0);
  mark("skills-import", "enter", 0); t += skillsImportMs;
  mark("skills-import", "done", skillsImportMs);
  mark("agent-build", "done", skillsImportMs + 10);
  t += 10;
  mark("first-byte", "enter", 0); t += firstByteMs;
  mark("model-dispatch", "enter", 0);
  mark("model-dispatch", "done", 60);
  mark("first-byte", "done", firstByteMs);
  t += tailMs;
  if (includeEnd) {
    mark("first-chat-run-end", "mark", 10 + 10 + skillsImportMs + 10 + firstByteMs + tailMs);
  }
  return lines.join("\n") + "\n";
}

/**
 * A launch session as the product writes it.
 *
 * sessionKind() reads `bootstrapPackaged-enter ... provisioning=<bool>`, so the
 * fixture MUST carry that line for a kind to exist at all — the log shape is
 * the contract, not an incidental detail.
 */
function launchLog({ unpackMs = null, agentReadyMs = 8000, provisioning = unpackMs !== null } = {}) {
  const lines = [
    `2026-12-07T11:59:00.000Z [perf] module-load elapsed=0ms`,
    `2026-12-07T11:59:00.500Z [perf] bootstrapPackaged-enter elapsed=400ms provisioning=${provisioning}`,
  ];
  if (unpackMs !== null) {
    lines.push(`2026-12-07T11:59:01.000Z [perf] bootstrap unpack-enter +4ms`);
    lines.push(`2026-12-07T11:59:01.000Z [perf] bootstrap unpack-done +${unpackMs}ms self=${unpackMs}ms`);
  } else {
    lines.push(`2026-12-07T11:59:01.000Z [perf] bootstrap short-circuit +5ms unpackNeeded=false`);
  }
  lines.push(`2026-12-07T11:59:02.000Z [perf] bootstrapPackaged-done elapsed=${400 + (unpackMs ?? 5)}ms`);
  lines.push(`2026-12-07T11:59:0${Math.min(9, Math.max(3, Math.floor(agentReadyMs / 1000)))}.000Z [perf] HEALTH-200 elapsed=${agentReadyMs - 100}ms url=http://127.0.0.1:4410/api/health`);
  lines.push(`2026-12-07T11:59:09.000Z [perf] AGENT-READY elapsed=${agentReadyMs}ms watchAttempts=10`);
  return lines.join("\n") + "\n";
}

// --- 1. discovery ---------------------------------------------------------

test("finds the logs under both userData names, biggest tree wins", (t) => {
  // A stale sd-shell tree next to the live ScienceDiscovery one: the app writes
  // its package name, which can be either, and picking the stale one silently
  // reads a run that is not happening. Passing the two dirs explicitly keeps
  // the test on the discovery logic rather than on $HOME layout.
  const root = mkdtempSync(join(tmpdir(), "sd-real-disc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const staleData = join(root, "stale", "logs");
  const liveData = join(root, "live", "logs");
  mkdirSync(staleData, { recursive: true });
  mkdirSync(liveData, { recursive: true });
  writeFileSync(join(staleData, "api.log"), chatLog({ includeEnd: false }));
  writeFileSync(join(liveData, "api.log"), chatLog() + "\n" + "x".repeat(500));

  const shellDir = join(root, "Logs");
  mkdirSync(shellDir, { recursive: true });
  writeFileSync(join(shellDir, "shell.log"), launchLog());

  // --data-dir/--logs-dir are the "explicit" path; to exercise the default
  // probe, run with HOME pointing at a tree laid out like macOS's.
  const home = join(root, "home");
  const appSupport = join(home, "Library", "Application Support");
  mkdirSync(join(appSupport, "sd-shell", "logs"), { recursive: true });
  mkdirSync(join(appSupport, "ScienceDiscovery", "logs"), { recursive: true });
  writeFileSync(join(appSupport, "sd-shell", "logs", "api.log"), chatLog({ includeEnd: false }));
  writeFileSync(join(appSupport, "ScienceDiscovery", "logs", "api.log"), chatLog() + "\n" + "x".repeat(500));
  const homeLogs = join(home, "Library", "Logs", "sd-shell");
  mkdirSync(homeLogs, { recursive: true });
  writeFileSync(join(homeLogs, "shell.log"), launchLog());

  const r = spawnSync(process.execPath, [SCRIPT, "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  });
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.match(data.sources.api.file, /ScienceDiscovery/, "the live tree must win over the stale one");
});

test("no api.log at all is exit 2 with a question, not a stack trace", (t) => {
  const f = fixture({ shell: launchLog() });
  t.after(() => cleanup(t));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--no-html"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no api\.log found/);
  assert.match(r.stderr, /installed and has it run at least once/, "must ask the right question");
});

// --- 2. launch kind -------------------------------------------------------

test("launch sessions are labelled from evidence: unpacked=first, short-circuit=warm", (t) => {
  const f = fixture({
    api: chatLog(),
    shell: launchLog({ unpackMs: null }) + "\n" + launchLog({ unpackMs: 720 }),
  });
  t.after(() => cleanup(t));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.launches.length, 2);
  assert.equal(data.launches[0].kind, "warm", "no unpack pair => warm");
  assert.equal(data.launches[1].kind, "first", "unpack pair present => first");
  // unpack is the PAIR (enter +4ms -> done +720ms), i.e. 716ms of work, not the
  // 720ms cumulative offset on the done line. Asserting the difference pins
  // that the pair semantics are honoured rather than the raw elapsed copied.
  assert.equal(data.launches[1].durations.unpack, 716);
});

// --- 3. chat ledger -------------------------------------------------------

test("the chat window balances against its parts (residual 0)", (t) => {
  const f = fixture({ api: chatLog({ firstByteMs: 3000, skillsImportMs: 1400, tailMs: 2000 }), shell: launchLog() });
  t.after(() => cleanup(t));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  const acc = data.chats[0].accounting;
  assert.equal(acc.complete, true);
  assert.equal(acc.residualMs, 0, "window must equal the sum of its disjoint parts");
  assert.equal(r.stdout.includes("LEDGER INCOMPLETE"), false);
});

test("two chats in one api.log become two ledgers, split at run-enqueue-enter", (t) => {
  const f = fixture({ api: chatLog() + chatLog({ firstByteMs: 1000 }), shell: launchLog() });
  t.after(() => cleanup(t));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.chats.length, 2);
  assert.equal(data.chats[0].accounting.residualMs, 0);
  assert.equal(data.chats[1].accounting.residualMs, 0);
});

// --- 4. incomplete ledger -------------------------------------------------

test("a ledger with no terminal mark reports the missing event and exits non-zero", (t) => {
  const f = fixture({ api: chatLog({ includeEnd: false }), shell: launchLog() });
  t.after(() => cleanup(t));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--no-html"]);
  assert.notEqual(r.status, 0, "an incomplete ledger must not exit 0");
  assert.match(r.stdout, /LEDGER INCOMPLETE/);
  assert.match(r.stdout, /first-chat-run-end-mark/, "the missing event must be named");
  assert.match(r.stdout, /DOES NOT BALANCE|INCOMPLETE/, "must never print a clean partial sum");
});

// --- 5. judgement ---------------------------------------------------------

test("over the real line is a regression; the same value passes under the mock line", (t) => {
  // skills-import 5000ms: over real (1400 x 1.4 = 1960) and over first (800 x 1.4
  // = 1120) too, so use a value that separates the two tables: 1500ms is over
  // the mock line (1120) but under the real one (1960). This is the whole
  // reason the real table exists — a genuine first-install cost must not be
  // reported as a regression forever.
  const f = fixture({ api: chatLog({ skillsImportMs: 1500 }), shell: launchLog() });
  t.after(() => cleanup(t));

  const real = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json", "--budget", "real"]);
  const realData = JSON.parse(real.stdout);
  const realRow = realData.chats[0].rows.find((r) => r.component === "skills-import");
  assert.equal(realRow.verdict, "ok", "1500ms is under the real line 1960ms");
  assert.equal(real.status, 0);

  const mock = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json", "--budget", "first"]);
  const mockData = JSON.parse(mock.stdout);
  const mockRow = mockData.chats[0].rows.find((r) => r.component === "skills-import");
  assert.equal(mockRow.verdict, "regression", "1500ms is over the mock line 1120ms");
  assert.equal(mock.status, 1);
});

test("a hang over the hard ceiling fails even on the real table", (t) => {
  const f = fixture({ api: chatLog({ firstByteMs: 130_000, tailMs: 10 }), shell: launchLog() });
  t.after(() => cleanup(t));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  const data = JSON.parse(r.stdout);
  const row = data.chats[0].rows.find((c) => c.component === "first-byte");
  assert.equal(row.verdict, "hang", "first-byte hangMs is 120000");
  assert.equal(r.status, 1);
});

// --- 6. json --------------------------------------------------------------

test("--json writes no file and prints one parseable document", (t) => {
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(t));
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout); // throws if not one document
  assert.equal(data.budgetName, "real");
  assert.ok(data.sources.api.file);
  assert.ok(Array.isArray(data.chats));
  assert.doesNotMatch(r.stdout, /report written/, "--json must not write the HTML");
});

test("--out writes the HTML where asked, and it names the scenario", (t) => {
  const f = fixture({ api: chatLog(), shell: launchLog() });
  t.after(() => cleanup(t));
  const out = join(f.root, "out", "report.html");
  const r = run(["--data-dir", f.dataDir, "--logs-dir", f.logsDir, "--out", out]);
  assert.equal(r.status, 0, r.stderr);
  const html = readFileSync(out, "utf8");
  assert.match(html, /真实安装实测报告/);
  assert.match(html, /real 场景/);
  assert.match(html, new RegExp(escRe(f.dataDir)), "the report must name which log it read");
});

function escRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
