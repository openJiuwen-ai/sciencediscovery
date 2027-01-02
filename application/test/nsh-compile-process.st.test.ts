// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { repositoryPath } from "../../test/helpers/repository.ts";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:windows", "arch:amd64", "arch:arm64", "model:none", "status:external"],
});

async function stage(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "owned nsis compile "));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const scripts = join(root, "scripts");
  const build = join(root, "build");
  const output = join(root, "compile output");
  await Promise.all([mkdir(scripts), mkdir(build), mkdir(output)]);
  const script = join(scripts, "nsh-syntax-check.mjs");
  const stub = join(build, "nsh-syntax-check-stub.nsi");
  const installer = join(build, "installer.nsh");
  await Promise.all([
    copyFile(repositoryPath("application/scripts/nsh-syntax-check.mjs"), script),
    copyFile(repositoryPath("application/build/nsh-syntax-check-stub.nsi"), stub),
    copyFile(repositoryPath("application/build/installer.nsh"), installer),
    cp(repositoryPath("application/build/extra"), join(build, "extra"), { recursive: true }),
  ]);
  const deps = repositoryPath("application/node_modules");
  if (existsSync(deps)) await symlink(deps, join(root, "node_modules"), "junction");
  const run = (args: string[] = [], overrides: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: output, encoding: "utf8", timeout: 30_000, windowsHide: true,
      env: { ...process.env, TEMP: output, TMP: output, ...overrides },
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  };
  return { root, stub, installer, output, run };
}

type Stage = Awaited<ReturnType<typeof stage>>;

function compile(t: TestContext, fixture: Stage, args: string[] = [], overrides: NodeJS.ProcessEnv = {}) {
  const result = fixture.run(args, overrides);
  if (/makensis not found|app-builder-lib templates not found|nsis-resources plugins not found/.test(result.stderr)) {
    t.skip("Windows NSIS compiler and electron-builder templates/resources are required");
    return;
  }
  return result;
}

test("the actual installer macro compile accepts only the known stub warnings and removes the throwaway PE", async t => {
  const fixture = await stage(t);
  const result = compile(t, fixture);
  if (!result) return;
  assert.equal(result.status, 0, result.stderr);
  // electron-builder compiles the script twice and both runs carry -WX, so
  // both passes are compiled and each is judged on its own.
  assert.match(result.stdout, /\[uninstaller\] exit 0, 0 error line\(s\), [1-9]\d* warning\(s\) of which 0 unexpected/);
  assert.match(result.stdout, /\[installer\] exit 0, 0 error line\(s\), [1-9]\d* warning\(s\) of which 0 unexpected/);
  assert.match(result.stdout, /PASS  \[uninstaller\] installer\.nsh compiles clean/);
  assert.match(result.stdout, /PASS  \[installer\] installer\.nsh compiles clean/);
  assert.deepEqual(await readdir(fixture.output), []);
});

test("keep mode publishes a real installer image in the caller's private temporary path", async t => {
  const fixture = await stage(t);
  const result = compile(t, fixture, ["--keep"]);
  if (!result) return;
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(fixture.output)).sort(), ["sd-nsh-syntax-check-installer.exe", "sd-nsh-syntax-check-uninstaller.exe"]);
  for (const name of await readdir(fixture.output)) {
    const image = await readFile(join(fixture.output, name));
    assert.equal(image.subarray(0, 2).toString("ascii"), "MZ", `${name} is not a PE image`);
    const headerOffset = image.readUInt32LE(0x3c);
    assert.equal(image.subarray(headerOffset, headerOffset + 4).toString("ascii"), "PE\0\0", `${name} has no PE header`);
  }
});

test("a warning from a real zero-exit NSIS compiler fails the gate and still cleans the throwaway image", async t => {
  const fixture = await stage(t);
  await appendFile(fixture.installer, '\r\n!warning "Owned unsupported installer warning"\r\n');
  const result = compile(t, fixture);
  if (!result) return;
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /exit 0, 0 error line\(s\), \d+ warning\(s\) of which 1 unexpected/);
  assert.match(result.stderr, /warning:.*Owned unsupported installer warning/);
  assert.deepEqual(await readdir(fixture.output), []);
});

test("the actual compiler's undefined macro diagnostic preserves the macro name even when no image is written", async t => {
  const fixture = await stage(t);
  const stub = await readFile(fixture.stub, "utf8");
  const call = "  !insertmacro customInit";
  assert.ok(stub.includes(call));
  await writeFile(fixture.stub, stub.replace(call, "  !insertmacro OwnedUndefinedInit"));
  const result = compile(t, fixture);
  if (!result) return;
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /error\s+: !insertmacro: macro named "OwnedUndefinedInit" not found!/);
  assert.doesNotMatch(result.stdout, /PASS  installer/);
  assert.deepEqual(await readdir(fixture.output), []);
});

test("nonzero output publication from the real compiler fails the gate and keeps the conflicting directory", async t => {
  const fixture = await stage(t);
  // The first pass publishes under its own name, so it is the one that collides.
  const blocker = join(fixture.output, "sd-nsh-syntax-check-uninstaller.exe");
  await mkdir(blocker);
  await writeFile(join(blocker, "owned-marker"), "keep competing directory");
  const result = compile(t, fixture, ["--keep"]);
  if (!result) return;
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Can't open output file/i);
  assert.equal(await readFile(join(blocker, "owned-marker"), "utf8"), "keep competing directory");
  await rm(join(blocker, "owned-marker"));
  await rmdir(blocker);
  const retry = compile(t, fixture, ["--keep"]);
  assert.ok(retry);
  assert.equal(retry.status, 0, retry.stderr);
});

test("a missing syntax stub fails before resolving a broken compiler override", async t => {
  const fixture = await stage(t);
  await rm(fixture.stub);
  const result = fixture.run([], { MAKENSIS: join(fixture.root, "absent compiler.exe") });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /^stub not found:.*nsh-syntax-check-stub\.nsi/m);
  assert.doesNotMatch(result.stderr, /MAKENSIS=/);
  assert.deepEqual(await readdir(fixture.output), []);
});

test("an invalid explicit compiler path fails instead of falling through to a discovered compiler", async t => {
  const fixture = await stage(t);
  const result = fixture.run([], { MAKENSIS: join(fixture.root, "absent compiler.exe") });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /MAKENSIS=.*absent compiler\.exe not found/);
  assert.doesNotMatch(result.stdout, /Processing script file/);
  assert.deepEqual(await readdir(fixture.output), []);
});

test("an explicit NSIS template directory with the wrong contents is refused before compilation", async t => {
  const fixture = await stage(t);
  const templates = join(fixture.root, "incomplete templates");
  await mkdir(templates);
  await writeFile(join(templates, "unused.nsh"), "; deliberately missing multiUser.nsh");
  const result = compile(t, fixture, [], { SD_NSI_TEMPLATES: templates });
  if (!result) return;
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /SD_NSI_TEMPLATES=.*incomplete templates does not contain multiUser\.nsh/);
  assert.deepEqual(await readdir(fixture.output), []);
});

test("an empty explicit plugin directory fails without emitting a nominally valid installer", async t => {
  const fixture = await stage(t);
  const plugins = join(fixture.root, "empty plugins");
  await mkdir(plugins);
  const result = compile(t, fixture, [], { SD_NSI_PLUGINS: plugins });
  if (!result) return;
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /SD_NSI_PLUGINS=.*empty plugins does not contain StdUtils\.dll/);
  assert.deepEqual(await readdir(fixture.output), []);
});
