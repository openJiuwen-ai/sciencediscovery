// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { SkillHubRelease } from "@sciencediscovery/schema";
import { strToU8, zipSync } from "fflate";
import { packageFromUpload, SkillCatalog, SkillCatalogError, validateSkillPackage } from "./skills.js";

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

/** A package as the Skill hub serves one: a SKILL.md at the root. */
function hubPackage(name: string, body = "Follow the upstream guide."): Map<string, Buffer> {
  return new Map([["SKILL.md", Buffer.from(
    `---\nname: ${name}\ndescription: Use when a task needs ${name}.\nmetadata:\n  version: 1.0.0\n---\n\n# ${name}\n\n${body}\n`,
  )]]);
}

function hubRelease(overrides: Partial<SkillHubRelease> = {}): SkillHubRelease {
  return { assetId: "biology/bioinformatics/abalign", sha256: "1a".repeat(32), size: 1859, version: "snapshot-20261125", ...overrides };
}

/** What the installer is asked for when a release comes from the hub. */
const fromHub = (release: SkillHubRelease, expectedRevision?: number) => ({
  provenance: { skillHub: release, source: "skill-hub" as const },
  ...(expectedRevision === undefined ? {} : { expectedRevision }),
});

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
    const files = hubPackage("abalign");
    const release = hubRelease();
    const installed = await catalog.installPackage(files, fromHub(release));
    assert.deepEqual(installed.status, "imported");
    assert.equal(installed.detail.currentRevision, 1);
    assert.deepEqual(installed.detail.skillHub, { ...release, revision: 1 });
    assert.deepEqual(catalog.get("abalign")?.skillHub, { ...release, revision: 1 });
    assert.deepEqual(catalog.list().find((skill) => skill.id === "abalign")?.skillHub, { ...release, revision: 1 });

    const [version] = await catalog.listSkillVersions("abalign");
    assert.equal(version.revision, 1);
    assert.deepEqual(version.provenance, { skillHub: release, source: "skill-hub" });

    const stored = JSON.parse(await readFile(resolve(revisionsOf(dataDir, "abalign"), "1", "revision.json"), "utf8"));
    assert.equal(stored.revision, 1);
    assert.deepEqual(stored.provenance, { skillHub: release, source: "skill-hub" });
    assert.deepEqual(
      await readFile(resolve(revisionsOf(dataDir, "abalign"), "1", "package", "SKILL.md")),
      files.get("SKILL.md"),
    );
  } finally {
    await dispose();
  }
});

test("delivering the bytes that are already installed is not a new revision", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    await catalog.installPackage(hubPackage("abalign"), fromHub(hubRelease()));
    const again = await catalog.installPackage(hubPackage("abalign"), fromHub(hubRelease()));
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
    const first = hubPackage("abalign", "First release.");
    const next = hubRelease({ sha256: "2b".repeat(32), version: "1.1.0" });
    await catalog.installPackage(first, fromHub(hubRelease()));
    const updated = await catalog.installPackage(hubPackage("abalign", "Second release."), fromHub(next, 1));
    assert.deepEqual(updated.status, "updated");
    assert.equal(updated.detail.currentRevision, 2);
    assert.deepEqual(updated.detail.skillHub, { ...next, revision: 2 });
    assert.match(updated.detail.instructions, /Second release\./u);
    assert.equal(catalog.list().find((skill) => skill.id === "abalign")?.skillHub?.sha256, next.sha256);
    assert.deepEqual(await revisionNumbers(dataDir, "abalign"), ["1", "2"]);
    assert.deepEqual(
      await readFile(resolve(revisionsOf(dataDir, "abalign"), "1", "package", "SKILL.md")),
      first.get("SKILL.md"),
    );
  } finally {
    await dispose();
  }
});

test("an update has to name the revision the caller read", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    await catalog.installPackage(hubPackage("abalign"), fromHub(hubRelease()));
    const release = hubRelease({ sha256: "2b".repeat(32) });
    const second = hubPackage("abalign", "Second release.");

    const unnamed = await refusalOfCall(catalog.installPackage(second, fromHub(release)));
    assert.equal(unnamed.code, "SKILL_VALIDATION");
    assert.match(unnamed.message, /expectedRevision/u);

    const stale = await refusalOfCall(catalog.installPackage(second, fromHub(release, 7)));
    assert.equal(stale.code, "SKILL_CONFLICT");
    assert.match(stale.message, /expected 7, current 1/u);

    const notARevision = await refusalOfCall(catalog.installPackage(second, fromHub(release, 0)));
    assert.equal(notARevision.code, "SKILL_VALIDATION");

    const missing = await refusalOfCall(catalog.installPackage(hubPackage("astropy"), fromHub(release, 1)));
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
    const refused = await refusalOfCall(catalog.installPackage(hubPackage("literature-searcher"), fromHub(hubRelease())));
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
    await catalog.installPackage(hubPackage("abalign"), fromHub(hubRelease()));
    const edited = await catalog.updateSkillMarkdown("abalign", {
      content: catalog.readSkillMarkdown("abalign").content.replace("Follow the upstream guide.", "Edited on this machine."),
      expectedRevision: 1,
    });
    assert.equal(edited.currentRevision, 2);
    assert.equal(edited.skillHub?.revision, 1, "the release still names the revision the hub wrote");
    assert.equal(catalog.list().find((skill) => skill.id === "abalign")?.skillHub?.revision, 1);
    assert.equal((await catalog.listSkillVersions("abalign"))[0]?.provenance?.source, "manual");

    // The hub's next release lands once the caller names the edited revision.
    const next = hubRelease({ sha256: "2b".repeat(32) });
    const updated = await catalog.installPackage(hubPackage("abalign", "Second release."), fromHub(next, 2));
    assert.equal(updated.status, "updated");
    assert.deepEqual(updated.detail.skillHub, { ...next, revision: 3 });
  } finally {
    await dispose();
  }
});

test("a reload recovers each hub release from the stored revisions", async () => {
  const { catalog, dataDir, repository, dispose } = await freshCatalog();
  try {
    const abalign = hubRelease();
    const astropy = hubRelease({ assetId: "astronomy/astronomical_analysis/astropy", sha256: "3c".repeat(32) });
    await catalog.installPackage(hubPackage("abalign"), fromHub(abalign));
    await catalog.updateSkillMarkdown("abalign", {
      content: catalog.readSkillMarkdown("abalign").content.replace("Follow the upstream guide.", "Edited on this machine."),
      expectedRevision: 1,
    });
    await catalog.installPackage(hubPackage("astropy"), fromHub(astropy));
    await catalog.createPackage({ name: "local-tool", description: "Written here.", instructions: "Do it." });

    const reloaded = new SkillCatalog(dataDir, repository);
    await reloaded.load();
    assert.equal(reloaded.get("abalign")?.currentRevision, 2);
    assert.deepEqual(reloaded.get("abalign")?.skillHub, { ...abalign, revision: 1 });
    assert.deepEqual(reloaded.get("astropy")?.skillHub, { ...astropy, revision: 1 });
    assert.equal(reloaded.get("local-tool")?.skillHub, undefined);
    assert.equal(reloaded.get("literature-searcher")?.skillHub, undefined);
  } finally {
    await dispose();
  }
});

test("a package the catalog refuses from an upload is refused from the hub too", async () => {
  const { catalog, dataDir, dispose } = await freshCatalog();
  try {
    const tooMany = hubPackage("many-files");
    for (let index = 0; index < 500; index += 1) tooMany.set(`references/${index}.md`, Buffer.from("#"));
    const cases = [
      { code: "SKILL_VALIDATION", files: new Map([
        ["SKILL.md", hubPackage("abalign").get("SKILL.md")!],
        ["../escape.md", Buffer.from("outside the package")],
      ]), message: /Unsafe skill package path: \.\.\/escape\.md/u, name: "a path that climbs out of the package" },
      { code: "SKILL_VALIDATION", files: hubPackage("Not_A_Name"), message: /name must/u, name: "a name outside the rule" },
      { code: "SKILL_VALIDATION", files: new Map([["README.md", Buffer.from("# nothing")]]), message: /SKILL\.md/u, name: "no SKILL.md at the root" },
      { code: "PAYLOAD_TOO_LARGE", files: tooMany, message: /exceeds 500 files/u, name: "more files than the limit" },
    ];
    for (const { code, files, message, name } of cases) {
      const refused = await refusalOfCall(catalog.installPackage(files, fromHub(hubRelease())));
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
    const files = hubPackage("abalign");
    const releases = [
      undefined,
      hubRelease({ assetId: "" }),
      hubRelease({ version: "" }),
      hubRelease({ sha256: "abc" }),
      hubRelease({ size: 0 }),
      hubRelease({ size: 1859.5 }),
    ];
    for (const skillHub of releases) {
      const refused = await refusalOfCall(catalog.installPackage(files, { provenance: { skillHub, source: "skill-hub" } }));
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
    const installed = await catalog.installPackage(hubPackage("abalign"), { provenance: { source: "local-import" } });
    assert.equal(installed.status, "imported");
    assert.equal(installed.detail.skillHub, undefined);
    assert.equal(catalog.get("abalign")?.skillHub, undefined);

    await catalog.installPackage(hubPackage("astropy"), fromHub(hubRelease()));
    await catalog.delete("astropy");
    assert.equal(catalog.get("astropy"), undefined);
    const reinstalled = await catalog.installPackage(hubPackage("astropy"), fromHub(hubRelease()));
    assert.equal(reinstalled.detail.currentRevision, 1);
    assert.equal(reinstalled.detail.skillHub?.revision, 1);
  } finally {
    await dispose();
  }
});
