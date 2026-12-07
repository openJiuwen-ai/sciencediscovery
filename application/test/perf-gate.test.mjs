// Pins the perf-gate CLI's --json output to the D3 unified-metrics contract
// (the shape CI collectors concatenate into one artifact). Any change that
// drops machine / generatedAt / mode / sessionKind turns this red by name.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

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

test("SD_PERF_JSON_DIR files the same D3 JSON as sessions.json (no --json needed)", () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-gate-test."));
  try {
    const log = join(dir, "shell.log");
    writeFileSync(log, WARM_LOG);
    const res = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", join(here, "scripts", "perf-gate.mjs"), log, "--hang-only"],
      { encoding: "utf8", env: { ...process.env, SD_PERF_MACHINE: "ci-macos-test", SD_PERF_JSON_DIR: join(dir, "metrics") } },
    );
    // stdout here is the human report (no --json), the file is the JSON.
    assert.ok(!res.stdout.trim().startsWith("{"), "stdout without --json stays human-readable");
    const filed = JSON.parse(readFileSync(join(dir, "metrics", "sessions.json"), "utf8"));
    assert.equal(filed.machine, "ci-macos-test");
    assert.equal(filed.mode, "hang-only");
    assert.equal(filed.sessions.length, 1);
    assert.equal(filed.sessions[0].kind, "warm");
    assert.ok(filed.sessions[0].rows.length > 0);
    // the file and the --json stdout are the SAME document shape
    const res2 = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", join(here, "scripts", "perf-gate.mjs"), log, "--json", "--hang-only"],
      { encoding: "utf8", env: { ...process.env } },
    );
    const stdoutDoc = JSON.parse(res2.stdout);
    assert.deepEqual(
      Object.keys(filed).sort(),
      Object.keys(stdoutDoc).sort(),
      "filed doc carries the same keys as the --json stdout doc",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
