// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { DEFAULT_WEB_SETTINGS, type WebKeyProvider } from "@sciencediscovery/schema";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { handleHyperbotSearchGateway } from "./hyperbot-search.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });

test("Hyperbot search chooses DeepSeek, Jina, the deployment key, or enabled free providers", async () => {
  const token = "test-hyperbot-search-gateway";
  const calls: Array<{ provider: string; keyed: boolean }> = [];
  const keys: Partial<Record<WebKeyProvider, string>> = {};
  let failDeepseek = false;
  let failJina = false;
  const settings = { ...DEFAULT_WEB_SETTINGS, providers: [], freeSearchEngines: { bing: true, duckduckgo: true, "brave-html": true, keenable: false } };
  const previousJina = process.env.JINA_API_KEY;
  delete process.env.JINA_API_KEY;
  const server = createServer((request, response) => {
    void handleHyperbotSearchGateway(request, response, new URL(request.url!, "http://localhost"), token, {
      getWebSettings: () => settings,
      getWebProviderApiKey: (provider) => keys[provider],
      resolveProxy: () => ({ mode: "direct" }),
    }, async (provider, _query, options) => {
      calls.push({ provider, keyed: Boolean(options.apiKey) });
      if (provider === "duckduckgo" || (provider === "deepseek" && failDeepseek) || (provider === "jina" && failJina)) {
        throw new Error("offline");
      }
      return [{ url: "https://example.com/result", title: provider, content: "Search excerpt" }];
    }).catch(() => { response.writeHead(500).end(); });
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/hyperbot-search/v1/tools/search`;
    const request = (authorization = token, environmentKey = false) => fetch(url, {
      method: "POST", headers: { authorization: `Bearer ${authorization}` },
      body: JSON.stringify({ query: "sample", count: 5, environmentKey }),
    });
    let r = await request("wrong");
    assert.equal(r.status, 401);
    await r.body?.cancel();
    assert.deepEqual(calls, []);

    r = await request();
    const payload = await r.json() as { results: Array<{ title: string }> };
    assert.equal(payload.results[0]?.title, "bing");
    assert.deepEqual(calls.splice(0), [{ provider: "duckduckgo", keyed: false }, { provider: "bing", keyed: false }]);

    r = await request(token, true);
    assert.equal(r.status, 409);
    assert.equal(r.headers.get("x-sd-search-route"), "environment");
    await r.body?.cancel();
    assert.deepEqual(calls, []);

    keys.deepseek = "test-saved-key";
    r = await request(token, true);
    const body = await r.text();
    assert.match(body, /deepseek/);
    assert.ok(!body.includes(keys.deepseek));
    assert.deepEqual(calls.splice(0), [{ provider: "deepseek", keyed: true }]);

    failDeepseek = true;
    keys.jina = "test-jina-key";
    r = await request(token, true);
    const withJina = await r.json() as { results: Array<{ title: string }> };
    assert.equal(withJina.results[0]?.title, "jina");
    assert.ok(!JSON.stringify(withJina).includes("test-jina-key"));
    assert.deepEqual(calls.splice(0), [
      { provider: "deepseek", keyed: true },
      { provider: "jina", keyed: true },
    ]);

    delete keys.deepseek;
    failDeepseek = false;
    r = await request();
    const jinaOnly = await r.json() as { results: Array<{ title: string }> };
    assert.equal(jinaOnly.results[0]?.title, "jina");
    assert.deepEqual(calls.splice(0), [{ provider: "jina", keyed: true }]);

    delete keys.jina;
    process.env.JINA_API_KEY = "test-env-jina-key";
    r = await request(token, true);
    const envJina = await r.json() as { results: Array<{ title: string }> };
    assert.equal(envJina.results[0]?.title, "jina");
    assert.ok(!JSON.stringify(envJina).includes("test-env-jina-key"));
    assert.deepEqual(calls.splice(0), [{ provider: "jina", keyed: true }]);

    // Env Jina stays ahead of DeepSeek's process-key relay even when Jina fails.
    failJina = true;
    r = await request(token, true);
    assert.equal(r.status, 409);
    assert.equal(r.headers.get("x-sd-search-route"), "environment");
    await r.body?.cancel();
    assert.deepEqual(calls.splice(0), [{ provider: "jina", keyed: true }]);
    failJina = false;

    delete process.env.JINA_API_KEY;
    settings.freeSearchEngines.bing = false;
    settings.freeSearchEngines.duckduckgo = false;
    r = await request();
    assert.equal(r.status, 503);
    await r.body?.cancel();
    assert.deepEqual(calls, []);
  } finally {
    if (previousJina === undefined) delete process.env.JINA_API_KEY;
    else process.env.JINA_API_KEY = previousJina;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("Hyperbot search names a failure that another query cannot repair", async () => {
  const token = "test-hyperbot-search-gateway";
  const settings = { ...DEFAULT_WEB_SETTINGS, providers: [], freeSearchEngines: { bing: true, duckduckgo: true, "brave-html": true, keenable: false } };
  /** How both free engines fail; "mixed" refuses one and times the other out. */
  let failure: "unauthorized" | "timeout" | "mixed" | "semantic-error" = "unauthorized";
  let useDeepSeek = false;
  let statusCode: number | undefined;
  const previousJina = process.env.JINA_API_KEY;
  delete process.env.JINA_API_KEY;
  const server = createServer((request, response) => {
    void handleHyperbotSearchGateway(request, response, new URL(request.url!, "http://localhost"), token, {
      getWebSettings: () => settings,
      getWebProviderApiKey: provider => provider === "deepseek" && useDeepSeek ? "test-saved-key" : undefined,
      resolveProxy: () => ({ mode: "direct" }),
    }, async (provider) => {
      const code = failure === "mixed" && provider === "duckduckgo" ? "unauthorized" : failure;
      throw Object.assign(new Error("provider failure"), { code, statusCode });
    }).catch(() => { response.writeHead(500).end(); });
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const reply = async () => {
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/hyperbot-search/v1/tools/search`, {
        method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ query: "sample", count: 5 }),
      });
      return { status: r.status, failure: r.headers.get("x-sd-search-failure"), body: await r.json() as Record<string, unknown> };
    };

    let answer = await reply();
    assert.equal(answer.status, 502);
    assert.equal(answer.failure, "provider_refused");
    assert.equal(answer.body.code, "WEB_SEARCH_REJECTED");
    assert.deepEqual(answer.body.details, { retryable: false });

    // One provider refused but another only timed out: a later search may succeed, so nothing is named.
    failure = "mixed";
    answer = await reply();
    assert.equal(answer.status, 502);
    assert.equal(answer.failure, null);
    assert.equal(answer.body.error, "Search provider unavailable");

    failure = "timeout";
    answer = await reply();
    assert.equal(answer.status, 502);
    assert.equal(answer.failure, null);

    // The DeepSeek HTTP 403 can be distinguished from query and response errors.
    useDeepSeek = true;
    failure = "semantic-error";
    statusCode = 403;
    answer = await reply();
    assert.equal(answer.failure, "provider_refused");
    statusCode = undefined;
    answer = await reply();
    assert.equal(answer.failure, null);
    useDeepSeek = false;

    settings.freeSearchEngines.bing = false;
    settings.freeSearchEngines.duckduckgo = false;
    answer = await reply();
    assert.equal(answer.status, 503);
    assert.equal(answer.failure, "not_configured");
    assert.equal(answer.body.code, "WEB_SEARCH_NOT_CONFIGURED");
  } finally {
    if (previousJina !== undefined) process.env.JINA_API_KEY = previousJina;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
