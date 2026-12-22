// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { strToU8, zipSync } from "fflate";
import type { SkillMarketplaceCatalog, SkillMarketplaceEntryDetail, SkillMarketplaceInstallResult, SkillVersionSummary } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { currentTest } from "../../../test/support/tagged/context.mjs";
import { ownedHttp } from "./http.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { modelToolText } from "../../../test/helpers/swarm-model-result.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "agent:required", "status:external"],
});

const resource = "references/calibration.txt";
const marketplace = "/api/skill-marketplace";
type Message = { role: string; tool_call_id?: string; content: string };

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function setup(t: TestContext) {
  const id = `owned-market-${randomUUID().slice(0, 8)}`;
  const asset = `methods/references/${id}`;
  const releases = new Map<string, Buffer>();
  const downloads: string[] = [];
  const replies = { packageUnavailable: new Set<string>(), readmeCount: 0,
    readme: (async () => Buffer.from("Compare an independent reference.")) as () => Promise<Buffer> };
  const listing = (version: string, payload: string | Buffer, declaredId = id) => {
    const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(zipSync({
      "SKILL.md": strToU8(`---\nname: ${declaredId}\ndescription: Read an owned independent reference.\n---\n\n${payload}\n`),
      [resource]: strToU8(payload),
    }));
    releases.set(version, bytes);
    return { id: asset, kind: "skill", name: id, version, description: `Calibration release ${version}`,
      download: { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length } };
  };
  let active = listing("v1", "Reference reading C-114.");
  const hub = await ownedHttp((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    if (url.pathname === "/api/v1/catalog") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 200, data: { schemaVersion: 1, assets: [active] } }));
      return;
    }
    if (url.pathname === `/api/v1/assets/${encodeURIComponent(asset)}/readme`) {
      replies.readmeCount++;
      void replies.readme().then(bytes => response.writeHead(200, { "content-type": "text/plain" }).end(bytes), error => response.destroy(error));
      return;
    }
    const version = url.searchParams.get("version") ?? "";
    const bytes = releases.get(version);
    if (url.pathname === `/api/v1/artifacts/${encodeURIComponent(asset)}/content` && bytes) {
      downloads.push(version);
      if (replies.packageUnavailable.has(version)) response.writeHead(503).end("release unavailable");
      else response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
      return;
    }
    response.writeHead(404).end();
  });
  t.after(hub.close);
  const f = await agentArtifactFixture(t, { skillHubBaseUrl: hub.url });
  const refresh = () => f.api.request(`${marketplace}/catalog?refresh=wait`).then(response => json<SkillMarketplaceCatalog>(response));
  const change = async (version: string, payload: string | Buffer, declaredId?: string) => {
    active = listing(version, payload, declaredId);
    return refresh();
  };
  const install = (snapshotId: string, expectedRevision?: number) => f.api.json(`${marketplace}/install`, { assetId: asset, snapshotId, expectedRevision }, "POST");
  const detail = (snapshotId: string) => f.api.request(`${marketplace}/entries/${encodeURIComponent(asset)}?snapshotId=${snapshotId}`);
  const versions = () => f.api.request(`/api/skills/${id}/versions`).then(response => json<SkillVersionSummary[]>(response));
  const select = () => f.api.json(`/api/sessions/${f.sessionId}`, { enabledSkillIds: [id], skillSelectionMode: "selected" }, "PATCH").then(response => json(response));
  const read = async (prompt: string) => {
    const toolId = randomUUID();
    f.planned.push(currentTest()?.entry.backend === "hyperbot"
      ? { id: toolId, name: "read_skill", arguments: { name: id, path: resource }, discover: true }
      : { id: toolId, name: "skill_tool", arguments: { skill_name: id, relative_file_path: resource } });
    const settled = await f.settle(await f.start(prompt));
    assert.equal(settled.status, "completed", settled.error ?? "Swarm skill run did not complete");
    const requests = f.modelRequests.flatMap(request => request.messages as Message[]);
    const message = requests.find(row => row.role === "tool" && row.tool_call_id === toolId);
    assert.ok(message, `Swarm must return the requested skill resource during ${prompt}`);
    return modelToolText(message.content);
  };
  const initialize = async () => {
    const initial = await refresh();
    const installed = await json<SkillMarketplaceInstallResult>(await install(initial.snapshotId), 201);
    assert.equal(installed.skill.currentRevision, 1);
    await select();
    return initial;
  };
  return { ...f, id, asset, refresh, change, install, detail, versions, select, read, initialize, downloads, replies };
}

test("a retained Marketplace listing installs its exact older package even after a newer Swarm skill release is advertised", async t => {
  const f = await setup(t);
  const first = await f.refresh();
  const latest = await f.change("v2", "Reference reading C-259.");
  assert.notEqual(latest.snapshotId, first.snapshotId);
  await json(await f.install(first.snapshotId), 201);
  await f.select();
  assert.match(await f.read("Read the older exact release after refreshing Marketplace."), /C-114/u);
  await json(await f.install(latest.snapshotId), 201);
  assert.match(await f.read("Read the newly authorized Marketplace release."), /C-259/u);
  assert.deepEqual(f.downloads, ["v1", "v2"]);
  assert.deepEqual((await f.versions()).map(row => row.provenance?.skillHub?.version), ["v2", "v1"]);
});

test("Marketplace snapshot eviction prevents a stale install while the installed Swarm skill and newer review stay usable", async t => {
  const f = await setup(t);
  const original = await f.initialize();
  for (const version of ["v2", "v3", "v4"]) await f.change(version, `Reference ${version}`);
  const latest = await f.change("v5", "Reference reading C-510.");
  const response = await f.install(original.snapshotId);
  assert.equal(response.status, 409, await response.clone().text());
  assert.equal((await response.json() as { code: string }).code, "SKILL_MARKETPLACE_SNAPSHOT");
  assert.deepEqual(f.downloads, ["v1"]);
  assert.match(await f.read("Keep the installed calibration after a stale review is refused."), /C-114/u);
  await json(await f.install(latest.snapshotId), 201);
  assert.match(await f.read("Use the newest reviewed calibration."), /C-510/u);
});

test("a Control restart reloads the latest Marketplace review and the prior installed Swarm skill without a new download", async t => {
  const f = await setup(t);
  const original = await f.initialize();
  const latest = await f.change("v2", "Reference reading C-271.");
  assert.match(await f.read("Load the original release before restarting Control."), /C-114/u);
  await f.api.stop();
  await f.api.start();
  const unavailable = await json<{ code: string }>(await f.install(original.snapshotId), 409);
  assert.equal(unavailable.code, "SKILL_MARKETPLACE_SNAPSHOT");
  const persisted = await json<SkillMarketplaceCatalog>(await f.api.request(`${marketplace}/catalog`));
  assert.equal(persisted.snapshotId, latest.snapshotId);
  assert.deepEqual(f.downloads, ["v1"]);
  assert.match(await f.read("Use the installed release again after restarting Control."), /C-114/u);
  await json(await f.install(latest.snapshotId), 201);
  assert.match(await f.read("Accept the persisted newer Marketplace release."), /C-271/u);
});

test("a Marketplace package for a different Skill leaves the selected Swarm Skill and its version history intact", async t => {
  const f = await setup(t);
  await f.initialize();
  const otherId = `${f.id}-unrelated`;
  const wrong = await f.change("v2", "Unrelated calibration C-505.", otherId);
  const rejected = await json<{ code: string; error: string }>(await f.install(wrong.snapshotId), 409);
  assert.equal(rejected.code, "SKILL_HUB_CONTENT_CHANGED");
  assert.match(rejected.error, /Package declares Skill/u);
  assert.equal((await f.api.request(`/api/skills/${otherId}`)).status, 404);
  assert.deepEqual((await f.versions()).map(version => version.revision), [1]);
  assert.match(await f.read("Read the installed method after refusing the differently named package."), /C-114/u);
  const corrected = await f.change("v3", "Matched calibration C-635.");
  await json(await f.install(corrected.snapshotId), 201);
  assert.match(await f.read("Use the release whose declared Skill matches its review."), /C-635/u);
});

test("an unavailable Marketplace package preserves the active Swarm coefficients and a retry installs the same release", async t => {
  const f = await setup(t);
  await f.initialize();
  const next = await f.change("v2", "Reference target C-266.");
  f.replies.packageUnavailable.add("v2");
  const refusal = await json<{ code: string; error: string }>(await f.install(next.snapshotId), 503);
  assert.equal(refusal.code, "SKILL_HUB_UNAVAILABLE");
  assert.match(refusal.error, /503/u);
  assert.deepEqual((await f.versions()).map(version => version.revision), [1]);
  assert.match(await f.read("Use the already active method while the remote package is unavailable."), /C-114/u);
  f.replies.packageUnavailable.delete("v2");
  await json(await f.install(next.snapshotId), 201);
  assert.match(await f.read("Use the retried release with its corrected download."), /C-266/u);
  assert.deepEqual(f.downloads, ["v1", "v2", "v2"]);
});

test("shared Marketplace README reads drop a bad response and recover without changing the version Swarm executes", async t => {
  const f = await setup(t);
  const { snapshotId } = await f.initialize();
  const gate = Promise.withResolvers<Buffer>();
  f.replies.readme = () => gate.promise;
  const first = f.detail(snapshotId);
  const second = f.detail(snapshotId);
  try {
    await waitFor(async () => f.replies.readmeCount, count => count === 1);
    assert.match(await f.read("Read the installed skill while both Marketplace previews wait."), /C-114/u);
  } finally { gate.resolve(Buffer.from([0xc3, 0x28])); }
  for (const response of await Promise.all([first, second])) {
    const body = await json<{ code: string }>(response, 502);
    assert.equal(body.code, "SKILL_HUB_INVALID_RESPONSE");
  }
  assert.equal(f.replies.readmeCount, 1);
  f.replies.readme = async () => Buffer.from("Recovered preview α.");
  const detail = await json<SkillMarketplaceEntryDetail>(await f.detail(snapshotId));
  assert.equal(detail.instructions, "Recovered preview α.");
  assert.equal(f.replies.readmeCount, 2);
  assert.deepEqual(f.downloads, ["v1"]);
  assert.deepEqual((await f.versions()).map(version => version.revision), [1]);
});

test("reinstalling the same reviewed Marketplace package returns unchanged and preserves the Swarm resource revision", async t => {
  const f = await setup(t);
  const { snapshotId } = await f.initialize();
  const versions = await f.versions();
  assert.match(await f.read("Read the method before repeating the Marketplace install."), /C-114/u);
  const result = await json<SkillMarketplaceInstallResult>(await f.install(snapshotId));
  assert.equal(result.status, "unchanged");
  assert.equal(result.skill.currentRevision, 1);
  assert.deepEqual(await f.versions(), versions);
  assert.match(await f.read("Read the same method after the unchanged approval."), /C-114/u);
  assert.deepEqual(f.downloads, ["v1", "v1"]);
});
