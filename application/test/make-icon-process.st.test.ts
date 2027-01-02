// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:windows", "arch:amd64", "arch:arm64", "model:none"] });

const source = fileURLToPath(new URL("../../docs/images/logo.png", import.meta.url));
const script = fileURLToPath(new URL("../scripts/make-icon.ps1", import.meta.url));
const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function buildFixture(t: TestContext, art = true) {
  const root = await mkdtemp(resolve(tmpdir(), "sd-icon-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = resolve(root, "application", "scripts");
  const artwork = resolve(root, "docs", "images");
  const legacy = resolve(root, "unrelated-cwd");
  await Promise.all([mkdir(scripts, { recursive: true }), mkdir(artwork, { recursive: true }), mkdir(legacy)]);
  const build = resolve(root, "application", "build");
  const executable = resolve(scripts, "make-icon.ps1");
  await copyFile(script, executable);
  if (art) await copyFile(source, resolve(artwork, "logo.png"));
  const run = (cwd = root) => new Promise<{ code: number; stdout: string; stderr: string }>((done, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", executable], {
      cwd, timeout: 20_000, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      done({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
  return { build, legacy, run, png: resolve(build, "icon-256.png"), ico: resolve(build, "icon.ico") };
}

function verifyDimensions(bytes: Buffer, expected: number) {
  assert.deepEqual(bytes.subarray(0, 8), signature);
  assert.equal(bytes.toString("ascii", 12, 16), "IHDR");
  assert.equal(bytes.readUInt32BE(16), expected);
  assert.equal(bytes.readUInt32BE(20), expected);
  assert.equal(bytes[25], 6, "the PNG retains RGBA transparency capability");
}

function frames(bytes: Buffer) {
  assert.equal(bytes.readUInt16LE(0), 0);
  assert.equal(bytes.readUInt16LE(2), 1);
  const count = bytes.readUInt16LE(4);
  let expectedOffset = 6 + 16 * count;
  const images = [];
  for (let index = 0; index < count; index++) {
    const entry = 6 + index * 16;
    const size = bytes.readUInt8(entry) || 256;
    assert.equal(bytes.readUInt8(entry + 1) || 256, size);
    assert.equal(bytes.readUInt16LE(entry + 4), 1);
    assert.equal(bytes.readUInt16LE(entry + 6), 32);
    const length = bytes.readUInt32LE(entry + 8);
    const start = bytes.readUInt32LE(entry + 12);
    assert.equal(start, expectedOffset);
    const png = bytes.subarray(start, start + length);
    assert.equal(png.length, length);
    verifyDimensions(png, size);
    images.push({ size, png });
    expectedOffset += length;
  }
  assert.equal(expectedOffset, bytes.length);
  return images;
}

test("the Windows icon build creates a complete ICO with seven independently usable size entries", async t => {
  const f = await buildFixture(t);
  const executed = await f.run();
  assert.equal(executed.code, 0, executed.stderr);
  assert.deepEqual(frames(await readFile(f.ico)).map(frame => frame.size), [16, 24, 32, 48, 64, 128, 256]);
  assert.match(executed.stdout, /icon written:/);
});

test("the separately consumed installer PNG is byte-for-byte the generated 256 pixel ICO entry", async t => {
  const f = await buildFixture(t);
  assert.equal((await f.run()).code, 0);
  const file = await readFile(f.png);
  verifyDimensions(file, 256);
  const icon = await readFile(f.ico);
  assert.deepEqual(file, frames(icon).find(frame => frame.size === 256)?.png);
});

test("launching the icon script from an unrelated working directory finds the checkout artwork and writes under the app", async t => {
  const f = await buildFixture(t);
  const executed = await f.run(f.legacy);
  assert.equal(executed.code, 0, executed.stderr);
  verifyDimensions(await readFile(f.png), 256);
  await assert.rejects(access(resolve(f.legacy, "icon.ico")), { code: "ENOENT" });
  const reportedPng = /^icon source PNG written: (.+) \(\d+ bytes\)\r?$/mu.exec(executed.stdout)?.[1];
  assert.ok(reportedPng, executed.stdout);
  const [expectedPath, reportedPath] = await Promise.all([realpath(f.png), realpath(reportedPng)]);
  assert.equal(reportedPath, expectedPath, "the printed PNG path points to the installer output");
});

test("an incomplete build directory can be repaired with the original icon frames on a repeat process invocation", async t => {
  const f = await buildFixture(t);
  assert.equal((await f.run()).code, 0);
  const before = await Promise.all([readFile(f.ico), readFile(f.png)]);
  await unlink(f.ico);
  await writeFile(f.png, "incomplete output from a stopped build");
  const repaired = await f.run();
  assert.equal(repaired.code, 0, repaired.stderr);
  assert.deepEqual(await Promise.all([readFile(f.ico), readFile(f.png)]), before);
});

test("missing source artwork exits with a clear path diagnostic and creates no installer assets", async t => {
  const f = await buildFixture(t, false);
  const missing = await f.run();
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /source artwork not found:.*logo\.png/u);
  await assert.rejects(access(f.ico), { code: "ENOENT" });
  await assert.rejects(access(f.png), { code: "ENOENT" });
});
