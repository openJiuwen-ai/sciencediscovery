// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { requireValue } from "../../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { BridgeScope } from "@sciencediscovery/plugin-sdk";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { apiFixture } from "../http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;
type Project = { id: string; firstSession: { id: string } };
type Settings = { plugins?: Record<string, { enabled?: boolean }> };
type Composition = {
  revision: string;
  settings: { effective: Settings; overrides: Settings; inheritedPlugins?: Settings["plugins"] };
};
type Candidate = {
  id: string;
  status: string;
  experiments?: { baselineSessionId: string; candidateSessionId: string };
};
type Failure = { error: string; code: string };

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function project(api: Api, name: string) {
  return json<Project>(await api.json("/api/projects", { name }, "POST"), 201);
}

function endpoint(scope: BridgeScope, suffix = "") {
  const query = scope.sessionId ? `?sessionId=${encodeURIComponent(scope.sessionId)}` : "";
  return `/api/projects/${encodeURIComponent(scope.projectId)}/plugins${suffix}${query}`;
}

async function composition(api: Api, scope: BridgeScope) {
  return json<Composition>(await api.request(endpoint(scope)));
}

function invoke(api: Api, scope: BridgeScope, pluginId: string, kind: "query" | "command", method: string, input?: unknown) {
  return api.json(endpoint(scope, "/bridge"), { apiVersion: 1, scope, pluginId, kind, method, input }, "POST");
}

function change(api: Api, scope: BridgeScope, pluginId: string, expectedRevision: string, command: object) {
  return invoke(api, scope, pluginId, "command", "configure", { expectedRevision, ...command });
}

async function makeCandidate(api: Api, projectId: string, pluginId = "plan") {
  const scope = { projectId };
  const before = await composition(api, scope);
  return json<Candidate>(await api.json(endpoint(scope, "/candidates"), {
    expectedRevision: before.revision, patch: { plugins: { [pluginId]: { enabled: false } } },
  }, "POST"));
}

async function candidateAction(api: Api, projectId: string, id: string, action: string, input = {}) {
  return api.json(endpoint({ projectId }, `/candidates/${id}/${action}`), input, "POST");
}

async function sessions(api: Api, projectId: string) {
  return json<Array<{ id: string; title: string; approvalMode: string }>>(
    await api.request(`/api/projects/${projectId}/sessions`),
  );
}

async function reopen(api: Api) {
  await api.stop();
  await api.start();
}

async function events(api: Api, scope: BridgeScope, t: TestContext) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  const response = await api.request(endpoint(scope, "/events"), { signal: abort.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const next = async () => {
    while (!buffered.includes("\n\n")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      buffered += decoder.decode(chunk.value, { stream: true });
    }
    const end = buffered.indexOf("\n\n");
    const event = buffered.substring(0, end);
    buffered = buffered.substring(end + 2);
    assert.match(event, /^event: changed\ndata: /);
    return JSON.parse(event.split("\ndata: ")[1]!) as { scope: BridgeScope; revision: string };
  };
  return { next, close: () => abort.abort() };
}

test("a delayed session write using its previous inherited revision cannot undo a project plugin edit", async t => {
  const api = await apiFixture(t);
  const created = await project(api, "Inherited plugin revision");
  const parent = { projectId: created.id };
  const child = { ...parent, sessionId: created.firstSession.id };
  const original = await composition(api, child);
  const parentRevision = (await composition(api, parent)).revision;
  await json(await change(api, parent, "skill", parentRevision, { settings: { enabled: false } }));
  const refused = await json<Failure>(await change(api, child, "skill", original.revision, { settings: { enabled: true } }), 409);
  assert.equal(refused.code, "conflict");
  await reopen(api);
  const inherited = await composition(api, child);
  assert.notEqual(inherited.revision, original.revision);
  assert.equal(inherited.settings.effective.plugins?.skill?.enabled, false);
  assert.equal(inherited.settings.overrides.plugins?.skill, undefined);
});

test("clearing only the session override resumes project inheritance without changing a second plugin", async t => {
  const api = await apiFixture(t);
  const created = await project(api, "Plugin inheritance clearing");
  const parent = { projectId: created.id };
  const child = { ...parent, sessionId: created.firstSession.id };
  await json(await change(api, parent, "skill", (await composition(api, parent)).revision, { settings: { enabled: false } }));
  await json(await change(api, child, "skill", (await composition(api, child)).revision, { settings: { enabled: true } }));
  await json(await change(api, child, "plan", (await composition(api, child)).revision, { settings: { enabled: false } }));
  const custom = await composition(api, child);
  assert.equal(custom.settings.effective.plugins?.skill?.enabled, true);
  await json(await change(api, child, "skill", custom.revision, { inherit: true }));
  await reopen(api);
  const saved = await composition(api, child);
  assert.equal(saved.settings.effective.plugins?.skill?.enabled, false);
  assert.equal(saved.settings.overrides.plugins?.skill, undefined);
  assert.equal(saved.settings.overrides.plugins?.plan?.enabled, false);
  assert.equal((await composition(api, parent)).settings.overrides.plugins?.plan, undefined);
});

test("parallel commands carrying a single project revision commit exactly one plugin edit", async t => {
  const api = await apiFixture(t);
  const scope = { projectId: (await project(api, "Synchronized plugin changes")).id };
  const before = await composition(api, scope);
  const names = ["skill", "plan"];
  const writes = await Promise.all(names.map(id => change(api, scope, id, before.revision, { settings: { enabled: false } })));
  assert.deepEqual(writes.map(response => response.status).sort(), [200, 409]);
  const winner = writes.findIndex(response => response.ok);
  const loser = 1 - winner;
  assert.equal((await json<Failure>(writes[loser]!, 409)).code, "conflict");
  const committed = await composition(api, scope);
  assert.equal(committed.settings.overrides.plugins?.[names[winner]!]?.enabled, false);
  assert.equal(committed.settings.overrides.plugins?.[names[loser]!], undefined);
  await reopen(api);
  assert.deepEqual(await composition(api, scope), committed);
});

test("candidate prepare racing with itself creates just one sanctioned pair of isolated experiment sessions", async t => {
  const api = await apiFixture(t);
  const created = await project(api, "Concurrent experiment preparation");
  const candidate = await makeCandidate(api, created.id);
  const before = await composition(api, { projectId: created.id });
  const results = await Promise.all([
    candidateAction(api, created.id, candidate.id, "prepare"),
    candidateAction(api, created.id, candidate.id, "prepare"),
  ]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  const prepared = await json<Candidate>(results.find(response => response.ok)!);
  assert.equal(prepared.status, "prepared");
  const experiment = requireValue(prepared.experiments, "prepared.experiments");
  assert.notEqual(experiment.baselineSessionId, experiment.candidateSessionId);
  const listing = await sessions(api, created.id);
  assert.deepEqual(new Set(listing.map(session => session.id)),
    new Set([created.firstSession.id, experiment.baselineSessionId, experiment.candidateSessionId]));
  for (const session of listing.filter(session => session.id !== created.firstSession.id)) {
    assert.equal(session.approvalMode, "ask_for_dangerous");
  }
  assert.equal((await composition(api, { projectId: created.id })).revision, before.revision);
  await reopen(api);
  assert.deepEqual(await json(await api.request(endpoint({ projectId: created.id }, "/candidates"))), [prepared]);
});

test("a rejected unprepared plugin candidate cannot create experiment sessions after restart", async t => {
  const api = await apiFixture(t);
  const created = await project(api, "Reject candidate before preparation");
  const candidate = await makeCandidate(api, created.id);
  const refused = await json<Candidate>(await candidateAction(api, created.id, candidate.id, "reject"));
  assert.equal(refused.status, "rejected");
  await reopen(api);
  const invalid = await json<Failure>(await candidateAction(api, created.id, candidate.id, "prepare"), 409);
  assert.match(invalid.error, /lifecycle transition/);
  assert.deepEqual((await sessions(api, created.id)).map(row => row.id), [created.firstSession.id]);
  assert.deepEqual(await json(await api.request(endpoint({ projectId: created.id }, "/candidates"))), [refused]);
});

test("commands on a candidate through a sibling project's route cannot settle the owning project", async t => {
  const api = await apiFixture(t);
  const p = await project(api, "Owning experiment");
  const q = await project(api, "Independent experiment");
  const candidate = await makeCandidate(api, p.id);
  const sibling = await makeCandidate(api, q.id, "skill");
  const response = await candidateAction(api, q.id, candidate.id, "reject");
  assert.equal((await json<Failure>(response, 404)).code, "unavailable");
  assert.deepEqual(await json(await api.request(endpoint({ projectId: q.id }, "/candidates"))), [sibling]);
  assert.deepEqual(await json(await api.request(endpoint({ projectId: p.id }, "/candidates"))), [candidate]);
  const rejected = await json<Candidate>(await candidateAction(api, p.id, candidate.id, "reject"));
  assert.equal(rejected.status, "rejected");
});

test("a session-scoped GET cannot list project-level candidates while its project route still lists them", async t => {
  const api = await apiFixture(t);
  const created = await project(api, "Project-only candidate storage");
  const candidate = await makeCandidate(api, created.id);
  const base = { projectId: created.id };
  const scoped = await api.request(endpoint({ ...base, sessionId: created.firstSession.id }, "/candidates"));
  assert.equal((await json<Failure>(scoped, 405)).code, "method");
  assert.deepEqual(await json(await api.request(endpoint(base, "/candidates"))), [candidate]);
});

test("plugin change events carry the actual new revision after reconnecting to the same project", { timeout: 45_000 }, async t => {
  const api = await apiFixture(t);
  const scope = { projectId: (await project(api, "Settings revision event")).id };
  const initial = await composition(api, scope);
  const stream = await events(api, scope, t);
  try {
    assert.deepEqual(await stream.next(), { scope, revision: initial.revision });
    const reply = await json<{ result: Composition }>(await change(api, scope, "skill", initial.revision, { settings: { enabled: false } }));
    assert.notEqual(reply.result.revision, initial.revision);
    assert.deepEqual(await stream.next(), { scope, revision: reply.result.revision });
  } finally { stream.close(); }
  await reopen(api);
  const resumed = await events(api, scope, t);
  try {
    const current = await composition(api, scope);
    assert.deepEqual(await resumed.next(), { scope, revision: current.revision });
    assert.equal(current.settings.overrides.plugins?.skill?.enabled, false);
  } finally { resumed.close(); }
});
