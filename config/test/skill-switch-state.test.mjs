// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTest } from "../../test/support/tagged/compat.mjs";
import { readDisabledSkillNames, skillSwitchSource } from "../hyperbot/skill-switch-state.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });

const documents = [{ name: "alpha" }, { name: "beta" }, { name: "gamma" }];

test("skill switches filter Hyperbot's staged documents on every lookup", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sd-skill-switch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "skills-state.json");
  const source = skillSwitchSource(documents, statePath);
  // Before anyone touches a switch, every staged skill is available.
  assert.deepEqual(readDisabledSkillNames(statePath), new Set());
  assert.deepEqual(source({}), documents);
  // A state written while Hyperbot is running applies to the next lookup.
  await writeFile(statePath, JSON.stringify({ version: 1, disabled: ["beta"] }));
  assert.deepEqual(source({}).map(({ name }) => name), ["alpha", "gamma"]);
  await writeFile(statePath, JSON.stringify({ version: 1, disabled: ["alpha", "gamma"] }));
  assert.deepEqual(source({}).map(({ name }) => name), ["beta"]);
  await writeFile(statePath, JSON.stringify({ version: 1, disabled: [] }));
  assert.deepEqual(source({}), documents);
  // A malformed or unknown-version file fails open instead of hiding every skill.
  await writeFile(statePath, JSON.stringify({ version: 2, disabled: ["alpha"] }));
  assert.deepEqual(source({}), documents);
  await writeFile(statePath, "{not json");
  assert.deepEqual(source({}), documents);
});

test("no configured state path leaves every staged document available", () => {
  const source = skillSwitchSource(documents, undefined);
  assert.deepEqual(source({}), documents);
});
