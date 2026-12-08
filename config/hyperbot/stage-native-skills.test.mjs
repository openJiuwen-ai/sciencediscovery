// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createTest } from "../../test/support/tagged/compat.mjs";
import {
  NATIVE_SKILL_LIMIT, NATIVE_SKILL_MAX_BYTES, NATIVE_SKILL_OMIT, stageNativeSkills,
} from "./stage-native-skills.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("stageNativeSkills fits in Hyperbot limits and splits oversized bodies", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "sd-stage-skills-"));
  try {
    const documents = await stageNativeSkills({
      skillsRoot: join(root, "skills"),
      cacheDir,
      grants: [{ botId: "bot-fixture", userId: "user-fixture" }],
    });
    assert.ok(documents.length >= 1 && documents.length <= NATIVE_SKILL_LIMIT);
    assert.equal(documents.some(({ name }) => NATIVE_SKILL_OMIT.includes(name)), false);
    const names = new Set(documents.map(({ name }) => name));
    assert.ok(names.has("computation-reviewer"));
    assert.ok(names.has("skill-creator"), "lazy discovery can stage skill-creator too");
    assert.ok(names.has("evolve-design"), "oversized research skills stay available via split resources");
    const evolve = documents.find(({ name }) => name === "evolve-design");
    assert.ok(evolve?.resources?.length);
    const guide = await readFile(evolve.file, "utf8");
    assert.ok(Buffer.byteLength(guide, "utf8") <= NATIVE_SKILL_MAX_BYTES);
    assert.match(guide, /references\/part-01\.md/);
    for (const resource of evolve.resources ?? []) {
      const body = await readFile(resource.file, "utf8");
      assert.ok(Buffer.byteLength(body, "utf8") <= 4096, resource.path);
    }
    for (const document of documents) {
      assert.deepEqual(document.grants, [{ botId: "bot-fixture", userId: "user-fixture" }]);
      const main = await readFile(document.file, "utf8");
      assert.ok(Buffer.byteLength(main, "utf8") <= NATIVE_SKILL_MAX_BYTES, document.name);
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
