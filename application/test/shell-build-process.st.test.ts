// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { access, appendFile, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});
const tracked = fileURLToPath(new URL("../..", import.meta.url));
const shell = "application";
const rendererMark = "apps/desktop/src/assets/brand/app-mark.png";

async function copyTracked(root: string, relative: string) {
  const output = join(root, relative);
  await mkdir(dirname(output), { recursive: true });
  await copyFile(join(tracked, relative), output);
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sd shell build "));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const app = join(root, shell);
  const script = join(app, "scripts", "build.mjs");
  const dist = join(app, "dist");
  await Promise.all([
    copyTracked(root, "application/scripts/build.mjs"),
    copyTracked(root, "application/build/icon-256.png"),
    copyTracked(root, rendererMark),
    cp(join(tracked, shell, "src"), join(app, "src"), { recursive: true }),
    cp(join(tracked, shell, "scripts", "lib"), join(app, "scripts", "lib"), { recursive: true }),
    // bootstrap.ts reaches the shared connection helper with
    // ../../scripts/lib/hyperbot-connection.mjs, i.e. the repository's
    // two-level layout (application/src -> scripts/lib). Stage that level too.
    copyTracked(root, "scripts/lib/hyperbot-connection.mjs"),
  ]);
  await symlink(join(tracked, shell, "node_modules"), join(app, "node_modules"), "junction");
  const run = (cwd = root) => {
    const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  };
  return { root, app, dist, run, script, output: (name: string) => join(dist, name) };
}

test("the shell build resolves its inputs and distribution directory independently of the current directory", async t => {
  const f = await fixture(t);
  const elsewhere = join(f.root, "unrelated working directory");
  await mkdir(elsewhere);
  const result = f.run(elsewhere);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /shell build ok -> dist/);
  assert.match(await readFile(f.output("main.cjs"), "utf8"), /require\(["']electron["']\)/);
  assert.match(await readFile(f.output("preload.cjs"), "utf8"), /require\(["']electron["']\)/);
  await assert.rejects(access(join(elsewhere, "dist")), { code: "ENOENT" });
});

test("both packaged CommonJS bundles publish source maps that track their actual TypeScript entrypoints", async t => {
  const f = await fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  for (const name of ["main", "preload"]) {
    const sourceMap = JSON.parse(await readFile(f.output(`${name}.cjs.map`), "utf8")) as {
      version: number; sources: string[]; sourcesContent: string[];
    };
    const inputPath = join(f.app, "src", `${name}.ts`);
    const entry = sourceMap.sources.findIndex(source => resolve(f.dist, source) === inputPath);
    assert.equal(sourceMap.version, 3);
    assert.ok(entry >= 0, sourceMap.sources.join("\n"));
    assert.ok(sourceMap.sourcesContent[entry] === await readFile(inputPath, "utf8"), `${name} source map content differed`);
    assert.match(await readFile(f.output(`${name}.cjs`), "utf8"), new RegExp(`sourceMappingURL=${name}\\.cjs\\.map`));
  }
});

test("a production rebuild replaces stale shell page bytes with the current wizard, fallback and loading pages", async t => {
  const f = await fixture(t);
  assert.equal(f.run().status, 0);
  const marker = "<!-- owned rendered loading marker -->";
  const loading = join(f.app, "src", "loading.html");
  await appendFile(loading, marker);
  await writeFile(f.output("wizard.html"), "stale staged wizard");
  await writeFile(f.output("fallback.html"), "stale staged fallback");
  const rebuilt = f.run();
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.ok((await readFile(f.output("loading.html"), "utf8")).endsWith(marker));
  for (const page of ["wizard.html", "fallback.html", "loading.html"]) {
    assert.deepEqual(await readFile(f.output(page)), await readFile(join(f.app, "src", page)));
  }
});

test("the packaged shell copies the tray icon, renderer brand mark and provisioning panel art to the paths its pages use", async t => {
  const f = await fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  for (const [name, input] of [
    ["icon.png", "application/build/icon-256.png"],
    ["app-mark.png", rendererMark],
    ["panel-model.webp", "application/src/panel-model.webp"],
  ]) {
    const expected = await readFile(join(f.root, input!));
    assert.ok(expected.byteLength > 0);
    assert.deepEqual(await readFile(f.output(name!)), expected);
  }
});

test("a late TypeScript compile error stops the shell build before fresh distribution pages are published", async t => {
  const f = await fixture(t);
  await appendFile(join(f.app, "src", "preload.ts"), "\nconst ownedBrokenPreload = ;\n");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preload\.ts.*Unexpected/s);
  assert.doesNotMatch(result.stdout, /shell build ok/);
  await assert.rejects(access(f.output("wizard.html")), { code: "ENOENT" });
  await assert.rejects(access(f.output("preload.cjs")), { code: "ENOENT" });
});

test("a missing shared renderer brand asset fails the real build and restoring it makes the next attempt green", async t => {
  const f = await fixture(t);
  await rm(join(f.root, rendererMark));
  const failed = f.run();
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /ENOENT.*app-mark\.png/s);
  assert.doesNotMatch(failed.stdout, /shell build ok/);
  await copyTracked(f.root, rendererMark);
  const recovered = f.run();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(await readFile(f.output("app-mark.png")), await readFile(join(tracked, rendererMark)));
});

test("watch mode responds to an edit to the actual preload source without restarting its build process", async t => {
  const f = await fixture(t);
  const child = spawn(process.execPath, [f.script, "--watch"], { cwd: f.root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const exited = once(child, "close");
  let logs = "";
  child.stdout.on("data", bytes => { logs += String(bytes); });
  child.stderr.on("data", bytes => { logs += String(bytes); });
  const wait = async (condition: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && child.exitCode === null) {
      if (await condition()) return;
      await delay(50);
    }
    assert.fail(logs);
  };
  try {
    await wait(() => /shell build watching -> dist/.test(logs)
      && existsSync(f.output("main.cjs")) && existsSync(f.output("preload.cjs")));
    const before = await readFile(f.output("preload.cjs"), "utf8");
    await appendFile(join(f.app, "src", "preload.ts"), '\nconsole.log("owned-watch-rebuild-transaction");\n');
    await wait(async () => (await readFile(f.output("preload.cjs"), "utf8")).includes("owned-watch-rebuild-transaction"));
    assert.ok(!before.includes("owned-watch-rebuild-transaction"));
    assert.equal(child.exitCode, null);
    await assert.rejects(access(f.output("fallback.html")), { code: "ENOENT" });
  } finally {
    child.kill();
    await exited;
  }
});
