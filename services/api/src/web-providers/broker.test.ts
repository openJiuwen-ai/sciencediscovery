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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";


import type { FreeSearchEngine, PaidSearchProvider } from "@sciencediscovery/schema";

import type { AgentPermissionRuntime } from "@sciencediscovery/governance";
import type { SessionStore } from "../store.js";
import {
  inspectWebEgress,
  WebBroker,
  WebEgressBlockedError,
  WebInvocationError,
  WebProviderError,
  type NativeWebProviderClient,
  type WebProviderResponse,
} from "@sciencediscovery/data-source";

const context = {
  forceRefresh: false,
  projectId: "project-1",
  sessionId: "session-1",
  toolCallId: "call-1",
  turnId: "turn-1",
};

function permission(
  resources: string[],
  requests: Array<{ description?: unknown; summary: string }> = [],
): AgentPermissionRuntime {
  return {
    getEpoch: () => ({ id: "epoch-1" }) as never,
    requirePrivilege: async (request) => {
      resources.push(`${request.action}:${request.resource}`);
      requests.push({ summary: request.summary, description: request.description });
      return {
        action: request.action,
        id: "authorization-1",
        outcome: "allowed",
        resource: request.resource,
        source: "user_once",
      } as never;
    },
  };
}

function store(options: {
  fetchProvider?: "jina" | "tavily" | "exa";
  freeSearchEngines?: Partial<Record<FreeSearchEngine, boolean>>;
  keys?: Record<string, string>;
  paidSearchProviders?: PaidSearchProvider[];
  resolved?: { mode: "direct" } | { mode: "environment" } | { mode: "url"; url: string };
} = {}): SessionStore {
  return {
    getWebProviderApiKey(provider: string) {
      return options.keys?.[provider];
    },
    getWebSettings() {
      return {
        fetchCacheTtlSeconds: 86_400,
        fetchProvider: options.fetchProvider ?? "jina",
        freeSearchEngines: {
          bing: true,
          "brave-html": true,
          duckduckgo: true,
          ...options.freeSearchEngines,
        },
        paidSearchProviders: options.paidSearchProviders ?? ["tavily", "exa", "brave"],
        providers: [],
        proxyPolicy: "none",
        searchCacheTtlSeconds: 3_600,
      };
    },
    resolveProxy() {
      return options.resolved ?? { mode: "direct" };
    },
  } as unknown as SessionStore;
}

/** Only DuckDuckGo enabled, no paid keys: one predictable candidate. */
function singleEngine(overrides: Parameters<typeof store>[0] = {}): SessionStore {
  return store({
    freeSearchEngines: { bing: false, "brave-html": false, duckduckgo: true },
    paidSearchProviders: [],
    ...overrides,
  });
}

function gateway(
  calls: string[],
  responses: Record<string, WebProviderResponse>,
): NativeWebProviderClient {
  return {
    async invoke(input: { provider: string }) {
      calls.push(input.provider);
      return responses[input.provider]!;
    },
  } as unknown as NativeWebProviderClient;
}

function denyingPermission(resources: string[], summaries: string[], descriptions: unknown[] = []): AgentPermissionRuntime {
  return {
    getEpoch: () => ({ id: "epoch-1" }) as never,
    requirePrivilege: async (request) => {
      resources.push(`${request.action}:${request.resource}`);
      summaries.push(request.summary);
      descriptions.push(request.description);
      throw new Error(`Permission denied: ${request.summary}`);
    },
  };
}

test("credential shapes are detected in raw, percent-encoded and ordinary scientific values", () => {
  const hex = randomUUID().replaceAll("-", "");
  const blocked = [
    `-----BEGIN RSA PRIVATE KEY-----\n${hex}\n-----END RSA PRIVATE KEY-----`,
    `api_key=${hex}`,
    `api_key%3D${hex}`,
    `Authorization: Bearer ${hex}${hex}`,
    `AKIA${hex.slice(0, 16).toUpperCase()}`,
    `ghp_${hex}${hex.slice(0, 4)}`,
    `eyJ${hex.slice(0, 12)}.${hex.slice(0, 12)}.${hex.slice(0, 12)}`,
    `https://user:${hex}@example.org/private`,
  ];
  for (const value of blocked) assert.ok(inspectWebEgress(value), value);
  for (const value of ["TP53 NSCLC prognosis meta-analysis", "https://doi.org/10.1038/s41586-020-2649-2",
    "Find papers about password hashing security", "https://example.org/path?query=selectivity"]) {
    assert.equal(inspectWebEgress(value), undefined, value);
  }
});

test("a denied disclosure consent contacts no provider, opens no normal web card and echoes no secret", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-egress-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const calls: string[] = [];
  const resources: string[] = [];
  const summaries: string[] = [];
  const descriptions: unknown[] = [];
  const secret = randomUUID().replaceAll("-", "");
  const broker = new WebBroker(root, singleEngine(), gateway(calls, {}));
  let error: unknown;
  try {
    await broker.search(`api_key%3D${secret}`, context, denyingPermission(resources, summaries, descriptions));
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof WebEgressBlockedError);
  assert.match(error.message, /did not authorize/u);
  assert.equal(error.message.includes(secret), false, "the error does not echo the value");
  assert.equal(summaries.join("\n").includes(secret), false, "the consent card does not echo the value");
  assert.equal(JSON.stringify(descriptions).includes(secret), false, "the consent description is redacted");
  assert.deepEqual(calls, [], "no provider was contacted");
  assert.equal(resources.length, 1, "only the disclosure consent was requested");
  assert.match(resources[0] ?? "", /^web_disclosure:web-disclosure:search:/u);
  assert.equal(broker.usage().searches, 0, "no invocation was created");
});

test("an unrelated or implicit authorization cannot satisfy disclosure consent", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-egress-authz-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const calls: string[] = [];
  const secret = `api_key=${randomUUID().replaceAll("-", "")}`;
  const exact = `web-disclosure:search:${inspectWebEgress(secret)!.digest}`;
  const broker = new WebBroker(root, singleEngine(), gateway(calls, {}));
  const stub = (authorization: Record<string, unknown>): AgentPermissionRuntime => ({
    getEpoch: () => ({ id: "epoch-1" }) as never,
    requirePrivilege: async () => authorization as never,
  });
  for (const authorization of [
    { action: "connector", id: "a", outcome: "allowed", resource: "web:search", source: "always_allow" },
    { action: "web_disclosure", id: "b", outcome: "allowed", resource: "web-disclosure:search:wrong", source: "user_once" },
    { action: "web_disclosure", id: "c", outcome: "allowed", resource: exact, source: "always_allow" },
    { action: "web_disclosure", id: "d", outcome: "allowed", resource: exact, source: "jiuwenswarm" },
  ]) {
    await assert.rejects(broker.search(secret, context, stub(authorization)), WebEgressBlockedError, JSON.stringify(authorization));
  }
  assert.deepEqual(calls, [], "no rejected stub reached a provider");
});

test("a private-key disclosure preview redacts the whole block body", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-egress-pem-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const body = randomUUID().replaceAll("-", "");
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
  const resources: string[] = [];
  const summaries: string[] = [];
  const descriptions: unknown[] = [];
  const broker = new WebBroker(root, singleEngine(), gateway([], {}));
  await assert.rejects(
    broker.search(pem, context, denyingPermission(resources, summaries, descriptions)),
    WebEgressBlockedError,
  );
  const rendered = JSON.stringify(descriptions);
  assert.equal(rendered.includes(body), false, "the private-key body is not shown to the user");
  assert.match(rendered, /redacted private key/u);
});

test("an authorized disclosure proceeds through the normal search and fetch permission paths", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-egress-authorized-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const calls: string[] = [];
  const resources: string[] = [];
  const requests: Array<{ description?: unknown; summary: string }> = [];
  const secret = randomUUID().replaceAll("-", "");
  const searchBroker = new WebBroker(root, singleEngine(), gateway(calls, {
    duckduckgo: { content: '{"results":[]}', durationMs: 1, isError: false },
  }));
  await searchBroker.search(`api_key=${secret}`, context, permission(resources, requests));
  assert.deepEqual(calls, ["duckduckgo"]);
  assert.equal(resources.length, 2);
  assert.match(resources[0] ?? "", /^web_disclosure:web-disclosure:search:/u);
  assert.equal(resources[1], "connector:web:search");
  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(requests).includes(secret), false, "neither consent nor the normal search card echoes the value");
  assert.match(requests[0]?.summary ?? "", /sensitive value/u);
  assert.match(JSON.stringify(requests[0]?.description), /\[redacted\]/u);
  assert.match(requests[1]?.summary ?? "", /\[redacted\]/u);
  assert.match(JSON.stringify(requests[1]?.description), /\[redacted\]/u);

  const fetchCalls: string[] = [];
  const fetchResources: string[] = [];
  const fetchBroker = new WebBroker(root, store({ fetchProvider: "jina" }), gateway(fetchCalls, {
    jina: { content: "page", durationMs: 1, isError: false },
  }));
  await fetchBroker.fetch(`https://example.org/page?api_key=${secret}`, context, permission(fetchResources));
  assert.deepEqual(fetchCalls, ["jina"]);
  assert.deepEqual(fetchResources, [
    `web_disclosure:web-disclosure:fetch:${inspectWebEgress(`https://example.org/page?api_key=${secret}`)!.digest}`,
    "host:example.org",
  ]);
});

test("a denied fetch disclosure never calls the fetch provider", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-egress-fetch-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const calls: string[] = [];
  const resources: string[] = [];
  const secret = randomUUID().replaceAll("-", "");
  const broker = new WebBroker(root, store({ fetchProvider: "jina" }), gateway(calls, {
    jina: { content: "unused", durationMs: 1, isError: false },
  }));
  await assert.rejects(
    broker.fetch(`https://example.org/page?api_key=${secret}`, context, denyingPermission(resources, [])),
    WebEgressBlockedError,
  );
  assert.deepEqual(calls, []);
  assert.equal(resources.length, 1);
  assert.match(resources[0] ?? "", /^web_disclosure:web-disclosure:fetch:/u);
  assert.equal(broker.usage().fetches, 0, "no fetch invocation or cache entry was created");
});

test("search tries paid engines first, then free ones, and caches under the engine that answered", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const calls: string[] = [];
  const resources: string[] = [];
  // Only Tavily is keyed, so Exa and Brave drop out of the paid tier entirely
  // and DuckDuckGo — first in the free order — takes over when Tavily times out.
  const broker = new WebBroker(root, store({ keys: { tavily: "key" } }), gateway(calls, {
    tavily: { content: "", durationMs: 3, errorCode: "timeout", errorMessage: "timed out", isError: true },
    duckduckgo: { content: '{"results":[{"url":"https://example.test"}]}', durationMs: 4, isError: false },
  }));

  const first = await broker.search("TP53", context, permission(resources));
  const cacheConsumer = new WebBroker(root, store(), gateway(calls, {
    duckduckgo: { content: "unused", durationMs: 1, isError: false },
  }));
  const second = await cacheConsumer.search("TP53", { ...context, toolCallId: "call-2" }, permission(resources));

  assert.deepEqual(calls, ["tavily", "duckduckgo"]);
  assert.deepEqual(resources, ["connector:web:search", "connector:web:search"]);
  const attempts = (first as { invocation: { attempts: Array<{ provider: string; tier: string }> } }).invocation.attempts;
  assert.deepEqual(attempts.map((attempt) => [attempt.provider, attempt.tier]), [
    ["tavily", "paid"],
    ["duckduckgo", "free"],
  ]);
  assert.equal((second as { invocation: { cacheHit: boolean } }).invocation.cacheHit, true);
  assert.deepEqual(cacheConsumer.usage(), {
    cacheHits: 1,
    failures: 0,
    fallbacks: 1,
    fetches: 0,
    searches: 2,
  });
});

test("unkeyed paid providers and switched-off free engines are never requested", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-skip-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const calls: string[] = [];
  const broker = new WebBroker(root, store({
    freeSearchEngines: { bing: false, "brave-html": false, duckduckgo: true },
  }), gateway(calls, {
    duckduckgo: { content: '{"results":[{"url":"https://example.test"}]}', durationMs: 2, isError: false },
  }));

  await broker.search("TP53", context, permission([]));
  assert.deepEqual(calls, ["duckduckgo"]);
});

test("search fails as invalid input when every engine is unavailable", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-key-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const calls: string[] = [];
  const broker = new WebBroker(root, store({
    freeSearchEngines: { bing: false, "brave-html": false, duckduckgo: false },
  }), gateway(calls, {}));

  await assert.rejects(
    broker.search("TP53", context, permission([])),
    (error: unknown) => error instanceof WebInvocationError
      && error.invocation.error?.code === "INVALID_INPUT"
      && error.invocation.error.message.includes("Web settings")
      && error.invocation.error.retryable === false,
  );
  assert.deepEqual(calls, []);
  assert.equal(broker.usage().failures, 1);
});

test("web broker hands the resolved registry proxy to the provider", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-proxy-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const requests: Array<{ proxy?: Record<string, unknown> }> = [];
  const providerWithCapture = {
    async invoke(input: { proxy?: Record<string, unknown> }) {
      requests.push(input);
      return { content: '{"results":[]}', durationMs: 1, isError: false };
    },
  } as unknown as NativeWebProviderClient;
  const broker = new WebBroker(root, singleEngine({
    resolved: { mode: "url", url: "http://proxy.example.test:7890" },
  }), providerWithCapture);

  await broker.search("TP53", context, permission([]));
  assert.deepEqual(requests[0]?.proxy, { mode: "url", url: "http://proxy.example.test:7890" });
  assert.equal(broker.listInvocations(context.sessionId)[0]?.attempts[0]?.proxyUsed, true);
});

test("environment policy reaches the provider and still drives the audited proxy flag", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-environment-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const requests: Array<{ proxy?: Record<string, unknown> }> = [];
  const providerWithCapture = {
    async invoke(input: { proxy?: Record<string, unknown> }) {
      requests.push(input);
      return { content: '{"results":[]}', durationMs: 1, isError: false };
    },
  } as unknown as NativeWebProviderClient;
  const broker = new WebBroker(
    root,
    singleEngine({ resolved: { mode: "environment" } }),
    providerWithCapture,
    {
      proxyEnvironment: {
        HTTP_PROXY: "http://ignored-upper.test:1",
        HTTPS_PROXY: "http://effective-upper.test:2",
        http_proxy: " ",
      },
    },
  );

  await broker.search("TP53", context, permission([]));
  assert.deepEqual(requests[0]?.proxy, { mode: "environment" });
  assert.equal(broker.listInvocations(context.sessionId)[0]?.attempts[0]?.proxyUsed, true);
});

test("semantic no-results failures give the agent a corrective hint", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-no-results-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const broker = new WebBroker(root, singleEngine(), gateway([], {
    duckduckgo: {
      content: "Error: No results found.",
      durationMs: 3,
      errorCode: "semantic-error",
      errorMessage: "No results found.",
      isError: true,
    },
  }));

  await assert.rejects(
    broker.search("rare query", context, permission([])),
    (error: unknown) => error instanceof WebInvocationError
      && error.invocation.error?.code === "NO_RESULTS"
      && error.invocation.error.message.includes("different search terms")
      && error.invocation.error.retryable === false,
  );
  assert.equal(broker.listInvocations(context.sessionId)[0]?.error?.code, "NO_RESULTS");
});

test("provider contract failures remain distinct and non-retryable", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-contract-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const failingProvider = {
    async invoke() {
      throw new WebProviderError("query must be a non-empty string", "invalid-input", false);
    },
  } as unknown as NativeWebProviderClient;
  const broker = new WebBroker(root, singleEngine(), failingProvider);

  await assert.rejects(
    broker.search("TP53", context, permission([])),
    (error: unknown) => error instanceof WebInvocationError
      && error.invocation.error?.code === "INVALID_INPUT"
      && error.invocation.error.retryable === false,
  );
});

test("fetch requests host permission and never switch provider", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-fetch-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const calls: string[] = [];
  const resources: string[] = [];
  const broker = new WebBroker(root, store(), gateway(calls, {
    jina: { content: "", durationMs: 2, errorCode: "server-error", errorMessage: "503", isError: true },
  }));

  await assert.rejects(
    broker.fetch("https://example.test/article", context, permission(resources)),
    (error: unknown) => error instanceof WebInvocationError
      && error.invocation.error?.code === "UPSTREAM_UNAVAILABLE"
      && error.invocation.error.retryable === true,
  );
  assert.deepEqual(calls, ["jina"]);
  assert.deepEqual(resources, ["host:example.test"]);
});

/** A memory-graph sink that records every observeToolCall emission. */
function recordingSink(): {
  sink: { observeToolCall: (payload: unknown) => void };
  emissions: unknown[];
  waitForEmissions: (count: number) => Promise<void>;
} {
  const emissions: unknown[] = [];
  const listeners = new Set<() => void>();
  return {
    emissions,
    waitForEmissions(count) {
      if (emissions.length >= count) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          listeners.delete(onEmission);
          reject(new Error(`Timed out waiting for ${count} memory-graph emissions; received ${emissions.length}`));
        }, 30_000);
        const onEmission = () => {
          if (emissions.length < count) return;
          clearTimeout(timeout);
          listeners.delete(onEmission);
          resolve();
        };
        listeners.add(onEmission);
      });
    },
    sink: {
      observeToolCall(payload) {
        emissions.push(payload);
        for (const listener of listeners) listener();
      },
    },
  };
}

const SEARCH_DOCUMENT = JSON.stringify({
  query: "TP53",
  total_results: 2,
  results: [
    { content: "p53 summary", title: "TP53 - Wikipedia", url: "https://en.wikipedia.org/wiki/TP53" },
    { content: "", url: "https://example.test/p53" },
  ],
});

test("successful search mirrors web_page products to the memory graph on live and cache paths", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-graph-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const { sink, emissions } = recordingSink();
  const broker = new WebBroker(root, singleEngine(), gateway([], {
    duckduckgo: { content: SEARCH_DOCUMENT, durationMs: 2, isError: false },
  }), { memoryGraphSink: sink });

  // Live path.
  const first = await broker.search("TP53", context, permission([]));
  assert.equal((first as { invocation: { status: string } }).invocation.status, "succeeded");
  assert.equal(emissions.length, 1, "live success must emit one observeToolCall");
  const emission = emissions[0] as {
    taskId: string; sessionId: string; turnId: string;
    toolName: string; toolType: string; resultCount: number;
    products: Array<{ productType: string; url: string; title?: string; snippet?: string }>;
  };
  assert.equal(emission.toolName, "web_search");
  // The tool's *type* is the coarse class, never the tool's own name.
  assert.equal(emission.toolType, "search");
  assert.equal(emission.sessionId, context.sessionId);
  assert.equal(emission.turnId, context.turnId);
  assert.match(emission.taskId, /^subtask:web:/);
  assert.equal(emission.resultCount, 2);
  assert.deepEqual(emission.products, [
    {
      productType: "web_page",
      snippet: "p53 summary",
      title: "TP53 - Wikipedia",
      url: "https://en.wikipedia.org/wiki/TP53",
    },
    { productType: "web_page", url: "https://example.test/p53" },
  ]);

  // Cache path: a re-run of the same query must emit again (the WebPages the
  // LLM will cite must exist on the graph or downstream declare_* calls 422).
  const second = await broker.search("TP53", { ...context, toolCallId: "call-2" }, permission([]));
  assert.equal((second as { invocation: { cacheHit: boolean } }).invocation.cacheHit, true);
  assert.equal(emissions.length, 2, "cache-hit path must emit as well");
  assert.deepEqual(
    (emissions[1] as { products: unknown[] }).products,
    emission.products,
  );
});

test("malformed search content never throws and never emits", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-graph-bad-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const { sink, emissions } = recordingSink();
  const broker = new WebBroker(root, singleEngine(), gateway([], {
    // Not JSON at all — this must not surface an error on the search or emit
    // to the graph (fire-and-forget mirroring contract).
    duckduckgo: { content: "<html>not json</html>", durationMs: 2, isError: false },
  }), { memoryGraphSink: sink });

  const result = await broker.search("TP53", context, permission([]));
  assert.equal((result as { invocation: { status: string } }).invocation.status, "succeeded");
  assert.equal(emissions.length, 0, "unparseable content must not emit");

  // A JSON document whose results rows all lack URLs parses to zero products
  // → no emission, and the search still succeeds.
  const brokerNoUrls = new WebBroker(root, singleEngine(), gateway([], {
    duckduckgo: { content: '{"results":[{"title":"no url"}]}', durationMs: 2, isError: false },
  }), { memoryGraphSink: sink });
  const noUrl = await brokerNoUrls.search("p53 gene", { ...context, toolCallId: "call-3" }, permission([]));
  assert.equal((noUrl as { invocation: { status: string } }).invocation.status, "succeeded");
  assert.equal(emissions.length, 0, "zero valid rows must not emit");
});

test("successful web_fetch mirrors a WebPage with contentHash to the memory graph", async (contextTest) => {
  // The fetched body must land in the CAS data pool (same pool as the
  // recorder + MCP broker), and the mirror must carry the resulting hash —
  // this is the chain that lets declare_evidence with source_webpage_link
  // resolve once a fetch tool populated the body.
  const { createHash } = await import("node:crypto");
  const { stat } = await import("node:fs/promises");
  const root = resolve(process.cwd(), ".tmp", `web-broker-pr9-fetch-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const { sink, emissions, waitForEmissions } = recordingSink();
  const body = "BRCA1 is a tumor suppressor gene on chromosome 17.";
  const expectedHash = createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex");
  const broker = new WebBroker(root, store({ fetchProvider: "jina" }), gateway([], {
    jina: { content: body, durationMs: 2, isError: false },
  }), { memoryGraphSink: sink });

  const first = await broker.fetch("https://en.wikipedia.org/wiki/BRCA1", context, permission([]));
  assert.equal((first as { invocation: { status: string } }).invocation.status, "succeeded");
  // The asynchronous mirror awaits a CAS write; observe its actual sink event
  // rather than assuming it finishes within a short polling window under load.
  await waitForEmissions(1);
  assert.equal(emissions.length, 1, "fetch success must emit one observeToolCall");
  const emission = emissions[0] as {
    taskId: string;
    toolName: string;
    toolType: string;
    resultCount: number;
    products: Array<{ productType: string; url: string; contentHash?: string }>;
  };
  assert.equal(emission.toolName, "web_fetch");
  // Regression guard: this used to read "web_search" — the fetch tool's type
  // was the search tool's name, which is unreadable on the card and was the
  // reason the vocabulary was collapsed.
  assert.equal(emission.toolType, "search");
  assert.equal(emission.resultCount, 1);
  assert.match(emission.taskId, /^subtask:web-fetch:/);
  assert.deepEqual(emission.products, [{
    productType: "web_page",
    url: "https://en.wikipedia.org/wiki/BRCA1",
    contentHash: expectedHash,
  }]);
  // The body lives under data/ (CAS data pool), not agent-state/.
  const blobPath = resolve(root, "versioning", "data", "blobs", "sha256", expectedHash);
  const st = await stat(blobPath);
  assert.equal(st.size, Buffer.byteLength(body, "utf8"));

  // Cache hit must re-emit with the same hash — content-addressed re-put is
  // a no-op so the blob still resolves.
  const second = await broker.fetch("https://en.wikipedia.org/wiki/BRCA1", { ...context, toolCallId: "call-2" }, permission([]));
  assert.equal((second as { invocation: { cacheHit: boolean } }).invocation.cacheHit, true);
  await waitForEmissions(2);
  assert.equal(emissions.length, 2);
  const cachedProduct = (emissions[1] as { products: Array<{ contentHash?: string }> }).products[0]!;
  assert.equal(cachedProduct.contentHash, expectedHash);
});

test("a search and a fetch that ran in JiuwenSwarm are recorded in the memory graph as ours are", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-external-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const observed: any[] = [];
  const broker = new WebBroker(root, singleEngine(), gateway([], {}), { memoryGraphSink: { observeToolCall: (call: unknown) => { observed.push(call); } } as never });
  await broker.recordExternalResult({ kind: "search", toolName: "free_search", rows: [
    { url: "https://a.example/1", title: "A", snippet: "first" }, { url: "https://a.example/1", title: "dup" }, { url: "https://b.example/2" },
  ] }, context);
  await broker.recordExternalResult({ kind: "fetch", toolName: "fetch_webpage", url: "https://a.example/1", content: "<html>body</html>" }, context);
  assert.equal(observed.length, 2);
  assert.equal(observed[0].toolName, "free_search");
  assert.equal(observed[0].sessionId, "session-1");
  assert.deepEqual(observed[0].products, [
    { productType: "web_page", url: "https://a.example/1", title: "A", snippet: "first" },
    { productType: "web_page", url: "https://b.example/2" },
  ], "one node per URL");
  assert.equal(observed[1].products[0].url, "https://a.example/1");
  assert.match(observed[1].products[0].contentHash, /^[0-9a-f]{64}$/, "the body is in the CAS pool, its hash on the node");
});

test("without a memory graph nothing is recorded and nothing fails", async (contextTest) => {
  const root = resolve(process.cwd(), ".tmp", `web-broker-external-none-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  contextTest.after(() => rm(root, { force: true, recursive: true }));
  const broker = new WebBroker(root, singleEngine(), gateway([], {}));
  await broker.recordExternalResult({ kind: "search", toolName: "free_search", rows: [{ url: "https://a.example" }] }, context);
});

test("an external CAPTCHA result cannot upgrade a search hit to full content", async t => {
  const root = resolve(process.cwd(), ".tmp/r", `web-challenge-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true }); t.after(() => rm(root, { force: true, recursive: true }));
  const { sink, emissions } = recordingSink();
  const broker = new WebBroker(root, singleEngine(), gateway([], {}), { memoryGraphSink: sink });
  const challenge = "URL: https://example.org/paper\nStatus: 200\nTitle: Just a moment...\nContent:\nThis page maybe requiring CAPTCHA, please make sure you are authorized to access this page.";
  await broker.recordExternalResult({ kind: "search", toolName: "free_search", rows: [{ url: "https://example.org/paper" }] }, context);
  await broker.recordExternalResult({ kind: "fetch", toolName: "fetch_webpage", url: "https://example.org/paper", content: challenge }, context);
  assert.equal(emissions.length, 1, "no successful fetch/body hash is mirrored for the challenge");
  const provider = gateway([], { jina: { content: challenge, durationMs: 1, isError: false } });
  const native = new WebBroker(root, store({ fetchProvider: "jina" }), provider, { memoryGraphSink: sink });
  await assert.rejects(native.fetch("https://example.org/paper", context, permission([])), error => {
    assert.ok(error instanceof WebInvocationError);
    assert.equal(error.invocation.error?.upstreamCode, "WEB_CONTENT_BLOCKED"); return true;
  });
  assert.equal(emissions.length, 1);
});


test("old cached challenges fail before being mirrored, and rejected re-fetches preserve valid source history", async t => {
  const root = resolve(process.cwd(), ".tmp/r", `web-cached-challenge-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true }); t.after(() => rm(root, { force: true, recursive: true }));
  const { WebCache, webCacheKey } = await import("../../../../packages/data-source/src/web/cache.js");
  const { CasStore } = await import("@sciencediscovery/cas");
  const cache = new WebCache(root); t.after(() => cache.close());
  const challenge = "URL: https://example.org/paper\nStatus: 200\nTitle: Just a moment...\nContent:\nThis page maybe requiring CAPTCHA, please make sure you are authorized to access this page.";
  const ref = await new CasStore(root).put(challenge);
  cache.put(webCacheKey("fetch", "jina", "https://example.org/paper"), challenge, ref, 3600);
  const { sink, emissions } = recordingSink(); const calls: string[] = [];
  const broker = new WebBroker(root, store({ fetchProvider: "jina" }), gateway(calls, {}), { memoryGraphSink: sink });
  await assert.rejects(broker.fetch("https://example.org/paper", context, permission([])), error => {
    assert.ok(error instanceof WebInvocationError);
    assert.equal(error.invocation.cacheHit, true); return true;
  });
  assert.equal(calls.length, 0); assert.equal(emissions.length, 0);
  await broker.recordExternalResult({ kind: "fetch", toolName: "fetch_webpage", url: "https://example.org/paper", content: "A valid paper abstract." }, context);
  await broker.recordExternalResult({ kind: "fetch", toolName: "fetch_webpage", url: "https://example.org/paper", content: challenge }, context);
  assert.equal(emissions.length, 1, "a later challenge cannot overwrite a valid source body");
});

test("personal identifiers and marked confidential requests require disclosure consent", () => {
  const localPart = randomUUID().replaceAll("-", "");
  for (const value of [`contact ${localPart}@example.org`, `passport=${localPart.slice(0, 12)}`, `[CONFIDENTIAL] unpublished sequence ${localPart}`]) {
    assert.ok(inspectWebEgress(value), "recognized sensitive input must not silently leave through web tools");
  }
});

test("a frozen private-task policy requires consent even for unmarked content", async contextTest => {
  const root = resolve(process.cwd(), ".tmp/r", `private-web-${randomUUID()}`);
  await mkdir(root, { recursive: true }); contextTest.after(() => rm(root, { recursive: true, force: true }));
  const calls: string[] = []; const resources: string[] = []; const summaries: string[] = []; const descriptions: unknown[] = [];
  const query = `Unpublished experimental observation ${randomUUID()}`;
  assert.equal(inspectWebEgress(query), undefined, "the test deliberately avoids recognized patterns");
  const broker = new WebBroker(root, singleEngine(), gateway(calls, {}));
  await assert.rejects(broker.search(query, { ...context, requireDisclosure: true }, denyingPermission(resources, summaries, descriptions)), WebEgressBlockedError);
  assert.deepEqual(calls, []);
  assert.equal(JSON.stringify(descriptions).includes(query), false);
  assert.equal(broker.usage().searches, 0);
});
