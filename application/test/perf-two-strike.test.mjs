// Pins the two-strike escalation semantics (T3.2, L-C3 noise rule):
// a regression needs TWO CONSECUTIVE runs to fail CI. The state carrier
// is the history chain inside the perf-metrics artifact — a check-run
// conclusion cannot carry it (strike-1 exits 0), so every behavior here
// that breaks the chain (unreadable history, unmeasured run, cap trim)
// must reset to "first strike", never to a false second strike.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, cpSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { metricFileName, writerPlatform, CHAT_ROWS } from "../scripts/lib/perf-metrics-files.mjs";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const SCRIPT = join(here, "scripts", "perf-two-strike.mjs");

// F1: writerPlatform() throws on any host that is neither win32 nor darwin
// unless SD_PERF_MACHINE names a platform. The TAG below runs at MODULE LOAD,
// so on Linux the whole file aborted before its first case — and the child
// perf-two-strike.mjs would have thrown at its own writerPlatform() call
// (scripts/perf-two-strike.mjs:213) even if this one were guarded.
//
// So the default is set on process.env BEFORE deriving the tag: spawnSync
// passes {...process.env}, which is how the children inherit it. `??=` leaves a
// real SD_PERF_MACHINE alone. It changes nothing on the mac/win CI jobs —
// writerPlatform reads process.platform first and only falls back to this tag
// when the host cannot answer — and it keeps the suite RUNNING on Linux rather
// than skipping it, which is what the "computed, never hard-coded" note below
// always meant.
process.env.SD_PERF_MACHINE ??= "ci-mac-test";

// The names are COMPUTED, never hard-coded: this test runs on both the mac and
// the win CI job, and the writer tags the file with the platform it runs on.
// A hard-coded `-mac` would make the suite red on one of the two jobs for a
// reason that has nothing to do with the two-strike rule.
const TAG = writerPlatform();
const HISTORY = metricFileName("history", TAG);
const historyPath = (dir) => join(dir, HISTORY);

function runStrike(current, previous) {
  const args = [SCRIPT, "--current", current];
  if (previous) args.push("--previous", previous);
  const res = spawnSync(process.execPath, ["--no-warnings", ...args], { encoding: "utf8" });
  assert.equal(res.error, undefined, res.error?.message ?? "");
  return res;
}

// D3 row shapes by gate kind: the sessions group nests rows under sessions[];
// the flat metrics carry rows[] directly.
//
// The sessions group is written the way the RENAMED gates write it — one file
// per metric (③④⑤) — because that is what this chain now reads. The chain
// reassembles them into one session array, so the rows reach the strike
// comparison exactly once whichever layout a dir uses.
function sessionsDoc(machine, rows) {
  const kind = rows[0]?.sessionKind ?? "warm";
  return { machine, kind: "sessions", sessions: [{ kind, rows }] };
}
function writeSessions(dir, machine, rows) {
  // ⑤'s rows are the api-domain ones; whatever is left is ③ or ④ by session
  // kind. A row whose component is not chat-domain goes to its kind's file.
  const chat = rows.filter((r) => CHAT_ROWS.includes(r.component));
  const shell = rows.filter((r) => !CHAT_ROWS.includes(r.component));
  const byKind = { first: [], warm: [] };
  for (const r of shell) byKind[r.sessionKind === "warm" ? "warm" : "first"].push(r);
  for (const [metric, group] of [["3-cold-start", byKind.first], ["4-warm-start", byKind.warm], ["5-first-chat", chat]]) {
    const path = join(dir, metricFileName(metric, TAG));
    if (group.length === 0) {
      rmSync(path, { force: true });
      continue;
    }
    writeFileSync(path, JSON.stringify({ ...sessionsDoc(machine, group), rows: group, kind: metric }, null, 2));
  }
}
function writeGate(dir, gate, machine, rows) {
  if (gate === "sessions") return writeSessions(dir, machine, rows);
  // The flat metrics are one file each under their own new name.
  const metric = { size: "1-installer-size", install: "2-install-duration", uninstall: "6-uninstall-residue" }[gate];
  if (!metric) throw new Error(`unknown gate "${gate}"`);
  writeFileSync(join(dir, metricFileName(metric, TAG)), JSON.stringify({ machine, kind: gate, rows }, null, 2));
}
const REG = (component, sessionKind, durationMs = 2000, budget = 1000) => ({
  component,
  sessionKind,
  durationMs,
  verdict: "regression",
  budget,
});
const OK = (component, sessionKind, durationMs = 500, budget = 1000) => ({
  component,
  sessionKind,
  durationMs,
  verdict: "ok",
  budget,
});

test("usage error: missing --current exits 2", () => {
  const res = runStrike("/nonexistent/definitely/not/here");
  assert.equal(res.status, 2);
});

test("first strike warns (exit 0), chains the history file, second strike fails (exit 1)", () => {
  const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // Run 1: one regression, no previous trend at all — first strike.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first"), OK("stack-spawned", "first")]);
    let res = runStrike(cur);
    assert.equal(res.status, 0, "first strike (no previous) must not fail");
    assert.match(res.stdout, /first strike \(warn\)/);

    // Chain: run 1's trend becomes run 2's "previous artifact".
    const prevDir = join(prev, "artifact");
    cpSync(cur, prevDir, { recursive: true });
    rmSync(historyPath(cur));

    // Run 2: SAME regression again — second consecutive strike, exit 1.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first"), OK("stack-spawned", "first")]);
    res = runStrike(cur, prevDir);
    assert.equal(res.status, 1, "same regression on consecutive runs must fail");
    assert.match(res.stdout, /SECOND strike \(consecutive\)/);

    // The new trend carries BOTH entries (the chain survives the strike).
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history.length, 2);
    assert.equal(trend.history[1].summary.regression, 1);
    assert.deepEqual(trend.history[1].regressions, ["ci-mac/first/run-enqueue"]);
  } finally {
    rmSync(prev, { recursive: true, force: true });
    rmSync(cur, { recursive: true, force: true });
  }
});

test("an ok run between two regressions breaks the chain — no second strike", () => {
  const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // Run 1: regression.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first")]);
    assert.equal(runStrike(cur).status, 0);
    const prevDir = join(prev, "artifact");
    cpSync(cur, prevDir, { recursive: true });
    rmSync(historyPath(cur));

    // Run 2: CLEAN (no regressions) — the chain's latest entry has none.
    writeGate(cur, "sessions", "ci-mac", [OK("run-enqueue", "first")]);
    assert.equal(runStrike(cur, prevDir).status, 0);
    const prevDir2 = join(prev, "artifact2");
    cpSync(cur, prevDir2, { recursive: true });
    rmSync(historyPath(cur));

    // Run 3: regression AGAIN — but not consecutive (run 2 was clean),
    // so it is a first strike, exit 0.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first")]);
    const res = runStrike(cur, prevDir2);
    assert.equal(res.status, 0, "a clean run in between resets the streak");
    assert.match(res.stdout, /first strike \(warn\)/);
  } finally {
    rmSync(prev, { recursive: true, force: true });
    rmSync(cur, { recursive: true, force: true });
  }
});

test("different component / machine / sessionKind never matches as a strike", () => {
  const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first")]);
    runStrike(cur);
    const prevDir = join(prev, "artifact");
    cpSync(cur, prevDir, { recursive: true });
    rmSync(historyPath(cur));

    // Same component, different sessionKind → different key.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "warm")]);
    assert.equal(runStrike(cur, prevDir).status, 0);

    // Same component + kind, different machine → different key (build-
    // machine-baseline rule: cross-machine strikes are meaningless).
    rmSync(historyPath(cur));
    writeGate(cur, "sessions", "ci-win", [REG("run-enqueue", "first")]);
    assert.equal(runStrike(cur, prevDir).status, 0);

    // Different component, everything else equal.
    rmSync(historyPath(cur));
    writeGate(cur, "sessions", "ci-mac", [REG("first-byte", "first")]);
    assert.equal(runStrike(cur, prevDir).status, 0);
  } finally {
    rmSync(prev, { recursive: true, force: true });
    rmSync(cur, { recursive: true, force: true });
  }
});

test("hang rows never strike — the absolute layer already failed its gate", () => {
  const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // Previous entry with a hang-flagged row.
    writeGate(cur, "sessions", "ci-mac", [
      { component: "model-dispatch", sessionKind: "first", durationMs: 65000, verdict: "hang", budget: 60000 },
    ]);
    runStrike(cur);
    const prevDir = join(prev, "artifact");
    cpSync(cur, prevDir, { recursive: true });
    rmSync(historyPath(cur));

    // Same row still hang now: hang is excluded from the strike key set.
    writeGate(cur, "sessions", "ci-mac", [
      { component: "model-dispatch", sessionKind: "first", durationMs: 66000, verdict: "hang", budget: 60000 },
    ]);
    const res = runStrike(cur, prevDir);
    assert.equal(res.status, 0, "hang verdicts are not strike material");
    assert.match(res.stdout, /hang 1/);
  } finally {
    rmSync(prev, { recursive: true, force: true });
    rmSync(cur, { recursive: true, force: true });
  }
});

test("no gate JSON (gates skipped) appends an empty entry — chain records, no strikes", () => {
  const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // Previous run had a regression.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first")]);
    runStrike(cur);
    const prevDir = join(prev, "artifact");
    cpSync(cur, prevDir, { recursive: true });
    rmSync(historyPath(cur));

    // Current run: nothing measured (gates' files absent too — a fresh
    // metrics dir from a run whose gates never executed).
    for (const metric of ["3-cold-start", "4-warm-start", "5-first-chat"]) {
      rmSync(join(cur, metricFileName(metric, TAG)), { force: true });
    }
    const res = runStrike(cur, prevDir);
    assert.equal(res.status, 0, "nothing to strike against — but the entry is recorded");
    assert.match(res.stdout, /no gate JSON/);
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history.length, 2);
    assert.equal(trend.history[1].gates.length, 0);
    assert.deepEqual(trend.history[1].regressions, []);

    // Follow-up: same regression again is a FIRST strike — the unmeasured
    // run broke the consecutive chain (conservative, no false strikes).
    const prevDir2 = join(prev, "artifact2");
    cpSync(cur, prevDir2, { recursive: true });
    rmSync(historyPath(cur));
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first")]);
    assert.equal(runStrike(cur, prevDir2).status, 0);
  } finally {
    rmSync(prev, { recursive: true, force: true });
    rmSync(cur, { recursive: true, force: true });
  }
});

test("flat gates (size/install/uninstall) read rows[] and chain the same way", () => {
  const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    writeGate(cur, "size", "ci-win", [
      { component: "installer", sessionKind: "size", durationMs: 700, verdict: "regression", budget: 821 },
    ]);
    assert.equal(runStrike(cur).status, 0);
    const prevDir = join(prev, "artifact");
    cpSync(cur, prevDir, { recursive: true });
    rmSync(historyPath(cur));

    writeGate(cur, "size", "ci-win", [
      { component: "installer", sessionKind: "size", durationMs: 710, verdict: "regression", budget: 821 },
    ]);
    const res = runStrike(cur, prevDir);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /ci-win\/size\/installer/);
  } finally {
    rmSync(prev, { recursive: true, force: true });
    rmSync(cur, { recursive: true, force: true });
  }
});

test("the history file itself is never ingested as a gate (re-run safety)", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // A leftover trend.json (double invocation, stale dir) must be ignored
    // by the fixed-file loader — only the four gate names load.
    writeGate(cur, "sessions", "ci-mac", [OK("run-enqueue", "first")]);
    const fakeTrend = { history: [{ regressions: ["ci-mac/first/run-enqueue"], gates: [] }] };
    writeFileSync(historyPath(cur), JSON.stringify(fakeTrend));
    const res = runStrike(cur);
    assert.equal(res.status, 0);
    // The written trend REPLACED the fake one (history is rebuilt from
    // the previous chain + current, and there was no --previous).
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history.length, 1);
    assert.deepEqual(trend.history[0].regressions, []);
  } finally {
    rmSync(cur, { recursive: true, force: true });
  }
});

test("trend chain caps at 30 entries (most recent kept)", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    writeGate(cur, "sessions", "ci-mac", [OK("run-enqueue", "first")]);
    assert.equal(runStrike(cur).status, 0);
    const long = { history: Array.from({ length: 40 }, (_, i) => ({ runId: `r${i}`, regressions: [], gates: [] })) };
    // Simulate a long chain as the previous artifact: this run appends.
    const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
    try {
      mkdirSync(join(prev, "artifact"));
      writeFileSync(join(prev, "artifact", HISTORY), JSON.stringify(long));
      const res = runStrike(cur, join(prev, "artifact"));
      assert.equal(res.status, 0);
      assert.match(res.stdout, /30 entr/);
      const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
      assert.equal(trend.history.length, 30);
      assert.equal(trend.history[28].runId, "r39"); // oldest trimmed, newest kept
      assert.equal(trend.history[29].summary.ok, 1); // this run's entry
    } finally {
      rmSync(prev, { recursive: true, force: true });
    }
  } finally {
    rmSync(cur, { recursive: true, force: true });
  }
});

// --- F2: the compat fallbacks must be EXECUTED, not just described -----------
//
// The PR calls these fallbacks the critical ones, yet the rewritten suite wrote
// only the new names, so nothing exercised them: deleting the fallback branch
// would not have turned anything red. Both failures are silent by construction
// — a missed history read prints "fresh chain" and resets the two-strike streak
// to a first strike for the whole 14-day retention window, which is exactly when
// the rule is being relied on.
//
// These two cases pin behaviour that was previously verified by hand only.
test("F2a: a LEGACY trend.json in --previous still carries the chain (second strike)", () => {
  const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // The previous artifact is a PRE-RENAME pack: its chain lives in
    // `trend.json`, not `perf-history-<tag>.json`. It is the 14-day window this
    // compat branch exists for.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first"), OK("stack-spawned", "first")]);
    assert.equal(runStrike(cur).status, 0);
    const chain = JSON.parse(readFileSync(historyPath(cur), "utf8"));

    const prevDir = join(prev, "artifact");
    mkdirSync(prevDir, { recursive: true });
    // ONLY the legacy name is present — no new-name history file at all.
    writeFileSync(join(prevDir, "trend.json"), JSON.stringify(chain, null, 2));
    rmSync(historyPath(cur));

    // Same regression again: the legacy chain must be read, or this would be a
    // first strike (exit 0) and the two-strike rule would silently stop firing.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first"), OK("stack-spawned", "first")]);
    const res = runStrike(cur, prevDir);
    assert.equal(res.status, 1, "the legacy trend.json must carry the chain into a second strike");
    assert.match(res.stdout, /SECOND strike \(consecutive\)/);
    assert.ok(
      !/fresh chain/.test(res.stdout),
      `the legacy history must NOT read as a fresh chain (stdout: ${res.stdout})`,
    );

    // The chain is REWRITTEN under the new name only, carrying both entries:
    // no dual write, and the legacy read is not lost.
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history.length, 2, "both entries survive the legacy -> new handoff");
    assert.equal(trend.history[1].summary.regression, 1);
    assert.ok(
      !existsSync(join(cur, "trend.json")),
      "the chain is written under the new name only — no dual write",
    );
  } finally {
    rmSync(prev, { recursive: true, force: true });
    rmSync(cur, { recursive: true, force: true });
  }
});

test("F2b: a LEGACY sessions.json in --current reports a regression ONCE, not once per metric", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // The pre-rename layout: ③④⑤ all live in ONE `sessions.json`, and no
    // per-metric file exists. The reader must find it through the legacy name.
    const rows = [REG("run-enqueue", "first"), OK("stack-spawned", "first")];
    writeFileSync(
      join(cur, "sessions.json"),
      JSON.stringify({ machine: "ci-mac", kind: "sessions", sessions: [{ kind: "first", rows }] }, null, 2),
    );
    for (const metric of ["3-cold-start", "4-warm-start", "5-first-chat"]) {
      rmSync(join(cur, metricFileName(metric, TAG)), { force: true });
    }

    const res = runStrike(cur);
    assert.equal(res.status, 0, "a first strike still only warns");
    // The regression is ONE row in ONE session of ONE legacy doc. ③④⑤ share
    // that legacy name, so a reader that treated the three legacy hits as three
    // gates would file the same row three times and report three strikes.
    const entry = JSON.parse(readFileSync(historyPath(cur), "utf8")).history.at(-1);
    assert.deepEqual(
      entry.regressions,
      ["ci-mac/first/run-enqueue"],
      "the legacy sessions.json regression is reported exactly once",
    );
    assert.equal(entry.summary.regression, 1, "the legacy sessions.json summary counts one regression, not three");
  } finally {
    rmSync(cur, { recursive: true, force: true });
  }
});

// --- platform-suffixed file names -------------------------------------------------
// The platform-suffixed convention names a gate's file after the metric it
// carries; the older layout named it after the gate. Both must load, because a
// missing file is NOT an error here — it reads as "gate did not run" and an
// empty entry is appended. A name that fails to load therefore looks exactly
// like a gate that never ran, which is why each case below pins the loaded
// row count rather than just the exit code.
//
// The GATE names below are hard-coded to `-linux` on purpose: the point is that
// a reader finds a metric whatever platform wrote it, so this suite must stay
// green on a mac or win host reading a linux artifact. The CARRIER name is the
// opposite — it is what THIS process writes, so it is computed (`historyPath`)
// and would be wrong to pin to one platform.
//
// These cases predate the shared name table and assumed the chain wrote its
// carrier under the SAME convention as the gates it found (a legacy-only dir
// got `trend.json`). The contract is now one-directional — write the new name,
// read both — because a carrier whose name follows the gates it happened to
// find lets one chain fork into two files. All three CI chains look for
// `perf-history-*.json` first and `trend.json` second, so the new name is
// always the one they find.

function gateDoc(gate, machine, rows) {
  if (gate === "sessions") return { machine, kind: "sessions", sessions: [{ kind: rows[0]?.sessionKind ?? "warm", rows }] };
  return { machine, kind: gate, rows };
}
function writeNamedGate(dir, name, gate, machine, rows) {
  writeFileSync(join(dir, name), JSON.stringify(gateDoc(gate, machine, rows), null, 2));
}

test("platform-suffixed gate files load and strike across runs", () => {
  const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    writeNamedGate(cur, "perf-1-installer-size-linux.json", "size", "linux-x64", [
      REG("installer", "size", 700, 900),
    ]);
    // Run 1: first strike.
    const first = runStrike(cur, prev);
    assert.equal(first.status, 0);
    assert.match(first.stdout, /1 rows across 1 gates/);
    assert.match(first.stdout, /first strike \(warn\)/);

    // Run 2: the same regression again — second strike. This only works if
    // run 1's entry was actually written and read back under the new name.
    const second = runStrike(cur, cur);
    assert.equal(second.status, 1);
    assert.match(second.stdout, /SECOND strike \(consecutive\)/);
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history.length, 2);
    assert.deepEqual(trend.history[1].regressions, ["linux-x64/size/installer"]);
  } finally {
    rmSync(cur, { recursive: true, force: true });
    rmSync(prev, { recursive: true, force: true });
  }
});

test("a mixed dir loads each gate once — the suffixed name wins, never both", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // A leftover legacy file next to the new one must NOT be ingested as a
    // second copy of the same metric: that would double every row count and
    // make one regression look like two strikes in one run.
    writeNamedGate(cur, "perf-2-install-duration-linux.json", "install", "linux-x64", [
      REG("install-extract", "install", 30000, 180000),
    ]);
    writeNamedGate(cur, "install.json", "install", "linux-x64", [OK("install-extract", "install")]);
    const res = runStrike(cur);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /1 rows across 1 gates/);
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history[0].gates.length, 1);
    assert.deepEqual(trend.history[0].regressions, ["linux-x64/install/install-extract"]);
  } finally {
    rmSync(cur, { recursive: true, force: true });
  }
});

test("a legacy-only dir still chains — the carrier is written under this platform's new name", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    writeGate(cur, "sessions", "ci-win", [OK("run-enqueue", "first")]);
    const res = runStrike(cur);
    assert.equal(res.status, 0);
    // One carrier, under the new name. The legacy `trend.json` is READ for the
    // 14-day window and never written, so a chain can never fork into two files
    // that disagree about which run was last.
    assert.ok(existsSync(historyPath(cur)), "the chain is carried under this platform's new name");
    assert.ok(!existsSync(join(cur, "trend.json")), "no legacy carrier is written — the chain has one name");
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history.length, 1);
  } finally {
    rmSync(cur, { recursive: true, force: true });
  }
});

test("a suffixed carrier is read from --previous and written back under this platform's name", () => {
  const prev = mkdtempSync(join(tmpdir(), "two-strike-prev."));
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // The previous run's artifact carries the chain under the suffixed name.
    // If it were not read, the chain would silently restart every run and a
    // second strike could never fire.
    writeFileSync(
      join(prev, "perf-history-linux.json"),
      JSON.stringify({ history: [{ runId: "r0", regressions: [], gates: [] }] }),
    );
    writeNamedGate(cur, "perf-1-installer-size-linux.json", "size", "linux-x64", [OK("installer", "size")]);
    const res = runStrike(cur, prev);
    assert.equal(res.status, 0);
    // Written back under the name THIS process writes — never forked into a
    // second carrier, which would split one chain in two.
    assert.ok(existsSync(historyPath(cur)));
    assert.ok(!existsSync(join(cur, "trend.json")));
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history.length, 2);
    assert.equal(trend.history[0].runId, "r0");
    assert.equal(trend.history[1].summary.ok, 1);
  } finally {
    rmSync(cur, { recursive: true, force: true });
    rmSync(prev, { recursive: true, force: true });
  }
});

test("no gate file under either name behaves exactly as before", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // The regression guard for the silent-degradation hazard: an unrecognised
    // name must not become a new "gate did not run" path with different
    // output, and must not invent rows.
    const res = runStrike(cur);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /no gate JSON under the metrics dir \(gates did not run\)/);
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history.length, 1);
    assert.deepEqual(trend.history[0].gates, []);
    assert.deepEqual(trend.history[0].regressions, []);
  } finally {
    rmSync(cur, { recursive: true, force: true });
  }
});

test("⑦ prompt-size rows enter the history chain as observed rows and never strike", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    writeNamedGate(cur, metricFileName("7-prompt-size", TAG), "7-prompt-size", "ci-linux", [
      { component: "prompt-size", durationMs: 54486, chars: 54486, verdict: "observed", budget: null },
      { component: "prompt-size-system", durationMs: 25045, chars: 25045, verdict: "observed", budget: null },
      { component: "prompt-size-history", durationMs: 703, chars: 703, verdict: "observed", budget: null },
      { component: "prompt-size-tools", durationMs: 28738, chars: 28738, verdict: "observed", budget: null },
    ]);
    const res = runStrike(cur);
    assert.equal(res.status, 0, "⑦ rows are observed-only and must never fail the run");
    assert.match(res.stdout, /4 rows across 1 gates/);
    assert.doesNotMatch(res.stdout, /REG /, "no regression row may be invented from observed rows");
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    assert.equal(trend.history.length, 1);
    const gates = trend.history[0].gates;
    assert.equal(gates.length, 1);
    assert.equal(gates[0].gate, "7-prompt-size");
    assert.equal(gates[0].rows.length, 4);
    const big = gates[0].rows.find((r) => r.component === "prompt-size");
    assert.ok(big, "the ⑦ headline row is chained");
    assert.equal(big.durationMs, 54486, "⑦ keeps its character count in durationMs");
    assert.equal(big.verdict, "observed");
    assert.equal(big.sessionKind, undefined, "a single-point marker carries no sessionKind");
    assert.deepEqual(trend.history[0].regressions, []);
    assert.equal(trend.history[0].summary.regression, 0);
    assert.equal(trend.history[0].summary.ok, 0);
  } finally {
    rmSync(cur, { recursive: true, force: true });
  }
});

test("⑦ prompt-size is in the chain's flat gate list (removing it breaks the ⑦ trend card in CI)", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // The report's history source is this chain; if ⑦ were dropped from
    // FLAT_GATE_METRICS the file would exist and be uploaded but no ⑦ rows
    // would reach the entry. Pin the gate label here so a future removal
    // fails this test instead of silently emptying the ⑦ trend in CI.
    writeNamedGate(cur, metricFileName("7-prompt-size", TAG), "7-prompt-size", "ci-linux", [
      { component: "prompt-size", durationMs: 54486, verdict: "observed", budget: null },
    ]);
    writeGate(cur, "sessions", "ci-linux", [OK("run-enqueue", "first")]);
    const res = runStrike(cur);
    assert.equal(res.status, 0);
    const trend = JSON.parse(readFileSync(historyPath(cur), "utf8"));
    const labels = trend.history[0].gates.map((g) => g.gate);
    assert.ok(labels.includes("7-prompt-size"), `chain gates must include 7-prompt-size; got ${labels.join(", ")}`);
    assert.ok(labels.includes("sessions"), "sessions still collected alongside ⑦");
  } finally {
    rmSync(cur, { recursive: true, force: true });
  }
});

test("the chain carrier is never ingested as a gate under either name", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    writeGate(cur, "sessions", "ci-mac", [OK("run-enqueue", "first")]);
    // Both carrier names present, both must be ignored as gates.
    writeFileSync(join(cur, "trend.json"), JSON.stringify({ history: [{ regressions: ["ci-mac/first/run-enqueue"], gates: [] }] }));
    writeFileSync(
      join(cur, "perf-history-linux.json"),
      JSON.stringify({ history: [{ regressions: ["ci-mac/first/run-enqueue"], gates: [] }] }),
    );
    const res = runStrike(cur);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /1 rows across 1 gates/);
  } finally {
    rmSync(cur, { recursive: true, force: true });
  }
});
