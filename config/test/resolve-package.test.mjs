// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTest } from "../../test/support/tagged/compat.mjs";
import { resolveHyperbotPackage } from "../hyperbot/resolve-package.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });

test("resolves a package from the provisioned Hyperbot packages directory", async () => {
  const home = await mkdtemp(join(tmpdir(), "sd-hyperbot-resolution-"));
  try {
    const entry = join(home, "packages", "agent-core", "dist", "index.js");
    await mkdir(join(home, "packages", "agent-core", "dist"), { recursive: true });
    await writeFile(entry, "export {};\n");
    const requireHyperbot = { resolve() { throw new Error("package is not linked from server"); } };
    assert.equal(await resolveHyperbotPackage(requireHyperbot, home, "@hyperbot/agent-core"), entry);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("falls back to server/node_modules/@hyperbot and fails cleanly when missing", async () => {
  const home = await mkdtemp(join(tmpdir(), "sd-hyperbot-hoisted-"));
  try {
    const requireHyperbot = { resolve() { throw new Error("package is not exported in package.json"); } };
    await assert.rejects(
      () => resolveHyperbotPackage(requireHyperbot, home, "@hyperbot/agent-core"),
      /Could not resolve @hyperbot\/agent-core from HYPERBOT_HOME/u,
    );
    const hoisted = join(home, "server", "node_modules", "@hyperbot", "agent-core", "dist", "index.js");
    await mkdir(join(home, "server", "node_modules", "@hyperbot", "agent-core", "dist"), { recursive: true });
    await writeFile(hoisted, "export {};\n");
    assert.equal(await resolveHyperbotPackage(requireHyperbot, home, "@hyperbot/agent-core"), hoisted);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
