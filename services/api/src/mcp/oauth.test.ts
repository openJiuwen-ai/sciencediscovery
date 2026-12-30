// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

import { createMcpSourceRegistry } from "@sciencediscovery/mcp-sources";
import { McpSourceCatalog, proxyDispatcher, proxyFetch } from "@sciencediscovery/data-source";
import { createMcpTestTls, startMcpProxy } from "../../../../test/support/mcp-network-fixtures.js";
import { CustomMcpServers, normalizeCustomMcpConfig } from "./custom-servers.js";
import { McpNodeClient } from "./node-client.js";
import { decryptSecretValue } from "../store/secrets.js";
import { MCP_OAUTH_CALLBACK } from "./oauth.js";

const fixturePath = new URL("../../../../test/fixtures/mcp-oauth.mjs", import.meta.url).href;
const { startOAuthFixture } = await import(fixturePath);
const redirectUrl = `http://127.0.0.1:4310${MCP_OAUTH_CALLBACK}`;

async function setup(transport = "http", registration = true) {
  const fixture = await startOAuthFixture({ transport, registration });
  const dir = await mkdtemp(join(tmpdir(), "mcp-oauth-"));
  const manager = new CustomMcpServers(dir, createMcpSourceRegistry(), () => undefined, async () => undefined);
  await manager.load();
  const server = await manager.save({ name: "OAuth test", transport, url: fixture.mcpUrl, authMode: "oauth", enabled: true,
    ...(!registration ? { oauth: { clientId: "fixture-client", clientSecret: "fixture-client-secret" } } : {}) });
  const client = new McpNodeClient(() => {
    const config = manager.transportConfig();
    return { ...config, servers: Object.fromEntries(Object.entries(config.servers).filter(([id]) => id.startsWith("custom-"))) };
  }, manager.oauth);
  const approve = async (deny = false) => {
    const started = await manager.oauth.begin(server.id, redirectUrl);
    const url = new URL(started.authorizationUrl); url.pathname = deny ? "/deny" : "/approve";
    const response = await fetch(url, { redirect: "manual" });
    assert.equal(response.status, 302);
    return new URL(response.headers.get("location")!);
  };
  const login = async () => {
    const callback = await approve();
    await manager.oauth.complete(callback.searchParams.get("state")!, callback.searchParams.get("code"), false);
    return callback;
  };
  return { fixture, dir, manager, server, client, approve, login, close: async () => { await manager.close(); await client.close(); await fixture.close(); await rm(dir, { recursive: true, force: true }); } };
}

for (const transport of ["http", "sse"] as const) {
  test(`${transport} OAuth discovery, PKCE, refresh and disabled-server probe use the effective HTTPS proxy`, async () => {
    const tls = await createMcpTestTls();
    const authorities = getCACertificates("default");
    setDefaultCACertificates([...authorities, tls.cert]);
    const fixture = await startOAuthFixture({ transport, tls, publicOrigin: "https://mcp-fixture.invalid" });
    const proxy = await startMcpProxy(fixture.localOrigin);
    const policy = { mode: "url", url: proxy.url, noProxy: "" } as const;
    const dir = await mkdtemp(join(tmpdir(), "mcp-oauth-proxy-"));
    const registry = createMcpSourceRegistry();
    const manager = new CustomMcpServers(dir, registry, () => undefined, async () => undefined, undefined, () => policy);
    let client: McpNodeClient | undefined;
    try {
      await manager.load();
      const saved = await manager.save({ name: "Proxied OAuth", transport, url: fixture.mcpUrl, authMode: "oauth", enabled: false });
      const begun = await manager.oauth.begin(saved.id, redirectUrl);
      const approval = new URL(begun.authorizationUrl); approval.pathname = "/approve";
      const response = await proxyFetch(approval, { redirect: "manual", dispatcher: proxyDispatcher(policy, approval) } as RequestInit);
      assert.equal(response.status, 302);
      const callback = new URL(response.headers.get("location")!);
      await manager.oauth.complete(callback.searchParams.get("state")!, callback.searchParams.get("code"), false);
      assert.equal(fixture.counts.pkce, 1);
      assert.equal(fixture.counts.registrations, 1);
      const probed = await manager.test(saved.id);
      assert.equal(probed.error, undefined);
      assert.equal(probed.tools.length, 1);
      assert.equal(probed.enabled, false, "a connection test cannot enable a connector");
      client = new McpNodeClient(() => {
        const config = manager.transportConfig();
        return { ...config, servers: { [saved.id]: { ...config.servers[saved.id]!, enabled: true } } };
      }, manager.oauth);
      await manager.save({ ...manager.list()[0]!, enabled: true }, saved.id);
      const sourceCatalog = new McpSourceCatalog(registry, client, () => ({ [saved.id]: policy }),
        (snapshot) => manager.applyCatalog(snapshot), undefined, () => manager.discoveryRevision());
      const revision = manager.discoveryRevision();
      fixture.expire();
      const catalog = await sourceCatalog.refresh();
      assert.equal(catalog.servers[0]?.tools.length, 1, catalog.servers[0]?.error ?? "");
      assert.equal(fixture.counts.refreshes, 1);
      assert.equal(manager.discoveryRevision(), revision, "token renewal preserves the discovery binding");
      assert.equal(manager.list()[0]?.status, "ready", "a refreshed token cannot discard a valid catalog");
      assert.ok(proxy.requests.some((request) => request === "CONNECT mcp-fixture.invalid:443"));
      await assert.rejects(manager.oauth.fetchFor(saved.id, policy)!("https://other.invalid/mcp"), /does not match/);
    } finally {
      await manager.close(); await client?.close(); await proxy.close(); await fixture.close();
      await rm(dir, { recursive: true, force: true }); setDefaultCACertificates(authorities);
    }
  });
}

for (const transport of ["http", "sse"]) {
  test(`${transport} OAuth: real PKCE, encrypted persistence, tool discovery, 401 refresh and logout`, async () => {
    const f = await setup(transport);
    try {
      assert.equal(f.server.authorization?.state, "required");
      const unauthenticated = await f.client.catalog();
      assert.match(unauthenticated.servers[0]!.error!, /login required/);
      assert.equal(f.fixture.counts.registrations, 0, "Background discovery cannot start login");
      const callback = await f.login();
      assert.equal(f.fixture.counts.pkce, 1);
      await assert.rejects(f.manager.oauth.complete(callback.searchParams.get("state")!, callback.searchParams.get("code"), false), /state/);
      const catalog = await f.client.catalog();
      assert.equal(catalog.servers[0]!.tools[0]?.name, "echo", catalog.servers[0]!.error ?? "");
      const encrypted = await readFile(join(f.dir, "mcp-oauth.enc"), "utf8");
      assert.ok(!encrypted.includes("access_token"));
      const key = await readFile(join(f.dir, "model-secrets.key"));
      const saved = JSON.parse(decryptSecretValue(key, "mcp-oauth", encrypted));
      assert.ok(saved[f.server.id].tokens.refresh_token);
      assert.ok(!JSON.stringify(f.manager.list()).includes(saved[f.server.id].tokens.access_token));
      const restored = new CustomMcpServers(f.dir, createMcpSourceRegistry(), () => undefined, async () => undefined);
      await restored.load();
      assert.equal(restored.list()[0]!.authorization?.state, "authorized");
      f.fixture.expire();
      const again = await f.client.catalog();
      assert.equal(again.servers[0]!.tools.length, 1, again.servers[0]!.error ?? "");
      assert.equal(f.fixture.counts.refreshes, 1);
      await f.manager.oauth.clear(f.server.id);
      assert.equal(f.manager.list()[0]!.authorization?.state, "required");
      assert.match((await f.client.catalog()).servers[0]!.error!, /login required/);
      assert.ok(!JSON.stringify(JSON.parse(decryptSecretValue(key, "mcp-oauth", await readFile(join(f.dir, "mcp-oauth.enc"), "utf8")))).includes("access_token"));
    } finally { await f.close(); }
  });
}

test("#3015: OAuth renewal preserves a pending call across unrelated reloads while a new login replaces the session", { timeout: 20_000 }, async () => {
  const f = await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await f.login();
    assert.equal((await f.client.catalog()).servers[0]?.tools.length, 1);
    f.fixture.setBeforeToolCall(() => { entered.resolve(); return release.promise; });
    const pending = f.client.invoke({
      serverId: f.server.id, toolName: "echo", arguments: { text: "pending" }, requestId: "call",
      context: { projectId: "p", sessionId: "s", turnId: "turn", toolCallId: "tool" },
      execution: {
        timeoutMs: 15_000,
        retryPolicy: { maxAttempts: 1, initialDelayMs: 10, maxDelayMs: 100, multiplier: 2, jitterRatio: 0, respectRetryAfter: true, retryOn: [] },
      },
    });
    await entered.promise;
    f.fixture.expire();
    // A concurrent tools/list receives a 401 and rotates the access and refresh tokens.
    assert.equal((await f.client.catalog()).servers[0]?.tools.length, 1);
    assert.equal(f.fixture.counts.refreshes, 1);
    await f.manager.save({ name: "Unrelated", url: f.fixture.origin + "/other", enabled: false });
    assert.equal((await f.client.reload()).servers[0]?.tools.length, 1);
    release.resolve();
    const result = await pending;
    assert.equal(result.isError, false, JSON.stringify(result.attempts));
    assert.deepEqual(result.content, [{ type: "text", text: "OAUTH: pending" }]);
    assert.equal(f.fixture.counts.tools, 1);
    assert.equal(f.fixture.counts.initializations, 1);

    await f.login();
    assert.equal((await f.client.reload()).servers[0]?.tools.length, 1);
    assert.equal(f.fixture.counts.initializations, 2);
  } finally {
    release.resolve();
    await f.close();
  }
});

test("OAuth static client, rotating refresh single-flight, expiry and revoked refresh feedback", async () => {
  const f = await setup("http", false);
  try {
    assert.equal(f.server.oauth?.clientSecret, null);
    f.fixture.setExpiresIn(1);
    await f.login();
    assert.equal(f.fixture.counts.registrations, 0);
    f.fixture.setExpiresIn(3600);
    await Promise.all(Array.from({ length: 12 }, () => f.manager.oauth.prepare(f.server.id)));
    assert.equal(f.fixture.counts.refreshes, 1);
    f.fixture.expire(); f.fixture.revokeRefresh();
    assert.match((await f.client.catalog()).servers[0]!.error!, /login required/);
    assert.equal(f.manager.oauth.status(f.server.id)?.state, "required");
    await f.login();
    assert.equal((await f.client.catalog()).servers[0]!.tools.length, 1);
  } finally { await f.close(); }
});

test("OAuth native Request POST is replayed intact after a 401 token refresh", async () => {
  const f = await setup();
  try {
    await f.login();
    f.fixture.expire();
    const request = new Request(`${f.fixture.origin}/request-echo`, {
      method: "POST", headers: { "content-type": "text/plain", "x-fixture": "retained" }, body: "replay-me",
    });
    const response = await f.manager.oauth.fetchFor(f.server.id)!(request);
    assert.deepEqual(await response.json(), { method: "POST", body: "replay-me", header: "retained" });
    assert.equal(f.fixture.counts.refreshes, 1);
    const cancelled = new AbortController(); cancelled.abort();
    await assert.rejects(f.manager.oauth.fetchFor(f.server.id)!(new Request(`${f.fixture.origin}/request-echo`, { signal: cancelled.signal })), /abort/i);
    await assert.rejects(f.manager.oauth.fetchFor(f.server.id)!(new Request("http://localhost:1/request-echo")), /does not match/);
  } finally { await f.close(); }
});

test("OAuth rejects missing/tampered/denied/cancelled state and config changes invalidate credentials", async () => {
  const f = await setup();
  try {
    await assert.rejects(f.manager.oauth.complete("unknown", "code", false), /state/);
    const denied = await f.approve(true);
    await assert.rejects(f.manager.oauth.complete(denied.searchParams.get("state")!, null, true), /denied/);
    const cancelled = await f.approve();
    f.manager.oauth.cancel(f.server.id);
    await assert.rejects(f.manager.oauth.complete(cancelled.searchParams.get("state")!, cancelled.searchParams.get("code"), false), /state/);
    await f.login();
    const details = f.manager.list()[0]!;
    await f.manager.save({ ...details, name: "Renamed" }, details.id);
    assert.equal(f.manager.oauth.status(details.id)?.state, "authorized");
    const oldFetch = f.manager.oauth.fetchFor(details.id)!;
    await f.manager.save({ ...details, url: `${f.fixture.origin}/changed` }, details.id);
    assert.equal(f.manager.oauth.status(details.id)?.state, "required");
    await assert.rejects(oldFetch(f.fixture.mcpUrl), /does not match/);
  } finally { await f.close(); }
});

test("OAuth cancellation during token exchange cannot restore cleared credentials", async () => {
  const f = await setup();
  let release!: () => void;
  try {
    f.fixture.setTokenDelay(new Promise<void>((resolve) => { release = resolve; }));
    const callback = await f.approve();
    const completion = f.manager.oauth.complete(callback.searchParams.get("state")!, callback.searchParams.get("code"), false);
    const rejected = assert.rejects(completion, /failed/);
    const deadline = Date.now() + 3000;
    while (!f.fixture.counts.exchanges && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(f.fixture.counts.exchanges, 1);
    await f.manager.oauth.clear(f.server.id);
    release();
    await rejected;
    assert.equal(f.manager.oauth.status(f.server.id)?.state, "required");
    await assert.rejects(f.manager.oauth.prepare(f.server.id), /login required/);
  } finally { release?.(); await f.close(); }
});

test("OAuth scope step-up prompts consent, and bearer credentials cannot cross origins", async () => {
  const f = await setup();
  try {
    await f.login();
    await assert.rejects(f.manager.oauth.fetchFor(f.server.id)!("https://example.com/mcp"), /does not match/);
    f.fixture.setStepUp(true);
    assert.match((await f.client.catalog()).servers[0]!.error!, /login required/);
    const started = await f.manager.oauth.begin(f.server.id, redirectUrl);
    assert.equal(new URL(started.authorizationUrl).searchParams.get("scope"), "tools:write");
  } finally { await f.close(); }
});

test("OAuth rejects insecure remote endpoints and conflicting Authorization headers", () => {
  assert.throws(() => normalizeCustomMcpConfig({ name: "x", url: "http://example.com/mcp", authMode: "oauth" }), /HTTPS/);
  assert.throws(() => normalizeCustomMcpConfig({ name: "x", url: "https://example.com/mcp", authMode: "oauth", headers: { authorization: "Bearer x" } }), /Remove/);
  assert.throws(() => normalizeCustomMcpConfig({ name: "x", url: "https://example.com/mcp", authMode: "oauth", oauth: { clientSecret: "x" } }), /Client ID/);
});
