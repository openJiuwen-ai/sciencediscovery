// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:windows", "arch:amd64", "model:none", "status:external"],
});

const require = createRequire(import.meta.url);
const requiredLocales = ["en-US.pak", "zh-CN.pak"];
const fallbackLocale = "zh-TW.pak";
const windowsOutput = "win-unpacked";
const frameworkResources = join("Auxiliary Shell.app", "Contents", "Frameworks", "Electron Framework.framework", "Versions", "A", "Resources");

async function stage(t: TestContext, packs?: readonly string[] | "all") {
  const root = await mkdtemp(join(tmpdir(), "sd packaged locales "));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const electronManifest = require.resolve("electron/package.json");
  const electronVersion = (require(electronManifest) as { version: string }).version;
  const source = join(dirname(electronManifest), "dist");
  const builder = require.resolve("electron-builder/cli.js");
  const input = join(root, "input-electron");
  const locales = join(input, "locales");
  await Promise.all([mkdir(input), mkdir(join(root, "scripts")), mkdir(join(root, "dist"))]);
  await Promise.all([
    copyFile(join(source, "electron.exe"), join(input, "electron.exe")),
    copyFile(new URL("../electron-builder.yml", import.meta.url), join(root, "electron-builder.yml")),
    copyFile(new URL("../scripts/after-pack-trim-locales.cjs", import.meta.url), join(root, "scripts", "after-pack-trim-locales.cjs")),
    // electron-builder resolves the config's afterSign hook when it loads the
    // config, so a build dies with "Cannot find module ...after-sign-refreeze.cjs"
    // before packaging when only the afterPack hook is staged. The hook itself
    // requires Node core modules only and no-ops on non-darwin packagers, so
    // staging it cannot perturb these Windows locale assertions.
    copyFile(new URL("../scripts/after-sign-refreeze.cjs", import.meta.url), join(root, "scripts", "after-sign-refreeze.cjs")),
    writeFile(join(root, "dist", "main.cjs"), "module.exports = {};\n"),
    writeFile(join(root, "package.json"), JSON.stringify({
      name: "owned-locale-shell", version: "1.0.0", author: "Local integration test",
      description: "Packaging input for locale checks", main: "dist/main.cjs",
    })),
    writeFile(join(root, "locale-fixture.json"), JSON.stringify({
      extends: join(root, "electron-builder.yml"), electronVersion, electronDist: input,
      npmRebuild: false, win: { signAndEditExecutable: false },
    })),
  ]);
  if (packs === "all") await cp(join(source, "locales"), locales, { recursive: true });
  else if (packs) {
    await mkdir(locales);
    await Promise.all(packs.map(name => copyFile(join(source, "locales", name), join(locales, name))));
  }

  function pack() {
    const result = spawnSync(process.execPath, [builder, "--config", "locale-fixture.json", "--win", "--x64", "--dir", "--publish", "never"], {
      cwd: root, windowsHide: true, encoding: "utf8", timeout: 45_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { status: result.status, log: result.stdout + result.stderr, built: join(root, "release", windowsOutput) };
  }

  async function addFrameworkLocales(names: readonly string[]) {
    const resources = join(input, frameworkResources);
    await mkdir(resources, { recursive: true });
    await writeFile(join(resources, "owned-resource.txt"), "preserved framework resource");
    for (const name of names) {
      const folder = join(resources, name);
      await mkdir(folder);
      await writeFile(join(folder, "locale.pak"), name);
    }
  }

  return { root, locales, source, pack, addFrameworkLocales };
}

test("an unpacked Windows build loads the configured hook and keeps byte-identical UI and fallback packs", async t => {
  const f = await stage(t, "all");
  const original = await readdir(f.locales);
  assert.ok(original.length > 3);
  const result = f.pack();
  assert.equal(result.status, 0, result.log);
  assert.deepEqual((await readdir(join(result.built, "locales"))).sort(), [...requiredLocales, fallbackLocale]);
  assert.match(result.log, /\[afterPack\] trimmed [1-9]\d* Electron locale/);
  for (const name of [...requiredLocales, fallbackLocale]) {
    assert.deepEqual(await readFile(join(result.built, "locales", name)), await readFile(join(f.locales, name)));
  }
  assert.deepEqual(await readdir(f.locales), original);
});

test("a configured Windows build accepts two genuine UI locale packs when the optional fallback was unstaged", async t => {
  const f = await stage(t, requiredLocales);
  const result = f.pack();
  assert.equal(result.status, 0, result.log);
  assert.deepEqual((await readdir(join(result.built, "locales"))).sort(), requiredLocales);
  assert.match(result.log, /trimmed 0 Electron locale\(s\), kept .*en-US.*zh-CN/);
  assert.ok((await stat(join(result.built, "resources", "app.asar"))).size > 0);
});

test("a Windows pack aborts when the bundled Electron distribution has no locale staging", async t => {
  const f = await stage(t);
  const result = f.pack();
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /\[afterPack\] no locale staging found.*Failing the build/);
  assert.doesNotMatch(result.log, /\[afterPack\] trimmed/);
  await assert.rejects(stat(join(result.built, "locales")), { code: "ENOENT" });
});

test("adding the missing required locale allows the same packaging inputs to build successfully on retry", async t => {
  const f = await stage(t, ["en-US.pak", "de.pak", fallbackLocale]);
  const failed = f.pack();
  assert.equal(failed.status, 1, failed.log);
  assert.match(failed.log, /flat staging kept .*missing=\[zh-CN\.pak\]/);
  await copyFile(join(f.source, "locales", "zh-CN.pak"), join(f.locales, "zh-CN.pak"));
  const recovered = f.pack();
  assert.equal(recovered.status, 0, recovered.log);
  assert.deepEqual((await readdir(join(recovered.built, "locales"))).sort(), [...requiredLocales, fallbackLocale]);
  assert.ok((await readdir(f.locales)).includes("de.pak"));
});

test("locale trimming preserves non-locale files inside locales and the builder's extra resources", async t => {
  const f = await stage(t, [...requiredLocales, "de.pak"]);
  const sideFile = Uint8Array.from([0, 65, 255, 9]);
  await writeFile(join(f.locales, "release-note.bin"), sideFile);
  const extra = join(f.root, "build", "extra");
  await mkdir(extra, { recursive: true });
  await writeFile(join(extra, "owned-payload.bin"), sideFile);
  const result = f.pack();
  assert.equal(result.status, 0, result.log);
  assert.deepEqual(await readFile(join(result.built, "locales", "release-note.bin")), Buffer.from(sideFile));
  assert.deepEqual(await readFile(join(result.built, "resources", "owned-payload.bin")), Buffer.from(sideFile));
  await assert.rejects(stat(join(result.built, "locales", "de.pak")), { code: "ENOENT" });
});

test("packaging trims each discovered staging shape by its own names when both directory shapes exist", async t => {
  const f = await stage(t, [...requiredLocales, "de.pak"]);
  await f.addFrameworkLocales(["en.lproj", "zh_CN.lproj", "zh_TW.lproj", "de.lproj"]);
  const result = f.pack();
  assert.equal(result.status, 0, result.log);
  const resources = join(result.built, frameworkResources);
  assert.deepEqual((await readdir(join(result.built, "locales"))).sort(), requiredLocales);
  assert.deepEqual((await readdir(resources)).sort(), ["en.lproj", "owned-resource.txt", "zh_CN.lproj", "zh_TW.lproj"]);
  assert.equal(await readFile(join(resources, "zh_CN.lproj", "locale.pak"), "utf8"), "zh_CN.lproj");
  assert.equal(await readFile(join(resources, "owned-resource.txt"), "utf8"), "preserved framework resource");
});

test("a valid Windows locale directory cannot mask a missing mandatory locale in a second discovered staging tree", async t => {
  const f = await stage(t, requiredLocales);
  await f.addFrameworkLocales(["en.lproj", "zh_TW.lproj", "de.lproj"]);
  const result = f.pack();
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /darwin staging kept .*missing=\[zh_CN\.lproj\]/);
  assert.doesNotMatch(result.log, /flat staging kept/);
  assert.deepEqual((await readdir(join(result.built, "locales"))).sort(), requiredLocales);
});
