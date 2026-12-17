// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { boundPort } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { observe } from "../../../test/helpers/runner-process.js";
import { repositoryPath, repositoryRoot, repositoryUrl } from "../../../test/helpers/repository.js";
import { defaultBootstrapIo, ensureGatewayEnvironment, ensureUv } from "./bootstrap.js";
import type { PayloadBootstrap, PayloadManifest } from "./payload-manifest.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock"] });

test("R2C-LAUNCH-006 independent bootstrap processes serialize and reclaim an actually killed owner", { timeout: 45_000 }, async t => {
  const root = await mkdtemp(resolve(tmpdir(), "sd-bootstrap-lock-system-"));
  const children: ReturnType<typeof spawn>[] = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exit = once(child, "exit"); child.kill("SIGKILL"); await exit; }
    await rm(root, { recursive: true, force: true });
  });
  const source = `import {withBootstrapLock,defaultBootstrapIo} from ${JSON.stringify(repositoryUrl("services/launcher/src/bootstrap.ts"))};
import{writeFile,access}from'node:fs/promises';import{resolve}from'node:path';
const [root,name]=process.argv.slice(1);
await withBootstrapLock(root,defaultBootstrapIo(console.log),async()=>{
 await writeFile(resolve(root,name+'.entered'),String(process.pid));
 if(name==='owner') while(true) await new Promise(done=>setTimeout(done,100));
});`;
  const start = (name: string) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source, root, name], { cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    children.push(child); let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
    return { child, output: () => output };
  };
  const owner = start("owner");
  await observe(async () => readFile(resolve(root, "owner.entered"), "utf8").catch(() => ""), Boolean, "real owner acquired lock");
  const waiter = start("waiter");
  await observe(async () => waiter.output(), value => value.includes("Waiting for another"), "independent waiter is blocked");
  await assert.rejects(stat(resolve(root, "waiter.entered")), { code: "ENOENT" });
  assert.equal(await readFile(resolve(root, ".bootstrap.lock", "pid"), "utf8"), String(owner.child.pid));
  const killed = once(owner.child, "exit"); owner.child.kill("SIGKILL"); await killed;
  const exited = once(waiter.child, "exit");
  const [code] = await exited;
  assert.equal(code, 0, waiter.output());
  assert.equal(await readFile(resolve(root, "waiter.entered"), "utf8"), String(waiter.child.pid));
  await assert.rejects(stat(resolve(root, ".bootstrap.lock")), { code: "ENOENT" });
});

test("R2C-LAUNCH-008 native HTTP wheel checksum failure never installs or executes uv and leaves no staging", { timeout: 30_000 }, async t => {
  const root = await mkdtemp(resolve(tmpdir(), "sd-wheel-integrity-system-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const urls: string[] = [];
  const wheel = "uv-1.0.0-py3-none-linux_x86_64.whl";
  const server = createServer((request, response) => {
    urls.push(request.url!);
    if (request.url === "/simple/uv/") { response.setHeader("content-type", "text/html"); response.end(`<a href="/files/${wheel}">${wheel}</a>`); }
    else { response.setHeader("content-type", "application/octet-stream"); response.end("tampered actual socket bytes"); }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  const origin = `http://127.0.0.1:${boundPort(server)}`;
  const io = defaultBootstrapIo(() => {});
  await assert.rejects(ensureUv(io, { dataDir: root, pypiIndex: origin + "/simple", uvInstallIndex: origin + "/simple" }, {
    uv: { project: "uv", version: "1.0.0", wheelFilename: wheel, wheelSha256: "0".repeat(64) }, requirementsPath: "unused", gatewayWheelPath: "unused",
  }, "/usr/bin/python3"), /Checksum mismatch/);
  assert.deepEqual(urls, ["/simple/uv/", `/files/${wheel}`]);
  await assert.rejects(stat(resolve(root, "tools", "uv", "1.0.0", "uv")), { code: "ENOENT" });
  const staging = resolve(root, ".bootstrap-staging");
  assert.deepEqual(await readdir(staging).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") { return []; } throw error; }), []);
});

test("R2C-LAUNCH-007 actual uv staged gateway rebuild failure preserves the importable prior environment and retry promotes", { timeout: 180_000, tags: ["status:external"] }, async t => {
  const uv = process.env.SCIENCE_AGENT_TEST_UV;
  const python = process.env.SCIENCE_AGENT_TEST_PYTHON;
  assert.ok(uv && python, "provide actual uv and Python3.12+ executables");
  const root = await mkdtemp(resolve(tmpdir(), "sd-gateway-rebuild-system-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const payload = resolve(root, "payload"), wheels = resolve(payload, "wheels"); await mkdir(wheels, { recursive: true });
  const io = defaultBootstrapIo(() => {});
  await io.run(uv, ["build", "--wheel", "--out-dir", wheels, repositoryPath("services/gateway")]);
  const requirements = resolve(payload, "requirements.txt");
  await io.run(uv, ["export", "--frozen", "--no-dev", "--no-emit-project", "--no-header", "--format", "requirements.txt", "-o", requirements], { cwd: repositoryPath("services/gateway") });
  const pinned = await readFile(requirements, "utf8");
  const bootstrap: PayloadBootstrap = { gatewayWheelPath: "wheels/sciencediscovery_gateway-0.0.0-py3-none-any.whl", requirementsPath: "requirements.txt",
    uv: { version: (await io.run(uv, ["--version"])).stdout.trim(), project: "uv", wheelFilename: "operator-provided", wheelSha256: "0".repeat(64) } };
  const manifest: PayloadManifest = { formatVersion: 2, product: "sciencediscovery", version: "owned-st", architecture: "x86_64", runtimeArchitecture: "x64",
    node: { version: process.version, path: process.execPath }, python: { version: "3.12", path: python, sitePackages: "unused" },
    app: { root: ".", apiEntry: "unused", runnerEntry: "unused", webDir: "unused" }, bootstrap };
  // join(payload, absolutePath) is intentionally avoided by a real symlink to the base interpreter.
  const { symlink } = await import("node:fs/promises"); await symlink(python, resolve(payload, "python")); manifest.python.path = "python";
  const settings = { dataDir: root, pypiIndex: "https://repo.huaweicloud.com/repository/pypi/simple", uvInstallIndex: "unused" };
  const runtime = { cwd: repositoryRoot, env: { ...process.env, SCIENCE_AGENT_EXTERNAL_URLS_PATH: repositoryPath("config/external-urls.json") } };
  const installed = await ensureGatewayEnvironment(io, settings, bootstrap, payload, manifest, uv, runtime);
  const marker = resolve(root, "envs", "gateway", ".sciencediscovery-bootstrap.json");
  const originalMarker = await readFile(marker, "utf8"), inode = (await stat(resolve(root, "envs", "gateway"))).ino;
  const probe = () => io.run(installed, ["-I", "-c", "import mcp, sciencediscovery_gateway.uniprot_mcp; print('gateway-import-ok')"], runtime);
  assert.match((await probe()).stdout, /gateway-import-ok/u);
  await writeFile(requirements, "mcp==1.30.0 --hash=sha256:" + "0".repeat(64) + "\n");
  await assert.rejects(ensureGatewayEnvironment(io, settings, bootstrap, payload, manifest, uv, runtime), /Provisioning the gateway environment failed/);
  assert.equal(await readFile(marker, "utf8"), originalMarker);
  assert.equal((await stat(resolve(root, "envs", "gateway"))).ino, inode);
  assert.match((await probe()).stdout, /gateway-import-ok/u);
  assert.deepEqual(await readdir(resolve(root, ".bootstrap-staging")), []);
  // Different but valid input forces another real rebuild, rather than taking the prior marker fast path.
  await writeFile(requirements, pinned + "\n# owned retry input\n");
  assert.equal(await ensureGatewayEnvironment(io, settings, bootstrap, payload, manifest, uv, runtime), installed);
  assert.notEqual((await stat(resolve(root, "envs", "gateway"))).ino, inode);
  assert.notEqual(await readFile(marker, "utf8"), originalMarker);
  assert.match((await probe()).stdout, /gateway-import-ok/u);
  assert.deepEqual(await readdir(resolve(root, ".bootstrap-staging")), []);
});
