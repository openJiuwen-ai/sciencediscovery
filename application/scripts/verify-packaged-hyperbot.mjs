// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { killTree } from "../../scripts/lib/stack-platform.mjs";
import {
  collectWorkerPycStats,
  formatWorkerPycStats,
  parseWorkerPycDetail,
  workerPycVerdict,
} from "./lib/hyperbot-pyc.mjs";

const [resourcesPath] = process.argv.slice(2);
assert.ok(resourcesPath, "Usage: verify-packaged-hyperbot.mjs <installed resources directory|linux payload root>");
const root = resolve(resourcesPath);

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    throw error;
  }
}

// Desktop installers: <resources>/backend/{hyperbot,scripts/lib/...}
// Linux binary extract: <payload>/{hyperbot,app/config/hyperbot/...}
const desktopBackend = join(root, "backend");
const linuxHome = join(root, "hyperbot");
const isLinuxPayload = await exists(join(linuxHome, "bin", "node"));
const isDesktop = await exists(join(desktopBackend, "hyperbot", "bin", process.platform === "win32" ? "node.exe" : "node"));
assert.ok(isLinuxPayload || isDesktop, "Neither a desktop resources tree nor a Linux Hyperbot payload was found");

let startBundledHyperbot;
let home;
let repositoryRoot;
let python;
if (isLinuxPayload) {
  home = linuxHome;
  repositoryRoot = join(root, "app");
  python = join(root, "python", "bin", "python3");
  ({ startBundledHyperbot } = await import(pathToFileURL(join(home, "scripts", "hyperbot-desktop.mjs")).href));
  for (const relative of [
    "bin/node",
    "server/dist/headless.js",
    "worker/worker.py",
    "worker/site-packages",
    "scripts/hyperbot-identity.mjs",
    "revision",
  ]) {
    assert.ok(await exists(join(home, relative)), `Linux Hyperbot payload missing ${relative}`);
  }
  assert.ok(await exists(join(repositoryRoot, "config", "hyperbot", "profile.json")));
} else {
  home = join(desktopBackend, "hyperbot");
  repositoryRoot = desktopBackend;
  python = join(root, "python", ...(process.platform === "win32" ? ["python.exe"] : ["bin", "python3"]));
  ({ startBundledHyperbot } = await import(pathToFileURL(join(desktopBackend, "scripts", "lib", "hyperbot-desktop.mjs")).href));
}

// Static bytecode check on the installed Worker dependency tree. The Worker
// runs with PYTHONDONTWRITEBYTECODE=1, so an uncompiled startup dependency is
// compiled from source on every launch. This catches a package that shipped
// without openai's bytecode (the Windows precompile exclusion removed here).
const workerPyc = collectWorkerPycStats(join(home, "worker"));
const workerVerdict = workerPycVerdict(workerPyc);
console.log(`Hyperbot Worker bytecode: ${formatWorkerPycStats(workerPyc, workerVerdict)}`);
assert.ok(workerVerdict.ok, `Installed Hyperbot Worker bytecode coverage failed: ${workerVerdict.reason}`);

const directory = await mkdtemp(join(tmpdir(), "sd-hyperbot-smoke-"));
const previousPycReport = process.env.HYPERBOT_WORKER_PYC_REPORT;

let botId;
try {
  // The runtime hit/miss report is opt-in because its audit hook costs time;
  // enable it only for this verification launch.
  process.env.HYPERBOT_WORKER_PYC_REPORT = "1";
  // The headless launcher waits for the real Python Worker before opening its
  // HTTP port. Restart the installed service to verify the binding survives.
  for (let launch = 0; launch < 2; launch += 1) {
    const service = await startBundledHyperbot({ home, repositoryRoot,
      directory, python, publicPort: 1 });
    try {
      const env = await service.ready;
      const stages = service.workerStages ?? [];
      const stageNames = stages.map((stage) => stage.event);
      for (const expected of ["hyperbot-worker-boot", "hyperbot-worker-imports", "hyperbot-worker-runtime-init", "hyperbot-worker-listen"]) {
        assert.ok(stageNames.includes(expected), `Installed Worker did not report ${expected}: ${stageNames.join(", ")}`);
      }
      const imports = stages.find((stage) => stage.event === "hyperbot-worker-imports");
      const detail = parseWorkerPycDetail(imports?.detail ?? "");
      assert.ok(detail, `Installed Worker imports stage lacks pyc statistics: ${imports?.detail ?? "<missing>"}`);
      assert.ok(detail.deps > 0 && detail.pycHits > 0, "Installed Worker imported no bytecode-backed dependencies");
      assert.equal(detail.pycMisses, 0,
        `Installed Worker compiled ${detail.pycMisses} startup dependencies from source instead of using .pyc`);
      assert.ok(detail.openaiModules > 0, "Installed Worker did not import openai during startup");
      assert.equal(detail.openaiMisses, 0,
        `Installed Worker compiled ${detail.openaiMisses} openai modules from source instead of using .pyc`);
      botId ??= env.SCIENCE_AGENT_HYPERBOT_BOT_ID;
      assert.equal(env.SCIENCE_AGENT_HYPERBOT_BOT_ID, botId, "Bundled Hyperbot must reuse the installed Bot binding");
      const url = new URL(`/v1/bots/${encodeURIComponent(botId)}`, env.SCIENCE_AGENT_HYPERBOT_URL);
      const response = await fetch(url, { headers: { authorization: `Bearer ${env.SCIENCE_AGENT_HYPERBOT_TOKEN}` },
        signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 200, "Installed Hyperbot rejected its application credential");
      assert.equal((await response.json()).id, botId);
      // The Worker can advertise its port just before a startup exception.
      // Keep the real installed service alive past that window (#2253).
      await Promise.race([
        service.exited.then((status) => { throw new Error(`Installed Hyperbot exited after readiness (${status})`); }),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
    } finally {
      killTree(service.child);
      const timeout = AbortSignal.timeout(30_000);
      await Promise.race([service.exited, new Promise((_, reject) => {
        timeout.addEventListener("abort", () => reject(new Error("Installed Hyperbot did not stop")), { once: true });
      })]);
    }
  }
  console.log(isLinuxPayload
    ? "Linux payload Hyperbot Headless and Python Worker started twice and reused the Bot binding."
    : "Installed Hyperbot Headless and Python Worker started twice and reused the Bot binding.");
} finally {
  if (previousPycReport === undefined) delete process.env.HYPERBOT_WORKER_PYC_REPORT;
  else process.env.HYPERBOT_WORKER_PYC_REPORT = previousPycReport;
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
}
