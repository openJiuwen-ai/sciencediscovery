// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ModelProfile, PermissionEpoch, RuntimeSettingsDetails, Session } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture, sandboxedRunnerFixture } from "./http.fixture.js";
import { nativeArtifactFixture } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;
type Project = { id: string; firstSession: { id: string } };

async function body<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function project(api: Api, name: string) {
  return body<Project>(await api.json("/api/projects", { name }, "POST"), 201);
}

test("deleting the publishing conversation preserves the artifact bytes for its project peers across reopen", { timeout: 60_000 }, async t => {
  const fixture = await nativeArtifactFixture(t);
  const content = "# Published owned evidence\nPersist this result in the shared project.\n";
  const published = await fixture.publish("shared-evidence", content);
  const sibling = await body<Session>(await fixture.api.json(`/api/projects/${fixture.project.id}/sessions`, { title: "retained sibling" }, "POST"), 201);
  const destination = `/api/sessions/${sibling.id}/artifact-versions/${published.version.id}/content`;
  const readShared = async () => {
    const result = await fixture.api.request(destination);
    assert.equal(result.status, 200, await result.clone().text());
    return result.text();
  };
  assert.equal(await readShared(), content);

  const deleted = await fixture.api.json(`/api/sessions/${fixture.sessionId}`, { confirmationId: fixture.sessionId }, "DELETE");
  assert.deepEqual(await body(deleted), { deleted: fixture.sessionId });
  await fixture.api.stop();
  await fixture.api.start();
  assert.equal((await fixture.api.request(`/api/sessions/${fixture.sessionId}`)).status, 404);
  assert.equal(await readShared(), content);
  const routes = await body<Session[]>(await fixture.api.request(`/api/projects/${fixture.project.id}/sessions?state=all`));
  assert.deepEqual(routes.map(value => value.id), [sibling.id]);
});

test("session creation refuses conflicting model identities and persists an explicitly separate review model", { timeout: 60_000 }, async t => {
  const api = await apiFixture(t);
  const created = await project(api, "owned review model split");
  const route = `/api/projects/${created.id}/sessions`;
  const makeProfile = async (name: string) => body<ModelProfile>(await api.json("/api/models", {
    name, model: name, apiVariant: "openai", apiToken: "owned-local-token", baseUrl: "http://127.0.0.1:1/v1",
  }, "POST"), 201);
  const primary = await makeProfile("owned-primary");
  const reviewer = await makeProfile("owned-reviewer");
  const refusal = await api.json(route, { modelId: primary.id, settingsOverrides: { modelId: reviewer.id } }, "POST");
  assert.equal(refusal.status, 400);
  assert.match(await refusal.text(), /modelId conflicts with settingsOverrides/);
  assert.deepEqual((await body<Session[]>(await api.request(route))).map(value => value.id), [created.firstSession.id]);

  const saved = await body<Session>(await api.json(route, {
    title: "separate reviewer", modelId: primary.id, settingsOverrides: { reviewModelId: reviewer.id },
  }, "POST"), 201);
  await api.stop();
  await api.start();
  const details = await body<RuntimeSettingsDetails>(await api.request(`/api/sessions/${saved.id}/settings`));
  assert.equal(details.effective.modelId, primary.id);
  assert.equal(details.effective.reviewModelId, reviewer.id);
  assert.equal(details.overrides?.reviewModelId, reviewer.id);
});

test("mixed approval and title changes leave both the session and its execution epoch untouched", { timeout: 60_000 }, async t => {
  // F16: switching a Session to `always_allow` requires a sandboxed provider;
  // point the API at a Runner that proves a usable bubblewrap sandbox.
  const runner = await sandboxedRunnerFixture(t);
  const api = await apiFixture(t, { runnerUrl: runner.url });
  const created = await project(api, "owned atomic approval settings");
  const route = `/api/sessions/${created.firstSession.id}`;
  const before = await body<Session>(await api.request(route));
  const oldEpoch = await body<PermissionEpoch>(await api.request(`${route}/permission-epoch`));
  const nextMode = before.approvalMode === "always_allow" ? "ask" : "always_allow";
  const refused = await api.json(route, { title: "must not change", approvalMode: nextMode }, "PATCH");
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /dedicated request/);
  assert.equal((await body<Session>(await api.request(route))).title, before.title);
  assert.deepEqual(await body<PermissionEpoch>(await api.request(`${route}/permission-epoch`)), oldEpoch);

  const confirmed = await body<Session>(await api.json(route, { approvalMode: nextMode }, "PATCH"));
  assert.equal(confirmed.title, before.title);
  assert.equal(confirmed.approvalMode, nextMode);
  const epoch = await body<PermissionEpoch>(await api.request(`${route}/permission-epoch`));
  assert.notEqual(epoch.id, oldEpoch.id);
  await api.stop();
  await api.start();
  assert.deepEqual(await body<PermissionEpoch>(await api.request(`${route}/permission-epoch`)), epoch);
});

test("repeated archive and restore across a restart keep the same timestamps and list cardinalities", { timeout: 60_000 }, async t => {
  const api = await apiFixture(t);
  const created = await project(api, "owned archive retries");
  const route = `/api/sessions/${created.firstSession.id}`;
  const projectRoute = `/api/projects/${created.id}/sessions`;
  const firstArchive = await body<Session>(await api.request(`${route}/archive`, { method: "POST" }));
  assert.ok(firstArchive.archivedAt);
  await api.stop();
  await api.start();
  const repeated = await body<Session>(await api.request(`${route}/archive`, { method: "POST" }));
  assert.equal(repeated.archivedAt, firstArchive.archivedAt);
  assert.equal(repeated.updatedAt, firstArchive.updatedAt);
  assert.deepEqual(await body<Session[]>(await api.request(projectRoute)), []);
  assert.deepEqual((await body<Session[]>(await api.request(`${projectRoute}?state=archived`))).map(row => row.id), [created.firstSession.id]);

  const restored = await body<Session>(await api.request(`${route}/restore`, { method: "POST" }));
  assert.equal(restored.archivedAt, undefined);
  await api.stop();
  await api.start();
  const repeatedRestore = await body<Session>(await api.request(`${route}/restore`, { method: "POST" }));
  assert.equal(repeatedRestore.updatedAt, restored.updatedAt);
  assert.deepEqual((await body<Session[]>(await api.request(projectRoute))).map(row => row.id), [created.firstSession.id]);
  assert.deepEqual(await body<Session[]>(await api.request(`${projectRoute}?state=archived`)), []);
});
