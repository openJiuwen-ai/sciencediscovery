// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { CreateProjectResponse, Project, Session } from "@sciencediscovery/schema";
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

const project = (id: string) => `/api/projects/${id}`;
const inbox = (api: Api) => api.request("/api/inbox", { method: "POST" }).then(response => read<Project>(response));
const projects = (api: Api) => api.request("/api/projects").then(response => read<Project[]>(response));
const list = (api: Api, id: string, state = "active") =>
  api.request(`${project(id)}/sessions?state=${state}`).then(response => read<Session[]>(response));
const create = (api: Api, id: string, body: Record<string, unknown>) =>
  api.json(`${project(id)}/sessions`, body, "POST").then(response => read<Session>(response, 201));

async function reopen(api: Api) {
  await api.stop();
  await api.start();
}

test("competing cold-start clients obtain one durable inbox identity and can register sessions under it independently", async t => {
  const api = await apiFixture(t);
  const responses = await Promise.all(Array.from({ length: 6 }, () => inbox(api)));
  const owner = responses[0]!;
  assert.equal(owner.kind, "inbox");
  assert.deepEqual(new Set(responses.map(item => JSON.stringify(item))), new Set([JSON.stringify(owner)]));
  const added = await Promise.all(responses.map((item, index) => create(api, item.id, { title: `Owned conversation ${index}` })));
  assert.equal(new Set(added.map(item => item.id)).size, 6);
  await reopen(api);
  assert.equal((await inbox(api)).id, owner.id);
  assert.deepEqual(new Set((await list(api, owner.id)).map(item => item.id)), new Set(added.map(item => item.id)));
});

test("a user project cannot claim the server-owned inbox kind through create or patch", async t => {
  const api = await apiFixture(t);
  const supplied = { name: "Visible experiment", kind: "inbox" };
  const visible = await read<CreateProjectResponse>(await api.json("/api/projects", supplied, "POST"), 201);
  const updated = await read<Project>(await api.json(project(visible.id), {
    kind: "inbox", description: "Updated normal project",
  }, "PATCH"));
  assert.equal(updated.kind, undefined);
  assert.equal(updated.description, "Updated normal project");
  assert.notEqual((await inbox(api)).id, visible.id);
  await reopen(api);
  assert.deepEqual((await projects(api)).map(item => item.id), [visible.id]);
});

test("rejecting an inbox rename together with an allowlist change preserves both fields on existing sessions", async t => {
  const api = await apiFixture(t);
  const owner = await inbox(api);
  await read(await api.json(project(owner.id), { runnerIds: ["local"] }, "PATCH"));
  const standalone = await create(api, owner.id, { title: "Static settings source" });
  const rejected = await api.json(project(owner.id), { name: "Rejected title", runnerIds: [] }, "PATCH");
  assert.equal(rejected.status, 409);
  assert.match(await rejected.text(), /recent-sessions Project/i);
  await reopen(api);
  const current = await inbox(api);
  assert.equal(current.name, owner.name);
  assert.deepEqual(current.runnerIds, ["local"]);
  assert.deepEqual((await list(api, owner.id)).map(item => item.id), [standalone.id]);
});

test("an archived and an active standalone conversation keep their distinct projections across an API restart", async t => {
  const api = await apiFixture(t);
  const owner = await inbox(api);
  const active = await create(api, owner.id, { title: "Active observation" });
  const historical = await create(api, owner.id, { title: "Historical observation" });
  await read(await api.json(`/api/sessions/${historical.id}/archive`, {}, "POST"));
  await reopen(api);
  assert.deepEqual((await list(api, owner.id)).map(item => item.id), [active.id]);
  assert.deepEqual((await list(api, owner.id, "archived")).map(item => item.id), [historical.id]);
  assert.deepEqual(new Set((await list(api, owner.id, "all")).map(item => item.id)), new Set([active.id, historical.id]));
  await read(await api.json(`/api/sessions/${historical.id}/restore`, {}, "POST"));
  assert.deepEqual(await list(api, owner.id, "archived"), []);
  assert.equal((await list(api, owner.id)).length, 2);
});

test("deleting the final standalone conversation does not delete or recreate the server-owned inbox", async t => {
  const api = await apiFixture(t);
  const owner = await inbox(api);
  const standalone = await create(api, owner.id, { title: "Disposable standalone research" });
  const result = await read<{ deleted: string }>(
    await api.json(`/api/sessions/${standalone.id}`, { confirmationId: standalone.id }, "DELETE"),
  );
  assert.equal(result.deleted, standalone.id);
  await reopen(api);
  assert.equal((await inbox(api)).id, owner.id);
  assert.deepEqual(await list(api, owner.id, "all"), []);
  const next = await create(api, owner.id, { title: "New standalone research" });
  assert.notEqual(next.id, standalone.id);
  assert.deepEqual((await list(api, owner.id)).map(item => item.id), [next.id]);
});

test("a conflicting standalone model selection is rejected before publishing a session and a corrected retry succeeds", async t => {
  const api = await apiFixture(t);
  const owner = await inbox(api);
  const endpoint = `${project(owner.id)}/sessions`;
  const invalid = await api.json(endpoint, {
    title: "No partial standalone conversation",
    modelId: "first-owned-model",
    settingsOverrides: { modelId: "conflicting-owned-model" },
  }, "POST");
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /modelId conflicts/);
  await reopen(api);
  assert.deepEqual(await list(api, owner.id, "all"), []);
  const corrected = await create(api, owner.id, { title: "No partial standalone conversation" });
  assert.deepEqual((await list(api, owner.id)).map(item => item.id), [corrected.id]);
});

test("simultaneous inbox recovery and deletion of another project leave only the standalone session intact", async t => {
  const api = await apiFixture(t);
  const owner = await inbox(api);
  const visible = await read<CreateProjectResponse>(await api.json("/api/projects", { name: "Discarded project" }, "POST"), 201);
  const retained = await create(api, owner.id, { title: "Protected standalone observations" });
  const [sameOwner, deleted] = await Promise.all([
    inbox(api),
    api.json(project(visible.id), { confirmationId: visible.id }, "DELETE"),
  ]);
  assert.equal(sameOwner.id, owner.id);
  assert.equal(deleted.status, 200, await deleted.text());
  await reopen(api);
  assert.deepEqual(await projects(api), []);
  assert.deepEqual((await list(api, owner.id)).map(item => item.id), [retained.id]);
  assert.equal((await api.request(`/api/sessions/${visible.firstSession.id}`)).status, 404);
});
