// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createTest } from "../../test/support/tagged/compat.mjs";
import { managedSkillSource } from "../hyperbot/managed-skills.mjs";
import { skillSwitchSource } from "../hyperbot/skill-switch-state.mjs";
import { planNativeSkill } from "../hyperbot/stage-native-skills.mjs";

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

  // Without a negotiated capability Hyperbot splits documents over the legacy
  // 7168-byte budget and gets a generated header whose description falls back
  // to the name. A capable server (32 KiB) validates the original header
  // instead; that case is covered below.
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

test("a capable Hyperbot server validates documents up to 32 KiB without splitting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-managed-capable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const managedRoot = join(root, "skills");
  const cacheDir = join(root, "cache");
  await mkdir(cacheDir, { recursive: true });
  const readLimits = { documentBytes: 32_768, resourceBytes: 16_384 };
  const source = managedSkillSource({ grants, cacheDir, managedSkillsRoot: managedRoot, readLimits });

  // 7169..32768 bytes are not split by a capable server, so an invalid
  // original header is rejected rather than rescued by a generated one.
  await writePackage(managedRoot, "legacy-split", 1, `---\nname: legacy-split\n---\n\n${"x".repeat(8_000)}\n`);
  await writePackage(managedRoot, "long-valid", 1,
    `---\nname: long-valid\ndescription: Long but valid\n---\n\n${"x".repeat(8_000)}\n`);
  // Above 32 KiB every supported server splits the document.
  await writePackage(managedRoot, "oversized", 1, `---\nname: oversized\n---\n\n${"x".repeat(33_000)}\n`);
  // Frontmatter block scalars resolve to their text instead of the indicator.
  await writePackage(managedRoot, "folded", 1,
    `---\nname: folded\ndescription: >\n  Folded\n  description\n---\n\n${"x".repeat(33_000)}\n`);
  await writePackage(managedRoot, "indented", 1,
    "---\nname: indented\ndescription:\n  Indented block\n---\n\nBody.\n");
  await writePackage(managedRoot, "literal", 1,
    "---\nname: literal\ndescription: |-\n  Literal\n  block\n---\n\nBody.\n");
  await writeCatalog(managedRoot, {
    folded: { currentRevision: 1 },
    indented: { currentRevision: 1 },
    "legacy-split": { currentRevision: 1 },
    literal: { currentRevision: 1 },
    "long-valid": { currentRevision: 1 },
    oversized: { currentRevision: 1 },
  });

  const documents = source({});
  assert.deepEqual(documents.map(({ name }) => name).sort(),
    ["folded", "indented", "literal", "long-valid", "oversized"]);
  const longValid = documents.find(({ name }) => name === "long-valid");
  assert.equal(longValid.file.href, pathToFileURL(await realpath(
    join(managedRoot, "long-valid", "revisions", "1", "package", "SKILL.md"))).href,
  "a 32 KiB server reads the original file without splitting");
  const oversized = documents.find(({ name }) => name === "oversized");
  assert.match(oversized.file.href, /\/managed\/oversized\/1\/SKILL\.md$/);
  assert.match(await readFile(fileURLToPath(oversized.file), "utf8"), /description: oversized/);
  const folded = documents.find(({ name }) => name === "folded");
  assert.match(folded.file.href, /\/managed\/folded\/1\/SKILL\.md$/);
  const foldedGuide = await readFile(fileURLToPath(folded.file), "utf8");
  assert.match(foldedGuide, /^---\nname: folded\ndescription: Folded description\n---\n/);
});

test("managed frontmatter parsing matches the catalog's YAML parser", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-managed-yaml-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const managedRoot = join(root, "skills");
  const cacheDir = join(root, "cache");
  await mkdir(cacheDir, { recursive: true });
  const readLimits = { documentBytes: 32_768, resourceBytes: 16_384 };
  const source = managedSkillSource({ grants, cacheDir, managedSkillsRoot: managedRoot, readLimits });

  // Valid YAML key forms the old hand parser rejected: whitespace before the
  // colon and quoted top-level keys.
  await writePackage(managedRoot, "key-spaces", 1,
    "---\nname: key-spaces\ndescription : Spaced description\n---\n\nBody.\n");
  await writePackage(managedRoot, "quoted-key", 1,
    "---\n\"name\": quoted-key\n\"description\": \"Quoted description\"\n---\n\nBody.\n");
  // Multi-line quoted and escaped descriptions resolve the way the catalog
  // parses them, including when the split path regenerates the header.
  const body = `\n${"x".repeat(33_000)}\n`;
  await writePackage(managedRoot, "multiline-quoted", 1,
    `---\nname: multiline-quoted\ndescription: "Caf\\xE9\n  au lait"\n---${body}`);
  await writePackage(managedRoot, "escaped", 1,
    `---\nname: escaped\ndescription: "escaped \\"quote\\" and \\u4e2d"\n---${body}`);
  // Split packages get a generated header. String descriptions that YAML
  // would read as booleans/null/numbers must stay quoted strings.
  for (const value of ["true", "null", "123"]) {
    await writePackage(managedRoot, `oversized-${value}`, 1,
      `---\nname: oversized-${value}\ndescription: "${value}"\n---${body}`);
  }
  await writeCatalog(managedRoot, {
    escaped: { currentRevision: 1 },
    "key-spaces": { currentRevision: 1 },
    "multiline-quoted": { currentRevision: 1 },
    "oversized-123": { currentRevision: 1 },
    "oversized-null": { currentRevision: 1 },
    "oversized-true": { currentRevision: 1 },
    "quoted-key": { currentRevision: 1 },
  });

  const documents = source({});
  assert.deepEqual(documents.map(({ name }) => name).sort(), [
    "escaped",
    "key-spaces",
    "multiline-quoted",
    "oversized-123",
    "oversized-null",
    "oversized-true",
    "quoted-key",
  ]);
  for (const value of ["true", "null", "123"]) {
    const name = `oversized-${value}`;
    const guide = await readFile(fileURLToPath(documents.find(({ name: staged }) => staged === name).file), "utf8");
    assert.match(guide, new RegExp(`^---\\nname: ${name}\\ndescription: "${value}"\\n---\\n`));
    // The generated header itself must satisfy Hyperbot's catalog rules.
    const staged = planNativeSkill(name, new Map([["SKILL.md", Buffer.from(guide)]]), readLimits);
    assert.equal(staged.split, false);
  }
  const multilineGuide = await readFile(
    fileURLToPath(documents.find(({ name }) => name === "multiline-quoted").file), "utf8");
  assert.match(multilineGuide, /^---\nname: multiline-quoted\ndescription: "Café au lait"\n---\n/);
  const escapedGuide = await readFile(
    fileURLToPath(documents.find(({ name }) => name === "escaped").file), "utf8");
  assert.match(escapedGuide, /^---\nname: escaped\ndescription: "escaped \\"quote\\" and 中"\n---\n/);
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
  const markdown = "---\nname: reborn\ndescription: Reborn\n---\n\nFresh.\n";
  const packageRoot = await writePackage(managedRoot, "reborn", 1, markdown);
  const references = join(packageRoot, "references");
  await mkdir(references);
  await writeCatalog(managedRoot, { reborn: { currentRevision: 1 } });
  const documents = source({});
  assert.deepEqual(documents.map(({ name }) => name), ["reborn"]);
  assert.deepEqual(documents[0].resources, []);
  assert.equal(source({})[0], documents[0]);

  // Only touch the resource inside the existing directory. The revision,
  // package directory and SKILL.md stay the same.
  const resource = join(references, "extra.md");
  await writeFile(resource, "extra\n");
  assert.deepEqual(source({})[0].resources.map(({ path }) => path), ["references/extra.md"]);

  // Same path and byte length, but the NUL byte makes the resource ineligible.
  await writeFile(resource, "extra\0");
  assert.deepEqual(source({})[0].resources, []);
  await writeFile(resource, "extra\n");
  assert.deepEqual(source({})[0].resources.map(({ path }) => path), ["references/extra.md"]);

  await rm(resource);
  assert.deepEqual(source({})[0].resources, []);

  // Published packages carry their content hash alongside the immutable
  // revision. Replacing a revision can keep its number and path but change
  // the published hash, so a lookup must pick up the replacement.
  const revisionDir = dirname(packageRoot);
  await writeFile(join(revisionDir, "revision.json"), JSON.stringify({ hash: "a".repeat(64), revision: 1 }));
  const [published] = source({});
  assert.equal(source({})[0], published);

  const stagingRoot = join(root, "replacement");
  const replacement = await writePackage(stagingRoot, "reborn", 1, markdown, { "references/extra.md": "extra\n" });
  await writeFile(join(dirname(replacement), "revision.json"), JSON.stringify({ hash: "b".repeat(64), revision: 1 }));
  await rename(revisionDir, join(root, "old-revision"));
  await rename(dirname(replacement), revisionDir);
  assert.deepEqual(source({})[0].resources.map(({ path }) => path), ["references/extra.md"]);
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
