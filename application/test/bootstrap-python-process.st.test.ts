// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { TestContext } from "node:test";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:windows", "arch:amd64", "arch:arm64", "model:none"] });
const execute = promisify(execFile);
const bootstrapModule = new URL("../src/bootstrap.ts", import.meta.url).href;
const worker = `
  const { bootstrapPackaged, packagedPaths, packagedEnv } = await import(process.argv[1]);
  const paths = packagedPaths(process.argv[2]), data = process.argv[3], logs = [];
  const result = await bootstrapPackaged(paths, data, line => logs.push(line));
  console.log(JSON.stringify({ result, logs, env: packagedEnv(paths, data) }));
`;
type Report = { result: { unpacked: boolean }; logs: string[]; env: Record<string, string> };

/** These process tests cover the shell's frozen payload contract, not the
 * Python freezer. Real Node executables stand in for the two onedir launchers;
 * every staged byte is pinned in a nonempty manifest. No venv or fake manifest
 * bypass is used. Python/sidecar behavior belongs to the frozen runtime suite. */
async function prepare(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sd-frozen-process-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const resources = join(root, "安装 resources"), data = join(root, "研究 data");
  const roots = [
    ["sd-services", join("envs-template", "frozen", "sd-services", "sd-services"), "sd-services.exe"],
    ["jw", join("backend", "jw", "frozen", "sd-jw", "sd-jw"), "sd-jw.exe"],
  ] as const;
  const files: { path: string; size: number; sha256: string }[] = [];
  const onedirs: Record<string, { fileCount: number; totalBytes: number }> = {};
  for (const [key, rel, exe] of roots) {
    const directory = join(resources, rel);
    await mkdir(directory, { recursive: true });
    await copyFile(process.execPath, join(directory, exe));
    await writeFile(join(directory, "owned-data.json"), '{"value":"owned calibrated α"}');
    let totalBytes = 0;
    for (const name of [exe, "owned-data.json"]) {
      const bytes = await readFile(join(directory, name));
      files.push({ path: `${key}/${name}`, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      totalBytes += bytes.length;
    }
    onedirs[key] = { fileCount: 2, totalBytes };
  }
  await writeFile(join(resources, "frozen-manifest.json"), JSON.stringify({ schemaVersion: 1, onedirs, files }));
  await writeFile(join(resources, "version.json"), JSON.stringify({ commit: "owned-process-fixture", builtAt: "2026-12-13T00:00:00Z" }));
  return { root, resources, data };
}
type Fixture = Awaited<ReturnType<typeof prepare>>;
const services = (f: Fixture) => join(f.resources, "envs-template", "frozen", "sd-services", "sd-services", "sd-services.exe");
const jw = (f: Fixture) => join(f.resources, "backend", "jw", "frozen", "sd-jw", "sd-jw", "sd-jw.exe");
async function boot(f: Fixture, inPlace = true): Promise<Report> {
  const { stdout } = await execute(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", worker, bootstrapModule, f.resources, f.data], {
    windowsHide: true, timeout: 90_000, maxBuffer: 2_000_000,
    env: { ...process.env, SCIENCE_AGENT_IN_PLACE_ENVS: inPlace ? "1" : "0" },
  });
  return JSON.parse(stdout);
}
async function launch(program: string, cwd: string) {
  const { stdout } = await execute(program, ["-e", `console.log(JSON.stringify({ executable:process.execPath, value:require('node:fs').readFileSync(require('node:path').join(require('node:path').dirname(process.execPath),'owned-data.json'),'utf8') }))`], { cwd, windowsHide: true, timeout: 30_000 });
  return JSON.parse(stdout) as { executable: string; value: string };
}

test("verified frozen services launch from Unicode install and data paths without a retired venv", async t => {
  const f = await prepare(t), report = await boot(f);
  assert.equal(report.env.SCIENCE_AGENT_SD_SERVICES_EXE, services(f));
  assert.equal(report.env.SCIENCE_AGENT_PAPER_PYTHON_PATH, services(f));
  assert.equal((await launch(report.env.SCIENCE_AGENT_SD_SERVICES_EXE, f.data)).value, '{"value":"owned calibrated α"}');
  assert.ok(report.logs.some(line => line.includes("frozen integrity: OK")), report.logs.join("\n"));
});

test("verified Swarm launches from its own frozen onedir", async t => {
  const f = await prepare(t), report = await boot(f);
  assert.equal(report.env.SD_JW_FROZEN_EXE, jw(f));
  assert.equal((await launch(report.env.SD_JW_FROZEN_EXE, f.data)).executable, jw(f));
});

test("copy-mode bootstrap still routes services to the installed frozen payload", async t => {
  const f = await prepare(t), report = await boot(f, false);
  assert.equal(report.env.SCIENCE_AGENT_SD_SERVICES_EXE, services(f));
  assert.equal((await launch(report.env.SCIENCE_AGENT_SD_SERVICES_EXE, f.data)).executable, services(f));
});

test("a missing packaged manifest refuses bootstrap before a launcher can run", async t => {
  const f = await prepare(t);
  await rm(join(f.resources, "frozen-manifest.json"));
  await assert.rejects(boot(f), /integrity check FAILED: manifest/);
});

test("a missing frozen launcher refuses bootstrap instead of falling back to a venv", async t => {
  const f = await prepare(t);
  await rm(services(f));
  await assert.rejects(boot(f), /integrity check FAILED/);
});

test("same-size payload corruption is rejected by the manifest hash", async t => {
  const f = await prepare(t);
  const path = join(dirname(services(f)), "owned-data.json");
  const bytes = await readFile(path); bytes[0] ^= 1;
  await writeFile(path, bytes);
  await assert.rejects(boot(f), /integrity check FAILED/);
});

test("repairing the exact manifest-pinned bytes permits a subsequent real launch", async t => {
  const f = await prepare(t), path = join(dirname(jw(f)), "owned-data.json"), original = await readFile(path);
  await writeFile(path, "broken");
  await assert.rejects(boot(f), /integrity check FAILED/);
  await writeFile(path, original);
  const report = await boot(f);
  assert.equal((await launch(report.env.SD_JW_FROZEN_EXE, f.data)).value, original.toString());
});

test("relocating the installation updates both verified launcher paths", async t => {
  const f = await prepare(t); await boot(f);
  const old = f.resources;
  f.resources = join(f.root, "迁移后的 resources");
  await rename(old, f.resources);
  const report = await boot(f);
  for (const program of [report.env.SCIENCE_AGENT_SD_SERVICES_EXE, report.env.SD_JW_FROZEN_EXE]) {
    assert.ok(program.startsWith(f.resources));
    assert.equal((await launch(program, f.data)).executable, program);
  }
});
