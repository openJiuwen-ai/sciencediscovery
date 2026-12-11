// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ModelProfile, ModelProvider, Session, SessionDetail, SessionRun, SessionUsageSummary } from "../../packages/schema/src/index.js";
import { nativeArtifactFixture, waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { ownedHttp } from "../../services/api/src/http.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const f = await nativeArtifactFixture(t);
  await json(await f.api.json("/api/memory/settings", { enabled: false }));
  const initial = (await json<ModelProfile[]>(await f.api.request("/api/models")))[0]!;
  const addProvider = (name: string, apiToken: string, baseUrl = f.modelUrl) => f.api.json("/api/providers", {
    name, baseUrl, apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken,
  }, "POST").then(response => json<ModelProvider>(response, 201));
  const addModel = (provider: ModelProvider, name: string, remoteName = name) =>
    f.api.json(`/api/providers/${provider.id}/models`, { label: name, model: remoteName, setGlobalDefault: false }, "POST").then(response => json<ModelProfile>(response, 201));
  const editModel = (profile: ModelProfile, values: Record<string, unknown>) =>
    f.api.json(`/api/models/${profile.id}`, { name: profile.name, model: profile.model, baseUrl: profile.baseUrl,
      apiProtocol: profile.apiProtocol, apiVariant: profile.apiVariant, ...values });
  const editProvider = (provider: ModelProvider, values: Record<string, unknown>) => f.api.json(`/api/providers/${provider.id}`, values);
  const select = (profile: ModelProfile, session = f.sessionId) => f.api.json(`/api/sessions/${session}/settings`, { modelId: profile.id }).then(response => json(response));
  const setDefault = (profile: ModelProfile) => f.api.json("/api/settings", { modelId: profile.id }).then(response => json(response));
  const sibling = () => f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Inherited provider check" }, "POST").then(response => json<Session>(response, 201));
  const submit = (session: string, text: string) => f.api.json(`/api/sessions/${session}/runs`, { content: text }, "POST").then(response => json<SessionRun>(response, 201));
  const settle = (session: string, run: SessionRun) => waitFor(() => f.api.request(`/api/sessions/${session}/runs/${run.id}`).then(response => json<SessionRun>(response)),
    row => !["queued", "running", "blocked"].includes(row.status), 40_000);
  const run = async (text: string, session = f.sessionId) => {
    const record = await settle(session, await submit(session, text));
    assert.equal(record.status, "completed", JSON.stringify(record));
    return record;
  };
  const usage = async (session: string, runId: string) => {
    const read = () => f.api.request(`/api/sessions/${session}/usage`).then(response => json<SessionUsageSummary>(response));
    const recorded = await waitFor(read, result => result.invocations.some(row => row.runId === runId && row.invocationKind === "task"));
    return recorded.invocations.filter(row => row.runId === runId && row.invocationKind === "task");
  };
  return { ...f, addProvider, addModel, editModel, editProvider, initial, run, select, setDefault, settle, sibling, submit, usage };
}

test("clearing the child's own credential rebinds the next Swarm call to the provider key after Control reopens", async t => {
  const f = await setup(t);
  const provider = await f.addProvider("Calibration provider", "original-provider-key");
  const profile = await f.addModel(provider, "calibration-measurements");
  await json(await f.editModel(profile, { apiToken: "former-child-key" }));
  await f.select(profile);
  await f.run("Calibrate with the temporary model credential.");
  assert.equal(f.modelAuthorizations.at(-1), "Bearer former-child-key");
  const updated = await json<ModelProfile>(await f.editModel(profile, { apiToken: null }));
  assert.equal(updated.hasApiToken, true);
  await f.api.stop();
  await f.api.start();
  const run = await f.run("Calibrate again with the inherited credential.");
  assert.equal(run.settingsSnapshot.modelId, profile.id);
  assert.equal(f.modelAuthorizations.at(-1), "Bearer original-provider-key");
  assert.equal(f.modelRequests.at(-1)?.model, profile.model);
});

test("a provider update with an unavailable proxy leaves its endpoint and the actual Swarm credential unchanged", async t => {
  const f = await setup(t);
  const provider = await f.addProvider("Atomic calibration provider", "kept-provider-key");
  const profile = await f.addModel(provider, "atomic-calibration");
  await f.select(profile);
  const invalid = await f.editProvider(provider, { name: "Attempted rename", apiToken: "discarded-provider-key", proxyPolicy: "proxy:not-in-catalog" });
  assert.equal(invalid.status, 400, await invalid.clone().text());
  const rows = await json<{ providers: ModelProvider[] }>(await f.api.request("/api/providers"));
  assert.deepEqual(rows.providers.find(row => row.id === provider.id), provider);
  await f.run("Continue the calibration after the rejected configuration.");
  assert.equal(f.modelAuthorizations.at(-1), "Bearer kept-provider-key");
  assert.equal(f.modelRequests.at(-1)?.model, profile.model);
});

test("editing a child display name preserves its own Swarm provider credential and the historical Run selection", async t => {
  const f = await setup(t);
  const provider = await f.addProvider("Calibration naming provider", "ambient-provider-key");
  const profile = await f.addModel(provider, "Original calibration name", "calibrated-instrument");
  await json(await f.editModel(profile, { apiToken: "instrument-model-key" }));
  await f.select(profile);
  const before = await f.run("Store the original model configuration.");
  const changed = await json<ModelProfile>(await f.editModel(profile, { name: "Renamed calibration card" }));
  assert.equal(changed.id, profile.id);
  assert.equal(changed.hasApiToken, true);
  const after = await f.run("Store the measurement under its renamed model card.");
  assert.equal(after.settingsSnapshot.modelId, before.settingsSnapshot.modelId);
  assert.deepEqual(f.modelRequests.map(row => row.model), [profile.model, profile.model]);
  assert.deepEqual(f.modelAuthorizations, ["Bearer instrument-model-key", "Bearer instrument-model-key"]);
  const stored = await json<SessionRun>(await f.api.request(`/api/sessions/${f.sessionId}/runs/${before.id}`));
  assert.deepEqual(stored.settingsSnapshot, before.settingsSnapshot);
});

test("a rejected provider deletion using one of its own children leaves that child's Swarm connection usable", async t => {
  const f = await setup(t);
  const provider = await f.addProvider("Active deletion test provider", "still-routed-key");
  const profile = await f.addModel(provider, "retained-calibration");
  const otherChild = await f.addModel(provider, "retained-comparison");
  await f.select(profile);
  const refusal = await json<{ error: string }>(await f.api.json(`/api/providers/${provider.id}`, { replacementModelId: otherChild.id }, "DELETE"), 400);
  assert.match(refusal.error, /Replacement cannot be a deleted model/u);
  const run = await f.run("Use the retained calibration model after the aborted removal.");
  assert.equal(run.settingsSnapshot.modelId, profile.id);
  assert.equal(f.modelAuthorizations.at(-1), "Bearer still-routed-key");
  const models = await json<ModelProfile[]>(await f.api.request("/api/models"));
  assert.deepEqual(new Set(models.filter(row => row.providerId === provider.id).map(row => row.id)), new Set([profile.id, otherChild.id]));
});

test("deleting the default provider atomically switches inherited Swarm turns to the surviving replacement", async t => {
  const f = await setup(t);
  const provider = await f.addProvider("Retiring calibration provider", "retired-provider-key");
  const before = await f.addModel(provider, "retiring-instrument");
  const second = await f.addModel(provider, "retiring-comparison");
  await f.setDefault(before);
  const session = await f.sibling();
  assert.equal((await f.run("Record the measurement before deleting its provider.", session.id)).settingsSnapshot.modelId, before.id);
  assert.equal(f.modelAuthorizations.at(-1), "Bearer retired-provider-key");
  assert.deepEqual(await json(await f.api.json(`/api/providers/${provider.id}`, { replacementModelId: f.initial.id }, "DELETE")), { deleted: provider.id });
  await f.api.stop();
  await f.api.start();
  const after = await f.run("Capture the next measurement on the replacement model.", session.id);
  assert.equal(after.settingsSnapshot.modelId, f.initial.id);
  assert.equal(f.modelRequests.at(-1)?.model, f.initial.model);
  assert.equal(f.modelAuthorizations.at(-1), "Bearer owned-native-token");
  const models = await json<ModelProfile[]>(await f.api.request("/api/models"));
  assert.ok(models.every(row => row.id !== before.id && row.id !== second.id));
});

test("a stale provider deletion confirmation preserves a newer global default on the next real Swarm invocation", async t => {
  const f = await setup(t);
  const retired = await f.addProvider("Former default provider", "obsolete-provider-key");
  const oldModel = await f.addModel(retired, "former-instrument");
  const current = await f.addProvider("New default provider", "current-provider-key");
  const currentModel = await f.addModel(current, "current-instrument");
  await f.setDefault(oldModel);
  const session = await f.sibling();
  await f.run("Complete a calibration while the old default is selected.", session.id);
  await f.setDefault(currentModel);
  await json(await f.api.json(`/api/providers/${retired.id}`, { replacementModelId: f.initial.id }, "DELETE"));
  const keep = await f.run("Continue with the user's newer model selection.", session.id);
  assert.equal(keep.settingsSnapshot.modelId, currentModel.id);
  assert.equal(f.modelAuthorizations.at(-1), "Bearer current-provider-key");
  assert.equal(f.modelRequests.at(-1)?.model, currentModel.model);
});

test("an endpoint edit leaves an admitted Swarm turn on its captured connection and routes the next turn to the revised endpoint", async t => {
  const f = await setup(t);
  const authorizations: Array<string | undefined> = [];
  const streamed = "The revised gateway confirms signal 0.61.";
  const replacement = await ownedHttp((request, response) => {
    authorizations.push(request.headers.authorization);
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: streamed }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 } })}\n\ndata: [DONE]\n\n`);
  });
  t.after(replacement.close);
  const provider = await f.addProvider("Endpoint switch provider", "before-endpoint-key");
  const profile = await f.addModel(provider, "stable-calibration-model");
  await f.select(profile);
  f.control.hold = true;
  try {
    const active = await f.submit(f.sessionId, "Finish the calibration admitted before the endpoint edit.");
    await waitFor(async () => f.pending.length, count => count === 1);
    const update = await json<ModelProvider>(await f.editProvider(provider, { baseUrl: `${replacement.url}/v1`, apiToken: "after-endpoint-key" }));
    assert.equal(update.baseUrl, `${replacement.url}/v1`);
    assert.deepEqual(authorizations, []);
    f.control.hold = false;
    f.release();
    assert.equal((await f.settle(f.sessionId, active)).status, "completed");
    assert.equal(f.modelAuthorizations.at(-1), "Bearer before-endpoint-key");
    const next = await f.run("Confirm the calibration on the revised endpoint.");
    assert.equal(next.settingsSnapshot.modelId, profile.id);
    const detail = await json<SessionDetail>(await f.api.request(`/api/sessions/${f.sessionId}`));
    assert.equal(detail.messages.find(row => row.id === next.assistantMessageId)?.content, streamed);
    assert.deepEqual(authorizations, ["Bearer after-endpoint-key"]);
    assert.deepEqual((await f.usage(f.sessionId, next.id)).map(row => row.totalTokens), [11]);
  } finally {
    f.control.hold = false;
    f.release();
  }
});
