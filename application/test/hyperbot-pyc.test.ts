// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  collectWorkerPycStats,
  formatWorkerPycStats,
  parseWorkerPycDetail,
  precompileWorkerBytecode,
  removeExcludedWorkerBytecode,
  workerCompilePlan,
  workerPycVerdict,
  WORKER_COMPILE_PREFIX,
  WORKER_OPTIONAL_BYTECODE_EXCLUDE,
  WORKER_WINDOWS_BYTECODE_EXCLUDE,
} from "../scripts/lib/hyperbot-pyc.mjs";
import {
  formatWorkerStage,
  hyperbotStartupExitMessage,
  hyperbotStartupTimeoutMessage,
  parseWorkerStageLine,
  startBundledHyperbot,
} from "../../scripts/lib/hyperbot-desktop.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function writeFixture(rootDir: string, relativePath: string, content = "x = 1\n") {
  const full = join(rootDir, ...relativePath.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function bundledNodeExecutable(home: string, platform: NodeJS.Platform = process.platform) {
  return join(home, "bin", platform === "win32" ? "node.exe" : "node");
}

async function writeBundledNodeFixture(home: string, platform: NodeJS.Platform = process.platform) {
  const executable = bundledNodeExecutable(home, platform);
  await mkdir(dirname(executable), { recursive: true });
  if (platform === "win32") {
    await copyFile(process.execPath, executable);
    return executable;
  }
  try {
    await symlink(process.execPath, executable, "file");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A Windows host without symlink privilege rejects the POSIX fixture link
    // with EPERM; a regular copy still satisfies the fixture's path assertion.
    if (code !== "EPERM" && code !== "EACCES" && code !== "ENOSYS" && code !== "ENOTSUP") throw error;
    await copyFile(process.execPath, executable);
  }
  return executable;
}

test("worker pyc statistics classify startup and optional dependency packages", () => {
  const temp = mkdtempSync(join(tmpdir(), "sd-hyperbot-pyc-"));
  try {
    writeFixture(temp, "worker.py");
    writeFixture(temp, "lib/sitecustomize.py");
    writeFixture(temp, "lib/__pycache__/sitecustomize.cpython-312.pyc");
    for (let i = 0; i < 10; i += 1) {
      writeFixture(temp, `lib/openjiuwen/m${i}.py`);
      writeFixture(temp, `lib/openjiuwen/__pycache__/m${i}.cpython-312.pyc`);
    }
    writeFixture(temp, "lib/openai/__init__.py");
    writeFixture(temp, "lib/openai/__pycache__/__init__.cpython-312.pyc");
    writeFixture(temp, "lib/anthropic/__init__.py");
    writeFixture(temp, "lib/transformers/__init__.py");

    const stats = collectWorkerPycStats(temp);
    assert.equal(stats.py, 15);
    assert.equal(stats.pyc, 12);
    assert.deepEqual(stats.packages.openai, { py: 1, pyc: 1 });
    assert.deepEqual(stats.packages.anthropic, { py: 1, pyc: 0 });

    const verdict = workerPycVerdict(stats);
    assert.equal(verdict.ok, true, "optional uncompiled packages are excluded from the startup surface");
    assert.equal(verdict.startup.py, 13);
    assert.equal(verdict.startup.pyc, 12);
    assert.match(formatWorkerPycStats(stats, verdict), /openai 1\/1 \(100\.0%\).*optional anthropic 0\/1/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("worker pyc verdict rejects an uncompiled openai startup dependency", () => {
  const temp = mkdtempSync(join(tmpdir(), "sd-hyperbot-pyc-"));
  try {
    // Windows package before the optimisation: openai is excluded on purpose.
    writeFixture(temp, "worker.py");
    writeFixture(temp, "lib/__pycache__/worker.cpython-312.pyc");
    writeFixture(temp, "lib/openjiuwen/a.py");
    writeFixture(temp, "lib/openjiuwen/__pycache__/a.cpython-312.pyc");
    for (let i = 0; i < 8; i += 1) {
      writeFixture(temp, `lib/openai/m${i}.py`);
    }
    writeFixture(temp, "lib/anthropic/__init__.py");
    writeFixture(temp, "lib/transformers/__init__.py");

    const stats = collectWorkerPycStats(temp);
    const verdict = workerPycVerdict(stats);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /startup dependencies|openai/);

    // Precompile openai: the startup surface clears the shared ratio and the
    // optional packages stay excluded on Windows.
    for (let i = 0; i < 8; i += 1) {
      writeFixture(temp, `lib/openai/__pycache__/m${i}.cpython-312.pyc`);
    }
    const fixed = workerPycVerdict(collectWorkerPycStats(temp));
    assert.equal(fixed.ok, true, fixed.reason);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("worker pyc verdict refuses an empty tree and a missing openai package", () => {
  const empty = workerPycVerdict({ py: 0, pyc: 0, packages: {} });
  assert.equal(empty.ok, false);
  assert.match(empty.reason, /0 \.py files/);
  const missing = workerPycVerdict({
    py: 2, pyc: 2,
    packages: { openjiuwen: { py: 2, pyc: 2 } },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /openai/);
});

function compileFixtureBytecode(rootDir: string, exclude?: RegExp) {
  const stack = [rootDir];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".py")) continue;
      if (exclude?.test(full)) continue;
      const cacheDir = join(dir, "__pycache__");
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(join(cacheDir, `${entry.name.slice(0, -3)}.cpython-312.pyc`), "");
    }
  }
}

function pythonForCompileallProbe(): string | undefined {
  for (const candidate of [process.env.PYTHON, process.env.PYTHON3, "python3", "python"]) {
    if (!candidate) continue;
    const probe = spawnSync(candidate, ["-c", "import sys; print(sys.version_info[0] * 100 + sys.version_info[1])"], {
      encoding: "utf8",
    });
    if (probe.status === 0 && Number(probe.stdout.trim()) >= 308) return candidate;
  }
  return undefined;
}

test("worker compile plan strips PYTHONPYCACHEPREFIX and only excludes unused optional packages", () => {
  const warnings: string[] = [];
  const plan = workerCompilePlan({
    workerRoot: "/payload/hyperbot/worker",
    python: "/payload/python/bin/python3",
    env: { ...process.env, PYTHONPYCACHEPREFIX: "/tmp/redirected-pyc" },
    warn: (line: string) => warnings.push(line),
  });
  assert.equal(plan.command, "/payload/python/bin/python3");
  assert.deepEqual(plan.args.slice(0, 4), ["-m", "compileall", "-q", "--invalidation-mode"]);
  assert.ok(plan.args.includes("checked-hash"));
  const index = plan.args.indexOf("-x");
  assert.ok(index >= 0);
  assert.equal(plan.args[index + 1], WORKER_OPTIONAL_BYTECODE_EXCLUDE);
  assert.equal(plan.args[plan.args.indexOf("-s") + 1], "/payload/hyperbot/worker");
  assert.equal(plan.args[plan.args.indexOf("-p") + 1], WORKER_COMPILE_PREFIX);
  assert.ok(plan.args.includes("-f"), "compileall must force a rewrite with normalized filenames");
  assert.equal(plan.args.at(-1), "/payload/hyperbot/worker");
  assert.equal(WORKER_WINDOWS_BYTECODE_EXCLUDE, WORKER_OPTIONAL_BYTECODE_EXCLUDE);
  assert.match(WORKER_OPTIONAL_BYTECODE_EXCLUDE, /anthropic\|transformers/);
  assert.match(WORKER_OPTIONAL_BYTECODE_EXCLUDE, /\(\?:lib\|site-packages\)/);
  assert.ok(!/openai/.test(WORKER_OPTIONAL_BYTECODE_EXCLUDE), "openai must be compiled");
  const optionalRe = new RegExp(WORKER_OPTIONAL_BYTECODE_EXCLUDE);
  assert.match("/payload/worker/site-packages/anthropic/__init__.py", optionalRe);
  assert.match("/payload/worker/site-packages/transformers/__init__.py", optionalRe);
  assert.match("C:\\payload\\worker\\lib\\anthropic\\__init__.py", optionalRe);
  assert.doesNotMatch("/payload/worker/site-packages/openai/__init__.py", optionalRe);
  assert.equal(plan.env.PYTHONPYCACHEPREFIX, undefined);
  assert.match(warnings.join("\n"), /PYTHONPYCACHEPREFIX/);

  const windowsPlan = workerCompilePlan({
    workerRoot: "C:/payload/worker",
    python: "C:/payload/python.exe",
    env: { ...process.env },
  });
  assert.ok(windowsPlan.args.includes("-x"));
  assert.equal(windowsPlan.args[windowsPlan.args.indexOf("-x") + 1], WORKER_OPTIONAL_BYTECODE_EXCLUDE);
  assert.equal(windowsPlan.args[windowsPlan.args.indexOf("-s") + 1], windowsPlan.args.at(-1));
  assert.equal(windowsPlan.args[windowsPlan.args.indexOf("-p") + 1], WORKER_COMPILE_PREFIX);
});

test("precompileWorkerBytecode compiles with the target interpreter and enforces the gate", () => {
  const temp = mkdtempSync(join(tmpdir(), "sd-hyperbot-precompile-"));
  try {
    writeFixture(temp, "worker/worker.py");
    writeFixture(temp, "worker/lib/sitecustomize.py");
    for (let i = 0; i < 10; i += 1) {
      writeFixture(temp, `worker/lib/openjiuwen/m${i}.py`);
      writeFixture(temp, `worker/lib/openai/m${i}.py`);
    }
    writeFixture(temp, "worker/lib/anthropic/__init__.py");
    writeFixture(temp, "worker/lib/transformers/__init__.py");
    writeFixture(temp, "worker/lib/anthropic/__pycache__/__init__.cpython-312.pyc", "stale");
    writeFixture(temp, "worker/lib/transformers/__pycache__/__init__.cpython-312.pyc", "stale");
    const workerRoot = join(temp, "worker");
    const logs: string[] = [];
    let seen: { command?: string; args?: string[]; env?: NodeJS.ProcessEnv } = {};
    const fakeExec = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      seen = { command, args, env: options.env };
      const excludeIndex = args.indexOf("-x");
      const exclude = excludeIndex >= 0 ? new RegExp(args[excludeIndex + 1]!) : undefined;
      compileFixtureBytecode(workerRoot, exclude);
    };

    const linux = precompileWorkerBytecode({
      workerRoot, python: "/target/python3", platform: "linux-x64",
      env: { ...process.env, PYTHONPYCACHEPREFIX: "/tmp/redirected-pyc" },
      execFileSyncImpl: fakeExec as typeof import("node:child_process").execFileSync,
      log: (line: string) => logs.push(line),
    });
    assert.equal(seen.command, "/target/python3");
    assert.equal(seen.env?.PYTHONPYCACHEPREFIX, undefined);
    assert.equal(linux.verdict.ok, true, linux.verdict.reason);
    assert.equal(linux.verdict.startup.pyc, linux.verdict.startup.py);
    assert.deepEqual(linux.stats.packages.anthropic, { py: 1, pyc: 0 });
    assert.deepEqual(linux.stats.packages.transformers, { py: 1, pyc: 0 });
    assert.match(logs.join("\n"), /removed 2 excluded optional \.pyc files/);
    assert.match(logs.join("\n"), /Worker bytecode check:.*openai 10\/10/);

    const windows = precompileWorkerBytecode({
      workerRoot, python: "C:/python.exe", platform: "win32-x64",
      execFileSyncImpl: fakeExec as typeof import("node:child_process").execFileSync,
      log: () => {},
    });
    assert.equal(windows.verdict.ok, true, windows.verdict.reason);
    assert.deepEqual(windows.stats.packages.anthropic, { py: 1, pyc: 0 });
    assert.deepEqual(windows.stats.packages.transformers, { py: 1, pyc: 0 });
    assert.deepEqual(windows.stats.packages.openai, { py: 10, pyc: 10 });

    const empty = mkdtempSync(join(tmpdir(), "sd-hyperbot-precompile-empty-"));
    try {
      writeFixture(empty, "worker.py");
      assert.throws(() => precompileWorkerBytecode({
        workerRoot: empty, python: "/target/python3", platform: "linux-x64",
        execFileSyncImpl: (() => {}) as typeof import("node:child_process").execFileSync,
        log: () => {},
      }), /Worker bytecode gate failed/);
      assert.throws(() => precompileWorkerBytecode({
        workerRoot: empty, python: "/target/python3", platform: "linux-x64",
        execFileSyncImpl: (() => {
          const error = new Error("exit 1") as Error & { stderr?: Buffer };
          error.stderr = Buffer.from("SyntaxError: bad file");
          throw error;
        }) as typeof import("node:child_process").execFileSync,
        log: () => {},
      }), /precompile failed.*SyntaxError: bad file/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("removeExcludedWorkerBytecode strips pre-existing optional bytecode in both layouts", () => {
  const temp = mkdtempSync(join(tmpdir(), "sd-hyperbot-clean-excluded-"));
  try {
    writeFixture(temp, "site-packages/openai/__init__.py");
    writeFixture(temp, "site-packages/openai/__pycache__/__init__.cpython-312.pyc", "keep");
    writeFixture(temp, "site-packages/anthropic/__init__.py");
    writeFixture(temp, "site-packages/anthropic/__pycache__/__init__.cpython-312.pyc", "12345");
    writeFixture(temp, "site-packages/anthropic/stray.pyc", "12");
    writeFixture(temp, "lib/transformers/__init__.py");
    writeFixture(temp, "lib/transformers/sub/__pycache__/m.cpython-312.pyc", "1234567");
    const result = removeExcludedWorkerBytecode(temp);
    assert.equal(result.files, 3);
    assert.equal(result.bytes, 14);
    assert.equal(result.directories, 2);
    assert.equal(existsSync(join(temp, "site-packages/anthropic/__init__.py")), true);
    assert.equal(existsSync(join(temp, "lib/transformers/__init__.py")), true);
    assert.equal(existsSync(join(temp, "site-packages/anthropic/__pycache__")), false);
    assert.equal(existsSync(join(temp, "site-packages/anthropic/stray.pyc")), false);
    assert.equal(existsSync(join(temp, "lib/transformers/sub/__pycache__")), false);
    assert.equal(existsSync(join(temp, "site-packages/openai/__pycache__/__init__.cpython-312.pyc")), true);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("precompileWorkerBytecode writes runtime-neutral co_filenames that hit after relocation", (t) => {
  const python = pythonForCompileallProbe();
  if (!python) {
    t.skip("no Python >= 3.8 available for compileall co_filename probe");
    return;
  }
  const temp = mkdtempSync(join(tmpdir(), "sd-hyperbot-cofilename-"));
  try {
    const stageWorker = join(temp, "build-stage", "bundle", "worker");
    writeFixture(stageWorker, "worker.py");
    writeFixture(stageWorker, "site-packages/openai/__init__.py", "");
    writeFixture(stageWorker, "site-packages/openai/m0.py", "def hello():\n    return 'hi'\n");
    writeFixture(stageWorker, "site-packages/openjiuwen/__init__.py", "");
    writeFixture(stageWorker, "site-packages/openjiuwen/a.py", "VALUE = 1\n");
    const compiled = precompileWorkerBytecode({ workerRoot: stageWorker, python, log: () => {} });
    assert.equal(compiled.verdict.ok, true, compiled.verdict.reason);

    const pycache = join(stageWorker, "site-packages", "openai", "__pycache__");
    const pycName = readdirSync(pycache).find((name) => name.startsWith("m0.") && name.endsWith(".pyc"));
    assert.ok(pycName, "precompile must create openai bytecode");
    const inspect = spawnSync(python, ["-c", [
      "import json, marshal, pathlib, sys, types",
      "data = pathlib.Path(sys.argv[1]).read_bytes()",
      "code = marshal.loads(data[16:])",
      "names = []",
      "def walk(c):",
      "    names.append(c.co_filename)",
      "    for value in c.co_consts:",
      "        if isinstance(value, types.CodeType): walk(value)",
      "walk(code)",
      "print(json.dumps({'names': names, 'flags': int.from_bytes(data[4:8], 'little')}))",
    ].join("\n"), join(pycache, pycName!)], { encoding: "utf8" });
    assert.equal(inspect.status, 0, inspect.stderr);
    const info = JSON.parse(inspect.stdout) as { names: string[]; flags: number };
    assert.ok(info.names.length > 0);
    for (const name of info.names) {
      assert.equal(name.replaceAll("\\", "/"), "hyperbot/worker/site-packages/openai/m0.py");
      assert.ok(!name.includes("build-stage") && !name.includes(temp), `co_filename leaked build path: ${name}`);
    }
    assert.equal(info.flags & 3, 3, "bytecode must use checked-hash invalidation");

    const installedWorker = join(temp, "installed", "hyperbot", "worker");
    mkdirSync(dirname(installedWorker), { recursive: true });
    renameSync(stageWorker, installedWorker);
    const sitePackages = join(installedWorker, "site-packages");
    const imported = spawnSync(python, ["-c", [
      "import json, sys",
      "compiled = []",
      "def audit(event, args):",
      "    if event == 'compile' and str(args[1]).startswith(sys.argv[2]): compiled.append(str(args[1]))",
      "sys.addaudithook(audit)",
      "sys.path.insert(0, sys.argv[1])",
      "import openai.m0 as mod",
      "print(json.dumps({'filename': mod.hello.__code__.co_filename, 'cached': mod.__spec__.cached, 'compiled': compiled}))",
    ].join("\n"), sitePackages, sitePackages], {
      encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1" },
    });
    assert.equal(imported.status, 0, imported.stderr);
    const loaded = JSON.parse(imported.stdout) as { filename: string; cached: string; compiled: string[] };
    assert.deepEqual(loaded.compiled, [], "relocated checked-hash pyc must load without compiling source");
    assert.equal(loaded.filename.replaceAll("\\", "/"), join(installedWorker, "site-packages", "openai", "m0.py").replaceAll("\\", "/"));
    assert.match(loaded.cached.replaceAll("\\", "/"), /installed\/hyperbot\/worker\/site-packages\/openai\/__pycache__/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("worker imports stage parses opt-in bytecode hit/miss stats", () => {
  const stage = parseWorkerStageLine(
    "[SD-PERF] stack hyperbot-worker-imports +3144ms deps=3583 pyc_hits=3583 pyc_misses=0 openai_modules=626 openai_hits=626 openai_misses=0",
  );
  assert.deepEqual(stage, {
    event: "hyperbot-worker-imports",
    offsetMs: 3144,
    detail: "deps=3583 pyc_hits=3583 pyc_misses=0 openai_modules=626 openai_hits=626 openai_misses=0",
  });
  assert.deepEqual(parseWorkerPycDetail(stage!.detail), {
    deps: 3583, pycHits: 3583, pycMisses: 0, openaiModules: 626, openaiHits: 626, openaiMisses: 0,
  });
  assert.equal(parseWorkerPycDetail("deps=1"), null);
  assert.equal(parseWorkerStageLine("Hyperbot worker listening at http://127.0.0.1:1234"), null);
});

test("startup errors name the last Worker stage", () => {
  const stage = { event: "hyperbot-worker-imports", offsetMs: 3719, detail: "deps=3583 pyc_hits=2957 pyc_misses=626" };
  assert.match(formatWorkerStage(stage), /hyperbot-worker-imports \+3719ms/);
  assert.match(hyperbotStartupTimeoutMessage(90, stage), /90 seconds.*last worker stage: hyperbot-worker-imports \+3719ms/);
  assert.match(hyperbotStartupExitMessage(1, stage), /exited during startup \(1\).*last worker stage: hyperbot-worker-imports \+3719ms/);
  assert.match(hyperbotStartupTimeoutMessage(90, null), /none observed/);
});

test("packaging wiring applies the Worker timing patch and gates Worker bytecode", () => {
  const bundle = readFileSync(join(root, "application/scripts/lib/bundle-hyperbot.mjs"), "utf8");
  assert.match(bundle, /worker-timing\.patch/);
  assert.match(bundle, /apply", "--whitespace=error", WORKER_TIMING_PATCH/);
  assert.match(bundle, /\.update\(await readFile\(WORKER_TIMING_PATCH\)\)/);

  const patch = readFileSync(join(root, "vendor/hyperbot/worker-timing.patch"), "utf8");
  for (const stage of ["boot", "imports", "runtime-init", "listen"]) {
    assert.match(patch, new RegExp(`_worker_stage\\("${stage}"`), `missing stage ${stage}`);
  }
  assert.match(patch, /\[SD-PERF\] stack hyperbot-worker-\{stage\}/);
  assert.match(patch, /HYPERBOT_WORKER_IMPORTTIME/);
  assert.match(patch, /HYPERBOT_WORKER_PYC_REPORT/);
  assert.ok(!patch.includes('-        print(f"Hyperbot worker listening'), "readiness line must stay unchanged");

  const assemble = readFileSync(join(root, "application/scripts/assemble-backend.mjs"), "utf8");
  const exclude = /String\.raw`\[\/\\\\\]worker\[\/\\\\\]lib\[\/\\\\\]\(\?:([^)]+)\)/.exec(assemble);
  assert.ok(exclude, "Windows Worker compile exclusion not found");
  assert.equal(exclude![1], "anthropic|transformers", "openai must be precompiled on Windows");
  assert.match(assemble, /Hyperbot Worker bytecode check:/);
  assert.match(assemble, /workerPycVerdict\(stats\)/);

  const verify = readFileSync(join(root, "application/scripts/verify-packaged-hyperbot.mjs"), "utf8");
  assert.match(verify, /workerPycVerdict\(workerPyc\)/);
  assert.match(verify, /HYPERBOT_WORKER_PYC_REPORT = "1"/);
  assert.match(verify, /detail\.openaiMisses, 0/);
  assert.match(verify, /detail\.pycMisses, 0/);

  const bundlePayload = readFileSync(join(root, "scripts/binary-release/bundle-payload-hyperbot.mjs"), "utf8");
  assert.match(bundlePayload, /precompileWorker: true/);
  assert.match(bundlePayload, /workerPycVerdict\(workerPyc\)/);
  const bundleLib = readFileSync(join(root, "application/scripts/lib/bundle-hyperbot.mjs"), "utf8");
  assert.match(bundleLib, /precompileWorkerBytecode\(/);
  assert.match(bundleLib, /platform\.startsWith\("linux-"\)/);
  assert.match(bundleLib, /precompileWorker: compileWorker/);
  assert.match(bundleLib, /HYPERBOT_PYC_HELPER = fileURLToPath\(new URL\("\.\/hyperbot-pyc\.mjs"/);
  assert.match(bundleLib, /PYC_BUDGET_HELPER = fileURLToPath\(new URL\("\.\/pyc-budget\.mjs"/);
  assert.match(bundleLib, /\.update\(await readFile\(HYPERBOT_PYC_HELPER\)\)/);
  assert.match(bundleLib, /\.update\(await readFile\(PYC_BUDGET_HELPER\)\)/);
  assert.match(bundleLib, /UV_COMPILE_BYTECODE: "0"/);
  assert.match(bundleLib, /const workerInstallEnv = workerUvInstallEnv\(process\.env\)/);
  assert.equal((bundleLib.match(/run\("uv", hyperbotPipInstallArgs\(/g) ?? []).length, 2);
  assert.equal((bundleLib.match(/\}\), \{ env: workerInstallEnv \}\);/g) ?? []).length, 2);
  assert.match(bundleLib, /specs: \["-r", join\(worker, "requirements\.txt"\)\]/);
  assert.match(bundleLib, /specs: \["socksio==1\.0\.0"\]/);
  assert.match(bundleLib, /removeExcludedWorkerBytecode\(worker\)/);
  assert.match(assemble, /workerCompileOptions/);
  assert.match(assemble, /path: workerCompile\.root, extra: workerCompile\.args/);
  assert.match(readFileSync(join(root, "scripts/binary-release/build-payload.sh"), "utf8"),
    /bundle-payload-hyperbot\.mjs/);
  assert.match(readFileSync(join(root, "Dockerfile"), "utf8"),
    /node scripts\/binary-release\/bundle-payload-hyperbot\.mjs/);
});

test("desktop launcher fixture creates the platform-specific node executable", async () => {
  const temp = await mkdtemp(join(tmpdir(), "sd-hyperbot-desktop-node-"));
  try {
    const winHome = join(temp, "win32");
    const posixHome = join(temp, "posix");
    const winNode = await writeBundledNodeFixture(winHome, "win32");
    const posixNode = await writeBundledNodeFixture(posixHome, "linux");
    assert.equal(winNode, join(winHome, "bin", "node.exe"));
    assert.equal(posixNode, join(posixHome, "bin", "node"));
    assert.ok(existsSync(winNode), "win32 fixture must provide bin/node.exe");
    assert.ok(existsSync(posixNode), "POSIX fixture must provide bin/node");
    assert.ok(!existsSync(join(winHome, "bin", "node")), "win32 fixture must not create extensionless bin/node");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("desktop launcher tracks Worker stages and includes them in early-exit errors", async () => {
  const temp = await mkdtemp(join(tmpdir(), "sd-hyperbot-desktop-"));
  try {
    const home = join(temp, "hyperbot");
    const server = join(home, "server");
    const dataDir = join(temp, "data");
    const bindingFile = join(dataDir, "hyperbot", "binding.json");
    const binding = {
      appId: "app", userId: "user", botId: "bot", token: "token", gatewayToken: "gateway", ownerToken: "owner",
      bindingFile, database: join(dataDir, "hyperbot", "hyperbot.sqlite"),
    };
    await mkdir(join(server, "dist"), { recursive: true });
    await mkdir(join(server, "node_modules", "@hyperbot", "persistence"), { recursive: true });
    await mkdir(join(dataDir, "hyperbot"), { recursive: true });
    const bundledNode = await writeBundledNodeFixture(home);
    assert.ok(existsSync(bundledNode), `bundled launcher fixture missing ${bundledNode}`);
    await writeFile(bindingFile, JSON.stringify(binding));
    await writeFile(join(server, "package.json"), JSON.stringify({ name: "@hyperbot/server", type: "module" }));
    await writeFile(join(server, "node_modules", "@hyperbot", "persistence", "package.json"),
      JSON.stringify({ name: "@hyperbot/persistence", type: "module", main: "index.js" }));
    await writeFile(join(server, "node_modules", "@hyperbot", "persistence", "index.js"),
      "export class Store { setBotTool() {} setMemoryCapture() {} close() {} }\n");
    const options = { home, repositoryRoot: temp, directory: join(dataDir, "hyperbot"), python: "python3", publicPort: 8765 };

    await writeFile(join(server, "dist", "headless.js"), [
      'console.log("[SD-PERF] stack hyperbot-worker-boot +0ms");',
      'console.log("[SD-PERF] stack hyperbot-worker-imports +2100ms deps=10 pyc_hits=10 pyc_misses=0 openai_modules=2 openai_hits=2 openai_misses=0");',
      'console.log("[SD-PERF] stack hyperbot-worker-runtime-init +2101ms");',
      'console.log("[SD-PERF] stack hyperbot-worker-listen +2102ms");',
      'console.log("Hyperbot worker listening at http://127.0.0.1:12345");',
      'console.log("Hyperbot API listening at http://127.0.0.1:12346");',
      'setInterval(() => {}, 1000);',
      "",
    ].join("\n"));
    const runtime = await startBundledHyperbot(options);
    try {
      const env = await runtime.ready;
      assert.equal(env.SCIENCE_AGENT_HYPERBOT_CONNECTION_MANAGED, "1");
      assert.deepEqual(runtime.workerStages.map((stage) => stage.event), [
        "hyperbot-worker-boot", "hyperbot-worker-imports", "hyperbot-worker-runtime-init", "hyperbot-worker-listen",
      ]);
    } finally {
      runtime.child.kill("SIGKILL");
      await runtime.exited;
    }

    await writeFile(join(server, "dist", "headless.js"),
      'console.log("[SD-PERF] stack hyperbot-worker-boot +0ms"); process.exit(1);\n');
    const failed = await startBundledHyperbot(options);
    await assert.rejects(failed.ready,
      /exited during startup \(1\).*last worker stage: hyperbot-worker-boot \+0ms/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
