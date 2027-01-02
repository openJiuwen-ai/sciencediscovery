// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import type { CustomMcpServerDetails, McpAuthorizationStart, McpInspectorResult, Project, Session } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { MCP_OAUTH_CALLBACK } from "./mcp/oauth.js";
import { startRound2ApiProcess } from "./api-process.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

const serversPath = "/api/mcp/servers";
const fixturePath = new URL("../../../test/fixtures/mcp-oauth.mjs", import.meta.url).href;

async function responseJson<T>(response: Response, expectedStatus: number): Promise<T> {
  assert.equal(response.status, expectedStatus, await response.clone().text());
  return await response.json() as T;
}

async function oauthProcessFixture(t: TestContext) {
  const root = await mkdtemp(resolve(tmpdir(), "sd-oauth-restart-"));
  const { startOAuthFixture } = await import(fixturePath);
  let api: Awaited<ReturnType<typeof startRound2ApiProcess>> | undefined;
  const provider = await startOAuthFixture();
  t.after(async () => {
    try { await api?.stop(); }
    finally {
      try { await provider.close(); }
      finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    }
  });
  const start = () => startRound2ApiProcess(root, "http://127.0.0.1:1", {}, undefined, { realMcpTransport: true });
  api = await start();
  const current = () => {
    assert.ok(api);
    return api;
  };
  const post = (path: string, body: unknown) => current().request(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const created = await responseJson<CustomMcpServerDetails>(await post(serversPath, {
    name: "Owned OAuth MCP", transport: "http", url: provider.mcpUrl, authMode: "oauth", enabled: true,
  }), 201);
  const serverPath = `${serversPath}/${created.id}`;

  return {
    root, provider, serverPath, post, request: (path: string) => current().request(path),
    async restart() {
      const prior = current();
      await prior.stop();
      api = await start();
      assert.notEqual(api.pid, prior.pid, "the persisted configuration is read by an independent API process");
    },
    async server() {
      const listed = await responseJson<CustomMcpServerDetails[]>(await current().request(serversPath), 200);
      const server = listed.find(item => item.id === created.id);
      assert.ok(server, "the same MCP registration remains in the API catalog");
      return server;
    },
    async approve() {
      const started = await responseJson<McpAuthorizationStart>(await post(`${serverPath}/oauth/start`, {
        redirectUrl: current().origin + MCP_OAUTH_CALLBACK,
      }), 200);
      const consent = new URL(started.authorizationUrl);
      assert.equal(consent.origin, provider.origin);
      consent.pathname = "/approve";
      const approved = await fetch(consent, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
      assert.equal(approved.status, 302);
      const callback = approved.headers.get("location");
      assert.ok(callback);
      return new URL(callback);
    },
    callback(url: URL) {
      return fetch(current().origin + MCP_OAUTH_CALLBACK + url.search, { signal: AbortSignal.timeout(15_000) });
    },
  };
}

test("the API restarts with persisted MCP OAuth and refreshes before the next successful tool invocation", { timeout: 90_000 }, async t => {
  const f = await oauthProcessFixture(t);
  const project = await responseJson<Project>(await f.post("/api/projects", { name: "OAuth restart project" }), 201);
  const session = await responseJson<Session>(await f.post(`/api/projects/${project.id}/sessions`, { title: "OAuth restart session" }), 201);
  const callback = await f.callback(await f.approve());
  assert.equal(callback.status, 200, await callback.clone().text());
  assert.equal((await f.server()).authorization?.state, "authorized");
  assert.equal(f.provider.counts.exchanges, 1);
  const saved = await readFile(resolve(f.root, "mcp-oauth.enc"), "utf8");
  assert.doesNotMatch(saved, /access_token|refresh_token/u);

  f.provider.expire();
  await f.restart();
  const tested = await responseJson<CustomMcpServerDetails>(await f.post(`${f.serverPath}/test`, {}), 200);
  assert.equal(tested.status, "ready", tested.error ?? "MCP server did not become ready");
  assert.ok(tested.tools.some(tool => tool.name === "echo"));
  const observed = await responseJson<McpInspectorResult>(await f.post(`${f.serverPath}/inspect`, {
    sessionId: session.id, toolName: "echo", input: { text: "owned process restart" },
  }), 200);
  assert.equal(observed.ok, true, observed.error ?? "MCP tool invocation failed");
  assert.ok(observed.invocationId);
  assert.match(JSON.stringify(observed.raw), /OAUTH: owned process restart/u);
  assert.equal(f.provider.counts.refreshes, 1);
  assert.equal(f.provider.counts.exchanges, 1);
  assert.equal(f.provider.counts.tools, 1);
});

test("an MCP OAuth flow abandoned by an API restart does not exchange its old code and allows a fresh grant", { timeout: 90_000 }, async t => {
  const f = await oauthProcessFixture(t);
  const abandoned = await f.approve();
  assert.equal((await f.server()).authorization?.state, "authorizing");
  await f.restart();

  const late = await f.callback(abandoned);
  assert.equal(late.status, 400);
  assert.equal(late.headers.get("referrer-policy"), "no-referrer");
  assert.equal(f.provider.counts.exchanges, 0);
  assert.equal((await f.server()).authorization?.state, "required");

  const fresh = await f.approve();
  assert.notEqual(fresh.searchParams.get("state"), abandoned.searchParams.get("state"));
  const approved = await f.callback(fresh);
  assert.equal(approved.status, 200, await approved.clone().text());
  const tested = await responseJson<CustomMcpServerDetails>(await f.post(`${f.serverPath}/test`, {}), 200);
  assert.equal(tested.authorization?.state, "authorized");
  assert.ok(tested.tools.some(tool => tool.name === "echo"));
  assert.equal(f.provider.counts.exchanges, 1);
});
