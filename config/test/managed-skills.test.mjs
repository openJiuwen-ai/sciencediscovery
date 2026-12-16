// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createTest } from "../../test/support/tagged/compat.mjs";
import { managedSkillSource } from "../hyperbot/managed-skills.mjs";
import { skillSwitchSource } from "../hyperbot/skill-switch-state.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });

const grants = [{ applicationId: "app", botId: "bot", userId: "user" }];

async function writePackage(managedRoot, id, revision, markdown, resources = {}) {
  const packageRoot = join(managedRoot, id, "revisions", String(revision), "package");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(join(packageRoot, "SKILL.md"), markdown);
  for (const [path, content] of Object.entries(resources)) {
    const file = join(packageRoot, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return packageRoot;
}

async function writeCatalog(managedRoot, managed) {
  await writeFile(join(managedRoot, "catalog.json"), JSON.stringify({ schemaVersion: 1, managed }));
}

test("managed packages are staged from the catalog and follow revision and switch changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-managed-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const managedRoot = join(root, "skills");
  const cacheDir = join(root, "cache");
  await mkdir(managedRoot, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await writePackage(managedRoot, "review", 1, [
    "---",
    "name: review",
    "description: Review a draft",
    "---",
    "",
    "Review the draft.",
    "",
  ].join("\n"), { "references/guide.md": "Guide v1\n" });
  await writeCatalog(managedRoot, { review: { currentRevision: 1 } });

  const source = managedSkillSource({ grants, cacheDir, managedSkillsRoot: managedRoot });
  const documents = source({});
  assert.equal(documents.length, 1);
  const [document] = documents;
  assert.equal(document.name, "review");
  assert.deepEqual(document.grants, grants);
  const packageRoot = await realpath(join(managedRoot, "review", "revisions", "1", "package"));
  assert.equal(document.file.href, pathToFileURL(join(packageRoot, "SKILL.md")).href);
  assert.deepEqual(document.resources.map(({ path }) => path), ["references/guide.md"]);
  assert.equal(document.resources[0].file.href, pathToFileURL(join(packageRoot, "references", "guide.md")).href);

  // The shared switch state filters managed packages on every lookup.
  assert.deepEqual(source({}, new Set(["review"])), []);

  // A new revision is staged on the next lookup; the old one is no longer used.
  await writePackage(managedRoot, "review", 2, [
    "---",
    "name: review",
    "description: Review a draft v2",
    "---",
    "",
    "Review the draft again.",
    "",
  ].join("\n"));
  await writeCatalog(managedRoot, { review: { currentRevision: 2 } });
  const revised = source({});
  assert.equal(revised.length, 1);
  assert.match(revised[0].file.href, /\/revisions\/2\/package\/SKILL\.md$/);
  assert.match(await readFile(fileURLToPath(revised[0].file), "utf8"), /Review the draft again/);
  assert.deepEqual(revised[0].resources, []);

  // A malformed package is skipped without hiding the other managed skills.
  await writePackage(managedRoot, "broken", 1, "---\nname: broken\n---\n\nNo description.\n");
  await writeCatalog(managedRoot, {
    broken: { currentRevision: 1 },
    review: { currentRevision: 2 },
  });
  assert.deepEqual(source({}).map(({ name }) => name), ["review"]);
});

test("a managed source merges into the switched catalog without shadowing bundled skills", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-managed-switch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const statePath = join(root, "skills-state.json");
  const bundled = [{ name: "alpha" }, { name: "review" }];
  const managedSource = () => [{ name: "review" }, { name: "managed-only" }];
  const source = skillSwitchSource(bundled, statePath, managedSource);
  assert.deepEqual(source({}).map(({ name }) => name), ["alpha", "review", "managed-only"]);

  await writeFile(statePath, JSON.stringify({ version: 1, disabled: ["review", "managed-only"] }));
  assert.deepEqual(source({}).map(({ name }) => name), ["alpha"]);

  await writeFile(statePath, JSON.stringify({ version: 1, disabled: ["alpha"] }));
  assert.deepEqual(source({}).map(({ name }) => name), ["review", "managed-only"]);
});

test("missing or malformed managed catalogs contribute no documents", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-managed-missing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = managedSkillSource({ grants, cacheDir: join(root, "cache"), managedSkillsRoot: join(root, "skills") });
  assert.deepEqual(source({}), []);
  await mkdir(join(root, "skills"), { recursive: true });
  await writeFile(join(root, "skills", "catalog.json"), JSON.stringify({ schemaVersion: 2, managed: {} }));
  assert.deepEqual(source({}), []);
  await writeFile(join(root, "skills", "catalog.json"), "{not json");
  assert.deepEqual(source({}), []);
});
