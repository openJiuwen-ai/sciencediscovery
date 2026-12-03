// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});
const cli = fileURLToPath(new URL("../scripts/perf-gate.mjs", import.meta.url));

type Report = {
  exitCode: number;
  log: string;
  budgetSource: string;
  sessions: Array<{
    kind: "first" | "warm" | null;
    note?: string;
    rows: Array<{ component: string; verdict: string; durationMs: number | null; blockedBy?: string; missing?: string; note?: string }>;
    summary: { ok: number; hang: number; regression: number; blocked: number; skipped?: number };
  }>;
};

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "sd-perf gate-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const name = "owned shell.log";
  const path = join(cwd, name);
  const set = (lines: string[], separator = "\n") => writeFile(path, lines.join(separator), "utf8");
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const report = (...flags: string[]) => {
    const result = run(name, "--json", ...flags);
    assert.equal(result.stderr, "");
    const value = JSON.parse(result.stdout) as Report;
    assert.equal(value.exitCode, result.status);
    return value;
  };
  return { name, path, set, run, report };
}

function timeline(options: {
  clock?: number; first?: boolean; runnerReady?: number; memory?: "skipped" | "missing"; jwHang?: boolean;
  warmupStatus?: number; outOfOrder?: boolean; inPlace?: boolean;
} = {}) {
  const {
    clock = Date.UTC(2026, 0, 2), first = false, runnerReady = 200, memory,
    jwHang = false, warmupStatus = 200, outOfOrder = false, inPlace = false,
  } = options;
  const line = (offset: number, message: string) => new Date(clock + offset).toISOString() + " " + message;
  const shell = (offset: number, event: string, suffix = "") => line(offset, `[perf] ${event} elapsed=${offset}ms${suffix}`);
  const stack = (offset: number, event: string) => line(offset, `[stack:err] [SD-PERF] stack ${event} +${offset}ms`);
  const jw = (offset: number, event: string) => line(offset, `[stack:err] [SD-PERF] jw ${event} +${offset}ms`);
  const bootstrap = first
    ? inPlace ? [shell(200, "bootstrap in-place-fix-enter")] : [shell(200, "bootstrap unpack-enter"), shell(800, "bootstrap unpack-done")]
    : [shell(200, "bootstrap short-circuit", " unpackNeeded=false")];
  const memoryEvents = memory === "skipped"
    ? [stack(30, "memory-graph-skipped")]
    : [stack(30, "memory-graph-spawn"), ...(memory === "missing" ? [] : [stack(450, "memory-graph-healthy")])];
  const done = jwHang
    ? []
    : [
        jw(4500, "IS-UP"),
        ...(outOfOrder
          ? [shell(4997, "loadUi-loadURL"), shell(5000, "AGENT-READY")]
          : [shell(5000, "AGENT-READY"), shell(5040, "loadUi-loadURL")]),
        line(5500, `[warmup] first-chat /api/mcp/sources/reload -> ${warmupStatus}`),
      ];
  return [
    shell(0, "module-load"),
    shell(100, "bootstrapPackaged-enter", ` provisioning=${first}`),
    ...bootstrap,
    shell(1000, "stack-spawned"),
    stack(10, "runner-spawn"),
    stack(runnerReady + 10, "runner-healthy"),
    ...memoryEvents,
    stack(50, "evolve-spawn"),
    stack(400, "evolve-healthy"),
    stack(100, "api-spawn"),
    shell(1200, "HEALTH-200"),
    jw(300, "spawn-jw-app"),
    ...done,
  ];
}

test("without a log argument the release gate explains its command syntax and exits with a usage error", async t => {
  const f = await fixture(t);
  const result = f.run("--json");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing <shell\.log> path/);
  assert.match(result.stdout, /usage:.*--fail-on-regression.*--hang-only/);
});

test("an unreadable absolute log path is reported before the gate attempts to judge sessions", async t => {
  const f = await fixture(t);
  const result = f.run(f.path, "--json");
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes(`cannot read ${f.path}:`));
  assert.match(result.stderr, /ENOENT/);
  assert.doesNotMatch(result.stdout, /"sessions"/);
});

test("an existing log with no module load is distinguished from an unreadable log", async t => {
  const f = await fixture(t);
  await f.set(timeline().slice(1));
  const result = f.run(f.name);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no perf sessions found.*no \[perf\] module-load line/);
  assert.doesNotMatch(result.stderr, /cannot read/);
});

test("a log containing only unclassified attach launches yields no measurements and a distinct JSON exit code", async t => {
  const f = await fixture(t);
  await f.set(timeline().filter(line => !line.includes("bootstrapPackaged-enter")));
  const report = f.report();
  assert.equal(report.exitCode, 3);
  assert.equal(report.sessions.length, 1);
  assert.equal(report.sessions[0]?.kind, null);
  assert.deepEqual(report.sessions[0]?.rows, []);
  assert.match(report.sessions[0]?.note ?? "", /refusing to guess/);
});

test("a renamed CRLF log is read from another directory without mutation and judges two launches independently", async t => {
  const f = await fixture(t);
  await f.set([...timeline({ first: true }), ...timeline({ clock: Date.UTC(2026, 0, 3) })], "\r\n");
  const before = await readFile(f.path);
  const report = f.report();
  assert.equal(report.exitCode, 0);
  assert.equal(report.log, f.name);
  assert.match(report.budgetSource, /[/\\]application[/\\]scripts[/\\]perf-budget\.json$/);
  assert.deepEqual(report.sessions.map(({ kind }) => kind), ["first", "warm"]);
  assert.equal(report.sessions[0]?.rows.find(row => row.component === "unpack")?.durationMs, 600);
  assert.equal(report.sessions[1]?.rows.some(row => row.component === "unpack"), false);
  assert.deepEqual(await readFile(f.path), before);
});

test("the shell report warns on a regression and escalates only when the release caller requests it", async t => {
  const f = await fixture(t);
  await f.set(timeline({ runnerReady: 2_000 }));
  const warning = f.run(f.name);
  const escalated = f.run(f.name, "--fail-on-regression");
  assert.equal(warning.status, 0);
  assert.match(warning.stdout, /session 1 \[warm\]: REGRESSION/);
  assert.match(warning.stdout, /REG\s+runner-ready\s+2000ms/);
  assert.equal(escalated.status, 1);
  assert.match(escalated.stdout, /escalated: --fail-on-regression/);
});

test("hang-only mode bypasses machine-relative regression escalation while preserving measured durations", async t => {
  const f = await fixture(t);
  await f.set(timeline({ runnerReady: 2_000 }));
  const report = f.report("--hang-only", "--fail-on-regression");
  const run = report.sessions[0]?.rows.find(row => row.component === "runner-ready");
  assert.equal(report.exitCode, 0);
  assert.equal(report.sessions[0]?.summary.regression, 0);
  assert.equal(run?.durationMs, 2000);
  assert.equal(run?.verdict, "ok");
  assert.match(run?.note ?? "", /no baseline for this machine/);
});

test("an absolute hang on a later launch fails the CLI even in hang-only mode", async t => {
  const f = await fixture(t);
  await f.set([...timeline(), ...timeline({ clock: Date.UTC(2026, 0, 3), runnerReady: 30_001 })]);
  const report = f.report("--hang-only");
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.sessions.map(session => session.summary.hang), [0, 1]);
  assert.equal(report.sessions[1]?.rows.find(row => row.component === "runner-ready")?.durationMs, 30_001);
});

test("missing Swarm readiness surfaces one root hang and identifies its three dependent stages", async t => {
  const f = await fixture(t);
  await f.set(timeline({ jwHang: true }));
  const report = f.report();
  const session = report.sessions[0];
  assert.equal(report.exitCode, 1);
  assert.equal(session?.summary.hang, 1);
  assert.match(session?.rows.find(row => row.verdict === "hang")?.missing ?? "", /IS-UP \(jw\)/);
  assert.deepEqual(session?.rows.filter(row => row.verdict === "blocked").map(row => [row.component, row.blockedBy]), [
    ["agent-ready", "jw-ready"], ["shell-ui", "jw-ready"], ["warmup-done", "jw-ready"],
  ]);
  assert.match(f.run(f.name).stdout, /BLK\s+shell-ui.*blocked by jw-ready/);
});

test("the optional Memory Graph skip marker and a started sidecar missing readiness produce distinct exit results", async t => {
  const f = await fixture(t);
  await f.set(timeline({ memory: "skipped" }));
  const skipped = f.run(f.name);
  assert.equal(skipped.status, 0);
  assert.match(skipped.stdout, /SKP\s+memory-graph-ready.*skipped marker/);
  await f.set(timeline({ memory: "missing" }));
  const started = f.run(f.name);
  assert.equal(started.status, 1);
  assert.match(started.stdout, /HANG\s+memory-graph-ready.*memory-graph-healthy/);
});

test("a failing warmup HTTP response is visible as its own missing success event after agent readiness", async t => {
  const f = await fixture(t);
  await f.set(timeline({ warmupStatus: 503 }));
  const report = f.report();
  assert.equal(report.exitCode, 1);
  assert.equal(report.sessions[0]?.rows.find(row => row.component === "agent-ready")?.verdict, "ok");
  const warmup = report.sessions[0]?.rows.find(row => row.component === "warmup-done");
  assert.equal(warmup?.verdict, "hang");
  assert.match(warmup?.missing ?? "", /warmup-first-chat/);
});

test("an in-place first launch accepts concurrent UI readiness emitted before agent readiness", async t => {
  const f = await fixture(t);
  await f.set(timeline({ first: true, inPlace: true, outOfOrder: true }));
  const report = f.report();
  assert.equal(report.exitCode, 0);
  assert.equal(report.sessions[0]?.kind, "first");
  assert.equal(report.sessions[0]?.rows.some(row => row.component === "unpack"), false);
  const ui = report.sessions[0]?.rows.find(row => row.component === "shell-ui");
  assert.equal(ui?.durationMs, 3);
  assert.match(ui?.note ?? "", /events out of order/);
});
