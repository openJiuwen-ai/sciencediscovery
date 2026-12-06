// Pins the two-strike escalation semantics (T3.2, L-C3 noise rule):
// a regression needs TWO CONSECUTIVE runs to fail CI. The state carrier
// is the trend.json chain inside the perf-metrics artifact — a check-run
// conclusion cannot carry it (strike-1 exits 0), so every behavior here
// that breaks the chain (unreadable trend, unmeasured run, cap trim)
// must reset to "first strike", never to a false second strike.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, cpSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const SCRIPT = join(here, "scripts", "perf-two-strike.mjs");

function runStrike(current, previous) {
  const args = [SCRIPT, "--current", current];
  if (previous) args.push("--previous", previous);
  const res = spawnSync(process.execPath, ["--no-warnings", ...args], { encoding: "utf8" });
  assert.equal(res.error, undefined, res.error?.message ?? "");
  return res;
}

// D3 row shapes by gate kind: sessions docs nest rows under sessions[];
// size/install/uninstall docs are flat rows[].
function gateDoc(gate, machine, rows) {
  if (gate === "sessions") return { machine, kind: "sessions", sessions: [{ kind: rows[0]?.sessionKind ?? "warm", rows }] };
  return { machine, kind: gate, rows };
}
function writeGate(dir, gate, machine, rows) {
  writeFileSync(join(dir, `${gate}.json`), JSON.stringify(gateDoc(gate, machine, rows), null, 2));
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

test("first strike warns (exit 0), chains trend.json, second strike fails (exit 1)", () => {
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
    rmSync(join(cur, "trend.json"));

    // Run 2: SAME regression again — second consecutive strike, exit 1.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "first"), OK("stack-spawned", "first")]);
    res = runStrike(cur, prevDir);
    assert.equal(res.status, 1, "same regression on consecutive runs must fail");
    assert.match(res.stdout, /SECOND strike \(consecutive\)/);

    // The new trend carries BOTH entries (the chain survives the strike).
    const trend = JSON.parse(readFileSync(join(cur, "trend.json"), "utf8"));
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
    rmSync(join(cur, "trend.json"));

    // Run 2: CLEAN (no regressions) — the chain's latest entry has none.
    writeGate(cur, "sessions", "ci-mac", [OK("run-enqueue", "first")]);
    assert.equal(runStrike(cur, prevDir).status, 0);
    const prevDir2 = join(prev, "artifact2");
    cpSync(cur, prevDir2, { recursive: true });
    rmSync(join(cur, "trend.json"));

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
    rmSync(join(cur, "trend.json"));

    // Same component, different sessionKind → different key.
    writeGate(cur, "sessions", "ci-mac", [REG("run-enqueue", "warm")]);
    assert.equal(runStrike(cur, prevDir).status, 0);

    // Same component + kind, different machine → different key (build-
    // machine-baseline rule: cross-machine strikes are meaningless).
    rmSync(join(cur, "trend.json"));
    writeGate(cur, "sessions", "ci-win", [REG("run-enqueue", "first")]);
    assert.equal(runStrike(cur, prevDir).status, 0);

    // Different component, everything else equal.
    rmSync(join(cur, "trend.json"));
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
    rmSync(join(cur, "trend.json"));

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
    rmSync(join(cur, "trend.json"));

    // Current run: nothing measured (gates' files absent too — a fresh
    // metrics dir from a run whose gates never executed).
    rmSync(join(cur, "sessions.json"));
    const res = runStrike(cur, prevDir);
    assert.equal(res.status, 0, "nothing to strike against — but the entry is recorded");
    assert.match(res.stdout, /no gate JSON/);
    const trend = JSON.parse(readFileSync(join(cur, "trend.json"), "utf8"));
    assert.equal(trend.history.length, 2);
    assert.equal(trend.history[1].gates.length, 0);
    assert.deepEqual(trend.history[1].regressions, []);

    // Follow-up: same regression again is a FIRST strike — the unmeasured
    // run broke the consecutive chain (conservative, no false strikes).
    const prevDir2 = join(prev, "artifact2");
    cpSync(cur, prevDir2, { recursive: true });
    rmSync(join(cur, "trend.json"));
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
    rmSync(join(cur, "trend.json"));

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

test("trend.json itself is never ingested as a gate (re-run safety)", () => {
  const cur = mkdtempSync(join(tmpdir(), "two-strike-cur."));
  try {
    // A leftover trend.json (double invocation, stale dir) must be ignored
    // by the fixed-file loader — only the four gate names load.
    writeGate(cur, "sessions", "ci-mac", [OK("run-enqueue", "first")]);
    const fakeTrend = { history: [{ regressions: ["ci-mac/first/run-enqueue"], gates: [] }] };
    writeFileSync(join(cur, "trend.json"), JSON.stringify(fakeTrend));
    const res = runStrike(cur);
    assert.equal(res.status, 0);
    // The written trend REPLACED the fake one (history is rebuilt from
    // the previous chain + current, and there was no --previous).
    const trend = JSON.parse(readFileSync(join(cur, "trend.json"), "utf8"));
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
      writeFileSync(join(prev, "artifact", "trend.json"), JSON.stringify(long));
      const res = runStrike(cur, join(prev, "artifact"));
      assert.equal(res.status, 0);
      assert.match(res.stdout, /30 entr/);
      const trend = JSON.parse(readFileSync(join(cur, "trend.json"), "utf8"));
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
