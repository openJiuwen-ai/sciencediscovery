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
