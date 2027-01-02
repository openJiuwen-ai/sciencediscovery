// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rmdir, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import type {
  SkillDetail, SkillMarketplaceCatalog, SkillMarketplaceEntryDetail, SkillMarketplaceInstallResult, SkillResourceContent,
  SkillVersionSummary,
} from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture, ownedHttp } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:windows", "os:linux", "arch:amd64", "arch:arm64", "model:none"],
});
const skillId = "owned-calibration";
const assetId = "methodology/calibration/" + skillId;
const marketplacePath = "/api/skill-marketplace";
const skillPath = "/api/skills/" + skillId;
const filePath = "references/coefficients.csv";
const catalogPath = marketplacePath + "/catalog";
type ControlledReply = (response: ServerResponse) => void | Promise<void>;

function release(version: string, csv: string, id = assetId) {
  const bytes = Buffer.from(zipSync({
    "SKILL.md": strToU8("---\nname: " + skillId + "\ndescription: A local calibration method.\n---\n\n# Calibrate a fixture\n"),
    [filePath]: strToU8(csv),
  }));
  return {
    bytes,
    listing: {
      id, kind: "skill", name: skillId, version,
      description: "Owned calibration release " + version,
      category: { domain: "astronomy", subdomain: "astronomical_analysis" },
      hardware: "cpu", type: "know-how", resources: [{ path: filePath, size: Buffer.byteLength(csv) }],
      download: { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length },
    },
  };
}

function catalogJson(assets: unknown[]) {
  return JSON.stringify({ code: 200, data: { schemaVersion: 1, assets } });
}

async function responseJson<T>(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function fixture(context: TestContext) {
  const first = release("2026.1", "a,b\n1,2\n");
  const second = release("2026.2", "a,b\n3,4\n");
  const packages = new Map([
    [first.listing.version, first.bytes],
    [second.listing.version, second.bytes],
  ]);
  const calls: Array<{ path: string; version: string | null; accept: string | undefined }> = [];
  const readers: ControlledReply[] = [];
  let entries: unknown[] = [first.listing];
  let catalogOverride: ControlledReply | undefined;
  let packageOverride: ((response: ServerResponse, bytes: Buffer, version: string) => void | Promise<void>) | undefined;
  const hub = await ownedHttp((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const version = url.searchParams.get("version");
    calls.push({ path: url.pathname, version, accept: request.headers.accept });
    const serve = async () => {
      if (url.pathname === "/api/v1/catalog") {
        if (catalogOverride) return await catalogOverride(response);
        response.writeHead(200, { "content-type": "application/json" }).end(catalogJson(entries));
        return;
      }
      if (url.pathname.endsWith("/readme")) {
        const handler = readers.shift();
        if (handler) return await handler(response);
        response.writeHead(200, { "content-type": "text/plain" }).end("Calibration guide α");
        return;
      }
      const bytes = version ? packages.get(version) : undefined;
      if (url.pathname.endsWith("/content") && bytes && version) {
        if (packageOverride) return await packageOverride(response, bytes, version);
        response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
        return;
      }
      response.writeHead(404).end();
    };
    void serve().catch(error => response.destroy(error));
  });
  context.after(() => hub.close());
  const api = await apiFixture(context, { skillHubBaseUrl: hub.url });
  return {
    first, second, calls, api, readers,
    list: (refresh = false) => api.request(catalogPath + (refresh ? "?refresh=wait" : "")).then(res => responseJson<SkillMarketplaceCatalog>(res)),
    detail: (listing?: string, id = assetId) => api.request(marketplacePath + "/entries/" + encodeURIComponent(id) + (listing ? "?snapshotId=" + listing : "")),
    install: (snapshotId: string, expectedRevision?: number, id = assetId) => api.json(marketplacePath + "/install", { assetId: id, snapshotId, expectedRevision }, "POST"),
    changeListing: (assets: unknown[]) => { entries = assets; },
    answerCatalogWith: (reply?: ControlledReply) => { catalogOverride = reply; },
    answerPackageWith: (reply?: typeof packageOverride) => { packageOverride = reply; },
    resource: () => api.request(skillPath + "/resources/" + encodeURIComponent(filePath)).then(res => responseJson<SkillResourceContent>(res)),
    versions: () => api.request(skillPath + "/versions").then(res => responseJson<SkillVersionSummary[]>(res)),
    catalogWrites: () => calls.filter(call => call.path === "/api/v1/catalog"),
    downloads: () => calls.filter(call => call.path.endsWith("/content")),
    cache: join(api.root, "skill-marketplace", "catalog.json"),
    restart: async () => { await api.stop(); await api.start(); },
  };
}

test("parallel cold catalog HTTP readers share one outstanding hub request and one durable snapshot", { timeout: 25_000 }, async context => {
  const system = await fixture(context);
  const releaseReply = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  system.answerCatalogWith(async response => {
    arrived.resolve();
    await releaseReply.promise;
    response.writeHead(200, { "content-type": "application/json" }).end(catalogJson([system.first.listing]));
  });
  const reads = Array.from({ length: 8 }, () => system.list());
  try {
    await arrived.promise;
    assert.equal(system.catalogWrites().length, 1);
  } finally {
    releaseReply.resolve();
  }
  const results = await Promise.all(reads);
  assert.equal(new Set(results.map(row => row.snapshotId)).size, 1);
  assert.equal(system.catalogWrites().length, 1);
  assert.equal(JSON.parse(await readFile(system.cache, "utf8")).fetchedAt, results[0]?.fetchedAt);
});

test("a waiting explicit refresh leaves the previous result readable and then publishes the changed listing", { timeout: 25_000 }, async context => {
  const system = await fixture(context);
  const prior = await system.list();
  const entered = Promise.withResolvers<void>();
  const releaseReply = Promise.withResolvers<void>();
  system.answerCatalogWith(async response => {
    entered.resolve();
    await releaseReply.promise;
    response.writeHead(200, { "content-type": "application/json" }).end(catalogJson([system.second.listing]));
  });
  const refreshed = system.list(true);
  try {
    await entered.promise;
    const waiting = await system.list();
    assert.equal(waiting.snapshotId, prior.snapshotId);
    assert.equal(waiting.entries[0]?.version, "2026.1");
  } finally {
    releaseReply.resolve();
  }
  const newCatalog = await refreshed;
  assert.notEqual(newCatalog.snapshotId, prior.snapshotId);
  assert.equal(newCatalog.entries[0]?.version, "2026.2");
  assert.equal((await system.list()).snapshotId, newCatalog.snapshotId);
});

test("a failed catalog refresh keeps the prior hub snapshot on disk and usable across API restart", async context => {
  const system = await fixture(context);
  const previous = await system.list();
  const previousBytes = await readFile(system.cache);
  system.answerCatalogWith(response => { response.writeHead(503).end("fixture unavailable"); });
  const refused = await responseJson<{ code: string }>(await system.api.request(catalogPath + "?refresh=wait"), 503);
  assert.equal(refused.code, "SKILL_HUB_UNAVAILABLE");
  assert.equal((await system.list()).stale, true);
  assert.deepEqual(await readFile(system.cache), previousBytes);
  await system.restart();
  const reopened = await system.list();
  assert.equal(reopened.snapshotId, previous.snapshotId);
  assert.equal(reopened.entries[0]?.version, previous.entries[0]?.version);
});

test("an unreadable catalog cache is replaced by a complete valid snapshot without leftover staging files", async context => {
  const system = await fixture(context);
  await mkdir(join(system.api.root, "skill-marketplace"), { recursive: true });
  await writeFile(system.cache, "{truncated:");
  const result = await system.list();
  assert.equal(system.catalogWrites().length, 1);
  assert.equal(result.entries[0]?.version, "2026.1");
  const repaired = JSON.parse(await readFile(system.cache, "utf8"));
  assert.equal(repaired.schemaVersion, 1);
  assert.equal(repaired.hub.data.assets[0].id, assetId);
  assert.deepEqual(await readdir(join(system.api.root, "skill-marketplace")), ["catalog.json"]);
});

test("catalog cache write failure preserves the live response and a corrected directory accepts a refreshed snapshot", async context => {
  const system = await fixture(context);
  await mkdir(system.cache, { recursive: true });
  const exposed = await system.list();
  assert.equal(exposed.entries[0]?.version, "2026.1");
  await rmdir(system.cache);
  system.changeListing([system.second.listing]);
  const recovered = await system.list(true);
  assert.equal(recovered.entries[0]?.version, "2026.2");
  assert.equal(JSON.parse(await readFile(system.cache, "utf8")).hub.data.assets[0].version, "2026.2");
});

test("a gzip README over its decoded byte budget is refused and a corrected reply can be read", async context => {
  const system = await fixture(context);
  system.readers.push(response => {
    const compressed = gzipSync("x".repeat(2 * 1024 * 1024 + 1));
    response.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip", "content-length": String(compressed.length) }).end(compressed);
  });
  const listing = await system.list();
  const rejected = await responseJson<{ code: string }>(await system.detail(listing.snapshotId), 502);
  assert.equal(rejected.code, "SKILL_HUB_INVALID_RESPONSE");
  const accepted = await responseJson<SkillMarketplaceEntryDetail>(await system.detail(listing.snapshotId));
  assert.equal(accepted.instructions, "Calibration guide α");
  assert.equal(system.calls.filter(call => call.path.endsWith("/readme")).length, 2);
});

test("invalid UTF-8 in README produces a readable refusal without caching that response", async context => {
  const system = await fixture(context);
  system.readers.push(response => { response.writeHead(200, { "content-type": "text/plain" }).end(Buffer.from([0xc3, 0x28])); });
  const listing = await system.list();
  const rejected = await responseJson<{ code: string; error: string }>(await system.detail(listing.snapshotId), 502);
  assert.equal(rejected.code, "SKILL_HUB_INVALID_RESPONSE");
  assert.match(rejected.error, /not valid UTF-8/);
  const accepted = await responseJson<SkillMarketplaceEntryDetail>(await system.detail(listing.snapshotId));
  assert.equal(accepted.instructions, "Calibration guide α");
  await responseJson<SkillMarketplaceEntryDetail>(await system.detail(listing.snapshotId));
  assert.equal(system.calls.filter(call => call.path.endsWith("/readme")).length, 2);
});

test("a hub update changes the persisted resource and retains the older revision provenance after restart", async context => {
  const system = await fixture(context);
  const initial = await system.list();
  const installed = await responseJson<SkillMarketplaceInstallResult>(await system.install(initial.snapshotId), 201);
  assert.equal(installed.skill.currentRevision, 1);
  system.changeListing([system.second.listing]);
  const newer = await system.list(true);
  assert.deepEqual(newer.entries[0]?.installation, {
    kind: "installed", locallyModified: false, revision: 1, skillId, updateAvailable: true,
  });
  const upgraded = await responseJson<SkillMarketplaceInstallResult>(await system.install(newer.snapshotId), 201);
  assert.equal(upgraded.status, "updated");
  assert.equal(upgraded.skill.currentRevision, 2);
  await system.restart();
  assert.equal((await system.resource()).content, "a,b\n3,4\n");
  assert.deepEqual((await system.versions()).map(row => [row.revision, row.provenance?.skillHub?.version]), [
    [2, "2026.2"], [1, "2026.1"],
  ]);
});

test("a local edit survives an unconfirmed hub update and an explicit replacement remains in history", async context => {
  const system = await fixture(context);
  const initial = await system.list();
  await responseJson(await system.install(initial.snapshotId), 201);
  await responseJson<SkillDetail>(await system.api.json(skillPath + "/files/" + encodeURIComponent(filePath),
    { expectedRevision: 1, content: "retained local coefficients" }));
  system.changeListing([system.second.listing]);
  const revision = await system.list(true);
  assert.deepEqual(revision.entries[0]?.installation, {
    kind: "installed", locallyModified: true, revision: 2, skillId, updateAvailable: true,
  });
  const refused = await responseJson<{ error: string }>(await system.install(revision.snapshotId), 409);
  assert.match(refused.error, /has local changes.*current revision 2/);
  assert.equal(system.downloads().length, 1);
  assert.equal((await system.resource()).content, "retained local coefficients");
  const replaced = await responseJson<SkillMarketplaceInstallResult>(await system.install(revision.snapshotId, 2), 201);
  assert.equal(replaced.skill.currentRevision, 3);
  assert.deepEqual((await system.versions()).map(row => [row.revision, row.provenance?.source]), [
    [3, "skill-hub"], [2, "manual"], [1, "skill-hub"],
  ]);
});

test("a newer local edit made while a hub download is pending wins the revision race", { timeout: 25_000 }, async context => {
  const system = await fixture(context);
  await responseJson(await system.install((await system.list()).snapshotId), 201);
  system.changeListing([system.second.listing]);
  const snapshot = await system.list(true);
  const requested = Promise.withResolvers<void>();
  const releaseReply = Promise.withResolvers<void>();
  system.answerPackageWith(async (response, bytes) => {
    requested.resolve();
    await releaseReply.promise;
    response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
  });
  const inFlight = system.install(snapshot.snapshotId);
  try {
    await requested.promise;
    await responseJson<SkillDetail>(await system.api.json(skillPath + "/files/" + encodeURIComponent(filePath),
      { expectedRevision: 1, content: "concurrent local edit" }));
  } finally {
    releaseReply.resolve();
  }
  const denied = await responseJson<{ error: string }>(await inFlight, 409);
  assert.match(denied.error, /expected 1, current 2/);
  await system.restart();
  assert.equal((await system.resource()).content, "concurrent local edit");
  assert.deepEqual((await system.versions()).map(row => row.revision), [2, 1]);
});

test("two overlapping installs of the same absent release write one revision and return distinct outcomes", { timeout: 25_000 }, async context => {
  const system = await fixture(context);
  const snapshot = await system.list();
  const both = Promise.withResolvers<void>();
  const releaseReply = Promise.withResolvers<void>();
  let downloads = 0;
  system.answerPackageWith(async (response, bytes) => {
    downloads += 1;
    if (downloads === 2) both.resolve();
    await releaseReply.promise;
    response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
  });
  const requests = [system.install(snapshot.snapshotId), system.install(snapshot.snapshotId)];
  try {
    await both.promise;
  } finally {
    releaseReply.resolve();
  }
  const results = await Promise.all(requests);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 201]);
  const bodies = await Promise.all(results.map(res => responseJson<SkillMarketplaceInstallResult>(res, res.status)));
  assert.deepEqual(bodies.map(value => value.status).sort(), ["imported", "unchanged"]);
  assert.deepEqual((await system.versions()).map(row => row.revision), [1]);
});

test("a hub filing change projects the installed identity by name across restart without recording a replacement", async context => {
  const system = await fixture(context);
  await responseJson(await system.install((await system.list()).snapshotId), 201);
  const movedId = "earth-science/reclassified/" + skillId;
  system.changeListing([{ ...system.first.listing, id: movedId }]);
  await system.list(true);
  await system.restart();
  const projected = await system.list();
  assert.equal(projected.entries[0]?.assetId, movedId);
  assert.deepEqual(projected.entries[0]?.installation, {
    kind: "installed", locallyModified: false, revision: 1, skillId, updateAvailable: false,
  });
  const unchanged = await responseJson<SkillMarketplaceInstallResult>(await system.install(projected.snapshotId, undefined, movedId));
  assert.equal(unchanged.status, "unchanged");
  assert.deepEqual((await system.versions()).map(row => row.provenance?.skillHub?.assetId), [assetId]);
});

test("a manually authored skill owns its name and the hub is never asked for replacement bytes", async context => {
  const system = await fixture(context);
  await responseJson(await system.api.json("/api/skills", { name: skillId, description: "A local method", instructions: "Keep this." }, "POST"), 201);
  const listing = await system.list();
  assert.deepEqual(listing.entries[0]?.installation, { kind: "name-taken", skillId });
  const refusal = await responseJson<{ error: string }>(await system.install(listing.snapshotId), 409);
  assert.match(refusal.error, /already installed from another source/);
  assert.equal(system.downloads().length, 0);
  const skill = await responseJson<SkillDetail>(await system.api.request(skillPath));
  assert.equal(skill.currentRevision, 1);
  assert.equal(skill.instructions, "Keep this.");
});
