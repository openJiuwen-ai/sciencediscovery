// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { waitForHyperbotAddress } from "../../../scripts/lib/hyperbot-desktop.mjs";
import { handleHyperbotStartupFailure } from "../../../scripts/lib/stack-platform.mjs";
import {
  linuxHyperbotPlatform,
  hyperbotWorkerWheelPlatform,
  hyperbotPipInstallArgs,
  patchWindowsWorkerShutdown,
  isAbsoluteFileDependency,
  removeWorkerTestFiles,
  scrubHyperbotBuildMetadata,
} from "./bundle-hyperbot.mjs";

test("The bundled runtime allows a slow Worker to start before the API announces its address", async (t) => {
  const stdout = new PassThrough();
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const ready = waitForHyperbotAddress(stdout, new Promise(() => {}));
  assert.equal(timeout.mock.calls[0].arguments[0], 360_000);
  stdout.write("Hyperbot worker listening at http://127.0.0.1:1234\n");
  stdout.end("Hyperbot API listening at http://127.0.0.1:5678\n");
  assert.equal(await ready, "http://127.0.0.1:5678");
});

test("The inner and outer deadlines both signal a retryable startup timeout", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  await assert.rejects(waitForHyperbotAddress(new PassThrough(), Promise.resolve(124)),
    { name: "TimeoutError", message: /worker timed out/ });
  const pending = waitForHyperbotAddress(new PassThrough(), new Promise(() => {}));
  deadline.abort();
  await assert.rejects(pending, { name: "TimeoutError", message: /360 seconds/ });
});

test("desktop aborts before runner startup on timeout and only offers the guide for ordinary non-Mac failures", async () => {
  const logs = [];
  const log = (line) => logs.push(line);
  const launch = (code, mac) => waitForHyperbotAddress(new PassThrough(), Promise.resolve(code))
    .catch((error) => handleHyperbotStartupFailure(error, log, mac));
  await assert.rejects(launch(124, false), { name: "TimeoutError" });
  await assert.rejects(launch(124, true), { name: "TimeoutError" });
  await assert.rejects(launch(1, true), /exited during startup/);
  assert.deepEqual(logs, []);
  await launch(1, false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /exited during startup .*connection guide/);
});

test("ordinary exits retain the original startup error", async () => {
  await assert.rejects(waitForHyperbotAddress(new PassThrough(), Promise.resolve(1)),
    { name: "Error", message: "Bundled Hyperbot exited during startup (1)" });
});

test("Windows Worker waits for parent stdin closure without add_reader", () => {
  const source = "    loop = asyncio.get_running_loop()\n    parent_pipe = sys.stdin.fileno()";
  const patched = patchWindowsWorkerShutdown(source);
  assert.match(patched, /if os\.name == "nt":\n        .*\n        await asyncio\.to_thread\(sys\.stdin\.buffer\.read, 1\)/);
  assert.match(patched, /    loop = asyncio\.get_running_loop\(\)\n    parent_pipe = sys\.stdin\.fileno\(\)/);
  assert.match(patchWindowsWorkerShutdown(source.replaceAll("\n", "\r\n")), /await asyncio\.to_thread\(sys\.stdin\.buffer\.read, 1\)\r\n/);
  assert.throws(() => patchWindowsWorkerShutdown("changed upstream"), /hook changed/);
});

test("linuxHyperbotPlatform maps binary-release arches onto Node distribution keys", () => {
  assert.equal(linuxHyperbotPlatform("x86_64"), "linux-x64");
  assert.equal(linuxHyperbotPlatform("amd64"), "linux-x64");
  assert.equal(linuxHyperbotPlatform("aarch64"), "linux-arm64");
  assert.equal(linuxHyperbotPlatform("arm64"), "linux-arm64");
  assert.throws(() => linuxHyperbotPlatform("ppc64"), /Unsupported Linux Hyperbot architecture/);
});

test("Linux Hyperbot worker resolves manylinux_2_28 wheels while Windows and macOS stay native", () => {
  assert.equal(hyperbotWorkerWheelPlatform("linux-x64"), "x86_64-manylinux_2_28");
  assert.equal(hyperbotWorkerWheelPlatform("linux-arm64"), "aarch64-manylinux_2_28");
  assert.equal(hyperbotWorkerWheelPlatform("darwin-arm64"), undefined);
  assert.equal(hyperbotWorkerWheelPlatform("win-x64"), undefined);
  assert.throws(() => hyperbotWorkerWheelPlatform("linux-riscv64"), /Unsupported Hyperbot distribution target/);

  assert.deepEqual(hyperbotPipInstallArgs({
    python: "/payload/python/bin/python3",
    packages: "/payload/hyperbot/worker/site-packages",
    target: "linux-x64",
    specs: ["-r", "/payload/hyperbot/worker/requirements.txt"],
  }), [
    "pip", "install", "--python", "/payload/python/bin/python3",
    "--target", "/payload/hyperbot/worker/site-packages",
    "--python-platform", "x86_64-manylinux_2_28", "--only-binary", ":all:",
    "-r", "/payload/hyperbot/worker/requirements.txt",
  ]);
  assert.deepEqual(hyperbotPipInstallArgs({
    python: "/payload/python/bin/python3",
    packages: "/payload/hyperbot/worker/site-packages",
    target: "linux-arm64",
    specs: ["socksio==1.0.0"],
  }), [
    "pip", "install", "--python", "/payload/python/bin/python3",
    "--target", "/payload/hyperbot/worker/site-packages",
    "--python-platform", "aarch64-manylinux_2_28", "--only-binary", ":all:",
    "socksio==1.0.0",
  ]);
  for (const target of ["darwin-arm64", "win-x64"]) {
    const args = hyperbotPipInstallArgs({
      python: "/payload/python",
      packages: "/payload/site-packages",
      target,
      specs: ["socksio==1.0.0"],
    });
    assert.equal(args.includes("--python-platform"), false, target);
    assert.equal(args.includes("--only-binary"), false, target);
  }
  // Both worker installs must go through the platform-aware helper.
  const source = readFileSync(new URL("./bundle-hyperbot.mjs", import.meta.url), "utf8");
  assert.equal((source.match(/run\("uv", hyperbotPipInstallArgs\(/g) ?? []).length, 2);
});

test("isAbsoluteFileDependency detects pnpm-injected absolute file: specs", () => {
  assert.equal(isAbsoluteFileDependency(
    "@hyperbot/core@file:///tmp/cache/build-x/source/packages/core"), true);
  assert.equal(isAbsoluteFileDependency("file:///home/runner/work/repo/packages/core"), true);
  assert.equal(isAbsoluteFileDependency("file://C:/Users/builder/packages/core"), true);
  assert.equal(isAbsoluteFileDependency("file:///C:/Users/builder/packages/core"), true);
  assert.equal(isAbsoluteFileDependency("file:../packages/core"), false);
  assert.equal(isAbsoluteFileDependency("workspace:*"), false);
  assert.equal(isAbsoluteFileDependency("0.0.1"), false);
  assert.equal(isAbsoluteFileDependency(1), false);
});

test("packaged Worker trim removes scientific wheel test trees and keeps runtime data", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "hyperbot-worker-packages-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const discarded = ["numpy/_core/tests/fixture.npy", "pandas/tests/io/sample.csv", "matplotlib/tests/plot.png"];
  const retained = ["numpy/testing/__init__.py", "numpy.libs/blas.dll", "pandas/_libs/parser.pyd",
    "matplotlib/mpl-data/fonts/font.ttf", "numpy-1.0.dist-info/METADATA", "some_plugin/tests/data.json"];
  for (const path of [...discarded, ...retained]) {
    const parts = path.split("/");
    mkdirSync(join(root, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(root, ...parts), "fixture");
  }

  await removeWorkerTestFiles(root);

  for (const path of discarded) assert.equal(existsSync(join(root, path)), false, path);
  for (const path of retained) assert.equal(readFileSync(join(root, path), "utf8"), "fixture", path);
});

test("scrubHyperbotBuildMetadata rewrites absolute file: deps and drops direct_url.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "hyperbot-scrub-"));
  try {
    const server = join(root, "server");
    const core = join(server, "node_modules", "@hyperbot", "core");
    mkdirSync(core, { recursive: true });
    writeFileSync(join(core, "package.json"), `${JSON.stringify({ name: "@hyperbot/core", version: "0.0.1" }, null, 2)}\n`);
    writeFileSync(join(server, "package.json"), `${JSON.stringify({
      name: "@hyperbot/server",
      version: "0.0.1",
      dependencies: {
        "@hyperbot/core": "@hyperbot/core@file:///tmp/cache/build-x/source/packages/core",
        "left-pad": "1.3.0",
      },
    }, null, 2)}\n`);
    const distInfo = join(root, "worker", "site-packages", "demo-1.0.dist-info");
    mkdirSync(distInfo, { recursive: true });
    writeFileSync(join(distInfo, "direct_url.json"), '{"url":"file:///tmp/cache/demo.whl"}\n');
    writeFileSync(join(distInfo, "METADATA"), "Name: demo\n");

    await scrubHyperbotBuildMetadata(root);

    const deps = JSON.parse(readFileSync(join(server, "package.json"), "utf8")).dependencies;
    assert.equal(deps["@hyperbot/core"], "0.0.1");
    assert.equal(deps["left-pad"], "1.3.0");
    assert.equal(existsSync(join(distInfo, "direct_url.json")), false);
    assert.equal(existsSync(join(distInfo, "METADATA")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
