// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// Regression coverage for #1673 F2: the macOS perf smoke names
// `data/jiuwenswarm/startup-diagnostics.log` and
// `data/jiuwenswarm-home/jiuwenswarm-sciencediscovery.log` in its failure
// line, but both live under the throwaway dir the smoke wipes in its EXIT
// handler unless SD_SMOKE_KEEP=1 — nothing requested that flag, so the next
// run's evidence was deleted before the CI upload step could read it
// (build-mac.sh even claimed it had been kept). The smoke now copies them,
// plus an lsof/ps snapshot, to the stable path named by SD_SMOKE_DIAG_DIR
// BEFORE the wipe. These cases run the real scripts against a mock .app with
// a fixture home (SD_SMOKE_REAL_HOME), on both the failing and the cancelled
// exit path the CI job uploads for. Round 0 (the wizard cold start) uses
// data-w0/ and app-stdout-wizard.log, so the cancelled case covers that
// fallback while the failed case covers the round-1 data/ path.
//
// The smoke is a macOS script, so on a host without `ditto` the fixture
// provides a one-line stand-in for the bundle copy; that step is not what
// these cases judge (the cleanup order is the same on both platforms).

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { createTest } from "../test/support/tagged/compat.mjs";
import { waitFor } from "../test/support/wait-for.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const execFileAsync = promisify(execFile);
const scriptsDir = fileURLToPath(new URL("../application/scripts/", import.meta.url));
const SMOKE = join(scriptsDir, "perf-smoke-mac.sh");
const COLLECTOR = join(scriptsDir, "perf-smoke-diagnostics.sh");

/** Stand-in for the packed .app: reads the seeded wizard state (the smoke
 * points HOME at the fixture) and writes the two JiuwenSwarm logs a real
 * first launch leaves in the throwaway dataDir. The caller appends how the
 * mock ends — `exit 0` for a smoke that gets a verdict, `exec sleep 60` for
 * one that is still running when the job is cancelled. */
const MOCK_APP = `#!/usr/bin/env bash
# Round 0 gets SCIENCE_DISCOVERY_DATA_DIR because no wizard-state exists yet;
# later rounds resolve the seeded wizard state like the real app.
UD="\${SCIENCE_DISCOVERY_DATA_DIR:-}"
if [ -z "$UD" ]; then
UD="$(/usr/bin/python3 - "$HOME" <<'PY'
import json, os, sys
home = sys.argv[1]
for name in ("sd-shell", "ScienceDiscovery"):
    try:
        print(json.load(open(os.path.join(home, "Library", "Application Support", name, "wizard-state.json")))["dataDir"])
        break
    except Exception:
        pass
PY
)"
fi
mkdir -p "$UD/jiuwenswarm" "$UD/jiuwenswarm-home"
printf 'mock jw: start begin\\n' >> "$UD/jiuwenswarm/startup-diagnostics.log"
printf 'mock jw: instance log line\\n' >> "$UD/jiuwenswarm-home/jiuwenswarm-sciencediscovery.log"
printf 'mock app stdout\\n'
# Lets a test signal the smoke only once the logs it will look for exist.
printf 'ready\\n' > "$HOME/mock-ready"
`;

async function createSmokeFixture(appTail = "exit 0") {
  const root = await mkdtemp(join(tmpdir(), "sd-perf-smoke-diag-"));
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const bin = join(root, "bin");
  const macos = join(root, "mock.app", "Contents", "MacOS");
  await mkdir(home, { recursive: true });
  await mkdir(tmp, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(macos, { recursive: true });
  await writeFile(join(macos, "ScienceDiscovery"), `${MOCK_APP}${appTail}\n`);
  await chmod(join(macos, "ScienceDiscovery"), 0o755);
  if (process.platform !== "darwin") {
    // The smoke copies the .app with `ditto --noqtn` (quarantine-stripping, a
    // macOS-only detail). The fixture copy is not quarantined, so a plain
    // recursive copy stands in for it and keeps these cases runnable off macOS.
    await writeFile(join(bin, "ditto"), '#!/bin/sh\nshift\ncp -R "$@"\n');
    await chmod(join(bin, "ditto"), 0o755);
  }
  return { app: join(root, "mock.app"), bin, diag: join(root, "diag"), home, root, tmp };
}

function runSmoke(fixture, env = {}) {
  const child = spawn("bash", [SMOKE, fixture.app], {
    env: {
      ...process.env,
      PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
      // The throwaway dirs land in the fixture, so "was it wiped?" is a
      // filesystem question the test can answer without touching /tmp.
      TMPDIR: fixture.tmp,
      SD_SMOKE_REAL_HOME: fixture.home,
      SD_SMOKE_SKIP_LOCK: "1",
      SD_SMOKE_DIAG_DIR: fixture.diag,
      SD_SMOKE_TIMEOUT_MS: "2000",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { output += String(chunk); });
  const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => output };
}

test("a failed smoke copies the jw diagnostics out before wiping its temp dir", async () => {
  const fixture = await createSmokeFixture();
  try {
    const run = runSmoke(fixture);
    const { code } = await run.exited;

    // The mock app writes no shell.log delta, so the smoke exits 6 without
    // reaching the gate — the same EXIT path a gate failure takes.
    assert.equal(code, 6, `the smoke reports the missing delta: ${run.output()}`);
    assert.match(
      await readFile(join(fixture.diag, "startup-diagnostics.log"), "utf8"),
      /mock jw: start begin/,
      "the startup diagnostics the failure line names survive the cleanup",
    );
    assert.match(
      await readFile(join(fixture.diag, "jiuwenswarm-sciencediscovery.log"), "utf8"),
      /mock jw: instance log line/,
      "the jw instance log survives the cleanup",
    );
    assert.match(await readFile(join(fixture.diag, "app-stdout.log"), "utf8"), /mock app stdout/);
    assert.ok((await stat(join(fixture.diag, "processes-ps.txt"))).size > 0, "the ps snapshot is written");
    assert.ok((await readFile(join(fixture.diag, "listen-lsof.txt"), "utf8")).length > 0,
      "the listener snapshot is written, with a note when lsof is unavailable");

    // The copy happens BEFORE the wipe: the throwaway dir is gone, the copy is not.
    assert.deepEqual(await readdir(fixture.tmp), [], "the throwaway smoke dir is still wiped");
    // ... and the seeded real userData was restored first, not left pointing at it.
    assert.equal(
      existsSync(join(fixture.home, "Library", "Application Support", "sd-shell", "wizard-state.json")),
      false,
      "the wizard state is restored before the wipe",
    );
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
  }
});

test("a cancelled smoke still copies the jw diagnostics out", async () => {
  const fixture = await createSmokeFixture("exec sleep 60");
  try {
    // The signal is queued while round 0's foreground click helper runs;
    // a short timeout lets that helper exit and the EXIT trap run promptly.
    const run = runSmoke(fixture, { SD_SMOKE_TIMEOUT_MS: "2000" });
    try {
      // The trap that turns a cancel into cleanup is installed before the
      // launch; wait for round 0's app pid so the signal lands in the wait
      // loop, and for the mock's own marker so the jw logs exist before it.
      await waitFor(() => /app pid \d+/.test(run.output()), "the smoke to launch the app");
      await waitFor(() => existsSync(join(fixture.home, "mock-ready")), "the mock app to write its jw logs");
      run.child.kill("SIGTERM");
      const { code } = await run.exited;

      assert.equal(code, 130, `a cancelled smoke exits 130: ${run.output()}`);
      assert.match(
        await readFile(join(fixture.diag, "startup-diagnostics.log"), "utf8"),
        /mock jw: start begin/,
        "a cancelled run keeps the diagnostics the failure upload expects",
      );
      assert.ok((await stat(join(fixture.diag, "processes-ps.txt"))).size > 0, "the ps snapshot is written");
      assert.deepEqual(await readdir(fixture.tmp), [], "a cancelled run still wipes the throwaway smoke dir");
    } finally {
      if (run.child.exitCode === null) run.child.kill("SIGKILL");
    }
  } finally {
    await rm(fixture.root, { force: true, recursive: true });
  }
});

test("the diagnostics collector tolerates a launch that wrote no jw logs", async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-perf-diag-"));
  try {
    const smoke = join(root, "smoke");
    const diag = join(root, "diag");
    await mkdir(smoke, { recursive: true });

    // A launch that died before JiuwenSwarm wrote anything must not fail the
    // copy — the port/process snapshot is then the only evidence there is.
    const { stderr } = await execFileAsync("bash", [COLLECTOR, smoke, diag]);
    assert.match(stderr, /diagnostics copied to/);
    assert.ok((await stat(join(diag, "processes-ps.txt"))).size > 0);
    assert.ok((await readFile(join(diag, "listen-lsof.txt"), "utf8")).length > 0);
    assert.equal(existsSync(join(diag, "startup-diagnostics.log")), false,
      "a log that was never written is not invented");

    // Unusable arguments are the one case it refuses.
    await assert.rejects(execFileAsync("bash", [COLLECTOR]), (error) => error.code === 2);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
