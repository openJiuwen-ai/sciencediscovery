// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { Environment, EnvironmentInstallStatus, EnvironmentRevision, EnvironmentSourceSettings } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture, ownedHttp } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

const date = "2026-02-01T02:03:04.000Z";
const environmentId = "owned-calibration-env";
const environmentUrl = "/api/environments/" + environmentId;
const sourcesUrl = "/api/environment-source-settings";
const revisionsUrl = "/api/environment-revisions";

function snapshot(id: string, packages: string[] = [], language: Environment["language"] = "python") {
  const bytes = Buffer.from(JSON.stringify({ id, packages }));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const revision: EnvironmentRevision = {
    channels: ["conda-forge"], createdAt: date, environmentId, id, language,
    languageVersion: language === "python" ? "3.12" : "4.4", packages, packageSpecHash: hash, platform: "linux-x64",
    provisioner: "fixture-runner", runnerVersion: "fixture-runner",
    snapshot: { hash, size: bytes.length },
  };
  return { bytes, revision };
}

async function fixture(t: TestContext, language: Environment["language"] = "python") {
  const initial = snapshot("owned-initial", [], language);
  const revisions = new Map([[initial.revision.id, initial]]);
  const payloads = new Map([[initial.revision.id, initial.bytes]]);
  const environments: Environment[] = [{
    id: environmentId, kind: "task", language, name: "Owned calibration environment",
    currentRevisionId: initial.revision.id, createdAt: date, updatedAt: date,
  }];
  const requests: Array<{ path: string; method: string; authorization?: string; body?: Record<string, unknown> }> = [];
  let available = true;
  let snapshotsAvailable = true;
  const runner = await ownedHttp(async (request, response) => {
    const path = request.url!;
    const method = request.method!;
    const send = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const event = { path, method, authorization: request.headers.authorization, body: undefined as Record<string, unknown> | undefined };
    requests.push(event);
    if (event.authorization !== "Bearer owned-runner-token") return send(401, { error: "Runner authorization required" });
    if (path === "/health") return send(200, { status: "ok", scientificEnvs: {
      available, enabled: true, languages: [language], unavailableReason: available ? undefined : "Owned Runner is configuring",
    } });
    if (path === "/environments") return send(200, environments);
    if (path === "/environment-revisions") return send(200, [...revisions.values()].map(value => value.revision));
    const file = path.match(/^\/environment-revisions\/([^/]+)\/snapshot$/u);
    if (file) {
      const payload = payloads.get(file[1]!);
      if (!payload || !snapshotsAvailable) return send(503, { error: "Owned revision bytes temporarily unavailable" });
      return response.writeHead(200, { "content-type": "application/json" }).end(payload);
    }
    if (path === `/environments/${environmentId}/install` && method === "POST") {
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      event.body = JSON.parse(raw) as Record<string, unknown>;
      const next = snapshot(`owned-install-${revisions.size}`, event.body.packages as string[], language);
      revisions.set(next.revision.id, next);
      payloads.set(next.revision.id, next.bytes);
      environments[0]!.currentRevisionId = next.revision.id;
      return send(201, next.revision);
    }
    return send(404, { error: "Unknown Runner fixture route" });
  });
  t.after(runner.close);
  const api = await apiFixture(t, { runnerUrl: runner.url });
  const pathFor = (hash: string) => resolve(api.root, "versioning", "agent-state", "blobs", "sha256", hash);
  return {
    api, initial, payloads, requests, pathFor,
    setAvailable: (value: boolean) => { available = value; },
    setSnapshotsAvailable: (value: boolean) => { snapshotsAvailable = value; },
    installRequests: () => requests.filter(event => event.path.endsWith("/install")),
    snapshotRequests: () => requests.filter(event => event.path.endsWith("/snapshot")),
    publish(next: ReturnType<typeof snapshot>) {
      revisions.set(next.revision.id, next);
      payloads.set(next.revision.id, next.bytes);
      environments[0]!.currentRevisionId = next.revision.id;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

function sources(f: Fixture) {
  return f.api.request(sourcesUrl).then(response => json<EnvironmentSourceSettings>(response));
}

function listRevisions(f: Fixture) {
  return f.api.request(revisionsUrl).then(response => json<EnvironmentRevision[]>(response));
}

function install(f: Fixture, input: Record<string, unknown>, scoped = false) {
  const path = scoped ? `/api/runners/local/environments/${environmentId}` : environmentUrl;
  return f.api.json(path + "/install", input, "POST");
}

async function reopen(f: Fixture) {
  await f.api.stop();
  await f.api.start();
}

test("the API retains the unmodified manager source while applying a partial source change across two restarts", async t => {
  const f = await fixture(t);
  await json(await f.api.json(sourcesUrl, { pipSource: "huawei" }));
  await reopen(f);
  await json(await f.api.json(sourcesUrl, { condaSource: "ustc" }));
  await reopen(f);
  assert.deepEqual(await sources(f), { condaSource: "ustc", pipSource: "huawei" });
  const result = await json<EnvironmentInstallStatus>(await install(f, { manager: "conda", packages: ["packaging"] }), 201);
  assert.equal(result.environment.currentRevisionId, result.revision.id);
  assert.deepEqual(f.installRequests().map(event => event.body?.channels), [["https://mirrors.ustc.edu.cn/anaconda/cloud/conda-forge"]]);
});

test("an unlisted Conda source cannot partially replace a valid Pip source in the durable configuration", async t => {
  const f = await fixture(t);
  await json(await f.api.json(sourcesUrl, { pipSource: "huawei", condaSource: "tsinghua" }));
  const result = await json<{ error: string }>(await f.api.json(sourcesUrl, { pipSource: "ustc", condaSource: "huawei" }), 400);
  assert.match(result.error, /condaSource must reference a known package source/);
  await reopen(f);
  assert.deepEqual(await sources(f), { pipSource: "huawei", condaSource: "tsinghua" });
  assert.equal(f.installRequests().length, 0);
});

test("changing the Conda default leaves explicit channels in priority order on the runner-scoped route", async t => {
  const f = await fixture(t);
  await json(await f.api.json(sourcesUrl, { condaSource: "tsinghua" }));
  const result = await json<EnvironmentInstallStatus>(await install(f, { packages: ["packaging"], channels: ["conda-forge", "defaults"] }, true), 201);
  assert.equal(result.status, "succeeded");
  assert.equal(result.environment.currentRevisionId, result.revision.id);
  assert.deepEqual(f.installRequests().map(event => [event.authorization, event.body?.manager, event.body?.channels]),
    [["Bearer owned-runner-token", "conda", ["conda-forge", "defaults"]]]);
});

test("an empty Conda channel list inherits the configured mirror for a genuine revision request", async t => {
  const f = await fixture(t);
  await json(await f.api.json(sourcesUrl, { condaSource: "tsinghua" }));
  await json(await install(f, { packages: ["packaging"], channels: [] }), 201);
  assert.deepEqual(f.installRequests().map(event => event.body), [
    { manager: "conda", packages: ["packaging"], networkProxy: { mode: "environment" }, channels: ["https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/conda-forge"] },
  ]);
});

test("the explicit Pip index is normalized only for the installation and the next invocation uses the persisted source", async t => {
  const f = await fixture(t);
  await json(await f.api.json(sourcesUrl, { pipSource: "huawei" }));
  await json(await install(f, { packages: ["tomli"], manager: "pip", indexUrl: " https://packages.example.test/simple/ " }, true), 201);
  await reopen(f);
  await json(await install(f, { packages: ["packaging"], manager: "pip" }), 201);
  assert.deepEqual(f.installRequests().map(event => event.body?.indexUrl),
    ["https://packages.example.test/simple", "https://mirrors.huaweicloud.com/repository/pypi/simple"]);
  assert.equal((await sources(f)).pipSource, "huawei");
});

test("R package requests are forwarded without either configured Python package source", async t => {
  const f = await fixture(t, "r");
  await json(await f.api.json(sourcesUrl, { condaSource: "tsinghua", pipSource: "huawei" }));
  await json(await install(f, { manager: "cran", packages: ["jsonlite"] }), 201);
  await json(await install(f, { manager: "bioconductor", packages: ["BiocGenerics"] }, true), 201);
  assert.deepEqual(f.installRequests().map(event => event.body), [
    { manager: "cran", packages: ["jsonlite"], networkProxy: { mode: "environment" } },
    { manager: "bioconductor", packages: ["BiocGenerics"], networkProxy: { mode: "environment" } },
  ]);
});

test("refetching the scientific catalog after an API restart reuses the already verified revision bytes", async t => {
  const f = await fixture(t);
  const initial = await listRevisions(f);
  assert.ok(initial.some(revision => revision.id === f.initial.revision.id));
  const path = f.pathFor(f.initial.revision.snapshot.hash);
  assert.deepEqual(await readFile(path), f.initial.bytes);
  assert.equal(f.snapshotRequests().length, 1);
  f.setSnapshotsAvailable(false);
  await reopen(f);
  assert.deepEqual(await listRevisions(f), initial);
  assert.equal(f.snapshotRequests().length, 1);
});

test("a missing local revision object is fetched again with its original identity and no duplicate history", async t => {
  const f = await fixture(t);
  const initial = await listRevisions(f);
  const path = f.pathFor(f.initial.revision.snapshot.hash);
  await unlink(path);
  assert.deepEqual(await listRevisions(f), initial);
  assert.equal(f.snapshotRequests().length, 2);
  assert.deepEqual(await readFile(path), f.initial.bytes);
});

test("a mismatched second snapshot cannot publish partial history and succeeds after the Runner corrects its bytes", async t => {
  const f = await fixture(t);
  const before = await listRevisions(f);
  const accepted = snapshot("owned-next-good");
  const rejected = snapshot("owned-next-awaiting-bytes");
  f.publish(accepted);
  f.publish(rejected);
  f.payloads.set(rejected.revision.id, Buffer.from("wrong bytes"));
  const response = await f.api.request(revisionsUrl);
  assert.equal(response.ok, false);
  await response.text();
  f.setAvailable(false);
  await reopen(f);
  assert.deepEqual(await listRevisions(f), before);
  f.payloads.set(rejected.revision.id, rejected.bytes);
  f.setAvailable(true);
  const after = await listRevisions(f);
  assert.deepEqual(after.slice(-2), [accepted.revision, rejected.revision]);
  assert.deepEqual(await readFile(f.pathFor(rejected.revision.snapshot.hash)), rejected.bytes);
  assert.equal(f.snapshotRequests().filter(event => event.path.includes(accepted.revision.id)).length, 1);
});

test("an unavailable Runner leaves prior revisions queryable and the latest missing revision appears only after recovery", async t => {
  const f = await fixture(t);
  const before = await listRevisions(f);
  const later = snapshot("owned-after-outage", ["packaging=24.2"]);
  f.publish(later);
  f.setAvailable(false);
  await reopen(f);
  const unavailable = await json<{ error: string }>(await f.api.request("/api/environments"), 503);
  assert.match(unavailable.error, /Runner is configuring/);
  assert.deepEqual(await listRevisions(f), before);
  assert.equal(f.snapshotRequests().length, 1);
  f.setAvailable(true);
  const environments = await json<Environment[]>(await f.api.request("/api/environments"));
  assert.equal(environments[0]?.currentRevisionId, later.revision.id);
  assert.deepEqual((await listRevisions(f)).at(-1), later.revision);
  assert.equal(f.snapshotRequests().length, 2);
});
