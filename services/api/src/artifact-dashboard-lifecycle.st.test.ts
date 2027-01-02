// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { CreateProjectResponse, ScientificArtifact, Session } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ArtifactDashboard } from "./artifact-dashboard.js";
import { apiFixture } from "./http.fixture.js";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;
type Agent = Awaited<ReturnType<typeof agentArtifactFixture>>;

async function json<T>(response: Response, status = 200): Promise<T> {
  const body = await response.text();
  assert.equal(response.status, status, body);
  return JSON.parse(body) as T;
}

const project = (api: Api, name = "Owned artifact dashboard") =>
  api.json("/api/projects", { name }, "POST").then(response => json<CreateProjectResponse>(response, 201));

const sibling = (api: Api, projectId: string) =>
  api.json(`/api/projects/${projectId}/sessions`, { title: "Owned sibling notes" }, "POST")
    .then(response => json<Session>(response, 201));

const dashboard = (api: Api, sessionId: string) =>
  api.request(`/api/sessions/${sessionId}/artifact-dashboard`).then(response => json<ArtifactDashboard>(response));

const catalog = (api: Api, projectId: string) =>
  api.request(`/api/projects/${projectId}/artifacts`).then(response => json<ScientificArtifact[]>(response));

async function entry(api: Api, sessionId: string, name: string) {
  const item = (await dashboard(api, sessionId)).artifacts.find(row => row.artifact.logicalName === name);
  assert.ok(item?.latestVersionId, `Missing dashboard entry for ${name} in ${sessionId}`);
  return item;
}

async function upload(api: Api, sessionId: string, name: string, text: string) {
  const data = new FormData();
  data.append("files", new Blob([text], { type: "text/markdown" }), name);
  await json(await api.request(`/api/sessions/${sessionId}/workspace/upload?conflict=overwrite`, { method: "POST", body: data }), 201);
  return entry(api, sessionId, name);
}

async function declare(agent: Agent, arguments_: Record<string, unknown>) {
  const id = `dashboard-declaration-${agent.modelRequests.length}`;
  agent.planned.push({ name: "declare_artifact", arguments: arguments_, id, discover: true });
  const run = await agent.settle(await agent.start(`Publish the owned artifact: ${id}.`));
  assert.equal(run.status, "completed", run.error ?? "The artifact run did not complete");
  const messages = agent.modelRequests.at(-1)?.messages as { role: string; tool_call_id?: string; content: string }[];
  const reply = messages.find(message => message.role === "tool" && message.tool_call_id === id);
  assert.ok(reply, id);
  return reply.content;
}

async function restart(api: Api) {
  await api.stop();
  await api.start();
}

test("the project artifact list aggregates sibling outputs while each session dashboard shows only its own distinct chain", async t => {
  const api = await apiFixture(t);
  const owner = await project(api);
  const other = await sibling(api, owner.id);
  const original = await upload(api, owner.firstSession.id, "calibration.md", "Calibration baseline");
  const companion = await upload(api, other.id, "comparison.md", "Independent comparison");
  await restart(api);
  assert.deepEqual(new Set((await catalog(api, owner.id)).map(item => item.id)), new Set([original.artifact.id, companion.artifact.id]));
  assert.deepEqual((await dashboard(api, owner.firstSession.id)).artifacts.map(item => item.artifact.id), [original.artifact.id]);
  assert.deepEqual((await dashboard(api, other.id)).artifacts.map(item => item.artifact.id), [companion.artifact.id]);
});

test("an explicit user upload of a shared filename extends one project chain and both contributing dashboards show the same history", async t => {
  const api = await apiFixture(t);
  const owner = await project(api);
  const other = await sibling(api, owner.id);
  const old = await upload(api, owner.firstSession.id, "shared.md", "First measured result");
  const next = await upload(api, other.id, "shared.md", "Peer verification result");
  assert.equal(next.artifact.id, old.artifact.id);
  assert.deepEqual(next.versions.map(row => row.sessionId), [owner.firstSession.id, other.id]);
  assert.equal(next.versions[1]?.baseVersionId, old.latestVersionId);
  assert.deepEqual((await dashboard(api, owner.firstSession.id)).artifacts, [next]);
  assert.equal((await catalog(api, owner.id)).length, 1);
});

test("an unchanged agent declaration preserves the dashboard version, while a forced declaration records a new revision of the same content", {
  tags: ["agent:required"],
}, async t => {
  const agent = await agentArtifactFixture(t);
  const source = await agent.upload("input-for-publishing.md", "Stable table summary");
  const name = "published-result.md";
  const first = await agent.declare(source, name);
  await declare(agent, { path: source, name });
  const unchanged = await entry(agent.api, agent.sessionId, name);
  assert.equal(unchanged.latestVersionId, first.version.id);
  assert.equal(unchanged.versions.length, 1);
  await declare(agent, { path: source, name, force_new_version: true });
  const forced = await entry(agent.api, agent.sessionId, name);
  assert.equal(forced.versions.length, 2);
  assert.notEqual(forced.latestVersionId, first.version.id);
  assert.deepEqual(forced.versions.map(row => row.content.hash), [first.version.content.hash, first.version.content.hash]);
  assert.equal(forced.versions[1]?.baseVersionId, first.version.id);
});

test("a deliberate cross-session declaration exposes the exact base version and dependency on both dashboards after restart", {
  tags: ["agent:required"],
}, async t => {
  const agent = await agentArtifactFixture(t);
  const other = await sibling(agent.api, agent.project.id);
  const base = await upload(agent.api, other.id, "peer-report.md", "Original original peer finding");
  const path = await agent.upload("revised-peer-input.md", "Recomputed peer finding");
  await declare(agent, { path, artifact_id: base.artifact.id, base_version_id: base.latestVersionId });
  await restart(agent.api);
  const latest = await entry(agent.api, agent.sessionId, "peer-report.md");
  const version = latest.versions.at(-1);
  assert.equal(latest.artifact.createdInSessionId, other.id);
  assert.equal(version?.sessionId, agent.sessionId);
  assert.equal(version?.baseVersionId, base.latestVersionId);
  assert.deepEqual(version?.inputArtifactVersionIds, [base.latestVersionId]);
  assert.equal(latest.hasParents, true);
  assert.deepEqual(await entry(agent.api, other.id, "peer-report.md"), latest);
});

test("a stale base preserves both dashboards and the local draft until the agent retries with the current version", {
  tags: ["agent:required"],
}, async t => {
  const agent = await agentArtifactFixture(t);
  const other = await sibling(agent.api, agent.project.id);
  const old = await upload(agent.api, other.id, "monthly-result.md", "Original monthly result");
  const current = await upload(agent.api, other.id, "monthly-result.md", "Contemporary monthly result");
  const draft = "Owned draft for the corrected base";
  const path = await agent.upload("draft-monthly.md", draft);
  const rejected = await declare(agent, { path, artifact_id: old.artifact.id, base_version_id: old.latestVersionId });
  assert.match(rejected, /ARTIFACT_VERSION_CONFLICT/);
  assert.deepEqual(await entry(agent.api, other.id, "monthly-result.md"), current);
  assert.equal((await dashboard(agent.api, agent.sessionId)).artifacts.some(item => item.artifact.id === old.artifact.id), false);
  const raw = await agent.api.request(`/api/sessions/${agent.sessionId}/file?path=${encodeURIComponent(path)}`);
  assert.equal(await raw.text(), draft);
  await declare(agent, { path, artifact_id: current.artifact.id, base_version_id: current.latestVersionId });
  const recovered = await entry(agent.api, agent.sessionId, "monthly-result.md");
  assert.equal(recovered.versions.length, 3);
  assert.equal(recovered.versions.at(-1)?.baseVersionId, current.latestVersionId);
});

test("using a base from another artifact in the same project changes neither version chain", {
  tags: ["agent:required"],
}, async t => {
  const agent = await agentArtifactFixture(t);
  const other = await sibling(agent.api, agent.project.id);
  const first = await upload(agent.api, other.id, "first-series.md", "Series one");
  const second = await upload(agent.api, other.id, "second-series.md", "Series two");
  const path = await agent.upload("updated-series.md", "New complete series");
  const refused = await declare(agent, { path, artifact_id: first.artifact.id, base_version_id: second.latestVersionId });
  assert.match(refused, /Artifact base version not found/);
  await restart(agent.api);
  assert.deepEqual(await entry(agent.api, other.id, "first-series.md"), first);
  assert.deepEqual(await entry(agent.api, other.id, "second-series.md"), second);
});

test("an agent can publish an independent same-name chain after a session conflict and its next declaration keeps using that chain", {
  tags: ["agent:required"],
}, async t => {
  const agent = await agentArtifactFixture(t);
  const other = await sibling(agent.api, agent.project.id);
  const old = await upload(agent.api, other.id, "analysis.md", "Other session's analysis");
  const input = await agent.upload("inputs.md", "First independent analysis");
  assert.match(await declare(agent, { path: input, name: "analysis.md" }), /ARTIFACT_SESSION_CONFLICT/);
  await declare(agent, { path: input, name: "analysis.md", new_artifact: true });
  const independent = await entry(agent.api, agent.sessionId, "analysis.md");
  assert.notEqual(independent.artifact.id, old.artifact.id);
  const followUp = await agent.upload("follow-up.md", "Second independent analysis");
  await declare(agent, { path: followUp, name: "analysis.md" });
  const current = await entry(agent.api, agent.sessionId, "analysis.md");
  assert.equal(current.artifact.id, independent.artifact.id);
  assert.equal(current.versions.at(-1)?.baseVersionId, independent.latestVersionId);
  assert.deepEqual(current.versions.at(-1)?.inputArtifactVersionIds, []);
  assert.deepEqual(await entry(agent.api, other.id, "analysis.md"), old);
});

test("deleting one version chain removes it from the dashboard and project list even after repeating the delete and restarting", async t => {
  const api = await apiFixture(t);
  const owner = await project(api);
  const sessionId = owner.firstSession.id;
  const other = await sibling(api, owner.id);
  const discarded = await upload(api, sessionId, "discarded.md", "Review draft");
  const retained = await upload(api, other.id, "retained.md", "Durable comparison");
  const url = `/api/projects/${owner.id}/artifacts/${discarded.artifact.id}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await json(await api.request(url, { method: "DELETE" })), { deleted: discarded.artifact.id });
  }
  await restart(api);
  assert.deepEqual((await dashboard(api, sessionId)).artifacts, []);
  assert.deepEqual(await entry(api, other.id, "retained.md"), retained);
  assert.deepEqual((await catalog(api, owner.id)).map(item => item.id), [retained.artifact.id]);
});

test("the dashboard retains an archived owner's artifact while deletion waits for restoration", async t => {
  const api = await apiFixture(t);
  const owner = await project(api);
  const sessionId = owner.firstSession.id;
  const record = await upload(api, sessionId, "archived-reference.md", "Archived scientific observation");
  const url = `/api/projects/${owner.id}/artifacts/${record.artifact.id}`;
  await json(await api.json(`/api/sessions/${sessionId}/archive`, {}, "POST"));
  const refused = await api.request(url, { method: "DELETE" });
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.deepEqual(await entry(api, sessionId, "archived-reference.md"), record);
  await json(await api.json(`/api/sessions/${sessionId}/restore`, {}, "POST"));
  await json(await api.request(url, { method: "DELETE" }));
  assert.deepEqual((await dashboard(api, sessionId)).artifacts, []);
});

test("the dashboard uses current project and session titles without changing the stored artifact origin after a restart", async t => {
  const api = await apiFixture(t);
  const owner = await project(api);
  const sessionId = owner.firstSession.id;
  const record = await upload(api, sessionId, "original-title.md", "Recorded reference");
  await json(await api.json(`/api/projects/${owner.id}`, { name: "光谱校准计划" }, "PATCH"));
  await json(await api.json(`/api/sessions/${sessionId}`, { title: "第二轮校准" }, "PATCH"));
  await restart(api);
  const current = await dashboard(api, sessionId);
  assert.deepEqual(current.context, { projectId: owner.id, projectName: "光谱校准计划", sessionId, sessionTitle: "第二轮校准", labels: [] });
  assert.deepEqual(current.artifacts, [record]);
});
