// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { RemoteHostTarget } from "../../packages/schema/src/index.js";
import { createTest } from "../support/tagged/compat.mjs";
import { ownedSshd } from "../helpers/ssh-system.js";
import { executionOwner, observe, systemEpoch } from "../helpers/runner-process.js";
import { packRunnerBundle } from "../../packages/executor/src/runner-bundle.js";
import type { RunnerExecutable } from "../../packages/executor/src/runner-executable.js";
import { NativeSshTransport, RemoteComputeClient, type RemoteTransport } from "../../packages/executor/src/remote-compute.js";
import type { SshSession } from "../../packages/executor/src/ssh-connection.js";
import { managedMicromambaRelease } from "../../services/runner/src/environment-store.js";
import { seedRemoteProvisioner } from "../../packages/executor/src/remote-provisioner.js";
import { request as localHttpRequest } from "node:http";
import { repositoryPath } from "../helpers/repository.js";

const { before, after, test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "status:external", "fixture:privileged"] });
const run = promisify(execFile), require = createRequire(repositoryPath("services/launcher/package.json"));
let buildRoot: string, executable: RunnerExecutable;
before(async () => {
  buildRoot = await mkdtemp(resolve(tmpdir(), "sd-real-runner-sea-"));
  const node = process.env.SCIENCE_AGENT_TEST_SEA_NODE; assert.ok(node, "provide repository-pinned official SEA Node executable");
  const bundle = await packRunnerBundle();
  const { runnerAsset } = await import(pathToFileURL(repositoryPath("scripts/binary-release/build-runner.mjs")).href);
  const main = resolve(buildRoot, "main.cjs"), asset = resolve(buildRoot, "runner.gz"), blob = resolve(buildRoot, "runner.blob");
  await copyFile(repositoryPath("scripts/binary-release/runner-main.cjs"), main);
  await writeFile(asset, runnerAsset(bundle.archive));
  const config = resolve(buildRoot, "sea.json");
  await writeFile(config, JSON.stringify({ main, output: blob, assets: { runner: asset }, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }));
  await run(node, ["--experimental-sea-config", config]);
  const path = resolve(buildRoot, "runner"); await copyFile(node, path); await chmod(path, 0o700);
  await run(process.execPath, [require.resolve("postject/dist/cli.js"), path, "NODE_SEA_BLOB", blob,
    "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"], { maxBuffer: 8_000_000 });
  const bytes = await readFile(path);
  executable = { path, architecture: process.arch as "x64" | "arm64", size: bytes.length, id: createHash("sha256").update(bytes).digest("hex") };
}, { timeout: 90_000 });
after(async () => { if (buildRoot) await rm(buildRoot, { recursive: true, force: true }); });

function host(fixture: Awaited<ReturnType<typeof ownedSshd>>): RemoteHostTarget {
  return { alias: "127.0.0.1", capabilities: fixture.capabilities, connectionKind: "ssh", createdAt: new Date().toISOString(), id: "owned-ssh-host",
    port: fixture.port, runnerCommand: "sciencediscovery-runner", status: "ready", updatedAt: new Date().toISOString(), username: "science-st" };
}
async function connected(t: import("node:test").TestContext, transport?: RemoteTransport) {
  const fixture = await ownedSshd(t), target = host(fixture);
  const client = new RemoteComputeClient("/owned-unused-config", async () => fixture.access, { transport }); t.after(() => client.close());
  const status = await client.connectRunner(target, { localVersion: "owned-st", executable: async () => executable });
  if (status.state !== "ready") {
    const dataDir = resolve(fixture.xdg, "sciencediscovery", "remote-runner");
    const diagnostic = await new NativeSshTransport().run(fixture.access, `timeout 3 env SCIENTIFIC_ENVS=0 SCIENCE_AGENT_DATA_DIR='${dataDir}' SCIENCE_AGENT_RUNNER_SOCKET='${fixture.root}/diagnostic.sock' '${dataDir}/bin/${executable.id}'`, 5_000);
    assert.fail(JSON.stringify(status) + JSON.stringify(diagnostic) + fixture.output());
  }
  return { ...fixture, client, target, runner: client.runnerClient(target.id), dataDir: resolve(fixture.xdg, "sciencediscovery", "remote-runner") };
}

test("R2C-PKG-001 actual signed Shell over authenticated SSH tunnel has a durable remote receipt without replay", { timeout: 120_000 }, async t => {
  const fixture = await connected(t), workspace = "owned-session/main";
  const request = { ...executionOwner, executionId: "ssh-durable", workspaceRoot: "unused-local-path", runnerWorkspaceKey: workspace,
    code: "echo remote >> only-remote.txt; cat only-remote.txt", permissionEpoch: systemEpoch() };
  const accepted = await fixture.runner.startShellExecution(request); assert.equal(accepted.id, request.executionId);
  const final = await observe(() => fixture.runner.getShellExecution(request.executionId, executionOwner), value => !["queued", "running"].includes(value.state), "SSH managed Shell terminal");
  assert.equal(final.state, "completed", JSON.stringify(final)); assert.equal(final.result?.exitCode, 0); assert.equal(final.result?.sandbox, "bubblewrap");
  assert.equal(final.result?.stdout, "remote\n"); assert.ok(final.version?.digest); assert.equal(final.evidence?.workspaceVersionDigest, final.version.digest);
  assert.equal((await fixture.runner.readRemoteWorkspaceFile(workspace, "only-remote.txt")).toString(), "remote\n");
  const local = resolve(fixture.root, "local-control-plane", "only-remote.txt"); await assert.rejects(stat(local), { code: "ENOENT" });
  for (let index = 0; index < 3; index++) assert.deepEqual((await fixture.runner.getShellExecution(request.executionId, executionOwner)).version, final.version);
  assert.equal((await fixture.runner.readRemoteWorkspaceFile(workspace, "only-remote.txt")).toString(), "remote\n");
  await mkdir(resolve(fixture.root, "local-control-plane")); await writeFile(local, await fixture.runner.readRemoteWorkspaceFile(workspace, "only-remote.txt"));
  assert.equal(await readFile(local, "utf8"), "remote\n");
});

/** Interrupt the real authenticated SFTP connection only after actual remote bytes exist. */
function interruptUpload(matches: (path: string) => boolean) {
  const native = new NativeSshTransport(); let armed = true, partial = "", partialBytes = 0;
  const uploads: string[] = [];
  const transport: RemoteTransport = {
    run: (...arguments_) => native.run(...arguments_),
    open: async access => {
      const session = await native.open(access);
      return { close: () => session.close(), onClose: listener => session.onClose(listener), run: (...arguments_) => session.run(...arguments_),
        start: (...arguments_) => session.start(...arguments_), forwardToRemoteSocket: path => session.forwardToRemoteSocket(path),
        upload: async (local, remote) => {
          uploads.push(remote);
          if (!armed || !matches(remote)) return session.upload(local, remote);
          armed = false; partial = remote;
          const result = session.upload(local, remote).then(() => ({ error: undefined }), error => ({ error }));
          const size = (await stat(local)).size, deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            partialBytes = await stat(remote).then(value => value.size, () => 0);
            if (partialBytes > 0 && partialBytes < size) break;
            await new Promise(done => setTimeout(done, 1));
          }
          assert.ok(partialBytes > 0 && partialBytes < size, `must interrupt actual partial upload ${partialBytes}/${size}`);
          session.close();
          const stopped = await result; assert.ok(stopped.error, "actual SFTP must report transport loss"); throw stopped.error;
        } };
    },
  };
  return { transport, uploads, partial: () => partial, partialBytes: () => partialBytes };
}

test("R2-SVC-015 actual interrupted micromamba SFTP seed preserves prior executable and retry enables real Runner setup", { timeout: 300_000 }, async t => {
  const fixture = await ownedSshd(t), target = host(fixture), native = new NativeSshTransport();
  const source = process.env.SCIENCE_AGENT_TEST_MICROMAMBA; assert.ok(source, "provide actual pinned Linux micromamba");
  const pin = managedMicromambaRelease("x64", "linux"), cache = resolve(fixture.root, "provisioner-cache"); await mkdir(cache);
  await copyFile(source, resolve(cache, `micromamba-${pin.version}-linux-x64`));
  const old = resolve(fixture.root, "previous-micromamba"); await copyFile(source, old);
  const { appendFile } = await import("node:fs/promises"); await appendFile(old, "\nowned previous executable\n");
  const oldHash = createHash("sha256").update(await readFile(old)).digest("hex"), dataDir = resolve(fixture.xdg, "sciencediscovery", "remote-runner");
  const directory = `${dataDir}/scientific-envs/bin`, destination = `${directory}/micromamba`;
  assert.equal((await native.run(fixture.access, `mkdir -p '${directory}'`, 5_000)).exitCode, 0);
  const oldUpload = await native.open(fixture.access);
  try { await oldUpload.upload(old, destination); assert.equal((await oldUpload.run(`chmod 700 '${destination}'; '${destination}' --version`, 5_000)).stdout.trim(), "2.8.1"); } finally { oldUpload.close(); }
  const interruption = interruptUpload(path => path.includes("/scientific-envs/bin/.upload-"));
  const client = new RemoteComputeClient("/owned-unused-config", async () => fixture.access, { transport: interruption.transport, provisionerCacheDir: cache }); t.after(() => client.close());
  assert.equal((await client.connectRunner(target, { executable: async () => executable })).state, "ready");
  assert.ok(interruption.partialBytes() > 0); assert.equal(createHash("sha256").update(await readFile(destination)).digest("hex"), oldHash);
  await assert.rejects(stat(interruption.partial()), { code: "ENOENT" });
  await client.runnerClient(target.id).writeRemoteWorkspaceFile("retained/main", "owned.txt", Buffer.from("workspace survives seed"));
  const retried = await client.connectRunner(target, { executable: async () => executable }); assert.equal(retried.state, "ready", JSON.stringify(retried));
  assert.equal(createHash("sha256").update(await readFile(destination)).digest("hex"), pin.sha256);
  assert.equal((await native.run(fixture.access, `'${destination}' --version`, 5_000)).stdout.trim(), "2.8.1");
  assert.deepEqual(await readdir(directory), ["micromamba"]);
  assert.equal((await client.runnerClient(target.id).readRemoteWorkspaceFile("retained/main", "owned.txt")).toString(), "workspace survives seed");
  let probes = 0, opened = 0;
  const existing: RemoteTransport = { run: (...args) => { probes++; return native.run(...args); }, open: access => { opened++; return native.open(access); } };
  assert.equal(await seedRemoteProvisioner({ access: fixture.access, architecture: "x86_64", cacheDir: cache, dataDir, transport: existing }), true);
  assert.equal(probes, 1); assert.equal(opened, 0, "existing pin does one checksum probe and no SFTP upload");
  await client.disconnectRunner(target.id);
  const setupSocket = resolve(fixture.xdg, "setup.sock"), session = await native.open(fixture.access); t.after(() => session.close());
  // Keep the remote setup real while the CI SSH namespace uses a host-seeded
  // package cache. The downloaded micromamba still creates a fresh prefix.
  const condaCache = process.env.SCIENCE_AGENT_TEST_CONDA_CACHE;
  const cacheEnv = condaCache ? ` SCIENCE_AGENT_PACKAGE_CACHE_DIR='${condaCache.replaceAll("'", "'\\''")}'` : "";
  await session.start(`exec env SCIENTIFIC_ENVS=1 SCIENCE_AGENT_RUNNER_TOKEN=owned-setup-token SCIENCE_AGENT_DATA_DIR='${dataDir}' SCIENCE_AGENT_RUNNER_SOCKET='${setupSocket}'${cacheEnv} '${dataDir}/bin/${executable.id}'\n`, () => {});
  await observe(() => stat(setupSocket).then(value => value.isSocket(), () => false), Boolean, "real seeded Runner starts setup socket");
  const setup = await observe(async () => {
    await new Promise(done => setTimeout(done, 250));
    return await new Promise<any>((done, reject) => { const request = localHttpRequest({ socketPath: setupSocket, path: "/environment-setup", headers: { authorization: "Bearer owned-setup-token" } }, response => {
      let body = ""; response.on("data", chunk => { body += chunk; }); response.on("end", () => { try { done(JSON.parse(body)); } catch (error) { reject(error); } });
    }); request.on("error", reject); request.end(); });
  }, value => ["ready", "failed"].includes(value.state), "actual SSH-seeded provisioner creates managed starter", 240_000);
  assert.equal(setup.state, "ready", JSON.stringify(setup));
  if (condaCache) assert.equal(setup.networkPolicy, "offline-cache");
});

test("R2C-PKG-004 real partial Runner SEA SFTP upload is never promoted and fresh SSH retry preserves a live previous binary", { timeout: 150_000 }, async t => {
  const fixture = await connected(t), workspace = "existing/main";
  await fixture.runner.writeRemoteWorkspaceFile(workspace, "retained.txt", Buffer.from("previous working Runner"));
  const candidate = resolve(buildRoot, "runner-next"); await copyFile(executable.path, candidate);
  const { appendFile } = await import("node:fs/promises"); await appendFile(candidate, "\nowned next deployment\n");
  const bytes = await readFile(candidate), next = { ...executable, path: candidate, size: bytes.length, id: createHash("sha256").update(bytes).digest("hex") };
  const failure = interruptUpload(path => /\/bin\/\.upload-/u.test(path));
  const client = new RemoteComputeClient("/owned-unused-config", async () => fixture.access, { transport: failure.transport }); t.after(() => client.close());
  const target = { ...fixture.target, id: "next-owned-host" };
  const interrupted = await client.connectRunner(target, { executable: async () => next });
  assert.equal(interrupted.state, "error", JSON.stringify(interrupted)); assert.match(interrupted.error ?? "", /transfer|closed|connection/iu);
  assert.ok(failure.partialBytes() > 0);
  await assert.rejects(stat(resolve(fixture.dataDir, "bin", next.id)), { code: "ENOENT" });
  await assert.rejects(stat(failure.partial()), { code: "ENOENT" });
  assert.equal((await fixture.runner.health()).execution?.ready, true);
  assert.equal((await fixture.runner.readRemoteWorkspaceFile(workspace, "retained.txt")).toString(), "previous working Runner");
  // One process owns a ledger. Keep the old executable serving an independent
  // owned data directory while handing the original ledger to the replacement.
  const native = new NativeSshTransport(), standby = await native.open(fixture.access);
  t.after(() => standby.close());
  const standbyScript = `exec env SCIENTIFIC_ENVS=0 SCIENCE_AGENT_RUNNER_TOKEN=owned-standby-token SCIENCE_AGENT_DATA_DIR='${fixture.xdg}/standby' SCIENCE_AGENT_RUNNER_SOCKET='${fixture.xdg}/standby.sock' '${fixture.dataDir}/bin/${executable.id}'`;
  let standbyExit: number | null | undefined;
  await standby.start(standbyScript + "\n", code => { standbyExit = code; });
  const listening = await observe(() => stat(resolve(fixture.xdg, "standby.sock")).then(value => value.isSocket(), () => false), Boolean, "previous actual Runner serves its standby socket", 5_000).catch(() => false);
  if (!listening) { const diagnostic = await native.run(fixture.access, `timeout 3 sh -c ${JSON.stringify(standbyScript)}`, 5_000); assert.fail(JSON.stringify({ standbyExit, diagnostic })); }
  const standbyHealth = await native.run(fixture.access, `curl --fail --silent -H 'Authorization: Bearer owned-standby-token' --unix-socket '${fixture.xdg}/standby.sock' http://localhost/health`, 5_000);
  assert.equal(JSON.parse(standbyHealth.stdout).execution.ready, true);
  await fixture.client.disconnectRunner(fixture.target.id);
  const retried = await client.connectRunner(target, { executable: async () => next });
  if (retried.state !== "ready") {
    const diagnostic = await new NativeSshTransport().run(fixture.access, `timeout 3 env SCIENTIFIC_ENVS=0 SCIENCE_AGENT_DATA_DIR='${fixture.dataDir}' SCIENCE_AGENT_RUNNER_SOCKET='${fixture.root}/diagnostic.sock' '${fixture.dataDir}/bin/${next.id}'`, 5_000);
    assert.fail(JSON.stringify(retried) + JSON.stringify(diagnostic));
  }
  assert.equal(createHash("sha256").update(await readFile(resolve(fixture.dataDir, "bin", next.id))).digest("hex"), next.id);
  assert.ok((await stat(resolve(fixture.dataDir, "bin", executable.id))).isFile(), "the previous live binary is preserved");
  assert.equal((await client.runnerClient(target.id).health()).execution?.ready, true);
  assert.equal((await client.runnerClient(target.id).readRemoteWorkspaceFile(workspace, "retained.txt")).toString(), "previous working Runner");
  assert.equal((await readdir(resolve(fixture.dataDir, "bin"))).filter(name => name.startsWith(".upload-")).length, 0);
});

test("R2C-PKG-002 actual SSH hangup durably cancels its sandbox writer without replay and releases its workspace", { timeout: 120_000 }, async t => {
  const native = new NativeSshTransport(); let active: SshSession | undefined;
  const transport: RemoteTransport = { run: (...args) => native.run(...args), open: async access => {
    const session = await native.open(access);
    return { close: () => session.close(), onClose: listener => session.onClose(listener), run: (...args) => session.run(...args),
      upload: (...args) => session.upload(...args), forwardToRemoteSocket: path => session.forwardToRemoteSocket(path),
      start: (...args) => { active = session; return session.start(...args); } };
  } };
  const fixture = await connected(t, transport), workspace = "interrupted/main";
  const request = { ...executionOwner, executionId: "ssh-interrupted", workspaceRoot: "unused-local-path", runnerWorkspaceKey: workspace,
    code: "echo entered >> history; (sleep 3; echo late > late.txt) & wait", permissionEpoch: systemEpoch() };
  await fixture.runner.startShellExecution(request);
  await observe(async () => fixture.runner.readRemoteWorkspaceFile(workspace, "history").then(bytes => bytes.toString(), () => ""), text => text === "entered\n", "real remote writer entered");
  // sshd has its own PID namespace. Discover the Runner from this observer's
  // /proc using its unique fixture environment, never the remote shell's $$.
  const identity = (value: string) => value.slice(value.lastIndexOf(")") + 2).split(" ");
  const matches: Array<{ pid: string; started: string }> = [];
  let deniedProcesses = 0;
  for (const pid of (await readdir("/proc")).filter(name => /^[1-9][0-9]*$/u.test(name))) {
    try {
      const before = identity(await readFile(`/proc/${pid}/stat`, "utf8"));
      const command = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0");
      // Sandbox launchers can inherit the Runner's environment. Match the
      // deployed SEA as well so descendants cannot impersonate the Runner.
      if (command[0] !== resolve(fixture.dataDir, "bin", executable.id)) continue;
      const environment = (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
      if (!environment.includes(`SCIENCE_AGENT_DATA_DIR=${fixture.dataDir}`)
        || !environment.some(value => value.startsWith(`SCIENCE_AGENT_RUNNER_SOCKET=${fixture.dataDir}/run/`))) continue;
      const after = identity(await readFile(`/proc/${pid}/stat`, "utf8"));
      assert.equal(after[19], before[19], "Runner identity must remain stable during discovery");
      assert.ok(after[19]);
      matches.push({ pid, started: after[19] });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue;
      if (code === "EACCES" || code === "EPERM") { deniedProcesses += 1; continue; }
      throw error;
    }
  }
  if (matches.length === 0 && deniedProcesses > 0) {
    throw new Error(`BLOCKED: SSH_RUNNER_PROC_OBSERVATION_DENIED: ${deniedProcesses} process entries were unreadable; cannot establish the Runner identity`);
  }
  assert.equal(matches.length, 1, "SSH_RUNNER_IDENTITY_NOT_UNIQUE: exactly one host-visible Runner must own the fixture environment; check procfs visibility if no process matches");
  const { pid, started } = matches[0]!;
  assert.ok(active); active.close();
  await observe(async () => fixture.client.runnerStatus(fixture.target.id), value => value.state !== "ready", "lost actual SSH transport leaves ready");
  // Local tunnel closure precedes remote SIGHUP handling. Wait for the original
  // Runner to exit before reopening its durable ledger, rather than racing its
  // cancellation/publication or assuming a fixed delay is enough.
  await observe(async () => {
    try {
      const fields = identity(await readFile(`/proc/${pid}/stat`, "utf8"));
      return fields[0] === "Z" || fields[19] !== started;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return true;
      if (code === "EACCES" || code === "EPERM") {
        throw new Error("BLOCKED: SSH_RUNNER_PROC_OBSERVATION_DENIED: cannot observe the identified Runner exiting");
      }
      throw error;
    }
  }, Boolean, "original SSH Runner exits after durable shutdown");
  const reconnected = await fixture.client.connectRunner(fixture.target, { executable: async () => executable }); assert.equal(reconnected.state, "ready", JSON.stringify(reconnected));
  const runner = fixture.client.runnerClient(fixture.target.id), final = await runner.getShellExecution(request.executionId, executionOwner);
  const finalClockOffset = runner.clockOffsetMs;
  assert.equal(final.state, "cancelled", JSON.stringify(final));
  assert.equal(final.evidence?.processTerminated, true);
  assert.equal(final.evidence?.terminationReason, "cancelled");
  assert.ok(final.version && final.finishedAt, "the cancellation is durably published before exit");
  await new Promise(done => setTimeout(done, 3300));
  assert.equal((await runner.readRemoteWorkspaceFile(workspace, "history")).toString(), "entered\n");
  assert.equal((await runner.listRemoteWorkspaceFiles(workspace)).some(file => file.path === "late.txt"), false);
  const retained = await runner.getShellExecution(request.executionId, executionOwner);
  const retainedClockOffset = runner.clockOffsetMs;
  assert.equal(retained.state, final.state);
  assert.deepEqual(retained.version, final.version);
  // Each HTTP response refreshes clock skew and projects finishedAt onto the
  // client clock. Compare the original Runner timestamp, not two projections.
  assert.ok(retained.finishedAt);
  assert.equal(Date.parse(retained.finishedAt) + retainedClockOffset,
    Date.parse(final.finishedAt!) + finalClockOffset);
  assert.deepEqual(retained.evidence, final.evidence);
  const next = { ...request, executionId: "after-hangup", code: "echo recovered > replacement.txt" };
  await runner.startShellExecution(next);
  const recovered = await observe(() => runner.getShellExecution(next.executionId, executionOwner), value => !["queued", "running"].includes(value.state), "workspace accepts a fresh execution after verified cancellation");
  assert.equal(recovered.state, "completed", JSON.stringify(recovered));
  assert.equal(recovered.result?.exitCode, 0);
  assert.equal((await runner.readRemoteWorkspaceFile(workspace, "history")).toString(), "entered\n");
  assert.equal((await runner.readRemoteWorkspaceFile(workspace, "replacement.txt")).toString(), "recovered\n");
});

test("R2C-PKG-005 delayed actual obsolete SSH close cannot poison its ready replacement or replay its command", { timeout: 120_000 }, async t => {
  const native = new NativeSshTransport(), callbacks: Array<() => void> = []; let generations = 0;
  const transport: RemoteTransport = { run: (...args) => native.run(...args), open: async access => {
    const session = await native.open(access); let generation = 0;
    const dispatch = (callback: () => void) => { if (generation === 1) callbacks.push(callback); else callback(); };
    return { close: () => session.close(), onClose: listener => session.onClose(error => dispatch(() => listener(error))), run: (...args) => session.run(...args),
      upload: (...args) => session.upload(...args), forwardToRemoteSocket: path => session.forwardToRemoteSocket(path),
      start: (script, onExit) => { generation = ++generations; return session.start(script, (code, stderr) => dispatch(() => onExit(code, stderr))); } };
  } };
  const fixture = await connected(t, transport);
  const replaced = await fixture.client.connectRunner(fixture.target, { executable: async () => executable }); assert.equal(replaced.state, "ready", JSON.stringify(replaced));
  await observe(async () => callbacks.length, length => length > 0, "real obsolete connection close was held for delayed delivery");
  const before = fixture.client.runnerStatus(fixture.target.id), runner = fixture.client.runnerClient(fixture.target.id);
  for (const callback of callbacks.splice(0)) callback();
  assert.deepEqual(fixture.client.runnerStatus(fixture.target.id), before);
  const request = { ...executionOwner, executionId: "replacement-once", workspaceRoot: "unused", runnerWorkspaceKey: "replacement/main",
    code: "echo once >> once.txt; cat once.txt", permissionEpoch: systemEpoch() };
  await runner.startShellExecution(request);
  const final = await observe(() => runner.getShellExecution(request.executionId, executionOwner), value => !["queued", "running"].includes(value.state), "replacement real Shell completes");
  assert.equal(final.state, "completed", JSON.stringify(final)); assert.equal(final.result?.stdout, "once\n");
  assert.equal((await runner.readRemoteWorkspaceFile("replacement/main", "once.txt")).toString(), "once\n");
  assert.equal(fixture.client.runnerStatus(fixture.target.id).state, "ready");
});
test("R2C-PKG-003 changed real OpenSSH host key refuses before credentials or deployment", { timeout: 60_000 }, async t => {
  const fixture = await ownedSshd(t);
  await fixture.rotateKey();
  await assert.rejects(fixture.client.probe(fixture.access), (error: Error & { challenge?: { changed: boolean } }) => {
    assert.equal(error.name, "SshHostKeyUntrustedError"); assert.equal(error.challenge?.changed, true); return true;
  });
  assert.doesNotMatch(fixture.output(), /Accepted publickey/u);
  assert.doesNotMatch(fixture.output(), /Starting session/u);
});
