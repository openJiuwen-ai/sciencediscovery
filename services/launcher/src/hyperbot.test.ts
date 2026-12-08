// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bundledHyperbotAvailable, bundledHyperbotHome } from "./hyperbot.js";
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
});
