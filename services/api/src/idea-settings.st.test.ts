import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { apiFixture } from "./http.fixture.js";

test("R2-SAPI-001 Idea Tree enum writes reject unsupported values and valid settings survive reopening and legacy reads", async context => {
  const api = await apiFixture(context);
  const path = "/api/settings/idea-tree";
  let prior = await (await api.request(path)).json();
  for (const field of ["templateId", "explorationIntensity"]) for (const value of ["unknown-owned-enum", "", null, 7, true, {}, []]) {
    const response = await api.json(path, { [field]: value });
    assert.equal(response.status, 400, `${field}=${JSON.stringify(value)}: ${await response.text()}`);
    assert.deepEqual(await (await api.request(path)).json(), prior, "a rejected update changes no settings");
  }
  for (const templateId of ["scientific-hypothesis-general/v1", "water-treatment-materials/v1"]) for (const explorationIntensity of ["quick", "standard", "deep"]) {
    const response = await api.json(path, { templateId, explorationIntensity }); assert.equal(response.status, 200);
    prior = await response.json(); assert.equal((prior as { templateId: string }).templateId, templateId);
    await api.stop(); await api.start(); assert.deepEqual(await (await api.request(path)).json(), prior);
  }
  await api.stop();
  const db = new DatabaseSync(resolve(api.root, "catalog.sqlite"));
  const row = db.prepare("SELECT json FROM catalog_state WHERE id=1").get() as { json: string };
  const catalog = JSON.parse(row.json); catalog.ideaTreeSettings = { ...catalog.ideaTreeSettings, templateId: "retired-template", explorationIntensity: "retired-intensity", roleThinkingEfforts: { designer: "high" } };
  db.prepare("UPDATE catalog_state SET json=? WHERE id=1").run(JSON.stringify(catalog)); db.close();
  await api.start();
  const migrated = await (await api.request(path)).json() as { templateId: string; explorationIntensity: string; roleThinkingEfforts?: unknown };
  assert.equal(migrated.templateId, "scientific-hypothesis-general/v1"); assert.equal(migrated.explorationIntensity, "standard"); assert.equal(migrated.roleThinkingEfforts, undefined);
});

test("R2-SAPI-002 Idea Tree prompt writes share the 1000-character limit, while stored over-limit prompts remain readable", async context => {
  const api = await apiFixture(context);
  const path = "/api/settings/idea-tree";
  const original = await (await api.request(path)).json() as Record<string, unknown>;
  const fields = ["designSystemPrompt", "aggregatorSystemPrompt", "propagateInsightSystemPrompt"] as const;
  const over = "x".repeat(1001);
  for (const field of fields) {
    const response = await api.json(path, { [field]: over });
    assert.equal(response.status, 400, `${field}: ${await response.text()}`);
    assert.deepEqual(await (await api.request(path)).json(), original, `${field}: a refused write changes nothing`);
  }
  const exact = "y".repeat(1000);
  for (const field of fields) {
    const response = await api.json(path, { [field]: exact });
    if (response.status !== 200) assert.fail(`${field}: ${response.status} ${await response.text()}`);
    assert.equal(((await response.json()) as Record<string, unknown>)[field], exact, `${field} stores all 1000 characters`);
  }
  const kept = await api.json(path, { maxDepth: 7 });
  assert.equal(kept.status, 200);
  const afterSave = await (await api.request(path)).json() as Record<string, unknown>;
  for (const field of fields) assert.equal(afterSave[field], exact, `${field} survives saving another field`);

  // An upgraded deployment can already hold an over-limit prompt. Reading it
  // must keep it intact, and saving an unrelated field must not reject or drop it.
  const legacy = "z".repeat(1001);
  await api.stop();
  const db = new DatabaseSync(resolve(api.root, "catalog.sqlite"));
  const row = db.prepare("SELECT json FROM catalog_state WHERE id=1").get() as { json: string };
  const catalog = JSON.parse(row.json);
  catalog.ideaTreeSettings = { ...catalog.ideaTreeSettings, designSystemPrompt: legacy };
  db.prepare("UPDATE catalog_state SET json=? WHERE id=1").run(JSON.stringify(catalog));
  db.close();
  await api.start();
  const loaded = await (await api.request(path)).json() as { designSystemPrompt?: string };
  assert.equal(loaded.designSystemPrompt, legacy, "the legacy prompt is read back without truncation");
  const unrelated = await api.json(path, { maxDepth: 6 });
  assert.equal(unrelated.status, 200);
  const stillThere = await (await api.request(path)).json() as { designSystemPrompt?: string; maxDepth: number };
  assert.equal(stillThere.designSystemPrompt, legacy, "an unrelated write keeps the legacy prompt");
  assert.equal(stillThere.maxDepth, 6);
});
