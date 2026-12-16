// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTest } from "../test/support/tagged/compat.mjs";
import { unresolvedRelativeImports } from "./lib/payload-relative-imports.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

test("reports static relative imports whose target the payload omits", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-payload-imports-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const apiDist = join(root, "services", "api", "dist", "agent-run");
  await mkdir(apiDist, { recursive: true });
  await writeFile(join(apiDist, "hyperbot-skills.js"), [
    'import { splitSkillHeaderDescription } from "../../../../config/hyperbot/skill-frontmatter.mjs";',
    'import { helper } from "./helper.js";',
    'const lazy = import("./lazy.js");',
    "",
  ].join("\n"));
  await writeFile(join(apiDist, "helper.js"), "export const helper = 1;\n");
  await writeFile(join(apiDist, "lazy.js"), "export default 1;\n");

  assert.deepEqual(await unresolvedRelativeImports(join(root, "services", "api", "dist"), root), [
    "services/api/dist/agent-run/hyperbot-skills.js -> ../../../../config/hyperbot/skill-frontmatter.mjs",
  ]);

  // The shared helper the API imports must be staged at the payload root.
  const configDir = join(root, "config", "hyperbot");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "skill-frontmatter.mjs"), "export const splitSkillHeaderDescription = () => undefined;\n");
  assert.deepEqual(await unresolvedRelativeImports(join(root, "services", "api", "dist"), root), []);
});

test("a missing dist directory has nothing to resolve", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-payload-imports-empty-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await unresolvedRelativeImports(join(root, "absent")), []);
});

test("both packagers stage the shared helper and verify API relative imports", async () => {
  const assembler = await readFile(new URL("../application/scripts/assemble-backend.mjs", import.meta.url), "utf8");
  assert.match(assembler, /join\(repo, "config", "hyperbot", "skill-frontmatter\.mjs"\)/u);
  assert.match(assembler, /unresolvedRelativeImports\(/u);
  const payload = await readFile(new URL("./binary-release/build-payload.sh", import.meta.url), "utf8");
  assert.match(payload, /cp -a config\/hyperbot\/skill-frontmatter\.mjs/u);
  assert.match(payload, /payload-relative-imports\.mjs/u);
});
