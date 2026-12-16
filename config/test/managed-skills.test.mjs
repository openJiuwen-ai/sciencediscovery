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

  // An oversized document is split and gets a generated header whose
  // description falls back to the name, matching the API listing.
  await writePackage(managedRoot, "legacy-split", 1, `---\nname: legacy-split\n---\n\n${"x".repeat(8_000)}\n`);
  await writeCatalog(managedRoot, {
    broken: { currentRevision: 1 },
    "legacy-split": { currentRevision: 1 },
    review: { currentRevision: 2 },
  });
  const split = source({}).find(({ name }) => name === "legacy-split");
  assert.ok(split, "an oversized managed package with a legacy header is still staged");
  assert.match(split.file.href, /\/managed\/legacy-split\/1\/SKILL\.md$/);
});

test("recreating a deleted package at the same revision is picked up on the next lookup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-managed-recreate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const managedRoot = join(root, "skills");
  const cacheDir = join(root, "cache");
  await mkdir(managedRoot, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  const source = managedSkillSource({ grants, cacheDir, managedSkillsRoot: managedRoot });

  // A broken rev 1 is looked up once, so the failure is cached.
  await writePackage(managedRoot, "reborn", 1, "---\nname: reborn\n---\n\nNo description.\n");
  await writeCatalog(managedRoot, { reborn: { currentRevision: 1 } });
  assert.deepEqual(source({}), []);

  // Deleting the skill removes its directory and catalog entry; creating a
  // valid package with the same id starts at revision 1 again.
  await rm(join(managedRoot, "reborn"), { recursive: true, force: true });
  await writeCatalog(managedRoot, {});
  assert.deepEqual(source({}), []);
  await writePackage(managedRoot, "reborn", 1, "---\nname: reborn\ndescription: Reborn\n---\n\nFresh.\n");
  await writeCatalog(managedRoot, { reborn: { currentRevision: 1 } });
  assert.deepEqual(source({}).map(({ name }) => name), ["reborn"]);

  // The same revision recreated with a different resource list is re-staged
  // instead of serving the cached document.
  await writePackage(managedRoot, "reborn", 1, "---\nname: reborn\ndescription: Reborn\n---\n\nFresh.\n",
    { "references/extra.md": "extra\n" });
  assert.deepEqual(source({})[0].resources.map(({ path }) => path), ["references/extra.md"]);
  await rm(join(managedRoot, "reborn"), { recursive: true, force: true });
  await writePackage(managedRoot, "reborn", 1, "---\nname: reborn\ndescription: Reborn\n---\n\nFresh.\n");
  assert.deepEqual(source({})[0].resources, []);
});

test("a managed package with more files than the catalog accepts is skipped", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-managed-many-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const managedRoot = join(root, "skills");
  const cacheDir = join(root, "cache");
  await mkdir(cacheDir, { recursive: true });
  const resources = {};
  for (let index = 0; index < 501; index += 1) resources[`references/file-${index}.md`] = "x";
  await writePackage(managedRoot, "crowded", 1, "---\nname: crowded\ndescription: Crowded\n---\n\nBody.\n", resources);
  await writeCatalog(managedRoot, { crowded: { currentRevision: 1 } });
  const source = managedSkillSource({ grants, cacheDir, managedSkillsRoot: managedRoot });
  assert.deepEqual(source({}), []);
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
