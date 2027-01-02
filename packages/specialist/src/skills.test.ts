// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { SkillHubRelease } from "@sciencediscovery/schema";
import { sha256 } from "@sciencediscovery/cas";
import { strToU8, zipSync } from "fflate";
import { markdownResourceTargets, validateSkillSourceMetadata } from "./skill-markdown.js";
import { packageFromUpload, SKILL_LIMITS, SkillCatalog, SkillCatalogError, validateSkillPackage } from "./skills.js";

function packageWithDescription(frontmatter: string): Map<string, Buffer> {
  return new Map([["SKILL.md", Buffer.from(`---\nname: description-check\n${frontmatter}\n---\n\nFollow the instructions.\n`)]]);
}

test("skill packages reject missing, blank and non-string descriptions", () => {
  for (const frontmatter of ["", 'description: ""', 'description: "   "', 'description: "\\t\\n"', "description: null", "description: 123", "description: false", "description: []", "description: {}"]) {
    assert.throws(() => validateSkillPackage(packageWithDescription(frontmatter)), (error: unknown) => {
      assert.ok(error instanceof SkillCatalogError);
      assert.match(error.message, /description/);
      return true;
    }, frontmatter);
  }
});

test("a package path cannot be both a file and a folder", () => {
  const files = new Map([
    ["SKILL.md", Buffer.from("---\nname: shape-check\ndescription: A package.\n---\n\nBody.\n")],
    ["references/a.md", Buffer.from("# A")],
    ["references", Buffer.from("not a folder")],
  ]);
  assert.throws(() => validateSkillPackage(files), /both a file and a folder: references/u);
});

test("skill packages preserve a nonblank description and the original package bytes", () => {
  const files = packageWithDescription('description: "  A useful description.  "');
  const loaded = validateSkillPackage(files);
  assert.equal(loaded.detail.description, "  A useful description.  ");
  assert.deepEqual(loaded.files.get("SKILL.md"), files.get("SKILL.md"));
});

/** A repository root with two bundled Skill directories: one valid package and
 *  one whose unquoted description contains `: `, the YAML that took the API
 *  down when it shipped in `skills/idea-tree-team/SKILL.md`. */
async function temporarySkillRepository(): Promise<string> {
  const root = resolve(process.cwd(), ".tmp");
  await mkdir(root, { recursive: true });
  const repository = await mkdtemp(resolve(root, "bundled-skill-failure-"));
  await mkdir(resolve(repository, "skills", "idea-tree-team"), { recursive: true });
  await writeFile(resolve(repository, "skills", "idea-tree-team", "SKILL.md"), [
    "---",
    "name: idea-tree-team",
    "description: Use when the user explicitly asks for autonomous Idea Tree research: prepare the inputs.",
    "---",
    "",
    "# Idea Tree",
    "",
  ].join("\n"));
  await mkdir(resolve(repository, "skills", "literature-searcher"), { recursive: true });
  await writeFile(resolve(repository, "skills", "literature-searcher", "SKILL.md"), [
    "---",
    "name: literature-searcher",
    "description: Search the literature for evidence.",
    "---",
    "",
    "# Literature",
    "",
  ].join("\n"));
  return repository;
}

test("one invalid bundled package is skipped and reported instead of failing the catalog load", async () => {
  const repository = await temporarySkillRepository();
  const dataDir = resolve(repository, "data");
  try {
    const catalog = new SkillCatalog(dataDir, repository);
    await catalog.load();

    assert.ok(catalog.ids().includes("literature-searcher"), "the valid bundled skill is still installed");
    assert.equal(catalog.ids().includes("idea-tree-team"), false, "the broken bundled skill is not installed");
    const failed = catalog.loadFailures().find((failure) => failure.id === "idea-tree-team");
    assert.ok(failed, "the broken bundled skill is reported");
    assert.equal(failed.code, "SKILL_VALIDATION");
    assert.match(failed.message, /frontmatter|YAML/i);

    const listed = catalog.list();
    assert.ok(listed.some((skill) => skill.id === "literature-searcher" && skill.loadFailure === undefined));
    const failedEntry = listed.find((skill) => skill.id === "idea-tree-team");
    assert.ok(failedEntry, "/api/skills can list the broken skill as failed");
    assert.equal(failedEntry.loadFailure?.code, "SKILL_VALIDATION");
    assert.equal(failedEntry.readOnly, true);

    // A saved selection that still names the skipped built-in must not throw:
    // plugin binding would otherwise fail startup for every request.
    assert.deepEqual(catalog.resolve(["idea-tree-team", "literature-searcher"]).map((skill) => skill.id), ["literature-searcher"]);
    assert.throws(
      () => catalog.resolve(["never-installed-skill"]),
      (error: unknown) => error instanceof SkillCatalogError && error.code === "SKILL_NOT_FOUND",
    );
  } finally {
    await rm(repository, { force: true, recursive: true });
  }
});

/** The error an upload throws, as the HTTP layer sees it. */
function refusalOf(filename: string, files: Record<string, Uint8Array>): {
  code?: string;
  message?: string;
  skillRefusal?: unknown;
} {
  try {
    packageFromUpload(filename, Buffer.from(zipSync(files)));
  } catch (error) {
    return error as { code?: string; message?: string; skillRefusal?: unknown };
  }
  throw new Error("the archive was accepted");
}

test("an archive over the entry cap carries the count and the cap, not just the cap", () => {
  const files: Record<string, Uint8Array> = {
    "skills-main/SKILL.md": strToU8("---\nname: many\ndescription: Many entries.\n---\n\nBody.\n"),
  };
  // 500 resource entries beside SKILL.md puts the central directory at 501,
  // one over the importer's cap. This is the shape a repository-wide ZIP has
  // long before anything is unpacked.
  for (let index = 0; index < 500; index += 1) files[`skills-main/references/${index}.md`] = strToU8("#");
  const refusal = refusalOf("skills-main.zip", files);
  assert.equal(refusal.code, "PAYLOAD_TOO_LARGE");
  assert.deepEqual(refusal.skillRefusal, {
    actual: 501,
    cap: 500,
    limit: "entries",
    reason: "too-large",
  });
});

test("a repository ZIP with no root SKILL.md says the package shape is wrong", () => {
  const refusal = refusalOf("skills-main.zip", {
    "skills-main/alpha/SKILL.md": strToU8("---\nname: alpha\ndescription: One.\n---\n"),
    "skills-main/beta/SKILL.md": strToU8("---\nname: beta\ndescription: Two.\n---\n"),
  });
  assert.equal(refusal.code, "SKILL_VALIDATION");
  assert.deepEqual(refusal.skillRefusal, { reason: "missing-root" });
});

test("an archive of loose files has no package root to grow outside of", () => {
  const refusal = refusalOf("loose-files.zip", {
    "hello.md": strToU8("# Hello"),
  });
  assert.equal(refusal.code, "SKILL_VALIDATION");
  assert.deepEqual(refusal.skillRefusal, { reason: "missing-root" });
});

test("several top-level directories are refused as several package roots", () => {
  const refusal = refusalOf("two-skills.zip", {
    "alpha/SKILL.md": strToU8("---\nname: alpha\ndescription: One.\n---\n"),
    "beta/SKILL.md": strToU8("---\nname: beta\ndescription: Two.\n---\n"),
  });
  assert.deepEqual(refusal.skillRefusal, { reason: "several-roots" });
});

/** A deflate ZIP whose local and central headers all claim a tiny
 *  uncompressed size, so inspectZip() accepts the archive while the real
 *  inflated stream is what a bomb hides. */
function zipWithLiedSizes(files: Record<string, Uint8Array>, declaredSize = 16): Buffer {
  const archive = Buffer.from(zipSync(files));
  let offset = 0;
  while (offset + 30 <= archive.length && archive.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    archive.writeUInt32LE(declaredSize, offset + 22);
    offset += 30 + nameLength + extraLength + compressedSize;
  }
  let eocd = archive.length - 22;
  while (eocd >= 0 && archive.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  assert.ok(eocd >= 0, "the ZIP has an end-of-central-directory record");
  let central = archive.readUInt32LE(eocd + 16);
  while (central + 46 <= archive.length && archive.readUInt32LE(central) === 0x02014b50) {
    const nameLength = archive.readUInt16LE(central + 28);
    const extraLength = archive.readUInt16LE(central + 30);
    const commentLength = archive.readUInt16LE(central + 32);
    archive.writeUInt32LE(declaredSize, central + 24);
    central += 46 + nameLength + extraLength + commentLength;
  }
  return archive;
}

function refusalOfArchive(archive: Buffer): { code?: string; message?: string; skillRefusal?: unknown } {
  try {
    packageFromUpload("bomb.zip", archive);
  } catch (error) {
    return error as { code?: string; message?: string; skillRefusal?: unknown };
  }
  throw new Error("the archive was accepted");
}

test("a lied-header deflate bomb keeps the resource-byte refusal instead of becoming a malformed ZIP", () => {
  const archive = zipWithLiedSizes({
    "bomb/SKILL.md": strToU8("---\nname: bomb\ndescription: Bomb.\n---\n\nBody.\n"),
    "bomb/references/bomb.bin": new Uint8Array(SKILL_LIMITS.resourceBytes + 512 * 1024),
  });
  const refusal = refusalOfArchive(archive);
  assert.equal(refusal.code, "PAYLOAD_TOO_LARGE");
  const detail = refusal.skillRefusal as { actual?: number; cap?: number; limit?: string; path?: string; reason?: string };
  assert.equal(detail.reason, "too-large");
  assert.equal(detail.limit, "resource-bytes");
  assert.equal(detail.cap, SKILL_LIMITS.resourceBytes);
  assert.equal(detail.path, "bomb/references/bomb.bin");
  assert.ok((detail.actual ?? 0) > SKILL_LIMITS.resourceBytes, `actual ${detail.actual} exceeds the cap`);
});

test("a lied-header deflate archive keeps the extracted-byte refusal across entries", () => {
  const files: Record<string, Uint8Array> = {
    "bomb/SKILL.md": strToU8("---\nname: bomb\ndescription: Bomb.\n---\n\nBody.\n"),
  };
  // Each entry sits exactly at the per-file cap so only the archive total can
  // trip: SKILL.md's own bytes plus the five at-cap entries cross the archive
  // cap while every individual file stays within resourceBytes.
  for (let index = 0; index < 5; index += 1) {
    files[`bomb/references/part-${index}.bin`] = new Uint8Array(SKILL_LIMITS.resourceBytes);
  }
  const refusal = refusalOfArchive(zipWithLiedSizes(files));
  assert.equal(refusal.code, "PAYLOAD_TOO_LARGE");
  const detail = refusal.skillRefusal as { actual?: number; cap?: number; limit?: string; reason?: string };
  assert.equal(detail.reason, "too-large");
  assert.equal(detail.limit, "extracted-bytes");
  assert.equal(detail.cap, SKILL_LIMITS.extractedBytes);
  assert.ok((detail.actual ?? 0) > SKILL_LIMITS.extractedBytes, `actual ${detail.actual} exceeds the cap`);
});

/** Deterministic pseudo-random bytes that deflate cannot shrink below the
 *  64 KiB archive feed chunk. */
function incompressibleBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let state = 0x12345678;
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
}

test("a valid archive larger than the extraction feed chunk imports with its exact bytes", () => {
  const resource = incompressibleBytes(200 * 1024);
  const archive = Buffer.from(zipSync({
    "valid-large/SKILL.md": strToU8("---\nname: valid-large\ndescription: Valid large archive.\n---\n\nBody.\n"),
    "valid-large/references/large.bin": resource,
  }));
  assert.ok(archive.length > 64 * 1024, `compressed archive ${archive.length} spans extraction chunks`);
  const loaded = packageFromUpload("valid-large.zip", archive);
  assert.equal(loaded.files.size, 2);
  assert.deepEqual(loaded.files.get("references/large.bin"), Buffer.from(resource));
});

/** The SKILL.md of a package as the Skill hub serves one. */
function hubMarkdown(name: string, body = "Follow the upstream guide."): string {
  return `---\nname: ${name}\ndescription: Use when a task needs ${name}.\nmetadata:\n  version: 1.0.0\n---\n\n# ${name}\n\n${body}\n`;
}

/** A Skill package zipped the way the hub serves it: the files at the archive root. */
function hubZip(name: string, body?: string): Buffer {
  return Buffer.from(zipSync({ "SKILL.md": strToU8(hubMarkdown(name, body)) }));
}

function hubRelease(overrides: Partial<SkillHubRelease> = {}): SkillHubRelease {
  return { assetId: "biology/bioinformatics/abalign", sha256: "1a".repeat(32), size: 1859, version: "snapshot-20261125", ...overrides };
}

/** The release the hub lists for exactly these bytes. */
function releaseOf(bytes: Buffer, overrides: Partial<SkillHubRelease> = {}): SkillHubRelease {
  return hubRelease({ sha256: sha256(bytes), size: bytes.length, ...overrides });
}

/** What the installer is asked for when a package comes from the hub. */
function fromHub(bytes: Buffer, overrides: Partial<SkillHubRelease> = {}, expectedRevision?: number) {
  return {
    provenance: { skillHub: releaseOf(bytes, overrides), source: "skill-hub" as const },
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  };
}

/** A loaded catalog over a throwaway repository. Nothing of the caller's survives it. */
async function freshCatalog() {
  const repository = await temporarySkillRepository();
  const dataDir = resolve(repository, "data");
  const catalog = new SkillCatalog(dataDir, repository);
  await catalog.load();
  return { catalog, dataDir, repository, dispose: () => rm(repository, { force: true, recursive: true }) };
}

/** The error a refused call throws, by the code the HTTP layer maps. */
async function refusalOfCall(promise: Promise<unknown>): Promise<{ code: string | undefined; message: string }> {
  try {
    await promise;
  } catch (error) {
    const refused = error as { code?: string; message?: string };
    assert.ok(refused.message, "the refusal carries a message");
    return { code: refused.code, message: refused.message };
  }
  throw new Error("the call was accepted");
}

const revisionsOf = (dataDir: string, id: string) => resolve(dataDir, "skills", id, "revisions");

async function revisionNumbers(dataDir: string, id: string): Promise<string[]> {
  return (await readdir(revisionsOf(dataDir, id))).toSorted();
}

/** Nothing but the catalog's own bookkeeping: no Skill was written. */
async function assertNoSkillWritten(dataDir: string): Promise<void> {
  assert.deepEqual((await readdir(resolve(dataDir, "skills"))).toSorted(), [".drafts", ".staging", "catalog.json"]);
}

test("a hub release installs as revision 1 and the catalog says where it came from", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    const bytes = hubZip("abalign");
    const release = releaseOf(bytes);
    const installed = await catalog.installPackage(bytes, fromHub(bytes));
    assert.deepEqual(installed.status, "imported");
    assert.equal(installed.detail.currentRevision, 1);
    assert.deepEqual(installed.detail.skillHub, { ...release, revision: 1 });
    assert.deepEqual(catalog.get("abalign")?.skillHub, { ...release, revision: 1 });
    assert.deepEqual(catalog.list().find((skill) => skill.id === "abalign")?.skillHub, { ...release, revision: 1 });
    assert.match(catalog.readSkillMarkdown("abalign").content, /Follow the upstream guide\./u);

    const version = (await catalog.listSkillVersions("abalign"))[0];
    assert.ok(version, "the revision the hub wrote is listed");
    assert.equal(version.revision, 1);
    assert.deepEqual(version.provenance, { skillHub: release, source: "skill-hub" });

    const stored = JSON.parse(await readFile(resolve(revisionsOf(dataDir, "abalign"), "1", "revision.json"), "utf8"));
    assert.equal(stored.revision, 1);
    assert.deepEqual(stored.provenance, { skillHub: release, source: "skill-hub" });
  } finally {
    await dispose();
  }
});

test("a package wrapped in a directory of its own name installs the same way", async () => {
  const { catalog, dispose } = await freshCatalog();
  try {
    const bytes = Buffer.from(zipSync({ "abalign/SKILL.md": strToU8(hubMarkdown("abalign")) }));
    const installed = await catalog.installPackage(bytes, fromHub(bytes));
    assert.deepEqual(installed.status, "imported");
    assert.equal(installed.detail.id, "abalign");
    assert.equal(installed.detail.currentRevision, 1);
    assert.deepEqual(installed.detail.skillHub, { ...releaseOf(bytes), revision: 1 });
  } finally {
    await dispose();
  }
});

test("a release is written as the Skill its listing named, never as the one its package declares", async () => {
  const { catalog, dispose } = await freshCatalog();
  try {
    // The listing said abalign; the package's SKILL.md says another Skill.
    const bytes = hubZip("other-skill");
    await assert.rejects(
      catalog.installPackage(bytes, { ...fromHub(bytes), expectedSkillId: "abalign" }),
      (error: unknown) => error instanceof SkillCatalogError && error.code === "SKILL_HUB_CONTENT_CHANGED",
    );
    assert.equal(catalog.get("abalign"), undefined);
    assert.equal(catalog.get("other-skill"), undefined);
  } finally {
    await dispose();
  }
});

test("delivering the bytes that are already installed is not a new revision", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    const bytes = hubZip("abalign");
    await catalog.installPackage(bytes, fromHub(bytes));
    const again = await catalog.installPackage(bytes, fromHub(bytes));
    assert.deepEqual(again.status, "unchanged");
    assert.equal(again.detail.currentRevision, 1);
    assert.deepEqual(await revisionNumbers(dataDir, "abalign"), ["1"]);
  } finally {
    await dispose();
  }
});

test("new bytes from the hub become the next revision and keep the one before", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    await catalog.installPackage(hubZip("abalign", "First release."), fromHub(hubZip("abalign", "First release.")));
    const next = hubZip("abalign", "Second release.");
    const updated = await catalog.installPackage(next, fromHub(next, { version: "1.1.0" }, 1));
    assert.deepEqual(updated.status, "updated");
    assert.equal(updated.detail.currentRevision, 2);
    assert.deepEqual(updated.detail.skillHub, { ...releaseOf(next, { version: "1.1.0" }), revision: 2 });
    assert.match(catalog.readSkillMarkdown("abalign").content, /Second release\./u);
    assert.deepEqual(await revisionNumbers(dataDir, "abalign"), ["1", "2"]);
    const before = await readFile(resolve(revisionsOf(dataDir, "abalign"), "1", "package", "SKILL.md"), "utf8");
    assert.match(before, /First release\./u);
  } finally {
    await dispose();
  }
});

test("an update has to name the revision the caller read", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    await catalog.installPackage(hubZip("abalign"), fromHub(hubZip("abalign")));
    const second = hubZip("abalign", "Second release.");

    const unnamed = await refusalOfCall(catalog.installPackage(second, fromHub(second)));
    assert.equal(unnamed.code, "SKILL_VALIDATION");
    assert.match(unnamed.message, /expectedRevision/u);

    const stale = await refusalOfCall(catalog.installPackage(second, fromHub(second, {}, 7)));
    assert.equal(stale.code, "SKILL_CONFLICT");
    assert.match(stale.message, /expected 7, current 1/u);

    const notARevision = await refusalOfCall(catalog.installPackage(second, fromHub(second, {}, 0)));
    assert.equal(notARevision.code, "SKILL_VALIDATION");

    const missing = await refusalOfCall(catalog.installPackage(hubZip("astropy"), fromHub(hubZip("astropy"), {}, 1)));
    assert.equal(missing.code, "SKILL_CONFLICT");

    assert.equal(catalog.get("abalign")?.currentRevision, 1);
    assert.deepEqual(await revisionNumbers(dataDir, "abalign"), ["1"]);
    assert.equal(catalog.get("astropy"), undefined);
  } finally {
    await dispose();
  }
});

test("a built-in name stays read-only for the hub", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    const bytes = hubZip("literature-searcher");
    const refused = await refusalOfCall(catalog.installPackage(bytes, fromHub(bytes)));
    assert.equal(refused.code, "SKILL_READ_ONLY");
    assert.equal(catalog.get("literature-searcher")?.source, "built-in");
    assert.equal(catalog.get("literature-searcher")?.skillHub, undefined);
    assert.equal((await readdir(resolve(dataDir, "skills"))).includes("literature-searcher"), false);
  } finally {
    await dispose();
  }
});

test("a local edit keeps naming the hub release it followed", async () => {
  const { catalog, dispose } = await freshCatalog();
  try {
    await catalog.installPackage(hubZip("abalign"), fromHub(hubZip("abalign")));
    const edited = await catalog.updateSkillMarkdown("abalign", {
      content: catalog.readSkillMarkdown("abalign").content.replace("Follow the upstream guide.", "Edited on this machine."),
      expectedRevision: 1,
    });
    assert.equal(edited.currentRevision, 2);
    assert.equal(edited.skillHub?.revision, 1, "the release still names the revision the hub wrote");
    assert.equal(catalog.list().find((skill) => skill.id === "abalign")?.skillHub?.revision, 1);
    assert.equal((await catalog.listSkillVersions("abalign"))[0]?.provenance?.source, "manual");

    // The hub's next release lands once the caller names the edited revision.
    const next = hubZip("abalign", "Second release.");
    const updated = await catalog.installPackage(next, fromHub(next, {}, 2));
    assert.equal(updated.status, "updated");
    assert.deepEqual(updated.detail.skillHub, { ...releaseOf(next), revision: 3 });
  } finally {
    await dispose();
  }
});

test("a reload recovers each hub release from the stored revisions", async () => {
  const { catalog, dataDir, repository, dispose } = await freshCatalog();
  try {
    const abalignBytes = hubZip("abalign");
    const astropyBytes = hubZip("astropy");
    await catalog.installPackage(abalignBytes, fromHub(abalignBytes));
    await catalog.updateSkillMarkdown("abalign", {
      content: catalog.readSkillMarkdown("abalign").content.replace("Follow the upstream guide.", "Edited on this machine."),
      expectedRevision: 1,
    });
    await catalog.installPackage(astropyBytes, fromHub(astropyBytes, { assetId: "astronomy/astronomical_analysis/astropy" }));
    await catalog.createPackage({ name: "local-tool", description: "Written here.", instructions: "Do it." });

    const reloaded = new SkillCatalog(dataDir, repository);
    await reloaded.load();
    assert.equal(reloaded.get("abalign")?.currentRevision, 2);
    assert.deepEqual(reloaded.get("abalign")?.skillHub, { ...releaseOf(abalignBytes), revision: 1 });
    assert.deepEqual(reloaded.get("astropy")?.skillHub, { ...releaseOf(astropyBytes, { assetId: "astronomy/astronomical_analysis/astropy" }), revision: 1 });
    assert.equal(reloaded.get("local-tool")?.skillHub, undefined);
    assert.equal(reloaded.get("literature-searcher")?.skillHub, undefined);
  } finally {
    await dispose();
  }
});

test("a package that is not the release it claims to be is refused untouched", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    const bytes = hubZip("abalign");
    const sameLength = await refusalOfCall(catalog.installPackage(bytes, {
      provenance: { skillHub: hubRelease({ sha256: "0".repeat(64), size: bytes.length }), source: "skill-hub" },
    }));
    assert.equal(sameLength.code, "SKILL_HUB_CONTENT_CHANGED");
    assert.match(sameLength.message, /sha256 [0-9a-f]{12} against 000000000000/u);

    const sameDigest = await refusalOfCall(catalog.installPackage(bytes, {
      provenance: { skillHub: hubRelease({ sha256: sha256(bytes), size: bytes.length + 1 }), source: "skill-hub" },
    }));
    assert.equal(sameDigest.code, "SKILL_HUB_CONTENT_CHANGED");
    assert.match(sameDigest.message, new RegExp(`${bytes.length} bytes against ${bytes.length + 1}`, "u"));

    assert.equal(catalog.get("abalign"), undefined);
    await assertNoSkillWritten(dataDir);
  } finally {
    await dispose();
  }
});

test("a package the catalog refuses from an upload is refused from the hub too", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    const manyEntries: Record<string, Uint8Array> = { "SKILL.md": strToU8(hubMarkdown("many-files")) };
    for (let index = 0; index < 500; index += 1) manyEntries[`references/${index}.md`] = strToU8("#");
    const text = (value: string) => strToU8(value);
    const cases = [
      { code: "SKILL_VALIDATION", files: { "../escape.md": text("outside the package"), "SKILL.md": text(hubMarkdown("abalign")) }, message: /Unsafe skill package path: \.\.\/escape\.md/u, name: "a path that climbs out of the package" },
      { code: "SKILL_VALIDATION", files: { "SKILL.md": text(hubMarkdown("Not_A_Name")) }, message: /name must/u, name: "a name outside the rule" },
      { code: "SKILL_VALIDATION", files: { "README.md": text("# nothing") }, message: /SKILL\.md/u, name: "no SKILL.md at the root" },
      { code: "PAYLOAD_TOO_LARGE", files: manyEntries, message: /exceeds 500 entries/u, name: "more entries than the limit" },
    ];
    for (const { code, files, message, name } of cases) {
      const bytes = Buffer.from(zipSync(files));
      const refused = await refusalOfCall(catalog.installPackage(bytes, fromHub(bytes)));
      assert.equal(refused.code, code, name);
      assert.match(refused.message, message, name);
    }
    await assertNoSkillWritten(dataDir);
  } finally {
    await dispose();
  }
});

test("a hub release missing its facts is refused before anything is written", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    const bytes = hubZip("abalign");
    const releases = [
      undefined,
      hubRelease({ assetId: "" }),
      hubRelease({ version: "" }),
      hubRelease({ sha256: "abc" }),
      hubRelease({ size: 0 }),
      hubRelease({ size: 1859.5 }),
    ];
    for (const skillHub of releases) {
      const refused = await refusalOfCall(catalog.installPackage(bytes, { provenance: { skillHub, source: "skill-hub" } }));
      assert.equal(refused.code, "SKILL_VALIDATION");
      assert.match(refused.message, /Skill hub release/u);
    }
    assert.equal(catalog.get("abalign"), undefined);
    await assertNoSkillWritten(dataDir);
  } finally {
    await dispose();
  }
});

test("another source installs without a hub record, and deleting forgets the release", async () => {
  const { catalog, dispose } = await freshCatalog();
  try {
    const installed = await catalog.installPackage(hubZip("abalign"), { provenance: { source: "local-import" } });
    assert.equal(installed.status, "imported");
    assert.equal(installed.detail.skillHub, undefined);
    assert.equal(catalog.get("abalign")?.skillHub, undefined);

    const astropy = hubZip("astropy");
    await catalog.installPackage(astropy, fromHub(astropy));
    await catalog.delete("astropy");
    assert.equal(catalog.get("astropy"), undefined);
    const reinstalled = await catalog.installPackage(astropy, fromHub(astropy));
    assert.equal(reinstalled.detail.currentRevision, 1);
    assert.equal(reinstalled.detail.skillHub?.revision, 1);
  } finally {
    await dispose();
  }
});

test("a hub release over an upload of the same files makes the Skill hub-tracked", async () => {
  const { catalog, dispose } = await freshCatalog();
  try {
    const bytes = hubZip("abalign");
    await catalog.import("abalign.zip", bytes);
    assert.equal(catalog.get("abalign")?.source, "managed");
    assert.equal(catalog.get("abalign")?.skillHub, undefined);

    // The files are the ones the hub lists, but this revision did not come from
    // it, so the delivery is a change like any other: it has to name a revision.
    const unnamed = await refusalOfCall(catalog.installPackage(bytes, fromHub(bytes)));
    assert.equal(unnamed.code, "SKILL_VALIDATION");

    const adopted = await catalog.installPackage(bytes, fromHub(bytes, {}, 1));
    assert.deepEqual(adopted.status, "updated");
    assert.equal(adopted.detail.currentRevision, 2);
    assert.deepEqual(adopted.detail.skillHub, { ...releaseOf(bytes), revision: 2 });
  } finally {
    await dispose();
  }
});

test("the same files under another hub release write the next revision", async () => {
  const { catalog, dispose } = await freshCatalog();
  try {
    const first = hubZip("abalign");
    await catalog.installPackage(first, fromHub(first));
    // The same files packed differently are another release: another package,
    // another digest, and for the catalog another delivery to record.
    const repacked = Buffer.from(zipSync({ "SKILL.md": strToU8(hubMarkdown("abalign")) }, { mtime: new Date("2020-01-01T00:00:00Z") }));
    assert.notEqual(sha256(repacked), sha256(first));

    const unnamed = await refusalOfCall(catalog.installPackage(repacked, fromHub(repacked)));
    assert.equal(unnamed.code, "SKILL_VALIDATION");
    const rereleased = await catalog.installPackage(repacked, fromHub(repacked, { version: "1.1.0" }, 1));
    assert.deepEqual(rereleased.status, "updated");
    assert.equal(rereleased.detail.currentRevision, 2);
    assert.deepEqual(rereleased.detail.skillHub, { ...releaseOf(repacked, { version: "1.1.0" }), revision: 2 });
  } finally {
    await dispose();
  }
});

test("a retry of a release that is already installed is accepted whatever revision it names", async () => {
  const { catalog, dispose } = await freshCatalog();
  try {
    const first = hubZip("abalign", "First release.");
    const next = hubZip("abalign", "Second release.");
    await catalog.installPackage(first, fromHub(first));
    await catalog.installPackage(next, fromHub(next, {}, 1));
    // The retry repeats the first attempt word for word, including the
    // revision that attempt read before it was answered.
    const retry = await catalog.installPackage(next, fromHub(next, {}, 1));
    assert.deepEqual(retry.status, "unchanged");
    assert.equal(retry.detail.currentRevision, 2);
    assert.deepEqual(retry.detail.skillHub, { ...releaseOf(next), revision: 2 });
  } finally {
    await dispose();
  }
});


test("new skill packages reject missing resources, malformed UTF-8, long descriptions and unclosed fences", () => {
  const files = packageWithDescription("description: Valid package.");
  for (const body of ["[rubric](references/missing.md)", "```python\nprint(1)", "~~~python\nprint(1)", "```python\nprint(1)\n    ```", '<img src="missing.png">']) {
    files.set("guide.md", Buffer.from(body));
    assert.throws(() => validateSkillPackage(files), /missing resource|unclosed code fence/);
  }
  files.set("guide.md", Buffer.from([0xff]));
  assert.throws(() => validateSkillPackage(files), /invalid UTF-8/);
  assert.throws(() => validateSkillPackage(packageWithDescription(`description: ${"x".repeat(1025)}`)), /at most 1024/);
});

test("Markdown validation understands longer fences, nested resources, reference links and placeholders", () => {
  const files = packageWithDescription("description: Valid package.");
  files.set("guide.md", Buffer.from("````markdown\n```python\nx\n```\n````\n\n[ref][r] [template](<record.url>)\n\n[r]: references/rubric.md#score\n"));
  files.set("references/rubric.md", Buffer.from("[guide](../guide.md)\n\n> ~~~text\n> nested\n> ~~~\n"));
  assert.doesNotThrow(() => validateSkillPackage(files));
  files.delete("references/rubric.md");
  assert.throws(() => validateSkillPackage(files), /missing resource references\/rubric.md/);
});


test("package supporting JSON and YAML resources must parse; stored legacy revisions remain loadable", () => {
  const files = packageWithDescription("description: Valid package.");
  files.set("references/config.json", Buffer.from('{"x":'));
  assert.throws(() => validateSkillPackage(files), /invalid JSON resource/);
  assert.doesNotThrow(() => validateSkillPackage(files, { allowLegacyMarkdown: true }));
  files.set("references/config.json", Buffer.from('{"x":1}'));
  files.set("agents/config.yaml", Buffer.from('a: [unclosed'));
  assert.throws(() => validateSkillPackage(files), /invalid YAML resource/);
  files.set("agents/config.yaml", Buffer.from('a: [valid]'));
  assert.doesNotThrow(() => validateSkillPackage(files));
});


test("L1 source metadata validation rejects invalid names and descriptions without a built catalog", () => {
  for (const frontmatter of ["", 'description: ""', `description: ${"x".repeat(1025)}`]) {
    const bytes = packageWithDescription(frontmatter).get("SKILL.md");
    assert.ok(bytes);
    assert.throws(() => validateSkillSourceMetadata(bytes, "description-check"), /description/);
  }
  const bytes = packageWithDescription("description: Valid.").get("SKILL.md");
  assert.ok(bytes);
  assert.doesNotThrow(() => validateSkillSourceMetadata(bytes, "description-check"));
  assert.throws(() => validateSkillSourceMetadata(bytes, "renamed"), /name must match/);
});


test("Markdown resource targets list package paths in document order and nothing else", () => {
  const source = [
    "---", "name: probe", "description: Probe.", "---", "",
    "[guide](references/guide.md#top) [site](https://example.org/a) [anchor](#x) [template](<record.url>)",
    "[ref][r] ![plot](assets/plot.png) <a href=\"scripts/run.sh\">run</a>", "",
    "[r]: ./references/other.md", "",
  ].join("\n");
  assert.deepEqual(markdownResourceTargets(source), [
    "references/guide.md", "references/other.md", "assets/plot.png", "scripts/run.sh",
  ]);
  assert.deepEqual(markdownResourceTargets("[sibling](analysis.md)\n", "references/workflow.md"), ["references/analysis.md"]);
  assert.deepEqual(markdownResourceTargets("[site](https://example.org)\n"), []);
});

test("manual skill edits can repair missing links across revisions without admitting invalid resources", async () => {
  const { catalog, dispose } = await freshCatalog();
  try {
    const input = { name: "repair-links", description: "Repair a reference.", instructions: "[Reference](references/a.md) [Old](../../outside.md)" };
    const created = await catalog.createPackage({ ...input, resources: [{ path: "references/a.md", content: "Original" }] });
    const edited = await catalog.update(input.name, { ...input, expectedRevision: created.currentRevision, description: "Edited." });
    const moved = await catalog.renameFile(input.name, "references/a.md", { expectedRevision: edited.currentRevision, to: "references/b.md" });
    const fixed = await catalog.update(input.name, { ...input, expectedRevision: moved.currentRevision, instructions: "[Reference](references/b.md)" });
    assert.equal(fixed.currentRevision, 4);
    assert.equal(catalog.readCurrentResource(input.name, "references/b.md").content, "Original");
    await assert.rejects(catalog.updateFile(input.name, "references/b.md", {
      expectedRevision: fixed.currentRevision, content: "```python\nprint(1)",
    }), /unclosed code fence/);
  } finally { await dispose(); }
});

test("file mutation methods reject invalid expectedRevision as validation errors without changing the package", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    const skill = await catalog.createPackage({
      name: "revision-guard",
      description: "Revision validation.",
      instructions: "Use the reference.",
      resources: [{ path: "references/a.md", content: "Original" }],
    });
    const markdown = catalog.readSkillMarkdown(skill.id).content;
    const invalidCases: Array<{ label: string; expectedRevision?: unknown }> = [
      { label: "zero", expectedRevision: 0 },
      { label: "negative", expectedRevision: -1 },
      { label: "fraction", expectedRevision: 1.5 },
      { label: "string", expectedRevision: "1" },
      { label: "missing" },
    ];
    for (const invalid of invalidCases) {
      const revision = (invalid.label === "missing"
        ? {}
        : { expectedRevision: invalid.expectedRevision }) as unknown as { expectedRevision: number };
      const calls: Array<[string, () => Promise<unknown>]> = [
        ["updateSkillMarkdown", () => catalog.updateSkillMarkdown(skill.id, {
          content: markdown.replace("Use the reference.", "Changed."), ...revision,
        })],
        ["updateFile", () => catalog.updateFile(skill.id, "references/a.md", { content: "Changed", ...revision })],
        ["deleteFile", () => catalog.deleteFile(skill.id, "references/a.md", revision)],
        ["renameFile", () => catalog.renameFile(skill.id, "references/a.md", { to: "references/b.md", ...revision })],
      ];
      for (const [method, call] of calls) {
        const refused = await refusalOfCall(call());
        assert.equal(refused.code, "SKILL_VALIDATION", `${method} ${invalid.label}`);
        assert.match(refused.message, /expectedRevision must be a positive integer/u);
      }
    }

    const staleCalls: Array<[string, () => Promise<unknown>]> = [
      ["updateSkillMarkdown", () => catalog.updateSkillMarkdown(skill.id, { content: markdown, expectedRevision: 7 })],
      ["updateFile", () => catalog.updateFile(skill.id, "references/a.md", { content: "Changed", expectedRevision: 7 })],
      ["deleteFile", () => catalog.deleteFile(skill.id, "references/a.md", { expectedRevision: 7 })],
      ["renameFile", () => catalog.renameFile(skill.id, "references/a.md", { to: "references/b.md", expectedRevision: 7 })],
    ];
    for (const [method, call] of staleCalls) {
      const refused = await refusalOfCall(call());
      assert.equal(refused.code, "SKILL_CONFLICT", `${method} stale`);
      assert.match(refused.message, /expected 7, current 1/u);
    }

    assert.equal(catalog.get(skill.id)?.currentRevision, 1);
    assert.equal(catalog.readSkillMarkdown(skill.id).content, markdown);
    assert.equal(catalog.readCurrentResource(skill.id, "references/a.md").content, "Original");
    assert.deepEqual(await revisionNumbers(dataDir, skill.id), ["1"]);

    const updated = await catalog.updateFile(skill.id, "references/a.md", { content: "Updated", expectedRevision: 1 });
    assert.equal(updated.currentRevision, 2);
  } finally {
    await dispose();
  }
});
