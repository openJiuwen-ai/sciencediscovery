// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type {
  CreateProjectResponse, CreateSkillResourceRequest, SkillDetail, SkillResourceContent, SkillVersionSnapshot, SkillVersionSummary,
} from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;

async function read<T>(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

const url = (id: string) => `/api/skills/${id}`;
const editUrl = (id: string, path: string) => `${url(id)}/files/${encodeURIComponent(path)}`;
const resource = (api: Api, id: string, path: string) =>
  api.request(`${url(id)}/resources/${encodeURIComponent(path)}`).then(response => read<SkillResourceContent>(response));
const versions = (api: Api, id: string) => api.request(`${url(id)}/versions`).then(response => read<SkillVersionSummary[]>(response));
const version = (api: Api, id: string, revision: number) =>
  api.request(`${url(id)}/versions/${encodeURIComponent(`revision:${revision}`)}`).then(response => read<SkillVersionSnapshot>(response));
const seed = (api: Api, name: string, resources: CreateSkillResourceRequest[], sourceSessionId?: string) =>
  api.json("/api/skills", { name, description: "Owned method package", instructions: "Read the accompanying observations.", resources, sourceSessionId }, "POST")
    .then(response => read<SkillDetail>(response, 201));

async function reopen(api: Api) {
  await api.stop();
  await api.start();
}

test("a historical resource snapshot remains immutable after successive edits and a fresh catalog process reads all versions", async t => {
  const api = await apiFixture(t);
  const skill = await seed(api, "owned-history", [{ path: "references/data.md", content: "initial baseline" }]);
  const endpoint = editUrl(skill.id, "references/data.md");
  const second = await read<SkillDetail>(await api.json(endpoint, { expectedRevision: 1, content: "first edit" }));
  const third = await read<SkillDetail>(await api.json(endpoint, { expectedRevision: second.currentRevision, content: "second edit" }));
  assert.equal(third.currentRevision, 3);
  await reopen(api);
  const history = await versions(api, skill.id);
  assert.deepEqual(history.map(row => [row.id, row.current]), [["revision:3", true], ["revision:2", false], ["revision:1", false]]);
  const contents = await Promise.all([1, 2, 3].map(async number =>
    (await version(api, skill.id, number)).files.find(file => file.path === "references/data.md")?.content));
  assert.deepEqual(contents, ["initial baseline", "first edit", "second edit"]);
});

test("only one competing editor commits a revision and the rejected editor can safely rebase the other resource", async t => {
  const api = await apiFixture(t);
  const skill = await seed(api, "owned-competitors", [
    { path: "references/a.md", content: "base A" }, { path: "references/b.md", content: "base B" },
  ]);
  const candidates = [{ path: "references/a.md", content: "updated A" }, { path: "references/b.md", content: "updated B" }];
  const replies = await Promise.all(candidates.map(item =>
    api.json(editUrl(skill.id, item.path), { expectedRevision: 1, content: item.content })));
  assert.deepEqual(replies.map(item => item.status).sort(), [200, 409]);
  const declined = replies.findIndex(reply => reply.status === 409);
  const committed = await read<SkillDetail>(replies[1 - declined]!);
  assert.equal(committed.currentRevision, 2);
  const retry = candidates[declined]!;
  await read(await api.json(editUrl(skill.id, retry.path), { expectedRevision: 2, content: retry.content }));
  await reopen(api);
  assert.equal((await resource(api, skill.id, "references/a.md")).content, "updated A");
  assert.equal((await resource(api, skill.id, "references/b.md")).content, "updated B");
  assert.equal((await version(api, skill.id, 3)).fileCount, 3);
});

test("a subtree rename collision creates no new version and leaves both original resource paths intact", async t => {
  const api = await apiFixture(t);
  const skill = await seed(api, "owned-collision", [
    { path: "references/old/a.md", content: "original" },
    { path: "references/old/b.md", content: "would also move" },
    { path: "references/taken/a.md", content: "conflicts" },
  ]);
  const rejected = await api.json(editUrl(skill.id, "references/old") + "/rename", { expectedRevision: 1, to: "references/taken" }, "POST");
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /A file already exists/);
  assert.deepEqual((await versions(api, skill.id)).map(row => row.revision), [1]);
  assert.equal((await resource(api, skill.id, "references/old/b.md")).content, "would also move");
  assert.equal((await resource(api, skill.id, "references/taken/a.md")).content, "conflicts");
});

test("renaming a subtree preserves its original nested path in old history and the renamed path on disk after reopening", async t => {
  const api = await apiFixture(t);
  const skill = await seed(api, "owned-move-tree", [{ path: "references/old/deep/data.md", content: "迁移说明" }]);
  await read(await api.json(editUrl(skill.id, "references/old") + "/rename", { expectedRevision: 1, to: "references/revised" }, "POST"));
  await reopen(api);
  assert.ok((await version(api, skill.id, 1)).files.some(file => file.path === "references/old/deep/data.md"));
  const latest = await version(api, skill.id, 2);
  assert.ok(!latest.files.some(file => file.path.includes("/old/")));
  assert.equal((await resource(api, skill.id, "references/revised/deep/data.md")).content, "迁移说明");
  assert.equal((await api.request(`${url(skill.id)}/resources/${encodeURIComponent("references/old/deep/data.md")}`)).status, 404);
});

test("deleting a Skill subtree leaves similarly named sibling paths and keeps deleted bytes in the prior version", async t => {
  const api = await apiFixture(t);
  const skill = await seed(api, "owned-delete-tree", [
    { path: "references/data/a.md", content: "Old sample" },
    { path: "references/data/deep/b.md", content: "Old deeper sample" },
    { path: "references/database/overview.md", content: "Retained index" },
  ]);
  const deleted = await read<SkillDetail>(await api.json(editUrl(skill.id, "references/data"), { expectedRevision: 1 }, "DELETE"));
  assert.deepEqual(deleted.resources.map(row => row.path), ["references/database/overview.md"]);
  await reopen(api);
  assert.equal((await resource(api, skill.id, "references/database/overview.md")).content, "Retained index");
  const baseline = await version(api, skill.id, 1);
  assert.equal(baseline.files.find(file => file.path === "references/data/deep/b.md")?.content, "Old deeper sample");
  assert.equal((await version(api, skill.id, 2)).fileCount, 2);
});

test("raw frontmatter that changes the package identity is rejected before changing the current content or revision", async t => {
  const api = await apiFixture(t);
  const skill = await seed(api, "owned-static-name", []);
  const endpoint = url(skill.id) + "/skill-md";
  const original = await read<{ content: string; revision: number }>(await api.request(endpoint));
  const invalid = original.content.replace("owned-static-name", "different-skill-name");
  const failed = await api.json(endpoint, { content: invalid, expectedRevision: original.revision });
  assert.equal(failed.status, 400);
  await reopen(api);
  assert.deepEqual(await read(await api.request(endpoint)), original);
  assert.deepEqual((await versions(api, skill.id)).map(row => row.revision), [1]);
});

test("a downloaded ZIP can be reinstalled as a separate named skill while the source revision stays selectable", async t => {
  const api = await apiFixture(t);
  const name = "owned-archive-roundtrip";
  const path = "references/notes.md";
  const skill = await seed(api, name, [{ path, content: "prior notes" }]);
  await read(await api.json(editUrl(skill.id, path), { expectedRevision: 1, content: "revised 研究 notes" }));
  const response = await api.request(url(skill.id) + "/package");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/zip");
  assert.match(response.headers.get("content-disposition") ?? "", /attachment; filename\*=UTF-8''.*\.zip$/);
  const zip = await response.blob();
  const form = new FormData();
  form.append("file", zip, "owned-roundtrip.zip");
  const imported = await read<SkillDetail>(await api.request("/api/skills/import?onDuplicate=rename", { method: "POST", body: form }), 201);
  assert.notEqual(imported.id, skill.id);
  assert.equal(imported.currentRevision, 1);
  await reopen(api);
  assert.equal((await resource(api, imported.id, path)).content, "revised 研究 notes");
  assert.equal((await version(api, skill.id, 1)).files.find(file => file.path === path)?.content, "prior notes");
  assert.equal((await versions(api, skill.id))[0]?.revision, 2);
});

test("file mutation routes reject invalid expectedRevision with HTTP 400 without changing the Skill", async t => {
  const api = await apiFixture(t);
  const path = "references/data.md";
  const skill = await seed(api, "owned-invalid-revision", [{ path, content: "original" }]);
  const markdown = await api.request(url(skill.id) + "/skill-md")
    .then(response => read<{ content: string; revision: number }>(response));
  const invalidCases: Array<{ label: string; expectedRevision?: unknown }> = [
    { label: "zero", expectedRevision: 0 },
    { label: "negative", expectedRevision: -1 },
    { label: "fraction", expectedRevision: 1.5 },
    { label: "string", expectedRevision: "1" },
    { label: "missing" },
  ];
  for (const invalid of invalidCases) {
    const revision = invalid.label === "missing" ? {} : { expectedRevision: invalid.expectedRevision };
    const calls = [
      {
        body: { content: markdown.content.replace("Read the accompanying observations.", "Changed."), ...revision },
        method: "PUT",
        name: "skill-markdown",
        path: url(skill.id) + "/skill-md",
      },
      { body: { content: "changed", ...revision }, method: "PUT", name: "update-file", path: editUrl(skill.id, path) },
      { body: revision, method: "DELETE", name: "delete-file", path: editUrl(skill.id, path) },
      { body: { to: "references/renamed.md", ...revision }, method: "POST", name: "rename-file", path: editUrl(skill.id, path) + "/rename" },
    ];
    for (const call of calls) {
      const response = await api.json(call.path, call.body, call.method);
      const body = await response.text();
      assert.equal(response.status, 400, `${call.name}/${invalid.label}: ${body}`);
      assert.match(body, /expectedRevision must be a positive integer/u, `${call.name}/${invalid.label}`);
    }
  }

  for (const call of [
    { body: { content: markdown.content, expectedRevision: 7 }, method: "PUT", name: "skill-markdown", path: url(skill.id) + "/skill-md" },
    { body: { content: "changed", expectedRevision: 7 }, method: "PUT", name: "update-file", path: editUrl(skill.id, path) },
    { body: { expectedRevision: 7 }, method: "DELETE", name: "delete-file", path: editUrl(skill.id, path) },
    { body: { expectedRevision: 7, to: "references/renamed.md" }, method: "POST", name: "rename-file", path: editUrl(skill.id, path) + "/rename" },
  ]) {
    const response = await api.json(call.path, call.body, call.method);
    const body = await response.text();
    assert.equal(response.status, 409, `${call.name}: ${body}`);
    assert.match(body, /expected 7, current 1/u, call.name);
  }

  assert.deepEqual((await versions(api, skill.id)).map(row => row.revision), [1]);
  assert.equal((await resource(api, skill.id, path)).content, "original");
  assert.equal((await read<{ content: string; revision: number }>(await api.request(url(skill.id) + "/skill-md"))).content, markdown.content);

  const updated = await read<SkillDetail>(await api.json(editUrl(skill.id, path), { content: "updated", expectedRevision: 1 }));
  assert.equal(updated.currentRevision, 2);
});

test("skill version provenance keeps separate source sessions for initial authoring and later edits", async t => {
  const api = await apiFixture(t);
  const owner = await read<CreateProjectResponse>(await api.json("/api/projects", { name: "Owned provenance project" }, "POST"), 201);
  const newer = await read<{ id: string }>(await api.json(`/api/projects/${owner.id}/sessions`, { title: "Revision source" }, "POST"), 201);
  const path = "references/steps.md";
  const skill = await seed(api, "owned-version-provenance", [{ path, content: "original plan" }], owner.firstSession.id);
  await read(await api.json(editUrl(skill.id, path), { expectedRevision: 1, content: "revised plan", sourceSessionId: newer.id }));
  await reopen(api);
  const rows = await versions(api, skill.id);
  assert.deepEqual(rows.map(row => row.provenance?.sessionId), [newer.id, owner.firstSession.id]);
  assert.deepEqual((await version(api, skill.id, 2)).provenance, rows[0]?.provenance);
  assert.equal((await resource(api, skill.id, path)).content, "revised plan");
});
