// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// The dataDir OS lock is the refusal contract for Issue #2998 Option A: a
// second stack on the same dataDir must fail fast with an explicit lock/busy
// diagnostic before building or starting API/Runner/HyperBot. These cases
// exercise the real module, the CLI holder, and both start-stack launchers.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createTest } from "../test/support/tagged/compat.mjs";
import { DataDirLockedError, acquireDataDirLock } from "./lib/data-dir-lock.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const scriptDir = fileURLToPath(new URL(".", import.meta.url));
const holderScript = join(scriptDir, "lib", "data-dir-lock.mjs");

function run(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code)));
  return { child, exited, output: () => `${stdout}\n${stderr}` };
}

async function createLauncherFixture() {
  const root = await mkdtemp(join(tmpdir(), "sd-data-lock-launcher-"));
  await mkdir(join(root, "scripts"), { recursive: true });
  await cp(join(scriptDir, "lib"), join(root, "scripts", "lib"), { recursive: true });
  await cp(join(scriptDir, "start-stack.mjs"), join(root, "scripts", "start-stack.mjs"));
  await cp(join(scriptDir, "start-stack.sh"), join(root, "scripts", "start-stack.sh"));
  await cp(join(scriptDir, "swarm-env.sh"), join(root, "scripts", "swarm-env.sh"));
  return root;
}

test("dataDir lock is exclusive, releases on handle close, and rejects with an explicit busy error", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-data-lock-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const first = await acquireDataDirLock(dataDir);
  try {
    await assert.rejects(acquireDataDirLock(dataDir), (error) => {
      assert.ok(error instanceof DataDirLockedError);
      assert.equal(error.code, "DATA_DIR_LOCKED");
      assert.match(error.message, /dataDir is already in use \(dataDir lock busy\)/i);
      return true;
    });
  } finally {
    await first.release();
  }
  const again = await acquireDataDirLock(dataDir);
  await again.release();
});

test("a second process sharing dataDir is refused, and the lock is reclaimed after the owner is killed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-data-lock-proc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const holder = spawn(process.execPath, [holderScript, dataDir], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  holder.stdout.on("data", (chunk) => { stdout += String(chunk); });
  holder.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise((resolveExit) => holder.once("exit", (code) => resolveExit(code)));
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !stdout.includes("LOCKED ")) {
    if (holder.exitCode !== null) break;
    await delay(20);
  }
  assert.match(stdout, /^LOCKED /, `holder did not acquire the lock: ${stderr}`);
  await assert.rejects(acquireDataDirLock(dataDir), /dataDir is already in use \(dataDir lock busy\)/i);

  holder.kill("SIGKILL");
  await exited;
  const afterCrash = await acquireDataDirLock(dataDir);
  await afterCrash.release();
});

test("start-stack.mjs refuses a locked dataDir before build or child startup", async (t) => {
  const root = await createLauncherFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, ".data");
  const lock = await acquireDataDirLock(dataDir);
  try {
    const runResult = run(
      process.execPath,
      [join(root, "scripts", "start-stack.mjs"), "--mode", "local", "--no-build", "--no-jiuwenswarm"],
      {
        cwd: root,
        env: {
          ...process.env,
          SCIENCE_DISCOVERY_DATA_DIR: dataDir,
          SCIENCE_DISCOVERY_IGNORE_DOTENV: "1",
        },
      },
    );
    const code = await runResult.exited;
    assert.equal(code, 1, runResult.output());
    assert.match(runResult.output(), /dataDir is already in use \(dataDir lock busy\)/i);
    assert.doesNotMatch(runResult.output(), /Starting the sandbox runner|Starting the control API|Starting the bundled Hyperbot/i);
  } finally {
    await lock.release();
  }
});

test("start-stack.sh refuses a locked dataDir before build or child startup", async (t) => {
  const root = await createLauncherFixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, ".data");
  const fakeBin = join(root, "bin");
  await mkdir(fakeBin);
  for (const name of ["pnpm", "python3", "uv", "curl"]) {
    const path = join(fakeBin, name);
    await writeFile(path, "#!/bin/sh\nexit 0\n");
    await chmod(path, 0o755);
  }
  const lock = await acquireDataDirLock(dataDir);
  try {
    const runResult = run(
      "bash",
      [join(root, "scripts", "start-stack.sh"), "--mode", "local", "--no-build", "--no-jiuwenswarm"],
      {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          SCIENCE_DISCOVERY_DATA_DIR: dataDir,
          SCIENCE_DISCOVERY_IGNORE_DOTENV: "1",
        },
      },
    );
    const code = await runResult.exited;
    assert.equal(code, 1, runResult.output());
    assert.match(runResult.output(), /dataDir is already in use \(dataDir lock busy\)/i);
    assert.doesNotMatch(runResult.output(), /Starting the sandbox runner|Starting the control API|Starting the bundled Hyperbot|==>/i);
  } finally {
    await lock.release();
  }
});

test("the CLI lock holder releases the lock when its stdin closes (shell parent exit)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-data-lock-shell-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const holder = spawn(process.execPath, [holderScript, dataDir], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  holder.stdout.on("data", (chunk) => { stdout += String(chunk); });
  holder.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise((resolveExit) => holder.once("exit", (code) => resolveExit(code)));
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !stdout.includes("LOCKED ")) {
    if (holder.exitCode !== null) break;
    await delay(20);
  }
  assert.match(stdout, /^LOCKED /, `holder did not acquire the lock: ${stderr}`);
  await assert.rejects(acquireDataDirLock(dataDir), /dataDir is already in use \(dataDir lock busy\)/i);
  holder.stdin.end();
  assert.equal(await exited, 0);
  const afterClose = await acquireDataDirLock(dataDir);
  await afterClose.release();
});

test("the CLI lock holder works when invoked through a symlinked checkout path", async (t) => {
  const realRoot = await createLauncherFixture();
  const linkParent = await mkdtemp(join(tmpdir(), "sd-data-lock-link-"));
  const linkRoot = join(linkParent, "checkout");
  await symlink(realRoot, linkRoot, "dir");
  t.after(async () => {
    await rm(linkParent, { recursive: true, force: true });
    await rm(realRoot, { recursive: true, force: true });
  });
  const dataDir = join(realRoot, "data");
  const holder = spawn(process.execPath, [join(linkRoot, "scripts", "lib", "data-dir-lock.mjs"), dataDir], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  holder.stdout.on("data", (chunk) => { stdout += String(chunk); });
  holder.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise((resolveExit) => holder.once("exit", (code) => resolveExit(code)));
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !stdout.includes("LOCKED ")) {
    if (holder.exitCode !== null) break;
    await delay(20);
  }
  assert.match(stdout, /^LOCKED /, `symlinked holder did not acquire the lock: ${stderr}`);
  await assert.rejects(acquireDataDirLock(dataDir), /dataDir is already in use \(dataDir lock busy\)/i);
  holder.stdin.end();
  assert.equal(await exited, 0);
  const afterClose = await acquireDataDirLock(dataDir);
  await afterClose.release();
});

test("start-stack.sh acquires the dataDir lock through a symlinked checkout path", async (t) => {
  const realRoot = await createLauncherFixture();
  const linkParent = await mkdtemp(join(tmpdir(), "sd-data-lock-sh-link-"));
  const linkRoot = join(linkParent, "checkout");
  await symlink(realRoot, linkRoot, "dir");
  t.after(async () => {
    await rm(linkParent, { recursive: true, force: true });
    await rm(realRoot, { recursive: true, force: true });
  });
  const dataDir = join(realRoot, ".data");
  const fakeBin = join(realRoot, "bin");
  await mkdir(fakeBin);
  for (const name of ["pnpm", "python3", "uv", "curl"]) {
    const path = join(fakeBin, name);
    await writeFile(path, "#!/bin/sh\nexit 0\n");
    await chmod(path, 0o755);
  }
  const runResult = run(
    "bash",
    [join(linkRoot, "scripts", "start-stack.sh"), "--mode", "local", "--no-build", "--no-jiuwenswarm"],
    {
      cwd: linkRoot,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        SCIENCE_DISCOVERY_DATA_DIR: dataDir,
        SCIENCE_DISCOVERY_IGNORE_DOTENV: "1",
      },
    },
  );
  const code = await runResult.exited;
  assert.equal(code, 1, runResult.output());
  assert.doesNotMatch(runResult.output(), /could not acquire the dataDir lock|Timed out acquiring the dataDir lock/i);
  assert.match(runResult.output(), /gateway is missing/i);
  const lock = await acquireDataDirLock(dataDir);
  await lock.release();
});

test("releasing an owner does not unlink a concurrent contender's fresh lock socket", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-data-lock-release-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const first = await acquireDataDirLock(dataDir);
  const client = createConnection({ path: first.lockPath, allowHalfOpen: true });
  client.on("error", () => {});
  t.after(() => client.destroy());
  await once(client, "connect");
  const ended = new Promise((resolveEnd) => client.once("end", resolveEnd));
  await Promise.race([ended, delay(1_000)]);
  const releasing = first.release();
  const second = await acquireDataDirLock(dataDir);
  try {
    client.destroy();
    await releasing;
    let third;
    try { third = await acquireDataDirLock(dataDir); } catch { third = undefined; }
    if (third) await third.release();
    assert.equal(third, undefined, "a third stack must not acquire the lock while the second owner is live");
  } finally {
    await second.release();
  }
});
