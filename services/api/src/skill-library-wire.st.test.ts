// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type {
  CommitSkillLibraryVersionRequest,
  CommitSkillLibraryVersionResult,
  SkillLibrary,
  SkillLibraryDiff,
  SkillLibrarySearchResult,
  SkillLibraryVersion,
  SkillLibraryVersionSkillFileContent,
} from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

const base = "/api/skill-libraries";
const author = { kind: "user", name: "Local researcher" } as const;

function skill(name: string, description: string, note = "Original observation") {
  return {
    type: "upsert",
    package: {
      files: [
        { path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${description}\n---\n\n# Procedure\n` },
        { path: "references/实验笔记.txt", content: note },
      ],
    },
  } satisfies Operation;
}

type Operation = CommitSkillLibraryVersionRequest["operations"][number];

async function body<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const api = await apiFixture(t);
  const path = (id: string) => `${base}/${id}`;
  const create = async (id: string) => body<SkillLibrary>(await api.json(base, { id, name: id }, "POST"), 201);
  const commitRequest = (id: string, operations: Operation[], baseVersionId?: string, dryRun = false) =>
    api.json(`${path(id)}/versions`, { author, operations, baseVersionId, dryRun }, "POST");
  const commit = async (id: string, operations: Operation[], baseVersionId?: string) => {
    const result = await body<CommitSkillLibraryVersionResult>(await commitRequest(id, operations, baseVersionId), 201);
    assert.ok(result.version);
    return result.version;
  };
  const ref = (v: SkillLibraryVersion) => ({ libraryId: v.libraryId, versionId: v.id, contentHash: v.contentHash });
  const searchRequest = (query: string, libraries: Array<ReturnType<typeof ref> & { priority?: number; limit?: number }>, limit?: number) =>
    api.json(`${base}/search`, { query, libraries, limit }, "POST");
  const search = async (...args: Parameters<typeof searchRequest>) =>
    body<SkillLibrarySearchResult>(await searchRequest(...args), 200);
  const head = async (id: string) => (await body<SkillLibrary>(await api.request(path(id)), 200)).headVersionId;
  const versions = async (id: string) => body<SkillLibraryVersion[]>(await api.request(`${path(id)}/versions`), 200);
  const rollback = (id: string, targetVersionId: string, baseVersionId: string) =>
    api.json(`${path(id)}/rollback`, { author, targetVersionId, baseVersionId }, "POST");
  const resource = async (version: SkillLibraryVersion, id: string) =>
    body<SkillLibraryVersionSkillFileContent>(await api.request(
      `${path(version.libraryId)}/versions/${version.id}/skills/${id}/files/references/${encodeURIComponent("实验笔记.txt")}`,
    ), 200);
  return { api, path, create, commitRequest, commit, ref, searchRequest, search, head, versions, rollback, resource };
}

test("higher-priority mounted library wins even when the other package matches more query terms", async t => {
  const f = await setup(t);
  await f.create("priority-lower");
  await f.create("priority-higher");
  const lower = await f.commit("priority-lower", [skill("shared-review", "Calibration spectrum baseline")]);
  const higher = await f.commit("priority-higher", [skill("shared-review", "Calibration outcomes")]);
  const lowMatch = await f.search("calibration spectrum", [f.ref(lower)]);
  const highMatch = await f.search("calibration spectrum", [f.ref(higher)]);
  assert.ok(lowMatch.candidates[0]!.score > highMatch.candidates[0]!.score);
  const result = await f.search("calibration spectrum", [{ ...f.ref(lower), priority: 1 }, { ...f.ref(higher), priority: 5 }]);
  assert.deepEqual(result.candidates.map(row => [row.libraryId, row.versionId, row.skill.hash]),
    [[higher.libraryId, higher.id, higher.skills[0]!.hash]]);
  assert.deepEqual(result.conflicts, []);
});

test("equally ranked candidate packages with different contents report an explicit duplicate conflict", async t => {
  const f = await setup(t);
  await f.create("notes-a");
  await f.create("notes-b");
  const first = await f.commit("notes-a", [skill("shared-review", "Envelope analysis", "Lab A notes")]);
  const second = await f.commit("notes-b", [skill("shared-review", "Envelope analysis", "Lab B notes")]);
  assert.notEqual(first.skills[0]!.hash, second.skills[0]!.hash);
  const result = await f.search("envelope", [f.ref(first), f.ref(second)]);
  assert.deepEqual(result.conflicts.map(row => [row.code, row.skillId]),
    [["DUPLICATE_SKILL_PRIORITY_CONFLICT", "shared-review"]]);
  assert.deepEqual(result.candidates.map(row => row.skill.hash), [first.skills[0]!.hash]);
});

test("mirrored packages collapse to one candidate without reporting a content conflict", async t => {
  const f = await setup(t);
  await f.create("mirror-a");
  await f.create("mirror-b");
  const item = skill("shared-review", "Repeatable envelope measurements");
  const first = await f.commit("mirror-a", [item]);
  const second = await f.commit("mirror-b", [item]);
  const result = await f.search("envelope", [f.ref(second), f.ref(first)]);
  assert.equal(first.skills[0]!.hash, second.skills[0]!.hash);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.candidates.map(row => row.skill.hash), [first.skills[0]!.hash]);
  assert.deepEqual(result.skillLibraryRefs, [f.ref(first), f.ref(second)]);
});

test("per-library recall limit leaves slots for another library before the overall cap is applied", async t => {
  const f = await setup(t);
  await f.create("broad");
  await f.create("narrow");
  const broad = await f.commit("broad", [
    skill("charlie-review", "Calibrate measurements"),
    skill("bravo-review", "Calibrate measurements"),
    skill("alpha-review", "Calibrate measurements"),
  ]);
  const narrow = await f.commit("narrow", [skill("delta-review", "Calibrate measurements")]);
  const result = await f.search("calibrate", [{ ...f.ref(broad), limit: 1, priority: 3 }, f.ref(narrow)], 2);
  assert.deepEqual(result.candidates.map(row => row.skill.id), ["alpha-review", "delta-review"]);
});

test("a repeated mounted version has one durable reference and still returns every distinct match", async t => {
  const f = await setup(t);
  await f.create("single-mount");
  const version = await f.commit("single-mount", [
    skill("alpha-review", "Optical alignment"), skill("beta-review", "Optical transmission"),
  ]);
  await f.api.stop();
  await f.api.start();
  const result = await f.search("optical", [f.ref(version), { ...f.ref(version), libraryId: " single-mount " }]);
  assert.deepEqual(result.skillLibraryRefs, [f.ref(version)]);
  assert.deepEqual(result.candidates.map(row => row.skill.id), ["alpha-review", "beta-review"]);
  assert.deepEqual(result.conflicts, []);
});

test("a stale catalog hash refuses the search and a corrected request returns the persisted package", async t => {
  const f = await setup(t);
  await f.create("ref-check");
  const version = await f.commit("ref-check", [skill("alpha-review", "Optical alignment")]);
  const rejected = await f.searchRequest("optical", [{ ...f.ref(version), contentHash: "0".repeat(64) }]);
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /reference hash mismatch/i);
  const corrected = await f.search("optical", [f.ref(version)]);
  assert.deepEqual(corrected.skillLibraryRefs, [f.ref(version)]);
  assert.deepEqual(corrected.candidates.map(row => row.skill.hash), [version.skills[0]!.hash]);
});

test("an unmatched search still identifies the exact retained catalog versions consulted", async t => {
  const f = await setup(t);
  await f.create("archival-review");
  const first = await f.commit("archival-review", [skill("alpha-review", "Optical alignment")]);
  const second = await f.commit("archival-review", [skill("alpha-review", "Optical transmission")], first.id);
  const result = await f.search("unmatched-zirconium", [f.ref(first), f.ref(second)]);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.skillLibraryRefs.map(row => row.contentHash).sort(), [first.contentHash, second.contentHash].sort());
});

test("the nested UTF-8 resource retains distinct byte content in two historical package versions", async t => {
  const f = await setup(t);
  await f.create("versioned-notes");
  const first = await f.commit("versioned-notes", [skill("alpha-review", "Optical alignment", "初稿\n")]);
  const second = await f.commit("versioned-notes", [skill("alpha-review", "Optical alignment", "修订版本\r\n")], first.id);
  await f.api.stop();
  await f.api.start();
  const oldFile = await f.resource(first, "alpha-review");
  const newFile = await f.resource(second, "alpha-review");
  assert.equal(oldFile.content, "初稿\n");
  assert.equal(newFile.content, "修订版本\r\n");
  assert.notEqual(oldFile.hash, newFile.hash);
});

test("the reverse version diff restores the removed skill and removes the later addition", async t => {
  const f = await setup(t);
  await f.create("reverse-diff");
  const first = await f.commit("reverse-diff", [
    skill("retired-review", "Prior method"), skill("updated-review", "Prior thresholds"),
  ]);
  const second = await f.commit("reverse-diff", [
    { type: "delete", skillId: "retired-review" },
    skill("updated-review", "New thresholds"),
    skill("new-review", "New method"),
  ], first.id);
  const diff = await body<SkillLibraryDiff>(await f.api.request(
    `${f.path(first.libraryId)}/versions/${second.id}/diff/${first.id}`,
  ), 200);
  assert.deepEqual(diff.added.map(row => row.skillId), ["retired-review"]);
  assert.deepEqual(diff.deleted.map(row => row.skillId), ["new-review"]);
  assert.deepEqual(diff.modified.map(row => row.skillId), ["updated-review"]);
});

test("a stale rollback after a competing update leaves the current catalog head and its files intact", async t => {
  const f = await setup(t);
  await f.create("stale-rollback");
  const first = await f.commit("stale-rollback", [skill("alpha-review", "Initial procedure")]);
  const second = await f.commit("stale-rollback", [skill("alpha-review", "Current procedure", "Current result")], first.id);
  const rejected = await body<CommitSkillLibraryVersionResult>(await f.rollback("stale-rollback", first.id, first.id), 409);
  assert.deepEqual(rejected.conflicts.map(row => row.code), ["STALE_BASE_VERSION"]);
  assert.equal(await f.head("stale-rollback"), second.id);
  assert.equal((await f.resource(second, "alpha-review")).content, "Current result");
  assert.equal((await f.versions("stale-rollback")).length, 2);
});

test("overlapping rollbacks from the same head publish exactly one durable replacement", async t => {
  const f = await setup(t);
  await f.create("concurrent-rollback");
  const first = await f.commit("concurrent-rollback", [skill("alpha-review", "Initial procedure", "Restored result")]);
  const second = await f.commit("concurrent-rollback", [skill("alpha-review", "Current procedure")], first.id);
  const results = await Promise.all(Array.from({ length: 2 }, () => f.rollback("concurrent-rollback", first.id, second.id)));
  assert.deepEqual(results.map(row => row.status).sort(), [201, 409]);
  const published = await results.find(row => row.status === 201)!.json() as CommitSkillLibraryVersionResult;
  assert.ok(published.version);
  await f.api.stop();
  await f.api.start();
  assert.equal(await f.head("concurrent-rollback"), published.version.id);
  assert.equal((await f.versions("concurrent-rollback")).length, 3);
  assert.equal((await f.resource(published.version, "alpha-review")).content, "Restored result");
});

test("a dry run adding a unique resource creates neither a version nor a searchable package after restart", async t => {
  const f = await setup(t);
  await f.create("preview-only");
  const first = await f.commit("preview-only", [skill("alpha-review", "Initial procedure")]);
  const packages = resolve(f.api.root, "skill-libraries", "packages", "sha256");
  const publishedFiles = (await readdir(packages, { recursive: true })).sort();
  const preview = await body<CommitSkillLibraryVersionResult>(await f.commitRequest(
    "preview-only", [skill("hypothetical-review", "Hypothetical observation", "Preview bytes")], first.id, true,
  ), 200);
  assert.deepEqual(preview.diff.added.map(row => row.skillId), ["hypothetical-review"]);
  await f.api.stop();
  await f.api.start();
  assert.equal(await f.head("preview-only"), first.id);
  assert.deepEqual((await f.versions("preview-only")).map(row => row.id), [first.id]);
  assert.deepEqual((await readdir(packages, { recursive: true })).sort(), publishedFiles);
  assert.deepEqual((await f.search("hypothetical", [f.ref(first)])).candidates, []);
});
