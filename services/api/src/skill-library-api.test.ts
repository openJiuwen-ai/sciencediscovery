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
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";


import type {
  CommitSkillLibraryVersionResult,
  PublishSkillLibraryUpdateProposalResult,
  PublishSkillLibraryUpdateProposalsResult,
  SkillLibrary,
  SkillLibraryDiff,
  SkillLibrarySearchResult,
  SkillLibraryUpdateProposal,
  SkillLibraryVersion,
  SkillLibraryVersionSkillFileContent,
  SkillLibraryVersionSkillPackage,
} from "@sciencediscovery/schema";

import { SkillLibraryCatalog, SkillLibraryCatalogError } from "./skill-library-catalog.js";
import { handleSkillLibraryRequest, skillLibraryErrorStatus } from "./http/skill-libraries.js";

async function temporaryDataDir(): Promise<string> {
  const root = resolve(process.cwd(), ".tmp");
  await mkdir(root, { recursive: true });
  return await mkdtemp(resolve(root, "skill-library-api-test-"));
}

function skillPackage(name: string, description = "A test skill committed through HTTP.") {
  return {
    files: [{
      content: `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  version: 1.0.0\n---\n\n# ${name}\n`,
      path: "SKILL.md",
    }],
  };
}

async function apiJsonRequest<T>(
  catalog: SkillLibraryCatalog,
  path: string,
  init: { body?: unknown; method?: string } = {},
): Promise<{ body: T; status: number }> {
  const rawBody = init.body === undefined ? undefined : JSON.stringify(init.body);
  const request = Readable.from(rawBody === undefined ? [] : [Buffer.from(rawBody)]) as unknown as IncomingMessage;
  request.headers = {
    ...(rawBody === undefined ? {} : { "content-type": "application/json" }),
  };
  request.method = init.method ?? "GET";
  request.url = path;
  const result = await new Promise<{ body: string; status: number }>((resolveResult, reject) => {
    const response = {
      end(body?: string | Buffer) {
        resolveResult({
          body: Buffer.isBuffer(body) ? body.toString("utf8") : body ?? "",
          status: this.statusCode,
        });
      },
      statusCode: 200,
      writeHead(statusCode: number) {
        this.statusCode = statusCode;
      },
    } as ServerResponse;
    Promise.resolve(handleSkillLibraryRequest({
      catalog,
      request,
      response,
      url: new URL(path, "http://localhost"),
    })).then((handled) => {
      if (!handled) reject(new Error(`Unhandled skill library route: ${init.method ?? "GET"} ${path}`));
    }).catch(reject);
  });
  return { body: JSON.parse(result.body) as T, status: result.status };
}

test("skill library HTTP APIs create, dry-run, commit, diff, and rollback versions", async (context) => {
  const dataDir = await temporaryDataDir();
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const catalog = new SkillLibraryCatalog(dataDir);
  await catalog.load();

    const created = await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries", {
      body: { id: "http-library", name: "HTTP Library" },
      method: "POST",
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.id, "http-library");

    const listed = await apiJsonRequest<SkillLibrary[]>(catalog, "/api/skill-libraries");
    assert.deepEqual(listed.body.map((library) => library.id), ["http-library"]);

    const first = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/http-library/versions", {
      body: {
        author: { kind: "self-evolution", name: "test-loop" },
        operations: [
          { package: skillPackage("alpha-http-skill"), type: "upsert" },
          { package: skillPackage("beta-http-skill"), type: "upsert" },
        ],
      },
      method: "POST",
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.version?.skills.length, 2);

    const dryRun = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/http-library/versions", {
      body: {
        author: { kind: "user" },
        baseVersionId: first.body.version!.id,
        dryRun: true,
        operations: [
          { package: skillPackage("alpha-http-skill", "A revised test skill committed through HTTP."), type: "upsert" },
          { skillId: "beta-http-skill", type: "delete" },
        ],
      },
      method: "POST",
    });
    assert.equal(dryRun.status, 200);
    assert.equal(dryRun.body.diff.modified[0]?.skillId, "alpha-http-skill");
    assert.equal(dryRun.body.diff.deleted[0]?.skillId, "beta-http-skill");
    const afterDryRun = await apiJsonRequest<SkillLibraryVersion[]>(catalog, "/api/skill-libraries/http-library/versions");
    assert.equal(afterDryRun.body.length, 1);

    const second = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/http-library/versions", {
      body: {
        author: { kind: "user" },
        baseVersionId: first.body.version!.id,
        operations: [
          { package: skillPackage("alpha-http-skill", "A revised test skill committed through HTTP."), type: "upsert" },
          { skillId: "beta-http-skill", type: "delete" },
        ],
      },
      method: "POST",
    });
    assert.equal(second.status, 201);

    const search = await apiJsonRequest<SkillLibrarySearchResult>(catalog, "/api/skill-libraries/search", {
      body: {
        libraries: [{
          contentHash: second.body.version!.contentHash,
          libraryId: "http-library",
          priority: 2,
          versionId: second.body.version!.id,
        }],
        limit: 1,
        query: "revised test skill",
      },
      method: "POST",
    });
    assert.equal(search.status, 200);
    assert.deepEqual(search.body.candidates.map((candidate) => candidate.skill.id), ["alpha-http-skill"]);

    const diff = await apiJsonRequest<SkillLibraryDiff>(
      catalog,
      `/api/skill-libraries/http-library/versions/${first.body.version!.id}/diff/${second.body.version!.id}`,
    );
    assert.deepEqual(diff.body.modified.map((entry) => entry.skillId), ["alpha-http-skill"]);
    assert.deepEqual(diff.body.deleted.map((entry) => entry.skillId), ["beta-http-skill"]);

    const rollback = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/http-library/rollback", {
      body: {
        author: { kind: "user" },
        baseVersionId: second.body.version!.id,
        targetVersionId: first.body.version!.id,
      },
      method: "POST",
    });
    assert.equal(rollback.status, 201);
    assert.equal(rollback.body.version?.rollbackOfVersionId, first.body.version?.id);

    const current = await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries/http-library");
    assert.equal(current.body.headVersionId, rollback.body.version?.id);
});

test("skill library HTTP APIs return conflicts without publishing stale writes", async (context) => {
  const dataDir = await temporaryDataDir();
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const catalog = new SkillLibraryCatalog(dataDir);
  await catalog.load();
  await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries", {
      body: { id: "stale-http-library" },
      method: "POST",
    });
    const first = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/stale-http-library/versions", {
      body: {
        author: { kind: "user" },
        operations: [{ package: skillPackage("alpha-http-skill"), type: "upsert" }],
      },
      method: "POST",
    });
    const stale = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/stale-http-library/versions", {
      body: {
        author: { kind: "user" },
        operations: [{ package: skillPackage("beta-http-skill"), type: "upsert" }],
      },
      method: "POST",
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.conflicts[0]?.code, "STALE_BASE_VERSION");

    const current = await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries/stale-http-library");
    assert.equal(current.body.headVersionId, first.body.version?.id);
});

test("skill library HTTP APIs create, list, reject, and publish self-evolution proposals", async (context) => {
  const dataDir = await temporaryDataDir();
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const catalog = new SkillLibraryCatalog(dataDir);
  await catalog.load();
  await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries", {
    body: { id: "proposal-http-library" },
    method: "POST",
  });
  const first = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/proposal-http-library/versions", {
    body: {
      author: { kind: "user" },
      operations: [{ package: skillPackage("alpha-http-skill"), type: "upsert" }],
    },
    method: "POST",
  });

  const proposal = await apiJsonRequest<SkillLibraryUpdateProposal>(catalog, "/api/skill-libraries/proposal-http-library/proposals", {
    body: {
      author: { kind: "self-evolution" },
      baseVersionId: first.body.version!.id,
      dryRun: true,
      libraryId: "proposal-http-library",
      operations: [{ package: skillPackage("beta-http-skill"), type: "upsert" }],
      rationale: "Add the skill discovered by a failed run.",
      sourceRefs: [{ id: "run-http-1", kind: "run" }],
    },
    method: "POST",
  });
  assert.equal(proposal.status, 201);
  assert.equal(proposal.body.status, "pending");

  const listed = await apiJsonRequest<SkillLibraryUpdateProposal[]>(catalog, "/api/skill-library-proposals?libraryId=proposal-http-library");
  assert.deepEqual(listed.body.map((item) => item.id), [proposal.body.id]);

  const published = await apiJsonRequest<PublishSkillLibraryUpdateProposalResult>(catalog, `/api/skill-library-proposals/${proposal.body.id}/publish`, {
    method: "POST",
  });
  assert.equal(published.status, 201);
  assert.equal(published.body.proposal.status, "published");
  assert.equal(published.body.result.version?.skills.length, 2);

  await assert.rejects(
    apiJsonRequest<Record<string, unknown>>(catalog, `/api/skill-library-proposals/${proposal.body.id}/reject`, {
      method: "POST",
    }),
    /cannot be rejected/,
  );
});

test("skill library HTTP APIs publish selected self-evolution proposals as one version", async (context) => {
  const dataDir = await temporaryDataDir();
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const catalog = new SkillLibraryCatalog(dataDir);
  await catalog.load();
  await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries", {
    body: { id: "proposal-http-batch-library" },
    method: "POST",
  });
  const first = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/proposal-http-batch-library/versions", {
    body: {
      author: { kind: "user" },
      operations: [{ package: skillPackage("alpha-http-skill"), type: "upsert" }],
    },
    method: "POST",
  });
  const beta = await apiJsonRequest<SkillLibraryUpdateProposal>(catalog, "/api/skill-libraries/proposal-http-batch-library/proposals", {
    body: {
      author: { kind: "self-evolution" },
      baseVersionId: first.body.version!.id,
      dryRun: true,
      libraryId: "proposal-http-batch-library",
      operations: [{ package: skillPackage("beta-http-skill"), type: "upsert" }],
      rationale: "Add beta.",
      sourceRefs: [{ id: "run-http-1", kind: "run" }],
    },
    method: "POST",
  });
  const gamma = await apiJsonRequest<SkillLibraryUpdateProposal>(catalog, "/api/skill-libraries/proposal-http-batch-library/proposals", {
    body: {
      author: { kind: "self-evolution" },
      baseVersionId: first.body.version!.id,
      dryRun: true,
      libraryId: "proposal-http-batch-library",
      operations: [{ package: skillPackage("gamma-http-skill"), type: "upsert" }],
      rationale: "Add gamma.",
      sourceRefs: [{ id: "run-http-2", kind: "run" }],
    },
    method: "POST",
  });

  const published = await apiJsonRequest<PublishSkillLibraryUpdateProposalsResult>(catalog, "/api/skill-library-proposals/publish", {
    body: { proposalIds: [beta.body.id, gamma.body.id] },
    method: "POST",
  });
  assert.equal(published.status, 201);
  assert.deepEqual(published.body.proposals.map((proposal) => proposal.status), ["published", "published"]);
  assert.deepEqual(published.body.result.version?.skills.map((skill) => skill.id), ["alpha-http-skill", "beta-http-skill", "gamma-http-skill"]);
});

test("publishing an already-published proposal succeeds, reports its version, and creates nothing", async (context) => {
  const dataDir = await temporaryDataDir();
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const catalog = new SkillLibraryCatalog(dataDir);
  await catalog.load();
  await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries", {
    body: { id: "republish-http-library" },
    method: "POST",
  });
  const base = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/republish-http-library/versions", {
    body: {
      author: { kind: "user" },
      operations: [{ package: skillPackage("alpha-http-skill"), type: "upsert" }],
    },
    method: "POST",
  });
  const proposal = await apiJsonRequest<SkillLibraryUpdateProposal>(catalog, "/api/skill-libraries/republish-http-library/proposals", {
    body: {
      author: { kind: "self-evolution" },
      baseVersionId: base.body.version!.id,
      dryRun: true,
      libraryId: "republish-http-library",
      operations: [{ package: skillPackage("beta-http-skill"), type: "upsert" }],
      rationale: "Add beta.",
      sourceRefs: [{ id: "run-http-1", kind: "run" }],
    },
    method: "POST",
  });
  const first = await apiJsonRequest<PublishSkillLibraryUpdateProposalResult>(catalog, `/api/skill-library-proposals/${proposal.body.id}/publish`, {
    method: "POST",
  });
  assert.equal(first.status, 201);
  const versionsAfterFirst = await apiJsonRequest<SkillLibraryVersion[]>(catalog, "/api/skill-libraries/republish-http-library/versions");

  const retried = await apiJsonRequest<PublishSkillLibraryUpdateProposalResult>(catalog, `/api/skill-library-proposals/${proposal.body.id}/publish`, {
    method: "POST",
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.body.result.conflicts.length, 0);
  assert.equal(retried.body.result.version, undefined);
  assert.equal(retried.body.proposal.status, "published");
  assert.equal(retried.body.proposal.publishedVersionId, first.body.result.version!.id);
  const versionsAfterRetry = await apiJsonRequest<SkillLibraryVersion[]>(catalog, "/api/skill-libraries/republish-http-library/versions");
  assert.equal(versionsAfterRetry.body.length, versionsAfterFirst.body.length);
});

test("a mixed batch of published and pending proposals creates exactly one new version", async (context) => {
  const dataDir = await temporaryDataDir();
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const catalog = new SkillLibraryCatalog(dataDir);
  await catalog.load();
  await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries", {
    body: { id: "mixed-http-library" },
    method: "POST",
  });
  const base = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/mixed-http-library/versions", {
    body: {
      author: { kind: "user" },
      operations: [{ package: skillPackage("alpha-http-skill"), type: "upsert" }],
    },
    method: "POST",
  });
  const propose = async (id: string, runId: string) => await apiJsonRequest<SkillLibraryUpdateProposal>(catalog, "/api/skill-libraries/mixed-http-library/proposals", {
    body: {
      author: { kind: "self-evolution" },
      baseVersionId: base.body.version!.id,
      dryRun: true,
      libraryId: "mixed-http-library",
      operations: [{ package: skillPackage(id), type: "upsert" }],
      rationale: `Add ${id}.`,
      sourceRefs: [{ id: runId, kind: "run" }],
    },
    method: "POST",
  });
  const beta = await propose("beta-http-skill", "run-http-1");
  const gamma = await propose("gamma-http-skill", "run-http-2");
  const betaPublish = await apiJsonRequest<PublishSkillLibraryUpdateProposalResult>(catalog, `/api/skill-library-proposals/${beta.body.id}/publish`, {
    method: "POST",
  });
  const betaVersionId = betaPublish.body.result.version!.id;
  const versionsBefore = await apiJsonRequest<SkillLibraryVersion[]>(catalog, "/api/skill-libraries/mixed-http-library/versions");

  const mixed = await apiJsonRequest<PublishSkillLibraryUpdateProposalsResult>(catalog, "/api/skill-library-proposals/publish", {
    body: { proposalIds: [beta.body.id, gamma.body.id] },
    method: "POST",
  });
  assert.equal(mixed.status, 201);
  assert.equal(mixed.body.result.conflicts.length, 0);
  assert.deepEqual(mixed.body.proposals.map((item) => item.status), ["published", "published"]);
  // Only the still-pending proposal produced this version; the already-published
  // member keeps its earlier version and is not recorded as a producer.
  assert.deepEqual(mixed.body.result.version?.evaluation?.proposalIds, [gamma.body.id]);
  assert.equal(mixed.body.proposals[0]?.publishedVersionId, betaVersionId);
  assert.notEqual(mixed.body.proposals[1]?.publishedVersionId, betaVersionId);
  assert.deepEqual(mixed.body.result.version?.skills.map((skill) => skill.id), ["alpha-http-skill", "beta-http-skill", "gamma-http-skill"]);
  const versionsAfter = await apiJsonRequest<SkillLibraryVersion[]>(catalog, "/api/skill-libraries/mixed-http-library/versions");
  assert.equal(versionsAfter.body.length, versionsBefore.body.length + 1);

  const retried = await apiJsonRequest<PublishSkillLibraryUpdateProposalsResult>(catalog, "/api/skill-library-proposals/publish", {
    body: { proposalIds: [beta.body.id, gamma.body.id] },
    method: "POST",
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.body.result.version, undefined);
  assert.deepEqual(
    retried.body.proposals.map((item) => item.publishedVersionId),
    mixed.body.proposals.map((item) => item.publishedVersionId),
  );
  const versionsAfterRetry = await apiJsonRequest<SkillLibraryVersion[]>(catalog, "/api/skill-libraries/mixed-http-library/versions");
  assert.equal(versionsAfterRetry.body.length, versionsAfter.body.length);
});

test("rejected and unknown proposals remain errors that name the id and status", async (context) => {
  const dataDir = await temporaryDataDir();
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const catalog = new SkillLibraryCatalog(dataDir);
  await catalog.load();
  await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries", {
    body: { id: "rejected-http-library" },
    method: "POST",
  });
  const proposal = await apiJsonRequest<SkillLibraryUpdateProposal>(catalog, "/api/skill-libraries/rejected-http-library/proposals", {
    body: {
      author: { kind: "self-evolution" },
      dryRun: true,
      libraryId: "rejected-http-library",
      operations: [{ package: skillPackage("alpha-http-skill"), type: "upsert" }],
      rationale: "Add alpha.",
      sourceRefs: [{ id: "run-http-1", kind: "run" }],
    },
    method: "POST",
  });
  await apiJsonRequest<SkillLibraryUpdateProposal>(catalog, `/api/skill-library-proposals/${proposal.body.id}/reject`, { method: "POST" });
  await assert.rejects(
    apiJsonRequest<PublishSkillLibraryUpdateProposalsResult>(catalog, "/api/skill-library-proposals/publish", {
      body: { proposalIds: [proposal.body.id] },
      method: "POST",
    }),
    new RegExp(`${proposal.body.id} is rejected`),
  );
  await assert.rejects(
    apiJsonRequest<PublishSkillLibraryUpdateProposalsResult>(catalog, "/api/skill-library-proposals/publish", {
      body: { proposalIds: ["missing-proposal"] },
      method: "POST",
    }),
    /Skill library update proposal not found: missing-proposal/,
  );
});

test("published library versions serve immutable skill packages and files from the recorded hash", async (context) => {
  const dataDir = await temporaryDataDir();
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const catalog = new SkillLibraryCatalog(dataDir);
  await catalog.load();
  await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries", {
    body: { id: "package-http-library" },
    method: "POST",
  });
  const first = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/package-http-library/versions", {
    body: {
      author: { kind: "user" },
      operations: [{
        package: {
          files: [
            {
              content: "---\nname: source-http-skill\ndescription: Read the published source.\nmetadata:\n  version: 1.0.0\n---\n\n# Source\n\nRead the published source.\n",
              path: "SKILL.md",
            },
            { content: "reference bytes", path: "references/guide.md" },
          ],
        },
        type: "upsert",
      }],
    },
    method: "POST",
  });
  const versionId = first.body.version!.id;

  const skillPackageResponse = await apiJsonRequest<SkillLibraryVersionSkillPackage>(
    catalog,
    `/api/skill-libraries/package-http-library/versions/${versionId}/skills/source-http-skill`,
  );
  assert.equal(skillPackageResponse.status, 200);
  assert.equal(skillPackageResponse.body.versionId, versionId);
  assert.deepEqual(skillPackageResponse.body.files.map((file) => file.path), ["references/guide.md", "SKILL.md"]);

  const markdown = await apiJsonRequest<SkillLibraryVersionSkillFileContent>(
    catalog,
    `/api/skill-libraries/package-http-library/versions/${versionId}/skills/source-http-skill/files/SKILL.md`,
  );
  assert.equal(markdown.status, 200);
  assert.equal(markdown.body.encoding, "utf8");
  assert.match(markdown.body.content, /^---\nname: source-http-skill/);
  assert.equal(markdown.body.hash, createHash("sha256").update(markdown.body.content).digest("hex"));
  assert.equal(
    skillPackageResponse.body.files.find((file) => file.path === "SKILL.md")?.hash,
    markdown.body.hash,
  );

  const resource = await apiJsonRequest<SkillLibraryVersionSkillFileContent>(
    catalog,
    `/api/skill-libraries/package-http-library/versions/${versionId}/skills/source-http-skill/files/references%2Fguide.md`,
  );
  assert.equal(resource.body.content, "reference bytes");
  assert.equal(resource.body.size, Buffer.byteLength("reference bytes"));

  const missingVersionError = await apiJsonRequest<SkillLibraryVersionSkillPackage>(
    catalog,
    "/api/skill-libraries/package-http-library/versions/missing-version/skills/source-http-skill",
  ).then(() => assert.fail("missing version must reject"), (error: unknown) => error);
  assert.match(String(missingVersionError), /Skill library version not found: missing-version/);
  assert.ok(missingVersionError instanceof SkillLibraryCatalogError);
  assert.equal(missingVersionError.code, "SKILL_LIBRARY_NOT_FOUND");
  assert.equal(skillLibraryErrorStatus(missingVersionError), 404);

  const missingSkillError = await apiJsonRequest<SkillLibraryVersionSkillPackage>(
    catalog,
    `/api/skill-libraries/package-http-library/versions/${versionId}/skills/missing-skill`,
  ).then(() => assert.fail("missing skill must reject"), (error: unknown) => error);
  assert.match(String(missingSkillError), /Skill missing-skill is not present in library version/);
  assert.ok(missingSkillError instanceof SkillLibraryCatalogError);
  assert.equal(missingSkillError.code, "SKILL_LIBRARY_NOT_FOUND");
  assert.equal(skillLibraryErrorStatus(missingSkillError), 404);
  await assert.rejects(
    apiJsonRequest<SkillLibraryVersionSkillFileContent>(
      catalog,
      `/api/skill-libraries/package-http-library/versions/${versionId}/skills/source-http-skill/files/..%2F..%2Fsecret.txt`,
    ),
    /Unsafe skill package path/,
  );
  await assert.rejects(
    apiJsonRequest<SkillLibraryVersionSkillFileContent>(
      catalog,
      `/api/skill-libraries/package-http-library/versions/${versionId}/skills/source-http-skill/files/missing.md`,
    ),
    /Skill package file not found: missing.md/,
  );

  const second = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/package-http-library/versions", {
    body: {
      author: { kind: "user" },
      baseVersionId: versionId,
      operations: [{ skillId: "source-http-skill", type: "delete" }],
    },
    method: "POST",
  });
  assert.equal(second.status, 201);
  await assert.rejects(
    apiJsonRequest<SkillLibraryVersionSkillPackage>(
      catalog,
      `/api/skill-libraries/package-http-library/versions/${second.body.version!.id}/skills/source-http-skill`,
    ),
    /not present in library version/,
  );
  const stillReadable = await apiJsonRequest<SkillLibraryVersionSkillFileContent>(
    catalog,
    `/api/skill-libraries/package-http-library/versions/${versionId}/skills/source-http-skill/files/SKILL.md`,
  );
  assert.equal(stillReadable.status, 200);
  assert.match(stillReadable.body.content, /Read the published source/);
});

test("published package routes reject path-like version ids and untrusted package hashes", async (context) => {
  const dataDir = await temporaryDataDir();
  context.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const catalog = new SkillLibraryCatalog(dataDir);
  await catalog.load();
  await apiJsonRequest<SkillLibrary>(catalog, "/api/skill-libraries", {
    body: { id: "guarded-http-library" },
    method: "POST",
  });
  const first = await apiJsonRequest<CommitSkillLibraryVersionResult>(catalog, "/api/skill-libraries/guarded-http-library/versions", {
    body: {
      author: { kind: "user" },
      operations: [{ package: skillPackage("alpha-http-skill"), type: "upsert" }],
    },
    method: "POST",
  });
  const versionId = first.body.version!.id;

  const versionsDir = resolve(dataDir, "skill-libraries", "libraries", "guarded-http-library", "versions");
  const safeVersion = await catalog.getVersion("guarded-http-library", versionId);
  const writeVersionAt = async (filePath: string, id: string): Promise<void> => {
    await mkdir(resolve(filePath, ".."), { recursive: true });
    await writeFile(filePath, JSON.stringify({ ...safeVersion, id }));
  };

  // Each crafted version file would be read and served if the version id were
  // taken as a path. The file existing is what makes this test discriminate:
  // the guard, not a missing file, must cause the rejection.
  const relativeTarget = resolve(dataDir, "skill-libraries", "libraries", "evil-relative-version");
  await writeVersionAt(`${relativeTarget}.json`, "evil-relative-version");
  const absoluteTarget = resolve(dataDir, "absolute-version");
  await writeVersionAt(`${absoluteTarget}.json`, "evil-absolute-version");

  const relativeVersionId = "..%2F..%2Fevil-relative-version";
  await assert.rejects(
    apiJsonRequest<SkillLibraryVersionSkillPackage>(
      catalog,
      `/api/skill-libraries/guarded-http-library/versions/${relativeVersionId}/skills/alpha-http-skill`,
    ),
    /Skill library version not found/,
  );
  // The pre-existing metadata route is hardened by the same validation.
  await assert.rejects(
    apiJsonRequest<SkillLibraryVersion>(
      catalog,
      `/api/skill-libraries/guarded-http-library/versions/${relativeVersionId}`,
    ),
    /Skill library version not found/,
  );

  const absoluteVersionId = encodeURIComponent(absoluteTarget);
  await assert.rejects(
    apiJsonRequest<SkillLibraryVersionSkillFileContent>(
      catalog,
      `/api/skill-libraries/guarded-http-library/versions/${absoluteVersionId}/skills/alpha-http-skill/files/SKILL.md`,
    ),
    /Skill library version not found/,
  );
  await assert.rejects(
    apiJsonRequest<SkillLibraryVersion>(
      catalog,
      `/api/skill-libraries/guarded-http-library/versions/${absoluteVersionId}`,
    ),
    /Skill library version not found/,
  );

  for (const unsafeVersionId of ["%2E%2E%5Cevil", "C%3A%5Cevil"]) {
    await assert.rejects(
      apiJsonRequest<SkillLibraryVersionSkillPackage>(
        catalog,
        `/api/skill-libraries/guarded-http-library/versions/${unsafeVersionId}/skills/alpha-http-skill`,
      ),
      /Skill library version not found/,
    );
  }

  const outsideRoot = resolve(dataDir, "outside-catalog");
  await mkdir(resolve(outsideRoot, "package"), { recursive: true });
  await writeFile(resolve(outsideRoot, "package", "secret.txt"), "top secret");
  const craftVersion = async (id: string, hash: string): Promise<void> => {
    await writeFile(resolve(versionsDir, `${id}.json`), JSON.stringify({
      ...safeVersion,
      id,
      skills: [{ ...safeVersion.skills[0]!, hash }],
    }));
  };

  // An absolute hash would make packageRoot resolve outside the catalog root
  // if it were trusted; a malformed hash is equally unusable.
  await craftVersion("evil-absolute-version", outsideRoot);
  await assert.rejects(
    apiJsonRequest<SkillLibraryVersionSkillFileContent>(
      catalog,
      "/api/skill-libraries/guarded-http-library/versions/evil-absolute-version/skills/alpha-http-skill/files/secret.txt",
    ),
    /Invalid recorded skill package hash/,
  );
  await craftVersion("evil-malformed-version", "not-a-sha256");
  await assert.rejects(
    apiJsonRequest<SkillLibraryVersionSkillPackage>(
      catalog,
      "/api/skill-libraries/guarded-http-library/versions/evil-malformed-version/skills/alpha-http-skill",
    ),
    /Invalid recorded skill package hash/,
  );

  const stillReadable = await apiJsonRequest<SkillLibraryVersionSkillFileContent>(
    catalog,
    `/api/skill-libraries/guarded-http-library/versions/${versionId}/skills/alpha-http-skill/files/SKILL.md`,
  );
  assert.equal(stillReadable.status, 200);
  assert.match(stillReadable.body.content, /^---\nname: alpha-http-skill/);
});
