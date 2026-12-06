// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { dirname, resolve } from "node:path";
import type { TestContext } from "node:test";
import type { ModelInvocationUsage, ModelUsageAnalyticsSummary, ModelUsageExchangeRate } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture, ownedHttp } from "./http.fixture.js";
import { SessionStore } from "./store.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;
type Owner = { id: string; firstSession: { id: string } };
const utc = "2026-02-10T10:05:00.000Z";
const rateDate = "2026-02-09";

async function json<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function createProject(api: Api, name: string) {
  return json<Owner>(await api.json("/api/projects", { name }, "POST"), 201);
}

function observed(owner: Owner, overrides: Partial<ModelInvocationUsage> = {}): ModelInvocationUsage {
  return {
    id: randomUUID(), invocationId: randomUUID(), attemptIndex: 0, invocationKind: "task",
    sessionId: owner.firstSession.id, projectId: owner.id, model: "owned-model",
    modelProfileId: "owned-profile", modelProfileName: "Owned usage profile",
    startedAt: utc, finishedAt: "2026-02-10T10:05:01.000Z", usageStatus: "reported",
    inputTokens: 4, outputTokens: 2, totalTokens: 6, cacheReadTokens: null, cacheWriteTokens: null,
    costUsd: 2, ...overrides,
  };
}

async function persist(api: Api, operation: (store: SessionStore) => Promise<unknown>) {
  await api.stop();
  const store = new SessionStore(api.root);
  try {
    await store.load();
    await operation(store);
    await store.whenWritesSettle();
  } finally { store.close(); }
  await api.start();
}

const analytics = "/api/usage/analytics";
const endpoint = (params: Record<string, string>, suffix = "") =>
  `${analytics}${suffix}?${new URLSearchParams(params)}`;

async function exportFixture(t: TestContext, initial: RequestListener) {
  let answer = initial;
  let requests = 0;
  const upstream = await ownedHttp((request, response) => {
    requests++;
    answer(request, response);
  });
  t.after(upstream.close);
  const sourceUrl = upstream.url + "/owned-rates";
  const api = await apiFixture(t, { usageExchangeRates: { sourceUrl, enabled: true, timeoutMs: 300, ttlMs: 86_400_000 } });
  const owner = await createProject(api, "Owned exported usage");
  await persist(api, store => store.appendModelInvocationUsage(observed(owner)));
  const cachePath = resolve(api.root, "exchange-rates", "usage-display-rates.json");
  const cache = () => readFile(cachePath, "utf8").then(value => JSON.parse(value) as { rates: ModelUsageExchangeRate[] });
  const makeStale = async () => {
    const prior = await cache();
    const stale = prior.rates.map(rate => ({ ...rate, retrievedAt: "2020-01-01T00:00:00.000Z" }));
    await writeFile(cachePath, JSON.stringify({ rates: stale }));
    return stale;
  };
  return { api, owner, cachePath, cache, makeStale, respondWith: (listener: RequestListener) => { answer = listener; }, requests: () => requests };
}

function rateReply(value: unknown): RequestListener {
  return (_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
}

function directRate(rate: number) {
  return rateReply({ base: "USD", quote: "CNY", rate, date: rateDate });
}

async function readOverview(api: Api, params: Record<string, string> = {}) {
  return json<ModelUsageAnalyticsSummary>(await api.request(endpoint(params)));
}

test("usage overview and both export formats bypass the configured exchange service on request", async t => {
  const fixture = await exportFixture(t, directRate(7));
  const params = { includeExchangeRates: "false", projectId: fixture.owner.id, displayCurrency: "CNY" };
  const view = await readOverview(fixture.api, params);
  assert.equal(view.exchangeRates, undefined);
  assert.equal(view.overview.totalTokens, 6);
  const exported = await json<ModelUsageAnalyticsSummary>(await fixture.api.request(endpoint({ ...params, format: "json" }, "/export")));
  assert.equal(exported.exchangeRates, undefined);
  assert.deepEqual(exported.overview, view.overview);
  const csv = await fixture.api.request(endpoint({ ...params, format: "csv" }, "/export"));
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /"2","USD","","","","",""\n$/u);
  assert.equal(fixture.requests(), 0);
  await assert.rejects(access(fixture.cachePath), { code: "ENOENT" });
});

test("a cached rate renders the same converted CSV cost after the API restarts without another provider call", async t => {
  const fixture = await exportFixture(t, directRate(7));
  const route = endpoint({ displayCurrency: "CNY", format: "csv", projectId: fixture.owner.id }, "/export");
  const first = await fixture.api.request(route);
  assert.equal(first.status, 200);
  assert.match(first.headers.get("content-disposition") ?? "", /model-usage-analytics\.csv/);
  const csv = await first.text();
  assert.match(csv, /"2","USD","14","CNY","USD\/CNY 7","127\.0\.0\.1"/u);
  assert.equal(fixture.requests(), 1);
  await fixture.api.stop();
  fixture.respondWith((_request, response) => response.writeHead(503).end());
  await fixture.api.start();
  assert.equal(await (await fixture.api.request(route)).text(), csv);
  assert.equal(fixture.requests(), 1);
});

test("invalid fresh provider data serves the previous expired conversion as stale without rewriting the cache", async t => {
  const fixture = await exportFixture(t, directRate(7));
  await readOverview(fixture.api);
  const stale = await fixture.makeStale();
  fixture.respondWith(rateReply({ base: "USD", quote: "CNY", rate: -7 }));
  const degraded = await readOverview(fixture.api);
  assert.deepEqual(degraded.exchangeRates, stale.map(rate => ({ ...rate, stale: true })));
  assert.deepEqual((await fixture.cache()).rates, stale);
  assert.equal(degraded.overview.totalTokens, 6);
  assert.equal(fixture.requests(), 2);
});

test("refresh replaces both old rate directions while retaining the stored original usage cost", async t => {
  const fixture = await exportFixture(t, directRate(7));
  await readOverview(fixture.api);
  await fixture.makeStale();
  fixture.respondWith(directRate(8));
  const refreshed = await readOverview(fixture.api);
  assert.deepEqual(refreshed.overview.estimatedCosts, [{ amount: 2, currency: "USD" }]);
  assert.equal(refreshed.exchangeRates?.find(rate => rate.baseCurrency === "USD")?.rate, 8);
  assert.equal(refreshed.exchangeRates?.find(rate => rate.baseCurrency === "CNY")?.rate, 0.125);
  assert.equal(refreshed.exchangeRates?.every(rate => rate.stale === false), true);
  assert.deepEqual((await fixture.cache()).rates, refreshed.exchangeRates);
});

test("an unreadable rate cache is replaced by a valid provider response while the analytics rows remain readable", async t => {
  const fixture = await exportFixture(t, directRate(7));
  await mkdir(dirname(fixture.cachePath), { recursive: true });
  await writeFile(fixture.cachePath, "{unfinished cache", "utf8");
  const overview = await readOverview(fixture.api);
  assert.equal(overview.dailyByModel[0]?.totalTokens, 6);
  assert.equal(overview.exchangeRates?.length, 2);
  assert.deepEqual((await fixture.cache()).rates, overview.exchangeRates);
  assert.equal(fixture.requests(), 1);
});

test("an actual rate HTTP timeout falls back to stale data and releases the upstream socket", { timeout: 30_000 }, async t => {
  const fixture = await exportFixture(t, directRate(7));
  await readOverview(fixture.api);
  await fixture.makeStale();
  let closed!: () => void;
  const upstreamClosed = new Promise<void>(resolveClose => { closed = resolveClose; });
  fixture.respondWith((_request, response) => response.once("close", closed));
  const report = await readOverview(fixture.api);
  await upstreamClosed;
  assert.equal(fixture.requests(), 2);
  assert.equal(report.exchangeRates?.every(rate => rate.stale === true), true);
  assert.deepEqual(report.overview.estimatedCosts, [{ amount: 2, currency: "USD" }]);
});

test("archive preserves historical usage while project deletion removes it from both reports and exports", async t => {
  const api = await apiFixture(t);
  const owner = await createProject(api, "Owned archive invoices");
  const peer = await createProject(api, "Independent archive invoices");
  const params = { includeExchangeRates: "false" };
  await persist(api, async store => {
    await store.appendModelInvocationUsage(observed(owner));
    await store.appendModelInvocationUsage(observed(peer, { totalTokens: 18 }));
  });
  const archived = await api.request(`/api/sessions/${owner.firstSession.id}/archive`, { method: "POST" });
  assert.equal(archived.status, 200, await archived.clone().text());
  assert.equal((await readOverview(api, { ...params, projectId: owner.id })).overview.totalTokens, 6);
  await json(await api.json(`/api/projects/${owner.id}`, { confirmationId: owner.id }, "DELETE"));
  await api.stop();
  await api.start();
  assert.equal((await readOverview(api, { ...params, projectId: owner.id })).overview.totalTokens, 0);
  const exported = await json<ModelUsageAnalyticsSummary>(await api.request(endpoint({ ...params, format: "json" }, "/export")));
  assert.equal(exported.overview.totalTokens, 18);
  assert.equal(exported.overview.reporting?.invocationCount, 1);
});

test("duplicate collector writes cannot double export totals and a different attempt remains separately counted", async t => {
  const api = await apiFixture(t);
  const owner = await createProject(api, "Owned usage replay");
  const first = observed(owner);
  await persist(api, store => Promise.all([
    store.appendModelInvocationUsage(first),
    store.appendModelInvocationUsage({ ...first, id: randomUUID() }),
    store.appendModelInvocationUsage({ ...first, id: randomUUID(), attemptIndex: 1 }),
  ]));
  const view = await readOverview(api, { includeExchangeRates: "false", projectId: owner.id });
  assert.equal(view.overview.totalTokens, 12);
  assert.equal(view.overview.reporting?.invocationCount, 2);
  assert.deepEqual(view.overview.estimatedCosts, [{ amount: 4, currency: "USD" }]);
  assert.equal(view.dailyByModel.length, 1);
});
