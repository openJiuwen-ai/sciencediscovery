// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { repositoryPath } from "../../test/helpers/repository.ts";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:windows", "os:linux", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

const windows = process.platform === "win32";
const hostLayout = windows ? [] : ["--platform", "darwin-x64"];
const venvRelative = "jiuwenswarm/src/.venv";
const lockRelative = "jiuwenswarm/src/uv.lock";
const sidecarCfg = "envs/sd-services/pyvenv.cfg";
const marker = "Reusable last assembly.";

async function put(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function stage(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sd asm preflight "));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  // Bound the positive preflight cases before dependency deployment using the
  // real script's deploy-path guard. Every path is private to the case.
  const shell = join(root, "shell & boundary");
  const scripts = join(shell, "scripts");
  const repo = join(root, "staged input");
  await mkdir(scripts, { recursive: true });
  const script = join(scripts, "assemble-backend.mjs");
  // bundle-hyperbot.mjs reaches the shared platform helper with
  // ../../../scripts/lib/stack-platform.mjs, i.e. the repository's two-level
  // layout (application/scripts/lib -> scripts/lib). Stage that level too.
  await mkdir(join(root, "scripts", "lib"), { recursive: true });
  await Promise.all([
    copyFile(repositoryPath("application/scripts/assemble-backend.mjs"), script),
    cp(repositoryPath("application/scripts/lib"), join(scripts, "lib"), { recursive: true }),
    copyFile(repositoryPath("scripts/lib/stack-platform.mjs"), join(root, "scripts", "lib", "stack-platform.mjs")),
    copyFile(repositoryPath("scripts/lib/payload-relative-imports.mjs"), join(root, "scripts", "lib", "payload-relative-imports.mjs")),
  ]);
  const data = join(root, "staged data");
  const out = join(root, "payload");
  const previous = join(out, "previous-manifest.txt");
  await put(previous, marker);
  for (const relative of [
    "scripts/start-stack.mjs", "scripts/jiuwenswarm.mjs", "scripts/lib/stack-platform.mjs",
    "scripts/lib/data-dir-lock.mjs", "scripts/lib/stack-lockfile-mutex.mjs",
    "services/api/dist/server.js", "services/runner/dist/server.js", "services/paper/paper_worker.py", "extensions_config.json",
  ]) await put(join(repo, relative), "Input for the packaging preflight.");
  // [#2209] assemble-backend.mjs resolves the sidecar/package list from the
  // repository's shared manifest before any preflight runs, so the staged
  // input tree must carry it at its real repo-relative path.
  await put(join(repo, "apps", "desktop", "dist", "index.html"), "<main>Desktop fixture</main>\n");
  await mkdir(join(repo, "application", "scripts", "freeze"), { recursive: true });
  await copyFile(
    repositoryPath("application/scripts/freeze/services-packages.json"),
    join(repo, "application", "scripts", "freeze", "services-packages.json"),
  );
  await mkdir(join(repo, "skills"), { recursive: true });
  await Promise.all([
    put(join(data, "scientific-envs", "bin", "micromamba"), ""),
    put(join(data, "scientific-envs", "bin", "micromamba.exe"), ""),
    put(join(data, sidecarCfg), "home = /builder/python\nversion_info = 3.12.11\n"),
    put(join(data, venvRelative, "pyvenv.cfg"), "home = /builder/python\nversion_info = 3.12.10\n"),
  ]);
  // This fixture stages a Swarm checkout (jiuwenswarm/src/.venv plus its
  // patched uv.lock). Since Hyperbot became the default backend the swarm
  // venv ABI gate and the jw lock preflight only run when that backend is
  // selected explicitly, so default to it here while allowing overrides.
  const run = (args = hostLayout, env?: NodeJS.ProcessEnv) => {
    const result = spawnSync(process.execPath, [script, "--repo", repo, "--data", data, "--out", out, ...args], {
      cwd: root, encoding: "utf8", timeout: 20_000, windowsHide: true,
      env: { ...process.env, SD_PACKAGE_BACKEND: "jiuwenswarm", ...env },
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1, result.stdout);
    return result;
  };
  const retained = async () => assert.equal(await readFile(previous, "utf8"), marker);
  const built = async () => assert.deepEqual(await readdir(out), []);
  return { repo, data, out, run, retained, built };
}

type Stage = Awaited<ReturnType<typeof stage>>;

async function sourceAndDist(stage: Stage, group: string, pkg: string, name: string, stale: boolean) {
  const source = join(stage.repo, group, pkg, "src", "nested", name);
  const desktop = group === "apps" && pkg === "desktop";
  const dist = join(stage.repo, group, pkg, "dist", desktop ? "index.html" : "nested/built.js");
  await put(source, "export {};\n");
  // Desktop's staged index is itself the build input that the gate stats.
  if (!desktop) await put(dist, "export {};\n");
  const old = new Date("2025-05-03T00:00:00.000Z");
  const current = new Date("2025-05-04T00:00:00.000Z");
  await Promise.all([utimes(source, stale ? current : old, stale ? current : old), utimes(dist, old, old)]);
}

async function provisionPython(fixture: Stage, distributions: ReadonlyArray<readonly [string, string]>) {
  const python = process.env.SD_TEST_PYTHON ?? (windows ? "python" : "python3");
  const venv = join(fixture.data, venvRelative);
  const result = spawnSync(python, ["-m", "venv", "--without-pip", venv], { encoding: "utf8", timeout: 20_000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const launched = join(venv, windows ? "Scripts" : "bin", windows ? "python.exe" : "python");
  const snapshot = spawnSync(launched, ["-c", "import sys,sysconfig; print(sysconfig.get_path('purelib')); print('.'.join(map(str, sys.version_info[:3])))"], {
    encoding: "utf8", timeout: 10_000, windowsHide: true,
  });
  assert.ifError(snapshot.error);
  assert.equal(snapshot.status, 0, snapshot.stderr);
  const [purelib, version] = snapshot.stdout.trim().split(/\r?\n/);
  assert.ok(purelib && version);
  await put(join(fixture.data, sidecarCfg), `home = /builder/python\nversion_info = ${version}\n`);
  const original = await readFile(join(venv, "pyvenv.cfg"), "utf8");
  await put(join(venv, "pyvenv.cfg"), `${original.trimEnd()}\nversion_info = ${version}\n`);
  for (const [name, installed] of distributions) {
    const directory = `${name.replaceAll("-", "_")}-${installed}.dist-info`;
    await put(join(purelib, directory, "METADATA"), `Metadata-Version: 2.1\nName: ${name}\nVersion: ${installed}\n`);
  }
}

function pin(name: string, version: string) {
  return `[[package]]\nname = "${name}"\nversion = "${version}"\n`;
}

test("an unknown package target is rejected before reading inputs or modifying the previous payload", async t => {
  const fixture = await stage(t);
  const result = fixture.run(["--platform", "linux-amd64"]);
  assert.match(result.stderr, /unknown platform "linux-amd64"/u);
  assert.doesNotMatch(result.stdout, /sanity checks passed/u);
  await fixture.retained();
});

test("the platform parser diagnoses a missing value at the actual assembly process entry", async t => {
  const fixture = await stage(t);
  const result = fixture.run(["--platform"]);
  assert.match(result.stderr, /--platform requires a value/u);
  await fixture.retained();
});

test("default packaging selects the Windows micromamba executable in the input tree", async t => {
  const fixture = await stage(t);
  await rm(join(fixture.data, "scientific-envs", "bin", "micromamba.exe"));
  const result = fixture.run([]);
  assert.match(result.stdout, /platform = win32-x64 \(win32\)/u);
  assert.match(result.stderr, /missing expected input: .*micromamba\.exe/u);
  await fixture.retained();
});

test("arm64 macOS target checks the extensionless micromamba input before touching a staged payload", async t => {
  const fixture = await stage(t);
  await rm(join(fixture.data, "scientific-envs", "bin", "micromamba"));
  const result = fixture.run(["--platform", "darwin-arm64"]);
  assert.match(result.stdout, /platform = darwin-arm64 \(darwin\)/u);
  assert.match(result.stderr.trimEnd(), /missing expected input: .*micromamba$/u);
  await fixture.retained();
});

test("a missing shared sidecar venv is named separately from the Swarm checkout inputs", async t => {
  const fixture = await stage(t);
  await rm(join(fixture.data, sidecarCfg));
  const result = fixture.run();
  assert.match(result.stderr, /missing venv: .*envs[/\\]sd-services/u);
  await fixture.retained();
});

test("a minor ABI mismatch stops the actual build with both detected Python versions", async t => {
  const fixture = await stage(t);
  await put(join(fixture.data, venvRelative, "pyvenv.cfg"), "home = /builder/python\nversion_info = 3.11.10\n");
  const result = fixture.run(hostLayout, { SD_PACKAGE_BACKEND: "jiuwenswarm" });
  assert.match(result.stderr, /venv jiuwenswarm is Python 3\.11 but the bundled interpreter is 3\.12/u);
  assert.doesNotMatch(result.stdout, /sanity checks passed/u);
  await fixture.retained();
});

test("a stale nested API source stops payload construction with the owning service in the diagnostic", async t => {
  const fixture = await stage(t);
  await sourceAndDist(fixture, "services", "api", "owned.ts", true);
  const previousBuild = new Date("2025-05-03T00:00:00.000Z");
  await utimes(join(fixture.repo, "services/api/dist/server.js"), previousBuild, previousBuild);
  const result = fixture.run();
  assert.match(result.stdout, /sanity checks passed/u);
  assert.match(result.stderr, /stale dist\/ .*services\/api/u);
  await fixture.retained();
});

test("a single preflight reports both stale package and Desktop builds while preserving the original manifest", async t => {
  const fixture = await stage(t);
  await sourceAndDist(fixture, "packages", "model", "client.ts", true);
  await sourceAndDist(fixture, "apps", "desktop", "app.tsx", true);
  await sourceAndDist(fixture, "services", "runner", "main.ts", false);
  const result = fixture.run();
  assert.match(result.stderr, /stale dist\/ .*packages\/model, apps\/desktop/u);
  assert.doesNotMatch(result.stderr, /services\/runner/u);
  await fixture.retained();
});

test("newer test and fixture sources leave a matching runtime build eligible for packaging", async t => {
  const fixture = await stage(t);
  await sourceAndDist(fixture, "packages", "model", "client.st.test.ts", true);
  await sourceAndDist(fixture, "services", "api", "model.fixture.ts", true);
  const result = fixture.run(hostLayout, { SD_PACKAGE_BACKEND: "jiuwenswarm" });
  assert.match(result.stdout, /stale-dist gate passed/u);
  assert.match(result.stdout, /jw venv preflight skipped/u);
  assert.match(result.stderr, /deploy path contains shell metacharacters/u);
  await fixture.built();
});

test("an installed distribution mismatch is discovered through real venv metadata before staging output", async t => {
  const fixture = await stage(t);
  await provisionPython(fixture, [["Owned_Scientific.Analysis", "1.4.0"]]);
  await put(join(fixture.data, lockRelative), pin("owned-scientific-analysis", "1.5.0"));
  const result = fixture.run(hostLayout, { SD_PACKAGE_BACKEND: "jiuwenswarm" });
  assert.match(result.stderr, /owned-scientific-analysis 1\.4\.0 \(uv\.lock requires 1\.5\.0\)/u);
  assert.match(result.stderr, /jiuwenswarm\.mjs setup/u);
  await fixture.retained();
});

test("a real installed version matching an alternate lock pin and missing optional packages clears the packaging gate", async t => {
  const fixture = await stage(t);
  await provisionPython(fixture, [["Owned-Matrix", "2.4.5"]]);
  await put(join(fixture.data, lockRelative), [
    pin("owned-matrix", "2.4.5"), pin("owned-matrix", "3.0.0"), pin("owned-optional", "1.0.0"),
  ].join("\n"));
  const result = fixture.run(hostLayout, { SD_PACKAGE_BACKEND: "jiuwenswarm" });
  assert.match(result.stdout, /jw venv matches the swarm patch set/u);
  assert.match(result.stderr, /deploy path contains shell metacharacters/u);
  await fixture.built();
});

test("an existing but unusable Python executable reports the snapshot failure and preserves existing output", async t => {
  const fixture = await stage(t);
  const executable = join(fixture.data, venvRelative, windows ? "Scripts" : "bin", windows ? "python.exe" : "python");
  await mkdir(executable, { recursive: true });
  await put(join(fixture.data, lockRelative), pin("owned-fallback", "1.0.0"));
  const result = fixture.run(hostLayout, { SD_PACKAGE_BACKEND: "jiuwenswarm" });
  assert.match(result.stderr, /cannot list the installed distributions/u);
  assert.match(result.stderr, /jiuwenswarm\.mjs setup/u);
  assert.doesNotMatch(result.stdout, /deploying prod closure/u);
  await fixture.retained();
});

test("every scripts/lib module imported by the packaged stack launcher is staged by assemble-backend", async () => {
  const launcher = await readFile(repositoryPath("scripts/start-stack.mjs"), "utf8");
  const assembler = await readFile(repositoryPath("application/scripts/assemble-backend.mjs"), "utf8");
  const imports = [...launcher.matchAll(/from\s+["']\.\/lib\/([^"']+)["']/gu)].map(m => m[1]);
  assert.ok(imports.includes("stack-lockfile-mutex.mjs"), "the lock mutex import disappeared from the launcher");
  for (const name of imports) {
    // The staged backend resolves scripts/start-stack.mjs -> scripts/lib/<name>;
    // a module missing from copySet crashes the packaged app at module load.
    assert.ok(
      assembler.includes(`src: join(repo, "scripts", "lib", "${name}")`),
      `scripts/lib/${name} is imported by start-stack.mjs but not copied into the packaged backend`,
    );
  }
});
