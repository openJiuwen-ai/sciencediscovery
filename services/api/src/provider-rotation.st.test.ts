import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "model:mock", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import type { ModelProfile, SessionRun } from "@sciencediscovery/schema";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

test("R2-CAPI-022 queued runs inherit rotated Provider credentials while a model's own override survives execution and API reopen", async context => {
  const f = await agentArtifactFixture(context);
  const modelsBefore = await (await f.api.request("/api/models")).json() as ModelProfile[];
  const baseUrl = modelsBefore[0]!.baseUrl;
  const oldKey = "owned-provider-key-before", newKey = "owned-provider-key-after", overrideKey = "owned-model-override-key";
  const created = await f.api.json("/api/providers", { name: "owned rotation provider", baseUrl, apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: oldKey }, "POST");
  assert.equal(created.status, 201, await created.clone().text()); const provider = await created.json() as { id: string };
  const add = async (model: string, apiToken?: string) => {
    const response = await f.api.json(`/api/providers/${provider.id}/models`, { model, name: model, ...(apiToken ? { apiToken } : {}) }, "POST");
    assert.equal(response.status, 201, await response.clone().text()); const profile = await response.json() as ModelProfile;
    // Adding a provider model selects its model facts; credentials are edited
    // through the model's formal update endpoint, which owns override storage.
    if (apiToken) {
      const updated = await f.api.json(`/api/models/${profile.id}`, { name: profile.name, model: profile.model, baseUrl: profile.baseUrl, apiProtocol: profile.apiProtocol, apiVariant: profile.apiVariant, apiToken });
      assert.equal(updated.status, 200, await updated.clone().text()); return await updated.json() as ModelProfile;
    }
    return profile;
  };
  const a = await add("owned-rotation-A"), b = await add("owned-rotation-B", overrideKey);
  const select = async (id: string) => { assert.equal((await f.api.json(`/api/sessions/${f.sessionId}/settings`, { modelId: id })).status, 200); };
  await select(a.id); f.control.hold = true;
  const first = await f.start("First owned active request predates key rotation.");
  await waitFor(async () => f.pending.length, value => value === 1);
  assert.equal(f.modelAuthorizations[0], `Bearer ${oldKey}`);
  const queuedA = await f.start("Queued owned inheriting-model task."); assert.equal(queuedA.status, "queued");
  await select(b.id); const queuedB = await f.start("Queued owned override-model task."); assert.equal(queuedB.status, "queued");
  assert.equal(queuedA.settingsSnapshot.modelId, a.id); assert.equal(queuedB.settingsSnapshot.modelId, b.id);
  const rotated = await f.api.json(`/api/providers/${provider.id}`, { apiToken: newKey }); assert.equal(rotated.status, 200, await rotated.clone().text());
  assert.ok(!(await rotated.text()).includes(newKey));
  f.control.hold = false; f.release();
  for (const run of [first, queuedA, queuedB]) assert.equal((await f.settle(run)).status, "completed");
  assert.deepEqual(f.modelRequests.map(row => row.model), [a.model, a.model, b.model]);
  assert.deepEqual(f.modelAuthorizations, [`Bearer ${oldKey}`, `Bearer ${newKey}`, `Bearer ${overrideKey}`]);
  const publicModels = await (await f.api.request("/api/models")).text(); for (const key of [oldKey, newKey, overrideKey]) assert.ok(!publicModels.includes(key));
  await f.api.stop(); await f.api.start();
  for (const [profile, key] of [[a, newKey], [b, overrideKey]] as const) {
    await select(profile.id); const run = await f.start("New owned task after credential store reopen."); const complete = await f.settle(run); assert.equal(complete.status, "completed");
    assert.equal(f.modelRequests.at(-1)?.model, profile.model); assert.equal(f.modelAuthorizations.at(-1), `Bearer ${key}`);
  }
});
