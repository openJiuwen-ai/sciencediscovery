// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:windows", "arch:amd64", "arch:arm64", "model:none"] });
const execute = promisify(execFile);
const bootstrapModule = new URL("../src/bootstrap.ts", import.meta.url).href;
const worker = `
  const { bootstrapPackaged, packagedPaths, packagedEnv } = await import(process.argv[1]);
  const resources = process.argv[2], data = process.argv[3];
  const paths = packagedPaths(resources);
  const logs = [];
  const result = await bootstrapPackaged(paths, data, line => logs.push(line));
  console.log(JSON.stringify({ result, logs, env: packagedEnv(paths, data) }));
`;

function pythonEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("PYTHON")));
}

async function python(program: string, args: string[], cwd: string) {
  return execute(program, args, { cwd, env: pythonEnvironment(), timeout: 40_000, windowsHide: true });
}

type BootstrapReport = {
  result: { unpacked: boolean; jwFixed: boolean; precompiled: number };
  logs: string[];
  env: Record<string, string>;
};

async function prepare(t: TestContext, includeCaches = false) {
  const root = await mkdtemp(join(tmpdir(), "sd-native-python-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resources = join(root, "安装 resources");
  const bundled = join(resources, "python");
  const data = join(root, "研究 data");
  const template = join(resources, "envs-template", "sd-services");
  const swarm = join(resources, "backend", "jw", ".venv");
  const baseInfo = await python(process.env.SCIENCE_ST_WINDOWS_PYTHON || "python.exe", ["-c", [
    "import json,sys", "print(json.dumps({'base': sys.base_prefix, 'version': sys.version.split()[0]}))",
  ].join("; ")], root);
  const base = JSON.parse(baseInfo.stdout) as { base: string; version: string };
  await mkdir(bundled, { recursive: true });
  // The packaged rail refuses a payload without a manifest
  // (verifyFrozenPayload(..., { requireManifest: true }) in bootstrap.ts),
  // and every case here boots through that rail. This venv fixture ships no
  // frozen onedirs at all — resolveEntry only maps the `jw`/`services` roots
  // onto the frozen trees, which a venv payload never creates — so the
  // manifest that describes it verbatim is the empty one: schema version 1,
  // no onedirs, no files. A populated manifest would fail as `missing`.
  await writeFile(join(resources, "frozen-manifest.json"),
    `${JSON.stringify({ schemaVersion: 1, onedirs: {}, files: [] }, null, 2)}\n`);
  const files = await readdir(base.base, { withFileTypes: true });
  await Promise.all(files.filter(item => item.isFile() && /^(pythonw?\.exe|python3.*\.dll|vcruntime.*\.dll)$/iu.test(item.name))
    .map(item => copyFile(join(base.base, item.name), join(bundled, item.name))));
  await Promise.all(["Lib", "DLLs"].map(directory => cp(join(base.base, directory), join(bundled, directory), {
    recursive: true, filter: source => !["site-packages", "test", "tkinter", "idlelib"].includes(basename(source)),
  })));
  const basePython = join(bundled, "python.exe");
  for (const venv of [template, swarm]) {
    await python(basePython, ["-m", "venv", "--without-pip", venv], root);
    const config = join(venv, "pyvenv.cfg");
    const text = await readFile(config, "utf8");
    await writeFile(config, text.replace(/^home\s*=.*$/m, `home = ${join(root, "missing-build-python")}`)
      + `\nversion_info = ${base.version}\n`);
    // A builder trampoline is deliberately represented by an unlaunchable
    // executable carrying its marker. Bootstrap must replace the fixture with
    // the genuine bundled interpreter before a process can pass these checks.
    await writeFile(join(venv, "Scripts", "python.exe"), "uv trampoline fixture from an unavailable builder");
    const site = join(venv, "Lib", "site-packages");
    await writeFile(join(site, "owned_calibration.py"), 'VALUE = "owned calibrated α"\n');
  }
  if (includeCaches) {
    for (const venv of [template, swarm]) {
      const site = join(venv, "Lib", "site-packages");
      await python(basePython, ["-m", "compileall", "-q", "--invalidation-mode=checked-hash", site], root);
    }
  }
  return { root, resources, bundled, data, template, swarm, basePython, unpacked: join(data, "envs", "sd-services") };
}

async function boot(f: Awaited<ReturnType<typeof prepare>>, options: { inPlace?: boolean; cachePrefix?: string } = {}) {
  const env = {
    ...pythonEnvironment(), SCIENCE_AGENT_IN_PLACE_ENVS: options.inPlace ? "1" : "0",
    ...(options.cachePrefix ? { PYTHONPYCACHEPREFIX: options.cachePrefix } : {}),
  };
  const run = await execute(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", worker, bootstrapModule, f.resources, f.data],
    { env, timeout: 90_000, windowsHide: true, maxBuffer: 2_000_000 });
  return JSON.parse(run.stdout) as BootstrapReport;
}

const probe = "import json,sys,owned_calibration; print(json.dumps(dict(prefix=sys.prefix, base=sys.base_prefix, value=owned_calibration.VALUE, loaded=owned_calibration.__file__)))";
async function interpreter(venv: string, cwd: string) {
  return JSON.parse((await python(join(venv, "Scripts", "python.exe"), ["-I", "-c", probe], cwd)).stdout) as {
    prefix: string; base: string; value: string; loaded: string;
  };
}

test("the real copied sidecar interpreter starts against the bundled home from Unicode installation and data paths", async t => {
  const f = await prepare(t);
  const report = await boot(f);
  assert.equal(report.result.unpacked, true);
  assert.equal(report.env.SCIENCE_AGENT_PAPER_PYTHON_PATH, join(f.unpacked, "Scripts", "python.exe"));
  const result = await interpreter(f.unpacked, f.root);
  assert.equal(result.prefix, f.unpacked);
  assert.equal(result.base, f.bundled);
  assert.equal(result.value, "owned calibrated α");
  assert.equal(dirname(result.loaded), join(f.unpacked, "Lib", "site-packages"));
});

test("the in-place Windows environment launches a real interpreter while the profile stores only the unpack stamp", async t => {
  const f = await prepare(t);
  const report = await boot(f, { inPlace: true });
  assert.equal(report.env.SCIENCE_AGENT_ENVS_DIR, dirname(f.template));
  assert.equal((await interpreter(f.template, f.root)).base, f.bundled);
  assert.ok((await interpreter(f.template, f.root)).loaded.startsWith(f.template));
  await assert.rejects(access(f.unpacked), { code: "ENOENT" });
  assert.equal((await readdir(join(f.data, "envs"))).length, 1);
});

test("a real child process imports an editable sidecar from the installed backend after bootstrap rewrites its path", async t => {
  const f = await prepare(t);
  const editable = join(f.resources, "backend", "owned-dependency");
  await mkdir(editable, { recursive: true });
  await writeFile(join(editable, "owned_under_test.py"), "VALUE = 47\n");
  const name = "_editable_impl_owned.pth";
  await writeFile(join(f.template, "Lib", "site-packages", name), "@@SD_BACKEND_ROOT@@\\owned-dependency\n");
  await boot(f);
  const dest = join(f.unpacked, "Lib", "site-packages", name);
  assert.equal((await readFile(dest, "utf8")).trim(), editable);
  const program = join(f.unpacked, "Scripts", "python.exe");
  assert.equal((await python(program, ["-I", "-c", "from owned_under_test import VALUE; print(VALUE)"], f.root)).stdout.trim(), "47");
});

test("the in-place Swarm venv boots and loads its own Python modules even while the sidecar uses a copied environment", async t => {
  const f = await prepare(t);
  const report = await boot(f);
  assert.equal(report.env.JIUWENSWARM_SRC, dirname(f.swarm));
  assert.equal(report.env.JIUWENSWARM_HOME, join(f.data, "jiuwenswarm-home"));
  const result = await interpreter(f.swarm, f.root);
  assert.equal(result.prefix, f.swarm);
  assert.equal(result.base, f.bundled);
  assert.equal(result.loaded, join(f.swarm, "Lib", "site-packages", "owned_calibration.py"));
});

test("remedial compilation writes importable checked-hash bytecode beside the copied module despite an inherited cache redirect", async t => {
  const f = await prepare(t);
  const external = join(f.root, "ignored-user-cache");
  const report = await boot(f, { cachePrefix: external });
  assert.ok(report.result.precompiled >= 1, report.logs.join("\n"));
  await assert.rejects(access(external), { code: "ENOENT" });
  const source = join(f.unpacked, "Lib", "site-packages", "owned_calibration.py");
  const cache = join(dirname(source), "__pycache__");
  const [name] = (await readdir(cache)).filter(item => item.startsWith("owned_calibration."));
  assert.ok(name);
  const bytecode = join(cache, name);
  assert.equal((await readFile(bytecode)).readUInt32LE(4), 3);
  const date = new Date("2026-01-02T03:04:05Z");
  await utimes(source, date, date);
  const etag = (await stat(bytecode)).mtimeMs;
  assert.equal((await interpreter(f.unpacked, f.root)).value, "owned calibrated α");
  assert.equal((await stat(bytecode)).mtimeMs, etag);
});

test("the real bootstrapped interpreter reloads a same-size module edit with the original timestamp after copying its checked-hash cache", async t => {
  const f = await prepare(t, true);
  await boot(f);
  const initial = await interpreter(f.unpacked, f.root);
  assert.equal(initial.value, "owned calibrated α");
  const original = await stat(initial.loaded);
  await writeFile(initial.loaded, 'VALUE = "owned calibrated β"\n');
  await utimes(initial.loaded, original.atime, original.mtime);
  assert.equal((await stat(initial.loaded)).size, original.size);
  assert.equal((await interpreter(f.unpacked, f.root)).value, "owned calibrated β");
});

test("same-location repair replaces a saved trampoline and restores missing runtime libraries without removing user-side files", async t => {
  const f = await prepare(t, true);
  await boot(f);
  const scripts = join(f.unpacked, "Scripts");
  const exe = join(scripts, "python.exe");
  const dll = (await readdir(scripts)).find(name => /^python3\d+\.dll$/iu.test(name));
  assert.ok(dll);
  const marker = join(f.unpacked, "preserved-user-side-file.txt");
  await writeFile(marker, "keep this repair marker");
  await writeFile(exe, "uv trampoline legacy fixture");
  await rm(join(scripts, dll));
  const repaired = await boot(f);
  assert.equal(repaired.result.unpacked, false);
  assert.deepEqual(await readFile(exe), await readFile(f.basePython));
  assert.deepEqual(await readFile(join(scripts, dll)), await readFile(join(f.bundled, dll)));
  assert.equal(await readFile(marker, "utf8"), "keep this repair marker");
  assert.equal((await interpreter(f.unpacked, f.root)).base, f.bundled);
});

test("moving the installed resources forces a fresh copy whose real Python children no longer depend on the former location", async t => {
  const f = await prepare(t, true);
  await boot(f);
  const old = f.resources;
  f.resources = join(f.root, "new install resources");
  await rename(old, f.resources);
  const moved = await boot(f);
  assert.equal(moved.result.unpacked, true);
  await assert.rejects(access(old), { code: "ENOENT" });
  const result = await interpreter(f.unpacked, f.root);
  assert.equal(result.base, join(f.resources, "python"));
  assert.equal(result.value, "owned calibrated α");
  const newSwarm = join(f.resources, "backend", "jw", ".venv");
  assert.equal((await interpreter(newSwarm, f.root)).base, result.base);
});
