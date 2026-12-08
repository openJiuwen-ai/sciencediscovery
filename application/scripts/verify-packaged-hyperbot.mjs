// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { killTree } from "../../scripts/lib/stack-platform.mjs";

const [resourcesPath] = process.argv.slice(2);
assert.ok(resourcesPath, "Usage: verify-packaged-hyperbot.mjs <installed resources directory>");
const resources = resolve(resourcesPath);
const backend = join(resources, "backend");
const { startBundledHyperbot } = await import(pathToFileURL(join(backend, "scripts", "lib", "hyperbot-desktop.mjs")).href);
const directory = await mkdtemp(join(tmpdir(), "sd-hyperbot-smoke-"));
const python = join(resources, "python", ...(process.platform === "win32" ? ["python.exe"] : ["bin", "python3"]));

let botId;
try {
  // The headless launcher waits for the real Python Worker before opening its
  // HTTP port. Restart the installed service to verify the binding survives.
  for (let launch = 0; launch < 2; launch += 1) {
    const service = await startBundledHyperbot({ home: join(backend, "hyperbot"), repositoryRoot: backend,
      directory, python, publicPort: 1 });
    try {
      const env = await service.ready;
      botId ??= env.SCIENCE_AGENT_HYPERBOT_BOT_ID;
      assert.equal(env.SCIENCE_AGENT_HYPERBOT_BOT_ID, botId, "Bundled Hyperbot must reuse the installed Bot binding");
      const url = new URL(`/v1/bots/${encodeURIComponent(botId)}`, env.SCIENCE_AGENT_HYPERBOT_URL);
      const response = await fetch(url, { headers: { authorization: `Bearer ${env.SCIENCE_AGENT_HYPERBOT_TOKEN}` },
        signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 200, "Installed Hyperbot rejected its application credential");
      assert.equal((await response.json()).id, botId);
    } finally {
      killTree(service.child);
      const timeout = AbortSignal.timeout(30_000);
      await Promise.race([service.exited, new Promise((_, reject) => {
        timeout.addEventListener("abort", () => reject(new Error("Installed Hyperbot did not stop")), { once: true });
      })]);
    }
  }
  console.log("Installed Hyperbot Headless and Python Worker started twice and reused the Bot binding.");
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
}
