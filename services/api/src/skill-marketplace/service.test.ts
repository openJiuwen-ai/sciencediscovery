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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { TestContext } from "node:test";

import type {
  SkillDescriptor,
  SkillHubInstallation,
  SkillMarketplaceInstallResult,
  SkillVersionProvenance,
} from "@sciencediscovery/schema";

import { sha256 } from "@sciencediscovery/cas";
import { SkillCatalogError } from "@sciencediscovery/specialist";

import { SkillHubClient, SKILL_HUB_CATALOG_MAX_BYTES, SKILL_HUB_PACKAGE_MAX_BYTES } from "./hub-client.js";
import { SkillMarketplace, SkillMarketplaceError, type SkillPackageInstaller } from "./service.js";

const DIGEST_A = "1a".repeat(32);
const DIGEST_B = "2b".repeat(32);
const ABALIGN = "biology/bioinformatics/abalign";
const ORIGINAL = "High-throughput MSA for antibody repertoires.";

function hubAsset(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ABALIGN,
    kind: "skill",
    name: "abalign",
    description: ORIGINAL,
    version: "snapshot-20261125",
    source: "mindscience",
    author: "Yang Cao Lab",
    tags: [],
    category: { domain: "biology", subdomain: "bioinformatics" },
    download: { sha256: DIGEST_A, size: 1859, url: "/api/v1/artifacts/biology%2Fbioinformatics%2Fabalign/content" },
    readme: "/api/v1/assets/biology%2Fbioinformatics%2Fabalign/readme?format=text",
    resources: [{ path: "references/usage.md", size: 120, url: "/api/v1/assets/biology%2Fbioinformatics%2Fabalign/versions/snapshot-20261125/files/content?path=references%2Fusage.md" }],
    hardware: "cpu",
    type: "know-how",
    related: null,
    ...overrides,
  };
}

/** The hub's catalog as its API wraps it. */
const catalogAnswer = (assets: unknown[]) => ({
  code: 200,
  message: "ok",
  data: { schemaVersion: 1, generatedAt: "2026-12-01T00:00:00.000Z", assets, categories: {}, sources: {} },
});

type HubRequest = { headers: IncomingMessage["headers"]; path: string };
type Reply = (request: HubRequest, response: ServerResponse) => void;

function json(value: unknown): Reply {
  return (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
}

/** A connection that closes before any answer, as a hub that went away looks. */
const unreachable: Reply = (_request, response) => {
  response.socket?.destroy();
};

const readme: Reply = (_request, response) => {
  response.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
  response.end("# Abalign\n\nAlign antibody repertoires.\n");
};

interface FakeHub {
  url: string;
  requests: HubRequest[];
  /** What the catalog path answers. A test replaces it to change the hub's mind. */
  catalog: Reply;
  /** The package each asset is served as, by asset id. */
  packages: Map<string, Buffer>;
  /** Replaces how a package is served, to make the hub misbehave. */
  package?: Reply;
  close(): Promise<void>;
}

/** A hub on the loopback interface that answers from memory and remembers what it was asked. */
async function fakeHub(catalog: Reply = json(catalogAnswer([hubAsset()]))): Promise<FakeHub> {
  const hub: FakeHub = {
    url: "",
    requests: [],
    catalog,
    packages: new Map(),
    close: () => new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
  const server: Server = createServer((request, response) => {
    const received: HubRequest = { headers: request.headers, path: request.url ?? "" };
    hub.requests.push(received);
    if (request.url === "/api/v1/catalog") return void hub.catalog(received, response);
    if (request.url?.startsWith("/api/v1/assets/")) return void readme(received, response);
    const artifact = request.url?.match(/^\/api\/v1\/artifacts\/([^/]+)\/content(?:\?.*)?$/u);
    if (artifact) {
      if (hub.package) return void hub.package(received, response);
      const bytes = hub.packages.get(decodeURIComponent(artifact[1]!));
      if (!bytes) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytes.length) });
      response.end(bytes);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  hub.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return hub;
}

function installed(overrides: Partial<SkillDescriptor> = {}): SkillDescriptor {
  return {
    currentRevision: 1,
    description: "",
    diagnostics: [],
    hash: "hash",
    id: "abalign",
    name: "abalign",
    readOnly: false,
    resourceSummary: { bytes: 0, files: 0, kinds: { asset: 0, other: 0, reference: 0, script: 0 } },
    source: "managed",
    version: "revision:1",
    ...overrides,
  };
}

const hubRelease = (sha256 = DIGEST_A): SkillHubInstallation => ({ assetId: ABALIGN, revision: 1, sha256, size: 1859, version: "snapshot-20261125" });

/** A marketplace over a throwaway data directory, with a clock the test moves
 *  and an installed catalog the test sets. */
async function marketplaceFor(context: TestContext, hub: FakeHub, options: { readCacheFile?: (path: string) => Promise<string>; timeoutMs?: number } = {}) {
  const scratch = resolve(process.cwd(), ".tmp");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(resolve(scratch, "skill-marketplace-"));
  context.after(() => rm(root, { force: true, recursive: true, maxRetries: 10 }));
  let clock = Date.parse("2026-12-02T08:00:00.000Z");
  let skills: readonly SkillDescriptor[] = [];
  const cachePath = resolve(root, "skill-marketplace", "catalog.json");
  /** What the catalog was asked to write, in order. The real catalog is not in
   *  these tests; what it does with a package is its own suite's to prove. */
  const writes: Array<{ bytes: Buffer; expectedRevision?: number; expectedSkillId?: string; provenance: SkillVersionProvenance }> = [];
  let outcome: SkillMarketplaceInstallResult["status"] = "imported";
  const installPackage: SkillPackageInstaller = async (bytes, { expectedRevision, expectedSkillId, provenance }) => {
    writes.push({
      bytes,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      ...(expectedSkillId === undefined ? {} : { expectedSkillId }),
      provenance,
    });
    return { status: outcome, skill: { ...installed(), frontmatter: {}, instructions: "", resources: [] } };
  };
  const build = () => new SkillMarketplace({
    baseUrl: hub.url,
    cachePath,
    client: new SkillHubClient({ baseUrl: hub.url, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) }),
    installedSkills: () => skills,
    ...(options.readCacheFile === undefined ? {} : { readCacheFile: options.readCacheFile }),
    installPackage,
    now: () => clock,
  });
  return {
    answerInstallsWith: (status: SkillMarketplaceInstallResult["status"]) => { outcome = status; },
    build,
    cachePath,
    marketplace: build(),
    advance: (ms: number) => { clock += ms; },
    setInstalled: (next: readonly SkillDescriptor[]) => { skills = next; },
    writes,
  };
}

/** A hub that lists `bytes` as one release and serves exactly those bytes. */
async function hubServing(bytes: Buffer, overrides: Record<string, unknown> = {}): Promise<FakeHub> {
  const assetId = typeof overrides.id === "string" ? overrides.id : ABALIGN;
  const hub = await fakeHub(json(catalogAnswer([hubAsset({ ...overrides, download: { sha256: sha256(bytes), size: bytes.length } })])));
  hub.packages.set(assetId, bytes);
  return hub;
}

const packagePath = (assetId = ABALIGN, version = "snapshot-20261125") =>
  `/api/v1/artifacts/${encodeURIComponent(assetId)}/content?version=${encodeURIComponent(version)}`;


/** The refusal a call answers with: the marketplace's own, or the catalog's. */
async function refusalOf(promise: Promise<unknown>): Promise<SkillMarketplaceError | SkillCatalogError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SkillMarketplaceError || error instanceof SkillCatalogError, `a refusal, got ${String(error)}`);
    return error;
  }
  throw new Error("the call was accepted");
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Reads until `accepts` holds. Bounded, so a stuck renewal fails the test instead of hanging it. */
async function eventually<T>(read: () => Promise<T>, accepts: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await read();
    if (accepts(value)) return value;
    if (Date.now() > deadline) throw new Error("the condition was not reached in time");
    await new Promise((done) => setTimeout(done, 10));
  }
}

test("the catalog keeps Skills, drops what is not one or cannot be read, and names things the way the hub does", async (context) => {
  const assets = [
    hubAsset(),
    hubAsset({ id: "research_tools/general_tools/tool-without-a-name", name: undefined }),
    hubAsset({
      id: "chemistry_and_materials/quantum_chemistry/psi4", kind: "team-skill", name: "psi4", type: "ab-initio", hardware: null,
      category: { domain: "chemistry_and_materials", subdomain: "quantum_chemistry" },
    }),
    hubAsset({ id: "literature-searcher", name: "literature-searcher", category: { domain: "research_tools", subdomain: "database_and_knowledge" } }),
    hubAsset({ id: "biology/general_tools/flowio", name: "flowio", download: { size: 10 } }),
    { id: "pubmed", kind: "connector", name: "pubmed" },
    { id: "sd-1", kind: "session-package", name: "a session" },
    "not even an object",
  ];
  // The same hub listing, reversed: the hub's order follows its last download.
  const hub = await fakeHub(json(catalogAnswer([...assets].reverse())));
  try {
    const { marketplace } = await marketplaceFor(context, hub);
    const catalog = await marketplace.list();

    // The built-in is not offered, the connector and the session are other
    // products, and the entry without a package digest cannot be installed.
    assert.deepEqual(catalog.entries.map((entry) => entry.assetId), [
      "biology/bioinformatics/abalign",
      "chemistry_and_materials/quantum_chemistry/psi4",
      "research_tools/general_tools/tool-without-a-name",
    ]);
    const [abalign, psi4, unnamed] = catalog.entries;
    assert.equal(abalign?.name, "abalign");
    assert.equal(abalign?.displayName, "abalign");
    // Before the hub recorded the name, the path's last segment stood in for it.
    assert.equal(unnamed?.name, "tool-without-a-name");
    assert.equal(unnamed?.displayName, "tool-without-a-name");
    assert.equal(abalign?.author, "Yang Cao Lab");
    assert.equal(abalign?.source, "mindscience");
    assert.equal(abalign?.version, "snapshot-20261125");
    assert.deepEqual(abalign?.download, { sha256: DIGEST_A, size: 1859 });
    assert.deepEqual(abalign?.category, { domain: "biology", subdomain: "bioinformatics" });
    assert.deepEqual(abalign?.labels, {
      domain: { en: "Biology", zh: "生物学" },
      hardware: { en: "CPU", zh: "CPU" },
      subdomain: { en: "Bioinformatics", zh: "生物信息" },
      type: { en: "Know-how", zh: "经验方法" },
    });
    // A vocabulary item the hub has no label for is left out, not invented.
    assert.deepEqual(psi4?.labels, {
      domain: { en: "Chemistry and materials", zh: "化学与材料" },
      subdomain: { en: "Quantum chemistry", zh: "量子化学" },
    });
    assert.equal(psi4?.type, "ab-initio");
    assert.equal(psi4?.hardware, null);
    assert.equal(catalog.stale, false);
    assert.equal(catalog.refreshing, false);
    assert.equal(catalog.fetchedAt, "2026-12-02T08:00:00.000Z");
    assert.match(catalog.snapshotId, /^[a-f0-9]{64}$/u);
    assert.ok(catalog.entries.every((entry) => entry.installation.kind === "not-installed"));
  } finally {
    await hub.close();
  }
});

test("a community entry whose hub name is a display name installs under the package name from its asset id", async (context) => {
  const bytes = Buffer.from("the community package", "latin1");
  const assetId = "biology/bioinformatics/pdb-nanobody-verify";
  const displayName = "单域抗体结构核验";
  const hub = await hubServing(bytes, { id: assetId, name: displayName, source: "community", author: "Antibody team" });
  try {
    const { marketplace, writes, setInstalled } = await marketplaceFor(context, hub);
    const catalog = await marketplace.list();
    assert.equal(catalog.entries.length, 1);
    const [entry] = catalog.entries;
    assert.equal(entry?.assetId, assetId);
    assert.equal(entry?.name, "pdb-nanobody-verify");
    assert.equal(entry?.displayName, displayName);
    assert.deepEqual(entry?.installation, { kind: "not-installed" });

    const detail = await marketplace.entry(assetId, catalog.snapshotId);
    assert.equal(detail.name, "pdb-nanobody-verify");
    assert.equal(detail.displayName, displayName);

    const result = await marketplace.install({ assetId, snapshotId: catalog.snapshotId });
    assert.equal(result.status, "imported");
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.expectedSkillId, "pdb-nanobody-verify");
    assert.equal(hub.requests.at(-1)?.path, packagePath(assetId));

    setInstalled([installed({
      id: "pdb-nanobody-verify",
      name: "pdb-nanobody-verify",
      skillHub: { assetId, revision: 1, sha256: sha256(bytes), size: bytes.length, version: "snapshot-20261125" },
    })]);
    const after = await marketplace.list();
    assert.equal(after.entries[0]?.displayName, displayName);
    assert.deepEqual(after.entries[0]?.installation, {
      kind: "installed", locallyModified: false, revision: 1, skillId: "pdb-nanobody-verify", updateAvailable: false,
    });
  } finally {
    await hub.close();
  }
});

test("hub entries that resolve to the same package name are listed once, deterministically by asset id", async (context) => {
  const first = "biology/bioinformatics/abalign";
  const second = "research_tools/general_tools/abalign";
  const assets = [
    hubAsset({ id: second, name: "abalign" }),
    hubAsset({ id: first, name: "另一个显示名" }),
  ];
  for (const order of [assets, [...assets].reverse()]) {
    const hub = await fakeHub(json(catalogAnswer(order)));
    try {
      const { marketplace } = await marketplaceFor(context, hub);
      const listed = await marketplace.list();
      assert.deepEqual(listed.entries.map((entry) => entry.assetId), [first]);
      assert.equal(listed.entries[0]?.name, "abalign");
      assert.equal(listed.entries[0]?.displayName, "另一个显示名");
    } finally {
      await hub.close();
    }
  }
});

test("a bundled Skill is dropped even when the hub lists it under a display name", async (context) => {
  const hub = await fakeHub(json(catalogAnswer([
    hubAsset({ id: "community/general/literature-searcher", name: "文献检索" }),
    hubAsset(),
  ])));
  try {
    const { marketplace } = await marketplaceFor(context, hub);
    const catalog = await marketplace.list();
    assert.deepEqual(catalog.entries.map((entry) => entry.assetId), [ABALIGN]);
  } finally {
    await hub.close();
  }
});

test("a listing's identity follows its content and not the order the hub listed it in", async (context) => {
  const assets = [hubAsset(), hubAsset({ id: "astronomy/astronomical_analysis/astropy", name: "astropy" })];
  const one = await fakeHub(json(catalogAnswer(assets)));
  const two = await fakeHub(json(catalogAnswer([...assets].reverse())));
  try {
    const a = await (await marketplaceFor(context, one)).marketplace.list();
    const b = await (await marketplaceFor(context, two)).marketplace.list();
    assert.equal(a.snapshotId, b.snapshotId);
    two.catalog = json(catalogAnswer([hubAsset({ version: "1.0.1" }), assets[1]]));
    const changed = await (await marketplaceFor(context, two)).marketplace.list();
    assert.notEqual(changed.snapshotId, a.snapshotId);
  } finally {
    await one.close();
    await two.close();
  }
});

test("within the cache's life the hub is asked once, however often the catalog is read", async (context) => {
  const hub = await fakeHub();
  try {
    const { marketplace, advance } = await marketplaceFor(context, hub);
    await marketplace.list();
    await marketplace.list();
    await marketplace.list({ forceRefresh: true });
    assert.equal(hub.requests.length, 2, "two reads share one answer; an explicit refresh asks again");
    advance(9 * 60_000);
    const cached = await marketplace.list();
    assert.equal(cached.refreshing, false);
    assert.equal(hub.requests.length, 2, "still inside the cache's life");
  } finally {
    await hub.close();
  }
});

test("past the cache's life the old answer is returned at once and renewed in the background", async (context) => {
  let answer: () => void = () => undefined;
  const renewed = new Promise<void>((done) => { answer = done; });
  const hub = await fakeHub();
  try {
    const { marketplace, advance } = await marketplaceFor(context, hub);
    assert.equal((await marketplace.list()).entries[0]?.description, ORIGINAL);
    hub.catalog = (request, response) => {
      void renewed.then(() => json(catalogAnswer([hubAsset({ description: "Renewed." })]))(request, response));
    };
    advance(10 * 60_000 + 1);
    // This read does not wait for the hub: it gets the old answer at once.
    const old = await marketplace.list();
    assert.equal(old.refreshing, true, "a newer answer has been asked for and has not arrived");
    assert.equal(old.stale, false);
    assert.equal(old.entries[0]?.description, ORIGINAL);
    await eventually(() => Promise.resolve(hub.requests.length), (count) => count === 2);

    answer();
    const fresh = await eventually(() => marketplace.list(), (catalog) => catalog.entries[0]?.description === "Renewed.");
    assert.equal(fresh.refreshing, false);
    assert.equal(fresh.stale, false);
  } finally {
    await hub.close();
  }
});

test("when the hub cannot be reached the last good answer stays, marked stale", async (context) => {
  const hub = await fakeHub();
  try {
    const { marketplace, advance } = await marketplaceFor(context, hub);
    const good = await marketplace.list();
    hub.catalog = unreachable;
    advance(10 * 60_000 + 1);
    // The first read past the cache's life still answers the old catalog while
    // the hub is being asked; the answer marks it stale once the attempt failed.
    const asking = await marketplace.list();
    assert.equal(asking.refreshing, true);
    const stale = await eventually(() => marketplace.list(), (catalog) => catalog.stale);
    assert.equal(stale.stale, true);
    assert.equal(stale.refreshing, false);
    assert.equal(stale.snapshotId, good.snapshotId);
    assert.equal(stale.fetchedAt, good.fetchedAt);
    assert.equal(stale.entries.length, good.entries.length);
    assert.equal(hub.requests.length, 2, "the hub was asked once more and answered not");
  } finally {
    await hub.close();
  }
});

test("a reader with nothing to fall back on is told the hub is unavailable, and the hub is not asked again at once", async (context) => {
  const hub = await fakeHub(unreachable);
  try {
    const { marketplace, advance, cachePath } = await marketplaceFor(context, hub);
    assert.equal((await refusalOf(marketplace.list())).code, "SKILL_HUB_UNAVAILABLE");
    await assert.rejects(readFile(cachePath, "utf8"), missing);

    // Asking again at once answers from the last attempt instead of hammering a hub that is down.
    assert.equal((await refusalOf(marketplace.list())).code, "SKILL_HUB_UNAVAILABLE");
    assert.equal(hub.requests.length, 1);

    hub.catalog = json(catalogAnswer([hubAsset()]));
    advance(30_000);
    const recovered = await marketplace.list();
    assert.equal(recovered.stale, false);
    assert.equal(recovered.entries.length, 1);
    assert.equal(hub.requests.length, 2);
  } finally {
    await hub.close();
  }
});

test("an answer the marketplace cannot read is refused and never persisted", async (context) => {
  const tooLarge = catalogAnswer(Array.from({ length: 260 }, (_, index) => hubAsset({
    id: `biology/bioinformatics/big-${index}`, name: `big-${index}`, description: "x".repeat(40_000),
  })));
  assert.ok(JSON.stringify(tooLarge).length > SKILL_HUB_CATALOG_MAX_BYTES);
  const answers: Array<[string, Reply]> = [
    ["an HTML page with a success status", (_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><title>Sign in to the network</title>");
    }],
    ["a catalog without assets", json({ code: 200, data: { schemaVersion: 1 } })],
    ["a catalog of a later schema", json({ code: 200, data: { schemaVersion: 2, assets: [] } })],
    ["a catalog past the size limit", json(tooLarge)],
  ];
  for (const [name, reply] of answers) {
    const hub = await fakeHub(reply);
    try {
      const { marketplace, cachePath } = await marketplaceFor(context, hub);
      assert.equal((await refusalOf(marketplace.list())).code, "SKILL_HUB_INVALID_RESPONSE", name);
      await assert.rejects(readFile(cachePath, "utf8"), missing, name);
    } finally {
      await hub.close();
    }
  }
});

test("a hub that answers with an error status is unavailable", async (context) => {
  const hub = await fakeHub((_request, response) => { response.writeHead(503, "Service Unavailable"); response.end(); });
  try {
    const { marketplace } = await marketplaceFor(context, hub);
    const failure = await refusalOf(marketplace.list());
    assert.equal(failure.code, "SKILL_HUB_UNAVAILABLE");
    assert.match(failure.message, /503/u);
  } finally {
    await hub.close();
  }
});

test("a hub that does not answer in time is given up on", async (context) => {
  const hub = await fakeHub((_request, response) => {
    setTimeout(() => { response.writeHead(200); response.end("{}"); }, 400);
  });
  try {
    const { marketplace } = await marketplaceFor(context, hub, { timeoutMs: 100 });
    assert.equal((await refusalOf(marketplace.list())).code, "SKILL_HUB_UNAVAILABLE");
  } finally {
    await hub.close();
  }
});

test("a redirect is not followed", async (context) => {
  const elsewhere = await fakeHub();
  const redirecting = await fakeHub((_request, response) => {
    response.writeHead(302, { location: `${elsewhere.url}/api/v1/catalog` });
    response.end();
  });
  try {
    const { marketplace } = await marketplaceFor(context, redirecting);
    assert.equal((await refusalOf(marketplace.list())).code, "SKILL_HUB_UNAVAILABLE");
    assert.equal(elsewhere.requests.length, 0, "the other host was never asked");
  } finally {
    await redirecting.close();
    await elsewhere.close();
  }
});

test("a restart reads the catalog back from disk without the hub", async (context) => {
  const hub = await fakeHub();
  try {
    const first = await marketplaceFor(context, hub);
    const before = await first.marketplace.list();
    // The hub's answer is kept as it came, so the next process reads what this one read.
    const cache = JSON.parse(await readFile(first.cachePath, "utf8")) as { schemaVersion: number; fetchedAt: string; hub: { data: { assets: Array<{ name: string }> } } };
    assert.equal(cache.schemaVersion, 1);
    assert.equal(cache.fetchedAt, before.fetchedAt);
    assert.deepEqual(cache.hub.data.assets.map((asset) => asset.name), ["abalign"]);

    // The hub is gone by the time the next process starts.
    await hub.close();
    const restarted = first.build();
    const firstRead = await restarted.list();
    assert.equal(firstRead.refreshing, true, "a new process asks the hub at once when its cache is old");
    const after = await eventually(() => restarted.list(), (catalog) => catalog.stale);
    assert.deepEqual(after.entries, before.entries);
    assert.equal(after.snapshotId, before.snapshotId);
    assert.equal(after.fetchedAt, before.fetchedAt);
    assert.equal(after.stale, true, "the hub was asked again and could not be reached");
  } finally {
    await hub.close();
  }
});

test("a read that starts while the cache is loading waits for it instead of reporting an outage", async (context) => {
  const hub = await fakeHub();
  try {
    const first = await marketplaceFor(context, hub);
    const before = await first.marketplace.list();
    await hub.close();
    // The next process reads the catalog this one wrote; its read is held open
    // so the second caller is certain to arrive while it is still loading.
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const restarted = new SkillMarketplace({
      baseUrl: hub.url,
      cachePath: first.cachePath,
      client: new SkillHubClient({ baseUrl: hub.url }),
      installedSkills: () => [],
      installPackage: async () => { throw new Error("an install is not part of this test"); },
      readCacheFile: async (path) => {
        await gate;
        return readFile(path, "utf8");
      },
      now: () => Date.parse("2026-12-02T08:00:00.000Z"),
    });
    const loading = restarted.list();
    const interleaved = restarted.list();
    release();
    const [one, two] = await Promise.all([loading, interleaved]);
    // Both read the catalog on disk, even though the hub behind it is gone.
    assert.equal(one.snapshotId, before.snapshotId);
    assert.equal(two.snapshotId, before.snapshotId);
  } finally {
    await hub.close();
  }
});

test("a cache file that cannot be read is ignored rather than failing the catalog", async (context) => {
  const hub = await fakeHub();
  try {
    const { marketplace, cachePath } = await marketplaceFor(context, hub);
    await mkdir(resolve(cachePath, ".."), { recursive: true });
    await writeFile(cachePath, "{ not json");
    const catalog = await marketplace.list();
    assert.equal(catalog.entries.length, 1);
    assert.equal(catalog.stale, false);
  } finally {
    await hub.close();
  }
});

test("a Skill is matched by name, so the hub moving it elsewhere does not make it new", async (context) => {
  const hub = await fakeHub(json(catalogAnswer([
    hubAsset({ id: "research_tools/general_tools/abalign", download: { sha256: DIGEST_B, size: 2048 } }),
    hubAsset({ id: "astronomy/astronomical_analysis/astropy", name: "astropy" }),
    hubAsset({ id: "biology/general_tools/flowio", name: "flowio" }),
    hubAsset({ id: "research_tools/general_tools/Bad_Name", name: "Bad_Name" }),
  ])));
  try {
    const { marketplace, setInstalled } = await marketplaceFor(context, hub);
    setInstalled([
      // Installed from the hub under its old id; the hub has since listed another package.
      installed({ skillHub: hubRelease() }),
      // Edited twice since the hub installed revision 1.
      installed({ id: "psi4", name: "psi4", currentRevision: 3, skillHub: { ...hubRelease(), revision: 1 } }),
      // An upload that happens to hold a hub package's files.
      installed({ id: "flowio", name: "flowio" }),
    ]);
    const byName = new Map((await marketplace.list()).entries.map((entry) => [entry.name, entry]));
    assert.deepEqual(byName.get("abalign")?.installation, { kind: "installed", locallyModified: false, revision: 1, skillId: "abalign", updateAvailable: true });
    assert.deepEqual(byName.get("astropy")?.installation, { kind: "not-installed" });
    assert.deepEqual(byName.get("flowio")?.installation, { kind: "name-taken", skillId: "flowio" });
    assert.deepEqual(byName.get("Bad_Name")?.installation, { kind: "incompatible", reason: "name-rule" });
  } finally {
    await hub.close();
  }
});

test("an install or a removal shows in the next read, whether or not the hub is asked again", async (context) => {
  const hub = await fakeHub();
  try {
    const { marketplace, setInstalled } = await marketplaceFor(context, hub);
    const first = await marketplace.list();
    assert.equal(first.entries[0]?.installation.kind, "not-installed");
    setInstalled([installed({ skillHub: hubRelease() })]);
    const second = await marketplace.list();
    assert.equal(second.entries[0]?.installation.kind, "installed");
    assert.equal(second.snapshotId, first.snapshotId, "the hub's listing did not change");
    setInstalled([]);
    assert.equal((await marketplace.list()).entries[0]?.installation.kind, "not-installed");
    assert.equal(hub.requests.length, 1, "the catalog was fetched once");
  } finally {
    await hub.close();
  }
});

test("an entry's detail carries the Skill's document and files, and asks for them once", async (context) => {
  const hub = await fakeHub();
  try {
    const { marketplace } = await marketplaceFor(context, hub);
    const { snapshotId } = await marketplace.list();
    const detail = await marketplace.entry(ABALIGN, snapshotId);
    assert.equal(detail.name, "abalign");
    assert.equal(detail.instructions, "# Abalign\n\nAlign antibody repertoires.\n");
    assert.deepEqual(detail.resources, [{ path: "references/usage.md", size: 120 }]);
    await marketplace.entry(ABALIGN);
    const readmes = hub.requests.filter((request) => request.path.includes("/readme"));
    assert.deepEqual(readmes.map((request) => request.path), [
      "/api/v1/assets/biology%2Fbioinformatics%2Fabalign/readme?format=text",
    ]);
  } finally {
    await hub.close();
  }
});

test("a listing the reader may still be acting on stays readable for a while after the hub moved on", async (context) => {
  const hub = await fakeHub();
  try {
    const { marketplace } = await marketplaceFor(context, hub);
    const first = (await marketplace.list()).snapshotId;
    for (let index = 1; index <= 3; index += 1) {
      hub.catalog = json(catalogAnswer([hubAsset({ version: `1.0.${index}` })]));
      await marketplace.list({ forceRefresh: true });
    }
    assert.equal((await marketplace.entry(ABALIGN, first)).version, "snapshot-20261125");
    hub.catalog = json(catalogAnswer([hubAsset({ version: "2.0.0" })]));
    await marketplace.list({ forceRefresh: true });
    assert.equal((await refusalOf(marketplace.entry(ABALIGN, first))).code, "SKILL_MARKETPLACE_SNAPSHOT");
  } finally {
    await hub.close();
  }
});

test("an entry the listing does not hold, or a listing there never was, is refused by name", async (context) => {
  const hub = await fakeHub();
  try {
    const { marketplace } = await marketplaceFor(context, hub);
    assert.equal((await refusalOf(marketplace.entry(ABALIGN))).code, "SKILL_MARKETPLACE_SNAPSHOT");
    const { snapshotId } = await marketplace.list();
    assert.equal((await refusalOf(marketplace.entry("astronomy/astronomical_analysis/astropy", snapshotId))).code, "SKILL_MARKETPLACE_NOT_FOUND");
    assert.equal((await refusalOf(marketplace.entry(ABALIGN, "0".repeat(64)))).code, "SKILL_MARKETPLACE_SNAPSHOT");
  } finally {
    await hub.close();
  }
});

test("each request to the hub is anonymous, names the app and asks for compression", async (context) => {
  const hub = await fakeHub();
  try {
    const { marketplace } = await marketplaceFor(context, hub);
    const { snapshotId } = await marketplace.list();
    await marketplace.entry(ABALIGN, snapshotId);
    const [catalogRequest, readmeRequest] = hub.requests;
    assert.equal(catalogRequest?.path, "/api/v1/catalog");
    assert.equal(catalogRequest?.headers["user-agent"], "ScienceDiscovery-API");
    assert.equal(catalogRequest?.headers.authorization, undefined);
    assert.equal(catalogRequest?.headers.cookie, undefined);
    assert.equal(catalogRequest?.headers.accept, "application/json");
    assert.match(String(catalogRequest?.headers["accept-encoding"]), /\bgzip\b/u);
    assert.equal(readmeRequest?.headers.accept, "text/plain");
    assert.equal(readmeRequest?.headers["user-agent"], "ScienceDiscovery-API");
  } finally {
    await hub.close();
  }
});

test("without a configured hub the marketplace is disabled and nothing is sent anywhere", async () => {
  const hub = await fakeHub();
  try {
    const disabled = new SkillMarketplace({
      baseUrl: "",
      cachePath: resolve(process.cwd(), ".tmp", "skill-marketplace-disabled", "catalog.json"),
      client: new SkillHubClient({ baseUrl: "" }),
      installedSkills: () => [],
      installPackage: async () => { throw new Error("nothing is installed in this test"); },
    });
    assert.equal((await refusalOf(disabled.list())).code, "SKILL_HUB_DISABLED");
    assert.equal((await refusalOf(disabled.list({ forceRefresh: true }))).code, "SKILL_HUB_DISABLED");
    assert.equal((await refusalOf(disabled.entry(ABALIGN))).code, "SKILL_HUB_DISABLED");
    assert.equal(hub.requests.length, 0);
  } finally {
    await hub.close();
  }
});

test("a first install fetches the listed release and hands it to the catalog with that release as its provenance", async (context) => {
  const bytes = Buffer.from("the package the hub serves", "latin1");
  const hub = await hubServing(bytes);
  try {
    const { marketplace, writes } = await marketplaceFor(context, hub);
    const { snapshotId } = await marketplace.list();
    const result = await marketplace.install({ assetId: ABALIGN, snapshotId });
    assert.deepEqual(result.status, "imported");
    assert.deepEqual(hub.requests.map((request) => request.path), ["/api/v1/catalog", packagePath()]);
    assert.equal(hub.requests[1]?.headers.accept, "application/octet-stream");
    assert.deepEqual(writes, [{
      bytes,
      expectedSkillId: "abalign",
      provenance: {
        skillHub: { assetId: ABALIGN, sha256: sha256(bytes), size: bytes.length, version: "snapshot-20261125" },
        source: "skill-hub",
      },
    }]);
  } finally {
    await hub.close();
  }
});

test("a Skill installed from the hub and unedited since is replaced by its next release without a further confirmation", async (context) => {
  const bytes = Buffer.from("the next release", "latin1");
  const hub = await hubServing(bytes);
  try {
    const { marketplace, writes, setInstalled } = await marketplaceFor(context, hub);
    // Revision 2 is the one the hub wrote; nothing was changed here since.
    setInstalled([installed({ currentRevision: 2, skillHub: { ...hubRelease(DIGEST_A), revision: 2 } })]);
    const { snapshotId } = await marketplace.list();
    await marketplace.install({ assetId: ABALIGN, snapshotId });
    // The installed revision is the hub's own, so the catalog is told it may replace it.
    assert.equal(writes[0]?.expectedRevision, 2);
    // A caller may name it all the same.
    await marketplace.install({ assetId: ABALIGN, snapshotId, expectedRevision: 2 });
    assert.equal(writes[1]?.expectedRevision, 2);
  } finally {
    await hub.close();
  }
});

test("a Skill edited here is replaced only when the caller names the revision it read", async (context) => {
  const bytes = Buffer.from("the next release", "latin1");
  const hub = await hubServing(bytes);
  try {
    const { marketplace, writes, setInstalled } = await marketplaceFor(context, hub);
    setInstalled([installed({ currentRevision: 3, skillHub: hubRelease(DIGEST_A) })]);
    const { snapshotId } = await marketplace.list();

    const unnamed = await refusalOf(marketplace.install({ assetId: ABALIGN, snapshotId }));
    assert.equal(unnamed.code, "SKILL_CONFLICT");
    assert.match(unnamed.message, /revision 3/u);
    assert.match(unnamed.message, /expectedRevision/u);
    assert.equal(hub.requests.length, 1, "no package was fetched for a request that cannot be granted");

    await marketplace.install({ assetId: ABALIGN, snapshotId, expectedRevision: 3 });
    assert.equal(writes[0]?.expectedRevision, 3);
    // A revision other than the current one is the catalog's to refuse; it is passed on as named.
    await marketplace.install({ assetId: ABALIGN, snapshotId, expectedRevision: 7 });
    assert.equal(writes[1]?.expectedRevision, 7);
  } finally {
    await hub.close();
  }
});

test("a name owned by a Skill from elsewhere is not replaced, and the hub is not asked for a package", async (context) => {
  const bytes = Buffer.from("the package the hub serves", "latin1");
  const hub = await hubServing(bytes);
  try {
    const { marketplace, writes, setInstalled } = await marketplaceFor(context, hub);
    setInstalled([installed({ hash: "same-bytes-as-the-release" })]);
    const { snapshotId } = await marketplace.list();
    const refusal = await refusalOf(marketplace.install({ assetId: ABALIGN, snapshotId, expectedRevision: 1 }));
    assert.equal(refusal.code, "SKILL_CONFLICT");
    assert.equal(writes.length, 0);
    assert.equal(hub.requests.length, 1);
  } finally {
    await hub.close();
  }
});

test("a name the catalog could never hold is refused before the hub is asked", async (context) => {
  const bytes = Buffer.from("the package the hub serves", "latin1");
  // Both the hub's name and the fallback id segment cannot be a Skill id.
  const invalid = "research_tools/general_tools/Bad_Name";
  const hub = await hubServing(bytes, { id: invalid, name: "Bad_Name" });
  try {
    const { marketplace, writes } = await marketplaceFor(context, hub);
    const { snapshotId } = await marketplace.list();
    const refusal = await refusalOf(marketplace.install({ assetId: invalid, snapshotId }));
    assert.equal(refusal.code, "SKILL_VALIDATION");
    assert.equal(writes.length, 0);
    assert.equal(hub.requests.length, 1);
  } finally {
    await hub.close();
  }
});

test("a listing there never was, or an entry it does not hold, is refused before the hub is asked", async (context) => {
  const bytes = Buffer.from("the package the hub serves", "latin1");
  const hub = await hubServing(bytes);
  try {
    const { marketplace, writes } = await marketplaceFor(context, hub);
    assert.equal((await refusalOf(marketplace.install({ assetId: ABALIGN, snapshotId: "0".repeat(64) }))).code, "SKILL_MARKETPLACE_SNAPSHOT");
    const { snapshotId } = await marketplace.list();
    assert.equal((await refusalOf(marketplace.install({ assetId: "astronomy/astronomical_analysis/astropy", snapshotId }))).code, "SKILL_MARKETPLACE_NOT_FOUND");
    assert.equal(writes.length, 0);
    assert.equal(hub.requests.length, 1);
  } finally {
    await hub.close();
  }
});

test("a package the hub cannot serve is not written, whichever way the hub failed", async (context) => {
  const bytes = Buffer.from("the package the hub serves", "latin1");
  const hub = await hubServing(bytes);
  try {
    const { marketplace, writes } = await marketplaceFor(context, hub);
    const { snapshotId } = await marketplace.list();

    hub.package = unreachable;
    assert.equal((await refusalOf(marketplace.install({ assetId: ABALIGN, snapshotId }))).code, "SKILL_HUB_UNAVAILABLE");

    // A declared length past the limit is refused before a byte of the body is read.
    hub.package = (_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(SKILL_HUB_PACKAGE_MAX_BYTES + 1) });
      response.end();
    };
    assert.equal((await refusalOf(marketplace.install({ assetId: ABALIGN, snapshotId }))).code, "SKILL_HUB_INVALID_RESPONSE");

    hub.package = (_request, response) => { response.writeHead(404); response.end(); };
    assert.equal((await refusalOf(marketplace.install({ assetId: ABALIGN, snapshotId }))).code, "SKILL_HUB_UNAVAILABLE");
    assert.equal(writes.length, 0);
  } finally {
    await hub.close();
  }
});

test("a package is fetched for exactly the release the listing named, whichever listing the reader acted on", async (context) => {
  const first = Buffer.from("the first release", "latin1");
  const second = Buffer.from("the second release", "latin1");
  const hub = await hubServing(first);
  try {
    const { marketplace, writes } = await marketplaceFor(context, hub);
    const before = (await marketplace.list()).snapshotId;
    hub.catalog = json(catalogAnswer([hubAsset({ version: "snapshot-20261201", download: { sha256: sha256(second), size: second.length } })]));
    hub.packages.set(ABALIGN, second);
    const after = (await marketplace.list({ forceRefresh: true })).snapshotId;
    assert.notEqual(before, after);

    await marketplace.install({ assetId: ABALIGN, snapshotId: before });
    await marketplace.install({ assetId: ABALIGN, snapshotId: after });
    assert.deepEqual(hub.requests.slice(2).map((request) => request.path), [packagePath(), packagePath(ABALIGN, "snapshot-20261201")]);
    // (The hub now serves only the second release, so the first fetch got those bytes; what the
    // catalog does with them is below.)
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0]?.provenance.skillHub, { assetId: ABALIGN, sha256: sha256(first), size: first.length, version: "snapshot-20261125" });
    assert.deepEqual(writes[1]?.provenance.skillHub, { assetId: ABALIGN, sha256: sha256(second), size: second.length, version: "snapshot-20261201" });
  } finally {
    await hub.close();
  }
});

test("the catalog's own answer comes back as the install's outcome", async (context) => {
  const bytes = Buffer.from("the package the hub serves", "latin1");
  const hub = await hubServing(bytes);
  try {
    const { marketplace, answerInstallsWith } = await marketplaceFor(context, hub);
    const { snapshotId } = await marketplace.list();
    for (const status of ["imported", "updated", "unchanged"] as const) {
      answerInstallsWith(status);
      assert.equal((await marketplace.install({ assetId: ABALIGN, snapshotId })).status, status);
    }
  } finally {
    await hub.close();
  }
});

test("without a configured hub an install is disabled and nothing is fetched", async () => {
  const hub = await fakeHub();
  try {
    const disabled = new SkillMarketplace({
      baseUrl: "",
      cachePath: resolve(process.cwd(), ".tmp", "skill-marketplace-disabled", "catalog.json"),
      client: new SkillHubClient({ baseUrl: "" }),
      installedSkills: () => [],
      installPackage: async () => { throw new Error("nothing is installed in this test"); },
    });
    assert.equal((await refusalOf(disabled.install({ assetId: ABALIGN, snapshotId: "0".repeat(64) }))).code, "SKILL_HUB_DISABLED");
    assert.equal(hub.requests.length, 0);
  } finally {
    await hub.close();
  }
});
