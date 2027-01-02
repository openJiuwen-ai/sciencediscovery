// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { strToU8, zipSync } from "fflate";

import { sha256 } from "@sciencediscovery/cas";
import { closeApiServer, createApiServer } from "./http/index.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import type { ServerConfig } from "./bootstrap/config.js";
import type { SkillMarketplaceCatalog, SkillMarketplaceEntryDetail } from "@sciencediscovery/schema";

const authorization = { authorization: "Bearer test-token" };
const ABALIGN = "biology/bioinformatics/abalign";
const COMMUNITY = "biology/bioinformatics/pdb-nanobody-verify";
const COMMUNITY_DISPLAY_NAME = "单域抗体结构核验";
const DIGEST = "1a".repeat(32);

function testConfig(dataDir: string, skillHubBaseUrl?: string): ServerConfig {
  return {
    authToken: "test-token",
    dataDir,
    gatewayIdleTimeoutMs: 240_000,
    gatewayTurnTimeoutMs: 0,
    host: "127.0.0.1",
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(dataDir, "model-catalog/absent.json"),
    paperPythonPath: resolve(dataDir, "no-python"),
    paperWorkerPath: resolve(dataDir, "no-worker"),
    permissionWaitTimeoutMs: 0,
    port: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token",
    runnerUrl: "http://127.0.0.1:1",
    ...(skillHubBaseUrl === undefined ? {} : { skillHubBaseUrl }),
    sshConfigPath: resolve(dataDir, "ssh-config"),
    staticDir: resolve(dataDir, "missing-web-dist"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "http://127.0.0.1:1", internalToken: "test" },
    evolve: { url: "", internalToken: "" },
  };
}

/** A throwaway repository root, so nothing this test writes lands in the checkout. */
async function temporaryRepository(): Promise<string> {
  const root = resolve(process.cwd(), ".tmp", "skill-marketplace-api");
  await mkdir(root, { recursive: true });
  const repository = await mkdtemp(root);
  await mkdir(resolve(repository, "skills", "literature-searcher"), { recursive: true });
  await writeFile(resolve(repository, "skills", "literature-searcher", "SKILL.md"), [
    "---",
    "name: literature-searcher",
    "description: Search the literature for evidence.",
    "---",
    "",
  ].join("\n"));
  return repository;
}

/** A Skill package the hub can serve: a zip of one SKILL.md. */
function skillPackage(name = "abalign"): Buffer {
  return Buffer.from(zipSync({ "SKILL.md": strToU8(["---", `name: ${name}`, "description: A fixture Skill.", "---", "", `# ${name}`, ""].join("\n")) }));
}

/** The hub as the marketplace finds it on the loopback interface. */
async function fakeHub(context: TestContext, options: { package?: Buffer; communityPackage?: Buffer; advertisedSha256?: string } = {}) {
  const pkg = options.package;
  const communityPkg = options.communityPackage;
  const download = pkg === undefined
    ? { sha256: DIGEST, size: 1859 }
    : { sha256: options.advertisedSha256 ?? sha256(pkg), size: pkg.length };
  const communityDownload = communityPkg === undefined
    ? { sha256: "2a".repeat(32), size: 1200 }
    : { sha256: sha256(communityPkg), size: communityPkg.length };
  const requests: string[] = [];
  let catalogBody = JSON.stringify({
    code: 200,
    message: "ok",
    data: {
      schemaVersion: 1,
      generatedAt: "2026-12-01T00:00:00.000Z",
      assets: [
        {
          id: ABALIGN,
          kind: "skill",
          name: "abalign",
          description: "High-throughput MSA for antibody repertoires.",
          version: "snapshot-20261125",
          source: "mindscience",
          author: "Yang Cao Lab",
          category: { domain: "biology", subdomain: "bioinformatics" },
          download,
          hardware: "cpu",
          type: "know-how",
        },
        // The hub lists the bundled Skill as well. The marketplace does not offer it.
        { id: "literature-searcher", kind: "skill", name: "literature-searcher", description: "Bundled.", version: "1.0.0", download: { sha256: DIGEST, size: 900 } },
        ...(communityPkg === undefined ? [] : [{
          id: COMMUNITY,
          kind: "skill",
          name: COMMUNITY_DISPLAY_NAME,
          description: "Community Skill with a display name.",
          version: "0.1.1",
          source: "community",
          author: "Antibody team",
          category: { domain: "biology", subdomain: "bioinformatics" },
          download: communityDownload,
          hardware: "cpu",
          type: "know-how",
        }]),
      ],
      categories: {},
      sources: {},
    },
  });
  const server: Server = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/api/v1/catalog") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(catalogBody);
      return;
    }
    if (request.url?.startsWith(`/api/v1/assets/${encodeURIComponent(ABALIGN)}/readme`)) {
      response.writeHead(200, { "content-type": "text/markdown" });
      response.end("# Abalign\n\nAlign antibody repertoires.\n");
      return;
    }
    if (request.url?.startsWith(`/api/v1/assets/${encodeURIComponent(COMMUNITY)}/readme`)) {
      response.writeHead(200, { "content-type": "text/markdown" });
      response.end("# PDB nanobody verify\n\nVerify nanobody structures.\n");
      return;
    }
    if (pkg && request.url?.startsWith(`/api/v1/artifacts/${encodeURIComponent(ABALIGN)}/content`)) {
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(pkg.length) });
      response.end(pkg);
      return;
    }
    if (communityPkg && request.url?.startsWith(`/api/v1/artifacts/${encodeURIComponent(COMMUNITY)}/content`)) {
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(communityPkg.length) });
      response.end(communityPkg);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => {
    server.closeAllConnections();
    server.close(() => done());
  }));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    /** Closes the listener, so the next request to it is refused. */
    goAway: () => new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    }),
    answerWith: (body: unknown) => { catalogBody = JSON.stringify(body); },
  };
}

async function startApi(context: TestContext, repository: string, skillHubBaseUrl?: string): Promise<{ dataDir: string; origin: string }> {
  const dataDir = resolve(repository, `data-${skillHubBaseUrl === undefined ? "off" : "on"}`);
  await mkdir(dataDir, { recursive: true });
  const server = createApiServer(testConfig(dataDir, skillHubBaseUrl), { mcpTransport: offlineMcpTransport, repositoryRoot: repository });
  context.after(async () => {
    await closeApiServer(server);
    await rm(repository, { force: true, recursive: true, maxRetries: 10 });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { dataDir, origin: `http://127.0.0.1:${address.port}` };
}

async function get(origin: string, path: string, auth: Record<string, string> = authorization): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${origin}${path}`, { headers: auth });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function post(origin: string, path: string, body: unknown, auth: Record<string, string> = authorization): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("the Skill marketplace routes answer with the hub's catalog, and only to a caller holding the token", async (context) => {
  const repository = await temporaryRepository();
  const hub = await fakeHub(context);
  const { dataDir, origin } = await startApi(context, repository, hub.url);

  const anonymous = await get(origin, "/api/skill-marketplace/catalog", {});
  assert.equal(anonymous.status, 401);
  assert.deepEqual(hub.requests, [], "an anonymous caller never reaches the hub");

  const listed = await get(origin, "/api/skill-marketplace/catalog");
  assert.equal(listed.status, 200);
  const catalog = listed.body as unknown as SkillMarketplaceCatalog;
  assert.equal(catalog.stale, false);
  assert.equal(catalog.refreshing, false);
  assert.match(catalog.snapshotId, /^[a-f0-9]{64}$/u);
  assert.deepEqual(catalog.entries.map((entry) => entry.name), ["abalign"]);
  assert.equal(catalog.entries[0]?.displayName, "abalign");
  assert.deepEqual(catalog.entries[0]?.labels?.domain, { en: "Biology", zh: "生物学" });
  assert.equal(catalog.entries[0]?.installation.kind, "not-installed");
  assert.deepEqual(hub.requests, ["/api/v1/catalog"]);

  // The last good catalog is kept under the data directory.
  const cache = JSON.parse(await readFile(resolve(dataDir, "skill-marketplace", "catalog.json"), "utf8")) as { schemaVersion: number };
  assert.equal(cache.schemaVersion, 1);

  // A second read inside the cache's life is answered without the hub.
  const again = await get(origin, "/api/skill-marketplace/catalog");
  assert.equal(again.status, 200);
  assert.deepEqual(hub.requests, ["/api/skill-marketplace".replace("/skill-marketplace", "/v1/catalog")]);

  const encoded = encodeURIComponent(ABALIGN);
  const detail = await get(origin, `/api/skill-marketplace/entries/${encoded}?snapshotId=${catalog.snapshotId}`);
  assert.equal(detail.status, 200);
  const entry = detail.body as unknown as SkillMarketplaceEntryDetail;
  assert.equal(entry.name, "abalign");
  assert.equal(entry.displayName, "abalign");
  assert.equal(entry.instructions, "# Abalign\n\nAlign antibody repertoires.\n");
  assert.equal(entry.installation.kind, "not-installed");
  assert.deepEqual(hub.requests.at(-1), `/api/v1/assets/${encoded}/readme?format=text`);

  // An explicit refresh asks the hub again before answering.
  const refreshed = await get(origin, "/api/skill-marketplace/catalog?refresh=wait");
  assert.equal(refreshed.status, 200);
  assert.equal(hub.requests.filter((path) => path === "/api/v1/catalog").length, 2);
});

test("the marketplace's refusals reach the client with their status and their code", async (context) => {
  const repository = await temporaryRepository();
  const hub = await fakeHub(context);
  const { origin } = await startApi(context, repository, hub.url);

  const unknownSnapshot = await get(origin, `/api/skill-marketplace/entries/${encodeURIComponent(ABALIGN)}?snapshotId=${"0".repeat(64)}`);
  assert.equal(unknownSnapshot.status, 409);
  assert.equal(unknownSnapshot.body.code, "SKILL_MARKETPLACE_SNAPSHOT");

  const { body } = await get(origin, "/api/skill-marketplace/catalog");
  const missing = await get(origin, `/api/skill-marketplace/entries/not-listed?snapshotId=${String(body.snapshotId)}`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "SKILL_MARKETPLACE_NOT_FOUND");

  // A hub id arrives percent-encoded; one that is not valid encoding is the
  // caller's mistake, answered before the marketplace is consulted.
  const malformed = await get(origin, "/api/skill-marketplace/entries/biology%2F%%20abalign");
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.body, { error: "Malformed path parameter: assetId" });

  hub.answerWith({ code: 200, data: { schemaVersion: 2, assets: [] } });
  const unreadable = await get(origin, "/api/skill-marketplace/catalog?refresh=wait");
  assert.equal(unreadable.status, 502);
  assert.equal(unreadable.body.code, "SKILL_HUB_INVALID_RESPONSE");
});

test("a hub that cannot be reached is an unavailable service once there is no catalog to show", async (context) => {
  const repository = await temporaryRepository();
  const hub = await fakeHub(context);
  await hub.goAway();
  const { origin } = await startApi(context, repository, hub.url);

  const failure = await get(origin, "/api/skill-marketplace/catalog");
  assert.equal(failure.status, 503);
  assert.equal(failure.body.code, "SKILL_HUB_UNAVAILABLE");
});

test("without a hub configured the marketplace is disabled and the hub is never contacted", async (context) => {
  const repository = await temporaryRepository();
  const hub = await fakeHub(context);
  const { origin } = await startApi(context, repository);

  const disabled = await get(origin, "/api/skill-marketplace/catalog");
  assert.equal(disabled.status, 404);
  assert.equal(disabled.body.code, "SKILL_HUB_DISABLED");
  assert.deepEqual(hub.requests, []);

  // The rest of the Skill routes are untouched by the marketplace being off.
  const skills = await fetch(`${origin}/api/skills`, { headers: authorization });
  assert.equal(skills.status, 200);
  assert.ok((await skills.json() as Array<{ id: string }>).some((skill) => skill.id === "literature-searcher"));
});

test("installing an entry writes the Skill, and the next catalog read says it came from the hub", async (context) => {
  const repository = await temporaryRepository();
  const pkg = skillPackage();
  const hub = await fakeHub(context, { package: pkg });
  const { origin } = await startApi(context, repository, hub.url);

  const listed = await get(origin, "/api/skill-marketplace/catalog");
  const snapshotId = String(listed.body.snapshotId);
  const installed = await post(origin, "/api/skill-marketplace/install", { assetId: ABALIGN, snapshotId });
  assert.equal(installed.status, 201, JSON.stringify(installed.body));
  assert.equal(installed.body.status, "imported");
  const skill = installed.body.skill as { currentRevision: number; id: string; skillHub?: { assetId: string } };
  assert.equal(skill.id, "abalign");
  assert.equal(skill.currentRevision, 1);
  assert.equal(skill.skillHub?.assetId, ABALIGN);
  // The package was fetched for the version the listing named, and named as a binary.
  assert.equal(hub.requests.at(-1), `/api/v1/artifacts/${encodeURIComponent(ABALIGN)}/content?version=snapshot-20261125`);

  // The rest of the app learns of the new Skill at once, as after an upload.
  const skills = await fetch(`${origin}/api/skills`, { headers: authorization });
  assert.ok((await skills.json() as Array<{ id: string }>).some((entry) => entry.id === "abalign"));

  // The state is projected from the installed catalog, not from the hub's answer.
  const after = await get(origin, "/api/skill-marketplace/catalog");
  assert.equal(after.status, 200);
  const entries = after.body.entries as Array<{ installation: unknown; name: string }>;
  assert.deepEqual(entries.map((entry) => entry.name), ["abalign"]);
  assert.deepEqual(entries[0]?.installation, {
    kind: "installed", locallyModified: false, revision: 1, skillId: "abalign", updateAvailable: false,
  });
});

test("a community entry with a non-ASCII display name is listed with displayName and installed under its package name", async (context) => {
  const repository = await temporaryRepository();
  const communityPkg = skillPackage("pdb-nanobody-verify");
  const hub = await fakeHub(context, { communityPackage: communityPkg });
  const { origin } = await startApi(context, repository, hub.url);

  const listed = await get(origin, "/api/skill-marketplace/catalog");
  assert.equal(listed.status, 200);
  const catalog = listed.body as unknown as SkillMarketplaceCatalog;
  const community = catalog.entries.find((entry) => entry.assetId === COMMUNITY);
  assert.ok(community);
  assert.equal(community.name, "pdb-nanobody-verify");
  assert.equal(community.displayName, COMMUNITY_DISPLAY_NAME);
  assert.equal(community.installation.kind, "not-installed");

  const detail = await get(origin, `/api/skill-marketplace/entries/${encodeURIComponent(COMMUNITY)}?snapshotId=${catalog.snapshotId}`);
  assert.equal(detail.status, 200);
  assert.equal((detail.body as unknown as SkillMarketplaceEntryDetail).name, "pdb-nanobody-verify");
  assert.equal((detail.body as unknown as SkillMarketplaceEntryDetail).displayName, COMMUNITY_DISPLAY_NAME);

  const installed = await post(origin, "/api/skill-marketplace/install", { assetId: COMMUNITY, snapshotId: catalog.snapshotId });
  assert.equal(installed.status, 201, JSON.stringify(installed.body));
  assert.equal(installed.body.status, "imported");
  assert.equal((installed.body.skill as { id: string }).id, "pdb-nanobody-verify");
  assert.equal(hub.requests.at(-1), `/api/v1/artifacts/${encodeURIComponent(COMMUNITY)}/content?version=0.1.1`);

  const after = await get(origin, "/api/skill-marketplace/catalog");
  const installedCommunity = (after.body as unknown as SkillMarketplaceCatalog).entries.find((entry) => entry.assetId === COMMUNITY);
  assert.equal(installedCommunity?.displayName, COMMUNITY_DISPLAY_NAME);
  assert.deepEqual(installedCommunity?.installation, {
    kind: "installed", locallyModified: false, revision: 1, skillId: "pdb-nanobody-verify", updateAvailable: false,
  });
});

test("installing the release that is already installed answers unchanged and writes no revision", async (context) => {
  const repository = await temporaryRepository();
  const hub = await fakeHub(context, { package: skillPackage() });
  const { origin } = await startApi(context, repository, hub.url);

  const listed = await get(origin, "/api/skill-marketplace/catalog");
  const snapshotId = String(listed.body.snapshotId);
  const first = await post(origin, "/api/skill-marketplace/install", { assetId: ABALIGN, snapshotId });
  assert.equal(first.status, 201);

  const again = await post(origin, "/api/skill-marketplace/install", { assetId: ABALIGN, snapshotId });
  assert.equal(again.status, 200);
  assert.equal(again.body.status, "unchanged");
  assert.equal((again.body.skill as { currentRevision: number }).currentRevision, 1);
});

test("an install is refused before anything is fetched when the request or the listing cannot be acted on", async (context) => {
  const repository = await temporaryRepository();
  const hub = await fakeHub(context, { package: skillPackage() });
  const { origin } = await startApi(context, repository, hub.url);

  const anonymous = await post(origin, "/api/skill-marketplace/install", { assetId: ABALIGN, snapshotId: "0".repeat(64) }, {});
  assert.equal(anonymous.status, 401);

  for (const body of [{}, { assetId: ABALIGN }, { assetId: ABALIGN, snapshotId: "not-a-snapshot" }, { assetId: "", snapshotId: "0".repeat(64) }]) {
    const refused = await post(origin, "/api/skill-marketplace/install", body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(refused.body.code, "INVALID_SKILL_MARKETPLACE_REQUEST");
  }
  assert.equal(hub.requests.length, 0, "a refused request never reaches the hub");

  const listed = await get(origin, "/api/skill-marketplace/catalog");
  const snapshotId = String(listed.body.snapshotId);
  const unknownSnapshot = await post(origin, "/api/skill-marketplace/install", { assetId: ABALIGN, snapshotId: "0".repeat(64) });
  assert.equal(unknownSnapshot.status, 409);
  assert.equal(unknownSnapshot.body.code, "SKILL_MARKETPLACE_SNAPSHOT");

  const unknownEntry = await post(origin, "/api/skill-marketplace/install", { assetId: "biology/bioinformatics/absent", snapshotId });
  assert.equal(unknownEntry.status, 404);
  assert.equal(unknownEntry.body.code, "SKILL_MARKETPLACE_NOT_FOUND");
  assert.ok(!hub.requests.some((path) => path.startsWith("/api/v1/artifacts/")), "no package was fetched for a request that cannot be granted");
});

test("a package that is not the release the catalog listed is refused and nothing is installed", async (context) => {
  const repository = await temporaryRepository();
  // The listing names one digest; the hub serves bytes that do not produce it.
  const hub = await fakeHub(context, { package: skillPackage(), advertisedSha256: "1a".repeat(32) });
  const { origin } = await startApi(context, repository, hub.url);

  const listed = await get(origin, "/api/skill-marketplace/catalog");
  const refused = await post(origin, "/api/skill-marketplace/install", { assetId: ABALIGN, snapshotId: String(listed.body.snapshotId) });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "SKILL_HUB_CONTENT_CHANGED");

  const skills = await fetch(`${origin}/api/skills`, { headers: authorization });
  assert.ok(!(await skills.json() as Array<{ id: string }>).some((entry) => entry.id === "abalign"));
});

test("a package that declares another Skill is refused for the listing that named it", async (context) => {
  const repository = await temporaryRepository();
  // The listing is for abalign; the bytes declare a different Skill.
  const hub = await fakeHub(context, { package: skillPackage("other-skill") });
  const { origin } = await startApi(context, repository, hub.url);

  const listed = await get(origin, "/api/skill-marketplace/catalog");
  const refused = await post(origin, "/api/skill-marketplace/install", { assetId: ABALIGN, snapshotId: String(listed.body.snapshotId) });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "SKILL_HUB_CONTENT_CHANGED");

  const installed = await (await fetch(`${origin}/api/skills`, { headers: authorization })).json() as Array<{ id: string }>;
  assert.ok(!installed.some((entry) => entry.id === "abalign" || entry.id === "other-skill"), "neither Skill was written");
});
