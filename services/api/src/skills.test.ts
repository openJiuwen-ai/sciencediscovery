// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

import { fileURLToPath } from "node:url";

import { strToU8, unzipSync, zipSync } from "fflate";

import {
  BUNDLED_SKILL_IDS,
  createDialogueSkillDraft,
  createSessionSkillDraft,
  discoverGitSkillRoots,
  packageFromUpload,
  parseSkillMarkdown,
  SKILL_LIMITS,
  SkillCatalog,
  SkillCatalogError,
  validateSkillPackage,
  validateGitSkillImportRequest,
} from "@sciencediscovery/specialist";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function markdown(name = "portable-skill", body = "# Instructions\n\nDo the portable thing."): Buffer {
  return Buffer.from(`---\nname: ${name}\ndescription: A portable test skill used for validation.\nmetadata:\n  version: 2.3.4\n---\n\n${body}\n`);
}

test("bundled skill registry covers all repository skill directories", async () => {
  const entries = await readdir(resolve(repositoryRoot, "skills"), { withFileTypes: true });
  const skillDirectories: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      await readFile(resolve(repositoryRoot, "skills", entry.name, "SKILL.md"));
    } catch {
      continue;
    }
    skillDirectories.push(entry.name);
  }
  skillDirectories.sort();

  assert.deepEqual(skillDirectories, [...BUNDLED_SKILL_IDS].sort());
});

async function temporaryDataDir(): Promise<string> {
  const root = resolve(repositoryRoot, ".tmp");
  await mkdir(root, { recursive: true });
  return await mkdtemp(resolve(root, "skill-catalog-test-"));
}

test("every bundled package in this checkout still validates", async () => {
  // `SkillCatalog.load` contains a broken package so startup survives one, which
  // would otherwise also hide a malformed `skills/*/SKILL.md` from this suite.
  // Asserting the real checkout has no failures keeps that defect a CI failure
  // while a deployment stays tolerant of it.
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    assert.deepEqual(catalog.loadFailures(), [], "a shipped bundled Skill package failed to load");
    for (const id of BUNDLED_SKILL_IDS) {
      assert.ok(catalog.get(id), `the bundled Skill ${id} is missing from the loaded catalog`);
    }
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("the Skills written from Stevin's method validate as bundled packages and load read-only", async () => {
  const dataDir = await temporaryDataDir();
  try {
    for (const id of ["adversarial-review", "claim-testing", "derivation-planning", "stevin-mathematics", "verbatim-citation"]) {
      assert.ok((BUNDLED_SKILL_IDS as readonly string[]).includes(id), `${id} is bundled`);
      const bytes = await readFile(resolve(repositoryRoot, "skills", id, "SKILL.md"));
      assert.ok(bytes.length <= SKILL_LIMITS.skillMarkdownBytes);
      const loaded = validateSkillPackage(new Map([["SKILL.md", bytes]]), { directoryName: id });
      assert.equal(loaded.detail.name, id);
      assert.deepEqual(Object.keys(loaded.detail.frontmatter).sort(), ["description", "metadata", "name"]);
      // The manifest a refresh from Stevin starts from: the commit checked against and what the Skill rests on.
      const metadata = loaded.detail.metadata ?? {};
      assert.equal(metadata.version, "1.0.0");
      assert.equal(metadata.source, "https://github.com/ThinkFlowLab/stevin");
      assert.match(String(metadata["source-commit"]), /^[0-9a-f]{40}$/);
      const prompts = String(metadata["source-prompts"]).split(" ");
      assert.ok(prompts.length > 0 && prompts.every((name) => /^[A-Z][A-Z_]*$/.test(name)), id);
      for (const name of prompts) assert.ok(loaded.detail.instructions.includes(`\`${name}\``), `${id} credits ${name}`);
      for (const value of Object.values(metadata)) assert.equal(typeof value, "string");
      assert.deepEqual(loaded.detail.diagnostics, []);
      assert.ok(loaded.detail.description.trim());
    }
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    for (const id of ["adversarial-review", "claim-testing", "derivation-planning", "stevin-mathematics", "verbatim-citation"]) {
      const skill = catalog.get(id);
      assert.equal(skill?.readOnly, true);
      assert.equal(skill?.version, "1.0.0");
    }
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("parses Agent Skills frontmatter and rejects invalid metadata", () => {
  const parsed = parseSkillMarkdown(markdown());
  assert.equal(parsed.frontmatter.name, "portable-skill");
  assert.match(parsed.instructions, /Do the portable thing/);

  assert.throws(
    () => validateSkillPackage(new Map([["SKILL.md", markdown("Invalid_Name")]]), { directoryName: "Invalid_Name" }),
    /name must contain/,
  );
  assert.throws(
    () => validateSkillPackage(new Map([["SKILL.md", markdown("portable-skill")]]), { directoryName: "different-name" }),
    /must match package directory/,
  );
});

test("loads legacy managed Skills without descriptions but rejects new packages without one", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    await catalog.createPackage({
      description: "A stored Skill created before description validation.",
      instructions: "# Legacy\n\nKeep this workflow available.",
      name: "legacy-description-skill",
    });
    const packagePath = resolve(dataDir, "skills", "legacy-description-skill", "revisions", "1", "package", "SKILL.md");
    const legacy = await readFile(packagePath, "utf8");
    await writeFile(packagePath, legacy.replace(/^description:.*\n/mu, ""));
    await rm(resolve(dataDir, "skills", "legacy-description-skill", "revisions", "1", "revision.json"));

    const reloaded = new SkillCatalog(dataDir, repositoryRoot);
    await reloaded.load();
    assert.equal(reloaded.get("legacy-description-skill")?.description, "");
    assert.throws(
      () => packageFromUpload("legacy-description.md", Buffer.from("---\nname: legacy-description-skill\n---\n\n# New\n")),
      /description must be a non-empty string/,
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("SKILL.md, a file and a folder are edited under the revision the editor saw", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const created = await catalog.createPackage({
      description: "Edited from the file editor.",
      instructions: "# Start\n\nBegin here.",
      name: "file-editor",
      resources: [
        { content: "# A", path: "references/a.md" },
        { content: "# B", path: "references/b.md" },
        { content: "print(1)", path: "scripts/run.py" },
      ],
    });

    // The editor reads the whole document, frontmatter included.
    const raw = catalog.readSkillMarkdown("file-editor");
    assert.equal(raw.revision, created.currentRevision);
    assert.match(raw.content, /name: file-editor/u);

    const saved = await catalog.updateSkillMarkdown("file-editor", {
      content: raw.content.replace("# Start", "# Replaced"),
      expectedRevision: raw.revision,
    });
    assert.equal(saved.currentRevision, raw.revision + 1);
    assert.match(saved.instructions, /# Replaced/u);

    const afterDelete = await catalog.deleteFile("file-editor", "references/a.md", {
      expectedRevision: saved.currentRevision,
    });
    assert.deepEqual(afterDelete.resources.map((resource) => resource.path).sort(), ["references/b.md", "scripts/run.py"]);

    // A whole folder moves with its files.
    const afterRename = await catalog.renameFile("file-editor", "references", {
      expectedRevision: afterDelete.currentRevision,
      to: "docs",
    });
    assert.deepEqual(afterRename.resources.map((resource) => resource.path).sort(), ["docs/b.md", "scripts/run.py"]);

    await assert.rejects(
      () => catalog.deleteFile("file-editor", "SKILL.md", { expectedRevision: afterRename.currentRevision }),
      /SKILL\.md cannot be deleted/u,
    );
    await assert.rejects(
      () => catalog.renameFile("file-editor", "docs/b.md", { expectedRevision: 1, to: "x.md" }),
      /revision conflict/u,
    );
    // A file may not take a folder's name: the writer would have to mkdir a
    // path a file occupies (or the reverse), which used to surface as EEXIST.
    await assert.rejects(
      () => catalog.renameFile("file-editor", "scripts/run.py", {
        expectedRevision: afterRename.currentRevision,
        to: "docs",
      }),
      /both a file and a folder/u,
    );
    await assert.rejects(
      () => catalog.updateFile("file-editor", "docs", {
        content: "not a folder",
        expectedRevision: afterRename.currentRevision,
      }),
      /both a file and a folder/u,
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an exported package is the archive the importer accepts back", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    await catalog.createPackage({
      description: "Portable enough to leave.",
      instructions: "# Instructions\n\nExport me.",
      name: "portable-export",
      resources: [
        { content: "guide", path: "references/guide.md" },
        { content: "script", path: "scripts/inert.py" },
      ],
    });

    const exported = catalog.exportPackage("portable-export");
    assert.equal(exported.filename, "portable-export.zip");
    assert.deepEqual(Object.keys(unzipSync(new Uint8Array(exported.bytes))).sort(), [
      "portable-export/SKILL.md",
      "portable-export/references/guide.md",
      "portable-export/scripts/inert.py",
    ]);
    // Keeping the archive shape a package has is what makes the export usable:
    // the same bytes import back, here or on another machine.
    const reimported = packageFromUpload("portable-export.zip", exported.bytes);
    assert.equal(reimported.detail.name, "portable-export");
    assert.deepEqual([...reimported.files.keys()].sort(), [
      "SKILL.md",
      "references/guide.md",
      "scripts/inert.py",
    ]);

    // Read-only says who may change a package, not who may copy it.
    const builtIn = catalog.exportPackage(BUNDLED_SKILL_IDS[0]!);
    const builtInEntries = unzipSync(new Uint8Array(builtIn.bytes));
    assert.ok(builtInEntries[`${BUNDLED_SKILL_IDS[0]}/SKILL.md`]?.length);

    assert.throws(
      () => catalog.exportPackage("missing-skill"),
      (error: unknown) => error instanceof SkillCatalogError && error.code === "SKILL_NOT_FOUND",
    );
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("discovers multiple Skills in common marketplace repository layouts", async () => {
  const checkout = await temporaryDataDir();
  try {
    await mkdir(resolve(checkout, "skills", "alpha"), { recursive: true });
    await mkdir(resolve(checkout, ".agents", "skills", "beta"), { recursive: true });
    await mkdir(resolve(checkout, ".claude", "skills", "gamma", "references"), { recursive: true });
    await writeFile(resolve(checkout, "skills", "alpha", "SKILL.md"), markdown("alpha"));
    await writeFile(resolve(checkout, ".agents", "skills", "beta", "SKILL.md"), markdown("beta"));
    await writeFile(resolve(checkout, ".claude", "skills", "gamma", "SKILL.md"), markdown("gamma"));
    await writeFile(resolve(checkout, ".claude", "skills", "gamma", "references", "guide.md"), "guide");

    assert.deepEqual(await discoverGitSkillRoots(checkout), [
      ".agents/skills/beta",
      ".claude/skills/gamma",
      "skills/alpha",
    ]);
    assert.deepEqual(await discoverGitSkillRoots(checkout, "skills/alpha"), ["skills/alpha"]);
    assert.deepEqual(await discoverGitSkillRoots(checkout, "skills"), ["skills/alpha"]);
  } finally {
    await rm(checkout, { force: true, recursive: true });
  }
});

test("keeps exact Git commit provenance through review and confirmation", async () => {
  const dataDir = await temporaryDataDir();
  const commit = "1234567890abcdef1234567890abcdef12345678";
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const draft = await catalog.createReviewDraft({
      description: "Imported marketplace workflow.",
      instructions: "# Workflow\n\nRun the imported workflow.",
      name: "marketplace-skill",
    }, {
      git: { commit, ref: "main", repositoryUrl: "https://example.com/skills.git", subdirectory: "skills/marketplace-skill" },
      source: "git",
    });
    assert.equal(draft.provenance?.git?.commit, commit);
    const detail = await catalog.getReviewDraft(draft.draftId);
    await catalog.confirmReviewDraft(draft.draftId, {
      expectedUpdatedAt: draft.updatedAt,
      files: detail!.files.map((file) => ({ content: file.content, path: file.path })),
    });
    const versions = await catalog.listSkillVersions("marketplace-skill");
    assert.equal(versions[0]?.provenance?.source, "git");
    assert.equal(versions[0]?.provenance?.git?.commit, commit);
    assert.equal(versions[0]?.provenance?.git?.subdirectory, "skills/marketplace-skill");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("creates reviewable dialogue and Session drafts without activating them", () => {
  const dialogue = createDialogueSkillDraft({ description: "Analyze an existing assay pipeline and validate its result." });
  assert.equal(dialogue.origin, "dialogue");
  assert.equal(dialogue.name, "analyze-an-existing-assay-pipeline-and-validate-its");
  assert.match(dialogue.instructions, /existing Python, R, or shell scripts/);

  const distilled = createSessionSkillDraft({
    messages: [
      { content: "Run the established normalization workflow.", createdAt: "2026-01-01T00:00:00.000Z", id: "m1", role: "user" },
      { content: "The workflow completed.", createdAt: "2026-01-01T00:01:00.000Z", id: "m2", role: "assistant" },
    ],
    request: { name: "normalized-assay" },
    runs: [],
    sessionTitle: "Normalized assay",
  });
  assert.equal(distilled.origin, "session");
  assert.match(distilled.sourceSummary, /2 messages/);
  assert.match(distilled.instructions, /not active until a user reviews/);
});

test("accepts credential-helper Git URLs and rejects embedded credentials or unsafe paths", () => {
  assert.deepEqual(validateGitSkillImportRequest({
    ref: "v1.2.0",
    repositoryUrl: "https://example.org/team/methods.git",
    subdirectory: "skills/pocket-method/",
  }), {
    ref: "v1.2.0",
    repositoryUrl: "https://example.org/team/methods.git",
    subdirectory: "skills/pocket-method",
  });
  assert.deepEqual(validateGitSkillImportRequest({
    repositoryUrl: "https://github.com/anthropics/skills/tree/main/skills",
  }), {
    ref: "main",
    repositoryUrl: "https://github.com/anthropics/skills.git",
    subdirectory: "skills",
  });
  assert.throws(
    () => validateGitSkillImportRequest({ repositoryUrl: "https://token@example.org/private.git" }),
    /credential helper/,
  );
  assert.throws(
    () => validateGitSkillImportRequest({ repositoryUrl: "https://example.org/repo.git", subdirectory: "../skill" }),
    /Unsafe skill package path/,
  );
});

test("package validation is path-safe and hashes the complete tree deterministically", () => {
  const left = validateSkillPackage(new Map([
    ["references/guide.md", Buffer.from("guide")],
    ["SKILL.md", markdown()],
  ]), { directoryName: "portable-skill" });
  const right = validateSkillPackage(new Map([
    ["SKILL.md", markdown()],
    ["references/guide.md", Buffer.from("guide")],
  ]), { directoryName: "portable-skill" });
  assert.equal(left.detail.hash, right.detail.hash);
  assert.equal(left.detail.declaredVersion, "2.3.4");
  assert.deepEqual(left.detail.resourceSummary, {
    bytes: 5,
    files: 1,
    kinds: { asset: 0, other: 0, reference: 1, script: 0 },
  });
  assert.throws(
    () => validateSkillPackage(new Map([
      ["SKILL.md", markdown()],
      ["../escape.txt", Buffer.from("no")],
    ])),
    /Unsafe skill package path/,
  );
});

test("imports a rooted ZIP and rejects traversal archives", () => {
  const archive = Buffer.from(zipSync({
    "portable-skill/SKILL.md": strToU8(markdown().toString("utf8")),
    "portable-skill/references/guide.md": strToU8("Reference text"),
    "portable-skill/scripts/unused.py": strToU8("raise RuntimeError('must stay inert')"),
  }));
  const loaded = packageFromUpload("portable-skill.zip", archive);
  assert.equal(loaded.detail.id, "portable-skill");
  assert.deepEqual(loaded.detail.resources.map((item) => item.path), [
    "references/guide.md",
    "scripts/unused.py",
  ]);

  const unsafe = Buffer.from(zipSync({
    "../escape.txt": strToU8("escape"),
    "portable-skill/SKILL.md": strToU8(markdown().toString("utf8")),
  }));
  assert.throws(() => packageFromUpload("unsafe.zip", unsafe), /Unsafe skill package path/);
});

test("creates an Agent-authored managed package with bounded text resources", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const created = await catalog.createPackage({
      description: "A reusable Agent-authored test workflow.",
      instructions: "# Workflow\n\nRead the supporting checklist when validation is needed.",
      metadata: { version: "1.0.0" },
      name: "agent-authored-skill",
      resources: [
        { content: "# Checklist\n\n- Verify the output.\n", path: "references/checklist.md" },
        { content: "print('portable helper')\n", path: "scripts/helper.py" },
      ],
    });

    assert.equal(created.currentRevision, 1);
    assert.equal(created.version, "1.0.0");
    assert.deepEqual(created.resources.map((resource) => resource.path), [
      "references/checklist.md",
      "scripts/helper.py",
    ]);
    assert.equal(
      catalog.resolve([created.id])[0]!.readResource("references/checklist.md").content,
      "# Checklist\n\n- Verify the output.\n",
    );
    await assert.rejects(catalog.createPackage({
      description: "Invalid duplicate SKILL.md resource.",
      instructions: "# Invalid",
      name: "invalid-agent-skill",
      resources: [{ content: "duplicate", path: "SKILL.md" }],
    }), /Duplicate skill package path/);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("keeps Agent-authored Skills inactive until a user confirms the reviewed files", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const draft = await catalog.createReviewDraft({
      description: "A review-gated Agent workflow.",
      instructions: "# Workflow\n\nCheck the proposed output.",
      name: "review-gated-skill",
      resources: [{ content: "original checklist", path: "references/checklist.md" }],
    });

    assert.equal(catalog.get("review-gated-skill"), undefined);
    assert.equal(draft.baseRevision, undefined);
    assert.equal(catalog.listReviewDrafts().length, 1);
    const reloadedCatalog = new SkillCatalog(dataDir, repositoryRoot);
    await reloadedCatalog.load();
    assert.equal(reloadedCatalog.listReviewDrafts().length, 1);
    const detail = await reloadedCatalog.getReviewDraft(draft.draftId);
    assert.deepEqual(detail?.baseFiles, []);
    assert.deepEqual(detail?.files.map((file) => file.path), ["SKILL.md", "references/checklist.md"]);

    const confirmed = await reloadedCatalog.confirmReviewDraft(draft.draftId, {
      expectedUpdatedAt: draft.updatedAt,
      files: detail!.files.map((file) => ({
        content: file.path === "references/checklist.md" ? "user-reviewed checklist" : file.content!,
        path: file.path,
      })),
    });
    assert.equal(confirmed.currentRevision, 1);
    assert.equal(reloadedCatalog.listReviewDrafts().length, 0);
    assert.equal(reloadedCatalog.readCurrentResource(confirmed.id, "references/checklist.md").content, "user-reviewed checklist");

    const revisionDraft = await reloadedCatalog.createReviewDraft({
      description: "A revised review-gated Agent workflow.",
      instructions: "# Workflow\n\nCheck the revised output.",
      name: "review-gated-skill",
    });
    assert.equal(revisionDraft.baseRevision, 1);
    const revisionDetail = await reloadedCatalog.getReviewDraft(revisionDraft.draftId);
    assert.ok(revisionDetail?.baseFiles.some((file) => file.path === "references/checklist.md"));
    const revised = await reloadedCatalog.confirmReviewDraft(revisionDraft.draftId, {
      expectedUpdatedAt: revisionDraft.updatedAt,
      files: revisionDetail!.files.map((file) => ({ content: file.content!, path: file.path })),
    });
    assert.equal(revised.currentRevision, 2);
    assert.deepEqual(revised.resources, []);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("keeps a reviewed Agent draft when its external Library publication fails", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const draft = await catalog.createReviewDraft({
      description: "A draft that must survive a failed Library commit.",
      instructions: "# Workflow\n\nPublish only after validation.",
      name: "publication-failure-skill",
    }, { sessionId: "session-source", source: "agent" });
    const detail = await catalog.getReviewDraft(draft.draftId);
    await assert.rejects(catalog.publishReviewDraft(draft.draftId, {
      expectedUpdatedAt: draft.updatedAt,
      files: detail!.files.map((file) => ({ content: file.content, path: file.path })),
    }, async (prepared) => {
      assert.equal(prepared.detail.id, "publication-failure-skill");
      assert.equal(prepared.provenance.sessionId, "session-source");
      throw new Error("Library commit failed");
    }), /Library commit failed/);
    assert.deepEqual(catalog.listReviewDrafts().map((candidate) => candidate.draftId), [draft.draftId]);
    assert.equal(catalog.get("publication-failure-skill"), undefined, "and nothing reached the Skill catalog");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a draft confirmed through a Library publication is also installed in the Skill catalog", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const draft = await catalog.createReviewDraft({
      description: "A draft a Library publication must make visible as a Skill.",
      instructions: "# Workflow\n\nLand in the Library and in the catalog.",
      name: "published-to-library-skill",
    }, { sessionId: "session-source", source: "agent" });
    const detail = await catalog.getReviewDraft(draft.draftId);
    let publishedId: string | undefined;
    const result = await catalog.publishReviewDraft(draft.draftId, {
      expectedUpdatedAt: draft.updatedAt,
      files: detail!.files.map((file) => ({ content: file.content, path: file.path })),
    }, async (prepared) => {
      publishedId = prepared.detail.id;
      return { libraryId: "project-skills", skillId: prepared.detail.id, versionId: "version-1" };
    });

    assert.equal(publishedId, "published-to-library-skill");
    assert.deepEqual(result, { libraryId: "project-skills", skillId: "published-to-library-skill", versionId: "version-1" });
    // The user confirmed a Skill, not merely a Library version: it has to be
    // listed and selectable, which is what the catalog drives.
    const installed = catalog.get("published-to-library-skill");
    assert.ok(installed, "the confirmed Skill is in the catalog");
    assert.equal(installed.currentRevision, 1);
    assert.ok(catalog.list().some((skill) => skill.id === "published-to-library-skill"), "and the Skills list returns it");
    assert.deepEqual(catalog.listReviewDrafts(), [], "the draft is consumed");

    const reloaded = new SkillCatalog(dataDir, repositoryRoot);
    await reloaded.load();
    assert.equal(reloaded.get("published-to-library-skill")?.currentRevision, 1, "and it survives a reload");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a Library publication refuses a colliding draft before it publishes anything", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    // The draft is opened while the name is free, then the same id lands in the
    // catalog through an import. Publishing would install over it, so the
    // publisher must never run — otherwise a Library version would record a
    // package the catalog refused.
    const draft = await catalog.createReviewDraft({
      description: "A draft whose name is taken before it is published.",
      instructions: "# Workflow\n\nThis must never reach the Library.",
      name: "collision-skill",
    }, { sessionId: "session-source", source: "agent" });
    const archive = Buffer.from(zipSync({
      "collision-skill/SKILL.md": strToU8(markdown("collision-skill").toString("utf8")),
    }));
    await catalog.import("collision-skill.zip", archive);
    assert.equal(catalog.get("collision-skill")?.currentRevision, 1, "the import installed it first");

    const detail = await catalog.getReviewDraft(draft.draftId);
    let published = false;
    await assert.rejects(catalog.publishReviewDraft(draft.draftId, {
      expectedUpdatedAt: draft.updatedAt,
      files: detail!.files.map((file) => ({ content: file.content, path: file.path })),
    }, async () => {
      published = true;
      return { libraryId: "project-skills", skillId: "unexpected", versionId: "v1" };
    }), SkillCatalogError);
    assert.equal(published, false, "the publisher never ran");
    assert.deepEqual(catalog.listReviewDrafts().map((candidate) => candidate.draftId), [draft.draftId], "and the draft survives");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("updates one pending Agent Skill draft and compares it with the previous proposal", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const first = await catalog.createReviewDraft({
      description: "The first proposed workflow.",
      instructions: "# Workflow\n\nCheck the first proposal.",
      name: "revised-agent-skill",
      resources: [{ content: "first guide", path: "references/guide.md" }],
    }, { sessionId: "session-agent-first", source: "agent" });
    const revised = await catalog.createReviewDraft({
      description: "The revised proposed workflow.",
      instructions: "# Workflow\n\nCheck the revised proposal.",
      name: "revised-agent-skill",
      resources: [{ content: "revised guide", path: "references/guide.md" }],
    }, { sessionId: "session-agent-revised", source: "agent" });

    assert.equal(revised.draftId, first.draftId);
    assert.equal(revised.comparisonSource, "previous-agent-draft");
    assert.equal(catalog.listReviewDrafts().length, 1);
    const detail = await catalog.getReviewDraft(revised.draftId);
    assert.equal(detail?.comparisonSource, "previous-agent-draft");
    assert.match(detail?.baseFiles.find((file) => file.path === "SKILL.md")?.content ?? "", /first proposal/);
    assert.match(detail?.files.find((file) => file.path === "SKILL.md")?.content ?? "", /revised proposal/);
    assert.equal(detail?.baseFiles.find((file) => file.path === "references/guide.md")?.content, "first guide");
    assert.equal(detail?.files.find((file) => file.path === "references/guide.md")?.content, "revised guide");
    const versions = await catalog.listSkillVersions("revised-agent-skill");
    assert.deepEqual(versions.map((version) => version.label), ["Current pending proposal", "Agent proposal 1"]);
    assert.deepEqual(versions.map((version) => version.provenance?.sessionId), ["session-agent-revised", "session-agent-first"]);
    const previousProposal = await catalog.getSkillVersion("revised-agent-skill", versions[1]!.id);
    const currentProposal = await catalog.getSkillVersion("revised-agent-skill", versions[0]!.id);
    assert.match(previousProposal.files.find((file) => file.path === "SKILL.md")?.content ?? "", /first proposal/);
    assert.match(currentProposal.files.find((file) => file.path === "SKILL.md")?.content ?? "", /revised proposal/);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("combines separately named Agent drafts into one stable Skill version history", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const standard = await catalog.createReviewDraft({
      description: "Standard literature survey proposal.",
      instructions: "# Standard\n\nRun the standard survey.",
      metadata: { version: "standard" },
      name: "literature-survey",
    }, { source: "manual" });
    const lite = await catalog.createReviewDraft({
      description: "Lightweight literature survey proposal.",
      instructions: "# Lite\n\nRun the lightweight survey.",
      metadata: { version: "lite" },
      name: "literature-survey-lite",
    });
    const systematic = await catalog.createReviewDraft({
      description: "Systematic literature survey proposal.",
      instructions: "# Systematic\n\nRun the systematic survey.",
      metadata: { version: "systematic" },
      name: "literature-survey-systematic",
    });

    const merged = await catalog.mergeReviewDrafts({
      draftIds: [standard.draftId, lite.draftId, systematic.draftId],
      targetDraftId: standard.draftId,
    });

    assert.equal(merged.draftId, standard.draftId);
    assert.equal(merged.name, "literature-survey");
    assert.deepEqual(catalog.listReviewDrafts().map((draft) => draft.name), ["literature-survey"]);
    const versions = await catalog.listSkillVersions("literature-survey");
    assert.deepEqual(versions.map((version) => version.label), [
      "Current pending proposal",
      "Agent proposal 2",
      "Agent proposal 1",
    ]);
    for (const version of versions) {
      const snapshot = await catalog.getSkillVersion("literature-survey", version.id);
      const parsed = parseSkillMarkdown(Buffer.from(snapshot.files.find((file) => file.path === "SKILL.md")!.content!));
      assert.equal(parsed.frontmatter.name, "literature-survey");
    }
    const selectedVersion = versions[2]!;
    const selectedSnapshot = await catalog.getSkillVersion("literature-survey", selectedVersion.id);
    const confirmed = await catalog.confirmReviewDraft(merged.draftId, {
      expectedUpdatedAt: merged.updatedAt,
      files: selectedSnapshot.files.map(({ binary, content, encodedContent, path }) => ({
        ...(binary ? { binary } : {}),
        ...(content === undefined ? {} : { content }),
        ...(encodedContent === undefined ? {} : { encodedContent }),
        path,
      })),
      sourceVersionId: selectedVersion.id,
    });
    assert.equal(confirmed.id, "literature-survey");
    assert.match(confirmed.instructions, /# Standard/);
    assert.equal((await catalog.listSkillVersions("literature-survey"))[0]?.provenance?.source, "manual");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("merges drafts that share a timestamp in the order they were listed", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const names = ["survey-first", "survey-second", "survey-third"];
    const draftIds: string[] = [];
    const create = new SkillCatalog(dataDir, repositoryRoot);
    await create.load();
    for (const name of names) {
      const draft = await create.createReviewDraft({
        description: `A ${name} literature survey proposal.`,
        instructions: `# ${name}\n\nRun the ${name} survey.`,
        metadata: { version: name },
        name,
      });
      draftIds.push(draft.draftId);
    }
    // Three drafts created back to back land in the same millisecond most of
    // the time; force the tie so the ordering is tested rather than the clock.
    const shared = "2026-01-01T00:00:00.000Z";
    for (const draftId of draftIds) {
      const path = resolve(dataDir, "skills", ".drafts", `${draftId}.json`);
      const stored = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      await writeFile(path, JSON.stringify({ ...stored, createdAt: shared, updatedAt: shared }));
    }

    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const merged = await catalog.mergeReviewDrafts({ draftIds, targetDraftId: draftIds[0]! });
    const versions = await catalog.listSkillVersions(merged.name);
    // Newest first, so the draft listed first is the oldest proposal. Before
    // the tie was broken by list order it was broken by a random id, which put
    // an arbitrary one of the three here.
    const oldest = await catalog.getSkillVersion(merged.name, versions.at(-1)!.id);
    const parsed = parseSkillMarkdown(
      Buffer.from(oldest.files.find((file) => file.path === "SKILL.md")!.content!),
    );
    assert.match(parsed.instructions, /# survey-first/);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("lists every managed revision and edits any UTF-8 package file as a new revision", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const created = await catalog.createPackage({
      description: "A versioned resource workflow.",
      instructions: "# Workflow\n\nUse the guide.",
      name: "versioned-resource-skill",
      resources: [{ content: "guide version one", path: "references/guide.md" }],
    });
    const updated = await catalog.updateFile("versioned-resource-skill", "references/guide.md", {
      content: "guide version two",
      expectedRevision: created.currentRevision,
      sourceSessionId: "session-manual-edit",
    });

    assert.equal(updated.currentRevision, 2);
    const versions = await catalog.listSkillVersions("versioned-resource-skill");
    assert.deepEqual(versions.map((version) => version.id), ["revision:2", "revision:1"]);
    assert.equal(versions[0]?.provenance?.source, "manual");
    assert.equal(versions[0]?.provenance?.sessionId, "session-manual-edit");
    const first = await catalog.getSkillVersion("versioned-resource-skill", "revision:1");
    const second = await catalog.getSkillVersion("versioned-resource-skill", "revision:2");
    assert.equal(first.files.find((file) => file.path === "references/guide.md")?.content, "guide version one");
    assert.equal(second.files.find((file) => file.path === "references/guide.md")?.content, "guide version two");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("consolidates legacy duplicate drafts into one review with a proposal diff", async () => {
  const dataDir = await temporaryDataDir();
  const draftRoot = resolve(dataDir, "skills", ".drafts");
  const firstId = "11111111-1111-4111-8111-111111111111";
  const latestId = "22222222-2222-4222-8222-222222222222";
  try {
    await mkdir(draftRoot, { recursive: true });
    await writeFile(resolve(draftRoot, `${firstId}.json`), JSON.stringify({
      createdAt: "2026-08-20T01:00:00.000Z",
      draftId: firstId,
      files: [{ content: "first proposal", path: "SKILL.md" }],
      name: "legacy-duplicate-skill",
      updatedAt: "2026-08-20T01:00:00.000Z",
    }));
    await writeFile(resolve(draftRoot, `${latestId}.json`), JSON.stringify({
      createdAt: "2026-08-20T02:00:00.000Z",
      draftId: latestId,
      files: [{ content: "latest proposal", path: "SKILL.md" }],
      name: "legacy-duplicate-skill",
      updatedAt: "2026-08-20T02:00:00.000Z",
    }));

    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    assert.deepEqual(catalog.listReviewDrafts().map((draft) => draft.draftId), [latestId]);
    const detail = await catalog.getReviewDraft(latestId);
    assert.equal(detail?.comparisonSource, "previous-agent-draft");
    assert.equal(detail?.baseFiles[0]?.content, "first proposal");
    assert.equal(detail?.files[0]?.content, "latest proposal");
    assert.deepEqual(await readdir(draftRoot), [`${latestId}.json`]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an imported script that declares an interpreter stays executable", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const archive = Buffer.from(zipSync({
      "shebang-skill/SKILL.md": strToU8(markdown("shebang-skill").toString("utf8")),
      "shebang-skill/scripts/run.py": strToU8("#!/usr/bin/env python3\nprint('run')\n"),
      "shebang-skill/scripts/plain.py": strToU8("print('plain')\n"),
    }));
    const imported = await catalog.import("shebang-skill.zip", archive);
    const packageRoot = resolve(dataDir, "skills", imported.id, "revisions", "1", "package");
    const runMode = (await stat(resolve(packageRoot, "scripts/run.py"))).mode;
    const plainMode = (await stat(resolve(packageRoot, "scripts/plain.py"))).mode;
    assert.ok(runMode & 0o100, "the shebang script is not executable");
    assert.equal(plainMode & 0o100, 0, "a script without a shebang was made executable");
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an update keeps allowed-tools declared as a sequence", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const created = await catalog.createPackage({
      allowedTools: ["Read", "Grep"],
      description: "A skill with a tool sequence.",
      instructions: "# Use the tools\n",
      name: "tool-sequence",
    });
    assert.deepEqual(created.frontmatter["allowed-tools"], ["Read", "Grep"]);

    const updated = await catalog.update("tool-sequence", {
      allowedTools: ["Read", "Grep"],
      description: "An edited skill with a tool sequence.",
      expectedRevision: 1,
      instructions: "# Use the tools\n",
      name: "tool-sequence",
    });
    assert.deepEqual(updated.frontmatter["allowed-tools"], ["Read", "Grep"]);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a package at the checkout root can be imported", async () => {
  const dataDir = await temporaryDataDir();
  const checkout = await mkdtemp(resolve(tmpdir(), "git-root-"));
  const commit = "0123456789abcdef0123456789abcdef01234567";
  try {
    await writeFile(resolve(checkout, "SKILL.md"), "---\nname: root-skill\ndescription: A package at the repository root.\n---\n\n# Root\n");
    const catalog = new SkillCatalog(dataDir, repositoryRoot, {
      checkoutGit: async (_importRoot, input) => ({
        checkout,
        commit,
        normalized: validateGitSkillImportRequest(input),
        partial: false,
      }),
    });
    await catalog.load();
    const inspection = await catalog.inspectGitRepository({
      repositoryUrl: "https://example.invalid/org/skills.git",
    });
    assert.deepEqual(inspection.candidates.map((candidate) => candidate.subdirectory), ["."]);

    const imported = await catalog.importFromGit({
      commit,
      repositoryUrl: "https://example.invalid/org/skills.git",
      subdirectory: ".",
    });
    assert.equal(imported.id, "root-skill");
  } finally {
    await rm(checkout, { force: true, recursive: true });
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("a restart clears checkouts an inspection left under .imports", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const stale = resolve(dataDir, "skills", ".imports", "stale-checkout");
    await mkdir(stale, { recursive: true });
    await writeFile(resolve(stale, "SKILL.md"), "# stale\n");

    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    await assert.rejects(readFile(resolve(stale, "SKILL.md")), /ENOENT/);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("an imported name that is taken installs under the next free name", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const archive = Buffer.from(zipSync({
      "portable-skill/SKILL.md": strToU8(markdown().toString("utf8")),
      "portable-skill/references/guide.md": strToU8("one"),
    }));

    const first = await catalog.import("portable-skill.zip", archive);
    assert.equal(first.id, "portable-skill");
    await assert.rejects(
      catalog.import("portable-skill.zip", archive),
      (error: unknown) => error instanceof SkillCatalogError && error.code === "SKILL_CONFLICT",
    );
    const second = await catalog.import("portable-skill.zip", archive, { onDuplicate: "rename" });
    assert.equal(second.id, "portable-skill-2");
    assert.equal(second.name, "portable-skill-2");
    assert.equal(second.frontmatter.name, "portable-skill-2");
    assert.deepEqual(second.resources.map((resource) => resource.path), ["references/guide.md"]);

    const reloaded = new SkillCatalog(dataDir, repositoryRoot);
    await reloaded.load();
    assert.equal(reloaded.get("portable-skill")?.currentRevision, 1);
    assert.equal(reloaded.get("portable-skill-2")?.currentRevision, 1);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("persists immutable managed revisions and enforces optimistic concurrency", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const evidenceBrief = catalog.get("life-science-evidence-brief");
    assert.equal(evidenceBrief?.readOnly, true);
    assert.equal(evidenceBrief?.version, "1.3.0");
    assert.match(evidenceBrief?.instructions ?? "", /Funding\/COI: not found in retrieved metadata/);
    assert.match(evidenceBrief?.instructions ?? "", /Never infer funding sources or competing interests/);
    const methodSkill = catalog.get("structure-pocket-inspection");
    assert.equal(methodSkill?.readOnly, true);
    assert.deepEqual(methodSkill?.resources.map((resource) => resource.path), ["scripts/inspect_pdb.py"]);

    const archive = Buffer.from(zipSync({
      "portable-skill/SKILL.md": strToU8(markdown().toString("utf8")),
      "portable-skill/references/guide.md": strToU8("revision one"),
      "portable-skill/scripts/unused.py": strToU8("print('not run')"),
    }));
    const imported = await catalog.import("portable-skill.zip", archive);
    assert.equal(imported.currentRevision, 1);
    const frozen = catalog.resolve(["portable-skill"])[0]!;
    assert.equal(frozen.metadata.version, "2.3.4");

    const updated = await catalog.update("portable-skill", {
      description: "A portable test skill used after editing.",
      expectedRevision: 1,
      instructions: "# Updated\n\nUse the preserved reference.",
      metadata: { version: "2.4.0" },
      name: "portable-skill",
    });
    assert.equal(updated.currentRevision, 2);
    assert.equal(updated.resources.length, 2);
    assert.equal(frozen.readResource("references/guide.md").revision, 1);
    assert.equal(
      Buffer.from(frozen.readPackageFiles().find((file) => file.path === "scripts/unused.py")!.bytes).toString("utf8"),
      "print('not run')",
    );
    assert.throws(
      () => frozen.readResource("../escape.txt"),
      /Unsafe skill package path/,
    );
    await assert.rejects(
      catalog.update("portable-skill", {
        description: "Stale edit",
        expectedRevision: 1,
        instructions: "# Stale",
        name: "portable-skill",
      }),
      (error: unknown) => error instanceof SkillCatalogError && error.code === "SKILL_CONFLICT",
    );

    const reloaded = new SkillCatalog(dataDir, repositoryRoot);
    await reloaded.load();
    assert.equal(reloaded.get("portable-skill")?.currentRevision, 2);
    const restored = await reloaded.resolveRevision({
      hash: frozen.hash,
      id: frozen.id,
      revision: frozen.revision,
      version: frozen.version,
    });
    assert.equal(restored.metadata.version, "2.3.4");
    assert.equal(restored.readResource("references/guide.md").revision, 1);
    await assert.rejects(
      reloaded.resolveRevision({ ...frozen, hash: "sha256:not-the-frozen-package" }),
      (error: unknown) => error instanceof SkillCatalogError && error.code === "SKILL_CONFLICT",
    );
    assert.equal(reloaded.readCurrentResource("portable-skill", "references/guide.md").content, "revision one");
    assert.equal(
      await readFile(resolve(dataDir, "skills", "portable-skill", "revisions", "1", "package", "scripts", "unused.py"), "utf8"),
      "print('not run')",
    );
    await writeFile(
      resolve(dataDir, "skills", "portable-skill", "revisions", "1", "package", "scripts", "unused.py"),
      "print('live disk edit')",
    );
    const frozenBytesAfterLiveEdit = frozen.readPackageFiles();
    assert.equal(
      Buffer.from(frozenBytesAfterLiveEdit.find((file) => file.path === "scripts/unused.py")!.bytes).toString("utf8"),
      "print('not run')",
    );
    assert.ok(frozenBytesAfterLiveEdit.some((file) => file.path === "SKILL.md"));

    await reloaded.delete("portable-skill");
    assert.equal(reloaded.get("portable-skill"), undefined);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});

test("complete frozen Skill package files bypass the text read limit and remain immutable", async () => {
  const dataDir = await temporaryDataDir();
  try {
    const catalog = new SkillCatalog(dataDir, repositoryRoot);
    await catalog.load();
    const largeBinary = Buffer.alloc(SKILL_LIMITS.runtimeTextBytes + 1, 0xff);
    const archive = Buffer.from(zipSync({
      "large-resource-skill/SKILL.md": strToU8(markdown("large-resource-skill").toString("utf8")),
      "large-resource-skill/scripts/large.bin": largeBinary,
    }));
    await catalog.import("large-resource-skill.zip", archive);
    const frozen = catalog.resolve(["large-resource-skill"])[0]!;

    assert.throws(
      () => frozen.readResource("scripts/large.bin"),
      /exceeds .* text bytes/,
    );
    const first = frozen.readPackageFiles().find((file) => file.path === "scripts/large.bin")!;
    assert.equal(first.size, largeBinary.length);
    assert.deepEqual(Buffer.from(first.bytes), largeBinary);
    first.bytes[0] = 0;
    assert.equal(frozen.readPackageFiles().find((file) => file.path === "scripts/large.bin")!.bytes[0], 0xff);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
});
