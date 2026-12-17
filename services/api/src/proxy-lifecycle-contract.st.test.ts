// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ProxyServer, ProxySettingsDetails } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture } from "./http.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64", "model:none"],
});

type Api = Awaited<ReturnType<typeof apiFixture>>;
const proxySettings = "/api/proxy/settings";
const registry = "/api/proxy/servers";

async function payload<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function createProxy(api: Api, input: object = { name: "Pinned proxy", kind: "environment" }) {
  return payload<ProxyServer>(await api.json(registry, input, "POST"), 201);
}

async function proxyList(api: Api) {
  return payload<ProxySettingsDetails>(await api.request(proxySettings));
}

async function reopen(api: Api) {
  await api.stop();
  await api.start();
}

async function removeProxy(api: Api, id: string, status = 200) {
  return payload(await api.request(`${registry}/${id}`, { method: "DELETE" }), status);
}

test("changing a custom proxy to an OS proxy removes its stored URL across restart", async t => {
  const api = await apiFixture(t);
  const server = await createProxy(api, {
    kind: "custom_url", name: "Owned URL", url: "http://fixture-user:fixture-pass@127.0.0.1:3128",
  });
  assert.equal(server.hasUrl, true);
  const converted = await payload<ProxyServer>(await api.json(`${registry}/${server.id}`, { kind: "system" }));
  assert.equal(converted.hasUrl, false);
  assert.equal(converted.url, undefined);
  await reopen(api);
  const persisted = (await proxyList(api)).servers.find(row => row.id === server.id);
  assert.equal(persisted?.kind, "system");
  assert.equal(persisted.hasUrl, false);
  assert.equal(persisted.url, undefined);
});

test("an invalid scheme in a mixed proxy edit preserves the persisted name and credential", async t => {
  const api = await apiFixture(t);
  const server = await createProxy(api, {
    kind: "custom_url", name: "Stable name", url: "http://fixture-user:fixture-pass@127.0.0.1:3128",
  });
  const refused = await payload<{ error: string }>(
    await api.json(`${registry}/${server.id}`, { name: "Uncommitted rename", url: "file:///tmp/owned" }), 400,
  );
  assert.match(refused.error, /proxy URL|protocol/i);
  await reopen(api);
  assert.deepEqual((await proxyList(api)).servers.find(row => row.id === server.id), server);
});

test("a custom proxy conversion stores the new URL without changing the referenced proxy identity", async t => {
  const api = await apiFixture(t);
  const server = await createProxy(api);
  const policy = `proxy:${server.id}`;
  await payload(await api.json(proxySettings, { defaultPolicy: policy }));
  const target = "http://127.0.0.1:3128/";
  const saved = await payload<ProxyServer>(
    await api.json(`${registry}/${server.id}`, { name: "New address", kind: "custom_url", url: target }),
  );
  assert.equal(saved.id, server.id);
  assert.equal(saved.createdAt, server.createdAt);
  await reopen(api);
  const settings = await proxyList(api);
  assert.equal(settings.defaultPolicy, policy);
  assert.equal(settings.servers.find(row => row.id === server.id)?.url, target);
});

test("an invalid bypass list cannot change a valid new global proxy policy", async t => {
  const api = await apiFixture(t);
  const server = await createProxy(api);
  await payload(await api.json(proxySettings, { defaultPolicy: "none", noProxy: "owned.test" }));
  const rejected = await payload<{ error: string }>(
    await api.json(proxySettings, { defaultPolicy: `proxy:${server.id}`, noProxy: "owned.test\nother.test" }), 400,
  );
  assert.match(rejected.error, /Invalid proxy bypass list/);
  await reopen(api);
  const settings = await proxyList(api);
  assert.equal(settings.defaultPolicy, "none");
  assert.equal(settings.noProxy, "owned.test");
  assert.deepEqual(await removeProxy(api, server.id), { deleted: server.id });
});

test("clearing the configured bypass restores an inherited bypass value after restart", async t => {
  const api = await apiFixture(t);
  const inherited = (await proxyList(api)).noProxy;
  const marker = inherited === "owned.test" ? "replacement.test" : "owned.test";
  const configured = await payload<ProxySettingsDetails>(await api.json(proxySettings, {
    defaultPolicy: "none", noProxy: `  ${marker}  `,
  }));
  assert.equal(configured.noProxy, marker);
  assert.equal((await payload<ProxySettingsDetails>(await api.json(proxySettings, {
    defaultPolicy: "none",
  }))).noProxy, marker);
  await payload(await api.json(proxySettings, { defaultPolicy: "none", noProxy: "   " }));
  await reopen(api);
  assert.equal((await proxyList(api)).noProxy, inherited);
});

test("a mixed MCP map with an unknown proxy leaves the previous complete map intact", async t => {
  const api = await apiFixture(t);
  const route = "/api/mcp/proxy-policies";
  const proxy = await createProxy(api);
  const policies = { biomed: "none", uniprot: `proxy:${proxy.id}` };
  await payload(await api.json(route, { policies }));
  const failed = await payload<{ error: string }>(
    await api.json(route, { policies: { biomed: `proxy:${proxy.id}`, uniprot: "proxy:missing-owned-proxy" } }), 400,
  );
  assert.match(failed.error, /policies\.uniprot/i);
  await reopen(api);
  assert.deepEqual(await payload(await api.request(route)), { policies });
});

test("default proxy still blocks removal until a fallback is saved after a restart", async t => {
  const api = await apiFixture(t);
  const server = await createProxy(api);
  await payload(await api.json(proxySettings, { defaultPolicy: `proxy:${server.id}` }));
  await reopen(api);
  assert.match((await removeProxy(api, server.id, 409) as { error: string }).error, /global default proxy/);
  assert.ok((await proxyList(api)).servers.some(row => row.id === server.id));
  await payload(await api.json(proxySettings, { defaultPolicy: "none" }));
  assert.deepEqual(await removeProxy(api, server.id), { deleted: server.id });
  await reopen(api);
  assert.ok(!(await proxyList(api)).servers.some(row => row.id === server.id));
});

test("replacing an MCP map releases only proxy references absent from the replacement map", async t => {
  const api = await apiFixture(t);
  const route = "/api/mcp/proxy-policies";
  const oldProxy = await createProxy(api, { name: "Old proxy", kind: "environment" });
  const keptProxy = await createProxy(api, { name: "Kept proxy", kind: "system" });
  const kept = `proxy:${keptProxy.id}`;
  await payload(await api.json(route, { policies: { biomed: `proxy:${oldProxy.id}`, uniprot: kept } }));
  await payload(await api.json(route, { policies: { uniprot: kept } }));
  await reopen(api);
  assert.deepEqual(await removeProxy(api, oldProxy.id), { deleted: oldProxy.id });
  assert.match((await removeProxy(api, keptProxy.id, 409) as { error: string }).error, /MCP server "uniprot"/);
  assert.deepEqual(await payload(await api.request(route)), { policies: { uniprot: kept } });
});

test("a sandbox egress policy retains its proxy while unrelated settings are cleared", async t => {
  const api = await apiFixture(t);
  const route = "/api/sandbox-network-settings";
  const proxy = await createProxy(api);
  const before = await payload<Record<string, unknown>>(await api.request(route));
  const egressProxyPolicy = `proxy:${proxy.id}`;
  await payload(await api.json(route, { ...before, egressProxyPolicy }));
  await payload(await api.json(proxySettings, { defaultPolicy: "none" }));
  await reopen(api);
  assert.match((await removeProxy(api, proxy.id, 409) as { error: string }).error, /sandbox network access/);
  assert.deepEqual(await payload(await api.request(route)), { ...before, egressProxyPolicy });
  await payload(await api.json(route, before));
  assert.deepEqual(await removeProxy(api, proxy.id), { deleted: proxy.id });
});

test("the last referencing configuration owns deletion after another consumer releases the proxy", async t => {
  const api = await apiFixture(t);
  const mcpRoute = "/api/mcp/proxy-policies";
  const proxy = await createProxy(api);
  const policy = `proxy:${proxy.id}`;
  await payload(await api.json(proxySettings, { defaultPolicy: policy }));
  await payload(await api.json(mcpRoute, { policies: { uniprot: policy } }));
  const both = (await removeProxy(api, proxy.id, 409) as { error: string }).error;
  assert.match(both, /global default proxy/);
  assert.match(both, /MCP server "uniprot"/);
  await payload(await api.json(proxySettings, { defaultPolicy: "none" }));
  const remaining = (await removeProxy(api, proxy.id, 409) as { error: string }).error;
  assert.match(remaining, /MCP server "uniprot"/);
  assert.doesNotMatch(remaining, /global default proxy/);
  await payload(await api.json(mcpRoute, { policies: {} }));
  assert.deepEqual(await removeProxy(api, proxy.id), { deleted: proxy.id });
});
