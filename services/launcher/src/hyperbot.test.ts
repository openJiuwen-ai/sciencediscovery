// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bundledHyperbotAvailable, bundledHyperbotHome, handleHyperbotStartupFailure, startBundledHyperbot } from "./hyperbot.js";
import type { PayloadManifest } from "./payload-manifest.js";

function manifestWithHyperbot(home = "hyperbot"): PayloadManifest {
  return {
    formatVersion: 1,
    product: "sciencediscovery",
    version: "0.0.0",
    architecture: "x86_64",
    runtimeArchitecture: "x64",
    agentBackend: "hyperbot",
    hyperbot: { home },
    node: { version: "v22.19.0", path: "node/bin/node" },
    python: { version: "3.12.13", path: "python/bin/python3", sitePackages: "python/lib/python3.12/site-packages" },
    app: {
      root: "app",
      apiEntry: "app/services/api/dist/server.js",
      runnerEntry: "app/services/runner/dist/server.js",
      webDir: "app/apps/desktop/dist",
    },
  };
}

describe("bundled Hyperbot payload helpers", () => {
  test("reports the runtime home from the manifest", () => {
    assert.equal(bundledHyperbotHome("/payload", manifestWithHyperbot()), join("/payload", "hyperbot"));
    assert.equal(bundledHyperbotHome("/payload", { ...manifestWithHyperbot(), hyperbot: undefined }), undefined);
  });

  test("detects a complete embedded Hyperbot layout", async () => {
    const root = await mkdtemp(join(tmpdir(), "sd-hb-layout-"));
    try {
      const home = join(root, "hyperbot");
      await mkdir(join(home, "bin"), { recursive: true });
      await mkdir(join(home, "server", "dist"), { recursive: true });
      await mkdir(join(home, "worker"), { recursive: true });
      await writeFile(join(home, "bin", "node"), "");
      await writeFile(join(home, "server", "dist", "headless.js"), "");
      await writeFile(join(home, "worker", "worker.py"), "");
      assert.equal(await bundledHyperbotAvailable(root, manifestWithHyperbot()), true);
      await rm(join(home, "worker", "worker.py"));
      assert.equal(await bundledHyperbotAvailable(root, manifestWithHyperbot()), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("distinguishes Worker timeouts and reaps a stalled server on cancellation", async () => {
    const root = await mkdtemp(join(tmpdir(), "sd-hb-timeout-"));
    const home = join(root, "hyperbot");
    const server = join(home, "server", "dist", "headless.js");
    const dataDir = join(root, "data");
    const options = { payloadRoot: root, manifest: manifestWithHyperbot(), dataDir, python: "python3", publicPort: 8765 };
    try {
      await mkdir(join(home, "bin"), { recursive: true });
      await mkdir(join(home, "scripts"), { recursive: true });
      await mkdir(join(home, "server", "dist"), { recursive: true });
      await mkdir(join(dataDir, "hyperbot"), { recursive: true });
      await symlink(process.execPath, join(home, "bin", "node"));
      await writeFile(join(home, "scripts", "hyperbot-identity.mjs"),
        'console.log(JSON.stringify({ ownerToken: "owner", database: "db", bindingFile: "binding" }));');
      const logs: string[] = [];
      const launch = (stopping = false) => startBundledHyperbot(options)
        .catch((error) => handleHyperbotStartupFailure(error, (line) => logs.push(line), stopping));
      await writeFile(server, "process.exit(124);");
      await assert.rejects(launch(), { name: "TimeoutError" });
      await writeFile(server, "process.exit(1);");
      await assert.rejects(launch(true), /exited during startup/);
      assert.deepEqual(logs, []);
      await launch();
      assert.equal(logs.length, 1);
      assert.match(logs[0]!, /exited during startup .*connection guide/);

      await writeFile(server, 'require("node:fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000);');
      const controller = new AbortController();
      const pending = assert.rejects(startBundledHyperbot({ ...options, signal: controller.signal }), { name: "AbortError" });
      let pid = 0;
      try {
        for (let attempt = 0; !pid && attempt < 100; attempt++) {
          await delay(50);
          pid = Number(await readFile(join(dataDir, "hyperbot", "pid"), "utf8").catch(() => ""));
        }
      } finally {
        controller.abort();
        await pending;
      }
      assert.ok(pid > 0);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("passes the provisioned owner credential to the launcher API environment", async () => {
    const root = await mkdtemp(join(tmpdir(), "sd-hb-approval-"));
    const home = join(root, "hyperbot");
    const dataDir = join(root, "data");
    const identity = join(home, "scripts", "hyperbot-identity.mjs");
    const binding = { botId: "test-bot", token: "test-bot-token", gatewayToken: "test-gateway-token",
      bindingFile: join(dataDir, "binding.json"), database: join(dataDir, "test.sqlite") };
    const options = { payloadRoot: root, manifest: manifestWithHyperbot(), dataDir, python: "python3", publicPort: 8765 };
    try {
      await mkdir(join(home, "bin"), { recursive: true });
      await mkdir(join(home, "scripts"), { recursive: true });
      await mkdir(join(home, "server", "dist"), { recursive: true });
      await mkdir(join(dataDir, "hyperbot"), { recursive: true });
      await symlink(process.execPath, join(home, "bin", "node"));
      await writeFile(join(home, "server", "dist", "headless.js"),
        'console.log("Hyperbot API listening at http://127.0.0.1:12345"); setInterval(() => {}, 1000);\n');

      const ownerToken = "test-owner-token";
      await writeFile(identity, `console.log(JSON.stringify(${JSON.stringify({ ...binding, ownerToken })}));\n`);
      const runtime = await startBundledHyperbot(options);
      try {
        assert.equal(runtime.env.SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN, ownerToken);
        assert.equal(runtime.env.SCIENCE_AGENT_HYPERBOT_TOKEN, binding.token);
      } finally {
        await runtime.stop();
      }

      await writeFile(identity, `console.log(JSON.stringify(${JSON.stringify(binding)}));\n`);
      await assert.rejects(async () => {
        const incompleteRuntime = await startBundledHyperbot(options);
        await incompleteRuntime.stop();
      }, /missing the owner credential/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
