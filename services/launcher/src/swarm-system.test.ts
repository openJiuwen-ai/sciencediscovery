// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { observe } from "../../../test/helpers/runner-process.js";
import { ensureInstance, jiuwenswarmServiceDefinition, waitForGateway } from "./jiuwenswarm.js";
import type { PayloadManifest } from "./payload-manifest.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "status:external"] });
const run = promisify(execFile);
async function owned(t: import("node:test").TestContext) {
  const python = process.env.SCIENCE_AGENT_TEST_SWARM_PYTHON;
  assert.ok(python, "Set SCIENCE_AGENT_TEST_SWARM_PYTHON to the actual pinned workswarm0.2.6 interpreter; no SDK substitute or skipped PASS.");
  const root = await mkdtemp(resolve(tmpdir(), "sd-real-swarm-"));
  const location = await run(python, ["-c", "import jiuwenswarm,pathlib; print(pathlib.Path(jiuwenswarm.__file__).parent.parent)"]);
  const sdk = location.stdout.trim();
  const manifest: PayloadManifest = { formatVersion: 1, product: "sciencediscovery", version: "owned", architecture: "x86_64", runtimeArchitecture: "x64",
    node: { path: "unused", version: process.version }, python: { path: python, version: "3.12", sitePackages: sdk },
    app: { apiEntry: "unused", root: ".", runnerEntry: "unused", webDir: "unused" }, jiuwenswarm: { tag: "workswarm0.2.6", sitePackages: ".", adapterSitePackages: "absent-adapter" } };
  const context = { manifest, payloadRoot: sdk, dataDir: root, pythonBinary: python, baseEnv: { PATH: process.env.PATH, JIUWENSWARM_HOME: "/unowned/standalone" }, log: () => {} };
  const paths = await ensureInstance(context);
  t.after(async () => {
    const env = { ...process.env, HOME: paths.home, JIUWENSWARM_HOME: paths.home, JIUWENSWARM_DATA_DIR: paths.dataDir, PYTHONPATH: sdk };
    await run(python, ["-c", "import sys;sys.argv=['jiuwenswarm-start','--stop','sciencediscovery'];from jiuwenswarm.start_services import main;main()"], { env, timeout: 15_000 }).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  return { root, paths, context, sdk, python };
}

test("R2C-LAUNCH-009 actual pinned Swarm creates an isolated idempotent instance and publishes live dynamic ports", { timeout: 180_000 }, async t => {
  const system = await owned(t);
  const config = resolve(system.paths.instanceWorkspace, "config/config.yaml");
  assert.match(await readFile(config, "utf8"), /^progressive_tool_enabled: false$/mu);
  const initial = (await stat(resolve(system.paths.instanceWorkspace, ".env"))).mtimeMs;
  await ensureInstance(system.context);
  assert.equal((await stat(resolve(system.paths.instanceWorkspace, ".env"))).mtimeMs, initial);
  assert.ok(system.paths.home.startsWith(system.root));
  const definition = jiuwenswarmServiceDefinition(system.paths, system.context.baseEnv);
  const child = spawn(definition.command, definition.args, { cwd: definition.cwd, env: definition.env, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const done = once(child, "exit"); child.kill("SIGTERM"); await done; } });
  const endpoints = await waitForGateway(system.paths, system.context.baseEnv, () => child.exitCode !== null || child.signalCode !== null);
  assert.ok(endpoints.gatewayPort > 0 && endpoints.webPort > 0, output);
  assert.notEqual(endpoints.gatewayPort, endpoints.webPort);
  const net = await import("node:net");
  for (const port of [endpoints.gatewayPort, endpoints.webPort]) {
    await observe(async () => new Promise<boolean>(done => {
      const socket = net.connect({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); done(true); });
      socket.once("error", () => { socket.destroy(); done(false); });
    }), Boolean, `actual Swarm port ${port} listening; ${output}`, 30_000);
  }
});

test("R2C-LAUNCH-010 failed real Swarm initialization cannot launch dependent services", { timeout: 60_000 }, async t => {
  const system = await owned(t);
  // A fresh instance whose target is an ordinary file makes the real SDK init fail.
  const failedRoot = resolve(system.root, "failed");
  await mkdir(resolve(failedRoot, "jiuwenswarm-home/.jiuwenswarm-instances"), { recursive: true });
  await writeFile(resolve(failedRoot, "jiuwenswarm-home/.jiuwenswarm-instances/sciencediscovery"), "blocked by owned fixture file");
  await assert.rejects(ensureInstance({ ...system.context, dataDir: failedRoot }), /jiuwenswarm-init failed/u);
  await assert.rejects(stat(resolve(failedRoot, "jiuwenswarm-home/.jiuwenswarm-instances/sciencediscovery/.env")));
});

test("R2C-LAUNCH-011 actual Swarm exit during gateway grace cannot return a dead ready endpoint", { timeout: 180_000 }, async t => {
  const system = await owned(t);
  const definition = jiuwenswarmServiceDefinition(system.paths, system.context.baseEnv);
  const child = spawn(definition.command, definition.args, { cwd: definition.cwd, env: definition.env, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const done = once(child, "exit"); child.kill("SIGTERM"); await done; } });
  const pending = waitForGateway(system.paths, system.context.baseEnv, () => child.exitCode !== null || child.signalCode !== null);
  // Observe the real SDK's status until it reports ports, then stop its controller
  // during the production six-second grace; no fake clock or status output.
  await observe(async () => (await run(system.python, ["-c", "import sys;sys.argv=['jiuwenswarm-start','--status','sciencediscovery'];from jiuwenswarm.start_services import main;main()"],
    { env: definition.env, timeout: 10_000 }).catch(() => ({ stdout: "" }))).stdout, text => /^Status:\s*running/mu.test(text), "real Swarm status running", 120_000);
  await new Promise(done => setTimeout(done, 2500));
  const ended = once(child, "exit"); child.kill("SIGTERM"); await ended;
  await assert.rejects(pending, /exited/u, output);
});
