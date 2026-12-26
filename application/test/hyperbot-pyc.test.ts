// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  collectWorkerPycStats,
  formatWorkerPycStats,
  parseWorkerPycDetail,
  workerPycVerdict,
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
    await mkdir(join(home, "bin"), { recursive: true });
    await mkdir(join(server, "dist"), { recursive: true });
    await mkdir(join(server, "node_modules", "@hyperbot", "persistence"), { recursive: true });
    await mkdir(join(dataDir, "hyperbot"), { recursive: true });
    await symlink(process.execPath, join(home, "bin", "node"));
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
      await runtime.ready;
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
