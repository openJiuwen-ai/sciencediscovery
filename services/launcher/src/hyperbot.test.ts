// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  bundledHyperbotAvailable,
  bundledHyperbotHome,
  formatWorkerStage,
  hyperbotStartupExitMessage,
  hyperbotStartupTimeoutMessage,
  parseWorkerStageLine,
  startBundledHyperbot,
} from "./hyperbot.js";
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


  test("parses Worker stage lines and names the last stage in startup failures", () => {
    const stage = parseWorkerStageLine(
      "[SD-PERF] stack hyperbot-worker-imports +3144ms deps=3583 pyc_hits=3583 pyc_misses=0 openai_modules=626 openai_hits=626 openai_misses=0",
    );
    assert.deepEqual(stage, {
      event: "hyperbot-worker-imports",
      offsetMs: 3144,
      detail: "deps=3583 pyc_hits=3583 pyc_misses=0 openai_modules=626 openai_hits=626 openai_misses=0",
    });
    assert.match(formatWorkerStage(stage), /hyperbot-worker-imports \+3144ms/);
    assert.match(hyperbotStartupTimeoutMessage(90, stage), /last worker stage: hyperbot-worker-imports/);
    assert.match(hyperbotStartupExitMessage(1, stage), /exited during startup \(1\).*last worker stage: hyperbot-worker-imports/);
    assert.match(hyperbotStartupTimeoutMessage(90, null), /none observed/);
    assert.equal(parseWorkerStageLine("Hyperbot worker listening at http://127.0.0.1:1234"), null);
  });

  test("logs timestamped hyperbot-start/spawn/ready and collects Worker stages", async () => {
    const root = await mkdtemp(join(tmpdir(), "sd-hb-stages-"));
    const home = join(root, "hyperbot");
    const dataDir = join(root, "data");
    const identity = join(home, "scripts", "hyperbot-identity.mjs");
    const binding = { botId: "test-bot", token: "test-bot-token", gatewayToken: "test-gateway-token",
      ownerToken: "test-owner-token", bindingFile: join(dataDir, "binding.json"), database: join(dataDir, "test.sqlite") };
    const logs: string[] = [];
    try {
      await mkdir(join(home, "bin"), { recursive: true });
      await mkdir(join(home, "scripts"), { recursive: true });
      await mkdir(join(home, "server", "dist"), { recursive: true });
      await mkdir(join(dataDir, "hyperbot"), { recursive: true });
      await symlink(process.execPath, join(home, "bin", "node"));
      await writeFile(identity, `console.log(JSON.stringify(${JSON.stringify(binding)}));\n`);
      await writeFile(join(home, "server", "dist", "headless.js"), [
        'console.log("[SD-PERF] stack hyperbot-worker-boot +0ms");',
        'console.log("[SD-PERF] stack hyperbot-worker-imports +2100ms deps=10 pyc_hits=10 pyc_misses=0 openai_modules=2 openai_hits=2 openai_misses=0");',
        'console.log("[SD-PERF] stack hyperbot-worker-runtime-init +2101ms");',
        'console.log("[SD-PERF] stack hyperbot-worker-listen +2102ms");',
        'console.log("Hyperbot worker listening at http://127.0.0.1:12345");',
        'console.log("Hyperbot API listening at http://127.0.0.1:12346");',
        'setInterval(() => {}, 1000);',
        "",
      ].join("\n"));
      const runtime = await startBundledHyperbot({
        payloadRoot: root, manifest: manifestWithHyperbot(), dataDir, python: "python3", publicPort: 8765,
        log: (line) => logs.push(line),
      });
      try {
        assert.deepEqual(runtime.workerStages.map((stage) => stage.event), [
          "hyperbot-worker-boot", "hyperbot-worker-imports", "hyperbot-worker-runtime-init", "hyperbot-worker-listen",
        ]);
        assert.match(logs.join("\n"), /^\d{4}-\d{2}-\d{2}T.*Z \[SD-PERF\] stack hyperbot-start \+\d+ms$/m);
        assert.match(logs.join("\n"), /\[SD-PERF\] stack hyperbot-spawn \+\d+ms/);
        assert.match(logs.join("\n"), /\[SD-PERF\] stack hyperbot-ready \+\d+ms/);
        assert.match(logs.join("\n"), /\d{4}-\d{2}-\d{2}T.*Z \[SD-PERF\] stack hyperbot-worker-imports \+2100ms/);
      } finally {
        await runtime.stop();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps forwarding and draining child stdout after readiness", async () => {
    const root = await mkdtemp(join(tmpdir(), "sd-hb-post-ready-"));
    const home = join(root, "hyperbot");
    const dataDir = join(root, "data");
    const identity = join(home, "scripts", "hyperbot-identity.mjs");
    const binding = { botId: "test-bot", token: "test-bot-token", gatewayToken: "test-gateway-token",
      ownerToken: "test-owner-token", bindingFile: join(dataDir, "binding.json"), database: join(dataDir, "test.sqlite") };
    const marker = "post-ready-stdout-line";
    const originalWrite = process.stdout.write;
    let output = "";
    let runtime: Awaited<ReturnType<typeof startBundledHyperbot>> | undefined;
    try {
      await mkdir(join(home, "bin"), { recursive: true });
      await mkdir(join(home, "scripts"), { recursive: true });
      await mkdir(join(home, "server", "dist"), { recursive: true });
      await mkdir(join(dataDir, "hyperbot"), { recursive: true });
      await symlink(process.execPath, join(home, "bin", "node"));
      await writeFile(identity, `console.log(JSON.stringify(${JSON.stringify(binding)}));\n`);
      await writeFile(join(home, "server", "dist", "headless.js"), [
        'console.log("Hyperbot API listening at http://127.0.0.1:12347");',
        `setTimeout(() => console.log(${JSON.stringify(marker)}), 150);`,
        'setInterval(() => {}, 1000);',
        "",
      ].join("\n"));

      process.stdout.write = ((chunk: string | Uint8Array) => {
        output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      runtime = await startBundledHyperbot({
        payloadRoot: root, manifest: manifestWithHyperbot(), dataDir, python: "python3", publicPort: 8765,
      });
      const deadline = Date.now() + 5_000;
      while (!output.includes(marker) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.match(output, new RegExp(marker), "child stdout printed after readiness must reach the parent");
      assert.equal(runtime.child.stdout?.isPaused(), false, "child stdout must stay drained after readiness");
    } finally {
      process.stdout.write = originalWrite;
      await runtime?.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("early Worker exit reports the last observed stage", async () => {
    const root = await mkdtemp(join(tmpdir(), "sd-hb-stage-exit-"));
    const home = join(root, "hyperbot");
    const dataDir = join(root, "data");
    const identity = join(home, "scripts", "hyperbot-identity.mjs");
    const binding = { botId: "test-bot", token: "test-bot-token", gatewayToken: "test-gateway-token",
      ownerToken: "test-owner-token", bindingFile: join(dataDir, "binding.json"), database: join(dataDir, "test.sqlite") };
    try {
      await mkdir(join(home, "bin"), { recursive: true });
      await mkdir(join(home, "scripts"), { recursive: true });
      await mkdir(join(home, "server", "dist"), { recursive: true });
      await mkdir(join(dataDir, "hyperbot"), { recursive: true });
      await symlink(process.execPath, join(home, "bin", "node"));
      await writeFile(identity, `console.log(JSON.stringify(${JSON.stringify(binding)}));\n`);
      await writeFile(join(home, "server", "dist", "headless.js"),
        'console.log("[SD-PERF] stack hyperbot-worker-boot +0ms"); process.exit(1);\n');
      await assert.rejects(startBundledHyperbot({
        payloadRoot: root, manifest: manifestWithHyperbot(), dataDir, python: "python3", publicPort: 8765,
      }), /exited during startup \(1\).*last worker stage: hyperbot-worker-boot \+0ms/);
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
        assert.equal(runtime.env.SCIENCE_AGENT_HYPERBOT_CONNECTION_MANAGED, "1");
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
