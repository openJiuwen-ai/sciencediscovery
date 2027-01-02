// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createServer as createHttpsServer } from "node:https";
import { createRequire } from "node:module";
import { externalUrl } from "@sciencediscovery/schema";
import { createTest } from "../../../../../test/support/tagged/compat.mjs";
import { createMcpTestTls, startMcpProxy } from "../../../../../test/support/mcp-network-fixtures.js";
import { searchDeepSeek } from "./deepseek.js";
import { renderExaContents, renderTavilyExtract } from "./fetch.js";
import { statusErrorCode, thrownErrorCode } from "./http.js";
import { buildTavilyAuthHeaders, normalizeBraveResults, normalizeExaResults, normalizeTavilyResults } from "./search.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

test("native provider normalizers preserve bounded result shapes and empty-page semantics", () => {
  assert.deepEqual(normalizeBraveResults(JSON.stringify({ web: { results: [{ title: " A ", description: " D ", url: "https://a" }, { title: "B", url: "https://b" }] } }), 1), [
    { title: "A", content: "D", url: "https://a" },
  ]);
  assert.deepEqual(normalizeTavilyResults(JSON.stringify({ results: [{ title: "T", content: "body", url: "https://t" }] }), 5), [
    { title: "T", content: "body", url: "https://t" },
  ]);
  assert.deepEqual(normalizeExaResults(JSON.stringify({ results: [{ title: "E", highlights: ["one", 2, "two"], url: "https://e" }] }), 5), [
    { title: "E", content: "one\ntwo", url: "https://e" },
  ]);
  assert.equal(renderTavilyExtract({ failed_results: [{ error: "blocked" }] }), "Error: blocked");
  assert.match(renderTavilyExtract({ results: [{ title: "Paper", raw_content: "content" }] }), /# Paper/);
  assert.equal(renderExaContents({ results: [] }), "Error: No results found");
});

test("native provider normalizers decode named references in titles and descriptions", () => {
  // The search adapter feeds every Brave title/description through the shared
  // extractor, so an entity-heavy result must reach the model as text.
  assert.deepEqual(
    normalizeBraveResults(
      JSON.stringify({ web: { results: [{ title: "Caf&eacute; &mdash; review", description: "5&ndash;10 &hellip; O&apos;Brien &diams;", url: "https://a" }] } }),
      5,
    ),
    [{ title: "Caf\u00E9 \u2014 review", content: "5\u201310 \u2026 O'Brien \u2666", url: "https://a" }],
  );
});

test("native HTTP error classification keeps provider failures actionable", () => {
  assert.equal(statusErrorCode(401), "unauthorized");
  assert.equal(statusErrorCode(429), "rate-limited");
  assert.equal(statusErrorCode(503), "server-error");
  assert.equal(statusErrorCode(422), "semantic-error");
  assert.equal(thrownErrorCode(new Error("request timed out")), "timeout");
  assert.equal(thrownErrorCode(new Error("socket reset")), "transport-error");
  assert.deepEqual(buildTavilyAuthHeaders(undefined), { "content-type": "application/json" });
  assert.deepEqual(buildTavilyAuthHeaders("secret"), { "content-type": "application/json", authorization: "Bearer secret" });
});

test("DeepSeek rejects an oversized query before any network call", async () => {
  await assert.rejects(
    searchDeepSeek("x".repeat(129), { apiKey: "key", maxResults: 3, timeoutMs: 1000 } as never),
    /at most 128 Unicode characters/,
  );
});

test("DeepSeek preserves the HTTP status of a search policy refusal", async () => {
  const endpoint = new URL(externalUrl("web.deepseek_search_endpoint"));
  const fixtureTls = await createMcpTestTls(endpoint.hostname);
  const received: { method?: string; url?: string; authorization?: string; body: string }[] = [];
  const server = createHttpsServer({ key: fixtureTls.key, cert: fixtureTls.cert }, (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      received.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body,
      });
      response.writeHead(403).end("fixture provider response");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("DeepSeek fixture server did not bind");
  const proxy = await startMcpProxy(`https://127.0.0.1:${address.port}`);
  const tls = createRequire(import.meta.url)("node:tls") as { connect: (...args: unknown[]) => unknown };
  const originalConnect = tls.connect;
  tls.connect = (...args: unknown[]) => {
    const options = args[0] as { servername?: string } & Record<string, unknown>;
    if (options?.servername === endpoint.hostname) args[0] = { ...options, ca: fixtureTls.cert };
    return originalConnect(...args);
  };
  try {
    await assert.rejects(
      searchDeepSeek("sample", {
        apiKey: "test-key",
        maxResults: 3,
        timeoutMs: 5_000,
        proxy: { mode: "url", url: proxy.url },
      }),
      { code: "semantic-error", statusCode: 403, message: /security policy/ },
    );
    assert.deepEqual(proxy.requests, [`CONNECT ${endpoint.hostname}:443`]);
    assert.equal(received.length, 1);
    assert.equal(received[0]?.method, "POST");
    assert.equal(received[0]?.url, endpoint.pathname + endpoint.search);
    assert.equal(received[0]?.authorization, "Bearer test-key");
    assert.equal(received[0]?.body, JSON.stringify({ query: "sample", count: 3 }));
  } finally {
    tls.connect = originalConnect;
    await proxy.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
