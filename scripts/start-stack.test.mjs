// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// Regression coverage for the two ways an interrupted mirror `uv sync` used to
// leave the working tree holding mirror-resolved versions of uv.lock.
//
// The launcher is run against a fixture root (it resolves its repository root
// from its own scripts/ directory), with a fake `uv` that rewrites the lockfile
// and then keeps writing for a while. That is the window a SIGTERM used to
// survive: cleanup() restored the backup and deleted it while uv was still
// running, so uv's next write won and nothing was left to recover from.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createTest } from "../test/support/tagged/compat.mjs";
import { waitFor } from "../test/support/wait-for.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const scriptDir = fileURLToPath(new URL(".", import.meta.url));
const PRISTINE = "version = 1\n# committed resolution\n";
const MIRROR = "version = 1\n# mirror resolution\n";

/** A copy of the launcher in a fixture root, so the real checkout is untouched. */
async function createLauncherRoot({ stubJiuwenswarm = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "sd-start-stack-"));
  await mkdir(join(root, "scripts"), { recursive: true });
  await cp(join(scriptDir, "lib"), join(root, "scripts", "lib"), { recursive: true });
  await cp(join(scriptDir, "start-stack.mjs"), join(root, "scripts", "start-stack.mjs"));
  if (stubJiuwenswarm) {
    // The real module needs an installed JiuwenSwarm tree; these cases only
    // exercise what the launcher does while `cmdStart` rejects and afterwards.
    await writeFile(join(root, "scripts", "jiuwenswarm.mjs"), JW_STUB);
  } else {
    await cp(join(scriptDir, "jiuwenswarm.mjs"), join(root, "scripts", "jiuwenswarm.mjs"));
  }
  await writeFile(join(root, "package.json"), '{"name":"fixture","private":true}\n');
  await writeFile(join(root, "uv.lock"), PRISTINE);
  const bin = join(root, "bin");
  await mkdir(bin);
  // The launcher only needs these three on PATH to clear its dependency check.
  await writeFile(join(bin, "pnpm"), "#!/bin/sh\nexit 0\n");
  await chmod(join(bin, "pnpm"), 0o755);
  return { bin, root };
}

function launch(root, bin, extraArgs, extraEnv = {}) {
  const child = spawn(
    process.execPath,
    [join(root, "scripts", "start-stack.mjs"), "--mode", "local", "--no-jiuwenswarm", "--no-node-build", ...extraArgs],
    {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        SCIENCE_AGENT_PYPI_INDEX: "http://mirror.invalid/simple",
        SCIENCE_DISCOVERY_DATA_DIR: join(root, ".data"),
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => {
    // A killed grandchild can outlive the launcher holding the write end of
    // these pipes; release our end so the test does not wait for it.
    child.stdout.destroy();
    child.stderr.destroy();
    resolve({ code, signal });
  }));
  return { child, exited, output: () => `${stdout}\n${stderr}` };
}

/**
 * Stand-in for scripts/jiuwenswarm.mjs whose `cmdStart` always rejects, the
 * way the real one does at its PROBE_DEADLINE_MS deadline (#1673).
 * `stopDetachedSync` records the stop it would run, so a test can tell whether
 * the launcher tore the detached group down after the failed start.
 */
const JW_STUB = `
import { writeFileSync } from "node:fs";
const marker = process.env.SD_TEST_JW_STOP_MARKER;
const root = process.env.SD_TEST_JW_ROOT ?? process.cwd();
export function jwConfig() { return { root, instance: "sciencediscovery", dataDir: root, home: "" }; }
export async function isUp() { return false; }
export async function readInstancePorts() {
  const raw = process.env.SD_TEST_JW_PORTS;
  return raw ? JSON.parse(raw) : null;
}
export async function cmdStart() { throw new Error("JiuwenSwarm did not come up within 240s (test stub)"); }
export async function jwEnv() { throw new Error("JiuwenSwarm is not installed (test stub)"); }
export function stopDetachedSync(cfg) {
  if (marker) writeFileSync(marker, \`--stop \${cfg.instance}\\n\`);
}
`;

/** A loopback port nothing is listening on right now (the launcher preflights
 * every port it will bind and refuses to start on an occupied one). */
async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

/**
 * Fixture for the JiuwenSwarm start path: a launcher copy with the rejecting
 * jw stub and the one venv that clears its preflight (`adapterPython` must
 * exist, or the launcher fails before it ever reaches the jw start).
 */
async function createJiuwenswarmFixture() {
  const { bin, root } = await createLauncherRoot({ stubJiuwenswarm: true });
  const venvBin = join(root, ".data", "envs", "sd-services", "bin");
  await mkdir(venvBin, { recursive: true });
  // Executable but inert: adapter/evolve are spawned from this path and the
  // failure under test happens on the jw promise, not on them.
  await writeFile(join(venvBin, "python"), "#!/bin/sh\nexit 0\n");
  await chmod(join(venvBin, "python"), 0o755);
  await writeFile(join(bin, "uv"), "#!/bin/sh\nexit 0\n");
  await chmod(join(bin, "uv"), 0o755);
  const marker = join(root, "jw-stop.txt");
  const env = {
    // Every port the launcher preflights, on numbers nothing else holds.
    SCIENCE_AGENT_RUNNER_PORT: String(await freePort()),
    SCIENCE_AGENT_PORT: String(await freePort()),
    SCIENCE_AGENT_LEGACY_PORT: String(await freePort()),
    SCIENCE_AGENT_EVOLVE_PORT: String(await freePort()),
    // The scientific-memory sidecar has a 60s health floor; skip it so the
    // case stays about the jw start.
    SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0",
    SCIENCE_DISCOVERY_HEALTH_TIMEOUT_SECONDS: "1",
    SD_TEST_JW_STOP_MARKER: marker,
    SD_TEST_JW_ROOT: join(root, ".jw"),
  };
  return { bin, env, marker, root };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a SIGTERM during a mirror sync waits for uv, then restores the lockfile", async () => {
  const { bin, root } = await createLauncherRoot();
  try {
    const uvPidFile = join(root, "uv.pid");
    // Writes the mirror resolution, tells the test its own pid, then keeps
    // running: a launcher that restores before this exits still loses.
    await writeFile(
      join(bin, "uv"),
      `#!/bin/sh\necho $$ > "${uvPidFile}"\nprintf '${MIRROR.replace(/\n/g, "\\n")}' > uv.lock\nsleep 5\n`,
    );
    await chmod(join(bin, "uv"), 0o755);

    const run = launch(root, bin, []);
    // Wait for the pid the fake uv wrote, not for the file to exist: `echo $$ >
    // file` creates and truncates the target before the shell writes the
    // number, so an existence poll can return on a zero-length file and the
    // read below would then see nothing (#1135 has the same shape at the
    // lockfile fixture).
    await waitFor(
      async () => Number((await readFile(uvPidFile, "utf8").catch(() => "")).trim()) > 0,
      "the fake uv to record its pid",
    );
    await waitFor(
      async () => (await readFile(join(root, "uv.lock"), "utf8")) === MIRROR,
      "uv to rewrite the lockfile",
    );
    const uvPid = Number((await readFile(uvPidFile, "utf8")).trim());
    assert.ok(Number.isInteger(uvPid) && uvPid > 0, `the fake uv recorded its pid, got ${uvPidFile}`);

    run.child.kill("SIGTERM");
    const { code } = await run.exited;

    assert.equal(code, 143, `an interrupt exits with 143, not ${code}: ${run.output()}`);
    assert.equal(await readFile(join(root, "uv.lock"), "utf8"), PRISTINE,
      "the committed resolution is what the tree keeps, not the mirror's");
    assert.equal(existsSync(join(root, "uv.lock.stack-backup")), false,
      "a restored backup must not stay behind as a stray file");
    assert.equal(isAlive(uvPid), false, "the uv child is stopped before the launcher exits");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a leftover backup from a hard kill is restored on the next start", async () => {
  const { bin, root } = await createLauncherRoot();
  try {
    // A `taskkill /F` runs no handler: the tree keeps whatever uv wrote plus the
    // pristine backup. Entry is the only place that can undo it.
    await writeFile(join(root, "uv.lock"), MIRROR);
    await writeFile(join(root, "uv.lock.stack-backup"), PRISTINE);
    const seenFile = join(root, "uv-seen-lock.txt");
    // The fake uv publishes the copy under a temporary name and renames it into
    // place, so the path the test polls only ever exists complete: a shell
    // `>` redirection truncates the target before `cat` writes it, and the
    // window where that file exists at length 0 is what made this case fail
    // intermittently (#1135).
    await writeFile(
      join(bin, "uv"),
      `#!/bin/sh\ncat uv.lock > "${seenFile}.tmp"\nmv "${seenFile}.tmp" "${seenFile}"\nexit 0\n`,
    );
    await chmod(join(bin, "uv"), 0o755);

    const run = launch(root, bin, []);
    // Content, not existence: the poll and the assertion below must agree on
    // what "the sync ran" means.
    await waitFor(
      async () => (await readFile(seenFile, "utf8").catch(() => "")) === PRISTINE,
      "the first sync to read the restored lockfile",
    );
    assert.equal(await readFile(seenFile, "utf8"), PRISTINE,
      "the recovery happens before the first sync, so uv never resolves against the mirror content");
    assert.match(run.output(), /restored uv\.lock from a sync that a previous run did not finish/);

    // The run then fails on the missing Python environment, which is fine: the
    // recovery is what this case covers.
    await run.exited;
    assert.equal(existsSync(join(root, "uv.lock.stack-backup")), false);
    assert.equal(await readFile(join(root, "uv.lock"), "utf8"), PRISTINE);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// --- #1673 F1: a failed JiuwenSwarm start must not leak the detached jw group
//
// `cmdStart` spawns the jw supervisor detached (setsid + unref, off the
// children[] roster) and then waits out PROBE_DEADLINE_MS; on a timeout it
// throws WITHOUT killing that group. The launcher only stops the group while
// `jwRunning` is set, and both start paths used to set it after `await
// jwStart(...)` returned — so a rejected start left the group alive holding
// 20000/20001 and the shell's one-shot auto-restart raced a live supervisor.
// These cases reject `cmdStart` and assert the stop path still runs. They pin
// the launcher's stop CALL, not the kill: the stub records that
// stopDetachedSync ran, while whether the real --stop reaches a group that died
// before writing its instance record still needs one live-fire run on the
// runner that produced #1673.
test("a rejected JiuwenSwarm start still stops the detached group (sidecar path)", async () => {
  const { bin, env, marker, root } = await createJiuwenswarmFixture();
  try {
    const run = launch(root, bin, ["--jiuwenswarm"], env);
    const { code } = await run.exited;

    assert.equal(code, 1, `a failed required sidecar exits 1, not ${code}: ${run.output()}`);
    assert.match(run.output(), /JiuwenSwarm did not come up within 240s \(test stub\)/);
    assert.equal(
      await readFile(marker, "utf8").catch(() => ""),
      "--stop sciencediscovery\n",
      `the detached jw group is stopped once after the failed start: ${run.output()}`,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a rejected JiuwenSwarm start still stops the detached group (lazy background path)", async () => {
  const { bin, env, marker, root } = await createJiuwenswarmFixture();
  try {
    const run = launch(root, bin, ["--jiuwenswarm"], {
      ...env,
      SCIENCE_AGENT_LAZY_JIUWEN: "1",
      // Non-null ports keep the launcher off its 300s deferred-adapter poll.
      SD_TEST_JW_PORTS: JSON.stringify({ gateway: 19001, web: 19000, agentServer: 19002 }),
    });
    // The lazy path treats a jw start failure as a warning and lets the stack
    // carry on. Wait for that warning and the recorded stop, then end the run
    // (the unrelated evolve sidecar would otherwise burn its 60s health floor).
    await waitFor(
      async () => (await readFile(marker, "utf8").catch(() => "")) === "--stop sciencediscovery\n",
      "the detached jw group to be stopped after the failed background start",
    );
    await waitFor(
      () => /JiuwenSwarm background start failed: JiuwenSwarm did not come up within 240s \(test stub\)/.test(run.output()),
      "the launcher to report the failure and stay up",
    );
    run.child.kill("SIGTERM");
    await run.exited;

    assert.equal(
      await readFile(marker, "utf8"),
      "--stop sciencediscovery\n",
      `the stop ran once, not again on shutdown: ${run.output()}`,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
